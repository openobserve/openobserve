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

//! Run evidence: a stream copy of each step and of the run's end, and the outcome summary the
//! system builds from the step rows.

use std::collections::BTreeMap;

use config::meta::autoresolve::{
    AUTORESOLVE_RUNS_STREAM, PlanInput, RunState, StepState, Verdict, name_list,
    plans_refused_text, redacted_text,
};
use infra::table::entity::{autoresolve_runs, autoresolve_steps};
use sea_orm::ConnectionTrait;
use serde_json::{Value, json};

use crate::ingestion::feature_writer::{self, FeatureWriter, GrpcTransport};

/// One long tool name must not crowd the other steps out of a Slack line.
const MAX_NAME_CHARS: usize = 60;
const CANNOT_ACT: &str = "None of this run's MCPs can do this, so nothing was changed.";
const CANNOT_ACT_AFTER_STEPS: &str = "None of this run's MCPs can do what is still needed.";
const PLANS_REFUSED: &str =
    "The agent's plans did not pass OpenObserve's checks, so nothing was changed.";

/// Why a run ended on a plan with no option: no MCP of the run can make the fix, or OpenObserve
/// refused every plan the agent made.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum NoFix {
    No,
    CannotAct,
    PlansRefused,
}

/// The step rows are the record, so a failed write is only logged. `result_raw` and the
/// connection fingerprint never leave the row.
pub(crate) async fn write_step(
    org: &str,
    run: &autoresolve_runs::Model,
    step: &autoresolve_steps::Model,
) {
    write_record(org, step_record(run, step)).await;
}

/// "2 of 3 approved steps ran: a and b. Failed: c.", naming failed, held and not-run steps;
/// `no_fix` says why its last plan had no option.
pub(crate) fn system_summary(
    steps: &[autoresolve_steps::Model],
    prior_verdict: Option<&str>,
    no_fix: NoFix,
) -> String {
    let approved = approved_steps(steps);
    let cannot_act = no_fix == NoFix::CannotAct;
    if approved.is_empty() {
        match no_fix {
            NoFix::CannotAct => return CANNOT_ACT.to_string(),
            NoFix::PlansRefused => return PLANS_REFUSED.to_string(),
            NoFix::No => {}
        }
    }
    let named: Vec<_> = counted_names(&approved)
        .into_iter()
        .zip(approved.iter().map(|s| outcome_label(s)))
        .collect();
    let names = |label: Option<&str>| -> Vec<String> {
        named
            .iter()
            .filter(|(_, l)| *l == label)
            .map(|(name, _)| name.clone())
            .collect()
    };
    let held: Vec<String> = steps
        .iter()
        .filter(|s| step_state(s) == Some(StepState::Held))
        .filter(|s| {
            !approved
                .iter()
                .any(|a| a.tool == s.tool && a.args_hash == s.args_hash)
        })
        .map(step_name)
        .collect();
    let groups = [
        ("Failed", names(Some("Failed"))),
        ("Result unknown", names(Some("Result unknown"))),
        ("Did not run", names(Some("Did not run"))),
        ("Held, not in the approved plan", held),
    ];
    let mut parts = vec![headline(&names(None), approved.len())];
    for (label, group) in groups {
        if !group.is_empty() {
            parts.push(format!("{label}: {}.", name_list(&group)));
        }
    }
    if cannot_act {
        parts.push(CANNOT_ACT_AFTER_STEPS.to_string());
    }
    if prior_verdict == Some(Verdict::Worse.as_str()) {
        parts.push("An earlier attempt in this run made things worse.".to_string());
    }
    parts.join(" ")
}

/// A run that ended `no_change` on a plan with no option, only a missing capability.
pub(crate) fn cannot_act(state: &str, plan: Option<&str>) -> bool {
    no_fix(state, plan) == NoFix::CannotAct
}

/// Why a `no_change` run's plan has no option; [NoFix::No] for every other run.
pub(crate) fn no_fix(state: &str, plan: Option<&str>) -> NoFix {
    if state != RunState::NoChange.as_str() {
        return NoFix::No;
    }
    let plan = plan.and_then(|p| serde_json::from_str::<PlanInput>(p).ok());
    match plan
        .filter(|p| p.options.is_empty())
        .and_then(|p| p.missing_capability)
    {
        Some(missing) if plans_refused_text(&missing) => NoFix::PlansRefused,
        Some(_) => NoFix::CannotAct,
        None => NoFix::No,
    }
}

