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

//! `{{secrets.NAME}}` refs in a destination's URL, header values and, on an alert destination,
//! its metadata values, resolved for one send. Text without `{{secrets.` never reaches the store.

use std::{borrow::Cow, sync::Arc};

use config::meta::{
    destinations::{DestinationType, Endpoint},
    secret_refs::{RenderedUrl, mentions_secrets},
};
use infra::redact::Redactor;
use url::Url;

use super::send::SendError;

tokio::task_local! {
    /// The send in flight, so a sender posts to its rendered URL and its log lines hide values.
    static SENT: Arc<Sent>;
}

/// What one send resolved: the values to hide and, when the URL holds a ref, the URL to post to.
/// No `Debug`: it holds secret values.
pub struct Sent {
    redactor: Redactor,
    /// The stored template and its rendering.
    url: Option<(String, RenderedUrl)>,
}

impl Sent {
    pub fn new(redactor: Redactor) -> Self {
        Self {
            redactor,
            url: None,
        }
    }

    /// A send whose stored URL `template` renders to `url`.
    pub fn with_url(redactor: Redactor, template: String, url: RenderedUrl) -> Self {
        Self {
            redactor,
            url: Some((template, url)),
        }
    }

    pub fn redactor(&self) -> &Redactor {
        &self.redactor
    }
}

/// The URL a sender posts to. No `Debug` or `Display`: it may hold secret values.
pub struct Target {
    url: Url,
    rendered: bool,
}

impl Target {
    pub fn url(&self) -> &Url {
        &self.url
    }

    /// Whether the URL holds secret values; such a URL is never logged and goes out without
    /// redirects or a `Referer`.
    pub fn is_rendered(&self) -> bool {
        self.rendered
    }

    /// `scheme://host[:port]`, the most a log line may say about a rendered URL.
    pub fn origin(&self) -> String {
        self.url[..url::Position::BeforeUsername].to_string()
            + &self.url[url::Position::BeforeHost..url::Position::BeforePath]
    }

    /// The destination client for this URL: a rendered one never follows a redirect.
    pub fn client(&self, builder: reqwest::ClientBuilder) -> reqwest::Result<reqwest::Client> {
        if self.rendered {
            config::utils::ssrf_guard::build_url_slot_client(builder)
        } else {
            config::utils::ssrf_guard::build_safe_destination_client(builder)
        }
    }
}

