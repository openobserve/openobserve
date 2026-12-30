// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

//! Whether anything enabled that alerts reads a stopped stream.

use config::meta::stream::StreamType;
use infra::db::get_orm_client_ro;
use o2_enterprise::enterprise::autoobserve::severity::AlertUse;

use crate::{
    authz::{QuerySource, TypedStream, resolve_query_sources},
    background_access::{alert_sources, anomaly_sources, slo_sources},
};

/// Whether an enabled alert, SLO or alerting detector of `org` reads any of `streams`, given as
/// (type, name). A combined alert reads through its members, which count here as alerts.
pub(crate) async fn alert_use(org: &str, streams: &[(String, String)]) -> AlertUse {
    let streams: Vec<TypedStream> = streams
        .iter()
        .map(|(stream_type, name)| TypedStream {
            org_id: org.to_string(),
            stream_type: StreamType::from(stream_type.as_str()),
            name: name.clone(),
        })
        .collect();
    let alerts = db::alerts::alert::cached_alerts(org, |_, alert| {
        alert.enabled.then(|| alert_sources(org, alert))
    });
    let mut found = use_in(&streams, &alerts.await.concat());
    for read in [slos(org).await, detectors(org).await] {
        if found == AlertUse::Used {
            break;
        }
        match read.map(|sources| use_in(&streams, &sources)) {
            Ok(AlertUse::Unused) => {}
            Ok(other) => found = other,
            Err(e) => {
                log::warn!("[autoobserve] {org}: what alerts read is only partly known: {e}");
                found = AlertUse::Unknown;
            }
        }
    }
    found
}

async fn slos(org: &str) -> anyhow::Result<Vec<QuerySource>> {
    let slos = infra::table::slos::list_decodable(get_orm_client_ro().await, org).await?;
    let enabled = slos.iter().filter(|slo| slo.enabled);
    Ok(enabled.flat_map(slo_sources).collect())
}

async fn detectors(org: &str) -> anyhow::Result<Vec<QuerySource>> {
    let conn = get_orm_client_ro().await;
    let configs = infra::table::anomaly_detection::config::list_by_org(conn, org).await?;
    let alerting = configs.iter().filter(|c| c.enabled && c.alert_enabled);
    Ok(alerting
        .flat_map(|c| {
            let sql = c.custom_sql.as_deref();
            anomaly_sources(org, &c.stream_type, &c.stream_name, sql)
        })
        .collect())
}

/// A query that can't be parsed is Unknown only for a stream it could be reading.
fn use_in(streams: &[TypedStream], sources: &[QuerySource]) -> AlertUse {
    let mut found = AlertUse::Unused;
    for source in sources {
        if !streams.iter().any(|s| could_read(source, s)) {
            continue;
        }
        let read = resolve_query_sources(std::slice::from_ref(source));
        if read.streams.iter().any(|s| streams.contains(s)) {
            return AlertUse::Used;
        }
        if !read.unparseable.is_empty() {
            found = AlertUse::Unknown;
        }
    }
    found
}

/// Cheap, so most queries are never parsed: SQL and VRL name what they read.
fn could_read(source: &QuerySource, stream: &TypedStream) -> bool {
    match source {
        QuerySource::Stream { name, .. } => *name == stream.name,
        QuerySource::PromQl { .. } => stream.stream_type == StreamType::Metrics,
        QuerySource::Sql { sql: text, .. } | QuerySource::Unparseable { source: text, .. } => {
            names(text, &stream.name)
        }
        QuerySource::Vrl { source: text, .. } => {
            stream.stream_type == StreamType::EnrichmentTables && names(text, &stream.name)
        }
        QuerySource::Dashboard { .. } => false,
    }
}

/// Whether `text` holds `name` as a whole word; unquoted SQL names match in any case.
fn names(text: &str, name: &str) -> bool {
    let (text, name) = (text.to_lowercase(), name.to_lowercase());
    let word = |c: char| c.is_alphanumeric() || c == '_';
    text.match_indices(&name).any(|(at, found)| {
        !text[..at].ends_with(word) && !text[at + found.len()..].starts_with(word)
    })
}

#[cfg(test)]
mod tests {
    use config::meta::alerts::{QueryType, alert::Alert};
    use infra::table::entity::{anomaly_detection_config as detectors, slo_status, slos};
    use sea_orm::{ConnectionTrait, EntityTrait, IntoActiveModel, Schema};
    use transform::enrichment::{ENRICHMENT_TABLES, StreamTable};

    use super::*;

    async fn alert_on(
        org: &str,
        stream_type: StreamType,
        stream: &str,
        sql: Option<&str>,
        on: bool,
    ) {
        let mut alert = Alert::default();
        alert.id = Some(<svix_ksuid::Ksuid as svix_ksuid::KsuidLike>::new(
            None, None,
        ));
        alert.org_id = org.to_string();
        alert.enabled = on;
        alert.stream_type = stream_type;
        alert.stream_name = stream.to_string();
        if let Some(sql) = sql {
            alert.query_condition.query_type = QueryType::SQL;
            alert.query_condition.sql = Some(sql.to_string());
        }
        cache(org, alert).await;
    }

    async fn alert_with_vrl(org: &str, vrl: &str) {
        let mut alert = Alert::default();
        alert.id = Some(<svix_ksuid::Ksuid as svix_ksuid::KsuidLike>::new(
            None, None,
        ));
        alert.org_id = org.to_string();
        alert.enabled = true;
        alert.stream_name = "app_2".to_string();
        alert.query_condition.vrl_function = Some(config::utils::base64::encode_url(vrl));
        cache(org, alert).await;
    }

