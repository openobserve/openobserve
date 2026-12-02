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

//! A platform resolve is protocol, not a message, so the template is never rendered for it.

use anyhow::Result;
use common::utils::ssrf_guard::SsrfGuard;
use config::meta::destinations::{Destination, DestinationType, Endpoint};
use serde_json::{Value, json};

use super::{
    format::{ChannelFormat, derive_channel_format},
    send::{self, SecretRequest, SendError},
};

/// ServiceNow refuses a resolve without a resolution code, and valid values are per-instance.
const DEFAULT_CLOSE_CODE: &str = "Solved (Permanently)";

/// Destination metadata key holding an operator's override for the above.
const CLOSE_CODE_KEY: &str = "credential_resolutionCode";

/// ServiceNow incident states: the one a resolve sets, and the terminal one it must skip.
const STATE_RESOLVED: &str = "6";
const STATE_CLOSED: &str = "7";

/// Bounded: unlimited would fall back to the instance row cap and PATCH thousands.
const LOOKUP_LIMIT: usize = 100;

/// The prefix of a resolve answer that found no open record for the key.
pub const NOTHING_TO_CLOSE: &str = "nothing to close";

/// A destination whose resolve protocol we know well enough to speak ourselves.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Platform {
    PagerDuty,
    Opsgenie,
    ServiceNow,
}

impl Platform {
    /// The field the firing must carry for the resolve to find what it opened.
    pub fn key_field(self) -> &'static str {
        match self {
            Platform::PagerDuty => "dedup_key",
            Platform::Opsgenie => "alias",
            Platform::ServiceNow => "correlation_id",
        }
    }
}

/// A non 2xx platform answer; the text is what the alert recovery logged before.
#[derive(Debug, thiserror::Error)]
#[error("status {status}{}", body.as_deref().map(|b| format!(": {b}")).unwrap_or_default())]
pub struct PlatformRejected {
    pub status: reqwest::StatusCode,
    pub body: Option<String>,
}

struct PlatformResponse {
    text: String,
    sys_ids: Vec<String>,
}

/// Read off the destination, never the template — the author may have attached
/// any message body to a PagerDuty destination and it is still PagerDuty.
pub fn platform_of(dest_type: &DestinationType) -> Option<Platform> {
    match derive_channel_format(dest_type) {
        ChannelFormat::PagerDuty => Some(Platform::PagerDuty),
        ChannelFormat::Opsgenie => Some(Platform::Opsgenie),
        ChannelFormat::ServiceNow => Some(Platform::ServiceNow),
        _ => None,
    }
}

/// The platform name that keys a destination's metadata slots in the secret-ref grammar. [pure]
pub fn metadata_slot_platform(dest_type: &DestinationType) -> &'static str {
    match platform_of(dest_type) {
        Some(Platform::PagerDuty) => "pagerduty",
        Some(Platform::ServiceNow) => "servicenow",
        Some(Platform::Opsgenie) | None => "",
    }
}

/// Overwrites, routing key included: a template's own key would page and then never resolve.
pub fn stamp_key(
    platform: Platform,
    body: &str,
    episode_id: &str,
    metadata: &hashbrown::HashMap<String, String>,
) -> Result<String> {
    let routing_key = metadata.get("routing_key").filter(|key| !key.is_empty());
    stamp_key_fields(
        platform,
        body,
        Some(episode_id),
        routing_key.map(String::as_str),
    )
}

pub(crate) fn stamp_secret_key(
    platform: Option<Platform>,
    body: &str,
    episode_id: Option<&str>,
    endpoint: &Endpoint,
    attempt: &SecretRequest,
) -> Result<String> {
    let Some(platform) = platform else {
        return Ok(body.to_owned());
    };
    let routing_key = if platform == Platform::PagerDuty {
        Some(attempt.routing_key(endpoint)?)
    } else {
        None
    };
    let routing_key = routing_key
        .as_ref()
        .map(|key| key.as_str())
        .filter(|key| !key.is_empty());
    if episode_id.is_none() && routing_key.is_none() {
        return Ok(body.to_owned());
    }
    stamp_key_fields(platform, body, episode_id, routing_key)
        .map_err(|_| SendError::Render("platform payload is not a JSON object".into()).into())
}

/// Close whatever the firing opened; ServiceNow needs two, updating only by `sys_id`.
pub async fn send_resolve(
    platform: Platform,
    endpoint: &Endpoint,
    episode_id: &str,
) -> Result<String> {
    send_resolve_for(None, platform, endpoint, episode_id).await
}