/// An approved run that ended `no_change` before any step of its plan was sent: its execute turn
/// re-read the symptom and found the change no longer needed.
pub(crate) fn no_longer_needed(state: &str, chosen_option: Option<&str>, sent: bool) -> bool {
    state == RunState::NoChange.as_str() && chosen_option.is_some() && !sent
}

/// Whether a step of the run's current revision was sent to its MCP.
pub(crate) fn plan_sent(run: &autoresolve_runs::Model, steps: &[autoresolve_steps::Model]) -> bool {
    steps
        .iter()
        .any(|s| s.revision == run.revision && s.consumed_at_us.is_some())
}

pub(crate) async fn finish_run(org: &str, run_id: &str) {
    finish_run_with(infra::db::get_orm_client_rw().await, org, run_id).await;
}

/// The run-end record of a run in a terminal state; it changes no state.
pub(crate) async fn finish_run_with<C: ConnectionTrait>(conn: &C, org: &str, run_id: &str) {
    let run = match infra::table::autoresolve_runs::get_with(conn, org, run_id).await {
        Ok(Some(run)) => run,
        Ok(None) => {
            log::warn!("[autoresolve] run {run_id} of org {org} is gone; no run-end evidence");
            return;
        }
        Err(e) => {
            log::error!("[autoresolve] run-end evidence for run {run_id} of org {org}: {e}");
            return;
        }
    };
    if !RunState::parse(&run.state).is_some_and(|s| s.is_terminal()) {
        log::warn!(
            "[autoresolve] run {run_id} of org {org} is {}, not ended; no run-end evidence",
            run.state
        );
        return;
    }
    let steps = match infra::table::autoresolve_steps::list_for_run_with(conn, org, run_id).await {
        Ok(steps) => steps,
        Err(e) => {
            log::error!("[autoresolve] run-end evidence for run {run_id} of org {org}: {e}");
            return;
        }
    };
    let no_fix = no_fix(&run.state, run.plan.as_deref());
    let summary = system_summary(&steps, run.prior_verdict.as_deref(), no_fix);
    let not_needed = no_longer_needed(
        &run.state,
        run.chosen_option_id.as_deref(),
        plan_sent(&run, &steps),
    );
    write_record(org, run_end_record(&run, &summary, not_needed)).await;
}

/// The audit line for a connection a person added to a run so it could plan again.
pub(crate) async fn write_connection_added(org: &str, run_id: &str, name: &str, by: &str) {
    let record = json!({
        "record": "connection_added",
        "run_id": run_id,
        "connection_name": name,
        "added_by": by.trim().to_lowercase(),
    });
    write_record(org, record).await;
}

// Nested JSON would add a stream column per model-chosen key, so values are stored as text.
fn step_record(run: &autoresolve_runs::Model, step: &autoresolve_steps::Model) -> Value {
    json!({
        "record": "step",
        "run_id": step.run_id,
        "step_id": step.id,
        "revision": step.revision,
        "seq": step.seq,
        "connection_name": step.connection_name,
        "tool": step.tool,
        "state": step.state,
        "args_hash": step.args_hash,
        "arguments": redacted_text(&step.arguments),
        "result": step.result.as_deref().map(redacted_text),
        "approved_by": run.approved_by,
    })
}

fn run_end_record(run: &autoresolve_runs::Model, summary: &str, no_longer_needed: bool) -> Value {
    json!({
        "record": "run_end",
        "run_id": run.id,
        "autoresolve_id": run.autoresolve_id,
        "alert_id": run.alert_id,
        "incident_id": run.incident_id,
        "state": run.state,
        "revision": run.revision,
        "trigger_kind": run.trigger_kind,
        "requester": run.requester,
        "approved_by": run.approved_by,
        "declined_by": run.declined_by,
        "approval_channel": run.approval_channel,
        "outcome_verdict": run.outcome_verdict,
        "prior_verdict": run.prior_verdict,
        "summary": summary,
        "no_longer_needed": no_longer_needed,
        "error": run.error.as_deref().map(redacted_text),
        "created_at_us": run.created_at_us,
        "ended_at_us": run.ended_at_us,
    })
}

async fn write_record(org: &str, record: Value) {
    let token = match feature_writer::token(FeatureWriter::AutoResolve, org).await {
        Ok(token) => token,
        Err(e) => {
            log::error!("[autoresolve] evidence for org {org} was not written: {e}");
            return;
        }
    };
    let data = match serde_json::to_vec(&[record]) {
        Ok(data) => data,
        Err(e) => {
            log::error!("[autoresolve] evidence for org {org} was not encoded: {e}");
            return;
        }
    };
    if let Err(e) =
        feature_writer::write(&GrpcTransport, &token, AUTORESOLVE_RUNS_STREAM, data).await
    {
        log::error!("[autoresolve] evidence for org {org} was not written: {e}");
    }
}

