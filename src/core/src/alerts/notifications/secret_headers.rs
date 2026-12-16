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

//! `{{secrets.NAME}}` refs in a destination's header values and, on an alert destination, its
//! metadata values, resolved for one send. Text without `{{secrets.` never reaches the store.

use std::{borrow::Cow, sync::Arc};

use config::meta::{
    destinations::{DestinationType, Endpoint},
    secret_refs::mentions_secrets,
};
use infra::redact::Redactor;

tokio::task_local! {
    /// The values of the send in flight, so a sender's own log lines can hide them.
    static SENT_VALUES: Arc<Redactor>;
}

/// A destination ref refused at send or test time; holds the store's error code.
#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
#[error("a {{{{secrets.NAME}}}} reference in a destination can't be used ({0})")]
pub struct SecretRefused(pub &'static str);

impl SecretRefused {
    /// Only a provider that was down or throttled may answer on a retry.
    pub fn is_retryable(self) -> bool {
        matches!(
            self.0,
            "fetch_failed:unavailable" | "fetch_failed:throttled"
        )
    }
}

/// `endpoint` of pipeline destination `name` with each header ref resolved, and the redactor of
/// the fetched values; `None` when no header holds a ref.
pub async fn resolve(
    org: &str,
    name: &str,
    endpoint: &Endpoint,
) -> Result<Option<(Endpoint, Redactor)>, SecretRefused> {
    if !has_refs(endpoint) {
        return Ok(None);
    }
    #[cfg(feature = "enterprise")]
    {
        use o2_enterprise::enterprise::alerts::destination_refs::{self, Fields};
        destination_refs::resolve(org, name, endpoint, Fields::Headers)
            .await
            .map_err(|e| SecretRefused(e.as_str()))
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, name);
        Ok(None)
    }
}

/// [`resolve`] for alert destination `name`, whose metadata refs resolve too.
pub async fn resolve_alert(
    org: &str,
    name: &str,
    endpoint: &Endpoint,
) -> Result<Option<(Endpoint, Redactor)>, SecretRefused> {
    if !has_alert_refs(endpoint) {
        return Ok(None);
    }
    #[cfg(feature = "enterprise")]
    {
        use o2_enterprise::enterprise::alerts::destination_refs::{self, Fields};
        destination_refs::resolve(org, name, endpoint, Fields::HeadersAndMetadata)
            .await
            .map_err(|e| SecretRefused(e.as_str()))
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, name);
        Ok(None)
    }
}

/// [`resolve_alert`] for a destination type; only an HTTP one has refs.
pub async fn resolve_type(
    org: &str,
    name: &str,
    dest_type: &DestinationType,
) -> Result<Option<(DestinationType, Redactor)>, SecretRefused> {
    let DestinationType::Http(endpoint) = dest_type else {
        return Ok(None);
    };
    Ok(resolve_alert(org, name, endpoint)
        .await?
        .map(|(endpoint, redactor)| (DestinationType::Http(endpoint), redactor)))
}

/// Decision D3: alert endpoint text sent on `user`'s request passes the save-time check, rolled
/// back, before anything is fetched. `name` is the saved row it came from, or empty.
pub async fn check_unsent(
    org: &str,
    user: &str,
    name: &str,
    dest_type: &DestinationType,
) -> Result<(), SecretRefused> {
    let DestinationType::Http(endpoint) = dest_type else {
        return Ok(());
    };
    if !has_alert_refs(endpoint) {
        return Ok(());
    }
    #[cfg(feature = "enterprise")]
    {
        o2_enterprise::enterprise::alerts::destination_refs::validate_unsaved(
            org, user, name, endpoint,
        )
        .await
        .map_err(|e| SecretRefused(e.as_str()))
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, user, name);
        Ok(())
    }
}

/// Runs `send` on `dest_type` with its header refs resolved and hides the fetched values in what
/// it returns.
pub async fn send_resolved(
    org: &str,
    name: &str,
    dest_type: &DestinationType,
    send: impl AsyncFnOnce(&DestinationType) -> anyhow::Result<String>,
) -> anyhow::Result<String> {
    match resolve_type(org, name, dest_type).await? {
        None => send(dest_type).await,
        Some((resolved, redactor)) => {
            let redactor = Arc::new(redactor);
            redacted(&redactor, scoped(&redactor, send(&resolved)).await)
        }
    }
}

/// [`send_resolved`] for an alert endpoint.
pub async fn send_endpoint(
    org: &str,
    name: &str,
    endpoint: &Endpoint,
    send: impl AsyncFnOnce(&Endpoint) -> anyhow::Result<String>,
) -> anyhow::Result<String> {
    match resolve_alert(org, name, endpoint).await? {
        None => send(endpoint).await,
        Some((resolved, redactor)) => {
            let redactor = Arc::new(redactor);
            redacted(&redactor, scoped(&redactor, send(&resolved)).await)
        }
    }
}

