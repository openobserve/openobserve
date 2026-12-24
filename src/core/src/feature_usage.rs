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

//! Which features an installation uses, counted once a day for the usage heartbeat.

use std::{collections::HashMap, time::Duration};

use config::{
    META_ORG_ID, SIZE_IN_MB, get_config, ider,
    meta::{
        search::{Request, SearchEventType},
        self_reporting::{
            feature_usage::FeatureUsage,
            usage::{
                RunOutcome, TRIGGERS_STREAM, TriggerDataType, USER_SOURCED_STREAM_NAMES,
                is_feature_writer_stream, normalize_outcome,
            },
        },
        stream::StreamType,
    },
    utils::{
        json,
        time::{hour_micros, now_micros},
    },
};
use infra::{
    cache::stats,
    file_list,
    schema::{SERVICE_GRAPH_METRICS_PREFIX, user_data_org},
    table::{
        count_rows,
        entity::{
            alert_composites, reports, rum_pa_funnels, rum_pa_named_events, slos, status_pages,
            synthetics_checks,
        },
        kv_store, public_dashboards,
    },
};
use openobserve_synthetics::{RESULTS_STREAM, STEP_RESULTS_STREAM};
use sea_orm::{Condition, DatabaseConnection};
use serde::{Deserialize, Serialize};

use crate::search::{self as SearchService, gate, input::SearchInput};

const STORE_KEY: &str = "feature_usage";
/// How long a result is reused, and the window the `_24h` counts cover.
const DAY_MICROS: i64 = 24 * 60 * 60 * 1_000_000;
/// The longest a recount may hold up the heartbeat.
const COUNT_BUDGET: Duration = Duration::from_secs(60);
/// How long other queriers wait for the one that recounts; past it, the next one tries.
const CLAIM_MICROS: i64 = 10 * 60 * 1_000_000;
/// Far above the number of (module, is_realtime, status) groups; the default size is 10.
const MAX_RUN_GROUPS: i64 = 1000;
/// Streams asked per ingested-size query, which keeps each one an index lookup.
const INGESTED_BATCH: usize = 500;

/// The installation's result, one row in the meta store that every querier sends.
#[derive(Debug, Serialize, Deserialize)]
struct StoredCounts {
    counted_at: i64,
    fields: HashMap<String, json::Value>,
}

impl StoredCounts {
    fn is_current(&self, now: i64) -> bool {
        // Clocks differ between nodes, so a time slightly ahead is current too.
        (now - self.counted_at).abs() < DAY_MICROS
    }
}

/// Streams, or orgs for the two kinds with one stream per org, that hold recent data.
#[derive(Debug, Default, PartialEq)]
struct ActiveStreams {
    logs: u64,
    metrics: u64,
    traces: u64,
    rum_orgs: u64,
    session_replay_orgs: u64,
}

impl ActiveStreams {
    /// `streams` are `org/type/name` keys with the newest time in each stream's data.
    fn count(streams: impl Iterator<Item = (String, i64)>, since: i64) -> Self {
        let mut active = Self::default();
        for (key, newest) in streams {
            if newest < since || !is_sent_by_users(&key) {
                continue;
            }
            let mut parts = key.splitn(3, '/').skip(1);
            match (parts.next(), parts.next()) {
                (Some("logs"), Some("_rumdata")) => active.rum_orgs += 1,
                (Some("logs"), Some("_sessionreplay")) => active.session_replay_orgs += 1,
                (_, Some(name)) if USER_SOURCED_STREAM_NAMES.contains(&name) => (),
                (Some("logs"), _) => active.logs += 1,
                (Some("metrics"), _) => active.metrics += 1,
                (Some("traces"), _) => active.traces += 1,
                _ => (),
            }
        }
        active
    }
}

#[derive(Debug, Default, PartialEq)]
struct Ingested {
    logs: i64,
    metrics: i64,
    traces: i64,
}

impl Ingested {
    fn add(&mut self, stream: &str, bytes: i64) {
        match stream.split('/').nth(1) {
            Some("logs") => self.logs += bytes,
            Some("metrics") => self.metrics += bytes,
            Some("traces") => self.traces += bytes,
            _ => (),
        }
    }

