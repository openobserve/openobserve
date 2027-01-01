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

//! Subsystems used to decide independently that an alert had got better; they are consumers now.
//! Best effort: the episode is already committed, so a failure costs a message, not the record.

#[cfg(feature = "enterprise")]
use config::meta::downtimes::TargetModule;
use config::meta::{
    alerts::{alert::Alert, recovery::RecoveryEvent, state::AlertState},
    self_reporting::usage::{RunOutcome, TriggerData, TriggerDataType},
};

/// A clear run this long after the last window still closes the mute that window recorded.
#[cfg(feature = "enterprise")]
const RECORDED_MUTE_GRACE_MICROS: i64 = 24 * 3_600 * 1_000_000;

/// Group recoveries sent at once: a whole host recovering closes many groups in one write.
const GROUP_RECOVERY_CONCURRENCY: usize = 8;

/// Which consumers one recovery reaches.
#[derive(Debug, PartialEq)]
struct RecoveryRoute {
    oncall: bool,
    destinations: bool,
    /// Gates only the Slack thread reply; the green edit comes from the clear hook.
    slack: bool,
}

/// One clear run's on-call decision in the scheduler.
#[cfg(feature = "enterprise")]
#[derive(Debug, PartialEq)]
struct ClearRunOncall<'a> {
    withheld: bool,
    /// The downtime to record as the alert's mute.
    record: Option<&'a str>,
    /// The recorded mute is over, so the record goes and the escalations it held close.
    forget: bool,
}

/// Tell every consumer, then return. Never fails.
pub async fn dispatch_recovery(alert: &Alert, event: &RecoveryEvent) {
    log::info!(
        "[RECOVERY] {}/{} episode {} recovered after {}us",
        event.org_id,
        event.alert_id,
        event.episode_id,
        event.duration_micros()
    );

    // A recovery inside a window is dropped, never delayed: the episode is already closed.
    let downtime_id = recovery_downtime(alert, event).await;
    deliver_recovery(alert, event, downtime_id).await;
}

/// Sends a write's group recoveries concurrently, uncapped: a dropped resolve strands a ticket.
pub async fn dispatch_group_recoveries(alert: &Alert, events: Vec<RecoveryEvent>) {
    use futures::StreamExt;

    if events.is_empty() {
        return;
    }
    let folder_id = group_recovery_folder(alert, &events).await;
    let folder_id = folder_id.as_deref();
    futures::stream::iter(events)
        .for_each_concurrent(GROUP_RECOVERY_CONCURRENCY, |event| async move {
            log::info!(
                "[RECOVERY] {}/{} group {} episode {} {} after {}us",
                event.org_id,
                event.alert_id,
                event.group_labels.as_deref().unwrap_or(&event.group_key),
                event.episode_id,
                event.reason.as_str(),
                event.duration_micros()
            );
            let downtime_id = group_recovery_downtime(alert, folder_id, &event).await;
            deliver_recovery(alert, &event, downtime_id).await;
        })
        .await;
}

/// A group row deleted with an open episode strands the vendor ticket its key opened (D11).
pub fn log_orphaned_episodes<'a>(
    alert_id: &str,
    rows: impl IntoIterator<Item = &'a AlertState>,
    cause: &str,
) {
    for state in rows {
        if let Some(episode_id) = state.episode_id.as_deref() {
            log::warn!(
                "[RECOVERY] alert {alert_id} group {} ({}) {cause} with open episode \
                 {episode_id}; its recovery will not be sent",
                state.group_key,
                state.group_labels.as_deref().unwrap_or_default()
            );
        }
    }
}