/// Where a sender posts `endpoint`: its rendered URL inside the send that resolved it, else the
/// stored URL; a URL that holds a ref is never sent as text.
pub fn target(endpoint: &Endpoint) -> Result<Target, SendError> {
    if !mentions_secrets(&endpoint.url) {
        let url = Url::parse(&endpoint.url)
            .map_err(|e| SendError::Blocked(format!("invalid destination URL: {e}")))?;
        return Ok(Target {
            url,
            rendered: false,
        });
    }
    let rendered = SENT.try_with(|sent| match &sent.url {
        Some((template, url)) if *template == endpoint.url => Some(url.as_url().clone()),
        _ => None,
    });
    match rendered.ok().flatten() {
        Some(url) => Ok(Target {
            url,
            rendered: true,
        }),
        None => Err(SendError::Blocked(
            "the destination URL holds a {{secrets.NAME}} reference that was not resolved"
                .to_string(),
        )),
    }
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

/// `endpoint` of pipeline destination `name` with its URL and header refs resolved; `None` when
/// neither holds a ref.
pub async fn resolve(
    org: &str,
    name: &str,
    endpoint: &Endpoint,
) -> Result<Option<(Endpoint, Sent)>, SecretRefused> {
    if !has_refs(endpoint) {
        return Ok(None);
    }
    resolve_fields(org, name, endpoint, false).await
}

/// [`resolve`] for alert destination `name`, whose metadata refs resolve too.
pub async fn resolve_alert(
    org: &str,
    name: &str,
    endpoint: &Endpoint,
) -> Result<Option<(Endpoint, Sent)>, SecretRefused> {
    if !has_alert_refs(endpoint) {
        return Ok(None);
    }
    resolve_fields(org, name, endpoint, true).await
}

/// [`resolve_alert`] for a destination type; only an HTTP one has refs.
pub async fn resolve_send_type(
    org: &str,
    name: &str,
    dest_type: &DestinationType,
) -> Result<Option<(DestinationType, Sent)>, SecretRefused> {
    let DestinationType::Http(endpoint) = dest_type else {
        return Ok(None);
    };
    Ok(resolve_alert(org, name, endpoint)
        .await?
        .map(|(endpoint, sent)| (DestinationType::Http(endpoint), sent)))
}

/// [`resolve_send_type`] for a caller that sends the stored URL text itself, so a URL that holds
/// a ref is refused rather than sent as text.
pub async fn resolve_type(
    org: &str,
    name: &str,
    dest_type: &DestinationType,
) -> Result<Option<(DestinationType, Redactor)>, SecretRefused> {
    if let DestinationType::Http(endpoint) = dest_type
        && mentions_secrets(&endpoint.url)
    {
        return Err(SecretRefused("ref_not_allowed"));
    }
    Ok(resolve_send_type(org, name, dest_type)
        .await?
        .map(|(dest_type, sent)| (dest_type, sent.redactor)))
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
    // No plain-ref gate here: a ref inside a base64 Basic credential must meet the save refusal.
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
        let _ = (org, user, name, endpoint);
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
    match resolve_send_type(org, name, dest_type).await? {
        None => send(dest_type).await,
        Some((resolved, sent)) => {
            let sent = Arc::new(sent);
            redacted(&sent.redactor, scoped(&sent, send(&resolved)).await)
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
        Some((resolved, sent)) => {
            let sent = Arc::new(sent);
            redacted(&sent.redactor, scoped(&sent, send(&resolved)).await)
        }
    }
}

/// Runs `send` with `sent`'s URL as every [`target`] inside it and its values hidden from every
/// [`loggable`] text.
pub async fn scoped<T>(sent: &Arc<Sent>, send: impl Future<Output = T>) -> T {
    SENT.scope(sent.clone(), send).await
}

/// `text` for a sender's log line: the values of the send in flight are hidden.
pub fn loggable(text: &str) -> Cow<'_, str> {
    SENT.try_with(|sent| Cow::Owned(sent.redactor.redact(text)))
        .unwrap_or(Cow::Borrowed(text))
}

/// The metadata keys of an alert destination whose value a send fills in from the store.
pub fn secret_metadata_keys(dest_type: &DestinationType) -> Vec<String> {
    let DestinationType::Http(endpoint) = dest_type else {
        return Vec::new();
    };
    let refs = endpoint
        .metadata
        .iter()
        .filter(|(_, v)| mentions_secrets(v));
    refs.map(|(key, _)| key.clone()).collect()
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

/// The URL counts whatever the fields: a URL ref left unresolved would be sent as text.
fn has_refs(endpoint: &Endpoint) -> bool {
    mentions_secrets(&endpoint.url)
        || endpoint
            .headers
            .iter()
            .flatten()
            .any(|(_, text)| mentions_secrets(text))
}

#[cfg(feature = "enterprise")]
async fn resolve_fields(
    org: &str,
    name: &str,
    endpoint: &Endpoint,
    alert: bool,
) -> Result<Option<(Endpoint, Sent)>, SecretRefused> {
    use o2_enterprise::enterprise::alerts::destination_refs::{self, Fields};
    let fields = if alert {
        Fields::HeadersAndMetadata
    } else {
        Fields::Headers
    };
    let resolved = destination_refs::resolve_send(org, name, endpoint, fields)
        .await
        .map_err(|e| SecretRefused(e.as_str()))?;
    Ok(resolved.map(|target| {
        let sent = match target.url {
            Some(url) => Sent::with_url(target.redactor, endpoint.url.clone(), url),
            None => Sent::new(target.redactor),
        };
        (target.endpoint, sent)
    }))
}

/// OSS builds have no store: a ref is never resolved, and [`target`] refuses a URL that holds one.
#[cfg(not(feature = "enterprise"))]
async fn resolve_fields(
    _org: &str,
    _name: &str,
    _endpoint: &Endpoint,
    _alert: bool,
) -> Result<Option<(Endpoint, Sent)>, SecretRefused> {
    Ok(None)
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
        let sent = Arc::new(Sent::new(Redactor::for_attempt(["key-1234"])));
        let inside = scoped(&sent, async { loggable("token key-1234").into_owned() });
        assert_eq!(inside.await, "token [REDACTED]");
        assert_eq!(loggable("token key-1234"), "token key-1234");
    }

    fn rendered(template: &str, value: &str) -> RenderedUrl {
        config::meta::secret_refs::render_url_template(template, |_| Some(value)).unwrap()
    }

    #[tokio::test]
    async fn a_url_ref_is_sent_only_inside_the_send_that_rendered_it() {
        let template = "https://bot:{{secrets.PW}}@hooks.example.com:8443/h/{{secrets.P}}?t=1";
        let endpoint = Endpoint {
            url: template.into(),
            ..Default::default()
        };
        let blocked = target(&endpoint).err().map(|e| e.to_string());
        assert!(
            blocked
                .as_deref()
                .is_some_and(|e| e.contains("not resolved")),
            "{blocked:?}"
        );
        let sent = Arc::new(Sent::with_url(
            Redactor::for_attempt(["pw-1234"]),
            template.to_string(),
            rendered(template, "pw-1234"),
        ));
        let inside = scoped(&sent, async {
            let t = target(&endpoint).unwrap();
            (t.is_rendered(), t.url().as_str().to_string(), t.origin())
        });
        assert_eq!(
            inside.await,
            (
                true,
                "https://bot:pw-1234@hooks.example.com:8443/h/pw-1234?t=1".to_string(),
                "https://hooks.example.com:8443".to_string()
            )
        );
        let other = Endpoint {
            url: "https://hooks.example.com/other/{{secrets.P}}".into(),
            ..Default::default()
        };
        let mismatched = scoped(&sent, async { target(&other).is_err() });
        assert!(
            mismatched.await,
            "a rendering belongs to its own template only"
        );
        let plain = Endpoint {
            url: "https://hooks.example.com/a".into(),
            ..Default::default()
        };
        assert!(!target(&plain).unwrap().is_rendered());
    }

    #[test]
    fn an_echoed_value_is_hidden_raw_and_percent_encoded() {
        let redactor = Redactor::for_attempt(["tok en&x=1"]);
        for echoed in [
            "saw tok en&x=1",
            "saw tok%20en%26x%3D1",
            "saw tok%20en%26x%3d1",
        ] {
            let shown = redacted(&redactor, Ok(echoed.into())).unwrap();
            assert_eq!(shown, "saw [REDACTED]", "{echoed}");
        }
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
        let templated = DestinationType::Http(Endpoint {
            url: "https://hooks.example.com/{{secrets.P}}".into(),
            ..Default::default()
        });
        assert_eq!(
            resolve_type("no_org", "d", &templated).await.err(),
            Some(SecretRefused("ref_not_allowed")),
            "a caller that sends the URL text itself never gets a template"
        );
        let DestinationType::Http(endpoint) = &templated else {
            unreachable!()
        };
        assert!(
            has_refs(endpoint),
            "a URL ref sends the destination down the resolve path"
        );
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

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn a_test_send_refuses_a_ref_inside_a_basic_credential_like_save() {
        use base64::{Engine as _, engine::general_purpose::STANDARD};

        let basic = format!("Basic {}", STANDARD.encode("bot:{{secrets.PW}}"));
        let dest = DestinationType::Http(Endpoint {
            url: "https://hooks.example.com/alert".into(),
            headers: Some([("Authorization".to_string(), basic)].into()),
            ..Default::default()
        });
        assert_eq!(
            check_unsent("no_org", "u", "d", &dest).await,
            Err(SecretRefused("ref_not_allowed"))
        );
    }
}
