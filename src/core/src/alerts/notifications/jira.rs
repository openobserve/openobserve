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

//! Jira destination: one open issue per alert or incident, found by label, then commented on.

use std::{
    sync::{
        Arc, LazyLock,
        atomic::{AtomicI64, Ordering},
    },
    time::{Duration, Instant},
};

use anyhow::{Result, anyhow, bail};
use async_trait::async_trait;
use bytes::Bytes;
pub use config::meta::destinations::JIRA_DESTINATION_TYPE as DESTINATION_TYPE;
use config::{
    meta::{
        alerts::alert::Alert,
        destinations::{Destination, DestinationType, Endpoint, Module},
    },
    utils::{
        base64,
        json::{Map, Value, json},
        ssrf_guard::{
            SsrfGuard, admitted_only_by_allowlist, build_safe_client,
            build_safe_destination_client, find_ssrf_refusal,
        },
    },
};
use dashmap::DashMap;
use db::alerts::destinations::DestinationError;
use infra::{
    db::get_orm_client_rw,
    table::{
        alert_incidents::{self, ArchivedIncident, CaseChanged},
        entity::incident_action_items::Model as ActionItemRow,
        incident_action_items,
    },
};
use reqwest::{Method, StatusCode};
use sea_orm::{DatabaseTransaction, TransactionTrait};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::{NotificationContext, STATUS_RESOLVED};

pub const UNSUPPORTED_SENDER: &str =
    "Jira destinations only accept alert, composite alert, incident and anomaly notifications.";

const REJECTED_TOKEN: &str =
    "Jira rejected the token. Make sure that the email and token belong to the same account.";

const TIMEOUT: Duration = Duration::from_secs(30);

/// Marks every issue OpenObserve made.
const LABEL: &str = "openobserve";

const SUMMARY_MAX_CHARS: usize = 255;

/// Below Data Center's 32,767-character field limit, with room for Jira's own markup.
const DESCRIPTION_MAX_CHARS: usize = 30_000;

const MAX_ROWS: usize = 10;

/// Comments follow the alert's notifications, so a shorter silence floods the issue's watchers.
const MIN_SILENCE_MINUTES: i64 = 10;

const REFUSED_ALERTS_SHOWN: usize = 5;

const PROJECTS_PAGE: usize = 50;
const PROJECTS_MAX: usize = 1000;

const CREATEMETA_PAGE: usize = 200;
/// Stops a server that never reports its last page.
const CREATEMETA_MAX_PAGES: usize = 20;

/// Jira's search usually catches a new issue within minutes, so 30 bridges even a slow reindex.
pub(crate) const CREATED_TTL: Duration = Duration::from_secs(30 * 60);

/// This node's slots; the cluster lock and the remembered key in `Cluster` stop twins across nodes.
static NODE: LazyLock<Node> = LazyLock::new(Node::default);

const SWEEP_EVERY_SECS: i64 = 60;

const CREATE_LOCK_PREFIX: &str = "/jira/create/";
const CREATED_KEY_PREFIX: &str = "/jira/created/";

/// Filled by OpenObserve or by its own form controls, so setup never asks for them.
const SETUP_SKIPPED_FIELDS: [&str; 7] = [
    "project",
    "issuetype",
    "summary",
    "description",
    "labels",
    "priority",
    "reporter",
];

const TEST_SUMMARY: &str = "[Test] OpenObserve connection test";

/// Body of `POST /{org_id}/alerts/destinations/jira/setup`. No `Debug`: it carries the token.
#[derive(Deserialize, utoipa::ToSchema)]
pub struct SetupRequest {
    pub url: String,
    /// `cloud` or `data_center`.
    pub deployment: String,
    #[serde(default)]
    pub email: String,
    pub token: String,
    /// A saved destination in this org whose token is used when `token` is empty.
    pub destination: Option<String>,
    /// `connect`, `issue_types`, `fields` or `test_issue`.
    pub action: String,
    #[serde(default)]
    pub project_key: String,
    #[serde(default)]
    pub issue_type_id: String,
    #[serde(default)]
    pub priority_id: String,
    #[serde(default)]
    #[schema(value_type = Object)]
    pub fields: Map<String, Value>,
}

/// One Jira site, reached through the SSRF policy its caller needs.
struct Jira {
    http: reqwest::Client,
    base: String,
    headers: Vec<(String, String)>,
    strict: bool,
}

impl Jira {
    fn new(
        url: &str,
        headers: Vec<(String, String)>,
        skip_tls_verify: bool,
        strict: bool,
    ) -> Result<Self> {
        let builder = reqwest::Client::builder()
            .timeout(TIMEOUT)
            .danger_accept_invalid_certs(skip_tls_verify);
        let http = if strict {
            build_safe_client(builder)?
        } else {
            build_safe_destination_client(builder)?
        };
        Ok(Self {
            http,
            base: url.trim().trim_end_matches('/').to_string(),
            headers,
            strict,
        })
    }

    async fn call(&self, method: Method, path: &str, body: Option<Value>) -> Result<Value> {
        let url = format!("{}{path}", self.base);
        if self.strict {
            SsrfGuard::validate_url_with_config_async(&url).await
        } else {
            SsrfGuard::validate_destination_url_with_config_async(&url).await
        }
        .map_err(|e| anyhow!(e))?;

        let mut req = self.http.request(method, &url);
        for (key, value) in &self.headers {
            if !key.is_empty() && !value.is_empty() {
                req = req.header(key, value);
            }
        }
        if let Some(body) = body {
            req = req.json(&body);
        }
        let resp = req.send().await.map_err(|e| self.unreachable(&e))?;
        let status = resp.status();
        let hide_body = admitted_only_by_allowlist(&resp);
        let text = resp.text().await.map_err(|e| self.unreachable(&e))?;
        if !status.is_success() {
            return Err(JiraRejected {
                status: status.as_u16(),
                message: status_error(status, if hide_body { "" } else { &text }),
            }
            .into());
        }
        if text.trim().is_empty() {
            return Ok(Value::Null);
        }
        serde_json::from_str(&text)
            .map_err(|_| anyhow!("{} did not answer like a Jira server.", self.base))
    }

    fn unreachable(&self, e: &reqwest::Error) -> anyhow::Error {
        if let Some(refusal) = find_ssrf_refusal(e) {
            return anyhow!(refusal.to_string());
        }
        let reason = if e.is_timeout() {
            format!("no answer within {} seconds", TIMEOUT.as_secs())
        } else {
            // The innermost cause names the problem; the outer ones repeat the URL.
            let mut cause: &dyn std::error::Error = e;
            while let Some(next) = cause.source() {
                cause = next;
            }
            cause.to_string()
        };
        anyhow!("Connection to {} failed: {reason}", self.base)
    }
}

/// A Jira answer that was not a success; the status tells a permanent refusal from a retry.
#[derive(Debug, thiserror::Error)]
#[error("{message}")]
pub struct JiraRejected {
    pub status: u16,
    pub message: String,
}

/// The key and creation time of the issue this node last saw made for one (site, project, label).
type CreatedSlot = Arc<tokio::sync::Mutex<Option<(String, Instant)>>>;

/// One node's find-or-create slots: one send per slot at a time, so a lagging search adds no twin.
#[derive(Default)]
struct Node {
    slots: DashMap<(String, String, String), CreatedSlot>,
    /// Unix second after which the next send sweeps idle slots out of `slots`.
    next_sweep: AtomicI64,
}

impl Node {
    fn slot(&self, base: &str, project_key: &str, label: &str) -> CreatedSlot {
        let key = (base.to_string(), project_key.to_string(), label.to_string());
        Arc::clone(&self.slots.entry(key).or_default())
    }

    fn sweep(&self) {
        self.slots.retain(|_, slot| {
            Arc::strong_count(slot) > 1
                || slot.try_lock().is_ok_and(|held| {
                    held.as_ref()
                        .is_some_and(|(_, at)| at.elapsed() < CREATED_TTL)
                })
        });
    }
}

/// Seen by every node; a trait so tests can run two nodes against one in-memory stand-in.
#[async_trait]
trait Shared: Sync {
    type Lock: Send + Sync;

    /// `wait_secs` 0 is the backend's default wait.
    async fn lock(&self, key: &str, wait_secs: u64) -> Result<Self::Lock>;
    /// True once another holder may have the lock, so a create would race it.
    fn lost(&self, lock: &Self::Lock) -> bool;
    async fn unlock(&self, lock: Self::Lock);
    async fn get(&self, key: &str) -> Result<Option<Bytes>>;
    async fn put(&self, key: &str, value: Bytes) -> Result<()>;
    async fn delete(&self, key: &str) -> Result<()>;
    async fn list(&self, prefix: &str) -> Result<Vec<(String, Bytes)>>;
}

/// The NATS lock and the meta key-value store; no meta-store transaction spans a Jira call.
struct Cluster;

#[async_trait]
impl Shared for Cluster {
    /// `None` in local mode, where the node's own slot already serializes every send.
    type Lock = Option<infra::dist_lock::Locker>;

    async fn lock(&self, key: &str, wait_secs: u64) -> Result<Self::Lock> {
        infra::dist_lock::lock(key, wait_secs)
            .await
            .map_err(|e| anyhow!("Jira create lock {key} could not be taken: {e}"))
    }

    fn lost(&self, lock: &Self::Lock) -> bool {
        lock.as_ref().is_some_and(|held| *held.lost().borrow())
    }

    async fn unlock(&self, lock: Self::Lock) {
        if let Err(e) = infra::dist_lock::unlock(&lock).await {
            log::warn!("[JIRA] releasing the create lock failed: {e}");
        }
    }

    /// Reads on the write connection: a read replica can lag the record another node just wrote.
    async fn get(&self, key: &str) -> Result<Option<Bytes>> {
        let read = Arc::new(std::sync::Mutex::new(None));
        let seen = Arc::clone(&read);
        let db = infra::db::get_db().await;
        db.get_for_update(
            key,
            infra::db::NO_NEED_WATCH,
            None,
            Box::new(move |current| {
                *seen.lock().unwrap_or_else(|e| e.into_inner()) = current;
                Ok(None)
            }),
        )
        .await?;
        Ok(read.lock().unwrap_or_else(|e| e.into_inner()).take())
    }

    async fn put(&self, key: &str, value: Bytes) -> Result<()> {
        let db = infra::db::get_db().await;
        Ok(db.put(key, value, infra::db::NO_NEED_WATCH, None).await?)
    }

    async fn delete(&self, key: &str) -> Result<()> {
        let db = infra::db::get_db().await;
        Ok(db
            .delete_if_exists(key, false, infra::db::NO_NEED_WATCH)
            .await?)
    }

    async fn list(&self, prefix: &str) -> Result<Vec<(String, Bytes)>> {
        let records = infra::db::get_db().await.list(prefix).await?;
        Ok(records.into_iter().collect())
    }
}

/// `created_at` is in microseconds, the unit `_timestamp` uses.
#[derive(Serialize, Deserialize)]
struct RememberedIssue {
    key: String,
    created_at: i64,
}

impl RememberedIssue {
    /// Another node's clock may run ahead, so a record from the near future counts as brand new.
    fn age(&self) -> Duration {
        let micros = config::utils::time::now_micros() - self.created_at;
        Duration::from_micros(u64::try_from(micros).unwrap_or(0))
    }

    fn expired(&self) -> bool {
        self.age() >= CREATED_TTL
    }
}

struct SharedKeys {
    lock: String,
    created: String,
}

impl SharedKeys {
    fn new(base: &str, project_key: &str, label: &str) -> Self {
        let id = format!(
            "{:x}",
            Sha256::digest(json!([base, project_key, label]).to_string())
        );
        Self {
            lock: format!("{CREATE_LOCK_PREFIX}{id}"),
            created: format!("{CREATED_KEY_PREFIX}{id}"),
        }
    }
}

enum Found {
    /// An open issue to comment on, with its creation time when another node's record named it.
    Open(String, Option<Instant>),
    Created(String),
    Nothing(String),
}

enum IssueIntent<'a> {
    Notification(&'a NotificationContext),
    Tracker {
        summary: &'a str,
        description: &'a str,
        fence: Option<TrackerCreateFence<'a>>,
    },
    #[cfg(feature = "enterprise")]
    TrackerSearch,
}

impl IssueIntent<'_> {
    fn query(&self, project: &str, label: &str) -> String {
        match self {
            Self::Notification(_) => jql(project, label),
            Self::Tracker { .. } => tracker_jql(project, label),
            #[cfg(feature = "enterprise")]
            Self::TrackerSearch => tracker_jql(project, label),
        }
    }

    fn issue_text(&self) -> Option<(String, String)> {
        match self {
            Self::Notification(ctx) if ctx.alert_status != STATUS_RESOLVED => {
                Some((summary(ctx), description(ctx)))
            }
            Self::Tracker {
                summary,
                description,
                ..
            } => Some((
                cut(summary, SUMMARY_MAX_CHARS),
                cut(&plain(description), DESCRIPTION_MAX_CHARS),
            )),
            Self::Notification(_) => None,
            #[cfg(feature = "enterprise")]
            Self::TrackerSearch => None,
        }
    }
}

pub struct TrackerCreateFence<'a> {
    pub claimed: &'a ActionItemRow,
    pub security_case: bool,
}

impl TrackerCreateFence<'_> {
    pub(crate) async fn lock_for_create(&self) -> Result<DatabaseTransaction> {
        infra::race_point!("s37.tracker_before_create_fence");
        let claimed = self.claimed;
        let txn = get_orm_client_rw().await.begin().await?;
        let incident =
            alert_incidents::get_locked(&txn, &claimed.org_id, &claimed.incident_id).await?;
        let incident = incident.ok_or(CaseChanged)?;
        if incident.security_case != self.security_case {
            return Err(CaseChanged.into());
        }
        if incident.archived_at.is_some() {
            return Err(ArchivedIncident.into());
        }
        let current =
            incident_action_items::get_tracker_locked_in(&txn, &claimed.org_id, &claimed.id)
                .await?;
        if current.is_none_or(|row| {
            row.tracker_state != claimed.tracker_state || row.tracker_url != claimed.tracker_url
        }) {
            bail!("The tracker claim changed before the Jira create");
        }
        Ok(txn)
    }
}

/// A destination setting Jira can never accept; a 400 so the caller does not retry it.
fn misconfigured(message: String) -> anyhow::Error {
    JiraRejected {
        status: 400,
        message,
    }
    .into()
}

pub fn is_jira(endpoint: &Endpoint) -> bool {
    endpoint.is_jira()
}

/// Comment on the open issue for this alert, incident or anomaly, or create one; never on recovery.
pub async fn send(endpoint: &Endpoint, ctx: &NotificationContext) -> Result<String> {
    send_on(&NODE, &Cluster, endpoint, ctx).await
}

pub async fn create_or_find_issue(
    endpoint: &Endpoint,
    label: &str,
    summary: &str,
    description: &str,
    fence: TrackerCreateFence<'_>,
) -> Result<(String, String)> {
    tracker_on(
        &NODE,
        &Cluster,
        endpoint,
        label,
        IssueIntent::Tracker {
            summary,
            description,
            fence: Some(fence),
        },
    )
    .await?
    .ok_or_else(|| anyhow!("Jira did not return an issue key"))
}

