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
    sync::{Arc, OnceLock},
    time::{Duration, Instant},
};

use config::meta::secret_store::{
    SecretErrorCode, SecretValue,
    external::{ExternalSecretBackend, Pointer, ResolvedIdentity},
};
use sea_orm::ConnectionTrait;

use super::{
    limits, lookup_backend,
    readiness::{self, ReadyBackend},
};

static FETCH_OBSERVER: OnceLock<fn(&FetchEvent<'_>)> = OnceLock::new();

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
    pub duration: Duration,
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
    let result = match limits.enter() {
        Ok(_capacity) => limits.fetch(provider, pointer, identity).await,
        Err(err) => Err(err),
    };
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
            duration: started.elapsed(),
        });
    }
    result.map_err(|_| SecretErrorCode::SecretUnavailable)
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use config::meta::secret_store::external::{
        BackendKind, FetchBudget, FetchError, VersionSelector,
    };
    use parking_lot::Mutex;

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
        type Seen = (String, &'static str, &'static str);
        static SEEN: Mutex<Vec<Seen>> = Mutex::new(Vec::new());
        fn record(event: &FetchEvent<'_>) {
            SEEN.lock()
                .push((event.secret_id.to_string(), event.outcome, event.code));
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
        let denied = counting(true);
        let refused = fetch(target, ("r", &identity), &pointer, &denied).await;
        assert!(matches!(refused, Err(SecretErrorCode::SecretUnavailable)));
        let seen: Vec<_> = SEEN
            .lock()
            .iter()
            .filter(|e| e.0 == secret_id)
            .map(|e| (e.1, e.2))
            .collect();
        assert_eq!(seen, vec![("ok", "ok"), ("ok", "ok"), ("denied", "auth")]);
    }
}
