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

use std::{collections::HashMap, str::FromStr, time::Instant};

use chrono::{DateTime, Duration, Utc};
use config::{
    cluster::LOCAL_NODE,
    get_config, ider,
    meta::{
        alerts::{
            TriggerCondition,
            composite::StaleChildPolicy,
            cron_fires_between,
            level::DeliveryDecision,
            next_cron_after,
            state::{ROLLUP_GROUP_KEY, apply_outcome},
        },
        audit::ObjectType,
        dashboards::reports::{ReportFrequency, ReportFrequencyType},
        pipeline::components::{DerivedStream, NodeData, PipelineSource},
        self_reporting::{
            error::{ErrorData, ErrorSource, PipelineError},
            usage::{RunOutcome, TriggerData, TriggerDataType},
        },
        stream::{StreamParams, StreamType},
        triggers::{ScheduledTriggerData, WindowLedger},
    },
    utils::{
        json,
        rand::get_rand_num_within,
        time::{now_micros, second_micros},
    },
};
use cron::Schedule;
use infra::{
    db::{get_orm_client_ro, get_orm_client_rw},
    scheduler::get_scheduler_max_retries,
};
use proto::cluster_rpc;
use sea_orm::{
    ColumnTrait, ConnectionTrait, EntityTrait, QueryFilter, QuerySelect, TransactionTrait,
};
use usage_reporting::publish_triggers_usage;

#[cfg(feature = "cloud")]
use crate::organization::is_org_in_free_trial_period;
use crate::{
    alerts::{
        alert::{
            AlertError, AlertExt, NotificationOutcome, get_alert_start_end_time, get_by_id_db,
            get_row_column_map, has_delivery_target, send_attempted,
        },
        derived_streams::{DerivedStreamExt, derived_stream_delay_micros},
    },
    dashboards::reports::{
        SendReport, TRIGGER_SOURCE_SCHEDULED, apply_send_result, record_run, run_row,
    },
    db::{self, alerts::alert::set_without_updating_trigger},
    ingestion::ingestion_service,
    pipeline::batch_execution::ExecutablePipeline,
};

/// How soon a blocked org's trigger is looked at again when its org's status cannot be read.
const UNREADABLE_ORG_RECHECK_MICROS: i64 = 60 * 1_000_000;
/// How soon a trigger held by a contract usage block is looked at again; a raised limit or a new
/// buffer lifts a block early, so the trigger must not sleep until the block's end.
const USAGE_BLOCK_RECHECK_MICROS: i64 = 5 * 60 * 1_000_000;
/// How soon a trigger held by a contract that leaves out its feature is looked at again; a
/// contract sync can restore the feature at any time.
#[cfg(feature = "cloud")]
const CONTRACT_DENIAL_RECHECK_MICROS: i64 = 5 * 60 * 1_000_000;
const DISABLED_PIPELINE_RECHECK_DAYS: i64 = 7;

/// One anomaly detection run as the trigger history records it, scheduled or manual.
pub(crate) struct AnomalyRunRecord {
    pub(crate) status: RunOutcome,
    pub(crate) error: Option<String>,
    pub(crate) success_response: Option<String>,
    pub(crate) gate_passed: bool,
    /// The downtime that muted the run's alert.
    pub(crate) downtime_id: Option<String>,
    pub(crate) start_us: i64,
    pub(crate) end_us: i64,
}

/// What a report trigger does after a failed attempt.
#[derive(Debug, PartialEq, Eq)]
enum RetryOutcome {
    Retry,
    Reschedule,
    FinishOnce,
}

/// What a derived stream trigger's key says about the stored pipeline.
enum TriggerKeyCheck {
    Current(config::meta::pipeline::Pipeline),
    /// The only trigger of a renamed pipeline: it runs, then moves to this full key.
    MoveAfterRun(config::meta::pipeline::Pipeline, String),
    Deleted,
}

/// How a scheduled pipeline run ended, for the choice of its next run.
#[derive(Clone, Copy, Debug, PartialEq)]
enum RunEnd {
    /// The start was not before the aligned end.
    Skipped,
    /// The run started with no retries left.
    MaxRetries,
    /// The window ended before the slot, so the next window can run at once.
    CatchUp { end: i64 },
    /// A finished run, or a failure that used the last retry.
    Normal,
}

/// The window of one scheduled pipeline run.
#[derive(Clone, Copy, Debug, PartialEq)]
struct RunPlan {
    /// `None` for a run without a cursor and without `start_at`: the window is one period.
    start: Option<i64>,
    /// The window end, aligned to the period boundary for an interval pipeline.
    end: i64,
    /// The end before the alignment, for the run record.
    unaligned_end: i64,
    skip: bool,
    catch_up: bool,
}

/// Why a stored pipeline's scheduled source cannot run.
#[derive(Debug)]
enum Unrunnable {
    NotScheduled,
    CrossOrg(String),
}

impl Unrunnable {
    /// A cross-org refusal holds until the pipeline is edited, so it waits like a disabled one.
    /// [pure]
    fn retry_after(&self) -> Duration {
        match self {
            Unrunnable::NotScheduled => Duration::minutes(5),
            Unrunnable::CrossOrg(_) => Duration::days(DISABLED_PIPELINE_RECHECK_DAYS),
        }
    }
}

impl std::fmt::Display for Unrunnable {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Unrunnable::NotScheduled => f.write_str("Pipeline is not scheduled"),
            Unrunnable::CrossOrg(refusal) => f.write_str(refusal),
        }
    }
}

/// Returns `false` on a failed write; the per-group caller MUST check it or it dispatches stale.
#[must_use]
async fn persist_alert_run_state(
    alert: &config::meta::alerts::alert::Alert,
    alert_id: &str,
    outcome: &RunOutcome,
    level: Option<config::meta::alerts::level::AlertLevel>,
    grouped: Option<&config::meta::alerts::grouping::GroupClassification>,
    rule_value: Option<&str>,
    episode: &config::meta::alerts::recovery::EpisodeInput,
) -> bool {
    let Some(recoveries) = persist_alert_run_state_deferred(
        alert, alert_id, outcome, level, grouped, rule_value, episode,
    )
    .await
    else {
        return false;
    };
    crate::alerts::recovery::dispatch_group_recoveries(alert, recoveries).await;
    true
}

/// [`persist_alert_run_state`] that hands back the group recoveries its write committed, unsent.
#[must_use]
async fn persist_alert_run_state_deferred(
    alert: &config::meta::alerts::alert::Alert,
    alert_id: &str,
    outcome: &RunOutcome,
    level: Option<config::meta::alerts::level::AlertLevel>,
    grouped: Option<&config::meta::alerts::grouping::GroupClassification>,
    rule_value: Option<&str>,
    episode: &config::meta::alerts::recovery::EpisodeInput,
) -> Option<Vec<config::meta::alerts::recovery::RecoveryEvent>> {
    use config::meta::alerts::state::{ROLLUP_GROUP_KEY, apply_outcome};

    // Every delivery path persists here.
    #[cfg(feature = "enterprise")]
    if clears_recorded_mute(outcome) {
        clear_recorded_mute(&alert.org_id, alert_id).await;
    }

    // ── Per-group fan-out (M-1/M-2/M-3) ─────────────────────────────────────
    // Only reachable for an alert that opted in (M-9); everything else falls
    // through to the single-row path below, unchanged.
    //
    // `Skipped` is excluded here as well as below: a silenced or paused run
    // observed nothing, and the planner — unlike `apply_outcome` — has no
    // notion of an outcome that must not be written, so it would happily
    // stamp every group as healthy.
    if let Some(classification) = grouped
        && !matches!(outcome, RunOutcome::Skipped)
    {
        return persist_group_run_state(alert, alert_id, classification).await;
    }

    // `Skipped` runs are dropped by `apply_outcome` so a silenced evaluation
    // cannot erase a real firing state.
    let prev = match infra::table::alert_states::get(alert_id, ROLLUP_GROUP_KEY).await {
        Ok(p) => p,
        Err(e) => {
            log::warn!(
                "[SCHEDULER] could not read alert state for {}/{alert_id}: {e}",
                alert.org_id
            );
            return None;
        }
    };

    // One instant for both writes: `level_at` and the ledger's `to_us` describe
    // the same evaluation, and two `now_micros()` calls would let the coverage
    // record and the freshness clock disagree about when it happened.
    let now = now_micros();
    // A suppressed run is a firing run to the state: the condition matched and only the
    // notification was withheld. Writing `Suppressed` would reset "firing since" at both ends
    // of a window and, through `may_age_groups`, freeze group aging inside it. The run record
    // keeps `Suppressed`; only the state axis reads it as `Firing`.
    let state_outcome = match outcome {
        RunOutcome::Suppressed => RunOutcome::Firing,
        other => other.clone(),
    };
    let mut update = if alert.query_condition.promql_rule_mode {
        config::meta::alerts::prom_rule::apply_rule_rollup_outcome(
            alert_id,
            prev.as_ref(),
            state_outcome,
            level,
            now,
            rule_value,
        )
    } else {
        let mut update = apply_outcome(
            alert_id,
            ROLLUP_GROUP_KEY,
            prev.as_ref(),
            state_outcome,
            level,
            now,
        );
        // A multi-alert rollup's `last_seen` is its last group observation, which the reaper needs.
        if alert.query_condition.multi_alert_enabled()
            && let Some(state) = update.state.as_mut()
        {
            state.last_seen = prev.as_ref().and_then(|p| p.last_seen);
        }
        update
    };

    // A Slack app send of this run already published the start it predicted for the new firing.
    let pending_start = crate::alerts::slack_publish::take_pending_start(alert_id, now);
    if let (Some(started), Some(state)) = (pending_start, update.state.as_mut())
        && prev.as_ref().and_then(|p| p.firing_started_at).is_none()
        && state.firing_started_at == Some(now)
    {
        state.firing_started_at = Some(started);
    }

    // Emitted only once `persist` committed, or consumers hear of an unrecorded recovery.
    let recovered = update.state.as_mut().and_then(|state| {
        let firing = state.level.is_some_and(|l| l.is_firing());
        let closed =
            config::meta::alerts::recovery::apply_episode(state, firing, episode, now, || {
                episode
                    .episode_id
                    .clone()
                    .unwrap_or_else(config::ider::ksuid)
            });
        config::meta::alerts::recovery::hold_firing_cycle(prev.as_ref(), state);
        closed
    });

    // ── Availability ledger (S-16) ──────────────────────────────────────────
    // Fleet-wide from the day this ships, deliberately: a lazy
    // per-referenced-alert scheme would start history at SLO creation and
    // forfeit every day of retroactive measurement. It writes in the state
    // transaction below, so a failure loses the state refresh and the coverage
    // together — and the ledger consequence of that is a gap, the safe
    // direction under D34.
    //
    // "Grouped" here means *maintains per-group state* (§2), not the `group_by`
    // column list alone. A PromQL multi-alert has no `group_by` list at all,
    // and reaches this single-row path on the `NotifyFailed` re-persist below;
    // a column-list test would let it write a sparse ledger it can never
    // explain, since a grouped source cannot say which of its groups were
    // measured (D65).
    let is_grouped = config::meta::alerts::grouping::maintains_group_state(&alert.query_condition);
    let ledger = config::meta::alerts::state::ledger_write_for_evaluation(
        &alert.org_id,
        alert_id,
        outcome,
        level,
        is_grouped,
        &alert.trigger_condition,
        now,
    );

    if update.is_noop() && ledger.is_none() {
        return Some(vec![]);
    }
    if let Err(e) = db::alerts::alert_states::persist(&update, ledger.as_ref()).await {
        log::error!(
            "[SCHEDULER] could not persist alert state for {}/{alert_id}: {e}",
            alert.org_id
        );
        return None;
    }

    // The clear hook ran before this commit; marking again keeps a render that raced it honest.
    if let Some(close) = config::meta::alerts::recovery::closes_firing_cycle(
        prev.as_ref(),
        update.state.as_ref(),
        now,
    ) {
        crate::alerts::lifecycle::mark_committed_clear(alert_id, close.firing_started_at).await;
    }

    if let Some(closed) = recovered
        && let Some(state) = update.state.as_ref()
    {
        let mut event =
            config::meta::alerts::recovery::recovery_event(&alert.org_id, state, closed, now);
        event.firing_started_at = event
            .firing_started_at
            .or(prev.as_ref().and_then(|p| p.firing_started_at));
        crate::alerts::recovery::dispatch_recovery(alert, &event).await;
    }

    // Composite parents observe this rollup row. Nudge them on a level/outcome
    // transition or a stale-to-fresh return so a composite over an ordinary or
    // SLO child is event-driven, not only sweep-driven (§11.2). Repeated fresh
    // same-level evaluations deliberately do not nudge.
    let transition_changed = update.transition.is_some();
    let stale_to_fresh = prev
        .as_ref()
        .and_then(|previous| previous.level_at)
        .is_some_and(|level_at| {
            config::meta::alerts::composite::alert_stale_deadline_micros(
                level_at,
                &alert.trigger_condition,
                alert.tz_offset,
                composite_stale_k(),
            )
            .map(|deadline| now > deadline)
            .unwrap_or(false)
        });
    if transition_changed || stale_to_fresh {
        nudge_composite_parents(&alert.org_id, alert_id, now).await;
    }
    Some(vec![])
}

/// The grouped branch of [`persist_alert_run_state_deferred`]: one plan, its closes as events.
async fn persist_group_run_state(
    alert: &config::meta::alerts::alert::Alert,
    alert_id: &str,
    classification: &config::meta::alerts::grouping::GroupClassification,
) -> Option<Vec<config::meta::alerts::recovery::RecoveryEvent>> {
    use config::meta::alerts::state::ROLLUP_GROUP_KEY;

    let prev = match load_tracked_group_states(alert_id).await {
        Ok(p) => p,
        Err(e) => {
            log::warn!("[SCHEDULER] could not read group states for {alert_id}: {e}");
            return None;
        }
    };
    let at = now_micros();
    let plan = if alert.query_condition.promql_rule_mode {
        config::meta::alerts::prom_rule::plan_rule_updates(
            alert_id,
            classification,
            &prev,
            at,
            alert.pending_period_sec,
            alert.keep_firing_for,
        )
    } else {
        config::meta::alerts::grouping::plan_group_updates(
            alert_id,
            classification,
            &prev,
            at,
            alert.pending_period_sec,
            alert.keep_firing_for,
        )
    };
    crate::alerts::recovery::log_orphaned_episodes(
        alert_id,
        plan.evicted.iter().filter_map(|key| prev.get(key)),
        "evicted",
    );
    let write = match db::alerts::alert_states::persist_group_plan(
        &plan,
        alert_id,
        infra::table::alert_states::PlanApply::Evaluation,
    )
    .await
    {
        Ok(write) => write,
        Err(e) => {
            log::error!("[SCHEDULER] could not persist group states for {alert_id}: {e}");
            return None;
        }
    };
    let cleared = crate::alerts::lifecycle::group_plan_clears(&prev, &plan, &write, at);
    crate::alerts::lifecycle::on_all_cleared(&alert.org_id, alert_id, &cleared).await;

    // A composite reads only this multi-alert's rollup row. Nudge its
    // parents on a rollup transition or a stale-to-fresh return, exactly
    // as the single-row path does — otherwise a grouped child is sweep-only.
    let rollup = plan.updates.iter().find(|update| {
        update
            .state
            .as_ref()
            .is_some_and(|state| state.group_key.as_str() == ROLLUP_GROUP_KEY)
    });
    let transition_changed = rollup.is_some_and(|update| update.transition.is_some());
    let stale_to_fresh = prev
        .get(ROLLUP_GROUP_KEY)
        .and_then(|state| state.level_at)
        .is_some_and(|level_at| {
            config::meta::alerts::composite::alert_stale_deadline_micros(
                level_at,
                &alert.trigger_condition,
                alert.tz_offset,
                composite_stale_k(),
            )
            .map(|deadline| at > deadline)
            .unwrap_or(false)
        });
    if transition_changed || stale_to_fresh {
        nudge_composite_parents(&alert.org_id, alert_id, at).await;
    }
    Some(
        write
            .closed
            .iter()
            .map(|close| close.recovery_event(&alert.org_id, alert_id, at))
            .collect(),
    )
}

/// Whether the alert's firing cycle lives on its rollup row: every alert but a multi-alert,
/// which clears per group. [pure]
fn closes_single_row_cycle(query: &config::meta::alerts::QueryCondition) -> bool {
    !query.multi_alert_enabled()
}

/// The cycle a single-row clear closes, and whether that close resolves a delivered episode.
/// A run that returned rows still fires even when it matched no level, so it closes nothing. [pure]
fn single_row_close(
    prev: Option<&config::meta::alerts::state::AlertState>,
    fired: bool,
    level: Option<config::meta::alerts::level::AlertLevel>,
    keep_firing_for_secs: i64,
    now: i64,
) -> Option<(config::meta::alerts::recovery::FiringCycleClose, bool)> {
    if fired {
        return None;
    }
    let close =
        config::meta::alerts::recovery::single_row_clear(prev, level, keep_firing_for_secs, now)?;
    Some((close, prev.is_some_and(|p| p.episode_id.is_some())))
}

/// Ends the single-row firing cycle a clear run closes: the cycle's start, and whether the close
/// resolved a delivered episode.
async fn close_single_row_cycle(
    alert: &config::meta::alerts::alert::Alert,
    fired: bool,
    level: Option<config::meta::alerts::level::AlertLevel>,
    now: i64,
) -> Option<(i64, bool)> {
    use config::meta::alerts::state::ROLLUP_GROUP_KEY;

    if !closes_single_row_cycle(&alert.query_condition) {
        return None;
    }
    let alert_id = alert.id.as_ref()?.to_string();
    let prev = match infra::table::alert_states::get(&alert_id, ROLLUP_GROUP_KEY).await {
        Ok(prev) => prev,
        Err(e) => {
            log::warn!("[SCHEDULER] could not read alert state for {alert_id}: {e}");
            return None;
        }
    };
    let (close, ends_episode) =
        single_row_close(prev.as_ref(), fired, level, alert.keep_firing_for, now)?;
    crate::alerts::lifecycle::on_cleared(
        &alert.org_id,
        &alert_id,
        ROLLUP_GROUP_KEY,
        close.firing_started_at,
        close.cleared_at,
        crate::alerts::lifecycle::ClearKind::Recovered,
    )
    .await;
    Some((close.firing_started_at, ends_episode))
}

/// Every state row this alert currently tracks, keyed by `group_key` — the
/// rollup row included, since [`plan_group_updates`] diffs against it too.
///
/// Two queries rather than one per group: the planner needs the previous row
/// for every group it is about to write, and fetching them individually would
/// put a query per group on the hottest write path in the system.
async fn load_tracked_group_states(
    alert_id: &str,
) -> Result<
    std::collections::HashMap<String, config::meta::alerts::state::AlertState>,
    infra::errors::Error,
> {
    use config::meta::alerts::state::ROLLUP_GROUP_KEY;

    let mut prev: std::collections::HashMap<_, _> =
        infra::table::alert_states::list_groups(alert_id)
            .await?
            .into_iter()
            .map(|s| (s.group_key.clone(), s))
            .collect();

    if let Some(rollup) = infra::table::alert_states::get(alert_id, ROLLUP_GROUP_KEY).await? {
        prev.insert(ROLLUP_GROUP_KEY.to_string(), rollup);
    }
    Ok(prev)
}

/// What [`dispatch_per_group`] actually did, per group.
struct GroupDispatchOutcome {
    /// Groups whose send reached a destination or workflow.
    delivered: usize,
    failed: usize,
    /// Groups that fired this evaluation, whether or not anything was sent for them.
    fired: usize,
    // how many have transitioned to pending state
    pending: usize,
    errors: Vec<String>,
    /// Firing groups no send was made for; a dropped page is not a destination failing.
    undelivered: Vec<String>,
    /// Whether any group's send dispatched a destination.
    attempted: bool,
    /// The state layer failed, so nothing was even attempted. Distinct from
    /// "delivered nothing": a zero/zero result otherwise reads as a clean run
    /// and the caller would advance the trigger as if the alert had been
    /// handled — no notification, no error recorded, no retry.
    state_failed: bool,
    /// The first downtime that kept one of the groups silent.
    downtime_id: Option<String>,
    /// Who acked the first group an ack kept silent.
    acked_by: Option<String>,
    /// Some group was withheld because it repeated its last delivery.
    repeated: bool,
}

impl GroupDispatchOutcome {
    /// Every send failed, so no group's silence opened and the next evaluation only retries them.
    fn reached_nobody(&self) -> bool {
        self.failed > 0 && self.delivered == 0
    }

    /// Any muted group names its downtime or ack; only a run with every group muted is Suppressed.
    fn record_downtime(&self, row: &mut TriggerData) {
        if self.downtime_id.is_none() && self.acked_by.is_none() {
            return;
        }
        if self.fired == 0 && self.pending == 0 {
            row.status = RunOutcome::Suppressed;
        }
        if let Some(downtime_id) = self.downtime_id.clone() {
            row.downtime_id = Some(downtime_id);
        }
        if let Some(acked_by) = self.acked_by.clone() {
            row.acked_by = Some(acked_by);
        }
    }

    /// Everything the evaluation's record should say went wrong, failed sends first.
    fn record_error(&self) -> Option<String> {
        let parts: Vec<&str> = self
            .errors
            .iter()
            .chain(&self.undelivered)
            .map(String::as_str)
            .collect();
        (!parts.is_empty()).then(|| parts.join("; "))
    }

    /// The evaluation's record: any undelivered destination is a delivery failure.
    fn history_status(&self) -> Option<RunOutcome> {
        if self.errors.is_empty() {
            self.rollup_rewrite()
        } else {
            Some(RunOutcome::NotifyFailed)
        }
    }

    /// The rollup state: a partial send counts as delivered (MN-7), so it is not rewritten.
    fn rollup_rewrite(&self) -> Option<RunOutcome> {
        if self.failed > 0 {
            Some(RunOutcome::NotifyFailed)
        } else if self.fired == 0 && self.pending != 0 {
            Some(RunOutcome::Pending)
        } else {
            None
        }
    }
}

/// Per-group notification dispatch (§5.5 MN-1..MN-8) — the OSS tail.
///
/// Returns what each group's send did for a multi-alert, and `None` when it is
/// not a multi-alert and the caller should fall through to the ordinary
/// alert-level send.
///
/// **This replaces the alert-level send; it does not supplement it.** Sending
/// both would page the worst group twice per incident — once as itself and
/// once as the rollup.
///
/// Order is load-bearing: the group plan is committed BEFORE anything is sent,
/// so `plan_dispatch` reads back this evaluation's own level axis, and a send
/// that fails leaves durable state describing what was observed.
#[allow(clippy::too_many_arguments)]
async fn dispatch_per_group(
    alert: &config::meta::alerts::alert::Alert,
    folder_id: &str,
    trace_id: &str,
    classification: Option<&config::meta::alerts::grouping::GroupClassification>,
    records: &[config::utils::json::Map<String, config::utils::json::Value>],
    rows_end_time: i64,
    rollup_level: Option<config::meta::alerts::level::AlertLevel>,
    start_time: Option<i64>,
    triggered_at: i64,
    handler_started_at: i64,
) -> Option<GroupDispatchOutcome> {
    use config::meta::alerts::dispatch::{plan_dispatch, rows_by_group_key};

    let classification = classification?;
    let alert_id = alert.id.as_ref()?.to_string();
    // How this alert's rows carry their group identity. A PromQL alert has no
    // `group_by` at all — feeding its rows to the column-list extractor would
    // hand every series the SAME empty label set, so all of them would collapse
    // into one group key and each other's notification payloads.
    let is_promql = alert.query_condition.query_type == config::meta::alerts::QueryType::PromQL;
    let group_by = alert
        .query_condition
        .aggregation
        .as_ref()
        .and_then(|a| a.group_by.clone())
        .unwrap_or_default();

    // Durable state first (MN-1), then read it back: the delivery decision is
    // made against the rows this evaluation just committed.
    // The rollup outcome follows the classification, not an assumption: an
    // evaluation can reach dispatch with every group healthy.
    let rollup_outcome = config::meta::alerts::grouping::group_outcome(classification.rollup);
    let Some(recoveries) = persist_alert_run_state_deferred(
        alert,
        &alert_id,
        &rollup_outcome,
        rollup_level,
        Some(classification),
        None,
        &config::meta::alerts::recovery::EpisodeInput::undelivered(alert.keep_firing_for),
    )
    .await
    else {
        // MN-1: dispatch only AFTER the plan commits. Sending against stale
        // state would page a group under the previous episode and its delivery
        // callback would be rejected as stale — a page with nothing recording
        // that it went out. The next evaluation retries cleanly.
        log::error!(
            "[SCHEDULER trace_id {trace_id}] alert {alert_id}: group plan did not commit; \
             skipping per-group dispatch this evaluation"
        );
        return Some(GroupDispatchOutcome {
            delivered: 0,
            failed: 0,
            fired: 0,
            pending: 0,
            errors: vec!["group state did not commit".to_string()],
            undelivered: Vec::new(),
            attempted: false,
            state_failed: true,
            downtime_id: None,
            acked_by: None,
            repeated: false,
        });
    };

    let states = match load_tracked_group_states(&alert_id).await {
        Ok(s) => s,
        Err(e) => {
            log::error!("[SCHEDULER trace_id {trace_id}] group dispatch: state read failed: {e}");
            // The plan's closes already committed, so their recoveries are owed regardless.
            crate::alerts::recovery::dispatch_group_recoveries(alert, recoveries).await;
            return Some(GroupDispatchOutcome {
                delivered: 0,
                failed: 0,
                fired: 0,
                pending: 0,
                errors: vec![format!("group state read failed: {e}")],
                undelivered: Vec::new(),
                attempted: false,
                state_failed: true,
                downtime_id: None,
                acked_by: None,
                repeated: false,
            });
        }
    };

    // M-6 is explicit that silent truncation is unacceptable. The pre-cap
    // counts persisted on the rollup row are what the UI banner renders, but
    // an operator reading logs gets nothing from them — so say it here too,
    // once per evaluation that actually overflowed.
    if let config::meta::alerts::grouping::GroupCapOutcome::Exceeded { observed, cap } =
        classification.cap
    {
        log::warn!(
            "[SCHEDULER trace_id {trace_id}] alert {alert_id}: {observed} groups observed exceeds \
             the tracked-group cap of {cap} (ZO_ALERT_MAX_GROUPS); {} group(s) were not persisted \
             and cannot page. Raise the cap or narrow the group_by.",
            observed.saturating_sub(cap)
        );
    }

    let rows = if is_promql {
        config::meta::alerts::dispatch::rows_by_series_key(records)
    } else {
        rows_by_group_key(records, &group_by)
    };
    let cfg = get_config();
    let muted_groups = group_downtime_map(alert, folder_id, records).await;
    let acked_groups =
        crate::alerts::ack::in_force_by_group(&alert.org_id, &alert_id, &states).await;

    let max_sends = cfg.limit.alert_max_group_notifications_per_eval;
    // Downtime first, then ack; an ack never holds back a real level increase (R-119).
    let plan = plan_dispatch(
        classification,
        &states,
        &rows,
        &alert.trigger_condition,
        now_micros(),
        max_sends,
        alert.suppresses_repeats(),
        |key, decision, last_notified| {
            muted_groups.contains_key(key)
                || (acked_groups.contains_key(key) && decision.ack_withholds(last_notified))
        },
    );

    // Never silent: both the volume cap and any consistency failure are
    // reported, because a page that did not go out is exactly what an
    // operator needs to know about.
    if !plan.dropped_by_knob.is_empty() {
        log::warn!(
            "[SCHEDULER trace_id {trace_id}] alert {alert_id}: {} group notification(s) dropped by \
             ZO_ALERT_MAX_GROUP_NOTIFICATIONS_PER_EVAL={}: {:?}",
            plan.dropped_by_knob.len(),
            max_sends,
            plan.dropped_by_knob
        );
    }
    if !plan.inconsistent.is_empty() {
        log::error!(
            "[SCHEDULER trace_id {trace_id}] alert {alert_id}: {} group(s) skipped as \
             inconsistent (missing state/payload row, or a duplicate key): {:?}",
            plan.inconsistent.len(),
            plan.inconsistent
        );
    }

    let (mut delivered, mut failed) = (0usize, 0usize);
    let mut errors: Vec<String> = Vec::new();
    let (mut downtime_suppressed, mut downtime_id) = (0usize, None);
    let mut acked_by: Option<String> = None;
    let mut attempted = false;
    // One group muted, the others notify: no send and no silence window for this group.
    for key in &plan.muted {
        let Some(downtime) = muted_groups.get(key) else {
            if let Some(by) = acked_groups.get(key) {
                log::info!(
                    "[SCHEDULER trace_id {trace_id}] alert {alert_id} group {key}: suppressed by \
                     the ack of {by}"
                );
                crate::alerts::alert::count_suppressed_run(&alert.org_id, "alerts");
                acked_by.get_or_insert(by.clone());
            }
            continue;
        };
        log::info!(
            "[SCHEDULER trace_id {trace_id}] alert {alert_id} group {key}: suppressed by downtime {}",
            downtime.id
        );
        crate::alerts::alert::count_suppressed_run(&alert.org_id, "alerts");
        downtime_suppressed += 1;
        downtime_id.get_or_insert(downtime.id.clone());
    }
    // Groups with nowhere to send open no silence window for a later destination to inherit.
    let (items, undelivered): (&[_], _) = if has_delivery_target(alert) {
        (
            &plan.items,
            plan.undelivered_notes(classification, max_sends),
        )
    } else {
        (&[], Vec::new())
    };
    for item in items {
        // The plan already moved muted groups out; this only guards a send.
        if muted_groups.contains_key(&item.group_key) {
            continue;
        }
        // A failed delivery opens no silence window, so a later evaluation sends this group.
        if config::meta::alerts::dispatch::group_firing_deadline_passed(
            handler_started_at,
            now_micros(),
        ) {
            let err_msg = format!(
                "not sent: the {}s firing deadline passed",
                config::meta::alerts::dispatch::GROUP_FIRING_DEADLINE_SECS
            );
            log::error!(
                "[SCHEDULER trace_id {trace_id}] alert {alert_id} group {}: {err_msg}",
                item.group_key
            );
            errors.push(format!("group {}: {err_msg}", item.group_key));
            failed += 1;
            let record = infra::table::alert_states::DeliveryOutcome::Failed { at: now_micros() };
            record_group_delivery(alert, &alert_id, trace_id, item, record, None).await;
            continue;
        }
        // Chosen before the send: a resolve only closes a ticket opened under the key it quotes.
        let episode_key = (alert.notify_on_recovery || alert.suppresses_repeats()).then(|| {
            states
                .get(&item.group_key)
                .and_then(|state| state.episode_id.clone())
                .unwrap_or_else(config::ider::ksuid)
        });
        // The group's OWN row, level and value — never the worst group's
        // (MN-3). One send per group is what makes host-a and host-b page
        // independently.
        let outcome = alert
            .send_notification(
                trace_id,
                std::slice::from_ref(&item.row),
                rows_end_time,
                start_time,
                triggered_at,
                Some(item.level),
                (!alert.query_condition.promql_rule_mode).then_some(item.actual_value),
                // M-4: this group's labels become `{group.*}`, substituted
                // last so a label value containing `{...}` cannot expand.
                Some(&item.labels),
                &[],
                episode_key.clone().filter(|_| alert.notify_on_recovery),
            )
            .await;

        // MN-7: at least one destination delivering counts as delivered —
        // the alert-level semantics, and the alternative would re-page
        // destinations that already succeeded.
        // Timed when the send RESOLVES, not before the loop: destinations can
        // be slow, and a window opened before its own notification landed can
        // expire while that notification is still in flight.
        let resolved_at = now_micros();
        attempted |= send_attempted(&outcome);

        let ok = match outcome {
            Ok(outcome) => {
                let err_msg = outcome.error_message.trim().to_owned();
                if !err_msg.is_empty() {
                    // MN-7: partial-destination errors belong in the
                    // evaluation's trigger record, not only in the log.
                    log::error!(
                        "[SCHEDULER trace_id {trace_id}] alert {alert_id} group {}: partial \
                         delivery failure: {err_msg}",
                        item.group_key
                    );
                    errors.push(format!("group {}: {err_msg}", item.group_key));
                }
                true
            }
            Err(e) => {
                log::error!(
                    "[SCHEDULER trace_id {trace_id}] alert {alert_id} group {}: delivery failed: {e}",
                    item.group_key
                );
                errors.push(format!("group {}: {e}", item.group_key));
                false
            }
        };

        // MN-6: delivery state advances ONLY on success, which is what makes
        // a failed group re-qualify at its next evaluation with no retry
        // machinery. The write is episode- and attempt-guarded, so a callback
        // that lost a race is dropped rather than applied.
        // The window itself is computed by `delivery_success_update` — the
        // scheduler only says how long the alert's silence is. Computing it
        // here as well would put the same rule in two places, which is exactly
        // how the pure and SQL layers drifted apart before.
        let record = if ok {
            delivered += 1;
            infra::table::alert_states::DeliveryOutcome::Delivered {
                silence_minutes: alert.trigger_condition.silence,
                at: resolved_at,
            }
        } else {
            failed += 1;
            infra::table::alert_states::DeliveryOutcome::Failed { at: resolved_at }
        };

        let mint = episode_key.as_deref().filter(|_| ok);
        record_group_delivery(alert, &alert_id, trace_id, item, record, mint).await;
    }
    crate::alerts::recovery::dispatch_group_recoveries(alert, recoveries).await;

    log::info!(
        "[SCHEDULER trace_id {trace_id}] alert {alert_id}: per-group dispatch delivered={delivered} \
         pending={} failed={failed} suppressed={} repeats={} downtime={downtime_suppressed} \
         candidates={}",
        plan.pending,
        plan.suppressed,
        plan.repeats,
        plan.items.len()
    );
    Some(GroupDispatchOutcome {
        delivered,
        failed,
        fired: plan.not_withheld(),
        pending: plan.pending,
        errors,
        undelivered,
        attempted,
        state_failed: false,
        downtime_id,
        acked_by,
        repeated: plan.repeats > 0,
    })
}

/// Records one group's delivery and the key it carried; a key the row cannot keep is logged (D1).
async fn record_group_delivery(
    alert: &config::meta::alerts::alert::Alert,
    alert_id: &str,
    trace_id: &str,
    item: &config::meta::alerts::dispatch::DispatchItem,
    record: infra::table::alert_states::DeliveryOutcome,
    mint: Option<&str>,
) {
    let group_key = &item.group_key;
    match db::alerts::alert_states::advance_delivery_state(
        alert_id,
        group_key,
        item.episode,
        record,
        mint,
    )
    .await
    {
        Ok(advance) if advance.mint == infra::table::alert_states::MintOutcome::Orphaned => {
            log::error!(
                "[SCHEDULER trace_id {trace_id}] alert {alert_id} group {group_key}: episode key {} \
                 reached {:?} but the group row is gone or holds another episode; that ticket \
                 will not be resolved",
                mint.unwrap_or_default(),
                alert.destinations
            );
        }
        Ok(_) => {}
        Err(e) => {
            log::error!(
                "[SCHEDULER trace_id {trace_id}] alert {alert_id} group {group_key}: could not \
                 record delivery outcome (episode key {:?}, destinations {:?}): {e}",
                mint,
                alert.destinations
            );
        }
    }
}

/// The downtime of each muted group of a multi-alert, from one identity call over every row.
#[cfg(feature = "enterprise")]
async fn group_downtime_map(
    alert: &config::meta::alerts::alert::Alert,
    folder_id: &str,
    rows: &[config::utils::json::Map<String, config::utils::json::Value>],
) -> HashMap<String, config::meta::downtimes::ActiveDowntime> {
    group_downtimes(alert, folder_id, rows, now_micros()).await
}

#[cfg(not(feature = "enterprise"))]
async fn group_downtime_map(
    _alert: &config::meta::alerts::alert::Alert,
    _folder_id: &str,
    _rows: &[config::utils::json::Map<String, config::utils::json::Value>],
) -> HashMap<String, config::meta::downtimes::ActiveDowntime> {
    HashMap::new()
}

pub async fn handle_triggers(
    trace_id: &str,
    trigger: db::scheduler::Trigger,
) -> Result<(), anyhow::Error> {
    let ctx = config::meta::audit::AuditCtx::job(trigger.module.to_string(), trace_id);
    config::meta::audit::audit_ctx::scope(ctx, run_trigger(trace_id, trigger)).await
}

async fn run_trigger(trace_id: &str, trigger: db::scheduler::Trigger) -> Result<(), anyhow::Error> {
    // Parked, not fired: a blocked org sends nothing, and a resurrect still finds the trigger.
    if crate::db::org_status::is_blocked(&trigger.org)
        && park_while_blocked(trace_id, &trigger).await?
    {
        log::debug!(
            "[scheduler] org={} is pending deletion/deleting; skipping {:?} trigger {}",
            trigger.org,
            trigger.module,
            trigger.module_key
        );
        return Ok(());
    }
    if park_while_usage_blocked(trace_id, &trigger).await? {
        log::debug!(
            "[scheduler] org={} is over a contract usage limit; holding {:?} trigger {}",
            trigger.org,
            trigger.module,
            trigger.module_key
        );
        return Ok(());
    }
    #[cfg(feature = "cloud")]
    if park_while_contract_denied(trace_id, &trigger).await? {
        log::debug!(
            "[scheduler] org={} has a contract without the {:?} trigger's feature; holding {}",
            trigger.org,
            trigger.module,
            trigger.module_key
        );
        return Ok(());
    }

    match trigger.module {
        db::scheduler::TriggerModule::Report => handle_report_triggers(trace_id, trigger).await,
        db::scheduler::TriggerModule::Alert => handle_alert_triggers(trace_id, trigger).await,
        db::scheduler::TriggerModule::DerivedStream => {
            handle_derived_stream_triggers(trace_id, trigger).await
        }
        db::scheduler::TriggerModule::QueryRecommendations => {
            infra::scheduler::delete(&trigger.org, trigger.module, &trigger.module_key).await?;
            Ok(())
        }
        db::scheduler::TriggerModule::Backfill => handle_backfill_triggers(trace_id, trigger).await,
        db::scheduler::TriggerModule::AnomalyDetection => {
            handle_anomaly_detection_triggers(trigger).await
        }
        db::scheduler::TriggerModule::Slo => handle_slo_triggers(trigger).await,
        db::scheduler::TriggerModule::SloBackfill => handle_slo_backfill_triggers(trigger).await,
        db::scheduler::TriggerModule::CompositeAlert => {
            handle_composite_alert_trigger(trace_id, trigger).await
        }
        db::scheduler::TriggerModule::OncallEscalation => {
            handle_oncall_escalation_triggers(trigger).await
        }
        db::scheduler::TriggerModule::AlertCalibration => {
            super::calibration::handle_triggers(trace_id, trigger).await
        }
        db::scheduler::TriggerModule::FleetRollout => handle_fleet_rollout_triggers(trigger).await,
        db::scheduler::TriggerModule::OncallSlackSync => {
            handle_oncall_slack_sync_triggers(trigger).await
        }
        db::scheduler::TriggerModule::AutoObserve => handle_autoobserve_triggers(trigger).await,
        db::scheduler::TriggerModule::TelemetryAdvisor => {
            super::telemetry_advisor::handle_triggers(trace_id, trigger).await
        }
        db::scheduler::TriggerModule::EvalJob => handle_eval_job_triggers(trace_id, trigger).await,
    }
}

#[cfg(feature = "enterprise")]
async fn handle_eval_job_triggers(
    trace_id: &str,
    trigger: db::scheduler::Trigger,
) -> Result<(), anyhow::Error> {
    crate::llm_evaluations::eval_jobs::trigger::handle_trigger(trace_id, trigger).await
}

/// No build without enterprise creates eval job rows.
#[cfg(not(feature = "enterprise"))]
async fn handle_eval_job_triggers(
    _trace_id: &str,
    trigger: db::scheduler::Trigger,
) -> Result<(), anyhow::Error> {
    anyhow::bail!("eval job {} needs an enterprise build", trigger.module_key)
}

/// The change row of a scheduler pausing what it runs.
#[cfg_attr(not(feature = "enterprise"), allow(unused_variables))]
fn record_pause(org_id: &str, object_type: ObjectType, object_id: &str, reason: &str) {
    #[cfg(feature = "enterprise")]
    audit::record_change(audit::Change {
        reason: Some(reason.to_string()),
        ..audit::Change::new(
            org_id,
            object_type,
            object_id,
            config::meta::audit::ChangeAction::Pause,
        )
    });
}

async fn pause_alert(
    org: &str,
    alert_id: &str,
    mut alert: config::meta::alerts::alert::Alert,
    reason: &str,
) -> Result<(), anyhow::Error> {
    alert.enabled = false;
    set_without_updating_trigger(org, alert).await?;
    record_pause(org, ObjectType::Alert, alert_id, reason);
    Ok(())
}

#[cfg_attr(not(feature = "cloud"), allow(dead_code))]
async fn pause_pipeline(org: &str, pipeline_id: &str, reason: &str) -> Result<(), anyhow::Error> {
    crate::pipeline::enable_pipeline(org, pipeline_id, false, false).await?;
    record_pause(org, ObjectType::Pipeline, pipeline_id, reason);
    Ok(())
}

/// Runs one Slack sync pass of the page; the pass ends its own row (C11).
#[cfg(feature = "enterprise")]
async fn handle_oncall_slack_sync_triggers(
    trigger: db::scheduler::Trigger,
) -> Result<(), anyhow::Error> {
    o2_enterprise::enterprise::oncall::chat::pass::run(&trigger).await
}

/// Completes the page's sync row with no Slack call, fenced by this claim: this build has no
/// sync pass. Region-local: `infra::scheduler` never replicates.
#[cfg(not(feature = "enterprise"))]
async fn handle_oncall_slack_sync_triggers(
    trigger: db::scheduler::Trigger,
) -> Result<(), anyhow::Error> {
    let finish = config::meta::triggers::SlackSyncFinish {
        status: db::scheduler::TriggerStatus::Completed,
        next_run_at: trigger.next_run_at,
        data: Default::default(),
    };
    if !infra::scheduler::finish_slack_sync(&trigger, &finish).await? {
        log::warn!(
            "[ONCALL] Slack sync of {} lost its claim before it finished",
            trigger.module_key
        );
    }
    Ok(())
}

/// Region-local (D21): only `infra::scheduler`, which never replicates to other regions.
#[cfg(feature = "enterprise")]
async fn handle_fleet_rollout_triggers(
    trigger: db::scheduler::Trigger,
) -> Result<(), anyhow::Error> {
    use o2_enterprise::enterprise::fleet::rollouts;

    // §17: the flag off freezes rollouts; the unreleased claim lapses and the job comes back later.
    if !crate::fleet::enabled() {
        return Ok(());
    }
    // The tick re-arms or deletes its own job row, fenced by this claim.
    rollouts::tick(&trigger, config::utils::time::now_micros()).await?;
    Ok(())
}

#[cfg(not(feature = "enterprise"))]
async fn handle_fleet_rollout_triggers(
    trigger: db::scheduler::Trigger,
) -> Result<(), anyhow::Error> {
    // A row can survive a downgrade, so drop it rather than leave it retried forever.
    infra::scheduler::delete(
        &trigger.org,
        db::scheduler::TriggerModule::FleetRollout,
        &trigger.module_key,
    )
    .await?;
    Ok(())
}

/// Region-local: its row lives only in `infra::scheduler`, which never replicates.
#[cfg(feature = "enterprise")]
async fn handle_autoobserve_triggers(trigger: db::scheduler::Trigger) -> Result<(), anyhow::Error> {
    // The tick re-arms its own row, fenced by this claim; while the engine is off the claim lapses.
    o2_enterprise::enterprise::autoobserve::job::tick(trigger).await?;
    Ok(())
}

#[cfg(not(feature = "enterprise"))]
async fn handle_autoobserve_triggers(trigger: db::scheduler::Trigger) -> Result<(), anyhow::Error> {
    // No OSS lane pulls this module, so only a direct call lands here; it cannot run the row.
    infra::scheduler::delete(
        &trigger.org,
        db::scheduler::TriggerModule::AutoObserve,
        &trigger.module_key,
    )
    .await?;
    Ok(())
}

/// Parks a blocked org's due trigger on its deletion's hourly grid; false once the org is active.
async fn park_while_blocked(
    trace_id: &str,
    trigger: &db::scheduler::Trigger,
) -> Result<bool, anyhow::Error> {
    use infra::table::organizations;
    let org = trigger.org.as_str();
    park_with(
        trigger,
        now_micros(),
        async {
            organizations::get_on_writer(org)
                .await
                .map(|row| (row.status, row.deleted_at))
        },
        |parked, now| async move { infra::scheduler::release_if_org_active(&parked, now).await },
        |parked| async move {
            // Fenced and local like its own completion: a broadcast can clobber a newer claim.
            if parked.module.completes_by_claim() {
                infra::scheduler::complete_claim(parked).await.map(|_| ())
            } else {
                db::scheduler::update_trigger(parked, false, trace_id).await
            }
        },
    )
    .await
}

/// Holds a metered trigger of an org over a contract usage limit; false when it may run.
async fn park_while_usage_blocked(
    trace_id: &str,
    trigger: &db::scheduler::Trigger,
) -> Result<bool, anyhow::Error> {
    if !runs_metered_work(&trigger.module) {
        return Ok(false);
    }
    let Some(until) = usage_block_until(&trigger.org) else {
        return Ok(false);
    };
    hold_trigger(
        trace_id,
        trigger,
        usage_park_at(trigger.next_run_at, until, now_micros()),
    )
    .await?;
    Ok(true)
}

/// Holds a trigger whose feature the org's contract leaves out; false when it may run.
#[cfg(feature = "cloud")]
async fn park_while_contract_denied(
    trace_id: &str,
    trigger: &db::scheduler::Trigger,
) -> Result<bool, anyhow::Error> {
    let Some(features) = module_features(&trigger.module) else {
        return Ok(false);
    };
    if !contract_denies(&trigger.org, features) {
        return Ok(false);
    }
    let next_run_at = trigger
        .next_run_at
        .max(now_micros() + CONTRACT_DENIAL_RECHECK_MICROS);
    hold_trigger(trace_id, trigger, next_run_at).await?;
    Ok(true)
}

/// Puts `trigger` back to wait until `next_run_at` without running it.
async fn hold_trigger(
    trace_id: &str,
    trigger: &db::scheduler::Trigger,
    next_run_at: i64,
) -> Result<(), anyhow::Error> {
    let mut parked = trigger.clone();
    parked.status = db::scheduler::TriggerStatus::Waiting;
    parked.next_run_at = next_run_at;
    if parked.module.completes_by_claim() {
        infra::scheduler::complete_claim(parked).await?;
    } else {
        db::scheduler::update_trigger(parked, false, trace_id).await?;
    }
    Ok(())
}

/// When a held trigger is looked at again: soon, never after the block ends, never before it was
/// due.
fn usage_park_at(next_run_at: i64, until: i64, now: i64) -> i64 {
    next_run_at.max(until.min(now + USAGE_BLOCK_RECHECK_MICROS))
}

/// Modules whose run searches, ingests or pipelines data, so a usage block holds them (design 7.2).
fn runs_metered_work(module: &db::scheduler::TriggerModule) -> bool {
    use db::scheduler::TriggerModule as M;
    // exhaustive, so a new module has to decide
    match module {
        M::Report
        | M::Alert
        | M::DerivedStream
        | M::QueryRecommendations
        | M::Backfill
        | M::AnomalyDetection
        | M::Slo
        | M::SloBackfill
        | M::CompositeAlert
        | M::AlertCalibration
        | M::AutoObserve
        | M::TelemetryAdvisor => true,
        // on-call checks its own entitlement per org; fleet and Slack sync meter nothing
        M::OncallEscalation | M::FleetRollout | M::OncallSlackSync => false,
    }
}

#[cfg(feature = "enterprise")]
fn usage_block_until(org_id: &str) -> Option<i64> {
    o2_enterprise::enterprise::license::usage_block(org_id).map(|block| block.until)
}

#[cfg(not(feature = "enterprise"))]
fn usage_block_until(_org_id: &str) -> Option<i64> {
    None
}

/// The contract features a module's runs belong to, as its routes gate them.
#[cfg(feature = "cloud")]
fn module_features(
    module: &db::scheduler::TriggerModule,
) -> Option<&'static [config::meta::feature::Feature]> {
    use config::meta::feature::Feature;
    use db::scheduler::TriggerModule as M;
    // exhaustive, so a new module has to decide
    match module {
        M::Alert | M::CompositeAlert | M::AlertCalibration | M::AutoObserve => {
            Some(&[Feature::Alerts])
        }
        M::AnomalyDetection | M::Slo | M::SloBackfill => Some(&[Feature::AnomalyDetection]),
        M::Report => Some(&[Feature::Reports]),
        M::DerivedStream | M::Backfill => Some(&[Feature::Pipelines]),
        M::TelemetryAdvisor => Some(&[Feature::TelemetryAdvisor]),
        // on-call checks its own entitlement per org; the rest belong to no contract feature
        M::OncallEscalation | M::OncallSlackSync | M::FleetRollout | M::QueryRecommendations => {
            None
        }
    }
}

// Only a contract refusal holds: a cluster licence gap is not this org's choice to undo.
#[cfg(feature = "cloud")]
fn contract_denies(org_id: &str, features: &[config::meta::feature::Feature]) -> bool {
    use o2_enterprise::enterprise::license::{Denial, org_denial};
    matches!(org_denial(org_id, features), Some(Denial::Contract(_)))
}

/// `park_while_blocked` with its org read, conditional release and trigger write passed in.
async fn park_with<R, RF, W, F>(
    trigger: &db::scheduler::Trigger,
    now: i64,
    read_org: impl Future<Output = Result<(String, Option<i64>), infra::errors::Error>>,
    release: R,
    write: W,
) -> Result<bool, anyhow::Error>
where
    R: FnOnce(db::scheduler::Trigger, i64) -> RF,
    RF: Future<Output = Result<bool, infra::errors::Error>>,
    W: Fn(db::scheduler::Trigger) -> F,
    F: Future<Output = Result<(), infra::errors::Error>>,
{
    let mut parked = trigger.clone();
    parked.status = db::scheduler::TriggerStatus::Waiting;
    let deleted_at = match read_org.await {
        Ok((status, _)) if status == "active" => return Ok(false),
        Ok((_, deleted_at)) => deleted_at,
        Err(e) => {
            // Off the deletion grid a resurrect cannot release it, so it must not wait an hour.
            log::warn!(
                "[scheduler] org={} unreadable, trigger rechecked in a minute: {e}",
                trigger.org
            );
            parked.next_run_at = now + UNREADABLE_ORG_RECHECK_MICROS;
            write(parked).await?;
            return Ok(true);
        }
    };
    parked.next_run_at = crate::org_cleanup::parked_run_at(deleted_at, now);
    write(parked.clone()).await?;
    // Unfenced, a re-release could reset a claim a racing resurrect let another worker take.
    if trigger.module.completes_by_claim() {
        return Ok(true);
    }
    // A resurrect that released the org's triggers before this write could not release this one.
    if let Err(e) = release(parked.clone(), now).await {
        log::warn!(
            "[scheduler] org={} unreadable after parking, rechecked in a minute: {e}",
            trigger.org
        );
        parked.next_run_at = now + UNREADABLE_ORG_RECHECK_MICROS;
        write(parked).await?;
    }
    Ok(true)
}

/// Dropped rather than re-armed once the ladder ends: a timer outliving it fires at nobody.
#[cfg(feature = "enterprise")]
async fn handle_oncall_escalation_triggers(
    trigger: db::scheduler::Trigger,
) -> Result<(), anyhow::Error> {
    use config::utils::time::now_micros;
    use o2_enterprise::enterprise::oncall;

    let response_id = trigger.module_key.clone();
    if !oncall::is_enabled_for(&trigger.org) {
        if oncall::denial_for(&trigger.org).is_some()
            && let Err(e) =
                oncall::escalation::note_unlicensed_pause(&trigger.org, &response_id, now_micros())
                    .await
        {
            log::error!("[ONCALL] could not note the license pause on {response_id}: {e}");
        }
        // Turned off mid-ladder: drop the job rather than hold a timer nobody will service.
        db::scheduler::delete(
            &trigger.org,
            db::scheduler::TriggerModule::OncallEscalation,
            &response_id,
        )
        .await?;
        return Ok(());
    }

    let run = infra::table::oncall_responses::get(&trigger.org, &response_id)
        .await?
        .map(|r| r.current_run());
    // `None` so the engine builds a notifier per team, whose destinations can change per tick.
    let next = oncall::escalation::tick(&trigger.org, &response_id, None, now_micros()).await?;
    finish_oncall_tick(trigger, run, next).await
}

/// Writes or drops the timer of a tick that worked on `run`.
#[cfg(feature = "enterprise")]
async fn finish_oncall_tick(
    trigger: db::scheduler::Trigger,
    run: Option<i32>,
    next: Option<i64>,
) -> Result<(), anyhow::Error> {
    let (org, response_id) = (trigger.org.clone(), trigger.module_key.clone());
    // Re-read first: `tick` writes the retry budget to this row's `data`.
    let mut row = db::scheduler::get(
        &org,
        db::scheduler::TriggerModule::OncallEscalation,
        &response_id,
    )
    .await
    .unwrap_or(trigger);
    let data = row.data.clone();
    match next {
        Some(next_run_at) => {
            row.next_run_at = next_run_at;
            row.status = db::scheduler::TriggerStatus::Waiting;
            row.retries = 0;
            db::scheduler::update_trigger(row, true, "").await?;
        }
        None => {
            db::scheduler::delete(
                &org,
                db::scheduler::TriggerModule::OncallEscalation,
                &response_id,
            )
            .await?;
        }
    }
    // A raise or a hand-off during the tick armed its new run before the write above replaced it.
    o2_enterprise::enterprise::oncall::escalation::rearm_if_restarted(
        &org,
        &response_id,
        run,
        &data,
        config::utils::time::now_micros(),
    )
    .await
}

#[cfg(not(feature = "enterprise"))]
async fn handle_oncall_escalation_triggers(
    trigger: db::scheduler::Trigger,
) -> Result<(), anyhow::Error> {
    // A row can survive a downgrade, so drop it rather than leave it retried forever.
    db::scheduler::delete(
        &trigger.org,
        db::scheduler::TriggerModule::OncallEscalation,
        &trigger.module_key,
    )
    .await?;
    Ok(())
}

fn composite_debounce_secs() -> i64 {
    config::get_config().alert_composite.debounce_secs.max(1)
}

fn composite_sweep_secs() -> i64 {
    config::get_config().alert_composite.sweep_secs.max(1)
}

fn composite_stale_k() -> i64 {
    config::get_config().alert_composite.stale_k.max(1)
}

/// Advance composite parents after a committed rollup write that changes what
/// they observe (a level/outcome transition, or a stale-to-fresh return at the
/// same level). Idempotent and coalesced: `next_run_at` is only ever pulled
/// earlier, never pushed out.
async fn nudge_composite_parents(org: &str, child_id: &str, now: i64) {
    let parents = match infra::table::alert_composites::list_parents(
        get_orm_client_ro().await,
        org,
        infra::table::alert_composites::ChildKind::Alert,
        child_id,
    )
    .await
    {
        Ok(parents) => parents,
        Err(error) => {
            log::error!(
                "[COMPOSITE_ALERT] failed to look up parents for {org}/{child_id}: {error}"
            );
            return;
        }
    };
    // SQLite opens the read-only pool with read_only(true), and the loop below writes.
    let db = get_orm_client_rw().await;
    for parent in parents {
        // Order matters: generation first, then the job advance. A completion
        // that later re-reads the generation must observe the nudge.
        if let Err(error) =
            infra::table::alert_composites::increment_evaluation_generation(db, org, &parent.id)
                .await
        {
            log::error!(
                "[COMPOSITE_ALERT] failed to increment generation for parent {org}/{}: {error}",
                parent.id
            );
            continue;
        }
        if let Ok(mut parent_job) = infra::scheduler::get(
            org,
            db::scheduler::TriggerModule::CompositeAlert,
            &parent.id,
        )
        .await
        {
            let debounce_at = now + composite_debounce_secs() * 1_000_000;
            parent_job.next_run_at = parent_job.next_run_at.min(debounce_at);
            if let Err(error) = infra::scheduler::update_trigger(parent_job, false).await {
                log::error!(
                    "[COMPOSITE_ALERT] failed to advance parent {org}/{}: {error}",
                    parent.id
                );
            }
        }
    }
}

/// Pauses a composite that references another composite; only legacy rows do, and none can run.
async fn pause_if_nested(
    composite: &infra::table::alert_composites::CompositeWithChildren,
) -> Result<bool, anyhow::Error> {
    use infra::table::alert_composites::ChildKind;

    let Some(child) = composite
        .children
        .iter()
        .find(|child| child.child_kind == ChildKind::Composite as i16)
    else {
        return Ok(false);
    };
    let definition = &composite.definition;
    log::warn!(
        "[COMPOSITE_ALERT] pausing {}/{}: child {} is a composite, which composites no longer reference",
        definition.org,
        definition.id,
        child.child_alert_id
    );
    crate::alerts::composite::set_composite_enabled(&definition.org, &definition.id, false).await?;
    record_pause(
        &definition.org,
        ObjectType::CompositeAlert,
        &definition.id,
        "references another composite, which can no longer run",
    );
    Ok(true)
}

/// Composite jobs are routed explicitly by their append-only scheduler
/// module. The definition/evaluation service is intentionally separate from
/// the query-alert handler so a composite can never execute child queries.
async fn handle_composite_alert_trigger(
    trace_id: &str,
    mut trigger: db::scheduler::Trigger,
) -> Result<(), anyhow::Error> {
    // Until a production database-backed evaluator can obtain the metadata
    // transaction used for state fencing, a missing/stale definition is
    // completed safely through the epoch-fenced scheduler seam. This path is
    // also the required lifecycle behavior after deletion.
    let db = get_orm_client_rw().await;
    let definition =
        infra::table::alert_composites::get_by_id(db, &trigger.org, &trigger.module_key).await?;
    let Some(definition) = definition else {
        infra::scheduler::delete(
            &trigger.org,
            db::scheduler::TriggerModule::CompositeAlert,
            &trigger.module_key,
        )
        .await?;
        return Ok(());
    };
    if !definition.definition.enabled {
        infra::scheduler::delete(
            &trigger.org,
            db::scheduler::TriggerModule::CompositeAlert,
            &trigger.module_key,
        )
        .await?;
        return Ok(());
    }
    if pause_if_nested(&definition).await? {
        return Ok(());
    }
    let mut scheduled_data: config::meta::triggers::ScheduledTriggerData =
        config::utils::json::from_str(&trigger.data).unwrap_or_default();

    let now = now_micros();
    let child_ids = definition
        .children
        .iter()
        .map(|child| child.child_alert_id.clone())
        .collect::<Vec<_>>();
    let states = infra::table::alert_states::get_rollups(&child_ids).await?;
    let states = states
        .into_iter()
        .map(|state| (state.alert_id.clone(), state))
        .collect::<std::collections::HashMap<_, _>>();
    let resolved =
        infra::table::alert_composites::resolve_many(db, &trigger.org, &child_ids).await?;
    let stale_k = composite_stale_k();
    let mut children = Vec::with_capacity(definition.children.len());
    for child in &definition.children {
        let state = states.get(&child.child_alert_id);
        let (name, alert_type, enabled, cadence_seconds, stale_deadline) =
            match resolved.get(&child.child_alert_id) {
                Some(infra::table::alert_composites::Resolution::Alert(model)) => {
                    let alert: config::meta::alerts::alert::Alert = (**model).clone().try_into()?;
                    if alert.is_real_time {
                        anyhow::bail!("composite child is no longer eligible");
                    }
                    let stale_deadline = state
                        .and_then(|state| state.level_at)
                        .map(|level_at| {
                            config::meta::alerts::composite::alert_stale_deadline_micros(
                                level_at,
                                &alert.trigger_condition,
                                alert.tz_offset,
                                stale_k,
                            )
                        })
                        .transpose()?;
                    (
                        alert.name,
                        if alert.query_condition.slo_condition.is_some() {
                            "slo"
                        } else {
                            "scheduled"
                        },
                        alert.enabled,
                        alert.trigger_condition.frequency.max(1),
                        stale_deadline,
                    )
                }
                Some(infra::table::alert_composites::Resolution::Composite(_)) => {
                    anyhow::bail!("composite child is not eligible")
                }
                _ => anyhow::bail!("composite child definition missing"),
            };
        children.push(crate::alerts::composite::CompositeStateInput {
            alert_id: child.child_alert_id.clone(),
            name,
            alert_type: alert_type.to_string(),
            enabled,
            level: state.and_then(|state| state.level),
            level_at: state.and_then(|state| state.level_at),
            effective_cadence_seconds: cadence_seconds,
            stale_deadline,
        });
    }
    let stale_policy = match definition.definition.stale_child_policy {
        1 => StaleChildPolicy::TreatAsFalse,
        2 => StaleChildPolicy::TreatAsTrue,
        _ => StaleChildPolicy::UseLastState,
    };
    let evaluated = crate::alerts::composite::CompositeEvaluator::evaluate(
        &definition.definition.expression,
        children,
        definition.definition.warning_counts_as_firing,
        stale_policy,
        now,
    )?;
    let previous =
        infra::table::alert_states::get(&definition.definition.id, ROLLUP_GROUP_KEY).await?;

    let base_outcome = if evaluated.result {
        RunOutcome::Firing
    } else {
        RunOutcome::Normal
    };

    let outcome = if definition.definition.pending_period_sec > 0 {
        match &previous {
            // non existent state -> firing = pending
            None if evaluated.result => RunOutcome::Pending,
            // non-existent state -> normal = normal
            None => RunOutcome::Normal,
            Some(state) => match (state.last_outcome.as_ref(), state.since.as_ref()) {
                (None, _) | (Some(RunOutcome::Normal), _) if evaluated.result => {
                    RunOutcome::Pending
                }
                (Some(RunOutcome::Pending), Some(last)) if evaluated.result => {
                    if now - last
                        < definition
                            .definition
                            .pending_period_sec
                            .saturating_mul(1_000_000)
                    {
                        RunOutcome::Pending
                    } else {
                        base_outcome
                    }
                }
                _ => base_outcome,
            },
        }
    } else {
        base_outcome
    };

    let update = apply_outcome(
        &definition.definition.id,
        ROLLUP_GROUP_KEY,
        previous.as_ref(),
        outcome.clone(),
        Some(evaluated.level),
        now,
    );
    trigger.end_time = Some(now);

    let transaction = db.begin().await?;
    let lease_deadline = now + config::get_config().limit.alert_schedule_timeout * 1_000_000;
    if !infra::scheduler::renew_claim_in_transaction(
        &transaction,
        trigger.id,
        trigger.claim_epoch,
        lease_deadline,
    )
    .await?
    {
        transaction.rollback().await?;
        return Ok(());
    }
    let mut current_query =
        infra::table::entity::alert_composites::Entity::find_by_id(&definition.definition.id)
            .filter(infra::table::entity::alert_composites::Column::Org.eq(&trigger.org));
    if transaction.get_database_backend() == sea_orm::DatabaseBackend::Postgres {
        current_query = current_query.lock(sea_orm::sea_query::LockType::Update);
    }
    let current = current_query.one(&transaction).await?;
    if current.is_none_or(|current| {
        !current.enabled
            || current.evaluation_generation != definition.definition.evaluation_generation
    }) {
        transaction.rollback().await?;
        trigger.status = db::scheduler::TriggerStatus::Waiting;
        trigger.next_run_at = now + composite_debounce_secs() * 1_000_000;
        let _ = infra::scheduler::complete_claim(trigger).await?;
        return Ok(());
    }
    db::alerts::alert_states::persist_and_commit(transaction, &update).await?;
    if let Some(c) = crate::alerts::lifecycle::update_clear(
        previous.as_ref(),
        &update,
        now,
        crate::alerts::lifecycle::ClearKind::Recovered,
    ) {
        crate::alerts::lifecycle::on_all_cleared(&trigger.org, &definition.definition.id, &[c])
            .await;
    }

    let mut delivery_retry_at = None;
    let mut delivery_error = None;
    let downtime = if evaluated.result {
        composite_downtime(&definition.definition, now)
    } else {
        None
    };
    let suppressed_by = composite_suppressed_by(&outcome, downtime.as_ref());
    let mut ack_suppressed_by: Option<String> = None;
    if evaluated.result {
        scheduled_data.last_satisfied_at = Some(now);
        // Hoisted: correlation runs in the deliverable branch, but paging needs the answer.
        #[cfg(feature = "enterprise")]
        let mut composite_incident_handled = false;

        let delivery = if matches!(outcome, RunOutcome::Pending) {
            DeliveryDecision::SuppressedByPending
        } else if let Some(downtime) = suppressed_by {
            DeliveryDecision::SuppressedByDowntime(downtime.id.clone())
        } else {
            let last_notified = scheduled_data
                .last_notified_level
                .and_then(config::meta::alerts::level::AlertLevel::from_i32);
            let decision = config::meta::alerts::level::delivery_decision(
                evaluated.level,
                last_notified,
                scheduled_data.delivery_silenced_until,
                now,
                Some(true),
            );
            let ack = crate::alerts::ack::in_force(
                &trigger.org,
                &definition.definition.id,
                ROLLUP_GROUP_KEY,
                update.state.as_ref().and_then(|s| s.firing_started_at),
            )
            .await;
            match ack {
                Some(ack) if decision.ack_withholds(last_notified) => {
                    crate::alerts::alert::count_suppressed_run(&trigger.org, "alerts");
                    ack_suppressed_by = Some(ack.acked_by.clone());
                    DeliveryDecision::SuppressedByAck(ack.acked_by)
                }
                _ => decision,
            }
        };
        let has_targets = !definition
            .definition
            .destinations
            .as_array()
            .is_none_or(Vec::is_empty);
        #[cfg(feature = "enterprise")]
        let opens_incident = composite_opens_incident(
            has_targets,
            definition.definition.creates_incident
                && crate::alerts::incidents::incidents_enabled(&trigger.org),
        );
        if delivery.should_deliver() && has_targets {
            let notification_alert =
                crate::alerts::composite::notification_alert(&definition.definition);
            let notification_row = composite_notification_row(
                &definition.definition.expression,
                evaluated.result,
                &evaluated.children,
            );
            let rows = [notification_row];

            #[cfg(feature = "enterprise")]
            let (incident_handled, incident_notify_error) = if opens_incident {
                match crate::alerts::incidents::correlate_alert_to_incident(
                    &notification_alert,
                    &rows[0],
                    &rows,
                    now,
                    Some(evaluated.level),
                    Some(i32::from(evaluated.result) as f64),
                    None,
                    None,
                )
                .await
                {
                    Ok(Some(correlated)) => (true, correlated.notify_error),
                    Ok(None) => (false, None),
                    Err(error) => {
                        log::error!(
                            "[COMPOSITE_ALERT] incident correlation failed for {}/{}: {error}",
                            trigger.org,
                            definition.definition.id
                        );
                        (false, None)
                    }
                }
            } else {
                (false, None)
            };
            #[cfg(not(feature = "enterprise"))]
            let (incident_handled, incident_notify_error) = (false, None);

            #[cfg(feature = "enterprise")]
            {
                composite_incident_handled = incident_handled;
            }

            let delivery_result = if incident_handled {
                Ok(crate::alerts::alert::NotificationOutcome::default())
            } else {
                let skip_destinations = &scheduled_data.notified_destinations;
                notification_alert
                    .send_notification(
                        trace_id,
                        &rows,
                        now,
                        None,
                        now,
                        Some(evaluated.level),
                        Some(i32::from(evaluated.result) as f64),
                        None,
                        skip_destinations,
                        None,
                    )
                    .await
            };
            delivery_error = composite_delivery_error(&delivery_result, incident_notify_error);
            if let Some(failed) = composite_failed_send_update(
                update.state.as_ref(),
                &delivery_result,
                evaluated.level,
                now,
            ) && let Err(e) = db::alerts::alert_states::persist(&failed, None).await
            {
                log::error!(
                    "[COMPOSITE_ALERT] could not record the failed delivery on {}/{}: {e}",
                    trigger.org,
                    definition.definition.id
                );
            }
            let cycle_ends = composite_cycle_ends(
                &delivery_result,
                trigger.retries,
                get_scheduler_max_retries(),
            );
            match delivery_result {
                Ok(outcome) if cycle_ends => {
                    scheduled_data.last_notified_level = Some(evaluated.level.to_i32());
                    scheduled_data.delivery_silenced_until = definition
                        .definition
                        .silence_seconds
                        .checked_mul(1_000_000)
                        .and_then(|window| now.checked_add(window));
                    if outcome.failed.is_empty() {
                        trigger.retries = 0;
                    }
                }
                Ok(outcome) => {
                    scheduled_data.notified_destinations =
                        merge_ledger(&scheduled_data.notified_destinations, &outcome.succeeded);
                    trigger.retries = trigger.retries.saturating_add(1);
                    delivery_retry_at = Some(now.saturating_add(10_000_000));
                }
                Err(error) => {
                    log::error!(
                        "[COMPOSITE_ALERT] delivery failed for {}/{}: {error}",
                        trigger.org,
                        definition.definition.id
                    );
                    if !cycle_ends {
                        trigger.retries = trigger.retries.saturating_add(1);
                        delivery_retry_at = Some(now.saturating_add(10_000_000));
                    }
                }
            }
        }

        #[cfg(feature = "enterprise")]
        if let Some(downtime) = suppressed_by {
            if opens_incident {
                let notification_alert =
                    crate::alerts::composite::notification_alert(&definition.definition);
                let rows = [composite_notification_row(
                    &definition.definition.expression,
                    evaluated.result,
                    &evaluated.children,
                )];
                correlate_muted_incident(
                    trace_id,
                    &notification_alert,
                    &rows,
                    now,
                    Some(evaluated.level),
                    downtime,
                    None,
                )
                .await;
            }
            crate::alerts::alert::count_suppressed_run(&trigger.org, "alerts");
        }

        // Outside the deliverable branch: a silenced composite never reaches correlation.
        #[cfg(feature = "enterprise")]
        if downtime.is_none() {
            let notification_alert =
                crate::alerts::composite::notification_alert(&definition.definition);
            let rows = [composite_notification_row(
                &definition.definition.expression,
                evaluated.result,
                &evaluated.children,
            )];
            if !composite_incident_handled
                && o2_enterprise::enterprise::oncall::is_enabled_for(&trigger.org)
            {
                page_for_alert_firing(trace_id, &notification_alert, &rows).await;
            }
            delivery_error = crate::alerts::alert::with_unlicensed_page_reason(
                delivery_error,
                unlicensed_reason_for_firing(&notification_alert, &rows).await,
            );
        }
    }

    // Publish composite history through the existing trigger path with an
    // `alert_type="composite"` discriminator (§12.4). `actual_value` is the
    // boolean result (1/0); threshold fields are absent.
    publish_triggers_usage(TriggerData {
        _timestamp: now,
        org: trigger.org.clone(),
        module: TriggerDataType::CompositeAlert,
        key: format!(
            "{}/{}",
            definition.definition.name, definition.definition.id
        ),
        status: if suppressed_by.is_some() || ack_suppressed_by.is_some() {
            RunOutcome::Suppressed
        } else if delivery_error.is_some() {
            RunOutcome::NotifyFailed
        } else {
            outcome.clone()
        },
        error: delivery_error,
        downtime_id: suppressed_by.map(|d| d.id.clone()),
        delivery_attempted: (suppressed_by.is_some() || ack_suppressed_by.is_some())
            .then_some(false),
        acked_by: ack_suppressed_by,
        actual_value: Some(i32::from(evaluated.result) as f64),
        level: Some(evaluated.level.to_i32()),
        scheduler_trace_id: Some(trace_id.to_string()),
        retries: trigger.retries,
        is_realtime: trigger.is_realtime,
        is_silenced: trigger.is_silenced,
        start_time: now,
        end_time: now,
        next_run_at: trigger.next_run_at,
        #[cfg(feature = "enterprise")]
        siem: composite_history_siem(&definition.definition),
        ..Default::default()
    });

    // A list kept past the cycle would skip those destinations on the next firing.
    if delivery_retry_at.is_none() {
        scheduled_data.notified_destinations.clear();
        trigger.retries = 0;
    }

    log::info!(
        "[COMPOSITE_ALERT] trace_id={trace_id} composite_id={} generation_start={} generation_end={} child_count={} result={} stale_count={} nudge_reason=scheduler error_code=",
        definition.definition.id,
        definition.definition.evaluation_generation,
        definition.definition.evaluation_generation,
        evaluated.children.len(),
        evaluated.result,
        evaluated
            .children
            .iter()
            .filter(|child| child.stale)
            .count(),
    );
    let sweep_at = now + composite_sweep_secs() * 1_000_000;
    trigger.status = db::scheduler::TriggerStatus::Waiting;
    trigger.next_run_at = evaluated
        .next_stale_deadline
        .map(|deadline| deadline.saturating_add(1).min(sweep_at))
        .unwrap_or(sweep_at);
    if let Some(retry_at) = delivery_retry_at {
        trigger.next_run_at = trigger.next_run_at.min(retry_at);
    }
    // Lost-wakeup protection (§11.4): a child nudge, manual trigger, or
    // mutation that lands after the state transaction commits advances
    // `evaluation_generation`. If the generation has moved past the snapshot
    // taken at the start of this run, completion must schedule another run no
    // later than `now + debounce` rather than overwrite that event with the
    // sweep deadline.
    if let Ok(Some(current_generation)) =
        infra::table::alert_composites::current_generation(db, &trigger.org, &trigger.module_key)
            .await
        && current_generation > definition.definition.evaluation_generation
    {
        trigger.next_run_at = trigger
            .next_run_at
            .min(now + composite_debounce_secs() * 1_000_000);
    }
    trigger.data = config::utils::json::to_string(&scheduled_data)?;
    let _ = infra::scheduler::complete_claim(trigger).await?;
    Ok(())
}

/// Whether a matched evaluation's rows go to the notification path.
fn should_notify_rows(rows_empty: bool, multi_alert: bool) -> bool {
    // A zero-row `<`/`=` match still fires; only per-group dispatch has no group to send it to.
    !rows_empty || !multi_alert
}

/// A composite has no query and no row, so its `key:value` tags are its identity.
#[cfg(feature = "enterprise")]
fn composite_downtime(
    definition: &infra::table::entity::alert_composites::Model,
    now: i64,
) -> Option<config::meta::downtimes::ActiveDowntime> {
    if !alert_downtimes_in(&definition.org) {
        return None;
    }
    let tags: Vec<String> = definition
        .tags
        .clone()
        .and_then(|value| serde_json::from_value(value).ok())
        .unwrap_or_default();
    let dims = o2_enterprise::enterprise::downtimes::scope::composite_dimensions(&tags);
    crate::alerts::downtimes::active_for_alert(
        &definition.org,
        &definition.id,
        &definition.folder_id,
        &dims,
        &tags,
        now,
    )
}

#[cfg(not(feature = "enterprise"))]
fn composite_downtime(
    _definition: &infra::table::entity::alert_composites::Model,
    _now: i64,
) -> Option<config::meta::downtimes::ActiveDowntime> {
    None
}

/// A Pending composite is held by its pending period, so no downtime suppresses or correlates it.
fn composite_suppressed_by<'a>(
    outcome: &RunOutcome,
    downtime: Option<&'a config::meta::downtimes::ActiveDowntime>,
) -> Option<&'a config::meta::downtimes::ActiveDowntime> {
    downtime.filter(|_| !matches!(outcome, RunOutcome::Pending))
}

/// A composite with no destinations delivers nothing, so it opens no incident.
#[cfg(feature = "enterprise")]
fn composite_opens_incident(has_targets: bool, creates_incident: bool) -> bool {
    has_targets && creates_incident
}

/// `row` marked as a SIEM run when it belongs to a SIEM detection.
#[cfg(feature = "enterprise")]
pub(crate) fn siem_marked(mut row: TriggerData, siem_detection: bool) -> TriggerData {
    if siem_detection {
        row.siem = Some(true);
    }
    row
}

/// Without Security no run is a SIEM run.
#[cfg(not(feature = "enterprise"))]
pub(crate) fn siem_marked(row: TriggerData, _siem_detection: bool) -> TriggerData {
    row
}

/// A marked composite's run rows go to the SIEM run stream, like a detection's.
#[cfg(feature = "enterprise")]
fn composite_history_siem(
    definition: &infra::table::entity::alert_composites::Model,
) -> Option<bool> {
    infra::table::alert_composites::marks_siem(definition.context_attributes.as_ref())
        .then_some(true)
}

/// Why a composite's send, or its incident's notification, left a destination unnotified.
fn composite_delivery_error(
    delivery: &Result<NotificationOutcome, AlertError>,
    incident_notify_error: Option<String>,
) -> Option<String> {
    let delivery_error = match delivery {
        Ok(outcome) if outcome.failed.is_empty() => None,
        Ok(outcome) => Some(outcome.error_message.trim().to_owned()),
        Err(error) => Some(crate::alerts::alert::send_failure_message(error)),
    };
    match incident_notify_error {
        None => delivery_error,
        incident_error => Some(crate::alerts::alert::with_incident_notify_error(
            delivery_error.unwrap_or_default(),
            incident_error,
        )),
    }
}

/// Whether a failed send ends its cycle.
fn retries_exhausted(retries: i32, max_retries: i32) -> bool {
    retries + 1 >= max_retries
}

/// Whether this send ends a composite's notification cycle instead of retrying what failed.
fn composite_cycle_ends(
    delivery: &Result<NotificationOutcome, AlertError>,
    retries: i32,
    max_retries: i32,
) -> bool {
    match delivery {
        Ok(outcome) => outcome.failed.is_empty() || retries + 1 >= max_retries,
        Err(_) => retries_exhausted(retries, max_retries),
    }
}

/// The state rewrite a composite's failed send owes, as a scheduled alert records it. [pure]
fn composite_failed_send_update(
    committed: Option<&config::meta::alerts::state::AlertState>,
    delivery: &Result<NotificationOutcome, AlertError>,
    level: config::meta::alerts::level::AlertLevel,
    now: i64,
) -> Option<config::meta::alerts::state::StateUpdate> {
    if delivery
        .as_ref()
        .is_ok_and(|outcome| outcome.failed.is_empty())
    {
        return None;
    }
    let committed = committed?;
    Some(config::meta::alerts::state::apply_outcome(
        &committed.alert_id,
        &committed.group_key,
        Some(committed),
        RunOutcome::NotifyFailed,
        Some(level),
        now,
    ))
}

fn composite_notification_row(
    expression: &str,
    result: bool,
    children: &[crate::alerts::composite::EvaluatedChild],
) -> config::utils::json::Map<String, config::utils::json::Value> {
    let mut resolved_expression = expression.to_string();
    for child in children {
        resolved_expression =
            resolved_expression.replace(&format!("{{{}}}", child.alert_id), &child.name);
    }
    let value = config::utils::json::json!({
        "composite_result": result,
        "composite_expression": resolved_expression,
        "composite_expression_ids": expression,
        "firing_children": children.iter().filter(|child| child.truth).map(|child| child.name.clone()).collect::<Vec<_>>(),
        "stale_children": children.iter().filter(|child| child.stale).map(|child| child.name.clone()).collect::<Vec<_>>(),
        "child_states": children.iter().map(|child| config::utils::json::json!({
            "alert_id": child.alert_id,
            "name": child.name,
            "alert_type": child.alert_type,
            "enabled": child.enabled,
            "level": child.level.map(|level| level.to_string()),
            "level_at": child.level_at,
            "stale": child.stale,
            "truth": child.truth,
        })).collect::<Vec<_>>(),
    });
    value.as_object().cloned().unwrap_or_default()
}

/// Handle an anomaly detection trigger.
///
/// Loads the config, runs detection via the enterprise crate (if trained),
/// then reschedules the trigger according to `schedule_interval`.
async fn handle_anomaly_detection_triggers(
    mut trigger: db::scheduler::Trigger,
) -> Result<(), anyhow::Error> {
    use config::utils::time::now_micros;
    use infra::table::anomaly_detection::config as anomaly_config_table;

    let anomaly_id = trigger.module_key.clone();

    log::info!(
        "[anomaly_detection] trigger fired for {anomaly_id} (org={})",
        trigger.org
    );

    // Anomaly detection turned off at runtime via O2_ANOMALY_DETECTION_DISABLED — skip detection
    // but keep the trigger alive so it resumes if the feature is re-enabled on restart.
    #[cfg(feature = "enterprise")]
    if o2_enterprise::enterprise::common::config::get_config()
        .anomaly_detection
        .disabled
    {
        trigger.next_run_at = now_micros() + 60 * 1_000_000;
        // Completed is never pulled again, and nothing re-arms it when the switch comes back on.
        trigger.status = db::scheduler::TriggerStatus::Waiting;
        record_anomaly_outcome(&mut trigger, &RunOutcome::Skipped, now_micros());
        db::scheduler::update_trigger(trigger, true, "").await?;
        return Ok(());
    }

    let db = get_orm_client_rw().await;

    let config = anomaly_config_table::get_by_id(db, &trigger.org, &anomaly_id)
        .await
        .map_err(|e| anyhow::anyhow!(e.to_string()))?;

    // If config is not found locally, it may not have synced yet from the primary
    // region (super cluster race: trigger row arrives before ConfigCreate NATS message).
    // Reschedule instead of deleting so detection can proceed once the config syncs.
    // The trigger is cleaned up via ConfigDelete in the super cluster queue, not here.
    let Some(config) = config else {
        log::warn!(
            "[anomaly_detection] config not found locally for id={anomaly_id} org={} — \
             trigger row arrived before ConfigCreate synced; rescheduling +60s. \
             If this persists the ConfigCreate NATS message may have been lost.",
            trigger.org
        );
        trigger.next_run_at = now_micros() + 60 * 1_000_000;
        trigger.status = db::scheduler::TriggerStatus::Waiting;
        db::scheduler::update_trigger(trigger, true, "").await?;
        return Ok(());
    };

    // If not yet trained or disabled, skip and publish a Skipped trigger record.
    if !config.is_trained || !config.enabled {
        trigger.next_run_at = now_micros() + 60 * 1_000_000;
        trigger.status = db::scheduler::TriggerStatus::Waiting;
        // Untrained only: a DISABLED config is not running, and its last real
        // outcome is what should stand when it is re-enabled.
        if !config.is_trained {
            record_anomaly_outcome(&mut trigger, &RunOutcome::Skipped, now_micros());
        }
        db::scheduler::update_trigger(trigger.clone(), true, "").await?;

        usage_reporting::publish_triggers_usage(TriggerData {
            _timestamp: now_micros(),
            org: trigger.org.clone(),
            module: TriggerDataType::AnomalyDetection,
            key: format!("{}/{}", config.name, anomaly_id),
            next_run_at: trigger.next_run_at,
            is_realtime: false,
            is_silenced: false,
            status: RunOutcome::Skipped,
            start_time: now_micros(),
            end_time: now_micros(),
            retries: trigger.retries,
            error: Some(if !config.is_trained {
                "skipped: model not yet trained".to_string()
            } else {
                "skipped: config disabled".to_string()
            }),
            ..Default::default()
        });

        return Ok(());
    }

    // Run detection via enterprise and track outcome for the triggers stream.
    let run_start_us = now_micros();
    #[cfg_attr(not(feature = "enterprise"), allow(unused_mut))]
    let mut downtime_id: Option<String> = None;
    let (trigger_status, trigger_error, trigger_success_response, gate_passed) = {
        #[cfg(feature = "enterprise")]
        {
            match o2_enterprise::enterprise::anomaly_detection::scheduler::run_detection_for_config(
                &anomaly_id,
            )
            .await
            {
                Ok(run) => {
                    if run.suppressed_by.is_some() {
                        crate::alerts::alert::count_suppressed_run(
                            &trigger.org,
                            "anomaly_detections",
                        );
                    }
                    downtime_id = run.suppressed_by.clone();
                    (
                        anomaly_run_status(&run),
                        run.notify_error.clone(),
                        Some(
                            serde_json::json!({ "anomalies_found": run.anomaly_count }).to_string(),
                        ),
                        run.gate_passed,
                    )
                }
                Err(e) => {
                    log::error!(
                        "[anomaly_detection] detection failed for {}/{anomaly_id}: {e}",
                        trigger.org
                    );
                    (RunOutcome::Error, Some(e.to_string()), None, false)
                }
            }
        }
        #[cfg(not(feature = "enterprise"))]
        {
            (
                RunOutcome::Skipped,
                Some("enterprise feature not enabled".to_string()),
                None,
                false,
            )
        }
    };
    let run_end_us = now_micros();

    let interval_us = parse_detection_interval_to_micros(&config.schedule_interval);
    let next_run = now_micros() + interval_us;
    let record = AnomalyRunRecord {
        status: trigger_status.clone(),
        error: trigger_error,
        success_response: trigger_success_response,
        gate_passed,
        downtime_id,
        start_us: run_start_us,
        end_us: run_end_us,
    };
    record_anomaly_run(&mut trigger, &config.name, &record, next_run);

    // If detection succeeded and the config is trained but status is not Active
    // (e.g. stuck at Waiting after a manual retrain request that hasn't been
    // processed by the training scheduler yet, or processed but status not yet
    // flipped), move it to Active so the UI reflects the real state.
    #[cfg(feature = "enterprise")]
    if detection_ran(&trigger_status) && config.is_trained {
        use o2_enterprise::enterprise::anomaly_detection::types::Status as AnomalyStatus;
        if config.status != AnomalyStatus::Active.to_i32() {
            use infra::table::entity::anomaly_detection_config as anomaly_entity;
            use sea_orm::{ColumnTrait, EntityTrait, IntoActiveModel, QueryFilter, Set};

            let mut active = config.into_active_model();
            active.status = Set(AnomalyStatus::Active.to_i32());
            active.updated_at = Set(run_end_us);
            // Without this predicate a stale Active write spawns a second concurrent training.
            match anomaly_entity::Entity::update_many()
                .set(active)
                .filter(anomaly_entity::Column::AnomalyId.eq(anomaly_id.as_str()))
                .filter(anomaly_entity::Column::Status.ne(AnomalyStatus::Training.to_i32()))
                // A refusal during this run revoked the model, so its status must survive.
                .filter(anomaly_entity::Column::IsTrained.eq(true))
                .exec(db)
                .await
            {
                // Losing the CAS means a training holds the row and writes the real status itself.
                Ok(res) if res.rows_affected == 0 => log::debug!(
                    "[anomaly_detection] status not reset to Active for {anomaly_id}: a training \
                     claim holds the row"
                ),
                Ok(_) => {}
                Err(e) => log::warn!(
                    "[anomaly_detection] failed to reset status to Active for {}/{anomaly_id}: {e}",
                    trigger.org
                ),
            }
        }
    }

    // Reschedule.
    trigger.next_run_at = next_run;
    trigger.status = db::scheduler::TriggerStatus::Waiting;
    db::scheduler::update_trigger(trigger, true, "").await?;

    Ok(())
}

/// The model executed: anomalies found (delivered or not), none found, or muted by a downtime.
#[cfg(feature = "enterprise")]
fn detection_ran(outcome: &RunOutcome) -> bool {
    matches!(
        outcome,
        RunOutcome::Firing | RunOutcome::NotifyFailed | RunOutcome::Normal | RunOutcome::Suppressed
    )
}

/// Stamp the run outcome onto the trigger, the only per-row record of it —
/// anomaly detection writes no `alert_states` rollup the list could read.
/// As scheduled alerts: the condition met is Firing even when cooldown silenced it.
#[cfg(feature = "enterprise")]
pub(crate) fn anomaly_run_status(
    run: &o2_enterprise::enterprise::anomaly_detection::scheduler::DetectionRunOutcome,
) -> RunOutcome {
    if run.claim_lost || run.ineligible {
        RunOutcome::Skipped
    } else if run.suppressed_by.is_some() {
        RunOutcome::Suppressed
    } else if run.notify_failed {
        RunOutcome::NotifyFailed
    } else if run.gate_passed {
        RunOutcome::Firing
    } else {
        RunOutcome::Normal
    }
}

/// The run's alert-history row in the triggers stream; it writes nothing to `scheduled_jobs`.
pub(crate) fn publish_anomaly_run(
    trigger: &db::scheduler::Trigger,
    config_name: &str,
    record: &AnomalyRunRecord,
    next_run_at: i64,
) {
    usage_reporting::publish_triggers_usage(TriggerData {
        _timestamp: record.start_us,
        org: trigger.org.clone(),
        module: TriggerDataType::AnomalyDetection,
        key: format!("{config_name}/{}", trigger.module_key),
        next_run_at,
        is_realtime: false,
        is_silenced: false,
        status: record.status.clone(),
        start_time: record.start_us,
        end_time: record.end_us,
        retries: trigger.retries,
        error: record.error.clone(),
        success_response: record.success_response.clone(),
        evaluation_took_in_secs: Some((record.end_us - record.start_us) as f64 / 1_000_000.0),
        downtime_id: record.downtime_id.clone(),
        ..Default::default()
    });
}

/// Publish the run's history row and stamp the trigger's data blob, as alerts do.
fn record_anomaly_run(
    trigger: &mut db::scheduler::Trigger,
    config_name: &str,
    record: &AnomalyRunRecord,
    next_run_at: i64,
) {
    publish_anomaly_run(trigger, config_name, record, next_run_at);
    // Satisfied means the alert condition was met, the same rule that records Firing.
    if record.gate_passed {
        let mut td = ScheduledTriggerData::from_json_string(&trigger.data).unwrap_or_default();
        td.last_satisfied_at = Some(record.end_us);
        trigger.data = td.to_json_string();
    }
    record_anomaly_outcome(trigger, &record.status, record.end_us);
}

fn record_anomaly_outcome(trigger: &mut db::scheduler::Trigger, outcome: &RunOutcome, at: i64) {
    use config::meta::triggers::ScheduledTriggerData;
    // Skip rather than default on a parse failure: rewriting the blob would
    // erase `last_satisfied_at`, and for an untrained config that repeats hourly.
    let Ok(mut td) = ScheduledTriggerData::from_json_string(&trigger.data) else {
        return;
    };
    td.last_outcome = Some(outcome.to_string());
    td.last_outcome_at = Some(at);
    trigger.data = td.to_json_string();
}

/// Parse a stored schedule into microseconds, at the floor or above; an unusable one keeps the
/// 5 minute default.
fn parse_detection_interval_to_micros(interval: &str) -> i64 {
    const DEFAULT_MICROS: i64 = 5 * 60 * 1_000_000;
    let s = interval.trim();
    // Old rows stored bare minutes; every other form is the grammar the validator accepted.
    let secs = match s.parse::<i64>() {
        Ok(minutes) => minutes.checked_mul(60),
        Err(_) => config::utils::time::parse_interval(s).ok(),
    };
    match secs
        .filter(|secs| *secs > 0)
        .map(|secs| secs.max(config::utils::time::MIN_ANOMALY_SCHEDULE_SECONDS))
        .and_then(|secs| secs.checked_mul(1_000_000))
    {
        Some(micros) => micros,
        None => {
            log::warn!(
                "[anomaly_detection] unusable schedule_interval '{interval}', using the 5 minute default"
            );
            DEFAULT_MICROS
        }
    }
}

/// Returns the skipped timestamps and the final timestamp to evaluate the alert.
/// `tz_offset` is in minutes
/// Frequency is in seconds
#[allow(clippy::too_many_arguments)]
fn get_skipped_timestamps(
    supposed_to_run_at: i64,
    cron: &str,
    tz_offset: i32,
    frequency: i64,
    delay: i64,
    align_time: bool,
    now: i64,
    timezone_str: Option<&str>,
) -> (Vec<i64>, i64) {
    let mut skipped_timestamps = Vec::new();
    let mut next_run_at;
    if !cron.is_empty() {
        let Some((skipped, next)) =
            skipped_cron_timestamps(supposed_to_run_at, cron, timezone_str, tz_offset, delay)
        else {
            log::warn!(
                "[ALERT] cron '{cron}' with tz_offset {tz_offset} cannot be evaluated, skipping none"
            );
            let final_timestamp = if align_time { supposed_to_run_at } else { now };
            return (skipped_timestamps, final_timestamp);
        };
        skipped_timestamps = skipped;
        next_run_at = next;
    } else {
        next_run_at = if align_time {
            TriggerCondition::align_time(
                supposed_to_run_at + second_micros(frequency),
                tz_offset,
                Some(frequency),
                timezone_str,
            )
        } else {
            supposed_to_run_at + second_micros(frequency)
        };

        while next_run_at <= supposed_to_run_at + delay {
            skipped_timestamps.push(next_run_at);
            next_run_at += second_micros(frequency);
        }
    }
    // Final timestamp is what we should use to evaluate the alert
    let final_timestamp = if !align_time {
        now
    } else if skipped_timestamps.is_empty() {
        supposed_to_run_at
    } else {
        // Pop the last timestamp if it is greater than the supposed to run at
        if skipped_timestamps.last().unwrap() > &supposed_to_run_at {
            skipped_timestamps.pop().unwrap()
        } else {
            next_run_at
        }
    };
    (skipped_timestamps, final_timestamp)
}

/// The slot a run's delay counts from; an unaligned window ends at now, which would hide all lag.
fn late_against(
    supposed_to_run_at: i64,
    skipped_timestamps: &[i64],
    final_end_time: i64,
    align_time: bool,
) -> i64 {
    if align_time {
        return final_end_time;
    }
    skipped_timestamps
        .last()
        .copied()
        .unwrap_or(supposed_to_run_at)
}

/// Cron runs within `delay` plus the next one, or `None` when the schedule cannot be evaluated.
fn skipped_cron_timestamps(
    supposed_to_run_at: i64,
    cron: &str,
    timezone: Option<&str>,
    tz_offset: i32,
    delay: i64,
) -> Option<(Vec<i64>, i64)> {
    let cron = Schedule::from_str(cron).ok()?;
    let after = DateTime::from_timestamp_micros(supposed_to_run_at)?;
    let until = DateTime::from_timestamp_micros(supposed_to_run_at.saturating_add(delay))?;
    let (fires, next) = cron_fires_between(&cron, timezone, tz_offset, after, until)?;
    let skipped = fires.iter().map(|t| t.timestamp_micros()).collect();
    Some((skipped, next.timestamp_micros()))
}

/// Merge this attempt's successful destinations into the retry ledger
/// (templates-v2 §6.1).
///
/// Append-only and order-preserving: `prior` entries keep their positions and
/// duplicates are dropped, so a destination that landed on attempt 1 is listed
/// exactly once no matter how many attempts follow. The result is what the
/// NEXT attempt passes as `skip_destinations`, so a double entry would be
/// harmless but an ordering change makes the persisted data harder to reason
/// about in an incident.
pub(crate) fn merge_ledger(prior: &[String], succeeded: &[String]) -> Vec<String> {
    let mut out = prior.to_vec();
    for s in succeeded {
        if !out.iter().any(|p| p == s) {
            out.push(s.clone());
        }
    }
    out
}

/// Never propagates: a missing blast radius costs the impacted teams a page, an error the owner.
#[cfg(feature = "enterprise")]
pub(crate) async fn impacted_services(
    org_id: &str,
    dimensions: &std::collections::HashMap<String, String>,
) -> Result<Vec<String>, config::meta::oncall::NoBlastRadius> {
    use config::meta::oncall::NoBlastRadius;

    use crate::traces::service_graph::{
        DEFAULT_QUERY_WINDOW_MINUTES,
        v4::read::{callers_from, instant, q_callers, q_org_requests, scalar_sum},
    };

    let Some(failing) = dimensions.get("service") else {
        return Err(NoBlastRadius::NoServiceDimension);
    };
    let range_secs = DEFAULT_QUERY_WINDOW_MINUTES * 60;
    let end = now_micros();
    let Ok(query) = q_callers(failing, range_secs) else {
        return Err(NoBlastRadius::NoGraph);
    };
    let callers = match instant(org_id, &query, end).await {
        Ok(rows) => callers_from(&rows, failing),
        Err(_) => return Err(NoBlastRadius::NoGraph),
    };
    if !callers.is_empty() {
        return Ok(callers);
    }
    // No callers means "nothing calls it" only when the org has a graph at all.
    match instant(org_id, &q_org_requests(range_secs), end).await {
        Ok(rows) if scalar_sum(&rows) > 0.0 => Err(NoBlastRadius::NothingCallsIt {
            service: failing.clone(),
        }),
        _ => Err(NoBlastRadius::NoGraph),
    }
}

/// Shared by the alert and the incident path so the two cannot drift apart.
#[cfg(feature = "enterprise")]
pub(crate) async fn page_blast_radius(
    org_id: &str,
    origin: &config::meta::oncall::Response,
    dimensions: &std::collections::HashMap<String, String>,
) -> Result<(), anyhow::Error> {
    use o2_enterprise::enterprise::oncall::escalation;

    let now = now_micros();
    match impacted_services(org_id, dimensions).await {
        Ok(impacted) => escalation::page_impacted(org_id, origin, &impacted, now)
            .await
            .map(|_| ()),
        Err(why) => escalation::note_no_blast_radius(org_id, &origin.id, &why, now).await,
    }
}

/// Stage A of on-call routing, one map per group; paging and the downtime check both read it.
#[cfg(feature = "enterprise")]
pub(crate) async fn alert_identity(
    alert: &config::meta::alerts::alert::Alert,
    rows: &[config::utils::json::Map<String, config::utils::json::Value>],
) -> Vec<HashMap<String, String>> {
    let semantic_groups =
        crate::db::system_settings::get_semantic_field_groups(&alert.org_id).await;
    let empty_row = config::utils::json::Map::new();
    let first_row = rows.first().unwrap_or(&empty_row);
    // Row first, then the alert's conditions: an aggregating alert has no identity columns.
    let mut identity: Vec<HashMap<String, String>> =
        if alert.query_condition.multi_alert_enabled() && !rows.is_empty() {
            let group_by = alert
                .query_condition
                .aggregation
                .as_ref()
                .and_then(|a| a.group_by.clone())
                .unwrap_or_default();
            let mut by_key: Vec<(String, _)> =
                config::meta::alerts::dispatch::rows_by_group_key(rows, &group_by)
                    .into_iter()
                    .collect();
            // Must stay sorted: `HashMap` order decides `by_team[0]` above the fan-out cap.
            by_key.sort_by(|a, b| a.0.cmp(&b.0));
            by_key
                .iter()
                .map(|(_, row)| {
                    o2_enterprise::enterprise::oncall::routing::dimensions_for_alert(
                        &semantic_groups,
                        &alert.query_condition,
                        row,
                    )
                })
                .collect()
        } else {
            vec![
                o2_enterprise::enterprise::oncall::routing::dimensions_for_alert(
                    &semantic_groups,
                    &alert.query_condition,
                    first_row,
                ),
            ]
        };
    // Last resort, matching the incident path so a checkbox about incidents cannot reroute.
    if !rows.is_empty()
        && identity.iter().all(|d| d.is_empty())
        && let Some(service) =
            crate::alerts::incidents::correlated_service_for_routing(&alert.org_id, first_row).await
    {
        for dims in &mut identity {
            dims.insert(
                config::meta::oncall::SERVICE_DIMENSION.to_string(),
                service.clone(),
            );
        }
        log::debug!(
            "{}/{}: no identity fields in the result row; using the correlated service \
             `{service}`",
            alert.org_id,
            alert.name,
        );
    }
    identity
}

/// One map per SQL group, PromQL series or row, so one muted row never decides for the others.
#[cfg(feature = "enterprise")]
pub(crate) async fn downtime_identities(
    alert: &config::meta::alerts::alert::Alert,
    rows: &[config::utils::json::Map<String, config::utils::json::Value>],
) -> Vec<HashMap<String, String>> {
    downtime_identities_by_key(alert, rows)
        .await
        .into_iter()
        .map(|(_, dims)| dims)
        .collect()
}

/// Shared by the composite and manual-trigger producers so `creates_incident` cannot drift.
#[cfg(feature = "enterprise")]
pub(crate) async fn page_for_alert_firing(
    trace_id: &str,
    alert: &config::meta::alerts::alert::Alert,
    rows: &[config::utils::json::Map<String, config::utils::json::Value>],
) {
    if rows.is_empty() || alert.id.is_none() {
        // Nothing fired, or the signal has no stable id to key a record on.
        return;
    }
    let group_dimensions = alert_identity(alert, rows).await;
    page_for_alert_identity(trace_id, alert, &group_dimensions).await;
}

/// Why this firing's page was withheld, when it would have reached a team under a valid license.
#[cfg(feature = "enterprise")]
pub(crate) async fn unlicensed_reason_for_firing(
    alert: &config::meta::alerts::alert::Alert,
    rows: &[config::utils::json::Map<String, config::utils::json::Value>],
) -> Option<&'static str> {
    if o2_enterprise::enterprise::oncall::denial_for(&alert.org_id).is_none()
        || rows.is_empty()
        || alert.id.is_none()
    {
        return None;
    }
    let groups = alert_identity(alert, rows).await;
    o2_enterprise::enterprise::oncall::escalation::unlicensed_page_reason(
        &alert.org_id,
        alert.oncall_team.as_deref(),
        &groups,
    )
    .await
}

/// Pages on maps `alert_identity` built, so paging and the downtime check read the same identity.
#[cfg(feature = "enterprise")]
pub(crate) async fn page_for_alert_identity(
    trace_id: &str,
    alert: &config::meta::alerts::alert::Alert,
    group_dimensions: &[HashMap<String, String>],
) {
    let Some(alert_id) = alert.id.as_ref() else {
        return;
    };
    // Single-sourced with the incident path: `creates_incident` must not change the severity.
    let priority = alert
        .priority
        .unwrap_or(config::meta::oncall::DEFAULT_PAGING_PRIORITY);
    match o2_enterprise::enterprise::oncall::escalation::start_for_alert_groups(
        &alert.org_id,
        &alert_id.to_string(),
        &alert.name,
        priority,
        alert.oncall_team.as_deref(),
        group_dimensions,
    )
    .await
    {
        // Per record, against its own dimensions: a firing that woke two teams has two origins.
        Ok(opened) => {
            for paged in &opened {
                if let Err(e) =
                    page_blast_radius(&alert.org_id, &paged.response, &paged.dimensions).await
                {
                    log::error!(
                        "[SCHEDULER trace_id {trace_id}] impacted paging failed for {}/{}: {e}",
                        alert.org_id,
                        alert.name
                    );
                }
            }
            // §2.2: one L0 run for the whole firing, not one per team it woke.
            trigger_rca_for_alert_firing(trace_id, alert, opened).await;
        }
        Err(e) => {
            log::error!(
                "[SCHEDULER trace_id {trace_id}] on-call paging failed for {}/{}: {e}",
                alert.org_id,
                alert.name
            );
        }
    }
}

/// One RCA run per firing; its finalizer delivers to, or releases, the pending on-call records.
///
/// Blocked by any guard ⇒ `escalation::skip_analysis` for every record, so I9's
/// removal of the incident-only gate never holds a page with nothing coming to
/// release it (I10).
#[cfg(feature = "enterprise")]
async fn trigger_rca_for_alert_firing(
    trace_id: &str,
    alert: &config::meta::alerts::alert::Alert,
    opened: Vec<o2_enterprise::enterprise::oncall::escalation::PagedGroup>,
) {
    use config::meta::alerts::rca_runs::{RunMode, RunTrigger};
    use o2_enterprise::enterprise::{
        alerts::rca_service, common::config::get_config as get_o2_config, oncall::escalation,
    };

    use crate::alerts::{
        rca_runs,
        rca_turn::{RcaPrompt, RcaPromptSubject, RcaTurnRun, start_rca_turn},
    };

    let cfg = get_o2_config();
    // Must agree with the condition `analysis_at_start` used to mark these records `Pending`.
    if !cfg.incidents.rca_enabled || !crate::alerts::incidents::rca_agent_available(&alert.org_id) {
        release_alert_firing_hold(&alert.org_id, &opened).await;
        return;
    }

    let org_id = alert.org_id.clone();
    let alert_name = alert.name.clone();
    let stream_name = alert.stream_name.clone();
    let alert_id = alert.id.map(|id| id.to_string());
    let severity = alert
        .priority
        .unwrap_or(config::meta::oncall::DEFAULT_PAGING_PRIORITY);
    let trace_id = trace_id.to_string();

    tokio::spawn(async move {
        // §2.3: the record's own `AnalysisState` is the in-flight marker a retried opener reads.
        // Checked first so a firing that reopened nothing skips the credentials and health
        // round-trips.
        let mut pending = Vec::new();
        for paged in &opened {
            if escalation::analysis_may_run(&org_id, &paged.response.subject).await {
                pending.push(paged);
            }
        }
        let Some(representative) = pending.first() else {
            // Nothing is waiting on an answer — every record was already settled.
            return;
        };

        // The agent fetches the alert by this; a record's `{source}#{firing}` is not one.
        let subject_id = alert_id.unwrap_or_else(|| representative.response.subject.subject_id());
        let subjects: Vec<config::meta::oncall::SubjectRef> =
            pending.iter().map(|p| p.response.subject.clone()).collect();

        // One `alert` run per firing; every exit below ends it.
        let run_id = match rca_runs::start_run(rca_runs::StartRun {
            org_id: org_id.clone(),
            subject: rca_runs::RunSubject::Alert {
                alert_id: subject_id.clone(),
                incident_id: None,
            },
            trigger: RunTrigger::OncallPage,
            mode: RunMode::Fresh,
            started_by: "system".to_string(),
            guidance: None,
            skip_cooldown: true,
            oncall_subjects: serde_json::to_value(&subjects).ok(),
            context_used: None,
        })
        .await
        {
            Ok(rca_runs::StartOutcome::Started { run_id }) => run_id,
            Ok(outcome) => {
                log::debug!(
                    "[SCHEDULER trace_id {trace_id}] alert RCA run not started for {org_id}/{alert_name}: {outcome:?}"
                );
                release_alert_firing_hold(&org_id, &opened).await;
                return;
            }
            Err(e) => {
                log::error!(
                    "[SCHEDULER trace_id {trace_id}] could not record alert RCA run for {org_id}/{alert_name}: {e}"
                );
                release_alert_firing_hold(&org_id, &opened).await;
                return;
            }
        };

        // One report is written to every record this firing opened, so scoping the prompt to one
        // group's dimensions would mis-describe the others. Sent only when they all agree.
        let dimensions = pending
            .iter()
            .all(|p| p.dimensions == representative.dimensions)
            .then(|| serde_json::to_value(&representative.dimensions).ok())
            .flatten();
        let fired_at_us = pending
            .iter()
            .fold(representative.response.opened_at, |first, paged| {
                first.min(paged.response.opened_at)
            });

        // §2.2: one context for the whole firing — every record it opened reads the same answer.
        let mut context =
            crate::alerts::rca_capabilities::alert_context(&org_id, &subject_id, fired_at_us);
        context.severity = Some(severity);
        context.past_causes =
            rca_service::past_causes_for_record(&org_id, &representative.response.id).await;
        context.alert_name = Some(alert_name.clone());
        context.stream = Some(stream_name.clone());
        context.dimensions = dimensions;

        // The turn's finalizer delivers the report to `oncall_subjects` or releases them.
        let run = RcaTurnRun {
            org_id: org_id.clone(),
            run_id: run_id.clone(),
            subject: rca_runs::RunSubject::Alert {
                alert_id: subject_id,
                incident_id: None,
            },
            trigger: RunTrigger::OncallPage,
            mode: RunMode::Fresh,
            context: rca_service::rca_context_json(&context),
            session_id: None,
        };
        let prompt = RcaPrompt::Initial {
            trigger: RunTrigger::OncallPage,
            subject: RcaPromptSubject::Alert {
                name: alert_name.clone(),
                stream: stream_name,
            },
            guidance: None,
        };
        if let Err(e) = start_rca_turn(run, prompt).await {
            log::warn!(
                "[SCHEDULER trace_id {trace_id}] alert RCA run {run_id} for {org_id}/{alert_name} could not start: {}",
                e.error_code()
            );
            let (reason, details) = crate::alerts::incidents::rca_turn_failure(&e);
            if let Err(err) = rca_runs::fail_run(
                &org_id,
                &run_id,
                RunTrigger::OncallPage,
                e.error_code(),
                reason,
                details,
            )
            .await
            {
                log::error!(
                    "[SCHEDULER trace_id {trace_id}] could not fail alert RCA run {run_id}: {err}"
                );
            }
            // No verdict is coming: every pending record is released at once.
            rca_service::no_verdict_for_subjects(&org_id, &subjects).await;
        }
    });
}

/// I10: nothing is coming, so nothing may go on holding a page for one.
#[cfg(feature = "enterprise")]
async fn release_alert_firing_hold(
    org_id: &str,
    opened: &[o2_enterprise::enterprise::oncall::escalation::PagedGroup],
) {
    let now = config::utils::time::now_micros();
    for paged in opened {
        if let Err(e) = o2_enterprise::enterprise::oncall::escalation::skip_analysis(
            org_id,
            &paged.response.subject,
            now,
        )
        .await
        {
            log::warn!(
                "[SCHEDULER] could not release the triage hold on {}: {e}",
                paged.response.id
            );
        }
    }
}

#[cfg(feature = "enterprise")]
fn alert_downtimes_in(org: &str) -> bool {
    crate::alerts::downtimes::any_for(org, config::meta::downtimes::TargetModule::Alerts)
}

/// The downtime silencing a matched run (D2); a multi-alert only when every group is muted.
#[cfg(feature = "enterprise")]
pub(crate) async fn downtime_decision(
    alert: &config::meta::alerts::alert::Alert,
    folder_id: &str,
    rows: Option<&[config::utils::json::Map<String, config::utils::json::Value>]>,
    now: i64,
) -> Option<config::meta::downtimes::ActiveDowntime> {
    let rows = rows?;
    if !crate::alerts::downtimes::enabled() {
        return None;
    }
    let cached = db::downtimes::list_cached(&alert.org_id);
    let wall = config::utils::time::now_micros();
    downtime_decision_in(&cached, alert, folder_id, rows, now, wall).await
}

/// [downtime_decision] over `cached`; `now` is past when a delayed recovery asks at `recovered_at`.
#[cfg(feature = "enterprise")]
async fn downtime_decision_in(
    cached: &[config::meta::downtimes::Downtime],
    alert: &config::meta::alerts::alert::Alert,
    folder_id: &str,
    rows: &[config::utils::json::Map<String, config::utils::json::Value>],
    now: i64,
    wall: i64,
) -> Option<config::meta::downtimes::ActiveDowntime> {
    use config::meta::downtimes::TargetModule;

    use crate::alerts::downtimes::enterprise::{active_in, any_target_since, item};

    if !any_target_since(cached, TargetModule::Alerts, now, wall) {
        return None;
    }
    let alert_id = alert.id.as_ref()?.to_string();
    let identity = downtime_identity(alert, rows).await;
    muted_in_every_group(&identity, |dims| {
        active_in(
            cached,
            TargetModule::Alerts,
            &item(&alert_id, folder_id, dims, &alert.tags),
            now,
        )
    })
}

/// [downtime_decision] on the definition, ignoring row `except` the cache may still show live.
#[cfg(feature = "enterprise")]
pub(crate) async fn downtime_decision_except(
    alert: &config::meta::alerts::alert::Alert,
    folder_id: &str,
    except: &str,
    now: i64,
) -> Option<config::meta::downtimes::ActiveDowntime> {
    if !alert_downtimes_in(&alert.org_id) {
        return None;
    }
    let alert_id = alert.id.as_ref()?.to_string();
    let identity = definition_identity(alert).await;
    muted_in_every_group(&identity, |dims| {
        crate::alerts::downtimes::active_for_alert_except(
            &alert.org_id,
            &alert_id,
            folder_id,
            dims,
            &alert.tags,
            now,
            except,
        )
    })
}

/// The identity a downtime is matched on.
#[cfg(feature = "enterprise")]
async fn downtime_identity(
    alert: &config::meta::alerts::alert::Alert,
    rows: &[config::utils::json::Map<String, config::utils::json::Value>],
) -> Vec<HashMap<String, String>> {
    match identity_slo(alert) {
        Some(slo_id) => vec![slo_dimensions(&alert.org_id, slo_id).await],
        None => downtime_identities(alert, rows).await,
    }
}

/// [downtime_identity] with no rows: the stored definition alone, so no service-discovery search.
#[cfg(feature = "enterprise")]
async fn definition_identity(
    alert: &config::meta::alerts::alert::Alert,
) -> Vec<HashMap<String, String>> {
    if let Some(slo_id) = identity_slo(alert) {
        return vec![slo_dimensions(&alert.org_id, slo_id).await];
    }
    let semantic_groups =
        crate::db::system_settings::get_semantic_field_groups(&alert.org_id).await;
    identities_by_key(alert, &[], &semantic_groups)
        .into_iter()
        .map(|(_, dims)| dims)
        .collect()
}

/// Every group's downtimes merged when each group has one; else `dispatch_per_group` decides.
#[cfg(feature = "enterprise")]
pub(crate) fn muted_in_every_group(
    identity: &[HashMap<String, String>],
    mut active: impl FnMut(&HashMap<String, String>) -> Option<config::meta::downtimes::ActiveDowntime>,
) -> Option<config::meta::downtimes::ActiveDowntime> {
    let mut decision: Option<config::meta::downtimes::ActiveDowntime> = None;
    for dims in identity {
        let downtime = active(dims)?;
        decision = Some(match decision {
            Some(merged) => crate::alerts::downtimes::enterprise::merged(merged, downtime),
            None => downtime,
        });
    }
    decision
}

/// An SLO alert runs no query, so its identity is its SLO's (D9).
#[cfg(feature = "enterprise")]
fn identity_slo(alert: &config::meta::alerts::alert::Alert) -> Option<&str> {
    alert
        .query_condition
        .slo_condition
        .as_ref()
        .map(|slo_condition| slo_condition.slo_id.as_str())
}

/// [downtime_identities] keyed as `dispatch_per_group` keys its groups; a plain alert by row index.
#[cfg(feature = "enterprise")]
async fn downtime_identities_by_key(
    alert: &config::meta::alerts::alert::Alert,
    rows: &[config::utils::json::Map<String, config::utils::json::Value>],
) -> Vec<(String, HashMap<String, String>)> {
    let semantic_groups =
        crate::db::system_settings::get_semantic_field_groups(&alert.org_id).await;
    let mut identities = identities_by_key(alert, rows, &semantic_groups);
    // Once per run and only when no row has an identity, as in `alert_identity`.
    if let Some(first_row) = rows.first()
        && identities.iter().all(|(_, dims)| dims.is_empty())
        && let Some(service) =
            crate::alerts::incidents::correlated_service_for_routing(&alert.org_id, first_row).await
    {
        for (_, dims) in &mut identities {
            dims.insert(
                config::meta::oncall::SERVICE_DIMENSION.to_string(),
                service.clone(),
            );
        }
    }
    identities
}

/// The pure part of [downtime_identities_by_key], before the correlated-service fallback.
#[cfg(feature = "enterprise")]
pub(crate) fn identities_by_key(
    alert: &config::meta::alerts::alert::Alert,
    rows: &[config::utils::json::Map<String, config::utils::json::Value>],
    semantic_groups: &[config::meta::correlation::FieldAlias],
) -> Vec<(String, HashMap<String, String>)> {
    let dims = |row: &config::utils::json::Map<String, config::utils::json::Value>| {
        o2_enterprise::enterprise::oncall::routing::dimensions_for_alert(
            semantic_groups,
            &alert.query_condition,
            row,
        )
    };
    if rows.is_empty() {
        // No row: the alert's own conditions decide, as in `alert_identity`.
        return vec![(String::new(), dims(&config::utils::json::Map::new()))];
    }
    if !alert.query_condition.multi_alert_enabled() {
        return rows
            .iter()
            .enumerate()
            .map(|(i, row)| (i.to_string(), dims(row)))
            .collect();
    }
    let mut by_key: Vec<_> = rows_by_downtime_key(alert, rows).into_iter().collect();
    by_key.sort_by(|a, b| a.0.cmp(&b.0));
    by_key
        .into_iter()
        .map(|(key, row)| {
            let dims = dims(&row);
            (key, dims)
        })
        .collect()
}

/// The rows of a multi-alert under the group keys `dispatch_per_group` uses.
#[cfg(feature = "enterprise")]
fn rows_by_downtime_key(
    alert: &config::meta::alerts::alert::Alert,
    rows: &[config::utils::json::Map<String, config::utils::json::Value>],
) -> HashMap<String, config::utils::json::Map<String, config::utils::json::Value>> {
    if alert.query_condition.query_type == config::meta::alerts::QueryType::PromQL {
        config::meta::alerts::dispatch::rows_by_series_key(rows)
    } else {
        config::meta::alerts::dispatch::rows_by_group_key(rows, &alert_group_by(alert))
    }
}

/// The group key of one multi-alert row, the same key [rows_by_downtime_key] files it under.
#[cfg(feature = "enterprise")]
pub(crate) fn downtime_row_key(
    alert: &config::meta::alerts::alert::Alert,
    group_by: &[String],
    row: &config::utils::json::Map<String, config::utils::json::Value>,
) -> String {
    use config::meta::alerts::{dispatch, grouping::group_key};
    if alert.query_condition.query_type == config::meta::alerts::QueryType::PromQL {
        group_key(&dispatch::promql_series_labels(row))
    } else {
        group_key(&dispatch::row_group_labels(row, group_by))
    }
}

#[cfg(feature = "enterprise")]
pub(crate) fn alert_group_by(alert: &config::meta::alerts::alert::Alert) -> Vec<String> {
    alert
        .query_condition
        .aggregation
        .as_ref()
        .and_then(|a| a.group_by.clone())
        .unwrap_or_default()
}

/// The downtime of each muted group of a multi-alert, by group key.
#[cfg(feature = "enterprise")]
pub(crate) async fn group_downtimes(
    alert: &config::meta::alerts::alert::Alert,
    folder_id: &str,
    rows: &[config::utils::json::Map<String, config::utils::json::Value>],
    now: i64,
) -> HashMap<String, config::meta::downtimes::ActiveDowntime> {
    let Some(alert_id) = alert.id.as_ref().map(|id| id.to_string()) else {
        return HashMap::new();
    };
    if !alert_downtimes_in(&alert.org_id) {
        return HashMap::new();
    }
    let multi = alert.query_condition.multi_alert_enabled();
    downtime_identities_by_key(alert, rows)
        .await
        .into_iter()
        .filter_map(|(key, dims)| {
            crate::alerts::downtimes::active_for_alert_key(
                &alert.org_id,
                &alert_id,
                folder_id,
                &dims,
                &alert.tags,
                multi.then_some(key.as_str()),
                now,
            )
            .map(|downtime| (key, downtime))
        })
        .collect()
}

/// The Stage A maps of the unmuted groups, so a muted group of a multi-alert is not paged.
#[cfg(feature = "enterprise")]
async fn unmuted_identity(
    alert: &config::meta::alerts::alert::Alert,
    folder_id: &str,
    rows: &[config::utils::json::Map<String, config::utils::json::Value>],
    now: i64,
) -> Vec<HashMap<String, String>> {
    let on_call = alert_identity(alert, rows).await;
    let Some(alert_id) = alert.id.as_ref().map(|id| id.to_string()) else {
        return on_call;
    };
    if !alert_downtimes_in(&alert.org_id) {
        return on_call;
    }
    let multi = alert.query_condition.multi_alert_enabled();
    let (keys, identities): (Vec<String>, Vec<_>) = downtime_identities_by_key(alert, rows)
        .await
        .into_iter()
        .unzip();
    // `unmuted_maps` asks once per identity, in order, so the keys line up with the maps.
    let mut keys = keys.into_iter();
    unmuted_maps(on_call, identities, |dims| {
        let key = keys.next().unwrap_or_default();
        crate::alerts::downtimes::active_for_alert_key(
            &alert.org_id,
            &alert_id,
            folder_id,
            dims,
            &alert.tags,
            multi.then_some(key.as_str()),
            now,
        )
        .is_some()
    })
}

/// The on-call maps while no group is muted, else the unmuted groups' own maps.
#[cfg(feature = "enterprise")]
fn unmuted_maps(
    on_call: Vec<HashMap<String, String>>,
    identities: Vec<HashMap<String, String>>,
    mut muted: impl FnMut(&HashMap<String, String>) -> bool,
) -> Vec<HashMap<String, String>> {
    let total = identities.len();
    let unmuted: Vec<_> = identities.into_iter().filter(|dims| !muted(dims)).collect();
    if unmuted.len() == total {
        on_call
    } else {
        unmuted
    }
}

/// The rows of a multi-alert's unmuted groups for incident correlation; `None` keeps every row.
#[cfg(feature = "enterprise")]
async fn unmuted_group_rows(
    alert: &config::meta::alerts::alert::Alert,
    folder_id: &str,
    rows: &[config::utils::json::Map<String, config::utils::json::Value>],
    now: i64,
) -> Option<Vec<config::utils::json::Map<String, config::utils::json::Value>>> {
    alert.id.as_ref()?;
    if !alert.creates_incident
        || !alert.query_condition.multi_alert_enabled()
        || !alert_downtimes_in(&alert.org_id)
    {
        return None;
    }
    let muted = group_downtimes(alert, folder_id, rows, now).await;
    let group_by = alert_group_by(alert);
    Some(
        rows.iter()
            .filter(|row| !muted.contains_key(&downtime_row_key(alert, &group_by, row)))
            .cloned()
            .collect(),
    )
}

#[cfg(not(feature = "enterprise"))]
pub(crate) async fn downtime_decision(
    _alert: &config::meta::alerts::alert::Alert,
    _folder_id: &str,
    _rows: Option<&[config::utils::json::Map<String, config::utils::json::Value>]>,
    _now: i64,
) -> Option<config::meta::downtimes::ActiveDowntime> {
    None
}

#[cfg(feature = "enterprise")]
async fn slo_dimensions(org: &str, slo_id: &str) -> HashMap<String, String> {
    match infra::table::slos::get(get_orm_client_ro().await, org, slo_id).await {
        Ok(Some(slo)) => crate::alerts::downtimes::dimensions_for_slo(&slo).await,
        Ok(None) => HashMap::new(),
        Err(e) => {
            log::warn!("[SCHEDULER] SLO {org}/{slo_id} unreadable for the downtime check: {e}");
            HashMap::new()
        }
    }
}

/// A suppressed firing still correlates, into an incident that opens muted (D3).
#[cfg(feature = "enterprise")]
pub(crate) async fn correlate_muted_incident(
    trace_id: &str,
    alert: &config::meta::alerts::alert::Alert,
    rows: &[config::utils::json::Map<String, config::utils::json::Value>],
    triggered_at: i64,
    eval_level: Option<config::meta::alerts::level::AlertLevel>,
    downtime: &config::meta::downtimes::ActiveDowntime,
    history_before: Option<i64>,
) {
    let Some(first_row) = rows.first() else {
        return;
    };
    let incidents_enabled = crate::alerts::incidents::incidents_enabled(&alert.org_id);
    if !correlates_muted_firing(alert.creates_incident, incidents_enabled, downtime) {
        return;
    }
    if let Err(e) = crate::alerts::incidents::correlate_alert_to_incident(
        alert,
        first_row,
        rows,
        triggered_at,
        eval_level,
        None,
        Some(downtime),
        history_before,
    )
    .await
    {
        log::error!(
            "[SCHEDULER trace_id {trace_id}] muted incident correlation failed for {}/{}: {e}",
            alert.org_id,
            alert.name
        );
    }
}

/// A repeat still correlates, or a continuous firing lets its incident go stale and auto-resolve.
/// Returns the cases it touched: a withheld firing still brings new entities to them.
#[cfg(feature = "enterprise")]
async fn correlate_repeated_incident(
    trace_id: &str,
    alert: &config::meta::alerts::alert::Alert,
    rows: &[config::utils::json::Map<String, config::utils::json::Value>],
    triggered_at: i64,
    eval_level: Option<config::meta::alerts::level::AlertLevel>,
    actual_value: Option<f64>,
    history_before: Option<i64>,
) -> Vec<crate::alerts::incidents::CaseOutcome> {
    let Some(first_row) = rows.first() else {
        return Vec::new();
    };
    let incidents_enabled = crate::alerts::incidents::incidents_enabled(&alert.org_id);
    if !correlates_repeated_firing(alert.creates_incident, incidents_enabled) {
        return Vec::new();
    }
    // Correlation itself stays silent on a repeat and only notifies a new or escalated incident.
    match crate::alerts::incidents::correlate_alert_to_incident(
        alert,
        first_row,
        rows,
        triggered_at,
        eval_level,
        actual_value,
        None,
        history_before,
    )
    .await
    {
        Ok(correlated) => correlated.map(|c| c.cases).unwrap_or_default(),
        Err(e) => {
            log::error!(
                "[SCHEDULER trace_id {trace_id}] repeat incident correlation failed for {}/{}: {e}",
                alert.org_id,
                alert.name
            );
            Vec::new()
        }
    }
}

/// Whether a matched single-series run is still inside its pending period.
pub(crate) fn holds_pending(
    alert: &config::meta::alerts::alert::Alert,
    last: Option<&config::meta::alerts::state::AlertState>,
    rows: Option<&[config::utils::json::Map<String, config::utils::json::Value>]>,
    now: i64,
) -> bool {
    if alert.query_condition.multi_alert_enabled()
        || alert.pending_period_sec <= 0
        || rows.is_none_or(|rows| rows.is_empty())
    {
        return false;
    }
    match last.map(|state| (state.last_outcome.as_ref(), state.since)) {
        None | Some((None | Some(RunOutcome::Normal), _)) => true,
        Some((Some(RunOutcome::Pending), Some(since))) => {
            now - since < alert.pending_period_sec.saturating_mul(1_000_000)
        }
        _ => false,
    }
}

/// A muted multi-alert correlates only the groups whose own downtime keeps incidents.
#[cfg(feature = "enterprise")]
async fn muted_incident_rows(
    alert: &config::meta::alerts::alert::Alert,
    folder_id: &str,
    rows: &[config::utils::json::Map<String, config::utils::json::Value>],
    now: i64,
    decision: &config::meta::downtimes::ActiveDowntime,
) -> Option<(
    Vec<config::utils::json::Map<String, config::utils::json::Value>>,
    config::meta::downtimes::ActiveDowntime,
)> {
    // A plain alert's decision is its first row's, and an SLO alert has one identity.
    if !alert.query_condition.multi_alert_enabled() || alert.query_condition.slo_condition.is_some()
    {
        return keep_muted_incident_rows(rows, |_| Some(decision.clone()));
    }
    let by_group = group_downtimes(alert, folder_id, rows, now).await;
    let group_by = alert_group_by(alert);
    keep_muted_incident_rows(rows, |row| {
        by_group
            .get(&downtime_row_key(alert, &group_by, row))
            .cloned()
    })
}

/// The rows whose downtime is `muted`, with the first such row's downtime for the incident.
#[cfg(feature = "enterprise")]
fn keep_muted_incident_rows(
    rows: &[config::utils::json::Map<String, config::utils::json::Value>],
    row_downtime: impl Fn(
        &config::utils::json::Map<String, config::utils::json::Value>,
    ) -> Option<config::meta::downtimes::ActiveDowntime>,
) -> Option<(
    Vec<config::utils::json::Map<String, config::utils::json::Value>>,
    config::meta::downtimes::ActiveDowntime,
)> {
    let mut downtime = None;
    let mut kept = Vec::new();
    for row in rows {
        let Some(row_downtime) = row_downtime(row).filter(|d| d.incident_mode.is_muted()) else {
            continue;
        };
        downtime.get_or_insert(row_downtime);
        kept.push(row.clone());
    }
    downtime.map(|downtime| (kept, downtime))
}

/// Incident mode `none` leaves the window's firings Suppressed with no incident to join later.
#[cfg(feature = "enterprise")]
fn correlates_muted_firing(
    creates_incident: bool,
    incidents_enabled: bool,
    downtime: &config::meta::downtimes::ActiveDowntime,
) -> bool {
    creates_incident && incidents_enabled && downtime.incident_mode.is_muted()
}

/// Whether a firing withheld as a repeat still feeds its incident.
#[cfg(feature = "enterprise")]
fn correlates_repeated_firing(creates_incident: bool, incidents_enabled: bool) -> bool {
    creates_incident && incidents_enabled
}

/// Who acked a single-row alert's current firing, when that ack withholds this run's send.
async fn single_row_ack(
    alert: &config::meta::alerts::alert::Alert,
    level_delivery: &DeliveryDecision,
    last_notified_level: Option<i32>,
) -> Option<String> {
    // A multi-alert's acks are per group, decided in `dispatch_per_group`.
    if alert.query_condition.multi_alert_enabled() {
        return None;
    }
    let last = last_notified_level.and_then(config::meta::alerts::level::AlertLevel::from_i32);
    if !level_delivery.ack_withholds(last) {
        return None;
    }
    let alert_id = alert.id.as_ref()?.to_string();
    let rollup = config::meta::alerts::state::ROLLUP_GROUP_KEY;
    // Read before this run persists, so a firing that starts now has no start yet and no ack.
    let started = match infra::table::alert_states::get(&alert_id, rollup).await {
        Ok(state) => state.and_then(|s| s.firing_started_at),
        Err(e) => {
            log::warn!("[SCHEDULER] could not read the state of {alert_id} for its ack: {e}");
            None
        }
    };
    crate::alerts::ack::in_force(&alert.org_id, &alert_id, rollup, started)
        .await
        .map(|ack| ack.acked_by)
}

/// D6: only a delivered firing opens the silence, so the run after a downtime delivers.
pub(crate) fn starts_silence_window(
    condition_matched: bool,
    suppressed_by_downtime: bool,
    silence_minutes: i64,
    evaluates_through_silence: bool,
) -> bool {
    condition_matched
        && !suppressed_by_downtime
        && silence_minutes > 0
        && !evaluates_through_silence
}

/// Whether a cycle that gave up on a failed send still reached someone, before or via its incident.
fn failed_cycle_delivered(incident_delivered: bool, delivered_before: &[String]) -> bool {
    incident_delivered || !delivered_before.is_empty()
}

/// Whether a failed send leaves its firing owed, so the next firing only retries it: another
/// attempt follows, or the cycle gave up having reached nobody.
fn firing_still_owed(retry_follows: bool, reached_someone: bool) -> bool {
    retry_follows || !reached_someone
}

/// A pending run of an alert with silence stores no end time, as when silence was decided first.
fn pending_stores_end_time(
    should_store_last_end_time: bool,
    silence_minutes: i64,
    evaluates_through_silence: bool,
) -> bool {
    should_store_last_end_time
        && !starts_silence_window(true, false, silence_minutes, evaluates_through_silence)
}

/// Whether this run moves `last_notified_level` and the delivery silence window.
fn records_delivery_state(alert_level_delivery: bool, delivery: &DeliveryDecision) -> bool {
    alert_level_delivery && delivery.resets_silence()
}

/// Whether a single-row firing at `level` repeats what its open recovery episode already sent.
pub(crate) fn single_row_repeats(
    alert: &config::meta::alerts::alert::Alert,
    level: Option<config::meta::alerts::level::AlertLevel>,
    rollup: Option<&config::meta::alerts::state::AlertState>,
    recorded_level: Option<i32>,
    alert_level_delivery: bool,
) -> bool {
    let (Some(level), Some(rollup)) = (level.filter(|l| l.is_firing()), rollup) else {
        return false;
    };
    // Only the multi-level path records the delivered level; a single-level alert fires at one.
    let last_notified = if alert_level_delivery {
        recorded_level.and_then(config::meta::alerts::level::AlertLevel::from_i32)
    } else {
        Some(level)
    };
    alert.suppresses_repeats()
        && !alert.query_condition.multi_alert_enabled()
        && config::meta::alerts::dispatch::repeats_last_notification(
            level,
            rollup.episode_id.is_some(),
            last_notified,
        )
}

/// A delivered firing ends the Muted chip; a pending run persists before the downtime decision.
#[cfg(feature = "enterprise")]
fn clears_recorded_mute(outcome: &RunOutcome) -> bool {
    matches!(outcome, RunOutcome::Firing | RunOutcome::NotifyFailed)
}

/// The Muted chip of a condition-scoped downtime, recorded or cleared at run time.
#[cfg(feature = "enterprise")]
pub(crate) async fn record_last_downtime(org: &str, alert_id: &str, downtime_id: Option<&str>) {
    if !alert_downtimes_in(org) {
        return;
    }
    if let Err(e) = infra::table::alert_states::set_last_downtime_id(alert_id, downtime_id).await {
        log::warn!("[SCHEDULER] could not record the downtime of {alert_id}: {e}");
    }
}

/// An ended one-time row is off the live path, but the mute it recorded can still hold a page open.
#[cfg(feature = "enterprise")]
fn mute_may_linger(rows: &[config::meta::downtimes::Downtime]) -> bool {
    crate::alerts::downtimes::enterprise::any_row_in(
        rows,
        config::meta::downtimes::TargetModule::Alerts,
    )
}

/// Drops the Muted chip; a record that existed means a muted resolve may have left a page open.
#[cfg(feature = "enterprise")]
async fn clear_recorded_mute(org: &str, alert_id: &str) {
    if !crate::alerts::downtimes::enabled() || !mute_may_linger(&db::downtimes::list_cached(org)) {
        return;
    }
    match infra::table::alert_states::set_last_downtime_id(alert_id, None).await {
        Ok(0) => {}
        Ok(_) => {
            if let Err(e) = crate::alerts::incidents::recover_muted_resolves(org, alert_id).await {
                log::error!(
                    "[SCHEDULER] on-call recovery after the mute failed for {alert_id}: {e}"
                );
            }
        }
        Err(e) => {
            log::warn!("[SCHEDULER] could not clear the recorded downtime of {alert_id}: {e}")
        }
    }
}

/// Records a failed incident page; the returned pre-failure outcome is what the alert state keeps.
#[cfg(feature = "enterprise")]
fn record_incident_notify_failure(row: &mut TriggerData, error: String) -> RunOutcome {
    let durable = std::mem::replace(&mut row.status, RunOutcome::NotifyFailed);
    row.error = Some(crate::alerts::alert::with_incident_notify_error(
        row.error.take().unwrap_or_default(),
        Some(error),
    ));
    durable
}

#[allow(clippy::cognitive_complexity, clippy::too_many_lines)]
async fn handle_alert_triggers(
    trace_id: &str,
    trigger: db::scheduler::Trigger,
) -> Result<(), anyhow::Error> {
    let query_trace_id = ider::generate_trace_id();
    let scheduler_trace_id = format!("{trace_id}/{query_trace_id}");
    let max_retries = get_scheduler_max_retries();
    log::debug!(
        "[SCHEDULER trace_id {scheduler_trace_id}] Inside handle_alert_triggers: processing trigger: {}",
        trigger.module_key
    );
    let now = Utc::now().timestamp_micros();
    let triggered_at = trigger.start_time.unwrap_or_default();
    let time_in_queue = Duration::microseconds(now - triggered_at).num_milliseconds();
    let source_node = LOCAL_NODE.name.clone();
    let mut new_trigger = db::scheduler::Trigger {
        next_run_at: now,
        is_silenced: false,
        status: db::scheduler::TriggerStatus::Waiting,
        retries: 0,
        ..trigger.clone()
    };

    // here it can be alert id or alert name
    let (folder_id, alert) = if let Ok(alert_id) = svix_ksuid::Ksuid::from_str(&trigger.module_key)
    {
        let client = get_orm_client_rw().await;
        match db::alerts::alert::get_by_id(client, &trigger.org, alert_id).await {
            Ok(Some((folder, alert))) => (folder.folder_id, alert),
            Ok(None) => {
                log::error!(
                    "[SCHEDULER trace_id {scheduler_trace_id}] Alert not found for module_key: {}, org_id: {}, deleting this trigger job",
                    trigger.module_key,
                    trigger.org
                );
                if let Err(e) = db::scheduler::delete(
                    &trigger.org,
                    db::scheduler::TriggerModule::Alert,
                    &trigger.module_key,
                )
                .await
                {
                    log::error!(
                        "[SCHEDULER trace_id {scheduler_trace_id}] Error deleting trigger job: org_id: {}, error: {e}",
                        trigger.org
                    );
                }
                publish_triggers_usage(TriggerData {
                    _timestamp: now,
                    org: trigger.org.clone(),
                    module: TriggerDataType::Alert,
                    key: format!("/{}", trigger.module_key),
                    status: RunOutcome::Error,
                    scheduler_trace_id: Some(scheduler_trace_id.clone()),
                    error: Some("Alert not found. Deleting trigger job.".to_string()),
                    time_in_queue_ms: Some(time_in_queue),
                    source_node: Some(source_node.clone()),
                    retries: trigger.retries,
                    is_realtime: trigger.is_realtime,
                    is_silenced: trigger.is_silenced,
                    start_time: now,
                    end_time: now,
                    next_run_at: now,
                    ..Default::default()
                });
                return Err(anyhow::anyhow!("Alert not found"));
            }
            Err(e) => {
                log::error!(
                    "[SCHEDULER trace_id {scheduler_trace_id}] Error getting alert by id: org_id: {}, error: {e}",
                    trigger.org
                );
                // if trigger max retries is reached, update the next run at
                if trigger.retries + 1 >= max_retries {
                    // next run at is after 5mins
                    let next_run_at = now + Duration::minutes(5).num_microseconds().unwrap();
                    new_trigger.next_run_at = next_run_at;
                    db::scheduler::update_trigger(new_trigger, true, &query_trace_id).await?;
                } else {
                    // Mark the trigger as failed
                    db::scheduler::update_status(
                        &trigger.org,
                        db::scheduler::TriggerModule::Alert,
                        &trigger.module_key,
                        db::scheduler::TriggerStatus::Waiting,
                        trigger.retries + 1,
                        None,
                        true,
                        &query_trace_id,
                    )
                    .await?;
                }
                publish_triggers_usage(TriggerData {
                    _timestamp: now,
                    org: trigger.org.clone(),
                    module: TriggerDataType::Alert,
                    key: format!("/{}", trigger.module_key),
                    status: RunOutcome::Error,
                    scheduler_trace_id: Some(scheduler_trace_id.clone()),
                    error: Some(format!("Error getting alert by id: {e}")),
                    time_in_queue_ms: Some(time_in_queue),
                    source_node: Some(source_node.clone()),
                    retries: trigger.retries,
                    is_realtime: trigger.is_realtime,
                    is_silenced: trigger.is_silenced,
                    start_time: now,
                    end_time: now,
                    next_run_at: now,
                    ..Default::default()
                });
                return Err(anyhow::anyhow!("Error getting alert by id: {}", e));
            }
        }
    } else {
        log::error!(
            "[SCHEDULER trace_id {scheduler_trace_id}] Alert id is not a valid ksuid: {}, org_id: {}, deleting this trigger job",
            trigger.module_key,
            trigger.org
        );
        // Module key is not a valid ksuid, delete the trigger job
        if let Err(e) = db::scheduler::delete(
            &trigger.org,
            db::scheduler::TriggerModule::Alert,
            &trigger.module_key,
        )
        .await
        {
            log::error!(
                "[SCHEDULER trace_id {scheduler_trace_id}] Error deleting trigger job: org_id: {}, error: {e}",
                trigger.org
            );
        }
        publish_triggers_usage(TriggerData {
            _timestamp: now,
            org: trigger.org.clone(),
            module: TriggerDataType::Alert,
            key: format!("/{}", trigger.module_key),
            status: RunOutcome::Error,
            scheduler_trace_id: Some(scheduler_trace_id.clone()),
            error: Some("Alert id is not a valid ksuid. Deleting trigger job.".to_string()),
            time_in_queue_ms: Some(time_in_queue),
            source_node: Some(source_node.clone()),
            retries: trigger.retries,
            is_realtime: trigger.is_realtime,
            is_silenced: trigger.is_silenced,
            start_time: now,
            end_time: now,
            next_run_at: now,
            ..Default::default()
        });
        return Err(anyhow::anyhow!(
            "Alert id is not a valid ksuid: {}",
            trigger.module_key
        ));
    };
    // Set the is_realtime field according to the alert
    new_trigger.is_realtime = alert.is_real_time;
    // Every run row of a SIEM detection, a skip or an error included, belongs to its SIEM stream.
    let siem_detection =
        config::meta::alerts::alert::is_siem_detection(alert.context_attributes.as_ref());
    let publish_run = |row: TriggerData| publish_triggers_usage(siem_marked(row, siem_detection));

    #[cfg(feature = "cloud")]
    {
        if !is_org_in_free_trial_period(&trigger.org).await? {
            log::info!(
                "pausing alert {} id {} in org {} because free trial expiry",
                alert.name,
                trigger.module_key,
                trigger.org
            );
            // Update the trigger job to the next expected trigger time to check again
            let paused = pause_alert(
                &trigger.org,
                &trigger.module_key,
                alert,
                "free trial expired",
            )
            .await;
            if let Err(e) = paused {
                log::error!(
                    "[SCHEDULER trace_id {scheduler_trace_id}] Failed to pause alert due to trial expiry: {}/{} : {e}",
                    trigger.org,
                    trigger.module_key
                );
            }

            if let Err(e) = db::scheduler::delete(
                &trigger.org,
                db::scheduler::TriggerModule::Alert,
                &trigger.module_key,
            )
            .await
            {
                log::error!(
                    "[SCHEDULER trace_id {scheduler_trace_id}] Failed to remove alert from scheduled_jobs due to trial expiry: {}/{} : {e}",
                    trigger.org,
                    trigger.module_key
                );
            }

            return Ok(());
        }
    }
    #[cfg(feature = "cloud")]
    if crate::alerts::alert::contract_refusal(&trigger.org, &alert).is_err() {
        let next_run_at = trigger
            .next_run_at
            .max(now + CONTRACT_DENIAL_RECHECK_MICROS);
        hold_trigger(trace_id, &trigger, next_run_at).await?;
        log::debug!(
            "[scheduler] org={} has a contract without a signal alert {} reads; holding it",
            trigger.org,
            trigger.module_key
        );
        return Ok(());
    }

    let is_realtime = new_trigger.is_realtime;
    let is_silenced = trigger.is_silenced;
    let mut final_end_time = trigger.next_run_at;

    if is_realtime && is_silenced {
        log::debug!(
            "[SCHEDULER trace_id {scheduler_trace_id}] Realtime alert need wakeup, {}/{}",
            trigger.org,
            trigger.module_key
        );
        // wakeup the trigger
        db::scheduler::update_trigger(new_trigger, true, &query_trace_id).await?;
        return Ok(());
    }

    if !alert.enabled {
        // update trigger, check on next week
        new_trigger.next_run_at += Duration::try_days(7).unwrap().num_microseconds().unwrap();
        new_trigger.is_silenced = true;
        db::scheduler::update_trigger(new_trigger, true, &query_trace_id).await?;
        return Ok(());
    }

    let trigger_data: Result<ScheduledTriggerData, json::Error> = json::from_str(&trigger.data);
    let mut trigger_data = if let Ok(trigger_data) = trigger_data {
        trigger_data
    } else {
        // A parse failure loses the retry ledger along with everything else.
        // That is the SAFE direction (re-send, never suppress), but it means
        // any new field added above must also be listed here or it silently
        // resets on a malformed row.
        ScheduledTriggerData {
            period_end_time: None,
            tolerance: 0,
            last_satisfied_at: None,
            last_outcome: None,
            last_outcome_at: None,
            delivery_silenced_until: None,
            last_notified_level: None,
            backfill_job: None,
            notified_destinations: vec![],
            notified_destinations_level: None,
            retrying_delivery: false,
            written_destinations: None,
            chart_id: None,
            #[cfg(feature = "enterprise")]
            siem: None,
        }
    };

    if trigger.retries >= max_retries {
        // It has been tried the maximum time, just update the
        // next_run_at to the next expected trigger time
        log::info!(
            "[SCHEDULER trace_id {scheduler_trace_id}] This alert trigger: {}/{} has passed maximum retries, skipping to next run",
            new_trigger.org,
            new_trigger.module_key
        );

        new_trigger.next_run_at =
            alert
                .trigger_condition
                .get_next_trigger_time(true, alert.tz_offset, false, None)?;

        // Keep the last_satisfied_at field
        trigger_data.reset();
        new_trigger.data = json::to_string(&trigger_data).unwrap();
        db::scheduler::update_trigger(new_trigger, true, &query_trace_id).await?;
        return Ok(());
    }

    // The delay in processing the trigger from the time it was supposed to run
    let (processing_delay, _use_period) = if trigger.next_run_at == 0 {
        (0, true)
    } else {
        let delay = now - trigger.next_run_at;

        let skipped_timestamps_end_timestamp = get_skipped_timestamps(
            trigger.next_run_at,
            if alert
                .trigger_condition
                .frequency_type
                .eq(&config::meta::alerts::FrequencyType::Cron)
            {
                alert.trigger_condition.cron.as_str()
            } else {
                ""
            },
            alert.tz_offset,
            alert.trigger_condition.frequency,
            delay,
            alert.trigger_condition.align_time,
            now,
            alert.trigger_condition.timezone.as_deref(),
        );
        final_end_time = skipped_timestamps_end_timestamp.1;
        let skipped_timestamps = skipped_timestamps_end_timestamp.0;
        // Skip Alerts: Say for some reason, this alert trigger (period: 10mins, frequency 5mins)
        // which was supposed to run at 10am is now processed after a delay of 5 mins (may be alert
        // manager was stuck or something). In that case, only use the period strictly to evaluate
        // the alert. If the delay is within the max considerable delay, consider the delay with
        // period, otherwise strictly use the period only. Also, since we are skipping this alert
        // (9:50am to 10am timerange), we need to report this event to the `triggers` usage stream.
        if !skipped_timestamps.is_empty() {
            let skipped_first_timestamp = skipped_timestamps.first().unwrap();
            let skipped_last_timestamp = skipped_timestamps.last().unwrap();
            let start_time = skipped_first_timestamp
                - Duration::try_minutes(alert.trigger_condition.period)
                    .unwrap()
                    .num_microseconds()
                    .unwrap();
            let skipped_alerts_count = skipped_timestamps.len();
            // If delay is greater than the alert frequency, skip them and report the event
            // to the `triggers` usage stream.
            publish_run(TriggerData {
                _timestamp: now - 1,
                org: trigger.org.clone(),
                module: TriggerDataType::Alert,
                key: format!("{}/{}", alert.name, trigger.module_key),
                next_run_at: triggered_at,
                is_realtime: trigger.is_realtime,
                is_silenced: trigger.is_silenced,
                status: RunOutcome::Skipped,
                start_time,
                end_time: *skipped_last_timestamp,
                retries: trigger.retries,
                delay_in_secs: Some(Duration::microseconds(delay).num_seconds()),
                source_node: Some(source_node.clone()),
                scheduler_trace_id: Some(scheduler_trace_id.clone()),
                time_in_queue_ms: Some(time_in_queue),
                skipped_alerts_count: Some(skipped_alerts_count as i64),
                ..Default::default()
            });
        }
        log::info!(
            "[SCHEDULER trace_id {scheduler_trace_id}] alert {} skipped due to delay: {}",
            trigger.module_key,
            delay
        );
        let align_time = alert.trigger_condition.align_time;
        let slot = late_against(
            trigger.next_run_at,
            &skipped_timestamps,
            final_end_time,
            align_time,
        );
        (now - slot, true)
    };

    // This is the end time of the last trigger timerange  + 1.
    // This will be used in alert evaluation as the start time.
    // If this is None, alert will use the period to evaluate alert
    let start_time =
        // approximate the start time involving the scheduler delay
            final_end_time - Duration::try_minutes(alert.trigger_condition.period)
                .unwrap()
                .num_microseconds()
                .unwrap();
    #[cfg(feature = "enterprise")]
    let siem_run = super::siem::SiemRun::for_alert(&alert, &trigger_data);
    #[cfg(feature = "enterprise")]
    let start_time = siem_run
        .as_ref()
        .map_or(start_time, |run| run.window_start(final_end_time));

    let last_states = if !alert.query_condition.multi_alert_enabled()
        && (alert.pending_period_sec > 0 || alert.suppresses_repeats())
    {
        load_tracked_group_states(&alert.get_unique_key()).await.inspect_err(|e|{
            log::error!("[SCHEDULER trace_id {scheduler_trace_id}] alert {}/{} error in getting alert state: {e}",trigger.org,trigger.module_key);
        })?
    } else {
        Default::default()
    };

    let mut should_store_last_end_time =
        alert.trigger_condition.frequency == (alert.trigger_condition.period * 60);
    // Set when per-group dispatch handled delivery (§5.5 MN-1): it commits the
    // group plan itself, before sending, so the alert-level state write at the
    // end of this function must not run and clobber the delivery callbacks.
    let mut multi_alert_dispatched = false;
    let mut trigger_data_stream: TriggerData = TriggerData {
        _timestamp: now,
        org: trigger.org.clone(),
        module: TriggerDataType::Alert,
        key: format!("{}/{}", alert.name, trigger.module_key),
        next_run_at: new_trigger.next_run_at,
        is_realtime: trigger.is_realtime,
        is_silenced: trigger.is_silenced,
        status: RunOutcome::Firing,
        start_time,
        end_time: final_end_time,
        retries: trigger.retries,
        error: None,
        success_response: None,
        is_partial: None,
        delay_in_secs: Some(Duration::microseconds(processing_delay).num_seconds()),
        evaluation_took_in_secs: None,
        source_node: Some(source_node),
        query_took: None,
        scheduler_trace_id: Some(scheduler_trace_id.clone()),
        time_in_queue_ms: Some(time_in_queue),
        #[cfg(feature = "enterprise")]
        severity: siem_run.as_ref().and_then(|run| run.severity.clone()),
        #[cfg(feature = "enterprise")]
        siem: siem_run.is_some().then_some(true),
        ..Default::default()
    };

    let evaluation_took = Instant::now();
    // evaluate alert
    #[cfg(feature = "enterprise")]
    let result = match siem_run.as_ref() {
        Some(run) => {
            run.evaluate(&alert, start_time, final_end_time, &query_trace_id)
                .await
        }
        None => {
            alert
                .evaluate(
                    None,
                    (Some(start_time), final_end_time),
                    Some(query_trace_id.clone()),
                )
                .await
        }
    };
    #[cfg(not(feature = "enterprise"))]
    let result = alert
        .evaluate(
            None,
            (Some(start_time), final_end_time),
            Some(query_trace_id.clone()),
        )
        .await;
    let evaluation_took = evaluation_took.elapsed().as_secs_f64();
    trigger_data_stream.evaluation_took_in_secs = Some(evaluation_took);
    if result.is_err() {
        let err = result.err().unwrap();
        trigger_data_stream.status = RunOutcome::Error;
        let err_string = err.to_string();
        log::error!(
            "[SCHEDULER trace_id {scheduler_trace_id}] alert {}/{} evaluation failed: {}",
            new_trigger.org,
            new_trigger.module_key,
            err_string
        );
        if err_string.starts_with("Partial") {
            trigger_data_stream.is_partial = Some(true);
        }
        trigger_data_stream.error = Some(err_string);
        // update its status and retries
        if trigger.retries + 1 >= max_retries {
            if get_config().limit.pause_alerts_on_retries {
                // It has been tried the maximum time, just disable the alert
                // and show the error.
                let alert_curr = get_by_id_db(&trigger.org, alert.id.unwrap()).await?;
                let reason = format!("evaluation failed {max_retries} times");
                let paused = pause_alert(&trigger.org, &trigger.module_key, alert_curr, &reason);
                if let Err(e) = paused.await {
                    log::error!(
                        "[SCHEDULER trace_id {scheduler_trace_id}] Failed to update alert: {}/{} after trigger: {e}",
                        trigger.org,
                        trigger.module_key
                    );
                } else {
                    crate::alerts::lifecycle::on_alert_enabled_changed(
                        &trigger.org,
                        &alert.id.unwrap().to_string(),
                        "system@openobserve.ai",
                        false,
                    )
                    .await;
                }
            }
            // This didn't work, update the next_run_at to the next expected trigger time
            new_trigger.next_run_at = alert.trigger_condition.get_next_trigger_time(
                true,
                alert.tz_offset,
                false,
                None,
            )?;
            trigger_data.reset();
            new_trigger.data = json::to_string(&trigger_data).unwrap();
            trigger_data_stream.next_run_at = new_trigger.next_run_at;
            db::scheduler::update_trigger(new_trigger, true, &query_trace_id).await?;
        } else {
            // update its status and retries
            db::scheduler::update_status(
                &new_trigger.org,
                new_trigger.module,
                &new_trigger.module_key,
                db::scheduler::TriggerStatus::Waiting,
                trigger.retries + 1,
                None,
                true,
                &query_trace_id,
            )
            .await?;
        }
        // Persist the error outcome (Part IV): without this, a previously
        // firing alert whose query starts failing keeps `firing` in
        // alert_states indefinitely while every evaluation errors.
        if let Some(alert_id) = alert.id.as_ref() {
            // Query failed: no level was computed, so the level axis carries
            // forward untouched (including its freshness clock).
            // Best-effort: a state write must not fail an evaluation that has
            // already run. Only the per-group caller checks the result.
            let _ = persist_alert_run_state(
                &alert,
                &alert_id.to_string(),
                &trigger_data_stream.status,
                None,
                None,
                None,
                &config::meta::alerts::recovery::EpisodeInput::undelivered(alert.keep_firing_for),
            )
            .await;
        }
        publish_run(trigger_data_stream);

        return Err(err);
    }

    // Taken once the query has answered, so a failed evaluation leaves it stored; every exit below
    // stores it cleared unless its send reached nobody. AutoResolve starts no run on such a retry.
    #[cfg_attr(not(feature = "enterprise"), allow(unused_variables))]
    let retries_delivery = trigger_data.take_retrying_delivery();

    #[cfg_attr(not(feature = "enterprise"), allow(unused_mut))]
    let mut trigger_results = result.unwrap();
    #[cfg(feature = "enterprise")]
    let mut siem_history_before = None;
    #[cfg(feature = "enterprise")]
    if let Some(run) = siem_run.as_ref() {
        run.dedupe(
            &mut trigger_results,
            &mut trigger_data,
            start_time,
            final_end_time,
        );
        siem_history_before = run.history_before(final_end_time);
        trigger_data_stream.historical = trigger_results
            .data
            .as_deref()
            .is_some_and(|rows| run.is_historical(rows, final_end_time))
            .then_some(true);
        trigger_data_stream.siem_groups = trigger_results
            .data
            .as_deref()
            .and_then(o2_enterprise::enterprise::security::sigma::correlation::fired_groups_json);
    }
    // Classified severity for this evaluation (alerts_2.md Feature 1). Captured
    // once here so every downstream path — state persistence and the trigger
    // record — reports the same level.
    // `matched_level` is None when no threshold matched. `eval_level` is the
    // level to RECORD for this completed evaluation — Ok in that case, never
    // None. Both the state row and the stream record use `eval_level`, so they
    // cannot disagree; passing the raw `matched_level` to state persistence is
    // what previously wrote NULL level on healthy runs.
    let matched_level = trigger_results.level;
    let recorded_level =
        config::meta::alerts::level::level_for_successful_evaluation(matched_level);
    // A FROZEN evaluation (SLO alert, every window unobserved — §7.6) records
    // no level at all: `None` sends state persistence down the same
    // carry-forward path as a query error, so `level`, `level_since` and
    // `level_at` rot rather than reset. `recorded_level` (Ok) is still what
    // the delivery decision sees, which correctly reads as NotFiring.
    let eval_level = config::meta::alerts::level::level_for_completed_evaluation(
        trigger_results.frozen,
        matched_level,
    );

    // The clear hook runs before anything reads downtimes for this clear (§6.3).
    if matched_level.is_none()
        && let Some((firing_started_at, ends_episode)) =
            close_single_row_cycle(&alert, trigger_results.data.is_some(), eval_level, now).await
    {
        trigger_data_stream.cleared_firing_started_at = Some(firing_started_at);
        if ends_episode {
            trigger_data.clear_delivery();
        }
    }

    // Every clear run: on-call pages BEFORE the send, so an undelivered page leaves it open.
    #[cfg(feature = "enterprise")]
    if matched_level.is_none()
        && o2_enterprise::enterprise::oncall::is_enabled_for(&alert.org_id)
        && let Some(alert_id) = alert.id.as_ref()
        && !crate::alerts::recovery::oncall_recovery_withheld(&alert, &folder_id, now).await
        && let Err(e) = o2_enterprise::enterprise::oncall::escalation::recover_for_alert(
            &alert.org_id,
            &alert_id.to_string(),
        )
        .await
    {
        log::error!(
            "[SCHEDULER trace_id {scheduler_trace_id}] on-call recovery failed for {}/{}: {e}",
            alert.org_id,
            alert.name
        );
    }

    // T-9 value context: what was observed, against what, with which operator.
    //
    // Aggregation alerts carry their thresholds in `having` / `warning_value`,
    // not in `trigger_condition` — reporting the count-path operator and
    // threshold here would describe a comparison that never happened.
    trigger_data_stream.actual_value = trigger_results.actual_value;
    trigger_data_stream.rule_value = trigger_results.rule_value.clone();
    trigger_data_stream.group_label = trigger_results.group_label.clone();
    trigger_data_stream.value_is_lower_bound = trigger_results.value_is_lower_bound.then_some(true);
    // One function per family, so a new family cannot be added to evaluation
    // without also being described correctly in history — an SLO alert
    // compares against `slo_condition`, not the count gate SA-4 pins at its
    // default.
    let (ctx_operator, ctx_critical, ctx_warning) =
        config::meta::alerts::level::threshold_context(&alert);
    trigger_data_stream.threshold_operator = Some(ctx_operator.to_string());
    // Only a MATCHED threshold is recorded — a healthy run has none (T-10).
    trigger_data_stream.threshold_value = matched_level.map(|l| match l {
        config::meta::alerts::level::AlertLevel::Warning => ctx_warning.unwrap_or(ctx_critical),
        _ => ctx_critical,
    });
    if alert.query_condition.promql_rule_mode {
        trigger_data_stream.threshold_operator = None;
        trigger_data_stream.threshold_value = None;
    }
    trigger_data_stream.level = eval_level.map(|l| l.to_i32());
    trigger_data_stream.query_took = trigger_results.query_took;
    log::debug!(
        "[SCHEDULER trace_id {scheduler_trace_id}] result of alert {} evaluation matched condition: {}",
        new_trigger.module_key,
        trigger_results.data.is_some(),
    );
    if trigger_results.data.is_some() {
        log::info!(
            "[SCHEDULER trace_id {scheduler_trace_id}] Alert conditions satisfied, org: {}, module_key: {}",
            new_trigger.org,
            new_trigger.module_key
        );
    }
    if let Some(tolerance) = alert.trigger_condition.tolerance_in_secs
        && tolerance > 0
    {
        let tolerance = Duration::seconds(get_rand_num_within(0, tolerance as u64) as i64)
            .num_microseconds()
            .unwrap();
        if tolerance > 0 {
            trigger_data.tolerance = tolerance;
        }
    }
    // ── Silence: evaluation-skip vs delivery-suppression (alerts_2.md §7.1) ──
    //
    // Single-level alerts keep the legacy behaviour: push `next_run_at` past
    // the silence window, i.e. stop evaluating (G5 — no behaviour change).
    //
    // Multi-level alerts must keep evaluating, otherwise a Warning->Critical
    // escalation inside the window is never observed and no fingerprint scheme
    // can recover it. For them, silence suppresses DELIVERY only; the decision
    // is made by `delivery_decision` further down.
    // Multi-level if ANY warning source is configured. There are four, one per
    // threshold family, and checking only `trigger_condition` would leave the
    // aggregation-, PromQL- and SLO-warning alerts on the legacy silence path
    // where an escalation can never be observed. Kept in `level` so a fifth
    // family cannot be added to evaluation without answering this question.
    let multi_level = config::meta::alerts::level::is_multi_level(&alert);
    let notify_on_warning = alert.trigger_condition.notify_on_warning;
    // §5.5 MN-10: a multi-alert evaluates through silence UNCONDITIONALLY,
    // warning configured or not. Its silence state is per group, so pausing
    // the whole trigger after host-a pages would leave host-b unevaluated and
    // unpaged for the entire window — the cross-group blindness this feature
    // exists to remove — and would freeze every group's `last_seen`, which
    // M-7 reads as disappearance.
    let evaluates_through_silence = config::meta::alerts::dispatch::evaluates_through_silence(
        alert.query_condition.multi_alert_enabled(),
        multi_level,
    );
    // An ack or a silence must never leave a security detection blind to a returning attacker.
    #[cfg(feature = "enterprise")]
    let evaluates_through_silence = evaluates_through_silence
        || o2_enterprise::enterprise::security::detection::evaluates_through_silence(
            alert.context_attributes.as_ref(),
        );
    // ── §7.1 delivery decision ──────────────────────────────────────────────
    // Computed for multi-level alerts only; single-level alerts short-circuit
    // to `Deliver` so their behaviour is bit-for-bit unchanged (G5).
    // MN-1/MN-2: a multi-alert's suppression is per group, decided inside
    // `dispatch_per_group` from each row's own `silenced_until`. The
    // alert-level decision must not run in front of it — one window for the
    // whole alert would mute every group at once, and a group that starts
    // firing mid-window would never page at all.
    let alert_level_delivery = config::meta::alerts::dispatch::alert_level_delivery_applies(
        alert.query_condition.multi_alert_enabled(),
        multi_level,
    );
    let level_delivery = if alert_level_delivery {
        config::meta::alerts::level::delivery_decision(
            recorded_level,
            trigger_data
                .last_notified_level
                .and_then(config::meta::alerts::level::AlertLevel::from_i32),
            trigger_data.delivery_silenced_until,
            triggered_at,
            notify_on_warning,
        )
    } else {
        config::meta::alerts::level::DeliveryDecision::Deliver
    };
    if trigger_results.data.is_some() {
        trigger_data.last_satisfied_at = Some(triggered_at);
    }
    // Asked before the downtime, so a muted run still counts toward the pending period.
    if level_delivery.should_deliver()
        && holds_pending(
            &alert,
            last_states.get(config::meta::alerts::state::ROLLUP_GROUP_KEY),
            trigger_results.data.as_deref(),
            now,
        )
    {
        trigger_data_stream.status = RunOutcome::Pending;
        trigger_data.period_end_time = pending_stores_end_time(
            should_store_last_end_time,
            alert.trigger_condition.silence,
            evaluates_through_silence,
        )
        .then_some(trigger_results.end_time);
        // A pending run was never delivered, so the next run keeps the cadence without silence.
        new_trigger.next_run_at =
            alert
                .trigger_condition
                .get_next_trigger_time(true, alert.tz_offset, false, None)?;
        new_trigger.is_silenced = false;
        trigger_data_stream.next_run_at = new_trigger.next_run_at;
        #[cfg(feature = "enterprise")]
        super::siem::SiemRun::restore(siem_run.as_ref(), &mut trigger_data);
        new_trigger.data = json::to_string(&trigger_data).unwrap();
        db::scheduler::update_trigger(new_trigger, true, &query_trace_id).await?;
        if let Some(alert_id) = alert.id.as_ref() {
            let _ = persist_alert_run_state(
                &alert,
                &alert_id.to_string(),
                &trigger_data_stream.status,
                eval_level,
                trigger_results.group_classification.as_ref(),
                trigger_results.rule_value.as_deref(),
                &config::meta::alerts::recovery::EpisodeInput::undelivered(alert.keep_firing_for),
            )
            .await;
        }
        publish_run(trigger_data_stream);
        return Ok(());
    }
    // Decided after the query, from the fired rows, and never from the definition alone.
    let downtime =
        downtime_decision(&alert, &folder_id, trigger_results.data.as_deref(), now).await;
    let acked_by = if downtime.is_none() && trigger_results.data.is_some() {
        single_row_ack(&alert, &level_delivery, trigger_data.last_notified_level).await
    } else {
        None
    };
    let delivery = match (downtime.as_ref(), acked_by) {
        (Some(downtime), _) => DeliveryDecision::SuppressedByDowntime(downtime.id.clone()),
        (None, Some(by)) => DeliveryDecision::SuppressedByAck(by),
        (None, None)
            if level_delivery.should_deliver()
                && single_row_repeats(
                    &alert,
                    eval_level,
                    last_states.get(config::meta::alerts::state::ROLLUP_GROUP_KEY),
                    trigger_data.last_notified_level,
                    alert_level_delivery,
                ) =>
        {
            DeliveryDecision::SuppressedAsRepeat
        }
        (None, None) => level_delivery,
    };
    // D6: a suppressed run starts no silence window, so the first run after the window delivers.
    if starts_silence_window(
        trigger_results.data.is_some(),
        delivery.withheld(),
        alert.trigger_condition.silence,
        evaluates_through_silence,
    ) {
        new_trigger.next_run_at =
            alert
                .trigger_condition
                .get_next_trigger_time(true, alert.tz_offset, true, None)?;
        new_trigger.is_silenced = true;
        // For silence period, no need to store last end time
        should_store_last_end_time = false;
    } else {
        new_trigger.next_run_at =
            alert
                .trigger_condition
                .get_next_trigger_time(true, alert.tz_offset, false, None)?;
    }
    trigger_data_stream.next_run_at = new_trigger.next_run_at;

    // send notification
    // Nowhere to send means no delivery to record: no silence window or episode.
    let has_target = has_delivery_target(&alert);
    if !delivery.should_deliver() && (alert_level_delivery || delivery.withheld()) {
        log::info!(
            "[SCHEDULER trace_id {scheduler_trace_id}] delivery suppressed ({delivery:?}) for {}/{}",
            new_trigger.org,
            alert.name
        );
    }
    // Record the delivery outcome so the NEXT evaluation can detect escalation.
    // Both fields must move together: `last_notified_level` is the baseline
    // escalation is measured against, and the silence window restarts from this
    // delivery. Writing only one would either re-page forever or never again.
    //
    // Called ONLY on paths where the notification was actually delivered (or
    // handed to a delivery mechanism that owns it: incident correlation). `last_notified_level`'s
    // contract is the last DELIVERED level — stamping it before a send that then FAILS would make
    // the retry look like a repeat inside an active silence window and suppress it.
    // MN-2: multi-alerts keep their delivery state on the per-group rows, so
    // they never write these alert-level fields. Leaving them stale would be
    // harmless now that nothing reads them for this path, but writing them
    // would resurrect the alert-level window the moment anything did.
    let record_delivery = |trigger_data: &mut ScheduledTriggerData| {
        if records_delivery_state(alert_level_delivery, &delivery) {
            trigger_data.last_notified_level = eval_level.map(|l| l.to_i32());
            trigger_data.delivery_silenced_until = if alert.trigger_condition.silence > 0 {
                Some(
                    triggered_at
                        + Duration::try_minutes(alert.trigger_condition.silence)
                            .unwrap_or_default()
                            .num_microseconds()
                            .unwrap_or(0),
                )
            } else {
                None
            };
        }
    };

    // Suppressed or zero-row multi-alert matches still record "fired"; only the send is skipped.
    let condition_matched = trigger_results.data.is_some();
    let payload_empty = trigger_results.data.as_ref().is_none_or(|d| d.is_empty());

    #[cfg(feature = "enterprise")]
    if let Some(decision) = downtime.as_ref()
        && let Some(rows) = trigger_results.data.as_deref()
        && let Some((rows, downtime)) =
            muted_incident_rows(&alert, &folder_id, rows, now, decision).await
    {
        correlate_muted_incident(
            &scheduler_trace_id,
            &alert,
            &rows,
            triggered_at,
            eval_level,
            &downtime,
            siem_history_before,
        )
        .await;
    }
    #[cfg(feature = "enterprise")]
    if (delivery == DeliveryDecision::SuppressedAsRepeat
        || (siem_run.is_some()
            && o2_enterprise::enterprise::security::detection::attaches_withheld_firing(&delivery)))
        && let Some(rows) = trigger_results.data.as_deref()
    {
        let cases = correlate_repeated_incident(
            &scheduler_trace_id,
            &alert,
            rows,
            triggered_at,
            eval_level,
            trigger_results.actual_value,
            siem_history_before,
        )
        .await;
        // These decisions never deliver, so the branch below cannot dispatch this firing again.
        crate::autoresolve::siem_followup::on_siem_fired(&alert, triggered_at, &cases);
    }

    // What this evaluation DELIVERED, not what it decided to: the episode opens on a landed send.
    let mut episode_delivered = false;
    // Only the enterprise correlation block assigns this.
    #[cfg_attr(not(feature = "enterprise"), allow(unused_mut))]
    let mut episode_incident_id: Option<String> = None;
    // A failed incident page marks this run's record, not the alert state.
    #[cfg_attr(not(feature = "enterprise"), allow(unused_mut))]
    let mut durable_outcome: Option<RunOutcome> = None;
    // Read-or-mint BEFORE the send: a resolve only matches a key the vendor saw on the trigger.
    let episode_key: Option<String> = if alert.notify_on_recovery
        && delivery.should_deliver()
        && let Some(alert_id) = alert.id.as_ref()
    {
        let open = infra::table::alert_states::get(
            &alert_id.to_string(),
            config::meta::alerts::state::ROLLUP_GROUP_KEY,
        )
        .await
        .ok()
        .flatten()
        .and_then(|state| state.episode_id);
        Some(open.unwrap_or_else(config::ider::ksuid))
    } else {
        None
    };

    if let Some(data) = trigger_results.data
        && should_notify_rows(data.is_empty(), alert.query_condition.multi_alert_enabled())
        // Suppressed deliveries still record state and history; only the
        // notification is skipped.
        && delivery.should_deliver()
    {
        // AutoResolve waits for correlation: a firing that opens an incident links its run to it.
        #[cfg(feature = "enterprise")]
        let mut fired_into = crate::autoresolve::triggers::FiredInto::NoIncident;
        #[cfg(feature = "enterprise")]
        let mut siem_cases = Vec::new();
        #[cfg(feature = "enterprise")]
        let unmuted_rows = unmuted_group_rows(&alert, &folder_id, &data, now).await;
        #[cfg(feature = "enterprise")]
        let correlation_rows = unmuted_rows.as_deref().unwrap_or(data.as_slice());
        #[cfg(feature = "enterprise")]
        let (incident_handled_notification, incident_notify_error) = if alert.creates_incident
            && crate::alerts::incidents::incidents_enabled(&alert.org_id)
            && let Some(first_row) = correlation_rows.first()
        {
            match crate::alerts::incidents::correlate_alert_to_incident(
                &alert,
                first_row,
                correlation_rows,
                triggered_at,
                eval_level,
                trigger_results.actual_value,
                None,
                siem_history_before,
            )
            .await
            {
                Ok(Some(correlated)) => {
                    log::info!(
                        "[SCHEDULER trace_id {scheduler_trace_id}] Alert {}/{} correlated to incident {} (service: {})",
                        new_trigger.org,
                        alert.name,
                        correlated.outcome.incident_id(),
                        correlated.outcome.service_name(),
                    );
                    // Notification was handled inside correlate_alert_to_incident
                    // (sent for new incidents/alert types, suppressed for repeats).
                    // The incident owns the resolve too, so the episode records it.
                    episode_incident_id = Some(correlated.outcome.incident_id().to_string());
                    fired_into = match &correlated.outcome {
                        config::meta::alerts::incidents::IncidentCorrelationOutcome::NewIncidentCreated {
                            incident_id,
                            ..
                        } => {
                            crate::autoresolve::triggers::FiredInto::Opened(incident_id.clone())
                        }
                        _ => crate::autoresolve::triggers::FiredInto::Joined,
                    };
                    siem_cases = correlated.cases;
                    trigger_data_stream.delivery_attempted = Some(correlated.notify_attempted);
                    (true, correlated.notify_error)
                }
                Ok(None) => {
                    log::debug!(
                        "[SCHEDULER trace_id {scheduler_trace_id}] No incident correlation for alert {}/{}",
                        new_trigger.org,
                        alert.name,
                    );
                    (false, None)
                }
                Err(e) => {
                    log::error!(
                        "[SCHEDULER trace_id {scheduler_trace_id}] Error in incident correlation, falling back to direct notification: org_id: {}, error: {e}",
                        new_trigger.org
                    );
                    // Fall through to direct notification — don't silently lose the notification.
                    (false, None)
                }
            }
        } else {
            (false, None)
        };

        #[cfg(feature = "enterprise")]
        if !crate::autoresolve::siem_followup::on_siem_fired(&alert, triggered_at, &siem_cases)
            && !retries_delivery
        {
            crate::autoresolve::triggers::on_alert_fired(&alert, triggered_at, fired_into);
        }

        #[cfg(not(feature = "enterprise"))]
        let incident_handled_notification = false;

        // Asked after correlation, not predicted: a prediction suppresses a page nobody made.
        #[cfg(feature = "enterprise")]
        if o2_enterprise::enterprise::oncall::is_enabled_for(&alert.org_id)
            && !incident_handled_notification
        {
            let identity = unmuted_identity(&alert, &folder_id, &data, now).await;
            if !identity.is_empty() {
                page_for_alert_identity(&scheduler_trace_id, &alert, &identity).await;
            }
        }
        // Not `unlicensed_reason_for_firing`: a muted group loses no page, a zero-row match does.
        #[cfg(feature = "enterprise")]
        let unlicensed_reason = if o2_enterprise::enterprise::oncall::denial_for(&alert.org_id)
            .is_some()
            && alert.id.is_some()
        {
            let identity = unmuted_identity(&alert, &folder_id, &data, now).await;
            o2_enterprise::enterprise::oncall::escalation::unlicensed_page_reason(
                &alert.org_id,
                alert.oncall_team.as_deref(),
                &identity,
            )
            .await
        } else {
            None
        };
        #[cfg(feature = "enterprise")]
        let incident_notify_error = crate::alerts::alert::with_unlicensed_page_reason(
            incident_notify_error,
            unlicensed_reason,
        );

        let vars = get_row_column_map(&data);
        // Multi-time range alerts can have multiple time ranges, hence only
        // use the main start_time (now - period) and end_time (now) for the alert evaluation.
        let use_given_time = alert.query_condition.multi_time_range.is_some()
            && !alert
                .query_condition
                .multi_time_range
                .as_ref()
                .unwrap()
                .is_empty();
        let (alert_start_time, alert_end_time) = get_alert_start_end_time(
            &vars,
            alert.trigger_condition.period,
            trigger_results.end_time,
            Some(start_time),
            use_given_time,
        );
        trigger_data_stream.start_time = alert_start_time;
        trigger_data_stream.end_time = alert_end_time;

        if incident_handled_notification {
            // Notification was handled (sent or suppressed) inside correlate_alert_to_incident.
            // Still advance the trigger state so the scheduler moves forward normally.
            record_delivery(&mut trigger_data);
            episode_delivered = true;
            trigger_data.period_end_time = if should_store_last_end_time {
                Some(trigger_results.end_time)
            } else {
                None
            };
            new_trigger.data = json::to_string(&trigger_data).unwrap();
            db::scheduler::update_trigger(new_trigger, true, &query_trace_id).await?;
        } else if let Some(dispatch) = dispatch_per_group(
            &alert,
            &folder_id,
            &scheduler_trace_id,
            trigger_results.group_classification.as_ref(),
            &data,
            trigger_results.end_time,
            eval_level,
            Some(start_time),
            triggered_at,
            now,
        )
        .await
        {
            // Per-group dispatch REPLACES the alert-level send (§5.5 MN-1):
            // sending both would page the worst group twice per incident.
            // Durable state was already committed inside, before anything was
            // sent, so the later `persist_alert_run_state` call is skipped for
            // this path.
            multi_alert_dispatched = true;
            if dispatch.state_failed {
                // Nothing was sent and nothing can be: the group plan is the
                // input to every delivery decision. Treated as an evaluation
                // failure rather than a completed run — record `error`, leave
                // the silence window and last-notified level alone, and take
                // the retry path so the next attempt comes soon instead of a
                // full interval later with the firing silently unpaged.
                trigger_data_stream.status = RunOutcome::Error;
                trigger_data_stream.error = Some(dispatch.errors.join("; "));
                log::error!(
                    "[SCHEDULER trace_id {scheduler_trace_id}] alert {}/{}: per-group state \
                     unavailable, nothing dispatched; retrying",
                    new_trigger.org,
                    new_trigger.module_key
                );
                db::scheduler::update_status(
                    &new_trigger.org,
                    new_trigger.module,
                    &new_trigger.module_key,
                    db::scheduler::TriggerStatus::Waiting,
                    trigger.retries + 1,
                    None,
                    true,
                    &query_trace_id,
                )
                .await?;
                publish_run(trigger_data_stream);
                return Ok(());
            }
            trigger_data_stream.delivery_attempted = Some(dispatch.attempted);
            // MN-7: one record (D8) for the evaluation; per-group detail lives on each group's row.
            if let Some(status) = dispatch.history_status() {
                trigger_data_stream.status = status;
            }
            if let Some(error) = dispatch.record_error() {
                trigger_data_stream.error = Some(error);
            }

            dispatch.record_downtime(&mut trigger_data_stream);
            if dispatch.repeated {
                trigger_data_stream.repeat_suppressed = Some(true);
            }
            // The rollup row was committed before anything was sent.
            if let Some(outcome) = dispatch.rollup_rewrite()
                && let Some(alert_id) = alert.id.as_ref()
            {
                let _ = persist_alert_run_state(
                    &alert,
                    &alert_id.to_string(),
                    &outcome,
                    eval_level,
                    None,
                    trigger_results.rule_value.as_deref(),
                    &config::meta::alerts::recovery::EpisodeInput::undelivered(
                        alert.keep_firing_for,
                    ),
                )
                .await;
            }
            record_delivery(&mut trigger_data);
            episode_delivered = true;
            trigger_data.retrying_delivery = dispatch.reached_nobody();
            trigger_data.period_end_time = if should_store_last_end_time {
                Some(trigger_results.end_time)
            } else {
                None
            };
            new_trigger.data = json::to_string(&trigger_data).unwrap();
            db::scheduler::update_trigger(new_trigger, true, &query_trace_id).await?;
        } else {
            let skip_destinations = ledger_for_level(&alert, &trigger_data, eval_level);
            let sent = alert
                .send_notification(
                    &scheduler_trace_id,
                    &data,
                    trigger_results.end_time,
                    Some(start_time),
                    triggered_at,
                    eval_level,
                    trigger_results.actual_value,
                    None,
                    skip_destinations,
                    episode_key.clone(),
                )
                .await;
            trigger_data_stream.delivery_attempted = Some(
                send_attempted(&sent) || trigger_data_stream.delivery_attempted.unwrap_or(false),
            );
            match sent {
                Ok(outcome) => {
                    let NotificationOutcome {
                        succeeded,
                        failed,
                        attempted: _,
                        success_message: success_msg,
                        error_message: err_msg,
                    } = outcome;
                    let partial_failure = !failed.is_empty();
                    let success_msg = success_msg.trim().to_owned();
                    let err_msg = err_msg.trim().to_owned();
                    if !err_msg.is_empty() {
                        log::error!(
                            "[SCHEDULER trace_id {scheduler_trace_id}] Some notifications for alert {}/{} could not be sent: {err_msg}",
                            new_trigger.org,
                            new_trigger.module_key
                        );
                        trigger_data_stream.error = Some(err_msg);
                    } else {
                        log::info!(
                            "[SCHEDULER trace_id {scheduler_trace_id}] Alert notification sent, org: {}, module_key: {}",
                            new_trigger.org,
                            new_trigger.module_key
                        );
                    }
                    trigger_data_stream.success_response = Some(success_msg);

                    if partial_failure && trigger.retries + 1 < max_retries {
                        // `record_delivery` is deliberately NOT called on this
                        // path. Stamping `delivery_silenced_until` /
                        // `last_notified_level` here and then persisting them
                        // into the retry row makes the retry's own
                        // `delivery_decision` return `SuppressedBySilence`
                        // (silenced=true because next_run_at is in the past,
                        // escalated=false because the level is unchanged), so
                        // the guard above the notification block skips the send
                        // entirely and the failed destinations are NEVER
                        // retried. This is exactly the hazard the doc comment
                        // on `record_delivery` describes: "stamping it before a
                        // send that then FAILS would make the retry look like a
                        // repeat inside an active silence window and suppress
                        // it." The stamp happens only on the cycle-terminating
                        // branch below.
                        //
                        // BEHAVIOR CHANGE (§6.1): a partial failure used to
                        // return here as a completed run and the failed
                        // destinations were never retried. Now the failed ones
                        // are retried while the ones that landed are recorded
                        // in the ledger and skipped next attempt.
                        //
                        // period_end_time is deliberately NOT advanced: the
                        // retry must re-evaluate the SAME window so the
                        // re-rendered content matches what the succeeded
                        // destinations already received.
                        trigger_data.notified_destinations = merge_ledger(
                            ledger_for_level(&alert, &trigger_data, eval_level),
                            &succeeded,
                        );
                        trigger_data.notified_destinations_level =
                            eval_level.map(|level| level.to_i32());
                        log::warn!(
                            "[SCHEDULER trace_id {scheduler_trace_id}] Alert {}/{}: {} of {} \
                             destinations failed, retrying only those; ledger now {:?}",
                            new_trigger.org,
                            new_trigger.module_key,
                            failed.len(),
                            failed.len() + succeeded.len(),
                            trigger_data.notified_destinations,
                        );
                        // Delivery-retry accounting: this run is published to
                        // the `triggers` self-reporting stream with
                        // status=notify_failed and the incremented `retries`,
                        // while EVALUATION failures publish status=error. The
                        // two are therefore separable without a new metric:
                        //   SELECT key, max(retries) FROM triggers
                        //   WHERE status = 'notify_failed' GROUP BY key
                        // surfaces alerts burning their retry budget on a
                        // chronically broken destination. See the rollout note
                        // in the task report: `pause_alerts_on_retries` is only
                        // reachable from the evaluation-error path, so that
                        // safety valve does NOT trip for delivery failures.
                        trigger_data_stream.status = RunOutcome::NotifyFailed;
                        trigger_data.retrying_delivery =
                            firing_still_owed(true, !succeeded.is_empty());
                        #[cfg(feature = "enterprise")]
                        super::siem::SiemRun::restore(siem_run.as_ref(), &mut trigger_data);
                        let retry_data = json::to_string(&trigger_data).unwrap();
                        db::scheduler::update_status(
                            &new_trigger.org,
                            new_trigger.module,
                            &new_trigger.module_key,
                            db::scheduler::TriggerStatus::Waiting,
                            trigger.retries + 1,
                            Some(&retry_data),
                            true,
                            &query_trace_id,
                        )
                        .await?;
                        trigger_data_stream.next_run_at = now;
                    } else {
                        // Full success, or a partial failure that has run out
                        // of retries. Either way the notification cycle is
                        // OVER, so the ledger MUST be cleared here — leaving it
                        // set would make the next firing skip every listed
                        // destination and silently deliver nothing to them.
                        //
                        // The notification was sent (possibly partially) — this
                        // IS a delivery for silence/escalation purposes. Stamped
                        // only here, on the terminal branch, so no retry can be
                        // suppressed by a window this same cycle opened.
                        if has_target {
                            record_delivery(&mut trigger_data);
                            episode_delivered = true;
                        }
                        if partial_failure {
                            log::error!(
                                "[SCHEDULER trace_id {scheduler_trace_id}] Alert {}/{}: \
                                 destinations {:?} still failing at max retries, giving up",
                                new_trigger.org,
                                new_trigger.module_key,
                                failed,
                            );
                            trigger_data_stream.status = RunOutcome::NotifyFailed;
                        }
                        trigger_data.notified_destinations.clear();
                        // Notification cycle done, store the last used end_time in the
                        // triggers
                        trigger_data.period_end_time = if should_store_last_end_time {
                            Some(trigger_results.end_time)
                        } else {
                            None
                        };
                        new_trigger.data = json::to_string(&trigger_data).unwrap();
                        db::scheduler::update_trigger(new_trigger, true, &query_trace_id).await?;
                    }
                }
                Err(e) => {
                    log::error!(
                        "[SCHEDULER trace_id {scheduler_trace_id}] Error sending alert notification: org: {}, module_key: {}",
                        new_trigger.org,
                        new_trigger.module_key
                    );
                    if retries_exhausted(trigger.retries, max_retries) {
                        // It has been tried the maximum time, just update the
                        // next_run_at to the next expected trigger time
                        log::debug!(
                            "[SCHEDULER trace_id {scheduler_trace_id}] This alert trigger: {}/{} has reached maximum retries",
                            new_trigger.org,
                            new_trigger.module_key
                        );
                        // Alert could not be sent for multiple times, in the next run
                        // if the same start time used for alert evaluation, the extended
                        // timerange may contain huge amount of data, which may cause issues.
                        // E.g. the alert was supposed to run at 11:00am with period of 30min,
                        // but it could not be sent for multiple times, in the next run at
                        // 11:31am (say), the alert will be checked from 10:30am (as start time
                        // still not changed) to 11:31am. This may create issues if the data is
                        // huge. To avoid that, we need to empty the data.
                        // So, in the next run, the period will be used to
                        // evaluate the alert.
                        trigger_data.period_end_time = None;
                        let delivered = failed_cycle_delivered(
                            incident_handled_notification,
                            &trigger_data.notified_destinations,
                        );
                        if delivered {
                            record_delivery(&mut trigger_data);
                            episode_delivered = true;
                        }
                        trigger_data.retrying_delivery = firing_still_owed(false, delivered);
                        // D6: nothing landed, so no silence window opens.
                        if !delivered && new_trigger.is_silenced {
                            new_trigger.next_run_at = alert
                                .trigger_condition
                                .get_next_trigger_time(true, alert.tz_offset, false, None)?;
                            new_trigger.is_silenced = false;
                        }
                        // Max retries reached = the notification cycle is over.
                        // The ledger MUST NOT survive it: any destination left
                        // listed here would be skipped on the NEXT firing and
                        // silently receive nothing.
                        trigger_data.notified_destinations.clear();
                        new_trigger.data = json::to_string(&trigger_data).unwrap();
                        trigger_data_stream.next_run_at = new_trigger.next_run_at;
                        db::scheduler::update_trigger(new_trigger, true, &query_trace_id).await?;
                    } else {
                        trigger_data.retrying_delivery = firing_still_owed(true, false);
                        #[cfg(feature = "enterprise")]
                        super::siem::SiemRun::restore(siem_run.as_ref(), &mut trigger_data);
                        let trigger_data = json::to_string(&trigger_data).unwrap();
                        // Otherwise update its status and data only
                        db::scheduler::update_status(
                            &new_trigger.org,
                            new_trigger.module,
                            &new_trigger.module_key,
                            db::scheduler::TriggerStatus::Waiting,
                            trigger.retries + 1,
                            Some(&trigger_data),
                            true,
                            &query_trace_id,
                        )
                        .await?;
                        trigger_data_stream.next_run_at = now;
                    }
                    // The condition DID match; only delivery failed. Recording
                    // this as a plain error would lose the firing entirely and
                    // undercount every time a destination is down.
                    trigger_data_stream.status = RunOutcome::NotifyFailed;
                    trigger_data_stream.error =
                        Some(crate::alerts::alert::send_failure_message(&e));
                }
            }
        }
        #[cfg(feature = "enterprise")]
        if let Some(error) = incident_notify_error {
            let durable = record_incident_notify_failure(&mut trigger_data_stream, error);
            // A detection whose pages never land must not look healthy on the Security list.
            if siem_run.is_none() {
                durable_outcome = Some(durable);
            }
        }
    } else {
        if condition_matched {
            // The condition DID match — this branch was reached because a
            // multi-alert matched zero rows or delivery was
            // suppressed (silence window / warning policy). Outcome, state and
            // history must still say "fired"; only the notification is
            // skipped. `trigger_data_stream.status` is initialised to Firing,
            // so it is deliberately NOT overwritten here.
            log::info!(
                "[SCHEDULER trace_id {scheduler_trace_id}] Alert fired without notification ({delivery:?}, payload empty: {payload_empty}), org: {}, module_key: {}",
                new_trigger.org,
                new_trigger.module_key
            );
            trigger_data_stream.delivery_attempted = Some(false);
            if let Some(downtime) = downtime.as_ref() {
                crate::alerts::alert::record_suppressed_run(
                    &mut trigger_data_stream,
                    "alerts",
                    downtime.id.clone(),
                );
            } else if let Some(by) = delivery.acked_by() {
                crate::alerts::alert::record_ack_suppressed_run(
                    &mut trigger_data_stream,
                    "alerts",
                    by.to_string(),
                );
            } else if delivery == DeliveryDecision::SuppressedAsRepeat {
                trigger_data_stream.repeat_suppressed = Some(true);
            }
        } else if trigger_results.frozen {
            // Frozen is not Normal: nothing was measured (§7.6). `Skipped` is
            // the outcome `should_persist` drops entirely, so BOTH state axes
            // carry forward — recording `Normal` would flip a firing alert's
            // outcome to healthy on a measurement outage, the same D34
            // collapse as the level axis.
            log::info!(
                "[SCHEDULER trace_id {scheduler_trace_id}] SLO alert evaluation frozen (unobserved), org: {}, module_key: {}",
                new_trigger.org,
                new_trigger.module_key
            );
            trigger_data_stream.status = RunOutcome::Skipped;
        } else {
            log::info!(
                "[SCHEDULER trace_id {scheduler_trace_id}] Alert conditions not satisfied, org: {}, module_key: {}",
                new_trigger.org,
                new_trigger.module_key
            );
            trigger_data_stream.status = RunOutcome::Normal;
        }
        // FIFTH cycle exit. Reached when the condition stopped matching, the
        // payload is empty, or delivery was suppressed. It terminates the
        // notification cycle via `update_trigger`, so the ledger MUST be
        // cleared: a partial failure whose retry then re-evaluates to
        // "not matching" (entirely plausible for a flapping alert on a short
        // frequency) would otherwise end the cycle with a populated ledger,
        // and the NEXT firing would silently skip those destinations.
        trigger_data.notified_destinations.clear();
        // Store the last used end_time in the triggers; in the next run, the
        // alert will be checked from the last end_time
        trigger_data.period_end_time = if should_store_last_end_time {
            Some(trigger_results.end_time)
        } else {
            None
        };
        new_trigger.data = json::to_string(&trigger_data).unwrap();
        db::scheduler::update_trigger(new_trigger, true, &query_trace_id).await?;
        trigger_data_stream.start_time = start_time;
        trigger_data_stream.end_time = trigger_results.end_time;
    }

    // Persist durable run state BEFORE the lossy stream publish (Part IV of
    // alerts.md). `alert.id` is the ksuid the state rows are keyed on.
    //
    // Skipped when per-group dispatch ran: it committed the group plan itself,
    // before sending, and re-running it here would overwrite the delivery
    // state those callbacks just recorded.
    if let Some(alert_id) = alert.id.as_ref().filter(|_| !multi_alert_dispatched) {
        let _ = persist_alert_run_state(
            &alert,
            &alert_id.to_string(),
            durable_outcome
                .as_ref()
                .unwrap_or(&trigger_data_stream.status),
            eval_level,
            trigger_results.group_classification.as_ref(),
            trigger_results.rule_value.as_deref(),
            &config::meta::alerts::recovery::EpisodeInput {
                delivered: episode_delivered,
                incident_id: episode_incident_id,
                keep_firing_for_secs: alert.keep_firing_for,
                episode_id: episode_key,
            },
        )
        .await;
    }
    // A partial mute names its downtime in history, but the alert still fired, so no Muted chip.
    #[cfg(feature = "enterprise")]
    if let (Some(alert_id), Some(downtime_id), RunOutcome::Suppressed) = (
        alert.id.as_ref(),
        trigger_data_stream.downtime_id.as_deref(),
        &trigger_data_stream.status,
    ) {
        record_last_downtime(&alert.org_id, &alert_id.to_string(), Some(downtime_id)).await;
    }

    log::debug!(
        "[SCHEDULER trace_id {scheduler_trace_id}] publish_triggers_usage for alert: {}",
        trigger_data_stream.key
    );
    // publish the triggers as stream
    publish_run(trigger_data_stream);

    Ok(())
}

async fn handle_report_triggers(
    trace_id: &str,
    trigger: db::scheduler::Trigger,
) -> Result<(), anyhow::Error> {
    let conn = get_orm_client_rw().await;
    let query_trace_id = ider::generate_trace_id();
    let scheduler_trace_id = format!("{trace_id}/{query_trace_id}");
    let max_retries = get_scheduler_max_retries();
    log::debug!(
        "[SCHEDULER trace_id {scheduler_trace_id}] Inside handle_report_trigger,org: {}, module_key: {}",
        trigger.org,
        trigger.module_key
    );
    let org_id = &trigger.org;
    // For report, trigger.module_key is the report name
    let report_id = &trigger.module_key;
    let now = now_micros();
    let triggered_at = trigger.start_time.unwrap_or_default();
    let processing_delay = now - trigger.next_run_at;
    let time_in_queue = now - triggered_at;

    let mut new_trigger = db::scheduler::Trigger {
        next_run_at: now,
        is_realtime: false,
        is_silenced: false,
        status: db::scheduler::TriggerStatus::Waiting,
        retries: 0,
        ..trigger.clone()
    };
    // Fills the scheduler's view of the run into a row built from the report.
    let scheduled_row = |mut row: TriggerData| {
        row._timestamp = now;
        row.org = trigger.org.clone();
        row.next_run_at = now;
        row.is_realtime = trigger.is_realtime;
        row.is_silenced = trigger.is_silenced;
        row.start_time = trigger.start_time.unwrap_or_default();
        row.end_time = now;
        row.retries = trigger.retries;
        row.delay_in_secs = Some(Duration::microseconds(processing_delay).num_seconds());
        row.scheduler_trace_id = Some(scheduler_trace_id.clone());
        row.time_in_queue_ms = Some(Duration::microseconds(time_in_queue).num_milliseconds());
        row.scheduled_for = Some(trigger.next_run_at);
        row
    };

    let (_report_folder, report) = match db::dashboards::reports::get_by_id(conn, report_id).await {
        Ok((folder, report)) => (folder, report),
        Err(e) => {
            log::error!(
                "[SCHEDULER trace_id {scheduler_trace_id}] Error getting report: org: {org_id}, report name: {report_id}, error: {e}"
            );
            // A deleted report keeps its id with an empty name so history can show it.
            publish_triggers_usage(scheduled_row(TriggerData {
                module: TriggerDataType::Report,
                key: format!("/{report_id}"),
                status: RunOutcome::Error,
                error: Some(e.to_string()),
                source_node: Some(LOCAL_NODE.name.clone()),
                trigger_source: Some(TRIGGER_SOURCE_SCHEDULED.to_string()),
                ..Default::default()
            }));
            // if trigger max retries is reached, update the next run at
            if trigger.retries + 1 >= max_retries {
                // next run at is after 5mins
                let next_run_at = now + Duration::minutes(5).num_microseconds().unwrap();
                new_trigger.next_run_at = next_run_at;
                db::scheduler::update_trigger(new_trigger, true, &query_trace_id).await?;
            } else {
                // Mark the trigger as failed
                db::scheduler::update_status(
                    &trigger.org,
                    db::scheduler::TriggerModule::Report,
                    &trigger.module_key,
                    db::scheduler::TriggerStatus::Waiting,
                    trigger.retries + 1,
                    None,
                    true,
                    &query_trace_id,
                )
                .await?;
            }
            return Err(anyhow::anyhow!(
                "Error getting report: {report_id}, error: {e}"
            ));
        }
    };
    let base_row = || scheduled_row(run_row(&report, report_id, now));

    // The report is fetched by ID alone, so refuse to run one whose org drifted from its trigger.
    if &report.org_id != org_id {
        log::error!(
            "[SCHEDULER trace_id {scheduler_trace_id}] Report {report_id} belongs to org {}, not to its trigger org {org_id}; skipping",
            report.org_id
        );
        // Published without a last-run write: the report belongs to another org.
        publish_triggers_usage(TriggerData {
            status: RunOutcome::Error,
            error: Some("org mismatch".to_string()),
            ..base_row()
        });
        db::scheduler::delete(
            &trigger.org,
            db::scheduler::TriggerModule::Report,
            &trigger.module_key,
        )
        .await?;
        return Err(anyhow::anyhow!(
            "Report {report_id} does not belong to org {org_id}"
        ));
    }

    let report_name = report.name.clone();

    #[cfg(feature = "cloud")]
    {
        if !is_org_in_free_trial_period(&trigger.org).await? {
            log::info!(
                "pausing report {}  in org {} because free trial expiry",
                report_name,
                trigger.org
            );
            record_run(
                report_id,
                TriggerData {
                    status: RunOutcome::Skipped,
                    error: Some("trial expired, report paused".to_string()),
                    ..base_row()
                },
            )
            .await;
            if let Err(e) = crate::dashboards::reports::enable(
                &report.org_id,
                &_report_folder.folder_id,
                &report.name,
                false,
            )
            .await
            {
                log::error!(
                    "[SCHEDULER trace_id {scheduler_trace_id}] Failed to pause report due to trial expiry: {}/{} : {e}",
                    trigger.org,
                    report_name
                );
            }

            if let Err(e) = db::scheduler::delete(
                &trigger.org,
                db::scheduler::TriggerModule::Report,
                &trigger.module_key,
            )
            .await
            {
                log::error!(
                    "[SCHEDULER trace_id {scheduler_trace_id}] Failed to remove report from scheduled_jobs due to trial expiry: {}/{} : {e}",
                    trigger.org,
                    report_name
                );
            }

            return Ok(());
        }
    }

    if !report.enabled {
        log::debug!(
            "[SCHEDULER trace_id {scheduler_trace_id}] Report not enabled: org: {org_id}, report name: {report_name} id: {report_id}"
        );
        // update trigger, check on next week
        new_trigger.next_run_at += Duration::try_days(7).unwrap().num_microseconds().unwrap();
        record_run(
            report_id,
            TriggerData {
                next_run_at: new_trigger.next_run_at,
                status: RunOutcome::Skipped,
                error: Some("report disabled".to_string()),
                ..base_row()
            },
        )
        .await;
        db::scheduler::update_trigger(new_trigger, true, &query_trace_id).await?;
        return Ok(());
    }
    let run_once = report.frequency.frequency_type == ReportFrequencyType::Once;
    let timezone = (!report.timezone.is_empty()).then_some(report.timezone.as_str());
    let (next_run_at, frequency_seconds) = report_next_run(
        &report.frequency,
        timezone,
        report.tz_offset,
        new_trigger.next_run_at,
    );
    new_trigger.next_run_at = next_run_at;

    if report.frequency.align_time && report.frequency.frequency_type != ReportFrequencyType::Cron {
        new_trigger.next_run_at = TriggerCondition::align_time(
            new_trigger.next_run_at,
            report.tz_offset,
            Some(frequency_seconds),
            if report.timezone.is_empty() {
                None
            } else {
                Some(&report.timezone)
            },
        );
    }

    let mut trigger_data_stream = TriggerData {
        next_run_at: new_trigger.next_run_at,
        ..base_row()
    };

    if trigger.retries >= max_retries {
        log::info!(
            "[SCHEDULER trace_id {scheduler_trace_id}] This report trigger: {org_id}/{report_name} has passed maximum retries, skipping to next run",
            org_id = new_trigger.org,
            report_name = report_name
        );
        trigger_data_stream.status = RunOutcome::Skipped;
        let finish_once = report_retry_outcome(run_once, trigger.retries, max_retries)
            == RetryOutcome::FinishOnce;
        trigger_data_stream.error = Some(if finish_once {
            format!("max retries ({max_retries}) reached, one-time report paused")
        } else {
            format!("max retries ({max_retries}) reached, run not attempted")
        });
        // Not stored as the last run: the failure that exhausted the retries stays on the list.
        publish_triggers_usage(trigger_data_stream);
        if finish_once {
            finish_run_once(conn, report_id, &mut new_trigger, &scheduler_trace_id).await?;
        }
        db::scheduler::update_trigger(new_trigger, true, &query_trace_id).await?;
        return Ok(());
    }
    let started = Instant::now();
    let result = report.send_subscribers().await;
    apply_send_result(&mut trigger_data_stream, &result, started);
    // Published before the trigger update, whose database error would otherwise drop the row.
    log::debug!(
        "[SCHEDULER trace_id {scheduler_trace_id}] publish_triggers_usage for report: {}",
        trigger_data_stream.key
    );
    record_run(report_id, trigger_data_stream).await;
    match result {
        Ok(_) => {
            log::info!(
                "[SCHEDULER trace_id {scheduler_trace_id}] Report name: {report_name} id: {report_id} sent to destination"
            );
            // Report generation successful, update the trigger
            if run_once {
                finish_run_once(conn, report_id, &mut new_trigger, &scheduler_trace_id).await?;
            }
            db::scheduler::update_trigger(new_trigger, true, &query_trace_id).await?;
            log::debug!(
                "[SCHEDULER trace_id {scheduler_trace_id}] Update trigger for report name: {report_name} id: {report_id}"
            );
        }
        Err(e) => {
            log::error!(
                "[SCHEDULER trace_id {scheduler_trace_id}] Error sending report to subscribers: org_id: {org_id}, error: {e}"
            );
            match report_retry_outcome(run_once, trigger.retries, max_retries) {
                RetryOutcome::Retry => {
                    db::scheduler::update_status(
                        &new_trigger.org,
                        new_trigger.module,
                        &new_trigger.module_key,
                        db::scheduler::TriggerStatus::Waiting,
                        trigger.retries + 1,
                        None,
                        true,
                        &query_trace_id,
                    )
                    .await?;
                }
                RetryOutcome::Reschedule => {
                    log::debug!(
                        "[SCHEDULER trace_id {scheduler_trace_id}] This report trigger: {org_id}/{report_name} has reached maximum possible retries"
                    );
                    db::scheduler::update_trigger(new_trigger, true, &query_trace_id).await?;
                }
                RetryOutcome::FinishOnce => {
                    // Kept off the last run so the failure that exhausted the retries stays listed.
                    publish_triggers_usage(exhausted_once_row(
                        TriggerData {
                            next_run_at: new_trigger.next_run_at,
                            ..base_row()
                        },
                        max_retries,
                    ));
                    finish_run_once(conn, report_id, &mut new_trigger, &scheduler_trace_id).await?;
                    db::scheduler::update_trigger(new_trigger, true, &query_trace_id).await?;
                }
            }
        }
    }

    Ok(())
}

/// Marks a one-time report's trigger Completed and pauses the report.
async fn finish_run_once(
    conn: &sea_orm::DatabaseConnection,
    report_id: &str,
    new_trigger: &mut db::scheduler::Trigger,
    scheduler_trace_id: &str,
) -> Result<(), anyhow::Error> {
    new_trigger.status = db::scheduler::TriggerStatus::Completed;
    let org_id = &new_trigger.org;
    let Some((folder, mut report)) = infra::table::reports::get_by_id(conn, report_id).await?
    else {
        log::error!(
            "[SCHEDULER trace_id {scheduler_trace_id}] Report not found: {org_id}/{report_id} while updating run_once state"
        );
        return Ok(());
    };
    report.enabled = false;
    let report_name = report.name.clone();
    if let Err(e) = db::dashboards::reports::update_without_updating_trigger(
        conn,
        &folder.folder_id,
        None,
        report,
    )
    .await
    {
        log::error!(
            "[SCHEDULER trace_id {scheduler_trace_id}] Failed to update report: {org_id}/{report_name} after trigger: {e}"
        );
    }
    Ok(())
}

/// The Skipped row for a one-time report whose retries ran out, published right after the
/// failure that exhausted them. History identifies a run by `_timestamp` and `retries`, and both
/// rows share the handler's start time, so this row counts as the attempt that was not made.
fn exhausted_once_row(mut row: TriggerData, max_retries: i32) -> TriggerData {
    row.status = RunOutcome::Skipped;
    row.error = Some(format!(
        "max retries ({max_retries}) reached, one-time report paused"
    ));
    row.retries = row.retries.saturating_add(1);
    row
}

/// `retries` counts the attempts that failed before this one.
fn report_retry_outcome(run_once: bool, retries: i32, max_retries: i32) -> RetryOutcome {
    if retries.saturating_add(1) < max_retries {
        RetryOutcome::Retry
    } else if run_once {
        RetryOutcome::FinishOnce
    } else {
        RetryOutcome::Reschedule
    }
}

/// Next run and frequency in seconds of a report schedule; a week out if it cannot be evaluated.
fn report_next_run(
    frequency: &ReportFrequency,
    timezone: Option<&str>,
    tz_offset: i32,
    now: i64,
) -> (i64, i64) {
    let step = |unit_secs: i64| {
        let secs = frequency.interval.checked_mul(unit_secs)?;
        let next = now.checked_add(secs.checked_mul(1_000_000)?)?;
        Some((next, secs))
    };
    let next = match frequency.frequency_type {
        ReportFrequencyType::Hours => step(3600),
        ReportFrequencyType::Days => step(86400),
        ReportFrequencyType::Weeks => step(604800),
        // Assumes each month to be of 30 days.
        ReportFrequencyType::Months => step(2592000),
        ReportFrequencyType::Once => None,
        ReportFrequencyType::Cron => Schedule::from_str(&frequency.cron).ok().and_then(|cron| {
            let next = next_cron_after(
                &cron,
                timezone,
                tz_offset,
                DateTime::from_timestamp_micros(now)?,
            )?;
            Some((next.timestamp_micros(), 60))
        }),
    };
    next.unwrap_or_else(|| {
        if frequency.frequency_type != ReportFrequencyType::Once {
            log::warn!(
                "[REPORT] schedule {frequency:?} with tz_offset {tz_offset} cannot be evaluated, checking again in a week"
            );
        }
        (now + second_micros(7 * 86400), 60)
    })
}

/// The end is cut to the minute later, so a cron time in `t0`'s minute (seconds field
/// not 0) would give an empty window that never moves `t0`: take a later minute.
fn cron_window_end(
    trigger_condition: &TriggerCondition,
    tz_offset: i32,
    t0: i64,
    supposed_to_be_run_at: i64,
) -> Result<i64, anyhow::Error> {
    let minute_of = |t: i64| {
        TriggerCondition::align_time(t, tz_offset, None, trigger_condition.timezone.as_deref())
    };
    let mut next = trigger_condition.get_next_trigger_time(false, tz_offset, false, Some(t0))?;
    if minute_of(next) <= t0 {
        // The last second of t0's minute, so the next cron time is in a later minute.
        let last_second = minute_of(t0) + second_micros(59);
        next =
            trigger_condition.get_next_trigger_time(false, tz_offset, false, Some(last_second))?;
    }
    Ok(std::cmp::min(supposed_to_be_run_at, next))
}

async fn handle_derived_stream_triggers(
    trace_id: &str,
    trigger: db::scheduler::Trigger,
) -> Result<(), anyhow::Error> {
    let query_trace_id = ider::generate_trace_id();
    let current_time = now_micros();
    let time_in_queue =
        Duration::microseconds(current_time - trigger.start_time.unwrap_or_default())
            .num_milliseconds();
    let scheduler_trace_id = format!("{trace_id}/{query_trace_id}");
    log::debug!(
        "[SCHEDULER trace_id {scheduler_trace_id}] Inside handle_derived_stream_triggers processing trigger: {}",
        trigger.module_key
    );
    let max_retries = get_scheduler_max_retries();

    // module_key format: stream_type/org_id/pipeline_name/pipeline_id
    let (org_id, stream_type, pipeline_name, pipeline_id) = match get_pipeline_info_from_module_key(
        &trigger.module_key,
    ) {
        Ok(info) => info,
        Err(e) => {
            log::error!(
                "[SCHEDULER trace_id {trace_id}] error getting pipeline module key: org_id: {}, error: {e}",
                trigger.org
            );
            return Err(anyhow::anyhow!("[SCHEDULER trace_id {trace_id}] {e}"));
        }
    };

    let mut new_trigger = db::scheduler::Trigger {
        next_run_at: Utc::now().timestamp_micros(),
        is_silenced: false,
        status: db::scheduler::TriggerStatus::Waiting,
        ..trigger.clone()
    };
    let mut new_trigger_data = if trigger.data.is_empty() {
        ScheduledTriggerData::default()
    } else {
        ScheduledTriggerData::from_json_string(&trigger.data).unwrap()
    };
    // Try to get pipeline from cache first, fallback to database if not found
    let pipeline = if let Some(cached_pipeline) =
        crate::pipeline::db::get_scheduled_pipeline_from_cache(&pipeline_id).await
    {
        log::debug!(
            "[SCHEDULER trace_id {scheduler_trace_id}] Pipeline {pipeline_id} found in cache"
        );
        cached_pipeline
    } else {
        // Cache miss, try to fetch from database and cache it
        log::debug!(
            "[SCHEDULER trace_id {scheduler_trace_id}] Pipeline {pipeline_id} not in cache, fetching from database"
        );
        match infra::pipeline::get_by_id(&pipeline_id).await {
            Ok(pipeline) => {
                // Cache the pipeline for future use
                crate::pipeline::db::cache_scheduled_pipeline(&pipeline).await;
                log::debug!(
                    "[SCHEDULER trace_id {scheduler_trace_id}] Pipeline {pipeline_id} fetched from database and cached"
                );
                pipeline
            }
            Err(_) => {
                let err_msg = format!(
                    "Pipeline associated with trigger not found: {org_id}/{stream_type}/{pipeline_name}/{pipeline_id}. Checking after 5 mins."
                );
                // Check after 5 mins if the pipeline is created
                new_trigger.next_run_at += Duration::try_minutes(5)
                    .unwrap()
                    .num_microseconds()
                    .unwrap();
                let trigger_data_stream = TriggerData {
                    _timestamp: now_micros(),
                    org: new_trigger.org.clone(),
                    module: TriggerDataType::DerivedStream,
                    key: new_trigger.module_key.clone(),
                    next_run_at: new_trigger.next_run_at,
                    is_realtime: new_trigger.is_realtime,
                    is_silenced: new_trigger.is_silenced,
                    status: RunOutcome::Error,
                    start_time: 0,
                    end_time: 0,
                    retries: new_trigger.retries,
                    error: Some(err_msg.clone()),
                    success_response: None,
                    is_partial: None,
                    delay_in_secs: None,
                    evaluation_took_in_secs: None,
                    source_node: Some(LOCAL_NODE.name.clone()),
                    query_took: None,
                    scheduler_trace_id: Some(scheduler_trace_id.clone()),
                    time_in_queue_ms: Some(time_in_queue),
                    ..Default::default()
                };

                log::error!("[SCHEDULER trace_id {scheduler_trace_id}] {err_msg}");
                new_trigger_data.reset();
                new_trigger.data = new_trigger_data.to_json_string();
                db::scheduler::update_trigger(new_trigger, true, &query_trace_id).await?;
                publish_triggers_usage(trigger_data_stream);
                return Err(anyhow::anyhow!(
                    "[SCHEDULER trace_id {scheduler_trace_id}] {}",
                    err_msg
                ));
            }
        }
    };

    let (pipeline, move_to) = match check_trigger_key(&trigger, pipeline).await? {
        TriggerKeyCheck::Current(pipeline) => (pipeline, None),
        TriggerKeyCheck::MoveAfterRun(pipeline, full_key) => (pipeline, Some(full_key)),
        TriggerKeyCheck::Deleted => {
            log::info!(
                "[SCHEDULER trace_id {scheduler_trace_id}] deleted stale trigger {}",
                trigger.module_key
            );
            return Ok(());
        }
    };

    #[cfg(feature = "cloud")]
    {
        if !is_org_in_free_trial_period(&trigger.org).await? {
            log::info!(
                "[Scheduler trace_id {scheduler_trace_id}] pausing pipeline {} id {} in org {} because free trial expiry",
                pipeline.name,
                pipeline_id,
                trigger.org
            );

            if let Err(e) = pause_pipeline(&pipeline.org, &pipeline.id, "free trial expired").await
            {
                log::error!(
                    "[SCHEDULER trace_id {scheduler_trace_id}] Failed to pause pipeline due to trial expiry: {}/{} : {e}",
                    trigger.org,
                    pipeline.name
                );
            }

            if let Err(e) = db::scheduler::delete(
                &trigger.org,
                db::scheduler::TriggerModule::DerivedStream,
                &trigger.module_key,
            )
            .await
            {
                log::error!(
                    "[SCHEDULER trace_id {scheduler_trace_id}] Failed to remove pipeline from scheduled_jobs due to trial expiry: {}/{} : {e}",
                    trigger.org,
                    pipeline.name
                );
            }

            return Ok(());
        }
    }

    if !pipeline.enabled {
        // Pipeline not enabled, check again next week
        let msg = format!(
            "Pipeline associated with trigger not enabled: {org_id}/{stream_type}/{pipeline_name}/{pipeline_id}. Checking after {DISABLED_PIPELINE_RECHECK_DAYS} days."
        );
        // update trigger, check on next week
        new_trigger.next_run_at += Duration::days(DISABLED_PIPELINE_RECHECK_DAYS)
            .num_microseconds()
            .unwrap();
        let trigger_data_stream = TriggerData {
            _timestamp: now_micros(),
            org: new_trigger.org.clone(),
            module: TriggerDataType::DerivedStream,
            key: new_trigger.module_key.clone(),
            next_run_at: new_trigger.next_run_at,
            is_realtime: new_trigger.is_realtime,
            is_silenced: new_trigger.is_silenced,
            status: RunOutcome::Error,
            start_time: 0,
            end_time: 0,
            retries: new_trigger.retries,
            error: Some(msg.clone()),
            success_response: None,
            is_partial: None,
            delay_in_secs: None,
            evaluation_took_in_secs: None,
            source_node: Some(LOCAL_NODE.name.clone()),
            query_took: None,
            scheduler_trace_id: Some(scheduler_trace_id.clone()),
            time_in_queue_ms: Some(time_in_queue),
            ..Default::default()
        };
        log::info!("[SCHEDULER trace_id {scheduler_trace_id}] {msg}");
        db::scheduler::update_trigger(new_trigger, true, &query_trace_id).await?;
        publish_triggers_usage(trigger_data_stream);
        return Ok(());
    }

    let derived_stream = match org_bound_derived_stream(&pipeline) {
        Ok(derived_stream) => derived_stream.clone(),
        Err(reason) => {
            let wait = reason.retry_after();
            let err_msg = format!(
                "{reason}: {org_id}/{pipeline_name}/{pipeline_id}. Checking after {} mins.",
                wait.num_minutes()
            );
            new_trigger.next_run_at += wait.num_microseconds().unwrap();
            let trigger_data_stream = TriggerData {
                _timestamp: Utc::now().timestamp_micros(),
                org: new_trigger.org.clone(),
                module: TriggerDataType::DerivedStream,
                key: new_trigger.module_key.clone(),
                next_run_at: new_trigger.next_run_at,
                is_realtime: new_trigger.is_realtime,
                is_silenced: new_trigger.is_silenced,
                status: RunOutcome::Error,
                start_time: 0,
                end_time: 0,
                retries: new_trigger.retries,
                error: Some(err_msg.clone()),
                success_response: None,
                is_partial: None,
                delay_in_secs: None,
                evaluation_took_in_secs: None,
                source_node: Some(LOCAL_NODE.name.clone()),
                query_took: None,
                scheduler_trace_id: Some(scheduler_trace_id.clone()),
                time_in_queue_ms: Some(time_in_queue),
                ..Default::default()
            };
            log::error!("[SCHEDULER trace_id {scheduler_trace_id}] {err_msg}");
            new_trigger_data.reset();
            new_trigger.data = new_trigger_data.to_json_string();
            db::scheduler::update_trigger(new_trigger, true, &query_trace_id).await?;
            publish_triggers_usage(trigger_data_stream);
            return Err(anyhow::anyhow!(
                "[SCHEDULER trace_id {scheduler_trace_id}] {}",
                err_msg
            ));
        }
    };
    let plan = plan_derived_stream_run(
        &derived_stream,
        trigger.next_run_at,
        new_trigger_data.period_end_time,
        trigger.data.is_empty(),
    )?;
    log::debug!(
        "[SCHEDULER trace_id {scheduler_trace_id}] module key: {}, start: {:?}, end: {}, skip: {}, catch_up: {}",
        new_trigger.module_key,
        plan.start,
        plan.end,
        plan.skip,
        plan.catch_up,
    );
    let period_num_microseconds = Duration::try_minutes(derived_stream.trigger_condition.period)
        .unwrap()
        .num_microseconds()
        .unwrap();
    let mut start = plan.start;
    let end = plan.end;

    let mut trigger_data_stream = TriggerData {
        _timestamp: now_micros(),
        org: new_trigger.org.clone(),
        module: TriggerDataType::DerivedStream,
        key: new_trigger.module_key.to_lowercase(),
        next_run_at: new_trigger.next_run_at,
        is_realtime: new_trigger.is_realtime,
        is_silenced: new_trigger.is_silenced,
        status: RunOutcome::Firing,
        start_time: if let Some(start) = start {
            start
        } else {
            plan.unaligned_end - period_num_microseconds
        },
        end_time: plan.unaligned_end,
        retries: new_trigger.retries,
        error: None,
        success_response: None,
        is_partial: None,
        delay_in_secs: None,
        evaluation_took_in_secs: None,
        source_node: Some(LOCAL_NODE.name.clone()),
        query_took: None,
        scheduler_trace_id: Some(scheduler_trace_id.clone()),
        time_in_queue_ms: Some(time_in_queue),
        ..Default::default()
    };

    if let Some(start_time) = start.filter(|_| plan.skip) {
        // The start is not before the aligned end, most often after a changed save in the
        // middle of a period. Don't do any further processing, just skip to next run.
        log::warn!(
            "[SCHEDULER trace_id {scheduler_trace_id}] module key: {}, Invalid timerange. Skipping to next run. start: {}, end: {}",
            new_trigger.module_key,
            start_time,
            plan.unaligned_end,
        );
        new_trigger.next_run_at =
            next_run_after(&derived_stream, RunEnd::Skipped, trigger.next_run_at)?;
        trigger_data_stream.status = RunOutcome::Skipped;
        trigger_data_stream.end_time = end;
        trigger_data_stream.next_run_at = new_trigger.next_run_at;
        trigger_data_stream.start_time = start_time;
        trigger_data_stream.error = Some(format!(
            "Invalid timerange - start: {start_time}, end: {}, should be fixed in the next run",
            plan.unaligned_end
        ));
        db::scheduler::update_trigger(new_trigger, true, &query_trace_id).await?;
        publish_triggers_usage(trigger_data_stream);
        return Ok(());
    }

    // watch_timeout can bump retries outside this handler; past the cap, skip to the next run.
    if trigger.retries >= max_retries {
        log::info!(
            "[SCHEDULER trace_id {scheduler_trace_id}] DerivedStream trigger: {}/{} has reached maximum possible retries. Skipping to next run",
            new_trigger.org,
            new_trigger.module_key
        );
        // Go to the next nun at, but use the same trigger start time
        new_trigger.next_run_at =
            next_run_after(&derived_stream, RunEnd::MaxRetries, trigger.next_run_at)?;
        // Start over next time
        new_trigger.retries = 0;
        db::scheduler::update_trigger(new_trigger, true, &query_trace_id).await?;
        return Ok(());
    }

    log::debug!(
        "[SCHEDULER trace_id {scheduler_trace_id}] DerivedStream: {} querying for time range: start_time {}, end_time {}.",
        new_trigger.module_key,
        start.unwrap_or_default(),
        end,
    );

    // end can change due to delay feature, so we need to update the start and end time
    if start.is_none() {
        trigger_data_stream.start_time = end - period_num_microseconds;
    }
    trigger_data_stream.end_time = end;

    let mut written_now = Vec::new();
    // evaluate trigger and configure trigger next run time
    match derived_stream
        .evaluate(
            (start, end),
            &trigger.module_key,
            Some(query_trace_id.clone()),
        )
        .await
    {
        Err(e) => {
            let err_msg = format!(
                "Source node DerivedStream QueryCondition error during query evaluation, caused by {e}"
            );
            log::error!(
                "[SCHEDULER trace_id {scheduler_trace_id}] pipeline org/name({}/{}): source node DerivedStream failed at QueryCondition evaluation with error: {}",
                pipeline.org,
                pipeline.name,
                e
            );

            // update TriggerData that's to be reported to _meta
            trigger_data_stream.status = RunOutcome::Error;
            trigger_data_stream.error = Some(err_msg.clone());
            trigger_data_stream.retries += 1;

            // report pipeline error
            let pipeline_error = PipelineError {
                pipeline_id: pipeline.id.to_string(),
                pipeline_name: pipeline.name.to_string(),
                error: Some(err_msg),
                node_errors: HashMap::new(),
            };
            usage_reporting::publish_error(ErrorData {
                _timestamp: Utc::now().timestamp_micros(),
                stream_params: pipeline.get_source_stream_params(),
                error_source: ErrorSource::Pipeline(pipeline_error),
            })
            .await;

            // incr trigger retry count
            new_trigger.retries += 1;
        }
        Ok(trigger_results) => {
            let is_satisfied = trigger_results
                .data
                .as_ref()
                .is_some_and(|ret| !ret.is_empty());

            // ingest evaluation result into destination
            if is_satisfied {
                log::info!(
                    "[SCHEDULER trace_id {scheduler_trace_id}] DerivedStream(org: {}/module_key: {}): query conditions satisfied. Result to be processed and ingested",
                    new_trigger.org,
                    new_trigger.module_key
                );

                let local_val = trigger_results
                    .data // checked is some
                    .unwrap()
                    .into_iter()
                    .map(json::Value::Object)
                    .collect::<Vec<_>>();

                // pass search results to pipeline to get modified results before ingesting
                let mut json_data_by_stream: HashMap<StreamParams, Vec<json::Value>> =
                    HashMap::new();
                let mut ingestion_error_msg = None;

                match ExecutablePipeline::new(&pipeline).await {
                    Err(e) => {
                        let err_msg = format!(
                            "[SCHEDULER trace_id {scheduler_trace_id}] Pipeline org/name({org_id}/{pipeline_name}) failed to initialize to ExecutablePipeline. Caused by: {e}"
                        );
                        log::error!("{err_msg}");
                        ingestion_error_msg = Some(err_msg);
                    }
                    Ok(exec_pl) => match exec_pl.process_batch(&org_id, local_val, None).await {
                        Err(e) => {
                            let err_msg = format!(
                                "[SCHEDULER trace_id {scheduler_trace_id}] Pipeline org/name({org_id}/{pipeline_name}) failed to process DerivedStream query results. Caused by: {e}"
                            );
                            log::error!("{err_msg}");
                            ingestion_error_msg = Some(err_msg);
                        }
                        Ok(pl_results) => {
                            for (stream_params, stream_pl_results) in pl_results {
                                if matches!(
                                    stream_params.stream_type,
                                    StreamType::Logs
                                        | StreamType::EnrichmentTables
                                        | StreamType::Metrics
                                        | StreamType::Traces
                                ) {
                                    let (_, results): (Vec<_>, Vec<_>) =
                                        stream_pl_results.into_iter().unzip();
                                    json_data_by_stream
                                        .entry(stream_params.clone())
                                        .or_default()
                                        .extend(results);
                                }
                            }
                        }
                    },
                };

                if ingestion_error_msg.is_none() {
                    let written =
                        written_for_window(new_trigger_data.written_destinations.as_ref(), end);
                    let (error, wrote) = ingest_derived_stream_results(
                        &pipeline,
                        json_data_by_stream,
                        written,
                        &scheduler_trace_id,
                    )
                    .await;
                    ingestion_error_msg = error;
                    written_now = wrote;
                }

                if let Some(err) = ingestion_error_msg {
                    // FAIL: update new_trigger, trigger_data_stream, and
                    new_trigger.retries += 1;

                    // trigger_data_stream
                    trigger_data_stream.status = RunOutcome::Error;
                    trigger_data_stream.error = Some(err.clone());
                    trigger_data_stream.retries += 1;

                    // report pipeline error
                    let pipeline_error = PipelineError {
                        pipeline_id: pipeline.id.to_string(),
                        pipeline_name: pipeline.name.to_string(),
                        error: Some(err),
                        node_errors: HashMap::new(),
                    };
                    usage_reporting::publish_error(ErrorData {
                        _timestamp: Utc::now().timestamp_micros(),
                        stream_params: pipeline.get_source_stream_params(),
                        error_source: ErrorSource::Pipeline(pipeline_error),
                    })
                    .await;

                    // do not move time window forward
                } else {
                    // SUCCESS: move the time range forward by frequency and continue
                    start = Some(trigger_results.end_time);
                    trigger_data_stream.query_took = trigger_results.query_took;
                }
            } else {
                log::info!(
                    "[SCHEDULER trace_id {scheduler_trace_id}] DerivedStream condition does not match any data for the period, org: {}, module_key: {}",
                    new_trigger.org,
                    new_trigger.module_key
                );
                trigger_data_stream.status = RunOutcome::Normal;
                trigger_data_stream.query_took = trigger_results.query_took;

                // move the time range forward by frequency and continue
                start = Some(trigger_results.end_time);
            }
        }
    };

    let advanced = trigger_data_stream.status != RunOutcome::Error;
    let ledger = next_window_ledger(
        new_trigger_data.written_destinations.as_ref(),
        end,
        &written_now,
        advanced,
    );
    // configure next run time before exiting the loop
    // Store the last used derived stream period end time
    if let Some(start_time) = start {
        new_trigger.data = json::to_string(&ScheduledTriggerData {
            // updated start_time as end_time
            period_end_time: Some(start_time),
            written_destinations: ledger,
            ..Default::default()
        })
        .unwrap();
    } else if ledger != new_trigger_data.written_destinations {
        new_trigger_data.written_destinations = ledger;
        new_trigger.data = new_trigger_data.to_json_string();
    }

    // If the trigger has failed and is not at the max retries, no need to update the next
    // run at In that case, the trigger will be picked up again by the scheduler
    // at the next batch immediately Once it reaches max retries, the trigger
    // will be run again at the next scheduled time.
    if !(trigger_data_stream.status == RunOutcome::Error && new_trigger.retries < max_retries) {
        let need_to_catch_up = plan.catch_up;
        // If the trigger didn't fail, we need to reset the `retries` count.
        // Only cumulative failures should be used to check with `max_retries`
        if trigger_data_stream.status != RunOutcome::Error {
            new_trigger.retries = 0;
        }

        if trigger_data_stream.status != RunOutcome::Error && need_to_catch_up {
            // Go to the next nun at, but use the same trigger start time
            new_trigger.next_run_at = next_run_after(
                &derived_stream,
                RunEnd::CatchUp { end },
                trigger.next_run_at,
            )?;
        } else {
            new_trigger.next_run_at =
                next_run_after(&derived_stream, RunEnd::Normal, trigger.next_run_at)?;
        }
    }
    trigger_data_stream.next_run_at = new_trigger.next_run_at;

    // publish the triggers as stream
    publish_triggers_usage(trigger_data_stream);

    // If it reaches max retries, go to the next nun at, but use the same trigger start time
    if new_trigger.retries >= max_retries {
        // Report a final pipeline error
        log::warn!(
            "[SCHEDULER trace_id {scheduler_trace_id}] Pipeline({}/{})]: DerivedStream trigger has reached maximum retries.",
            pipeline.org,
            pipeline.name
        );
        let err_msg = format!(
            "[SCHEDULER trace_id {scheduler_trace_id}] DerivedStream has reached max retries of {max_retries}. Pipeline will be retried after the next scheduled run. Please fix reported errors in pipeline."
        );
        let pipeline_error = PipelineError {
            pipeline_id: pipeline.id.to_string(),
            pipeline_name: pipeline.name.to_string(),
            error: Some(err_msg),
            node_errors: HashMap::new(),
        };
        usage_reporting::publish_error(ErrorData {
            _timestamp: Utc::now().timestamp_micros(),
            stream_params: pipeline.get_source_stream_params(),
            error_source: ErrorSource::Pipeline(pipeline_error),
        })
        .await;
        new_trigger.retries = 0; // start over
    }

    if let Err(e) = write_derived_stream_run_end(new_trigger, move_to, &query_trace_id).await {
        log::warn!(
            "[SCHEDULER trace_id {scheduler_trace_id}] Pipeline({}/{})]: DerivedStream's new trigger failed to be updated, caused by {}",
            pipeline.org,
            pipeline.name,
            e
        );
    }

    Ok(())
}

/// The window of a scheduled pipeline run whose stored run time is `next_run_at`.
fn plan_derived_stream_run(
    derived_stream: &DerivedStream,
    next_run_at: i64,
    cursor: Option<i64>,
    first_run: bool,
) -> Result<RunPlan, anyhow::Error> {
    let trigger_condition = &derived_stream.trigger_condition;
    let tz_offset = derived_stream.tz_offset;
    // The slot: the scheduled time without the delay.
    let supposed_to_be_run_at = next_run_at - derived_stream_delay_micros(derived_stream);
    let is_cron_frequency =
        trigger_condition.frequency_type == config::meta::alerts::FrequencyType::Cron;
    let period_num_microseconds = Duration::try_minutes(trigger_condition.period)
        .unwrap()
        .num_microseconds()
        .unwrap();
    // For cron frequency, only the seconds are cut: the cron crate aligns the time.
    // Derived streams don't have a timezone string yet.
    let align = |t: i64| {
        TriggerCondition::align_time(
            t,
            tz_offset,
            (!is_cron_frequency).then_some(trigger_condition.period * 60),
            trigger_condition.timezone.as_deref(),
        )
    };
    let aligned_supposed_to_be_run_at = align(supposed_to_be_run_at);

    // A window larger than the period is ingested one period at a time.
    let (start, end) = if derived_stream.start_at.is_some() && first_run {
        (derived_stream.start_at, supposed_to_be_run_at)
    } else if let Some(t0) = cursor {
        (
            Some(t0),
            if is_cron_frequency {
                // For cron frequency, don't believe the period, the period can be dynamic for cron.
                // For example, if cron expression evaluates to "run every weekend 12am", the period
                // is dynamic here.
                cron_window_end(trigger_condition, tz_offset, t0, supposed_to_be_run_at)?
            } else {
                std::cmp::min(supposed_to_be_run_at, t0 + period_num_microseconds)
            },
        )
    } else {
        (None, supposed_to_be_run_at)
    };
    let aligned_end_time = align(end);

    Ok(RunPlan {
        start,
        end: aligned_end_time,
        unaligned_end: end,
        skip: start.is_some_and(|t0| t0 >= aligned_end_time),
        catch_up: aligned_end_time < aligned_supposed_to_be_run_at,
    })
}

/// The next run of a scheduled pipeline: the next slot after `base`, plus the delay.
/// With a delay, the tolerance is drawn after the alignment, so that it is not rounded away.
fn next_derived_stream_run(
    trigger_condition: &TriggerCondition,
    tz_offset: i32,
    base: i64,
    delay_micros: i64,
) -> Result<i64, anyhow::Error> {
    if delay_micros <= 0 {
        return trigger_condition.get_next_trigger_time(false, tz_offset, false, Some(base));
    }
    let without_tolerance = TriggerCondition {
        tolerance_in_secs: None,
        ..trigger_condition.clone()
    };
    let next_slot = without_tolerance.get_next_trigger_time(false, tz_offset, false, Some(base))?;
    let tolerance = match trigger_condition.tolerance_in_secs {
        Some(tolerance) if tolerance > 0 => {
            second_micros(get_rand_num_within(0, tolerance as u64) as i64)
        }
        _ => 0,
    };
    next_slot
        .checked_add(delay_micros)
        .and_then(|t| t.checked_add(tolerance))
        .ok_or_else(|| anyhow::anyhow!("delay is out of range"))
}

/// The next run after a run whose stored run time is `next_run_at`.
fn next_run_after(
    derived_stream: &DerivedStream,
    run_end: RunEnd,
    next_run_at: i64,
) -> Result<i64, anyhow::Error> {
    let trigger_condition = &derived_stream.trigger_condition;
    let tz_offset = derived_stream.tz_offset;
    let delay = derived_stream_delay_micros(derived_stream);
    let slot = next_run_at - delay;
    match run_end {
        RunEnd::Skipped | RunEnd::MaxRetries => {
            next_derived_stream_run(trigger_condition, tz_offset, slot, delay)
        }
        RunEnd::CatchUp { end } => {
            next_derived_stream_run(trigger_condition, tz_offset, end, delay)
        }
        // A delay needs a slot on the boundary, so the run time is aligned.
        RunEnd::Normal if delay > 0 => {
            next_derived_stream_run(trigger_condition, tz_offset, slot, delay)
        }
        RunEnd::Normal => trigger_condition.get_next_trigger_time_non_aligned(
            false,
            tz_offset,
            false,
            Some(next_run_at),
        ),
    }
}

/// Writes destinations not in `written`. [weak: earlier writes stay; a window retry skips them]
async fn ingest_derived_stream_results(
    pipeline: &config::meta::pipeline::Pipeline,
    json_data_by_stream: HashMap<StreamParams, Vec<json::Value>>,
    written: &[String],
    scheduler_trace_id: &str,
) -> (Option<String>, Vec<String>) {
    let mut first_error = None;
    let mut wrote = Vec::new();
    for (dest_stream, records) in json_data_by_stream {
        let key = destination_key(&dest_stream);
        if written.contains(&key) {
            log::info!(
                "[SCHEDULER trace_id {scheduler_trace_id}] DerivedStream destination {key} already written for this window, skipped"
            );
            continue;
        }
        // need to get the metadata from the destination node with the same
        // stream_params since this is a scheduled
        // pipeline, only the destination node can be of stream node.
        let mut request_metadata =
            pipeline
                .get_metadata_by_stream_params(&dest_stream)
                .map(|meta| {
                    let mut meta = meta;
                    meta.insert("is_derived".to_string(), "true".to_string());
                    cluster_rpc::IngestRequestMetadata { data: meta }
                });
        if request_metadata.is_none() {
            let mut metadata = HashMap::new();
            metadata.insert("is_derived".to_string(), "true".to_string());
            request_metadata = Some(cluster_rpc::IngestRequestMetadata { data: metadata });
        }
        let (org_id, stream_name, stream_type): (String, String, String) = (
            dest_stream.org_id.into(),
            dest_stream.stream_name.into(),
            dest_stream.stream_type.to_string(),
        );
        let records_len = records.len();

        let req = cluster_rpc::IngestionRequest {
            org_id: org_id.clone(),
            stream_name: stream_name.clone(),
            stream_type: stream_type.clone(),
            data: Some(cluster_rpc::IngestionData::from(records)),
            ingestion_type: Some(cluster_rpc::IngestionType::Json.into()),
            metadata: request_metadata,
        };
        match ingestion_service::ingest(req).await {
            Ok(resp) if resp.status_code == 200 => {
                log::info!(
                    "[SCHEDULER trace_id {scheduler_trace_id}] DerivedStream result ingested to destination {org_id}/{stream_name}/{stream_type}, records: {records_len}"
                );
                wrote.push(key);
            }
            error => {
                let err = error.map_or_else(|e| e.to_string(), |resp| resp.message);
                log::error!(
                    "[SCHEDULER trace_id {scheduler_trace_id}] Pipeline org/name({}/{}) failed to ingest processed results to destination {}/{}/{}, caused by {}",
                    pipeline.org,
                    pipeline.name,
                    org_id,
                    stream_name,
                    stream_type,
                    err
                );
                first_error.get_or_insert(err);
            }
        };
    }
    (first_error, wrote)
}

/// The retry ledger a send at `level` honours; one filled for another route is void. [pure]
fn ledger_for_level<'a>(
    alert: &config::meta::alerts::alert::Alert,
    data: &'a ScheduledTriggerData,
    level: Option<config::meta::alerts::level::AlertLevel>,
) -> &'a [String] {
    let filled_at = data
        .notified_destinations_level
        .and_then(config::meta::alerts::level::AlertLevel::from_i32);
    if alert.destinations_for_level(filled_at) == alert.destinations_for_level(level) {
        &data.notified_destinations
    } else {
        &[]
    }
}

/// The ledger key of a scheduled pipeline's destination stream. [pure]
fn destination_key(stream: &StreamParams) -> String {
    format!("{}/{}", stream.stream_type, stream.stream_name)
}

/// The destinations already written for the window ending at `end`; none for another window. [pure]
fn written_for_window(ledger: Option<&WindowLedger>, end: i64) -> &[String] {
    match ledger {
        Some(ledger) if ledger.end == end => &ledger.destinations,
        _ => &[],
    }
}

/// The ledger a run of the window ending at `end` leaves: none once the window advances. [pure]
fn next_window_ledger(
    prior: Option<&WindowLedger>,
    end: i64,
    written: &[String],
    advanced: bool,
) -> Option<WindowLedger> {
    if advanced {
        return None;
    }
    let destinations = merge_ledger(written_for_window(prior, end), written);
    (!destinations.is_empty()).then_some(WindowLedger { end, destinations })
}

/// Compares full keys, because a parsed key holds only the first part of a name with a slash.
async fn check_trigger_key(
    trigger: &db::scheduler::Trigger,
    pipeline: config::meta::pipeline::Pipeline,
) -> Result<TriggerKeyCheck, anyhow::Error> {
    if pipeline.scheduler_module_key().as_deref() == Some(trigger.module_key.as_str()) {
        return Ok(TriggerKeyCheck::Current(pipeline));
    }
    // The cache can be old, and an unchecked row must not run: it could repeat the current row.
    let pipeline = infra::pipeline::get_by_id(&pipeline.id)
        .await
        .map_err(|e| {
            anyhow::anyhow!(
                "trigger {} differs from its cached pipeline, and the read failed: {e}",
                trigger.module_key
            )
        })?;
    crate::pipeline::db::cache_scheduled_pipeline(&pipeline).await;
    let full_key = pipeline.scheduler_module_key();
    if full_key.as_deref() == Some(trigger.module_key.as_str()) {
        return Ok(TriggerKeyCheck::Current(pipeline));
    }
    if let Some(full_key) = full_key
        && pipeline.enabled
        && !db::scheduler::exists(
            &trigger.org,
            db::scheduler::TriggerModule::DerivedStream,
            &full_key,
        )
        .await
    {
        return Ok(TriggerKeyCheck::MoveAfterRun(pipeline, full_key));
    }
    db::scheduler::delete(
        &trigger.org,
        db::scheduler::TriggerModule::DerivedStream,
        &trigger.module_key,
    )
    .await?;
    Ok(TriggerKeyCheck::Deleted)
}

async fn write_derived_stream_run_end(
    new_trigger: db::scheduler::Trigger,
    move_to: Option<String>,
    trace_id: &str,
) -> Result<(), anyhow::Error> {
    let Some(full_key) = move_to else {
        db::scheduler::update_trigger(new_trigger, true, trace_id).await?;
        return Ok(());
    };
    // The background path only queues the write, and rename_key would then still see Processing.
    db::scheduler::update_trigger(new_trigger.clone(), false, trace_id).await?;
    let moved = db::scheduler::rename_key(
        &new_trigger.org,
        new_trigger.module,
        &new_trigger.module_key,
        &full_key,
    )
    .await?;
    if !moved {
        log::warn!(
            "[SCHEDULER] trigger {} did not move to {full_key}; its next run retries",
            new_trigger.module_key
        );
    }
    Ok(())
}

pub fn get_pipeline_info_from_module_key(
    module_key: &str,
) -> Result<(String, StreamType, String, String), anyhow::Error> {
    let columns = module_key.split('/').collect::<Vec<_>>();
    if columns.len() < 4 {
        return Err(anyhow::anyhow!(
            "Invalid module_key format: {}.",
            module_key
        ));
    }
    let stream_type: StreamType = columns[0].into();
    let org_id = columns[1];
    let pipeline_name = columns[2];
    // Handles the case where the pipeline name contains a `/`
    let pipeline_id = columns[columns.len() - 1];
    Ok((
        org_id.to_string(),
        stream_type,
        pipeline_name.to_string(),
        pipeline_id.to_string(),
    ))
}

async fn handle_backfill_triggers(
    trace_id: &str,
    trigger: db::scheduler::Trigger,
) -> Result<(), anyhow::Error> {
    use config::meta::triggers::{DeletionStatus, ScheduledTriggerData};

    let max_retries = get_scheduler_max_retries();
    let job_id = trigger.module_key.clone();
    let org_id = trigger.org.clone();
    let query_trace_id = ider::generate_trace_id();
    let scheduler_trace_id = format!("{trace_id}/{query_trace_id}");
    log::debug!(
        "[SCHEDULER trace_id {scheduler_trace_id}] Processing backfill trigger: {}",
        job_id
    );

    let now = Utc::now().timestamp_micros();
    let trigger_start_time = trigger.start_time.unwrap_or(now);
    let _source_node = LOCAL_NODE.name.clone();

    // 1. Fetch static config from backfill_jobs table
    let config = match infra::table::backfill_jobs::get(&trigger.org, &job_id).await {
        Ok(config) => config,
        Err(e) => {
            log::error!(
                "[SCHEDULER trace_id {trace_id}] [org_id: {org_id}] [job_id: {}] Failed to fetch backfill job config: {e}",
                job_id
            );
            // Delete the trigger if config is not found
            let _ = db::scheduler::delete(
                &trigger.org,
                db::scheduler::TriggerModule::Backfill,
                &job_id,
            )
            .await;
            publish_triggers_usage(TriggerData {
                _timestamp: now,
                org: trigger.org.clone(),
                module: TriggerDataType::Backfill,
                key: job_id.clone(),
                status: RunOutcome::Error,
                scheduler_trace_id: Some(scheduler_trace_id.clone()),
                error: Some(format!(
                    "Failed to fetch backfill job config: {e}. Deleting trigger job."
                )),
                time_in_queue_ms: Some(
                    Duration::microseconds(now - trigger_start_time).num_milliseconds(),
                ),
                source_node: Some(LOCAL_NODE.name.clone()),
                retries: trigger.retries,
                is_realtime: false,
                is_silenced: false,
                start_time: now,
                end_time: now,
                next_run_at: now,
                ..Default::default()
            });
            return Err(anyhow::anyhow!(
                "Failed to fetch backfill job config: {}",
                e
            ));
        }
    };

    // 1a. Check if the job is enabled
    if !config.enabled {
        log::debug!(
            "[SCHEDULER trace_id {trace_id}] [job_id: {}] Backfill job is disabled, marking as completed",
            job_id
        );
        // Mark trigger as Completed when disabled
        let _ = db::scheduler::update_trigger(
            db::scheduler::Trigger {
                status: db::scheduler::TriggerStatus::Completed,
                ..trigger
            },
            true,
            trace_id,
        )
        .await;
        return Ok(());
    }

    // 2. Parse backfill job dynamic state from trigger.data
    let trigger_data = match ScheduledTriggerData::from_json_string(&trigger.data) {
        Ok(data) => data,
        Err(e) => {
            log::error!(
                "[SCHEDULER trace_id {trace_id}] [org_id: {org_id}] [job_id: {}] Failed to parse backfill trigger data: {e}",
                job_id
            );
            let new_retries = trigger.retries + 1;
            if new_retries >= max_retries {
                let next_run_at = now + Duration::minutes(5).num_microseconds().unwrap();
                let _ = db::scheduler::update_trigger(
                    db::scheduler::Trigger {
                        next_run_at,
                        retries: new_retries,
                        status: db::scheduler::TriggerStatus::Waiting,
                        ..trigger.clone()
                    },
                    true,
                    trace_id,
                )
                .await;
            } else {
                let _ = db::scheduler::update_status(
                    &trigger.org,
                    db::scheduler::TriggerModule::Backfill,
                    &job_id,
                    db::scheduler::TriggerStatus::Waiting,
                    new_retries,
                    None,
                    true,
                    trace_id,
                )
                .await;
            }
            publish_triggers_usage(TriggerData {
                _timestamp: now,
                org: trigger.org.clone(),
                module: TriggerDataType::Backfill,
                key: job_id.clone(),
                status: RunOutcome::Error,
                scheduler_trace_id: Some(scheduler_trace_id.clone()),
                error: Some(format!("Failed to parse backfill trigger data: {e}")),
                time_in_queue_ms: Some(
                    Duration::microseconds(now - trigger_start_time).num_milliseconds(),
                ),
                source_node: Some(LOCAL_NODE.name.clone()),
                retries: new_retries,
                is_realtime: false,
                is_silenced: false,
                start_time: now,
                end_time: now,
                next_run_at: now,
                ..Default::default()
            });
            return Err(anyhow::anyhow!("Failed to parse trigger data: {}", e));
        }
    };

    let mut backfill_job = match trigger_data.backfill_job {
        Some(job) => job,
        None => {
            log::error!(
                "[SCHEDULER trace_id {trace_id}] [org_id: {org_id}] [job_id: {}] Missing backfill job data in trigger",
                job_id
            );
            let new_retries = trigger.retries + 1;
            if new_retries >= max_retries {
                let next_run_at = now + Duration::minutes(5).num_microseconds().unwrap();
                let _ = db::scheduler::update_trigger(
                    db::scheduler::Trigger {
                        next_run_at,
                        retries: new_retries,
                        status: db::scheduler::TriggerStatus::Waiting,
                        ..trigger.clone()
                    },
                    true,
                    trace_id,
                )
                .await;
            } else {
                let _ = db::scheduler::update_status(
                    &trigger.org,
                    db::scheduler::TriggerModule::Backfill,
                    &job_id,
                    db::scheduler::TriggerStatus::Waiting,
                    new_retries,
                    None,
                    true,
                    trace_id,
                )
                .await;
            }
            publish_triggers_usage(TriggerData {
                _timestamp: now,
                org: trigger.org.clone(),
                module: TriggerDataType::Backfill,
                key: job_id.clone(),
                status: RunOutcome::Error,
                scheduler_trace_id: Some(scheduler_trace_id.clone()),
                error: Some("Missing backfill job data in trigger".to_string()),
                time_in_queue_ms: Some(
                    Duration::microseconds(now - trigger_start_time).num_milliseconds(),
                ),
                source_node: Some(LOCAL_NODE.name.clone()),
                retries: new_retries,
                is_realtime: false,
                is_silenced: false,
                start_time: now,
                end_time: now,
                next_run_at: now,
                ..Default::default()
            });
            return Err(anyhow::anyhow!("Missing backfill job data"));
        }
    };

    // 3. Fetch the source pipeline configuration
    let pipeline = match crate::pipeline::db::get_by_id(&config.pipeline_id).await {
        Ok(pipeline) => pipeline,
        Err(e) => {
            log::error!(
                "[SCHEDULER trace_id {trace_id}] [org_id: {org_id}] [job_id: {}] Failed to fetch pipeline {}: {e}",
                job_id,
                config.pipeline_id
            );
            if trigger.retries + 1 >= max_retries {
                // Delete the trigger after max retries
                let _ = db::scheduler::delete(
                    &trigger.org,
                    db::scheduler::TriggerModule::Backfill,
                    &job_id,
                )
                .await;
                publish_triggers_usage(TriggerData {
                    _timestamp: now,
                    org: trigger.org.clone(),
                    module: TriggerDataType::Backfill,
                    key: job_id.clone(),
                    status: RunOutcome::Error,
                    scheduler_trace_id: Some(scheduler_trace_id.clone()),
                    error: Some(format!(
                        "Failed to fetch pipeline after max retries: {e}. Deleting trigger job."
                    )),
                    time_in_queue_ms: Some(
                        Duration::microseconds(now - trigger_start_time).num_milliseconds(),
                    ),
                    source_node: Some(LOCAL_NODE.name.clone()),
                    retries: trigger.retries + 1,
                    is_realtime: false,
                    is_silenced: false,
                    start_time: now,
                    end_time: now,
                    next_run_at: now,
                    ..Default::default()
                });
            } else {
                let _ = db::scheduler::update_status(
                    &trigger.org,
                    db::scheduler::TriggerModule::Backfill,
                    &job_id,
                    db::scheduler::TriggerStatus::Waiting,
                    trigger.retries + 1,
                    None,
                    true,
                    trace_id,
                )
                .await;
                publish_triggers_usage(TriggerData {
                    _timestamp: now,
                    org: trigger.org.clone(),
                    module: TriggerDataType::Backfill,
                    key: job_id.clone(),
                    status: RunOutcome::Error,
                    scheduler_trace_id: Some(scheduler_trace_id.clone()),
                    error: Some(format!("Failed to fetch pipeline: {e}. Retrying.")),
                    time_in_queue_ms: Some(
                        Duration::microseconds(now - trigger_start_time).num_milliseconds(),
                    ),
                    source_node: Some(LOCAL_NODE.name.clone()),
                    retries: trigger.retries + 1,
                    is_realtime: false,
                    is_silenced: false,
                    start_time: now,
                    end_time: now,
                    next_run_at: now,
                    ..Default::default()
                });
            }
            return Err(anyhow::anyhow!("Failed to fetch pipeline: {}", e));
        }
    };

    // 4. Extract DerivedStream configuration
    let derived_stream = match org_bound_derived_stream(&pipeline) {
        Ok(ds) => ds,
        Err(reason) => {
            log::error!(
                "[SCHEDULER trace_id {trace_id}] [org_id: {org_id}] [job_id: {}] Pipeline {}: {reason}",
                job_id,
                config.pipeline_id
            );
            // Delete the trigger as this is a configuration error
            let _ = db::scheduler::delete(
                &trigger.org,
                db::scheduler::TriggerModule::Backfill,
                &job_id,
            )
            .await;
            publish_triggers_usage(TriggerData {
                _timestamp: now,
                org: trigger.org.clone(),
                module: TriggerDataType::Backfill,
                key: job_id.clone(),
                status: RunOutcome::Error,
                scheduler_trace_id: Some(scheduler_trace_id.clone()),
                error: Some(format!("{reason}. Deleting trigger job.")),
                time_in_queue_ms: Some(
                    Duration::microseconds(now - trigger_start_time).num_milliseconds(),
                ),
                source_node: Some(LOCAL_NODE.name.clone()),
                retries: trigger.retries,
                is_realtime: false,
                is_silenced: false,
                start_time: now,
                end_time: now,
                next_run_at: now,
                ..Default::default()
            });
            return Err(anyhow::anyhow!(reason));
        }
    };

    // Get destination streams from pipeline nodes
    let destination_streams = match get_destination_stream_from_pipeline(&pipeline) {
        Ok(streams) => streams,
        Err(e) => {
            log::error!(
                "[SCHEDULER trace_id {trace_id}] [org_id: {org_id}] [job_id: {}] Failed to get destination streams: {e}",
                job_id
            );
            let _ = db::scheduler::delete(
                &trigger.org,
                db::scheduler::TriggerModule::Backfill,
                &job_id,
            )
            .await;
            publish_triggers_usage(TriggerData {
                _timestamp: now,
                org: trigger.org.clone(),
                module: TriggerDataType::Backfill,
                key: job_id.clone(),
                status: RunOutcome::Error,
                scheduler_trace_id: Some(scheduler_trace_id.clone()),
                error: Some(format!(
                    "Failed to get destination streams: {e}. Deleting trigger job."
                )),
                time_in_queue_ms: Some(
                    Duration::microseconds(now - trigger_start_time).num_milliseconds(),
                ),
                source_node: Some(LOCAL_NODE.name.clone()),
                retries: trigger.retries,
                is_realtime: false,
                is_silenced: false,
                start_time: now,
                end_time: now,
                next_run_at: now,
                ..Default::default()
            });
            return Err(e);
        }
    };

    // 5. Handle deletion phase if required.
    //
    // Pre-deletion only applies to local destination streams; there is nothing to delete in a
    // remote destination. Creation-time validation already rejects delete_before_backfill for
    // remote pipelines, so an empty local-stream list here means the pipeline was edited to a
    // remote-only destination after this backfill job was created. Skip deletion in that case and
    // proceed straight to backfilling the remote destination.
    let deletion_requested = config.delete_before_backfill && !destination_streams.is_empty();
    if config.delete_before_backfill && destination_streams.is_empty() {
        log::warn!(
            "[BACKFILL trace_id {trace_id}] [org_id: {org_id}] [job_id: {}] delete_before_backfill is enabled but the pipeline has no local destination streams (remote-only); skipping deletion — data in remote destinations cannot be pre-deleted.",
            job_id
        );
    }
    if deletion_requested {
        match &backfill_job.deletion_status {
            DeletionStatus::NotRequired => {
                // Not required, proceed to backfill
            }
            DeletionStatus::Pending => {
                // Initiate deletion for all destination streams
                log::info!(
                    "[BACKFILL trace_id {trace_id}] [job_id: {}] Starting deletion for {} destination stream(s), time range {}-{}",
                    job_id,
                    destination_streams.len(),
                    config.start_time,
                    config.end_time
                );

                // Initiate deletion for all streams
                let mut deletion_job_ids = Vec::new();
                // every range is validated before any deletion is queued: a queued one stays
                let (start, end) = (config.start_time, config.end_time);
                let ranges =
                    validated_deletion_ranges(&org_id, &destination_streams, start, end).await;
                let mut error_msg = ranges.as_ref().err().cloned().unwrap_or_default();
                let mut failed = ranges.is_err();

                let validated = destination_streams.iter().zip(ranges.unwrap_or_default());
                for (idx, (stream, range)) in validated.enumerate() {
                    log::debug!(
                        "[BACKFILL trace_id {trace_id}] [job_id: {}] Initiating deletion for stream {}/{} ({}/{})",
                        job_id,
                        stream.stream_type,
                        stream.stream_name,
                        idx + 1,
                        destination_streams.len()
                    );

                    match initiate_stream_deletion(&trigger.org, stream, &range).await {
                        Ok(deletion_job_id) => {
                            deletion_job_ids.push(deletion_job_id.clone());
                            log::debug!(
                                "[BACKFILL trace_id {trace_id}] [job_id: {}] Deletion job {} created for stream {}/{}",
                                job_id,
                                deletion_job_id,
                                stream.stream_type,
                                stream.stream_name
                            );
                        }
                        Err(e) => {
                            error_msg = format!(
                                "Failed to initiate deletion for stream {}/{}: {}",
                                stream.stream_type, stream.stream_name, e
                            );
                            log::error!(
                                "[BACKFILL trace_id {trace_id}] [org_id: {org_id}] [job_id: {}] {}",
                                job_id,
                                error_msg
                            );
                            failed = true;
                            break;
                        }
                    }
                }

                if failed {
                    backfill_job.error = Some(error_msg.clone());
                    let updated_trigger_data = ScheduledTriggerData {
                        backfill_job: Some(backfill_job),
                        ..trigger_data
                    };
                    db::scheduler::update_trigger(
                        db::scheduler::Trigger {
                            status: db::scheduler::TriggerStatus::Completed,
                            data: updated_trigger_data.to_json_string(),
                            ..trigger
                        },
                        true,
                        trace_id,
                    )
                    .await?;
                    return Err(anyhow::anyhow!("{}", error_msg));
                }

                // All deletions initiated successfully
                backfill_job.deletion_status = DeletionStatus::InProgress;
                backfill_job.deletion_job_ids = deletion_job_ids.clone();
                backfill_job.error = None; // Clear any previous errors

                let updated_trigger_data = ScheduledTriggerData {
                    backfill_job: Some(backfill_job.clone()),
                    ..trigger_data
                };

                // Use delay_between_chunks_secs for checking deletion status
                let delay = config.delay_between_chunks_secs.unwrap_or(30);
                let next_run_at = now + (delay * 1_000_000);

                db::scheduler::update_trigger(
                    db::scheduler::Trigger {
                        next_run_at,
                        status: db::scheduler::TriggerStatus::Waiting,
                        data: updated_trigger_data.to_json_string(),
                        ..trigger
                    },
                    true,
                    trace_id,
                )
                .await?;

                log::info!(
                    "[BACKFILL trace_id {trace_id}] [job_id: {}] {} deletion job(s) initiated, will check status in {}s",
                    job_id,
                    deletion_job_ids.len(),
                    delay
                );
                return Ok(());
            }
            DeletionStatus::InProgress => {
                // Check if all deletion jobs are complete
                if !backfill_job.deletion_job_ids.is_empty() {
                    let mut all_completed = true;
                    let mut completed_count = 0;

                    for deletion_job_id in &backfill_job.deletion_job_ids {
                        match check_deletion_status(deletion_job_id).await {
                            Ok(status) if status == "completed" => {
                                completed_count += 1;
                            }
                            Ok(status) => {
                                log::debug!(
                                    "[BACKFILL trace_id {trace_id}] [job_id: {}] Deletion job {} status: {}",
                                    job_id,
                                    deletion_job_id,
                                    status
                                );
                                all_completed = false;
                            }
                            Err(e) => {
                                log::warn!(
                                    "[BACKFILL trace_id {trace_id}] [org_id: {org_id}] [job_id: {}] Failed to check deletion job {} status: {}",
                                    job_id,
                                    deletion_job_id,
                                    e
                                );
                                all_completed = false;
                            }
                        }
                    }

                    if all_completed {
                        log::info!(
                            "[BACKFILL trace_id {trace_id}] [job_id: {}] All {} deletion job(s) completed, starting backfill",
                            job_id,
                            backfill_job.deletion_job_ids.len()
                        );
                        backfill_job.deletion_status = DeletionStatus::Completed;
                        backfill_job.error = None; // Clear any previous errors
                    // Continue to backfill phase below
                    } else {
                        // Still in progress, reschedule to check again
                        // Use delay_between_chunks_secs for checking deletion status
                        let delay = config.delay_between_chunks_secs.unwrap_or(30);
                        let next_run_at = now + (delay * 1_000_000);

                        db::scheduler::update_trigger(
                            db::scheduler::Trigger {
                                next_run_at,
                                status: db::scheduler::TriggerStatus::Waiting,
                                ..trigger
                            },
                            true,
                            trace_id,
                        )
                        .await?;

                        log::debug!(
                            "[BACKFILL trace_id {trace_id}] [job_id: {}] Deletion in progress ({}/{} completed), checking again in {}s",
                            job_id,
                            completed_count,
                            backfill_job.deletion_job_ids.len(),
                            delay
                        );
                        return Ok(());
                    }
                }
            }
            DeletionStatus::Completed => {
                // Deletion already complete, proceed to backfill
            }
        }
    }

    // 6. Calculate current chunk to process
    let chunk_period = config
        .chunk_period_minutes
        .unwrap_or(derived_stream.trigger_condition.period);
    let chunk_end = std::cmp::min(
        backfill_job.current_position + (chunk_period * 60 * 1_000_000),
        config.end_time,
    );

    // Store the exact query time range that will be used
    let query_start_time = backfill_job.current_position;
    let query_end_time = chunk_end;

    log::debug!(
        "[BACKFILL trace_id {trace_id}] [job_id: {}] Processing chunk: {}-{}",
        job_id,
        query_start_time,
        query_end_time
    );

    // 7. Execute the pipeline for this chunk
    let results = match derived_stream
        .evaluate(
            (Some(query_start_time), query_end_time),
            &job_id,
            Some(trace_id.to_string()),
        )
        .await
    {
        Ok(results) => results,
        Err(e) => {
            log::error!(
                "[BACKFILL trace_id {trace_id}] [org_id: {org_id}] [job_id: {}] Failed to evaluate pipeline: {e}",
                job_id
            );

            let error_msg = e.to_string();
            // Increment retries
            let new_retries = trigger.retries + 1;

            // Clone org before moving trigger
            let org = trigger.org.clone();

            let next_run_at;
            if new_retries >= max_retries {
                // Max retries reached, report error and reset retries for next scheduled run
                log::warn!(
                    "[BACKFILL trace_id {trace_id}] [org_id: {org_id}] [job_id: {}] Backfill job for pipeline {} has reached maximum retries.",
                    job_id,
                    config.pipeline_id
                );

                // Calculate next run time with delay
                let delay = config.delay_between_chunks_secs.unwrap_or(0);
                next_run_at = now + (delay * 1_000_000);

                // Update trigger with reset retries and scheduled next run
                db::scheduler::update_trigger(
                    db::scheduler::Trigger {
                        retries: 0, // Reset retries for next attempt
                        next_run_at,
                        status: db::scheduler::TriggerStatus::Waiting,
                        ..trigger
                    },
                    true,
                    trace_id,
                )
                .await?;
            } else {
                // Increment retries but don't update next_run_at - let scheduler pick it up
                // immediately
                next_run_at = now; // Will retry immediately

                db::scheduler::update_trigger(
                    db::scheduler::Trigger {
                        retries: new_retries,
                        status: db::scheduler::TriggerStatus::Waiting,
                        ..trigger
                    },
                    true,
                    trace_id,
                )
                .await?;
            }

            // Publish trigger usage for failed evaluation
            let trigger_data_stream = TriggerData {
                _timestamp: now,
                org,
                module: TriggerDataType::Backfill,
                key: job_id.clone(),
                next_run_at,
                is_realtime: false,
                is_silenced: false,
                status: RunOutcome::Error,
                start_time: query_start_time,
                end_time: query_end_time,
                retries: new_retries,
                error: Some(format!("Failed to evaluate pipeline: {}", error_msg)),
                success_response: None,
                evaluation_took_in_secs: Some(((now - trigger_start_time) / 1_000_000) as f64),
                source_node: Some(LOCAL_NODE.name.clone()),
                scheduler_trace_id: Some(scheduler_trace_id.clone()),
                time_in_queue_ms: Some(
                    Duration::microseconds(now - trigger_start_time).num_milliseconds(),
                ),
                ..Default::default()
            };
            publish_triggers_usage(trigger_data_stream);

            return Err(anyhow::anyhow!(
                "Failed to evaluate pipeline: {}",
                error_msg
            ));
        }
    };

    // 8. Process results through pipeline
    let executable_pipeline = match ExecutablePipeline::new(&pipeline).await {
        Ok(ep) => ep,
        Err(e) => {
            log::error!(
                "[BACKFILL trace_id {trace_id}] [org_id: {org_id}] [job_id: {}] Failed to create executable pipeline: {e}",
                job_id
            );

            let error_msg = e.to_string();
            // Increment retries
            let new_retries = trigger.retries + 1;

            // Clone org before moving trigger
            let org = trigger.org.clone();

            let next_run_at;
            if new_retries >= max_retries {
                // Max retries reached, report error and reset retries for next scheduled run
                log::warn!(
                    "[BACKFILL trace_id {trace_id}] [org_id: {org_id}] [job_id: {}] Backfill job for pipeline {} has reached maximum retries on pipeline creation.",
                    job_id,
                    config.pipeline_id
                );

                // Calculate next run time with delay
                let delay = config.delay_between_chunks_secs.unwrap_or(0);
                next_run_at = now + (delay * 1_000_000);

                // Update trigger with reset retries and scheduled next run
                db::scheduler::update_trigger(
                    db::scheduler::Trigger {
                        retries: 0, // Reset retries for next attempt
                        next_run_at,
                        status: db::scheduler::TriggerStatus::Waiting,
                        ..trigger
                    },
                    true,
                    trace_id,
                )
                .await?;
            } else {
                // Increment retries but don't update next_run_at - let scheduler pick it up
                // immediately
                next_run_at = now; // Will retry immediately

                db::scheduler::update_trigger(
                    db::scheduler::Trigger {
                        retries: new_retries,
                        status: db::scheduler::TriggerStatus::Waiting,
                        ..trigger
                    },
                    true,
                    trace_id,
                )
                .await?;
            }

            // Publish trigger usage for failed pipeline creation
            let trigger_data_stream = TriggerData {
                _timestamp: now,
                org,
                module: TriggerDataType::Backfill,
                key: job_id.clone(),
                next_run_at,
                is_realtime: false,
                is_silenced: false,
                status: RunOutcome::Error,
                start_time: query_start_time,
                end_time: query_end_time,
                retries: new_retries,
                error: Some(format!(
                    "Failed to create executable pipeline: {}",
                    error_msg
                )),
                success_response: None,
                evaluation_took_in_secs: Some(((now - trigger_start_time) / 1_000_000) as f64),
                source_node: Some(LOCAL_NODE.name.clone()),
                scheduler_trace_id: Some(scheduler_trace_id.clone()),
                time_in_queue_ms: Some(
                    Duration::microseconds(now - trigger_start_time).num_milliseconds(),
                ),
                ..Default::default()
            };
            publish_triggers_usage(trigger_data_stream);

            return Err(anyhow::anyhow!(
                "Failed to create executable pipeline: {}",
                error_msg
            ));
        }
    };

    // Track whether data was found and ingested successfully
    let has_data = results.data.as_ref().is_some_and(|d| !d.is_empty());
    let mut ingestion_error: Option<String> = None;

    if let Some(data) = results.data {
        let records: Vec<json::Value> = data.into_iter().map(json::Value::Object).collect();
        match executable_pipeline
            .process_batch(&trigger.org, records, None)
            .await
        {
            Err(e) => {
                log::error!(
                    "[BACKFILL trace_id {trace_id}] [org_id: {org_id}] [job_id: {}] Failed to process batch: {e}",
                    job_id
                );

                let error_msg = e.to_string();
                // Store the ingestion error
                // ingestion_error = Some(error_msg.clone());

                // Increment retries
                let new_retries = trigger.retries + 1;

                // Clone org before moving trigger
                let org = trigger.org.clone();

                let next_run_at;
                if new_retries >= max_retries {
                    // Max retries reached, report error and reset retries for next scheduled run
                    log::warn!(
                        "[BACKFILL trace_id {trace_id}] [org_id: {org_id}] [job_id: {}] Backfill job for pipeline {} has reached maximum retries on batch processing.",
                        job_id,
                        config.pipeline_id
                    );

                    // Calculate next run time with delay
                    let delay = config.delay_between_chunks_secs.unwrap_or(0);
                    next_run_at = now + (delay * 1_000_000);

                    // Update trigger with reset retries and scheduled next run
                    db::scheduler::update_trigger(
                        db::scheduler::Trigger {
                            retries: 0, // Reset retries for next attempt
                            next_run_at,
                            status: db::scheduler::TriggerStatus::Waiting,
                            ..trigger
                        },
                        true,
                        trace_id,
                    )
                    .await?;
                } else {
                    // Increment retries but don't update next_run_at - let scheduler pick it up
                    // immediately
                    next_run_at = now; // Will retry immediately

                    db::scheduler::update_trigger(
                        db::scheduler::Trigger {
                            retries: new_retries,
                            status: db::scheduler::TriggerStatus::Waiting,
                            ..trigger
                        },
                        true,
                        trace_id,
                    )
                    .await?;
                }

                // Publish trigger usage for failed batch processing
                let trigger_data_stream = TriggerData {
                    _timestamp: now,
                    org,
                    module: TriggerDataType::Backfill,
                    key: job_id.clone(),
                    next_run_at,
                    is_realtime: false,
                    is_silenced: false,
                    status: RunOutcome::Error,
                    start_time: query_start_time,
                    end_time: query_end_time,
                    retries: new_retries,
                    error: Some(format!("Failed to process batch: {}", error_msg)),
                    success_response: None,
                    evaluation_took_in_secs: Some(((now - trigger_start_time) / 1_000_000) as f64),
                    source_node: Some(LOCAL_NODE.name.clone()),
                    scheduler_trace_id: Some(scheduler_trace_id.clone()),
                    time_in_queue_ms: Some(
                        Duration::microseconds(now - trigger_start_time).num_milliseconds(),
                    ),
                    ..Default::default()
                };
                publish_triggers_usage(trigger_data_stream);

                return Err(anyhow::anyhow!("Failed to process batch: {}", error_msg));
            }
            Ok(pl_results) => {
                // Collect results by stream for ingestion
                use std::collections::HashMap;
                let mut json_data_by_stream: HashMap<StreamParams, Vec<json::Value>> =
                    HashMap::new();

                for (stream_params, stream_pl_results) in pl_results {
                    if matches!(
                        stream_params.stream_type,
                        StreamType::Logs
                            | StreamType::EnrichmentTables
                            | StreamType::Metrics
                            | StreamType::Traces
                    ) {
                        let (_, results): (Vec<_>, Vec<_>) = stream_pl_results.into_iter().unzip();
                        json_data_by_stream
                            .entry(stream_params.clone())
                            .or_default()
                            .extend(results);
                    }
                }

                // Ingest results into destination streams
                for (dest_stream, records) in json_data_by_stream {
                    let mut request_metadata = pipeline
                        .get_metadata_by_stream_params(&dest_stream)
                        .map(|meta| {
                            let mut meta = meta;
                            meta.insert("is_backfill".to_string(), "true".to_string());
                            cluster_rpc::IngestRequestMetadata { data: meta }
                        });
                    if request_metadata.is_none() {
                        let mut metadata = HashMap::new();
                        metadata.insert("is_backfill".to_string(), "true".to_string());
                        request_metadata =
                            Some(cluster_rpc::IngestRequestMetadata { data: metadata });
                    }

                    let (org_id, stream_name, stream_type): (String, String, String) = (
                        dest_stream.org_id.into(),
                        dest_stream.stream_name.into(),
                        dest_stream.stream_type.to_string(),
                    );
                    let records_len = records.len();

                    let req = cluster_rpc::IngestionRequest {
                        org_id: org_id.clone(),
                        stream_name: stream_name.clone(),
                        stream_type: stream_type.clone(),
                        data: Some(cluster_rpc::IngestionData::from(records)),
                        ingestion_type: Some(cluster_rpc::IngestionType::Json.into()),
                        metadata: request_metadata,
                    };

                    match ingestion_service::ingest(req).await {
                        Ok(resp) if resp.status_code == 200 => {
                            log::info!(
                                "[BACKFILL trace_id {trace_id}] [job_id: {}] Backfill data ingested to destination {org_id}/{stream_name}/{stream_type}, records: {records_len}",
                                job_id
                            );
                        }
                        error => {
                            let err = error.map_or_else(|e| e.to_string(), |resp| resp.message);
                            log::error!(
                                "[BACKFILL trace_id {trace_id}] [job_id: {}] Failed to ingest backfill data to destination {org_id}/{stream_name}/{stream_type}: {err}",
                                job_id
                            );
                            ingestion_error = Some(format!(
                                "Failed to ingest to {org_id}/{stream_name}/{stream_type}: {err}"
                            ));
                            break;
                        }
                    }
                }
            }
        }
    }

    // Check if there was an ingestion error and handle retries
    if let Some(error_msg) = &ingestion_error {
        // Increment retries
        let new_retries = trigger.retries + 1;

        // Clone org before moving trigger
        let org = trigger.org.clone();

        let next_run_at;
        if new_retries >= max_retries {
            // Max retries reached, report error and reset retries for next scheduled run
            log::warn!(
                "[BACKFILL trace_id {trace_id}] [org_id: {org_id}] [job_id: {}] Backfill job for pipeline {} has reached maximum retries on ingestion.",
                job_id,
                config.pipeline_id
            );

            // Calculate next run time with delay
            let delay = config.delay_between_chunks_secs.unwrap_or(0);
            next_run_at = now + (delay * 1_000_000);

            // Update trigger with reset retries and scheduled next run
            db::scheduler::update_trigger(
                db::scheduler::Trigger {
                    retries: 0, // Reset retries for next attempt
                    next_run_at,
                    status: db::scheduler::TriggerStatus::Waiting,
                    ..trigger
                },
                true,
                trace_id,
            )
            .await?;
        } else {
            // Increment retries but don't update next_run_at - let scheduler pick it up
            // immediately
            next_run_at = now; // Will retry immediately

            db::scheduler::update_trigger(
                db::scheduler::Trigger {
                    retries: new_retries,
                    next_run_at,
                    status: db::scheduler::TriggerStatus::Waiting,
                    ..trigger
                },
                true,
                trace_id,
            )
            .await?;
        }

        // Publish trigger usage for failed ingestion
        let trigger_data_stream = TriggerData {
            _timestamp: now,
            org,
            module: TriggerDataType::Backfill,
            key: job_id.clone(),
            next_run_at,
            is_realtime: false,
            is_silenced: false,
            status: RunOutcome::Error,
            start_time: query_start_time,
            end_time: query_end_time,
            retries: new_retries,
            error: Some(format!("Failed to ingest data: {}", error_msg)),
            success_response: None,
            evaluation_took_in_secs: Some(((now - trigger_start_time) / 1_000_000) as f64),
            source_node: Some(LOCAL_NODE.name.clone()),
            scheduler_trace_id: Some(scheduler_trace_id.clone()),
            time_in_queue_ms: Some(
                Duration::microseconds(now - trigger_start_time).num_milliseconds(),
            ),
            ..Default::default()
        };
        publish_triggers_usage(trigger_data_stream);

        return Err(anyhow::anyhow!("Failed to ingest data: {}", error_msg));
    }

    // 9. Update progress or complete
    if chunk_end >= config.end_time {
        // Backfill complete - set current_position to end_time and mark trigger as completed
        backfill_job.current_position = config.end_time;
        backfill_job.error = None; // Clear any previous errors on successful completion

        let updated_trigger_data = ScheduledTriggerData {
            backfill_job: Some(backfill_job.clone()),
            ..trigger_data
        };

        log::info!(
            "[BACKFILL trace_id {scheduler_trace_id}] [job_id: {}] Backfill job completed for pipeline {}",
            job_id,
            config.pipeline_id
        );

        // Clone org before moving trigger
        let org = trigger.org.clone();

        // Update trigger to completed status
        db::scheduler::update_trigger(
            db::scheduler::Trigger {
                status: db::scheduler::TriggerStatus::Completed,
                data: serde_json::to_string(&updated_trigger_data)?,
                ..trigger
            },
            true,
            trace_id,
        )
        .await?;

        // Disable the job since it's completed
        let _ = db::backfill::update_enabled(&org, &job_id, false).await;

        // Determine trigger status based on data availability and ingestion success
        let trigger_status = if ingestion_error.is_some() {
            RunOutcome::Error
        } else if has_data {
            RunOutcome::Succeeded
        } else {
            RunOutcome::Normal
        };

        // Publish trigger usage for completion (last chunk)
        let trigger_data_stream = TriggerData {
            _timestamp: now,
            org: org.clone(),
            module: TriggerDataType::Backfill,
            key: job_id.clone(),
            next_run_at: 0, // No next run since completed
            is_realtime: false,
            is_silenced: false,
            status: trigger_status,
            start_time: query_start_time,
            end_time: query_end_time,
            retries: 0,
            error: ingestion_error.clone(),
            success_response: if ingestion_error.is_none() {
                Some(format!(
                    "Backfill job completed successfully for pipeline {}",
                    config.pipeline_id
                ))
            } else {
                None
            },
            is_partial: None,
            delay_in_secs: None,
            evaluation_took_in_secs: Some(((now - trigger_start_time) / 1_000_000) as f64),
            source_node: Some(LOCAL_NODE.name.clone()),
            query_took: None,
            scheduler_trace_id: Some(scheduler_trace_id.clone()),
            time_in_queue_ms: Some(
                Duration::microseconds(now - trigger_start_time).num_milliseconds(),
            ),
            ..Default::default()
        };
        publish_triggers_usage(trigger_data_stream);
    } else {
        // Update progress and schedule next chunk
        backfill_job.current_position = chunk_end;
        backfill_job.error = None; // Clear any previous errors on successful chunk processing

        let delay = config.delay_between_chunks_secs.unwrap_or(0);
        let next_run_at = now + (delay * 1_000_000);

        let updated_trigger_data = ScheduledTriggerData {
            backfill_job: Some(backfill_job.clone()),
            ..trigger_data
        };

        // Clone org before moving trigger
        let org = trigger.org.clone();

        db::scheduler::update_trigger(
            db::scheduler::Trigger {
                next_run_at,
                status: db::scheduler::TriggerStatus::Waiting,
                data: updated_trigger_data.to_json_string(),
                retries: 0, // Reset retries on successful chunk
                ..trigger
            },
            true,
            trace_id,
        )
        .await?;

        let progress = ((chunk_end - config.start_time) as f64
            / (config.end_time - config.start_time) as f64
            * 100.0) as u8;
        log::debug!(
            "[BACKFILL trace_id {trace_id}] [job_id: {}] Progress: {}%, next chunk in {}s",
            job_id,
            progress,
            delay
        );

        // Determine trigger status based on data availability and ingestion success
        let trigger_status = if ingestion_error.is_some() {
            RunOutcome::Error
        } else if has_data {
            RunOutcome::Succeeded
        } else {
            RunOutcome::Normal
        };

        // Publish trigger usage for this chunk
        let trigger_data_stream = TriggerData {
            _timestamp: now,
            org: org.clone(),
            module: TriggerDataType::Backfill,
            key: job_id.clone(),
            next_run_at,
            is_realtime: false,
            is_silenced: false,
            status: trigger_status,
            start_time: query_start_time,
            end_time: query_end_time,
            retries: 0,
            error: ingestion_error.clone(),
            success_response: if ingestion_error.is_none() {
                Some(format!(
                    "Processed chunk successfully: {progress}% complete"
                ))
            } else {
                None
            },
            evaluation_took_in_secs: Some(((now - trigger_start_time) / 1_000_000) as f64),
            source_node: Some(LOCAL_NODE.name.clone()),
            scheduler_trace_id: Some(scheduler_trace_id.clone()),
            time_in_queue_ms: Some(
                Duration::microseconds(now - trigger_start_time).num_milliseconds(),
            ),
            ..Default::default()
        };
        publish_triggers_usage(trigger_data_stream);
    }

    Ok(())
}

/// The pipeline's scheduled source, refused when a node or the source names another org. [pure]
fn org_bound_derived_stream(
    pipeline: &config::meta::pipeline::Pipeline,
) -> Result<&DerivedStream, Unrunnable> {
    let PipelineSource::Scheduled(derived_stream) = &pipeline.source else {
        return Err(Unrunnable::NotScheduled);
    };
    if let Some(refusal) = pipeline.cross_org_refusal() {
        return Err(Unrunnable::CrossOrg(refusal));
    }
    Ok(derived_stream)
}

/// Helper function to get the local destination streams from a pipeline.
///
/// Returns only local `Stream` destinations. Remote (`RemoteStream`) destinations are routed to
/// the remote WAL inside `ExecutablePipeline::process_batch` and never need to be ingested here,
/// so they are intentionally excluded from the returned list. A remote-only pipeline therefore
/// returns an empty vec (not an error) — it is still a valid backfill target. An error is only
/// returned when the pipeline has no destination leaf of either kind.
fn get_destination_stream_from_pipeline(
    pipeline: &config::meta::pipeline::Pipeline,
) -> Result<Vec<StreamParams>, anyhow::Error> {
    let mut destination_streams = Vec::new();
    let mut has_remote_destination = false;

    for node in &pipeline.nodes {
        match &node.data {
            NodeData::Stream(stream_params) => {
                // Destination stream node (not the query source node)
                let node_id = node.get_node_id();
                if !matches!(node_id.as_str(), "source" | "query") {
                    destination_streams.push(stream_params.clone());
                }
            }
            NodeData::RemoteStream(_) => {
                // Remote destinations are handled inside process_batch; just note their presence
                // so a remote-only pipeline is not rejected as having "no destinations".
                has_remote_destination = true;
            }
            _ => {}
        }
    }

    if destination_streams.is_empty() && !has_remote_destination {
        Err(anyhow::anyhow!("No destination streams found in pipeline"))
    } else {
        Ok(destination_streams)
    }
}

/// The deletion range of every destination, or the reason the first unsafe one is refused.
async fn validated_deletion_ranges(
    org_id: &str,
    streams: &[StreamParams],
    start_time: i64,
    end_time: i64,
) -> Result<Vec<(String, String)>, String> {
    let mut ranges = Vec::with_capacity(streams.len());
    for stream in streams {
        let range = match crate::alerts::backfill::delete_covers_daily_days(
            org_id, stream, start_time, end_time,
        )
        .await
        {
            Ok(whole_days) => deletion_range(start_time, end_time, whole_days),
            Err(e) => Err(e),
        };
        ranges.push(range.map_err(|e| {
            let msg = format!(
                "Failed to initiate deletion for stream {}/{}: {e}",
                stream.stream_type, stream.stream_name
            );
            log::error!("[BACKFILL] [org_id: {org_id}] {msg}");
            msg
        })?);
    }
    Ok(ranges)
}

/// Only a logs delete outside a daily day is sent by the hour; every other one is sent by date.
fn deletion_range(
    start_time: i64,
    end_time: i64,
    whole_days: bool,
) -> Result<(String, String), anyhow::Error> {
    use chrono::TimeZone;

    let format = if whole_days {
        "%Y-%m-%d"
    } else {
        "%Y-%m-%dT%H:00:00Z"
    };
    let formatted = |micros: i64, name: &str| {
        Utc.timestamp_micros(micros)
            .single()
            .map(|ts| ts.format(format).to_string())
            .ok_or_else(|| anyhow::anyhow!("Invalid {name}"))
    };
    Ok((
        formatted(start_time, "start_time")?,
        formatted(end_time, "end_time")?,
    ))
}

/// Queues the deletion of one validated range.
async fn initiate_stream_deletion(
    org_id: &str,
    stream: &StreamParams,
    (time_range_start, time_range_end): &(String, String),
) -> Result<String, anyhow::Error> {
    // Create deletion job using existing retention service
    let (key, _created) = crate::db::compact::retention::delete_stream(
        org_id,
        stream.stream_type,
        &stream.stream_name,
        Some((time_range_start.as_str(), time_range_end.as_str())),
    )
    .await?;

    // Create a job in the compact manual jobs table
    let job = infra::table::compactor_manual_jobs::CompactorManualJob {
        id: config::ider::ksuid(),
        key: key.clone(),
        status: infra::table::compactor_manual_jobs::Status::Pending,
        created_at: Utc::now().timestamp_micros(),
        ended_at: 0,
    };

    let job_id = crate::db::compact::compactor_manual_jobs::add_job(job).await?;
    Ok(job_id)
}

/// Helper function to check deletion job status
/// We need to only check this local region status. This is because the ingestion will happen only
/// in this region, so we can start backfilling as soon as the deletion in this region is complete.
async fn check_deletion_status(job_id: &str) -> Result<String, anyhow::Error> {
    let job = crate::db::compact::compactor_manual_jobs::get_job(job_id).await?;
    let status_str = match job.status {
        infra::table::compactor_manual_jobs::Status::Pending => "pending",
        infra::table::compactor_manual_jobs::Status::Running => "running",
        infra::table::compactor_manual_jobs::Status::Completed => "completed",
    };
    Ok(status_str.to_string())
}

/// One SLI ingest pass (`alerts_2.md` §6b.4a, §6b.9).
///
/// The failure policy is the part worth reading: a failed pass writes no
/// slice, so coverage falls and the SLO eventually freezes. It does NOT write
/// zeros. Zeros would report a search outage as 100% downtime and page
/// everyone, which is the opposite of what an absence of measurement means.
async fn handle_slo_triggers(mut trigger: db::scheduler::Trigger) -> Result<(), anyhow::Error> {
    use config::utils::time::{now_micros, second_micros};

    let slo_id = trigger.module_key.clone();

    let db = get_orm_client_ro().await;
    let slo = infra::table::slos::get(db, &trigger.org, &slo_id)
        .await
        .map_err(|e| anyhow::anyhow!(e.to_string()))?;

    // Not found locally may be a super-cluster race (the trigger row arrived
    // before the SLO synced). Reschedule rather than delete — the trigger is
    // cleaned up by the delete path, not here.
    let Some(slo) = slo else {
        log::warn!(
            "[slo] definition not found locally for id={slo_id} org={} — rescheduling +60s",
            trigger.org
        );
        trigger.next_run_at = now_micros() + second_micros(60);
        trigger.status = db::scheduler::TriggerStatus::Waiting;
        db::scheduler::update_trigger(trigger, true, "").await?;
        return Ok(());
    };

    if !slo.enabled {
        trigger.next_run_at = now_micros() + second_micros(slo.definition.slice_interval_secs);
        trigger.status = db::scheduler::TriggerStatus::Waiting;
        db::scheduler::update_trigger(trigger.clone(), true, "").await?;
        publish_slo_pass(&trigger, &slo_id, RunOutcome::Skipped, None);
        return Ok(());
    }

    let now_secs = now_micros() / 1_000_000;
    let started = now_micros();
    let (outcome, error) = match crate::slo::job::run_pass(&slo, now_secs).await {
        Ok(o) => {
            log::debug!("[slo] pass for {slo_id}: {o:?}");
            (RunOutcome::Succeeded, None)
        }
        Err(e) => {
            // Deliberately not propagated: the scheduler would retry, and a
            // retry storm against a failing search helps nobody. Coverage
            // falling is the designed response.
            log::error!("[slo] pass failed for {slo_id} org={}: {e}", trigger.org);
            (RunOutcome::NotifyFailed, Some(e.to_string()))
        }
    };

    trigger.next_run_at = crate::slo::job::next_run_at(slo.definition.slice_interval_secs);
    trigger.status = db::scheduler::TriggerStatus::Waiting;
    let published = trigger.clone();
    db::scheduler::update_trigger(trigger, true, "").await?;
    publish_slo_pass_timed(&published, &slo_id, outcome, error, started);
    Ok(())
}

/// One backfill chunk. Its own module so a bulk historical scan never shares a
/// concurrency budget with latency-sensitive incremental passes (§6b.9).
async fn handle_slo_backfill_triggers(
    mut trigger: db::scheduler::Trigger,
) -> Result<(), anyhow::Error> {
    use config::utils::time::{now_micros, second_micros};

    let slo_id = trigger.module_key.clone();

    let db = get_orm_client_ro().await;
    let Some(slo) = infra::table::slos::get(db, &trigger.org, &slo_id)
        .await
        .map_err(|e| anyhow::anyhow!(e.to_string()))?
    else {
        // The SLO is gone, so its backfill has nothing to fill.
        db::scheduler::delete(
            &trigger.org,
            db::scheduler::TriggerModule::SloBackfill,
            &slo_id,
        )
        .await?;
        return Ok(());
    };

    match crate::slo::backfill::run_chunk(&slo).await {
        Ok(crate::slo::backfill::ChunkOutcome::Done) => {
            log::info!("[slo] backfill complete for {slo_id}");
            db::scheduler::delete(
                &trigger.org,
                db::scheduler::TriggerModule::SloBackfill,
                &slo_id,
            )
            .await?;
            return Ok(());
        }
        Ok(crate::slo::backfill::ChunkOutcome::Failed) => {
            log::error!(
                "[slo] backfill job of {}/{slo_id} failed {} times to finish; marked failed",
                trigger.org,
                crate::slo::backfill::MAX_FINISH_ATTEMPTS
            );
            db::scheduler::delete(
                &trigger.org,
                db::scheduler::TriggerModule::SloBackfill,
                &slo_id,
            )
            .await?;
            return Ok(());
        }
        Ok(crate::slo::backfill::ChunkOutcome::More) => {}
        // The trigger stays, so the next tick reloads the job that changed under this chunk.
        Ok(crate::slo::backfill::ChunkOutcome::Superseded) => {
            log::info!("[slo] backfill job of {slo_id} changed during the chunk; reloading");
        }
        Err(e) => {
            log::error!(
                "[slo] backfill chunk failed for {}/{slo_id}: {e}",
                trigger.org
            );
        }
    }

    // Paced: chunks are bulk scans, and running them back-to-back would use
    // the whole lane even though the lane exists to bound exactly that.
    trigger.next_run_at = now_micros() + second_micros(30);
    trigger.status = db::scheduler::TriggerStatus::Waiting;
    db::scheduler::update_trigger(trigger, true, "").await?;
    Ok(())
}

fn publish_slo_pass(
    trigger: &db::scheduler::Trigger,
    slo_id: &str,
    outcome: RunOutcome,
    error: Option<String>,
) {
    publish_slo_pass_timed(trigger, slo_id, outcome, error, now_micros());
}

fn publish_slo_pass_timed(
    trigger: &db::scheduler::Trigger,
    slo_id: &str,
    outcome: RunOutcome,
    error: Option<String>,
    started: i64,
) {
    usage_reporting::publish_triggers_usage(TriggerData {
        _timestamp: now_micros(),
        org: trigger.org.clone(),
        module: TriggerDataType::Slo,
        key: slo_id.to_string(),
        next_run_at: trigger.next_run_at,
        is_realtime: false,
        is_silenced: false,
        status: outcome,
        start_time: started,
        end_time: now_micros(),
        retries: trigger.retries,
        error,
        ..Default::default()
    });
}

#[cfg(test)]
#[path = "derived_stream_run_tests.rs"]
mod derived_stream_run_tests;

#[cfg(test)]
mod tests {
    #[cfg(feature = "enterprise")]
    use config::meta::{
        alerts::Operator,
        slo::condition::{SloAlertKind, SloCondition},
    };
    use config::meta::{
        pipeline::{
            Pipeline,
            components::{Node, PipelineSource},
        },
        stream::{RemoteStreamParams, StreamType},
    };

    use super::*;

    #[test]
    fn a_usage_held_trigger_is_rechecked_soon_and_never_after_the_block_ends() {
        let now = 1_000_000_000;
        let soon = now + USAGE_BLOCK_RECHECK_MICROS;
        assert_eq!(usage_park_at(now, now + 3_600_000_000, now), soon);
        assert_eq!(
            usage_park_at(now, now + 1_000, now),
            now + 1_000,
            "the block ends first"
        );
        assert_eq!(
            usage_park_at(now + 3_600_000_000, now + 1_000, now),
            now + 3_600_000_000,
            "a trigger not yet due keeps its time"
        );
    }

    #[test]
    fn metered_modules_are_held_and_the_others_run() {
        use db::scheduler::TriggerModule as M;
        for module in [
            M::Alert,
            M::CompositeAlert,
            M::Report,
            M::DerivedStream,
            M::Backfill,
            M::Slo,
        ] {
            assert!(runs_metered_work(&module), "{module:?}");
        }
        for module in [M::OncallEscalation, M::FleetRollout, M::OncallSlackSync] {
            assert!(!runs_metered_work(&module), "{module:?}");
        }
    }

    #[test]
    fn an_org_without_a_usage_block_is_not_held() {
        assert_eq!(usage_block_until("no-usage-block-org"), None);
    }

    #[cfg(feature = "cloud")]
    #[test]
    fn a_contract_holds_each_module_on_the_feature_its_routes_gate() {
        use config::meta::feature::Feature;
        use db::scheduler::TriggerModule as M;
        for (module, expected) in [
            (M::Alert, Some(&[Feature::Alerts][..])),
            (M::CompositeAlert, Some(&[Feature::Alerts])),
            (M::AlertCalibration, Some(&[Feature::Alerts])),
            (M::AutoObserve, Some(&[Feature::Alerts])),
            (M::AnomalyDetection, Some(&[Feature::AnomalyDetection])),
            (M::Slo, Some(&[Feature::AnomalyDetection])),
            (M::SloBackfill, Some(&[Feature::AnomalyDetection])),
            (M::Report, Some(&[Feature::Reports])),
            (M::DerivedStream, Some(&[Feature::Pipelines])),
            (M::Backfill, Some(&[Feature::Pipelines])),
            (M::OncallEscalation, None),
            (M::OncallSlackSync, None),
            (M::FleetRollout, None),
            (M::QueryRecommendations, None),
        ] {
            assert_eq!(module_features(&module), expected, "{module:?}");
        }
    }

    /// A stored multi-alert grouped by host; `None` without the meta store CI configures.
    async fn stored_host_alert(
        name: &str,
        destinations: &[&str],
        pending_period_sec: i64,
    ) -> Option<config::meta::alerts::alert::Alert> {
        use config::meta::alerts::Aggregation;
        use svix_ksuid::KsuidLike;

        static ONCE: tokio::sync::OnceCell<()> = tokio::sync::OnceCell::const_new();
        if std::env::var("ZO_META_STORE").is_err() {
            eprintln!("skipped: needs the meta store CI configures through ZO_META_STORE");
            return None;
        }
        ONCE.get_or_init(|| async {
            std::fs::create_dir_all(&get_config().common.data_db_dir).expect("db dir");
            infra::db_init().await.expect("meta store");
            infra::table::migrate().await.expect("migrations");
        })
        .await;

        let org = format!("{name}_{}", now_micros());
        let folder = config::meta::folder::Folder {
            folder_id: "default".to_string(),
            name: "default".to_string(),
            ..Default::default()
        };
        infra::table::folders::get_or_create(
            &org,
            folder,
            config::meta::folder::FolderType::Alerts,
        )
        .await
        .unwrap();
        let mut alert = config::meta::alerts::alert::Alert::default();
        alert.org_id = org.clone();
        alert.name = name.to_string();
        alert.id = Some(svix_ksuid::Ksuid::new(None, None));
        alert.destinations = destinations.iter().map(ToString::to_string).collect();
        alert.pending_period_sec = pending_period_sec;
        alert.query_condition.aggregation = Some(
            serde_json::from_value::<Aggregation>(serde_json::json!({
                "group_by": ["host"],
                "function": "count",
                "having": {"column": "value", "operator": ">", "value": 1},
                "multi_alert": true,
            }))
            .unwrap(),
        );
        // Group rows are written only for a stored alert that still has multi_alert on.
        Some(
            infra::table::alerts::create(
                infra::db::get_orm_client_rw().await,
                &org,
                "default",
                alert,
                false,
            )
            .await
            .unwrap(),
        )
    }

    fn host_labels(host: &str) -> std::collections::BTreeMap<String, String> {
        std::collections::BTreeMap::from([("host".into(), host.into())])
    }

    fn critical_hosts(hosts: &[&str]) -> config::meta::alerts::grouping::GroupClassification {
        use config::meta::alerts::grouping::{GroupObservation, classify_groups_by};

        let observations = hosts
            .iter()
            .map(|host| GroupObservation::new(host_labels(host), 5.0))
            .collect();
        classify_groups_by(
            observations,
            |_| Some(config::meta::alerts::level::AlertLevel::Critical),
            100,
        )
    }

    fn host_rows(
        hosts: &[&str],
    ) -> Vec<config::utils::json::Map<String, config::utils::json::Value>> {
        hosts
            .iter()
            .map(|host| {
                serde_json::json!({"host": host, "value": 5})
                    .as_object()
                    .unwrap()
                    .clone()
            })
            .collect()
    }

    async fn dispatch_critical(
        alert: &config::meta::alerts::alert::Alert,
        classification: &config::meta::alerts::grouping::GroupClassification,
        records: &[config::utils::json::Map<String, config::utils::json::Value>],
    ) -> GroupDispatchOutcome {
        let now = now_micros();
        dispatch_per_group(
            alert,
            "default",
            "trace",
            Some(classification),
            records,
            now,
            Some(config::meta::alerts::level::AlertLevel::Critical),
            None,
            now,
            now,
        )
        .await
        .expect("a classified alert with an id dispatches")
    }

    fn assert_stays_firing_with_note(outcome: &GroupDispatchOutcome) {
        assert_eq!(outcome.history_status(), None);
        assert_eq!(outcome.rollup_rewrite(), None);
        let mut row = TriggerData {
            status: RunOutcome::Firing,
            ..Default::default()
        };
        outcome.record_downtime(&mut row);
        assert_eq!(row.status, RunOutcome::Firing);
        assert_eq!(
            outcome.record_error().as_deref(),
            Some(
                "1 firing group(s) not notified, missing state or payload row or a duplicate \
                 key: host=unpaged"
            )
        );
    }

    #[tokio::test]
    async fn an_unpaged_group_beside_a_pending_one_keeps_the_record_firing() {
        let Some(alert) = stored_host_alert("beside_pending", &["dest"], 60).await else {
            return;
        };
        let classification = critical_hosts(&["held", "unpaged"]);

        let outcome = dispatch_critical(&alert, &classification, &host_rows(&["held"])).await;

        assert_eq!((outcome.fired, outcome.pending), (1, 1));
        assert!(!outcome.attempted, "{:?}", outcome.errors);
        assert_stays_firing_with_note(&outcome);
    }

    #[tokio::test]
    async fn an_unpaged_group_beside_an_acked_one_keeps_the_record_firing() {
        let Some(alert) = stored_host_alert("beside_acked", &["dest"], 0).await else {
            return;
        };
        let alert_id = alert.id.unwrap().to_string();
        let classification = critical_hosts(&["acked", "unpaged"]);
        persist_alert_run_state_deferred(
            &alert,
            &alert_id,
            &RunOutcome::Firing,
            Some(config::meta::alerts::level::AlertLevel::Critical),
            Some(&classification),
            None,
            &config::meta::alerts::recovery::EpisodeInput::undelivered(alert.keep_firing_for),
        )
        .await
        .expect("the plan commits");
        let acked_key = config::meta::alerts::grouping::group_key(&host_labels("acked"));
        let firing_started_at = infra::table::alert_states::get(&alert_id, &acked_key)
            .await
            .unwrap()
            .and_then(|state| state.firing_started_at)
            .expect("the plan started the group's firing");
        infra::table::alert_acks::put_with_outbox(&config::meta::alerts::ack::AlertAck {
            org_id: alert.org_id.clone(),
            alert_id: alert_id.clone(),
            group_key: acked_key,
            firing_started_at,
            acked_by: "oncall@example.com".to_string(),
            ..Default::default()
        })
        .await
        .unwrap();

        let outcome = dispatch_critical(&alert, &classification, &host_rows(&["acked"])).await;

        assert_eq!(outcome.fired, 1);
        assert_eq!(outcome.acked_by.as_deref(), Some("oncall@example.com"));
        assert!(!outcome.attempted, "{:?}", outcome.errors);
        assert_stays_firing_with_note(&outcome);
    }

    #[tokio::test]
    async fn a_rollup_rewrite_after_dispatch_keeps_the_observation_clock() {
        use config::meta::alerts::{level::AlertLevel, state::ROLLUP_GROUP_KEY};

        let Some(alert) = stored_host_alert("rewrite_clock", &["dest"], 0).await else {
            return;
        };
        let alert_id = alert.id.unwrap().to_string();
        let episode = config::meta::alerts::recovery::EpisodeInput::undelivered(0);
        persist_alert_run_state_deferred(
            &alert,
            &alert_id,
            &RunOutcome::Firing,
            Some(AlertLevel::Critical),
            Some(&critical_hosts(&["a"])),
            None,
            &episode,
        )
        .await
        .expect("the plan commits");
        let rollup = || async {
            infra::table::alert_states::get(&alert_id, ROLLUP_GROUP_KEY)
                .await
                .unwrap()
                .unwrap()
        };
        let observed = rollup().await.last_seen;

        let committed = persist_alert_run_state(
            &alert,
            &alert_id,
            &RunOutcome::NotifyFailed,
            Some(AlertLevel::Critical),
            None,
            None,
            &episode,
        )
        .await;

        assert!(committed);
        let after = rollup().await;
        assert_eq!(after.last_outcome, Some(RunOutcome::NotifyFailed));
        assert_eq!(after.last_seen, observed, "a rewrite observed no groups");
    }

    #[tokio::test]
    async fn an_alert_with_no_delivery_target_notes_no_unpaged_group() {
        let Some(alert) = stored_host_alert("no_target", &[], 0).await else {
            return;
        };
        let classification = critical_hosts(&["with_row", "unpaged"]);

        let outcome = dispatch_critical(&alert, &classification, &host_rows(&["with_row"])).await;

        assert_eq!(outcome.fired, 2);
        assert!(!outcome.attempted, "{:?}", outcome.errors);
        assert_eq!(outcome.history_status(), None);
        assert_eq!(outcome.record_error(), None);
    }

    #[tokio::test]
    async fn a_firing_past_its_deadline_sends_nothing_and_opens_no_silence_window() {
        use config::meta::alerts::{grouping::group_key, level::AlertLevel};

        let Some(alert) = stored_host_alert("deadline", &["deadline-dest"], 0).await else {
            return;
        };
        let alert_id = alert.id.unwrap().to_string();
        let hosts = ["a", "b"];
        let classification = critical_hosts(&hosts);
        let records = host_rows(&hosts);
        let now = now_micros();
        let outcome = dispatch_per_group(
            &alert,
            "default",
            "trace",
            Some(&classification),
            &records,
            now,
            Some(AlertLevel::Critical),
            None,
            now,
            now - 1_801 * 1_000_000,
        )
        .await
        .expect("a classified alert with an id dispatches");

        assert_eq!(outcome.failed, 2, "{:?}", outcome.errors);
        assert!(!outcome.attempted, "{:?}", outcome.errors);
        assert!(
            outcome.errors.iter().all(|e| e.contains("deadline")),
            "{:?}",
            outcome.errors
        );
        for host in hosts {
            let state = infra::table::alert_states::get(&alert_id, &group_key(&host_labels(host)))
                .await
                .unwrap()
                .expect("the plan wrote the group row");
            assert_eq!(state.silenced_until, None);
            assert_eq!(state.last_outcome, Some(RunOutcome::NotifyFailed));
        }
    }

    #[test]
    fn a_scheduled_run_refuses_a_pipeline_bound_to_another_org() {
        let query = |org: &str| {
            config::meta::pipeline::components::Node::new(
                "src".to_string(),
                NodeData::Query(DerivedStream {
                    org_id: org.to_string(),
                    ..Default::default()
                }),
                0.0,
                0.0,
                "input".to_string(),
            )
        };
        let dest = |org: &str| {
            config::meta::pipeline::components::Node::new(
                "dst".to_string(),
                NodeData::Stream(StreamParams::new(org, "out", StreamType::Logs)),
                0.0,
                100.0,
                "output".to_string(),
            )
        };
        let pipeline = |source: PipelineSource, nodes| config::meta::pipeline::Pipeline {
            id: "p".to_string(),
            version: 1,
            enabled: true,
            org: "a".to_string(),
            name: "p".to_string(),
            description: String::new(),
            source,
            kind: Default::default(),
            nodes,
            edges: vec![],
        };
        let scheduled = |org: &str| {
            PipelineSource::Scheduled(DerivedStream {
                org_id: org.to_string(),
                ..Default::default()
            })
        };
        let realtime = PipelineSource::Realtime(StreamParams::new("a", "in", StreamType::Logs));
        let retry = Duration::try_minutes(5);
        let recheck = Duration::try_days(DISABLED_PIPELINE_RECHECK_DAYS);
        let cases = [
            (scheduled("a"), vec![query("a"), dest("a")], None),
            (scheduled(""), vec![query(""), dest("")], None),
            (scheduled("a"), vec![query("b"), dest("a")], recheck),
            (scheduled("a"), vec![query("a"), dest("b")], recheck),
            (scheduled("b"), vec![query("a"), dest("a")], recheck),
            (realtime, vec![dest("a")], retry),
        ];
        for (source, nodes, wait) in cases {
            let pipeline = pipeline(source, nodes);
            assert_eq!(
                org_bound_derived_stream(&pipeline)
                    .err()
                    .map(|unbound| unbound.retry_after()),
                wait,
                "{pipeline:?}"
            );
        }
    }

    #[test]
    fn a_pending_composite_inside_a_window_stays_pending_and_correlates_nothing() {
        let downtime = config::meta::downtimes::ActiveDowntime {
            id: "dt-1".to_string(),
            name: "dt-1".to_string(),
            ends_at: 0,
            incident_mode: Default::default(),
            ..Default::default()
        };
        // The muted-incident correlation and the Suppressed status both read this answer.
        assert_eq!(
            composite_suppressed_by(&RunOutcome::Pending, Some(&downtime)),
            None
        );
        assert_eq!(
            composite_suppressed_by(&RunOutcome::Firing, Some(&downtime)),
            Some(&downtime)
        );
        assert_eq!(composite_suppressed_by(&RunOutcome::Firing, None), None);
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn a_composite_with_no_destinations_opens_no_incident_with_or_without_a_downtime() {
        assert!(!composite_opens_incident(false, true));
        assert!(composite_opens_incident(true, true));
        assert!(!composite_opens_incident(true, false));
        assert!(!composite_opens_incident(false, false));
    }

    #[test]
    fn zero_row_match_notifies_unless_multi_alert() {
        assert!(should_notify_rows(true, false));
        assert!(!should_notify_rows(true, true));
        assert!(should_notify_rows(false, true));
        assert!(should_notify_rows(false, false));
    }

    fn dispatch_counts(
        delivered: usize,
        failed: usize,
        pending: usize,
        errors: &[&str],
    ) -> GroupDispatchOutcome {
        GroupDispatchOutcome {
            delivered,
            failed,
            fired: delivered + failed,
            pending,
            errors: errors.iter().map(|e| (*e).to_string()).collect(),
            undelivered: Vec::new(),
            attempted: false,
            state_failed: false,
            downtime_id: None,
            acked_by: None,
            repeated: false,
        }
    }

    #[test]
    fn a_partial_mute_keeps_the_firing_record_and_names_the_downtime() {
        let mut partial = dispatch_counts(1, 0, 0, &[]);
        partial.downtime_id = Some("dt-1".to_string());
        let mut row = TriggerData {
            status: RunOutcome::Firing,
            ..Default::default()
        };
        partial.record_downtime(&mut row);
        assert_eq!(row.status, RunOutcome::Firing);
        assert_eq!(row.downtime_id.as_deref(), Some("dt-1"));

        let mut all_muted = dispatch_counts(0, 0, 0, &[]);
        all_muted.downtime_id = Some("dt-1".to_string());
        let mut row = TriggerData {
            status: RunOutcome::Firing,
            ..Default::default()
        };
        all_muted.record_downtime(&mut row);
        assert_eq!(row.status, RunOutcome::Suppressed);
        assert_eq!(row.downtime_id.as_deref(), Some("dt-1"));

        let mut row = TriggerData {
            status: RunOutcome::Firing,
            ..Default::default()
        };
        dispatch_counts(0, 0, 0, &[]).record_downtime(&mut row);
        assert_eq!((row.status, row.downtime_id), (RunOutcome::Firing, None));
    }

    #[test]
    fn test_group_dispatch_status_diverges_from_rollup_only_on_partial_send() {
        use RunOutcome::{NotifyFailed, Pending};
        let partial = &["group a: pagerduty err: boom"][..];
        for (delivered, failed, pending, errors, history, rollup) in [
            (2, 0, 0, partial, Some(NotifyFailed), None),
            (3, 0, 2, partial, Some(NotifyFailed), None),
            (1, 1, 0, partial, Some(NotifyFailed), Some(NotifyFailed)),
            (0, 1, 4, partial, Some(NotifyFailed), Some(NotifyFailed)),
            (0, 0, 3, &[][..], Some(Pending), Some(Pending)),
            (2, 0, 1, &[][..], None, None),
            (0, 0, 0, &[][..], None, None),
        ] {
            let dispatch = dispatch_counts(delivered, failed, pending, errors);
            let case = format!("delivered={delivered} failed={failed} pending={pending}");
            assert_eq!(dispatch.history_status(), history, "{case}");
            assert_eq!(dispatch.rollup_rewrite(), rollup, "{case}");
        }
    }

    #[test]
    fn undelivered_groups_reach_the_record_without_failing_the_delivery() {
        let dispatch = GroupDispatchOutcome {
            undelivered: vec!["1 firing group(s) not notified".to_string()],
            ..dispatch_counts(2, 0, 0, &[])
        };
        assert_eq!(dispatch.history_status(), None);
        assert_eq!(dispatch.rollup_rewrite(), None);
        assert_eq!(
            dispatch.record_error().as_deref(),
            Some("1 firing group(s) not notified")
        );

        let with_failure = GroupDispatchOutcome {
            undelivered: vec!["1 firing group(s) not notified".to_string()],
            ..dispatch_counts(1, 1, 0, &["group a: boom"])
        };
        assert_eq!(
            with_failure.record_error().as_deref(),
            Some("group a: boom; 1 firing group(s) not notified")
        );
        assert_eq!(dispatch_counts(2, 0, 0, &[]).record_error(), None);
    }

    #[test]
    fn groups_that_fired_with_nowhere_to_send_keep_the_rollup_firing() {
        let dispatch = GroupDispatchOutcome {
            fired: 2,
            ..dispatch_counts(0, 0, 1, &[])
        };
        assert_eq!(dispatch.history_status(), None);
        assert_eq!(dispatch.rollup_rewrite(), None);
    }

    #[cfg(feature = "enterprise")]
    fn oncall_record(
        state: config::meta::oncall::ResponseState,
        closed_at: Option<i64>,
    ) -> config::meta::oncall::Response {
        use config::meta::oncall::{ResponderRole, SubjectRef, SubjectType};
        config::meta::oncall::Response {
            id: "resp_1".into(),
            org_id: "default".into(),
            subject: SubjectRef::new(SubjectType::Alert, "al_1", 1),
            team_id: Some("team_1".into()),
            title: None,
            cause: None,
            cause_note: None,
            snoozed_until: None,
            ladder_anchor: None,
            ladder_run: None,
            priority: 2,
            responder_role: ResponderRole::Owner,
            exhausted_at: None,
            requested_by: None,
            origin_response_id: None,
            state,
            opened_at: 0,
            acked_by: None,
            acked_at: None,
            closed_at,
            incident_id: None,
            updated_at: 0,
        }
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_a_still_open_firing_does_not_page_again_on_the_next_cycle() {
        use config::meta::oncall::{PageDecision, ResponseState, page_decision};

        for state in [
            ResponseState::Triggered,
            ResponseState::Triaged,
            ResponseState::Acknowledged,
        ] {
            assert!(
                !state.is_terminal(),
                "precondition: {state:?} is an open state"
            );
            assert_eq!(
                page_decision(Some(&oncall_record(state, None)), 1_000, 0),
                PageDecision::AlreadyOpen,
                "{state:?} is open, so the next evaluation must not page again"
            );
        }
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_a_resolved_firing_that_fires_again_gets_its_own_record() {
        use config::meta::oncall::{
            DEFAULT_FLAP_DAMPENING_SECS, PageDecision, ResponseState, page_decision,
        };

        let window = DEFAULT_FLAP_DAMPENING_SECS * 1_000_000;
        assert_eq!(
            page_decision(None, 1_000, window),
            PageDecision::Page,
            "nothing at all means this is the first firing"
        );
        let closed = oncall_record(ResponseState::Resolved, Some(1_000));
        assert_eq!(
            page_decision(Some(&closed), 1_000 + window + 1, window),
            PageDecision::Page,
            "the previous firing closed and stayed closed, so this one is a new one"
        );
    }

    #[test]
    fn test_both_entry_points_default_an_unset_priority_the_same_way() {
        assert_eq!(
            config::meta::oncall::DEFAULT_PAGING_PRIORITY,
            config::meta::alerts::priority::AlertPriority::P2
        );
    }

    // ── Task 11: per-destination retry ledger (§6.1) ────────────────────────

    #[test]
    fn ledger_merge_dedups_and_preserves_order() {
        assert_eq!(
            merge_ledger(&["a".into()], &["b".into(), "a".into()]),
            vec!["a", "b"]
        );
    }

    #[test]
    fn ledger_merge_edge_cases() {
        // Nothing succeeded: the ledger is unchanged, so the next attempt
        // retries exactly the same set.
        assert_eq!(merge_ledger(&["a".into()], &[]), vec!["a"]);
        // First attempt: prior is empty.
        assert_eq!(merge_ledger(&[], &["a".into(), "b".into()]), vec!["a", "b"]);
        // Repeated merges are idempotent — a destination is never listed twice
        // no matter how many attempts report it.
        let once = merge_ledger(&[], &["a".into()]);
        assert_eq!(merge_ledger(&once, &["a".into()]), vec!["a"]);
    }

    use config::meta::alerts::level::{AlertLevel, DeliveryDecision, delivery_decision};

    const SILENCE_MINS: i64 = 30;
    const SILENCE_MICROS: i64 = SILENCE_MINS * 60 * 1_000_000;

    /// The real `record_delivery` field writes (handlers.rs `record_delivery`
    /// closure) for the alert-level, silence>0, delivering case. Kept in sync
    /// by shape: it stamps exactly these two fields.
    fn record_delivery_model(
        data: &mut ScheduledTriggerData,
        level: AlertLevel,
        triggered_at: i64,
    ) {
        data.last_notified_level = Some(level.to_i32());
        data.delivery_silenced_until = Some(triggered_at + SILENCE_MICROS);
    }

    /// Models ONE attempt of the handler's `Ok(outcome)` arm end-to-end,
    /// including the delivery gate that runs before the notification block.
    ///
    /// This deliberately carries `ScheduledTriggerData` through
    /// `delivery_decision` rather than testing the branch condition alone. The
    /// earlier version of these tests modelled only the branch and therefore
    /// passed while the real retry was being suppressed by the silence window
    /// the same cycle had just stamped (C1).
    ///
    /// Returns `(data_after, delivered_to)`. `delivered_to` is empty when the
    /// delivery gate suppressed the attempt.
    fn run_attempt(
        mut data: ScheduledTriggerData,
        all_destinations: &[&str],
        // Destinations that fail transport on this attempt.
        failing: &[&str],
        level: AlertLevel,
        triggered_at: i64,
        retries: i32,
        max_retries: i32,
    ) -> (ScheduledTriggerData, Vec<String>) {
        // The gate at handlers.rs `if !delivery.should_deliver()`.
        let delivery = delivery_decision(
            level,
            data.last_notified_level.and_then(AlertLevel::from_i32),
            data.delivery_silenced_until,
            triggered_at,
            None,
        );
        if !delivery.should_deliver() {
            // Falls through to the FIFTH exit, which clears the ledger.
            data.notified_destinations.clear();
            return (data, vec![]);
        }

        // Task 9's send loop: ledgered destinations are skipped.
        let attempted: Vec<String> = all_destinations
            .iter()
            .filter(|d| !data.notified_destinations.contains(&d.to_string()))
            .map(|d| d.to_string())
            .collect();
        let succeeded: Vec<String> = attempted
            .iter()
            .filter(|d| !failing.contains(&d.as_str()))
            .cloned()
            .collect();
        let failed: Vec<String> = attempted
            .iter()
            .filter(|d| failing.contains(&d.as_str()))
            .cloned()
            .collect();

        let partial_failure = !failed.is_empty();
        if partial_failure && retries + 1 < max_retries {
            // Retry branch: ledger merged, delivery state NOT stamped.
            data.notified_destinations = merge_ledger(&data.notified_destinations, &succeeded);
        } else {
            // Terminal branch: stamp delivery state, clear ledger.
            record_delivery_model(&mut data, level, triggered_at);
            data.notified_destinations.clear();
        }
        (data, succeeded)
    }

    /// C1 regression. A retry scheduled after a partial failure must actually
    /// deliver — to the ledger's complement — instead of being suppressed by a
    /// silence window this same notification cycle opened.
    #[test]
    fn ledger_retry_within_silence_window_still_delivers_to_failed_destinations() {
        let dests = ["slack", "pagerduty"];
        let t0 = 1_700_000_000_000_000;
        let max_retries = 3;

        // Attempt 1: pagerduty fails.
        let (data, delivered) = run_attempt(
            ScheduledTriggerData::default(),
            &dests,
            &["pagerduty"],
            AlertLevel::Critical,
            t0,
            0,
            max_retries,
        );
        assert_eq!(delivered, vec!["slack"]);
        assert_eq!(data.notified_destinations, vec!["slack"]);
        // The retry must not be pre-suppressed by a window from this cycle.
        assert!(
            data.delivery_silenced_until.is_none(),
            "delivery state stamped on the retry path would suppress the retry (C1)"
        );

        // Attempt 2 runs immediately, WELL inside what would have been the
        // silence window, and at the same level (no escalation).
        let (data2, delivered2) = run_attempt(
            data,
            &dests,
            &[],
            AlertLevel::Critical,
            t0 + 1_000_000,
            1,
            max_retries,
        );
        assert_eq!(
            delivered2,
            vec!["pagerduty"],
            "the failed destination must be retried, and only it"
        );
        assert!(
            !delivered2.iter().any(|i: &String| i == "slack"),
            "slack already landed — re-sending would double-page"
        );
        // Cycle complete: ledger cleared, delivery state now stamped.
        assert!(data2.notified_destinations.is_empty());
        assert!(data2.delivery_silenced_until.is_some());
    }

    /// Proves the C1 hazard is real, not hypothetical: if delivery state IS
    /// stamped on the retry path, the retry is suppressed and the failed
    /// destination never receives anything.
    #[test]
    fn stamping_delivery_state_on_retry_path_would_suppress_the_retry() {
        let t0 = 1_700_000_000_000_000;
        let mut data = ScheduledTriggerData {
            notified_destinations: vec!["slack".into()],
            ..Default::default()
        };
        // The buggy ordering: stamp before persisting the retry row.
        record_delivery_model(&mut data, AlertLevel::Critical, t0);

        let decision = delivery_decision(
            AlertLevel::Critical,
            data.last_notified_level.and_then(AlertLevel::from_i32),
            data.delivery_silenced_until,
            t0 + 1_000_000,
            None,
        );
        assert_eq!(
            decision,
            DeliveryDecision::SuppressedBySilence,
            "this is the C1 defect: the retry would be gated out before sending"
        );
    }

    #[test]
    fn ledger_full_success_clears_the_cycle() {
        let (data, delivered) = run_attempt(
            ScheduledTriggerData::default(),
            &["a", "b"],
            &[],
            AlertLevel::Critical,
            1_700_000_000_000_000,
            0,
            3,
        );
        assert_eq!(delivered, vec!["a", "b"]);
        assert!(
            data.notified_destinations.is_empty(),
            "a ledger surviving full success would suppress the NEXT firing"
        );
        // Full success still stamps the silence window, exactly as today.
        assert!(data.delivery_silenced_until.is_some());
    }

    #[test]
    fn ledger_partial_failure_persists_only_succeeded() {
        let (data, _) = run_attempt(
            ScheduledTriggerData::default(),
            &["slack", "pagerduty"],
            &["pagerduty"],
            AlertLevel::Critical,
            1_700_000_000_000_000,
            0,
            3,
        );
        // No double-send: the destination that landed is skipped next attempt.
        assert!(
            data.notified_destinations
                .iter()
                .any(|i: &String| i == "slack")
        );
        // No silent loss: the failed destination is NOT skipped, so it retries.
        assert!(
            !data
                .notified_destinations
                .iter()
                .any(|i: &String| i == "pagerduty")
        );
    }

    #[test]
    fn ledger_max_retries_clears_even_with_failures_outstanding() {
        // retries + 1 == max_retries -> terminal branch despite the failure.
        let (data, _) = run_attempt(
            ScheduledTriggerData {
                notified_destinations: vec!["slack".into()],
                ..Default::default()
            },
            &["slack", "pagerduty"],
            &["pagerduty"],
            AlertLevel::Critical,
            1_700_000_000_000_000,
            2,
            3,
        );
        assert!(
            data.notified_destinations.is_empty(),
            "ledger must not outlive a cycle abandoned at max retries"
        );
    }

    /// C2 regression. The fifth cycle exit — condition no longer matches, or
    /// delivery suppressed — terminates the cycle and must clear the ledger.
    #[test]
    fn ledger_cleared_when_retry_reevaluates_to_not_matching() {
        let t0 = 1_700_000_000_000_000;
        // Attempt 1 leaves a populated ledger.
        let (data, _) = run_attempt(
            ScheduledTriggerData::default(),
            &["slack", "pagerduty"],
            &["pagerduty"],
            AlertLevel::Critical,
            t0,
            0,
            3,
        );
        assert_eq!(data.notified_destinations, vec!["slack"]);

        // The retry re-evaluates and the condition no longer matches: the run
        // takes the fifth exit. `AlertLevel::Ok` is not firing, so
        // `delivery_decision` returns `NotFiring` and the send is skipped.
        let (data2, delivered2) = run_attempt(
            data,
            &["slack", "pagerduty"],
            &[],
            AlertLevel::Ok,
            t0 + 1_000_000,
            1,
            3,
        );
        assert!(delivered2.is_empty());
        assert!(
            data2.notified_destinations.is_empty(),
            "fifth exit must clear the ledger, else the NEXT firing skips slack (C2)"
        );
    }

    /// The real clearing mechanism used by every cycle-terminating path in
    /// this file (max retries, abandoned run).
    #[test]
    fn scheduled_trigger_data_reset_clears_ledger() {
        let mut data = ScheduledTriggerData {
            notified_destinations: vec!["slack".into()],
            period_end_time: Some(123),
            ..Default::default()
        };
        data.reset();
        assert!(data.notified_destinations.is_empty());
        assert!(data.period_end_time.is_none());
    }

    /// A trigger row written by a pre-upgrade node (rolling upgrade, retry in
    /// flight) must still parse, with an empty ledger — i.e. re-send rather
    /// than suppress.
    #[test]
    fn ledger_absent_from_pre_upgrade_trigger_row_parses_empty() {
        let row = r#"{"period_end_time":1700000000,"tolerance":5}"#;
        let data: ScheduledTriggerData = json::from_str(row).unwrap();
        assert!(data.notified_destinations.is_empty());
        assert_eq!(data.period_end_time, Some(1_700_000_000));
    }

    #[test]
    fn test_get_pipeline_info_from_module_key_valid_input() {
        // Test with valid module key format
        let module_key = "logs/org123/pipeline_name/pipeline_id_456";
        let result = get_pipeline_info_from_module_key(module_key);

        assert!(result.is_ok());
        let (org_id, stream_type, pipeline_name, pipeline_id) = result.unwrap();
        assert_eq!(org_id, "org123");
        assert_eq!(stream_type, StreamType::Logs);
        assert_eq!(pipeline_name, "pipeline_name");
        assert_eq!(pipeline_id, "pipeline_id_456");
    }

    #[test]
    fn test_get_pipeline_info_from_module_key_different_stream_types() {
        // Test different stream types
        let test_cases = vec![
            ("logs/org1/pipeline1/id1", StreamType::Logs),
            ("metrics/org2/pipeline2/id2", StreamType::Metrics),
            ("traces/org3/pipeline3/id3", StreamType::Traces),
            (
                "enrichment_tables/org4/pipeline4/id4",
                StreamType::EnrichmentTables,
            ),
        ];

        for (module_key, expected_stream_type) in test_cases {
            let result = get_pipeline_info_from_module_key(module_key);
            assert!(result.is_ok());
            let (_, stream_type, ..) = result.unwrap();
            assert_eq!(stream_type, expected_stream_type);
        }
    }

    #[test]
    fn test_get_pipeline_info_from_module_key_invalid_inputs() {
        // Test with insufficient parts
        let invalid_cases = vec![
            "logs/org123",          // Only 2 parts
            "logs/org123/pipeline", // Only 3 parts
            "logs",                 // Only 1 part
            "",                     // Empty string
            "single_part",          // Single part
        ];

        for invalid_module_key in invalid_cases {
            let result = get_pipeline_info_from_module_key(invalid_module_key);
            assert!(result.is_err());
            let error_msg = result.unwrap_err().to_string();
            assert!(error_msg.contains("Invalid module_key format"));
            assert!(error_msg.contains(invalid_module_key));
        }
    }

    #[test]
    fn test_get_pipeline_info_from_module_key_edge_cases() {
        // Test with empty parts
        let module_key = "logs//pipeline_name/pipeline_id";
        let result = get_pipeline_info_from_module_key(module_key);

        assert!(result.is_ok());
        let (org_id, _, pipeline_name, pipeline_id) = result.unwrap();
        assert_eq!(org_id, "");
        assert_eq!(pipeline_name, "pipeline_name");
        assert_eq!(pipeline_id, "pipeline_id");

        // Test with very long names
        let long_name = "a".repeat(1000);
        let module_key = format!("logs/org123/{long_name}/pipeline_id");
        let result = get_pipeline_info_from_module_key(&module_key);

        assert!(result.is_ok());
        let (_, _, pipeline_name, _) = result.unwrap();
        assert_eq!(pipeline_name, long_name);
    }

    #[test]
    fn test_get_skipped_timestamps_with_cron() {
        // Test with cron expression
        let supposed_to_run_at = 1640995200000000; // 2022-01-01 00:00:00 UTC in microseconds
        let cron = "0 */5 * * * *"; // Every 5 minutes
        let tz_offset = 0; // UTC
        let frequency = 300; // 5 minutes in seconds
        let delay = 600000000; // 10 minutes in microseconds
        let align_time = false;
        let now = 1640995800000000; // 2022-01-01 00:10:00 UTC

        let (skipped_timestamps, final_timestamp) = get_skipped_timestamps(
            supposed_to_run_at,
            cron,
            tz_offset,
            frequency,
            delay,
            align_time,
            now,
            None,
        );

        // Should have skipped timestamps for 5:00, 5:05, 5:10
        assert!(!skipped_timestamps.is_empty());
        assert!(skipped_timestamps.len() >= 2);

        // Final timestamp should be the current time when align_time is false
        assert_eq!(final_timestamp, now);
    }

    #[test]
    fn an_unaligned_run_is_late_against_its_latest_scheduled_slot() {
        let minute = second_micros(60);
        let planned = 1_760_000_000_000_000;
        let now = planned + 90_000_000;
        let (skipped, end) =
            get_skipped_timestamps(planned, "", 0, 300, 90_000_000, false, now, None);
        assert_eq!((skipped.len(), end), (0, now));
        assert_eq!(
            now - late_against(planned, &skipped, end, false),
            90_000_000
        );

        let now = planned + 11 * minute;
        let (skipped, end) =
            get_skipped_timestamps(planned, "", 0, 300, 11 * minute, false, now, None);
        assert_eq!(skipped, [planned + 5 * minute, planned + 10 * minute]);
        assert_eq!(now - late_against(planned, &skipped, end, false), minute);

        assert_eq!(
            late_against(planned, &skipped, planned + minute, true),
            planned + minute
        );
    }

    #[test]
    fn get_skipped_timestamps_skips_nothing_for_a_schedule_it_cannot_evaluate() {
        let supposed_to_run_at = 1640995200000000;
        let now = 1640995800000000;
        for (cron, tz_offset) in [
            ("0 */5 * * * *", 1440),
            ("0 */5 * * * *", i32::MAX),
            ("0 0 0 1 1 * 2020", 0),
            ("not a cron", 0),
        ] {
            let got = get_skipped_timestamps(
                supposed_to_run_at,
                cron,
                tz_offset,
                300,
                600000000,
                false,
                now,
                None,
            );
            assert_eq!(got, (vec![], now), "{cron} @ {tz_offset}");
            let got = get_skipped_timestamps(
                supposed_to_run_at,
                cron,
                tz_offset,
                300,
                600000000,
                true,
                now,
                None,
            );
            assert_eq!(got, (vec![], supposed_to_run_at), "{cron} @ {tz_offset}");
        }
    }

    #[test]
    fn report_next_run_falls_back_a_week_for_a_schedule_it_cannot_evaluate() {
        let now = 1640995200000000;
        let week = Duration::try_days(7).unwrap().num_microseconds().unwrap();
        let cron = |cron: &str| ReportFrequency {
            cron: cron.to_string(),
            frequency_type: ReportFrequencyType::Cron,
            ..Default::default()
        };
        let every = |frequency_type, interval| ReportFrequency {
            interval,
            frequency_type,
            ..Default::default()
        };
        for (frequency, tz_offset) in [
            (cron("0 */5 * * * *"), 1440),
            (cron("0 */5 * * * *"), i32::MAX),
            (cron("0 0 0 1 1 * 2020"), 0),
            (cron("not a cron"), 0),
            (every(ReportFrequencyType::Hours, i64::MAX), 0),
            (every(ReportFrequencyType::Days, i64::MAX), 0),
            (every(ReportFrequencyType::Weeks, i64::MAX), 0),
            (every(ReportFrequencyType::Months, i64::MAX), 0),
        ] {
            assert_eq!(
                report_next_run(&frequency, None, tz_offset, now),
                (now + week, 60),
                "{frequency:?} @ {tz_offset}"
            );
        }
    }

    fn utc_micros(y: i32, m: u32, d: u32, h: u32) -> i64 {
        use chrono::TimeZone;
        Utc.with_ymd_and_hms(y, m, d, h, 0, 0)
            .unwrap()
            .timestamp_micros()
    }

    #[test]
    fn report_next_run_follows_the_zone_name_across_dst() {
        let nine_am = ReportFrequency {
            cron: "0 0 9 * * *".to_string(),
            frequency_type: ReportFrequencyType::Cron,
            ..Default::default()
        };
        let ny = Some("America/New_York");
        // The stored offset is the one in force when the report was saved, stale after the change.
        assert_eq!(
            report_next_run(&nine_am, ny, -240, utc_micros(2026, 11, 1, 12)),
            (utc_micros(2026, 11, 1, 14), 60)
        );
        assert_eq!(
            report_next_run(&nine_am, ny, -300, utc_micros(2026, 3, 8, 12)),
            (utc_micros(2026, 3, 8, 13), 60)
        );
        let half_past_three_utc = utc_micros(2026, 6, 15, 3) + 30 * 60_000_000;
        assert_eq!(
            report_next_run(&nine_am, None, 330, utc_micros(2026, 6, 15, 0)),
            (half_past_three_utc, 60)
        );
    }

    #[test]
    fn skipped_cron_timestamps_follow_the_zone_name_across_dst() {
        let ny = Some("America/New_York");
        let hour = 3_600_000_000;
        assert_eq!(
            skipped_cron_timestamps(
                utc_micros(2026, 10, 31, 13),
                "0 0 9 * * *",
                ny,
                -240,
                48 * hour
            ),
            Some((
                vec![utc_micros(2026, 11, 1, 14)],
                utc_micros(2026, 11, 2, 14)
            ))
        );
        assert_eq!(
            skipped_cron_timestamps(
                utc_micros(2026, 3, 7, 14),
                "0 0 9 * * *",
                ny,
                -300,
                48 * hour
            ),
            Some((
                vec![utc_micros(2026, 3, 8, 13), utc_micros(2026, 3, 9, 13)],
                utc_micros(2026, 3, 10, 13)
            ))
        );
        let ist_nine_am = |d| utc_micros(2026, 6, d, 3) + 30 * 60_000_000;
        assert_eq!(
            skipped_cron_timestamps(ist_nine_am(15), "0 0 9 * * *", None, 330, 24 * hour),
            Some((vec![ist_nine_am(16)], ist_nine_am(17)))
        );
    }

    #[test]
    fn get_skipped_timestamps_passes_the_zone_name_to_cron_catch_up() {
        let supposed_to_run_at = utc_micros(2026, 10, 31, 13);
        let delay = 72 * 3_600_000_000;
        assert_eq!(
            get_skipped_timestamps(
                supposed_to_run_at,
                "0 0 9 * * *",
                -240,
                0,
                delay,
                true,
                supposed_to_run_at + delay,
                Some("America/New_York"),
            ),
            (
                vec![utc_micros(2026, 11, 1, 14)],
                utc_micros(2026, 11, 2, 14)
            )
        );
    }

    #[test]
    fn report_retry_outcome_finishes_a_one_time_report_when_retries_run_out() {
        use RetryOutcome::*;
        assert_eq!(report_retry_outcome(true, 0, 3), Retry);
        assert_eq!(report_retry_outcome(false, 1, 3), Retry);
        assert_eq!(report_retry_outcome(true, 2, 3), FinishOnce);
        assert_eq!(report_retry_outcome(false, 2, 3), Reschedule);
        assert_eq!(report_retry_outcome(true, 3, 3), FinishOnce);
        for max_retries in [0, 1] {
            for retries in [0, 1, i32::MAX] {
                assert_ne!(report_retry_outcome(true, retries, max_retries), Retry);
                assert_ne!(report_retry_outcome(false, retries, max_retries), Retry);
            }
        }
    }

    #[test]
    fn exhausted_once_row_does_not_collide_with_the_failure_before_it() {
        let failure = TriggerData {
            _timestamp: 10,
            retries: 2,
            status: RunOutcome::Error,
            error: Some("smtp down".to_string()),
            ..Default::default()
        };
        let skipped = exhausted_once_row(failure.clone(), 3);
        assert_eq!(skipped._timestamp, failure._timestamp);
        assert_ne!(skipped.retries, failure.retries);
        assert_eq!(skipped.retries, 3);
        assert_eq!(skipped.status, RunOutcome::Skipped);
        assert_eq!(
            skipped.error.as_deref(),
            Some("max retries (3) reached, one-time report paused")
        );
        assert_eq!(
            exhausted_once_row(
                TriggerData {
                    retries: i32::MAX,
                    ..Default::default()
                },
                3
            )
            .retries,
            i32::MAX
        );
    }

    #[test]
    fn report_next_run_follows_a_valid_schedule() {
        let now = 1640995200000000;
        let hour = Duration::try_hours(1).unwrap().num_microseconds().unwrap();
        let hours = ReportFrequency {
            interval: 2,
            frequency_type: ReportFrequencyType::Hours,
            ..Default::default()
        };
        assert_eq!(
            report_next_run(&hours, None, 0, now),
            (now + 2 * hour, 7200)
        );
        let months = ReportFrequency {
            interval: 1,
            frequency_type: ReportFrequencyType::Months,
            ..Default::default()
        };
        assert_eq!(
            report_next_run(&months, None, 0, now),
            (now + 30 * 24 * hour, 2592000)
        );
        let cron = ReportFrequency {
            cron: "0 0 * * * *".to_string(),
            frequency_type: ReportFrequencyType::Cron,
            ..Default::default()
        };
        assert_eq!(
            report_next_run(&cron, None, 1439, now),
            (now + 60_000_000, 60)
        );
    }

    #[test]
    fn test_get_skipped_timestamps_with_frequency() {
        // Test with frequency-based scheduling (no cron)
        let supposed_to_run_at = 1640995200000000; // 2022-01-01 00:00:00 UTC
        let cron = ""; // Empty cron means frequency-based
        let tz_offset = 0; // UTC
        let frequency = 300; // 5 minutes in seconds
        let delay = 600000000; // 10 minutes in microseconds
        let align_time = false;
        let now = 1640995800000000; // 2022-01-01 00:10:00 UTC

        let (skipped_timestamps, final_timestamp) = get_skipped_timestamps(
            supposed_to_run_at,
            cron,
            tz_offset,
            frequency,
            delay,
            align_time,
            now,
            None,
        );

        // Should have skipped timestamps for 5:00, 5:05, 5:10
        assert!(!skipped_timestamps.is_empty());
        assert!(skipped_timestamps.len() >= 2);

        // Final timestamp should be the current time when align_time is false
        assert_eq!(final_timestamp, now);
    }

    #[test]
    fn test_get_skipped_timestamps_with_align_time() {
        // Test with align_time = true
        let supposed_to_run_at = 1640995200000000; // 2022-01-01 00:00:00 UTC
        let cron = "";
        let tz_offset = 0;
        let frequency = 300; // 5 minutes
        let delay = 300000000; // 5 minutes in microseconds
        let align_time = true;
        let now = 1640995500000000; // 2022-01-01 00:05:00 UTC

        let (skipped_timestamps, final_timestamp) = get_skipped_timestamps(
            supposed_to_run_at,
            cron,
            tz_offset,
            frequency,
            delay,
            align_time,
            now,
            None,
        );

        // When align_time is true and there are skipped timestamps,
        // final_timestamp should be the supposed_to_run_at or adjusted value
        if !skipped_timestamps.is_empty() {
            // Should be aligned to the frequency
            assert!(final_timestamp >= supposed_to_run_at);
        }
    }

    #[test]
    fn test_get_skipped_timestamps_with_timezone() {
        // Test with timezone offset (UTC+5:30 for India)
        let supposed_to_run_at = 1640995200000000; // 2022-01-01 00:00:00 UTC
        let cron = "0 */5 * * * *"; // Every 5 minutes
        let tz_offset = 330; // UTC+5:30 in minutes
        let frequency = 300;
        let delay = 600000000;
        let align_time = false;
        let now = 1640995800000000;

        let (skipped_timestamps, final_timestamp) = get_skipped_timestamps(
            supposed_to_run_at,
            cron,
            tz_offset,
            frequency,
            delay,
            align_time,
            now,
            None,
        );

        // Should still work with timezone offset
        assert!(skipped_timestamps.len() >= 2);
        assert_eq!(final_timestamp, now);
    }

    #[test]
    fn test_get_skipped_timestamps_no_delay() {
        // Test with no delay (delay = 0)
        let supposed_to_run_at = 1640995200000000;
        let cron = "";
        let tz_offset = 0;
        let frequency = 300;
        let delay = 0; // No delay
        let align_time = false;
        let now = 1640995200000000; // Same as supposed_to_run_at

        let (skipped_timestamps, final_timestamp) = get_skipped_timestamps(
            supposed_to_run_at,
            cron,
            tz_offset,
            frequency,
            delay,
            align_time,
            now,
            None,
        );

        // Should have no skipped timestamps when delay is 0
        assert!(skipped_timestamps.is_empty());
        assert_eq!(final_timestamp, now);
    }

    #[test]
    fn test_get_skipped_timestamps_large_delay() {
        // Test with large delay
        let supposed_to_run_at = 1640995200000000;
        let cron = "";
        let tz_offset = 0;
        let frequency = 60; // 1 minute
        let delay = 3600000000; // 1 hour in microseconds
        let align_time = false;
        let now = 1640998800000000; // 1 hour later

        let (skipped_timestamps, final_timestamp) = get_skipped_timestamps(
            supposed_to_run_at,
            cron,
            tz_offset,
            frequency,
            delay,
            align_time,
            now,
            None,
        );

        // Should have many skipped timestamps (60 minutes worth)
        assert!(skipped_timestamps.len() >= 50);
        assert_eq!(final_timestamp, now);
    }

    #[test]
    fn test_get_skipped_timestamps_edge_case_empty_skipped_timestamps() {
        // Test case where skipped_timestamps is empty and align_time is true
        let supposed_to_run_at = 1640995200000000;
        let cron = "";
        let tz_offset = 0;
        let frequency = 300;
        let delay = 0; // No delay, so no skipped timestamps
        let align_time = true;
        let now = 1640995200000000;

        let (skipped_timestamps, final_timestamp) = get_skipped_timestamps(
            supposed_to_run_at,
            cron,
            tz_offset,
            frequency,
            delay,
            align_time,
            now,
            None,
        );

        assert!(skipped_timestamps.is_empty());
        assert_eq!(final_timestamp, supposed_to_run_at);
    }

    #[test]
    fn test_get_skipped_timestamps_pop_last_timestamp() {
        // Test case where the last timestamp is greater than supposed_to_run_at
        let supposed_to_run_at = 1640995200000000;
        let cron = "";
        let tz_offset = 0;
        let frequency = 60; // 1 minute
        let delay = 120000000; // 2 minutes
        let align_time = true;
        let now = 1640995320000000; // 2 minutes later

        let (skipped_timestamps, final_timestamp) = get_skipped_timestamps(
            supposed_to_run_at,
            cron,
            tz_offset,
            frequency,
            delay,
            align_time,
            now,
            None,
        );

        // Should have some skipped timestamps
        assert!(!skipped_timestamps.is_empty());

        // The final timestamp should be adjusted based on the logic
        assert!(final_timestamp >= supposed_to_run_at);
    }

    // ── parse_detection_interval_to_micros ───────────────────────────────────

    #[test]
    fn test_parse_detection_interval_one_hour() {
        let result = parse_detection_interval_to_micros("1h");
        assert_eq!(result, 3600 * 1_000_000);
    }

    #[test]
    fn test_parse_detection_interval_bare_number_treated_as_minutes() {
        // Bare number has no suffix → treated as minutes via the fallback branch
        let result = parse_detection_interval_to_micros("15");
        assert_eq!(result, 15 * 60 * 1_000_000);
    }

    #[test]
    fn test_parse_detection_interval_days_and_seconds_keep_what_the_user_saved() {
        assert_eq!(parse_detection_interval_to_micros("1d"), 86_400 * 1_000_000);
        assert_eq!(parse_detection_interval_to_micros("90s"), 90 * 1_000_000);
    }

    #[test]
    fn test_parse_detection_interval_below_the_floor_runs_at_the_floor() {
        assert_eq!(parse_detection_interval_to_micros("30s"), 60 * 1_000_000);
        assert_eq!(parse_detection_interval_to_micros("1s"), 60 * 1_000_000);
        assert_eq!(parse_detection_interval_to_micros("1m"), 60 * 1_000_000);
    }

    #[test]
    fn test_parse_detection_interval_unparsable_defaults_to_five_minutes() {
        for interval in ["abcm", "xh", "", "1w", "9999999999999d", "999999999999999"] {
            assert_eq!(
                parse_detection_interval_to_micros(interval),
                5 * 60 * 1_000_000,
                "{interval}"
            );
        }
    }

    #[test]
    fn test_parse_detection_interval_whitespace_trimmed() {
        let result = parse_detection_interval_to_micros("  3m  ");
        assert_eq!(result, 3 * 60 * 1_000_000);
    }

    #[test]
    fn test_parse_detection_interval_whitespace_with_hour() {
        let result = parse_detection_interval_to_micros("  4h  ");
        assert_eq!(result, 4 * 3600 * 1_000_000);
    }

    #[test]
    fn test_parse_detection_interval_zero_or_negative_defaults_to_five_minutes() {
        for interval in ["0m", "0h", "0", "-5m", "-1"] {
            assert_eq!(
                parse_detection_interval_to_micros(interval),
                5 * 60 * 1_000_000,
                "{interval}"
            );
        }
    }

    // ── get_pipeline_info_from_module_key additional edge cases ──────────────

    #[test]
    fn test_get_pipeline_info_pipeline_name_with_slash() {
        // pipeline_name contains a '/' – the function takes columns[2] as the name
        // and columns[last] as the id, so intermediate slashes become part of the name.
        let module_key = "logs/org1/my/pipeline/name/actual_id";
        let result = get_pipeline_info_from_module_key(module_key);
        assert!(result.is_ok());
        let (org_id, stream_type, pipeline_name, pipeline_id) = result.unwrap();
        assert_eq!(org_id, "org1");
        assert_eq!(stream_type, StreamType::Logs);
        assert_eq!(pipeline_name, "my"); // columns[2]
        assert_eq!(pipeline_id, "actual_id"); // columns[last]
    }

    #[test]
    fn test_get_pipeline_info_metrics_stream_type() {
        let module_key = "metrics/metrics_org/pipe/id999";
        let result = get_pipeline_info_from_module_key(module_key);
        assert!(result.is_ok());
        let (org_id, stream_type, _, pipeline_id) = result.unwrap();
        assert_eq!(org_id, "metrics_org");
        assert_eq!(stream_type, StreamType::Metrics);
        assert_eq!(pipeline_id, "id999");
    }

    #[test]
    fn test_get_pipeline_info_traces_stream_type() {
        let module_key = "traces/trace_org/trace_pipe/trace_id";
        let result = get_pipeline_info_from_module_key(module_key);
        assert!(result.is_ok());
        let (_, stream_type, ..) = result.unwrap();
        assert_eq!(stream_type, StreamType::Traces);
    }

    #[test]
    fn test_get_pipeline_info_too_few_parts_one() {
        let result = get_pipeline_info_from_module_key("onlyonepart");
        assert!(result.is_err());
        assert!(
            result
                .unwrap_err()
                .to_string()
                .contains("Invalid module_key")
        );
    }

    #[test]
    fn test_get_pipeline_info_too_few_parts_two() {
        let result = get_pipeline_info_from_module_key("logs/org");
        assert!(result.is_err());
    }

    #[test]
    fn test_get_pipeline_info_exactly_four_parts() {
        let module_key = "logs/org/pipe/id";
        let result = get_pipeline_info_from_module_key(module_key);
        assert!(result.is_ok());
        let (org_id, _, pipeline_name, pipeline_id) = result.unwrap();
        assert_eq!(org_id, "org");
        assert_eq!(pipeline_name, "pipe");
        assert_eq!(pipeline_id, "id");
    }

    #[test]
    fn test_get_pipeline_info_unknown_stream_type_falls_back() {
        // Unknown stream type strings fall through to the From<&str> impl which
        // is expected to produce a value (likely a default).  The important
        // thing is the function does NOT return Err just because the type is unknown.
        let module_key = "unknown_type/some_org/some_pipe/some_id";
        let result = get_pipeline_info_from_module_key(module_key);
        // Should succeed (no length check failure)
        assert!(result.is_ok());
        let (org_id, _, pipeline_name, pipeline_id) = result.unwrap();
        assert_eq!(org_id, "some_org");
        assert_eq!(pipeline_name, "some_pipe");
        assert_eq!(pipeline_id, "some_id");
    }

    #[test]
    fn test_get_destination_stream_excludes_source_node() {
        use config::meta::pipeline::{
            Pipeline,
            components::{Node, PipelineSource},
        };

        let source_node = Node::new(
            "source".to_string(),
            NodeData::Stream(StreamParams::new("org", "input-stream", StreamType::Logs)),
            0.0,
            0.0,
            "input".to_string(),
        );
        let output_node = Node::new(
            "output-1".to_string(),
            NodeData::Stream(StreamParams::new("org", "output-stream", StreamType::Logs)),
            100.0,
            0.0,
            "output".to_string(),
        );
        let pipeline = Pipeline {
            id: "p1".to_string(),
            version: 0,
            enabled: true,
            org: "org".to_string(),
            name: "test".to_string(),
            description: String::new(),
            source: PipelineSource::default(),
            nodes: vec![source_node, output_node],
            edges: vec![],
            kind: config::meta::pipeline::PipelineKind::User,
        };

        let result = get_destination_stream_from_pipeline(&pipeline).unwrap();
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].stream_name.as_str(), "output-stream");
    }

    #[test]
    fn test_get_destination_stream_no_stream_nodes_returns_error() {
        use config::meta::pipeline::{
            Pipeline,
            components::{FunctionParams, Node, PipelineSource},
        };

        let func_node = Node::new(
            "func-1".to_string(),
            NodeData::Function(FunctionParams {
                name: "my_func".to_string(),
                after_flatten: false,
                num_args: 0,
                raw_fn: None,
            }),
            0.0,
            0.0,
            "default".to_string(),
        );
        let pipeline = Pipeline {
            id: "p2".to_string(),
            version: 0,
            enabled: true,
            org: "org".to_string(),
            name: "test".to_string(),
            description: String::new(),
            source: PipelineSource::default(),
            nodes: vec![func_node],
            edges: vec![],
            kind: config::meta::pipeline::PipelineKind::User,
        };

        let result = get_destination_stream_from_pipeline(&pipeline);
        assert!(result.is_err());
    }

    #[test]
    fn test_get_destination_stream_empty_pipeline_returns_error() {
        use config::meta::pipeline::{Pipeline, components::PipelineSource};

        let pipeline = Pipeline {
            id: "p3".to_string(),
            version: 0,
            enabled: true,
            org: "org".to_string(),
            name: "test".to_string(),
            description: String::new(),
            source: PipelineSource::default(),
            nodes: vec![],
            edges: vec![],
            kind: config::meta::pipeline::PipelineKind::User,
        };

        let result = get_destination_stream_from_pipeline(&pipeline);
        assert!(result.is_err());
    }

    #[test]
    fn test_get_destination_stream_remote_only_returns_empty_ok() {
        let source_node = Node::new(
            "source".to_string(),
            NodeData::Stream(StreamParams::new("org", "input-stream", StreamType::Logs)),
            0.0,
            0.0,
            "input".to_string(),
        );
        let remote_node = Node::new(
            "remote-1".to_string(),
            NodeData::RemoteStream(RemoteStreamParams {
                org_id: "org".into(),
                destination_name: "my-remote".into(),
            }),
            100.0,
            0.0,
            "output".to_string(),
        );
        let pipeline = Pipeline {
            id: "p4".to_string(),
            version: 0,
            enabled: true,
            org: "org".to_string(),
            name: "test".to_string(),
            description: String::new(),
            source: PipelineSource::default(),
            nodes: vec![source_node, remote_node],
            edges: vec![],
            kind: config::meta::pipeline::PipelineKind::User,
        };

        // Remote-only pipeline: no local streams to ingest, but it is a valid backfill target,
        // so the function returns an empty list rather than an error.
        let result = get_destination_stream_from_pipeline(&pipeline).unwrap();
        assert!(result.is_empty());
    }

    #[test]
    fn test_get_destination_stream_mixed_returns_only_local() {
        let source_node = Node::new(
            "source".to_string(),
            NodeData::Stream(StreamParams::new("org", "input-stream", StreamType::Logs)),
            0.0,
            0.0,
            "input".to_string(),
        );
        let local_node = Node::new(
            "output-1".to_string(),
            NodeData::Stream(StreamParams::new("org", "output-stream", StreamType::Logs)),
            100.0,
            0.0,
            "output".to_string(),
        );
        let remote_node = Node::new(
            "remote-1".to_string(),
            NodeData::RemoteStream(RemoteStreamParams {
                org_id: "org".into(),
                destination_name: "my-remote".into(),
            }),
            200.0,
            0.0,
            "output".to_string(),
        );
        let pipeline = Pipeline {
            id: "p5".to_string(),
            version: 0,
            enabled: true,
            org: "org".to_string(),
            name: "test".to_string(),
            description: String::new(),
            source: PipelineSource::default(),
            nodes: vec![source_node, local_node, remote_node],
            edges: vec![],
            kind: config::meta::pipeline::PipelineKind::User,
        };

        // Mixed pipeline: only the local destination is returned; the remote destination is routed
        // inside process_batch and excluded here.
        let result = get_destination_stream_from_pipeline(&pipeline).unwrap();
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].stream_name.as_str(), "output-stream");
    }

    #[test]
    fn test_a_failed_send_ends_the_retry_cycle_at_its_last_retry() {
        for (retries, max_retries, exhausted) in [(0, 3, false), (1, 3, false), (2, 3, true)] {
            assert_eq!(
                retries_exhausted(retries, max_retries),
                exhausted,
                "{retries}/{max_retries}"
            );
        }
    }

    #[test]
    fn test_a_failed_composite_send_ends_its_cycle_at_its_last_retry() {
        let failed = Err(AlertError::SendNotificationError {
            error_message: "http 500".to_string(),
        });
        assert!(!composite_cycle_ends(&failed, 0, 3));
        assert!(composite_cycle_ends(&failed, 2, 3));
    }

    #[test]
    fn test_a_composite_partial_failure_retries_only_up_to_the_limit() {
        let partial = Ok(NotificationOutcome {
            succeeded: vec!["a".to_string()],
            failed: vec!["b".to_string()],
            ..Default::default()
        });
        assert!(!composite_cycle_ends(&partial, 0, 3));
        assert!(!composite_cycle_ends(&partial, 1, 3));
        assert!(composite_cycle_ends(&partial, 2, 3));
        let delivered = Ok(NotificationOutcome {
            succeeded: vec!["a".to_string(), "b".to_string()],
            ..Default::default()
        });
        assert!(composite_cycle_ends(&delivered, 0, 3));
    }

    #[test]
    fn test_a_composite_whose_send_fails_records_not_delivered_on_its_state() {
        use config::meta::alerts::{
            level::AlertLevel,
            state::{ROLLUP_GROUP_KEY, apply_outcome},
        };

        let committed = apply_outcome(
            "composite_1",
            ROLLUP_GROUP_KEY,
            None,
            RunOutcome::Firing,
            Some(AlertLevel::Critical),
            0,
        )
        .state
        .unwrap();
        let rewrite = |delivery| {
            composite_failed_send_update(Some(&committed), &delivery, AlertLevel::Critical, 10)
                .and_then(|update| update.state)
        };

        let failed = rewrite(Err(AlertError::SendNotificationError {
            error_message: "http 500".to_string(),
        }))
        .unwrap();
        assert_eq!(failed.last_outcome, Some(RunOutcome::NotifyFailed));
        assert_eq!(failed.firing_started_at, Some(0), "still the same firing");

        let partial = rewrite(Ok(NotificationOutcome {
            succeeded: vec!["a".to_string()],
            failed: vec!["b".to_string()],
            ..Default::default()
        }));
        assert_eq!(
            partial.and_then(|s| s.last_outcome),
            Some(RunOutcome::NotifyFailed)
        );

        let delivered = rewrite(Ok(NotificationOutcome {
            succeeded: vec!["a".to_string()],
            ..Default::default()
        }));
        assert_eq!(delivered, None);
        let no_state = composite_failed_send_update(
            None,
            &Err(AlertError::SendNotificationError {
                error_message: "http 500".to_string(),
            }),
            AlertLevel::Critical,
            10,
        );
        assert!(no_state.is_none());
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_a_marked_composites_history_rows_carry_the_siem_flag() {
        let mut definition = infra::table::entity::alert_composites::Model::default();
        assert_eq!(composite_history_siem(&definition), None);
        definition.context_attributes = Some(serde_json::json!({"siem": "false"}));
        assert_eq!(composite_history_siem(&definition), None);
        definition.context_attributes = Some(serde_json::json!({"siem": "true"}));
        assert_eq!(composite_history_siem(&definition), Some(true));
    }

    #[test]
    fn test_composite_delivery_error_for_every_send_result() {
        let delivered = Ok(NotificationOutcome {
            succeeded: vec!["slack".to_string()],
            ..Default::default()
        });
        assert_eq!(composite_delivery_error(&delivered, None), None);

        let partial = Ok(NotificationOutcome {
            succeeded: vec!["slack".to_string()],
            failed: vec!["pagerduty".to_string()],
            error_message: " pagerduty timed out ".to_string(),
            ..Default::default()
        });
        assert_eq!(
            composite_delivery_error(&partial, None).as_deref(),
            Some("pagerduty timed out")
        );

        let failed = Err(AlertError::SendNotificationError {
            error_message: "http 500".to_string(),
        });
        assert!(
            composite_delivery_error(&failed, None)
                .is_some_and(|error| error.starts_with("error sending notification for alert:"))
        );
    }

    #[test]
    fn test_composite_delivery_error_reports_a_failed_incident_notification() {
        let incident_error = || Some("slack: http 500".to_string());

        let nothing_else_sent = Ok(NotificationOutcome::default());
        assert_eq!(
            composite_delivery_error(&nothing_else_sent, incident_error()).as_deref(),
            Some("slack: http 500")
        );

        let destination_failed = Ok(NotificationOutcome {
            failed: vec!["pagerduty".to_string()],
            error_message: "pagerduty timed out".to_string(),
            ..Default::default()
        });
        assert_eq!(
            composite_delivery_error(&destination_failed, incident_error()).as_deref(),
            Some("slack: http 500; pagerduty timed out")
        );
    }

    #[test]
    fn ledger_for_level_voids_a_ledger_filled_for_another_route() {
        use config::meta::alerts::level::AlertLevel;
        let names = |n: &[&str]| n.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let mut alert = config::meta::alerts::alert::Alert::default();
        alert.destinations = names(&["slack", "pager"]);
        alert.warning_destinations = names(&["slack", "email"]);
        let data = ScheduledTriggerData {
            notified_destinations: names(&["slack"]),
            notified_destinations_level: Some(AlertLevel::Warning.to_i32()),
            ..Default::default()
        };
        // Same level: the landed destination is skipped on retry.
        assert_eq!(
            ledger_for_level(&alert, &data, Some(AlertLevel::Warning)),
            ["slack"]
        );
        // Escalated to critical: slack only got the warning, so it is owed the critical.
        assert!(ledger_for_level(&alert, &data, Some(AlertLevel::Critical)).is_empty());
        // One route for every level: a level change keeps the ledger.
        alert.warning_destinations.clear();
        assert_eq!(
            ledger_for_level(&alert, &data, Some(AlertLevel::Critical)),
            ["slack"]
        );
    }

    /// The alert list's only source for an anomaly's outcome, so the recorded
    /// value must survive alongside the anomaly timestamp written beside it.
    mod record_anomaly_outcome_tests {
        use config::meta::triggers::ScheduledTriggerData;

        use super::*;

        fn trigger_with(data: &str) -> db::scheduler::Trigger {
            db::scheduler::Trigger {
                data: data.to_string(),
                ..Default::default()
            }
        }

        #[test]
        fn records_the_outcome_onto_the_trigger_data() {
            let mut trigger = trigger_with("{}");
            record_anomaly_outcome(&mut trigger, &RunOutcome::Firing, 1_700);

            let td = ScheduledTriggerData::from_json_string(&trigger.data).unwrap();
            assert_eq!(td.last_outcome.as_deref(), Some("firing"));
            assert_eq!(td.last_outcome_at, Some(1_700));
        }

        /// The detection path writes `last_satisfied_at` immediately before
        /// this runs; losing it blanks the list's "last anomaly" column.
        #[test]
        fn preserves_the_rest_of_the_blob() {
            let td = ScheduledTriggerData {
                last_satisfied_at: Some(900),
                tolerance: 42,
                ..Default::default()
            };
            let mut trigger = trigger_with(&td.to_json_string());

            record_anomaly_outcome(&mut trigger, &RunOutcome::Normal, 1_000);

            let out = ScheduledTriggerData::from_json_string(&trigger.data).unwrap();
            assert_eq!(out.last_satisfied_at, Some(900));
            assert_eq!(out.tolerance, 42);
            assert_eq!(out.last_outcome.as_deref(), Some("normal"));
        }

        /// Defaulting here would rewrite the blob and erase `last_satisfied_at`
        /// — every 60s for an untrained config. Losing one update is cheaper.
        #[test]
        fn leaves_an_unparseable_blob_untouched() {
            let mut trigger = trigger_with("{not json");
            record_anomaly_outcome(&mut trigger, &RunOutcome::Error, 1_000);

            assert_eq!(trigger.data, "{not json");
        }

        /// An errored run and an empty one are indistinguishable on the config
        /// row, which is the whole reason the outcome is recorded.
        #[test]
        fn records_error_distinctly_from_normal() {
            let mut trigger = trigger_with("{}");
            record_anomaly_outcome(&mut trigger, &RunOutcome::Error, 1);
            assert!(trigger.data.contains("\"error\""));

            record_anomaly_outcome(&mut trigger, &RunOutcome::Normal, 2);
            assert!(trigger.data.contains("\"normal\""));
            assert!(!trigger.data.contains("\"error\""));
        }
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn a_recovery_emitted_after_its_downtime_was_cancelled_is_still_muted() {
        use config::meta::downtimes::Downtime;

        const MINUTE: i64 = 60_000_000;
        let at = |minutes: i64| 9 * 60 * MINUTE + minutes * MINUTE;
        // The org's only downtime, 09:00-10:00, cancelled at 09:30; the cancel cleared the record.
        let row: Downtime = serde_json::from_value(serde_json::json!({
            "id": "dt-1", "org": "recovery_after_cancel", "name": "deploy",
            "targets": [{ "module": "alerts", "folders": { "kind": "all" } }],
            "schedule": {
                "repeat": "none", "starts_at": at(0), "ends_at": at(60),
                "timezone": "UTC", "duration_secs": 3_600
            },
            "cancelled_at": at(30),
            "created_by": "lin", "created_at": 0, "updated_by": "lin", "updated_at": 0
        }))
        .unwrap();
        let mut alert = config::meta::alerts::alert::Alert::default();
        alert.org_id = "recovery_after_cancel".to_string();
        alert.id = Some(<svix_ksuid::Ksuid as svix_ksuid::KsuidLike>::new(
            None, None,
        ));

        // Recovered at 09:20, asked at 09:40 when `keep_firing_for` released it.
        let decision = downtime_decision_in(
            std::slice::from_ref(&row),
            &alert,
            "default",
            &[],
            at(20),
            at(40),
        )
        .await;
        assert_eq!(decision.map(|d| d.id).as_deref(), Some("dt-1"));
        // A recovery after the cancel is not muted.
        assert!(
            downtime_decision_in(&[row], &alert, "default", &[], at(35), at(40))
                .await
                .is_none()
        );
    }

    #[tokio::test]
    async fn a_run_that_matched_nothing_takes_no_downtime_decision() {
        let alert = config::meta::alerts::alert::Alert::default();
        assert!(
            downtime_decision(&alert, "default", None, now_micros())
                .await
                .is_none()
        );
    }

    #[test]
    fn a_downtime_suppression_never_starts_the_silence_window() {
        let decision = DeliveryDecision::SuppressedByDowntime("dt-1".to_string());
        assert!(!decision.should_deliver());
        assert!(!decision.resets_silence());
        assert_eq!(decision.downtime_id(), Some("dt-1"));
    }

    #[test]
    fn a_suppressed_run_opens_no_silence_window_and_keeps_its_cadence() {
        assert!(starts_silence_window(true, false, 10, false));
        assert!(
            !starts_silence_window(true, true, 10, false),
            "a suppressed run must leave next_run_at at now + frequency"
        );
        assert!(!starts_silence_window(false, false, 10, false));
        assert!(!starts_silence_window(true, false, 10, true));
    }

    #[test]
    fn a_failed_send_leaves_the_next_firing_a_retry_until_someone_is_reached() {
        assert!(
            firing_still_owed(true, false),
            "every send failed and another attempt follows"
        );
        assert!(
            firing_still_owed(true, true),
            "a partial failure is retried before its cycle ends"
        );
        assert!(
            firing_still_owed(false, false),
            "the cycle gave up with nobody reached: no silence window, so the next run fires again"
        );
        assert!(
            !firing_still_owed(false, true),
            "someone was reached, so the next firing is a new one"
        );
        // A multi-alert has no retry cycle: a group whose send failed is sent again next run.
        assert!(dispatch_counts(0, 2, 0, &["group a: boom"]).reached_nobody());
        assert!(!dispatch_counts(1, 1, 0, &["group a: boom"]).reached_nobody());
        assert!(
            !dispatch_counts(0, 0, 1, &[]).reached_nobody(),
            "nothing was sent"
        );
    }

    #[test]
    fn a_failed_cycle_that_reached_someone_counts_as_delivered() {
        assert!(
            !failed_cycle_delivered(false, &[]),
            "every send failed: no silence window, no episode"
        );
        assert!(
            failed_cycle_delivered(false, &["slack".to_string()]),
            "an earlier attempt reached slack, so repeats to it are suppressed"
        );
        assert!(
            failed_cycle_delivered(true, &[]),
            "the incident path delivered the page and only another send failed"
        );
    }

    #[test]
    fn a_pending_run_with_silence_stores_no_period_end_time() {
        // Silence 10, pending 2, no downtime: the end time is re-derived, as on main.
        assert!(!pending_stores_end_time(true, 10, false));
        assert!(pending_stores_end_time(true, 0, false));
        assert!(
            pending_stores_end_time(true, 10, true),
            "it evaluates through silence"
        );
        assert!(!pending_stores_end_time(false, 0, false));
    }

    #[test]
    fn a_suppressed_run_leaves_the_last_notified_level_alone() {
        let muted = DeliveryDecision::SuppressedByDowntime("dt-1".to_string());
        assert!(!records_delivery_state(true, &muted));
        assert!(records_delivery_state(true, &DeliveryDecision::Deliver));
        assert!(!records_delivery_state(false, &DeliveryDecision::Deliver));
    }

    #[test]
    fn the_first_run_after_the_window_delivers_without_a_cooldown() {
        use config::meta::alerts::level::{AlertLevel, delivery_decision};

        const MINUTE: i64 = 60_000_000;
        // Delivered at t=0, silence 10 min; suppressed runs to t=2h wrote no delivery state.
        let last_notified = Some(AlertLevel::Critical);
        let silenced_until = Some(10 * MINUTE);
        let after_window = 121 * MINUTE;
        let decision = delivery_decision(
            AlertLevel::Critical,
            last_notified,
            silenced_until,
            after_window,
            None,
        );
        assert_eq!(decision, DeliveryDecision::Deliver);
        let never_notified =
            delivery_decision(AlertLevel::Critical, None, None, after_window, None);
        assert!(never_notified.should_deliver());
    }

    #[test]
    fn a_refire_after_a_resolved_episode_delivers_inside_the_silence_window() {
        use config::meta::alerts::{
            level::{AlertLevel, delivery_decision},
            recovery::{EpisodeInput, apply_episode},
            state::{AlertState, apply_outcome},
        };

        const MINUTE: i64 = 60_000_000;
        let firing = |delivered: bool| -> AlertState {
            let mut s = apply_outcome(
                "alert_1",
                "",
                None,
                RunOutcome::Firing,
                Some(AlertLevel::Critical),
                0,
            )
            .state
            .unwrap();
            let input = EpisodeInput {
                delivered,
                ..EpisodeInput::undelivered(0)
            };
            apply_episode(&mut s, true, &input, 0, || "ep_1".into());
            s
        };
        let mut data = ScheduledTriggerData {
            last_notified_level: Some(AlertLevel::Critical.to_i32()),
            delivery_silenced_until: Some(20 * MINUTE),
            ..Default::default()
        };

        let delivered = firing(true);
        let (_, ends_episode) =
            single_row_close(Some(&delivered), false, Some(AlertLevel::Ok), 0, 5 * MINUTE).unwrap();
        assert!(ends_episode, "the clear resolves the delivered episode");
        data.clear_delivery();
        let refire = delivery_decision(
            AlertLevel::Critical,
            data.last_notified_level.and_then(AlertLevel::from_i32),
            data.delivery_silenced_until,
            10 * MINUTE,
            None,
        );
        assert!(refire.should_deliver(), "got {refire:?}");

        let undelivered = firing(false);
        let (_, ends_episode) = single_row_close(
            Some(&undelivered),
            false,
            Some(AlertLevel::Ok),
            0,
            5 * MINUTE,
        )
        .unwrap();
        assert!(!ends_episode, "nothing was resolved, so the silence holds");

        let held = single_row_close(
            Some(&delivered),
            false,
            Some(AlertLevel::Ok),
            600,
            5 * MINUTE,
        );
        assert_eq!(held, None, "a keep_firing_for hold has not resolved yet");
    }

    /// The trigger row's `cleared_firing_started_at` comes from this close and nothing else.
    #[test]
    fn only_the_run_that_clears_a_firing_cycle_names_the_cycles_start() {
        use config::meta::alerts::{
            level::AlertLevel,
            recovery::{EpisodeInput, apply_episode},
            state::apply_outcome,
        };

        const MINUTE: i64 = 60_000_000;
        let mut firing = apply_outcome(
            "alert_1",
            "",
            None,
            RunOutcome::Firing,
            Some(AlertLevel::Critical),
            2 * MINUTE,
        )
        .state
        .unwrap();
        let delivered = EpisodeInput {
            delivered: true,
            ..EpisodeInput::undelivered(0)
        };
        apply_episode(&mut firing, true, &delivered, 2 * MINUTE, || "ep_1".into());
        let mut cleared = firing.clone();
        cleared.firing_started_at = None;
        let start = |prev: Option<_>, fired: bool, keep_firing_for: i64| {
            single_row_close(
                prev,
                fired,
                Some(AlertLevel::Ok),
                keep_firing_for,
                5 * MINUTE,
            )
            .map(|(close, _)| close.firing_started_at)
        };
        assert_eq!(start(Some(&firing), false, 0), firing.firing_started_at);
        assert!(firing.firing_started_at.is_some());
        assert_eq!(
            start(Some(&firing), true, 0),
            None,
            "rows but no matched level is still firing"
        );
        assert_eq!(
            start(Some(&firing), false, 600),
            None,
            "held by keep_firing_for"
        );
        assert_eq!(start(Some(&cleared), false, 0), None, "no cycle was open");
        assert_eq!(start(None, false, 0), None, "never fired");
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn a_multi_alert_is_muted_at_alert_level_only_when_every_group_is() {
        let group = |host: &str| HashMap::from([("host".to_string(), host.to_string())]);
        let downtime = |id: &str| config::meta::downtimes::ActiveDowntime {
            id: id.to_string(),
            name: id.to_string(),
            ends_at: 1,
            incident_mode: Default::default(),
            ..Default::default()
        };
        let identity = [group("a"), group("b")];
        let only_a = muted_in_every_group(&identity, |dims| {
            (dims["host"] == "a").then(|| downtime("d1"))
        });
        assert!(only_a.is_none(), "host b still notifies, per group");
        let both = muted_in_every_group(&identity, |dims| {
            Some(downtime(if dims["host"] == "a" { "d1" } else { "d2" }))
        });
        assert_eq!(both.map(|d| d.id).as_deref(), Some("d1"));
        assert!(muted_in_every_group(&[], |_| Some(downtime("d1"))).is_none());
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn the_muted_mode_and_end_of_a_multi_alert_do_not_depend_on_the_first_group() {
        use config::meta::downtimes::{ActiveDowntime, IncidentMode};
        let group = |host: &str| HashMap::from([("host".to_string(), host.to_string())]);
        let per_host = |dims: &HashMap<String, String>| {
            Some(if dims["host"] == "a" {
                ActiveDowntime {
                    id: "a".to_string(),
                    name: "a".to_string(),
                    ends_at: 10,
                    incident_mode: IncidentMode::None,
                    ..Default::default()
                }
            } else {
                ActiveDowntime {
                    id: "b".to_string(),
                    name: "b".to_string(),
                    ends_at: 12,
                    incident_mode: IncidentMode::Muted,
                    ..Default::default()
                }
            })
        };
        for identity in [[group("a"), group("b")], [group("b"), group("a")]] {
            let decision = muted_in_every_group(&identity, per_host).unwrap();
            assert_eq!((decision.id.as_str(), decision.ends_at), ("b", 12));
            assert_eq!(decision.incident_mode, IncidentMode::Muted);
        }
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn incident_mode_none_correlates_no_muted_firing() {
        use config::meta::downtimes::{ActiveDowntime, IncidentMode};
        let downtime = |incident_mode| ActiveDowntime {
            id: "dt-1".to_string(),
            name: "Deploy".to_string(),
            ends_at: 1,
            incident_mode,
            ..Default::default()
        };
        assert!(correlates_muted_firing(
            true,
            true,
            &downtime(IncidentMode::Muted)
        ));
        assert!(!correlates_muted_firing(
            true,
            true,
            &downtime(IncidentMode::None)
        ));
        assert!(!correlates_muted_firing(
            false,
            true,
            &downtime(IncidentMode::Muted)
        ));
        assert!(!correlates_muted_firing(
            true,
            false,
            &downtime(IncidentMode::Muted)
        ));
        assert_eq!(
            IncidentMode::default(),
            IncidentMode::Muted,
            "an Alerts target without the field keeps today's muted incident"
        );
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn a_repeat_still_feeds_its_incident_only_when_incidents_apply() {
        assert!(correlates_repeated_firing(true, true));
        assert!(!correlates_repeated_firing(false, true));
        assert!(!correlates_repeated_firing(true, false));
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn a_page_raised_during_a_tick_rings_now_not_at_the_old_runs_next_step() {
        use config::meta::{
            alerts::priority::AlertPriority,
            oncall::{ResponderRole, SubjectRef, SubjectType},
        };
        use infra::table::oncall_responses;

        let _db = crate::alerts::rca_runs::tests::db().await;
        let org = format!("raise_{}", now_micros());
        let far = now_micros() + 3_600_000_000;
        // (the old run's next step, raised while its tick ran)
        for (n, (next, raised)) in [(Some(far), true), (None, true), (Some(far), false)]
            .into_iter()
            .enumerate()
        {
            let page = oncall_responses::open(
                &org,
                &SubjectRef::new(SubjectType::Incident, format!("inc-{n}"), 1),
                Some("shop"),
                3,
                Some("checkout stopped"),
                ResponderRole::Owner,
                oncall_responses::Provenance::default(),
            )
            .await
            .unwrap();
            let module = || db::scheduler::TriggerModule::OncallEscalation;
            db::scheduler::push(db::scheduler::Trigger {
                org: org.clone(),
                module: module(),
                module_key: page.id.clone(),
                next_run_at: page.opened_at,
                ..Default::default()
            })
            .await
            .unwrap();
            let ticking = db::scheduler::get(&org, module(), &page.id).await.unwrap();
            if raised {
                oncall_responses::raise_severity(&org, &page.id, AlertPriority::P2, now_micros())
                    .await
                    .unwrap()
                    .unwrap();
            }
            finish_oncall_tick(ticking, Some(page.current_run()), next)
                .await
                .unwrap();
            let rings = db::scheduler::get(&org, module(), &page.id).await.unwrap();
            assert_eq!(rings.next_run_at <= now_micros(), raised, "case {n}");
        }
    }

    /// The cases drive the SIEM follow-up runs, so a repeat's new entity must come back.
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn a_repeat_hands_back_the_entity_it_brought_to_its_case() {
        const HOUR: i64 = 3_600_000_000;
        let _db = crate::alerts::rca_runs::tests::db().await;
        let repeat = |automatic: bool| async move {
            let mut alert = config::meta::alerts::alert::Alert::default();
            alert.id = Some(<svix_ksuid::Ksuid as svix_ksuid::KsuidLike>::new(
                None, None,
            ));
            alert.org_id = format!("repeat_case_{automatic}_{}", now_micros());
            alert.name = "kerberoasting".to_string();
            alert.creates_incident = true;
            alert.context_attributes = Some(
                [
                    ("siem", "true"),
                    ("sigma_title", "Kerberoasting"),
                    ("sigma_level", "high"),
                ]
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .into(),
            );
            // Stored settings without a default grouping read as Automatic: one roll-up.
            if automatic {
                common::infra::config::ORGANIZATION_SETTING
                    .write()
                    .await
                    .insert(
                        format!(
                            "{}/{}",
                            db::organization::ORG_SETTINGS_KEY_PREFIX,
                            alert.org_id
                        ),
                        common::meta::organization::OrganizationSetting {
                            security_cases:
                                o2_enterprise::enterprise::security::cases::CaseSettings {
                                    default_grouping: None,
                                    ..Default::default()
                                },
                            ..Default::default()
                        },
                    );
            }
            let mut joined = Vec::new();
            for (ip, at) in [("198.51.100.7", HOUR), ("198.51.100.9", 2 * HOUR)] {
                let row = serde_json::json!({ "src_ip": ip, "_timestamp": at });
                let rows = [row.as_object().unwrap().clone()];
                let cases =
                    correlate_repeated_incident("t", &alert, &rows, at, None, None, None).await;
                joined.extend(cases.into_iter().map(|c| {
                    (
                        c.outcome.incident_id().to_string(),
                        c.entity.map(|e| e.value),
                    )
                }));
            }
            joined
        };
        let rolled = repeat(true).await;
        let case = rolled[0].0.clone();
        assert_eq!(
            rolled,
            [
                (case.clone(), Some("198.51.100.7".to_string())),
                (case, Some("198.51.100.9".to_string())),
            ],
            "an Automatic org lists both addresses on the detection's roll-up"
        );
        // An org without stored settings groups by entity (20-case-grouping.md, decision 2).
        let own = repeat(false).await;
        let entities: Vec<_> = own.iter().map(|(_, e)| e.clone()).collect();
        assert_eq!(
            entities,
            [
                Some("198.51.100.7".to_string()),
                Some("198.51.100.9".to_string())
            ]
        );
        assert_ne!(own[0].0, own[1].0, "each address gets its own case");
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn only_an_unsuppressed_matched_run_clears_the_recorded_mute() {
        assert!(clears_recorded_mute(&RunOutcome::Firing));
        assert!(clears_recorded_mute(&RunOutcome::NotifyFailed));
        assert!(!clears_recorded_mute(&RunOutcome::Pending));
        assert!(!clears_recorded_mute(&RunOutcome::Suppressed));
        assert!(!clears_recorded_mute(&RunOutcome::Normal));
        assert!(!clears_recorded_mute(&RunOutcome::Skipped));
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn a_pending_run_inside_a_window_keeps_the_recorded_mute() {
        // Suppressed records the mute, Normal withholds the recovery, then the alert matches again.
        let mut recorded = None;
        let mut escalations_closed = 0;
        for outcome in [
            RunOutcome::Suppressed,
            RunOutcome::Normal,
            RunOutcome::Pending,
        ] {
            if matches!(outcome, RunOutcome::Suppressed) {
                recorded = Some("d1");
            }
            // As `clear_recorded_mute`: a cleared record recovers the muted on-call escalations.
            if clears_recorded_mute(&outcome) && recorded.take().is_some() {
                escalations_closed += 1;
            }
        }
        assert_eq!(recorded, Some("d1"));
        assert_eq!(escalations_closed, 0);
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn a_firing_after_an_ended_one_time_window_still_clears_its_mute() {
        let ended: config::meta::downtimes::Downtime = serde_json::from_value(serde_json::json!({
            "id": "d1",
            "org": "acme",
            "name": "deploy",
            "targets": [{"module": "alerts", "folders": {"kind": "all"}}],
            "schedule": {
                "repeat": "none",
                "starts_at": 0,
                "ends_at": 3_600_000_000_i64,
                "timezone": "UTC",
                "duration_secs": 3600,
                "weekdays": []
            },
            "created_by": "lin",
            "created_at": 0,
            "updated_by": "lin",
            "updated_at": 0
        }))
        .unwrap();
        let rows = std::slice::from_ref(&ended);
        let now = 2 * 3_600_000_000_i64;
        assert!(!crate::alerts::downtimes::enterprise::any_live_target(
            rows,
            config::meta::downtimes::TargetModule::Alerts,
            now
        ));
        assert!(mute_may_linger(rows));
        let mut cancelled = ended;
        cancelled.cancelled_at = Some(1);
        assert!(!mute_may_linger(&[cancelled]));
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn a_muted_anomaly_run_still_counts_as_a_detection_that_ran() {
        assert!(detection_ran(&RunOutcome::Suppressed));
        assert!(detection_ran(&RunOutcome::Firing));
        assert!(detection_ran(&RunOutcome::NotifyFailed));
        assert!(detection_ran(&RunOutcome::Normal));
        assert!(!detection_ran(&RunOutcome::Error));
    }

    #[test]
    fn a_muted_run_still_counts_toward_the_pending_period() {
        use config::meta::alerts::state::{ROLLUP_GROUP_KEY, apply_outcome};

        const MINUTE: i64 = 60_000_000;
        let mut alert = config::meta::alerts::alert::Alert::default();
        alert.pending_period_sec = 120;
        let rows = [json::json!({ "value": 1 }).as_object().cloned().unwrap()];
        let run = |prev: Option<&config::meta::alerts::state::AlertState>, at: i64| {
            let pending = holds_pending(&alert, prev, Some(&rows), at);
            let outcome = if pending {
                RunOutcome::Pending
            } else {
                RunOutcome::Firing
            };
            let state = apply_outcome("a1", ROLLUP_GROUP_KEY, prev, outcome, None, at).state;
            (pending, state)
        };
        // Run 1 falls inside the window; the pending check runs before the downtime decision.
        let (pending, state) = run(None, 0);
        assert!(pending, "run 1 is pending, muted or not");
        let (pending, state) = run(state.as_ref(), MINUTE);
        assert!(pending, "run 2, after the window, still waits");
        let (pending, _) = run(state.as_ref(), 2 * MINUTE);
        assert!(!pending, "run 3 pages");

        let fired = apply_outcome("a1", ROLLUP_GROUP_KEY, None, RunOutcome::Firing, None, 0).state;
        assert!(!holds_pending(&alert, fired.as_ref(), Some(&rows), MINUTE));
        assert!(!holds_pending(&alert, None, None, 0));
        alert.pending_period_sec = 0;
        assert!(!holds_pending(&alert, None, Some(&rows), 0));
    }

    #[test]
    fn a_composite_with_downtimes_off_is_never_suppressed() {
        let definition = infra::table::entity::alert_composites::Model {
            id: "2f9K".to_string(),
            org: "default".to_string(),
            folder_id: "default".to_string(),
            name: "c".to_string(),
            description: None,
            expression: "{a}".to_string(),
            warning_counts_as_firing: false,
            stale_child_policy: 0,
            destinations: serde_json::json!([]),
            template: None,
            context_attributes: None,
            enabled: true,
            silence_seconds: 0,
            creates_incident: false,
            priority: None,
            tags: Some(serde_json::json!(["service:payments"])),
            owner: None,
            last_edited_by: None,
            updated_at: None,
            evaluation_generation: 0,
            pending_period_sec: 0,
            incident_title_template: None,
        };
        assert!(composite_downtime(&definition, now_micros()).is_none());

        let definition = infra::table::entity::alert_composites::Model {
            incident_title_template: Some("{alert_name}: {composite_expression}".to_string()),
            ..definition
        };
        assert_eq!(
            crate::alerts::composite::notification_alert(&definition)
                .incident_title_template
                .as_deref(),
            Some("{alert_name}: {composite_expression}")
        );
    }

    /// A lost claim and an ineligible row judged nothing, so neither can read as Normal.
    #[cfg(feature = "enterprise")]
    #[test]
    fn anomaly_run_status_matches_the_scheduled_mapping() {
        use o2_enterprise::enterprise::anomaly_detection::scheduler::DetectionRunOutcome;
        let run = |gate_passed, notify_failed, claim_lost, ineligible| DetectionRunOutcome {
            anomaly_count: 0,
            gate_passed,
            notify_failed,
            notify_error: None,
            claim_lost,
            ineligible,
            suppressed_by: None,
        };
        assert_eq!(
            anomaly_run_status(&run(true, true, true, false)),
            RunOutcome::Skipped
        );
        assert_eq!(
            anomaly_run_status(&run(true, false, false, true)),
            RunOutcome::Skipped
        );
        assert_eq!(
            anomaly_run_status(&run(true, true, false, false)),
            RunOutcome::NotifyFailed
        );
        assert_eq!(
            anomaly_run_status(&run(true, false, false, false)),
            RunOutcome::Firing
        );
        assert_eq!(
            anomaly_run_status(&run(false, false, false, false)),
            RunOutcome::Normal
        );
        let muted = DetectionRunOutcome {
            suppressed_by: Some("dt-1".to_string()),
            ..run(true, false, false, false)
        };
        assert_eq!(anomaly_run_status(&muted), RunOutcome::Suppressed);
    }

    #[cfg(feature = "enterprise")]
    fn service_groups() -> Vec<config::meta::correlation::FieldAlias> {
        vec![config::meta::correlation::FieldAlias {
            id: "service".to_string(),
            display: "Service".to_string(),
            group: None,
            fields: vec!["service".to_string()],
            is_workload_type: false,
            is_location: false,
        }]
    }

    #[cfg(feature = "enterprise")]
    fn service_row(service: &str, value: i64) -> config::utils::json::Map<String, json::Value> {
        json::json!({ "service": service, "value": value })
            .as_object()
            .cloned()
            .unwrap()
    }

    /// The decision `downtime_decision`, `realtime_downtime` and `entry_downtime` take.
    #[cfg(feature = "enterprise")]
    fn run_downtime(
        alert: &config::meta::alerts::alert::Alert,
        rows: &[config::utils::json::Map<String, json::Value>],
        muted: &[&str],
    ) -> Option<String> {
        let identity: Vec<HashMap<String, String>> =
            identities_by_key(alert, rows, &service_groups())
                .into_iter()
                .map(|(_, dims)| dims)
                .collect();
        muted_in_every_group(&identity, |dims| {
            let service = dims.get("service")?;
            muted
                .contains(&service.as_str())
                .then(|| config::meta::downtimes::ActiveDowntime {
                    id: format!("dt-{service}"),
                    name: service.clone(),
                    ends_at: 1,
                    incident_mode: Default::default(),
                    ..Default::default()
                })
        })
        .map(|d| d.id)
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn a_batch_with_one_unmuted_service_is_not_suppressed_in_either_order() {
        let alert = config::meta::alerts::alert::Alert::default();
        let payments_first = [service_row("payments", 1), service_row("checkout", 1)];
        let checkout_first = [service_row("checkout", 1), service_row("payments", 1)];
        assert_eq!(run_downtime(&alert, &payments_first, &["payments"]), None);
        assert_eq!(run_downtime(&alert, &checkout_first, &["payments"]), None);
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn a_batch_whose_every_service_is_muted_is_suppressed() {
        let alert = config::meta::alerts::alert::Alert::default();
        let rows = [service_row("payments", 1), service_row("checkout", 1)];
        assert_eq!(
            run_downtime(&alert, &rows, &["payments", "checkout"]).as_deref(),
            Some("dt-payments")
        );
        assert_eq!(
            run_downtime(&alert, &rows[..1], &["payments"]).as_deref(),
            Some("dt-payments")
        );
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn a_promql_multi_alert_with_one_unmuted_series_is_not_suppressed() {
        let mut alert = config::meta::alerts::alert::Alert::default();
        alert.query_condition.query_type = config::meta::alerts::QueryType::PromQL;
        alert.query_condition.promql_multi_alert = true;
        let rows = [service_row("payments", 1), service_row("checkout", 2)];
        assert_eq!(identities_by_key(&alert, &rows, &service_groups()).len(), 2);
        assert_eq!(run_downtime(&alert, &rows, &["payments"]), None);
        assert_eq!(run_downtime(&alert, &rows, &["checkout"]), None);
        assert!(run_downtime(&alert, &rows, &["payments", "checkout"]).is_some());
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn a_promql_multi_alert_with_a_muted_first_series_pages_only_the_unmuted_series() {
        let mut alert = config::meta::alerts::alert::Alert::default();
        alert.query_condition.query_type = config::meta::alerts::QueryType::PromQL;
        alert.query_condition.promql_multi_alert = true;
        let rows = [service_row("checkout", 1), service_row("payments", 2)];
        let identities = || -> Vec<HashMap<String, String>> {
            identities_by_key(&alert, &rows, &service_groups())
                .into_iter()
                .map(|(_, dims)| dims)
                .collect()
        };
        let first_row = vec![identities()[0].clone()];
        let muted_first = first_row[0]["service"].clone();
        let paged = unmuted_maps(first_row.clone(), identities(), |dims| {
            dims["service"] == muted_first
        });
        assert_eq!(paged.len(), 1);
        assert_ne!(paged[0]["service"], muted_first);
        let unmuted = unmuted_maps(first_row.clone(), identities(), |_| false);
        assert_eq!(unmuted, first_row, "nothing muted keeps the on-call maps");
        assert!(unmuted_maps(first_row, identities(), |_| true).is_empty());
    }

    /// `entry_downtime` reads every row of a grouped-flush entry, not the first.
    #[cfg(feature = "enterprise")]
    #[test]
    fn a_grouped_flush_entry_with_mixed_rows_is_not_dropped() {
        let mut alert = config::meta::alerts::alert::Alert::default();
        alert.is_real_time = true;
        let rows = vec![
            service_row("payments", 1),
            service_row("payments", 2),
            service_row("checkout", 3),
        ];
        assert_eq!(run_downtime(&alert, &rows, &["payments"]), None);
    }

    fn sql_multi_alert() -> config::meta::alerts::alert::Alert {
        let mut sql = config::meta::alerts::alert::Alert::default();
        sql.query_condition.aggregation = Some(config::meta::alerts::Aggregation {
            group_by: Some(vec!["service".to_string()]),
            function: config::meta::alerts::AggFunction::Avg,
            having: config::meta::alerts::Condition {
                column: "value".to_string(),
                operator: config::meta::alerts::Operator::GreaterThan,
                value: json::json!(0),
                ignore_case: false,
                case_insensitive: None,
            },
            warning_value: None,
            multi_alert: true,
        });
        sql
    }

    #[test]
    fn only_a_multi_alert_leaves_its_clear_to_the_groups() {
        let plain = config::meta::alerts::alert::Alert::default();
        let multi = sql_multi_alert();
        let mut group_by = sql_multi_alert();
        group_by
            .query_condition
            .aggregation
            .as_mut()
            .unwrap()
            .multi_alert = false;
        let mut promql = config::meta::alerts::alert::Alert::default();
        promql.query_condition.query_type = config::meta::alerts::QueryType::PromQL;
        promql.query_condition.promql_multi_alert = true;
        for (alert, single_row) in [
            (&plain, true),
            (&group_by, true),
            (&multi, false),
            (&promql, false),
        ] {
            assert_eq!(
                closes_single_row_cycle(&alert.query_condition),
                single_row,
                "{:?}",
                alert.query_condition.aggregation
            );
        }
    }

    /// `dispatch_per_group` and `unmuted_group_rows` look a row's group up under this key.
    #[cfg(feature = "enterprise")]
    #[test]
    fn every_multi_alert_row_finds_its_group_identity() {
        let mut promql = config::meta::alerts::alert::Alert::default();
        promql.query_condition.query_type = config::meta::alerts::QueryType::PromQL;
        promql.query_condition.promql_multi_alert = true;
        let sql = sql_multi_alert();
        let rows = [service_row("payments", 1), service_row("checkout", 2)];
        for alert in [&promql, &sql] {
            let identities: HashMap<String, HashMap<String, String>> =
                identities_by_key(alert, &rows, &service_groups())
                    .into_iter()
                    .collect();
            let group_by = alert_group_by(alert);
            for row in &rows {
                let dims = &identities[&downtime_row_key(alert, &group_by, row)];
                assert_eq!(
                    dims.get("service"),
                    row["service"].as_str().map(str::to_string).as_ref()
                );
            }
        }
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn an_slo_alert_is_matched_on_its_slo_dimensions_not_its_rows() {
        let mut alert = config::meta::alerts::alert::Alert::default();
        alert.org_id = "acme".to_string();
        alert.query_condition.slo_condition = Some(SloCondition {
            slo_id: "slo-1".to_string(),
            kind: SloAlertKind::ErrorBudget,
            operator: Operator::GreaterThan,
            critical: 10.0,
            warning: None,
            long_window_secs: None,
            short_window_secs: None,
            multi_alert: false,
        });
        assert_eq!(identity_slo(&alert), Some("slo-1"));
        alert.query_condition.slo_condition = None;
        assert_eq!(identity_slo(&alert), None);
    }

    /// Result order opposite to group-key order must not hand one group's mode to another.
    #[cfg(feature = "enterprise")]
    #[test]
    fn each_muted_group_correlates_under_its_own_incident_mode() {
        use config::meta::downtimes::{ActiveDowntime, IncidentMode};
        let alert = sql_multi_alert();
        let group_by = alert_group_by(&alert);
        let mut rows = [service_row("payments", 1), service_row("checkout", 2)];
        let key = |row: &config::utils::json::Map<String, json::Value>| {
            downtime_row_key(&alert, &group_by, row)
        };
        if key(&rows[0]) < key(&rows[1]) {
            rows.swap(0, 1);
        }
        let keys: Vec<String> = identities_by_key(&alert, &rows, &service_groups())
            .into_iter()
            .map(|(key, _)| key)
            .collect();
        assert_eq!(
            keys[0],
            key(&rows[1]),
            "the first result row is the last group"
        );
        let first = rows[0]["service"].as_str().unwrap().to_string();
        let downtime = |service: &str, incident_mode| ActiveDowntime {
            id: format!("dt-{service}"),
            name: service.to_string(),
            ends_at: 1,
            incident_mode,
            ..Default::default()
        };
        let modes = |first_mode, other_mode| {
            let first = first.clone();
            move |row: &config::utils::json::Map<String, json::Value>| {
                let service = row["service"].as_str().unwrap();
                let mode = if service == first {
                    first_mode
                } else {
                    other_mode
                };
                Some(downtime(service, mode))
            }
        };
        let other = rows[1]["service"].as_str().unwrap();

        let (kept, chosen) =
            keep_muted_incident_rows(&rows, modes(IncidentMode::None, IncidentMode::Muted))
                .unwrap();
        assert_eq!(
            kept,
            vec![rows[1].clone()],
            "the none group opens no incident"
        );
        assert_eq!(chosen.id, format!("dt-{other}"));

        let (kept, chosen) =
            keep_muted_incident_rows(&rows, modes(IncidentMode::Muted, IncidentMode::None))
                .unwrap();
        assert_eq!(
            kept,
            vec![rows[0].clone()],
            "the muted group still correlates"
        );
        assert_eq!(chosen.id, format!("dt-{first}"));

        assert!(
            keep_muted_incident_rows(&rows, modes(IncidentMode::None, IncidentMode::None))
                .is_none()
        );
        let (kept, _) =
            keep_muted_incident_rows(&rows, modes(IncidentMode::Muted, IncidentMode::Muted))
                .unwrap();
        assert_eq!(kept.len(), 2);
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_failed_incident_page_marks_the_record_but_keeps_the_alert_state() {
        let mut fired = TriggerData {
            status: RunOutcome::Firing,
            ..Default::default()
        };
        let kept = record_incident_notify_failure(&mut fired, "slack: http 500".to_string());
        assert_eq!(kept, RunOutcome::Firing);
        assert_eq!(fired.status, RunOutcome::NotifyFailed);
        assert_eq!(fired.error.as_deref(), Some("slack: http 500"));

        let mut send_failed = TriggerData {
            status: RunOutcome::NotifyFailed,
            error: Some("pagerduty x failed".to_string()),
            ..Default::default()
        };
        let kept = record_incident_notify_failure(&mut send_failed, "slack: http 500".to_string());
        assert_eq!(kept, RunOutcome::NotifyFailed);
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn an_unlicensed_page_is_recorded_in_alert_history() {
        use o2_enterprise::enterprise::oncall::escalation::UNLICENSED_PAGE_REASON;

        use crate::alerts::alert::with_unlicensed_page_reason;

        assert_eq!(with_unlicensed_page_reason(None, None), None);
        let mut fired = TriggerData {
            status: RunOutcome::Firing,
            ..Default::default()
        };
        let error = with_unlicensed_page_reason(None, Some(UNLICENSED_PAGE_REASON)).unwrap();
        let kept = record_incident_notify_failure(&mut fired, error);
        assert_eq!(kept, RunOutcome::Firing);
        assert_eq!(fired.status, RunOutcome::NotifyFailed);
        assert_eq!(fired.error.as_deref(), Some(UNLICENSED_PAGE_REASON));

        let both = with_unlicensed_page_reason(
            Some("slack: http 500".to_string()),
            Some(UNLICENSED_PAGE_REASON),
        );
        assert_eq!(
            both.as_deref(),
            Some(format!("slack: http 500; {UNLICENSED_PAGE_REASON}").as_str())
        );
    }

    const PARK_NOW: i64 = 10_000_000_000;
    const PARK_DELETED_AT: i64 = PARK_NOW - 90 * 60 * 1_000_000;

    /// Runs `park_with` on canned inputs; returns its result and each `next_run_at` it set.
    async fn park_runs(
        org: Result<(String, Option<i64>), infra::errors::Error>,
        active: Result<bool, infra::errors::Error>,
    ) -> (Result<bool, anyhow::Error>, Vec<i64>) {
        park_runs_as(db::scheduler::TriggerModule::Alert, org, active).await
    }

    async fn park_runs_as(
        module: db::scheduler::TriggerModule,
        org: Result<(String, Option<i64>), infra::errors::Error>,
        active: Result<bool, infra::errors::Error>,
    ) -> (Result<bool, anyhow::Error>, Vec<i64>) {
        let written = std::sync::Mutex::new(Vec::new());
        let trigger = db::scheduler::Trigger {
            org: "park-org".to_string(),
            module,
            next_run_at: PARK_NOW - 1,
            ..Default::default()
        };
        let parked = park_with(
            &trigger,
            PARK_NOW,
            async { org },
            |parked: db::scheduler::Trigger, now| {
                let written = &written;
                async move {
                    assert_eq!(written.lock().unwrap().last(), Some(&parked.next_run_at));
                    if *active.as_ref().unwrap_or(&false) {
                        written.lock().unwrap().push(now);
                    }
                    active
                }
            },
            |t: db::scheduler::Trigger| {
                written.lock().unwrap().push(t.next_run_at);
                async { Ok(()) }
            },
        )
        .await;
        (parked, written.into_inner().unwrap())
    }

    fn pending_row() -> Result<(String, Option<i64>), infra::errors::Error> {
        Ok(("pending_deletion".to_string(), Some(PARK_DELETED_AT)))
    }

    fn db_down() -> infra::errors::Error {
        infra::errors::Error::Message("db down".to_string())
    }

    #[tokio::test]
    async fn test_active_org_runs_its_trigger_unparked() {
        let (parked, written) = park_runs(Ok(("active".to_string(), None)), Ok(false)).await;
        assert!(!parked.unwrap());
        assert!(written.is_empty(), "{written:?}");
    }

    #[tokio::test]
    async fn test_blocked_org_parks_on_its_deletion_grid() {
        let (parked, written) = park_runs(pending_row(), Ok(false)).await;
        assert!(parked.unwrap());
        let grid = crate::org_cleanup::parked_run_at(Some(PARK_DELETED_AT), PARK_NOW);
        assert_eq!(written, vec![grid]);
    }

    #[tokio::test]
    async fn test_resurrect_during_parking_releases_the_trigger() {
        let (parked, written) = park_runs(pending_row(), Ok(true)).await;
        assert!(parked.unwrap());
        assert_eq!(written.last(), Some(&PARK_NOW), "{written:?}");
    }

    #[tokio::test]
    async fn test_unreadable_org_row_rechecks_the_trigger_within_a_minute() {
        let (parked, written) = park_runs(Err(db_down()), Ok(true)).await;
        assert!(parked.unwrap());
        assert_eq!(written, vec![PARK_NOW + UNREADABLE_ORG_RECHECK_MICROS]);
    }

    #[tokio::test]
    async fn test_claim_module_waits_for_its_grid_slot_instead_of_a_rerelease() {
        use db::scheduler::TriggerModule::{AlertCalibration, CompositeAlert};
        let grid = crate::org_cleanup::parked_run_at(Some(PARK_DELETED_AT), PARK_NOW);
        for module in [CompositeAlert, AlertCalibration] {
            let (parked, written) = park_runs_as(module.clone(), pending_row(), Ok(true)).await;
            assert!(parked.unwrap());
            assert_eq!(written, vec![grid], "{module:?} after a racing resurrect");
            let (parked, written) =
                park_runs_as(module.clone(), pending_row(), Err(db_down())).await;
            assert!(parked.unwrap());
            assert_eq!(written, vec![grid], "{module:?} after a failed re-read");
        }
    }

    #[tokio::test]
    async fn test_non_claim_module_is_released_after_a_racing_resurrect() {
        let grid = crate::org_cleanup::parked_run_at(Some(PARK_DELETED_AT), PARK_NOW);
        let (parked, written) = park_runs(pending_row(), Ok(true)).await;
        assert!(parked.unwrap());
        assert_eq!(written, vec![grid, PARK_NOW]);
    }

    #[tokio::test]
    async fn test_failed_status_reread_rechecks_the_parked_trigger_within_a_minute() {
        let (parked, written) = park_runs(pending_row(), Err(db_down())).await;
        assert!(parked.expect("a failed re-read must not fail the trigger"));
        assert_eq!(
            written.last(),
            Some(&(PARK_NOW + UNREADABLE_ORG_RECHECK_MICROS)),
            "{written:?}"
        );
    }

    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn test_an_oss_build_deletes_the_autoobserve_row_it_cannot_run() {
        let cfg = config::get_config();
        if !(cfg.common.meta_store.is_empty() || cfg.common.meta_store == "sqlite") {
            return;
        }
        std::fs::create_dir_all(&cfg.common.data_db_dir).unwrap();
        infra::scheduler::init().await.unwrap();
        let module = db::scheduler::TriggerModule::AutoObserve;
        let org = format!("ao_stub_{}", now_micros());
        let row = db::scheduler::Trigger {
            org: org.clone(),
            module: module.clone(),
            module_key: "engine".to_string(),
            next_run_at: 1,
            ..Default::default()
        };
        infra::scheduler::push(row.clone()).await.unwrap();
        assert!(
            infra::scheduler::get(&org, module.clone(), "engine")
                .await
                .is_ok()
        );
        handle_triggers("t", row).await.unwrap();
        assert!(infra::scheduler::get(&org, module, "engine").await.is_err());
    }

    /// Stores an enabled composite over `children` and returns its claimed scheduler job.
    async fn claimed_composite(
        org: &str,
        id: &str,
        expression: String,
        children: &[(&str, infra::table::alert_composites::ChildKind)],
    ) -> db::scheduler::Trigger {
        use infra::table::entity::{alert_composite_children, alert_composites};
        use sea_orm::{ActiveModelTrait, ActiveValue::Set};

        let definition = alert_composites::Model {
            id: id.to_string(),
            org: org.to_string(),
            folder_id: "default".to_string(),
            name: id.to_string(),
            expression,
            destinations: serde_json::json!([]),
            enabled: true,
            ..Default::default()
        };
        let rows = children
            .iter()
            .enumerate()
            .map(
                |(order, (child, kind))| alert_composite_children::ActiveModel {
                    composite_id: Set(id.to_string()),
                    child_alert_id: Set(child.to_string()),
                    child_kind: Set(*kind as i16),
                    display_order: Set(order as i32),
                },
            )
            .collect();
        infra::table::alert_composites::create_with_children(
            infra::db::get_orm_client_rw().await,
            alert_composites::ActiveModel::from(definition).reset_all(),
            rows,
        )
        .await
        .unwrap();
        let module = db::scheduler::TriggerModule::CompositeAlert;
        infra::scheduler::push(db::scheduler::Trigger {
            org: org.to_string(),
            module: module.clone(),
            module_key: id.to_string(),
            next_run_at: 1,
            ..Default::default()
        })
        .await
        .unwrap();
        let status = db::scheduler::TriggerStatus::Processing;
        infra::scheduler::update_status(org, module.clone(), id, status, 0, None)
            .await
            .unwrap();
        infra::scheduler::get(org, module, id).await.unwrap()
    }

    #[tokio::test]
    async fn a_composite_with_a_composite_child_is_paused_and_an_ordinary_one_evaluates() {
        use config::meta::alerts::state::ROLLUP_GROUP_KEY;
        use infra::table::alert_composites::ChildKind;
        use svix_ksuid::KsuidLike;

        let Some(alert) = stored_host_alert("composite_nesting", &[], 0).await else {
            return;
        };
        let org = alert.org_id.as_str();
        let child = alert.id.unwrap().to_string();
        let new_id = || svix_ksuid::Ksuid::new(None, None).to_string();
        let (plain, legacy) = (new_id(), new_id());
        #[cfg(feature = "enterprise")]
        let capture = audit::capture_changes();
        #[cfg(feature = "enterprise")]
        let pauses = || {
            let rows = capture.take().into_iter().map(|row| row.v2);
            rows.filter(|row| row.action == Some(config::meta::audit::ChangeAction::Pause))
                .filter_map(|row| Some((row.object_type?, row.object_id?, row.reason?)))
                .collect::<Vec<_>>()
        };

        let job = claimed_composite(
            org,
            &plain,
            format!("{{{child}}}"),
            &[(&child, ChildKind::Alert)],
        )
        .await;
        handle_composite_alert_trigger("t", job).await.unwrap();
        let rollup = infra::table::alert_states::get(&plain, ROLLUP_GROUP_KEY).await;
        assert!(rollup.unwrap().is_some(), "an ordinary composite evaluates");
        #[cfg(feature = "enterprise")]
        assert_eq!(pauses(), [], "an ordinary composite is not paused");

        let job = claimed_composite(
            org,
            &legacy,
            format!("{{{plain}}} && {{{child}}}"),
            &[(&plain, ChildKind::Composite), (&child, ChildKind::Alert)],
        )
        .await;
        handle_composite_alert_trigger("t", job).await.unwrap();
        let stored = infra::table::alert_composites::get_by_id(
            infra::db::get_orm_client_rw().await,
            org,
            &legacy,
        )
        .await
        .unwrap()
        .expect("a paused composite is kept");
        assert!(!stored.definition.enabled, "a nested composite is paused");
        #[cfg(feature = "enterprise")]
        assert_eq!(
            pauses(),
            [(
                "composite_alert".to_string(),
                legacy.clone(),
                "references another composite, which can no longer run".to_string()
            )]
        );
        let module = db::scheduler::TriggerModule::CompositeAlert;
        let job = infra::scheduler::get(org, module, &legacy).await;
        assert!(job.is_err(), "a paused composite is never scheduled again");
        let rollup = infra::table::alert_states::get(&legacy, ROLLUP_GROUP_KEY).await;
        assert!(rollup.unwrap().is_none(), "a paused run writes no state");
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn a_scheduler_pause_is_recorded_only_when_its_write_landed() {
        use config::meta::{audit::ChangeAction, pipeline::Pipeline};
        use svix_ksuid::KsuidLike;

        let Some(alert) = stored_host_alert("scheduler_pause", &[], 0).await else {
            return;
        };
        let org = alert.org_id.clone();
        let alert_id = alert.id.unwrap().to_string();
        let mut gone = alert.clone();
        gone.id = Some(svix_ksuid::Ksuid::new(None, None));
        let pipeline = Pipeline {
            id: format!("pause_{}", now_micros()),
            version: 1,
            enabled: true,
            org: org.clone(),
            name: "pause".to_string(),
            description: String::new(),
            source: PipelineSource::Scheduled(DerivedStream::default()),
            nodes: vec![],
            edges: vec![],
            kind: config::meta::pipeline::PipelineKind::User,
        };
        infra::pipeline::put(&pipeline).await.unwrap();

        let capture = audit::capture_changes();
        let retries = "evaluation failed 3 times";
        let trial = "free trial expired";
        assert!(pause_alert(&org, &alert_id, alert, retries).await.is_ok());
        assert!(pause_alert(&org, "gone", gone, trial).await.is_err());
        assert!(pause_pipeline(&org, &pipeline.id, trial).await.is_ok());
        assert!(pause_pipeline(&org, "gone", trial).await.is_err());
        let rows: Vec<_> = capture
            .take()
            .into_iter()
            .map(|row| row.v2)
            .map(|row| (row.object_type, row.object_id, row.action, row.reason))
            .collect();
        let pause = |kind: &str, id: &str, reason: &str| {
            let (kind, id, reason) = (kind.into(), id.into(), reason.into());
            (
                Some(kind),
                Some(id),
                Some(ChangeAction::Pause),
                Some(reason),
            )
        };
        let want = [
            pause("alert", &alert_id, retries),
            pause("pipeline", &pipeline.id, trial),
        ];
        assert_eq!(rows, want);
    }

    /// 2026-11-16 at `h:m:s` UTC, in microseconds.
    fn nov16_micros(h: u32, m: u32, s: u32) -> i64 {
        chrono::NaiveDate::from_ymd_opt(2026, 11, 16)
            .unwrap()
            .and_hms_opt(h, m, s)
            .unwrap()
            .and_utc()
            .timestamp_micros()
    }

    fn cron_condition(cron: &str) -> TriggerCondition {
        TriggerCondition {
            frequency_type: config::meta::alerts::FrequencyType::Cron,
            cron: cron.to_string(),
            period: 2,
            ..Default::default()
        }
    }

    /// The window end the derived stream handler searches to, after the minute cut.
    fn aligned_cron_end(tc: &TriggerCondition, t0: i64, supposed_to_be_run_at: i64) -> i64 {
        let end = cron_window_end(tc, 0, t0, supposed_to_be_run_at).unwrap();
        TriggerCondition::align_time(end, 0, None, None)
    }

    #[test]
    fn cron_with_seconds_moves_the_window_forward_on_every_run() {
        let tc = cron_condition("7 */2 * * * *");
        // The first run (no cursor) searched 09:30:00 to 09:32:00.
        let mut t0 = nov16_micros(9, 32, 0);
        for (run_at, want_end) in [
            (nov16_micros(9, 34, 7), nov16_micros(9, 34, 0)),
            (nov16_micros(9, 36, 7), nov16_micros(9, 36, 0)),
        ] {
            let end = aligned_cron_end(&tc, t0, run_at);
            assert_eq!(end, want_end);
            assert!(t0 < end, "the window must not be empty");
            t0 = end;
        }
    }

    #[test]
    fn cron_with_seconds_recovers_a_stalled_cursor() {
        let tc = cron_condition("7 */2 * * * *");
        // A trigger stalled today keeps the cursor at 09:32:00 while runs go on.
        let end = aligned_cron_end(&tc, nov16_micros(9, 32, 0), nov16_micros(10, 0, 7));
        assert_eq!(end, nov16_micros(9, 34, 0));
    }

    #[test]
    fn cron_with_seconds_and_delay_gets_a_window() {
        let tc = cron_condition("7 */2 * * * *");
        // Run at 09:34:07 with a 2 minute delay.
        let end = aligned_cron_end(&tc, nov16_micros(9, 30, 0), nov16_micros(9, 32, 7));
        assert_eq!(end, nov16_micros(9, 32, 0));
    }

    #[test]
    fn cron_with_zero_seconds_is_unchanged() {
        let tc = cron_condition("0 */2 * * * *");
        let mut t0 = nov16_micros(9, 32, 0);
        for run_at in [
            nov16_micros(9, 34, 0),
            nov16_micros(9, 36, 0),
            nov16_micros(10, 0, 0),
        ] {
            let before = std::cmp::min(
                run_at,
                tc.get_next_trigger_time(false, 0, false, Some(t0)).unwrap(),
            );
            let end = cron_window_end(&tc, 0, t0, run_at).unwrap();
            assert_eq!(end, before);
            assert_eq!(
                TriggerCondition::align_time(end, 0, None, None),
                t0 + second_micros(120)
            );
            t0 = end;
        }
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn a_siem_detection_marks_every_run_row_it_publishes() {
        let marked = siem_marked(TriggerData::default(), true);
        assert_eq!(marked.siem, Some(true));
        assert_eq!(siem_marked(TriggerData::default(), false).siem, None);
        let source = include_str!("handlers.rs");
        let start = source.find("async fn handle_alert_triggers(").unwrap();
        let body = &source[start..];
        let body = &body[..body[1..].find("\nasync fn ").unwrap()];
        let after_load = &body[body.find("let publish_run").unwrap()..];
        // Only the marker closure itself may publish once the alert is known.
        assert_eq!(after_load.matches("publish_triggers_usage(").count(), 1);
        assert!(after_load.matches("publish_run(").count() >= 5);
    }
}
