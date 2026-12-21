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
    collections::HashMap,
    future::Future,
    net::IpAddr,
    sync::{LazyLock, Mutex},
    time::Duration,
};

use anyhow::{Result, anyhow};
use common::infra::config::MAXMIND_DB_CLIENT;
use config::{
    cluster::LOCAL_NODE,
    meta::secret_refs::{Zeroizing, has_ref_marker},
    utils::{
        json,
        ssrf_guard::{RedirectMode, build_secret_bearing_client},
    },
};
use ingestion_common::{IngestUser, SystemJobType};
use o2_enterprise::enterprise::common::{
    auditor::{self, AuditMessage, Pending},
    config::get_config as get_o2_config,
};
use proto::cluster_rpc::{IngestionData, IngestionRequest, IngestionResponse};
use reqwest::header::{AUTHORIZATION, CONTENT_TYPE};
use tokio::task::JoinSet;

const AUDIT_REPORTING_TIMEOUT: Duration = Duration::from_secs(30);
const CREDS_ENV: &str = "O2_AUDIT_REPORTING_CREDS";
const SECRET_FETCH_PATH: &str = "secret.fetch";

static REMOTE_POSTS: LazyLock<Mutex<JoinSet<()>>> = LazyLock::new(|| Mutex::new(JoinSet::new()));

#[derive(Clone)]
struct ReportingSettings {
    mode: String,
    url: String,
    creds: String,
    timeout: Duration,
}

impl ReportingSettings {
    fn from_config() -> Self {
        let cfg = get_o2_config();
        Self {
            mode: cfg.common.audit_reporting_mode.clone(),
            url: cfg.common.audit_reporting_url.clone(),
            creds: cfg.common.audit_reporting_creds.clone(),
            timeout: AUDIT_REPORTING_TIMEOUT,
        }
    }
}

/// Publishes one audit batch per `O2_AUDIT_REPORTING_MODE`, to the destinations `pending` names.
pub(crate) async fn publish(
    request: IngestionRequest,
    pending: Pending,
) -> Result<IngestionResponse> {
    publish_with(
        &ReportingSettings::from_config(),
        request,
        pending,
        ingest_locally,
    )
    .await
}

/// Waits for the remote POSTs still running, so the shutdown flush does not lose its batch.
pub(crate) async fn wait_for_remote_posts() {
    let mut posts = std::mem::take(&mut *lock_remote_posts());
    while posts.join_next().await.is_some() {}
}

/// Adds RUM's `geo_info` to each batch row from its `login_ip`, once the City DB is loaded.
pub(crate) async fn add_geo_info(rows: &mut [json::Value]) {
    // Clone the Arc'd reader so a DB reload is not blocked behind the lookups.
    let Some(client) = MAXMIND_DB_CLIENT.read().await.clone() else {
        return;
    };
    stamp_geo_info(rows, |ip| {
        client
            .city_geo_info(ip)
            // GeoInfoData holds only strings and numbers, so serializing it cannot fail.
            .map(|geo| json::to_value(geo).expect("GeoInfoData serializes"))
    });
}

async fn publish_with<F, Fut>(
    settings: &ReportingSettings,
    request: IngestionRequest,
    pending: Pending,
    local_write: F,
) -> Result<IngestionResponse>
where
    F: FnOnce(IngestionRequest) -> Fut,
    Fut: Future<Output = Result<IngestionResponse>>,
{
    let mode = settings.mode.as_str();
    if mode == "local" {
        return succeeded(local_write(request).await);
    }

    // Never return Err below: each failed destination requeues only for itself.
    let body = request
        .data
        .as_ref()
        .and_then(|data| without_creds_fetches(&data.data));
    if pending != Pending::Local
        && let Some(body) = body
        && !settings.url.is_empty()
        && !settings.creds.is_empty()
    {
        spawn_remote_post(settings.clone(), body);
    }

    // This cluster's readers need its change rows, wherever the request rows go.
    let local = match (pending, mode) {
        (Pending::Remote, _) => None,
        (_, "remote") => change_rows_only(request),
        _ => Some(request),
    };
    if let Some(local) = local {
        let rows = local.data.as_ref().map(|data| data.data.clone());
        if let Err(e) = succeeded(local_write(local).await) {
            log::error!("[AUDIT-REPORTING] Error in ingesting audit data locally: {e}");
            if let Some(rows) = rows.as_deref() {
                requeue(rows, Pending::Local);
            }
        }
    }

    Ok(IngestionResponse {
        status_code: 200,
        message: mode.to_string(),
    })
}

