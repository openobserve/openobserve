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

use std::{collections::BTreeMap, time::Duration};

use config::meta::{
    audit::{AuditCtx, ChangeAction, ObjectType, audit_ctx},
    folder::{Folder, FolderType},
    search::{Request, SearchEventType},
    stream::StreamType,
};
use db::folders::FolderError;
use openobserve_core::{
    anomaly_detection,
    traces::red_insights::{
        self, FOLDER_NAME, MANAGED_TAG, MAX_CREATES, MAX_SERVICES, MIN_REQUESTS_24H,
        ManagedDetector, ServiceVolume, StreamRead,
    },
};
use search_service::input::SearchInput;

const CYCLE: Duration = Duration::from_secs(6 * 60 * 60);
/// Lets the job-cluster election resolve before the first claim check.
const FIRST_RUN_DELAY: Duration = Duration::from_secs(5 * 60);
const VOLUME_WINDOW_US: i64 = 24 * 60 * 60 * 1_000_000;
const CREATE_REASON: &str = "RED insights: high-volume service";
const DELETE_REASON: &str = "service retired or RED insights turned off";

pub async fn run() {
    audit_ctx::scope(AuditCtx::job("red_insights", ""), run_cycles()).await
}

async fn run_cycles() {
    let start = tokio::time::Instant::now() + FIRST_RUN_DELAY;
    let mut ticker = tokio::time::interval_at(start, CYCLE);
    loop {
        ticker.tick().await;
        audit_ctx::new_trace();
        // The per-org dist lock is regional, so only the region holding the claim reconciles.
        if !super::anomaly_holds_job_cluster_claim().await {
            continue;
        }
        // The per-org lock waits, not skips, so each scheduler would re-reconcile in turn.
        if !super::leader::is_alert_manager_leader().await {
            continue;
        }
        let orgs = match db::organization::list(None).await {
            Ok(orgs) => orgs,
            Err(e) => {
                log::error!("[RED insights] could not list orgs: {e}");
                continue;
            }
        };
        for org in orgs {
            if let Err(e) = reconcile_if_needed(&org.identifier).await {
                log::error!("[RED insights] org {}: {e}", org.identifier);
            }
        }
    }
}

async fn reconcile_if_needed(org_id: &str) -> anyhow::Result<()> {
    let prefetched =
        if db::organization::read_org_setting(org_id, |s| s.red_insights_enabled).await? {
            None
        } else {
            let configs = managed_configs(org_id).await?;
            if configs.is_empty() {
                return Ok(());
            }
            Some(configs)
        };
    let locker = infra::dist_lock::lock(&format!("red_insights/{org_id}"), 0).await?;
    let result = reconcile(org_id, prefetched).await;
    if let Err(e) = infra::dist_lock::unlock(&locker).await {
        log::warn!("[RED insights] org {org_id}: failed to release the lock: {e}");
    }
    result
}

async fn reconcile(org_id: &str, prefetched: Option<Vec<serde_json::Value>>) -> anyhow::Result<()> {
    let configs = match prefetched {
        Some(configs) => configs,
        None => managed_configs(org_id).await?,
    };
    if !db::organization::read_org_setting(org_id, |s| s.red_insights_enabled).await? {
        for config in &configs {
            delete(org_id, config_str(config, "anomaly_id")).await;
        }
        return Ok(());
    }

    let mut reads = read_streams(org_id).await;
    let volumes = service_volumes(org_id, &mut reads).await;
    let detectors: Vec<_> = configs.iter().filter_map(managed_detector).collect();
    retire_removed_streams(org_id, &detectors, &mut reads).await;
    let existing = red_insights::on_read_streams(detectors, &reads);
    // Uncapped here: a signal the template skips must not use up the per-cycle create budget.
    let plan = red_insights::plan(
        true,
        &volumes,
        &existing,
        MAX_SERVICES,
        MIN_REQUESTS_24H,
        usize::MAX,
    );
    for id in &plan.delete {
        delete(org_id, id).await;
    }

    let templates: Vec<_> = plan
        .create
        .iter()
        .filter_map(|(stream, service, signal)| match reads.get(stream)? {
            StreamRead::Read(cols) => red_insights::template(stream, service, *signal, cols),
            _ => None,
        })
        .take(MAX_CREATES)
        .collect();
    if templates.is_empty() {
        return Ok(());
    }
    let folder_id = red_folder(org_id, &configs).await?;
    for template in templates {
        let what = format!("create '{}'", template.name);
        let created =
            anomaly_detection::create_config(org_id, template.into_request(&folder_id)).await;
        let id = created.as_ref().map(|c| config_str(c, "anomaly_id"));
        record_detector_write(org_id, id, ChangeAction::Create, &what);
    }
    Ok(())
}

