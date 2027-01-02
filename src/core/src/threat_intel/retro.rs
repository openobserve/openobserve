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

//! One batched sweep over the lookback when a list or feed adds indicators (design 27).

use config::{
    meta::{
        alerts::incidents::{IncidentSeverity, SYSTEM_USER_EMAIL},
        stream::StreamType,
    },
    utils::{
        json::{Map, Value, json},
        time::now_micros,
    },
};
use db::user::is_root_user;
use futures::{StreamExt, stream};
use infra::table::{kv_store, security_intel_feeds::Model as Feed, security_intel_indicators};
use o2_enterprise::enterprise::security::{
    intel::{
        IndicatorType, IntelSeverity,
        matcher::{Indicator, SourceKind},
        plan::{SWEEP_CONCURRENCY, SweepTask, capped, mapped_columns, plan_sweep},
        sweep::{
            IndicatorMatch, SweepIndicator, SweepRows, fold_matches, sweep_columns,
            sweep_row_limit, sweep_sql, sweep_values,
        },
    },
    sources::selection::is_internal_stream,
    streams::is_security_source,
};

use crate::{
    alerts::incidents::{CaseEvent, EventCaseOpening, attach_event_to_case},
    authz::unavailable::AuthzUnavailable,
    security::unreadable_streams,
    users::get_user,
};

/// Most new indicators one change sweeps; the plan's query cap bounds it further.
const MAX_RETRO_INDICATORS: u64 = 10_000;
const CASE_KEY_PREFIX: &str = "security_intel_match/retro_case/";
const HOUR_MICROS: i64 = 3_600_000_000;

/// A Security source: its name, source type and stored columns.
type Source = (String, String, Vec<String>);

/// After a feed sync that changed rows: tell every node, then sweep what it added as its creator.
pub async fn feed_synced(feed: &Feed, started_at: i64) {
    super::publish_change(&feed.org_id).await;
    let (org_id, feed_id, feed_name, creator) = (
        feed.org_id.clone(),
        feed.id.clone(),
        feed.name.clone(),
        feed.created_by.clone(),
    );
    tokio::spawn(async move {
        let rows = match security_intel_indicators::added_since(
            &org_id,
            &feed_id,
            started_at,
            MAX_RETRO_INDICATORS,
        )
        .await
        {
            Ok(rows) => rows,
            Err(e) => {
                log::error!("[THREAT_INTEL] reading what feed {feed_id} of {org_id} added: {e}");
                return;
            }
        };
        let added = rows.iter().filter_map(|row| {
            o2_enterprise::enterprise::security::intel::matcher::feed_indicator(
                &row.kind,
                &row.value,
                row.confidence,
                &row.severity,
                &row.tlp,
                row.valid_until,
                row.last_seen,
            )
        });
        let key = case_key(SourceKind::Feed, &feed_id);
        sweep_added(&org_id, (&key, &feed_name), &creator, added.collect()).await;
    });
}

/// After the Security add route stored indicators on a list; the sweep runs as `user_id`.
pub fn list_added(org_id: &str, table: &str, user_id: &str, added: Vec<Indicator>) {
    let (org_id, table, user_id) = (org_id.to_string(), table.to_string(), user_id.to_string());
    tokio::spawn(async move {
        let key = case_key(SourceKind::List, &table);
        sweep_added(&org_id, (&key, &table), &user_id, added).await
    });
}

/// Sweeps the Security sources `actor` may read for `added`; sightings go to the case `key` names.
pub async fn sweep_added(
    org_id: &str,
    (key, source): (&str, &str),
    actor: &str,
    added: Vec<Indicator>,
) {
    if !crate::security::security_licensed() {
        return;
    }
    let settings = match super::load_settings(org_id).await {
        Ok(settings) => settings,
        Err(e) => {
            log::error!("[THREAT_INTEL] retro-hunt settings of {org_id}: {e}");
            return;
        }
    };
    let indicators = retro_indicators(added, source, settings.min_confidence);
    if indicators.is_empty() {
        return;
    }
    let end = now_micros();
    let start = end - i64::from(settings.retro_hunt_hours) * HOUR_MICROS;
    if !is_root_user(actor) && get_user(Some(org_id), actor).await.is_none() {
        log::info!(
            "[THREAT_INTEL] retro-hunt of {source} in {org_id} skipped: {actor} no longer exists"
        );
        return;
    }
    let streams = match readable_sources(org_id, actor, security_streams(org_id).await).await {
        Ok(streams) => streams,
        Err(e) => {
            log::warn!("[THREAT_INTEL] retro-hunt of {source} in {org_id} skipped: {e}");
            return;
        }
    };
    if streams.is_empty() {
        log::info!(
            "[THREAT_INTEL] retro-hunt of {source} in {org_id} skipped: {actor} may read no Security source"
        );
        return;
    }
    let tasks = retro_plan(&streams, &indicators);
    let queue = capped(&tasks).to_vec();
    let was_capped = queue.len() < tasks.len();
    let results: Vec<SweepRows> = stream::iter(queue)
        .map(|task| {
            let org_id = org_id.to_string();
            async move { search(&org_id, actor, task, (start, end)).await }
        })
        .buffered(SWEEP_CONCURRENCY)
        .filter_map(|rows| async move { rows })
        .collect()
        .await;
    let matches = fold_matches(&indicators, &results);
    if matches.is_empty() {
        return;
    }
    if let Err(e) = file_case(org_id, (key, source), &matches, was_capped).await {
        log::error!("[THREAT_INTEL] filing the retro-hunt case of {source} in {org_id}: {e}");
    }
}