/// Runs the POST off the request path: the auditor publishes from the call that fills the batch.
fn spawn_remote_post(settings: ReportingSettings, body: Vec<u8>) {
    let mut posts = lock_remote_posts();
    while posts.try_join_next().is_some() {}
    posts.spawn(async move {
        if let Err(e) = post_remote(&settings, body.clone()).await {
            log::error!("[AUDIT-REPORTING] Error in ingesting audit data to external URL: {e}");
            requeue(&body, Pending::Remote);
        }
    });
}

fn lock_remote_posts() -> std::sync::MutexGuard<'static, JoinSet<()>> {
    // Nothing panics while the lock is held, so a poisoned lock still holds a valid set.
    REMOTE_POSTS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

async fn post_remote(settings: &ReportingSettings, body: Vec<u8>) -> Result<()> {
    let url = url::Url::parse(&settings.url)?;
    let value = crate::platform_secrets::resolve(CREDS_ENV, &settings.creds, &url).await?;
    let creds = if value.starts_with("Basic") {
        value
    } else {
        Zeroizing::new(format!("Basic {}", value.as_str()))
    };
    let builder = reqwest::Client::builder().timeout(settings.timeout);
    let client = if has_ref_marker(&settings.creds) {
        build_secret_bearing_client(builder.referer(false), RedirectMode::Deny)?
    } else {
        builder.build()?
    };
    let resp = client
        .post(url)
        .header(CONTENT_TYPE, "application/json")
        .header(AUTHORIZATION, creds.as_str())
        .body(body)
        .send()
        .await?;
    let resp_status = resp.status();
    if !resp_status.is_success() {
        return Err(anyhow!(
            resp.text()
                .await
                .unwrap_or_else(|_| resp_status.to_string())
        ));
    }
    // The other rows landed, so a retry would duplicate them: warn and keep the batch delivered.
    let rejected = rejected_rows(&resp.text().await.unwrap_or_default());
    if rejected > 0 {
        log::warn!("[AUDIT-REPORTING] remote ingest rejected some audit rows: {rejected}");
    }
    Ok(())
}

/// The rows a 2xx remote reply says it rejected; a body that is not an ingest reply counts none.
fn rejected_rows(body: &str) -> usize {
    json::from_str::<ingestion_common::IngestionResponse>(body)
        .map(|resp| super::ingestion::failed_rows(&resp))
        .unwrap_or(0)
}

/// A 200 or 207 delivered the batch; any other reply lost it, and so did an `Err`.
fn succeeded(result: Result<IngestionResponse>) -> Result<IngestionResponse> {
    match result {
        Ok(resp) if resp.status_code == 200 => Ok(resp),
        // A 207 landed the other rows, so a retry would duplicate them and fail the rejected ones
        // again.
        Ok(resp) if resp.status_code == 207 => {
            log::warn!(
                "[AUDIT-REPORTING] ingest rejected some audit rows: {}",
                resp.message
            );
            Ok(resp)
        }
        Ok(resp) => Err(anyhow!(
            "ingest answered {}: {}",
            resp.status_code,
            resp.message
        )),
        Err(e) => Err(e),
    }
}

/// The rows the remote gets: all but the fetches of its own creds, `None` when no other is left.
/// Each POST resolves the creds and audits that fetch, so posting the fetch would post forever.
fn without_creds_fetches(body: &[u8]) -> Option<Vec<u8>> {
    let Ok(rows) = json::from_slice::<Vec<json::Value>>(body) else {
        return Some(body.to_vec());
    };
    let total = rows.len();
    let kept: Vec<json::Value> = rows
        .into_iter()
        .filter(|row| !is_creds_fetch(row))
        .collect();
    match kept.len() {
        0 => None,
        n if n == total => Some(body.to_vec()),
        _ => json::to_vec(&kept).ok(),
    }
}

fn is_creds_fetch(row: &json::Value) -> bool {
    row.get("http_path").and_then(json::Value::as_str) == Some(SECRET_FETCH_PATH)
        && row
            .get("http_body")
            .and_then(json::Value::as_str)
            .and_then(|body| json::from_str::<json::Value>(body).ok())
            .is_some_and(|body| body.get("slot").and_then(json::Value::as_str) == Some(CREDS_ENV))
}

/// The batch cut to its change rows and creds fetches, or `None` when it holds none; the client
/// that made a change stays with the remote, while body and query stay local for AutoObserve.
fn change_rows_only(mut request: IngestionRequest) -> Option<IngestionRequest> {
    let rows: Vec<json::Value> = json::from_slice(&request.data.as_ref()?.data).ok()?;
    let changes: Vec<json::Value> = rows
        .into_iter()
        .filter(|row| {
            row.get("action").is_some_and(|action| !action.is_null()) || is_creds_fetch(row)
        })
        .map(without_client)
        .collect();
    if changes.is_empty() {
        return None;
    }
    request.data = Some(IngestionData::from(changes));
    Some(request)
}

