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

//! A repeated on-call page whose earlier analyses agree, with nothing changed since, is answered
//! from them instead of being analysed again.

use std::collections::HashMap;

use config::{
    meta::{
        alerts::{
            alert::Alert,
            priority::AlertPriority,
            rca_runs::{RunMode, RunState, RunStats, RunTrigger},
        },
        oncall::{
            AnalysisVerdict, ConfidenceGrade, PageAction, SubjectRef, canonical_path,
            rca_run::RcaRunRecord,
        },
    },
    utils::time::now_micros,
};
use infra::table::rca_runs::{self as runs_table, RunSummaryPatch, RunUpdate};
use o2_enterprise::enterprise::{
    alerts::rca_service,
    autoobserve::context::{ChangeRecord, Checked},
    oncall::escalation,
};

use super::{
    rca_recheck::{
        LINKS_SHOWN, OTHER_RUNS, Policy, confident_advice, read_changes, reused, same_as_title,
        unchanged,
    },
    rca_runs::{
        ERROR_SAVE_FAILED, RunSubject, SAVE_FAILED_REASON, StartOutcome, StartRun, complete_run,
        count_run_end, fail_run, start_run,
    },
};

/// `rca_alert_reuse_total` label of a firing held back by a live full run.
pub(crate) const IN_FLIGHT: &str = "in_flight";

/// An earlier full run of the same key; an unreadable result never agrees.
#[derive(Clone, Debug)]
pub(crate) struct Prior {
    pub run_id: String,
    pub started_at: i64,
    pub record: Option<RcaRunRecord>,
}

/// Why a firing gets a full run.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum FullReason {
    NoPrior,
    Unusable,
    Aged,
    Changed,
    /// A P4/P5 firing pages nobody unless its own verdict promotes it.
    Unpaged,
    /// The firing's identity does not name every group, so no key can tell recurrences apart.
    Unkeyed,
}

/// What a firing does: run in full, or answer from the agreeing runs.
#[derive(Debug)]
pub(crate) enum Decision {
    Full(FullReason),
    /// `forward_verdict`: the agreed advice is to page, so the verdict goes to the ladder too.
    Reuse {
        same_as: Vec<Prior>,
        forward_verdict: bool,
    },
}

impl Decision {
    /// The `rca_alert_reuse_total` label of this decision.
    pub(crate) fn label(&self) -> &'static str {
        match self {
            Self::Full(FullReason::NoPrior) => "full_no_prior",
            Self::Full(FullReason::Unusable) => "full_unusable",
            Self::Full(FullReason::Aged) => "full_aged",
            Self::Full(FullReason::Changed) => "full_changed",
            Self::Full(FullReason::Unpaged) => "full_unpaged",
            Self::Full(FullReason::Unkeyed) => "full_unkeyed",
            Self::Reuse {
                forward_verdict, ..
            } => reuse_label(*forward_verdict),
        }
    }
}

/// What makes two firings one recurrence: the alert, its priority, every group the firing found
/// and the teams it paged. Not the records' dimensions: a record keeps only its team's first group.
pub(crate) fn key(
    alert_id: &str,
    priority: AlertPriority,
    groups: &[HashMap<String, String>],
    teams: &[Option<&str>],
) -> String {
    let mut paths: Vec<String> = groups.iter().map(canonical_path).collect();
    paths.sort();
    let mut teams: Vec<&str> = teams.iter().map(|t| t.unwrap_or_default()).collect();
    teams.sort_unstable();
    serde_json::to_string(&(alert_id, priority.as_str(), paths, teams))
        .expect("strings serialize to JSON")
}

/// The groups a key may be built from: one non-empty identity per result row. A non-multi alert
/// keeps only the first row, and an empty identity would key every firing alike.
pub(crate) fn keyed_groups(
    groups: &[HashMap<String, String>],
    rows: usize,
) -> Option<&[HashMap<String, String>]> {
    let named = !groups.is_empty() && groups.iter().all(|g| !g.is_empty());
    (named && groups.len() == rows).then_some(groups)
}

/// The alert's newest `runs` full on-call page runs of this key, newest first.
pub(crate) async fn priors(
    org_id: &str,
    alert_id: &str,
    key: &str,
    runs: usize,
) -> anyhow::Result<Vec<Prior>> {
    let limit = u64::try_from(runs)
        .unwrap_or(u64::MAX)
        .saturating_add(OTHER_RUNS);
    let rows = runs_table::full_oncall_runs(org_id, alert_id, limit).await?;
    Ok(rows
        .into_iter()
        .filter(|row| runs_table::reuse_key(row.context_used.as_deref()).as_deref() == Some(key))
        .take(runs)
        .map(|row| Prior {
            record: runs_table::decode(row.result.as_deref()),
            run_id: row.run_id,
            started_at: row.started_at,
        })
        .collect())
}

