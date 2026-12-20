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

//! Jobs that save data derived from an all-site search wait while an expected site is silent.
//! Scheduled alerts skip, or evaluate on partial data, instead.

use std::{future::Future, sync::Arc};

use config::{
    cluster::LOCAL_NODE,
    meta::{
        search::{CAPPED_RESULTS_MSG, PARTIAL_ERR_SEPARATOR, PARTIAL_ERROR_RESPONSE_MESSAGE},
        self_reporting::usage::{RunOutcome, TriggerData, TriggerDataType},
        triggers::{Trigger, TriggerModule, TriggerStatus},
    },
    utils::time::{now_micros, second_micros},
};
use parking_lot::Mutex;
use usage_reporting::publish_triggers_usage;

tokio::task_local! {
    // Set around one scheduled alert evaluation; every other search keeps refusing partial data.
    static ALERT_RUN: Arc<AlertSiteCheck>;
}

pub(crate) const SITE_WAIT_RECHECK_SECS: i64 = 60;
/// Well under the smallest text a destination sends whole, such as a Slack section.
const MAX_NOTICE_CHARS: usize = 300;

/// What a scheduled alert run does about the sites the scheduler's guard reports as not reporting.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum AlertSites {
    AsToday,
    /// Not evaluated: recorded as skipped, with no retry, and the schedule moves on.
    Skip(Vec<String>),
    /// Evaluated on the reachable sites: it may fire, but it never closes or ages anything.
    EvaluatePartial(Vec<String>),
}

impl AlertSites {
    /// The `region/cluster` names of the sites the run could not see.
    pub(crate) fn missing(&self) -> &[String] {
        match self {
            Self::AsToday => &[],
            Self::Skip(sites) | Self::EvaluatePartial(sites) => sites,
        }
    }

    pub(crate) fn is_partial(&self) -> bool {
        matches!(self, Self::EvaluatePartial(_))
    }

    /// Whether a partial response lacks only the sites this run evaluates without: it names a
    /// cause, and every entry, split where the leader joins texts, is a site's text or a marker.
    pub(crate) fn excuses(&self, errors: &[String]) -> bool {
        let Self::EvaluatePartial(sites) = self else {
            return false;
        };
        let expected: Vec<String> = sites.iter().map(|site| missing_text(site)).collect();
        !errors.is_empty()
            && errors
                .iter()
                .flat_map(|error| error.split(PARTIAL_ERR_SEPARATOR))
                .all(|text| {
                    text == PARTIAL_ERROR_RESPONSE_MESSAGE
                        || text == CAPPED_RESULTS_MSG
                        || expected.iter().any(|missing| missing == text)
                })
    }

    /// The reason the run records, naming every missing site.
    pub(crate) fn reason(&self) -> Option<String> {
        match self {
            Self::AsToday => None,
            Self::Skip(sites) => Some(format!("{}; alert evaluation paused", not_reporting(sites))),
            Self::EvaluatePartial(sites) => Some(partial_reason(sites)),
        }
    }
}

/// One scheduled alert run: the guard's view before its search, and the sites of every partial
/// response it accepted.
#[derive(Debug)]
pub(crate) struct AlertSiteCheck {
    before: Vec<String>,
    partial_allowed: bool,
    accepted: Mutex<Vec<String>>,
}

impl AlertSiteCheck {
    pub(crate) fn before_run() -> Arc<Self> {
        Arc::new(Self {
            before: not_reporting_sites(),
            partial_allowed: alerts_on_partial_data(),
            accepted: Mutex::default(),
        })
    }

    /// The verdict before anything is searched.
    pub(crate) fn before_search(&self) -> AlertSites {
        decide_alert(&self.before, &[], self.partial_allowed)
    }

    /// Runs the evaluation under this check, so its searches see [`alert_response_sites`].
    pub(crate) async fn evaluate<F: Future>(self: &Arc<Self>, evaluation: F) -> F::Output {
        ALERT_RUN.scope(Arc::clone(self), evaluation).await
    }