fn without_client(mut row: json::Value) -> json::Value {
    if let Some(fields) = row.as_object_mut() {
        for field in ["login_ip", "user_agent", "geo_info"] {
            fields.remove(field);
        }
    }
    row
}

/// Puts a failed batch back in front of the auditor's buffer for the one destination that missed
/// it.
fn requeue(body: &[u8], pending: Pending) {
    match json::from_slice::<Vec<AuditMessage>>(body) {
        Ok(rows) => auditor::requeue_for(rows, pending),
        Err(e) => log::error!("[AUDIT-REPORTING] Failed to decode audit rows for retry: {e}"),
    }
}

fn stamp_geo_info(rows: &mut [json::Value], mut lookup: impl FnMut(IpAddr) -> Option<json::Value>) {
    let mut seen: HashMap<IpAddr, Option<json::Value>> = HashMap::new();
    for row in rows {
        let Some(row) = row.as_object_mut() else {
            continue;
        };
        let Some(ip) = row
            .get("login_ip")
            .and_then(json::Value::as_str)
            .and_then(|ip| ip.parse::<IpAddr>().ok())
        else {
            continue;
        };
        if let Some(geo) = seen.entry(ip).or_insert_with(|| lookup(ip)) {
            row.insert("geo_info".to_string(), geo.clone());
        }
    }
}

async fn ingest_locally(request: IngestionRequest) -> Result<IngestionResponse> {
    // An ingester writes its own rows: once shutdown sets the node offline, gRPC finds no ingester.
    if LOCAL_NODE.is_ingester() {
        let rows = bytes::Bytes::from(request.data.unwrap_or_default().data);
        let written = crate::logs::ingest::ingest(
            0,
            &request.org_id,
            &request.stream_name,
            ingestion_common::IngestionRequest::Usage(rows),
            IngestUser::SystemJob(SystemJobType::SelfReporting),
            None,
            false,
        )
        .await;
        return direct_write_reply(written.map_err(|error| anyhow!(error.to_string()))?);
    }
    crate::ingestion::ingestion_service::ingest(request)
        .await
        .map_err(|error| anyhow!(error.to_string()))
}

/// A direct write as the gRPC reply `succeeded` reads: 207 when rows were dropped, and `Err` when
/// storage failed, which the write itself answers with a 200.
fn direct_write_reply(resp: ingestion_common::IngestionResponse) -> Result<IngestionResponse> {
    if resp.code != 200 || resp.write_failed {
        let reason = resp.error;
        return Err(anyhow!(
            reason.unwrap_or_else(|| "write to storage failed".to_string())
        ));
    }
    let (status_code, message) = match super::ingestion::dropped(&resp) {
        Some(dropped) => (207, dropped),
        None => (200, "OK".to_string()),
    };
    Ok(IngestionResponse {
        status_code,
        message,
    })
}

