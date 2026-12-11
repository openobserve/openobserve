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

//! The web side of QR pairing: create a code, watch it, approve the phone (endpoints 1, 2, 15).

use axum::{Json, extract::Path, response::Response};
#[cfg(any(feature = "enterprise", test))]
use axum::{http::StatusCode, response::IntoResponse};
use common::meta::http::HttpResponse as MetaHttpResponse;
#[cfg(any(feature = "enterprise", test))]
use config::meta::oncall::pairing::{
    ApproveDecision, CODE_BYTES, CODE_TTL_MICROS, PairingRow, approve_decision, hash_secret,
    new_secret, qr_payload, state, web_status,
};
use config::meta::oncall::pairing::{PairingError, WebStatusView};
#[cfg(feature = "enterprise")]
use openobserve_api_common::extractors::Headers;
use serde::{Deserialize, Serialize};

#[cfg(feature = "enterprise")]
use crate::service::auth::UserEmail;

/// Endpoint 1's answer; the code is shown only here, and only its hash is stored.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct PairingCreated {
    pub code_id: String,
    pub pairing_code: String,
    /// The verified pairing link the QR encodes (MX-23).
    pub qr_payload: String,
    /// Micros.
    pub expires_at: i64,
}

/// Endpoint 15's body: the number the phone shows.
#[derive(Debug, Clone, Deserialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub struct ApproveRequest {
    pub match_number: i64,
}

