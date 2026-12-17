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

use std::collections::HashMap;

use axum::{
    extract::{OriginalUri, Path, Query},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use config::meta::{
    audit::{ChangeAction, ObjectType},
    dashboards::reports::{Report, ReportListFilters},
    folder::DEFAULT_FOLDER,
    self_reporting::usage::{RunOutcome, TriggerData},
    triggers::{Trigger, TriggerModule},
};
use db::scheduler;
use openobserve_api_common::{extractors::Headers, request::bulk_change};
#[cfg(feature = "enterprise")]
use openobserve_core::auth::try_check_permissions;
#[cfg(feature = "enterprise")]
use openobserve_core::background_access::{ReportRefusal, guard_report, rbac_enforced};
use openobserve_core::{
    auth::UserEmail,
    dashboards::reports::{self, ReportError},
};
use serde::Deserialize;

use crate::{
    common::meta::http::HttpResponse as MetaHttpResponse,
    models::reports::{
        GetReportResponseBody, LastRunFields, ListReportsResponseBody, ListReportsResponseBodyItem,
    },
    request::{
        BulkDeleteRequest, BulkDeleteResponse,
        dashboards::{get_folder, reports_history::ReportRunHit},
    },
};

#[derive(Debug, serde::Serialize, Deserialize, utoipa::ToSchema)]
pub struct MoveReportsRequestBody {
    pub report_ids: Vec<String>,
    pub dst_folder_id: String,
}

/// Reply to Run now: the run is returned before the stream copy becomes searchable.
#[derive(Debug, serde::Serialize, Deserialize, utoipa::ToSchema)]
pub struct TriggerReportResponse {
    pub code: u16,
    pub message: String,
    pub run: ReportRunHit,
}

/// CreateReport

#[utoipa::path(
    post,
    path = "/{org_id}/reports",
    context_path = "/api",
    tag = "Reports",
    operation_id = "CreateReport",
    summary = "Create dashboard report",
    description = "Creates a new automated dashboard report configuration. Reports can be scheduled to automatically \
                   generate and distribute dashboard snapshots via email or other notification channels. Includes \
                   support for custom time ranges, recipient lists, delivery schedules, and output formats to keep \
                   stakeholders informed of key metrics and trends.",
    security(
        ("Authorization" = [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    request_body(
        content = inline(Report),
        description = "Report details",
        example = json!({
            "title": "Network Traffic Overview",
            "description": "Traffic patterns and network performance of the infrastructure",
        }),
    ),
    responses(
        (status = StatusCode::CREATED, description = "Report created", body = MetaHttpResponse),
        (status = StatusCode::INTERNAL_SERVER_ERROR, description = "Internal Server Error", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Reports", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false, "description": "Legacy scheduled report creation, limited to the Default folder. Use CreateReportV2 for folder-aware creation.", "category": "dashboards"}))
    )
)]
pub async fn create_report(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    axum::Json(report): axum::Json<Report>,
) -> Response {
    let mut report = report;
    if report.owner.is_empty() {
        report.owner = user_email.user_id.clone();
    }
    #[cfg(feature = "enterprise")]
    let saved = save_checked(
        &org_id,
        &user_email.user_id,
        (DEFAULT_FOLDER, ""),
        report,
        true,
        MetaHttpResponse::bad_request,
    )
    .await;
    #[cfg(not(feature = "enterprise"))]
    let saved = reports::save(&org_id, DEFAULT_FOLDER, "", report, true)
        .await
        .map_err(MetaHttpResponse::bad_request);
    match saved {
        Ok(_) => MetaHttpResponse::ok("Report saved"),
        Err(resp) => resp,
    }
}

/// UpdateReport

#[utoipa::path(
    put,
    path = "/{org_id}/reports/{name}",
    context_path = "/api",
    tag = "Reports",
    operation_id = "UpdateReport",
    summary = "Update dashboard report",
    description = "Updates an existing dashboard report configuration. Allows modification of report parameters including \
                   schedule, recipients, dashboard selection, time ranges, and delivery options. Changes take effect on \
                   the next scheduled execution, ensuring report distribution continues with updated settings and content \
                   selection.",
    security(
        ("Authorization" = [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("name" = String, Path, description = "Report name"),
    ),
    request_body(
        content = inline(Report),
        description = "Report details",
    ),
    responses(
        (status = StatusCode::OK, description = "Report updated", body = MetaHttpResponse),
        (status = StatusCode::NOT_FOUND, description = "Report not found", body = ()),
        (status = StatusCode::INTERNAL_SERVER_ERROR, description = "Failed to update the report", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Reports", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false, "description": "Update a report", "category": "dashboards"}))
    )
)]
pub async fn update_report(
    Path((org_id, name)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    axum::Json(report): axum::Json<Report>,
) -> Response {
    let mut report = report;
    report.last_edited_by = user_email.user_id.clone();
    #[cfg(feature = "enterprise")]
    let saved = save_checked(
        &org_id,
        &user_email.user_id,
        (DEFAULT_FOLDER, &name),
        report,
        false,
        MetaHttpResponse::bad_request,
    )
    .await;
    #[cfg(not(feature = "enterprise"))]
    let saved = reports::save(&org_id, DEFAULT_FOLDER, &name, report, false)
        .await
        .map_err(MetaHttpResponse::bad_request);
    match saved {
        Ok(_) => MetaHttpResponse::ok("Report saved"),
        Err(resp) => resp,
    }
}

/// ListReports

#[utoipa::path(
    get,
    path = "/{org_id}/reports",
    context_path = "/api",
    tag = "Reports",
    operation_id = "ListReports",
    summary = "List dashboard reports",
    description = "Retrieves a list of all dashboard reports configured for the organization. Optionally filter by folder \
                   or dashboard to get specific report subsets. Returns report metadata including schedules, status, \
                   destinations, and execution history to help administrators manage automated reporting and monitor \
                   delivery performance.",
    security(
        ("Authorization" = [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    responses(
        (status = StatusCode::OK, body = inline(Vec<Report>)),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Reports", "operation": "list"})),
        ("x-o2-mcp" = json!({
            "enabled": true,
            "readOnlyHint": true,
            "description": "List all reports",
            "category": "dashboards",
            "summary_fields": ["name", "description", "enabled", "folder_name"]
        }))
    )
)]
pub async fn list_reports(
    Path(org_id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    let folder = query.get("folder_id").map(|field| field.to_owned());
    let dashboard = query.get("dashboard_id").map(|field| field.to_owned());
    let destination_less = query
        .get("cache")
        .and_then(|field| field.parse::<bool>().ok());
    let filters = ReportListFilters {
        folder,
        dashboard,
        destination_less,
        name_substring: None,
    };

    let mut _permitted = None;
    // Get List of allowed objects
    #[cfg(feature = "enterprise")]
    {
        match openobserve_api_common::auth::validator::list_objects_for_user(
            &org_id,
            &user_email.user_id,
            "GET",
            "report",
        )
        .await
        {
            Ok(list) => {
                _permitted = list;
            }
            Err(e) => {
                return openobserve_core::authz::unavailable::list_error_response(&e);
            }
        }
        // Get List of allowed objects ends
    }

    let scheduled_jobs = scheduler::list_by_org(&org_id, Some(TriggerModule::Report))
        .await
        .unwrap_or_default();
    let mut scheduled_jobs: HashMap<String, Trigger> = scheduled_jobs
        .into_iter()
        .map(|t| (t.module_key.clone(), t))
        .collect();
    let data = match reports::list(&org_id, filters, _permitted).await {
        Ok(data) => ListReportsResponseBody(
            data.into_iter()
                .map(|d| {
                    let scheduled_job = scheduled_jobs.remove(&d.report_id);
                    match ListReportsResponseBodyItem::try_from(d) {
                        Ok(mut item) => {
                            item.last_triggered_at =
                                scheduled_job.as_ref().and_then(|t| t.start_time);
                            item.last_run.next_run_at =
                                scheduled_job.and_then(|t| t.pending_next_run_at());
                            Some(item)
                        }
                        Err(e) => {
                            log::error!("Error converting report to response body: {e}");
                            None
                        }
                    }
                })
                .collect::<Option<Vec<_>>>()
                .unwrap_or_default(),
        ),
        Err(e) => {
            return MetaHttpResponse::bad_request(e);
        }
    };

    MetaHttpResponse::json(data)
}

/// GetReport

#[utoipa::path(
    get,
    path = "/{org_id}/reports/{name}",
    context_path = "/api",
    tag = "Reports",
    operation_id = "GetReport",
    summary = "Get dashboard report",
    description = "Retrieves the complete configuration and details for a specific dashboard report. Returns report \
                   parameters including schedule settings, dashboard selection, recipient lists, delivery options, and \
                   execution status. Used for reviewing existing report configurations before making modifications or \
                   troubleshooting delivery issues.",
    security(
        ("Authorization" = [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("name" = String, Path, description = "Report name"),
    ),
    responses(
        (status = StatusCode::OK, body = inline(Report)),
        (status = StatusCode::NOT_FOUND, description = "Report not found", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Reports", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true, "description": "Get report details", "category": "dashboards"}))
    )
)]
pub async fn get_report(Path((org_id, name)): Path<(String, String)>) -> Response {
    match reports::get(&org_id, DEFAULT_FOLDER, &name).await {
        Ok(data) => MetaHttpResponse::json(data),
        Err(e) => MetaHttpResponse::bad_request(e),
    }
}

/// DeleteReport

#[utoipa::path(
    delete,
    path = "/{org_id}/reports/{name}",
    context_path = "/api",
    tag = "Reports",
    operation_id = "DeleteReport",
    summary = "Delete dashboard report",
    description = "Removes a dashboard report configuration from the organization. This action cancels any scheduled \
                   report deliveries and permanently removes the report configuration. Recipients will no longer receive \
                   automated report deliveries, and the report configuration cannot be recovered once deleted.",
    security(
        ("Authorization" = [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("name" = String, Path, description = "Report name"),
    ),
    responses(
        (status = StatusCode::OK, description = "Success", body = MetaHttpResponse),
        (status = StatusCode::NOT_FOUND, description = "NotFound", body = ()),
        (status = StatusCode::INTERNAL_SERVER_ERROR, description = "Error", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Reports", "operation": "delete"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false, "description": "Delete a report", "category": "dashboards", "requires_confirmation": true}))
    )
)]
pub async fn delete_report(Path((org_id, name)): Path<(String, String)>) -> Response {
    match reports::delete(&org_id, DEFAULT_FOLDER, &name).await {
        Ok(_) => MetaHttpResponse::ok("Report deleted"),
        Err(e) => match e {
            ReportError::ReportNotFound => MetaHttpResponse::not_found(e),
            e => MetaHttpResponse::internal_error(e),
        },
    }
}

/// DeleteReportBulk

#[utoipa::path(
    delete,
    path = "/{org_id}/reports/bulk",
    context_path = "/api",
    tag = "Reports",
    operation_id = "DeleteReportBulk",
    summary = "Delete multiple dashboard reports",
    description = "Removes multiple dashboard reports configuration from the organization. This action cancels any scheduled \
                   report deliveries and permanently removes the report configuration. Recipients will no longer receive \
                   automated report deliveries, and the report configuration cannot be recovered once deleted.",
    security(
        ("Authorization" = [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    request_body(
        content = BulkDeleteRequest,
        description = "Reports to delete",
    ),
    responses(
        (status = StatusCode::OK, description = "Success", body = BulkDeleteResponse),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Reports", "operation": "delete"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn delete_report_bulk(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    axum::Json(req): axum::Json<BulkDeleteRequest>,
) -> Response {
    let _user_id = user_email.user_id;

    #[cfg(feature = "enterprise")]
    for id in &req.ids {
        let answer = try_check_permissions(
            id,
            &org_id,
            &_user_id,
            "reports",
            "DELETE",
            Some(DEFAULT_FOLDER),
            false,
            true,
            false,
        )
        .await;
        if let Err(res) =
            openobserve_core::authz::unavailable::require_permission(answer, "Unauthorized Access")
        {
            return res;
        }
    }

    let mut successful = Vec::with_capacity(req.ids.len());
    let mut unsuccessful = Vec::with_capacity(req.ids.len());
    let mut err = None;
    // A report already gone counts as successful but records no delete.
    let mut deleted = Vec::with_capacity(req.ids.len());

    for name in req.ids {
        match reports::delete(&org_id, DEFAULT_FOLDER, &name).await {
            Ok(_) => {
                deleted.push(name.clone());
                successful.push(name);
            }
            Err(e) => match e {
                ReportError::ReportNotFound => successful.push(name),
                e => {
                    log::error!("error in deleting report {org_id}/{name} : {e}");
                    unsuccessful.push(name);
                    err = Some(e.to_string());
                }
            },
        }
    }
    let deleted = deleted.iter().map(|id| (ObjectType::Report, id));
    bulk_change(&org_id, ChangeAction::Delete, deleted).attach(MetaHttpResponse::json(
        BulkDeleteResponse {
            successful,
            unsuccessful,
            err,
        },
    ))
}

/// EnableReport

#[utoipa::path(
    put,
    path = "/{org_id}/reports/{name}/enable",
    context_path = "/api",
    tag = "Reports",
    operation_id = "EnableReport",
    summary = "Enable or disable dashboard report",
    description = "Enables or disables automated execution of a dashboard report. When disabled, scheduled report \
                   deliveries are paused but the configuration is preserved. When re-enabled, report deliveries resume \
                   according to the configured schedule. Useful for temporarily stopping report distribution without \
                   losing the complete report setup.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("name" = String, Path, description = "Report name"),
        ("value" = bool, Query, description = "Enable or disable report"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = std::collections::HashMap<String, bool>),
        (status = 404, description = "NotFound", content_type = "application/json", body = ()),
        (status = 500, description = "Failure",  content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false})),
        ("x-o2-ratelimit" = json!({"module": "Reports", "operation": "update"}))
    )
)]
pub async fn enable_report(
    Path((org_id, name)): Path<(String, String)>,
    Query(query): Query<HashMap<String, String>>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    let enable = match query.get("value") {
        Some(v) => v.parse::<bool>().unwrap_or_default(),
        None => false,
    };
    #[cfg(feature = "enterprise")]
    if enable
        && let Err(resp) = guard_stored_report(
            &org_id,
            &user_email.user_id,
            reports::get(&org_id, DEFAULT_FOLDER, &name),
            report_error_response,
        )
        .await
    {
        return resp;
    }
    let mut resp = HashMap::new();
    resp.insert("enabled".to_string(), enable);
    match reports::enable(&org_id, DEFAULT_FOLDER, &name, enable).await {
        Ok(_) => MetaHttpResponse::json(resp),
        Err(e) => match e {
            ReportError::ReportNotFound => MetaHttpResponse::not_found(e),
            e => MetaHttpResponse::internal_error(e),
        },
    }
}

/// TriggerReport

#[utoipa::path(
    put,
    path = "/{org_id}/reports/{name}/trigger",
    context_path = "/api",
    tag = "Reports",
    operation_id = "TriggerReport",
    summary = "Manually trigger dashboard report",
    description = "Manually triggers immediate execution of a dashboard report outside of its regular schedule. Generates \
                   the report with current data and delivers it to configured destinations. Useful for ad-hoc reporting \
                   needs, testing report configurations, or providing immediate updates to stakeholders between scheduled \
                   deliveries.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("name" = String, Path, description = "Report name"),
    ),
    responses(
        (status = 200, description = "Report sent; `run` is the history row of the run", content_type = "application/json", body = inline(TriggerReportResponse)),
        (status = 404, description = "NotFound", content_type = "application/json", body = ()),
        (status = 500, description = "Send failed; `run` carries the error", content_type = "application/json", body = inline(TriggerReportResponse)),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false})),
        ("x-o2-ratelimit" = json!({"module": "Reports", "operation": "update"}))
    )
)]
pub async fn trigger_report(
    Path((org_id, name)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    if let Err(resp) = guard_stored_report(
        &org_id,
        &user_email.user_id,
        sendable(reports::get(&org_id, DEFAULT_FOLDER, &name)),
        report_error_response,
    )
    .await
    {
        return resp;
    }
    match reports::trigger(&org_id, DEFAULT_FOLDER, &name, &user_email.user_id).await {
        Ok(run) => manual_run_response(&run),
        Err(e) => match e {
            ReportError::ReportNotFound => MetaHttpResponse::not_found(e),
            e => MetaHttpResponse::internal_error(e),
        },
    }
}

// ─── V2 handlers (folder-aware, ID-based) ──────────────────────────────────

/// CreateReportV2
#[utoipa::path(
    post,
    path = "/v2/{org_id}/reports",
    context_path = "/api",
    tag = "Reports",
    operation_id = "CreateReportV2",
    summary = "Create dashboard report (v2)",
    description = "Creates a new automated dashboard report in the specified folder. \
                   Pass `?folder=<folder_id>` to place the report in a non-default folder.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("folder" = Option<String>, Query, description = "Folder ID (defaults to 'default')"),
    ),
    request_body(content = inline(Report), description = "Report details"),
    responses(
        (status = StatusCode::OK, description = "Report created", body = MetaHttpResponse),
        (status = StatusCode::INTERNAL_SERVER_ERROR, description = "Internal Server Error", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Reports", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false, "description": "Create a scheduled report. Set the top-level folder argument to the destination report folder ID. The report body's dashboard folder is separate.", "category": "dashboards"}))
    )
)]
pub async fn create_report_v2(
    Path(org_id): Path<String>,
    OriginalUri(uri): OriginalUri,
    Headers(user_email): Headers<UserEmail>,
    axum::Json(mut report): axum::Json<Report>,
) -> Response {
    let folder_id = get_folder(uri.query().unwrap_or(""));
    if report.owner.is_empty() {
        report.owner = user_email.user_id.clone();
    }
    #[cfg(feature = "enterprise")]
    let saved = save_checked(
        &org_id,
        &user_email.user_id,
        (&folder_id, ""),
        report,
        true,
        Response::from,
    )
    .await;
    #[cfg(not(feature = "enterprise"))]
    let saved = reports::save(&org_id, &folder_id, "", report, true)
        .await
        .map_err(Response::from);
    match saved {
        Ok(_) => MetaHttpResponse::ok("Report saved"),
        Err(resp) => resp,
    }
}