#[cfg(test)]
mod tests {
    use std::sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    };

    use config::meta::audit::ChangeAction;
    use o2_enterprise::enterprise::common::auditor::{Protocol, ResponseMeta};
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::{TcpListener, TcpStream},
    };

    use super::*;

    // AUDIT_DATA is a process-wide buffer, so tests that touch it run one at a time.
    static BUFFER_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    #[derive(Default)]
    struct Captured {
        headers: String,
        body: Vec<u8>,
    }

    struct Stub {
        url: String,
        hits: Arc<Mutex<Vec<Captured>>>,
    }

    impl Stub {
        async fn start(status: u16) -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!(
                "http://{}/api/_meta/audit/_json",
                listener.local_addr().unwrap()
            );
            let hits = Arc::new(Mutex::new(vec![]));
            let recorded = hits.clone();
            tokio::spawn(async move {
                while let Ok((mut sock, _)) = listener.accept().await {
                    let captured = read_request(&mut sock).await;
                    recorded.lock().unwrap().push(captured);
                    let resp = format!(
                        "HTTP/1.1 {status} STUB\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                    let _ = sock.shutdown().await;
                }
            });
            Self { url, hits }
        }

        fn hit_count(&self) -> usize {
            self.hits.lock().unwrap().len()
        }
    }

    async fn read_request(sock: &mut TcpStream) -> Captured {
        let mut buf = Vec::new();
        let mut chunk = [0u8; 4096];
        loop {
            let n = sock.read(&mut chunk).await.unwrap_or(0);
            if n == 0 {
                return Captured::default();
            }
            buf.extend_from_slice(&chunk[..n]);
            let Some(end) = buf.windows(4).position(|w| w == b"\r\n\r\n") else {
                continue;
            };
            let headers = String::from_utf8_lossy(&buf[..end]).to_lowercase();
            let len = content_length(&headers);
            if buf.len() >= end + 4 + len {
                let body = buf[end + 4..end + 4 + len].to_vec();
                return Captured { headers, body };
            }
        }
    }

    fn content_length(headers: &str) -> usize {
        headers
            .lines()
            .find_map(|line| line.strip_prefix("content-length:"))
            .and_then(|value| value.trim().parse().ok())
            .unwrap_or(0)
    }

    async fn refused_url() -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        drop(listener);
        format!("http://{addr}/api/_meta/audit/_json")
    }

    async fn hanging_url() -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let mut held = vec![];
            while let Ok((sock, _)) = listener.accept().await {
                held.push(sock);
            }
        });
        format!("http://{addr}/api/_meta/audit/_json")
    }

    fn settings(mode: &str, url: &str, creds: &str) -> ReportingSettings {
        ReportingSettings {
            mode: mode.to_string(),
            url: url.to_string(),
            creds: creds.to_string(),
            timeout: Duration::from_millis(500),
        }
    }

    fn row(i: i64) -> AuditMessage {
        AuditMessage {
            user_email: format!("user{i}@example.com"),
            org_id: "default".to_string(),
            _timestamp: i,
            protocol: Protocol::Http,
            login_ip: None,
            user_agent: None,
            response_meta: ResponseMeta {
                http_method: "GET".to_string(),
                http_path: format!("/api/default/path/{i}"),
                http_query_params: String::new(),
                http_body: String::new(),
                http_response_code: 200,
                error_msg: None,
                trace_id: None,
            },
            delegated: None,
            mobile: None,
            fleet_id: None,
            target: None,
            v2: Default::default(),
        }
    }

    fn rows(n: i64) -> Vec<AuditMessage> {
        (0..n).map(row).collect()
    }

    fn request(rows: &[AuditMessage]) -> IngestionRequest {
        let values: Vec<json::Value> = rows.iter().map(|r| json::to_value(r).unwrap()).collect();
        IngestionRequest {
            org_id: "_meta".to_string(),
            stream_name: "audit".to_string(),
            stream_type: "logs".to_string(),
            data: Some(IngestionData::from(values)),
            ingestion_type: None,
            metadata: None,
        }
    }

    fn local_writer(
        calls: &Arc<AtomicUsize>,
        ok: bool,
    ) -> impl FnOnce(IngestionRequest) -> std::future::Ready<Result<IngestionResponse>> + Clone + use<>
    {
        let calls = calls.clone();
        move |_request| {
            calls.fetch_add(1, Ordering::SeqCst);
            std::future::ready(if ok {
                Ok(IngestionResponse {
                    status_code: 200,
                    message: "local-write".to_string(),
                })
            } else {
                Err(anyhow!("ingester down"))
            })
        }
    }

    async fn drain_buffer() -> Vec<AuditMessage> {
        drain_tagged()
            .await
            .into_iter()
            .map(|(_, row)| row)
            .collect()
    }

    /// The buffered rows, each with the destinations it still needs.
    async fn drain_tagged() -> Vec<(Pending, AuditMessage)> {
        let out = Arc::new(Mutex::new(vec![]));
        auditor::publish_existing_audits("_meta", |req, pending| {
            let sink = out.clone();
            async move {
                let rows: Vec<AuditMessage> = json::from_slice(&req.data.unwrap().data).unwrap();
                // Other tests in this process record change rows into the same auditor.
                let ours = rows.into_iter().filter(|row| {
                    row.response_meta
                        .http_path
                        .starts_with("/api/default/path/")
                });
                sink.lock().unwrap().extend(ours.map(|row| (pending, row)));
                Ok(IngestionResponse::default())
            }
        })
        .await;
        std::mem::take(&mut *out.lock().unwrap())
    }

    fn tagged(pending: Pending, rows: &[AuditMessage]) -> Vec<(Pending, AuditMessage)> {
        rows.iter().map(|row| (pending, row.clone())).collect()
    }

    /// Publishes through the auditor as the publisher job does, so failures requeue by destination.
    async fn publish_buffer(
        s: &ReportingSettings,
        writer: impl FnOnce(IngestionRequest) -> std::future::Ready<Result<IngestionResponse>> + Clone,
    ) {
        auditor::publish_existing_audits("_meta", |req, pending| {
            let (s, writer) = (s.clone(), writer.clone());
            async move { publish_with(&s, req, pending, writer).await }
        })
        .await;
        wait_for_remote_posts().await;
    }

    #[tokio::test]
    async fn local_mode_writes_locally_and_never_posts() {
        let _guard = BUFFER_LOCK.lock().await;
        let stub = Stub::start(200).await;
        let calls = Arc::new(AtomicUsize::new(0));
        let s = settings("local", &stub.url, "abc");

        let resp = publish_with(
            &s,
            request(&rows(2)),
            Pending::All,
            local_writer(&calls, true),
        )
        .await
        .unwrap();
        wait_for_remote_posts().await;

        assert_eq!(resp.message, "local-write");
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(stub.hit_count(), 0);
    }

    #[tokio::test]
    async fn local_mode_returns_the_local_error_as_today() {
        let _guard = BUFFER_LOCK.lock().await;
        let calls = Arc::new(AtomicUsize::new(0));
        let s = settings("local", "", "");

        let result = publish_with(
            &s,
            request(&rows(1)),
            Pending::All,
            local_writer(&calls, false),
        )
        .await;
        wait_for_remote_posts().await;

        assert!(result.is_err());
    }

    #[tokio::test]
    async fn remote_mode_posts_the_exact_batch_with_basic_auth() {
        let _guard = BUFFER_LOCK.lock().await;
        drain_buffer().await;
        let stub = Stub::start(200).await;
        let calls = Arc::new(AtomicUsize::new(0));
        let req = request(&rows(3));
        let sent = req.data.as_ref().unwrap().data.clone();

        let resp = publish_with(
            &settings("remote", &stub.url, "abc"),
            req,
            Pending::All,
            local_writer(&calls, true),
        )
        .await
        .unwrap();
        wait_for_remote_posts().await;

        assert_eq!(resp.status_code, 200);
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        assert!(drain_buffer().await.is_empty());
        let hits = stub.hits.lock().unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].body, sent);
        assert!(hits[0].headers.contains("content-type: application/json"));
        assert!(hits[0].headers.contains("authorization: basic abc"));
    }

    fn creds_fetch(i: i64) -> AuditMessage {
        let mut fetch = row(i);
        fetch.user_email = "system".to_string();
        fetch.response_meta.http_path = SECRET_FETCH_PATH.to_string();
        fetch.response_meta.http_body =
            json::json!({"consumer": "platform", "slot": CREDS_ENV, "outcome": "ok"}).to_string();
        fetch
    }

    #[tokio::test]
    async fn a_creds_fetch_is_written_locally_and_never_posted_so_publishing_goes_idle() {
        let _guard = BUFFER_LOCK.lock().await;
        drain_buffer().await;
        let stub = Stub::start(200).await;
        for mode in ["remote", "both"] {
            let calls = Arc::new(AtomicUsize::new(0));
            let resp = publish_with(
                &settings(mode, &stub.url, "abc"),
                request(&[creds_fetch(1)]),
                Pending::All,
                local_writer(&calls, true),
            )
            .await
            .unwrap();
            wait_for_remote_posts().await;
            assert_eq!(resp.status_code, 200, "{mode}");
            assert_eq!(calls.load(Ordering::SeqCst), 1, "{mode}: kept locally");
        }
        assert_eq!(stub.hit_count(), 0, "a fetch alone never triggers a POST");

        let mut other_fetch = creds_fetch(2);
        other_fetch.response_meta.http_body = json::json!({"slot": "headers.X"}).to_string();
        let batch = [row(1), creds_fetch(3), other_fetch.clone()];
        let calls = Arc::new(AtomicUsize::new(0));
        publish_with(
            &settings("remote", &stub.url, "abc"),
            request(&batch),
            Pending::All,
            local_writer(&calls, true),
        )
        .await
        .unwrap();
        wait_for_remote_posts().await;
        let posted: Vec<AuditMessage> =
            json::from_slice(&stub.hits.lock().unwrap()[0].body).unwrap();
        assert_eq!(posted, [row(1), other_fetch]);
        assert!(drain_buffer().await.is_empty());
    }

    #[tokio::test]
    async fn a_creds_ref_is_never_sent_as_text() {
        let stub = Stub::start(200).await;
        let sent = post_remote(
            &settings("remote", &stub.url, "{{secrets.AUDIT}}"),
            b"[]".to_vec(),
        )
        .await;
        assert!(sent.is_err());
        assert!(!format!("{sent:?}").contains("{{"), "{sent:?}");
        let hits = stub.hits.lock().unwrap();
        assert!(hits.iter().all(|h| !h.headers.contains("secrets")));
    }

    #[tokio::test]
    async fn creds_that_already_carry_basic_are_not_prefixed_again() {
        let _guard = BUFFER_LOCK.lock().await;
        let stub = Stub::start(200).await;
        let calls = Arc::new(AtomicUsize::new(0));

        publish_with(
            &settings("remote", &stub.url, "Basic xyz"),
            request(&rows(1)),
            Pending::All,
            local_writer(&calls, true),
        )
        .await
        .unwrap();
        wait_for_remote_posts().await;

        let hits = stub.hits.lock().unwrap();
        assert!(hits[0].headers.contains("authorization: basic xyz"));
        assert!(!hits[0].headers.contains("basic basic"));
    }

    #[tokio::test]
    async fn a_remote_reply_counts_its_rejected_rows_and_a_bad_url_is_an_error() {
        let reply = |failed: &[u32]| {
            let status = failed.iter().map(|failed| {
                let mut stream = ingestion_common::StreamStatus::new("audit");
                stream.status.failed = *failed;
                stream
            });
            json::to_string(&ingestion_common::IngestionResponse::new(
                200,
                status.collect(),
            ))
            .unwrap()
        };
        for (name, body, want) in [
            ("all rows landed", reply(&[0]), 0),
            ("some rows rejected", reply(&[2, 3]), 5),
            ("not an ingest reply", "ok".to_string(), 0),
            ("empty body", String::new(), 0),
        ] {
            assert_eq!(rejected_rows(&body), want, "{name}");
        }

        let posted = post_remote(&settings("remote", "not a url", "abc"), Vec::new()).await;
        assert!(posted.is_err());
    }

    #[test]
    fn a_direct_write_is_delivered_only_when_storage_took_the_rows() {
        let written = |failed: u32, write_failed: bool| {
            let mut stream = ingestion_common::StreamStatus::new("audit");
            stream.status.failed = failed;
            let mut resp = ingestion_common::IngestionResponse::new(200, vec![stream]);
            resp.write_failed = write_failed;
            direct_write_reply(resp).map(|reply| reply.status_code)
        };
        assert_eq!(written(0, false).ok(), Some(200));
        assert_eq!(
            written(2, false).ok(),
            Some(207),
            "dropped rows are not resent"
        );
        assert!(
            written(0, true).is_err(),
            "a failed storage write is retried"
        );
    }

    #[tokio::test]
    async fn remote_mode_requeues_rows_when_the_remote_rejects_them() {
        let _guard = BUFFER_LOCK.lock().await;
        drain_buffer().await;
        let stub = Stub::start(500).await;
        let calls = Arc::new(AtomicUsize::new(0));
        let batch = rows(3);

        let resp = publish_with(
            &settings("remote", &stub.url, "abc"),
            request(&batch),
            Pending::All,
            local_writer(&calls, true),
        )
        .await;
        wait_for_remote_posts().await;

        assert!(resp.is_ok());
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        assert_eq!(drain_tagged().await, tagged(Pending::Remote, &batch));
    }

    #[tokio::test]
    async fn remote_mode_requeues_rows_when_the_remote_is_unreachable() {
        let _guard = BUFFER_LOCK.lock().await;
        drain_buffer().await;
        let batch = rows(2);

        let resp = publish_with(
            &settings("remote", &refused_url().await, "abc"),
            request(&batch),
            Pending::All,
            local_writer(&Arc::new(AtomicUsize::new(0)), true),
        )
        .await;
        wait_for_remote_posts().await;

        assert!(resp.is_ok());
        assert_eq!(drain_tagged().await, tagged(Pending::Remote, &batch));
    }

    #[tokio::test]
    async fn a_failed_remote_batch_is_requeued_once_through_the_auditor() {
        let _guard = BUFFER_LOCK.lock().await;
        drain_buffer().await;
        let stub = Stub::start(500).await;
        let batch_size = get_o2_config().common.audit_batch_size;
        for i in 0..batch_size as i64 - 1 {
            auditor::enqueue(row(i)).await;
        }
        let s = settings("remote", &stub.url, "abc");
        let writer = local_writer(&Arc::new(AtomicUsize::new(0)), true);

        auditor::enqueue(row(-1)).await;
        publish_buffer(&s, writer).await;

        assert_eq!(stub.hit_count(), 1);
        let requeued = drain_tagged().await;
        assert_eq!(requeued.len(), batch_size);
        assert!(
            requeued
                .iter()
                .all(|(pending, _)| *pending == Pending::Remote)
        );
    }

    #[tokio::test]
    async fn a_failed_destination_is_retried_alone_and_the_retry_reaches_only_it() {
        let _guard = BUFFER_LOCK.lock().await;
        drain_buffer().await;
        let mut change = row(2);
        change.v2.action = Some(ChangeAction::Update);
        let batch = vec![row(1), change.clone()];
        let (down, up) = (Stub::start(500).await, Stub::start(200).await);
        // (mode, remote up, local up, what each destination still needs)
        let cases = [
            ("both", false, true, vec![(Pending::Remote, batch.clone())]),
            ("both", true, false, vec![(Pending::Local, batch.clone())]),
            (
                "both",
                false,
                false,
                vec![
                    (Pending::Remote, batch.clone()),
                    (Pending::Local, batch.clone()),
                ],
            ),
            (
                "remote",
                false,
                true,
                vec![(Pending::Remote, batch.clone())],
            ),
            (
                "remote",
                true,
                false,
                vec![(Pending::Local, vec![change.clone()])],
            ),
        ];
        for (mode, remote_up, local_up, needed) in cases {
            let url = if remote_up { &up.url } else { &down.url };
            let calls = Arc::new(AtomicUsize::new(0));
            let s = settings(mode, url, "abc");
            let resp = publish_with(
                &s,
                request(&batch),
                Pending::All,
                local_writer(&calls, local_up),
            );
            assert!(resp.await.is_ok(), "{mode}");
            wait_for_remote_posts().await;
            let mut requeued = drain_tagged().await;
            requeued.sort_by_key(|(pending, _)| *pending == Pending::Local);
            let want: Vec<_> = needed
                .iter()
                .flat_map(|(p, rows)| tagged(*p, rows))
                .collect();
            assert_eq!(
                requeued, want,
                "{mode} remote up {remote_up} local up {local_up}"
            );

            for (pending, rows) in &needed {
                let (posts, writes) = (up.hit_count(), Arc::new(AtomicUsize::new(0)));
                let s = settings(mode, &up.url, "abc");
                let resp = publish_with(&s, request(rows), *pending, local_writer(&writes, true));
                assert!(resp.await.is_ok());
                wait_for_remote_posts().await;
                let reached = (up.hit_count() - posts, writes.load(Ordering::SeqCst));
                let want = (
                    usize::from(*pending == Pending::Remote),
                    usize::from(*pending == Pending::Local),
                );
                assert_eq!(reached, want, "{mode}: a {pending:?} retry");
            }
            assert!(
                drain_buffer().await.is_empty(),
                "{mode}: the retries went through"
            );
        }
    }

    #[tokio::test]
    async fn both_mode_requeues_a_local_failure() {
        let _guard = BUFFER_LOCK.lock().await;
        drain_buffer().await;
        let stub = Stub::start(200).await;
        let batch_size = get_o2_config().common.audit_batch_size;
        for i in 0..batch_size as i64 - 1 {
            auditor::enqueue(row(i)).await;
        }
        let s = settings("both", &stub.url, "abc");
        let writer = local_writer(&Arc::new(AtomicUsize::new(0)), false);

        auditor::enqueue(row(-1)).await;
        publish_buffer(&s, writer).await;

        assert_eq!(stub.hit_count(), 1);
        let requeued = drain_tagged().await;
        assert_eq!(requeued.len(), batch_size);
        assert!(
            requeued
                .iter()
                .all(|(pending, _)| *pending == Pending::Local)
        );
    }

    #[tokio::test]
    async fn an_unknown_mode_posts_writes_locally_and_retries_both_failures() {
        let _guard = BUFFER_LOCK.lock().await;
        drain_buffer().await;
        let stub = Stub::start(500).await;
        let calls = Arc::new(AtomicUsize::new(0));
        let batch = rows(2);

        let resp = publish_with(
            &settings("foo", &stub.url, "abc"),
            request(&batch),
            Pending::All,
            local_writer(&calls, false),
        )
        .await;
        wait_for_remote_posts().await;

        assert!(resp.is_ok());
        assert_eq!(stub.hit_count(), 1);
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        let requeued = drain_buffer().await;
        assert_eq!(requeued.len(), batch.len() * 2);
    }

    #[tokio::test]
    async fn remote_mode_without_url_or_creds_writes_nothing() {
        let _guard = BUFFER_LOCK.lock().await;
        drain_buffer().await;
        let stub = Stub::start(200).await;
        for s in [
            settings("remote", "", "abc"),
            settings("remote", &stub.url, ""),
        ] {
            let calls = Arc::new(AtomicUsize::new(0));

            let resp = publish_with(
                &s,
                request(&rows(1)),
                Pending::All,
                local_writer(&calls, true),
            )
            .await;
            wait_for_remote_posts().await;

            assert!(resp.is_ok());
            assert_eq!(calls.load(Ordering::SeqCst), 0);
        }
        assert_eq!(stub.hit_count(), 0);
        assert!(drain_buffer().await.is_empty());
    }

    #[tokio::test]
    async fn remote_mode_writes_change_rows_locally_without_their_client() {
        let _guard = BUFFER_LOCK.lock().await;
        drain_buffer().await;
        let stub = Stub::start(200).await;
        let mut change = row(2);
        change.v2.action = Some(ChangeAction::Delete);
        change.login_ip = Some("198.51.100.7".to_string());
        change.user_agent = Some("AuditTest/1.0".to_string());
        change.response_meta.http_body = r#"{"name":"a1"}"#.to_string();
        change.response_meta.http_query_params = "folder=f1".to_string();
        let mut internal = row(3);
        internal.protocol = Protocol::Internal;
        internal.v2.action = Some(ChangeAction::Update);
        let batch = vec![row(1), change.clone(), internal.clone()];
        let local_rows = vec![
            AuditMessage {
                login_ip: None,
                user_agent: None,
                ..change.clone()
            },
            internal,
        ];
        let reply = |status_code| {
            std::future::ready(Ok(IngestionResponse {
                status_code,
                message: "ingest".to_string(),
            }))
        };
        for (status, requeued) in [(200, vec![]), (207, vec![]), (500, local_rows.clone())] {
            let written = Arc::new(Mutex::new(vec![]));
            let sink = written.clone();
            let writer = move |req: IngestionRequest| {
                let rows: Vec<AuditMessage> = json::from_slice(&req.data.unwrap().data).unwrap();
                sink.lock().unwrap().extend(rows);
                reply(status)
            };

            let remote = settings("remote", &stub.url, "abc");
            let resp = publish_with(&remote, request(&batch), Pending::All, writer);
            assert!(resp.await.is_ok());
            wait_for_remote_posts().await;

            assert_eq!(*written.lock().unwrap(), local_rows, "{status}");
            assert_eq!(
                drain_tagged().await,
                tagged(Pending::Local, &requeued),
                "{status}"
            );
        }
        assert_eq!(stub.hit_count(), 3, "the remote gets every row");
        assert!(
            stub.hits
                .lock()
                .unwrap()
                .iter()
                .all(|hit| String::from_utf8_lossy(&hit.body).contains("folder=f1")),
            "the remote gets the request whole"
        );
        let local = settings("local", "", "");
        let refused = publish_with(&local, request(&batch), Pending::All, |_| reply(500)).await;
        assert!(refused.is_err(), "a 500 reply is a failed publish");
    }

    #[test]
    fn geo_info_is_looked_up_once_per_distinct_ip_and_added_only_where_known() {
        let mut rows = vec![
            json::json!({"login_ip": "198.51.100.7"}),
            json::json!({"login_ip": "198.51.100.7"}),
            json::json!({"login_ip": "10.0.0.1"}),
            json::json!({"user_email": "no-ip@example.com"}),
            json::json!({"login_ip": "not-an-ip"}),
        ];
        let mut lookups = vec![];

        stamp_geo_info(&mut rows, |ip| {
            lookups.push(ip);
            (ip.to_string() == "198.51.100.7").then(|| json::json!({"country": "Australia"}))
        });

        assert_eq!(lookups.len(), 2, "{lookups:?}");
        assert_eq!(rows[0]["geo_info"]["country"], "Australia");
        assert_eq!(rows[1]["geo_info"], rows[0]["geo_info"]);
        for row in &rows[2..] {
            assert!(row.get("geo_info").is_none(), "{row}");
        }
    }

    #[tokio::test]
    async fn a_hanging_remote_does_not_hold_up_the_caller_and_its_batch_is_requeued() {
        let _guard = BUFFER_LOCK.lock().await;
        drain_buffer().await;
        let batch = rows(1);
        let started = std::time::Instant::now();

        let s = settings("remote", &hanging_url().await, "abc");

        let resp = publish_with(
            &s,
            request(&batch),
            Pending::All,
            local_writer(&Arc::new(AtomicUsize::new(0)), true),
        )
        .await;
        assert!(resp.is_ok());
        assert!(
            started.elapsed() < s.timeout,
            "the caller waited for the POST"
        );
        wait_for_remote_posts().await;

        assert!(started.elapsed() < Duration::from_secs(5));
        assert_eq!(drain_tagged().await, tagged(Pending::Remote, &batch));
    }
}