#[utoipa::path(
    post,
    path = "/{org_id}/oncall/my/devices/pairing",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "CreateOnCallPairingCode",
    summary = "Start pairing a phone: a one-time code and its QR link",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = PairingCreated),
        (status = 403, description = "Not a member of the org", content_type = "application/json", body = Object),
        (status = 409, description = "`too_many_codes`: three codes are already open", content_type = "application/json", body = PairingError),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn create_pairing(
    Path(org_id): Path<String>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let caller = &user_email.user_id;
        if !o2_enterprise::enterprise::oncall::service::is_org_member(&org_id, caller).await {
            return MetaHttpResponse::forbidden("Forbidden");
        }
        let server = o2_enterprise::enterprise::oncall::notify::web_root();
        let now = config::utils::time::now_micros();
        match create_code(&org_id, caller, &server, now).await {
            Ok(Some(created)) => created_response(created),
            Ok(None) => coded(StatusCode::CONFLICT, "too_many_codes"),
            Err(e) => super::internal_error("create_pairing", &e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = org_id;
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    get,
    path = "/{org_id}/oncall/my/devices/pairing/{code_id}",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "GetOnCallPairingCode",
    summary = "Where a pairing code the caller created stands; never the match number",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("code_id" = String, Path, description = "The code's id from the create call"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = WebStatusView),
        (status = 404, description = "Unknown, or not the caller's code", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn get_pairing(
    Path((org_id, code_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let now = config::utils::time::now_micros();
        match code_status(&org_id, &user_email.user_id, &code_id, now).await {
            Ok(Some(view)) => MetaHttpResponse::json(view),
            Ok(None) => MetaHttpResponse::not_found("pairing code not found"),
            Err(e) => super::internal_error("get_pairing", &e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, code_id);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    post,
    path = "/{org_id}/oncall/my/devices/pairing/{code_id}/approve",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "ApproveOnCallPairingCode",
    summary = "Approve the phone that claimed a code, by the number it shows",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("code_id" = String, Path, description = "The code's id from the create call"),
    ),
    request_body(content = ApproveRequest, content_type = "application/json"),
    responses(
        (status = 204, description = "Approved; the phone can now pick up its session"),
        (status = 404, description = "Unknown, or not the caller's code", content_type = "application/json", body = Object),
        (status = 409, description = "`not_claimed`, `wrong_number` (the code is burned), `burned` or `already_approved`", content_type = "application/json", body = PairingError),
        (status = 410, description = "`expired`", content_type = "application/json", body = PairingError),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "OnCall", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn approve_pairing(
    Path((org_id, code_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    Json(body): Json<ApproveRequest>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let now = config::utils::time::now_micros();
        let caller = &user_email.user_id;
        match approve_code(&org_id, caller, &code_id, body.match_number, now).await {
            Ok(decision) => approve_response(decision, &code_id),
            Err(e) => super::internal_error("approve_pairing", &e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, code_id, body);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

/// Stores a new code for `owner`; `None` when three are already open. [strong]
#[cfg(any(feature = "enterprise", test))]
async fn create_code(
    org_id: &str,
    owner: &str,
    server: &str,
    now: i64,
) -> Result<Option<PairingCreated>, infra::errors::Error> {
    use infra::table::mobile_pairing_codes::{CreateOutcome, create_capped};

    let code = new_secret("", CODE_BYTES);
    let row = PairingRow {
        id: config::ider::ksuid(),
        org_id: org_id.to_string(),
        code_hash: hash_secret(&code),
        user_email: owner.to_lowercase(),
        created_at: now,
        expires_at: now + CODE_TTL_MICROS,
        claim: None,
        match_number: None,
        approved_at: None,
        burned_at: None,
        spent_at: None,
        spent_by_session: None,
    };
    Ok(match create_capped(&row, now).await? {
        CreateOutcome::Created => Some(PairingCreated {
            qr_payload: qr_payload(server, &code),
            code_id: row.id,
            pairing_code: code,
            expires_at: row.expires_at,
        }),
        CreateOutcome::CapReached => None,
    })
}

/// The web's view of `caller`'s code in `org_id`; `None` for anyone else's or another org's.
#[cfg(any(feature = "enterprise", test))]
async fn code_status(
    org_id: &str,
    caller: &str,
    code_id: &str,
    now: i64,
) -> Result<Option<WebStatusView>, infra::errors::Error> {
    Ok(
        infra::table::mobile_pairing_codes::get_for_owner(code_id, caller)
            .await?
            .filter(|row| row.org_id == org_id)
            .map(|row| web_status(&row, now)),
    )
}

/// Approves or burns `caller`'s code by the typed number. [strong: one conditional write]
#[cfg(any(feature = "enterprise", test))]
async fn approve_code(
    org_id: &str,
    caller: &str,
    code_id: &str,
    typed: i64,
    now: i64,
) -> Result<ApproveDecision, infra::errors::Error> {
    use infra::table::mobile_pairing_codes as codes;

    // A lost write means the code moved to a state that decides differently, so this ends.
    loop {
        let Some(row) = codes::get_for_owner(code_id, caller).await? else {
            return Ok(ApproveDecision::NotFound);
        };
        let decision = approve_decision(
            state(&row, now),
            &row.user_email,
            caller,
            &row.org_id,
            org_id,
            row.match_number,
            typed,
        );
        let written = match decision {
            ApproveDecision::Approve => codes::approve(&row.id, now).await?,
            ApproveDecision::WrongNumber => codes::burn(&row.id, now).await?,
            ApproveDecision::NotFound
            | ApproveDecision::NotClaimed
            | ApproveDecision::Burned
            | ApproveDecision::AlreadyApproved
            | ApproveDecision::Expired => true,
        };
        if written {
            return Ok(decision);
        }
    }
}

/// Endpoint 1's answer, naming the code it created (A5-R3). [pure][no-fail]
#[cfg(feature = "enterprise")]
fn created_response(created: PairingCreated) -> Response {
    let code_id = created.code_id.clone();
    super::audit_target(MetaHttpResponse::json(created), &code_id)
}

/// Endpoint 15's answer, naming the code it decided on (A5-R3). [pure][no-fail]
#[cfg(feature = "enterprise")]
fn approve_response(decision: ApproveDecision, code_id: &str) -> Response {
    super::audit_target(approve_answer(decision), code_id)
}

/// Endpoint 15's HTTP answer for each decision. [pure]
#[cfg(any(feature = "enterprise", test))]
fn approve_answer(decision: ApproveDecision) -> Response {
    match decision {
        ApproveDecision::Approve => StatusCode::NO_CONTENT.into_response(),
        ApproveDecision::NotFound => MetaHttpResponse::not_found("pairing code not found"),
        ApproveDecision::NotClaimed => coded(StatusCode::CONFLICT, "not_claimed"),
        ApproveDecision::WrongNumber => coded(StatusCode::CONFLICT, "wrong_number"),
        ApproveDecision::Burned => coded(StatusCode::CONFLICT, "burned"),
        ApproveDecision::AlreadyApproved => coded(StatusCode::CONFLICT, "already_approved"),
        ApproveDecision::Expired => coded(StatusCode::GONE, "expired"),
    }
}

#[cfg(any(feature = "enterprise", test))]
fn coded(status: StatusCode, error: &'static str) -> Response {
    (status, Json(PairingError::new(error))).into_response()
}

#[cfg(test)]
pub(crate) mod tests {
    use config::meta::oncall::pairing::WebStatus;

    use super::*;
    use crate::request::oncall::devices::tests::meta_store;

    const SERVER: &str = "https://observe.acme.io";

    fn now() -> i64 {
        config::utils::time::now_micros()
    }

    /// A code `owner` created in a fresh org, and its id, for a test that needs one.
    pub(crate) async fn fresh_code(org: &str, owner: &str) -> PairingCreated {
        create_code(org, owner, SERVER, now())
            .await
            .unwrap()
            .expect("under the cap")
    }

    async fn body_of(resp: Response) -> (StatusCode, String) {
        let status = resp.status();
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        (status, String::from_utf8_lossy(&body).into_owned())
    }

    /// A2a-R5: each decision has its own status and error code.
    #[tokio::test]
    async fn test_each_approve_decision_has_its_answer() {
        use ApproveDecision::*;
        for (decision, status, error) in [
            (Approve, StatusCode::NO_CONTENT, ""),
            (NotFound, StatusCode::NOT_FOUND, ""),
            (NotClaimed, StatusCode::CONFLICT, "not_claimed"),
            (WrongNumber, StatusCode::CONFLICT, "wrong_number"),
            (Burned, StatusCode::CONFLICT, "burned"),
            (AlreadyApproved, StatusCode::CONFLICT, "already_approved"),
            (Expired, StatusCode::GONE, "expired"),
        ] {
            let (got, body) = body_of(approve_answer(decision)).await;
            assert_eq!(got, status, "{decision:?}");
            if !error.is_empty() {
                assert_eq!(body, format!(r#"{{"error":"{error}"}}"#));
            }
        }
    }

    /// A2a-R2: the code is returned once with its QR link; the row holds only its hash.
    #[tokio::test]
    async fn test_a_created_code_is_returned_once_and_stored_hashed() {
        if !meta_store().await {
            return;
        }
        let org = format!("t_pair_create_{}", now());
        let created = fresh_code(&org, "Ana@o2.ai").await;

        assert_eq!(
            created.qr_payload,
            format!(
                "https://pair.openobserve.ai/p#s=observe.acme.io&c={}",
                created.pairing_code
            )
        );
        let row =
            infra::table::mobile_pairing_codes::get_by_hash(&hash_secret(&created.pairing_code))
                .await
                .unwrap()
                .unwrap();
        assert_eq!(row.id, created.code_id);
        assert_eq!(row.user_email, "ana@o2.ai");
        assert_ne!(row.code_hash, created.pairing_code);
    }

    /// A2a-R3: only the creator sees the code, only in its org.
    #[tokio::test]
    async fn test_status_answers_only_the_creator_in_the_codes_org() {
        if !meta_store().await {
            return;
        }
        let org = format!("t_pair_status_{}", now());
        let created = fresh_code(&org, "ana@o2.ai").await;
        let id = &created.code_id;

        let mine = code_status(&org, "ANA@o2.ai", id, now()).await.unwrap();
        assert_eq!(mine.map(|v| v.status), Some(WebStatus::Waiting));
        for (org, caller) in [(org.as_str(), "bo@o2.ai"), ("other_org", "ana@o2.ai")] {
            assert_eq!(code_status(org, caller, id, now()).await.unwrap(), None);
        }
    }

    /// A2a-R5: other user and other org 404, unclaimed 409, then a wrong number burns.
    #[tokio::test]
    async fn test_approve_refuses_strangers_and_a_wrong_number_burns() {
        if !meta_store().await {
            return;
        }
        let org = format!("t_pair_approve_{}", now());
        let owner = format!("ana_{org}@o2.ai");
        let created = fresh_code(&org, &owner).await;
        let id = &created.code_id;
        let approve = |org: String, caller: String, typed: i64| async move {
            approve_code(&org, &caller, id, typed, now()).await.unwrap()
        };

        assert_eq!(
            approve(org.clone(), owner.clone(), 42).await,
            ApproveDecision::NotClaimed
        );
        infra::table::mobile_pairing_codes::claim(
            id,
            &crate::request::mobile::tests::claim_for("i_1", "k1"),
            42,
            now(),
        )
        .await
        .unwrap();
        assert_eq!(
            approve(org.clone(), "bo@o2.ai".into(), 42).await,
            ApproveDecision::NotFound
        );
        assert_eq!(
            approve("other_org".into(), owner.clone(), 42).await,
            ApproveDecision::NotFound
        );
        assert_eq!(
            approve(org.clone(), owner.clone(), 24).await,
            ApproveDecision::WrongNumber
        );
        assert_eq!(
            approve(org.clone(), owner.clone(), 42).await,
            ApproveDecision::Burned
        );
        let view = code_status(&org, &owner, id, now()).await.unwrap().unwrap();
        assert_eq!(view.status, WebStatus::Burned);
    }

    #[cfg(not(feature = "enterprise"))]
    async fn assert_not_supported(resp: Response) {
        let (status, body) = body_of(resp).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert!(body.contains("Not Supported"));
    }

    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn test_create_pairing_is_not_supported_without_enterprise() {
        assert_not_supported(create_pairing(Path("default".to_string())).await).await;
    }

    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn test_get_pairing_is_not_supported_without_enterprise() {
        let path = Path(("default".to_string(), "c_1".to_string()));
        assert_not_supported(get_pairing(path).await).await;
    }

    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn test_approve_pairing_is_not_supported_without_enterprise() {
        let path = Path(("default".to_string(), "c_1".to_string()));
        let body = Json(ApproveRequest { match_number: 42 });
        assert_not_supported(approve_pairing(path, body).await).await;
    }

    /// A2a-R2: a person who is not a member of the org cannot create a code.
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_a_non_member_cannot_create_a_code() {
        if !meta_store().await {
            return;
        }
        let org = format!("t_pair_member_{}", now());
        let caller = Headers(UserEmail {
            user_id: format!("stranger_{org}@o2.ai"),
        });
        let (status, _) = body_of(create_pairing(Path(org), caller).await).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
    }

    /// A5-R3: endpoints 1 and 15 name the code as the audit record's target.
    #[cfg(feature = "enterprise")]
    #[test]
    fn test_create_and_approve_name_the_code_as_the_audit_target() {
        use o2_enterprise::enterprise::common::auditor::AuditTarget;

        let target = |res: &Response| res.extensions().get::<AuditTarget>().cloned();
        let created = PairingCreated {
            code_id: "c_1".into(),
            pairing_code: "pc-1".into(),
            qr_payload: "https://pair.openobserve.ai/p#c=pc-1".into(),
            expires_at: 1,
        };
        let want = Some(AuditTarget {
            fleet_id: None,
            target: "c_1".into(),
        });
        assert_eq!(target(&created_response(created)), want);
        for decision in [ApproveDecision::Approve, ApproveDecision::WrongNumber] {
            let res = approve_response(decision, "c_1");
            assert_eq!(target(&res), want, "{decision:?}");
        }
    }
}