    /// The verdict once evaluated: the view now, plus every partial response it accepted.
    pub(crate) fn after_run(&self) -> AlertSites {
        let mut after = not_reporting_sites();
        after.extend(self.accepted.lock().iter().cloned());
        decide_alert(&self.before, &after, self.partial_allowed)
    }

    fn after_search(&self) -> AlertSites {
        let verdict = decide_alert(&self.before, &not_reporting_sites(), self.partial_allowed);
        if let AlertSites::EvaluatePartial(sites) = &verdict {
            self.accepted.lock().extend(sites.iter().cloned());
        }
        verdict
    }
}

/// The reason a save must wait for a super cluster site, `None` when it may go ahead.
pub(crate) fn site_wait() -> Option<String> {
    current_wait().map(|(message, _)| message)
}

/// Exhaustive, so a new module has to choose: true for the modules that save searched data.
pub(crate) fn waits_for_sites(module: &TriggerModule) -> bool {
    usage_module(module).is_some()
}

/// The verdict for a response of the scheduled alert run in progress; `AsToday` for any other.
pub(crate) fn alert_response_sites() -> AlertSites {
    ALERT_RUN
        .try_with(|check| check.after_search())
        .unwrap_or(AlertSites::AsToday)
}

/// The line a partial alert run records and its notification shows.
pub(crate) fn partial_reason(sites: &[String]) -> String {
    let whose = if sites.len() == 1 { "its" } else { "their" };
    format!("{}; results exclude {whose} data", not_reporting(sites))
}

/// The partial-data line a notification shows: [`partial_reason`], or, when that would be too
/// long to survive a destination's text limits, a count with the first sites that fit.
pub(crate) fn partial_notice(sites: &[String]) -> String {
    let full = partial_reason(sites);
    if full.chars().count() <= MAX_NOTICE_CHARS {
        return full;
    }
    let mut named = Vec::new();
    let mut len = 0;
    for site in sites {
        len += site.chars().count() + 2;
        if len > MAX_NOTICE_CHARS - 80 {
            break;
        }
        named.push(site.as_str());
    }
    named.push("…");
    format!(
        "{} sites are not reporting ({}); results exclude their data",
        sites.len(),
        named.join(", ")
    )
}

/// The reaper ages an alert's groups only while no site is silent, and only once the alert has
/// run since the last site to come back settled.
pub fn alert_groups_may_age(last_outcome_at: Option<i64>) -> bool {
    let (silent, settled_at) = cut_view();
    groups_may_age(silent, settled_at, last_outcome_at)
}

/// The before-run check: true when the trigger was parked and nothing may be searched.
pub(crate) async fn park_before_run(
    trace_id: &str,
    trigger: &Trigger,
) -> Result<bool, anyhow::Error> {
    if !waits_for_sites(&trigger.module) {
        return Ok(false);
    }
    let Some((message, reported)) = current_wait() else {
        return Ok(false);
    };
    write_parked(trace_id, trigger, &message, None, reported).await?;
    Ok(true)
}

/// Parks a run whose search is done and whose result is not saved; `window` is what it searched.
pub(crate) async fn park(
    trace_id: &str,
    trigger: &Trigger,
    message: &str,
    window: Option<(i64, i64)>,
) -> Result<(), anyhow::Error> {
    write_parked(trace_id, trigger, message, window, true).await
}

/// The message, and false while the node is still starting: that wait is not worth a history row.
#[cfg(feature = "enterprise")]
fn current_wait() -> Option<(String, bool)> {
    use o2_enterprise::enterprise::super_cluster::health::guard::{SiteWait, waiting_for};
    let wait = waiting_for(&[], &[])?;
    Some((wait.message(), wait != SiteWait::Starting))
}

#[cfg(not(feature = "enterprise"))]
fn current_wait() -> Option<(String, bool)> {
    None
}

/// Alert searches select every site; a site that is starting or settling runs as today.
#[cfg(feature = "enterprise")]
fn not_reporting_sites() -> Vec<String> {
    use o2_enterprise::enterprise::super_cluster::health::guard::{SiteWait, waiting_for};
    match waiting_for(&[], &[]) {
        Some(SiteWait::NotReporting(sites)) => sites
            .iter()
            .map(|site| format!("{}/{}", site.region, site.cluster))
            .collect(),
        _ => Vec::new(),
    }
}

