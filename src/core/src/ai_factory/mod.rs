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

//! AI Factory: the OSS side of the enterprise rollup and read service. It gives the enterprise
//! crate search, ingestion, the meta store and incident reads, and runs the rollup per org.

use std::collections::{HashMap, HashSet};

use async_trait::async_trait;
use config::{
    meta::{
        ai_factory::SETTINGS_KEY,
        stream::StreamType,
        system_settings::{SettingScope, SystemSetting},
    },
    utils::time::now_micros,
};
use infra::table::{
    ai_factory_jobs::{self, NewJob},
    entity::{alert_incident_alerts, alert_incidents},
};
use o2_enterprise::enterprise::ai_factory::{
    AiFactoryPort, IncidentRef, JobRecord, Row, StreamKind, rollup,
};
use sea_orm::{ColumnTrait, Condition, EntityTrait, QueryFilter, QueryOrder, QuerySelect};
use search_service::{input::SearchInput, streaming::collect};
use serde_json::Value;

use crate::{
    db_monitoring::{hits_or_partial_error, rollup::dbm_search_request},
    ingestion::feature_writer::{self, FeatureWriter, GrpcTransport, WriterToken, WriterTransport},
    traces::service_graph::v4::writer::{chunk, max_request_bytes},
};

/// Rows a single search may return; a window that fills it would be silently short.
const SEARCH_SIZE: i64 = 1_000_000;
const SEARCH_TIMEOUT_SECS: i64 = 300;
const INCIDENT_LIMIT: u64 = 500;
const LABEL_KEYS_RACK: [&str; 2] = ["rack", "rack_location_id"];

/// The enterprise crate's view of this node.
pub struct CorePort;

#[async_trait]
impl AiFactoryPort for CorePort {
    async fn sql(
        &self,
        org: &str,
        kind: StreamKind,
        sql: &str,
        start: i64,
        end: i64,
    ) -> anyhow::Result<Vec<Row>> {
        let stream_type = match kind {
            StreamKind::Metrics => StreamType::Metrics,
            StreamKind::Logs => StreamType::Logs,
        };
        let req = dbm_search_request(
            sql.to_string(),
            start,
            end,
            SEARCH_SIZE,
            SEARCH_TIMEOUT_SECS,
            false,
        );
        let trace_id = config::ider::generate();
        let resp =
            match collect::search(SearchInput::internal(&trace_id, org, stream_type, req)).await {
                Ok(resp) => resp,
                Err(infra::errors::Error::ErrorCode(
                    infra::errors::ErrorCodes::SearchStreamNotFound(_),
                )) => {
                    return Ok(Vec::new());
                }
                Err(e) => return Err(e.into()),
            };
        let hits = hits_or_partial_error(resp, "ai_factory")?;
        ensure_complete(hits.len())?;
        Ok(hits
            .into_iter()
            .filter_map(|v| match v {
                Value::Object(m) => Some(m),
                _ => None,
            })
            .collect())
    }

    async fn columns(
        &self,
        org: &str,
        kind: StreamKind,
        stream: &str,
    ) -> anyhow::Result<HashSet<String>> {
        let stream_type = match kind {
            StreamKind::Metrics => StreamType::Metrics,
            StreamKind::Logs => StreamType::Logs,
        };
        let schema = infra::schema::get_cache(org, stream, stream_type).await?;
        Ok(schema.fields_map().keys().cloned().collect())
    }

    async fn write_rows(&self, org: &str, stream: &str, rows: Vec<Value>) -> anyhow::Result<()> {
        if rows.is_empty() {
            return Ok(());
        }
        let token = feature_writer::token(FeatureWriter::AiFactory, org).await?;
        write_chunks(
            &GrpcTransport,
            &token,
            stream,
            chunk(&rows, max_request_bytes()),
        )
        .await
    }

    async fn load_settings(&self, org: &str) -> anyhow::Result<Option<Value>> {
        Ok(
            crate::db::system_settings::get(&SettingScope::Org, Some(org), None, SETTINGS_KEY)
                .await?
                .map(|s| s.setting_value),
        )
    }

    async fn store_settings(&self, org: &str, doc: Value) -> anyhow::Result<()> {
        let setting = SystemSetting::new_org(org, SETTINGS_KEY, doc);
        crate::db::system_settings::set(&setting).await?;
        Ok(())
    }

    async fn offset(&self, org: &str, name: &str) -> anyhow::Result<i64> {
        crate::db::ai_factory::get_offset(org, name).await
    }

    async fn advance_offset(
        &self,
        org: &str,
        name: &str,
        expected: i64,
        next: i64,
    ) -> anyhow::Result<bool> {
        crate::db::ai_factory::compare_and_set_offset(org, name, expected, next).await
    }

