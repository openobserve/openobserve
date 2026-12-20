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

//! `GET /{org_id}/ai/events`: one SSE stream per browser that tells its tabs when the caller's AI
//! chat lists changed, by id and version only; every tab then reads the list itself.

use std::{
    collections::{BTreeMap, HashMap},
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};

use axum::{
    extract::{Path, Query},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use bytes::Bytes;
use infra::{db::get_orm_client_rw, table::ai_chat_user_versions};
use o2_enterprise::enterprise::ai::chat::registry;
use openobserve_core::ai_chat::{
    admission::resolve_owner,
    live::{self, ByeReason, LiveStream, Refusal, Signal, Trigger, Wire},
};
use serde::Deserialize;
use tokio::{
    sync::{mpsc, watch},
    time::sleep_until,
};

use super::error::{self, AiErrorCode, AiErrorEnvelope};

const STREAM_BUFFER: usize = 64;
/// Fallback reasons a client may report in `lr`; anything else is counted as `other`.
const FALLBACK_REASONS: [&str; 11] = [
    "no_hello",
    "early_close",
    "h1",
    "no_locks",
    "degraded",
    "cap",
    "draining",
    "disabled",
    "old_cluster",
    "org_refused",
    "errors",
];
const FALLBACK_LOG_EVERY: Duration = Duration::from_secs(3_600);
const FALLBACK_LOG_MAX_KEYS: usize = 10_000;

/// When each `org/user/reason` fallback was last logged on this node.
static FALLBACK_LOGGED: LazyLock<Mutex<HashMap<String, Instant>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

#[derive(Debug, Deserialize)]
pub struct EventsParams {
    /// More organizations to follow on the same stream, comma separated.
    pub orgs: Option<String>,
}

/// A running stream: the bus registration and the versions last sent per org.
struct Session {
    stream: LiveStream,
    owner: String,
    versions: BTreeMap<String, i64>,
    lifetime: Duration,
}

/// What woke the stream's loop.
enum Step {
    Woken,
    Signal(Signal),
    Reread,
    Health(live::LiveHealth),
    Keepalive,
    Expired,
}

/// StreamAiChatEvents
#[utoipa::path(
    get,
    path = "/{org_id}/ai/events",
    context_path = "/api",
    tag = "AI",
    operation_id = "StreamAiChatEvents",
    summary = "Follow changes to the caller's AI chat lists",
    description = "Server-sent events, each one `data:` line of JSON with `v: 1` and a kind `k`. \
                   `hello` comes first with the caller's list version per organization \
                   (`versions`), the organizations refused (`refused`), the stream's lifetime \
                   (`max_age_s`) and `degraded`. Then `chat` (`org`, `version`, `hint`), \
                   `version` (`org`, `version`), `ctl` (`state`: `degraded` or `healthy`) and \
                   finally `bye` (`retry_ms`, `reason`: `max_age`, `drain` or `signed_out`). \
                   Messages carry ids and versions only: read the list to see a change. A comment \
                   line is sent every 15 s. `orgs` adds up to 7 organizations the caller may \
                   list chats in. 429 `rate_limited` carries `scope`: `admission` (retry after \
                   `Retry-After`) or `cap` (poll instead). 503 `error_code: draining` means \
                   reconnect after `Retry-After`; 503 `error_code: live_sync_disabled` carries \
                   `reason` (`flag`, `namespace` or `old_cluster`). Requires chat persistence.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("orgs" = Option<String>, Query, description = "Up to 7 more organizations, comma separated"),
    ),
    responses(
        (status = 200, description = "The caller's chat-list events", content_type = "text/event-stream", body = String),
        (status = 404, description = "Chat persistence off (`not_enabled`)", body = Object),
        (status = 429, description = "Connect rate (`scope: admission`) or stream cap (`scope: cap`)", body = Object),
        (status = 503, description = "Draining, or live sync off on this server", body = Object),
    ),
    extensions(("x-o2-ratelimit" = json!({"module": "AI", "operation": "get"})), ("x-o2-mcp" = json!({"enabled": false})))
)]
pub async fn events(
    Path(org_id): Path<String>,
    Query(params): Query<EventsParams>,
    in_req: axum::extract::Request,
) -> Response {
    let Some(user_email) = super::chats::user_email(&in_req) else {
        return error::session_expired("Unauthorized");
    };
    if !o2_enterprise::enterprise::ai::chat::is_enabled() {
        return super::chats::history_not_enabled();
    }
    if live::is_draining() {
        live::count_close("drain");
        return draining();
    }
    if let Some(reason) = disabled_reason().await {
        return disabled(reason);
    }
    let owner = match resolve_owner(&user_email).await {
        Ok(owner) => owner,
        Err(e) => return super::chats::admit_error_response(e),
    };
    let (extra, mut refused) = split_orgs(&org_id, params.orgs.as_deref());
    let mut orgs = vec![org_id];
    for org in extra {
        // The path org passed the middleware; each added one must pass the list route's check.
        match super::capabilities::try_may(&org, &user_email, &["ai", "chats"], "GET").await {
            Ok(true) => orgs.push(org),
            Ok(false) => refused.push(org),
            Err(err) => {
                return openobserve_core::authz::unavailable::unavailable_response(
                    openobserve_core::authz::unavailable::SITE_PERMISSION_CHECK,
                    err,
                );
            }
        }
    }
    let auth_handle = super::chats::login_key(in_req.headers())
        .map(|login| registry::auth_session_handle(&login));
    let stream = match live::open(&owner, auth_handle, orgs.len()) {
        Ok(stream) => stream,
        Err(refusal) => return refusal_response(refusal),
    };
    let mut health = live::health();
    let (session, degraded) = match attach(stream, &owner, &orgs, &mut health).await {
        Ok(attached) => attached,
        Err(resp) => return resp,
    };
    let hello = Wire::Hello {
        versions: session.versions.clone(),
        refused,
        max_age_s: session.lifetime.as_secs(),
        degraded,
    };
    let (tx, rx) = mpsc::channel::<Bytes>(STREAM_BUFFER);
    tokio::spawn(serve(session, hello, health, tx));
    let body = futures::stream::unfold(rx, |mut rx| async move {
        rx.recv()
            .await
            .map(|chunk| (Ok::<_, std::convert::Infallible>(chunk), rx))
    });
    super::chat::sse_response(axum::body::Body::from_stream(body))
}