/// Every consumer of one recovery, given the downtime that mutes it.
async fn deliver_recovery(alert: &Alert, event: &RecoveryEvent, downtime_id: Option<String>) {
    let route = recovery_route(alert, event, downtime_id.is_some());
    if let Some(downtime_id) = downtime_id.as_deref() {
        log::info!(
            "[RECOVERY] {}/{} recovery suppressed by downtime {downtime_id}",
            event.org_id,
            event.alert_id
        );
        // Keeps the per-run on-call recovery withheld through a hold, then lets it close the rest.
        // A group's mute is its own and must not withhold the alert's on-call recovery.
        #[cfg(feature = "enterprise")]
        if !event.is_group()
            && let Err(e) =
                infra::table::alert_states::set_last_downtime_id(&event.alert_id, Some(downtime_id))
                    .await
        {
            log::warn!(
                "[RECOVERY] could not record the downtime of {}: {e}",
                event.alert_id
            );
        }
        usage_reporting::publish_triggers_usage(suppressed_recovery_record(
            alert,
            event,
            downtime_id.to_string(),
        ));
    }

    // Once per episode, not once per evaluation: that is the whole fix.
    #[cfg(feature = "enterprise")]
    if route.oncall
        && o2_enterprise::enterprise::oncall::is_enabled_for(&alert.org_id)
        && let Err(e) = o2_enterprise::enterprise::oncall::escalation::recover_for_alert(
            &event.org_id,
            &event.alert_id,
        )
        .await
    {
        log::error!(
            "[RECOVERY] on-call consumer failed for {}: {e}",
            event.alert_id
        );
    }

    // The links close even inside a window; a resolve it causes then pages and notifies nobody.
    #[cfg(feature = "enterprise")]
    if let Err(e) = crate::alerts::incidents::resolve_alert_firing(event, !route.oncall).await {
        log::error!(
            "[RECOVERY] incident consumer failed for {}: {e}",
            event.alert_id
        );
    }

    if route.destinations
        && let Err(e) = crate::alerts::alert::send_recovery_notification(alert, event).await
    {
        log::error!(
            "[RECOVERY] destination consumer failed for {}: {e}",
            event.alert_id
        );
        usage_reporting::publish_triggers_usage(failed_recovery_record(
            alert,
            event,
            e.to_string(),
        ));
    }

    if route.slack {
        send_slack_recovered(alert, event).await;
    }
}

/// Whether the scheduler's per-run on-call recovery waits: an open episode's hold, or a window.
#[cfg(feature = "enterprise")]
pub(crate) async fn oncall_recovery_withheld(alert: &Alert, folder_id: &str, now: i64) -> bool {
    let Some(alert_id) = alert.id.map(|id| id.to_string()) else {
        return false;
    };
    // The episode close resolves the page; a re-fire inside the hold would hit flap dampening.
    let held = defers_to_episode_close(&alert.query_condition, alert.keep_firing_for)
        && episode_open(&alert_id).await;
    // Runs even when held, so a mute record is still kept or forgotten on this clear run.
    let muted = mute_withholds_oncall(alert, &alert_id, folder_id, now).await;
    held || muted
}

/// Whether a window now, or a hold it started, withholds the per-run on-call recovery.
#[cfg(feature = "enterprise")]
async fn mute_withholds_oncall(alert: &Alert, alert_id: &str, folder_id: &str, now: i64) -> bool {
    let since = now.saturating_sub(RECORDED_MUTE_GRACE_MICROS);
    if !crate::alerts::downtimes::any_since(&alert.org_id, TargetModule::Alerts, since) {
        // A clear run more than the grace after the window still closes what the mute left open.
        if crate::alerts::downtimes::any_row(&alert.org_id, TargetModule::Alerts)
            && recorded_downtime(alert_id).await.is_some()
        {
            forget_recorded_mute(&alert.org_id, alert_id).await;
        }
        return false;
    }
    let recorded = recorded_downtime(alert_id).await;
    let muted_now = downtime_at(alert, folder_id, recorded.as_deref(), now).await;
    let episode_open = (recorded.is_some() || muted_now.is_some()) && episode_open(alert_id).await;
    let held = recorded.as_deref().is_some_and(|id| {
        let hold = alert.keep_firing_for.saturating_mul(1_000_000);
        crate::alerts::downtimes::had_window(&alert.org_id, id, now.saturating_sub(hold), now)
    });
    let decision = clear_run_oncall(
        recorded.as_deref(),
        muted_now.as_deref(),
        episode_open,
        held,
    );
    if let Some(downtime_id) = decision.record {
        crate::alerts::scheduler::handlers::record_last_downtime(
            &alert.org_id,
            alert_id,
            Some(downtime_id),
        )
        .await;
    }
    if decision.forget {
        forget_recorded_mute(&alert.org_id, alert_id).await;
    }
    decision.withheld
}

