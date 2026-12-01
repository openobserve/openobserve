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
use infra::table::{
    alert_incidents, autoresolve, autoresolve_runs, entity::autoresolve_runs::Model as Run,
};
use o2_enterprise::enterprise::slack::{
    self as ent_slack,
    autoresolve::{
        self as card, Approver as CardApprover, ApproverKind as CardApproverKind, AutoResolveCard,
        CardOption, CardOutcome, ProposalCard, SlackRef,
    },
    links::LinkEnv,
};
use sea_orm::DatabaseConnection;

use super::{
    AutoResolveError,
    approve::{self, Approver, ApproverKind},
    distinct_ids,
    live::{self, AutoResolveOption, AutoResolvePlan, AutoResolveStep, CardView},
    trigger_label,
};

pub(super) enum ApprovalDelivery {
    Edit(SlackRef),
    Request,
    Notice,
}

#[async_trait::async_trait]
pub(super) trait ApprovalCards: Sync {
    async fn send(
        &self,
        card: &AutoResolveCard,
        delivery: ApprovalDelivery,
    ) -> anyhow::Result<Option<SlackRef>>;
    async fn retract(&self, org: &str, at: &SlackRef);
}

struct LiveApprovalCards;

#[async_trait::async_trait]
impl ApprovalCards for LiveApprovalCards {
    async fn send(
        &self,
        built: &AutoResolveCard,
        delivery: ApprovalDelivery,
    ) -> anyhow::Result<Option<SlackRef>> {
        let at = match delivery {
            ApprovalDelivery::Edit(at) => {
                card::on_run_changed(built, &at).await;
                return Ok(None);
            }
            ApprovalDelivery::Request => card::post_request(built).await?,
            ApprovalDelivery::Notice => card::post_notice(built).await?,
        };
        Ok(Some(at))
    }

    async fn retract(&self, org: &str, at: &SlackRef) {
        card::retract(org, at).await;
    }
}

/// Posts or redraws the run's card after a committed move to `to`; Slack never holds it up.
pub(crate) async fn run_changed(org: &str, run_id: &str, to: RunState) {
    if !ent_slack::enabled_for(org) || !approved_in_slack(org, run_id).await {
        return;
    }
    let (org, run_id) = (org.to_string(), run_id.to_string());
    tokio::spawn(async move {
        let lock = card::lock_run(&run_id).await;
        if let Err(e) = sync(&org, &run_id, to, lock.is_some()).await {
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

pub(super) async fn card_approvers(org: &str, plan: &AutoResolvePlan) -> Vec<CardApprover> {
    approve::approvers_for(org, &connection_ids(plan))
        .await
        .into_iter()
        .map(card_approver)
        .collect()
}

pub(super) fn approvals_delivery(run: &Run, planned: bool) -> Option<ApprovalDelivery> {
    if run.approval_channel != ApprovalChannel::Slack.as_str() {
        return None;
    }
    let stored: Option<SlackRef> = run
        .slack_ref
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok());
    let state = RunState::parse(&run.state);
    match stored {
        Some(at) => Some(ApprovalDelivery::Edit(at)),
        None if state == Some(RunState::WaitingApproval) => Some(ApprovalDelivery::Request),
        None if state.is_some_and(|s| s.is_terminal()) && !planned => {
            Some(ApprovalDelivery::Notice)
        }
        None => None,
    }
}

pub(super) async fn send_approvals(
    db: &DatabaseConnection,
    built: &AutoResolveCard,
    delivery: ApprovalDelivery,
    slack: &impl ApprovalCards,
) -> Result<(), AutoResolveError> {
    if let Some(posted) = slack.send(built, delivery).await? {
        let at = serde_json::to_string(&posted).map_err(anyhow::Error::from)?;
        if !autoresolve_runs::set_slack_ref_with(db, &built.org, &built.run_id, &at).await? {
            // Another post of this run was stored first; only that card is kept in step.
            slack.retract(&built.org, &posted).await;
        }
    }
    Ok(())
}

/// R5: OpenObserve maps its rows into the card the enterprise Slack code draws.
pub(super) async fn build(
    view: &CardView,
    to: RunState,
) -> Result<AutoResolveCard, AutoResolveError> {
    let run = &view.run;
    let name = match run.autoresolve_id.as_deref() {
        Some(id) => autoresolve::get(&run.org, id).await?.map(|f| f.name),
        None => None,
    };
    let approvers = match &view.plan {
        Some(plan) => card_approvers(&run.org, plan).await,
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
        trigger_line: trigger_label(run),
        state: run.state.clone(),
        plan_fingerprint: run.plan_fingerprint.clone().unwrap_or_default(),
        options: view.plan.as_ref().map(options).unwrap_or_default(),
        approvers,
        run_url: card::run_url(&LinkEnv::live(), &run.org, &run.id),
        chosen_option_id: run.chosen_option_id.clone(),
        approved_by: run.approved_by.clone(),
        decided_at_us: run.approved_at_us.or(run.ended_at_us),
        approval_deadline_us: run.approval_deadline_us,
        error: run.error.clone(),
        outcome,
    })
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

/// The first plan posts the card; a run that ends before one posts a single notice instead.
async fn sync(
    org: &str,
    run_id: &str,
    to: RunState,
    holds_slack_lock: bool,
) -> Result<(), AutoResolveError> {
    let Some(view) = live::card_view(org, run_id).await? else {
        return Ok(());
    };
    let planned = view.plan.as_ref().is_some_and(|p| !p.options.is_empty());
    let Some(delivery) = approvals_delivery(&view.run, planned) else {
        return Ok(());
    };
    let built = build(&view, to).await?;
    if let Some(incident) = &view.run.incident_id
        && (!holds_slack_lock
            || alert_incidents::security_case_of(org, incident).await? != Some(false))
    {
        return Ok(());
    }
    send_approvals(
        infra::db::get_orm_client_rw().await,
        &built,
        delivery,
        &LiveApprovalCards,
    )
    .await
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
