// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

#[cfg(feature = "enterprise")]
use axum::{
    Json,
    http::{HeaderValue, StatusCode, header},
    response::IntoResponse,
};
use axum::{
    extract::{Path, Query, Request, rejection::QueryRejection},
    http::HeaderMap,
    response::Response,
};
#[cfg(feature = "enterprise")]
use common::meta::incidents_v2::incidents_v2_enabled;
use common::meta::incidents_v2::incidents_v2_off_response;
#[cfg(feature = "enterprise")]
use config::meta::alerts::recovery::transitions::RecoveryEvent;
use openobserve_api_common::extractors::Headers;
#[cfg(feature = "enterprise")]
use openobserve_core::alerts::incidents::{
    mitigations::{
        DefaultRecoveryCondition, MitigationError, default_recovery_condition, ensure_open,
        ensure_recordable,
    },
    recovery::checks::{self, Cancelled, CheckPatch, RecoveryCheckList, RecoveryCheckView},
};
use openobserve_core::auth::UserEmail;
use serde::Deserialize;

#[cfg(feature = "enterprise")]
use super::incident_mitigations::{authorize, error_response, guard_recovery_logs, json_body};
use crate::common::meta::http::HttpResponse as MetaHttpResponse;
#[cfg(feature = "enterprise")]
use crate::request::security;

#[derive(Deserialize)]
pub struct DefaultRecoveryQuery {
    pub expect_effect_secs: Option<i32>,
}

#[cfg_attr(feature = "enterprise", utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/recovery_checks",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "ListIncidentRecoveryChecks",
    summary = "List incident recovery checks",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path),
        ("incident_id" = String, Path),
        ("If-None-Match" = Option<String>, Header),
    ),
    responses(
        (status = 200, description = "Recovery checks", body = RecoveryCheckList, headers(("ETag" = String))),
        (status = 304, description = "Recovery checks unchanged", headers(("ETag" = String))),
        (status = 403, description = "Caller cannot read the incident"),
        (status = 404, description = "Incident not found"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
#[cfg_attr(not(feature = "enterprise"), utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/recovery_checks",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "ListIncidentRecoveryChecks",
    summary = "List incident recovery checks",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("incident_id" = String, Path)),
    responses((status = 409, description = "Incidents v2 is off", body = MetaHttpResponse)),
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
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, incident, user, headers);
        incidents_v2_off_response()
    }
    #[cfg(feature = "enterprise")]
    {
        match list_request(&org, &incident, &user.user_id, &headers).await {
            Ok(response) | Err(response) => response,
        }
    }
}

#[cfg_attr(feature = "enterprise", utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/recovery_checks/default",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "GetDefaultIncidentRecoveryCondition",
    summary = "Preview the default incident recovery condition",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path),
        ("incident_id" = String, Path),
        ("expect_effect_secs" = Option<i32>, Query, minimum = 60, maximum = 7200),
    ),
    responses(
        (status = 200, description = "Default recovery condition", body = DefaultRecoveryCondition),
        (status = 400, description = "Invalid expected effect in seconds"),
        (status = 403, description = "Caller cannot read the incident or it is a security case"),
        (status = 404, description = "Incident not found"),
        (status = 409, description = "Incident is closed or Incidents v2 is off", body = MetaHttpResponse),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
#[cfg_attr(not(feature = "enterprise"), utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/recovery_checks/default",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "GetDefaultIncidentRecoveryCondition",
    summary = "Preview the default incident recovery condition",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path),
        ("incident_id" = String, Path),
        ("expect_effect_secs" = Option<i32>, Query, minimum = 60, maximum = 7200),
    ),
    responses((status = 409, description = "Incidents v2 is off", body = MetaHttpResponse)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
pub async fn get_default(
    Path((org, incident)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
    headers: HeaderMap,
    query: Result<Query<DefaultRecoveryQuery>, QueryRejection>,
) -> Response {
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, incident, user, headers, query);
        incidents_v2_off_response()
    }
    #[cfg(feature = "enterprise")]
    {
        if !incidents_v2_enabled() {
            return incidents_v2_off_response();
        }
        match default_request(&org, &incident, &user.user_id, &headers, query).await {
            Ok(response) | Err(response) => response,
        }
    }
}

