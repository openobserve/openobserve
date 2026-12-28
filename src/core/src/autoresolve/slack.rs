// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

//! A run approved in Slack: its card in the insights channel, redrawn after every state change.

use config::meta::autoresolve::{ApprovalChannel, RunState, named_mcp};
use infra::table::{alert_incidents, autoresolve, autoresolve_runs};
use o2_enterprise::enterprise::slack::{
    self as ent_slack,
    autoresolve::{
        self as card, Approver as CardApprover, ApproverKind as CardApproverKind, AutoBlockMessage,
        AutoResolveCard, CardOption, CardOutcome, ProposalCard, SlackRef,
    },
    links::LinkEnv,
};

use super::{
    AutoResolveError, analysis_wait,
    approve::{self, Approver, ApproverKind},
    distinct_ids,
    live::{self, AutoResolveOption, AutoResolvePlan, AutoResolveStep, CardView},
    standing, trigger_label,
};

/// What a run posts to Slack.
#[derive(Clone, Copy)]
enum Message {
    /// The approval card, for a run approved in Slack.
    Card,
    /// One short message per automatic block, for a run a standing approval approved.
    AutoBlock,
}

/// Posts or redraws the run's card after a committed move to `to`; Slack never holds it up.
pub(crate) async fn run_changed(org: &str, run_id: &str, to: RunState) {
    if !ent_slack::enabled_for(org) {
        return;
    }
    let message = if approved_under_grant(org, run_id).await {
        Message::AutoBlock
    } else if approved_in_slack(org, run_id).await {
        Message::Card
    } else {
        return;
    };
    let (org, run_id) = (org.to_string(), run_id.to_string());
    tokio::spawn(async move {
        let lock = card::lock_run(&run_id).await;
        let synced = match message {
            Message::Card => sync(&org, &run_id, to).await,
            Message::AutoBlock => sync_auto_block(&org, &run_id).await,
        };
        if let Err(e) = synced {
            log::warn!("[autoresolve] Slack card of run {run_id}: {e}");
        }
        if let Some(lock) = lock {
            lock.release().await;
        }
    });
}

/// Posts an incident trigger's proposal of `flow`; Slack never holds up the incident.
pub(crate) async fn propose(
    org: &str,
    flow: &infra::table::entity::autoresolve::Model,
    incident: &infra::table::entity::alert_incidents::Model,
    alert_name: Option<String>,
) {
    if !ent_slack::enabled_for(org) {
        return;
    }
    let mut mcps: Vec<String> =
        serde_json::from_str::<std::collections::HashMap<String, String>>(&flow.connection_names)
            .map(|names| names.into_values().collect())
            .unwrap_or_default();
    mcps.sort();
    let env = LinkEnv::live();
    let card = ProposalCard {
        org: org.to_string(),
        autoresolve_id: flow.id.clone(),
        name: flow.name.clone(),
        goal: flow.goal.clone(),
        incident_id: incident.id.clone(),
        incident_title: incident.title.clone(),
        incident_url: card::incident_url(&env, org, &incident.id),
        alert_name,
        mcps,
    };
    if let Err(e) = card::post_proposal(&card).await {
        log::warn!(
            "[autoresolve] Slack proposal of {} on incident {}: {e}",
            flow.id,
            incident.id
        );
    }
}

/// A run's channel is fixed when it starts, so screen runs skip the lock and the card reads.
async fn approved_in_slack(org: &str, run_id: &str) -> bool {
    match autoresolve_runs::get(org, run_id).await {
        Ok(run) => run.is_some_and(|r| r.approval_channel == ApprovalChannel::Slack.as_str()),
        Err(e) => {
            log::warn!("[autoresolve] Slack card of run {run_id}: {e}");
            false
        }
    }
}

/// A standing approval only ever moves a run past the card, whatever its channel.
async fn approved_under_grant(org: &str, run_id: &str) -> bool {
    match autoresolve_runs::get(org, run_id).await {
        Ok(run) => run.is_some_and(|r| standing::standing_grant_id(&r).is_some()),
        Err(e) => {
            log::warn!("[autoresolve] Slack message of run {run_id}: {e}");
            false
        }
    }
}

