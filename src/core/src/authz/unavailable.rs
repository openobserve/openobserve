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

use axum::{
    Json,
    http::{HeaderName, HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
};
use common::meta::http::HttpResponse as MetaHttpResponse;
use config::metrics::authz as metrics;

/// Response header naming an authorization-service outage; its value is `unavailable`.
pub const AUTHZ_HEADER: &str = "x-o2-authz";
/// Site of a single permission Check answered through [`require_permission`].
pub const SITE_PERMISSION_CHECK: Site = "permission_check";
/// Site of a ListObjects error answered through [`list_error_response`].
pub const SITE_LIST_OBJECTS: Site = "list_objects";
pub const SITE_STREAM_CHECK: Site = "stream_check";
pub const SITE_CIPHER_KEY_CHECK: Site = "cipher_key_check";
/// Site of the route permission Check every authenticated API request passes.
pub const SITE_ROUTE_AUTH: Site = "route_auth";
/// Per-object checks [`writable_ids`] keeps in flight at once.
const PERMISSION_CONCURRENCY: usize = 16;

/// Static site name; it becomes a metric label, so it must come from a fixed set.
pub type Site = &'static str;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UnavailableReason {
    NotInitialized,
    Timeout,
    Transport,
    Server(u16),
    MissingAnswer,
}

impl UnavailableReason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::NotInitialized => "not_initialized",
            Self::Timeout => "timeout",
            Self::Transport => "transport",
            Self::Server(_) => "server",
            Self::MissingAnswer => "missing_answer",
        }
    }

    /// Reads back the label a search error carries; an unknown label is still an outage.
    fn from_label(label: &str) -> Self {
        match label {
            "not_initialized" => Self::NotInitialized,
            "timeout" => Self::Timeout,
            "transport" => Self::Transport,
            _ => label
                .strip_prefix("server:")
                .and_then(|status| status.parse().ok())
                .map_or(Self::MissingAnswer, Self::Server),
        }
    }
}

