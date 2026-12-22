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

//! What a ServiceNow destination with a sign-in shows when the instance refuses the request.

use config::meta::servicenow::SignIn;
use reqwest::StatusCode;

const RATE_LIMIT_RULE_HEADER: &str = "x-ratelimit-rule";
const BASIC_REFUSED: &str = "ServiceNow refused the username and password (401). The account \
                             may need the snc_basic_auth_api_access role, may have MFA turned \
                             on, or an API access policy may block password sign-in.";
const API_KEY_REFUSED: &str = "ServiceNow refused the API key (401). Ask your ServiceNow team to \
                               check that the key is active and that a REST API access policy \
                               with an API key authentication profile covers the Table API.";
const REQUEST_FORBIDDEN: &str = "ServiceNow refused the request (403). The account OpenObserve \
                                 signs in with needs a role that can create incidents, such as \
                                 itil, or a table ACL blocks it. Ask your ServiceNow team.";

/// The context a refused sign-in puts on the typed rejection, which stays readable under it.
#[derive(Debug, thiserror::Error)]
#[error("{0}")]
pub struct SignInRefused(String);

impl SignInRefused {
    /// The refusal of `response`, or `None` to keep today's text; `hide_rule` drops the one word
    /// the receiver chose.
    pub fn of(
        sign_in: Option<SignIn>,
        response: &reqwest::Response,
        hide_rule: bool,
    ) -> Option<Self> {
        let rule = response.headers().get(RATE_LIMIT_RULE_HEADER);
        let rule = rule
            .and_then(|value| value.to_str().ok())
            .filter(|_| !hide_rule);
        rejection(sign_in, response.status(), rule).map(Self)
    }

    /// The text of a refused sign-in anywhere in `error`. [pure]
    pub(crate) fn text(error: &anyhow::Error) -> Option<String> {
        error.downcast_ref::<Self>().map(Self::to_string)
    }

    pub(crate) fn into_error(self, rejected: impl Into<anyhow::Error>) -> anyhow::Error {
        rejected.into().context(self)
    }
}

/// The text a refused request shows after "{destination}:", or `None` to keep today's. [pure]
fn rejection(
    sign_in: Option<SignIn>,
    status: StatusCode,
    rate_rule: Option<&str>,
) -> Option<String> {
    let sign_in = sign_in?;
    let text = match status {
        StatusCode::UNAUTHORIZED => match sign_in {
            SignIn::Basic => BASIC_REFUSED,
            SignIn::ApiKey => API_KEY_REFUSED,
        }
        .to_owned(),
        StatusCode::FORBIDDEN => REQUEST_FORBIDDEN.to_owned(),
        StatusCode::TOO_MANY_REQUESTS => {
            let rule = rate_rule
                .map(str::trim)
                .filter(|rule| !rule.is_empty())
                .map(|rule| format!(" (rule {rule})"))
                .unwrap_or_default();
            format!(
                "ServiceNow is rate limiting requests{rule}. A ServiceNow admin can raise the \
                 limit for this user."
            )
        }
        _ => return None,
    };
    Some(text)
}

#[cfg(test)]
mod tests {
    use config::meta::{
        destinations::{DestinationType, Endpoint},
        servicenow::{self, AUTH_KEY, PASSWORD_KEY, USERNAME_KEY},
    };

    use super::*;
    use crate::{
        alerts::{
            alert::send_http_notification,
            notifications::{
                notify::NotifyError,
                platform::{self, Platform, PlatformRejected, platform_of, send_resolve},
                send::SendError,
            },
        },
        ssrf_test_support::{isolated, reply_server},
    };

    const BASIC: &str = "Basic YWJjZDpwdw==";

    fn endpoint(url: String, metadata: &[(&str, &str)], headers: &[(&str, &str)]) -> Endpoint {
        let owned = |pairs: &[(&str, &str)]| {
            let pairs = pairs.iter().map(|(k, v)| (k.to_string(), v.to_string()));
            pairs.collect()
        };
        Endpoint {
            url,
            destination_type: Some("servicenow".into()),
            metadata: owned(metadata),
            headers: Some(owned(headers)),
            ..Default::default()
        }
    }