pub(crate) async fn send_saved_resolve(
    destination: &Destination,
    platform: Platform,
    endpoint: &Endpoint,
    episode_id: &str,
) -> Result<String> {
    send_resolve_for(Some(destination), platform, endpoint, episode_id).await
}

fn stamp_key_fields(
    platform: Platform,
    body: &str,
    episode_id: Option<&str>,
    routing_key: Option<&str>,
) -> Result<String> {
    let mut value: Value = serde_json::from_str(body)?;
    let object = value
        .as_object_mut()
        .ok_or_else(|| anyhow::anyhow!("payload is not a JSON object"))?;
    if let Some(episode_id) = episode_id {
        object.insert(platform.key_field().to_string(), json!(episode_id));
    }
    if platform == Platform::PagerDuty
        && let Some(routing_key) = routing_key
    {
        object.insert("routing_key".to_string(), json!(routing_key));
    }
    Ok(value.to_string())
}

async fn send_resolve_for(
    destination: Option<&Destination>,
    platform: Platform,
    endpoint: &Endpoint,
    episode_id: &str,
) -> Result<String> {
    match platform {
        Platform::PagerDuty => request_for(
            destination,
            endpoint,
            reqwest::Method::POST,
            "",
            |attempt| {
                let secret = attempt
                    .map(|attempt| attempt.routing_key(endpoint))
                    .transpose()?;
                let routing_key = secret.as_ref().map_or_else(
                    || {
                        endpoint
                            .metadata
                            .get("routing_key")
                            .map_or("", String::as_str)
                    },
                    |key| key.as_str(),
                );
                Ok(Some(
                    json!({
                        // Events v2 drops a resolve sent via a different routing key
                        // than the trigger, answering 202 either way.
                        "routing_key": routing_key,
                        "event_action": "resolve",
                        "dedup_key": episode_id,
                    })
                    .to_string(),
                ))
            },
        )
        .await
        .map(|response| response.text),
        Platform::Opsgenie => {
            let suffix = format!("/{episode_id}/close?identifierType=alias");
            let body = json!({ "source": "OpenObserve" });
            request_for(
                destination,
                endpoint,
                reqwest::Method::POST,
                &suffix,
                |_| Ok(Some(body.to_string())),
            )
            .await
            .map(|response| response.text)
        }
        Platform::ServiceNow => resolve_servicenow(destination, endpoint, episode_id).await,
    }
}

async fn resolve_servicenow(
    destination: Option<&Destination>,
    endpoint: &Endpoint,
    episode_id: &str,
) -> Result<String> {
    // No dedup, so one episode leaves several records; closed ones reject a PATCH.
    let lookup = format!(
        "?sysparm_query=correlation_id={episode_id}^state!={STATE_RESOLVED}^state!={STATE_CLOSED}\
         &sysparm_fields=sys_id&sysparm_limit={LOOKUP_LIMIT}"
    );
    let found = request_for(destination, endpoint, reqwest::Method::GET, &lookup, |_| {
        Ok(None)
    })
    .await?;
    let sys_ids = found.sys_ids;
    // A resolve of a key that opened nothing, or closed already, is done (D8).
    if sys_ids.is_empty() {
        if endpoint.uses_store_refs() {
            return Ok(found.text);
        }
        return Ok(format!(
            "{NOTHING_TO_CLOSE}: no open incident carries correlation_id {episode_id}"
        ));
    }

    let close_code = endpoint
        .metadata
        .get(CLOSE_CODE_KEY)
        .filter(|code| !code.is_empty())
        .cloned()
        .unwrap_or_else(|| DEFAULT_CLOSE_CODE.to_string());
    let body = json!({
        "state": STATE_RESOLVED,
        "close_code": close_code,
        "close_notes": "Recovered automatically by OpenObserve",
    })
    .to_string();

    if endpoint.uses_store_refs() {
        let mut outcome = found.text;
        let mut failure = None;
        for sys_id in &sys_ids {
            match request_for(
                destination,
                endpoint,
                reqwest::Method::PATCH,
                &format!("/{sys_id}"),
                |_| Ok(Some(body.clone())),
            )
            .await
            {
                Ok(response) => outcome = response.text,
                Err(error) if error.downcast_ref::<PlatformRejected>().is_some() => {
                    failure.get_or_insert(error);
                }
                Err(error) => return Err(error),
            }
        }
        return failure.map_or(Ok(outcome), Err);
    }
    // Runs to the end: one failure must not strand the records after it.
    let (mut closed, mut failures) = (0usize, String::new());
    for sys_id in &sys_ids {
        match request_for(
            destination,
            endpoint,
            reqwest::Method::PATCH,
            &format!("/{sys_id}"),
            |_| Ok(Some(body.clone())),
        )
        .await
        {
            Ok(_) => closed += 1,
            Err(e) => failures = format!("{failures} {sys_id}: {e};"),
        }
    }
    if failures.is_empty() {
        Ok(format!("closed {closed} incident(s)"))
    } else {
        Err(anyhow::anyhow!(
            "closed {closed} of {}, failed:{failures}",
            sys_ids.len()
        ))
    }
}