#[cfg(feature = "enterprise")]
impl From<o2_openfga::authorizer::decision::Unavailable> for UnavailableReason {
    fn from(err: o2_openfga::authorizer::decision::Unavailable) -> Self {
        use o2_openfga::authorizer::decision::Unavailable;

        match err {
            Unavailable::NotInitialized => Self::NotInitialized,
            Unavailable::Timeout => Self::Timeout,
            Unavailable::Transport => Self::Transport,
            Unavailable::Server(status) => Self::Server(status),
            Unavailable::MissingAnswer => Self::MissingAnswer,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AuthzUnavailable {
    pub reason: UnavailableReason,
}

impl From<UnavailableReason> for AuthzUnavailable {
    fn from(reason: UnavailableReason) -> Self {
        Self { reason }
    }
}

#[cfg(feature = "enterprise")]
impl From<o2_openfga::authorizer::decision::Unavailable> for AuthzUnavailable {
    fn from(err: o2_openfga::authorizer::decision::Unavailable) -> Self {
        Self { reason: err.into() }
    }
}

impl std::fmt::Display for AuthzUnavailable {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "permission service unavailable: {:?}", self.reason)
    }
}

impl std::error::Error for AuthzUnavailable {}

/// OpenAPI shape of [`authz_unavailable_response`]'s body.
#[derive(utoipa::ToSchema)]
pub struct AuthzUnavailableBody {
    #[schema(example = 503)]
    pub code: u16,
    #[schema(example = "authz_unavailable")]
    pub error_code: String,
    #[schema(example = "Permission service unavailable, try again")]
    pub message: String,
}

/// Logs and counts an unavailable answer that the site turns into a 503.
pub fn unavailable(site: Site, err: AuthzUnavailable) -> AuthzUnavailable {
    log::warn!(
        "[authz] {site}: permission service unavailable ({:?})",
        err.reason
    );
    metrics::AUTHZ_UNAVAILABLE_TOTAL
        .with_label_values(&[site, err.reason.as_str()])
        .inc();
    err
}

pub fn authz_unavailable_response(err: AuthzUnavailable) -> Response {
    authz_unavailable_response_with(err, serde_json::Map::new())
}

/// [`authz_unavailable_response`] with `extra` fields merged into its body.
pub fn authz_unavailable_response_with(
    err: AuthzUnavailable,
    extra: serde_json::Map<String, serde_json::Value>,
) -> Response {
    log::debug!("[authz] answering 503: {err}");
    let mut body = serde_json::json!({
        "code": 503,
        "error_code": "authz_unavailable",
        "message": "Permission service unavailable, try again",
    });
    if let Some(fields) = body.as_object_mut() {
        fields.extend(extra);
    }
    (
        StatusCode::SERVICE_UNAVAILABLE,
        [
            (header::RETRY_AFTER, HeaderValue::from_static("3")),
            (
                HeaderName::from_static(AUTHZ_HEADER),
                HeaderValue::from_static("unavailable"),
            ),
        ],
        Json(body),
    )
        .into_response()
}

/// [`authz_unavailable_response`] after [`unavailable`] has logged and counted `err` for `site`.
pub fn unavailable_response(site: Site, err: AuthzUnavailable) -> Response {
    authz_unavailable_response(unavailable(site, err))
}

/// A handler's answer to one Check: allowed, 403 with `deny_message`, or 503 on an outage.
pub fn require_permission(
    answer: Result<bool, AuthzUnavailable>,
    deny_message: &str,
) -> Result<(), Response> {
    match answer {
        Ok(true) => Ok(()),
        Ok(false) => Err(MetaHttpResponse::forbidden(deny_message)),
        Err(err) => Err(unavailable_response(SITE_PERMISSION_CHECK, err)),
    }
}

/// The outage a ListObjects error carries; `None` means OpenFGA answered and refused.
pub fn list_unavailable(err: &anyhow::Error) -> Option<AuthzUnavailable> {
    if let Some(err) = err.downcast_ref::<AuthzUnavailable>() {
        return Some(*err);
    }
    #[cfg(feature = "enterprise")]
    if let Some(err) = err.downcast_ref::<o2_openfga::authorizer::decision::Unavailable>() {
        return Some((*err).into());
    }
    None
}

/// The outage a search error carries; `None` for every other search error.
pub fn search_unavailable(err: &infra::errors::Error) -> Option<AuthzUnavailable> {
    match err {
        infra::errors::Error::ErrorCode(infra::errors::ErrorCodes::AuthzUnavailable(label)) => {
            Some(UnavailableReason::from_label(label).into())
        }
        _ => None,
    }
}

/// 503 for a ListObjects outage, else a 403 with the error text.
pub fn list_error_response(err: &anyhow::Error) -> Response {
    match list_unavailable(err) {
        Some(unavailable) => unavailable_response(SITE_LIST_OBJECTS, unavailable),
        None => MetaHttpResponse::forbidden(err.to_string()),
    }
}

/// Ids the caller may write, `None` when the org-wide check grants all. An outage fails the
/// read: a writer cannot be told from a reader, and a redacted copy saved back erases secrets.
pub async fn writable_ids<Fut>(
    mut ids: Vec<String>,
    every: impl std::future::Future<Output = Result<bool, AuthzUnavailable>>,
    one: impl Fn(String) -> Fut,
) -> Result<Option<std::collections::HashSet<String>>, AuthzUnavailable>
where
    Fut: std::future::Future<Output = Result<bool, AuthzUnavailable>>,
{
    use futures::StreamExt;

    if ids.is_empty() || every.await? {
        return Ok(None);
    }
    ids.sort_unstable();
    ids.dedup();
    let answers: Vec<_> = futures::stream::iter(ids)
        .map(|id| {
            let answer = one(id.clone());
            async move { answer.await.map(|allowed| allowed.then_some(id)) }
        })
        .buffer_unordered(PERMISSION_CONCURRENCY)
        .collect()
        .await;
    let mut writable = std::collections::HashSet::new();
    for answer in answers {
        writable.extend(answer?);
    }
    Ok(Some(writable))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn the_unavailable_response_carries_the_status_headers_and_body() {
        let response = authz_unavailable_response(AuthzUnavailable {
            reason: UnavailableReason::Timeout,
        });
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(response.headers()[header::RETRY_AFTER], "3");
        assert_eq!(response.headers()["x-o2-authz"], "unavailable");
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(
            body,
            serde_json::json!({
                "code": 503,
                "error_code": "authz_unavailable",
                "message": "Permission service unavailable, try again",
            })
        );
    }

    async fn status_and_body(response: Response) -> (StatusCode, String) {
        let status = response.status();
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        (status, String::from_utf8_lossy(&body).into_owned())
    }

    #[tokio::test]
    async fn require_permission_keeps_a_deny_apart_from_an_outage() {
        assert!(require_permission(Ok(true), "Forbidden").is_ok());
        let denied = require_permission(Ok(false), "Forbidden").unwrap_err();
        let (status, body) = status_and_body(denied).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert!(body.contains("Forbidden"), "{body}");
        let outage = require_permission(Err(UnavailableReason::Timeout.into()), "Forbidden");
        let response = outage.unwrap_err();
        assert_eq!(response.headers()["x-o2-authz"], "unavailable");
        assert_eq!(
            status_and_body(response).await.0,
            StatusCode::SERVICE_UNAVAILABLE
        );
    }

    #[tokio::test]
    async fn only_a_list_error_carrying_an_outage_is_a_503() {
        let outage = anyhow::Error::new(AuthzUnavailable::from(UnavailableReason::Server(502)));
        assert_eq!(
            list_unavailable(&outage),
            Some(UnavailableReason::Server(502).into())
        );
        let (status, _) = status_and_body(list_error_response(&outage)).await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);

        let refused = anyhow::anyhow!("Unauthorized Access");
        assert_eq!(list_unavailable(&refused), None);
        let (status, body) = status_and_body(list_error_response(&refused)).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert!(body.contains("Unauthorized Access"), "{body}");
    }