#[cfg_attr(feature = "enterprise", utoipa::path(
    patch,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/recovery_checks/{check_id}",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "EditIncidentRecoveryCheck",
    summary = "Edit an incident recovery check",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("incident_id" = String, Path), ("check_id" = String, Path)),
    request_body = CheckPatch,
    responses(
        (status = 200, description = "Recovery check updated", body = RecoveryCheckView),
        (status = 400, description = "Invalid recovery condition"),
        (status = 403, description = "Caller cannot edit the check"),
        (status = 404, description = "Incident or recovery check not found"),
        (status = 409, description = "Check state conflict or Incidents v2 is off"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
#[cfg_attr(not(feature = "enterprise"), utoipa::path(
    patch,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/recovery_checks/{check_id}",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "EditIncidentRecoveryCheck",
    summary = "Edit an incident recovery check",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("incident_id" = String, Path), ("check_id" = String, Path)),
    responses((status = 409, description = "Incidents v2 is off", body = MetaHttpResponse)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
pub async fn patch(
    Path((org, incident, check)): Path<(String, String, String)>,
    Headers(user): Headers<UserEmail>,
    request: Request,
) -> Response {
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, incident, check, user, request);
        incidents_v2_off_response()
    }
    #[cfg(feature = "enterprise")]
    {
        if let Err(response) = authorize(&user.user_id, &org, &request) {
            return response;
        }
        let body = match json_body(request).await {
            Ok(body) => body,
            Err(response) => return response,
        };
        match checks::edit(&org, &incident, &check, &user.user_id, body).await {
            Ok(result) => Json(result).into_response(),
            Err(error) => error_response(error),
        }
    }
}

#[cfg_attr(feature = "enterprise", utoipa::path(
    delete,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/recovery_checks/{check_id}",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "CancelIncidentRecoveryCheck",
    summary = "Cancel an incident recovery check",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("incident_id" = String, Path), ("check_id" = String, Path)),
    responses(
        (status = 200, description = "Recovery check cancelled", body = Cancelled),
        (status = 403, description = "Caller cannot cancel the check"),
        (status = 404, description = "Incident or recovery check not found"),
        (status = 409, description = "Check state conflict or Incidents v2 is off"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
#[cfg_attr(not(feature = "enterprise"), utoipa::path(
    delete,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/recovery_checks/{check_id}",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "CancelIncidentRecoveryCheck",
    summary = "Cancel an incident recovery check",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("incident_id" = String, Path), ("check_id" = String, Path)),
    responses((status = 409, description = "Incidents v2 is off", body = MetaHttpResponse)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
pub async fn delete(
    Path((org, incident, check)): Path<(String, String, String)>,
    Headers(user): Headers<UserEmail>,
    request: Request,
) -> Response {
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, incident, check, user, request);
        incidents_v2_off_response()
    }
    #[cfg(feature = "enterprise")]
    {
        if let Err(response) = authorize(&user.user_id, &org, &request) {
            return response;
        }
        match checks::cancel(&org, &incident, &check, &user.user_id).await {
            Ok(result) => Json(result).into_response(),
            Err(error) => error_response(error),
        }
    }
}

#[cfg(feature = "enterprise")]
async fn default_request(
    org: &str,
    incident: &str,
    viewer: &str,
    headers: &HeaderMap,
    query: Result<Query<DefaultRecoveryQuery>, QueryRejection>,
) -> Result<Response, Response> {
    let Query(query) = query.map_err(IntoResponse::into_response)?;
    let (row, caller) = security::read_incident_for_v2(org, incident, viewer, headers).await?;
    let preview = default_recovery_condition(&row, viewer, query.expect_effect_secs, move |logs| {
        guard_recovery_logs(org, viewer, logs)
    })
    .await
    .map_err(|error| {
        if let MitigationError::Internal(inner) = &error
            && let Some(archived) = super::incident_archive::archived_cause(inner)
        {
            return super::incident_archive::archived_conflict(archived);
        }
        match error {
            MitigationError::Db(_) | MitigationError::Internal(_) => {
                log::error!("[incidents] Recovery preview for {org}/{incident} failed: {error:#}");
                MetaHttpResponse::internal_error("Could not preview the recovery condition")
            }
            error => error_response(error),
        }
    })?;
    infra::race_point!("incident_recovery_default.after_prepare");
    infra::race_point!("incident_recovery_default.before_recheck");
    security::recheck_incident_v2_scope(&row, &caller, viewer, headers).await?;
    let current = security::read_incident_v2_row(org, incident).await?;
    ensure_recordable(&current).map_err(error_response)?;
    ensure_open(&current, RecoveryEvent::Record).map_err(error_response)?;
    Ok(Json(preview).into_response())
}

