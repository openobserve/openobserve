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

//! `notifications/cancelled` stops the caller's in-flight `tools/call` with that request id.
//! The transport is stateless, so a call is known by org, credentials, client session and id.

use std::{
    collections::HashMap,
    sync::{
        Arc, LazyLock, Mutex,
        atomic::{AtomicU64, Ordering},
    },
};

use serde_json::Value;
use sha2::{Digest, Sha256};
use tokio::sync::Notify;

static IN_FLIGHT: LazyLock<Mutex<HashMap<CallKey, Entry>>> = LazyLock::new(Default::default);
static NEXT_SERIAL: AtomicU64 = AtomicU64::new(0);

/// A registered in-flight call; dropping it forgets the call.
#[derive(Debug)]
pub(crate) struct InFlight {
    key: CallKey,
    serial: u64,
    cancel: Arc<Notify>,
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
        lock().insert(key.clone(), entry);
        Self {
            key,
            serial,
            cancel,
        }
    }

    /// Resolves once the caller cancels this request.
    pub(crate) async fn cancelled(&self) {
        self.cancel.notified().await;
    }
}

impl Drop for InFlight {
    fn drop(&mut self) {
        let mut calls = lock();
        // A reused id may have registered a newer call under the same key.
        if calls
            .get(&self.key)
            .is_some_and(|e| e.serial == self.serial)
        {
            calls.remove(&self.key);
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

/// Cancel the client's in-flight request `request_id`; false when none is running.
pub(crate) fn cancel(
    org_id: &str,
    auth_token: Option<&str>,
    session: Option<&str>,
    request_id: &Value,
) -> bool {
    let key = CallKey::new(org_id, auth_token, session, request_id);
    match lock().get(&key) {
        Some(entry) => {
            // `notify_one` keeps a permit, so a cancel that lands before the wait still counts.
            entry.cancel.notify_one();
            true
        }
        None => false,
    }
}

fn lock() -> std::sync::MutexGuard<'static, HashMap<CallKey, Entry>> {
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