/// The first plan posts the card; a run that ends before one posts a single notice instead.
async fn sync(org: &str, run_id: &str, to: RunState) -> Result<(), AutoResolveError> {
    let Some(view) = live::card_view(org, run_id).await? else {
        return Ok(());
    };
    let state = RunState::parse(&view.run.state);
    let stored = stored_ref(&view);
    let planned = view.plan.as_ref().is_some_and(|p| !p.options.is_empty());
    let asks = state == Some(RunState::WaitingApproval);
    let ended_unplanned = state.is_some_and(|s| s.is_terminal()) && !planned;
    if stored.is_none() && !asks && !ended_unplanned {
        return Ok(());
    }
    let built = build(&view, to).await?;
    let posted = match stored {
        Some(at) => {
            card::on_run_changed(&built, &at).await;
            return Ok(());
        }
        None if asks => card::post_request(&built).await?,
        None => card::post_notice(&built).await?,
    };
    keep_ref(org, run_id, posted).await
}

/// The grant run's message is posted with its approval and redrawn on every later move.
async fn sync_auto_block(org: &str, run_id: &str) -> Result<(), AutoResolveError> {
    let Some(view) = live::card_view(org, run_id).await? else {
        return Ok(());
    };
    let Some(message) = auto_block(&view).await? else {
        return Ok(());
    };
    match stored_ref(&view) {
        Some(at) => {
            card::on_auto_block_changed(&message, &at).await;
            Ok(())
        }
        None => keep_ref(org, run_id, card::post_auto_block(&message).await?).await,
    }
}

async fn keep_ref(org: &str, run_id: &str, posted: SlackRef) -> Result<(), AutoResolveError> {
    let at = serde_json::to_string(&posted).map_err(anyhow::Error::from)?;
    if !autoresolve_runs::set_slack_ref(org, run_id, &at).await? {
        // Another post of this run was stored first; only that card is kept in step.
        card::retract(org, &posted).await;
    }
    Ok(())
}

/// A grant run's message: the values its approved changes act on and the grant's running count.
async fn auto_block(view: &CardView) -> Result<Option<AutoBlockMessage>, AutoResolveError> {
    let run = &view.run;
    let (Some(grant_id), Some(flow_id)) = (
        standing::standing_grant_id(run),
        run.autoresolve_id.as_deref(),
    ) else {
        return Ok(None);
    };
    let chosen = view
        .plan
        .iter()
        .flat_map(|p| &p.options)
        .filter(|o| run.chosen_option_id.as_deref() == Some(o.id.as_str()));
    let changes: Vec<&AutoResolveStep> = chosen
        .flat_map(|o| &o.steps)
        .filter(|s| standing::is_change(&s.kind))
        .collect();
    let arguments: Vec<_> = changes.iter().map(|s| s.arguments.clone()).collect();
    let acted = standing::acted_on(run, &arguments);
    let Some((entity_kind, _)) = acted.first().cloned() else {
        return Ok(None);
    };
    let grants = standing::list(&run.org, flow_id).await?;
    let grant = grants.iter().find(|g| g.id == grant_id);
    let case_title = match run.incident_id.as_deref() {
        Some(id) => alert_incidents::get(&run.org, id)
            .await?
            .and_then(|c| c.title),
        None => None,
    };
    let connection = match grant {
        Some(g) => g.connection.name.clone(),
        None => changes[0].connection.name.clone(),
    };
    Ok(Some(AutoBlockMessage {
        org: run.org.clone(),
        run_id: run.id.clone(),
        autoresolve_id: flow_id.to_string(),
        name: autoresolve::get(&run.org, flow_id)
            .await?
            .map(|f| f.name)
            .unwrap_or_default(),
        connection,
        case_title,
        entity_kind,
        values: acted.into_iter().map(|(_, value)| value).collect(),
        granted_by: run.approved_by.clone().unwrap_or_default(),
        state: run.state.clone(),
        blocked_count: grant.map_or(0, |g| g.blocked),
        granted_at_us: grant.map_or(0, |g| g.granted_at_us),
        run_url: card::run_url(&LinkEnv::live(), &run.org, &run.id),
    }))
}