/// ListReportsV2
#[utoipa::path(
    get,
    path = "/v2/{org_id}/reports",
    context_path = "/api",
    tag = "Reports",
    operation_id = "ListReportsV2",
    summary = "List dashboard reports (v2)",
    description = "Lists reports for the organization, optionally filtered by folder.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("folder" = Option<String>, Query, description = "Folder ID filter"),
        ("dashboard_id" = Option<String>, Query, description = "Dashboard ID filter"),
        ("cache" = Option<bool>, Query, description = "Filter destination-less (cache) reports"),
        ("report_name_substring" = Option<String>, Query, description = "Filter reports by name substring"),
    ),
    responses(
        (status = StatusCode::OK, body = inline(ListReportsResponseBody)),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Reports", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true}))
    )
)]
pub async fn list_reports_v2(
    Path(org_id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    // Reuse the v1 list handler logic — it already reads ?folder as a filter.
    // Re-map the query key from "folder" to "folder_id" if needed by the service.
    let folder = query.get("folder").map(|s| s.to_owned());
    let dashboard = query.get("dashboard_id").map(|s| s.to_owned());
    let destination_less = query.get("cache").and_then(|s| s.parse::<bool>().ok());
    let name_substring = query
        .get("report_name_substring")
        .filter(|s| !s.is_empty())
        .map(|s| s.to_owned());
    let filters = ReportListFilters {
        folder,
        dashboard,
        destination_less,
        name_substring,
    };

    let mut _permitted = None;
    #[cfg(feature = "enterprise")]
    {
        match openobserve_api_common::auth::validator::list_objects_for_user(
            &org_id,
            &user_email.user_id,
            "GET",
            "report",
        )
        .await
        {
            Ok(list) => _permitted = list,
            Err(e) => return openobserve_core::authz::unavailable::list_error_response(&e),
        }
    }

    let scheduled_jobs = scheduler::list_by_org(&org_id, Some(TriggerModule::Report))
        .await
        .unwrap_or_default();
    let mut scheduled_jobs: HashMap<String, Trigger> = scheduled_jobs
        .into_iter()
        .map(|t| (t.module_key.clone(), t))
        .collect();

    let data = match reports::list(&org_id, filters, _permitted).await {
        Ok(data) => ListReportsResponseBody(
            data.into_iter()
                .map(|d| {
                    let scheduled_job = scheduled_jobs.remove(&d.report_id);
                    match ListReportsResponseBodyItem::try_from(d) {
                        Ok(mut item) => {
                            item.last_triggered_at =
                                scheduled_job.as_ref().and_then(|t| t.start_time);
                            item.last_run.next_run_at =
                                scheduled_job.and_then(|t| t.pending_next_run_at());
                            Some(item)
                        }
                        Err(e) => {
                            log::error!("Error converting report to response body: {e}");
                            None
                        }
                    }
                })
                .collect::<Option<Vec<_>>>()
                .unwrap_or_default(),
        ),
        Err(e) => return MetaHttpResponse::bad_request(e),
    };
    MetaHttpResponse::json(data)
}

/// GetReportV2
#[utoipa::path(
    get,
    path = "/v2/{org_id}/reports/{report_id}",
    context_path = "/api",
    tag = "Reports",
    operation_id = "GetReportV2",
    summary = "Get dashboard report by ID (v2)",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("report_id" = String, Path, description = "Report ID (KSUID)"),
    ),
    responses(
        (status = StatusCode::OK, body = inline(GetReportResponseBody)),
        (status = StatusCode::NOT_FOUND, description = "Not found", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Reports", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true}))
    )
)]
pub async fn get_report_v2(Path((org_id, report_id)): Path<(String, String)>) -> Response {
    let report = match reports::get_by_id(&org_id, &report_id).await {
        Ok((_, report)) => report,
        Err(e) => return e.into(),
    };
    let last_run =
        infra::table::reports::get_last_run(infra::db::get_orm_client_ro().await, &report_id)
            .await
            .unwrap_or_else(|e| {
                log::error!("Error reading the last run of report {report_id}: {e}");
                None
            });
    let next_run_at = scheduler::get(&org_id, TriggerModule::Report, &report_id)
        .await
        .ok()
        .and_then(|t| t.pending_next_run_at());
    MetaHttpResponse::json(GetReportResponseBody {
        report,
        last_run: LastRunFields::new(last_run, next_run_at),
    })
}