/// A recorded mute withholds only while its downtime still covers the `keep_firing_for` hold.
#[cfg(feature = "enterprise")]
fn clear_run_oncall<'a>(
    recorded: Option<&str>,
    muted_now: Option<&'a str>,
    episode_open: bool,
    recorded_held: bool,
) -> ClearRunOncall<'a> {
    let withheld = muted_now.is_some() || (recorded.is_some() && episode_open && recorded_held);
    ClearRunOncall {
        withheld,
        record: muted_now.filter(|_| recorded.is_none() && episode_open),
        forget: recorded.is_some() && !withheld,
    }
}

/// A single-row alert's `keep_firing_for` hold leaves on-call to the episode close. [pure]
#[cfg(feature = "enterprise")]
fn defers_to_episode_close(
    query: &config::meta::alerts::QueryCondition,
    keep_firing_for_secs: i64,
) -> bool {
    keep_firing_for_secs > 0 && !query.multi_alert_enabled()
}

/// The Recovered thread reply on every Slack app destination the alert posts to.
async fn send_slack_recovered(alert: &Alert, event: &RecoveryEvent) {
    let mut names = alert.firing_destinations(event.last_notified_level);
    for name in &alert.recovery_destinations {
        if !names.contains(name) {
            names.push(name.clone());
        }
    }
    let slack = crate::alerts::slack_publish::slack_app_destinations(&alert.org_id, &names).await;
    if let Err(e) = crate::alerts::slack_publish::send_recovered(
        &crate::alerts::slack_publish::QueueSink,
        &slack,
        event,
    )
    .await
    {
        log::warn!(
            "[RECOVERY] Slack recovery reply for {} not queued: {e}",
            event.alert_id
        );
    }
}

/// Correlated alerts: the incident owns the resolve because it sent the trigger.
fn recovery_route(alert: &Alert, event: &RecoveryEvent, muted: bool) -> RecoveryRoute {
    RecoveryRoute {
        // On-call pages per alert; the clear run recovers it once no group fires.
        oncall: !muted && !event.is_group(),
        destinations: !muted && alert.notify_on_recovery && event.incident_id.is_none(),
        slack: !muted,
    }
}

/// The history record of a recovery a downtime kept silent.
fn suppressed_recovery_record(
    alert: &Alert,
    event: &RecoveryEvent,
    downtime_id: String,
) -> TriggerData {
    let mut data = recovery_record(alert, event);
    crate::alerts::alert::record_suppressed_run(&mut data, "alerts", downtime_id);
    data
}

/// The history record of a recovery a destination did not get.
fn failed_recovery_record(alert: &Alert, event: &RecoveryEvent, error: String) -> TriggerData {
    let mut data = recovery_record(alert, event);
    data.status = RunOutcome::NotifyFailed;
    data.error = Some(error);
    data
}

/// The history record of one recovery.
fn recovery_record(alert: &Alert, event: &RecoveryEvent) -> TriggerData {
    let row = TriggerData {
        _timestamp: event.emitted_at,
        org: event.org_id.clone(),
        module: TriggerDataType::Alert,
        key: format!("{}/{}", alert.name, event.alert_id),
        start_time: event.recovered_at,
        end_time: event.emitted_at,
        is_realtime: alert.is_real_time,
        ..Default::default()
    };
    let siem = config::meta::alerts::alert::is_siem_detection(alert.context_attributes.as_ref());
    crate::alerts::scheduler::handlers::siem_marked(row, siem)
}

/// Asked at `recovered_at`, so a `keep_firing_for` hold that outlasts the window still mutes.
#[cfg(feature = "enterprise")]
async fn recovery_downtime(alert: &Alert, event: &RecoveryEvent) -> Option<String> {
    // From `recovered_at`, so a hold that outlasts the org's last window still mutes.
    if !crate::alerts::downtimes::any_since(&event.org_id, TargetModule::Alerts, event.recovered_at)
    {
        return None;
    }
    let folder_id = alert_folder_id(alert).await?;
    let recorded = recorded_downtime(&event.alert_id).await;
    downtime_at(alert, &folder_id, recorded.as_deref(), event.recovered_at).await
}

