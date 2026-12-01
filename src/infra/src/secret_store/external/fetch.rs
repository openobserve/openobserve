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
    sync::{Arc, LazyLock, OnceLock},
    time::{Duration, Instant},
};

use config::meta::secret_store::{
    SecretErrorCode, SecretValue,
    external::{ExternalSecretBackend, FetchError, Pointer, ResolvedIdentity},
};
use parking_lot::Mutex;
use sea_orm::ConnectionTrait;

use super::{
    limits, lookup_backend,
    readiness::{self, ReadyBackend},
};

const AUTH_REFETCH_COOLDOWN: Duration = Duration::from_secs(60);

static FETCH_OBSERVER: OnceLock<fn(&FetchEvent<'_>)> = OnceLock::new();
static AUTH_REFETCHES: LazyLock<AuthRefetches> = LazyLock::new(AuthRefetches::default);

/// The secret value revision one provider fetch serves.
#[derive(Clone, Copy)]
pub(crate) struct FetchTarget<'a> {
    pub org_id: &'a str,
    pub secret_id: &'a str,
    pub value_rev: &'a str,
}

/// One provider fetch attempt; carries no value, length or provider text.
pub struct FetchEvent<'a> {
    pub org_id: &'a str,
    pub secret_id: &'a str,
    pub backend_id: &'a str,
    pub backend_rev: &'a str,
    pub identity_rev: &'a str,
    pub value_rev: &'a str,
    pub locator: &'a str,
    pub outcome: &'static str,
    pub code: &'static str,
    /// `auth_refetch` for the first fetch after a downstream 401/403 allowed a refetch, else
    /// `send`.
    pub trigger: &'static str,
    pub duration: Duration,
}

/// Per-secret auth refetch cooldowns; the flag marks a refetch no fetch has reached the provider
/// for yet.
#[derive(Default)]
struct AuthRefetches(Mutex<HashMap<(String, String), (Instant, bool)>>);

impl AuthRefetches {
    fn allow(&self, org_id: &str, secret_id: &str, now: Instant) -> bool {
        let mut refetches = self.0.lock();
        refetches.retain(|_, (at, _)| now.saturating_duration_since(*at) < AUTH_REFETCH_COOLDOWN);
        let key = (org_id.to_string(), secret_id.to_string());
        if refetches.contains_key(&key) {
            return false;
        }
        refetches.insert(key, (now, true));
        true
    }

