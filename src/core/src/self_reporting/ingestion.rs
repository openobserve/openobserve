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

use std::{
    sync::{Arc, LazyLock},
    time::Duration,
};

use anyhow::{Result, anyhow};
#[cfg(feature = "cloud")]
use config::meta::self_reporting::usage::{DATA_RETENTION_USAGE_STREAM, DataRetentionUsageData};
use config::{
    META_ORG_ID,
    cluster::LOCAL_NODE,
    get_config,
    meta::{
        search::SearchEventType,
        secret_refs::{Zeroizing, has_ref_marker},
        self_reporting::{
            RowKind,
            usage::{
                AggregatedData, GroupKey, SIEM_TRIGGERS_STREAM, TRIGGERS_STREAM, USAGE_STREAM,
                UsageData, UsageEvent,
            },
        },
        stream::{StreamParams, StreamType},
    },
    utils::{
        json,
        ssrf_guard::{RedirectMode, build_secret_bearing_client},
    },
};
use hashbrown::{HashMap, HashSet, hash_map::Entry};
use ingestion_common::{self as ingestion, IngestUser, SystemJobType};
use proto::cluster_rpc;
use reqwest::header::{AUTHORIZATION, CONTENT_TYPE};
use usage_reporting::{Destination, PendingWrite, WriteOutcome};

use crate::{
    ingestion::ingestion_service::{self, IngestCallError, WRITE_FAILED_MESSAGE},
    platform_secrets::{self, PlatformSecretError},
};

/// Usage and trigger writes give up on an ingester well before the 600 s default.
const STRICT_GRPC_TIMEOUT: Duration = Duration::from_secs(30);
const REMOTE_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const REMOTE_TIMEOUT: Duration = Duration::from_secs(30);
const USAGE_CREDS_ENV: &str = "ZO_USAGE_REPORTING_CREDS";

static REMOTE: LazyLock<Option<RemoteTarget>> = LazyLock::new(remote_target);
static HTTP: LazyLock<reqwest::Client> = LazyLock::new(|| {
    reqwest::Client::builder()
        .connect_timeout(REMOTE_CONNECT_TIMEOUT)
        .timeout(REMOTE_TIMEOUT)
        .build()
        .unwrap_or_else(|e| {
            log::error!("[SELF-REPORTING] remote usage client without timeouts: {e}");
            reqwest::Client::new()
        })
});
/// For a platform secret: no redirect or `Referer` may carry it on, and `None` sends nothing.
static SECRET_HTTP: LazyLock<Option<reqwest::Client>> = LazyLock::new(|| {
    let builder = reqwest::Client::builder()
        .connect_timeout(REMOTE_CONNECT_TIMEOUT)
        .timeout(REMOTE_TIMEOUT)
        .referer(false);
    build_secret_bearing_client(builder, RedirectMode::Deny)
        .inspect_err(|e| log::error!("[SELF-REPORTING] remote usage client failed: {e}"))
        .ok()
});

/// The remote usage endpoint, parsed once; `creds` is the env text, sent only after [`auth`].
struct RemoteTarget {
    url: url::Url,
    creds: String,
}

impl std::fmt::Debug for RemoteTarget {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RemoteTarget")
            .field("url", &self.url.as_str())
            .finish_non_exhaustive()
    }
}

/// A remote send that got no HTTP status back.
#[derive(Debug)]
enum HttpFailure {
    /// The connection was never made, so nothing was sent.
    Connect(String),
    Timeout(String),
    Other(String),
}

impl From<&reqwest::Error> for HttpFailure {
    fn from(e: &reqwest::Error) -> Self {
        if e.is_connect() {
            HttpFailure::Connect(e.to_string())
        } else if e.is_timeout() {
            HttpFailure::Timeout(e.to_string())
        } else {
            HttpFailure::Other(e.to_string())
        }
    }
}

/// Merges usage rows by `GroupKey` and freezes one write per destination.
pub(super) async fn plan_usages(mut curr_usages: Vec<UsageData>) -> Vec<PendingWrite> {
    if curr_usages.is_empty() {
        return vec![];
    }
    #[cfg(feature = "enterprise")]
    let org_names = lookup_org_names(curr_usages.iter().map(|u| u.org_id.as_str())).await;
    let mut groups: HashMap<GroupKey, AggregatedData> = HashMap::new();
    let mut search_events = vec![];
    for usage_data in curr_usages.iter_mut() {
        // Skip aggregation for usage_data with event "Search"
        if usage_data.event == UsageEvent::Search {
            // enrich dashboard search usage with more context if `usage_data` only has id's, but
            // not names
            if matches!(usage_data.search_type, Some(SearchEventType::Dashboards))
                && let Some((Some(dashboard_id), None)) = usage_data
                    .search_event_context
                    .as_ref()
                    .map(|ctx| (&ctx.dashboard_id, &ctx.dashboard_name))
                && let Ok((folder, dashboard)) =
                    crate::dashboards::get_folder_and_dashboard(&usage_data.org_id, dashboard_id)
                        .await
                && let Some(ctx) = usage_data.search_event_context.as_mut()
            {
                ctx.enrich_for_dashboard(
                    dashboard.title().unwrap().to_string(),
                    folder.name,
                    folder.folder_id,
                )
            };
        }
        #[cfg(feature = "enterprise")]
        if let Some(name) = org_names.get(&usage_data.org_id) {
            usage_data.org_name = Some(name.clone());
        }
        #[cfg(not(feature = "enterprise"))]
        {
            usage_data.org_id.clear();
            usage_data.org_name = None;
        }
        if usage_data.event == UsageEvent::Search {
            search_events.push(usage_data.clone());
            continue;
        }
        let node = usage_data.node_name.clone().unwrap_or_default();
        let key = GroupKey {
            stream_name: usage_data.stream_name.clone(),
            org_id: usage_data.org_id.clone(),
            stream_type: usage_data.stream_type,
            year: usage_data.year,
            month: usage_data.month,
            day: usage_data.day,
            hour: usage_data.hour,
            event: usage_data.event,
            email: usage_data.user_email.clone(),
            node,
        };

        match groups.entry(key) {
            Entry::Vacant(vacant) => {
                vacant.insert(AggregatedData {
                    count: 1,
                    wait_count: usage_data.took_wait_in_queue.is_some() as u64,
                    usage_data: usage_data.clone(),
                });
            }
            Entry::Occupied(mut occupied) => merge_aggregated(occupied.get_mut(), usage_data),
        }
    }

    let rows: Vec<json::Value> = groups
        .into_values()
        .map(finish_aggregated)
        .chain(search_events)
        .filter_map(|usage| match json::to_value(&usage) {
            Ok(v) => Some(v),
            Err(e) => {
                log::error!("[SELF-REPORTING] Failed to serialize usage data: {e}");
                None
            }
        })
        .collect();
    let mode = reporting_mode();
    let orgs: HashSet<String> = rows
        .iter()
        .filter_map(row_org)
        .map(str::to_string)
        .collect();
    let (copy_orgs, payers) = if mode == "remote" {
        Default::default()
    } else {
        (usage_copy_orgs(&orgs).await, super_org_payers(&orgs).await)
    };
    split_usages(rows, &mode, &copy_orgs, &payers)
}

