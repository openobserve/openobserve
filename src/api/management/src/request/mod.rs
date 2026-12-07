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

#[cfg(feature = "enterprise")]
pub mod ai;
pub mod ai_factory;
#[cfg(not(feature = "enterprise"))]
pub mod ai_oss;
#[cfg(feature = "enterprise")]
pub mod alert_calibration;
#[cfg(feature = "enterprise")]
pub(crate) mod alert_grants;
pub mod alerts;
#[cfg(feature = "enterprise")]
pub mod annotation_queues;
#[cfg(feature = "enterprise")]
pub mod annotations;
pub mod announcements;
#[cfg(feature = "enterprise")]
pub mod anomaly_detection;
pub mod authz;
mod authz_error_table;
#[cfg(feature = "enterprise")]
pub mod autoobserve;
#[cfg(feature = "enterprise")]
pub mod autoresolve;
#[cfg(feature = "cloud")]
pub mod cloud;
pub mod dashboards;
#[cfg(feature = "enterprise")]
pub mod datasets;
pub mod db_monitoring;
#[cfg(feature = "enterprise")]
pub mod discovery;
#[cfg(feature = "enterprise")]
pub mod domain_management;
pub mod downtimes;
#[cfg(feature = "enterprise")]
pub mod eval_jobs;
#[cfg(feature = "enterprise")]
pub mod experiments;
pub mod fleet;
#[allow(deprecated)]
pub mod folders;
pub mod gen_ai;
pub mod gen_ai_health;
pub mod ingest_rejections;
pub mod keys;
pub mod kv;
#[cfg(feature = "enterprise")]
pub mod license;
pub mod metrics_usage;
pub mod model_pricing;
pub mod oncall;
pub mod organization;
#[cfg(feature = "enterprise")]
pub mod password_policy;
#[cfg(feature = "enterprise")]
pub mod playground;
#[cfg(feature = "cpu-profiling")]
pub mod profiling;
#[cfg(feature = "enterprise")]
pub mod prompts;
#[cfg(feature = "enterprise")]
pub mod providers;
pub mod public_dashboards;
pub mod public_rate_limit;
#[cfg(feature = "enterprise")]
pub mod quality;
pub mod query_history;
#[cfg(feature = "enterprise")]
pub mod remote_tasks;
pub mod resources;
pub mod rum_analytics;
pub mod sample_data;
#[cfg(feature = "enterprise")]
pub mod score_configs;
#[cfg(feature = "enterprise")]
pub mod scorers;
pub mod secrets;
pub mod security;
pub mod service_accounts;
pub mod service_identity;
pub mod service_streams;
pub mod service_versions;
pub mod short_url;
pub mod sign_in_methods;
pub mod slack;
pub mod slos;
pub mod sourcemaps;
pub mod sso_bindings;
pub mod starter_packs;
pub mod status;
pub mod status_pages;
pub mod stream;
pub mod synthetics;
pub mod telemetry_advisor;
pub mod users;
#[cfg(feature = "enterprise")]
pub mod workflows;

#[cfg(feature = "cloud")]
pub mod org_domains;

use std::fmt;

use axum::response::Response;
use openobserve_api_common::request::{BulkDeleteRequest, BulkDeleteResponse};
#[cfg(feature = "enterprise")]
use {
    axum::http::{HeaderMap, StatusCode, header},
    o2_enterprise::enterprise::common::auditor::AuditMessage,
    openobserve_api_common::auth::sso_identity::{SSO_EMAIL_DOMAIN_NOT_ACCEPTED, SsoRefusal},
};

#[cfg(feature = "enterprise")]
const MAX_AUDIT_USER_AGENT_BYTES: usize = 1024;

/// Where an outbound test went and how each call ended; the audit layer records it at any status.
#[derive(Clone, Debug, PartialEq)]
pub struct OutboundAudit(pub String);

/// One URL an outbound test called, cut to its origin.
#[derive(Clone, Debug, PartialEq)]
pub struct OutboundTarget {
    origin: String,
    outcome: OutboundOutcome,
}

impl OutboundTarget {
    pub fn new(url: &str, outcome: OutboundOutcome) -> Self {
        Self {
            origin: url_origin_or_redacted(url),
            outcome,
        }
    }
}

impl fmt::Display for OutboundTarget {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{} {}", self.origin, self.outcome)
    }
}

/// `Succeeded` and `Failed` are for callers that never see the status or the error kind.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum OutboundOutcome {
    Status(u16),
    Succeeded,
    Failed,
    Timeout,
    ConnectFailed,
    Blocked,
    NotSent,
}

impl fmt::Display for OutboundOutcome {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Status(code) => write!(f, "HTTP {code}"),
            Self::Succeeded => f.write_str("succeeded"),
            Self::Failed => f.write_str("failed"),
            Self::Timeout => f.write_str("timeout"),
            Self::ConnectFailed => f.write_str("connect failed"),
            Self::Blocked => f.write_str("blocked"),
            Self::NotSent => f.write_str("not sent"),
        }
    }
}

#[cfg(feature = "enterprise")]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum LoginFailure {
    InvalidCredentials,
    AccountLocked,
    InvalidLoginLink,
    LoginLinkExpired,
    InvalidLoginState,
    LoginStateStoreFailed,
    TokenExchangeFailed,
    TokenValidationFailed,
    LoginPolicyDenied,
    SessionStoreFailed,
    SsoIdentityRefused(SsoRefusal),
    /// A send limit held back the emailed code this sign-in needed.
    RateLimited,
}