    fn set_on(&self, usage: &mut FeatureUsage) {
        // Rounded up, so 0 always means that nothing was ingested.
        let mb = |bytes: i64| (bytes as f64 / SIZE_IN_MB).ceil() as u64;
        usage.set("logs_ingested_mb_24h", mb(self.logs));
        usage.set("metrics_ingested_mb_24h", mb(self.metrics));
        usage.set("traces_ingested_mb_24h", mb(self.traces));
    }
}

#[derive(Debug, Default, PartialEq)]
struct Runs {
    total: u64,
    errors: u64,
}

impl Runs {
    fn add(&mut self, outcome: &RunOutcome, runs: u64) {
        self.total += runs;
        if *outcome == RunOutcome::Error {
            self.errors += runs;
        }
    }
}

#[derive(Debug, Default, PartialEq)]
struct RunCounts {
    alerts: Runs,
    alert_firings: u64,
    pipelines: Runs,
    reports: Runs,
    slos: Runs,
    synthetics: u64,
}

impl RunCounts {
    fn from_rows(rows: &[json::Value]) -> Self {
        let mut counts = Self::default();
        for row in rows {
            let Ok(module) = json::from_value::<TriggerDataType>(row["module"].clone()) else {
                continue;
            };
            let status = row["status"].as_str().unwrap_or_default();
            let Some(outcome) = normalize_outcome(status, &module, None) else {
                continue;
            };
            let runs = row["runs"].as_u64().unwrap_or_default();
            counts.add(&module, row["is_realtime"] == true, &outcome, runs);
        }
        counts
    }

    fn add(&mut self, module: &TriggerDataType, realtime: bool, outcome: &RunOutcome, runs: u64) {
        if matches!(outcome, RunOutcome::Skipped | RunOutcome::AckEvent) {
            return;
        }
        match module {
            TriggerDataType::Alert
            | TriggerDataType::CompositeAlert
            | TriggerDataType::AnomalyDetection => {
                if outcome.is_firing() {
                    self.alert_firings += runs;
                }
                // A real-time alert writes no row when it evaluates without firing.
                if !realtime {
                    self.alerts.add(outcome, runs);
                }
            }
            TriggerDataType::DerivedStream => self.pipelines.add(outcome, runs),
            TriggerDataType::Report | TriggerDataType::CachedReport => {
                self.reports.add(outcome, runs)
            }
            // A failed SLO run is recorded as `notify_failed`.
            TriggerDataType::Slo if *outcome == RunOutcome::NotifyFailed => {
                self.slos.add(&RunOutcome::Error, runs)
            }
            TriggerDataType::Slo => self.slos.add(outcome, runs),
            // Its error rows report a check that could not run, some without any job.
            TriggerDataType::Synthetics if *outcome == RunOutcome::Error => (),
            TriggerDataType::Synthetics => self.synthetics += runs,
            TriggerDataType::Backfill
            | TriggerDataType::AnomalyDetectionTraining
            | TriggerDataType::SloBackfill
            | TriggerDataType::AlertCalibration
            | TriggerDataType::TelemetryAdvisor => (),
        }
    }

    fn set_on(&self, usage: &mut FeatureUsage) {
        for (feature, runs) in [
            ("alert", &self.alerts),
            ("pipeline", &self.pipelines),
            ("report", &self.reports),
            ("slo", &self.slos),
        ] {
            usage.set(format!("num_{feature}_runs_24h"), runs.total);
            usage.set(format!("num_{feature}_run_errors_24h"), runs.errors);
        }
        usage.set("num_alert_firings_24h", self.alert_firings);
        usage.set("num_synthetics_runs_24h", self.synthetics);
    }
}