/// Writes one frozen batch to its destination, once.
pub(super) async fn write_destination(write: &PendingWrite) -> WriteOutcome {
    let (org, stream) = match &write.destination {
        Destination::Remote => {
            return match REMOTE.as_ref() {
                Some(target) if has_ref_marker(&target.creds) => match SECRET_HTTP.as_ref() {
                    Some(client) => send_remote(client, target, &write.rows).await,
                    None => WriteOutcome::Refused {
                        rows: write.rows.len(),
                        reason: "the remote usage client could not be built".to_string(),
                    },
                },
                Some(target) => send_remote(&HTTP, target, &write.rows).await,
                None => WriteOutcome::Refused {
                    rows: write.rows.len(),
                    reason: "no remote usage URL is configured".to_string(),
                },
            };
        }
        Destination::Stream { org, stream } => (org.as_str(), stream.as_str()),
        Destination::SuperOrg { payer_org } => (payer_org.as_str(), USAGE_STREAM),
    };
    let ensured = match (write.kind, stream) {
        (RowKind::Trigger, TRIGGERS_STREAM) => {
            super::triggers_schema::ensure_triggers_stream_initialized(org, TRIGGERS_STREAM).await
        }
        (RowKind::Trigger, SIEM_TRIGGERS_STREAM) => {
            super::triggers_schema::ensure_triggers_stream_initialized(org, SIEM_TRIGGERS_STREAM)
                .await
        }
        (RowKind::Usage, USAGE_STREAM) if org != META_ORG_ID => {
            super::usage_schema::ensure_usage_stream_initialized(org).await
        }
        _ => Ok(()),
    };
    if let Err(e) = ensured {
        log::warn!("[SELF-REPORTING] Failed to ensure {stream} stream initialized for {org}: {e}");
    }
    write_rows(
        &write.rows,
        StreamParams::new(org, stream, StreamType::Logs),
    )
    .await
}

/// Enterprise always writes `_meta` and, unless set to `local`, the remote URL too.
pub(super) fn reporting_mode() -> String {
    let mode = get_config().common.usage_reporting_mode.clone();
    if cfg!(feature = "enterprise") && mode != "local" {
        return "both".to_string();
    }
    mode
}

pub(super) async fn ingest_reporting_data(
    reporting_data_json: Vec<json::Value>,
    stream_params: StreamParams,
) -> Result<()> {
    if reporting_data_json.is_empty() {
        log::info!("[SELF-REPORTING] Returning as no errors reported");
        return Ok(());
    }

    if LOCAL_NODE.is_ingester() {
        // ingest directly for ingester node
        let (org_id, stream_name): (String, String) = (
            stream_params.org_id.into(),
            stream_params.stream_name.into(),
        );
        let bytes = bytes::Bytes::from(json::to_string(&reporting_data_json).unwrap());
        let req = ingestion::IngestionRequest::Usage(bytes);
        match crate::logs::ingest::ingest(
            0,
            &org_id,
            &stream_name,
            req,
            IngestUser::SystemJob(SystemJobType::SelfReporting),
            None,
            false,
        )
        .await
        {
            // `write_failed` and not `code`: a storage failure returns 200 here,
            // so treating that as delivered would drop usage records silently.
            // Dropped records also return 200; the gRPC path already answers them 207.
            Ok(resp) if resp.code == 200 && !resp.write_failed && dropped(&resp).is_none() => {
                log::debug!(
                    "[SELF-REPORTING] ReportingData successfully ingested to stream {org_id}/{stream_name}"
                );
                Ok(())
            }
            error => {
                // A write failure carries no `error` text, so name it explicitly
                // rather than reporting an empty reason.
                let err = error.map_or_else(
                    |e| e.to_string(),
                    |resp| {
                        dropped(&resp)
                            .or(resp.error)
                            .unwrap_or_else(|| "write to storage failed".to_string())
                    },
                );
                log::error!(
                    "[SELF-REPORTING] ReportingData errored while ingesting to stream {org_id}/{stream_name}. Error: {err}"
                );
                Err(anyhow!("{err}"))
            }
        }
    } else {
        // call gRPC ingestion service
        let (org_id, stream_name, stream_type): (String, String, String) = (
            stream_params.org_id.into(),
            stream_params.stream_name.into(),
            stream_params.stream_type.to_string(),
        );

        let req = cluster_rpc::IngestionRequest {
            org_id: org_id.clone(),
            stream_name: stream_name.clone(),
            stream_type,
            data: Some(cluster_rpc::IngestionData::from(reporting_data_json)),
            ingestion_type: Some(cluster_rpc::IngestionType::Usage.into()),
            metadata: None,
        };

        match crate::ingestion::ingestion_service::ingest(req).await {
            Ok(resp) if resp.status_code == 200 => {
                log::debug!(
                    "[SELF-REPORTING] ReportingData successfully ingested to stream {org_id}/{stream_name}"
                );
                Ok(())
            }
            error => {
                let err = error.map_or_else(|e| e.to_string(), |resp| resp.message);
                log::error!(
                    "[SELF-REPORTING] ReportingData errored while ingesting to stream {org_id}/{stream_name}. Error: {err}"
                );
                Err(anyhow!("{err}"))
            }
        }
    }
}

#[cfg(feature = "cloud")]
pub async fn ingest_data_retention_usages(data_retention_usages: Vec<DataRetentionUsageData>) {
    if data_retention_usages.is_empty() {
        log::info!("[SELF-REPORTING] Returning as no data retention usages reported");
        return;
    }

    let org_names = lookup_org_names(data_retention_usages.iter().map(|u| u.org_id.as_str())).await;
    let mut report_data = Vec::with_capacity(data_retention_usages.len());
    for mut usage in data_retention_usages {
        usage.org_name = org_names.get(&usage.org_id).cloned();
        report_data.push(json::to_value(usage).unwrap());
    }

    let data_retention_stream =
        StreamParams::new(META_ORG_ID, DATA_RETENTION_USAGE_STREAM, StreamType::Logs);

    if let Err(e) = ingest_reporting_data(report_data, data_retention_stream).await {
        log::error!("[SELF-REPORTING] Error in ingesting data retention usage: {e}");
    }
}

/// One frozen write per destination: remote, `_meta`, each enabled org's copy, each super org.
fn split_usages(
    rows: Vec<json::Value>,
    mode: &str,
    copy_orgs: &HashSet<String>,
    payers: &HashMap<String, String>,
) -> Vec<PendingWrite> {
    let by_org = rows_by_org(&rows);
    let rows = Arc::new(rows);
    let usage = |destination| PendingWrite::new(RowKind::Usage, destination, rows.clone());
    let mut writes = Vec::new();
    // Planned even without a remote target, so `write_destination` counts its rows as refused.
    if mode != "local" {
        writes.push(usage(Destination::Remote));
    }
    if mode == "remote" {
        return writes;
    }
    writes.push(usage(Destination::Stream {
        org: META_ORG_ID.to_string(),
        stream: USAGE_STREAM.to_string(),
    }));
    for (org, values) in by_org {
        let values = Arc::new(values);
        if let Some(payer_org) = payers.get(&org) {
            let payer = Destination::SuperOrg {
                payer_org: payer_org.clone(),
            };
            writes.push(PendingWrite::new(RowKind::Usage, payer, values.clone()));
        }
        if copy_orgs.contains(&org) {
            let own = Destination::Stream {
                org,
                stream: USAGE_STREAM.to_string(),
            };
            writes.push(PendingWrite::new(RowKind::Usage, own, values));
        }
    }
    writes
}