#[cfg(feature = "enterprise")]
async fn list_request(
    org: &str,
    incident: &str,
    viewer: &str,
    headers: &HeaderMap,
) -> Result<Response, Response> {
    use security::rca_scope;

    let caller = rca_scope::rca_caller(org, viewer, headers).await;
    let forbidden = || MetaHttpResponse::forbidden("This analysis cannot read that incident");
    if !rca_scope::may_read_incident(org, &caller, incident).await {
        return Err(forbidden());
    }
    let mut read = checks::list(org, incident, viewer)
        .await
        .map_err(error_response)?;
    let security_case = read.security_case || security::incident_touches_siem(org, incident).await;
    security::guard_siem_case(org, viewer, "GET", security_case).await?;
    read.restrict_case_denials(security_case);
    if let rca_scope::RcaCaller::Bound { run_id, .. } = &caller
        && caller.own_incident() != Some(incident)
    {
        let session = headers
            .get(rca_scope::ASSISTANT_SESSION_HEADER)
            .and_then(|value| value.to_str().ok())
            .ok_or_else(forbidden)?;
        if !infra::table::rca_fence::record_incident_history_read(org, run_id, session, incident)
            .await
            .map_err(MetaHttpResponse::internal_error)?
        {
            return Err(forbidden());
        }
    }
    let etag = HeaderValue::from_str(&read.etag).map_err(MetaHttpResponse::internal_error)?;
    let requested = headers.get_all(header::IF_NONE_MATCH);
    let mut response =
        if read.matches_etag(requested.iter().filter_map(|value| value.to_str().ok())) {
            StatusCode::NOT_MODIFIED.into_response()
        } else {
            Json(read.into_body().map_err(MetaHttpResponse::internal_error)?).into_response()
        };
    response.headers_mut().insert(header::ETAG, etag);
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-cache"),
    );
    response.headers_mut().append(
        header::VARY,
        HeaderValue::from_static("Authorization, Cookie"),
    );
    Ok(response)
}

#[cfg(all(test, feature = "enterprise"))]
mod tests {
    use axum::body::to_bytes;
    use common::meta::incidents_v2::{INCIDENTS_V2_OFF_MESSAGE, recovery_settings};
    use config::{meta::alerts::alert::Alert, utils::time::now_micros};
    use infra::{
        db::get_orm_client_rw,
        table::{alert_incidents, incident_recovery_checks},
    };
    use o2_enterprise::enterprise::common::config::with_incidents_v2;
    use serde_json::{Value, json};
    use utoipa::Path as _;

    use super::*;

    #[test]
    fn recovery_check_operations_are_disabled_for_mcp() {
        for operation in [
            super::__path_get::operation(),
            super::__path_patch::operation(),
            super::__path_delete::operation(),
        ] {
            let document = serde_json::to_value(operation).unwrap();
            assert_eq!(document["x-o2-mcp"], json!({"enabled": false}));
        }
    }