async fn request_for(
    destination: Option<&Destination>,
    endpoint: &Endpoint,
    method: reqwest::Method,
    suffix: &str,
    body: impl FnOnce(Option<&SecretRequest>) -> Result<Option<String>>,
) -> Result<PlatformResponse> {
    let Some(attempt) = SecretRequest::new(
        destination,
        endpoint,
        send::destination_client_builder(endpoint.skip_tls_verify),
    )
    .await?
    else {
        let url = if suffix.is_empty() {
            endpoint.url.clone()
        } else {
            format!("{}{suffix}", endpoint.url.trim_end_matches('/'))
        };
        let lookup = method == reqwest::Method::GET;
        let text = request(endpoint, method, &url, body(None)?).await?;
        let sys_ids = if lookup {
            incident_ids(&text, None)
        } else {
            vec![]
        };
        return Ok(PlatformResponse { text, sys_ids });
    };
    let lookup = method == reqwest::Method::GET;
    let req = if let Some(body) = body(Some(&attempt))? {
        attempt.json_request(method, suffix).body(body)
    } else {
        attempt.request(method, suffix)
    };
    let resp = attempt.send(req).await?;
    let status = resp.status();
    if status.is_redirection() {
        return Err(SendError::RedirectRefused(status).into());
    }
    if !status.is_success() {
        let rejected = PlatformRejected { status, body: None }.into();
        return Err(attempt.explain(rejected, status, resp.headers()));
    }
    let sys_ids = if lookup {
        let text = resp.text().await.map_err(|e| attempt.transport_error(e))?;
        incident_ids(&text, Some(&attempt))
    } else {
        vec![]
    };
    Ok(PlatformResponse {
        text: format!("sent status: {status}"),
        sys_ids,
    })
}

fn incident_ids(text: &str, attempt: Option<&SecretRequest>) -> Vec<String> {
    let value: Value = serde_json::from_str(text).unwrap_or_default();
    value["result"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|row| row["sys_id"].as_str())
        .filter(|id| attempt.is_none_or(|attempt| attempt.accepts_protocol_id(id)))
        .map(str::to_owned)
        .collect()
}

/// Guards the URL this module built rather than the one the operator typed.
async fn request(
    endpoint: &Endpoint,
    method: reqwest::Method,
    url: &str,
    body: Option<String>,
) -> Result<String> {
    SsrfGuard::validate_destination_url_with_config_async(url)
        .await
        .map_err(|e| anyhow::anyhow!("URL blocked by SSRF guard: {e}"))?;

    let builder = super::send::destination_client_builder(endpoint.skip_tls_verify);
    let client = common::utils::ssrf_guard::build_safe_destination_client(builder)?;
    let mut req = client.request(method, url::Url::parse(url)?);

    let mut has_content_type = false;
    if let Some(headers) = &endpoint.headers {
        for (key, value) in headers.iter() {
            if key.is_empty() || value.is_empty() {
                continue;
            }
            if key.to_lowercase().trim() == "content-type" {
                has_content_type = true;
            }
            req = req.header(key, value);
        }
    }
    if let Some(body) = body {
        if !has_content_type {
            req = req.header("Content-type", "application/json");
        }
        req = req.body(body);
    }

    let resp = req.send().await.map_err(reqwest::Error::without_url)?;
    let status = resp.status();
    let hide_body = config::utils::ssrf_guard::admitted_only_by_allowlist(&resp);
    let text = resp.text().await;
    if status.is_success() {
        // An empty answer means "nothing to close", so a body that times out must stay an error.
        Ok(text.map_err(reqwest::Error::without_url)?)
    } else {
        Err(PlatformRejected {
            status,
            body: (!hide_body).then_some(text.unwrap_or_default()),
        }
        .into())
    }
}

#[cfg(test)]
mod tests {
    use config::meta::destinations::{DestinationType, Endpoint};

    use super::*;