    async fn upsert_jobs(&self, org: &str, jobs: &[JobRecord]) -> anyhow::Result<()> {
        let rows: Vec<NewJob> = jobs
            .iter()
            .map(|j| NewJob {
                cluster: j.cluster.clone(),
                hpc_job: j.hpc_job.clone(),
                start_time_us: j.start_time,
                account: j.account.clone(),
                partition: j.partition.clone(),
                username: j.user.clone(),
                job_name: j.job_name.clone(),
            })
            .collect();
        ai_factory_jobs::insert_many(org, &rows).await?;
        Ok(())
    }

    async fn find_jobs(
        &self,
        org: &str,
        keys: &[(String, String)],
        from: i64,
        to: i64,
    ) -> anyhow::Result<Vec<JobRecord>> {
        Ok(ai_factory_jobs::find_many(org, keys, from, to)
            .await?
            .into_iter()
            .map(|m| JobRecord {
                cluster: m.cluster,
                hpc_job: m.hpc_job,
                start_time: m.start_time_us,
                account: m.account,
                partition: m.partition,
                user: m.username,
                job_name: m.job_name,
            })
            .collect())
    }

    async fn incidents(&self, org: &str, since: i64) -> anyhow::Result<Vec<IncidentRef>> {
        let conn = infra::db::get_orm_client_ro().await;
        let rows = alert_incidents::Entity::find()
            .filter(alert_incidents::Column::OrgId.eq(org))
            .filter(alert_incidents::Column::SecurityCase.eq(false))
            .filter(
                Condition::any()
                    .add(alert_incidents::Column::Status.ne("resolved"))
                    .add(alert_incidents::Column::ResolvedAt.gte(since)),
            )
            .order_by_desc(alert_incidents::Column::FirstAlertAt)
            .limit(INCIDENT_LIMIT)
            .all(conn)
            .await?;
        let ids: Vec<String> = rows.iter().map(|r| r.id.clone()).collect();
        let labels = labels_by_incident(&ids).await?;
        Ok(rows
            .into_iter()
            .map(|r| {
                let found = labels.get(&r.id).cloned();
                incident_ref(r, found)
            })
            .collect())
    }

    async fn incident(&self, org: &str, id: &str) -> anyhow::Result<Option<IncidentRef>> {
        let conn = infra::db::get_orm_client_ro().await;
        let Some(row) = alert_incidents::Entity::find_by_id(id.to_string())
            .filter(alert_incidents::Column::OrgId.eq(org))
            .filter(alert_incidents::Column::SecurityCase.eq(false))
            .one(conn)
            .await?
        else {
            return Ok(None);
        };
        let mut labels = labels_by_incident(std::slice::from_ref(&row.id)).await?;
        let found = labels.remove(&row.id);
        Ok(Some(incident_ref(row, found)))
    }

    fn now_micros(&self) -> i64 {
        now_micros()
    }
}

/// The racks and hosts named by the labels of every firing linked to an incident.
#[derive(Debug, Default, Clone)]
struct Labels {
    racks: Vec<String>,
    hosts: Vec<String>,
}

async fn labels_by_incident(ids: &[String]) -> anyhow::Result<HashMap<String, Labels>> {
    let mut out: HashMap<String, Labels> = HashMap::new();
    if ids.is_empty() {
        return Ok(out);
    }
    let conn = infra::db::get_orm_client_ro().await;
    let rows = alert_incident_alerts::Entity::find()
        .select_only()
        .column(alert_incident_alerts::Column::IncidentId)
        .column(alert_incident_alerts::Column::Labels)
        .filter(alert_incident_alerts::Column::IncidentId.is_in(ids.to_vec()))
        .distinct()
        .into_tuple::<(String, Option<String>)>()
        .all(conn)
        .await?;
    let mut seen: HashMap<String, (HashSet<String>, HashSet<String>)> = HashMap::new();
    for (incident_id, raw) in rows {
        let Some(labels) = raw.as_deref().and_then(parse_labels) else {
            continue;
        };
        let (seen_racks, seen_hosts) = seen.entry(incident_id.clone()).or_default();
        let entry = out.entry(incident_id).or_default();
        for rack in labels.racks {
            if seen_racks.insert(rack.clone()) {
                entry.racks.push(rack);
            }
        }
        for host in labels.hosts {
            if seen_hosts.insert(host.clone()) {
                entry.hosts.push(host);
            }
        }
    }
    Ok(out)
}