#[cfg(feature = "enterprise")]
pub(crate) async fn find_issue(
    endpoint: &Endpoint,
    label: &str,
) -> Result<Option<(String, String)>> {
    tracker_on(&NODE, &Cluster, endpoint, label, IssueIntent::TrackerSearch).await
}

/// The cluster lock spans the remembered-key read, the search, the create and the key write.
async fn send_on<S: Shared>(
    node: &Node,
    shared: &S,
    endpoint: &Endpoint,
    ctx: &NotificationContext,
) -> Result<String> {
    let project_key = metadata(endpoint, "jira_project_key");
    if project_key.is_empty() {
        return Err(misconfigured("Jira destination has no project key".into()));
    }
    let Some(label) = issue_label(ctx) else {
        bail!("Jira destination has no alert, incident or anomaly id to find its issue by");
    };
    let jira = destination_client(endpoint)?;

    sweep_if_due(node, shared).await;
    let slot = node.slot(&jira.base, project_key, &label);
    let mut created = slot.lock().await;
    let remembered = created
        .as_ref()
        .filter(|(_, at)| at.elapsed() < CREATED_TTL)
        .map(|(key, _)| key.clone());
    let mut done = None;
    if let Some(key) = remembered {
        if issue_open(&jira, &key).await? {
            drop(created);
            return comment_on(&jira, &key, ctx).await;
        }
        done = Some(key);
    }
    *created = None;

    let keys = SharedKeys::new(&jira.base, project_key, &label);
    let lock = shared.lock(&keys.lock, 0).await?;
    let found = match remembered_by_cluster(shared, &jira, &keys.created, done.as_deref()).await {
        Ok(Some((key, at))) => Ok(Found::Open(key, Some(at))),
        Ok(None) => {
            find_or_create(
                shared,
                &lock,
                &keys,
                &jira,
                endpoint,
                &label,
                IssueIntent::Notification(ctx),
            )
            .await
        }
        Err(e) => Err(e),
    };
    shared.unlock(lock).await;
    match found? {
        Found::Open(key, at) => {
            if let Some(at) = at {
                *created = Some((key.clone(), at));
            }
            drop(created);
            comment_on(&jira, &key, ctx).await
        }
        Found::Created(key) => {
            if !key.is_empty() {
                *created = Some((key.clone(), Instant::now()));
            }
            Ok(format!("created {key}"))
        }
        Found::Nothing(message) => Ok(message),
    }
}

async fn tracker_on<S: Shared>(
    node: &Node,
    shared: &S,
    endpoint: &Endpoint,
    label: &str,
    intent: IssueIntent<'_>,
) -> Result<Option<(String, String)>> {
    let project = metadata(endpoint, "jira_project_key");
    if project.is_empty() {
        return Err(misconfigured("Jira destination has no project key".into()));
    }
    let jira = destination_client(endpoint)
        .map_err(|error| misconfigured(format!("Invalid Jira destination client: {error}")))?;
    sweep_if_due(node, shared).await;
    let slot = node.slot(&jira.base, project, label);
    let _held = slot.lock().await;
    let keys = SharedKeys::new(&jira.base, project, label);
    let lock = shared.lock(&keys.lock, 0).await?;
    let found = find_or_create(shared, &lock, &keys, &jira, endpoint, label, intent).await;
    shared.unlock(lock).await;
    match found? {
        Found::Open(key, _) | Found::Created(key) if !key.is_empty() => {
            let url = format!("{}/browse/{key}", jira.base);
            Ok(Some((key, url)))
        }
        Found::Open(..) | Found::Created(_) | Found::Nothing(_) => Ok(None),
    }
}

fn destination_client(endpoint: &Endpoint) -> Result<Jira> {
    let headers = endpoint
        .headers
        .iter()
        .flatten()
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect();
    Jira::new(&endpoint.url, headers, endpoint.skip_tls_verify, false)
}

async fn sweep_if_due<S: Shared>(node: &Node, shared: &S) {
    if sweep_due(&node.next_sweep, chrono::Utc::now().timestamp()) {
        node.sweep();
        sweep_records(shared).await;
    }
}

fn metadata<'a>(endpoint: &'a Endpoint, key: &str) -> &'a str {
    endpoint.metadata.get(key).map_or("", String::as_str)
}

/// A record younger than `CREATED_TTL` naming an open issue; a record Jira calls done is deleted.
async fn remembered_by_cluster<S: Shared>(
    shared: &S,
    jira: &Jira,
    key: &str,
    done: Option<&str>,
) -> Result<Option<(String, Instant)>> {
    let Some(raw) = shared
        .get(key)
        .await
        .map_err(|e| anyhow!("Jira created-issue record {key} could not be read: {e}"))?
    else {
        return Ok(None);
    };
    let issue = serde_json::from_slice::<RememberedIssue>(&raw)
        .ok()
        .filter(|issue| !issue.expired() && done != Some(issue.key.as_str()));
    if let Some(issue) = issue {
        let open = issue_open(jira, &issue.key).await?;
        if open {
            let at = Instant::now()
                .checked_sub(issue.age())
                .unwrap_or_else(Instant::now);
            return Ok(Some((issue.key, at)));
        }
    }
    if let Err(e) = shared.delete(key).await {
        log::warn!("[JIRA] deleting the stale record {key} failed: {e}");
    }
    Ok(None)
}

/// Search, then create; a lost lock creates nothing, as another node may be creating.
async fn find_or_create<S: Shared>(
    shared: &S,
    lock: &S::Lock,
    keys: &SharedKeys,
    jira: &Jira,
    endpoint: &Endpoint,
    label: &str,
    intent: IssueIntent<'_>,
) -> Result<Found> {
    let meta = |key: &str| metadata(endpoint, key);
    let project_key = meta("jira_project_key");
    let search = if meta("jira_deployment") == "data_center" {
        "/rest/api/2/search"
    } else {
        "/rest/api/2/search/jql"
    };
    let query =
        json!({"jql": intent.query(project_key, label), "fields": ["key"], "maxResults": 1});
    let found = jira.call(Method::POST, search, Some(query)).await?;
    let open = &found["issues"][0];
    if let Some(key) = open["key"].as_str().or_else(|| open["id"].as_str()) {
        return Ok(Found::Open(key.to_string(), None));
    }
    if !matches!(&intent, IssueIntent::Notification(_))
        && let Some(key) = remembered_tracker_key(shared, &keys.created).await?
    {
        return Ok(Found::Open(key, None));
    }
    let Some((summary, description)) = intent.issue_text() else {
        return Ok(Found::Nothing(format!(
            "no open Jira issue with label {label}"
        )));
    };

    let extra = match meta("jira_fields") {
        "" => Map::new(),
        raw => serde_json::from_str(raw)
            .map_err(|e| misconfigured(format!("Jira destination has invalid jira_fields: {e}")))?,
    };
    let mut fields = issue_fields(
        extra,
        project_key,
        meta("jira_issue_type_id"),
        meta("jira_priority_id"),
    );
    fields.insert("summary".into(), json!(summary));
    fields.insert("description".into(), json!(description));
    fields.insert("labels".into(), json!([LABEL, label]));
    // Reclassification takes the same incident lock as the issue POST.
    let tracker_lock = match &intent {
        IssueIntent::Tracker {
            fence: Some(fence), ..
        } => Some(fence.lock_for_create().await?),
        _ => None,
    };
    if shared.lost(lock) {
        bail!(
            "Jira create lock {} was lost before the issue was created; nothing was created",
            keys.lock
        );
    }
    let issue = jira
        .call(
            Method::POST,
            "/rest/api/2/issue",
            Some(json!({ "fields": fields })),
        )
        .await;
    drop(tracker_lock);
    let issue = match issue {
        Ok(issue) => issue,
        Err(refused) => return Err(name_rejected_token(jira, refused).await),
    };
    let key = issue["key"].as_str().unwrap_or_default().to_string();
    if !key.is_empty() {
        let record = RememberedIssue {
            key: key.clone(),
            created_at: config::utils::time::now_micros(),
        };
        let stored = match serde_json::to_vec(&record) {
            Ok(value) => shared.put(&keys.created, value.into()).await,
            Err(e) => Err(e.into()),
        };
        if let Err(e) = stored {
            log::error!(
                "[JIRA] created {key} but could not record it under {}, so another node may create a twin: {e}",
                keys.created
            );
        }
    }
    Ok(Found::Created(key))
}

async fn remembered_tracker_key<S: Shared>(shared: &S, key: &str) -> Result<Option<String>> {
    let Some(raw) = shared
        .get(key)
        .await
        .map_err(|e| anyhow!("Jira created-issue record {key} could not be read: {e}"))?
    else {
        return Ok(None);
    };
    let issue: RememberedIssue = serde_json::from_slice(&raw)?;
    Ok((!issue.expired()).then_some(issue.key))
}

/// Drops records past `CREATED_TTL` that no later send for their issue would ever delete.
async fn sweep_records<S: Shared>(shared: &S) {
    let records = match shared.list(CREATED_KEY_PREFIX).await {
        Ok(records) => records,
        Err(e) => {
            log::warn!("[JIRA] listing {CREATED_KEY_PREFIX} records failed: {e}");
            return;
        }
    };
    let expired = |raw: &[u8]| {
        serde_json::from_slice::<RememberedIssue>(raw).map_or(true, |issue| issue.expired())
    };
    for (key, raw) in records {
        let Some(id) = key.strip_prefix(CREATED_KEY_PREFIX) else {
            continue;
        };
        if !expired(&raw) {
            continue;
        }
        // A send holding the lock may be writing a fresh record under this key; skip it.
        let Ok(lock) = shared.lock(&format!("{CREATE_LOCK_PREFIX}{id}"), 1).await else {
            continue;
        };
        if let Ok(Some(raw)) = shared.get(&key).await
            && expired(&raw)
            && let Err(e) = shared.delete(&key).await
        {
            log::warn!("[JIRA] deleting the expired record {key} failed: {e}");
        }
        shared.unlock(lock).await;
    }
}

/// True for the one caller that moves `next` past `now`, so concurrent sends sweep once.
fn sweep_due(next: &AtomicI64, now: i64) -> bool {
    let due = next.load(Ordering::Relaxed);
    now >= due
        && next
            .compare_exchange(
                due,
                now + SWEEP_EVERY_SECS,
                Ordering::Relaxed,
                Ordering::Relaxed,
            )
            .is_ok()
}

/// `Ok(false)` only when Jira answers that the issue is done or gone; a failed call is an error.
async fn issue_open(jira: &Jira, key: &str) -> Result<bool> {
    let path = format!("/rest/api/2/issue/{key}?fields=status");
    match jira.call(Method::GET, &path, None).await {
        Ok(issue) => Ok(issue["fields"]["status"]["statusCategory"]["key"] != "done"),
        Err(error) => match error.downcast::<JiraRejected>() {
            Ok(rejected) if rejected.status == 404 => Ok(false),
            Ok(rejected) => Err(JiraRejected {
                status: rejected.status,
                message: format!("Issue {key} could not be checked: {}", rejected.message),
            }
            .into()),
            Err(error) => {
                let checked = format!("Issue {key} could not be checked: {error:#}");
                Err(error.context(checked))
            }
        },
    }
}

async fn comment_on(jira: &Jira, key: &str, ctx: &NotificationContext) -> Result<String> {
    let body = json!({"body": comment(ctx)});
    jira.call(
        Method::POST,
        &format!("/rest/api/2/issue/{key}/comment"),
        Some(body),
    )
    .await?;
    Ok(format!("commented on {key}"))
}

/// Jira Cloud treats a wrong token as anonymous, so only `/myself` can tell it from a bad project.
async fn name_rejected_token(jira: &Jira, refused: anyhow::Error) -> anyhow::Error {
    let has_status = |e: &anyhow::Error, status: u16| {
        e.downcast_ref::<JiraRejected>()
            .is_some_and(|r| r.status == status)
    };
    if !has_status(&refused, 400) {
        return refused;
    }
    match jira.call(Method::GET, "/rest/api/2/myself", None).await {
        Err(e) if has_status(&e, 401) => e,
        _ => refused,
    }
}

/// Answers the destination form's lookups with the credentials it typed, or the saved token.
pub async fn setup(org_id: &str, req: SetupRequest) -> Result<Value> {
    let cloud = match req.deployment.as_str() {
        "cloud" => true,
        "data_center" => false,
        other => bail!("Unknown Jira type '{other}'. Use cloud or data_center."),
    };
    if req.url.trim().is_empty() || (cloud && req.email.trim().is_empty()) {
        bail!("Enter the Jira URL and, for Jira Cloud, the email.");
    }
    let saved = match saved_destination_name(&req) {
        Some(name) => match crate::alerts::destinations::get(org_id, name).await {
            Ok(saved) => Some(saved),
            Err(DestinationError::NotFound) => None,
            Err(e) => return Err(e.into()),
        },
        None => None,
    };
    let authorization = setup_authorization(&req, cloud, saved.as_ref())?;
    let headers = vec![
        ("Authorization".to_string(), authorization),
        ("Content-Type".to_string(), "application/json".to_string()),
        ("Accept".to_string(), "application/json".to_string()),
    ];
    let jira = Jira::new(&req.url, headers, false, true)?;

    let action = req.action.as_str();
    if matches!(action, "issue_types" | "fields" | "test_issue") && !is_path_safe(&req.project_key)
    {
        bail!("Pick a project first.");
    }
    if matches!(action, "fields" | "test_issue") && !is_path_safe(&req.issue_type_id) {
        bail!("Pick an issue type first.");
    }
    match action {
        "connect" => connect(&jira, cloud).await,
        "issue_types" => {
            let path = format!(
                "/rest/api/2/issue/createmeta/{}/issuetypes",
                req.project_key
            );
            let issue_types: Vec<Value> = all_pages(&jira, &path, "issueTypes")
                .await?
                .iter()
                .filter(|t| t["subtask"].as_bool() != Some(true))
                .map(|t| json!({"id": t["id"], "name": t["name"]}))
                .collect();
            Ok(json!({ "issue_types": issue_types }))
        }
        "fields" => {
            let path = format!(
                "/rest/api/2/issue/createmeta/{}/issuetypes/{}",
                req.project_key, req.issue_type_id
            );
            let fields = all_pages(&jira, &path, "fields").await?;
            Ok(create_screen(&json!({ "fields": fields })))
        }
        "test_issue" => test_issue(&jira, req).await,
        other => bail!("Unknown Jira setup action '{other}'."),
    }
}

/// The saved destination to take the token from, read only when no token was typed.
pub fn saved_destination_name(req: &SetupRequest) -> Option<&str> {
    req.destination
        .as_deref()
        .filter(|name| req.token.trim().is_empty() && !name.is_empty())
}

/// The `Authorization` header for a setup call: from the typed token, else from `saved`.
fn setup_authorization(
    req: &SetupRequest,
    cloud: bool,
    saved: Option<&Destination>,
) -> Result<String> {
    let token = req.token.trim();
    if !token.is_empty() {
        return Ok(if cloud {
            let pair = format!("{}:{token}", req.email.trim());
            format!("Basic {}", base64::encode(&pair))
        } else {
            format!("Bearer {token}")
        });
    }
    if saved_destination_name(req).is_none() {
        bail!(DestinationError::JiraTokenMissing);
    }
    let endpoint = saved
        .and_then(http_endpoint)
        .filter(|saved| same_account(saved, &req.url, &req.deployment, &req.email))
        .ok_or(DestinationError::JiraTokenChanged)?;
    let (_, value) = authorization(endpoint).ok_or(DestinationError::JiraTokenMissing)?;
    Ok(value.clone())
}