#[cfg(not(feature = "enterprise"))]
fn not_reporting_sites() -> Vec<String> {
    Vec::new()
}

/// The text the search leader writes for a site it left out.
#[cfg(feature = "enterprise")]
fn missing_text(site: &str) -> String {
    let (region, cluster) = site.split_once('/').unwrap_or((site, ""));
    o2_enterprise::enterprise::super_cluster::health::Site {
        region: region.to_string(),
        cluster: cluster.to_string(),
    }
    .missing_message()
}

#[cfg(not(feature = "enterprise"))]
fn missing_text(site: &str) -> String {
    partial_reason(std::slice::from_ref(&site.to_string()))
}

#[cfg(feature = "enterprise")]
pub(super) fn alerts_on_partial_data() -> bool {
    o2_enterprise::enterprise::common::config::get_config()
        .super_cluster
        .alerts_on_partial_data
}

#[cfg(not(feature = "enterprise"))]
pub(super) fn alerts_on_partial_data() -> bool {
    false
}

/// Whether a site is silent or the node is still starting, and when the last site to come back
/// settled, in micros.
#[cfg(feature = "enterprise")]
fn cut_view() -> (bool, Option<i64>) {
    use o2_enterprise::enterprise::{
        common::config::get_config,
        super_cluster::health::{SiteState, guard::ViewSnapshot, state::NOT_REPORTING_AFTER},
    };
    if !get_config().super_cluster.enabled {
        return (false, None);
    }
    let view = ViewSnapshot::read();
    let silent = view.starting()
        || view
            .sites
            .iter()
            .any(|(_, state, _)| *state == SiteState::NotReporting);
    // Sites listed at start carry a return time too; only one after a silence is a heal.
    let first_return =
        view.now_ms.saturating_sub(view.listening_ms) + NOT_REPORTING_AFTER.as_millis() as u64;
    let now = now_micros();
    let returned = view.sites.iter().filter_map(|(.., at)| *at);
    let settled_at = returned.filter(|at| *at >= first_return).max().map(|at| {
        // The view counts in its own process clock, so the instant is taken back from `now`.
        let ago_ms = view.now_ms.saturating_sub(at) as i64 - view.hold_ms as i64;
        now - ago_ms * 1000
    });
    (silent, settled_at)
}

#[cfg(not(feature = "enterprise"))]
fn cut_view() -> (bool, Option<i64>) {
    (false, None)
}

/// Only a site the guard reports as not reporting, before or after the search, changes a run.
pub(super) fn decide_alert(
    before: &[String],
    after: &[String],
    partial_allowed: bool,
) -> AlertSites {
    let mut sites: Vec<String> = before.iter().chain(after).cloned().collect();
    sites.sort();
    sites.dedup();
    if sites.is_empty() {
        AlertSites::AsToday
    } else if partial_allowed {
        AlertSites::EvaluatePartial(sites)
    } else {
        AlertSites::Skip(sites)
    }
}

pub(super) fn not_reporting(sites: &[String]) -> String {
    match sites {
        [site] => format!("site {site} is not reporting"),
        _ => format!("sites {} are not reporting", sites.join(", ")),
    }
}

fn groups_may_age(silent: bool, settled_at: Option<i64>, last_outcome_at: Option<i64>) -> bool {
    !silent && settled_at.is_none_or(|settled| last_outcome_at.is_some_and(|last| last >= settled))
}

fn usage_module(module: &TriggerModule) -> Option<TriggerDataType> {
    match module {
        TriggerModule::DerivedStream => Some(TriggerDataType::DerivedStream),
        TriggerModule::Backfill => Some(TriggerDataType::Backfill),
        TriggerModule::AnomalyDetection => Some(TriggerDataType::AnomalyDetection),
        TriggerModule::Slo => Some(TriggerDataType::Slo),
        TriggerModule::SloBackfill => Some(TriggerDataType::SloBackfill),
        TriggerModule::AlertCalibration => Some(TriggerDataType::AlertCalibration),
        TriggerModule::Report
        | TriggerModule::Alert
        | TriggerModule::QueryRecommendations
        | TriggerModule::CompositeAlert
        | TriggerModule::OncallEscalation
        | TriggerModule::FleetRollout
        | TriggerModule::OncallSlackSync
        | TriggerModule::AutoObserve
        | TriggerModule::TelemetryAdvisor => None,
    }
}