/// `rack`, `rack_location_id` and `hostname` of a firing's label object.
fn parse_labels(raw: &str) -> Option<Labels> {
    let Value::Object(map) = serde_json::from_str::<Value>(raw).ok()? else {
        return None;
    };
    let pick = |keys: &[&str]| -> Vec<String> {
        keys.iter()
            .filter_map(|k| map.get(*k).and_then(Value::as_str))
            .filter(|v| !v.is_empty())
            .map(str::to_string)
            .collect()
    };
    Some(Labels {
        racks: pick(&LABEL_KEYS_RACK),
        hosts: pick(&["hostname"]),
    })
}

fn incident_ref(row: alert_incidents::Model, labels: Option<Labels>) -> IncidentRef {
    let labels = labels.unwrap_or_default();
    IncidentRef {
        id: row.id,
        title: row.title.unwrap_or_default(),
        severity: row.severity,
        status: if row.status == "resolved" {
            "resolved"
        } else {
            "open"
        }
        .to_string(),
        started_at: row.first_alert_at,
        resolved_at: row.resolved_at,
        racks: labels.racks,
        hosts: labels.hosts,
    }
}

/// Rolls up every org that exports GPU series; an org with none costs one schema lookup.
/// `owns_claim` is read under each org's lock, because another region can take the claim mid-pass.
pub async fn run_rollups<F, Fut>(owns_claim: F) -> anyhow::Result<()>
where
    F: Fn() -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    if !o2_enterprise::enterprise::license::check_features(&[
        config::meta::feature::Feature::AiFactory,
    ]) {
        return Ok(());
    }
    let orgs = crate::organization::list_all_orgs(None).await?;
    let orgs = orgs.into_iter().map(|o| o.identifier);
    let owns_claim = &owns_claim;
    roll_each(
        orgs,
        |o| async move { has_gpu_series(&o).await },
        |org| async move {
            match run_org_locked(&org, owns_claim).await {
                Ok(Some(summary)) => log::debug!("[AI_FACTORY] {org}: {summary:?}"),
                Ok(None) => return false,
                Err(e) => log::error!("[AI_FACTORY] rollup of {org} failed: {e}"),
            }
            true
        },
    )
    .await;
    Ok(())
}

/// One node rolls an org at a time, so a window is never read while another node still writes it.
async fn run_org_locked<F, Fut>(
    org: &str,
    owns_claim: &F,
) -> anyhow::Result<Option<rollup::RunSummary>>
where
    F: Fn() -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    roll_under_lock(
        async { Ok(infra::dist_lock::lock(&format!("/ai_factory/rollup/{org}"), 0).await?) },
        async |locker| Ok(infra::dist_lock::unlock(&locker).await?),
        owns_claim,
        || rollup::run_org(&CorePort, org),
    )
    .await
}

/// Rolls each GPU org until `roll` reports that the claim moved, and returns how many it rolled.
async fn roll_each<G, GFut, R, RFut>(
    orgs: impl IntoIterator<Item = String>,
    has_gpus: G,
    mut roll: R,
) -> usize
where
    G: Fn(String) -> GFut,
    GFut: std::future::Future<Output = bool>,
    R: FnMut(String) -> RFut,
    RFut: std::future::Future<Output = bool>,
{
    let mut rolled = 0;
    for org in orgs {
        if !has_gpus(org.clone()).await {
            continue;
        }
        if !roll(org).await {
            log::info!("[AI_FACTORY] this cluster no longer holds the job claim, ending the pass");
            break;
        }
        rolled += 1;
    }
    rolled
}

/// The claim is read after the lock, so a node that waited for the lock does not roll a lost org.
/// The election is advisory: two regions that start together can both hold it, a known limit.
async fn roll_under_lock<L, T, F, Fut, R, RFut>(
    acquire: impl std::future::Future<Output = anyhow::Result<L>>,
    release: impl AsyncFnOnce(L) -> anyhow::Result<()>,
    owns_claim: &F,
    roll: R,
) -> anyhow::Result<Option<T>>
where
    F: Fn() -> Fut,
    Fut: std::future::Future<Output = bool>,
    R: FnOnce() -> RFut,
    RFut: std::future::Future<Output = anyhow::Result<T>>,
{
    let locker = acquire.await?;
    let result = if owns_claim().await {
        roll().await.map(Some)
    } else {
        Ok(None)
    };
    release(locker).await?;
    result
}

/// A failed chunk may have landed in part, so it is not resent here: the rollup's next pass
/// probes the stream and sends only the rows it does not hold.
async fn write_chunks(
    transport: &dyn WriterTransport,
    token: &WriterToken,
    stream: &str,
    chunks: Vec<Vec<u8>>,
) -> anyhow::Result<()> {
    let total = chunks.len();
    for (i, data) in chunks.into_iter().enumerate() {
        if let Err(e) = feature_writer::write(transport, token, stream, data).await {
            anyhow::bail!(
                "chunk {}/{total} of {stream} for {}: {e}",
                i + 1,
                token.org()
            );
        }
    }
    Ok(())
}