// A hold keeps the approval fingerprint and (seq, tool, args_hash) on the rows it supersedes or
// copies, but a replan after `worse` restarts seqs, so that triple, not seq, names a step.
fn approved_steps(steps: &[autoresolve_steps::Model]) -> Vec<&autoresolve_steps::Model> {
    let mut by_call: BTreeMap<(i32, &str, &str), (i32, &autoresolve_steps::Model)> =
        BTreeMap::new();
    for step in steps
        .iter()
        .filter(|s| s.option_id.is_some() && s.connection_fingerprint.is_some())
    {
        let key = (step.seq, step.tool.as_str(), step.args_hash.as_str());
        let (first, kept) = by_call.entry(key).or_insert((step.revision, step));
        *first = (*first).min(step.revision);
        if step.revision > kept.revision {
            *kept = step;
        }
    }
    let mut kept: Vec<_> = by_call.into_values().collect();
    kept.sort_by_key(|(first, step)| (*first, step.seq));
    kept.into_iter().map(|(_, step)| step).collect()
}

/// `None` for a step that ran to done, else the group the summary lists it under.
fn outcome_label(step: &autoresolve_steps::Model) -> Option<&'static str> {
    match step_state(step) {
        Some(StepState::Done) => None,
        Some(StepState::Failed) => Some("Failed"),
        Some(StepState::OutcomeUnknown | StepState::Running) => Some("Result unknown"),
        _ => Some("Did not run"),
    }
}

fn counted_names(approved: &[&autoresolve_steps::Model]) -> Vec<String> {
    let names: Vec<String> = approved.iter().map(|s| step_name(s)).collect();
    names
        .iter()
        .zip(approved)
        .map(|(name, step)| {
            if names.iter().filter(|n| *n == name).count() > 1 {
                format!("{name} (step {})", step.seq)
            } else {
                name.clone()
            }
        })
        .collect()
}

fn step_state(step: &autoresolve_steps::Model) -> Option<StepState> {
    StepState::parse(&step.state)
}