/// Reuse when the newest `policy.runs` priors are confident, recent and agree on paging action and
/// severity suggestion; a report cannot promote, so agreed quiet advice that promotes runs in full.
pub(crate) fn decide(
    priors: Vec<Prior>,
    policy: Policy,
    priority: AlertPriority,
    now: i64,
) -> Decision {
    let Some(newest) = priors.first().filter(|_| policy.runs > 0) else {
        return Decision::Full(FullReason::NoPrior);
    };
    if priors.len() < policy.runs {
        return Decision::Full(FullReason::NoPrior);
    }
    if now - newest.started_at > policy.max_age_us {
        return Decision::Full(FullReason::Aged);
    }
    let Some(advice @ (action, suggestion)) = confident_advice(newest.record.as_ref()) else {
        return Decision::Full(FullReason::Unusable);
    };
    if priors
        .iter()
        .any(|p| confident_advice(p.record.as_ref()) != Some(advice))
    {
        return Decision::Full(FullReason::Unusable);
    }
    if action != PageAction::Page && suggestion.is_some_and(|s| s.is_more_urgent_than(priority)) {
        return Decision::Full(FullReason::Unusable);
    }
    Decision::Reuse {
        forward_verdict: action == PageAction::Page,
        same_as: priors,
    }
}

/// A reuse survives only a change read that answered in full with nothing changed.
pub(crate) fn settle(
    decision: Decision,
    changes: Option<&[(Checked, Vec<ChangeRecord>)]>,
) -> Decision {
    match (decision, changes) {
        (reuse @ Decision::Reuse { .. }, Some(changes)) if unchanged(changes) => reuse,
        (Decision::Reuse { .. }, _) => Decision::Full(FullReason::Changed),
        (full, _) => full,
    }
}

/// What the firing does, from the alert's earlier runs of this key and the changes since.
pub(crate) async fn plan(org_id: &str, alert: &Alert, alert_id: &str, key: &str) -> Decision {
    let priority = alert
        .priority
        .unwrap_or(config::meta::oncall::DEFAULT_PAGING_PRIORITY);
    if !config::meta::oncall::severity_pages(priority) {
        return Decision::Full(FullReason::Unpaged);
    }
    let policy = Policy::configured();
    if policy.runs == 0 {
        return Decision::Full(FullReason::NoPrior);
    }
    let priors = match priors(org_id, alert_id, key, policy.runs).await {
        Ok(priors) => priors,
        Err(e) => {
            log::warn!("[INCIDENTS::RCA] earlier runs of {org_id}/{alert_id}: {e:#}");
            return Decision::Full(FullReason::NoPrior);
        }
    };
    let decision = decide(priors, policy, priority, now_micros());
    let Decision::Reuse { same_as, .. } = &decision else {
        return decision;
    };
    let changes = change_reads(org_id, alert, alert_id, same_as[0].started_at).await;
    settle(decision, changes.as_deref())
}

/// Starts and completes the re-check run, then hands each pending record the answer. `false`
/// when a live full run of the key holds it, so the caller releases the records.
pub(crate) async fn write(
    org_id: &str,
    alert_id: &str,
    key: &str,
    pending: &[SubjectRef],
    same_as: &[Prior],
    forward_verdict: bool,
) -> anyhow::Result<bool> {
    let newest = same_as
        .first()
        .and_then(|p| p.record.as_ref())
        .ok_or_else(|| anyhow::anyhow!("no agreeing run to reuse"))?;
    let cause = newest
        .verdict
        .as_ref()
        .map(|v| v.probable_cause.clone())
        .unwrap_or_default();
    let mut record = reused(newest);
    let report = report(same_as, &cause);
    let ids: Vec<&str> = same_as.iter().map(|p| p.run_id.as_str()).collect();
    let started = start_run(StartRun {
        org_id: org_id.to_string(),
        subject: RunSubject::Alert {
            alert_id: alert_id.to_string(),
            incident_id: None,
        },
        trigger: RunTrigger::OncallPage,
        mode: RunMode::Recheck,
        started_by: "system".to_string(),
        guidance: None,
        skip_cooldown: true,
        oncall_subjects: serde_json::to_value(pending).ok(),
        context_used: Some(serde_json::json!({ "reuse_key": key, "same_as": ids })),
    })
    .await?;
    let StartOutcome::Started { run_id } = started else {
        count(org_id, IN_FLIGHT);
        return Ok(false);
    };
    count(org_id, reuse_label(forward_verdict));
    match complete_reuse(org_id, alert_id, &run_id, &mut record, &report).await {
        Ok(true) => {}
        // Ended meanwhile (a cancel wins), so no answer is coming from this run.
        Ok(false) => {
            release(org_id, pending).await;
            return Ok(true);
        }
        Err(e) => {
            let details = Some(format!("{e:#}"));
            let reason = SAVE_FAILED_REASON;
            let trigger = RunTrigger::OncallPage;
            if let Err(err) =
                fail_run(org_id, &run_id, trigger, ERROR_SAVE_FAILED, reason, details).await
            {
                log::error!("[INCIDENTS::RCA] could not fail re-check run {run_id}: {err:#}");
            }
            rca_service::no_verdict_for_subjects(org_id, pending).await;
            return Err(e);
        }
    }
    count_run_end(org_id, RunTrigger::OncallPage, RunState::Completed, "");
    match record.verdict.as_ref().filter(|_| forward_verdict) {
        Some(verdict) => {
            deliver_verdict(org_id, pending, &report, (verdict, record.grade.as_ref())).await;
        }
        None => report_only(org_id, pending, &report).await,
    }
    Ok(true)
}