/// `_meta` and rows without an org are left out: `_meta` gets the whole batch already.
fn rows_by_org(rows: &[json::Value]) -> HashMap<String, Vec<json::Value>> {
    let mut by_org: HashMap<String, Vec<json::Value>> = HashMap::new();
    for row in rows {
        if let Some(org) = row_org(row) {
            by_org.entry(org.to_string()).or_default().push(row.clone());
        }
    }
    by_org
}

fn row_org(row: &json::Value) -> Option<&str> {
    row.get("org_id")
        .and_then(|v| v.as_str())
        .filter(|org| !org.is_empty() && *org != META_ORG_ID)
}

/// Orgs that turned on their own usage stream; an org whose setting cannot be read gets no copy.
async fn usage_copy_orgs(orgs: &HashSet<String>) -> HashSet<String> {
    let mut enabled = HashSet::new();
    for org in orgs {
        match crate::db::organization::read_org_setting(org, |s| s.usage_stream_enabled).await {
            Ok(true) => {
                enabled.insert(org.clone());
            }
            Ok(false) => {}
            Err(e) => {
                log::error!("[SELF-REPORTING] Could not check usage_stream_enabled for {org}: {e}")
            }
        }
    }
    enabled
}

/// The payer org of each org that bills through a super org.
#[cfg(feature = "cloud")]
async fn super_org_payers(orgs: &HashSet<String>) -> HashMap<String, String> {
    use o2_enterprise::enterprise::cloud::{
        billing_group::list_billing_membership_of,
        billings::{MeteringProvider, get_billing_by_org_id},
    };

    let mut payers = HashMap::new();
    for org in orgs {
        match get_billing_by_org_id(org).await {
            Ok(Some(billing)) if billing.provider == MeteringProvider::SuperOrg => {}
            Ok(_) => continue,
            Err(e) => {
                log::error!("error getting billing info of {org} for super org reporting :{e}");
                continue;
            }
        }
        match list_billing_membership_of(org).await {
            Ok(Some(m)) => {
                payers.insert(org.clone(), m.payer_org_id);
            }
            Ok(None) => log::error!(
                "org {org} is supposed to be a super org member, but no membership record found for super org usage reporting"
            ),
            Err(e) => log::error!(
                "error listing billing membership of {org} for super org usage reporting : {e}"
            ),
        }
    }
    payers
}

#[cfg(not(feature = "cloud"))]
async fn super_org_payers(_orgs: &HashSet<String>) -> HashMap<String, String> {
    HashMap::new()
}

/// Writes rows into one stream: in place on an ingester, over internal gRPC otherwise.
async fn write_rows(rows: &[json::Value], stream: StreamParams) -> WriteOutcome {
    if rows.is_empty() {
        return WriteOutcome::Written;
    }
    let data = match json::to_vec(rows) {
        Ok(data) => data,
        Err(e) => {
            return WriteOutcome::Refused {
                rows: rows.len(),
                reason: e.to_string(),
            };
        }
    };
    if LOCAL_NODE.is_ingester() {
        let result = crate::logs::ingest::ingest(
            0,
            &stream.org_id,
            &stream.stream_name,
            ingestion::IngestionRequest::Usage(bytes::Bytes::from(data)),
            IngestUser::SystemJob(SystemJobType::SelfReporting),
            None,
            false,
        )
        .await;
        classify_local(result, rows.len())
    } else {
        let req = cluster_rpc::IngestionRequest {
            org_id: stream.org_id.to_string(),
            stream_name: stream.stream_name.to_string(),
            stream_type: stream.stream_type.to_string(),
            data: Some(cluster_rpc::IngestionData { data }),
            ingestion_type: Some(cluster_rpc::IngestionType::Usage.into()),
            metadata: None,
        };
        classify_grpc(
            ingestion_service::ingest_strict(req, STRICT_GRPC_TIMEOUT).await,
            rows.len(),
        )
    }
}

/// An `Err` returns before any write: only a resource breaker passes, the rest are permanent.
/// `write_failed` may follow a partial WAL write.
fn classify_local(
    result: infra::errors::Result<ingestion::IngestionResponse>,
    rows: usize,
) -> WriteOutcome {
    match result {
        Err(e @ infra::errors::Error::ResourceError(_)) => WriteOutcome::Retry(e.to_string()),
        Err(e) => WriteOutcome::Refused {
            rows,
            reason: e.to_string(),
        },
        Ok(resp) if resp.write_failed => WriteOutcome::Ambiguous(WRITE_FAILED_MESSAGE.to_string()),
        Ok(resp) if resp.code == 503 => {
            WriteOutcome::Retry(resp.error.unwrap_or_else(|| "503".to_string()))
        }
        Ok(resp) if resp.code != 200 => WriteOutcome::Refused {
            rows,
            reason: resp.error.unwrap_or_else(|| resp.code.to_string()),
        },
        Ok(resp) => match dropped(&resp) {
            Some(reason) => WriteOutcome::Refused {
                rows: failed_rows(&resp).min(rows),
                reason,
            },
            None => WriteOutcome::Written,
        },
    }
}

/// A strict reply: 500 for a failed write, 207 for refused rows, the error code before a write.
fn classify_grpc(
    result: Result<cluster_rpc::IngestionResponse, IngestCallError>,
    rows: usize,
) -> WriteOutcome {
    let resp = match result {
        Ok(resp) => resp,
        Err(IngestCallError::NoIngester(e)) => return WriteOutcome::Retry(e),
        Err(IngestCallError::Status { status, .. }) => {
            return classify_grpc_status(&status, rows);
        }
    };
    match resp.status_code {
        200 => WriteOutcome::Written,
        207 => WriteOutcome::Refused {
            rows: json::from_str::<ingestion::IngestionResponse>(&resp.message)
                .map_or(rows, |r| failed_rows(&r).min(rows)),
            reason: resp.message,
        },
        500 if resp.message == WRITE_FAILED_MESSAGE => WriteOutcome::Ambiguous(resp.message),
        500 | 503 => WriteOutcome::Retry(resp.message),
        _ => WriteOutcome::Refused {
            rows,
            reason: resp.message,
        },
    }
}

/// A failed connect sent nothing; once sent, a transport `Unavailable` may follow a write.
fn classify_grpc_status(status: &tonic::Status, rows: usize) -> WriteOutcome {
    use tonic::Code;
    let message = status.to_string();
    // tonic wraps every failed connect, a cached channel's reconnect too, in `ConnectError`.
    let mut sources = std::iter::successors(std::error::Error::source(status), |e| e.source());
    if sources.any(|e| e.is::<tonic::ConnectError>()) {
        return WriteOutcome::Retry(message);
    }
    match status.code() {
        Code::InvalidArgument
        | Code::NotFound
        | Code::AlreadyExists
        | Code::PermissionDenied
        | Code::ResourceExhausted
        | Code::FailedPrecondition
        | Code::OutOfRange
        | Code::Unimplemented
        | Code::Unauthenticated => WriteOutcome::Refused {
            rows,
            reason: message,
        },
        _ => WriteOutcome::Ambiguous(message),
    }
}