/// UpdateReportV2
#[utoipa::path(
    put,
    path = "/v2/{org_id}/reports/{report_id}",
    context_path = "/api",
    tag = "Reports",
    operation_id = "UpdateReportV2",
    summary = "Update dashboard report by ID (v2)",
    description = "Updates an existing report. Pass `?folder=<folder_id>` to move the report \
                   to a different folder at the same time.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("report_id" = String, Path, description = "Report ID (KSUID)"),
        ("folder" = Option<String>, Query, description = "Move to this folder ID"),
    ),
    request_body(content = inline(Report), description = "Report details"),
    responses(
        (status = StatusCode::OK, description = "Updated", body = MetaHttpResponse),
        (status = StatusCode::FORBIDDEN, description = "Forbidden", body = ()),
        (status = StatusCode::NOT_FOUND, description = "Not found", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Reports", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false}))
    )
)]
pub async fn update_report_v2(
    Path((org_id, report_id)): Path<(String, String)>,
    OriginalUri(uri): OriginalUri,
    Headers(user_email): Headers<UserEmail>,
    axum::Json(mut report): axum::Json<Report>,
) -> Response {
    // The authorization subject comes from the header, never from the body.
    let user_id = user_email.user_id;
    report.last_edited_by = user_id.clone();
    // ?folder on update means "move to this folder"; absent means stay in current folder.
    let new_folder: Option<String> = uri.query().and_then(|q| {
        url::form_urlencoded::parse(q.as_bytes())
            .find(|(k, _)| k == "folder")
            .map(|(_, v)| v.into_owned())
    });
    // The route gate resolves `?folder=`, which HERE names the DESTINATION, so a
    // move is authorized against the folder it lands in and never against the one
    // it leaves. Check the source before honouring the move.
    #[cfg(feature = "enterprise")]
    if new_folder.is_some() {
        let curr_folder = match reports::get_by_id(&org_id, &report_id).await {
            Ok((folder, _)) => folder.folder_id,
            Err(e) => return e.into(),
        };
        let answer = try_check_permissions(
            &report_id,
            &org_id,
            &user_id,
            "reports",
            "PUT",
            Some(&curr_folder),
            false,
            true,
            false,
        )
        .await;
        if let Err(res) =
            openobserve_core::authz::unavailable::require_permission(answer, "Unauthorized Access")
        {
            return res;
        }
    }

    #[cfg(feature = "enterprise")]
    let updated =
        update_checked(&org_id, &user_id, &report_id, new_folder.as_deref(), report).await;
    #[cfg(not(feature = "enterprise"))]
    let updated = reports::update_by_id(&org_id, &report_id, new_folder.as_deref(), report)
        .await
        .map_err(Response::from);
    match updated {
        Ok(_) => MetaHttpResponse::ok("Report updated"),
        Err(resp) => resp,
    }
}

