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

//! Downtime handlers: enterprise-only (D1), 403 in the OSS build and while the flag is off.

use axum::{Extension, extract::Path, http::HeaderMap, response::Response};
#[cfg(feature = "enterprise")]
use axum::{
    Json,
    extract::{Query, rejection::JsonRejection},
};
use config::meta::downtimes::{
    CancelDowntimeQuery, CreateDowntimeResponse, Downtime, DowntimeDetail, DowntimeRequest,
    DowntimeTestRequest, DowntimeTestResult, ExtendDowntimeRequest, ExtendDowntimeResponse,
    ListDowntimesQuery, ListDowntimesResponse, MoveDowntimesRequest, PreviewRequest,
    PreviewResponse, ResourcesRequest, ResourcesResponse, ValuesRequest, ValuesResponse,
};
use openobserve_api_common::{auth::delegation::DelegatedCaller, extractors::Headers};
use serde::Deserialize;
use utoipa::IntoParams;

use crate::{common::meta::http::HttpResponse as MetaHttpResponse, service::auth::UserEmail};

/// The destination folder of a create, when given in the query as the route check reads it.
#[derive(Debug, Default, Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
pub struct FolderQuery {
    pub folder: Option<String>,
}

/// ListDowntimes
#[utoipa::path(
    get,
    path = "/v2/{org_id}/downtimes",
    context_path = "/api",
    tag = "Downtimes",
    operation_id = "ListDowntimes",
    summary = "List downtimes",
    description = "Lists the downtimes in the folders the user may list, with their status, windows and match counts. The `counts` follow every filter except `status`, so each status keeps its total.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name"), ListDowntimesQuery),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = ListDowntimesResponse),
        (status = 400, description = "Unknown `status` or `repeat` value", content_type = "application/json", body = ()),
        (status = 403, description = "Forbidden or not enabled", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true})),
        ("x-o2-ratelimit" = json!({"module": "Downtimes", "operation": "list"}))
    )
)]
pub async fn list_downtimes(
    Path(org_id): Path<String>,
    #[cfg(feature = "enterprise")] Query(query): Query<ListDowntimesQuery>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        respond(openobserve_core::downtimes::list(&org_id, &user_email.user_id, &query).await)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, user_email);
        not_supported()
    }
}

/// CreateDowntime
#[utoipa::path(
    post,
    path = "/v2/{org_id}/downtimes",
    context_path = "/api",
    tag = "Downtimes",
    operation_id = "CreateDowntime",
    summary = "Create a downtime",
    description = "Creates a downtime. Quick mute uses this route with one target and specific ids.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name"), FolderQuery),
    request_body(content = DowntimeRequest, description = "Downtime definition", content_type = "application/json"),
    responses(
        (status = 201, description = "Created", content_type = "application/json", body = CreateDowntimeResponse),
        (status = 400, description = "Invalid request", content_type = "application/json", body = ()),
        (status = 403, description = "Forbidden or not enabled", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true})),
        ("x-o2-ratelimit" = json!({"module": "Downtimes", "operation": "create"}))
    )
)]
pub async fn create_downtime(
    Path(org_id): Path<String>,
    #[cfg(feature = "enterprise")] Query(folder): Query<FolderQuery>,
    Headers(user_email): Headers<UserEmail>,
    delegated: Option<Extension<DelegatedCaller>>,
    headers: HeaderMap,
    #[cfg(feature = "enterprise")] body: Result<Json<DowntimeRequest>, JsonRejection>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let mut req = match body_of(body) {
            Ok(req) => req,
            Err(response) => return response,
        };
        let caller = crate::request::alerts::ack::caller_of(
            &org_id,
            &user_email.user_id,
            delegated.as_deref(),
            &headers,
        );
        if let Some(folder) = folder.folder.filter(|f| !f.is_empty()) {
            req.folder_id = folder;
        }
        if req.folder_id.is_empty() {
            req.folder_id = config::meta::folder::DEFAULT_FOLDER.to_string();
        }
        if !crate::service::auth::check_folder_write_permissions(
            &org_id,
            &user_email.user_id,
            "downtime_folders",
            &req.folder_id,
        )
        .await
        {
            return MetaHttpResponse::forbidden("You cannot create downtimes in this folder.");
        }
        match openobserve_core::downtimes::create(&org_id, &caller, req).await {
            Ok(downtime) => created(downtime.id),
            Err(e) => error_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, user_email, delegated, headers);
        not_supported()
    }
}