/// `rca_alert_reuse_total`, once per firing whose run start answered.
pub(crate) fn count(org_id: &str, label: &str) {
    config::metrics::RCA_ALERT_REUSE_TOTAL
        .with_label_values(&[org_id, label])
        .inc();
}

fn reuse_label(forward_verdict: bool) -> &'static str {
    if forward_verdict {
        "reused_verdict"
    } else {
        "reused_report_only"
    }
}

/// The deploy and audit reads since `from`; `None` for a composite alert, which has no one stream.
async fn change_reads(
    org_id: &str,
    alert: &Alert,
    alert_id: &str,
    from: i64,
) -> Option<Vec<(Checked, Vec<ChangeRecord>)>> {
    if alert.stream_name.is_empty() {
        return None;
    }
    let subject = crate::autoobserve::causes::stream_ref(alert.stream_type, &alert.stream_name);
    Some(read_changes(org_id, subject, alert_id, from).await)
}

/// Completes the run with the reused conclusion; `false` when the run had ended.
async fn complete_reuse(
    org_id: &str,
    alert_id: &str,
    run_id: &str,
    record: &mut RcaRunRecord,
    report: &str,
) -> anyhow::Result<bool> {
    if let Some(verdict) = record.verdict.as_mut() {
        verdict.report_ref = format!("{alert_id}/rca/{run_id}");
    }
    let patch = RunUpdate {
        outcome: record.outcome.as_ref().map(|o| o.as_str().to_string()),
        confidence: record.grade.as_ref().map(|g| g.band.as_str().to_string()),
        result: Some(serde_json::to_value(&*record)?),
        stats: Some(RunStats {
            steps: Some(0),
            tool_calls: Some(0),
            credits: Some(0.0),
            ..Default::default()
        }),
        summary: Some(RunSummaryPatch {
            steps: Some(0),
            tool_calls: Some(0),
            ..Default::default()
        }),
        ..Default::default()
    };
    complete_run(org_id, run_id, report, patch).await
}

/// Each record gets the report and the verdict. Only a verdict the ladder refused releases the
/// page: a hold is never rewritten after a verdict landed, whatever a lagging replica reads.
async fn deliver_verdict(
    org_id: &str,
    pending: &[SubjectRef],
    report: &str,
    (verdict, grade): (&AnalysisVerdict, Option<&ConfidenceGrade>),
) {
    let now = now_micros();
    for subject in pending {
        persist_report(org_id, subject, report, now).await;
        // A timer not yet on the read replica makes `attach_verdict` return `Ok` unsettled: an
        // inherited gap, accepted.
        if let Err(e) = escalation::attach_verdict(org_id, subject, verdict, grade, now).await {
            log::warn!("[RCA] could not forward the verdict to {subject}: {e}");
            skip(org_id, subject, now).await;
        }
    }
}

/// Each record gets the report, then goes on as it would without an analysis: the agreed advice
/// is to quiet the page, which a reuse never does.
async fn report_only(org_id: &str, pending: &[SubjectRef], report: &str) {
    let now = now_micros();
    for subject in pending {
        persist_report(org_id, subject, report, now).await;
        skip(org_id, subject, now).await;
    }
}

async fn persist_report(org_id: &str, subject: &SubjectRef, report: &str, now: i64) {
    match infra::table::oncall_responses::get_by_subject(org_id, subject).await {
        Ok(Some(response)) => {
            let put =
                infra::table::oncall_response_reports::put(org_id, &response.id, report, None, now);
            if let Err(e) = put.await {
                log::warn!("[RCA] could not persist report for {}: {e}", response.id);
            }
        }
        Ok(None) => log::warn!("[RCA] no record for {subject}; report not persisted"),
        Err(e) => log::warn!("[RCA] could not look up record for {subject}: {e}"),
    }
}

/// No answer is coming, so no record goes on holding its page.
async fn release(org_id: &str, pending: &[SubjectRef]) {
    let now = now_micros();
    for subject in pending {
        skip(org_id, subject, now).await;
    }
}

async fn skip(org_id: &str, subject: &SubjectRef, now: i64) {
    if let Err(e) = escalation::skip_analysis(org_id, subject, now).await {
        log::warn!("[RCA] could not release the triage hold on {subject}: {e}");
    }
}