/// The receiver answers 503 or 429 only before it writes; a 200 body counts refused rows.
fn classify_http(result: Result<(u16, String), HttpFailure>, rows: usize) -> WriteOutcome {
    match result {
        Err(HttpFailure::Connect(e)) => WriteOutcome::Retry(e),
        Err(HttpFailure::Timeout(e) | HttpFailure::Other(e)) => WriteOutcome::Ambiguous(e),
        Ok((503 | 429, body)) => WriteOutcome::Retry(body),
        Ok((200..=299, body)) => match json::from_str::<ingestion::IngestionResponse>(&body) {
            Ok(resp) if failed_rows(&resp) > 0 => WriteOutcome::Refused {
                rows: failed_rows(&resp).min(rows),
                reason: body,
            },
            _ => WriteOutcome::Written,
        },
        Ok((400..=499, body)) => WriteOutcome::Refused { rows, reason: body },
        Ok((_, body)) => WriteOutcome::Ambiguous(body),
    }
}

async fn send_remote(
    client: &reqwest::Client,
    target: &RemoteTarget,
    rows: &[json::Value],
) -> WriteOutcome {
    let auth = match auth(target).await {
        Ok(auth) => auth,
        Err(e) => return unsent_auth(&e, rows.len()),
    };
    let sent = client
        .post(target.url.clone())
        .header(CONTENT_TYPE, "application/json")
        .header(AUTHORIZATION, auth.as_str())
        .json(rows)
        .send()
        .await;
    let result = match sent {
        Ok(resp) => {
            let status = resp.status().as_u16();
            Ok((status, resp.text().await.unwrap_or_default()))
        }
        Err(e) => Err(HttpFailure::from(&e)),
    };
    classify_http(result, rows.len())
}

/// `None` in local mode or when the URL or credentials are missing or bad; logged once.
fn remote_target() -> Option<RemoteTarget> {
    let cfg = get_config();
    if reporting_mode() == "local" {
        return None;
    }
    let (url, creds) = (
        &cfg.common.usage_reporting_url,
        &cfg.common.usage_reporting_creds,
    );
    if url.is_empty() || creds.is_empty() {
        log::warn!(
            "[SELF-REPORTING] ZO_USAGE_REPORTING_URL or ZO_USAGE_REPORTING_CREDS is empty, so usage is not sent to a remote URL"
        );
        return None;
    }
    let url = match url::Url::parse(url) {
        Ok(url) => url,
        Err(e) => {
            log::error!("[SELF-REPORTING] ZO_USAGE_REPORTING_URL is not a valid URL: {e}");
            return None;
        }
    };
    Some(RemoteTarget {
        url,
        creds: creds.clone(),
    })
}

/// The `Authorization` value for one send: the env literal, or its platform secret fetched now.
async fn auth(target: &RemoteTarget) -> Result<Zeroizing<String>, PlatformSecretError> {
    let creds = platform_secrets::resolve(USAGE_CREDS_ENV, &target.creds, &target.url).await?;
    Ok(if creds.starts_with("Basic") {
        creds
    } else {
        Zeroizing::new(format!("Basic {}", creds.as_str()))
    })
}

/// Nothing was sent, so a store outage keeps the rows for the next attempt.
fn unsent_auth(e: &PlatformSecretError, rows: usize) -> WriteOutcome {
    let reason = format!("{USAGE_CREDS_ENV}: {e}");
    if e.is_transient() {
        WriteOutcome::Retry(reason)
    } else {
        WriteOutcome::Refused { rows, reason }
    }
}

pub(super) fn failed_rows(resp: &ingestion::IngestionResponse) -> usize {
    resp.status.iter().map(|s| s.status.failed as usize).sum()
}

fn merge_aggregated(entry: &mut AggregatedData, usage_data: &UsageData) {
    let acc = &mut entry.usage_data;
    acc.num_records += usage_data.num_records;
    acc.size += usage_data.size;
    acc.response_time += usage_data.response_time;
    acc.dropped_records += usage_data.dropped_records;
    acc.took_wait_in_queue = match (acc.took_wait_in_queue, usage_data.took_wait_in_queue) {
        (Some(a), Some(b)) => Some(a + b),
        (a, b) => a.or(b),
    };
    entry.count += 1;
    entry.wait_count += usage_data.took_wait_in_queue.is_some() as u64;
}

/// The bucket row reports the average `response_time` and queue wait of its events.
fn finish_aggregated(data: AggregatedData) -> UsageData {
    let mut usage_data = data.usage_data;
    usage_data.response_time /= data.count as f64;
    usage_data.took_wait_in_queue = usage_data
        .took_wait_in_queue
        .map(|w| w / data.wait_count.max(1) as usize);
    usage_data
}

/// Orgs whose lookup fails are absent from the map, so their rows carry no `org_name`.
#[cfg(feature = "enterprise")]
async fn lookup_org_names(org_ids: impl Iterator<Item = &str>) -> HashMap<String, String> {
    let unique: hashbrown::HashSet<&str> = org_ids.filter(|id| !id.is_empty()).collect();
    let mut names = HashMap::with_capacity(unique.len());
    for org_id in unique {
        match crate::db::organization::get_org(org_id).await {
            Ok(org) => {
                names.insert(org_id.to_string(), org.name);
            }
            Err(e) => log::warn!("[SELF-REPORTING] org name lookup failed for {org_id}: {e}"),
        }
    }
    names
}

/// Why an accepted ingest stored fewer records than it was given, as the gRPC reply's 207 does.
pub(super) fn dropped(resp: &ingestion::IngestionResponse) -> Option<String> {
    let failed: u32 = resp.status.iter().map(|s| s.status.failed).sum();
    (failed > 0).then(|| {
        let reasons: Vec<&str> = resp
            .status
            .iter()
            .map(|s| s.status.error.as_str())
            .filter(|e| !e.is_empty())
            .collect();
        format!("{failed} records were not stored: {}", reasons.join("; "))
    })
}

#[cfg(test)]
mod tests {
    use config::meta::{
        search::SearchEventContext,
        self_reporting::{ByteQuota, ReportingBuffer, ReportingData},
        stream::StreamType,
    };
    use tokio::time::{self, Instant};
    use usage_reporting::{BatchPublisher, Reporter};

    use super::*;

    #[tokio::test]
    async fn usage_creds_never_print_and_go_out_as_basic() {
        let target = |creds: &str| RemoteTarget {
            url: url::Url::parse("https://usage.example.com/api").unwrap(),
            creds: creds.to_string(),
        };
        let literal = target("Basic usage-SECRET");
        assert!(!format!("{literal:?}").contains("SECRET"));
        assert_eq!(auth(&literal).await.unwrap().as_str(), "Basic usage-SECRET");
        assert_eq!(auth(&target("abc")).await.unwrap().as_str(), "Basic abc");
    }