/// PreviewDowntime
#[utoipa::path(
    post,
    path = "/v2/{org_id}/downtimes/preview",
    context_path = "/api",
    tag = "Downtimes",
    operation_id = "PreviewDowntime",
    summary = "Preview what a downtime covers",
    description = "Lists, per module, what the targets match today, the alerts decided at fire time, and the items a resource refinement cannot decide. Entries are limited to resources the user may read; totals count everything.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    request_body(content = PreviewRequest, description = "Condition and targets", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = PreviewResponse),
        (status = 403, description = "Forbidden or not enabled", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true})),
        ("x-o2-ratelimit" = json!({"module": "Downtimes", "operation": "create"}))
    )
)]
pub async fn preview_downtime(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    #[cfg(feature = "enterprise")] Json(req): Json<PreviewRequest>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        respond(openobserve_core::downtimes::preview(&org_id, &user_email.user_id, &req).await)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, user_email);
        not_supported()
    }
}

/// DowntimeResources
#[utoipa::path(
    post,
    path = "/v2/{org_id}/downtimes/resources",
    context_path = "/api",
    tag = "Downtimes",
    operation_id = "DowntimeResources",
    summary = "Resources behind a condition",
    description = "The values of a finer dimension, such as host, that co-occur with the condition, for refining a downtime to some resources.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    request_body(content = ResourcesRequest, description = "Condition and the dimension to refine by", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = ResourcesResponse),
        (status = 400, description = "Invalid request", content_type = "application/json", body = ()),
        (status = 403, description = "Forbidden or not enabled", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})),
        ("x-o2-ratelimit" = json!({"module": "Downtimes", "operation": "create"}))
    )
)]
pub async fn downtime_resources(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    #[cfg(feature = "enterprise")] Json(req): Json<ResourcesRequest>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        respond(openobserve_core::downtimes::resources(&org_id, &user_email.user_id, &req).await)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, user_email);
        not_supported()
    }
}

/// DowntimeValues
#[utoipa::path(
    post,
    path = "/v2/{org_id}/downtimes/values",
    context_path = "/api",
    tag = "Downtimes",
    operation_id = "DowntimeValues",
    summary = "Suggested values of a dimension",
    description = "Values of one dimension for the condition value box and the resource picker, from the alerts, anomaly detections and SLOs, the service registry and, for a non-priority dimension, a one-hour search. `partial` is true when the search did not answer within 2 s.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    request_body(content = ValuesRequest, description = "The dimension, the typed prefix and the condition so far", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = ValuesResponse),
        (status = 400, description = "Invalid request", content_type = "application/json", body = ()),
        (status = 403, description = "Forbidden or not enabled", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})),
        ("x-o2-ratelimit" = json!({"module": "Downtimes", "operation": "create"}))
    )
)]
pub async fn downtime_values(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    #[cfg(feature = "enterprise")] Json(req): Json<ValuesRequest>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        respond(openobserve_core::downtimes::values(&org_id, &user_email.user_id, &req).await)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, user_email);
        not_supported()
    }
}

/// GetDowntime
#[utoipa::path(
    get,
    path = "/v2/{org_id}/downtimes/{downtime_id}",
    context_path = "/api",
    tag = "Downtimes",
    operation_id = "GetDowntime",
    summary = "Get a downtime",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("downtime_id" = String, Path, description = "Downtime id"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = DowntimeDetail),
        (status = 403, description = "Forbidden or not enabled", content_type = "application/json", body = ()),
        (status = 404, description = "Not found", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true})),
        ("x-o2-ratelimit" = json!({"module": "Downtimes", "operation": "get"}))
    )
)]
pub async fn get_downtime(
    Path((org_id, downtime_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        respond(openobserve_core::downtimes::get(&org_id, &user_email.user_id, &downtime_id).await)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, downtime_id, user_email);
        not_supported()
    }
}