async fn managed_configs(org_id: &str) -> anyhow::Result<Vec<serde_json::Value>> {
    let configs = anomaly_detection::list_configs(org_id, None, None).await?;
    Ok(configs
        .into_iter()
        .filter(|c| config_tags(c).iter().any(|t| t == MANAGED_TAG))
        .collect())
}

fn config_tags(config: &serde_json::Value) -> Vec<String> {
    config
        .get("tags")
        .and_then(|v| v.as_array())
        .map(|tags| {
            tags.iter()
                .filter_map(|t| t.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

fn config_str<'a>(config: &'a serde_json::Value, key: &str) -> &'a str {
    config.get(key).and_then(|v| v.as_str()).unwrap_or_default()
}

/// An unparseable managed detector maps to `None`, so the plan leaves it alone.
fn managed_detector(config: &serde_json::Value) -> Option<ManagedDetector> {
    let stream = config_str(config, "stream_name");
    let (service, signal, current) = red_insights::parse_managed(
        &config_tags(config),
        config_str(config, "custom_sql"),
        stream,
    )?;
    Some(ManagedDetector {
        id: config_str(config, "anomaly_id").to_string(),
        stream: stream.to_string(),
        service,
        signal,
        enabled: config
            .get("enabled")
            .and_then(|v| v.as_bool())
            .unwrap_or(true),
        current,
    })
}

async fn delete(org_id: &str, anomaly_id: &str) {
    let deleted = anomaly_detection::delete_config(org_id, anomaly_id).await;
    let id = deleted.as_ref().map(|()| anomaly_id);
    record_detector_write(
        org_id,
        id,
        ChangeAction::Delete,
        &format!("delete {anomaly_id}"),
    );
}

fn record_detector_write(
    org_id: &str,
    write: Result<&str, &anyhow::Error>,
    action: ChangeAction,
    what: &str,
) {
    let reason = match action {
        ChangeAction::Create => CREATE_REASON,
        _ => DELETE_REASON,
    };
    match write {
        Ok(id) => record(org_id, ObjectType::AnomalyDetection, id, action, reason),
        Err(e) => log::error!("[RED insights] org {org_id}: failed to {what}: {e}"),
    }
}

fn record(org_id: &str, object_type: ObjectType, id: &str, action: ChangeAction, reason: &str) {
    audit::record_change(audit::Change {
        reason: Some(reason.to_string()),
        ..audit::Change::new(org_id, object_type, id, action)
    });
}

/// The public folder id, which is what `create_config`'s `folder_id` takes.
async fn red_folder(org_id: &str, configs: &[serde_json::Value]) -> anyhow::Result<String> {
    if let Some(folder_id) = configs
        .iter()
        .map(|c| config_str(c, "folder_id"))
        .find(|id| !id.is_empty())
    {
        return Ok(folder_id.to_string());
    }
    match db::folders::get_folder_by_name(org_id, FOLDER_NAME, FolderType::Alerts).await {
        Ok(folder) => return Ok(folder.folder_id),
        Err(FolderError::NotFound) => {}
        Err(e) => return Err(e.into()),
    }
    let folder = Folder {
        folder_id: String::new(),
        name: FOLDER_NAME.to_string(),
        description: "Anomaly detectors managed by RED insights".to_string(),
        icon: None,
    };
    match db::folders::save_folder(org_id, folder, FolderType::Alerts, false).await {
        Ok(folder) => {
            let id = &folder.folder_id;
            record(
                org_id,
                ObjectType::Folder,
                id,
                ChangeAction::Create,
                CREATE_REASON,
            );
            Ok(folder.folder_id)
        }
        // Taken by another run, or by a folder that differs only in letter case: reuse it.
        Err(FolderError::FolderNameAlreadyExists) => {
            infra::table::folders::get_by_name_any_case(org_id, FOLDER_NAME, FolderType::Alerts)
                .await?
                .map(|folder| folder.folder_id)
                .ok_or_else(|| anyhow::anyhow!("folder {FOLDER_NAME} vanished after a name clash"))
        }
        Err(e) => Err(e.into()),
    }
}

async fn read_streams(org_id: &str) -> BTreeMap<String, StreamRead> {
    let mut reads = BTreeMap::new();
    for stream in db::schema::list_streams_from_cache(org_id, StreamType::Traces).await {
        let read = match infra::schema::get(org_id, &stream, StreamType::Traces).await {
            Ok(schema) => red_insights::read_stream(|name| schema.field_with_name(name).is_ok()),
            Err(e) => {
                log::warn!("[RED insights] org {org_id}: schema read for {stream} failed: {e}");
                StreamRead::Unread
            }
        };
        if read == StreamRead::Retired {
            log::info!("[RED insights] org {org_id}: {stream} has no service_name/span_kind");
        }
        reads.insert(stream, read);
    }
    reads
}

/// A lookup error leaves the stream unread, so a transient failure never deletes its detectors.
async fn retire_removed_streams(
    org_id: &str,
    detectors: &[ManagedDetector],
    reads: &mut BTreeMap<String, StreamRead>,
) {
    let unlisted: Vec<String> = detectors
        .iter()
        .filter(|d| !reads.contains_key(&d.stream))
        .map(|d| d.stream.clone())
        .collect();
    for stream in unlisted {
        match infra::schema::get(org_id, &stream, StreamType::Traces).await {
            // A missing stream reads back as an empty schema, never as an error.
            Ok(schema) if schema.fields().is_empty() => {
                reads.insert(stream, StreamRead::Retired);
            }
            Ok(_) => {}
            Err(e) => {
                log::warn!("[RED insights] org {org_id}: schema read for {stream} failed: {e}")
            }
        }
    }
}

/// A failed or partial search marks its stream unread: zero traffic would cost it its detectors.
async fn service_volumes(
    org_id: &str,
    reads: &mut BTreeMap<String, StreamRead>,
) -> Vec<ServiceVolume> {
    let end_time = config::utils::time::now_micros();
    let mut volumes = Vec::new();
    for (stream, read) in reads.iter_mut() {
        let StreamRead::Read(cols) = *read else {
            continue;
        };
        let sql = red_insights::volume_sql(stream, &cols);
        let req = Request::new(sql, end_time - VOLUME_WINDOW_US, end_time)
            .with_size((MAX_SERVICES * 2) as i64)
            // Background nodes, as for anomaly training, so this never lands on interactive ones.
            .with_search_type(SearchEventType::DerivedStream);
        let trace_id = config::ider::generate_trace_id();
        let input = SearchInput::internal(&trace_id, org_id, StreamType::Traces, req);
        let resp = match search_service::search(input).await {
            Ok(resp) if !resp.is_partial => resp,
            Ok(_) => {
                log::warn!("[RED insights] org {org_id}: volume search on {stream} was partial");
                *read = StreamRead::Unread;
                continue;
            }
            Err(e) => {
                log::warn!("[RED insights] org {org_id}: volume search on {stream} failed: {e}");
                *read = StreamRead::Unread;
                continue;
            }
        };
        volumes.extend(resp.hits.iter().filter_map(|hit| {
            let service = hit
                .get("service_name")?
                .as_str()
                .filter(|s| !s.is_empty())?;
            Some(ServiceVolume {
                stream: stream.clone(),
                service: service.to_string(),
                requests_24h: hit.get("requests")?.as_u64()?,
            })
        }));
    }
    volumes
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_detector_write_that_landed_is_recorded() {
        let capture = audit::capture_changes();
        let failed = anyhow::anyhow!("Config not found");
        let (create, delete) = (ChangeAction::Create, ChangeAction::Delete);
        for (write, action, want) in [
            (Ok("a1"), create, vec![("a1", CREATE_REASON)]),
            (Ok("a2"), delete, vec![("a2", DELETE_REASON)]),
            (Err(&failed), delete, vec![]),
        ] {
            record_detector_write("acme", write, action, "write");
            let rows: Vec<_> = capture.take().into_iter().map(|row| row.v2).collect();
            let got: Vec<_> = rows
                .iter()
                .filter(|r| r.object_type.as_deref() == Some("anomaly_detection"))
                .filter(|r| r.action == Some(action))
                .filter_map(|r| Some((r.object_id.as_deref()?, r.reason.as_deref()?)))
                .collect();
            assert_eq!(got, want, "{action:?}");
            assert_eq!(rows.len(), want.len(), "{action:?}");
        }
    }

    #[tokio::test]
    async fn the_red_folder_is_recorded_when_created_and_not_when_reused() {
        if std::env::var("ZO_META_STORE").is_err() {
            eprintln!("skipped: needs the meta store CI configures through ZO_META_STORE");
            return;
        }
        static ONCE: tokio::sync::OnceCell<()> = tokio::sync::OnceCell::const_new();
        ONCE.get_or_init(|| async {
            infra::db_init().await.expect("meta store");
            infra::table::migrate().await.expect("migrations");
        })
        .await;
        let org = format!("red_folder_{}", config::utils::time::now_micros());

        let capture = audit::capture_changes();
        let created = red_folder(&org, &[]).await.unwrap();
        let rows: Vec<_> = capture.take().into_iter().map(|row| row.v2).collect();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].object_type.as_deref(), Some("folder"));
        assert_eq!(rows[0].object_id.as_deref(), Some(created.as_str()));
        assert_eq!(rows[0].action, Some(ChangeAction::Create));
        assert_eq!(rows[0].reason.as_deref(), Some(CREATE_REASON));

        assert_eq!(red_folder(&org, &[]).await.unwrap(), created);
        assert!(capture.take().is_empty(), "a reused folder records nothing");
    }
}