/// DeleteReportV2
#[utoipa::path(
    delete,
    path = "/v2/{org_id}/reports/{report_id}",
    context_path = "/api",
    tag = "Reports",
    operation_id = "DeleteReportV2",
    summary = "Delete dashboard report by ID (v2)",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("report_id" = String, Path, description = "Report ID (KSUID)"),
    ),
    responses(
        (status = StatusCode::OK, description = "Deleted", body = MetaHttpResponse),
        (status = StatusCode::NOT_FOUND, description = "Not found", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Reports", "operation": "delete"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false, "requires_confirmation": true}))
    )
)]
pub async fn delete_report_v2(Path((org_id, report_id)): Path<(String, String)>) -> Response {
    match reports::delete_by_id(&org_id, &report_id).await {
        Ok(_) => MetaHttpResponse::ok("Report deleted"),
        Err(e) => e.into(),
    }
}

/// DeleteReportBulkV2
#[utoipa::path(
    delete,
    path = "/v2/{org_id}/reports/bulk",
    context_path = "/api",
    tag = "Reports",
    operation_id = "DeleteReportBulkV2",
    summary = "Delete multiple dashboard reports by ID (v2)",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("folder" = Option<String>, Query, description = "Folder ID (defaults to 'default')"),
    ),
    request_body(content = BulkDeleteRequest, description = "Report IDs (KSUIDs)"),
    responses(
        (status = StatusCode::OK, description = "Success", body = BulkDeleteResponse),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Reports", "operation": "delete"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn delete_report_bulk_v2(
    Path(org_id): Path<String>,
    OriginalUri(uri): OriginalUri,
    Headers(user_email): Headers<UserEmail>,
    axum::Json(req): axum::Json<BulkDeleteRequest>,
) -> Response {
    let _user_id = user_email.user_id;
    let _folder_id = get_folder(uri.query().unwrap_or(""));

    #[cfg(feature = "enterprise")]
    for id in &req.ids {
        let answer = try_check_permissions(
            id,
            &org_id,
            &_user_id,
            "reports",
            "DELETE",
            Some(&_folder_id),
            false,
            true,
            false,
        )
        .await;
        if let Err(res) =
            openobserve_core::authz::unavailable::require_permission(answer, "Unauthorized Access")
        {
            return res;
        }
    }

    let mut successful = Vec::with_capacity(req.ids.len());
    let mut unsuccessful = Vec::with_capacity(req.ids.len());
    let mut err = None;
    // A report already gone counts as successful but records no delete.
    let mut deleted = Vec::with_capacity(req.ids.len());

    for report_id in req.ids {
        match reports::delete_by_id(&org_id, &report_id).await {
            Ok(_) => {
                deleted.push(report_id.clone());
                successful.push(report_id);
            }
            Err(ReportError::ReportNotFound) => successful.push(report_id), // idempotent
            Err(e) => {
                log::error!("error deleting report {org_id}/{report_id}: {e}");
                unsuccessful.push(report_id);
                err = Some(e.to_string());
            }
        }
    }
    let deleted = deleted.iter().map(|id| (ObjectType::Report, id));
    bulk_change(&org_id, ChangeAction::Delete, deleted).attach(MetaHttpResponse::json(
        BulkDeleteResponse {
            successful,
            unsuccessful,
            err,
        },
    ))
}