fn report(same_as: &[Prior], cause: &str) -> String {
    let n = same_as.len();
    let (earlier, them, cause_label) = match n {
        1 => (
            "The last investigation of this alert's pages found this cause".to_string(),
            "it",
            "Cause",
        ),
        n => (
            format!(
                "The last {n} investigations of this alert's pages agreed on the paging advice"
            ),
            "them",
            "Cause (from the newest of them; their causes were not compared)",
        ),
    };
    let mut out = format!(
        "## {}\n\n{earlier}, and nothing changed since: no deploy or service-version change and \
         no config edit to the alert or its streams. This page was re-checked against {them} \
         instead of being investigated again.\n\n**{cause_label}:** {cause}\n\n**Matched \
         investigations:**\n\n",
        same_as_title(n)
    );
    for p in same_as.iter().take(LINKS_SHOWN) {
        let at = chrono::DateTime::from_timestamp_micros(p.started_at)
            .map(|t| t.format("%Y-%m-%d %H:%M UTC").to_string())
            .unwrap_or_default();
        out.push_str(&format!("- Investigation of {at}, run {}\n", p.run_id));
    }
    if n > LINKS_SHOWN {
        out.push_str(&format!("- and {} more\n", n - LINKS_SHOWN));
    }
    out
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use config::meta::{
        alerts::rca_runs::RcaRun,
        oncall::{AnalysisStatus, ResponderRole, SubjectType},
        triggers::{Trigger, TriggerModule, TriggerStatus},
    };
    use infra::table::entity::{
        oncall_overrides, oncall_policies, oncall_response_events, oncall_response_reports,
        oncall_schedules, oncall_team_members, oncall_teams, rca_runs as run_rows,
    };
    use o2_enterprise::enterprise::{
        autoobserve::{
            context::ChangeKind,
            contract::{Confidence as Link, EntityRef},
            names::{dims, kinds},
        },
        oncall::escalation::EscalationTriggerData,
    };
    use sea_orm::{ColumnTrait, ConnectionTrait, EntityTrait, QueryFilter, Schema};
    use serde_json::json;

    use super::*;
    use crate::alerts::rca_runs::tests::{db, hold_status};

    const HOUR_US: i64 = 3_600_000_000;
    const NOW: i64 = 1_800_000_000_000_000;
    const FIRING: AlertPriority = AlertPriority::P4;
    const POLICY: Policy = Policy {
        runs: 3,
        max_age_us: 24 * HOUR_US,
    };

    fn record(advice: &str, band: &str, outcome: &str, suspect: bool) -> RcaRunRecord {
        let mut verdict = json!({
            "probable_cause": "Internet scanners probing admin ports",
            "confidence": band,
            "page_recommendation": {"action": advice, "reason": "baseline"},
            "report_ref": "",
        });
        if suspect {
            verdict["suspect_change"] =
                json!({"kind": "deploy", "reference": "pr-1", "occurred_at": 1});
        }
        serde_json::from_value(json!({
            "schema_version": 1,
            "verdict": verdict,
            "grade": {"band": band, "claimed": band, "graded": band},
            "outcome": outcome,
        }))
        .unwrap()
    }

    fn good(advice: &str) -> RcaRunRecord {
        record(advice, "medium", "root_cause_identified", false)
    }

    fn suggesting(advice: &str, priority: AlertPriority) -> RcaRunRecord {
        let mut record = good(advice);
        let verdict = record.verdict.as_mut().unwrap();
        verdict.page_recommendation.severity_suggestion = Some(priority);
        record
    }

    fn prior(n: usize, hours: i64, record: Option<RcaRunRecord>) -> Prior {
        Prior {
            run_id: format!("run{n}"),
            started_at: NOW - hours * HOUR_US,
            record,
        }
    }

    /// Three priors, newest first, one hour apart.
    fn priors_of(advice: [&str; 3]) -> Vec<Prior> {
        advice
            .iter()
            .enumerate()
            .map(|(i, a)| prior(i, 1 + i as i64, Some(good(a))))
            .collect()
    }

    /// Three priors of `advice`, each suggesting `priority`.
    fn priors_suggesting(advice: &str, priority: AlertPriority) -> Vec<Prior> {
        let mut priors = priors_of([advice; 3]);
        for p in &mut priors {
            p.record = Some(suggesting(advice, priority));
        }
        priors
    }

    fn deploy() -> ChangeRecord {
        ChangeRecord {
            provider: String::new(),
            kind: ChangeKind::Deploy,
            at: 1,
            until: None,
            actor: None,
            subject: EntityRef::new(kinds::STREAM, &[(dims::STREAM_NAME, "vpc_flow")]),
            subject_name: "vpc_flow".to_string(),
            affects: Vec::new(),
            link: Link::Exact,
            count: None,
            facts: BTreeMap::new(),
            needs: None,
            open: None,
        }
    }

    fn groups(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    #[test]
    fn a_page_is_reused_only_when_the_newest_runs_agree_and_are_usable_and_recent() {
        let with = |i: usize, record: Option<RcaRunRecord>| {
            let mut priors = priors_of(["downgrade"; 3]);
            priors[i].record = record;
            priors
        };
        let with_page = |i: usize, record: RcaRunRecord| {
            let mut priors = priors_of(["page"; 3]);
            priors[i].record = Some(record);
            priors
        };
        let mut aged = priors_of(["downgrade"; 3]);
        aged[0].started_at = NOW - 25 * HOUR_US;
        let mut aged_and_split = priors_of(["downgrade", "page", "downgrade"]);
        aged_and_split[0].started_at = NOW - 25 * HOUR_US;
        let one = Policy { runs: 1, ..POLICY };
        let cases = [
            (
                "agree on page",
                priors_of(["page"; 3]),
                POLICY,
                "reused_verdict",
            ),
            (
                "agree on downgrade",
                priors_of(["downgrade"; 3]),
                POLICY,
                "reused_report_only",
            ),
            (
                "agree on suppress",
                priors_of(["suppress"; 3]),
                POLICY,
                "reused_report_only",
            ),
            (
                "one run when one suffices",
                priors_of(["page"; 3])[..1].to_vec(),
                one,
                "reused_verdict",
            ),
            (
                "reuse is off",
                priors_of(["page"; 3]),
                Policy { runs: 0, ..POLICY },
                "full_no_prior",
            ),
            ("no run yet", Vec::new(), POLICY, "full_no_prior"),
            (
                "two runs of three",
                priors_of(["page"; 3])[..2].to_vec(),
                POLICY,
                "full_no_prior",
            ),
            ("the newest is a day old", aged, POLICY, "full_aged"),
            ("old, and split", aged_and_split, POLICY, "full_aged"),
            (
                "a page that promotes",
                priors_suggesting("page", AlertPriority::P3),
                POLICY,
                "reused_verdict",
            ),
            (
                "a page only the newest promotes",
                with_page(0, suggesting("page", AlertPriority::P3)),
                POLICY,
                "full_unusable",
            ),
            (
                "a quiet verdict that promotes",
                priors_suggesting("downgrade", AlertPriority::P3),
                POLICY,
                "full_unusable",
            ),
            (
                "a quiet verdict that suggests no higher",
                priors_suggesting("downgrade", AlertPriority::P4),
                POLICY,
                "reused_report_only",
            ),
            (
                "same action, only the newest suggests",
                with(0, Some(suggesting("downgrade", AlertPriority::P4))),
                POLICY,
                "full_unusable",
            ),
            (
                "they disagree",
                priors_of(["page", "downgrade", "page"]),
                POLICY,
                "full_unusable",
            ),
            (
                "a low grade",
                with(
                    1,
                    Some(record("downgrade", "low", "root_cause_identified", false)),
                ),
                POLICY,
                "full_unusable",
            ),
            (
                "a suspect change",
                with(
                    2,
                    Some(record("downgrade", "medium", "root_cause_identified", true)),
                ),
                POLICY,
                "full_unusable",
            ),
            (
                "no root cause",
                with(
                    1,
                    Some(record("downgrade", "medium", "inconclusive", false)),
                ),
                POLICY,
                "full_unusable",
            ),
            (
                "a run with no record",
                with(0, None),
                POLICY,
                "full_unusable",
            ),
        ];
        for (name, priors, policy, label) in cases {
            let ids: Vec<String> = priors.iter().map(|p| p.run_id.clone()).collect();
            let decision = decide(priors, policy, FIRING, NOW);
            assert_eq!(decision.label(), label, "{name}");
            if let Decision::Reuse { same_as, .. } = decision {
                let same: Vec<String> = same_as.into_iter().map(|p| p.run_id).collect();
                assert_eq!(same, ids, "{name}: newest first");
            }
        }
    }

    #[test]
    fn a_reuse_survives_only_a_change_read_that_found_nothing() {
        let ok = || vec![(Checked::Ok, vec![]), (Checked::Ok, vec![])];
        let cases = [
            ("nothing changed", Some(ok()), "reused_verdict"),
            (
                "a deploy since",
                Some(vec![(Checked::Ok, vec![deploy()]), (Checked::Ok, vec![])]),
                "full_changed",
            ),
            (
                "the audit trail is off",
                Some(vec![(Checked::Ok, vec![]), (Checked::Off, vec![])]),
                "full_changed",
            ),
            ("no single stream", None, "full_changed"),
        ];
        for (name, changes, label) in cases {
            let reuse = decide(priors_of(["page"; 3]), POLICY, FIRING, NOW);
            assert_eq!(settle(reuse, changes.as_deref()).label(), label, "{name}");
        }
        let aged = Decision::Full(FullReason::Aged);
        assert_eq!(settle(aged, None).label(), "full_aged", "a full run stays");
    }

    #[test]
    fn the_key_is_the_alert_its_priority_every_group_and_the_teams_it_paged() {
        let (a, b, c) = (
            groups(&[("service", "a")]),
            groups(&[("service", "b")]),
            groups(&[("service", "c")]),
        );
        let (ab, ba, ac, aa) = (
            [a.clone(), b.clone()],
            [b, a.clone()],
            [a.clone(), c],
            [a.clone(), a.clone()],
        );
        let only_a = std::slice::from_ref(&a);
        let t1 = [Some("t1")];
        let base = key("al", AlertPriority::P2, &ab, &t1);
        assert_eq!(base, r#"["al","P2",["service=a","service=b"],["t1"]]"#);
        assert_eq!(base, key("al", AlertPriority::P2, &ba, &t1), "group order");
        assert_eq!(
            key("al", AlertPriority::P2, only_a, &[Some("t2"), Some("t1")]),
            key("al", AlertPriority::P2, only_a, &[Some("t1"), Some("t2")]),
            "team order"
        );
        for (name, other) in [
            ("alert", key("al2", AlertPriority::P2, &ab, &t1)),
            ("priority", key("al", AlertPriority::P3, &ab, &t1)),
            ("a group fewer", key("al", AlertPriority::P2, only_a, &t1)),
            (
                "the same first group, another second",
                key("al", AlertPriority::P2, &ac, &t1),
            ),
            (
                "only the owning team",
                key("al", AlertPriority::P2, &ab, &[Some("t2")]),
            ),
            (
                "another team too",
                key("al", AlertPriority::P2, &ab, &[Some("t1"), None]),
            ),
        ] {
            assert_ne!(base, other, "{name}");
        }
        assert_ne!(
            key("al", AlertPriority::P2, &aa, &t1),
            key("al", AlertPriority::P2, only_a, &t1),
            "duplicates are kept"
        );
    }

    #[test]
    fn only_an_identity_that_names_every_row_can_key_a_reuse() {
        let (a, b) = (groups(&[("service", "a")]), groups(&[("service", "b")]));
        let both = [a.clone(), b];
        assert!(keyed_groups(&both, 2).is_some(), "one group per row");
        assert!(
            keyed_groups(std::slice::from_ref(&a), 1).is_some(),
            "a single row"
        );
        assert!(
            keyed_groups(std::slice::from_ref(&a), 3).is_none(),
            "a non-multi alert read only its first row"
        );
        assert!(
            keyed_groups(&[a, HashMap::new()], 2).is_none(),
            "a row with no identity"
        );
        assert!(keyed_groups(&[], 0).is_none(), "no identity at all");
    }

    #[tokio::test]
    async fn a_priority_that_pages_nobody_is_never_reused() {
        for priority in [AlertPriority::P4, AlertPriority::P5] {
            let mut alert = Alert::default();
            alert.priority = Some(priority);
            let decision = plan("org", &alert, "al", "k").await;
            assert_eq!(decision.label(), "full_unpaged", "{priority:?}");
        }
    }

    fn org() -> String {
        format!("reuse_{}", runs_table::new_run_id().to_lowercase())
    }

    async fn oncall_tables() {
        let conn = infra::db::get_orm_client_rw().await;
        let backend = conn.get_database_backend();
        let schema = Schema::new(backend);
        for mut table in [
            schema.create_table_from_entity(oncall_response_reports::Entity),
            schema.create_table_from_entity(oncall_response_events::Entity),
            schema.create_table_from_entity(oncall_policies::Entity),
            schema.create_table_from_entity(oncall_schedules::Entity),
            schema.create_table_from_entity(oncall_team_members::Entity),
            schema.create_table_from_entity(oncall_overrides::Entity),
            schema.create_table_from_entity(oncall_teams::Entity),
        ] {
            conn.execute(backend.build(table.if_not_exists()))
                .await
                .unwrap();
        }
    }

    /// An open on-call record of the alert whose ladder waits for this analysis.
    async fn hold_alert_page(org_id: &str, alert_id: &str) -> (SubjectRef, String) {
        let subject = SubjectRef::new(SubjectType::Alert, alert_id, 1);
        let record = infra::table::oncall_responses::open(
            org_id,
            &subject,
            None,
            2,
            None,
            ResponderRole::Owner,
            infra::table::oncall_responses::Provenance::default(),
        )
        .await
        .unwrap();
        let mut data = EscalationTriggerData::none();
        data.analysis.status = AnalysisStatus::Pending;
        infra::scheduler::push(Trigger {
            org: org_id.to_string(),
            module: TriggerModule::OncallEscalation,
            module_key: record.id.clone(),
            next_run_at: now_micros() + HOUR_US,
            status: TriggerStatus::Waiting,
            data: data.write(),
            ..Default::default()
        })
        .await
        .unwrap();
        (subject, record.id)
    }

    async fn alert_runs(org_id: &str, alert_id: &str) -> Vec<RcaRun> {
        run_rows::Entity::find()
            .filter(run_rows::Column::OrgId.eq(org_id))
            .filter(run_rows::Column::SubjectId.eq(alert_id))
            .all(infra::db::get_orm_client_rw().await)
            .await
            .unwrap()
            .into_iter()
            .map(runs_table::to_run)
            .collect()
    }

    fn total(org_id: &str, label: &str) -> u64 {
        config::metrics::RCA_ALERT_REUSE_TOTAL
            .with_label_values(&[org_id, label])
            .get()
    }

    fn full_run(org_id: &str, alert_id: &str, key: &str) -> StartRun {
        StartRun {
            org_id: org_id.to_string(),
            subject: RunSubject::Alert {
                alert_id: alert_id.to_string(),
                incident_id: None,
            },
            trigger: RunTrigger::OncallPage,
            mode: RunMode::Fresh,
            started_by: "system".to_string(),
            guidance: None,
            skip_cooldown: true,
            oncall_subjects: None,
            context_used: Some(json!({ "reuse_key": key })),
        }
    }

    async fn full_run_done(org_id: &str, alert_id: &str, key: &str, trigger: RunTrigger) {
        let req = StartRun {
            trigger,
            ..full_run(org_id, alert_id, key)
        };
        let StartOutcome::Started { run_id } = start_run(req).await.unwrap() else {
            panic!("the run did not start");
        };
        let patch = RunUpdate {
            result: Some(serde_json::to_value(good("page")).unwrap()),
            ..Default::default()
        };
        assert!(
            complete_run(org_id, &run_id, "report", patch)
                .await
                .unwrap()
        );
    }

    #[tokio::test]
    async fn priors_are_the_alerts_completed_full_page_runs_of_the_key() {
        let _db = db().await;
        let org = org();
        full_run_done(&org, "al_1", "k1", RunTrigger::OncallPage).await;
        full_run_done(&org, "al_1", "other", RunTrigger::OncallPage).await;
        full_run_done(&org, "al_1", "k1", RunTrigger::Manual).await;
        full_run_done(&org, "al_2", "k1", RunTrigger::OncallPage).await;
        let recheck = StartRun {
            mode: RunMode::Recheck,
            ..full_run(&org, "al_1", "k1")
        };
        assert!(matches!(
            start_run(recheck).await.unwrap(),
            StartOutcome::Started { .. }
        ));
        full_run_done(&org, "al_1", "k1", RunTrigger::OncallPage).await;
        let live = start_run(full_run(&org, "al_1", "k1")).await.unwrap();
        assert!(matches!(live, StartOutcome::Started { .. }));

        let all = alert_runs(&org, "al_1").await;
        let both: Vec<String> = all
            .iter()
            .filter(|r| {
                r.state == RunState::Completed
                    && r.trigger == RunTrigger::OncallPage
                    && r.mode == RunMode::Fresh
                    && r.context_used
                        .as_ref()
                        .is_some_and(|c| c["reuse_key"] == "k1")
            })
            .map(|r| r.run_id.clone())
            .collect();
        assert_eq!(both.len(), 2);
        let found = priors(&org, "al_1", "k1", 3).await.unwrap();
        let mut ids: Vec<String> = found.iter().map(|p| p.run_id.clone()).collect();
        assert!(found.iter().all(|p| p.record.is_some()));
        assert!(found[0].started_at > found[1].started_at, "newest first");
        ids.sort();
        let mut want = both.clone();
        want.sort();
        assert_eq!(ids, want);
        assert_eq!(priors(&org, "al_1", "k1", 1).await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn a_reused_page_run_delivers_its_verdict_and_completes_free() {
        let _db = db().await;
        oncall_tables().await;
        let org = org();
        let (subject, record_id) = hold_alert_page(&org, "al_1").await;
        assert_eq!(hold_status(&org, &record_id).await, AnalysisStatus::Pending);

        let same_as = priors_of(["page"; 3]);
        let pending = [subject.clone()];
        assert!(
            write(&org, "al_1", "k1", &pending, &same_as, true)
                .await
                .unwrap()
        );

        let runs = alert_runs(&org, "al_1").await;
        let [run] = runs.as_slice() else {
            panic!("one row, got {}", runs.len())
        };
        assert_eq!(
            (run.state, run.mode, run.trigger),
            (
                RunState::Completed,
                RunMode::Recheck,
                RunTrigger::OncallPage
            )
        );
        assert_eq!(run.stats.as_ref().and_then(|s| s.credits), Some(0.0));
        assert_eq!(
            run.context_used,
            Some(json!({"reuse_key": "k1", "same_as": ["run0", "run1", "run2"]}))
        );
        assert_eq!(run.oncall_subjects, serde_json::to_value(&pending).ok());
        let report = run.report.clone().unwrap();
        assert!(
            report.starts_with("## Same paging advice as the last 3 investigations"),
            "{report}"
        );
        assert!(report.contains("agreed on the paging advice"), "{report}");
        assert!(
            report.contains("run0") && report.contains("run2"),
            "{report}"
        );
        let stored: RcaRunRecord = serde_json::from_value(run.result.clone().unwrap()).unwrap();
        let verdict = stored.verdict.unwrap();
        assert!(
            verdict
                .probable_cause
                .starts_with("Reused from the latest investigation: "),
            "{}",
            verdict.probable_cause
        );
        assert_eq!(verdict.report_ref, format!("al_1/rca/{}", run.run_id));
        let row = infra::table::oncall_response_reports::get(&org, &record_id)
            .await
            .unwrap()
            .expect("the record has the report");
        assert_eq!(row.report, report);
        assert_eq!(
            hold_status(&org, &record_id).await,
            AnalysisStatus::Complete
        );
        assert_eq!(total(&org, "reused_verdict"), 1);
    }

    #[tokio::test]
    async fn a_reused_downgrade_attaches_only_the_report_and_releases_the_page() {
        let _db = db().await;
        oncall_tables().await;
        let org = org();
        let (subject, record_id) = hold_alert_page(&org, "al_1").await;

        let same_as = priors_of(["downgrade"; 3]);
        assert!(
            write(&org, "al_1", "k1", &[subject], &same_as, false)
                .await
                .unwrap()
        );

        let runs = alert_runs(&org, "al_1").await;
        assert_eq!(runs.len(), 1);
        assert_eq!(runs[0].state, RunState::Completed);
        let row = infra::table::oncall_response_reports::get(&org, &record_id)
            .await
            .unwrap()
            .expect("the record has the report");
        assert_eq!(Some(row.report), runs[0].report);
        assert_eq!(hold_status(&org, &record_id).await, AnalysisStatus::Skipped);
        assert_eq!(total(&org, "reused_report_only"), 1);
    }

    #[tokio::test]
    async fn a_live_full_run_of_the_key_refuses_the_reuse_and_writes_nothing() {
        let _db = db().await;
        oncall_tables().await;
        let org = org();
        let (subject, record_id) = hold_alert_page(&org, "al_1").await;
        let live = start_run(full_run(&org, "al_1", "k1")).await.unwrap();
        assert!(matches!(live, StartOutcome::Started { .. }));

        let same_as = priors_of(["page"; 3]);
        let wrote = write(&org, "al_1", "k1", &[subject], &same_as, true).await;
        assert!(!wrote.unwrap(), "the caller releases the record");

        assert_eq!(alert_runs(&org, "al_1").await.len(), 1);
        assert_eq!(hold_status(&org, &record_id).await, AnalysisStatus::Pending);
        assert_eq!(
            (total(&org, IN_FLIGHT), total(&org, "reused_verdict")),
            (1, 0)
        );
    }

    #[tokio::test]
    async fn a_verdict_the_ladder_cannot_record_still_releases_the_page_hold() {
        let _db = db().await;
        oncall_tables().await;
        let org = org();
        let (subject, record_id) = hold_alert_page(&org, "al_1").await;
        let conn = infra::db::get_orm_client_rw().await;
        let trigger = format!("rca_alert_reuse_no_events_{org}");
        conn.execute_unprepared(&format!(
            "CREATE TRIGGER {trigger} BEFORE INSERT ON oncall_response_events \
             WHEN NEW.response_id = '{record_id}' \
             BEGIN SELECT RAISE(ABORT, 'the test refused this write'); END"
        ))
        .await
        .unwrap();

        let same_as = priors_of(["page"; 3]);
        let wrote = write(&org, "al_1", "k1", &[subject], &same_as, true).await;
        conn.execute_unprepared(&format!("DROP TRIGGER {trigger}"))
            .await
            .unwrap();
        assert!(wrote.unwrap());

        let runs = alert_runs(&org, "al_1").await;
        assert_eq!(runs.len(), 1);
        assert_eq!(runs[0].state, RunState::Completed);
        assert_eq!(hold_status(&org, &record_id).await, AnalysisStatus::Skipped);
    }

    #[tokio::test]
    async fn a_refused_completion_fails_the_run_and_releases_the_record() {
        let _db = db().await;
        oncall_tables().await;
        let org = org();
        let (subject, record_id) = hold_alert_page(&org, "al_1").await;
        let conn = infra::db::get_orm_client_rw().await;
        let trigger = format!("rca_alert_reuse_refuse_{org}");
        conn.execute_unprepared(&format!(
            "CREATE TRIGGER {trigger} BEFORE UPDATE OF report ON rca_runs \
             WHEN NEW.org_id = '{org}' \
             BEGIN SELECT RAISE(ABORT, 'the test refused this write'); END"
        ))
        .await
        .unwrap();

        let same_as = priors_of(["page"; 3]);
        let wrote = write(&org, "al_1", "k1", &[subject], &same_as, true).await;
        conn.execute_unprepared(&format!("DROP TRIGGER {trigger}"))
            .await
            .unwrap();
        assert!(wrote.is_err());

        let runs = alert_runs(&org, "al_1").await;
        let [run] = runs.as_slice() else {
            panic!("one row, got {}", runs.len())
        };
        assert_eq!(run.state, RunState::Failed);
        assert_eq!(
            run.error.as_ref().map(|e| e.code.as_str()),
            Some(ERROR_SAVE_FAILED)
        );
        assert_ne!(hold_status(&org, &record_id).await, AnalysisStatus::Pending);
    }
}