/// The added indicators worth a sweep: confident enough, typed for it, most severe first.
fn retro_indicators(
    added: Vec<Indicator>,
    source: &str,
    min_confidence: u8,
) -> Vec<SweepIndicator> {
    added
        .into_iter()
        .filter(|i| i.confidence >= min_confidence && i.kind != IndicatorType::Cidr)
        .map(|i| SweepIndicator {
            indicator: i.value,
            kind: i.kind,
            severity: i.severity,
            confidence: f64::from(i.confidence),
            table: source.to_string(),
        })
        .collect()
}

/// The sweep's queries, one stream's columns per indicator type as the Security sweep picks them.
fn retro_plan(streams: &[Source], indicators: &[SweepIndicator]) -> Vec<SweepTask> {
    let values = sweep_values(indicators);
    let names: Vec<String> = streams.iter().map(|(name, ..)| name.clone()).collect();
    plan_sweep(
        &names,
        |s, kind| {
            let (_, source_type, fields) = &streams[s];
            let mapped = mapped_columns(source_type, fields);
            sweep_columns(
                kind,
                fields,
                mapped.get(&kind).map_or(&[][..], Vec::as_slice),
            )
        },
        &values,
    )
}

/// The org's Security sources with their source type and stored columns.
async fn security_streams(org_id: &str) -> Vec<Source> {
    let prefix = format!("{org_id}/{}/", StreamType::Logs);
    let mut out = vec![];
    for key in infra::schema::list_stream_settings_keys(org_id) {
        let Some(name) = key.strip_prefix(&prefix) else {
            continue;
        };
        let Some(settings) = infra::schema::get_stream_settings_atomic(&key) else {
            continue;
        };
        if !is_security_source(settings.security.as_ref()) || is_internal_stream(org_id, name) {
            continue;
        }
        let Ok(schema) = infra::schema::get(org_id, name, StreamType::Logs).await else {
            continue;
        };
        let fields: Vec<String> = schema.fields().iter().map(|f| f.name().clone()).collect();
        if fields.is_empty() {
            continue;
        }
        let source_type = settings
            .security
            .as_ref()
            .map(|s| s.source_type.clone())
            .unwrap_or_default();
        out.push((name.to_string(), source_type, fields));
    }
    out
}

/// The sources `user_id` may read, judged as the interactive sweep judges each one.
async fn readable_sources(
    org_id: &str,
    user_id: &str,
    streams: Vec<Source>,
) -> Result<Vec<Source>, AuthzUnavailable> {
    let unreadable = unreadable_streams(
        org_id,
        user_id,
        streams.iter().map(|(name, ..)| name.as_str()),
    )
    .await?;
    Ok(streams
        .into_iter()
        .filter(|(name, ..)| !unreadable.contains(name))
        .collect())
}

/// One sweep query under `user_id`'s own grants, led by a querier: this runs on ingesters too.
async fn search(
    org_id: &str,
    user_id: &str,
    task: SweepTask,
    (start, end): (i64, i64),
) -> Option<SweepRows> {
    use search_service::input::SearchInput;

    let size = sweep_row_limit(&task.parts) + 1;
    let req = config::meta::search::Request::new(
        sweep_sql(&task.stream, &task.parts, &task.identity),
        start,
        end,
    )
    .with_size(size as i64);
    let trace_id = config::ider::generate_trace_id();
    let input =
        SearchInput::internal(&trace_id, org_id, StreamType::Logs, req).with_user_id(Some(user_id));
    let found = search_service::grpc_search::grpc_search(input)
        .await
        .and_then(|output| output.into_response());
    match found {
        Ok(res) => Some(SweepRows {
            stream: task.stream,
            rows: res.hits,
        }),
        Err(e) => {
            log::warn!(
                "[THREAT_INTEL] retro-hunt query on {org_id}/{} failed: {e}",
                task.stream
            );
            None
        }
    }
}

