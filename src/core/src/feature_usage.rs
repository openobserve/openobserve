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
    META_ORG_ID, SIZE_IN_MB, get_config,
    meta::self_reporting::{
        feature_usage::FeatureUsage,
        usage::{USER_SOURCED_STREAM_NAMES, is_feature_writer_stream},
    },
    utils::{json, time::now_micros},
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
use sea_orm::{ColumnTrait, Condition, DatabaseConnection, DbErr};
use serde::{Deserialize, Serialize};

const STORE_KEY: &str = "feature_usage";
/// How long a result is reused, and the window the `_24h` counts cover.
const DAY_MICROS: i64 = 24 * 60 * 60 * 1_000_000;
/// The longest a recount may hold up the heartbeat.
const COUNT_BUDGET: Duration = Duration::from_secs(60);
/// How long other queriers wait for the one that recounts; past it, the next one tries.
const CLAIM_MICROS: i64 = 10 * 60 * 1_000_000;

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
    if let Some(ingested) = usage.in_time("ingested size", sum_ingested(db, now)).await {
        ingested.set_on(&mut usage);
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
    usage.count("num_composite_alerts", count_rows::<alert_composites::Entity>(db, only_enabled(alert_composites::Column::Enabled))).await;
    usage.count("num_reports", count_rows::<reports::Entity>(db, only_enabled(reports::Column::Enabled))).await;
    usage.count("num_slos", count_rows::<slos::Entity>(db, only_enabled(slos::Column::Enabled))).await;
    usage.count("num_synthetics_checks", count_rows::<synthetics_checks::Entity>(db, only_enabled(synthetics_checks::Column::Enabled))).await;
    usage.count("num_status_pages", count_rows::<status_pages::Entity>(db, every())).await;
    let pipelines = infra::pipeline::count_user_pipelines(db);
    if let Some((scheduled, realtime)) = usage.in_time("pipelines", pipelines).await {
        usage.set("num_scheduled_pipelines", scheduled);
        usage.set("num_realtime_pipelines", realtime);
    }
}

fn only_enabled(enabled: impl ColumnTrait) -> Condition {
    Condition::all().add(enabled.eq(true))
}

/// Sets what only this crate can check; o2-enterprise counts the rest.
#[cfg(feature = "enterprise")]
async fn count_enterprise(usage: &mut FeatureUsage, db: &DatabaseConnection, since: i64) {
    use config::meta::feature::Feature;
    use o2_enterprise::enterprise::license::check_features;

    let o2cfg = o2_enterprise::enterprise::common::config::get_config();
    // Telemetry describes the installation, so it reads the cluster license, not an org's contract.
    let incidents_enabled = o2cfg.incidents.enabled && check_features(&[Feature::Incidents]);
    let autobot_enabled =
        o2cfg.ai.enabled && o2cfg.ai.has_agent_target() && check_features(&[Feature::AiAssistant]);
    let external_users = common::infra::config::USERS
        .iter()
        .filter(|user| user.user_type.is_external())
        .count();
    usage.set("incidents_enabled", incidents_enabled);
    usage.set("autobot_enabled", autobot_enabled);
    usage.set(
        "autoinvestigate_enabled",
        o2cfg.incidents.rca_enabled && autobot_enabled,
    );
    usage.set("autoresolve_enabled", crate::autoresolve::autoresolve_on());
    usage.set("num_external_users", external_users);
    o2_enterprise::enterprise::feature_usage::count(usage, db, since).await;
}

/// Yesterday 00:00 UTC, where the recent rows of `stream_stats` start.
fn start_of_yesterday(now: i64) -> i64 {
    now - now % DAY_MICROS - DAY_MICROS
}

/// A stream's recent `bytes` as a daily average; `oldest` is the oldest data time among them.
fn daily_bytes(bytes: i64, oldest: i64, now: i64) -> i64 {
    // Until the first stats scan after midnight UTC, the recent files start a day earlier.
    let days = (now - oldest.min(start_of_yesterday(now))) as f64 / DAY_MICROS as f64;
    (bytes as f64 / days).ceil() as i64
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

/// Data dated since yesterday 00:00 UTC, as an average per day.
async fn sum_ingested(db: &DatabaseConnection, now: i64) -> Result<Ingested, DbErr> {
    let mut ingested = Ingested::default();
    for (stream, oldest, bytes) in file_list::recent_sizes(db, start_of_yesterday(now)).await? {
        if is_sent_by_users(&stream) {
            ingested.add(&stream, daily_bytes(bytes, oldest, now));
        }
    }
    Ok(ingested)
}

#[cfg(test)]
mod tests {
    use sea_orm::{ConnectionTrait, Database};

    use super::*;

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
    fn recent_bytes_become_a_daily_average() {
        let hour = DAY_MICROS / 24;
        let yesterday = 9 * DAY_MICROS;
        for (bytes, oldest, now, expected) in [
            (2400, yesterday, 10 * DAY_MICROS, 2400),
            (3600, yesterday, 10 * DAY_MICROS + 12 * hour, 2400),
            // A stream that started today is still spread over the whole window.
            (3600, 10 * DAY_MICROS, 10 * DAY_MICROS + 12 * hour, 2400),
            // Just after midnight the last scan still covers the day before yesterday.
            (4800, 8 * DAY_MICROS, 10 * DAY_MICROS, 2400),
            (1, yesterday, 11 * DAY_MICROS - 1, 1),
        ] {
            assert_eq!(daily_bytes(bytes, oldest, now), expected, "{bytes} {now}");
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

    #[tokio::test]
    async fn ingested_size_sums_the_recent_stats_of_user_streams() {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        assert!(sum_ingested(&db, DAY_MICROS).await.is_err());
        db.execute_unprepared(
            "CREATE TABLE stream_stats \
             (stream TEXT, min_ts BIGINT, max_ts BIGINT, original_size BIGINT, is_recent BOOLEAN)",
        )
        .await
        .unwrap();
        assert_eq!(
            sum_ingested(&db, 10 * DAY_MICROS).await.unwrap(),
            Ingested::default()
        );
        let yesterday = 9 * DAY_MICROS;
        let (before, two_days_ago) = (yesterday - 1, yesterday - DAY_MICROS);
        // The stats job leaves the rows of an idle installation as they were.
        db.execute_unprepared(&format!(
            "INSERT INTO stream_stats VALUES \
             ('acme/logs/app', {yesterday}, {yesterday}, 10, true), \
             ('other/logs/app', {yesterday}, {yesterday}, 20, true), \
             ('acme/logs/app', 1, {yesterday}, 1000, false), ('acme/logs/idle', 0, 0, 0, true), \
             ('acme/metrics/up', {yesterday}, {yesterday}, 5, true), \
             ('_meta/logs/usage', {yesterday}, {yesterday}, 99, true), \
             ('acme/traces/stopped', {two_days_ago}, {before}, 1000, true), \
             ('acme/traces/default', {two_days_ago}, {yesterday}, 14, true)"
        ))
        .await
        .unwrap();
        assert_eq!(
            sum_ingested(&db, 10 * DAY_MICROS).await.unwrap(),
            Ingested {
                logs: 30,
                metrics: 5,
                traces: 7,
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
}