    /// Answers by the path's first segment: a status, or `/ok` with one open incident.
    fn reply(head: &str) -> String {
        let path = head.split(' ').nth(1).unwrap_or_default();
        let (status, rule) = match path.split(['/', '?']).nth(1) {
            Some("401") => ("401 Unauthorized", ""),
            Some("403") => ("403 Forbidden", ""),
            Some("429") => ("429 Too Many Requests", "X-RateLimit-Rule: b1c2d3\r\n"),
            _ => ("200 OK", ""),
        };
        let body = r#"{"result":[{"sys_id":"a1"}]}"#;
        format!(
            "HTTP/1.1 {status}\r\n{rule}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
    }

    #[test]
    fn the_config_crate_and_the_channel_format_agree_on_what_is_servicenow() {
        let formats = [
            None,
            Some("auto"),
            Some("slack"),
            Some("teams_adaptivecard"),
            Some("teams_messagecard"),
            Some("discord"),
            Some("pagerduty"),
            Some("opsgenie"),
            Some("servicenow"),
            Some("webhook"),
            Some("unknown"),
        ];
        for format in formats {
            for kind in ["servicenow", "pagerduty", "custom"] {
                let mut e = endpoint("https://x".into(), &[(AUTH_KEY, "basic")], &[]);
                e.destination_type = Some(kind.into());
                if let Some(format) = format {
                    e.metadata.insert("render_format".into(), format.into());
                }
                let signs_in = SignIn::of(&e).unwrap().is_some();
                let platform = platform_of(&DestinationType::Http(e));
                let expected = platform == Some(Platform::ServiceNow);
                assert_eq!(signs_in, expected, "{format:?} {kind}");
            }
        }
    }

    #[test]
    fn a_refused_sign_in_shows_its_text_and_keeps_the_status_readable() {
        isolated(
            concat!(
                module_path!(),
                "::a_refused_sign_in_shows_its_text_and_keeps_the_status_readable"
            ),
            &[
                ("ZO_SSRF_ALLOWED_CIDRS", "127.0.0.1/32"),
                ("ZO_SSRF_ALLOW_LOOPBACK", "true"),
            ],
            || async {
                let (base, _) = reply_server(reply).await;
                let basic = [(AUTH_KEY, "basic"), (USERNAME_KEY, "abcd")];
                let api_key = [(AUTH_KEY, "api_key")];
                let limited = "ServiceNow is rate limiting requests (rule b1c2d3). A \
                               ServiceNow admin can raise the limit for this user.";
                for (status, metadata, headers, expected) in [
                    (401, &basic[..], ("Authorization", BASIC), BASIC_REFUSED),
                    (
                        401,
                        &api_key[..],
                        ("x-sn-apikey", "k-1234"),
                        API_KEY_REFUSED,
                    ),
                    (403, &basic[..], ("Authorization", BASIC), REQUEST_FORBIDDEN),
                    (429, &basic[..], ("Authorization", BASIC), limited),
                ] {
                    let e = endpoint(format!("{base}/{status}"), metadata, &[headers]);
                    let fired = send_http_notification(&e, "{}".into()).await.unwrap_err();
                    assert_eq!(fired.to_string(), expected);
                    let Some(SendError::Rejected { status: got, .. }) = fired.downcast_ref() else {
                        panic!("the typed rejection: {fired:?}");
                    };
                    assert_eq!(got.as_u16(), status);
                    let shown = NotifyError::from_send(fired);
                    assert_eq!(shown.status_code(), Some(status));
                    assert_eq!(shown.to_string(), format!("HTTP {status}: {expected}"));

                    let closed = send_resolve(Platform::ServiceNow, &e, "ep-1").await;
                    let closed = closed.unwrap_err();
                    assert_eq!(closed.to_string(), expected);
                    let typed = closed.downcast_ref::<PlatformRejected>().unwrap();
                    assert_eq!(typed.status.as_u16(), status);
                }

                let typed = endpoint(format!("{base}/401"), &[], &[("Authorization", BASIC)]);
                let fired = send_http_notification(&typed, "{}".into()).await;
                assert_eq!(
                    fired.unwrap_err().to_string(),
                    r#"sent error status: 401 Unauthorized, err: {"result":[{"sys_id":"a1"}]}"#
                );
                let closed = send_resolve(Platform::ServiceNow, &typed, "ep-1").await;
                assert_eq!(
                    closed.unwrap_err().to_string(),
                    r#"status 401 Unauthorized: {"result":[{"sys_id":"a1"}]}"#
                );
            },
        );
    }

    #[test]
    fn an_unresolved_sign_in_never_leaves_and_a_signed_one_reaches_every_request() {
        isolated(
            concat!(
                module_path!(),
                "::an_unresolved_sign_in_never_leaves_and_a_signed_one_reaches_every_request"
            ),
            &[("ZO_SSRF_ALLOWED_CIDRS", "127.0.0.1/32")],
            || async {
                let (base, heads) = reply_server(reply).await;
                let url = format!("{base}/ok");
                let secret = "{{secrets.SN}}";
                let basic = [
                    (AUTH_KEY, "basic"),
                    (USERNAME_KEY, "abcd"),
                    (PASSWORD_KEY, secret),
                ];
                for unresolved in [
                    endpoint(url.clone(), &basic, &[]),
                    endpoint(
                        url.clone(),
                        &[(AUTH_KEY, "api_key")],
                        &[("x-sn-apikey", secret)],
                    ),
                ] {
                    assert_eq!(servicenow::check(&unresolved), Ok(()), "a saved shape");
                    let fired = send_http_notification(&unresolved, "{}".into()).await;
                    let closed =
                        platform::send_resolve(Platform::ServiceNow, &unresolved, "ep-1").await;
                    for refused in [fired, closed] {
                        let refused = refused.unwrap_err();
                        assert!(refused.to_string().contains("not resolved"), "{refused}");
                        let refused = NotifyError::from_send(refused);
                        assert!(!refused.is_retryable(), "{refused:?}");
                    }
                }
                assert!(heads.lock().unwrap().is_empty(), "nothing was sent");

                let signed = endpoint(url, &basic[..2], &[("Authorization", BASIC)]);
                send_http_notification(&signed, "{}".into()).await.unwrap();
                let closed = send_resolve(Platform::ServiceNow, &signed, "ep-1").await;
                assert_eq!(closed.unwrap(), "closed 1 incident(s)");
                let heads = heads.lock().unwrap();
                let sent: Vec<_> = heads.iter().filter_map(|h| h.split(' ').next()).collect();
                assert_eq!(sent, ["POST", "GET", "PATCH"]);
                for head in heads.iter() {
                    assert!(
                        head.contains(&format!("\r\nauthorization: {BASIC}\r\n")),
                        "{head}"
                    );
                }
            },
        );
    }

    #[test]
    fn a_refused_request_names_the_sign_in_and_never_the_body() {
        use SignIn::*;

        let basic_401 = "ServiceNow refused the username and password (401). The account may need \
                         the snc_basic_auth_api_access role, may have MFA turned on, or an API \
                         access policy may block password sign-in.";
        let api_key_401 = "ServiceNow refused the API key (401). Ask your ServiceNow team to check \
                           that the key is active and that a REST API access policy with an API \
                           key authentication profile covers the Table API.";
        let forbidden = "ServiceNow refused the request (403). The account OpenObserve signs in \
                         with needs a role that can create incidents, such as itil, or a table \
                         ACL blocks it. Ask your ServiceNow team.";
        let limited = |rule: &str| {
            format!(
                "ServiceNow is rate limiting requests{rule}. A ServiceNow admin can raise the \
                 limit for this user."
            )
        };
        for (sign_in, status, rule, expected) in [
            (Some(Basic), 401, None, Some(basic_401.to_owned())),
            (Some(ApiKey), 401, None, Some(api_key_401.to_owned())),
            (Some(Basic), 403, None, Some(forbidden.to_owned())),
            (Some(ApiKey), 403, None, Some(forbidden.to_owned())),
            (
                Some(Basic),
                429,
                Some("b1c2d3"),
                Some(limited(" (rule b1c2d3)")),
            ),
            (Some(ApiKey), 429, None, Some(limited(""))),
            (Some(Basic), 500, None, None),
            (Some(ApiKey), 404, None, None),
            (None, 401, None, None),
            (None, 403, None, None),
            (None, 429, Some("b1c2d3"), None),
        ] {
            let status = StatusCode::from_u16(status).unwrap();
            assert_eq!(
                rejection(sign_in, status, rule),
                expected,
                "{sign_in:?} {status}"
            );
        }
    }
}