/// On a Jira save without a token, keeps the saved one; refused when nothing safe to keep.
pub(crate) fn keep_saved_token(
    new: &mut Destination,
    stored: Option<&Destination>,
) -> Result<(), DestinationError> {
    let Module::Alert {
        destination_type: DestinationType::Http(endpoint),
        ..
    } = &mut new.module
    else {
        return Ok(());
    };
    if !is_jira(endpoint) || authorization(endpoint).is_some() {
        return Ok(());
    }
    let saved = stored
        .and_then(http_endpoint)
        .filter(|saved| is_jira(saved))
        .ok_or(DestinationError::JiraTokenMissing)?;
    let meta = |key: &str| endpoint.metadata.get(key).map_or("", String::as_str);
    if !same_account(
        saved,
        &endpoint.url,
        meta("jira_deployment"),
        meta("jira_email"),
    ) {
        return Err(DestinationError::JiraTokenChanged);
    }
    let (key, value) = authorization(saved).ok_or(DestinationError::JiraTokenMissing)?;
    let headers = endpoint.headers.get_or_insert_with(Default::default);
    headers.retain(|k, _| !k.eq_ignore_ascii_case("authorization"));
    headers.insert(key.clone(), value.clone());
    Ok(())
}

fn http_endpoint(destination: &Destination) -> Option<&Endpoint> {
    match &destination.module {
        Module::Alert {
            destination_type: DestinationType::Http(endpoint),
            ..
        } => Some(endpoint),
        _ => None,
    }
}

/// The `Authorization` header when it holds a value; the name is matched without case.
fn authorization(endpoint: &Endpoint) -> Option<(&String, &String)> {
    endpoint
        .headers
        .iter()
        .flatten()
        .find(|(key, value)| key.eq_ignore_ascii_case("authorization") && !value.trim().is_empty())
}

/// A saved token may only go to the Jira site, type and account it was saved for.
fn same_account(saved: &Endpoint, url: &str, deployment: &str, email: &str) -> bool {
    let meta = |key: &str| saved.metadata.get(key).map_or("", |v| v.trim());
    let base = |url: &str| url.trim().trim_end_matches('/').to_string();
    is_jira(saved)
        && base(&saved.url) == base(url)
        && meta("jira_deployment") == deployment.trim()
        && meta("jira_email") == email.trim()
}

/// Why a Jira destination cannot go on this alert, or `None` when it can.
pub(crate) fn save_refusal(alert: &Alert, destination: &str) -> Option<String> {
    if alert.is_real_time {
        Some(format!(
            "Jira destination '{destination}' does not support real-time alerts yet."
        ))
    } else if alert.query_condition.multi_alert_enabled() {
        Some(format!(
            "Jira destination '{destination}' does not support multi-alert SQL yet. Use a webhook destination, or turn off multi-alert."
        ))
    } else if alert.trigger_condition.silence < MIN_SILENCE_MINUTES {
        Some(format!(
            "Jira destinations need a silence period of {MIN_SILENCE_MINUTES} minutes or more. This stops a comment on every check."
        ))
    } else {
        None
    }
}

/// Whether this save turns a stored non-Jira destination into a Jira one.
pub(crate) fn becomes_jira(new: &Destination, stored: Option<&Destination>) -> bool {
    let jira = |destination: &Destination| http_endpoint(destination).is_some_and(is_jira);
    jira(new) && stored.is_some_and(|stored| !jira(stored))
}

/// Why `destination` cannot become Jira while these alerts send to it: the alert save check, per
/// alert.
pub(crate) fn conversion_refusal<'a>(
    destination: &str,
    alerts: impl IntoIterator<Item = &'a Alert>,
) -> Option<String> {
    let refused: Vec<String> = alerts
        .into_iter()
        .filter(|alert| {
            alert
                .destinations
                .iter()
                .chain(&alert.recovery_destinations)
                .any(|name| name == destination)
        })
        .filter_map(|alert| {
            save_refusal(alert, destination).map(|reason| format!("'{}': {reason}", alert.name))
        })
        .collect();
    if refused.is_empty() {
        return None;
    }
    let mut parts: Vec<String> = refused.iter().take(REFUSED_ALERTS_SHOWN).cloned().collect();
    if refused.len() > REFUSED_ALERTS_SHOWN {
        parts.push(format!("and {} more", refused.len() - REFUSED_ALERTS_SHOWN));
    }
    Some(format!(
        "'{destination}' cannot become a Jira destination while these alerts send to it: {}",
        parts.join("; ")
    ))
}

#[cfg(test)]
pub(crate) fn description_for_test(ctx: &NotificationContext) -> String {
    description(ctx)
}

async fn connect(jira: &Jira, cloud: bool) -> Result<Value> {
    let me = jira.call(Method::GET, "/rest/api/2/myself", None).await?;
    let mut projects = Vec::new();
    if cloud {
        while projects.len() < PROJECTS_MAX {
            let path = format!(
                "/rest/api/2/project/search?startAt={}&maxResults={PROJECTS_PAGE}",
                projects.len()
            );
            let page = jira.call(Method::GET, &path, None).await?;
            let values = listed(&page, "values");
            projects.extend(values.iter().map(project_entry));
            if values.is_empty() || page["isLast"].as_bool().unwrap_or(true) {
                break;
            }
        }
        projects.truncate(PROJECTS_MAX);
    } else {
        let all = jira.call(Method::GET, "/rest/api/2/project", None).await?;
        projects = all
            .as_array()
            .map_or(&[][..], Vec::as_slice)
            .iter()
            .map(project_entry)
            .collect();
    }
    Ok(json!({
        "display_name": me["displayName"].as_str().unwrap_or_default(),
        "projects": projects,
    }))
}

/// Every item of a paged createmeta list; Data Center ends it with `isLast`, Cloud with `total`.
async fn all_pages(jira: &Jira, path: &str, key: &str) -> Result<Vec<Value>> {
    let mut items = Vec::new();
    for _ in 0..CREATEMETA_MAX_PAGES {
        let page_path = format!(
            "{path}?startAt={}&maxResults={CREATEMETA_PAGE}",
            items.len()
        );
        let page = jira.call(Method::GET, &page_path, None).await?;
        let values = listed(&page, key);
        items.extend_from_slice(values);
        let more = match (page["isLast"].as_bool(), page["total"].as_u64()) {
            (Some(last), _) => !last,
            (None, Some(total)) => (items.len() as u64) < total,
            (None, None) => false,
        };
        if values.is_empty() || !more {
            break;
        }
    }
    Ok(items)
}

async fn test_issue(jira: &Jira, req: SetupRequest) -> Result<Value> {
    let mut fields = issue_fields(
        req.fields,
        &req.project_key,
        &req.issue_type_id,
        &req.priority_id,
    );
    fields.insert("summary".into(), json!(TEST_SUMMARY));
    fields.insert(
        "description".into(),
        json!("OpenObserve created this issue to test its Jira destination. You can delete it."),
    );
    fields.insert("labels".into(), json!([LABEL, "openobserve-test"]));
    let created = jira
        .call(
            Method::POST,
            "/rest/api/2/issue",
            Some(json!({ "fields": fields })),
        )
        .await?;
    let key = created["key"].as_str().unwrap_or_default();
    Ok(json!({"key": key, "url": format!("{}/browse/{key}", jira.base)}))
}

/// `extra` goes in first, so the fields OpenObserve sets always win over it.
fn issue_fields(
    mut extra: Map<String, Value>,
    project_key: &str,
    issue_type_id: &str,
    priority_id: &str,
) -> Map<String, Value> {
    if !priority_id.is_empty() {
        extra.insert("priority".into(), json!({ "id": priority_id }));
    }
    extra.insert("project".into(), json!({ "key": project_key }));
    extra.insert("issuetype".into(), json!({ "id": issue_type_id }));
    extra
}

fn status_error(status: StatusCode, body: &str) -> String {
    if matches!(status, StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN) {
        return REJECTED_TOKEN.to_string();
    }
    let parsed: Value = serde_json::from_str(body).unwrap_or_default();
    let mut messages: Vec<String> = listed(&parsed, "errorMessages")
        .iter()
        .filter_map(|m| m.as_str().map(str::to_string))
        .collect();
    if let Some(errors) = parsed["errors"].as_object() {
        messages.extend(
            errors
                .values()
                .map(|v| v.as_str().map_or_else(|| v.to_string(), str::to_string)),
        );
    }
    if messages.is_empty() {
        format!("Jira: HTTP {status}")
    } else {
        format!("Jira: {}", messages.join("; "))
    }
}

/// The list under `key` (Cloud) or `values` (Data Center).
fn listed<'a>(value: &'a Value, key: &str) -> &'a [Value] {
    value
        .get(key)
        .or_else(|| value.get("values"))
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice)
}

fn project_entry(project: &Value) -> Value {
    json!({"key": project["key"], "name": project["name"]})
}

/// Keys and ids go into URL paths, so anything that could leave the segment is refused.
fn is_path_safe(value: &str) -> bool {
    !value.is_empty()
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn create_screen(meta: &Value) -> Value {
    let fields = listed(meta, "fields");
    let id = |field: &Value| {
        field["fieldId"]
            .as_str()
            .or_else(|| field["key"].as_str())
            .unwrap_or_default()
            .to_string()
    };
    let required_fields: Vec<Value> = fields
        .iter()
        .filter(|f| f["required"].as_bool() == Some(true))
        .filter(|f| f["hasDefaultValue"].as_bool() != Some(true))
        .filter(|f| !SETUP_SKIPPED_FIELDS.contains(&id(f).as_str()))
        .map(|f| {
            json!({
                "id": id(f),
                "name": f["name"],
                "kind": field_kind(&f["schema"]),
                "options": options(f),
            })
        })
        .collect();
    json!({
        "has_labels": fields.iter().any(|f| id(f) == "labels"),
        "priorities": fields.iter().find(|f| id(f) == "priority").map(options).unwrap_or_default(),
        "required_fields": required_fields,
    })
}

fn field_kind(schema: &Value) -> &'static str {
    match (schema["type"].as_str(), schema["items"].as_str()) {
        (Some("string"), _) => "text",
        (Some("number"), _) => "number",
        (Some("option"), _) => "option",
        (Some("array"), Some("option" | "component")) => "options",
        _ => "unsupported",
    }
}

fn options(field: &Value) -> Vec<Value> {
    listed(field, "allowedValues")
        .iter()
        .map(|o| json!({"id": o["id"], "name": o.get("name").unwrap_or(&o["value"])}))
        .collect()
}

fn context_value<'a>(ctx: &'a NotificationContext, key: &str) -> Option<&'a str> {
    ctx.context_attributes
        .iter()
        .rev()
        .find(|(k, _)| k == key)
        .map(|(_, v)| v.as_str())
        .filter(|v| !v.is_empty())
}

/// Read only without an alert or incident id, so an alert attribute cannot move its issue.
fn anomaly_id(ctx: &NotificationContext) -> Option<&str> {
    if ctx.alert_id.is_empty() && ctx.incident_id.is_empty() {
        context_value(ctx, "anomaly_id")
    } else {
        None
    }
}

/// `value`, `partial drop`, `absence` or `recovery`; empty when the context does not name it.
fn anomaly_kind(ctx: &NotificationContext) -> String {
    context_value(ctx, "anomaly_kind")
        .unwrap_or_default()
        .replace('_', " ")
}

fn issue_label(ctx: &NotificationContext) -> Option<String> {
    if !ctx.incident_id.is_empty() {
        Some(format!("openobserve-incident-{}", ctx.incident_id))
    } else if !ctx.alert_id.is_empty() {
        Some(format!("openobserve-alert-{}", ctx.alert_id))
    } else {
        anomaly_id(ctx).map(|id| format!("openobserve-anomaly-{id}"))
    }
}

fn jql(project_key: &str, label: &str) -> String {
    let quote = |s: &str| s.replace('\\', "\\\\").replace('"', "\\\"");
    format!(
        "project = \"{}\" AND labels = \"{}\" AND statusCategory != Done ORDER BY created DESC",
        quote(project_key),
        quote(label)
    )
}

fn tracker_jql(project_key: &str, label: &str) -> String {
    let quote = |s: &str| s.replace('\\', "\\\\").replace('"', "\\\"");
    format!(
        "project = \"{}\" AND labels = \"{}\" ORDER BY created DESC",
        quote(project_key),
        quote(label)
    )
}

fn cut(text: &str, max_chars: usize) -> String {
    text.chars().take(max_chars).collect()
}

fn utc(time: Option<chrono::DateTime<chrono::Utc>>) -> Option<String> {
    time.filter(|t| t.timestamp() > 0)
        .map(|t| t.format("%Y-%m-%d %H:%M UTC").to_string())
}

fn summary(ctx: &NotificationContext) -> String {
    let text = if !ctx.incident_id.is_empty() {
        let title = context_value(ctx, "incident_title").unwrap_or(&ctx.alert_name);
        format!("Incident: {title}")
    } else if anomaly_id(ctx).is_some() {
        match anomaly_kind(ctx) {
            kind if kind.is_empty() => format!("Anomaly: {}", ctx.alert_name),
            kind => format!("Anomaly: {} ({kind})", ctx.alert_name),
        }
    } else {
        format!("{} is firing", ctx.alert_name)
    };
    cut(&text, SUMMARY_MAX_CHARS)
}

/// The `(operator, threshold)` evaluated; an aggregate's `alert_threshold` is only its group gate.
fn evaluated_threshold(ctx: &NotificationContext) -> (&str, &str) {
    let level_value = match ctx.alert_level.as_str() {
        "warning" => &ctx.alert_threshold_warn,
        _ => &ctx.alert_threshold_crit,
    };
    // PromQL rule alerts leave every threshold empty, so they still print none.
    let threshold = [level_value, &ctx.alert_threshold_crit, &ctx.alert_threshold]
        .into_iter()
        .find(|v| !v.is_empty())
        .map_or("", |v| v.as_str());
    let operator = if ctx.alert_threshold_operator.is_empty() || ctx.alert_threshold.is_empty() {
        &ctx.alert_operator
    } else {
        &ctx.alert_threshold_operator
    };
    (operator, threshold)
}

/// Drops the characters that start Jira wiki links, mentions, images and macros.
fn plain(text: &str) -> String {
    text.replace(['[', ']', '{', '}', '!', '|'], "")
}