/// The feature-usage fields for a heartbeat, recounted when the stored ones are a day old; None
/// when this node sends no telemetry or the meta store cannot be read.
pub async fn daily_counts() -> Option<HashMap<String, json::Value>> {
    // OpenObserve runs Cloud itself, so it is not an installation to learn from.
    if cfg!(feature = "cloud") || !get_config().common.telemetry_enabled {
        return None;
    }
    let row = match kv_store::get_primary(META_ORG_ID, STORE_KEY).await {
        Ok(row) => row.map(|row| row.value),
        Err(e) => {
            log::warn!("[TELEMETRY] cannot read the feature usage counts: {e}");
            return None;
        }
    };
    let now = now_micros();
    // An entry this build cannot read is replaced like a missing one.
    let stored = row
        .as_deref()
        .and_then(|raw| json::from_slice::<StoredCounts>(raw).ok());
    let previous = match stored {
        Some(stored) if stored.is_current(now) => return Some(stored.fields),
        Some(stored) => stored.fields,
        None => HashMap::new(),
    };
    match claim(row.as_deref(), &previous, now).await {
        Ok(true) => (),
        Ok(false) => return Some(previous),
        Err(e) => {
            log::warn!("[TELEMETRY] cannot claim the feature usage count: {e}");
            return Some(previous);
        }
    }

    let counts = StoredCounts {
        counted_at: now,
        fields: count_all(now).await,
    };
    if let Err(e) = store(&counts).await {
        log::warn!("[TELEMETRY] cannot store the feature usage counts: {e}");
    }
    Some(counts.fields)
}

/// Whether this node is the one to recount. The queriers of a cluster send their heartbeats close
/// together, so the winner stores the `previous` fields as current until its count is done.
async fn claim(
    seen: Option<&[u8]>,
    previous: &HashMap<String, json::Value>,
    now: i64,
) -> Result<bool, anyhow::Error> {
    let claimed = json::to_vec(&StoredCounts {
        counted_at: now - DAY_MICROS + CLAIM_MICROS,
        fields: previous.clone(),
    })?;
    Ok(kv_store::compare_and_set(META_ORG_ID, STORE_KEY, seen, &claimed).await?)
}

async fn store(counts: &StoredCounts) -> Result<(), anyhow::Error> {
    kv_store::set(META_ORG_ID, STORE_KEY, &json::to_vec(counts)?).await?;
    Ok(())
}

async fn count_all(now: i64) -> HashMap<String, json::Value> {
    let since = now - DAY_MICROS;
    let db = infra::db::get_orm_client_ro().await;
    let mut usage = FeatureUsage::new(COUNT_BUDGET);

    usage.set("mcp_enabled", get_config().common.mcp_enabled);
    set_active_streams(&mut usage, since);
    count_tables(&mut usage, db, now).await;
    #[cfg(feature = "enterprise")]
    count_enterprise(&mut usage, db, since).await;
    if let Some(ingested) = usage.in_time("ingested size", sum_ingested(now)).await {
        ingested.set_on(&mut usage);
    }
    // Last, so a slow search cannot use up the time of the other counts.
    if let Some(runs) = usage.in_time("run counts", count_runs(since, now)).await {
        runs.set_on(&mut usage);
    }
    usage.into_fields()
}

fn set_active_streams(usage: &mut FeatureUsage, since: i64) {
    if !stats::is_loaded() {
        log::warn!("[TELEMETRY] left out active streams: stream stats are not loaded");
        return;
    }
    let active = ActiveStreams::count(stats::newest_times(), since);
    usage.set("num_logs_streams_active_24h", active.logs);
    usage.set("num_metrics_streams_active_24h", active.metrics);
    usage.set("num_traces_streams_active_24h", active.traces);
    usage.set("num_rum_orgs_active_24h", active.rum_orgs);
    usage.set(
        "num_session_replay_orgs_active_24h",
        active.session_replay_orgs,
    );
}

#[rustfmt::skip]
async fn count_tables(usage: &mut FeatureUsage, db: &DatabaseConnection, now: i64) {
    let every = Condition::all;
    usage.count("num_rum_funnels", count_rows::<rum_pa_funnels::Entity>(db, every())).await;
    usage.count("num_rum_named_events", count_rows::<rum_pa_named_events::Entity>(db, every())).await;
    usage.count("num_public_dashboards", public_dashboards::count_published(db, now)).await;
    usage.count("num_composite_alerts", count_rows::<alert_composites::Entity>(db, every())).await;
    usage.count("num_reports", count_rows::<reports::Entity>(db, every())).await;
    usage.count("num_slos", count_rows::<slos::Entity>(db, every())).await;
    usage.count("num_synthetics_checks", count_rows::<synthetics_checks::Entity>(db, every())).await;
    usage.count("num_status_pages", count_rows::<status_pages::Entity>(db, every())).await;
    let pipelines = infra::pipeline::count_user_pipelines(db);
    if let Some((scheduled, realtime)) = usage.in_time("pipelines", pipelines).await {
        usage.set("num_scheduled_pipelines", scheduled);
        usage.set("num_realtime_pipelines", realtime);
    }
}