/// EnableReportV2
#[utoipa::path(
    patch,
    path = "/v2/{org_id}/reports/{report_id}/enable",
    context_path = "/api",
    tag = "Reports",
    operation_id = "EnableReportV2",
    summary = "Enable or disable a report by ID (v2)",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("report_id" = String, Path, description = "Report ID (KSUID)"),
        ("value" = bool, Query, description = "true to enable, false to disable"),
    ),
    responses(
        (status = 200, description = "Success", body = std::collections::HashMap<String, bool>),
        (status = 404, description = "Not found", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Reports", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false}))
    )
)]
pub async fn enable_report_v2(
    Path((org_id, report_id)): Path<(String, String)>,
    Query(query): Query<HashMap<String, String>>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    let enable = query
        .get("value")
        .and_then(|v| v.parse::<bool>().ok())
        .unwrap_or(false);
    #[cfg(feature = "enterprise")]
    if enable
        && let Err(resp) = guard_stored_report(
            &org_id,
            &user_email.user_id,
            report_by_id(&org_id, &report_id),
            Response::from,
        )
        .await
    {
        return resp;
    }
    match reports::enable_by_id(&org_id, &report_id, enable).await {
        Ok(_) => {
            let mut resp = HashMap::new();
            resp.insert("enabled", enable);
            MetaHttpResponse::json(resp)
        }
        Err(e) => e.into(),
    }
}