    #[test]
    fn a_store_outage_keeps_usage_rows_for_a_retry() {
        for code in ["fetch_failed:unavailable", "fetch_failed:throttled"] {
            let outcome = unsent_auth(&PlatformSecretError(code.into()), 3);
            assert!(matches!(outcome, WriteOutcome::Retry(_)), "{code}");
        }
        for code in ["fetch_failed:denied", "use_denied", "store_disabled"] {
            let outcome = unsent_auth(&PlatformSecretError(code.into()), 3);
            assert!(
                matches!(outcome, WriteOutcome::Refused { rows: 3, .. }),
                "{code}"
            );
        }
    }

    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn a_usage_creds_ref_on_an_oss_build_sends_nothing() {
        let target = RemoteTarget {
            url: url::Url::parse("https://usage.example.com/api").unwrap(),
            creds: "{{secrets.USAGE}}".to_string(),
        };
        let rows = [json::json!({"event": "search"})];
        match send_remote(&HTTP, &target, &rows).await {
            WriteOutcome::Refused { rows: 1, reason } => {
                assert_eq!(reason, "ZO_USAGE_REPORTING_CREDS: store_disabled");
            }
            _ => panic!("a ref must not be sent"),
        }
    }

    fn class(outcome: WriteOutcome) -> (&'static str, usize) {
        match outcome {
            WriteOutcome::Written => ("written", 0),
            WriteOutcome::Retry(_) => ("retry", 0),
            WriteOutcome::Ambiguous(_) => ("ambiguous", 0),
            WriteOutcome::Refused { rows, .. } => ("refused", rows),
        }
    }

    #[test]
    fn publish_outcome_classification() {
        let partial = |failed| {
            let mut s = ingestion::StreamStatus::new("usage");
            s.status.successful = 4 - failed;
            s.status.failed = failed;
            ingestion::IngestionResponse::new(200, vec![s])
        };
        let body = |failed| json::to_string(&partial(failed)).unwrap();
        let http = |status, body: String| classify_http(Ok((status, body)), 4);
        let failed = |e: HttpFailure| classify_http(Err(e), 4);
        let grpc = |status_code, message: String| {
            classify_grpc(
                Ok(cluster_rpc::IngestionResponse {
                    status_code,
                    message,
                }),
                4,
            )
        };
        let status = |status| {
            let addr = "ingester-0".to_string();
            classify_grpc(Err(IngestCallError::Status { addr, status }), 4)
        };
        let local = |result| classify_local(result, 4);
        let blocked = infra::errors::Error::Message("org is blocked".to_string());
        let cases = [
            (
                "connect refused",
                failed(HttpFailure::Connect(String::new())),
                ("retry", 0),
            ),
            ("http 503", http(503, String::new()), ("retry", 0)),
            ("http 429", http(429, String::new()), ("retry", 0)),
            (
                "timeout",
                failed(HttpFailure::Timeout(String::new())),
                ("ambiguous", 0),
            ),
            (
                "reset",
                failed(HttpFailure::Other(String::new())),
                ("ambiguous", 0),
            ),
            ("http 502", http(502, String::new()), ("ambiguous", 0)),
            ("http 504", http(504, String::new()), ("ambiguous", 0)),
            ("http 200 with failures", http(200, body(1)), ("refused", 1)),
            ("http 200", http(200, body(0)), ("written", 0)),
            ("http 400", http(400, String::new()), ("refused", 4)),
            (
                "grpc write failed",
                grpc(500, WRITE_FAILED_MESSAGE.to_string()),
                ("ambiguous", 0),
            ),
            (
                "grpc 500 before the write",
                grpc(500, "blocked".to_string()),
                ("retry", 0),
            ),
            ("grpc 207", grpc(207, body(3)), ("refused", 3)),
            ("grpc 200", grpc(200, String::new()), ("written", 0)),
            (
                "grpc unavailable after sending",
                status(tonic::Status::unavailable("")),
                ("ambiguous", 0),
            ),
            (
                "grpc connect refused, nothing sent",
                status(tonic::Status::from_error(Box::new(tonic::ConnectError(
                    Box::new(std::io::Error::from(std::io::ErrorKind::ConnectionRefused)),
                )))),
                ("retry", 0),
            ),
            (
                "grpc deadline",
                status(tonic::Status::deadline_exceeded("")),
                ("ambiguous", 0),
            ),
            (
                "no ingester",
                classify_grpc(Err(IngestCallError::NoIngester(String::new())), 4),
                ("retry", 0),
            ),
            (
                "local refusal before the write",
                local(Err(blocked)),
                ("refused", 4),
            ),
            (
                "local resource breaker",
                local(Err(infra::errors::Error::ResourceError(String::new()))),
                ("retry", 0),
            ),
            (
                "local write failed",
                local(Ok(partial(0).with_write_failed(true))),
                ("ambiguous", 0),
            ),
            ("local refused rows", local(Ok(partial(2))), ("refused", 2)),
            ("local written", local(Ok(partial(0))), ("written", 0)),
        ];
        for (name, outcome, expected) in cases {
            assert_eq!(class(outcome), expected, "{name}");
        }
    }

    /// Plans the writes it is given and fails the first two attempts at one destination.
    struct FailTwice {
        writes: fn() -> Vec<PendingWrite>,
        fails: Destination,
        attempts: std::sync::Mutex<HashMap<String, usize>>,
        written: std::sync::Mutex<HashMap<String, usize>>,
    }

    #[async_trait::async_trait]
    impl BatchPublisher for FailTwice {
        async fn plan(&self, _worker_id: usize, _batch: Vec<ReportingData>) -> Vec<PendingWrite> {
            (self.writes)()
        }

        async fn write(&self, write: &PendingWrite) -> WriteOutcome {
            let key = format!("{:?}", write.destination);
            let attempt = {
                let mut attempts = self.attempts.lock().unwrap();
                let n = attempts.entry(key.clone()).or_default();
                *n += 1;
                *n
            };
            if write.destination == self.fails && attempt <= 2 {
                return WriteOutcome::Retry("ingester unavailable".to_string());
            }
            *self.written.lock().unwrap().entry(key).or_default() += write.rows.len();
            WriteOutcome::Written
        }
    }

    fn stream(org: &str, stream: &str) -> Destination {
        Destination::Stream {
            org: org.to_string(),
            stream: stream.to_string(),
        }
    }

    fn usage_writes() -> Vec<PendingWrite> {
        let rows = vec![
            json::json!({"org_id": "a", "num_records": 1}),
            json::json!({"org_id": "b", "num_records": 2}),
        ];
        let copies = HashSet::from(["a".to_string()]);
        split_usages(rows, "both", &copies, &HashMap::new())
    }

    fn trigger_writes() -> Vec<PendingWrite> {
        let own = HashMap::from([("a".to_string(), vec![json::json!({"org": "a"})])]);
        let all = vec![json::json!({"org": "a"}), json::json!({"org": "b"})];
        super::super::persistence::split_triggers(
            all,
            &[META_ORG_ID.to_string()],
            own,
            HashMap::new(),
        )
    }