fn description(ctx: &NotificationContext) -> String {
    if anomaly_id(ctx).is_some() {
        return anomaly_description(ctx);
    }
    let line = |label: &str, value: &str| (!value.is_empty()).then(|| format!("{label}: {value}"));
    let text_line = |label: &str, value: &str| line(label, &plain(value));
    let stream = stream_text(ctx);
    let (operator, threshold) = evaluated_threshold(ctx);
    let condition = if threshold.is_empty() {
        String::new()
    } else {
        format!("{operator} {threshold}")
    };
    let started = utc(ctx
        .alert_start_time_millis
        .parse()
        .ok()
        .and_then(chrono::DateTime::from_timestamp_millis))
    .unwrap_or_default();
    let head = [
        text_line("Alert", &ctx.alert_name),
        text_line("Priority", &ctx.alert_priority),
        text_line("Stream", &stream),
        text_line("Condition", &condition),
        text_line("Current value", &ctx.alert_agg_value),
        line("Started", &started),
        text_line("Alert description", &ctx.alert_description),
    ];
    let head = with_links(head.into_iter().flatten().collect(), ctx);

    let footer = line("\nSee all rows in OpenObserve", &ctx.alert_url).unwrap_or_default();
    let reserved = format!("\n\nFirst {MAX_ROWS} rows:\n{{noformat}}\n\n{{noformat}}{footer}");
    let mut budget =
        DESCRIPTION_MAX_CHARS.saturating_sub(head.chars().count() + reserved.chars().count());
    let mut rows = Vec::new();
    for row in ctx.rows.iter().take(MAX_ROWS) {
        let row = row_text(row);
        let cost = row.chars().count() + 1;
        if cost > budget {
            break;
        }
        budget -= cost;
        rows.push(row);
    }
    if rows.is_empty() {
        return head;
    }
    format!(
        "{head}\n\nFirst {} rows:\n{{noformat}}\n{}\n{{noformat}}{footer}",
        rows.len(),
        rows.join("\n")
    )
}

/// An anomaly has no threshold or rows, so its issue prints the window and the detector's own text.
fn anomaly_description(ctx: &NotificationContext) -> String {
    let line = |label: &str, value: &str| (!value.is_empty()).then(|| format!("{label}: {value}"));
    let text_line = |label: &str, value: &str| line(label, &plain(value));
    let millis = |text: &str| {
        utc(text
            .parse()
            .ok()
            .and_then(chrono::DateTime::from_timestamp_millis))
        .unwrap_or_default()
    };
    let lines = [
        text_line("Anomaly detector", &ctx.alert_name),
        text_line("Kind", &anomaly_kind(ctx)),
        text_line("Level", &ctx.alert_level),
        text_line("Stream", &stream_text(ctx)),
        line("Window start", &millis(&ctx.alert_start_time_millis)),
        line("Window end", &millis(&ctx.alert_end_time_millis)),
        text_line("Details", &ctx.alert_description),
    ];
    with_links(lines.into_iter().flatten().collect(), ctx)
}

/// The text lines cut to leave room for the link lines, which are never cut away.
fn with_links(lines: Vec<String>, ctx: &NotificationContext) -> String {
    let links: Vec<String> = [
        (!ctx.alert_url.is_empty()).then(|| format!("{}: {}", primary_label(ctx), ctx.alert_url)),
        detail_line(ctx),
    ]
    .into_iter()
    .flatten()
    .collect();
    let links = links.join("\n");
    let room = DESCRIPTION_MAX_CHARS.saturating_sub(links.chars().count() + 1);
    let text = cut(&lines.join("\n"), room);
    match (text.is_empty(), links.is_empty()) {
        (_, true) => text,
        (true, false) => cut(&links, DESCRIPTION_MAX_CHARS),
        (false, false) => format!("{text}\n{links}"),
    }
}

/// The data link label: the kind's own, else the label Jira issues always carried.
fn primary_label(ctx: &NotificationContext) -> &str {
    if ctx.alert_url_label.is_empty() {
        super::render::DEFAULT_LINK_LABEL
    } else {
        &ctx.alert_url_label
    }
}

/// `Open alert: <url>` when the message has an object link apart from the data link.
fn detail_line(ctx: &NotificationContext) -> Option<String> {
    let url = super::resolve::detail_url(ctx)?;
    let label = if ctx.alert_detail_label.is_empty() {
        "Open alert"
    } else {
        &ctx.alert_detail_label
    };
    Some(format!("{label}: {url}"))
}

fn stream_text(ctx: &NotificationContext) -> String {
    match ctx.stream_type.as_str() {
        _ if ctx.stream_name.is_empty() => String::new(),
        "" => ctx.stream_name.clone(),
        stream_type => format!("{} ({stream_type})", ctx.stream_name),
    }
}

/// Drops braces inside keys and values, so no row can close the `{noformat}` block or open a macro.
struct NoBraces;

impl serde_json::ser::Formatter for NoBraces {
    fn write_string_fragment<W: ?Sized + std::io::Write>(
        &mut self,
        writer: &mut W,
        fragment: &str,
    ) -> std::io::Result<()> {
        writer.write_all(fragment.replace(['{', '}'], "").as_bytes())
    }
}

fn row_text(row: &Map<String, Value>) -> String {
    let mut out = Vec::new();
    let _ = row.serialize(&mut serde_json::Serializer::with_formatter(
        &mut out, NoBraces,
    ));
    String::from_utf8(out).unwrap_or_default()
}

fn comment(ctx: &NotificationContext) -> String {
    let link = |fallback: &str| {
        let detail = detail_line(ctx)
            .map(|l| format!(" {l}"))
            .unwrap_or_default();
        if ctx.alert_url.is_empty() {
            detail
        } else {
            let label = if ctx.alert_url_label.is_empty() {
                fallback
            } else {
                &ctx.alert_url_label
            };
            format!(" {label}: {}{detail}", ctx.alert_url)
        }
    };
    if !ctx.incident_id.is_empty() {
        let event = context_value(ctx, "incident_event").unwrap_or_default();
        let severity = context_value(ctx, "incident_severity").unwrap_or_default();
        let what = match (event, severity) {
            ("new_alert_correlated", _) if !ctx.alert_name.is_empty() => {
                format!("New alert joined: {}.", plain(&ctx.alert_name))
            }
            ("new_alert_correlated", _) => "New alert joined.".to_string(),
            ("severity_escalated" | "severity_changed", "") => "Severity changed.".to_string(),
            ("severity_escalated" | "severity_changed", severity) => {
                format!("Severity changed to {}.", plain(severity))
            }
            (other, _) => format!("{}.", plain(&sentence_case(other))),
        };
        return format!("[OpenObserve] {what}{}", link("View incident"));
    }

    let at = utc(chrono::DateTime::from_timestamp_micros(
        ctx.alert_trigger_time,
    ))
    .map(|time| format!(" at {time}"))
    .unwrap_or_default();
    if ctx.alert_status == STATUS_RESOLVED {
        return format!(
            "[OpenObserve] Recovered{at}.{}",
            link("View in OpenObserve")
        );
    }
    if anomaly_id(ctx).is_some() {
        let kind = match anomaly_kind(ctx) {
            kind if kind.is_empty() => String::new(),
            kind => format!(" ({})", plain(&kind)),
        };
        let detail = plain(ctx.alert_description.lines().next().unwrap_or_default());
        let detail = if detail.is_empty() {
            String::new()
        } else {
            format!(" {detail}.")
        };
        return format!(
            "[OpenObserve] Anomaly{kind}{at}.{detail}{}",
            link("View in OpenObserve")
        );
    }
    let value = &plain(&ctx.alert_agg_value);
    let (operator, threshold) = evaluated_threshold(ctx);
    let (operator, threshold) = (&plain(operator), &plain(threshold));
    let measure = match (value.is_empty(), threshold.is_empty()) {
        (false, false) => format!(" Value {value}, threshold {operator} {threshold}."),
        (false, true) => format!(" Value {value}."),
        (true, false) => format!(" Threshold {operator} {threshold}."),
        (true, true) => String::new(),
    };
    format!(
        "[OpenObserve] Still firing{at}.{measure}{}",
        link("View in OpenObserve")
    )
}