/// The key each module's own history rows carry, so a wait shows up next to its runs.
fn usage_key(trigger: &Trigger) -> String {
    match trigger.module {
        TriggerModule::DerivedStream => trigger.module_key.to_lowercase(),
        TriggerModule::AlertCalibration => format!("alert_calibration/{}", trigger.module_key),
        _ => trigger.module_key.clone(),
    }
}

/// The waiting trigger and its history row: retries, cursor and ledger stay as they were.
fn parked(trigger: &Trigger, now: i64, message: &str) -> (Trigger, TriggerData) {
    let next_run_at = now + second_micros(SITE_WAIT_RECHECK_SECS);
    let parked = Trigger {
        status: TriggerStatus::Waiting,
        next_run_at,
        ..trigger.clone()
    };
    let mut row = TriggerData {
        _timestamp: now,
        org: trigger.org.clone(),
        key: usage_key(trigger),
        next_run_at,
        is_realtime: trigger.is_realtime,
        is_silenced: trigger.is_silenced,
        status: RunOutcome::Skipped,
        start_time: now,
        end_time: now,
        retries: trigger.retries,
        error: Some(message.to_string()),
        source_node: Some(LOCAL_NODE.name.clone()),
        ..Default::default()
    };
    if let Some(module) = usage_module(&trigger.module) {
        row.module = module;
    }
    (parked, row)
}

async fn write_parked(
    trace_id: &str,
    trigger: &Trigger,
    message: &str,
    window: Option<(i64, i64)>,
    reported: bool,
) -> Result<(), anyhow::Error> {
    let (parked, mut row) = parked(trigger, now_micros(), message);
    log::info!(
        "[SCHEDULER trace_id {trace_id}] {:?} trigger {}/{}: {message}",
        trigger.module,
        trigger.org,
        trigger.module_key
    );
    // Fenced and local like its own completion: a broadcast can clobber a newer claim.
    if trigger.module.completes_by_claim() {
        if !infra::scheduler::complete_claim(parked).await? {
            return Ok(());
        }
    } else {
        crate::db::scheduler::update_trigger(parked, true, trace_id).await?;
    }
    if !reported {
        return Ok(());
    }
    if let Some((start_time, end_time)) = window {
        row.start_time = start_time;
        row.end_time = end_time;
    }
    row.scheduler_trace_id = (!trace_id.is_empty()).then(|| trace_id.to_string());
    if trigger.module == TriggerModule::AnomalyDetection
        && let Some(name) = anomaly_name(trigger).await
    {
        row.key = format!("{name}/{}", trigger.module_key);
    }
    publish_triggers_usage(row);
    Ok(())
}