/// TriggerReportV2
#[utoipa::path(
    put,
    path = "/v2/{org_id}/reports/{report_id}/trigger",
    context_path = "/api",
    tag = "Reports",
    operation_id = "TriggerReportV2",
    summary = "Manually trigger a report by ID (v2)",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("report_id" = String, Path, description = "Report ID (KSUID)"),
    ),
    responses(
        (status = 200, description = "Report sent; `run` is the history row of the run", body = inline(TriggerReportResponse)),
        (status = 404, description = "Not found", body = ()),
        (status = 500, description = "Send failed; `run` carries the error", body = inline(TriggerReportResponse)),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false})),
        ("x-o2-ratelimit" = json!({"module": "Reports", "operation": "update"}))
    )
)]
pub async fn trigger_report_v2(
    Path((org_id, report_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    if let Err(resp) = guard_stored_report(
        &org_id,
        &user_email.user_id,
        sendable(report_by_id(&org_id, &report_id)),
        Response::from,
    )
    .await
    {
        return resp;
    }
    match reports::trigger_by_id(&org_id, &report_id, &user_email.user_id).await {
        Ok(run) => manual_run_response(&run),
        Err(e) => e.into(),
    }
}

/// MoveReports
#[utoipa::path(
    patch,
    path = "/v2/{org_id}/reports/move",
    context_path = "/api",
    tag = "Reports",
    operation_id = "MoveReports",
    summary = "Move reports between folders (v2)",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("folder" = Option<String>, Query, description = "Source folder ID (defaults to 'default')"),
    ),
    request_body(
        content = inline(MoveReportsRequestBody),
        description = "Report IDs and destination folder",
    ),
    responses(
        (status = 200, description = "Success", body = MetaHttpResponse),
        (status = 403, description = "Forbidden", body = ()),
        (status = 404, description = "Not found", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Reports", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false}))
    )
)]
pub async fn move_reports(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    axum::Json(req): axum::Json<MoveReportsRequestBody>,
) -> Response {
    let _user_id = user_email.user_id;
    #[cfg(feature = "enterprise")]
    for id in &req.report_ids {
        // The report's stored folder, not `?folder=`: the query param is caller
        // supplied, so authorizing against it lets the caller name a folder they
        // do hold and move a report out of one they do not.
        let curr_folder = match reports::get_by_id(&org_id, id).await {
            Ok((folder, _)) => folder.folder_id,
            Err(e) => return e.into(),
        };
        let answer = try_check_permissions(
            id,
            &org_id,
            &_user_id,
            "reports",
            "PUT",
            Some(&curr_folder),
            false,
            true,
            false,
        )
        .await;
        if let Err(res) =
            openobserve_core::authz::unavailable::require_permission(answer, "Unauthorized Access")
        {
            return res;
        }
    }

    #[cfg(feature = "enterprise")]
    if let Err(res) = openobserve_core::authz::unavailable::require_permission(
        openobserve_core::auth::try_check_folder_write_permissions(
            &org_id,
            &_user_id,
            "report_folders",
            &req.dst_folder_id,
        )
        .await,
        "Unauthorized Access",
    ) {
        return res;
    }

    match reports::move_to_folder(&org_id, &req.report_ids, &req.dst_folder_id).await {
        Ok(_) => MetaHttpResponse::ok(if req.report_ids.len() == 1 {
            "Report moved"
        } else {
            "Reports moved"
        }),
        Err(e) => e.into(),
    }
}

