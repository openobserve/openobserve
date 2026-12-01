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
use std::collections::HashSet;

#[cfg(feature = "enterprise")]
use axum::{Json, extract::FromRequest};
use axum::{
    extract::{Path, Request},
    http::HeaderMap,
    response::Response,
};
#[cfg(feature = "enterprise")]
use common::meta::incidents_v2::incidents_v2_enabled;
use common::meta::incidents_v2::incidents_v2_off_response;
#[cfg(feature = "enterprise")]
use config::meta::alerts::incidents::{IncidentLink, LinkKind, LinkState};
#[cfg(feature = "enterprise")]
use infra::{
    db::get_orm_client_rw,
    table::{
        alert_incidents, entity::alert_incidents::Model as Incident, incident_links, rca_fence,
    },
};
#[cfg(feature = "enterprise")]
use openobserve_api_common::auth::delegation::DelegatedCaller;
use openobserve_api_common::extractors::Headers;
use openobserve_core::auth::UserEmail;
#[cfg(feature = "enterprise")]
use sea_orm::{DatabaseTransaction, TransactionTrait};
#[cfg(feature = "enterprise")]
use serde::Deserialize;
#[cfg(feature = "enterprise")]
use utoipa::ToSchema;

use crate::common::meta::http::HttpResponse as MetaHttpResponse;
#[cfg(feature = "enterprise")]
use crate::request::{
    alerts::ack,
    security::{
        self,
        rca_scope::{self, RcaCaller},
    },
};

#[cfg(feature = "enterprise")]
#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
struct CreateLink {
    related_incident_id: String,
    #[schema(pattern = "^(duplicate|related)$")]
    kind: String,
}

#[cfg(feature = "enterprise")]
#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
struct PatchLink {
    #[schema(pattern = "^(confirmed|dismissed)$")]
    state: String,
}