    fn trigger(&self, target: FetchTarget<'_>, consume: bool) -> &'static str {
        let mut refetches = self.0.lock();
        let key = (target.org_id.to_string(), target.secret_id.to_string());
        match refetches.get_mut(&key) {
            Some((_, pending)) if *pending => {
                *pending = !consume;
                "auth_refetch"
            }
            _ => "send",
        }
    }

    /// Only a fetch that reaches the provider consumes the auth refetch trigger; one refused a
    /// queue slot, a permit or by the circuit leaves it for the fetch that does.
    async fn fetch_through(
        &self,
        target: FetchTarget<'_>,
        limits: &limits::Limits,
        provider: &dyn ExternalSecretBackend,
        pointer: &Pointer,
        identity: &ResolvedIdentity,
    ) -> (Result<SecretValue, FetchError>, &'static str) {
        let _capacity = match limits.enter() {
            Ok(permit) => permit,
            Err(err) => return (Err(err), self.trigger(target, false)),
        };
        let mut trigger = None;
        let result = limits
            .fetch(provider, pointer, identity, || {
                trigger.get_or_insert_with(|| self.trigger(target, true));
            })
            .await;
        let trigger = trigger.unwrap_or_else(|| self.trigger(target, false));
        (result, trigger)
    }
}

/// Fetches from the provider on every call; a value fetched while the backend or its identity
/// changed is refused.
pub(crate) async fn fetch_in<C: ConnectionTrait>(
    conn: &C,
    target: FetchTarget<'_>,
    ready: &ReadyBackend,
    pointer: &Pointer,
) -> Result<Arc<SecretValue>, SecretErrorCode> {
    let provider = lookup_backend(ready.kind);
    let identity = (ready.backend.backend_rev.as_str(), &ready.identity);
    let value = fetch(target, identity, pointer, provider.as_ref()).await?;
    let current = readiness::ready_in(conn, target.org_id, &pointer.backend_id).await?;
    if current.backend.backend_rev != ready.backend.backend_rev
        || current.identity != ready.identity
    {
        return Err(SecretErrorCode::SecretUnavailable);
    }
    Ok(Arc::new(value))
}

/// After a downstream 401/403, true at most once per 60 s per secret; the next provider fetch of
/// that secret is audited as `auth_refetch`.
pub fn allow_auth_refetch(org_id: &str, secret_id: &str) -> bool {
    AUTH_REFETCHES.allow(org_id, secret_id, Instant::now())
}

/// The audit layer registers once per process; fetches before registration are not audited.
pub fn set_fetch_observer(observer: fn(&FetchEvent<'_>)) {
    let _ = FETCH_OBSERVER.set(observer);
}

async fn fetch(
    target: FetchTarget<'_>,
    (backend_rev, identity): (&str, &ResolvedIdentity),
    pointer: &Pointer,
    provider: &dyn ExternalSecretBackend,
) -> Result<SecretValue, SecretErrorCode> {
    let started = Instant::now();
    let limits = limits::for_backend(target.org_id, &pointer.backend_id);
    let (result, trigger) = AUTH_REFETCHES
        .fetch_through(target, &limits, provider, pointer, identity)
        .await;
    let (outcome, code) = match &result {
        Ok(_) => ("ok", "ok"),
        Err(err) => (err.class(), err.reason()),
    };
    if let Some(observer) = FETCH_OBSERVER.get() {
        observer(&FetchEvent {
            org_id: target.org_id,
            secret_id: target.secret_id,
            backend_id: &pointer.backend_id,
            backend_rev,
            identity_rev: &identity.identity_rev(),
            value_rev: target.value_rev,
            locator: &pointer.locator,
            outcome,
            code,
            trigger,
            duration: started.elapsed(),
        });
    }
    result.map_err(|_| SecretErrorCode::SecretUnavailable)
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use config::meta::secret_store::external::{BackendKind, FetchBudget, VersionSelector};

    use super::*;

    struct Counting {
        calls: AtomicUsize,
        denied: bool,
    }

    #[async_trait::async_trait]
    impl ExternalSecretBackend for Counting {
        fn kind(&self) -> BackendKind {
            BackendKind::AwsSm
        }

        async fn fetch(
            &self,
            _: &Pointer,
            _: &ResolvedIdentity,
            _: &FetchBudget,
        ) -> Result<SecretValue, FetchError> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            if self.denied {
                return Err(FetchError::Denied { reason: "auth" });
            }
            Ok(SecretValue::new("v".into()))
        }
    }

    fn counting(denied: bool) -> Counting {
        Counting {
            calls: AtomicUsize::new(0),
            denied,
        }
    }

    fn pointer() -> Pointer {
        Pointer {
            backend_id: config::ider::ksuid(),
            locator: "loc".into(),
            version_selector: VersionSelector::Latest,
            json_key: None,
        }
    }

    fn identity() -> ResolvedIdentity {
        ResolvedIdentity::Static {
            credential_rev: "rev".into(),
        }
    }

    #[tokio::test]
    async fn every_fetch_reaches_the_provider_and_is_observed() {
        type Seen = (String, &'static str, &'static str, &'static str);
        static SEEN: Mutex<Vec<Seen>> = Mutex::new(Vec::new());
        fn record(event: &FetchEvent<'_>) {
            SEEN.lock().push((
                event.secret_id.to_string(),
                event.outcome,
                event.code,
                event.trigger,
            ));
        }
        set_fetch_observer(record);
        let secret_id = config::ider::ksuid();
        let target = FetchTarget {
            org_id: "org",
            secret_id: &secret_id,
            value_rev: "v",
        };
        let (pointer, identity) = (pointer(), identity());
        let provider = counting(false);
        for _ in 0..2 {
            let value = fetch(target, ("r", &identity), &pointer, &provider).await;
            assert_eq!(value.unwrap().as_str(), "v");
        }
        assert_eq!(
            provider.calls.load(Ordering::SeqCst),
            2,
            "a second fetch was served without the provider"
        );
        assert!(allow_auth_refetch("org", &secret_id));
        let denied = counting(true);
        let refused = fetch(target, ("r", &identity), &pointer, &denied).await;
        assert!(matches!(refused, Err(SecretErrorCode::SecretUnavailable)));
        let seen: Vec<_> = SEEN
            .lock()
            .iter()
            .filter(|e| e.0 == secret_id)
            .map(|e| (e.1, e.2, e.3))
            .collect();
        assert_eq!(
            seen,
            vec![
                ("ok", "ok", "send"),
                ("ok", "ok", "send"),
                ("denied", "auth", "auth_refetch")
            ]
        );
    }

    #[tokio::test]
    async fn a_fetch_refused_locally_keeps_the_auth_refetch_trigger() {
        let refetches = AuthRefetches::default();
        let target = FetchTarget {
            org_id: "org",
            secret_id: "s",
            value_rev: "v",
        };
        assert!(refetches.allow("org", "s", Instant::now()));
        let provider = counting(false);
        let (pointer, identity) = (pointer(), identity());
        macro_rules! through {
            ($limits:expr) => {
                refetches
                    .fetch_through(target, $limits, &provider, &pointer, &identity)
                    .await
            };
        }

        let queued = limits::Limits::new(Instant::now());
        let _full = queued.fill_queue();
        let (result, trigger) = through!(&queued);
        assert!(result.is_err());
        assert_eq!(trigger, "auth_refetch");

        let open = limits::Limits::new(Instant::now());
        open.open_circuit();
        let (result, trigger) = through!(&open);
        assert!(result.is_err());
        assert_eq!(trigger, "auth_refetch");
        assert_eq!(provider.calls.load(Ordering::SeqCst), 0);

        let limits = limits::Limits::new(Instant::now());
        let (result, trigger) = through!(&limits);
        assert!(result.is_ok());
        assert_eq!(
            trigger, "auth_refetch",
            "a locally refused fetch consumed the trigger"
        );
        assert_eq!(through!(&limits).1, "send");
        assert_eq!(provider.calls.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn auth_refetch_is_allowed_once_per_secret_per_cooldown() {
        let refetches = AuthRefetches::default();
        let now = Instant::now();
        assert!(refetches.allow("org", "s", now));
        assert!(!refetches.allow("org", "s", now + Duration::from_secs(59)));
        assert!(refetches.allow("org", "t", now));
        assert!(refetches.allow("org", "s", now + AUTH_REFETCH_COOLDOWN));
    }
}