#[cfg(feature = "enterprise")]
impl LoginFailure {
    fn prepare(
        self,
        mut message: AuditMessage,
        status: StatusCode,
        timestamp: i64,
    ) -> AuditMessage {
        let reason = match self {
            Self::InvalidCredentials => "invalid_credentials",
            Self::AccountLocked => "account_locked",
            Self::InvalidLoginLink => "invalid_login_link",
            Self::LoginLinkExpired => "login_link_expired",
            Self::InvalidLoginState => "invalid_login_state",
            Self::LoginStateStoreFailed => "login_state_store_failed",
            Self::TokenExchangeFailed => "token_exchange_failed",
            Self::TokenValidationFailed => "token_validation_failed",
            Self::LoginPolicyDenied => "login_policy_denied",
            Self::SessionStoreFailed => "session_store_failed",
            Self::RateLimited => "rate_limited",
            Self::SsoIdentityRefused(refusal) => refusal.audit_reason(),
        };
        message._timestamp = timestamp;
        message.response_meta.http_response_code = status.as_u16();
        message.response_meta.error_msg = Some(reason.to_string());
        message
    }

    /// The `sso_error` page a refused SSO sign-in lands on; `None` keeps the code page.
    fn named_page(self) -> Option<&'static str> {
        match self {
            // The allowlist is a rule about the domain, so naming it reveals no account.
            Self::LoginPolicyDenied => Some(SSO_EMAIL_DOMAIN_NOT_ACCEPTED),
            Self::SsoIdentityRefused(refusal) => refusal.named_page(),
            _ => None,
        }
    }
}

/// The origin, or `[REDACTED]` when the URL does not parse or its host carries the key.
pub fn url_origin_or_redacted(raw: &str) -> String {
    let origin = config::utils::str::url_origin(raw);
    if origin.is_empty() {
        "[REDACTED]".to_string()
    } else {
        origin
    }
}

/// Hands the targets to the audit layer; a test that called nothing is audited as before.
pub fn with_outbound_audit(mut res: Response, targets: &[OutboundTarget]) -> Response {
    if !targets.is_empty() {
        let targets: Vec<String> = targets.iter().map(ToString::to_string).collect();
        res.extensions_mut()
            .insert(OutboundAudit(targets.join(", ")));
    }
    res
}

#[cfg(feature = "enterprise")]
async fn audit_login_failure(message: AuditMessage, failure: LoginFailure, status: StatusCode) {
    audit::audit(failure.prepare(message, status, config::utils::time::now_micros())).await;
}

/// The `User-Agent` an audit row stores; an oversized or control-character value is left out.
#[cfg(feature = "enterprise")]
pub fn audit_user_agent(headers: &HeaderMap) -> Option<String> {
    let agent = headers.get(header::USER_AGENT)?.to_str().ok()?;
    if agent.len() > MAX_AUDIT_USER_AGENT_BYTES || agent.chars().any(char::is_control) {
        return None;
    }
    Some(agent.to_string())
}

#[cfg(all(test, feature = "enterprise"))]
mod tests {
    use axum::{http::HeaderValue, response::IntoResponse};

    use super::*;

    fn headers_with_agent(agent: &str) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(header::USER_AGENT, HeaderValue::from_str(agent).unwrap());
        headers
    }

    #[test]
    fn a_normal_user_agent_is_kept() {
        let headers = headers_with_agent("Mozilla/5.0 (X11; Linux x86_64)");
        assert_eq!(
            audit_user_agent(&headers).as_deref(),
            Some("Mozilla/5.0 (X11; Linux x86_64)")
        );
    }

    #[test]
    fn a_missing_oversized_or_control_character_user_agent_is_left_out() {
        assert_eq!(audit_user_agent(&HeaderMap::new()), None);
        let oversized = "a".repeat(MAX_AUDIT_USER_AGENT_BYTES + 1);
        assert_eq!(audit_user_agent(&headers_with_agent(&oversized)), None);
        assert_eq!(audit_user_agent(&headers_with_agent("bad\tagent")), None);
    }

    #[test]
    fn an_outbound_target_keeps_the_origin_and_names_the_outcome() {
        for (url, outcome, shown) in [
            (
                "http://user:pw@svc.ns:8080/x?token=abc",
                OutboundOutcome::Status(503),
                "http://svc.ns:8080 HTTP 503",
            ),
            (
                "https://hooks.slack.com/services/T0/B0/XYZ",
                OutboundOutcome::Timeout,
                "https://hooks.slack.com timeout",
            ),
            (
                "http://169.254.169.254/latest",
                OutboundOutcome::Blocked,
                "http://169.254.169.254 blocked",
            ),
            (
                "svc.ns/x?token=abc",
                OutboundOutcome::Failed,
                "[REDACTED] failed",
            ),
        ] {
            assert_eq!(OutboundTarget::new(url, outcome).to_string(), shown);
        }
    }

    #[test]
    fn only_a_test_that_called_out_hands_the_audit_layer_a_target() {
        let none = with_outbound_audit("ok".into_response(), &[]);
        assert!(none.extensions().get::<OutboundAudit>().is_none());
        let two = with_outbound_audit(
            "ok".into_response(),
            &[
                OutboundTarget::new("http://a:1/x", OutboundOutcome::Succeeded),
                OutboundTarget::new("http://b:2/y", OutboundOutcome::ConnectFailed),
            ],
        );
        assert_eq!(
            two.extensions().get::<OutboundAudit>(),
            Some(&OutboundAudit(
                "http://a:1 succeeded, http://b:2 connect failed".to_string()
            ))
        );
    }
}
