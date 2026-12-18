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

//! `notifications/cancelled` stops the caller's in-flight read `tools/call` served by this node.
//! The transport is stateless, so a call is known by org, credentials, client session and id.

use std::{
    collections::HashMap,
    sync::{
        Arc, LazyLock, Mutex, OnceLock,
        atomic::{AtomicU64, Ordering},
    },
};

use futures_util::future::BoxFuture;
use serde_json::Value;
use sha2::{Digest, Sha256};
use tokio::{sync::Notify, task::futures::TaskLocalFuture};

tokio::task_local! {
    static SEARCH_TRACE_ID: String;
}

/// The search handlers take this header as the search's trace id.
pub(crate) const TRACE_ID_HEADER: &str = "x-openobserve-trace-id";

static IN_FLIGHT: LazyLock<Mutex<HashMap<CallKey, Vec<Entry>>>> = LazyLock::new(Default::default);
static NEXT_SERIAL: AtomicU64 = AtomicU64::new(0);
static SEARCH_CANCEL: OnceLock<SearchCancel> = OnceLock::new();

/// Stops the searches running under a trace id in an org; registered by the enterprise build.
pub type SearchCancel = fn(String, String) -> BoxFuture<'static, ()>;

/// A registered in-flight call; dropping it forgets the call.
#[derive(Debug)]
pub(crate) struct InFlight {
    key: CallKey,
    serial: u64,
    cancel: Arc<Notify>,
    trace_id: String,
    finished: bool,
}

impl InFlight {
    pub(crate) fn register(
        org_id: &str,
        auth_token: Option<&str>,
        session: Option<&str>,
        request_id: &Value,
    ) -> Self {
        let key = CallKey::new(org_id, auth_token, session, request_id);
        let serial = NEXT_SERIAL.fetch_add(1, Ordering::Relaxed);
        let cancel = Arc::new(Notify::new());
        let entry = Entry {
            serial,
            cancel: Arc::clone(&cancel),
        };
        lock().entry(key.clone()).or_default().push(entry);
        Self {
            key,
            serial,
            cancel,
            trace_id: config::ider::generate_trace_id(),
            finished: false,
        }
    }

    /// Resolves once the caller cancels this request.
    pub(crate) async fn cancelled(&self) {
        self.cancel.notified().await;
    }

    /// Runs `call` so the searches it sends carry this call's trace id.
    pub(crate) fn scope<F: std::future::Future>(&self, call: F) -> TaskLocalFuture<String, F> {
        SEARCH_TRACE_ID.scope(self.trace_id.clone(), call)
    }

    /// The call ended on its own, so its searches are done and nothing is stopped on drop.
    pub(crate) fn finish(&mut self) {
        self.finished = true;
    }
}

impl Drop for InFlight {
    fn drop(&mut self) {
        {
            let mut calls = lock();
            if let Some(entries) = calls.get_mut(&self.key) {
                entries.retain(|e| e.serial != self.serial);
                if entries.is_empty() {
                    calls.remove(&self.key);
                }
            }
        }
        if self.finished {
            return;
        }
        // Dropping the call leaves its search running in spawned tasks; only a cancel stops them.
        if let (Some(stop), Ok(runtime)) =
            (SEARCH_CANCEL.get(), tokio::runtime::Handle::try_current())
        {
            let trace_id = std::mem::take(&mut self.trace_id);
            runtime.spawn(stop(self.key.org_id.clone(), trace_id));
        }
    }
}

/// One client's request: ids are unique only per client, and clients can share credentials.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct CallKey {
    org_id: String,
    caller: [u8; 32],
    session: Option<String>,
    request_id: String,
}

impl CallKey {
    fn new(
        org_id: &str,
        auth_token: Option<&str>,
        session: Option<&str>,
        request_id: &Value,
    ) -> Self {
        Self {
            org_id: org_id.to_string(),
            caller: Sha256::digest(auth_token.unwrap_or_default().as_bytes()).into(),
            session: session.map(str::to_string),
            request_id: request_id.to_string(),
        }
    }
}

#[derive(Debug)]
struct Entry {
    serial: u64,
    cancel: Arc<Notify>,
}