/// UpdateDowntime
#[utoipa::path(
    put,
    path = "/v2/{org_id}/downtimes/{downtime_id}",
    context_path = "/api",
    tag = "Downtimes",
    operation_id = "UpdateDowntime",
    summary = "Update a downtime",
    description = "Edits the condition, targets, schedule, reason and banner. The folder changes only through move. The body must carry the `version` the downtime was loaded at. A finished downtime (ended, ended early or cancelled) cannot be edited; duplicate it instead. After the first window started, the schedule cannot change, and on a downtime with an SLO target the condition, the SLO target and its `slo_mode` cannot change either. The end can change, but not to before now.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("downtime_id" = String, Path, description = "Downtime id"),
    ),
    request_body(content = DowntimeRequest, description = "Downtime definition", content_type = "application/json"),
    responses(
        (status = 200, description = "Updated", content_type = "application/json", body = Downtime),
        (status = 400, description = "Invalid request, or no version", content_type = "application/json", body = ()),
        (status = 403, description = "Forbidden or not enabled", content_type = "application/json", body = ()),
        (status = 404, description = "Not found", content_type = "application/json", body = ()),
        (status = 409, description = "Changed since loaded, finished, a locked field of a started downtime changed, or the new end is before now", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true})),
        ("x-o2-ratelimit" = json!({"module": "Downtimes", "operation": "update"}))
    )
)]
pub async fn update_downtime(
    Path((org_id, downtime_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    delegated: Option<Extension<DelegatedCaller>>,
    headers: HeaderMap,
    #[cfg(feature = "enterprise")] body: Result<Json<DowntimeRequest>, JsonRejection>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let req = match body_of(body) {
            Ok(req) => req,
            Err(response) => return response,
        };
        let caller = crate::request::alerts::ack::caller_of(
            &org_id,
            &user_email.user_id,
            delegated.as_deref(),
            &headers,
        );
        respond(openobserve_core::downtimes::update(&org_id, &caller, &downtime_id, req).await)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, downtime_id, user_email, delegated, headers);
        not_supported()
    }
}

/// CancelDowntime
#[utoipa::path(
    post,
    path = "/v2/{org_id}/downtimes/{downtime_id}/cancel",
    context_path = "/api",
    tag = "Downtimes",
    operation_id = "CancelDowntime",
    summary = "End or cancel a downtime",
    description = "Ends an active window now, or calls off a scheduled one. The row stays for history. A `version` other than the stored one cancels nothing and answers 409.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("downtime_id" = String, Path, description = "Downtime id"),
        CancelDowntimeQuery,
    ),
    responses(
        (status = 200, description = "Cancelled", content_type = "application/json", body = Downtime),
        (status = 403, description = "Forbidden or not enabled", content_type = "application/json", body = ()),
        (status = 404, description = "Not found", content_type = "application/json", body = ()),
        (status = 409, description = "The downtime changed since the given version", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true})),
        ("x-o2-ratelimit" = json!({"module": "Downtimes", "operation": "create"}))
    )
)]
pub async fn cancel_downtime(
    Path((org_id, downtime_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Query(query): Query<CancelDowntimeQuery>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        respond(
            openobserve_core::downtimes::cancel(
                &org_id,
                &user_email.user_id,
                &downtime_id,
                query.version,
            )
            .await,
        )
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, downtime_id, user_email);
        not_supported()
    }
}

/// ExtendDowntime
#[utoipa::path(
    post,
    path = "/v2/{org_id}/downtimes/{downtime_id}/extend",
    context_path = "/api",
    tag = "Downtimes",
    operation_id = "ExtendDowntime",
    summary = "Extend an active downtime",
    description = "Moves the end of the active window by `by_secs` or to `until`, exactly one of them. A recurring downtime keeps its schedule; a one-time downtime named \"<name> (extended)\" is created from the end of the current window instead, and its id is returned as `created_id`.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("downtime_id" = String, Path, description = "Downtime id"),
    ),
    request_body(content = ExtendDowntimeRequest, description = "The extension", content_type = "application/json"),
    responses(
        (status = 200, description = "Extended", content_type = "application/json", body = ExtendDowntimeResponse),
        (status = 400, description = "Not active, or an invalid extension", content_type = "application/json", body = ()),
        (status = 403, description = "Forbidden or not enabled", content_type = "application/json", body = ()),
        (status = 404, description = "Not found", content_type = "application/json", body = ()),
        (status = 409, description = "The downtime changed since it was read", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true})),
        ("x-o2-ratelimit" = json!({"module": "Downtimes", "operation": "create"}))
    )
)]
pub async fn extend_downtime(
    Path((org_id, downtime_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    delegated: Option<Extension<DelegatedCaller>>,
    headers: HeaderMap,
    #[cfg(feature = "enterprise")] Json(req): Json<ExtendDowntimeRequest>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let caller = crate::request::alerts::ack::caller_of(
            &org_id,
            &user_email.user_id,
            delegated.as_deref(),
            &headers,
        );
        respond(openobserve_core::downtimes::extend(&org_id, &caller, &downtime_id, &req).await)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, downtime_id, user_email, delegated, headers);
        not_supported()
    }
}