/// Sets what only this crate can check; o2-enterprise counts the rest.
#[cfg(feature = "enterprise")]
async fn count_enterprise(usage: &mut FeatureUsage, db: &DatabaseConnection, since: i64) {
    use crate::alerts::incidents::{incidents_enabled, rca_agent_available};
    let rca_enabled = o2_enterprise::enterprise::common::config::get_config()
        .incidents
        .rca_enabled;
    let external_users = common::infra::config::USERS
        .iter()
        .filter(|user| user.user_type.is_external())
        .count();
    usage.set("incidents_enabled", incidents_enabled());
    usage.set("autobot_enabled", rca_agent_available());
    usage.set(
        "autoinvestigate_enabled",
        rca_enabled && rca_agent_available(),
    );
    usage.set("autoresolve_enabled", crate::autoresolve::autoresolve_on());
    usage.set("num_external_users", external_users);
    o2_enterprise::enterprise::feature_usage::count(usage, db, since).await;
}

/// The last 24 complete hours that ended an hour ago, by when files of that time are registered.
fn ingested_window(now: i64) -> (i64, i64) {
    let end = now - now % hour_micros(1) - hour_micros(1);
    (end - DAY_MICROS, end)
}

/// Whether users sent this `org/type/name` stream, and OpenObserve did not write it.
fn is_sent_by_users(key: &str) -> bool {
    let mut parts = key.splitn(3, '/').skip(1);
    let (Some(stream_type), Some(name)) = (parts.next(), parts.next()) else {
        return false;
    };
    matches!(stream_type, "logs" | "metrics" | "traces")
        && user_data_org(key).is_some()
        && !is_feature_writer_stream(name)
        && ![RESULTS_STREAM, STEP_RESULTS_STREAM].contains(&name)
        && !(stream_type == "metrics" && name.starts_with(SERVICE_GRAPH_METRICS_PREFIX))
}

/// Any failed batch is an error, never a low sum.
async fn sum_ingested(now: i64) -> Result<Ingested, anyhow::Error> {
    if !stats::is_loaded() {
        anyhow::bail!("stream stats are not loaded");
    }
    let window = ingested_window(now);
    let streams: Vec<String> = stats::newest_times()
        .filter(|(key, newest)| *newest >= window.0 && is_sent_by_users(key))
        .map(|(key, _)| key)
        .collect();
    let mut ingested = Ingested::default();
    for batch in streams.chunks(INGESTED_BATCH) {
        for (stream, bytes) in file_list::ingested_bytes(batch, window).await? {
            ingested.add(&stream, bytes);
        }
    }
    Ok(ingested)
}