/// Cancel the client's in-flight request `request_id`; false when none or more than one is running.
pub(crate) fn cancel(
    org_id: &str,
    auth_token: Option<&str>,
    session: Option<&str>,
    request_id: &Value,
) -> bool {
    let key = CallKey::new(org_id, auth_token, session, request_id);
    match lock().get(&key).map(Vec::as_slice) {
        // Clients never reuse a live id, so two live calls are clients this key cannot tell apart.
        Some([entry]) => {
            // `notify_one` keeps a permit, so a cancel that lands before the wait still counts.
            entry.cancel.notify_one();
            true
        }
        _ => false,
    }
}

/// Installs how a cancelled or abandoned read stops its search on every node.
pub fn set_search_cancel(stop: SearchCancel) {
    if SEARCH_CANCEL.set(stop).is_err() {
        log::warn!("[MCP] search cancel already set; keeping the first one");
    }
}

/// The trace id the current registered call sends its searches under.
pub(crate) fn search_trace_id() -> Option<String> {
    SEARCH_TRACE_ID.try_with(Clone::clone).ok()
}

fn lock() -> std::sync::MutexGuard<'static, HashMap<CallKey, Vec<Entry>>> {
    IN_FLIGHT
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use serde_json::json;

    use super::*;

    #[tokio::test]
    async fn only_the_same_caller_and_id_cancel_a_call() {
        let call = InFlight::register("acme", Some("Bearer a"), None, &json!(7));
        assert!(
            !cancel("acme", Some("Bearer b"), None, &json!(7)),
            "another caller"
        );
        assert!(
            !cancel("acme", Some("Bearer a"), None, &json!("7")),
            "a string id"
        );
        assert!(
            !cancel("other", Some("Bearer a"), None, &json!(7)),
            "another org"
        );
        assert!(cancel("acme", Some("Bearer a"), None, &json!(7)));
        tokio::time::timeout(Duration::from_millis(200), call.cancelled())
            .await
            .expect("the permit is kept for a wait that starts later");
        drop(call);
        assert!(
            !cancel("acme", Some("Bearer a"), None, &json!(7)),
            "forgotten"
        );
    }

    /// Two clients on one token reuse request ids; each keeps its own call and cancels only it.
    #[tokio::test]
    async fn clients_sharing_credentials_and_an_id_stay_apart() {
        let token = Some("Bearer shared");
        let a = InFlight::register("acme", token, Some("session-a"), &json!(1));
        let b = InFlight::register("acme", token, Some("session-b"), &json!(1));
        assert!(
            !cancel("acme", token, None, &json!(1)),
            "a client without the session"
        );
        assert!(cancel("acme", token, Some("session-b"), &json!(1)));
        tokio::time::timeout(Duration::from_millis(200), b.cancelled())
            .await
            .expect("b is cancelled");
        let a_waits = tokio::time::timeout(Duration::from_millis(100), a.cancelled()).await;
        assert!(a_waits.is_err(), "a keeps running");
        drop(b);
        assert!(
            cancel("acme", token, Some("session-a"), &json!(1)),
            "a is still known"
        );
    }

    #[tokio::test]
    async fn two_live_calls_under_one_key_cancel_neither() {
        let first = InFlight::register("acme", Some("Bearer twin"), None, &json!(3));
        let second = InFlight::register("acme", Some("Bearer twin"), None, &json!(3));
        assert!(!cancel("acme", Some("Bearer twin"), None, &json!(3)));
        for call in [&first, &second] {
            let waits = tokio::time::timeout(Duration::from_millis(100), call.cancelled()).await;
            assert!(waits.is_err(), "neither call is stopped");
        }
        drop(second);
        assert!(cancel("acme", Some("Bearer twin"), None, &json!(3)));
        tokio::time::timeout(Duration::from_millis(200), first.cancelled())
            .await
            .expect("the remaining call is cancelled");
    }

    #[tokio::test]
    async fn a_call_that_panics_is_forgotten() {
        let ended = tokio::spawn(async {
            let _call = InFlight::register("acme", Some("Bearer p"), None, &json!("boom"));
            panic!("tool failed");
        })
        .await;
        assert!(ended.is_err());
        assert!(!cancel("acme", Some("Bearer p"), None, &json!("boom")));
    }

    #[tokio::test]
    async fn an_older_call_with_a_reused_id_does_not_forget_the_newer_one() {
        let old = InFlight::register("acme", None, None, &json!("r1"));
        let new = InFlight::register("acme", None, None, &json!("r1"));
        drop(old);
        assert!(cancel("acme", None, None, &json!("r1")));
        tokio::time::timeout(Duration::from_millis(200), new.cancelled())
            .await
            .expect("the newer call is cancelled");
    }
}