    #[test]
    fn a_platform_that_never_answers_fails_at_the_notification_timeout() {
        crate::ssrf_test_support::isolated(
            concat!(
                module_path!(),
                "::a_platform_that_never_answers_fails_at_the_notification_timeout"
            ),
            &[
                ("ZO_SSRF_ALLOWED_CIDRS", "127.0.0.1/32"),
                ("ZO_ALERT_NOTIFICATION_TIMEOUT", "1"),
            ],
            || async {
                let base = crate::ssrf_test_support::hanging_server().await;
                let endpoint = Endpoint::default();
                let url = format!("{base}/hang");
                let send = request(&endpoint, reqwest::Method::POST, &url, None);
                let sent = tokio::time::timeout(std::time::Duration::from_secs(10), send).await;
                assert!(sent.expect("the platform send has no limit").is_err());
            },
        );
    }

    #[test]
    fn a_success_whose_body_never_arrives_is_a_failed_send() {
        crate::ssrf_test_support::isolated(
            concat!(
                module_path!(),
                "::a_success_whose_body_never_arrives_is_a_failed_send"
            ),
            &[
                ("ZO_SSRF_ALLOWED_CIDRS", "127.0.0.1/32"),
                ("ZO_ALERT_NOTIFICATION_TIMEOUT", "1"),
            ],
            || async {
                let base = crate::ssrf_test_support::truncated_server().await;
                let endpoint = Endpoint::default();
                let url = format!("{base}/stall");
                let send = request(&endpoint, reqwest::Method::GET, &url, None);
                let sent = tokio::time::timeout(std::time::Duration::from_secs(10), send).await;
                assert!(sent.expect("the platform send has no limit").is_err());
            },
        );
    }

    fn meta(routing_key: &str) -> hashbrown::HashMap<String, String> {
        let mut m = hashbrown::HashMap::new();
        if !routing_key.is_empty() {
            m.insert("routing_key".to_string(), routing_key.to_string());
        }
        m
    }

    fn http(destination_type: &str) -> DestinationType {
        DestinationType::Http(Endpoint {
            destination_type: Some(destination_type.to_string()),
            ..Default::default()
        })
    }

    #[test]
    fn the_platform_comes_from_the_destination_not_the_template() {
        assert_eq!(platform_of(&http("pagerduty")), Some(Platform::PagerDuty));
        assert_eq!(platform_of(&http("opsgenie")), Some(Platform::Opsgenie));
        assert_eq!(platform_of(&http("servicenow")), Some(Platform::ServiceNow));
        // Chat destinations get an ordinary rendered message, not a protocol resolve.
        assert_eq!(platform_of(&http("slack")), None);
        assert_eq!(platform_of(&http("discord")), None);
    }

    #[test]
    fn the_key_lands_whatever_the_author_wrote_and_overwrites_their_own() {
        // A hand-written body we have never seen before.
        let body = r#"{"payload":{"summary":"disk full"},"routing_key":"k"}"#;
        let out = stamp_key(Platform::PagerDuty, body, "ep_1", &meta("")).unwrap();
        let v: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["dedup_key"], "ep_1");
        assert_eq!(
            v["payload"]["summary"], "disk full",
            "the rest of the author's payload is untouched"
        );

        // Their own key loses, because the resolve quotes the episode id back
        // and a key that disagreed with it would never match.
        let theirs = r#"{"alias":"mine","message":"x"}"#;
        let out = stamp_key(Platform::Opsgenie, theirs, "ep_2", &meta("")).unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&out).unwrap()["alias"],
            "ep_2"
        );
    }

    /// Events v2 discards a resolve whose routing key differs from its
    /// trigger's, and answers 202 anyway — so the two must agree by
    /// construction, not by the author remembering.
    #[test]
    fn the_destinations_routing_key_wins_over_one_hardcoded_in_the_template() {
        let hardcoded = r#"{"routing_key":"TEMPLATE_KEY","event_action":"trigger"}"#;
        let out = stamp_key(Platform::PagerDuty, hardcoded, "ep_1", &meta("DEST_KEY")).unwrap();
        let v: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["routing_key"], "DEST_KEY");

        // Nothing to say: leave whatever the template had rather than blanking it.
        let out = stamp_key(Platform::PagerDuty, hardcoded, "ep_1", &meta("")).unwrap();
        let v: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["routing_key"], "TEMPLATE_KEY");
    }

    #[test]
    fn a_body_we_cannot_parse_is_reported_rather_than_guessed_at() {
        assert!(stamp_key(Platform::ServiceNow, "not json", "ep_1", &meta("")).is_err());
        assert!(
            stamp_key(Platform::ServiceNow, r#"["an","array"]"#, "ep_1", &meta("")).is_err(),
            "a JSON array has nowhere to put a correlation id"
        );
    }
}