/// Adds to the source's last retro-hunt case while it is open, else opens one.
async fn file_case(
    org_id: &str,
    (key, source): (&str, &str),
    matches: &[IndicatorMatch],
    capped: bool,
) -> Result<(), anyhow::Error> {
    let key = format!("{CASE_KEY_PREFIX}{key}");
    let previous = kv_store::get(org_id, &key)
        .await?
        .and_then(|row| String::from_utf8(row.value).ok());
    let open = match previous {
        Some(id) => infra::table::alert_incidents::get(org_id, &id)
            .await?
            .filter(|case| case.status != "resolved")
            .map(|case| case.id),
        None => None,
    };
    let first = &matches[0];
    let sighting = first.sightings.first();
    let event = CaseEvent {
        stream: sighting.map(|s| s.stream.clone()).unwrap_or_default(),
        at: first.first,
        fields: case_fields(source, first),
        image: None,
        opening: EventCaseOpening {
            severity: Some(retro_priority(matches)),
            entities: Vec::new(),
            note: Some(case_note(source, matches, capped)),
        },
    };
    let title = format!("Threat intel retro-hunt: {source}");
    let case = attach_event_to_case(
        org_id,
        open.as_deref(),
        Some(&title),
        &event,
        SYSTEM_USER_EMAIL,
    )
    .await?;
    kv_store::set(org_id, &key, case.id.as_bytes()).await?;
    Ok(())
}

/// A source's retro-hunt case key: its kind and id, since names repeat and feeds are renamed.
fn case_key(kind: SourceKind, id: &str) -> String {
    match kind {
        SourceKind::List => format!("list/{id}"),
        SourceKind::Feed => format!("feed/{id}"),
    }
}

fn case_fields(source: &str, found: &IndicatorMatch) -> Map<String, Value> {
    let sighting = found.sightings.first();
    let fields = json!({
        "o2_intel_match": true,
        "o2_intel_indicators": serde_json::to_string(&[&found.indicator.indicator]).unwrap_or_default(),
        "o2_intel_sources": serde_json::to_string(&[source]).unwrap_or_default(),
        "o2_intel_confidence": found.indicator.confidence.round() as i64,
        "intel_type": found.indicator.kind.as_str(),
        "column": sighting.map(|s| s.column.clone()).unwrap_or_default(),
        "value": sighting.map(|s| s.raw.clone()).unwrap_or_default(),
        "events": found.hits,
        "first_seen": found.first,
        "last_seen": found.last,
    });
    fields.as_object().cloned().unwrap_or_default()
}

/// P2, or P1 when a critical indicator was seen.
fn retro_priority(matches: &[IndicatorMatch]) -> IncidentSeverity {
    if matches
        .iter()
        .any(|m| m.indicator.severity == IntelSeverity::Critical)
    {
        IncidentSeverity::P1
    } else {
        IncidentSeverity::P2
    }
}

fn case_note(source: &str, matches: &[IndicatorMatch], capped: bool) -> String {
    let listed: Vec<String> = matches
        .iter()
        .take(20)
        .map(|m| format!("{} ({} events)", m.indicator.indicator, m.hits))
        .collect();
    let mut note = format!(
        "{} indicators {source} added were already seen: {}",
        matches.len(),
        listed.join(", ")
    );
    if matches.len() > listed.len() {
        note.push_str(&format!(" and {} more", matches.len() - listed.len()));
    }
    if capped {
        note.push_str(". The sweep hit its query cap, so some indicators were not checked");
    }
    note
}

#[cfg(test)]
mod tests {
    use o2_enterprise::enterprise::security::intel::{matcher::Tlp, sweep::SweepType};

    use super::*;

    fn added(kind: IndicatorType, value: &str, confidence: u8) -> Indicator {
        Indicator {
            kind,
            value: value.to_string(),
            confidence,
            severity: IntelSeverity::High,
            tlp: Tlp::Clear,
            valid_until: None,
            seen: 0,
        }
    }