fn stored_ref(view: &CardView) -> Option<SlackRef> {
    let stored = view.run.slack_ref.as_deref()?;
    serde_json::from_str(stored).ok()
}

/// R5: OpenObserve maps its rows into the card the enterprise Slack code draws.
async fn build(view: &CardView, to: RunState) -> Result<AutoResolveCard, AutoResolveError> {
    let run = &view.run;
    let name = match run.autoresolve_id.as_deref() {
        Some(id) => autoresolve::get(&run.org, id).await?.map(|f| f.name),
        None => None,
    };
    let approvers = match &view.plan {
        Some(plan) => approve::approvers_for(&run.org, &connection_ids(plan)).await,
        None => Vec::new(),
    };
    let state = RunState::parse(&run.state);
    let ended = state.is_some_and(|s| s.is_terminal()) && to.is_terminal();
    let replies = ended && !matches!(state, Some(RunState::Declined | RunState::Lapsed));
    let outcome = view
        .outcome
        .as_ref()
        .filter(|_| replies)
        .map(|o| CardOutcome {
            verdict: o.verdict.clone(),
            system_summary: o.system_summary.clone(),
            explanation: o.explanation.clone(),
            error: o.error.clone(),
        });
    Ok(AutoResolveCard {
        org: run.org.clone(),
        run_id: run.id.clone(),
        name,
        goal: run.goal.clone(),
        trigger_line: match analysis_wait::quoted_cause(run.trigger_context.as_deref()) {
            Some(cause) => format!(
                "{}. Its incident's analysis found: {cause}",
                trigger_label(run)
            ),
            None => trigger_label(run),
        },
        state: run.state.clone(),
        plan_fingerprint: run.plan_fingerprint.clone().unwrap_or_default(),
        options: view.plan.as_ref().map(options).unwrap_or_default(),
        approvers: approvers.into_iter().map(card_approver).collect(),
        run_url: card::run_url(&LinkEnv::live(), &run.org, &run.id),
        chosen_option_id: run.chosen_option_id.clone(),
        approved_by: run.approved_by.clone(),
        kept_blocking: standing::was_kept_blocking(run),
        keep_blocking_stopped: standing::keep_blocking_stopped(run),
        decided_at_us: run.approved_at_us.or(run.ended_at_us),
        approval_deadline_us: run.approval_deadline_us,
        error: run.error.clone(),
        outcome,
    })
}

fn options(plan: &AutoResolvePlan) -> Vec<CardOption> {
    plan.options
        .iter()
        .map(|o| CardOption {
            id: o.id.clone(),
            title: o.title.clone(),
            recommended: o.recommended,
            changed_mcps: o
                .changes
                .iter()
                .map(|m| (m.name.clone(), m.short_description.clone()))
                .collect(),
            removed_connections: removed_connections(o),
            step_lines: o.steps.iter().map(step_line).collect(),
            keep_blocking: o.keep_blocking.clone(),
        })
        .collect()
}

fn step_line(s: &AutoResolveStep) -> String {
    let removed = if s.connection.removed {
        " (removed)"
    } else {
        ""
    };
    let on = named_mcp(&s.connection.name);
    format!("{} on {on}{removed}: {}", s.tool, s.reason)
}

fn removed_connections(option: &AutoResolveOption) -> Vec<String> {
    let mut names: Vec<String> = Vec::new();
    for s in option.steps.iter().filter(|s| s.connection.removed) {
        if !names.contains(&s.connection.name) {
            names.push(s.connection.name.clone());
        }
    }
    names
}

fn connection_ids(plan: &AutoResolvePlan) -> Vec<String> {
    let steps = plan.options.iter().flat_map(|o| &o.steps);
    distinct_ids(steps.map(|s| s.connection.id.as_str()))
}

fn card_approver(a: Approver) -> CardApprover {
    let kind = match a.kind {
        ApproverKind::Role => CardApproverKind::Role,
        ApproverKind::Group => CardApproverKind::Group,
        ApproverKind::OrgAdmins => CardApproverKind::OrgAdmins,
    };
    CardApprover { kind, name: a.name }
}