async fn has_gpu_series(org: &str) -> bool {
    infra::schema::get_cache(org, rollup::GPU_PRESENCE_STREAM, StreamType::Metrics)
        .await
        .is_ok_and(|schema| !schema.fields_map().is_empty())
}

fn ensure_complete(rows: usize) -> anyhow::Result<()> {
    if rows as i64 >= SEARCH_SIZE {
        anyhow::bail!("a search returned {rows} rows, the most it can, so it may be cut short");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use config::meta::ai_factory::RACK_STREAM;

    use super::*;
    use crate::ingestion::feature_writer::tests::RecordingTransport;

    #[tokio::test]
    async fn a_failed_chunk_is_not_resent_so_rows_it_landed_do_not_double() {
        let transport = RecordingTransport::answering(207);
        let token = WriterToken::for_tests(FeatureWriter::AiFactory, "o", "t");
        let chunks = vec![b"[{}]".to_vec(), b"[{}]".to_vec()];
        let err = write_chunks(&transport, &token, RACK_STREAM, chunks)
            .await
            .unwrap_err();
        assert!(err.to_string().contains("chunk 1/2"), "{err}");
        assert_eq!(transport.sent.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn every_chunk_is_sent_once_when_ingest_accepts_them() {
        let transport = RecordingTransport::answering(200);
        let token = WriterToken::for_tests(FeatureWriter::AiFactory, "o", "t");
        let chunks = vec![b"[{}]".to_vec(), b"[{}]".to_vec()];
        write_chunks(&transport, &token, RACK_STREAM, chunks)
            .await
            .unwrap();
        assert_eq!(transport.sent.lock().unwrap().len(), 2);
    }

    #[tokio::test]
    async fn a_pass_stops_at_the_first_org_after_the_claim_moves() {
        let mut tried = vec![];
        let orgs = ["a", "b", "c"].map(String::from);
        let n = roll_each(
            orgs,
            |_| async { true },
            |o| {
                let owner = tried.is_empty();
                tried.push(o);
                async move { owner }
            },
        )
        .await;
        assert_eq!(n, 1);
        assert_eq!(tried, vec!["a".to_string(), "b".to_string()]);
    }

    #[tokio::test]
    async fn a_claim_that_moves_while_waiting_for_the_lock_skips_the_org() {
        use std::sync::atomic::{AtomicBool, Ordering};
        let owner = AtomicBool::new(true);
        let released = AtomicBool::new(false);
        let rolled = AtomicBool::new(false);
        let out = roll_under_lock(
            async {
                owner.store(false, Ordering::SeqCst);
                Ok(())
            },
            async |()| {
                released.store(true, Ordering::SeqCst);
                Ok(())
            },
            &|| async { owner.load(Ordering::SeqCst) },
            || async {
                rolled.store(true, Ordering::SeqCst);
                Ok(())
            },
        )
        .await
        .unwrap();
        assert!(out.is_none());
        assert!(!rolled.load(Ordering::SeqCst), "the org is not rolled");
        assert!(released.load(Ordering::SeqCst), "the lock is released");

        let out = roll_under_lock(
            async { Ok(()) },
            async |()| Ok(()),
            &|| async { true },
            || async { Ok(7) },
        )
        .await
        .unwrap();
        assert_eq!(out, Some(7));
    }

    #[test]
    fn a_search_that_fills_the_limit_is_an_error() {
        assert!(ensure_complete(SEARCH_SIZE as usize - 1).is_ok());
        assert!(ensure_complete(SEARCH_SIZE as usize).is_err());
    }

    #[test]
    fn firing_labels_name_racks_and_hosts() {
        let l = parse_labels(r#"{"rack":"Pod1C-E02","hostname":"h1","other":"x"}"#).unwrap();
        assert_eq!(l.racks, vec!["Pod1C-E02"]);
        assert_eq!(l.hosts, vec!["h1"]);
        let l = parse_labels(r#"{"rack_location_id":"r9"}"#).unwrap();
        assert_eq!(l.racks, vec!["r9"]);
        assert!(l.hosts.is_empty());
    }

    #[test]
    fn unparsable_or_empty_labels_name_nothing() {
        assert!(parse_labels("not json").is_none());
        assert!(parse_labels("[1]").is_none());
        let l = parse_labels(r#"{"rack":"","hostname":3}"#).unwrap();
        assert!(l.racks.is_empty() && l.hosts.is_empty());
    }
}