/// Anomaly history rows are keyed `name/id`, and the trigger carries only the id.
async fn anomaly_name(trigger: &Trigger) -> Option<String> {
    let conn = infra::db::get_orm_client_ro().await;
    infra::table::anomaly_detection::config::get_by_id(conn, &trigger.org, &trigger.module_key)
        .await
        .ok()
        .flatten()
        .map(|config| config.name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_waits_for_sites() {
        use TriggerModule::*;
        let cases = [
            (DerivedStream, true),
            (Backfill, true),
            (AnomalyDetection, true),
            (Slo, true),
            (SloBackfill, true),
            (AlertCalibration, true),
            (Report, false),
            (Alert, false),
            (QueryRecommendations, false),
            (CompositeAlert, false),
            (OncallEscalation, false),
            (FleetRollout, false),
            (OncallSlackSync, false),
            (AutoObserve, false),
            (TelemetryAdvisor, false),
        ];
        for (module, expected) in cases {
            assert_eq!(waits_for_sites(&module), expected, "{module:?}");
        }
    }

    #[test]
    fn test_decide_alert() {
        let c = || vec!["r3/scc".to_string()];
        let both = || vec!["r2/scb".to_string(), "r3/scc".to_string()];
        let cases = [
            // Starting, settling and unknown sites reach the decision as no site at all.
            (
                "every site reporting",
                vec![],
                vec![],
                false,
                AlertSites::AsToday,
            ),
            (
                "reporting, partial allowed",
                vec![],
                vec![],
                true,
                AlertSites::AsToday,
            ),
            (
                "silent before, off",
                c(),
                vec![],
                false,
                AlertSites::Skip(c()),
            ),
            (
                "silent after, off",
                vec![],
                c(),
                false,
                AlertSites::Skip(c()),
            ),
            (
                "silent before, on",
                c(),
                vec![],
                true,
                AlertSites::EvaluatePartial(c()),
            ),
            (
                "silent after, on",
                vec![],
                c(),
                true,
                AlertSites::EvaluatePartial(c()),
            ),
            ("named once", c(), both(), false, AlertSites::Skip(both())),
        ];
        for (name, before, after, allowed, expected) in cases {
            let verdict = decide_alert(&before, &after, allowed);
            let reason = verdict.reason().unwrap_or_default();
            assert!(
                verdict
                    .missing()
                    .iter()
                    .all(|site| reason.contains(site.as_str())),
                "{name}"
            );
            assert_eq!(verdict, expected, "{name}");
        }
    }

    #[test]
    fn test_groups_may_age() {
        const SETTLED: i64 = 1_700_000_000_000_000;
        let cases = [
            ("no cut", false, None, None, true),
            ("a site is silent", true, None, Some(SETTLED), false),
            (
                "not run since the heal",
                false,
                Some(SETTLED),
                Some(SETTLED - 1),
                false,
            ),
            ("never run", false, Some(SETTLED), None, false),
            (
                "run since the heal",
                false,
                Some(SETTLED),
                Some(SETTLED),
                true,
            ),
        ];
        for (name, silent, settled_at, last_outcome_at, expected) in cases {
            assert_eq!(
                groups_may_age(silent, settled_at, last_outcome_at),
                expected,
                "{name}"
            );
        }
    }

    #[test]
    fn test_parked_keeps_retries_and_cursor() {
        const NOW: i64 = 1_700_000_000_000_000;
        const MESSAGE: &str = "waiting for site eu-west/scb: not reporting";
        let cases = [
            (
                TriggerModule::DerivedStream,
                "logs/Org/Pipe/7",
                TriggerDataType::DerivedStream,
                "logs/org/pipe/7",
            ),
            (
                TriggerModule::AlertCalibration,
                "cfg1",
                TriggerDataType::AlertCalibration,
                "alert_calibration/cfg1",
            ),
            (TriggerModule::Slo, "slo1", TriggerDataType::Slo, "slo1"),
        ];
        for (module, module_key, data_type, key) in cases {
            let trigger = Trigger {
                org: "default".to_string(),
                module,
                module_key: module_key.to_string(),
                next_run_at: NOW - 5,
                is_silenced: true,
                status: TriggerStatus::Processing,
                retries: 2,
                data: r#"{"period_end_time":42}"#.to_string(),
                ..Default::default()
            };
            let (parked, row) = parked(&trigger, NOW, MESSAGE);
            assert_eq!(
                (parked.status, parked.next_run_at, parked.retries),
                (TriggerStatus::Waiting, NOW + 60_000_000, 2),
                "{module_key}"
            );
            assert_eq!(
                (parked.data, parked.is_silenced, parked.module_key),
                (trigger.data, true, trigger.module_key),
                "{module_key}"
            );
            assert_eq!(
                (row.module, row.key.as_str(), row.status, row.retries),
                (data_type, key, RunOutcome::Skipped, 2),
                "{module_key}"
            );
            assert_eq!(
                (row.error.as_deref(), row.next_run_at, row.is_silenced),
                (Some(MESSAGE), NOW + 60_000_000, true),
                "{module_key}"
            );
        }
    }
}