/// This region's runs in `since..now`; a partial or refused search is an error, never a low count.
async fn count_runs(since: i64, now: i64) -> Result<RunCounts, anyhow::Error> {
    let schema = infra::schema::get_cache(META_ORG_ID, TRIGGERS_STREAM, StreamType::Logs).await?;
    if schema.is_empty() {
        return Ok(RunCounts::default());
    }
    gate::check_search_allowed(META_ORG_ID, Some((TRIGGERS_STREAM, StreamType::Logs)))?;
    let sql = format!(
        "SELECT module, is_realtime, status, count(*) AS runs FROM \"{TRIGGERS_STREAM}\" \
         GROUP BY module, is_realtime, status"
    );
    let req = Request::new(sql, since, now)
        .with_size(MAX_RUN_GROUPS)
        .with_timeout(COUNT_BUDGET.as_secs() as i64)
        .with_search_type(SearchEventType::Other)
        .with_regions(vec!["local".to_string()], vec!["local".to_string()]);
    let input = SearchInput::internal(ider::ksuid(), META_ORG_ID, StreamType::Logs, req);
    let resp = SearchService::search_by_partitions(input).await?;
    if resp.is_partial {
        anyhow::bail!("partial search: {}", resp.function_error.join(", "));
    }
    Ok(RunCounts::from_rows(&resp.hits))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(module: &str, is_realtime: bool, status: &str, runs: u64) -> json::Value {
        json::json!({"module": module, "is_realtime": is_realtime, "status": status, "runs": runs})
    }

    #[test]
    fn a_result_is_current_for_a_day() {
        let stored = StoredCounts {
            counted_at: 10 * DAY_MICROS,
            fields: HashMap::new(),
        };
        for (after, current) in [
            (0, true),
            (DAY_MICROS - 1, true),
            (DAY_MICROS, false),
            (-1_000_000, true),
            (-DAY_MICROS, false),
        ] {
            assert_eq!(
                stored.is_current(stored.counted_at + after),
                current,
                "{after}"
            );
        }
    }

    #[test]
    fn active_streams_leave_out_old_internal_and_product_made_data() {
        let streams = [
            ("acme/logs/app", 100),
            ("acme/logs/old", 99),
            ("acme/logs/slo_slices", 200),
            ("_meta/logs/triggers", 200),
            ("acme/logs/synthetics_results", 200),
            ("acme/logs/_o2_dbm_server", 200),
            ("acme/logs/_rumlog", 200),
            ("acme/logs/_rumdata", 200),
            ("other/logs/_rumdata", 100),
            ("old/logs/_rumdata", 99),
            ("acme/logs/_sessionreplay", 200),
            ("acme/metrics/up/with/slash", 200),
            ("acme/metrics/up", 200),
            ("acme/metrics/traces_service_graph_request_total", 200),
            ("acme/traces/default", 300),
            ("acme/traces/_o2_internal", 300),
            ("acme/metadata/trace_list_index", 300),
        ];
        let streams = streams.into_iter().map(|(key, t)| (key.to_string(), t));
        assert_eq!(
            ActiveStreams::count(streams, 100),
            ActiveStreams {
                logs: 1,
                metrics: 2,
                traces: 1,
                rum_orgs: 2,
                session_replay_orgs: 1,
            }
        );
    }

    #[test]
    fn the_ingested_window_is_24_complete_hours_that_ended_an_hour_ago() {
        let hour = hour_micros(1);
        for now in [100 * hour, 100 * hour + 1, 101 * hour - 1] {
            assert_eq!(ingested_window(now), (75 * hour, 99 * hour));
        }
    }

    #[test]
    fn ingested_size_covers_only_what_users_sent() {
        for (key, sent) in [
            ("acme/logs/app", true),
            ("acme/metrics/up/with/slash", true),
            ("acme/traces/default", true),
            ("acme/logs/_rumdata", true),
            ("acme/logs/_rumlog", true),
            ("acme/logs/_sessionreplay", true),
            ("acme/logs/_o2_dbm_server", true),
            ("acme/logs/_o2_sessionreplay_resources", false),
            ("acme/logs/synthetics_results", false),
            ("acme/logs/synthetics_step_results", false),
            ("acme/logs/slo_slices", false),
            ("acme/logs/_o2_alert_calibration_digests", false),
            ("_meta/logs/triggers", false),
            ("_meta/logs/usage", false),
            ("acme/metrics/traces_service_graph_request_total", false),
            ("acme/logs/traces_service_graph_request_total", true),
            ("acme/metadata/trace_list_index", false),
            ("acme/logs", false),
        ] {
            assert_eq!(is_sent_by_users(key), sent, "{key}");
        }
    }

    #[test]
    fn ingested_size_is_zero_only_when_nothing_came_in() {
        let mut ingested = Ingested::default();
        ingested.add("acme/logs/app", 1);
        ingested.add("acme/metrics/up", 1024 * 1024);
        ingested.add("acme/metrics/down", 1);
        let mut usage = FeatureUsage::new(COUNT_BUDGET);
        ingested.set_on(&mut usage);
        let fields = usage.into_fields();
        assert_eq!(fields["logs_ingested_mb_24h"], 1);
        assert_eq!(fields["metrics_ingested_mb_24h"], 2);
        assert_eq!(fields["traces_ingested_mb_24h"], 0);
    }

    #[test]
    fn every_status_lands_in_the_right_alert_count() {
        for (status, realtime, total, errors, firings) in [
            ("firing", false, 1, 0, 1),
            ("notify_failed", false, 1, 0, 1),
            ("normal", false, 1, 0, 0),
            ("succeeded", false, 1, 0, 0),
            ("pending", false, 1, 0, 0),
            ("suppressed", false, 1, 0, 0),
            ("error", false, 1, 1, 0),
            ("skipped", false, 0, 0, 0),
            ("ack_event", false, 0, 0, 0),
            // Written before the statuses were renamed.
            ("failed", false, 1, 1, 0),
            ("completed", false, 1, 0, 1),
            ("condition_not_satisfied", false, 1, 0, 0),
            ("from_the_future", false, 0, 0, 0),
            ("firing", true, 0, 0, 1),
            ("notify_failed", true, 0, 0, 1),
            ("suppressed", true, 0, 0, 0),
            ("error", true, 0, 0, 0),
        ] {
            assert_eq!(
                RunCounts::from_rows(&[row("alert", realtime, status, 1)]),
                RunCounts {
                    alerts: Runs { total, errors },
                    alert_firings: firings,
                    ..Default::default()
                },
                "{status} {realtime}"
            );
        }
    }

    #[test]
    fn every_module_lands_in_its_feature() {
        let rows = [
            row("alert", false, "normal", 1),
            row("composite", false, "firing", 2),
            row("anomaly_detection", false, "error", 4),
            // An old anomaly row does not say here whether it fired.
            row("anomaly_detection", false, "completed", 8),
            row("derived_stream", false, "completed", 3),
            row("derived_stream", false, "failed", 1),
            row("report", false, "succeeded", 5),
            row("cached_report", false, "error", 6),
            row("slo", false, "succeeded", 7),
            row("slo", false, "notify_failed", 2),
            row("slo", false, "skipped", 100),
            row("synthetics", false, "succeeded", 9),
            row("synthetics", false, "error", 100),
            row("synthetics", false, "skipped", 100),
            row("backfill", false, "succeeded", 100),
            row("anomaly_detection_training", false, "succeeded", 100),
            row("slo_backfill", false, "succeeded", 100),
            row("alert_calibration", false, "succeeded", 100),
            row("telemetry_advisor", false, "succeeded", 100),
            row("from_the_future", false, "succeeded", 100),
        ];
        let runs = |total, errors| Runs { total, errors };
        assert_eq!(
            RunCounts::from_rows(&rows),
            RunCounts {
                alerts: runs(15, 4),
                alert_firings: 2,
                pipelines: runs(4, 1),
                reports: runs(11, 6),
                slos: runs(9, 2),
                synthetics: 9,
            }
        );
    }

    #[tokio::test]
    async fn one_querier_recounts_and_the_others_send_the_previous_counts() {
        crate::ingestion::feature_writer::tests::meta_store().await;
        kv_store::delete(META_ORG_ID, STORE_KEY).await.unwrap();
        let stored = async || {
            let row = kv_store::get_primary(META_ORG_ID, STORE_KEY).await;
            row.unwrap().unwrap().value
        };
        let day = 10 * DAY_MICROS;
        let none = HashMap::new();
        assert!(claim(None, &none, day).await.unwrap());
        assert!(!claim(None, &none, day).await.unwrap());

        let previous = HashMap::from([("num_slos".to_string(), json::json!(3))]);
        let seen = stored().await;
        assert!(claim(Some(&seen), &previous, day).await.unwrap());
        assert!(!claim(Some(&seen), &previous, day).await.unwrap());
        let claimed: StoredCounts = json::from_slice(&stored().await).unwrap();
        assert_eq!(claimed.fields, previous);
        assert!(claimed.is_current(day + CLAIM_MICROS - 1));
        assert!(!claimed.is_current(day + CLAIM_MICROS));
    }

    #[tokio::test]
    async fn no_triggers_stream_means_no_runs() {
        crate::ingestion::feature_writer::tests::meta_store().await;
        assert_eq!(count_runs(0, 1).await.unwrap(), RunCounts::default());
    }
}