fn step_name(step: &autoresolve_steps::Model) -> String {
    let name = step
        .tool
        .split(['_', '-'])
        .filter(|w| !w.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    if name.chars().count() <= MAX_NAME_CHARS {
        return name;
    }
    let cut: String = name.chars().take(MAX_NAME_CHARS - 1).collect();
    format!("{cut}…")
}

fn headline(done: &[String], approved: usize) -> String {
    if approved == 0 {
        return "No approved steps ran.".to_string();
    }
    let noun = if approved == 1 { "step" } else { "steps" };
    if done.is_empty() {
        return format!("0 of {approved} approved {noun} ran.");
    }
    format!(
        "{} of {approved} approved {noun} ran: {}.",
        done.len(),
        name_list(done)
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn step(
        revision: i32,
        option: Option<&str>,
        seq: i32,
        tool: &str,
        state: StepState,
    ) -> autoresolve_steps::Model {
        let approved = !matches!(state, StepState::Proposed | StepState::Held);
        autoresolve_steps::Model {
            id: format!("s{revision}{seq}{tool}"),
            org: "demo-org".to_string(),
            run_id: "r1".to_string(),
            revision,
            option_id: option.map(str::to_string),
            seq,
            kind: "change".to_string(),
            connection_id: "c1".to_string(),
            connection_name: "github".to_string(),
            tool: tool.to_string(),
            arguments: "{}".to_string(),
            refs: "[]".to_string(),
            args_hash: String::new(),
            reason: String::new(),
            preview: None,
            tool_def_hash: String::new(),
            connection_fingerprint: approved.then(|| "fp".to_string()),
            state: state.as_str().to_string(),
            result: None,
            result_raw: None,
            error: None,
            consumed_at_us: None,
            finished_at_us: None,
            created_at_us: 0,
        }
    }

    fn unapproved(mut step: autoresolve_steps::Model) -> autoresolve_steps::Model {
        step.connection_fingerprint = None;
        step
    }

    #[test]
    fn system_summary_comes_from_step_rows() {
        use StepState::*;
        let a = Some("A");
        let held_rev1 = || {
            vec![
                step(1, a, 1, "create_branch", Done),
                step(1, a, 2, "open_pull_request", Superseded),
                step(1, a, 3, "merge", Superseded),
                step(1, None, 4, "force_push", Held),
            ]
        };
        let cases = [
            (
                "all done",
                None,
                NoFix::No,
                vec![
                    step(1, a, 1, "create_branch", Done),
                    step(1, a, 2, "open_pull_request", Done),
                    step(1, a, 3, "merge", Done),
                ],
                vec!["3 of 3", "create branch", "open pull request", "merge"],
                vec!["Failed", "Did not run", "Held", "earlier attempt"],
            ),
            (
                "step 2 failed",
                None,
                NoFix::No,
                vec![
                    step(1, a, 1, "create_branch", Done),
                    step(1, a, 2, "open_pull_request", Failed),
                    step(1, a, 3, "merge", NotRun),
                    unapproved(step(1, Some("B"), 1, "restart_pods", Superseded)),
                ],
                vec![
                    "1 of 3",
                    "create branch",
                    "Failed: open pull request",
                    "Did not run: merge",
                ],
                vec!["restart pods", "Held"],
            ),
            (
                "one held",
                None,
                NoFix::No,
                vec![
                    step(1, a, 1, "create_branch", Done),
                    step(1, a, 2, "open_pull_request", Superseded),
                    step(1, None, 3, "force_push", Held),
                    step(2, a, 1, "create_branch", Done),
                    step(2, a, 2, "open_pull_request", Proposed),
                    step(2, a, 3, "force_push", Proposed),
                ],
                vec![
                    "1 of 2",
                    "Did not run: open pull request",
                    "Held",
                    "force push",
                ],
                vec!["Failed"],
            ),
            (
                "hold then declined",
                None,
                NoFix::No,
                [
                    held_rev1(),
                    vec![
                        step(2, a, 1, "create_branch", Done),
                        unapproved(step(2, a, 2, "open_pull_request", NotRun)),
                        unapproved(step(2, a, 3, "merge", NotRun)),
                        unapproved(step(2, a, 4, "force_push", NotRun)),
                    ],
                ]
                .concat(),
                vec![
                    "1 of 3",
                    "create branch",
                    "Did not run: open pull request and merge",
                ],
                vec!["Failed"],
            ),
            (
                "hold then re-approved",
                None,
                NoFix::No,
                [
                    held_rev1(),
                    vec![
                        step(2, a, 1, "create_branch", Done),
                        step(2, a, 2, "open_pull_request", Done),
                        step(2, a, 3, "merge", Done),
                        step(2, a, 4, "force_push", Done),
                    ],
                ]
                .concat(),
                vec!["4 of 4", "force push"],
                vec!["Failed", "Did not run", "Held"],
            ),
            (
                "revert after worse",
                Some("worse"),
                NoFix::No,
                vec![
                    step(1, a, 1, "create_branch", Done),
                    step(1, a, 2, "open_pull_request", Done),
                    step(1, a, 3, "merge", Done),
                    step(2, a, 1, "revert_merge", Done),
                ],
                vec![
                    "4 of 4",
                    "merge and revert merge",
                    "An earlier attempt in this run made things worse.",
                ],
                vec!["Failed", "Did not run"],
            ),
            (
                "declined unapproved",
                None,
                NoFix::No,
                vec![
                    unapproved(step(1, a, 1, "create_branch", NotRun)),
                    unapproved(step(1, a, 2, "merge", NotRun)),
                ],
                vec!["No approved steps ran"],
                vec!["Did not run", "create branch"],
            ),
            (
                "same tool twice",
                None,
                NoFix::No,
                vec![
                    step(1, a, 1, "restart_pod", Done),
                    step(1, a, 2, "restart_pod", Done),
                ],
                vec!["2 of 2", "restart pod (step 1)", "restart pod (step 2)"],
                vec![],
            ),
            (
                "zero steps",
                None,
                NoFix::No,
                vec![],
                vec!["No", "steps"],
                vec![" of ", ":"],
            ),
            (
                "no option: no MCP can make the fix",
                None,
                NoFix::CannotAct,
                vec![unapproved(step(1, a, 1, "analyze_table", Superseded))],
                vec!["None of this run's MCPs can do this, so nothing was changed."],
                vec!["No approved steps ran", "analyze table"],
            ),
            (
                "no option after an earlier fix ran",
                None,
                NoFix::CannotAct,
                vec![step(1, a, 1, "restart_pod", Done)],
                vec![
                    "1 of 1",
                    "restart pod",
                    "None of this run's MCPs can do what is still needed.",
                ],
                vec!["nothing was changed"],
            ),
            (
                "no option: OpenObserve refused every plan",
                None,
                NoFix::PlansRefused,
                vec![],
                vec!["did not pass OpenObserve's checks, so nothing was changed."],
                vec!["None of this run's MCPs"],
            ),
        ];
        for (label, prior, no_fix, rows, present, absent) in cases {
            let summary = system_summary(&rows, prior, no_fix);
            for word in present {
                assert!(
                    summary.contains(word),
                    "{label}: {word:?} missing from {summary:?}"
                );
            }
            for word in absent {
                assert!(!summary.contains(word), "{label}: {word:?} in {summary:?}");
            }
        }
    }

    #[test]
    fn only_an_approved_no_change_end_before_any_step_was_sent_is_no_longer_needed() {
        #[rustfmt::skip]
        let cases = [
            ("the re-read found it fixed", "no_change", Some("A"), false, true),
            ("its steps ran, then the check", "no_change", Some("A"), true, false),
            ("never approved", "no_change", None, false, false),
            ("still proceeding", "proceeding", Some("A"), false, false),
        ];
        for (label, state, chosen, sent, want) in cases {
            assert_eq!(no_longer_needed(state, chosen, sent), want, "{label}");
        }
    }

    #[test]
    fn only_a_no_change_end_on_a_plan_without_an_option_cannot_act() {
        let option = json!({"title": "analyze orders", "recommended": true,
            "changes_production_directly": true, "tradeoffs": "", "reason": "", "steps": []});
        let plan = |options: Value, missing: Option<&str>| {
            json!({"options": options, "omitted_count": 0, "omitted_reason": null,
                "missing_capability": missing})
            .to_string()
        };
        let vacuum = Some("VACUUM public.orders");
        let refused = Some(
            "The agent could not make a plan this AutoResolve can carry out. Its plans did not \
             pass OpenObserve's checks.",
        );
        #[rustfmt::skip]
        let cases = [
            ("no option, a missing capability", "no_change", Some(plan(json!([]), vacuum)), true),
            ("the model's answer, no plan", "no_change", None, false),
            ("a plan with an option", "no_change", Some(plan(json!([option]), vacuum)), false),
            ("its replan failed", "failed", Some(plan(json!([]), vacuum)), false),
            ("its plans were refused", "no_change", Some(plan(json!([]), refused)), false),
        ];
        for (label, state, plan, want) in cases {
            assert_eq!(cannot_act(state, plan.as_deref()), want, "{label}");
        }
        let ended = no_fix("no_change", Some(plan(json!([]), refused)).as_deref());
        assert_eq!(ended, NoFix::PlansRefused);
    }

    #[tokio::test]
    async fn the_run_end_record_names_who_declined() {
        use infra::table::autoresolve_runs::{RunPatch, get_with, insert_with, set_state_with};

        use crate::autoresolve::test_support::{ORG, memory_db, new_run};
        let db = memory_db().await;
        insert_with(&db, new_run("r1")).await.unwrap();
        let patch = RunPatch {
            declined_by: Some("ada@example.com".into()),
            updated_at_us: 9,
            ..Default::default()
        };
        let from = [RunState::Investigating];
        set_state_with(&db, ORG, "r1", &from, RunState::Declined, patch)
            .await
            .unwrap();
        let run = get_with(&db, ORG, "r1").await.unwrap().unwrap();
        let record = run_end_record(&run, "", false);
        assert_eq!(record["declined_by"], "ada@example.com");
        let open = autoresolve_runs::Model {
            declined_by: None,
            ..run
        };
        assert_eq!(run_end_record(&open, "", false)["declined_by"], Value::Null);
    }

    #[tokio::test]
    async fn the_run_end_record_names_the_alert_or_the_incident_the_run_worked_on() {
        use infra::table::autoresolve_runs::{NewRun, insert_with};

        use crate::autoresolve::test_support::{memory_db, new_run};
        let db = memory_db().await;
        let on_alert = NewRun {
            alert_id: Some("a1".into()),
            ..new_run("r1")
        };
        let on_incident = NewRun {
            incident_id: Some("i1".into()),
            ..new_run("r2")
        };
        let subject = |record: Value| (record["alert_id"].clone(), record["incident_id"].clone());

        let run = insert_with(&db, on_alert).await.unwrap();
        let record = run_end_record(&run, "", false);
        assert_eq!(subject(record), (json!("a1"), Value::Null));
        let run = insert_with(&db, on_incident).await.unwrap();
        let record = run_end_record(&run, "", false);
        assert_eq!(subject(record), (Value::Null, json!("i1")));
    }
}