    #[test]
    fn test_a_retro_case_is_keyed_by_the_source_not_its_name() {
        assert_ne!(
            case_key(SourceKind::List, "ioc_c2"),
            case_key(SourceKind::Feed, "ioc_c2")
        );
        assert_eq!(case_key(SourceKind::Feed, "f1"), "feed/f1");
    }

    #[test]
    fn test_the_retro_hunt_sweeps_only_new_confident_indicators() {
        let indicators = retro_indicators(
            vec![
                added(IndicatorType::Ip, "45.137.21.9", 90),
                added(IndicatorType::Ip, "10.0.0.1", 20),
                added(IndicatorType::Cidr, "203.0.113.0/24", 90),
                added(IndicatorType::Domain, "evil.example", 70),
            ],
            "URLhaus",
            50,
        );
        let values: Vec<&str> = indicators.iter().map(|i| i.indicator.as_str()).collect();
        assert_eq!(values, ["45.137.21.9", "evil.example"]);
        assert!(indicators.iter().all(|i| i.table == "URLhaus"));
        let streams = vec![
            (
                "sysmon".to_string(),
                "windows_sysmon_process".to_string(),
                vec!["_timestamp".to_string(), "dst_endpoint_ip".to_string()],
            ),
            (
                "dns".to_string(),
                String::new(),
                vec!["_timestamp".to_string(), "query".to_string()],
            ),
        ];
        let tasks = retro_plan(&streams, &indicators);
        assert_eq!(tasks.len(), 2, "one query per stream for one batch");
        let sysmon = tasks.iter().find(|t| t.stream == "sysmon").unwrap();
        let ip = sysmon
            .parts
            .iter()
            .find(|p| p.kind == SweepType::Ip)
            .unwrap();
        assert_eq!(ip.columns, ["dst_endpoint_ip"]);
        let dns = tasks.iter().find(|t| t.stream == "dns").unwrap();
        assert!(dns.parts.iter().any(|p| p.kind == SweepType::Domain));
    }

    #[cfg(feature = "test-utils")]
    #[tokio::test]
    async fn test_the_retro_hunt_plans_only_the_sources_its_actor_may_read() {
        let checker = crate::authz::fake_checker();
        let org = format!("retro_{}", config::ider::ksuid());
        let (author, outsider) = (
            format!("{}@example.com", config::ider::ksuid()),
            format!("{}@example.com", config::ider::ksuid()),
        );
        checker.grant_read(
            &author,
            &crate::authz::TypedStream {
                org_id: org.clone(),
                stream_type: StreamType::Logs,
                name: "dns".to_string(),
            },
        );
        let sources = || {
            vec![
                (
                    "sysmon".to_string(),
                    "windows_sysmon_process".to_string(),
                    vec!["_timestamp".to_string(), "dst_endpoint_ip".to_string()],
                ),
                (
                    "dns".to_string(),
                    String::new(),
                    vec!["_timestamp".to_string(), "query".to_string()],
                ),
            ]
        };
        let readable = readable_sources(&org, &author, sources()).await.unwrap();
        let names: Vec<&str> = readable.iter().map(|(name, ..)| name.as_str()).collect();
        assert_eq!(names, ["dns"]);
        let indicators = retro_indicators(
            vec![
                added(IndicatorType::Ip, "45.137.21.9", 90),
                added(IndicatorType::Domain, "evil.example", 90),
            ],
            "ioc_c2",
            50,
        );
        let tasks = retro_plan(&readable, &indicators);
        assert!(!tasks.is_empty());
        assert!(tasks.iter().all(|t| t.stream == "dns"), "{tasks:?}");
        assert!(
            readable_sources(&org, &outsider, sources())
                .await
                .unwrap()
                .is_empty(),
            "no grant reads no source"
        );
    }

    #[test]
    fn test_the_case_note_names_the_source_and_the_cap() {
        let found = IndicatorMatch {
            indicator: retro_indicators(
                vec![added(IndicatorType::Ip, "45.137.21.9", 90)],
                "URLhaus",
                50,
            )
            .remove(0),
            sightings: vec![],
            hits: 3,
            first: 1,
            last: 2,
        };
        let note = case_note("URLhaus", std::slice::from_ref(&found), true);
        assert!(
            note.starts_with(
                "1 indicators URLhaus added were already seen: 45.137.21.9 (3 events)"
            )
        );
        assert!(note.contains("query cap"));
        assert_eq!(
            retro_priority(std::slice::from_ref(&found)),
            IncidentSeverity::P2
        );
        let fields = case_fields("URLhaus", &found);
        assert_eq!(fields["o2_intel_match"], Value::Bool(true));
        assert_eq!(fields["events"], json!(3));
    }
}