#[cfg(not(feature = "enterprise"))]
async fn recovery_downtime(_alert: &Alert, _event: &RecoveryEvent) -> Option<String> {
    None
}

/// Read once per batch, and only when some recovery of it can still be inside a window.
#[cfg(feature = "enterprise")]
async fn group_recovery_folder(alert: &Alert, events: &[RecoveryEvent]) -> Option<String> {
    let in_window = events.iter().any(|event| {
        crate::alerts::downtimes::any_since(&event.org_id, TargetModule::Alerts, event.recovered_at)
    });
    if !in_window {
        return None;
    }
    alert_folder_id(alert).await
}

#[cfg(not(feature = "enterprise"))]
async fn group_recovery_folder(_alert: &Alert, _events: &[RecoveryEvent]) -> Option<String> {
    None
}

/// A group is muted by its own labels at `recovered_at`, never by the rollup's recorded mute.
#[cfg(feature = "enterprise")]
async fn group_recovery_downtime(
    alert: &Alert,
    folder_id: Option<&str>,
    event: &RecoveryEvent,
) -> Option<String> {
    use config::utils::json::{Map, Value};

    if !crate::alerts::downtimes::any_since(&event.org_id, TargetModule::Alerts, event.recovered_at)
    {
        return None;
    }
    let row: Map<String, Value> = event
        .group_label_set
        .iter()
        .flatten()
        .map(|(k, v)| (k.clone(), Value::String(v.clone())))
        .collect();
    crate::alerts::scheduler::handlers::group_downtimes(
        alert,
        folder_id?,
        &[row],
        event.recovered_at,
    )
    .await
    .into_values()
    .next()
    .map(|downtime| downtime.id)
}

#[cfg(not(feature = "enterprise"))]
async fn group_recovery_downtime(
    _alert: &Alert,
    _folder_id: Option<&str>,
    _event: &RecoveryEvent,
) -> Option<String> {
    None
}

#[cfg(feature = "enterprise")]
async fn alert_folder_id(alert: &Alert) -> Option<String> {
    let conn = infra::db::get_orm_client_ro().await;
    match crate::alerts::alert::get_by_id(conn, &alert.org_id, alert.id?).await {
        Ok((folder, _)) => Some(folder.folder_id),
        Err(e) => {
            log::warn!(
                "[RECOVERY] folder of {}/{} unreadable for the downtime check: {e}",
                alert.org_id,
                alert.name
            );
            None
        }
    }
}

/// The muted firing's downtime carries its row identity; the clear run has no rows of its own.
#[cfg(feature = "enterprise")]
async fn downtime_at(
    alert: &Alert,
    folder_id: &str,
    recorded: Option<&str>,
    at: i64,
) -> Option<String> {
    if let Some(downtime) =
        recorded.and_then(|id| crate::alerts::downtimes::active_by_id(&alert.org_id, id, at))
    {
        return Some(downtime.id);
    }
    crate::alerts::scheduler::handlers::downtime_decision(alert, folder_id, Some(&[]), at)
        .await
        .map(|downtime| downtime.id)
}

/// A delivered firing whose recovery is still due, possibly held by `keep_firing_for`.
#[cfg(feature = "enterprise")]
async fn episode_open(alert_id: &str) -> bool {
    match infra::table::alert_states::get(alert_id, config::meta::alerts::state::ROLLUP_GROUP_KEY)
        .await
    {
        Ok(state) => state.is_some_and(|state| state.episode_id.is_some()),
        Err(e) => {
            log::warn!(
                "[RECOVERY] state of {alert_id} unreadable, so its episode reads as closed: {e}"
            );
            false
        }
    }
}

/// Clears the record and closes the escalation of the incident a muted recovery resolved quietly.
#[cfg(feature = "enterprise")]
async fn forget_recorded_mute(org: &str, alert_id: &str) {
    // Direct: the org may already be off the downtime path that `record_last_downtime` checks.
    if let Err(e) = infra::table::alert_states::set_last_downtime_id(alert_id, None).await {
        log::warn!("[RECOVERY] could not clear the recorded downtime of {alert_id}: {e}");
    }
    if let Err(e) = crate::alerts::incidents::recover_muted_resolves(org, alert_id).await {
        log::error!("[RECOVERY] incident on-call recovery failed for {org}/{alert_id}: {e}");
    }
}