    #[tokio::test]
    async fn recovery_checks_http_returns_304_and_empty_body_for_same_etag() {
        security::tests::meta_store().await;
        let org = config::ider::generate();
        let incident = alert_incidents::create(
            &org,
            "P3",
            json!({}),
            "AlertId",
            now_micros(),
            Some("Recovery check polling".to_owned()),
        )
        .await
        .unwrap();
        let get_checks = |headers| {
            get(
                Path((org.clone(), incident.id.clone())),
                Headers(UserEmail {
                    user_id: "viewer".to_owned(),
                }),
                headers,
            )
        };

        let first = get_checks(HeaderMap::new()).await;
        assert_eq!(first.status(), StatusCode::OK);
        let etag = first.headers()[header::ETAG].clone();
        let mut headers = HeaderMap::new();
        headers.insert(header::IF_NONE_MATCH, etag.clone());
        let unchanged = get_checks(headers).await;
        assert_eq!(unchanged.status(), StatusCode::NOT_MODIFIED);
        assert_eq!(unchanged.headers()[header::ETAG], etag);
        assert!(
            to_bytes(unchanged.into_body(), usize::MAX)
                .await
                .unwrap()
                .is_empty()
        );
    }

    #[tokio::test]
    async fn gaps_b5_recovery_pre_fix_http_revalidates_for_case_and_stream_access() {
        use config::meta::stream::StreamType;
        use openobserve_core::authz::{QuerySource, TypedStream, fake_checker};
        use sea_orm::TransactionTrait as _;

        if config::get_config().common.meta_store != "postgres" {
            return;
        }
        security::tests::meta_store().await;
        let org = config::ider::generate();
        let viewer = format!("pre-fix-{org}@example.test");
        let now = now_micros();
        let row = alert_incidents::create(&org, "P3", json!({}), "AlertId", now, None)
            .await
            .unwrap();
        let stream = TypedStream {
            org_id: org.clone(),
            stream_type: StreamType::Traces,
            name: "pre_fix_traces".to_owned(),
        };
        let sources = [QuerySource::Stream {
            org_id: org.clone(),
            stream_type: stream.stream_type,
            name: stream.name.clone(),
        }];
        let point = json!({"ts": now - 30_000_000, "value": 0.0});
        let db = get_orm_client_rw().await;
        let txn = db.begin().await.unwrap();
        incident_recovery_checks::insert_in(
            &txn,
            infra::table::entity::incident_recovery_checks::Model {
                id: config::ider::generate(),
                org_id: org.clone(),
                incident_id: row.id.clone(),
                attempt_id: config::ider::generate(),
                state: "unverified".to_owned(),
                state_reason: Some("creator lost read access to pre_fix_traces".to_owned()),
                source: "traces_red".to_owned(),
                target: json!({"sources": sources}).to_string(),
                measure: json!({
                    "kind": "ratio", "cv": 1, "unit": "%", "reducer": "sum",
                    "numerator": "errors", "denominator": "spans", "volume_probe": "spans",
                    "pre_fix_samples": [point.clone()]
                })
                .to_string(),
                recent_samples: "[]".to_owned(),
                created_by: viewer.clone(),
                trigger_at: now,
                ..Default::default()
            },
            now,
        )
        .await
        .unwrap();
        txn.commit().await.unwrap();
        let get_checks = |headers| {
            get(
                Path((org.clone(), row.id.clone())),
                Headers(UserEmail {
                    user_id: viewer.clone(),
                }),
                headers,
            )
        };
        with_incidents_v2(true, async {
            alert_incidents::mark_security_case(&org, &row.id)
                .await
                .unwrap();
            security::tests::grant(&viewer, &["GET"]);
            let checker = fake_checker();
            checker.grant_read(&viewer, &stream);
            let visible = get_checks(HeaderMap::new()).await;
            assert_eq!(visible.status(), StatusCode::OK);
            let etag = visible.headers()[header::ETAG].clone();
            assert_eq!(
                body(visible).await["checks"][0]["pre_fix_samples"],
                json!([point])
            );
            let mut conditional = HeaderMap::new();
            conditional.insert(header::IF_NONE_MATCH, etag.clone());
            assert_eq!(
                get_checks(conditional.clone()).await.status(),
                StatusCode::NOT_MODIFIED
            );

            checker.revoke_read(&viewer, &stream);
            let denied = get_checks(conditional.clone()).await;
            assert_eq!(denied.status(), StatusCode::OK);
            assert_ne!(denied.headers()[header::ETAG], etag);
            let check = &body(denied).await["checks"][0];
            assert!(check.get("pre_fix_samples").is_none());
            assert!(check.get("denied_streams").is_none());
            assert!(check["state_reason"].is_null());
            assert!(!check.to_string().contains("pre_fix_traces"));

            security::tests::grant(&viewer, &[]);
            assert_eq!(
                get_checks(conditional).await.status(),
                StatusCode::FORBIDDEN
            );
        })
        .await;
    }