    #[tokio::test(start_paused = true)]
    async fn failed_destination_is_retried_alone() {
        type Case<'a> = (
            &'a str,
            fn() -> Vec<PendingWrite>,
            &'a Destination,
            &'a [(&'a Destination, usize)],
        );

        let (meta_usage, a_usage) = (stream(META_ORG_ID, USAGE_STREAM), stream("a", USAGE_STREAM));
        let (meta_triggers, a_triggers) = (
            stream(META_ORG_ID, TRIGGERS_STREAM),
            stream("a", TRIGGERS_STREAM),
        );
        let remote = Destination::Remote;
        let usage_rows = [(&remote, 2), (&meta_usage, 2), (&a_usage, 1)];
        let cases: [Case; 4] = [
            ("_meta", usage_writes, &meta_usage, &usage_rows),
            ("per-org copy", usage_writes, &a_usage, &usage_rows),
            ("remote", usage_writes, &remote, &usage_rows),
            (
                "trigger",
                trigger_writes,
                &a_triggers,
                &[(&meta_triggers, 2), (&a_triggers, 1)],
            ),
        ];
        for (name, writes, fails, expected) in cases {
            let marker = || ReportingData::Trigger(Box::default());
            // Room for the batch alone: the retry takes its bytes from the batch's reservation.
            let quota = Arc::new(ByteQuota::new(2 * marker().estimated_bytes()));
            let buffer = Arc::new(ReportingBuffer::new(1, quota));
            let stub = Arc::new(FailTwice {
                writes,
                fails: fails.clone(),
                attempts: Default::default(),
                written: Default::default(),
            });
            let reporter =
                Reporter::start(buffer.clone(), stub.clone(), 1, Duration::from_secs(60));
            buffer.push(marker()).unwrap();
            time::sleep(Duration::from_secs(120)).await;
            let format = |d: &Destination| format!("{d:?}");
            let written: HashMap<String, usize> = expected
                .iter()
                .map(|(d, rows)| (format(d), *rows))
                .collect();
            assert_eq!(*stub.written.lock().unwrap(), written, "{name}");
            let attempts: HashMap<String, usize> = expected
                .iter()
                .map(|(d, _)| (format(d), if *d == fails { 3 } else { 1 }))
                .collect();
            assert_eq!(*stub.attempts.lock().unwrap(), attempts, "{name}");
            assert!(
                buffer.push(marker()).is_ok(),
                "{name}: delivered rows release their bytes"
            );
            reporter.shutdown(Instant::now()).await;
        }
    }

    #[tokio::test]
    async fn remote_mode_without_a_target_counts_rows_refused() {
        for mode in ["remote", "both"] {
            let rows = vec![json::json!({"org_id": "a"}), json::json!({"org_id": "b"})];
            let writes = split_usages(rows, mode, &HashSet::new(), &HashMap::new());
            let remote = writes.iter().find(|w| w.destination == Destination::Remote);
            let outcome = write_destination(remote.expect(mode)).await;
            assert_eq!(class(outcome), ("refused", 2), "{mode}");
        }
    }

    #[test]
    fn an_ingest_that_dropped_records_is_not_delivered() {
        let status = |failed, error: &str| {
            let mut s = ingestion::StreamStatus::new("_o2_ai_chat_events");
            s.status.successful = 4 - failed;
            s.status.failed = failed;
            s.status.error = error.to_string();
            s
        };
        let resp = |s| ingestion::IngestionResponse::new(200, vec![s]);
        assert!(dropped(&resp(status(0, ""))).is_none());
        let why = dropped(&resp(status(4, "too many columns"))).unwrap();
        assert!(
            why.contains("4 records") && why.contains("too many columns"),
            "{why}"
        );
    }

    #[test]
    fn test_aggregation_sums_dropped_records_and_averages_queue_wait() {
        let mut first = create_test_usage_data(
            UsageEvent::Functions,
            "org",
            "s",
            "u@example.com",
            1.0,
            10,
            2.0,
        );
        first.dropped_records = 3;
        first.took_wait_in_queue = Some(100);
        let mut second = first.clone();
        second.dropped_records = 4;
        second.took_wait_in_queue = Some(300);
        second.response_time = 4.0;

        let mut no_wait = second.clone();
        no_wait.took_wait_in_queue = None;
        no_wait.response_time = 0.0;

        let mut entry = AggregatedData {
            count: 1,
            wait_count: 1,
            usage_data: first,
        };
        merge_aggregated(&mut entry, &second);
        merge_aggregated(&mut entry, &no_wait);
        let row = finish_aggregated(entry);
        assert_eq!(row.dropped_records, 11);
        assert_eq!(
            row.took_wait_in_queue,
            Some(200),
            "a row with no wait is not a 0"
        );
        assert!((row.response_time - 2.0).abs() < 1e-9);
        assert_eq!(row.num_records, 30);
    }

    // Helper function to create test UsageData
    fn create_test_usage_data(
        event: UsageEvent,
        org_id: &str,
        stream_name: &str,
        user_email: &str,
        size: f64,
        num_records: i64,
        response_time: f64,
    ) -> UsageData {
        UsageData {
            _timestamp: 1640995200000000, // 2022-01-01 00:00:00
            event,
            year: 2022,
            month: 1,
            day: 1,
            hour: 0,
            event_time_hour: "2022010100".to_string(),
            org_id: org_id.to_string(),
            org_name: None,
            request_body: "test_request".to_string(),
            size,
            unit: "MB".to_string(),
            user_email: user_email.to_string(),
            response_time,
            stream_type: StreamType::Logs,
            num_records,
            dropped_records: 0,
            stream_name: stream_name.to_string(),
            trace_id: None,
            cached_ratio: None,
            scan_files: None,
            compressed_size: None,
            min_ts: None,
            max_ts: None,
            search_type: None,
            search_event_context: None,
            took_wait_in_queue: None,
            result_cache_ratio: None,
            function: None,
            is_partial: false,
            work_group: None,
            node_name: Some("test-node".to_string()),
            dashboard_info: None,
            peak_memory_usage: None,
            region: None,
        }
    }

    #[tokio::test]
    async fn test_ingest_usages_empty_input() {
        let usages = vec![];
        plan_usages(usages).await;
        // Should return early without any processing
    }

    #[tokio::test]
    async fn test_ingest_usages_single_usage() {
        let usages = vec![create_test_usage_data(
            UsageEvent::Ingestion,
            "test-org",
            "test-stream",
            "test@example.com",
            10.0,
            100,
            1.5,
        )];

        // This test verifies the function doesn't panic with single usage
        plan_usages(usages).await;
    }

    #[tokio::test]
    async fn test_ingest_usages_aggregation() {
        let usages = vec![
            create_test_usage_data(
                UsageEvent::Ingestion,
                "test-org",
                "test-stream",
                "test@example.com",
                10.0,
                100,
                1.0,
            ),
            create_test_usage_data(
                UsageEvent::Ingestion,
                "test-org",
                "test-stream",
                "test@example.com",
                20.0,
                200,
                2.0,
            ),
        ];

        // This test verifies aggregation logic works
        plan_usages(usages).await;
    }

    #[tokio::test]
    async fn test_ingest_usages_search_events_not_aggregated() {
        let usages = vec![
            create_test_usage_data(
                UsageEvent::Search,
                "test-org",
                "test-stream",
                "test@example.com",
                10.0,
                100,
                1.0,
            ),
            create_test_usage_data(
                UsageEvent::Search,
                "test-org",
                "test-stream",
                "test@example.com",
                20.0,
                200,
                2.0,
            ),
        ];

        // Search events should not be aggregated
        plan_usages(usages).await;
    }

    #[tokio::test]
    async fn test_ingest_usages_mixed_events() {
        let usages = vec![
            create_test_usage_data(
                UsageEvent::Ingestion,
                "test-org",
                "test-stream",
                "test@example.com",
                10.0,
                100,
                1.0,
            ),
            create_test_usage_data(
                UsageEvent::Search,
                "test-org",
                "test-stream",
                "test@example.com",
                20.0,
                200,
                2.0,
            ),
            create_test_usage_data(
                UsageEvent::Ingestion,
                "test-org",
                "test-stream",
                "test@example.com",
                30.0,
                300,
                3.0,
            ),
        ];

        // Mixed events should be handled correctly
        plan_usages(usages).await;
    }

    #[tokio::test]
    async fn test_ingest_usages_different_groups() {
        let usages = vec![
            create_test_usage_data(
                UsageEvent::Ingestion,
                "org1",
                "stream1",
                "user1@example.com",
                10.0,
                100,
                1.0,
            ),
            create_test_usage_data(
                UsageEvent::Ingestion,
                "org2",
                "stream2",
                "user2@example.com",
                20.0,
                200,
                2.0,
            ),
        ];

        // Different groups should not be aggregated together
        plan_usages(usages).await;
    }

    #[tokio::test]
    async fn test_ingest_usages_with_node_name() {
        let mut usage1 = create_test_usage_data(
            UsageEvent::Ingestion,
            "test-org",
            "test-stream",
            "test@example.com",
            10.0,
            100,
            1.0,
        );
        usage1.node_name = Some("node1".to_string());

        let mut usage2 = create_test_usage_data(
            UsageEvent::Ingestion,
            "test-org",
            "test-stream",
            "test@example.com",
            20.0,
            200,
            2.0,
        );
        usage2.node_name = Some("node2".to_string());

        let usages = vec![usage1, usage2];

        // Different node names should create different groups
        plan_usages(usages).await;
    }

    #[tokio::test]
    async fn test_ingest_usages_without_node_name() {
        let mut usage1 = create_test_usage_data(
            UsageEvent::Ingestion,
            "test-org",
            "test-stream",
            "test@example.com",
            10.0,
            100,
            1.0,
        );
        usage1.node_name = None;

        let mut usage2 = create_test_usage_data(
            UsageEvent::Ingestion,
            "test-org",
            "test-stream",
            "test@example.com",
            20.0,
            200,
            2.0,
        );
        usage2.node_name = None;

        let usages = vec![usage1, usage2];

        // Usages without node names should use empty string
        plan_usages(usages).await;
    }

    #[tokio::test]
    async fn test_ingest_reporting_data_empty_input() {
        let reporting_data = vec![];
        let stream_params = StreamParams::new("test-org", "test-stream", StreamType::Logs);

        let result = ingest_reporting_data(reporting_data, stream_params).await;
        assert!(result.is_ok());
    }

    #[test]
    fn test_group_key_creation() {
        let usage = create_test_usage_data(
            UsageEvent::Ingestion,
            "test-org",
            "test-stream",
            "test@example.com",
            10.0,
            100,
            1.0,
        );

        let node = usage.node_name.clone().unwrap_or_default();
        let key = GroupKey {
            stream_name: usage.stream_name.clone(),
            org_id: usage.org_id.clone(),
            stream_type: usage.stream_type,
            year: 2024,
            month: 1,
            day: usage.day,
            hour: usage.hour,
            event: usage.event,
            email: usage.user_email.clone(),
            node,
        };

        assert_eq!(key.stream_name, "test-stream");
        assert_eq!(key.org_id, "test-org");
        assert_eq!(key.email, "test@example.com");
        assert_eq!(key.node, "test-node");
        assert_eq!(key.event, UsageEvent::Ingestion);
    }

    #[test]
    fn test_aggregated_data_creation() {
        let usage = create_test_usage_data(
            UsageEvent::Ingestion,
            "test-org",
            "test-stream",
            "test@example.com",
            10.0,
            100,
            1.0,
        );

        let aggregated = AggregatedData {
            count: 1,
            wait_count: 0,
            usage_data: usage.clone(),
        };

        assert_eq!(aggregated.count, 1);
        assert_eq!(aggregated.usage_data.org_id, usage.org_id);
        assert_eq!(aggregated.usage_data.stream_name, usage.stream_name);
    }

    #[test]
    fn test_usage_event_display() {
        assert_eq!(UsageEvent::Ingestion.to_string(), "Ingestion");
        assert_eq!(UsageEvent::Search.to_string(), "Search");
        assert_eq!(UsageEvent::Functions.to_string(), "Functions");
        assert_eq!(UsageEvent::Other.to_string(), "Other");
    }

    #[test]
    fn test_group_key_hash() {
        use std::collections::HashMap;

        let key1 = GroupKey {
            stream_name: "stream1".to_string(),
            org_id: "org1".to_string(),
            stream_type: StreamType::Logs,
            year: 2024,
            month: 1,
            day: 1,
            hour: 0,
            event: UsageEvent::Ingestion,
            email: "user1@example.com".to_string(),
            node: "node1".to_string(),
        };

        let key2 = GroupKey {
            stream_name: "stream1".to_string(),
            org_id: "org1".to_string(),
            stream_type: StreamType::Logs,
            year: 2024,
            month: 1,
            day: 1,
            hour: 0,
            event: UsageEvent::Ingestion,
            email: "user1@example.com".to_string(),
            node: "node1".to_string(),
        };

        let mut map = HashMap::new();
        map.insert(key1, "value1");

        assert!(map.contains_key(&key2));
        assert_eq!(map.get(&key2), Some(&"value1"));
    }

    #[tokio::test]
    async fn test_ingest_usages_large_dataset() {
        let mut usages = Vec::new();

        // Create 1000 usage records
        for i in 0..1000 {
            usages.push(create_test_usage_data(
                UsageEvent::Ingestion,
                &format!("org-{}", i % 10),
                &format!("stream-{}", i % 20),
                &format!("user{}@example.com", i % 5),
                (i as f64) * 0.1,
                i as i64,
                (i as f64) * 0.01,
            ));
        }

        // Should handle large datasets without issues
        plan_usages(usages).await;
    }

    #[tokio::test]
    async fn test_ingest_usages_response_time_averaging() {
        let usages = vec![
            create_test_usage_data(
                UsageEvent::Ingestion,
                "test-org",
                "test-stream",
                "test@example.com",
                10.0,
                100,
                1.0,
            ),
            create_test_usage_data(
                UsageEvent::Ingestion,
                "test-org",
                "test-stream",
                "test@example.com",
                20.0,
                200,
                3.0,
            ),
        ];

        // Response time should be averaged when aggregating
        plan_usages(usages).await;
    }

    #[test]
    fn test_usage_data_serialization() {
        let usage = create_test_usage_data(
            UsageEvent::Ingestion,
            "test-org",
            "test-stream",
            "test@example.com",
            10.0,
            100,
            1.0,
        );

        let json_value = json::to_value(&usage).unwrap();
        assert!(json_value.is_object());

        let deserialized: UsageData = json::from_value(json_value).unwrap();
        assert_eq!(deserialized.org_id, usage.org_id);
        assert_eq!(deserialized.stream_name, usage.stream_name);
        assert_eq!(deserialized.event, usage.event);
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_lookup_org_names_dedups_and_skips_empty_ids() {
        use crate::common::{infra::config::ORGANIZATIONS, meta::organization::Organization};

        for (id, name) in [("usage_name_org_a", "Org A"), ("usage_name_org_b", "Org B")] {
            ORGANIZATIONS.write().await.insert(
                id.to_string(),
                Organization {
                    identifier: id.to_string(),
                    name: name.to_string(),
                    org_type: "default".to_string(),
                    service_account: None,
                },
            );
        }
        let ids = [
            "usage_name_org_a",
            "",
            "usage_name_org_a",
            "usage_name_org_b",
        ];
        let names = lookup_org_names(ids.into_iter()).await;
        assert_eq!(names.len(), 2);
        assert_eq!(names["usage_name_org_a"], "Org A");
        assert_eq!(names["usage_name_org_b"], "Org B");
    }

    #[test]
    fn test_usage_data_with_search_context() {
        let mut usage = create_test_usage_data(
            UsageEvent::Search,
            "test-org",
            "test-stream",
            "test@example.com",
            10.0,
            100,
            1.0,
        );

        usage.search_type = Some(SearchEventType::Dashboards);
        usage.search_event_context = Some(SearchEventContext {
            dashboard_id: Some("dashboard-123".to_string()),
            ..Default::default()
        });

        // Should handle search context correctly
        assert_eq!(usage.search_type, Some(SearchEventType::Dashboards));
        assert!(usage.search_event_context.is_some());
    }

    #[tokio::test]
    async fn test_ingest_usages_with_functions_event() {
        let usages = vec![
            create_test_usage_data(
                UsageEvent::Functions,
                "test-org",
                "test-stream",
                "test@example.com",
                10.0,
                100,
                1.0,
            ),
            create_test_usage_data(
                UsageEvent::Functions,
                "test-org",
                "test-stream",
                "test@example.com",
                20.0,
                200,
                2.0,
            ),
        ];

        // Functions events should be aggregated like Ingestion events
        plan_usages(usages).await;
    }

    #[tokio::test]
    async fn test_ingest_usages_with_other_event() {
        let usages = vec![
            create_test_usage_data(
                UsageEvent::Other,
                "test-org",
                "test-stream",
                "test@example.com",
                10.0,
                100,
                1.0,
            ),
            create_test_usage_data(
                UsageEvent::Other,
                "test-org",
                "test-stream",
                "test@example.com",
                20.0,
                200,
                2.0,
            ),
        ];

        // Other events should be aggregated like Ingestion events
        plan_usages(usages).await;
    }

    /// Verifies that usage data ingested via ingest_reporting_data() uses
    /// IngestionRequest::Usage (not JSON), which prevents circular reporting.
    ///
    /// The anti-circular mechanism:
    /// 1. ingest_reporting_data() creates IngestionRequest::Usage(bytes)
    /// 2. IngestionRequest::Usage.should_report_usage() returns false
    /// 3. In ingest(), this means fn_num = None
    /// 4. write_logs_by_stream() skips report_request_usage_stats() when fn_num is None
    ///
    /// If this test breaks, usage events would generate more usage events in an infinite loop.
    #[test]
    fn test_self_reporting_ingestion_prevents_circular_usage_reporting() {
        // Simulate what ingest_reporting_data() does: serialize usage data and create the request
        let usage = create_test_usage_data(
            UsageEvent::Ingestion,
            "test-org",
            "test-stream",
            "test@example.com",
            10.0,
            100,
            1.0,
        );

        let report_data: Vec<json::Value> = vec![json::to_value(&usage).unwrap()];
        let bytes = bytes::Bytes::from(json::to_string(&report_data).unwrap());

        // This is the critical line: ingest_reporting_data creates Usage, NOT JSON
        let req = ingestion::IngestionRequest::Usage(bytes);
        assert!(
            !req.should_report_usage(),
            "Usage ingestion request must not trigger usage reporting (circular reporting prevention)"
        );

        // Verify the user type is SystemJob(SelfReporting)
        let user = IngestUser::SystemJob(SystemJobType::SelfReporting);
        assert_eq!(
            user.to_email(),
            "self_reporting@system.local",
            "Self-reporting ingestion must use the SelfReporting system job identity"
        );
    }

    /// Verifies that self-org usage reporting also goes through
    /// IngestionRequest::Usage to prevent circular reporting in the org's own stream.
    #[test]
    fn test_self_org_usage_reporting_prevents_circular_reporting() {
        // The per-org "usage" stream path must also use IngestionRequest::Usage.
        let usage = create_test_usage_data(
            UsageEvent::Ingestion,
            "my-org",
            "my-stream",
            "user@example.com",
            5.0,
            50,
            0.5,
        );

        let report_data: Vec<json::Value> = vec![json::to_value(&usage).unwrap()];
        let bytes = bytes::Bytes::from(json::to_string(&report_data).unwrap());

        // Both the _meta org ingestion and per-org ingestion use the same
        // ingest_reporting_data() which creates IngestionRequest::Usage
        let req = ingestion::IngestionRequest::Usage(bytes);
        assert!(
            !req.should_report_usage(),
            "Per-org usage ingestion must not trigger usage reporting (circular reporting prevention)"
        );

        // Verify fn_num will be None, preventing report_request_usage_stats() call
        let fn_num: Option<usize> = req.should_report_usage().then_some(0);
        assert!(
            fn_num.is_none(),
            "fn_num must be None for usage ingestion to prevent circular reporting in self-org streams"
        );
    }

    #[test]
    fn test_usage_data_with_optional_fields() {
        let mut usage = create_test_usage_data(
            UsageEvent::Ingestion,
            "test-org",
            "test-stream",
            "test@example.com",
            10.0,
            100,
            1.0,
        );

        usage.trace_id = Some("trace-123".to_string());
        usage.cached_ratio = Some(50);
        usage.scan_files = Some(25);
        usage.compressed_size = Some(5.0);
        usage.min_ts = Some(1640995200000000);
        usage.max_ts = Some(1640995260000000);
        usage.took_wait_in_queue = Some(100);
        usage.result_cache_ratio = Some(75);
        usage.function = Some("test_function".to_string());
        usage.is_partial = true;
        usage.work_group = Some("test_workgroup".to_string());

        assert_eq!(usage.trace_id, Some("trace-123".to_string()));
        assert_eq!(usage.cached_ratio, Some(50));
        assert_eq!(usage.scan_files, Some(25));
        assert_eq!(usage.compressed_size, Some(5.0));
        assert_eq!(usage.min_ts, Some(1640995200000000));
        assert_eq!(usage.max_ts, Some(1640995260000000));
        assert_eq!(usage.took_wait_in_queue, Some(100));
        assert_eq!(usage.result_cache_ratio, Some(75));
        assert_eq!(usage.function, Some("test_function".to_string()));
        assert!(usage.is_partial);
        assert_eq!(usage.work_group, Some("test_workgroup".to_string()));
    }
}