/// The downtime the alert's last muted firing recorded, until a delivered firing clears it.
#[cfg(feature = "enterprise")]
async fn recorded_downtime(alert_id: &str) -> Option<String> {
    match infra::table::alert_states::last_downtime_ids(&[alert_id.to_string()]).await {
        Ok(mut recorded) => recorded.remove(alert_id),
        Err(e) => {
            log::warn!("[RECOVERY] recorded downtime of {alert_id} unreadable: {e}");
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use config::meta::alerts::{
        recovery::{EpisodeInput, apply_episode, recovery_event},
        state::AlertState,
    };

    use super::*;

    fn delivered() -> EpisodeInput {
        EpisodeInput {
            delivered: true,
            incident_id: None,
            keep_firing_for_secs: 0,
            episode_id: None,
        }
    }

    #[test]
    fn a_failed_recovery_send_is_a_failed_run_in_history() {
        let mut alert = Alert::default();
        alert.name = "a".to_string();
        let event = RecoveryEvent {
            org_id: "o".to_string(),
            alert_id: "id".to_string(),
            group_key: String::new(),
            episode_id: "ep".to_string(),
            incident_id: None,
            opened_at: 1,
            recovered_at: 5,
            emitted_at: 7,
            last_notified_level: None,
            group_labels: None,
            firing_started_at: None,
            reason: Default::default(),
            group_label_set: None,
            value: None,
        };

        let record = failed_recovery_record(&alert, &event, "destination rec: gone".to_string());

        assert_eq!(record.status, RunOutcome::NotifyFailed);
        assert_eq!(record.error.as_deref(), Some("destination rec: gone"));
        // The error can also mean a destination that no longer exists, so no send is claimed.
        assert_eq!(record.delivery_attempted, None);
        assert_eq!(record.key, "a/id");
        assert_eq!(record.org, "o");
        assert_eq!((record.start_time, record.end_time), (5, 7));
    }

    #[test]
    fn a_group_recovery_reaches_destinations_but_never_on_call() {
        let mut alert = Alert::default();
        alert.notify_on_recovery = true;
        let mut state = AlertState::empty("a1", "host=a");
        apply_episode(&mut state, true, &delivered(), 10, || "ep_1".into());
        let closed = apply_episode(&mut state, false, &EpisodeInput::undelivered(0), 20, || {
            "x".into()
        })
        .unwrap();
        let event = recovery_event("default", &state, closed, 20);
        assert_eq!(
            recovery_route(&alert, &event, false),
            RecoveryRoute {
                oncall: false,
                destinations: true,
                slack: true,
            }
        );
    }

    #[test]
    fn a_recovery_inside_a_window_sends_nothing_then_or_later() {
        let mut alert = Alert::default();
        alert.notify_on_recovery = true;
        let mut state = AlertState::empty("a1", "");
        apply_episode(&mut state, true, &delivered(), 10, || "ep_1".into());
        let closed = apply_episode(&mut state, false, &EpisodeInput::undelivered(0), 20, || {
            "x".into()
        })
        .expect("the delivered episode recovers inside the window");
        let event = recovery_event("default", &state, closed, 20);

        let muted = recovery_route(&alert, &event, true);
        assert_eq!(
            muted,
            RecoveryRoute {
                oncall: false,
                destinations: false,
                slack: false,
            }
        );
        let record = suppressed_recovery_record(&alert, &event, "dt-1".to_string());
        assert_eq!(record.status, RunOutcome::Suppressed);
        assert_eq!(record.downtime_id.as_deref(), Some("dt-1"));
        // The episode closed when it recovered, so no later run re-emits it.
        for at in [30, 40] {
            assert!(
                apply_episode(&mut state, false, &EpisodeInput::undelivered(0), at, || {
                    "x".into()
                })
                .is_none()
            );
        }
    }

    #[test]
    fn the_next_firing_after_the_window_notifies_its_recovery() {
        let mut alert = Alert::default();
        alert.notify_on_recovery = true;
        let mut state = AlertState::empty("a1", "");
        apply_episode(&mut state, true, &delivered(), 50, || "ep_2".into());
        let closed = apply_episode(&mut state, false, &EpisodeInput::undelivered(0), 60, || {
            "x".into()
        })
        .expect("the next episode recovers");
        let event = recovery_event("default", &state, closed, 60);
        assert_eq!(
            recovery_route(&alert, &event, false),
            RecoveryRoute {
                oncall: true,
                destinations: true,
                slack: true,
            }
        );
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn a_hold_that_outlasts_the_window_keeps_the_oncall_recovery_withheld() {
        // Delivered before the window; the first clear run falls inside it and starts the hold.
        let first = clear_run_oncall(None, Some("dt-1"), true, false);
        assert_eq!(
            first,
            ClearRunOncall {
                withheld: true,
                record: Some("dt-1"),
                forget: false,
            }
        );
        // After the window, still inside the hold: the recorded mute keeps it withheld.
        let after = clear_run_oncall(first.record, None, true, true);
        assert!(after.withheld);
        assert_eq!(after.record, None, "recorded once");
        assert!(!after.forget);
        // No open episode: withheld inside the window, nothing recorded.
        assert_eq!(
            clear_run_oncall(None, Some("dt-1"), false, false),
            ClearRunOncall {
                withheld: true,
                record: None,
                forget: false,
            }
        );
        assert!(!clear_run_oncall(None, None, true, false).withheld);
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn only_a_single_row_hold_defers_the_oncall_recovery_to_the_episode_close() {
        use config::meta::alerts::{
            AggFunction, Aggregation, Condition, Operator, QueryCondition, QueryType,
        };

        let single = QueryCondition::default();
        let grouped = QueryCondition {
            aggregation: Some(Aggregation {
                group_by: Some(vec!["host".into()]),
                function: AggFunction::Count,
                having: Condition {
                    column: "zo_sql_val".into(),
                    operator: Operator::GreaterThan,
                    value: 0.into(),
                    ignore_case: false,
                    case_insensitive: None,
                },
                warning_value: None,
                multi_alert: true,
            }),
            ..Default::default()
        };
        let promql_grouped = QueryCondition {
            query_type: QueryType::PromQL,
            promql_multi_alert: true,
            ..Default::default()
        };
        let cases = [
            ("single row, held", &single, 300, true),
            ("single row, no hold", &single, 0, false),
            ("grouped, held", &grouped, 300, false),
            ("PromQL grouped, held", &promql_grouped, 300, false),
        ];
        for (name, query, keep_firing_for, expected) in cases {
            assert_eq!(
                defers_to_episode_close(query, keep_firing_for),
                expected,
                "{name}"
            );
        }
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn a_recovery_inside_a_window_closes_the_escalation_once_the_window_is_over() {
        use config::meta::oncall::{PageDecision, ResponseState, page_decision};

        // Paged at 09:00, the window opens at 09:05 and the alert recovers at 09:10.
        let inside = clear_run_oncall(None, Some("dt-1"), true, false);
        assert!(inside.withheld, "no recovery is sent inside the window");
        // The muted recovery closed the episode and recorded the downtime.
        let still_inside = clear_run_oncall(inside.record, Some("dt-1"), false, false);
        assert!(still_inside.withheld && !still_inside.forget);
        // 10:01, the window is over: the clear run recovers and drops the record.
        let after = clear_run_oncall(inside.record, None, false, false);
        assert_eq!(
            after,
            ClearRunOncall {
                withheld: false,
                record: None,
                forget: true,
            }
        );
        // A record left from a window long gone does not hold a firing episode either.
        let stale = clear_run_oncall(Some("dt-old"), None, true, false);
        assert!(!stale.withheld && stale.forget);
        // Left open, the escalation would absorb the next firing; closed, the next firing pages.
        let window = config::meta::oncall::DEFAULT_FLAP_DAMPENING_SECS * 1_000_000;
        assert_eq!(
            page_decision(
                Some(&escalation(ResponseState::Triggered, None)),
                1_000,
                window
            ),
            PageDecision::AlreadyOpen
        );
        let closed = escalation(ResponseState::Resolved, Some(1_000));
        assert_eq!(
            page_decision(Some(&closed), 1_000 + window + 1, window),
            PageDecision::Page
        );
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn a_recovery_before_the_cancel_of_its_window_stays_suppressed_when_emitted_after() {
        use std::collections::HashMap;

        use config::meta::downtimes::{Downtime, TargetModule};

        use crate::alerts::downtimes::enterprise::{
            active_by_id_in, active_in, any_target_since, item,
        };

        const MINUTE: i64 = 60_000_000;
        let at = |minutes: i64| 9 * 60 * MINUTE + minutes * MINUTE;
        // 09:00-10:00, cancelled at 09:30.
        let row: Downtime = serde_json::from_value(serde_json::json!({
            "id": "dt-1", "org": "default", "name": "deploy",
            "targets": [{ "module": "alerts", "folders": { "kind": "all" } }],
            "schedule": {
                "repeat": "none", "starts_at": at(0), "ends_at": at(60),
                "timezone": "UTC", "duration_secs": 3_600
            },
            "cancelled_at": at(30),
            "created_by": "lin", "created_at": 0, "updated_by": "lin", "updated_at": 0
        }))
        .unwrap();
        let rows = [row];
        let mut alert = Alert::default();
        alert.notify_on_recovery = true;
        // Recovered at 09:20, emitted at 09:40 once `keep_firing_for` ran out.
        let event = RecoveryEvent {
            org_id: "default".into(),
            alert_id: "a1".into(),
            group_key: String::new(),
            episode_id: "ep_1".into(),
            incident_id: None,
            opened_at: at(5),
            recovered_at: at(20),
            emitted_at: at(40),
            last_notified_level: None,
            group_labels: None,
            firing_started_at: None,
            reason: Default::default(),
            group_label_set: None,
            value: None,
        };

        assert!(any_target_since(
            &rows,
            TargetModule::Alerts,
            event.recovered_at,
            event.emitted_at
        ));
        let dims = HashMap::new();
        let matched = active_in(
            &rows,
            TargetModule::Alerts,
            &item("a1", "default", &dims, &[]),
            event.recovered_at,
        );
        assert_eq!(matched.map(|d| d.id).as_deref(), Some("dt-1"));
        let downtime_id =
            active_by_id_in(&rows, TargetModule::Alerts, "dt-1", event.recovered_at).map(|d| d.id);
        assert_eq!(downtime_id.as_deref(), Some("dt-1"));

        assert_eq!(
            recovery_route(&alert, &event, downtime_id.is_some()),
            RecoveryRoute {
                oncall: false,
                destinations: false,
                slack: false,
            }
        );
        let record = suppressed_recovery_record(&alert, &event, downtime_id.unwrap());
        assert_eq!(record.status, RunOutcome::Suppressed);
        assert_eq!(record.downtime_id.as_deref(), Some("dt-1"));
        assert_eq!(record._timestamp, event.emitted_at);

        // A recovery after the cancel is not inside the window.
        assert!(active_by_id_in(&rows, TargetModule::Alerts, "dt-1", at(35)).is_none());
    }

    #[cfg(feature = "enterprise")]
    fn escalation(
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
    fn every_recovery_row_of_a_siem_detection_is_a_siem_run() {
        let mut alert = Alert::default();
        alert.name = "rule".to_string();
        let event = RecoveryEvent {
            org_id: "o".to_string(),
            alert_id: "id".to_string(),
            group_key: String::new(),
            episode_id: "ep".to_string(),
            incident_id: None,
            opened_at: 1,
            recovered_at: 5,
            emitted_at: 7,
            last_notified_level: None,
            group_labels: None,
            firing_started_at: None,
            reason: Default::default(),
            group_label_set: None,
            value: None,
        };
        assert_eq!(recovery_record(&alert, &event).siem, None);
        alert.context_attributes = Some(
            [("siem".to_string(), "true".to_string())]
                .into_iter()
                .collect(),
        );
        for row in [
            recovery_record(&alert, &event),
            failed_recovery_record(&alert, &event, "gone".to_string()),
            suppressed_recovery_record(&alert, &event, "dt".to_string()),
        ] {
            assert_eq!(row.siem, Some(true));
        }
    }
}