/// Why live sync is off on this node, if it is: `flag`, `namespace` or `old_cluster`.
pub(super) async fn disabled_reason() -> Option<&'static str> {
    if !live::flag_on() {
        return Some("flag");
    }
    if !live::namespace_ok() {
        return Some("namespace");
    }
    // An older node writes no bump and publishes nothing, so a stream would miss its changes.
    let now = config::utils::time::now_micros();
    if !super::chats::conditional_reads_allowed(now).await {
        return Some("old_cluster");
    }
    None
}

/// Counts a client's reported fallback reason, and logs it once an hour per user and reason.
pub(super) fn note_fallback(org_id: &str, owner: &str, raw: &str) {
    let reason = clamp_reason(raw);
    config::metrics::AI_LIVE_FALLBACK_TOTAL
        .with_label_values(&[reason])
        .inc();
    let key = format!("{org_id}/{owner}/{reason}");
    let now = Instant::now();
    let mut logged = FALLBACK_LOGGED.lock().unwrap_or_else(|e| e.into_inner());
    if logged.len() >= FALLBACK_LOG_MAX_KEYS {
        logged.retain(|_, at| now.duration_since(*at) < FALLBACK_LOG_EVERY);
        if logged.len() >= FALLBACK_LOG_MAX_KEYS && !logged.contains_key(&key) {
            return;
        }
    }
    let due = logged
        .get(&key)
        .is_none_or(|at| now.duration_since(*at) >= FALLBACK_LOG_EVERY);
    if due {
        logged.insert(key, now);
        log::info!("[AI-LIVE] {org_id}/{owner} polls the chat list in fallback: {reason}");
    }
}

fn clamp_reason(raw: &str) -> &'static str {
    FALLBACK_REASONS
        .iter()
        .find(|reason| **reason == raw)
        .copied()
        .unwrap_or("other")
}

/// The extra orgs to check, in order and without repeats, and those past the cap, refused.
fn split_orgs(path_org: &str, raw: Option<&str>) -> (Vec<String>, Vec<String>) {
    let mut seen = vec![path_org.to_string()];
    let mut extra = Vec::new();
    let mut refused = Vec::new();
    for org in raw.unwrap_or_default().split(',').map(str::trim) {
        if org.is_empty() || seen.iter().any(|s| s == org) {
            continue;
        }
        seen.push(org.to_string());
        if extra.len() + 1 < live::MAX_ORGS_PER_STREAM {
            extra.push(org.to_string());
        } else {
            refused.push(org.to_string());
        }
    }
    (extra, refused)
}