/// Runs `send` with `redactor`'s values hidden from every [`loggable`] text inside it.
pub async fn scoped<T>(redactor: &Arc<Redactor>, send: impl Future<Output = T>) -> T {
    SENT_VALUES.scope(redactor.clone(), send).await
}

/// `text` for a sender's log line: the values of the send in flight are hidden.
pub fn loggable(text: &str) -> Cow<'_, str> {
    SENT_VALUES
        .try_with(|redactor| Cow::Owned(redactor.redact(text)))
        .unwrap_or(Cow::Borrowed(text))
}

/// Whether `text` holds a value of the send in flight.
pub fn holds_sent_value(text: &str) -> bool {
    SENT_VALUES
        .try_with(|redactor| redactor.redact(text) != text)
        .unwrap_or(false)
}

/// `result` with every fetched value hidden; an error keeps its type when it shows none.
pub fn redacted(redactor: &Redactor, result: anyhow::Result<String>) -> anyhow::Result<String> {
    match result {
        Ok(text) => Ok(redactor.redact(&text)),
        Err(e) => {
            let text = format!("{e:#}");
            let hidden = redactor.redact(&text);
            if hidden == text {
                Err(e)
            } else {
                Err(anyhow::anyhow!(hidden))
            }
        }
    }
}

fn has_refs(endpoint: &Endpoint) -> bool {
    endpoint
        .headers
        .iter()
        .flatten()
        .any(|(_, text)| mentions_secrets(text))
}

fn has_alert_refs(endpoint: &Endpoint) -> bool {
    has_refs(endpoint)
        || endpoint
            .metadata
            .values()
            .any(|text| mentions_secrets(text))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacted_hides_values_and_keeps_a_clean_error_typed() {
        let redactor = Redactor::for_attempt(["key-1234"]);
        let echoed = redacted(&redactor, Ok(r#"{"saw": "Bearer key-1234"}"#.into()));
        assert_eq!(echoed.unwrap(), r#"{"saw": "Bearer [REDACTED]"}"#);
        let rejected = super::super::send::SendError::Rejected {
            status: reqwest::StatusCode::UNAUTHORIZED,
            body: Some("bad token key-1234".into()),
        };
        let err = redacted(&redactor, Err(rejected.into())).unwrap_err();
        assert!(!format!("{err:#}").contains("key-1234"), "{err:#}");
        let clean = super::super::send::SendError::Blocked("blocked".into());
        let err = redacted(&redactor, Err(clean.into())).unwrap_err();
        assert!(
            err.downcast_ref::<super::super::send::SendError>()
                .is_some()
        );
    }

    #[test]
    fn only_a_provider_that_was_down_is_worth_a_retry() {
        for code in ["fetch_failed:unavailable", "fetch_failed:throttled"] {
            assert!(SecretRefused(code).is_retryable(), "{code}");
        }
        for code in [
            "fetch_failed:invalid",
            "fetch_failed:denied",
            "fetch_failed:missing",
            "store_disabled",
            "use_denied",
            "secret_not_found",
        ] {
            assert!(!SecretRefused(code).is_retryable(), "{code}");
        }
    }

    #[tokio::test]
    async fn loggable_hides_the_values_of_the_send_in_flight_only() {
        let redactor = Arc::new(Redactor::for_attempt(["key-1234"]));
        let inside = scoped(&redactor, async { loggable("token key-1234").into_owned() });
        assert_eq!(inside.await, "token [REDACTED]");
        assert_eq!(loggable("token key-1234"), "token key-1234");
        assert!(scoped(&redactor, async { holds_sent_value("a key-1234") }).await);
        assert!(!scoped(&redactor, async { holds_sent_value("plain") }).await);
        assert!(!holds_sent_value("a key-1234"));
    }

    #[tokio::test]
    async fn a_destination_without_refs_sends_unchanged_and_never_reaches_the_store() {
        let plain = DestinationType::Http(Endpoint {
            url: "https://hooks.example.com/x".into(),
            headers: Some([("X-Team".to_string(), "search".to_string())].into()),
            metadata: [("routing_key".to_string(), "abc123".to_string())].into(),
            ..Default::default()
        });
        assert!(resolve_type("no_org", "d", &plain).await.unwrap().is_none());
        check_unsent("no_org", "u", "d", &plain).await.unwrap();
        let sent = send_resolved("no_org", "d", &plain, async |t: &DestinationType| {
            let DestinationType::Http(e) = t else {
                unreachable!()
            };
            Ok(e.headers.as_ref().unwrap()["X-Team"].clone())
        })
        .await;
        assert_eq!(sent.unwrap(), "search");
    }
}