/// TestDowntimeNotifications
#[utoipa::path(
    post,
    path = "/v2/{org_id}/downtimes/{downtime_id}/test",
    context_path = "/api",
    tag = "Downtimes",
    operation_id = "TestDowntimeNotifications",
    summary = "Send a downtime's started message to its destinations",
    description = "Renders and sends the started message of the downtime's current or next window through the same path a real start uses, marked `[TEST] `, to the listed destinations of the downtime (all of them when the list is empty). Each destination gets one result. Rate-capped per user with the alert test-send limit.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("downtime_id" = String, Path, description = "Downtime id"),
    ),
    request_body(content = DowntimeTestRequest, description = "The destinations to test", content_type = "application/json"),
    responses(
        (status = 200, description = "One result per destination", content_type = "application/json", body = Vec<DowntimeTestResult>),
        (status = 403, description = "Forbidden or not enabled", content_type = "application/json", body = ()),
        (status = 404, description = "Not found", content_type = "application/json", body = ()),
        (status = 429, description = "Too many test sends; see Retry-After", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Downtimes", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn test_downtime(
    Path((org_id, downtime_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    #[cfg(feature = "enterprise")] Json(req): Json<DowntimeTestRequest>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        respond(
            openobserve_core::downtimes::send_test(
                &org_id,
                &user_email.user_id,
                &downtime_id,
                &req,
            )
            .await,
        )
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, downtime_id, user_email);
        not_supported()
    }
}

/// MoveDowntimes
#[utoipa::path(
    patch,
    path = "/v2/{org_id}/downtimes/move",
    context_path = "/api",
    tag = "Downtimes",
    operation_id = "MoveDowntimes",
    summary = "Move downtimes to another folder",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    request_body(content = MoveDowntimesRequest, description = "Ids and destination folder", content_type = "application/json"),
    responses(
        (status = 200, description = "Moved"),
        (status = 400, description = "Invalid request", content_type = "application/json", body = ()),
        (status = 403, description = "Forbidden or not enabled", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true})),
        ("x-o2-ratelimit" = json!({"module": "Downtimes", "operation": "update"}))
    )
)]
pub async fn move_downtimes(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    #[cfg(feature = "enterprise")] Json(req): Json<MoveDowntimesRequest>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        // The same rule as `resolve_folder`: an empty destination is the default folder, so the
        // permission is checked on the folder the rows will land in.
        let mut req = req;
        if req.dst_folder_id.is_empty() {
            req.dst_folder_id = config::meta::folder::DEFAULT_FOLDER.to_string();
        }
        if !crate::service::auth::check_folder_write_permissions(
            &org_id,
            &user_email.user_id,
            "downtime_folders",
            &req.dst_folder_id,
        )
        .await
        {
            return MetaHttpResponse::forbidden("You cannot move downtimes into this folder.");
        }
        match openobserve_core::downtimes::move_to_folder(&org_id, &user_email.user_id, &req).await
        {
            Ok(()) => MetaHttpResponse::ok("downtimes moved"),
            Err(e) => error_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, user_email);
        not_supported()
    }
}