/// Subscribes every org, then reads each version on the primary; `true` when a subscribe failed.
async fn attach(
    stream: LiveStream,
    owner: &str,
    orgs: &[String],
    health: &mut watch::Receiver<live::LiveHealth>,
) -> Result<(Session, bool), Response> {
    // Marks the snapshot seen on the receiver `run` keeps, so a later change still reaches it.
    let mut degraded = health.borrow_and_update().degraded;
    for org in orgs {
        degraded |= !stream.attach(org, owner).await;
    }
    let mut versions = BTreeMap::new();
    for org in orgs {
        match ai_chat_user_versions::get_with(get_orm_client_rw().await, org, owner).await {
            Ok(version) => versions.insert(org.clone(), version),
            Err(e) => {
                log::error!("[AI-LIVE] cannot read the list version of {org}/{owner}: {e}");
                return Err(error::history_unavailable(
                    "Chat history is unavailable; please retry",
                ));
            }
        };
    }
    let session = Session {
        stream,
        owner: owner.to_string(),
        versions,
        lifetime: live::lifetime(),
    };
    Ok((session, degraded))
}

async fn serve(
    mut session: Session,
    hello: Wire,
    health: watch::Receiver<live::LiveHealth>,
    tx: mpsc::Sender<Bytes>,
) {
    let reason = run(&mut session, hello, health, &tx).await;
    live::count_close(reason);
}

/// Writes the stream until it ends; returns the close reason for the metric.
async fn run(
    session: &mut Session,
    hello: Wire,
    mut health: watch::Receiver<live::LiveHealth>,
    tx: &mpsc::Sender<Bytes>,
) -> &'static str {
    if !write(tx, hello.encode()).await {
        return "client";
    }
    let start = tokio::time::Instant::now();
    let deadline = start + session.lifetime;
    let mut attach_reread = Some(start + live::ATTACH_REREAD_DELAY);
    let mut keepalive = tokio::time::interval_at(start + live::KEEPALIVE, live::KEEPALIVE);
    loop {
        // A steady event flow can starve the timer branches below; the lifetime still holds.
        if tokio::time::Instant::now() >= deadline {
            let _ = write(tx, bye(ByeReason::MaxAge, 0)).await;
            return "max_age";
        }
        let pending = session
            .stream
            .shared
            .next_reread()
            .map(tokio::time::Instant::from_std);
        let wake = [attach_reread, pending].into_iter().flatten().min();
        let step = tokio::select! {
            biased;
            _ = session.stream.shared.notified() => Step::Woken,
            signal = session.stream.rx.recv() => match signal {
                Some(signal) => Step::Signal(signal),
                None => return "error",
            },
            _ = sleep_until(wake.unwrap_or(deadline)), if wake.is_some() => Step::Reread,
            changed = health.changed() => match changed {
                Ok(()) => Step::Health(*health.borrow_and_update()),
                Err(_) => return "error",
            },
            _ = keepalive.tick() => Step::Keepalive,
            _ = sleep_until(deadline) => Step::Expired,
        };
        let (chunks, end) = match step {
            Step::Woken => match session.stream.shared.take_bye() {
                Some((reason, retry_ms)) => (vec![bye(reason, retry_ms)], Some(reason.label())),
                None => (Vec::new(), None),
            },
            Step::Signal(Signal::Event { event, sent_at }) => {
                let known = session.versions.entry(event.org.clone()).or_default();
                *known = (*known).max(event.version);
                live::count_sent(sent_at);
                (vec![Wire::of_event(&event).encode()], None)
            }
            Step::Reread => {
                let now = tokio::time::Instant::now();
                let trigger = if attach_reread.is_some_and(|at| at <= now) {
                    attach_reread = None;
                    Some(Trigger::Attach)
                } else {
                    session.stream.shared.take_due_reread(now.into_std())
                };
                match trigger {
                    Some(trigger) => (reread(session, trigger).await, None),
                    None => (Vec::new(), None),
                }
            }
            Step::Health(health) => (vec![Wire::health(health).encode()], None),
            Step::Keepalive => (vec![Bytes::from_static(live::KEEPALIVE_MESSAGE)], None),
            Step::Expired => (vec![bye(ByeReason::MaxAge, 0)], Some("max_age")),
        };
        for chunk in chunks {
            if !write(tx, chunk).await {
                return "client";
            }
        }
        if let Some(reason) = end {
            return reason;
        }
    }
}