    async fn preview(org: &str, id: &str, expect_effect_secs: Option<i32>) -> Response {
        preview_as(org, id, "viewer", expect_effect_secs).await
    }

    async fn preview_as(
        org: &str,
        id: &str,
        viewer: &str,
        expect_effect_secs: Option<i32>,
    ) -> Response {
        get_default(
            Path((org.to_owned(), id.to_owned())),
            Headers(UserEmail {
                user_id: viewer.to_owned(),
            }),
            HeaderMap::new(),
            Ok(Query(DefaultRecoveryQuery { expect_effect_secs })),
        )
        .await
    }

    async fn body(response: Response) -> Value {
        let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    async fn attach_opening_alert(
        row: &infra::table::entity::alert_incidents::Model,
        alert: Alert,
    ) {
        use config::meta::folder::{DEFAULT_FOLDER, Folder, FolderType};
        use infra::table::{alerts, folders};

        let db = get_orm_client_rw().await;
        folders::get_or_create_with(
            db,
            &row.org_id,
            Folder {
                folder_id: DEFAULT_FOLDER.to_owned(),
                name: "Alerts".to_owned(),
                ..Default::default()
            },
            FolderType::Alerts,
        )
        .await
        .unwrap();
        let alert = alerts::create(db, &row.org_id, DEFAULT_FOLDER, alert, false)
            .await
            .unwrap();
        alert_incidents::add_alert_to_incident(
            &row.id,
            &alert.id.unwrap().to_string(),
            &alert.name,
            "internal",
            row.first_alert_at,
            "primary_match",
        )
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn gaps_b1_default_recovery_returns_no_signal_and_leaves_the_incident_unchanged() {
        if config::get_config().common.meta_store != "postgres" {
            return;
        }
        security::tests::meta_store().await;
        let org = config::ider::generate();
        let row = alert_incidents::create(&org, "P3", json!({}), "AlertId", now_micros(), None)
            .await
            .unwrap();
        for (effect, expected) in [
            (None, recovery_settings().expect_effect_secs),
            (Some(60), 60),
            (Some(7200), 7200),
        ] {
            let response = with_incidents_v2(true, preview(&org, &row.id, effect)).await;
            assert_eq!(response.status(), StatusCode::OK);
            assert_eq!(
                body(response).await,
                json!({
                    "state": "no_signal",
                    "expect_effect_secs": expected,
                    "volume_floor_pct": 50,
                    "scopes": 0,
                })
            );
        }
        for invalid in [59, 7201] {
            let response = with_incidents_v2(true, preview(&org, &row.id, Some(invalid))).await;
            assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        }
        assert_eq!(
            alert_incidents::get_rw(&org, &row.id).await.unwrap(),
            Some(row.clone())
        );
        assert!(
            incident_recovery_checks::list(get_orm_client_rw().await, &org, &row.id)
                .await
                .unwrap()
                .is_empty()
        );
    }

    #[tokio::test]
    async fn gaps_b1_default_recovery_returns_conflict_when_v2_is_off() {
        let response = with_incidents_v2(false, preview("org", "incident", None)).await;
        assert_eq!(response.status(), StatusCode::CONFLICT);
        assert_eq!(body(response).await["message"], INCIDENTS_V2_OFF_MESSAGE);
    }

    #[tokio::test]
    async fn gaps_b1_default_recovery_denies_the_private_source_before_planning() {
        use config::meta::{alerts::Operator, stream::StreamType};
        use openobserve_core::authz::{TypedStream, fake_checker};

        if config::get_config().common.meta_store != "postgres" {
            return;
        }
        security::tests::meta_store().await;
        let org = config::ider::generate();
        let viewer = format!("preview-{org}@example.com");
        let stream = TypedStream {
            org_id: org.clone(),
            stream_type: StreamType::Logs,
            name: "private_recovery_stream".to_owned(),
        };
        let checker = fake_checker();
        let row = alert_incidents::create(&org, "P3", json!({}), "AlertId", now_micros(), None)
            .await
            .unwrap();
        let mut alert = Alert::default();
        alert.org_id = org.clone();
        alert.name = "Private recovery alert".to_owned();
        alert.stream_type = stream.stream_type;
        alert.stream_name = stream.name.clone();
        alert.trigger_condition.operator = Operator::EqualTo;
        attach_opening_alert(&row, alert).await;

        let denied = with_incidents_v2(true, preview_as(&org, &row.id, &viewer, Some(60))).await;
        assert_eq!(denied.status(), StatusCode::OK);
        assert_eq!(
            body(denied).await,
            json!({"state": "not_readable", "expect_effect_secs": 60, "volume_floor_pct": 50,
                "scopes": 0})
        );

        checker.grant_read(&viewer, &stream);
        let readable = with_incidents_v2(true, preview_as(&org, &row.id, &viewer, Some(60))).await;
        assert_eq!(readable.status(), StatusCode::OK);
        assert_eq!(body(readable).await["state"], "cannot_measure");
    }

    #[tokio::test]
    async fn gaps_b1_incident_reads_use_the_stored_case_marker_after_alert_conversion() {
        use crate::request::alerts::{
            incident_page_team::{OwningTeamsQuery, owning_teams},
            incidents::get_incident,
        };

        if config::get_config().common.meta_store != "postgres" {
            return;
        }
        security::tests::meta_store().await;
        let org = config::ider::generate();
        let viewer = format!("case-guard-{org}@example.com");
        security::tests::grant(&viewer, &[]);
        let row = alert_incidents::create(&org, "P3", json!({}), "AlertId", now_micros(), None)
            .await
            .unwrap();
        let mut alert = Alert::default();
        alert.org_id = org.clone();
        alert.name = "Opening alert".to_owned();
        alert.stream_name = "converted_alert_logs".to_owned();
        alert.context_attributes =
            Some([(security::SIEM_ATTRIBUTE.to_owned(), "true".to_owned())].into());
        attach_opening_alert(&row, alert).await;
        let path = || Path((org.clone(), row.id.clone()));
        let headers = || {
            Headers(UserEmail {
                user_id: viewer.clone(),
            })
        };
        let detail = get_incident(path(), headers(), HeaderMap::new()).await;
        assert_eq!(detail.status(), StatusCode::OK);
        let detail = body(detail).await;
        assert_eq!(detail["alerts"], json!([]));
        assert_eq!(detail["triggers"][0]["alert_name"], "Opening alert");

        with_incidents_v2(true, async {
            let teams = owning_teams(
                path(),
                headers(),
                HeaderMap::new(),
                Ok(Query(OwningTeamsQuery {
                    services: "checkout".to_owned(),
                })),
            )
            .await;
            assert_eq!(teams.status(), StatusCode::OK);
            let recovery = preview_as(&org, &row.id, &viewer, Some(60)).await;
            assert_eq!(recovery.status(), StatusCode::OK);
        })
        .await;
    }

    #[tokio::test]
    async fn gaps_b1_default_recovery_refuses_an_incident_resolved_during_preview() {
        if config::get_config().common.meta_store != "postgres" {
            return;
        }
        security::tests::meta_store().await;
        let org = config::ider::generate();
        let row = alert_incidents::create(&org, "P3", json!({}), "AlertId", now_micros(), None)
            .await
            .unwrap();
        let race = infra::race::Barriers::new();
        race.arm("incident_recovery_default.after_prepare", 2)
            .arm("incident_recovery_default.before_recheck", 2);
        let request = race.run(with_incidents_v2(true, preview(&org, &row.id, None)));
        let close = async {
            race.wait("incident_recovery_default.after_prepare").await;
            alert_incidents::update_status_by(&org, &row.id, "resolved", "closer@example.com")
                .await
                .unwrap();
            race.wait("incident_recovery_default.before_recheck").await;
        };
        let (response, ()) = tokio::join!(request, close);
        race.assert_all_met();
        assert_eq!(response.status(), StatusCode::CONFLICT);
        assert_eq!(
            body(response).await["message"],
            "The incident recovery transition was refused"
        );
    }
}