/// 200 when the send succeeded, 500 with the error when it failed; the run row rides along.
fn manual_run_response(row: &TriggerData) -> Response {
    let run = ReportRunHit::from_trigger(row);
    let (status, message) = match (&row.status, &run.error) {
        (RunOutcome::Error, error) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            error
                .clone()
                .unwrap_or_else(|| "Report send failed".to_string()),
        ),
        _ => (StatusCode::OK, "Report triggered".to_string()),
    };
    let body = TriggerReportResponse {
        code: status.as_u16(),
        message,
        run,
    };
    (status, axum::Json(body)).into_response()
}

/// Saves as `reports::save` does, refusing between its checks and its write.
#[cfg(feature = "enterprise")]
async fn save_checked(
    org_id: &str,
    user_id: &str,
    (folder_id, name): (&str, &str),
    report: Report,
    create: bool,
    answer: fn(ReportError) -> Response,
) -> Result<(), Response> {
    let report = reports::prepare_save(org_id, folder_id, name, report, create)
        .await
        .map_err(answer)?;
    guard_saved_report(org_id, user_id, &report, answer).await?;
    reports::write_save(org_id, folder_id, report, create)
        .await
        .map_err(answer)
}

/// Updates as `reports::update_by_id` does, refusing between its checks and its write.
#[cfg(feature = "enterprise")]
async fn update_checked(
    org_id: &str,
    user_id: &str,
    report_id: &str,
    new_folder: Option<&str>,
    report: Report,
) -> Result<(), Response> {
    let (curr_folder, report) = reports::prepare_update_by_id(org_id, report_id, report)
        .await
        .map_err(Response::from)?;
    guard_saved_report(org_id, user_id, &report, Response::from).await?;
    reports::write_update_by_id(org_id, report_id, new_folder, curr_folder, report)
        .await
        .map_err(Response::from)
}

/// A disabled report renders only once enabled or triggered, and both of those are checked.
#[cfg(feature = "enterprise")]
async fn guard_saved_report(
    org_id: &str,
    user_id: &str,
    report: &Report,
    answer: fn(ReportError) -> Response,
) -> Result<(), Response> {
    if !report.enabled {
        return Ok(());
    }
    match guard_report(org_id, user_id, report).await {
        Ok(()) => Ok(()),
        Err(ReportRefusal::Forbidden(resp)) => Err(resp),
        // the save's own dashboard read answers a failed read this way
        Err(ReportRefusal::DashboardLoad(_)) => Err(answer(ReportError::DashboardTabNotFound)),
    }
}

/// `load` is the action's own first read, run only under RBAC; it fails as the action would.
#[cfg(feature = "enterprise")]
async fn guard_stored_report(
    org_id: &str,
    user_id: &str,
    load: impl Future<Output = Result<Report, ReportError>>,
    answer: fn(ReportError) -> Response,
) -> Result<(), Response> {
    if !rbac_enforced().await {
        return Ok(());
    }
    let stored = load.await.map_err(answer)?;
    match guard_report(org_id, user_id, &stored).await {
        Err(ReportRefusal::Forbidden(resp)) => Err(resp),
        // enabling or running reads no dashboard itself, so a failed read refuses nothing
        Ok(()) | Err(ReportRefusal::DashboardLoad(_)) => Ok(()),
    }
}

#[cfg(feature = "enterprise")]
async fn report_by_id(org_id: &str, report_id: &str) -> Result<Report, ReportError> {
    reports::get_by_id(org_id, report_id)
        .await
        .map(|(_, report)| report)
}

/// The report `load` reads, once the send's own checks pass, so their error answers first.
#[cfg(feature = "enterprise")]
async fn sendable(
    load: impl Future<Output = Result<Report, ReportError>>,
) -> Result<Report, ReportError> {
    let report = load.await?;
    reports::check_send(&report).await?;
    Ok(report)
}

#[cfg(feature = "enterprise")]
fn report_error_response(e: ReportError) -> Response {
    match e {
        ReportError::ReportNotFound => MetaHttpResponse::not_found(e),
        e => MetaHttpResponse::internal_error(e),
    }
}

#[cfg(test)]
mod tests {
    use axum::{http::StatusCode, response::Response};
    use config::meta::self_reporting::usage::{RunOutcome, TriggerData};
    use openobserve_core::dashboards::reports::ReportError;

    use super::manual_run_response;