#[cfg_attr(feature = "enterprise", utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/links",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "ListIncidentLinks",
    summary = "List incident links",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("incident_id" = String, Path)),
    responses(
        (status = 200, description = "Incident links, including similar and recurrence when Incidents v2 is on", body = [IncidentLink]),
        (status = 403, description = "Caller cannot read the incident"),
        (status = 404, description = "Incident not found"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": true, "description": "Read links for an incident", "category": "alerts"}))
    )
))]
#[cfg_attr(not(feature = "enterprise"), utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/links",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "ListIncidentLinks",
    summary = "List incident links",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("incident_id" = String, Path)),
    responses((status = 403, description = "Not supported", body = MetaHttpResponse)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
pub async fn get(
    Path((org, incident)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
    headers: HeaderMap,
) -> Response {
    #[cfg(feature = "enterprise")]
    match list_request(&org, &incident, &user.user_id, &headers).await {
        Ok(response) | Err(response) => response,
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, incident, user, headers);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[cfg_attr(feature = "enterprise", utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/links",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "CreateIncidentLink",
    summary = "Create an incident link",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("incident_id" = String, Path)),
    request_body = CreateLink,
    responses(
        (status = 200, description = "Confirmed link", body = IncidentLink),
        (status = 400, description = "Invalid link request"),
        (status = 403, description = "Caller cannot create a link"),
        (status = 404, description = "Incident not found"),
        (status = 409, description = "Link conflict or Incidents v2 is off"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
#[cfg_attr(not(feature = "enterprise"), utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/links",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "CreateIncidentLink",
    summary = "Create an incident link",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("incident_id" = String, Path)),
    responses((status = 409, description = "Incidents v2 is off", body = MetaHttpResponse)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
pub async fn post(
    Path((org, incident)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
    request: Request,
) -> Response {
    #[cfg(feature = "enterprise")]
    match create_request(&org, &incident, &user.user_id, request).await {
        Ok(response) | Err(response) => response,
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, incident, user, request);
        incidents_v2_off_response()
    }
}

#[cfg_attr(feature = "enterprise", utoipa::path(
    patch,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/links/{link_id}",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "UpdateIncidentLink",
    summary = "Update an incident link",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("incident_id" = String, Path), ("link_id" = String, Path)),
    request_body = PatchLink,
    responses(
        (status = 200, description = "Updated link", body = IncidentLink),
        (status = 400, description = "Invalid link request"),
        (status = 403, description = "Caller cannot edit a link"),
        (status = 404, description = "Link or incident not found"),
        (status = 409, description = "Invalid state transition or Incidents v2 is off"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
#[cfg_attr(not(feature = "enterprise"), utoipa::path(
    patch,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/links/{link_id}",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "UpdateIncidentLink",
    summary = "Update an incident link",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("incident_id" = String, Path), ("link_id" = String, Path)),
    responses((status = 409, description = "Incidents v2 is off", body = MetaHttpResponse)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
pub async fn patch(
    Path((org, incident, link)): Path<(String, String, String)>,
    Headers(user): Headers<UserEmail>,
    request: Request,
) -> Response {
    #[cfg(feature = "enterprise")]
    match patch_request(&org, &incident, &link, &user.user_id, request).await {
        Ok(response) | Err(response) => response,
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, incident, link, user, request);
        incidents_v2_off_response()
    }
}

#[cfg(feature = "enterprise")]
pub(super) async fn visible_link_incident(
    org: &str,
    incident: &str,
    viewer: &str,
    headers: &HeaderMap,
    caller: &RcaCaller,
) -> Result<Option<Incident>, Response> {
    if !rca_scope::may_read_incident(org, caller, incident).await {
        return Ok(None);
    }
    let row = alert_incidents::get_rw(org, incident)
        .await
        .map_err(MetaHttpResponse::internal_error)?;
    let Some(row) = row else {
        return Ok(None);
    };
    if security::guard_siem_case(org, viewer, "GET", row.security_case)
        .await
        .is_err()
        || security::guard_case(org, viewer, "GET", incident)
            .await
            .is_err()
    {
        return Ok(None);
    }
    if let RcaCaller::Bound { run_id, .. } = caller
        && caller.own_incident() != Some(incident)
    {
        let session = headers
            .get(rca_scope::ASSISTANT_SESSION_HEADER)
            .and_then(|value| value.to_str().ok())
            .ok_or_else(|| MetaHttpResponse::forbidden("Invalid analysis session"))?;
        if !rca_fence::record_incident_history_read(org, run_id, session, incident)
            .await
            .map_err(MetaHttpResponse::internal_error)?
        {
            return Ok(None);
        }
    }
    Ok(Some(row))
}

#[cfg(feature = "enterprise")]
pub(super) async fn recheck_link_endpoints(
    org: &str,
    viewer: &str,
    ids: &[&str],
) -> Result<HashSet<String>, Response> {
    let include_cases = security::security_allowed(org, viewer, "GET").await;
    incident_links::readable_endpoint_ids(get_orm_client_rw().await, org, ids, include_cases)
        .await
        .map_err(MetaHttpResponse::internal_error)
}

#[cfg(feature = "enterprise")]
async fn list_request(
    org: &str,
    incident: &str,
    viewer: &str,
    headers: &HeaderMap,
) -> Result<Response, Response> {
    let caller = rca_scope::rca_caller(org, viewer, headers).await;
    if !rca_scope::may_read_incident(org, &caller, incident).await {
        return Err(MetaHttpResponse::forbidden(
            "This analysis cannot read that incident",
        ));
    }
    security::guard_case(org, viewer, "GET", incident).await?;
    if alert_incidents::get_rw(org, incident)
        .await
        .map_err(MetaHttpResponse::internal_error)?
        .is_none()
    {
        return Err(MetaHttpResponse::not_found("Incident not found"));
    }
    if visible_link_incident(org, incident, viewer, headers, &caller)
        .await?
        .is_none()
    {
        return Err(MetaHttpResponse::forbidden(
            "This analysis cannot read that incident",
        ));
    }
    let mut visible = Vec::new();
    let conn = get_orm_client_rw().await;
    let v2 = incidents_v2_enabled();
    for link in incident_links::list_for(conn, org, incident)
        .await
        .map_err(MetaHttpResponse::internal_error)?
    {
        if !v2 && is_similarity_link(&link) {
            continue;
        }
        let other = link.other_incident(incident);
        if visible_link_incident(org, other, viewer, headers, &caller)
            .await?
            .is_some()
        {
            visible.push(link);
        }
    }
    let ids: Vec<_> = std::iter::once(incident)
        .chain(visible.iter().map(|link| link.other_incident(incident)))
        .collect();
    let rechecked = recheck_link_endpoints(org, viewer, &ids).await?;
    if !rechecked.contains(incident) {
        return Err(MetaHttpResponse::forbidden(security::case_refusal("GET")));
    }
    visible.retain(|link| rechecked.contains(link.other_incident(incident)));
    if !incidents_v2_enabled() {
        visible.retain(|link| !is_similarity_link(link));
        for link in &mut visible {
            if let Some(record) = link
                .merge_record
                .as_mut()
                .and_then(serde_json::Value::as_object_mut)
            {
                record.remove("notified_teams");
            }
        }
    }
    Ok(MetaHttpResponse::json(visible))
}

#[cfg(feature = "enterprise")]
fn is_similarity_link(link: &IncidentLink) -> bool {
    matches!(link.kind, LinkKind::Similar | LinkKind::Recurrence)
}

#[cfg(feature = "enterprise")]
async fn create_request(
    org: &str,
    incident: &str,
    actor: &str,
    request: Request,
) -> Result<Response, Response> {
    authorize_write(org, actor, &request)?;
    let Json(body) = Json::<CreateLink>::from_request(request, &())
        .await
        .map_err(|error| MetaHttpResponse::bad_request(error.body_text()))?;
    let invalid = || MetaHttpResponse::bad_request("Invalid incident link");
    let kind = match body.kind.as_str() {
        "duplicate" => LinkKind::Duplicate,
        "related" => LinkKind::Related,
        _ => return Err(invalid()),
    };
    if incident == body.related_incident_id || body.related_incident_id.is_empty() {
        return Err(invalid());
    }
    let txn = get_orm_client_rw()
        .await
        .begin()
        .await
        .map_err(MetaHttpResponse::internal_error)?;
    let (left, right) = lock_pair(&txn, org, incident, &body.related_incident_id).await?;
    security::guard_siem_case(
        org,
        actor,
        "POST",
        left.security_case || right.security_case,
    )
    .await?;
    if left.security_case != right.security_case {
        return Err(MetaHttpResponse::conflict(
            "An incident link cannot cross the security case boundary",
        ));
    }
    let (newer, older) = incident_links::canonical_pair(&left, &right);
    let now = config::utils::time::now_micros();
    let row = IncidentLink {
        id: config::ider::generate(),
        org_id: org.to_owned(),
        incident_id: newer.id.clone(),
        related_incident_id: older.id.clone(),
        kind,
        score: None,
        reasons: Vec::new(),
        merge_record: None,
        source: "human".to_owned(),
        state: LinkState::Confirmed,
        created_by: actor.to_owned(),
        created_at: now,
        updated_at: now,
        deleted_at: None,
    };
    let link = incident_links::insert_confirmed_in(&txn, row)
        .await
        .map_err(MetaHttpResponse::internal_error)?
        .ok_or_else(|| MetaHttpResponse::conflict("Incident link already exists"))?;
    txn.commit()
        .await
        .map_err(MetaHttpResponse::internal_error)?;
    Ok(MetaHttpResponse::json(link))
}

#[cfg(feature = "enterprise")]
async fn patch_request(
    org: &str,
    incident: &str,
    link: &str,
    actor: &str,
    request: Request,
) -> Result<Response, Response> {
    authorize_write(org, actor, &request)?;
    let Json(body) = Json::<PatchLink>::from_request(request, &())
        .await
        .map_err(|error| MetaHttpResponse::bad_request(error.body_text()))?;
    let conflict = || MetaHttpResponse::conflict("Invalid incident link state transition");
    let state = match body.state.as_str() {
        "confirmed" => LinkState::Confirmed,
        "dismissed" => LinkState::Dismissed,
        _ => return Err(conflict()),
    };
    let txn = get_orm_client_rw()
        .await
        .begin()
        .await
        .map_err(MetaHttpResponse::internal_error)?;
    let row = incident_links::get_for(&txn, org, incident, link)
        .await
        .map_err(MetaHttpResponse::internal_error)?
        .ok_or_else(|| MetaHttpResponse::not_found("Incident link not found"))?;
    let (left, right) = lock_pair(&txn, org, incident, row.other_incident(incident)).await?;
    security::guard_siem_case(
        org,
        actor,
        "POST",
        left.security_case || right.security_case,
    )
    .await?;
    let updated = incident_links::set_state(&txn, org, link, state)
        .await
        .map_err(MetaHttpResponse::internal_error)?
        .ok_or_else(conflict)?;
    txn.commit()
        .await
        .map_err(MetaHttpResponse::internal_error)?;
    Ok(MetaHttpResponse::json(updated))
}

#[cfg(feature = "enterprise")]
fn authorize_write(org: &str, actor: &str, request: &Request) -> Result<(), Response> {
    if !common::meta::incidents_v2::incidents_v2_enabled() {
        return Err(incidents_v2_off_response());
    }
    let delegated = request.extensions().get::<DelegatedCaller>();
    if delegated.is_some() || ack::is_ai_principal(org, actor, delegated, request.headers()) {
        return Err(MetaHttpResponse::forbidden(
            "Only a person can change incident links",
        ));
    }
    Ok(())
}

#[cfg(feature = "enterprise")]
async fn lock_pair(
    txn: &DatabaseTransaction,
    org: &str,
    left: &str,
    right: &str,
) -> Result<(Incident, Incident), Response> {
    let (first, second) = if left < right {
        (left, right)
    } else {
        (right, left)
    };
    let missing = || MetaHttpResponse::not_found("Incident not found");
    let first = alert_incidents::get_locked(txn, org, first)
        .await
        .map_err(MetaHttpResponse::internal_error)?
        .ok_or_else(missing)?;
    let second = alert_incidents::get_locked(txn, org, second)
        .await
        .map_err(MetaHttpResponse::internal_error)?
        .ok_or_else(missing)?;
    Ok((first, second))
}

#[cfg(all(test, feature = "enterprise"))]
mod tests {
    use axum::{
        body::{Body, to_bytes},
        http::StatusCode,
    };
    use infra::table::entity::incident_links::Model;
    use o2_enterprise::enterprise::common::config::with_incidents_v2;
    use serde_json::{Value, json};
    use utoipa::Path as _;

    use super::*;

    async fn open(org: &str, at: i64) -> Incident {
        alert_incidents::create(org, "P3", json!({}), "AlertId", at, None)
            .await
            .unwrap()
    }

    async fn insert(left: &Incident, right: &Incident, state: LinkState) -> String {
        insert_kind(left, right, LinkKind::Duplicate, state).await
    }

    async fn insert_kind(
        left: &Incident,
        right: &Incident,
        kind: LinkKind,
        state: LinkState,
    ) -> String {
        let (newer, older) = incident_links::canonical_pair(left, right);
        let id = config::ider::generate();
        incident_links::insert_suggested_in(
            get_orm_client_rw().await,
            vec![Model {
                id: id.clone(),
                org_id: newer.org_id.clone(),
                incident_id: newer.id.clone(),
                related_incident_id: older.id.clone(),
                kind: kind.as_str().into(),
                score: matches!(kind, LinkKind::Similar | LinkKind::Recurrence).then_some(0.8),
                reasons: r#"["same_service"]"#.into(),
                merge_record: None,
                source: "auto".into(),
                state: state.as_str().into(),
                created_by: "system".into(),
                created_at: newer.first_alert_at,
                updated_at: newer.first_alert_at,
                deleted_at: None,
            }],
        )
        .await
        .unwrap();
        id
    }

    fn write(value: Value) -> Request {
        Request::builder()
            .header("content-type", "application/json")
            .body(Body::from(value.to_string()))
            .unwrap()
    }

    fn viewer() -> Headers<UserEmail> {
        Headers(UserEmail {
            user_id: "link-reader@example.test".into(),
        })
    }

    async fn body(response: Response) -> Value {
        serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap()).unwrap()
    }

    #[tokio::test]
    async fn s41_links_get_v2_off() {
        if config::get_config().common.meta_store != "postgres" {
            return;
        }
        security::tests::meta_store().await;
        let org = config::ider::generate();
        let older = open(&org, 1).await;
        let newer = open(&org, 2).await;
        insert(&newer, &older, LinkState::Suggested).await;
        insert_kind(&newer, &older, LinkKind::Similar, LinkState::Suggested).await;
        insert_kind(&newer, &older, LinkKind::Recurrence, LinkState::Suggested).await;

        let get_links = || {
            get(
                Path((org.clone(), newer.id.clone())),
                viewer(),
                HeaderMap::new(),
            )
        };
        let response = with_incidents_v2(true, get_links()).await;
        assert_eq!(response.status(), StatusCode::OK);
        let visible = body(response).await;
        for kind in ["similar", "recurrence"] {
            let row = visible
                .as_array()
                .unwrap()
                .iter()
                .find(|row| row["kind"] == kind)
                .unwrap();
            assert_eq!(row["score"], 0.8);
            assert_eq!(row["state"], "suggested");
            assert_eq!(row["source"], "auto");
        }
        let response = with_incidents_v2(false, get_links()).await;
        assert_eq!(response.status(), StatusCode::OK);
        let visible = body(response).await;
        assert_eq!(visible.as_array().unwrap().len(), 1);
        assert_eq!(visible[0]["kind"], "duplicate");
    }

    #[tokio::test]
    async fn get_reads_both_endpoints_and_hides_the_inaccessible_case_with_v2_off() {
        security::tests::meta_store().await;
        let org = config::ider::generate();
        let earlier = open(&org, 1).await;
        let later = open(&org, 2).await;
        let case = open(&org, 3).await;
        let link = insert(&later, &earlier, LinkState::Suggested).await;
        let hidden = insert(&case, &later, LinkState::Suggested).await;
        alert_incidents::mark_security_case(&org, &case.id)
            .await
            .unwrap();
        security::tests::grant(&viewer().0.user_id, &[]);

        let get_for = |incident: &Incident| {
            get(
                Path((org.clone(), incident.id.clone())),
                viewer(),
                HeaderMap::new(),
            )
        };
        for incident in [&later, &earlier] {
            let response = with_incidents_v2(false, get_for(incident)).await;
            assert_eq!(response.status(), StatusCode::OK);
            let rows = body(response).await;
            assert_eq!(rows.as_array().unwrap().len(), 1);
            assert_eq!(rows[0]["id"], link);
            assert_eq!(rows[0]["incident_id"], later.id);
            assert_eq!(rows[0]["related_incident_id"], earlier.id);
            assert_eq!(rows[0]["reasons"], json!(["same_service"]));
        }
        assert_eq!(get_for(&case).await.status(), StatusCode::FORBIDDEN);
        security::tests::grant(&viewer().0.user_id, &["GET"]);
        assert_eq!(body(get_for(&later).await).await[0]["id"], hidden);
    }

    #[tokio::test]
    async fn post_confirms_a_human_link_and_rejects_unsupported_kinds_and_cross_case_pairs() {
        security::tests::meta_store().await;
        let org = config::ider::generate();
        let left = open(&org, 1).await;
        let right = open(&org, 2).await;
        let post_link = |kind| {
            post(
                Path((org.clone(), left.id.clone())),
                viewer(),
                write(json!({"related_incident_id": right.id, "kind": kind})),
            )
        };
        for kind in ["duplicate", "related"] {
            let response = with_incidents_v2(true, post_link(kind)).await;
            assert_eq!(response.status(), StatusCode::OK);
            let link = body(response).await;
            assert_eq!(link["kind"], kind);
            assert_eq!(link["state"], "confirmed");
            assert_eq!(link["source"], "human");
            assert_eq!(link["created_by"], viewer().0.user_id);
        }
        for kind in [
            "similar",
            "recurrence",
            "merged_into",
            "split_from",
            "unknown",
        ] {
            assert_eq!(
                with_incidents_v2(true, post_link(kind)).await.status(),
                StatusCode::BAD_REQUEST
            );
        }
        alert_incidents::mark_security_case(&org, &right.id)
            .await
            .unwrap();
        security::tests::grant(&viewer().0.user_id, &[]);
        assert_eq!(
            with_incidents_v2(true, post_link("related")).await.status(),
            StatusCode::FORBIDDEN
        );
        security::tests::grant(&viewer().0.user_id, &["POST"]);
        assert_eq!(
            with_incidents_v2(true, post_link("related")).await.status(),
            StatusCode::CONFLICT
        );
    }

    #[tokio::test]
    async fn patch_enforces_every_state_transition_from_either_endpoint() {
        security::tests::meta_store().await;
        let org = config::ider::generate();
        let earlier = open(&org, 1).await;
        for (from, valid) in [
            (LinkState::Suggested, &["confirmed", "dismissed"][..]),
            (LinkState::Confirmed, &["dismissed"][..]),
            (LinkState::Dismissed, &[][..]),
            (LinkState::Undone, &[][..]),
        ] {
            for to in ["suggested", "confirmed", "dismissed", "undone", "unknown"] {
                let other = open(&org, 2).await;
                let link = insert(&other, &earlier, from).await;
                let response = with_incidents_v2(
                    true,
                    patch(
                        Path((org.clone(), earlier.id.clone(), link.clone())),
                        viewer(),
                        write(json!({"state": to})),
                    ),
                )
                .await;
                if valid.contains(&to) {
                    assert_eq!(response.status(), StatusCode::OK);
                    let updated = body(response).await;
                    assert_eq!(updated["id"], link);
                    assert_eq!(updated["state"], to);
                } else {
                    assert_eq!(response.status(), StatusCode::CONFLICT, "{from:?} -> {to}");
                }
            }
        }
    }

    #[tokio::test]
    async fn writes_refuse_the_off_state_and_ai_principals_before_parsing_the_body() {
        let post_path = || Path(("org".into(), "incident".into()));
        let patch_path = || Path(("org".into(), "incident".into(), "link".into()));
        let invalid = || write(json!({}));
        let off_post = with_incidents_v2(false, post(post_path(), viewer(), invalid())).await;
        let off_patch = with_incidents_v2(false, patch(patch_path(), viewer(), invalid())).await;
        assert_eq!(off_post.status(), StatusCode::CONFLICT);
        assert_eq!(off_patch.status(), StatusCode::CONFLICT);

        let agent = || {
            Headers(UserEmail {
                user_id: "o2-sre-agent.org-org@openobserve.internal".into(),
            })
        };
        assert_eq!(
            with_incidents_v2(true, post(post_path(), agent(), invalid()))
                .await
                .status(),
            StatusCode::FORBIDDEN,
        );
        assert_eq!(
            with_incidents_v2(true, patch(patch_path(), agent(), invalid()))
                .await
                .status(),
            StatusCode::FORBIDDEN,
        );
    }

    #[test]
    fn only_the_links_read_is_exposed_to_mcp() {
        let get = serde_json::to_value(super::__path_get::operation()).unwrap();
        assert_eq!(get["x-o2-mcp"]["enabled"], true);
        for operation in [
            super::__path_post::operation(),
            super::__path_patch::operation(),
        ] {
            assert_eq!(
                serde_json::to_value(operation).unwrap()["x-o2-mcp"],
                json!({"enabled": false})
            );
        }
    }
}