    async fn cache(org: &str, alert: Alert) {
        let key = db::alerts::alert::cache_alert_key(org, &alert.get_unique_key());
        let cached = (Default::default(), std::sync::Arc::new(alert));
        common::infra::config::ALERTS
            .write()
            .await
            .insert(key, cached);
    }

    async fn slo_on(org: &str, stream: &str, on: bool) {
        let slo = serde_json::json!({
            "id": config::ider::generate(), "org": org, "folder_id": "default", "name": stream,
            "sli_type": "count", "config": {"source": {"mode": "single_query", "query": {
                "stream": stream, "stream_type": "logs", "good_expr": "code < 500"
            }}},
            "window_secs": 86_400, "slice_interval_secs": 300, "target": 99.0, "enabled": on
        });
        let slo = serde_json::from_value(slo).unwrap();
        infra::table::slos::create(infra::db::get_orm_client_rw().await, &slo, 1, None)
            .await
            .unwrap();
    }

    async fn detector_on(org: &str, stream: &str, on: bool, alerting: bool) {
        let row = serde_json::json!({
            "anomaly_id": config::ider::generate(), "org_id": org, "stream_name": stream,
            "stream_type": "logs", "enabled": on, "alert_enabled": alerting, "name": "detector",
            "query_mode": "filters", "detection_function": "count(*)",
            "histogram_interval": "5m", "schedule_interval": "1h",
            "detection_window_seconds": 3600, "training_window_days": 7,
            "retrain_interval_days": 7, "threshold": 97, "seasonality": "none",
            "is_trained": false, "current_model_version": 0, "rcf_num_trees": 50,
            "rcf_tree_size": 256, "rcf_shingle_size": 8, "folder_id": "f1", "status": 0,
            "retries": 0, "last_updated": 0, "created_at": 1, "updated_at": 1
        });
        let row: detectors::Model = serde_json::from_value(row).unwrap();
        detectors::Entity::insert(row.into_active_model())
            .exec(infra::db::get_orm_client_rw().await)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn only_what_is_enabled_and_reads_the_stream_makes_it_used() {
        use AlertUse::{Unknown, Unused, Used};
        use StreamType::{Logs, Metrics};

        let _db = crate::alerts::rca_runs::tests::db().await;
        let conn = infra::db::get_orm_client_rw().await;
        let backend = conn.get_database_backend();
        let schema = Schema::new(backend);
        for mut table in [
            schema.create_table_from_entity(slos::Entity),
            schema.create_table_from_entity(slo_status::Entity),
            schema.create_table_from_entity(detectors::Entity),
        ] {
            conn.execute(backend.build(table.if_not_exists()))
                .await
                .unwrap();
        }
        let broken = |stream: &str| format!("SELECT FROM WHERE {stream} (");
        // Each org also holds an unrelated alert, SLO and detector, all enabled.
        for (n, (name, want)) in [
            ("nothing else", Unused),
            ("an alert on it", Used),
            ("a disabled alert", Unused),
            ("an alert on another type of its name", Unused),
            ("an SLO on it", Used),
            ("a disabled SLO", Unused),
            ("a detector that alerts", Used),
            ("a detector that only watches", Unused),
            ("a disabled detector", Unused),
            ("an unreadable query naming it", Unknown),
            ("an unreadable query on another stream", Unused),
            ("an unreadable query and an SLO", Used),
            ("VRL that reads the table", Used),
            ("VRL that reads another table", Unused),
            ("unreadable VRL naming the table", Unknown),
        ]
        .into_iter()
        .enumerate()
        {
            let org = format!("ao_use_{n}_{}", config::ider::generate());
            alert_on(&org, Logs, "app_2", None, true).await;
            slo_on(&org, "other", true).await;
            detector_on(&org, "other", true, true).await;
            match n {
                1 => alert_on(&org, Logs, "app", None, true).await,
                2 => alert_on(&org, Logs, "app", None, false).await,
                3 => alert_on(&org, Metrics, "app", None, true).await,
                4 | 5 => slo_on(&org, "app", n == 4).await,
                6..=8 => detector_on(&org, "app", n != 8, n != 7).await,
                9 => alert_on(&org, Logs, "", Some(&broken("app")), true).await,
                10 => alert_on(&org, Logs, "", Some(&broken("other")), true).await,
                11 => {
                    alert_on(&org, Logs, "", Some(&broken("app")), true).await;
                    slo_on(&org, "app", true).await;
                }
                12..=14 => {
                    let lookup = |table: &str| {
                        format!(".x = get_enrichment_table_record!(\"{table}\", {{\"id\": \"1\"}})")
                    };
                    let vrl = [lookup("app"), lookup("app_2"), ".x = \"app\" (".to_string()];
                    alert_with_vrl(&org, &vrl[n - 12]).await;
                }
                _ => {}
            }
            let tables = ["app", "app_2"].map(|table| (format!("{org}/{table}"), table));
            for (key, table) in &tables {
                let table = StreamTable {
                    org_id: org.clone(),
                    stream_name: table.to_string(),
                    data: Default::default(),
                };
                ENRICHMENT_TABLES.insert(key.clone(), table);
            }
            let stopped_type = if n < 12 { "logs" } else { "enrichment_tables" };
            let stopped = [(stopped_type.to_string(), "app".to_string())];
            let found = alert_use(&org, &stopped).await;
            for (key, _) in &tables {
                ENRICHMENT_TABLES.remove(key);
            }
            assert_eq!(found, want, "{name}");
        }
    }
}