fn sentence_case(event: &str) -> String {
    let text = event.replace('_', " ");
    let mut chars = text.chars();
    chars
        .next()
        .map(|first| first.to_uppercase().chain(chars).collect())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use std::{
        collections::HashMap,
        sync::{Arc, Mutex},
    };

    use config::meta::{alerts::QueryType, destinations::HTTPType};

    use super::*;
    use crate::{alerts::notifications::STATUS_FIRING, ssrf_test_support::isolated};

    static MEMORY: LazyLock<Memory> = LazyLock::new(Memory::default);

    type Seen = Arc<Mutex<Vec<(String, Value)>>>;

    /// Stands in for the NATS lock and the meta store, shared by the simulated nodes of one test.
    #[derive(Default)]
    struct Memory {
        lock: Arc<tokio::sync::Mutex<()>>,
        records: Mutex<HashMap<String, Bytes>>,
        /// Every locker waits here, so both sends want the lock before either holds it.
        both_locking: Option<tokio::sync::Barrier>,
        refuse_lock: bool,
        lose_lock: bool,
        fail_reads: bool,
        fail_writes: bool,
    }

    impl Memory {
        fn record(&self, key: &str) -> Option<RememberedIssue> {
            let records = self.records.lock().unwrap();
            records
                .get(key)
                .map(|raw| serde_json::from_slice(raw).unwrap())
        }

        fn remember(&self, key: &str, issue: &str, created_at: i64) {
            let record = RememberedIssue {
                key: issue.into(),
                created_at,
            };
            let raw = serde_json::to_vec(&record).unwrap();
            self.records.lock().unwrap().insert(key.into(), raw.into());
        }
    }

    #[async_trait]
    impl Shared for Memory {
        type Lock = tokio::sync::OwnedMutexGuard<()>;

        async fn lock(&self, key: &str, _: u64) -> Result<Self::Lock> {
            if let Some(both_locking) = &self.both_locking {
                both_locking.wait().await;
            }
            if self.refuse_lock {
                bail!("Jira create lock {key} could not be taken: acquire timeout");
            }
            Ok(Arc::clone(&self.lock).lock_owned().await)
        }

        fn lost(&self, _: &Self::Lock) -> bool {
            self.lose_lock
        }

        async fn unlock(&self, lock: Self::Lock) {
            drop(lock);
        }

        async fn get(&self, key: &str) -> Result<Option<Bytes>> {
            if self.fail_reads {
                bail!("meta store unavailable");
            }
            Ok(self.records.lock().unwrap().get(key).cloned())
        }

        async fn put(&self, key: &str, value: Bytes) -> Result<()> {
            if self.fail_writes {
                bail!("meta store unavailable");
            }
            self.records.lock().unwrap().insert(key.into(), value);
            Ok(())
        }

        async fn delete(&self, key: &str) -> Result<()> {
            self.records.lock().unwrap().remove(key);
            Ok(())
        }

        async fn list(&self, prefix: &str) -> Result<Vec<(String, Bytes)>> {
            let records = self.records.lock().unwrap();
            Ok(records
                .iter()
                .filter(|(key, _)| key.starts_with(prefix))
                .map(|(key, raw)| (key.clone(), raw.clone()))
                .collect())
        }
    }

    /// `send` on this process's node, with `MEMORY` in place of NATS and the meta store.
    async fn send(endpoint: &Endpoint, ctx: &NotificationContext) -> Result<String> {
        send_on(&NODE, &*MEMORY, endpoint, ctx).await
    }

    fn alert_ctx() -> NotificationContext {
        NotificationContext {
            alert_id: "2nX8bQk3LpT0".into(),
            alert_name: "Checkout 5xx errors".into(),
            alert_status: STATUS_FIRING.into(),
            alert_priority: "P1".into(),
            stream_name: "checkout_logs".into(),
            stream_type: "logs".into(),
            alert_operator: ">".into(),
            alert_threshold: "500".into(),
            alert_agg_value: "812".into(),
            alert_start_time_millis: "1792749600000".into(),
            alert_trigger_time: 1_792_751_400_000_000,
            alert_description: "5xx responses from checkout.".into(),
            alert_url: "https://o2.example.com/s/abc".into(),
            ..Default::default()
        }
    }

    fn incident_ctx(event: &str) -> NotificationContext {
        let mut ctx = alert_ctx();
        ctx.alert_name = "Payment latency".into();
        ctx.incident_id = "inc-7".into();
        ctx.alert_url_label = "Open incident".into();
        ctx.context_attributes = [
            ("incident_id", "inc-7"),
            ("incident_title", "Checkout degraded"),
            ("incident_event", event),
            ("incident_severity", "P1"),
        ]
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .to_vec();
        ctx
    }

    fn anomaly_ctx(kind: &str, status: &str) -> NotificationContext {
        NotificationContext {
            alert_name: "checkout latency".into(),
            alert_status: status.into(),
            alert_level: "critical".into(),
            stream_name: "checkout_logs".into(),
            stream_type: "logs".into(),
            alert_start_time_millis: "1792749600000".into(),
            alert_end_time_millis: "1792751400000".into(),
            alert_trigger_time: 1_792_751_400_000_000,
            alert_description: "score 4.20 over threshold 3.00 [p95]\nsecond line".into(),
            alert_url: "https://o2.example.com/web/alerts/anomaly/edit/an-42".into(),
            alert_url_label: "Open detector".into(),
            context_attributes: vec![
                ("anomaly_id".into(), "an-42".into()),
                ("anomaly_kind".into(), kind.into()),
            ],
            ..Default::default()
        }
    }

    fn row(json: Value) -> Map<String, Value> {
        json.as_object().unwrap().clone()
    }

    #[test]
    fn s37_item_jql_matches_done_issues_and_preserves_incident_search() {
        let incident_label = issue_label(&incident_ctx("new_incident_created")).unwrap();
        assert_eq!(
            jql("OPS", &incident_label),
            "project = \"OPS\" AND labels = \"openobserve-incident-inc-7\" AND statusCategory != Done ORDER BY created DESC"
        );
        let item_label = config::meta::alerts::action_items::tracker_label("item-8");
        assert_eq!(
            tracker_jql("OPS", &item_label),
            "project = \"OPS\" AND labels = \"openobserve-action-item-8\" ORDER BY created DESC"
        );
    }

    #[test]
    fn summary_is_cut_at_255_characters_on_a_char_boundary() {
        let mut ctx = alert_ctx();
        ctx.alert_name = "é".repeat(300);
        let long = summary(&ctx);
        assert_eq!(long.chars().count(), SUMMARY_MAX_CHARS);
        assert!(long.chars().all(|c| c == 'é'));
        assert_eq!(summary(&alert_ctx()), "Checkout 5xx errors is firing");
        assert_eq!(
            summary(&incident_ctx("new_incident_created")),
            "Incident: Checkout degraded"
        );
    }

    #[test]
    fn rows_cannot_close_the_noformat_block() {
        let mut ctx = alert_ctx();
        for msg in [
            "{noformat}[~accountid:5b10a2]",
            "{noformat{noformat}}[~accountid:5b10a2] !http://evil.example/x.png! [click|http://evil.example]",
            "{NOFORMAT}{noformat:title=x}",
        ] {
            ctx.rows = vec![row(json!({"msg": msg, msg: 1}))];
            let text = description(&ctx);
            let inert = msg.replace(['{', '}'], "");
            let kept = format!(r#"{{"msg":"{inert}","{inert}":1}}"#);
            assert_eq!(text.matches("{noformat}").count(), 2, "{text}");
            assert!(text.contains(&format!("\n{kept}\n")), "{text}");
            assert!(text.ends_with("See all rows in OpenObserve: https://o2.example.com/s/abc"));
        }
    }

    #[test]
    fn text_fields_cannot_add_jira_wiki_markup() {
        let evil = "[~accountid:5b10a2] !http://evil.example/x.png! [click|http://evil.example] {noformat}";
        let mut ctx = incident_ctx("new_alert_correlated");
        ctx.alert_name = evil.into();
        ctx.alert_description = evil.into();
        let strip = |t: &str| t.replace("{noformat}", "");
        let bad = ['[', ']', '{', '}', '!', '|'];
        let joined = comment(&ctx).replace("[OpenObserve]", "");
        assert!(joined.contains("New alert joined"));
        assert!(!strip(&joined).contains(bad));
        let text = description(&ctx);
        assert!(text.contains("Alert: ~accountid:5b10a2"));
        assert!(!strip(&text).contains(bad));
    }

    #[test]
    fn description_stays_under_the_cap_and_cuts_at_a_row_boundary() {
        let mut ctx = alert_ctx();
        ctx.rows = (0..10)
            .map(|i| row(json!({"i": i, "pad": "x".repeat(7_000)})))
            .collect();
        let text = description(&ctx);
        assert!(text.chars().count() <= DESCRIPTION_MAX_CHARS);
        assert!(text.contains("First 4 rows:"), "{}", &text[..400]);
        let block = text.split("{noformat}").nth(1).unwrap();
        for line in block.trim().lines() {
            serde_json::from_str::<Value>(line).expect("every kept row is whole");
        }
        assert_eq!(block.trim().lines().count(), 4);
    }

    #[test]
    fn a_missing_value_leaves_its_line_out() {
        let mut ctx = alert_ctx();
        ctx.alert_priority.clear();
        ctx.stream_name.clear();
        ctx.alert_agg_value.clear();
        ctx.alert_start_time_millis = "N/A".into();
        let text = description(&ctx);
        for gone in ["Priority", "Stream", "Current value", "Started", "First"] {
            assert!(!text.contains(gone), "{gone} in {text}");
        }
        assert_eq!(
            description(&alert_ctx()),
            "Alert: Checkout 5xx errors\nPriority: P1\nStream: checkout_logs (logs)\n\
             Condition: > 500\nCurrent value: 812\nStarted: 2026-10-23 10:00 UTC\n\
             Alert description: 5xx responses from checkout.\n\
             View in OpenObserve: https://o2.example.com/s/abc"
        );
    }

    #[test]
    fn the_issue_names_the_data_link_and_adds_the_object_link() {
        let mut ctx = alert_ctx();
        ctx.alert_url_label = "View logs".into();
        ctx.alert_detail_url = "https://o2.example.com/web/alerts/detail/7Kx2".into();
        ctx.alert_detail_label = "Open alert".into();
        let text = description(&ctx);
        assert!(
            text.ends_with(
                "View logs: https://o2.example.com/s/abc\n\
                 Open alert: https://o2.example.com/web/alerts/detail/7Kx2"
            ),
            "{text}"
        );
        assert!(
            comment(&ctx).ends_with(
                " View logs: https://o2.example.com/s/abc \
                 Open alert: https://o2.example.com/web/alerts/detail/7Kx2"
            ),
            "{}",
            comment(&ctx)
        );
        ctx.alert_detail_url = ctx.alert_url.clone();
        assert!(!description(&ctx).contains("Open alert"));
    }

    #[test]
    fn aggregate_alert_shows_the_evaluated_threshold_not_the_group_gate() {
        let mut ctx = alert_ctx();
        ctx.alert_operator = ">=".into();
        ctx.alert_threshold = "1".into();
        ctx.alert_threshold_crit = "500".into();
        ctx.alert_threshold_warn = "300".into();
        ctx.alert_threshold_operator = ">".into();
        assert!(description(&ctx).contains("Condition: > 500\n"));
        assert!(comment(&ctx).contains("Value 812, threshold > 500."));
        ctx.alert_level = "warning".into();
        assert!(description(&ctx).contains("Condition: > 300\n"));
        assert!(comment(&ctx).contains("Value 812, threshold > 300."));
    }

    #[test]
    fn plain_alert_keeps_its_count_threshold() {
        let mut ctx = alert_ctx();
        ctx.alert_threshold_crit = "500".into();
        ctx.alert_threshold_operator = ">".into();
        assert!(description(&ctx).contains("Condition: > 500\n"));
        assert!(comment(&ctx).contains("threshold > 500."));
    }

    #[test]
    fn promql_rule_alert_prints_no_condition() {
        let mut ctx = alert_ctx();
        ctx.alert_threshold.clear();
        ctx.promql_operator = Some(">".into());
        assert!(!description(&ctx).contains("Condition"));
        assert!(comment(&ctx).contains("Value 812."));
    }

    #[test]
    fn comments_print_only_what_the_context_holds() {
        let ctx = alert_ctx();
        assert_eq!(
            comment(&ctx),
            "[OpenObserve] Still firing at 2026-10-23 10:30 UTC. Value 812, threshold > 500. \
             View in OpenObserve: https://o2.example.com/s/abc"
        );
        let bare = NotificationContext {
            alert_status: STATUS_FIRING.into(),
            ..Default::default()
        };
        assert_eq!(comment(&bare), "[OpenObserve] Still firing.");
        let mut recovered = alert_ctx();
        recovered.alert_status = STATUS_RESOLVED.into();
        assert_eq!(
            comment(&recovered),
            "[OpenObserve] Recovered at 2026-10-23 10:30 UTC. View in OpenObserve: https://o2.example.com/s/abc"
        );
        let link = " Open incident: https://o2.example.com/s/abc";
        for (event, said) in [
            ("new_alert_correlated", "New alert joined: Payment latency."),
            ("severity_escalated", "Severity changed to P1."),
            ("severity_changed", "Severity changed to P1."),
            ("new_incident_created", "New incident created."),
        ] {
            assert_eq!(
                comment(&incident_ctx(event)),
                format!("[OpenObserve] {said}{link}")
            );
        }
        let mut unlabelled = incident_ctx("new_incident_created");
        unlabelled.alert_url_label.clear();
        assert_eq!(
            comment(&unlabelled),
            "[OpenObserve] New incident created. View incident: https://o2.example.com/s/abc"
        );
    }

    #[test]
    fn the_issue_is_keyed_on_the_incident_else_the_alert() {
        assert_eq!(
            issue_label(&alert_ctx()).unwrap(),
            "openobserve-alert-2nX8bQk3LpT0"
        );
        assert_eq!(
            issue_label(&incident_ctx("new_incident_created")).unwrap(),
            "openobserve-incident-inc-7"
        );
        assert_eq!(issue_label(&NotificationContext::default()), None);
        let mut claims_incident = alert_ctx();
        claims_incident.context_attributes =
            incident_ctx("new_incident_created").context_attributes;
        assert_eq!(
            issue_label(&claims_incident).unwrap(),
            "openobserve-alert-2nX8bQk3LpT0"
        );
        assert_eq!(summary(&claims_incident), "Checkout 5xx errors is firing");
        assert!(comment(&claims_incident).starts_with("[OpenObserve] Still firing"));
        assert_eq!(
            jql("OPS", "openobserve-alert-2nX8bQk3LpT0"),
            r#"project = "OPS" AND labels = "openobserve-alert-2nX8bQk3LpT0" AND statusCategory != Done ORDER BY created DESC"#
        );
        assert_eq!(
            jql(r#"O"PS"#, "l"),
            r#"project = "O\"PS" AND labels = "l" AND statusCategory != Done ORDER BY created DESC"#
        );
    }

    #[test]
    fn an_anomaly_issue_is_keyed_on_its_detector() {
        for kind in ["value", "partial_drop", "absence", "recovery"] {
            assert_eq!(
                issue_label(&anomaly_ctx(kind, STATUS_FIRING)).unwrap(),
                "openobserve-anomaly-an-42"
            );
        }
        let mut other_detector = anomaly_ctx("value", STATUS_FIRING);
        other_detector.context_attributes[0].1 = "an-43".into();
        assert_eq!(
            issue_label(&other_detector).unwrap(),
            "openobserve-anomaly-an-43"
        );
        let mut no_id = anomaly_ctx("value", STATUS_FIRING);
        no_id.context_attributes.remove(0);
        assert_eq!(issue_label(&no_id), None);
        let mut alert_with_anomaly_id = alert_ctx();
        alert_with_anomaly_id.context_attributes =
            anomaly_ctx("value", STATUS_FIRING).context_attributes;
        assert_eq!(
            issue_label(&alert_with_anomaly_id).unwrap(),
            "openobserve-alert-2nX8bQk3LpT0"
        );
        assert_eq!(
            summary(&alert_with_anomaly_id),
            "Checkout 5xx errors is firing"
        );
    }

    #[test]
    fn anomaly_summary_names_the_detector_and_its_kind() {
        for (kind, said) in [
            ("value", "Anomaly: checkout latency (value)"),
            ("partial_drop", "Anomaly: checkout latency (partial drop)"),
            ("absence", "Anomaly: checkout latency (absence)"),
            ("", "Anomaly: checkout latency"),
        ] {
            assert_eq!(summary(&anomaly_ctx(kind, STATUS_FIRING)), said);
        }
        let mut long = anomaly_ctx("value", STATUS_FIRING);
        long.alert_name = "é".repeat(300);
        assert_eq!(summary(&long).chars().count(), SUMMARY_MAX_CHARS);
    }

    #[test]
    fn anomaly_description_prints_the_window_and_no_threshold() {
        assert_eq!(
            description(&anomaly_ctx("partial_drop", STATUS_FIRING)),
            [
                "Anomaly detector: checkout latency",
                "Kind: partial drop",
                "Level: critical",
                "Stream: checkout_logs (logs)",
                "Window start: 2026-10-23 10:00 UTC",
                "Window end: 2026-10-23 10:30 UTC",
                "Details: score 4.20 over threshold 3.00 p95\nsecond line",
                "Open detector: https://o2.example.com/web/alerts/anomaly/edit/an-42",
            ]
            .join("\n")
        );
    }

    #[test]
    fn anomaly_comments_print_the_kind_and_first_line() {
        let link = " Open detector: https://o2.example.com/web/alerts/anomaly/edit/an-42";
        assert_eq!(
            comment(&anomaly_ctx("value", STATUS_FIRING)),
            format!(
                "[OpenObserve] Anomaly (value) at 2026-10-23 10:30 UTC. score 4.20 over threshold 3.00 p95.{link}"
            )
        );
        assert_eq!(
            comment(&anomaly_ctx("absence", STATUS_FIRING)),
            format!(
                "[OpenObserve] Anomaly (absence) at 2026-10-23 10:30 UTC. score 4.20 over threshold 3.00 p95.{link}"
            )
        );
        assert_eq!(
            comment(&anomaly_ctx("recovery", STATUS_RESOLVED)),
            format!("[OpenObserve] Recovered at 2026-10-23 10:30 UTC.{link}")
        );
    }

    fn screen_fields() -> Value {
        json!([
            {"fieldId": "summary", "name": "Summary", "required": true, "schema": {"type": "string"}},
            {"fieldId": "reporter", "name": "Reporter", "required": true, "schema": {"type": "user"}},
            {"fieldId": "labels", "name": "Labels", "required": false, "schema": {"type": "array", "items": "string"}},
            {"fieldId": "priority", "name": "Priority", "required": false, "schema": {"type": "priority"},
             "allowedValues": [{"id": "1", "name": "Highest"}]},
            {"fieldId": "customfield_1", "name": "Notes", "required": true, "schema": {"type": "string"}},
            {"fieldId": "customfield_2", "name": "Cost", "required": true, "schema": {"type": "number"}},
            {"fieldId": "customfield_3", "name": "Team", "required": true, "schema": {"type": "option"},
             "allowedValues": [{"id": "10101", "value": "SRE"}]},
            {"fieldId": "components", "name": "Components", "required": true,
             "schema": {"type": "array", "items": "component"}, "allowedValues": [{"id": "5", "name": "API"}]},
            {"fieldId": "customfield_4", "name": "Affected Version", "required": true,
             "schema": {"type": "array", "items": "version"}},
            {"fieldId": "customfield_5", "name": "Defaulted", "required": true, "hasDefaultValue": true,
             "schema": {"type": "string"}},
        ])
    }

    #[test]
    fn create_screen_reads_both_shapes_and_every_kind() {
        let expected = json!({
            "has_labels": true,
            "priorities": [{"id": "1", "name": "Highest"}],
            "required_fields": [
                {"id": "customfield_1", "name": "Notes", "kind": "text", "options": []},
                {"id": "customfield_2", "name": "Cost", "kind": "number", "options": []},
                {"id": "customfield_3", "name": "Team", "kind": "option",
                 "options": [{"id": "10101", "name": "SRE"}]},
                {"id": "components", "name": "Components", "kind": "options",
                 "options": [{"id": "5", "name": "API"}]},
                {"id": "customfield_4", "name": "Affected Version", "kind": "unsupported", "options": []},
            ],
        });
        assert_eq!(
            create_screen(&json!({ "fields": screen_fields() })),
            expected
        );
        assert_eq!(
            create_screen(&json!({ "values": screen_fields() })),
            expected
        );
        let without_labels = json!({"fields": [{"fieldId": "summary", "required": true}]});
        assert_eq!(
            create_screen(&without_labels),
            json!({"has_labels": false, "priorities": [], "required_fields": []})
        );
    }

    #[test]
    fn jira_errors_read_as_plain_messages() {
        assert_eq!(status_error(StatusCode::UNAUTHORIZED, ""), REJECTED_TOKEN);
        assert_eq!(status_error(StatusCode::FORBIDDEN, "{}"), REJECTED_TOKEN);
        assert_eq!(
            status_error(
                StatusCode::BAD_REQUEST,
                r#"{"errorMessages":["Bad JQL"],"errors":{"customfield_10020":"Team is required."}}"#
            ),
            "Jira: Bad JQL; Team is required."
        );
        assert_eq!(
            status_error(StatusCode::NOT_FOUND, "<html>"),
            "Jira: HTTP 404 Not Found"
        );
    }

    #[test]
    fn save_refuses_alerts_jira_cannot_keep_one_issue_for() {
        let mut ok = Alert::default();
        ok.trigger_condition.silence = MIN_SILENCE_MINUTES;
        assert_eq!(save_refusal(&ok, "Jira OPS"), None);

        let mut realtime = ok.clone();
        realtime.is_real_time = true;
        let mut multi = ok.clone();
        multi.query_condition.query_type = QueryType::PromQL;
        multi.query_condition.promql_multi_alert = true;
        let mut noisy = ok.clone();
        noisy.trigger_condition.silence = MIN_SILENCE_MINUTES - 1;
        for (alert, said) in [
            (
                realtime,
                "Jira destination 'Jira OPS' does not support real-time alerts yet.",
            ),
            (
                multi,
                "Jira destination 'Jira OPS' does not support multi-alert SQL yet. Use a webhook destination, or turn off multi-alert.",
            ),
            (
                noisy,
                "Jira destinations need a silence period of 10 minutes or more. This stops a comment on every check.",
            ),
        ] {
            assert_eq!(save_refusal(&alert, "Jira OPS").as_deref(), Some(said));
        }
    }

    const SITE: &str = "https://acme.atlassian.net";
    /// `Basic` of `ops@acme.com:secret`, as the form builds it.
    const SAVED_TOKEN: &str = "Basic b3BzQGFjbWUuY29tOnNlY3JldA==";
    const CHANGED: &str = "Enter the API token again, because the Jira URL, type or email changed.";
    const MISSING: &str = "Enter the Jira API token.";

    fn pairs<T: FromIterator<(String, String)>>(list: &[(&str, &str)]) -> T {
        list.iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    /// A Jira destination as the form saves it; an empty `authorization` sends no header.
    fn jira_dest(url: &str, deployment: &str, email: &str, authorization: &str) -> Destination {
        let mut headers = vec![
            ("Content-Type", "application/json"),
            ("Accept", "application/json"),
        ];
        if !authorization.is_empty() {
            headers.push(("Authorization", authorization));
        }
        Destination {
            org_id: "default".into(),
            name: "Jira OPS".into(),
            module: Module::Alert {
                template: Some("prebuilt_jira".into()),
                destination_type: DestinationType::Http(Endpoint {
                    url: url.into(),
                    method: HTTPType::POST,
                    headers: Some(pairs(&headers)),
                    destination_type: Some(DESTINATION_TYPE.into()),
                    metadata: pairs(&[
                        ("jira_deployment", deployment),
                        ("jira_email", email),
                        ("jira_project_key", "OPS"),
                        ("jira_issue_type_id", "10004"),
                    ]),
                    ..Default::default()
                }),
            },
            ..Default::default()
        }
    }

    fn as_webhook(mut destination: Destination) -> Destination {
        if let Module::Alert {
            destination_type: DestinationType::Http(endpoint),
            ..
        } = &mut destination.module
        {
            endpoint.destination_type = Some("custom".into());
        }
        destination
    }

    fn sent_authorization(destination: &Destination) -> Option<String> {
        http_endpoint(destination)
            .and_then(authorization)
            .map(|(_, value)| value.clone())
    }

    #[test]
    fn only_a_saved_destination_turned_into_jira_is_a_conversion() {
        let jira = jira_dest(SITE, "cloud", "ops@acme.com", SAVED_TOKEN);
        let webhook = as_webhook(jira.clone());
        assert!(becomes_jira(&jira, Some(&webhook)));
        assert!(!becomes_jira(&jira, Some(&jira)), "already Jira");
        assert!(
            !becomes_jira(&jira, None),
            "a new destination has no alerts"
        );
        assert!(!becomes_jira(&webhook, Some(&jira)), "leaving Jira");
    }

    #[test]
    fn a_conversion_to_jira_names_every_alert_that_would_break() {
        let alert = |name: &str, destinations: &[&str], silence: i64| {
            let mut alert = Alert::default();
            alert.name = name.into();
            alert.destinations = destinations.iter().map(|d| d.to_string()).collect();
            alert.trigger_condition.silence = silence;
            alert
        };
        let mut recovery_only = alert("recovers", &[], 1);
        recovery_only.recovery_destinations = vec!["Jira OPS".into()];
        let alerts = [
            alert("noisy", &["Jira OPS"], 1),
            alert("quiet", &["Jira OPS"], MIN_SILENCE_MINUTES),
            alert("elsewhere", &["Slack"], 1),
            recovery_only,
        ];

        let refusal = conversion_refusal("Jira OPS", &alerts).unwrap();
        assert!(refusal.contains("'noisy'"), "{refusal}");
        assert!(refusal.contains("'recovers'"), "{refusal}");
        assert!(!refusal.contains("'quiet'"), "{refusal}");
        assert!(!refusal.contains("'elsewhere'"), "{refusal}");
        assert_eq!(conversion_refusal("Jira OPS", &alerts[1..3]), None);

        let many: Vec<Alert> = (0..7)
            .map(|i| alert(&format!("a{i}"), &["Jira OPS"], 1))
            .collect();
        let capped = conversion_refusal("Jira OPS", &many).unwrap();
        assert!(
            capped.contains("'a4'") && !capped.contains("'a5'"),
            "{capped}"
        );
        assert!(capped.ends_with("and 2 more"), "{capped}");
    }

    #[test]
    fn an_update_without_a_token_keeps_the_saved_one() {
        let stored = jira_dest(SITE, "cloud", "ops@acme.com", SAVED_TOKEN);
        let mut update = jira_dest(&format!("{SITE}/"), "cloud", "ops@acme.com", "");
        keep_saved_token(&mut update, Some(&stored)).unwrap();
        assert_eq!(sent_authorization(&update).as_deref(), Some(SAVED_TOKEN));

        let stored = jira_dest(SITE, "data_center", "", "Bearer pat-0123");
        let mut update = jira_dest(SITE, "data_center", "", " ");
        keep_saved_token(&mut update, Some(&stored)).unwrap();
        let endpoint = http_endpoint(&update).unwrap();
        assert_eq!(
            endpoint.headers.as_ref().unwrap()["Authorization"],
            "Bearer pat-0123"
        );
    }

    #[test]
    fn an_update_that_moves_the_token_needs_it_again() {
        let stored = jira_dest(SITE, "cloud", "ops@acme.com", SAVED_TOKEN);
        for mut update in [
            jira_dest("https://jira.attacker.example", "cloud", "ops@acme.com", ""),
            jira_dest(SITE, "data_center", "ops@acme.com", ""),
            jira_dest(SITE, "cloud", "me@attacker.example", ""),
        ] {
            let err = keep_saved_token(&mut update, Some(&stored)).unwrap_err();
            assert_eq!(err.to_string(), CHANGED);
            assert_eq!(sent_authorization(&update), None);
        }
    }

    #[test]
    fn a_save_with_a_token_keeps_the_one_sent() {
        let stored = jira_dest(SITE, "cloud", "ops@acme.com", SAVED_TOKEN);
        let new_token = "Basic b3BzQGFjbWUuY29tOm5ldy1zZWNyZXQ=";
        let mut update = jira_dest(
            "https://new.atlassian.net",
            "cloud",
            "ops@acme.com",
            new_token,
        );
        keep_saved_token(&mut update, Some(&stored)).unwrap();
        assert_eq!(sent_authorization(&update).as_deref(), Some(new_token));
    }

    #[test]
    fn a_new_jira_destination_needs_a_token() {
        for token in ["", "  "] {
            let mut new = jira_dest(SITE, "cloud", "ops@acme.com", token);
            let err = keep_saved_token(&mut new, None).unwrap_err();
            assert_eq!(err.to_string(), MISSING);
        }
        let stored_webhook = as_webhook(jira_dest(SITE, "cloud", "ops@acme.com", SAVED_TOKEN));
        let mut now_jira = jira_dest(SITE, "cloud", "ops@acme.com", "");
        let err = keep_saved_token(&mut now_jira, Some(&stored_webhook)).unwrap_err();
        assert_eq!(err.to_string(), MISSING);
    }

    #[test]
    fn a_non_jira_destination_is_untouched() {
        let stored = jira_dest(SITE, "cloud", "ops@acme.com", SAVED_TOKEN);
        let mut webhook = as_webhook(jira_dest(SITE, "cloud", "ops@acme.com", ""));
        keep_saved_token(&mut webhook, Some(&stored)).unwrap();
        keep_saved_token(&mut webhook, None).unwrap();
        assert_eq!(sent_authorization(&webhook), None);
    }

    /// A setup body as the form sends it; an empty `email` means Data Center.
    fn setup_req(token: &str, destination: Option<&str>, url: &str, email: &str) -> SetupRequest {
        let deployment = if email.is_empty() {
            "data_center"
        } else {
            "cloud"
        };
        serde_json::from_value(json!({
            "url": url, "deployment": deployment, "email": email, "token": token,
            "destination": destination, "action": "connect",
            "project_key": "", "issue_type_id": "", "priority_id": "", "fields": {},
        }))
        .unwrap()
    }

    fn resolved(req: &SetupRequest, saved: Option<&Destination>) -> Result<String, String> {
        setup_authorization(req, req.deployment == "cloud", saved).map_err(|e| e.to_string())
    }

    #[test]
    fn setup_builds_the_header_from_a_typed_token() {
        let other = jira_dest(SITE, "cloud", "ops@acme.com", "Basic b3RoZXI=");
        let typed = setup_req(" secret ", Some("Jira OPS"), SITE, "ops@acme.com");
        assert_eq!(resolved(&typed, Some(&other)).as_deref(), Ok(SAVED_TOKEN));
        let dc = setup_req("pat-0123", None, SITE, "");
        assert_eq!(resolved(&dc, None).as_deref(), Ok("Bearer pat-0123"));
    }

    #[test]
    fn setup_uses_the_saved_token_only_for_its_own_site_type_and_email() {
        let cloud = jira_dest(SITE, "cloud", "ops@acme.com", SAVED_TOKEN);
        let dc = jira_dest(SITE, "data_center", "", "Bearer pat-0123");
        let same = setup_req("", Some("Jira OPS"), &format!("{SITE}/"), "ops@acme.com");
        assert_eq!(resolved(&same, Some(&cloud)).as_deref(), Ok(SAVED_TOKEN));
        let same_dc = setup_req(" ", Some("Jira OPS"), SITE, "");
        assert_eq!(
            resolved(&same_dc, Some(&dc)).as_deref(),
            Ok("Bearer pat-0123")
        );

        let webhook = as_webhook(cloud.clone());
        let saved = Some("Jira OPS");
        for (req, stored) in [
            (
                setup_req("", saved, "https://jira.attacker.example", "ops@acme.com"),
                Some(&cloud),
            ),
            (setup_req("", saved, SITE, ""), Some(&cloud)),
            (
                setup_req("", saved, SITE, "me@attacker.example"),
                Some(&cloud),
            ),
            (setup_req("", saved, SITE, "ops@acme.com"), Some(&webhook)),
            (setup_req("", Some("Gone"), SITE, "ops@acme.com"), None),
        ] {
            assert_eq!(resolved(&req, stored), Err(CHANGED.to_string()));
        }
    }

    #[test]
    fn setup_without_a_token_or_a_saved_destination_asks_for_the_token() {
        let stored = jira_dest(SITE, "cloud", "ops@acme.com", SAVED_TOKEN);
        for destination in [None, Some("")] {
            let req = setup_req("", destination, SITE, "ops@acme.com");
            assert_eq!(resolved(&req, Some(&stored)), Err(MISSING.to_string()));
        }
    }

    /// A Jira site that finds `open`, puts OPS-142 in `category`, logs calls, pages createmeta.
    async fn jira_site(open: Option<&'static str>, category: &'static str) -> (String, Seen) {
        let seen: Seen = Arc::default();
        let log = seen.clone();
        let app = axum::Router::new().fallback(
            move |method: axum::http::Method, uri: axum::http::Uri, body: String| {
                let log = log.clone();
                async move {
                    let body = serde_json::from_str(&body).unwrap_or_default();
                    log.lock()
                        .unwrap()
                        .push((format!("{method} {}", uri.path()), body));
                    let second = uri
                        .query()
                        .is_some_and(|q| q.split('&').any(|p| p == "startAt=1"));
                    axum::Json(match (uri.path(), second) {
                        ("/rest/api/2/search/jql", _) => {
                            json!({"issues": open.map_or(vec![], |key| vec![json!({"key": key})])})
                        }
                        ("/rest/api/2/issue", _) => json!({"key": "OPS-142"}),
                        ("/rest/api/2/issue/OPS-142", _) => json!({
                            "key": "OPS-142",
                            "fields": {"status": {"statusCategory": {"key": category}}},
                        }),
                        ("/rest/api/2/issue/createmeta/OPS/issuetypes", false) => json!({
                            "issueTypes": [{"id": "10001", "name": "Task"}],
                            "startAt": 0, "maxResults": 1, "total": 2,
                        }),
                        ("/rest/api/2/issue/createmeta/OPS/issuetypes", true) => json!({
                            "issueTypes": [{"id": "10004", "name": "Bug"}],
                            "startAt": 1, "maxResults": 1, "total": 2,
                        }),
                        ("/rest/api/2/issue/createmeta/OPS/issuetypes/10004", false) => json!({
                            "values": [{"fieldId": "summary", "name": "Summary", "required": true,
                                        "schema": {"type": "string"}}],
                            "isLast": false,
                        }),
                        ("/rest/api/2/issue/createmeta/OPS/issuetypes/10004", true) => json!({
                            "values": [
                                {"fieldId": "labels", "name": "Labels", "required": false,
                                 "schema": {"type": "array", "items": "string"}},
                                {"fieldId": "customfield_1", "name": "Notes", "required": true,
                                 "schema": {"type": "string"}},
                            ],
                            "isLast": true,
                        }),
                        _ => json!({}),
                    })
                }
            },
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (base, seen)
    }

    fn endpoint(base: String) -> Endpoint {
        Endpoint {
            url: base,
            method: HTTPType::POST,
            headers: Some(
                [("Authorization".to_string(), "Basic dG9rZW4=".to_string())]
                    .into_iter()
                    .collect(),
            ),
            destination_type: Some(DESTINATION_TYPE.into()),
            metadata: [
                ("jira_deployment", "cloud"),
                ("jira_project_key", "OPS"),
                ("jira_issue_type_id", "10004"),
                ("jira_priority_id", "3"),
                (
                    "jira_fields",
                    r#"{"customfield_10020":{"id":"10101"},"summary":"not ours"}"#,
                ),
            ]
            .into_iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect(),
            ..Default::default()
        }
    }

    async fn send_to_site(
        open: Option<&'static str>,
        status: &str,
    ) -> (String, Vec<(String, Value)>) {
        let (base, seen) = jira_site(open, "indeterminate").await;
        let mut ctx = alert_ctx();
        ctx.alert_status = status.into();
        let sent = send(&endpoint(base), &ctx).await.unwrap();
        let calls = seen.lock().unwrap().clone();
        (sent, calls)
    }

    #[test]
    fn a_firing_with_no_open_issue_creates_one() {
        isolated(
            concat!(module_path!(), "::a_firing_with_no_open_issue_creates_one"),
            &[("ZO_SSRF_ALLOWED_CIDRS", "127.0.0.1/32")],
            || async {
                let (sent, calls) = send_to_site(None, STATUS_FIRING).await;
                assert_eq!(sent, "created OPS-142");
                assert_eq!(calls[0].0, "POST /rest/api/2/search/jql");
                assert_eq!(
                    calls[0].1["jql"],
                    jql("OPS", "openobserve-alert-2nX8bQk3LpT0")
                );
                assert_eq!(calls[1].0, "POST /rest/api/2/issue");
                let fields = &calls[1].1["fields"];
                assert_eq!(fields["project"], json!({"key": "OPS"}));
                assert_eq!(fields["issuetype"], json!({"id": "10004"}));
                assert_eq!(fields["priority"], json!({"id": "3"}));
                assert_eq!(fields["customfield_10020"], json!({"id": "10101"}));
                assert_eq!(fields["summary"], "Checkout 5xx errors is firing");
                assert_eq!(
                    fields["labels"],
                    json!(["openobserve", "openobserve-alert-2nX8bQk3LpT0"])
                );
                assert_eq!(calls.len(), 2);
            },
        );
    }

    #[test]
    fn a_firing_with_an_open_issue_comments_on_it() {
        isolated(
            concat!(
                module_path!(),
                "::a_firing_with_an_open_issue_comments_on_it"
            ),
            &[("ZO_SSRF_ALLOWED_CIDRS", "127.0.0.1/32")],
            || async {
                let (sent, calls) = send_to_site(Some("OPS-142"), STATUS_FIRING).await;
                assert_eq!(sent, "commented on OPS-142");
                assert_eq!(calls[1].0, "POST /rest/api/2/issue/OPS-142/comment");
                assert!(
                    calls[1].1["body"]
                        .as_str()
                        .unwrap()
                        .starts_with("[OpenObserve] Still firing")
                );
                assert_eq!(calls.len(), 2);
            },
        );
    }

    #[test]
    fn a_recovery_comments_on_the_open_issue() {
        isolated(
            concat!(module_path!(), "::a_recovery_comments_on_the_open_issue"),
            &[("ZO_SSRF_ALLOWED_CIDRS", "127.0.0.1/32")],
            || async {
                let (sent, calls) = send_to_site(Some("OPS-142"), STATUS_RESOLVED).await;
                assert_eq!(sent, "commented on OPS-142");
                assert!(
                    calls[1].1["body"]
                        .as_str()
                        .unwrap()
                        .starts_with("[OpenObserve] Recovered")
                );
                assert_eq!(calls.len(), 2);
            },
        );
    }

    #[test]
    fn a_recovery_with_no_open_issue_does_nothing() {
        isolated(
            concat!(
                module_path!(),
                "::a_recovery_with_no_open_issue_does_nothing"
            ),
            &[("ZO_SSRF_ALLOWED_CIDRS", "127.0.0.1/32")],
            || async {
                let (sent, calls) = send_to_site(None, STATUS_RESOLVED).await;
                assert_eq!(
                    sent,
                    "no open Jira issue with label openobserve-alert-2nX8bQk3LpT0"
                );
                assert_eq!(calls.len(), 1);
            },
        );
    }

    #[test]
    fn an_anomaly_with_no_open_issue_creates_one_labelled_for_its_detector() {
        isolated(
            concat!(
                module_path!(),
                "::an_anomaly_with_no_open_issue_creates_one_labelled_for_its_detector"
            ),
            &[("ZO_SSRF_ALLOWED_CIDRS", "127.0.0.1/32")],
            || async {
                let (base, seen) = jira_site(None, "indeterminate").await;
                let sent = send(&endpoint(base), &anomaly_ctx("value", STATUS_FIRING))
                    .await
                    .unwrap();
                assert_eq!(sent, "created OPS-142");
                let calls = seen.lock().unwrap().clone();
                assert_eq!(calls[0].1["jql"], jql("OPS", "openobserve-anomaly-an-42"));
                let fields = &calls[1].1["fields"];
                assert_eq!(fields["summary"], "Anomaly: checkout latency (value)");
                assert_eq!(
                    fields["labels"],
                    json!(["openobserve", "openobserve-anomaly-an-42"])
                );
            },
        );
    }

    #[test]
    fn a_refused_call_keeps_its_http_status() {
        isolated(
            concat!(module_path!(), "::a_refused_call_keeps_its_http_status"),
            &[("ZO_SSRF_ALLOWED_CIDRS", "127.0.0.1/32")],
            || async {
                let app =
                    axum::Router::new().fallback(|| async { axum::http::StatusCode::UNAUTHORIZED });
                let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                let base = format!("http://{}", listener.local_addr().unwrap());
                tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
                let err = send(&endpoint(base), &anomaly_ctx("value", STATUS_FIRING))
                    .await
                    .unwrap_err();
                let rejected = err.downcast_ref::<JiraRejected>().unwrap();
                assert_eq!(rejected.status, 401);
                assert_eq!(rejected.message, REJECTED_TOKEN);
                assert_eq!(err.to_string(), REJECTED_TOKEN);
            },
        );
    }

    /// A site that finds nothing, refuses every create with a 400 and answers `/myself` with `me`.
    async fn refusing_site(me: axum::http::StatusCode) -> String {
        let app = axum::Router::new()
            .route(
                "/rest/api/2/search/jql",
                axum::routing::post(|| async { axum::Json(json!({"issues": []})) }),
            )
            .route(
                "/rest/api/2/issue",
                axum::routing::post(|| async {
                    (
                        axum::http::StatusCode::BAD_REQUEST,
                        axum::Json(json!({"errors": {"project": "project is not valid"}})),
                    )
                }),
            )
            .route(
                "/rest/api/2/myself",
                axum::routing::get(move || async move { me }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        base
    }

    #[test]
    fn a_wrong_token_that_jira_reads_as_anonymous_is_named_as_the_token() {
        isolated(
            concat!(
                module_path!(),
                "::a_wrong_token_that_jira_reads_as_anonymous_is_named_as_the_token"
            ),
            &[("ZO_SSRF_ALLOWED_CIDRS", "127.0.0.1/32")],
            || async {
                let ctx = anomaly_ctx("value", STATUS_FIRING);
                let base = refusing_site(axum::http::StatusCode::UNAUTHORIZED).await;
                let err = send(&endpoint(base), &ctx).await.unwrap_err();
                let rejected = err.downcast_ref::<JiraRejected>().unwrap();
                assert_eq!(rejected.status, 401);
                assert_eq!(rejected.message, REJECTED_TOKEN);

                let base = refusing_site(axum::http::StatusCode::OK).await;
                let err = send(&endpoint(base), &ctx).await.unwrap_err();
                let rejected = err.downcast_ref::<JiraRejected>().unwrap();
                assert_eq!(rejected.status, 400);
                assert_ne!(rejected.message, REJECTED_TOKEN);
            },
        );
    }

    #[test]
    fn a_destination_with_no_project_or_bad_fields_is_refused_as_a_400() {
        isolated(
            concat!(
                module_path!(),
                "::a_destination_with_no_project_or_bad_fields_is_refused_as_a_400"
            ),
            &[("ZO_SSRF_ALLOWED_CIDRS", "127.0.0.1/32")],
            || async {
                let ctx = anomaly_ctx("value", STATUS_FIRING);
                let mut no_project = endpoint("http://127.0.0.1:9".into());
                no_project.metadata.remove("jira_project_key");
                let err = send(&no_project, &ctx).await.unwrap_err();
                assert_eq!(err.downcast_ref::<JiraRejected>().unwrap().status, 400);
                assert_eq!(err.to_string(), "Jira destination has no project key");

                let (base, _) = jira_site(None, "indeterminate").await;
                let mut bad_fields = endpoint(base);
                bad_fields
                    .metadata
                    .insert("jira_fields".into(), "{not json".into());
                let err = send(&bad_fields, &ctx).await.unwrap_err();
                assert_eq!(err.downcast_ref::<JiraRejected>().unwrap().status, 400);
                assert!(err.to_string().contains("invalid jira_fields"), "{err}");
            },
        );
    }

    fn paths(seen: &Seen) -> Vec<String> {
        seen.lock()
            .unwrap()
            .iter()
            .map(|(c, _)| c.clone())
            .collect()
    }

    #[test]
    fn s37_tracker_deduplicates_between_nodes_when_jira_search_lags() {
        isolated(
            concat!(
                module_path!(),
                "::s37_tracker_deduplicates_between_nodes_when_jira_search_lags"
            ),
            &[("ZO_SSRF_ALLOWED_CIDRS", "127.0.0.1/32")],
            || async {
                let (base, seen) = jira_site(None, "done").await;
                let endpoint = endpoint(base.clone());
                let cluster = Memory {
                    both_locking: Some(tokio::sync::Barrier::new(2)),
                    ..Default::default()
                };
                let first = Node::default();
                let second = Node::default();
                let label = config::meta::alerts::action_items::tracker_label("item-8");
                let intent = || IssueIntent::Tracker {
                    summary: "Repair checkout alert routing",
                    description: "Add the checkout team to the alert.",
                    fence: None,
                };
                let (opened, repeated) = tokio::join!(
                    tracker_on(&first, &cluster, &endpoint, &label, intent()),
                    tracker_on(&second, &cluster, &endpoint, &label, intent()),
                );
                let issue = Some(("OPS-142".into(), format!("{base}/browse/OPS-142")));
                assert_eq!(opened.unwrap(), issue);
                assert_eq!(repeated.unwrap(), issue);
                assert_eq!(
                    paths(&seen),
                    [
                        "POST /rest/api/2/search/jql",
                        "POST /rest/api/2/issue",
                        "POST /rest/api/2/search/jql",
                    ]
                );
                let requests = seen.lock().unwrap();
                assert_eq!(requests[0].1["jql"], tracker_jql("OPS", &label));
                assert_eq!(requests[1].1["fields"]["labels"], json!([LABEL, label]));
            },
        );
    }

    #[test]
    fn incident_sends_before_the_search_sees_the_new_issue_create_it_once() {
        isolated(
            concat!(
                module_path!(),
                "::incident_sends_before_the_search_sees_the_new_issue_create_it_once"
            ),
            &[("ZO_SSRF_ALLOWED_CIDRS", "127.0.0.1/32")],
            || async {
                let (base, seen) = jira_site(None, "indeterminate").await;
                let endpoint = endpoint(base);
                let (opened, joined) = (
                    incident_ctx("new_incident_created"),
                    incident_ctx("new_alert_correlated"),
                );
                let (first, second) =
                    tokio::join!(send(&endpoint, &opened), send(&endpoint, &joined));
                let mut sent = [first.unwrap(), second.unwrap()];
                sent.sort();
                assert_eq!(sent, ["commented on OPS-142", "created OPS-142"]);
                assert_eq!(
                    paths(&seen),
                    [
                        "POST /rest/api/2/search/jql",
                        "POST /rest/api/2/issue",
                        "GET /rest/api/2/issue/OPS-142",
                        "POST /rest/api/2/issue/OPS-142/comment",
                    ]
                );
            },
        );
    }

    #[test]
    fn a_slow_comment_does_not_hold_up_the_next_send() {
        isolated(
            concat!(
                module_path!(),
                "::a_slow_comment_does_not_hold_up_the_next_send"
            ),
            &[("ZO_SSRF_ALLOWED_CIDRS", "127.0.0.1/32")],
            || async {
                let both_commenting = Arc::new(tokio::sync::Barrier::new(2));
                let app = axum::Router::new().fallback(move |uri: axum::http::Uri| {
                    let both_commenting = both_commenting.clone();
                    async move {
                        if uri.path().ends_with("/comment") {
                            both_commenting.wait().await;
                        }
                        axum::Json(json!({"issues": [{"key": "OPS-142"}]}))
                    }
                });
                let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                let endpoint = endpoint(format!("http://{}", listener.local_addr().unwrap()));
                tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
                let ctx = alert_ctx();
                let (first, second) = tokio::time::timeout(Duration::from_secs(10), async {
                    tokio::join!(send(&endpoint, &ctx), send(&endpoint, &ctx))
                })
                .await
                .expect("the second send waited for the first comment");
                assert_eq!(first.unwrap(), "commented on OPS-142");
                assert_eq!(second.unwrap(), "commented on OPS-142");
            },
        );
    }

    #[test]
    fn idle_slots_are_swept_at_most_once_a_minute() {
        let next = AtomicI64::new(0);
        assert!(sweep_due(&next, 1_000));
        assert!(!sweep_due(&next, 1_000));
        assert!(!sweep_due(&next, 1_059));
        assert!(sweep_due(&next, 1_060));
    }

    #[test]
    fn a_remembered_issue_that_is_done_falls_back_to_the_search() {
        isolated(
            concat!(
                module_path!(),
                "::a_remembered_issue_that_is_done_falls_back_to_the_search"
            ),
            &[("ZO_SSRF_ALLOWED_CIDRS", "127.0.0.1/32")],
            || async {
                let (base, seen) = jira_site(None, "done").await;
                let endpoint = endpoint(base);
                let ctx = incident_ctx("new_incident_created");
                assert_eq!(send(&endpoint, &ctx).await.unwrap(), "created OPS-142");
                assert_eq!(send(&endpoint, &ctx).await.unwrap(), "created OPS-142");
                assert_eq!(
                    paths(&seen),
                    [
                        "POST /rest/api/2/search/jql",
                        "POST /rest/api/2/issue",
                        "GET /rest/api/2/issue/OPS-142",
                        "POST /rest/api/2/search/jql",
                        "POST /rest/api/2/issue",
                    ]
                );
            },
        );
    }

    fn creates(seen: &Seen) -> usize {
        paths(seen)
            .iter()
            .filter(|path| *path == "POST /rest/api/2/issue")
            .count()
    }

    fn created_key(base: &str) -> String {
        SharedKeys::new(base, "OPS", "openobserve-incident-inc-7").created
    }

    #[test]
    fn two_nodes_sending_at_once_create_one_issue() {
        isolated(
            concat!(
                module_path!(),
                "::two_nodes_sending_at_once_create_one_issue"
            ),
            &[("ZO_SSRF_ALLOWED_CIDRS", "127.0.0.1/32")],
            || async {
                let (base, seen) = jira_site(None, "indeterminate").await;
                let endpoint = endpoint(base);
                let cluster = Memory {
                    both_locking: Some(tokio::sync::Barrier::new(2)),
                    ..Default::default()
                };
                let (one, two) = (Node::default(), Node::default());
                let (opened, joined) = (
                    incident_ctx("new_incident_created"),
                    incident_ctx("new_alert_correlated"),
                );
                let (first, second) = tokio::join!(
                    send_on(&one, &cluster, &endpoint, &opened),
                    send_on(&two, &cluster, &endpoint, &joined),
                );
                let mut sent = [first.unwrap(), second.unwrap()];
                sent.sort();
                assert_eq!(sent, ["commented on OPS-142", "created OPS-142"]);
                assert_eq!(
                    paths(&seen),
                    [
                        "POST /rest/api/2/search/jql",
                        "POST /rest/api/2/issue",
                        "GET /rest/api/2/issue/OPS-142",
                        "POST /rest/api/2/issue/OPS-142/comment",
                    ]
                );
            },
        );
    }

    #[test]
    fn a_node_that_sends_inside_the_search_lag_comments_on_the_issue_another_node_made() {
        isolated(
            concat!(
                module_path!(),
                "::a_node_that_sends_inside_the_search_lag_comments_on_the_issue_another_node_made"
            ),
            &[("ZO_SSRF_ALLOWED_CIDRS", "127.0.0.1/32")],
            || async {
                let (base, seen) = jira_site(None, "indeterminate").await;
                let endpoint = endpoint(base.clone());
                let cluster = Memory::default();
                let ctx = incident_ctx("new_incident_created");
                let first = send_on(&Node::default(), &cluster, &endpoint, &ctx).await;
                assert_eq!(first.unwrap(), "created OPS-142");
                let record = cluster.record(&created_key(&base)).unwrap();
                assert_eq!(record.key, "OPS-142");
                let age = config::utils::time::now_micros() - record.created_at;
                assert!((0..60_000_000).contains(&age), "{age}");

                let ctx = incident_ctx("new_alert_correlated");
                let second = send_on(&Node::default(), &cluster, &endpoint, &ctx).await;
                assert_eq!(second.unwrap(), "commented on OPS-142");
                assert_eq!(
                    paths(&seen),
                    [
                        "POST /rest/api/2/search/jql",
                        "POST /rest/api/2/issue",
                        "GET /rest/api/2/issue/OPS-142",
                        "POST /rest/api/2/issue/OPS-142/comment",
                    ]
                );
            },
        );
    }

    #[test]
    fn a_record_older_than_the_search_lag_is_deleted_and_the_search_decides() {
        isolated(
            concat!(
                module_path!(),
                "::a_record_older_than_the_search_lag_is_deleted_and_the_search_decides"
            ),
            &[("ZO_SSRF_ALLOWED_CIDRS", "127.0.0.1/32")],
            || async {
                let (base, seen) = jira_site(None, "indeterminate").await;
                let cluster = Memory::default();
                let key = created_key(&base);
                let stale = config::utils::time::now_micros() - 31 * 60 * 1_000_000;
                cluster.remember(&key, "OPS-7", stale);
                let ctx = incident_ctx("new_incident_created");
                let sent = send_on(&Node::default(), &cluster, &endpoint(base), &ctx).await;
                assert_eq!(sent.unwrap(), "created OPS-142");
                assert_eq!(
                    paths(&seen),
                    ["POST /rest/api/2/search/jql", "POST /rest/api/2/issue"]
                );
                let record = cluster.record(&key).unwrap();
                assert_eq!(record.key, "OPS-142");
                assert!(record.created_at > stale);
            },
        );
    }

    #[test]
    fn a_record_naming_a_done_issue_is_deleted_and_the_search_decides() {
        isolated(
            concat!(
                module_path!(),
                "::a_record_naming_a_done_issue_is_deleted_and_the_search_decides"
            ),
            &[("ZO_SSRF_ALLOWED_CIDRS", "127.0.0.1/32")],
            || async {
                let (base, seen) = jira_site(Some("OPS-150"), "done").await;
                let cluster = Memory::default();
                let key = created_key(&base);
                cluster.remember(&key, "OPS-142", config::utils::time::now_micros());
                let ctx = incident_ctx("new_alert_correlated");
                let sent = send_on(&Node::default(), &cluster, &endpoint(base), &ctx).await;
                assert_eq!(sent.unwrap(), "commented on OPS-150");
                assert!(cluster.record(&key).is_none());
                assert_eq!(
                    paths(&seen),
                    [
                        "GET /rest/api/2/issue/OPS-142",
                        "POST /rest/api/2/search/jql",
                        "POST /rest/api/2/issue/OPS-150/comment",
                    ]
                );
            },
        );
    }

    #[test]
    fn a_create_lock_that_cannot_be_taken_fails_the_send_before_any_jira_call() {
        isolated(
            concat!(
                module_path!(),
                "::a_create_lock_that_cannot_be_taken_fails_the_send_before_any_jira_call"
            ),
            &[("ZO_SSRF_ALLOWED_CIDRS", "127.0.0.1/32")],
            || async {
                let (base, seen) = jira_site(None, "indeterminate").await;
                let cluster = Memory {
                    refuse_lock: true,
                    ..Default::default()
                };
                let ctx = incident_ctx("new_incident_created");
                let err = send_on(&Node::default(), &cluster, &endpoint(base), &ctx)
                    .await
                    .unwrap_err();
                assert!(err.to_string().contains("create lock"), "{err}");
                assert!(paths(&seen).is_empty());
            },
        );
    }

    #[test]
    fn a_create_lock_lost_before_the_create_creates_nothing() {
        isolated(
            concat!(
                module_path!(),
                "::a_create_lock_lost_before_the_create_creates_nothing"
            ),
            &[("ZO_SSRF_ALLOWED_CIDRS", "127.0.0.1/32")],
            || async {
                let (base, seen) = jira_site(None, "indeterminate").await;
                let cluster = Memory {
                    lose_lock: true,
                    ..Default::default()
                };
                let key = created_key(&base);
                let ctx = incident_ctx("new_incident_created");
                let err = send_on(&Node::default(), &cluster, &endpoint(base), &ctx)
                    .await
                    .unwrap_err();
                assert_eq!(
                    err.to_string(),
                    format!(
                        "Jira create lock {} was lost before the issue was created; nothing was created",
                        key.replace(CREATED_KEY_PREFIX, CREATE_LOCK_PREFIX)
                    )
                );
                assert_eq!(creates(&seen), 0);
                assert!(cluster.record(&key).is_none());
            },
        );
    }

    #[test]
    fn an_unreadable_record_fails_the_send_before_any_jira_call() {
        isolated(
            concat!(
                module_path!(),
                "::an_unreadable_record_fails_the_send_before_any_jira_call"
            ),
            &[("ZO_SSRF_ALLOWED_CIDRS", "127.0.0.1/32")],
            || async {
                let (base, seen) = jira_site(None, "indeterminate").await;
                let cluster = Memory {
                    fail_reads: true,
                    ..Default::default()
                };
                let ctx = incident_ctx("new_incident_created");
                let err = send_on(&Node::default(), &cluster, &endpoint(base), &ctx)
                    .await
                    .unwrap_err();
                assert!(err.to_string().contains("created-issue record"), "{err}");
                assert!(paths(&seen).is_empty());
            },
        );
    }

    #[test]
    fn a_record_stamped_by_a_clock_running_ahead_is_still_honoured() {
        isolated(
            concat!(
                module_path!(),
                "::a_record_stamped_by_a_clock_running_ahead_is_still_honoured"
            ),
            &[("ZO_SSRF_ALLOWED_CIDRS", "127.0.0.1/32")],
            || async {
                let (base, seen) = jira_site(None, "indeterminate").await;
                let cluster = Memory::default();
                let key = created_key(&base);
                let ahead = config::utils::time::now_micros() + 5_000_000;
                cluster.remember(&key, "OPS-142", ahead);
                let ctx = incident_ctx("new_alert_correlated");
                let sent = send_on(&Node::default(), &cluster, &endpoint(base), &ctx).await;
                assert_eq!(sent.unwrap(), "commented on OPS-142");
                assert_eq!(creates(&seen), 0);
                assert_eq!(cluster.record(&key).unwrap().created_at, ahead);
            },
        );
    }

    #[test]
    fn a_failed_status_check_keeps_the_record_and_creates_nothing() {
        isolated(
            concat!(
                module_path!(),
                "::a_failed_status_check_keeps_the_record_and_creates_nothing"
            ),
            &[("ZO_SSRF_ALLOWED_CIDRS", "127.0.0.1/32")],
            || async {
                let seen: Seen = Arc::default();
                let log = seen.clone();
                let app = axum::Router::new().fallback(
                    move |method: axum::http::Method, uri: axum::http::Uri| {
                        let log = log.clone();
                        async move {
                            let call = format!("{method} {}", uri.path());
                            let mut seen = log.lock().unwrap();
                            seen.push((call, Value::Null));
                            if seen.len() == 1 {
                                (axum::http::StatusCode::SERVICE_UNAVAILABLE, "")
                            } else {
                                (axum::http::StatusCode::OK, "invalid JSON")
                            }
                        }
                    },
                );
                let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                let base = format!("http://{}", listener.local_addr().unwrap());
                tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
                let cluster = Memory::default();
                let key = created_key(&base);
                cluster.remember(&key, "OPS-142", config::utils::time::now_micros());
                let ctx = incident_ctx("new_alert_correlated");
                let endpoint = endpoint(base);
                let node = Node::default();
                let err = send_on(&node, &cluster, &endpoint, &ctx).await.unwrap_err();
                let rejected = crate::alerts::notifications::notify::NotifyError::from_send(err);
                assert_eq!(rejected.status_code(), Some(503));
                let message = rejected.to_string();
                assert!(
                    message.contains("Issue OPS-142 could not be checked"),
                    "{message}"
                );
                assert_eq!(paths(&seen), ["GET /rest/api/2/issue/OPS-142"]);

                let slot = node.slot(&endpoint.url, "OPS", &issue_label(&ctx).unwrap());
                let issue = ("OPS-142".to_string(), Instant::now());
                for (index, remembered) in [None, Some(issue)].into_iter().enumerate() {
                    *slot.lock().await = remembered.clone();
                    let err = send_on(&node, &cluster, &endpoint, &ctx).await.unwrap_err();
                    let message = err.to_string();
                    assert!(
                        message.contains("Issue OPS-142 could not be checked"),
                        "{err}"
                    );
                    assert!(message.contains("did not answer like"), "{err}");
                    assert!(!message.contains(&key), "{err}");
                    assert_eq!(
                        paths(&seen),
                        vec!["GET /rest/api/2/issue/OPS-142"; index + 2]
                    );
                    assert_eq!(cluster.record(&key).unwrap().key, "OPS-142");
                    assert_eq!(*slot.lock().await, remembered);
                }
            },
        );
    }

    #[test]
    fn a_record_that_cannot_be_written_still_reports_the_created_issue() {
        isolated(
            concat!(
                module_path!(),
                "::a_record_that_cannot_be_written_still_reports_the_created_issue"
            ),
            &[("ZO_SSRF_ALLOWED_CIDRS", "127.0.0.1/32")],
            || async {
                let (base, seen) = jira_site(None, "indeterminate").await;
                let endpoint = endpoint(base);
                let cluster = Memory {
                    fail_writes: true,
                    ..Default::default()
                };
                let node = Node::default();
                let ctx = incident_ctx("new_incident_created");
                let first = send_on(&node, &cluster, &endpoint, &ctx).await;
                assert_eq!(first.unwrap(), "created OPS-142");
                let ctx = incident_ctx("new_alert_correlated");
                let second = send_on(&node, &cluster, &endpoint, &ctx).await;
                assert_eq!(second.unwrap(), "commented on OPS-142");
                assert_eq!(
                    paths(&seen),
                    [
                        "POST /rest/api/2/search/jql",
                        "POST /rest/api/2/issue",
                        "GET /rest/api/2/issue/OPS-142",
                        "POST /rest/api/2/issue/OPS-142/comment",
                    ]
                );
            },
        );
    }

    #[test]
    fn the_minute_sweep_drops_expired_records_of_every_issue() {
        isolated(
            concat!(
                module_path!(),
                "::the_minute_sweep_drops_expired_records_of_every_issue"
            ),
            &[("ZO_SSRF_ALLOWED_CIDRS", "127.0.0.1/32")],
            || async {
                let (base, _) = jira_site(Some("OPS-142"), "indeterminate").await;
                let cluster = Memory::default();
                let now = config::utils::time::now_micros();
                let other =
                    |label: &str| SharedKeys::new("https://jira.other", "OPS", label).created;
                cluster.remember(&other("expired"), "OPS-1", now - 31 * 60 * 1_000_000);
                cluster.remember(&other("fresh"), "OPS-2", now - 60 * 1_000_000);
                cluster.remember(&other("ahead"), "OPS-3", now + 5_000_000);
                cluster
                    .records
                    .lock()
                    .unwrap()
                    .insert(other("garbage"), Bytes::from_static(b"not json"));
                let ctx = alert_ctx();
                let sent = send_on(&Node::default(), &cluster, &endpoint(base), &ctx).await;
                assert_eq!(sent.unwrap(), "commented on OPS-142");
                assert!(cluster.record(&other("expired")).is_none());
                assert!(
                    !cluster
                        .records
                        .lock()
                        .unwrap()
                        .contains_key(&other("garbage"))
                );
                assert_eq!(cluster.record(&other("fresh")).unwrap().key, "OPS-2");
                assert_eq!(cluster.record(&other("ahead")).unwrap().key, "OPS-3");
            },
        );
    }

    /// The meta store the server runs on, so `Cluster`'s record is the one other nodes read.
    #[test]
    fn the_cluster_records_the_created_issue_in_the_meta_store_for_other_nodes() {
        let data_dir = std::env::temp_dir().join(format!("o2-jira-{}/", config::ider::uuid()));
        isolated(
            concat!(
                module_path!(),
                "::the_cluster_records_the_created_issue_in_the_meta_store_for_other_nodes"
            ),
            &[
                ("ZO_SSRF_ALLOWED_CIDRS", "127.0.0.1/32"),
                ("ZO_DATA_DIR", data_dir.to_str().unwrap()),
            ],
            || async {
                use infra::table::entity::kv_store::Entity;
                use sea_orm::{ConnectionTrait, Schema};

                infra::db::create_table().await.unwrap();
                let conn = infra::db::get_orm_client_rw().await;
                let backend = conn.get_database_backend();
                let mut table = Schema::new(backend).create_table_from_entity(Entity);
                conn.execute(backend.build(table.if_not_exists()))
                    .await
                    .unwrap();

                let (base, seen) = jira_site(None, "indeterminate").await;
                let endpoint = endpoint(base.clone());
                let ctx = incident_ctx("new_incident_created");
                assert_eq!(
                    super::send(&endpoint, &ctx).await.unwrap(),
                    "created OPS-142"
                );
                let raw = infra::db::get_db()
                    .await
                    .get_if_exists(&created_key(&base))
                    .await
                    .unwrap()
                    .unwrap();
                let record: RememberedIssue = serde_json::from_slice(&raw).unwrap();
                assert_eq!(record.key, "OPS-142");

                let expired = SharedKeys::new("https://jira.other", "OPS", "gone").created;
                let record = RememberedIssue {
                    key: "OPS-1".into(),
                    created_at: config::utils::time::now_micros() - 31 * 60 * 1_000_000,
                };
                let db = infra::db::get_db().await;
                let raw = serde_json::to_vec(&record).unwrap();
                db.put(&expired, raw.into(), false, None).await.unwrap();

                let ctx = incident_ctx("new_alert_correlated");
                let other = send_on(&Node::default(), &Cluster, &endpoint, &ctx).await;
                assert_eq!(other.unwrap(), "commented on OPS-142");
                assert_eq!(creates(&seen), 1);
                assert!(db.get_if_exists(&expired).await.unwrap().is_none());
                db.delete_if_exists(&created_key(&base), false, false)
                    .await
                    .unwrap();
            },
        );
        _ = std::fs::remove_dir_all(data_dir);
    }

    async fn setup_on_site(action: &str, issue_type_id: &str) -> Value {
        let (base, _) = jira_site(None, "").await;
        let mut req = setup_req("secret", None, &base, "ops@acme.com");
        req.action = action.into();
        req.project_key = "OPS".into();
        req.issue_type_id = issue_type_id.into();
        setup("default", req).await.unwrap()
    }

    #[test]
    fn issue_types_on_a_later_page_are_listed() {
        isolated(
            concat!(module_path!(), "::issue_types_on_a_later_page_are_listed"),
            &[("ZO_SSRF_ALLOW_LOOPBACK", "true")],
            || async {
                assert_eq!(
                    setup_on_site("issue_types", "").await,
                    json!({"issue_types": [
                        {"id": "10001", "name": "Task"},
                        {"id": "10004", "name": "Bug"},
                    ]})
                );
            },
        );
    }

    #[test]
    fn fields_on_a_later_page_are_read() {
        isolated(
            concat!(module_path!(), "::fields_on_a_later_page_are_read"),
            &[("ZO_SSRF_ALLOW_LOOPBACK", "true")],
            || async {
                assert_eq!(
                    setup_on_site("fields", "10004").await,
                    json!({
                        "has_labels": true,
                        "priorities": [],
                        "required_fields": [
                            {"id": "customfield_1", "name": "Notes", "kind": "text", "options": []},
                        ],
                    })
                );
            },
        );
    }
}