/// A client that leaves a full buffer unread for a keepalive period is gone.
async fn write(tx: &mpsc::Sender<Bytes>, chunk: Bytes) -> bool {
    matches!(
        tokio::time::timeout(live::KEEPALIVE, tx.send(chunk)).await,
        Ok(Ok(()))
    )
}

/// Re-reads every org's version on the primary; a moved one is sent as `version`.
async fn reread(session: &mut Session, trigger: Trigger) -> Vec<Bytes> {
    let mut chunks = Vec::new();
    for (org, known) in session.versions.iter_mut() {
        let read = ai_chat_user_versions::get_with(get_orm_client_rw().await, org, &session.owner);
        match read.await {
            Ok(version) if version != *known => {
                *known = version;
                let moved = Wire::Version {
                    org: org.clone(),
                    version,
                };
                chunks.push(moved.encode());
            }
            Ok(_) => {}
            Err(e) => log::warn!("[AI-LIVE] cannot re-read the list version of {org}: {e}"),
        }
    }
    live::count_reread(trigger, !chunks.is_empty());
    chunks
}

fn bye(reason: ByeReason, retry_ms: u64) -> Bytes {
    Wire::Bye {
        retry_ms,
        reason: reason.label(),
    }
    .encode()
}

fn draining() -> Response {
    AiErrorEnvelope::new(
        AiErrorCode::HistoryUnavailable,
        "This server is shutting down; reconnect",
    )
    .legacy_code("draining")
    .retry_after(Some(1))
    .into_response()
}

fn disabled(reason: &'static str) -> Response {
    AiErrorEnvelope::new(AiErrorCode::NotEnabled, "Live sync is off on this server")
        .status(StatusCode::SERVICE_UNAVAILABLE)
        .retryable(false)
        .legacy_code("live_sync_disabled")
        .with("reason", reason)
        .into_response()
}

fn refusal_response(refusal: Refusal) -> Response {
    match refusal {
        Refusal::Draining => draining(),
        Refusal::SignedOut => error::session_expired("Signed out"),
        Refusal::Cap => AiErrorEnvelope::new(
            AiErrorCode::RateLimited,
            "Too many live streams are open; the list is polled instead",
        )
        .legacy_code("rate_limited")
        .with("scope", "cap")
        .into_response(),
        Refusal::Admission { retry_after_secs } => AiErrorEnvelope::new(
            AiErrorCode::RateLimited,
            "Too many live streams are starting; please retry in a moment",
        )
        .legacy_code("rate_limited")
        .with("scope", "admission")
        .retry_after(Some(retry_after_secs))
        .into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extra_orgs_skip_the_path_org_and_repeats_and_stop_at_seven() {
        let (extra, refused) = split_orgs("a", Some("b, a,,c,b"));
        assert_eq!(extra, vec!["b", "c"]);
        assert!(refused.is_empty());
        let many = "o1,o2,o3,o4,o5,o6,o7,o8,o9";
        let (extra, refused) = split_orgs("a", Some(many));
        assert_eq!(extra.len(), live::MAX_ORGS_PER_STREAM - 1);
        assert_eq!(refused, vec!["o8", "o9"]);
        assert_eq!(split_orgs("a", None), (vec![], vec![]));
    }

    #[test]
    fn fallback_reasons_are_clamped_to_the_known_set() {
        assert_eq!(clamp_reason("h1"), "h1");
        assert_eq!(clamp_reason("org_refused"), "org_refused");
        assert_eq!(clamp_reason("<script>"), "other");
        assert_eq!(clamp_reason(""), "other");
    }

    async fn body_of(resp: Response) -> serde_json::Value {
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    #[tokio::test]
    async fn refusals_tell_the_client_whether_to_wait_or_poll() {
        let admission = refusal_response(Refusal::Admission {
            retry_after_secs: 3,
        });
        assert_eq!(admission.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(admission.headers()["retry-after"], "3");
        assert_eq!(body_of(admission).await["scope"], "admission");
        let cap = refusal_response(Refusal::Cap);
        assert_eq!(cap.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(body_of(cap).await["scope"], "cap");
        let drain = refusal_response(Refusal::Draining);
        assert_eq!(drain.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(drain.headers()["retry-after"], "1");
        assert_eq!(body_of(drain).await["error_code"], "draining");
        let off = disabled("old_cluster");
        assert_eq!(off.status(), StatusCode::SERVICE_UNAVAILABLE);
        let body = body_of(off).await;
        assert_eq!(body["error_code"], "live_sync_disabled");
        assert_eq!(body["reason"], "old_cluster");
    }
}