    #[test]
    fn manual_run_response_is_200_with_the_run_on_success() {
        let row = TriggerData {
            key: "r/abc".to_string(),
            ..Default::default()
        };
        assert_eq!(manual_run_response(&row).status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn manual_run_response_names_a_failure_that_carries_no_error_text() {
        let row = TriggerData {
            key: "r/abc".to_string(),
            status: RunOutcome::Error,
            ..Default::default()
        };
        let resp = manual_run_response(&row);
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json["message"], "Report send failed");
        assert_eq!(json["run"]["status"], "error");
    }

    #[test]
    fn manual_run_response_is_500_when_the_send_failed() {
        let row = TriggerData {
            key: "r/abc".to_string(),
            status: RunOutcome::Error,
            error: Some("error processing report: report server 500: boom".to_string()),
            ..Default::default()
        };
        assert_eq!(
            manual_run_response(&row).status(),
            StatusCode::INTERNAL_SERVER_ERROR
        );
    }

    fn status(err: ReportError) -> StatusCode {
        Response::from(err).status()
    }

    // 500 Internal Server Error
    #[test]
    fn test_smtp_not_enabled_is_internal_error() {
        assert_eq!(
            status(ReportError::SmtpNotEnabled),
            StatusCode::INTERNAL_SERVER_ERROR
        );
    }

    #[test]
    fn test_chrome_not_enabled_is_internal_error() {
        assert_eq!(
            status(ReportError::ChromeNotEnabled),
            StatusCode::INTERNAL_SERVER_ERROR
        );
    }

    #[test]
    fn test_create_default_folder_error_is_internal_error() {
        assert_eq!(
            status(ReportError::CreateDefaultFolderError),
            StatusCode::INTERNAL_SERVER_ERROR
        );
    }

    #[test]
    fn test_db_error_is_internal_error() {
        assert_eq!(
            status(ReportError::DbError(anyhow::anyhow!("db fail"))),
            StatusCode::INTERNAL_SERVER_ERROR
        );
    }

    // 400 Bad Request
    #[test]
    fn test_report_username_password_not_set_is_bad_request() {
        assert_eq!(
            status(ReportError::ReportUsernamePasswordNotSet),
            StatusCode::BAD_REQUEST
        );
    }

    #[test]
    fn test_name_contains_openfga_unsupported_chars_is_bad_request() {
        assert_eq!(
            status(ReportError::NameContainsOpenFgaUnsupportedCharacters),
            StatusCode::BAD_REQUEST
        );
    }

    #[test]
    fn test_name_is_empty_is_bad_request() {
        assert_eq!(status(ReportError::NameIsEmpty), StatusCode::BAD_REQUEST);
    }

    #[test]
    fn test_name_contains_forward_slash_is_bad_request() {
        assert_eq!(
            status(ReportError::NameContainsForwardSlash),
            StatusCode::BAD_REQUEST
        );
    }

    #[test]
    fn test_create_report_name_already_used_is_bad_request() {
        assert_eq!(
            status(ReportError::CreateReportNameAlreadyUsed),
            StatusCode::BAD_REQUEST
        );
    }

    #[test]
    fn test_no_dashboards_is_bad_request() {
        assert_eq!(status(ReportError::NoDashboards), StatusCode::BAD_REQUEST);
    }

    #[test]
    fn test_inline_attachment_type_not_supported_for_pdf_is_bad_request() {
        assert_eq!(
            status(ReportError::InlineAttachmentTypeNotSupportedForPdf),
            StatusCode::BAD_REQUEST
        );
    }

    #[test]
    fn test_no_dashboard_tabs_is_bad_request() {
        assert_eq!(
            status(ReportError::NoDashboardTabs),
            StatusCode::BAD_REQUEST
        );
    }

    #[test]
    fn test_no_destinations_is_bad_request() {
        assert_eq!(status(ReportError::NoDestinations), StatusCode::BAD_REQUEST);
    }

    #[test]
    fn test_tz_offset_out_of_range_is_bad_request() {
        assert_eq!(
            status(ReportError::TzOffsetOutOfRange),
            StatusCode::BAD_REQUEST
        );
    }

    #[test]
    fn test_cron_has_no_future_occurrence_is_bad_request() {
        assert_eq!(
            status(ReportError::CronHasNoFutureOccurrence {
                cron: "0 0 0 1 1 * 2020".to_string()
            }),
            StatusCode::BAD_REQUEST
        );
    }

    #[test]
    fn test_negative_interval_is_bad_request() {
        assert_eq!(
            status(ReportError::NegativeInterval),
            StatusCode::BAD_REQUEST
        );
    }

    // 404 Not Found
    #[test]
    fn test_report_not_found_is_not_found() {
        assert_eq!(status(ReportError::ReportNotFound), StatusCode::NOT_FOUND);
    }

    #[test]
    fn test_dashboard_tab_not_found_is_not_found() {
        assert_eq!(
            status(ReportError::DashboardTabNotFound),
            StatusCode::NOT_FOUND
        );
    }

    #[test]
    fn test_folder_not_found_is_not_found() {
        assert_eq!(status(ReportError::FolderNotFound), StatusCode::NOT_FOUND);
    }

    // 400 Bad Request
    #[test]
    fn test_parse_cron_error_is_bad_request() {
        use std::str::FromStr as _;
        let cron_err = cron::Schedule::from_str("not-a-cron").unwrap_err();
        assert_eq!(
            status(ReportError::ParseCronError(cron_err)),
            StatusCode::BAD_REQUEST
        );
    }

    // 500 Internal Server Error
    #[test]
    fn test_send_report_error_is_internal_server_error() {
        use openobserve_core::dashboards::reports::SendReportError;
        assert_eq!(
            status(ReportError::SendReportError(SendReportError::NoDashboards)),
            StatusCode::INTERNAL_SERVER_ERROR
        );
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn a_trigger_answers_the_send_s_own_check_before_the_stream_check() {
        use config::meta::dashboards::reports::{Report, ReportDashboard};

        openobserve_core::authz::fake_checker();
        let report = Report {
            org_id: "rt_org1".to_string(),
            dashboards: vec![ReportDashboard {
                dashboard: "rt_missing".to_string(),
                folder: "default".to_string(),
                tabs: vec!["t1".to_string()],
                variables: Vec::new(),
                timerange: Default::default(),
                report_type: Default::default(),
                email_attachment_type: Default::default(),
                attachment_dimensions: None,
            }],
            ..Default::default()
        };
        let resp = super::guard_stored_report(
            "rt_org1",
            "denied@example.com",
            super::sendable(std::future::ready(Ok(report))),
            Response::from,
        )
        .await
        .unwrap_err();
        assert_ne!(resp.status(), StatusCode::FORBIDDEN);
    }
}