    #[test]
    fn a_search_outage_reads_back_its_reason_and_nothing_else_is_one() {
        use infra::errors::{Error, ErrorCodes};

        let outage = |label: &str| {
            search_unavailable(&Error::ErrorCode(ErrorCodes::AuthzUnavailable(
                label.into(),
            )))
        };
        assert_eq!(outage("timeout"), Some(UnavailableReason::Timeout.into()));
        assert_eq!(
            outage("server:502"),
            Some(UnavailableReason::Server(502).into())
        );
        assert_eq!(
            outage("garbled"),
            Some(UnavailableReason::MissingAnswer.into())
        );
        let other = Error::ErrorCode(ErrorCodes::ServiceUnavailable("full".into()));
        assert_eq!(search_unavailable(&other), None);
    }

    fn ids(names: &[&str]) -> Vec<String> {
        names.iter().map(|n| n.to_string()).collect()
    }

    fn outage() -> AuthzUnavailable {
        UnavailableReason::Timeout.into()
    }

    fn sorted(set: Option<std::collections::HashSet<String>>) -> Option<Vec<String>> {
        set.map(|set| {
            let mut v: Vec<_> = set.into_iter().collect();
            v.sort();
            v
        })
    }

    #[tokio::test]
    async fn an_org_wide_outage_fails_the_read_without_per_object_checks() {
        let calls = std::sync::atomic::AtomicUsize::new(0);
        let writable = writable_ids(ids(&["a", "b"]), async { Err(outage()) }, |_| {
            calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            async { Ok(true) }
        })
        .await;
        assert!(
            writable.is_err(),
            "an outage must answer 503, not a redacted 200"
        );
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn a_per_object_outage_fails_the_read() {
        let writable = writable_ids(
            ids(&["a", "b", "c"]),
            async { Ok(false) },
            |id| async move {
                match id.as_str() {
                    "a" => Ok(true),
                    "b" => Err(outage()),
                    _ => Ok(false),
                }
            },
        )
        .await;
        assert!(writable.is_err());
    }

    #[tokio::test]
    async fn a_deny_hides_and_an_allow_shows_secrets() {
        let denied = writable_ids(ids(&["a"]), async { Ok(false) }, |_| async { Ok(false) })
            .await
            .unwrap();
        assert_eq!(sorted(denied), Some(vec![]));
        let org_writer = writable_ids(ids(&["a"]), async { Ok(true) }, |_| async { Ok(false) })
            .await
            .unwrap();
        assert_eq!(org_writer, None);
        let writer = writable_ids(ids(&["a", "a"]), async { Ok(false) }, |_| async {
            Ok(true)
        })
        .await
        .unwrap();
        assert_eq!(sorted(writer), Some(vec!["a".to_string()]));
        let none = writable_ids(vec![], async { Err(outage()) }, |_| async { Ok(true) })
            .await
            .unwrap();
        assert_eq!(none, None, "no secrets to hide needs no check");
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn an_openfga_list_outage_is_read_through_anyhow() {
        use o2_openfga::authorizer::decision::Unavailable;

        let outage = anyhow::Error::new(Unavailable::Timeout);
        assert_eq!(
            list_unavailable(&outage),
            Some(UnavailableReason::Timeout.into())
        );
    }
}