/// DeleteDowntime
#[utoipa::path(
    delete,
    path = "/v2/{org_id}/downtimes/{downtime_id}",
    context_path = "/api",
    tag = "Downtimes",
    operation_id = "DeleteDowntime",
    summary = "Delete an ended or cancelled downtime",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("downtime_id" = String, Path, description = "Downtime id"),
    ),
    responses(
        (status = 200, description = "Deleted"),
        (status = 403, description = "Forbidden or not enabled", content_type = "application/json", body = ()),
        (status = 404, description = "Not found", content_type = "application/json", body = ()),
        (status = 409, description = "Active, scheduled, it corrected SLO data, or an extension of it is still running", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "requires_confirmation": true})),
        ("x-o2-ratelimit" = json!({"module": "Downtimes", "operation": "delete"}))
    )
)]
pub async fn delete_downtime(
    Path((org_id, downtime_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        match openobserve_core::downtimes::delete(&org_id, &user_email.user_id, &downtime_id).await
        {
            Ok(()) => MetaHttpResponse::ok("downtime deleted"),
            Err(e) => error_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, downtime_id, user_email);
        not_supported()
    }
}

/// A body serde rejects, such as `targets: [null]`, is a 400 whose text names the field path.
#[cfg(feature = "enterprise")]
fn body_of<T>(body: Result<Json<T>, JsonRejection>) -> Result<T, Response> {
    use axum::response::IntoResponse;
    body.map(|Json(body)| body)
        .map_err(|rejection| match rejection {
            JsonRejection::JsonDataError(e) => MetaHttpResponse::bad_request(e.body_text()),
            other => other.into_response(),
        })
}

#[cfg(not(feature = "enterprise"))]
pub(crate) fn not_supported() -> Response {
    MetaHttpResponse::forbidden("Not Supported")
}

#[cfg(feature = "enterprise")]
fn respond<T: serde::Serialize>(
    result: Result<T, openobserve_core::downtimes::DowntimeError>,
) -> Response {
    match result {
        Ok(body) => MetaHttpResponse::json(body),
        Err(e) => error_response(e),
    }
}

#[cfg(feature = "enterprise")]
fn created(id: String) -> Response {
    use axum::response::IntoResponse;
    (
        axum::http::StatusCode::CREATED,
        Json(CreateDowntimeResponse { id }),
    )
        .into_response()
}

#[cfg(feature = "enterprise")]
pub(crate) fn error_response(e: openobserve_core::downtimes::DowntimeError) -> Response {
    use openobserve_core::downtimes::DowntimeError;
    match e {
        DowntimeError::Disabled => MetaHttpResponse::forbidden("Downtimes are not enabled"),
        DowntimeError::NotFound => MetaHttpResponse::not_found("Downtime not found"),
        DowntimeError::BadRequest(m) => MetaHttpResponse::bad_request(m),
        DowntimeError::Forbidden(m) => MetaHttpResponse::forbidden(m),
        DowntimeError::Conflict(m) => MetaHttpResponse::conflict(m),
        DowntimeError::RateLimited {
            message,
            retry_after_secs,
        } => MetaHttpResponse::too_many_requests_retry_after(message, retry_after_secs),
        // The text can carry database errors, so it goes to the log only.
        DowntimeError::Internal(m) => {
            log::error!("[DOWNTIMES] {m}");
            MetaHttpResponse::internal_error("Something went wrong, see the server log")
        }
    }
}

#[cfg(test)]
mod tests {
    use axum::http::StatusCode;

    use super::*;

    #[cfg(not(feature = "enterprise"))]
    fn user() -> Headers<UserEmail> {
        Headers(UserEmail {
            user_id: "root@example.com".to_string(),
        })
    }

    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn every_route_is_forbidden_in_the_oss_build() {
        let org = || Path("default".to_string());
        let one = || Path(("default".to_string(), "d1".to_string()));
        let responses = vec![
            list_downtimes(org(), user()).await,
            create_downtime(org(), user(), None, HeaderMap::new()).await,
            preview_downtime(org(), user()).await,
            downtime_resources(org(), user()).await,
            downtime_values(org(), user()).await,
            get_downtime(one(), user()).await,
            update_downtime(one(), user(), None, HeaderMap::new()).await,
            cancel_downtime(one(), user()).await,
            extend_downtime(one(), user(), None, HeaderMap::new()).await,
            test_downtime(one(), user()).await,
            move_downtimes(org(), user()).await,
            delete_downtime(one(), user()).await,
        ];
        for response in responses {
            assert_eq!(response.status(), StatusCode::FORBIDDEN);
        }
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn a_null_target_is_a_400_naming_the_field() {
        use axum::{body::Body, extract::FromRequest, http::Request};
        let body = r#"{"targets":[null],"schedule":{"repeat":"none","starts_at":1,"ends_at":2,"timezone":"UTC","duration_secs":60}}"#;
        let request = Request::builder()
            .method("POST")
            .uri("/")
            .header("content-type", "application/json")
            .body(Body::from(body))
            .unwrap();
        let rejected = Json::<DowntimeRequest>::from_request(request, &()).await;
        let response = body_of(rejected).unwrap_err();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        let text = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let text = String::from_utf8_lossy(&text);
        assert!(text.contains("targets[0]"), "{text}");
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn other_body_rejections_keep_their_status() {
        use axum::{body::Body, extract::FromRequest, http::Request};
        let oversized = Request::builder()
            .method("POST")
            .uri("/")
            .header("content-type", "application/json")
            .body(Body::from(vec![b' '; 3 * 1024 * 1024]))
            .unwrap();
        let rejected = Json::<DowntimeRequest>::from_request(oversized, &()).await;
        assert_eq!(
            body_of(rejected).unwrap_err().status(),
            StatusCode::PAYLOAD_TOO_LARGE
        );
        let untyped = Request::builder()
            .method("POST")
            .uri("/")
            .body(Body::from("{}"))
            .unwrap();
        let rejected = Json::<DowntimeRequest>::from_request(untyped, &()).await;
        assert_eq!(
            body_of(rejected).unwrap_err().status(),
            StatusCode::UNSUPPORTED_MEDIA_TYPE
        );
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn the_cancel_route_answers_409_at_a_stale_version_and_200_at_a_current_or_absent_one() {
        use config::meta::folder::{DEFAULT_FOLDER, Folder, FolderType};
        if std::env::var("ZO_META_STORE").is_err() {
            eprintln!("skipped: needs the meta store CI configures through ZO_META_STORE");
            return;
        }
        std::fs::create_dir_all(&config::get_config().common.data_db_dir).expect("db dir");
        infra::db_init().await.expect("meta store");
        infra::table::migrate().await.expect("migrations");
        let now = config::utils::time::now_micros();
        let org = format!("cancel_route_{now}");
        let root = "root-cancel-route@example.com";
        common::infra::config::ORG_USERS.insert(
            format!("{}/{root}", config::DEFAULT_ORG),
            infra::table::org_users::OrgUserRecord {
                role: config::meta::user::UserRole::Root,
                token: String::new(),
                rum_token: None,
                org_id: config::DEFAULT_ORG.to_string(),
                email: root.to_string(),
                created_at: 0,
                allow_static_token: false,
            },
        );
        let folder = Folder {
            folder_id: DEFAULT_FOLDER.to_string(),
            name: DEFAULT_FOLDER.to_string(),
            description: String::new(),
            icon: None,
        };
        infra::table::folders::get_or_create(&org, folder, FolderType::Downtimes)
            .await
            .unwrap();
        let hour = 3_600_000_000;
        let conn = infra::db::get_orm_client_rw().await;
        let mut versions = std::collections::HashMap::new();
        // Rows are keyed by id alone, so a fixed id would move another test's row into this org.
        let id_of = |name: &str| format!("{org}_{name}");
        for name in ["stale", "current", "absent"] {
            let id = id_of(name);
            let row: Downtime = serde_json::from_value(serde_json::json!({
                "id": id, "org": org, "name": name,
                "targets": [{ "module": "alerts", "folders": { "kind": "all" } }],
                "schedule": { "repeat": "none", "starts_at": now - hour, "ends_at": now + hour,
                              "timezone": "UTC", "duration_secs": 7200 },
                "created_by": root, "created_at": now, "updated_by": root, "updated_at": now
            }))
            .unwrap();
            infra::table::downtimes::put_with(conn, &row).await.unwrap();
            let stored = infra::table::downtimes::get_rw(&org, &id)
                .await
                .unwrap()
                .unwrap();
            versions.insert(name, stored.version);
        }
        let cancel = |name: &'static str, version: Option<i64>| {
            cancel_downtime(
                Path((org.clone(), id_of(name))),
                Query(CancelDowntimeQuery { version }),
                Headers(UserEmail {
                    user_id: root.to_string(),
                }),
            )
        };
        let cancelled = |name: &'static str| {
            let (org, id) = (org.clone(), id_of(name));
            async move {
                let stored = infra::table::downtimes::get_rw(&org, &id)
                    .await
                    .unwrap()
                    .unwrap();
                stored.cancelled_at.is_some()
            }
        };

        let stale = cancel("stale", Some(versions["stale"] - 1)).await;
        assert_eq!(stale.status(), StatusCode::CONFLICT);
        assert!(
            !cancelled("stale").await,
            "a refused cancel leaves the window live"
        );
        let current = cancel("current", Some(versions["current"])).await;
        assert_eq!(current.status(), StatusCode::OK);
        assert!(cancelled("current").await);
        let absent = cancel("absent", None).await;
        assert_eq!(absent.status(), StatusCode::OK);
        assert!(cancelled("absent").await);
    }

    /// The three AI principal kinds of §6.7, each as the request carries it.
    #[cfg(feature = "enterprise")]
    fn ai_requests(org: &str, person: &str) -> Vec<(String, Option<DelegatedCaller>, HeaderMap)> {
        use config::{
            meta::user::{SRE_AGENT_EMAIL_PREFIX, SRE_AGENT_EMAIL_SUFFIX},
            utils::delegation::SCOPE_ASSISTANT,
        };
        let mut mcp = HeaderMap::new();
        mcp.insert("x-o2-mcp", axum::http::HeaderValue::from_static("loopback"));
        vec![
            (
                person.to_string(),
                Some(delegated(SCOPE_ASSISTANT)),
                HeaderMap::new(),
            ),
            (person.to_string(), None, mcp),
            (
                format!("{SRE_AGENT_EMAIL_PREFIX}{org}{SRE_AGENT_EMAIL_SUFFIX}"),
                None,
                HeaderMap::new(),
            ),
        ]
    }

    #[cfg(feature = "enterprise")]
    fn delegated(scope: &str) -> DelegatedCaller {
        DelegatedCaller {
            link_id: "lnk_01".to_string(),
            installation_id: "inst_01".to_string(),
            org: "acme".to_string(),
            jti: "jti-0001".to_string(),
            scope: scope.to_string(),
            rev: None,
            tst: None,
        }
    }

    /// F24 (D34, D39) through the real routes: a P1/P2-matching write by an AI principal is a 403.
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn an_ai_principal_cannot_write_a_downtime_that_can_mute_a_p1_or_p2_alert() {
        use config::{
            meta::{
                alerts::{alert::Alert, priority::AlertPriority},
                folder::{DEFAULT_FOLDER, Folder, FolderType},
                user::UserRole,
            },
            utils::delegation::SCOPE_SLACK_ACTION,
        };
        use svix_ksuid::KsuidLike as _;

        if std::env::var("ZO_META_STORE").is_err() {
            eprintln!("skipped: needs the meta store CI configures through ZO_META_STORE");
            return;
        }
        std::fs::create_dir_all(&config::get_config().common.data_db_dir).expect("db dir");
        infra::db_init().await.expect("meta store");
        infra::table::migrate().await.expect("migrations");
        let now = config::utils::time::now_micros();
        let org = format!("ai_downtimes_{now}");
        let root = format!("root-{org}@example.com");
        let ai = ai_requests(&org, &root);
        for email in std::iter::once(&root).chain(ai.iter().map(|(user, ..)| user)) {
            common::infra::config::ORG_USERS.insert(
                format!("{}/{email}", config::DEFAULT_ORG),
                infra::table::org_users::OrgUserRecord {
                    role: UserRole::Root,
                    token: String::new(),
                    rum_token: None,
                    org_id: config::DEFAULT_ORG.to_string(),
                    email: email.clone(),
                    created_at: 0,
                    allow_static_token: false,
                },
            );
        }
        let folder = Folder {
            folder_id: DEFAULT_FOLDER.to_string(),
            name: DEFAULT_FOLDER.to_string(),
            description: String::new(),
            icon: None,
        };
        infra::table::folders::get_or_create(&org, folder.clone(), FolderType::Downtimes)
            .await
            .unwrap();
        let alert_of = |priority: Option<AlertPriority>| {
            let id = svix_ksuid::Ksuid::new(None, None);
            let mut alert = Alert::default();
            alert.id = Some(id);
            alert.org_id = org.clone();
            alert.name = format!("{priority:?}");
            alert.priority = priority;
            (id.to_string(), alert)
        };
        let (p1, p1_alert) = alert_of(Some(AlertPriority::P1));
        let (unset, unset_alert) = alert_of(None);
        let (p3, p3_alert) = alert_of(Some(AlertPriority::P3));
        for (id, alert) in [(&p1, p1_alert), (&unset, unset_alert), (&p3, p3_alert)] {
            common::infra::config::ALERTS.write().await.insert(
                db::alerts::alert::cache_alert_key(&org, id),
                (folder.clone(), alert),
            );
        }
        let hour = 3_600_000_000;
        let request = |ids: &[&String]| -> DowntimeRequest {
            serde_json::from_value(serde_json::json!({
                "targets": [{ "module": "alerts", "folders": { "kind": "all" }, "ids": ids }],
                "schedule": { "repeat": "none", "starts_at": now + hour, "ends_at": now + 2 * hour,
                              "timezone": "UTC", "duration_secs": 3600 }
            }))
            .unwrap()
        };
        let create =
            |user: &str, d: Option<DelegatedCaller>, h: HeaderMap, req: DowntimeRequest| {
                create_downtime(
                    Path(org.clone()),
                    Query(FolderQuery { folder: None }),
                    Headers(UserEmail {
                        user_id: user.to_string(),
                    }),
                    d.map(Extension),
                    h,
                    Ok(Json(req)),
                )
            };
        let count = || async {
            let conn = infra::db::get_orm_client_rw().await;
            infra::table::downtimes::list_with(conn, &org, None)
                .await
                .unwrap()
                .len()
        };
        let live = Downtime {
            id: format!("live-{now}"),
            org: org.clone(),
            folder_id: DEFAULT_FOLDER.to_string(),
            name: "folder wide".to_string(),
            reason: None,
            condition: None,
            targets: request(&[]).targets,
            alert_groups: None,
            end_on_clear: None,
            source: None,
            schedule: config::meta::downtimes::DowntimeSchedule {
                repeat: config::meta::downtimes::Repeat::None,
                starts_at: now - hour,
                ends_at: Some(now + hour),
                timezone: "UTC".to_string(),
                start_time_local: None,
                duration_secs: 7200,
                weekdays: vec![],
            },
            cancelled_at: None,
            cancelled_by: None,
            show_banner: false,
            notifications: None,
            origin_region: None,
            version: 1,
            created_by: root.clone(),
            created_at: now,
            updated_by: root.clone(),
            updated_at: now,
        };
        infra::table::downtimes::put_with(infra::db::get_orm_client_rw().await, &live)
            .await
            .unwrap();
        let stored = || async {
            infra::table::downtimes::get_rw(&org, &live.id)
                .await
                .unwrap()
                .unwrap()
        };
        let version = stored().await.version;

        for (user, d, h) in &ai {
            for (what, req) in [
                ("a named P1", request(&[&p1])),
                ("an unset priority", request(&[&unset])),
                ("a P3 beside a P1", request(&[&p3, &p1])),
                ("every alert", request(&[])),
            ] {
                let before = count().await;
                let refused = create(user, d.clone(), h.clone(), req).await;
                assert_eq!(refused.status(), StatusCode::FORBIDDEN, "{user}: {what}");
                assert_eq!(count().await, before, "{user}: {what} wrote a row");
            }
            let mut edit = request(&[&p3]);
            edit.version = Some(version);
            let updated = update_downtime(
                Path((org.clone(), live.id.clone())),
                Headers(UserEmail {
                    user_id: user.clone(),
                }),
                d.clone().map(Extension),
                h.clone(),
                Ok(Json(edit)),
            )
            .await;
            assert_eq!(updated.status(), StatusCode::FORBIDDEN, "{user}: update");
            let extended = extend_downtime(
                Path((org.clone(), live.id.clone())),
                Headers(UserEmail {
                    user_id: user.clone(),
                }),
                d.clone().map(Extension),
                h.clone(),
                Json(ExtendDowntimeRequest {
                    by_secs: Some(3600),
                    until: None,
                    version: Some(version),
                }),
            )
            .await;
            assert_eq!(extended.status(), StatusCode::FORBIDDEN, "{user}: extend");
            let row = stored().await;
            assert_eq!(
                row.version, version,
                "{user}: a refused write leaves the row"
            );
            assert_eq!(row.schedule.ends_at, Some(now + hour));

            let low = create(user, d.clone(), h.clone(), request(&[&p3])).await;
            assert_eq!(
                low.status(),
                StatusCode::CREATED,
                "{user}: a named P3 stays allowed"
            );
        }

        let pressed = create(
            &root,
            Some(delegated(SCOPE_SLACK_ACTION)),
            HeaderMap::new(),
            request(&[&p1]),
        )
        .await;
        assert_eq!(
            pressed.status(),
            StatusCode::CREATED,
            "a Slack press is a person's"
        );
        let by_person = create(&root, None, HeaderMap::new(), request(&[])).await;
        assert_eq!(by_person.status(), StatusCode::CREATED);
        let extended = extend_downtime(
            Path((org.clone(), live.id.clone())),
            Headers(UserEmail {
                user_id: root.clone(),
            }),
            None,
            HeaderMap::new(),
            Json(ExtendDowntimeRequest {
                by_secs: Some(3600),
                until: None,
                version: Some(version),
            }),
        )
        .await;
        assert_eq!(extended.status(), StatusCode::OK);
        assert_eq!(stored().await.schedule.ends_at, Some(now + 2 * hour));
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn an_internal_error_answers_without_the_database_text() {
        let db_text = "error returned from database: relation \"downtimes\" does not exist";
        let response = error_response(openobserve_core::downtimes::DowntimeError::Internal(
            db_text.to_string(),
        ));
        assert_eq!(response.status(), StatusCode::INTERNAL_SERVER_ERROR);
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let body = String::from_utf8_lossy(&body);
        assert!(!body.contains("database"), "{body}");
        assert!(body.contains("see the server log"), "{body}");
    }
}
