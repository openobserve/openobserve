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

//! Saved AutoResolves: list, create, read, edit and delete them, attach them to alerts, and run
//! one.

use axum::{
    Extension, Json,
    body::Bytes,
    extract::{Path, Query, rejection::QueryRejection},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use config::meta::autoresolve::ApprovalChannel;
use openobserve_api_common::{auth::delegation::DelegatedCaller, extractors::Headers};
use openobserve_core::autoresolve::{
    corrections,
    saved::{self, AttachInput, SavedError, SavedInput},
    standing,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use utoipa::{IntoParams, ToSchema};

use super::{
    CallerAlerts, autoresolve_error, connection_refusal, db_failed, disabled, parse_body, reasoned,
    refusal, run_subject,
    runs::{StartedRun, approve_error},
    updatable_alert,
};
use crate::{common::meta::http::HttpResponse as MetaHttpResponse, service::auth::UserEmail};

/// `POST …/standing/stop`.
#[derive(Debug, Serialize, ToSchema)]
pub struct StoppedStanding {
    /// How many standing approvals ended.
    pub stopped: u64,
}

/// The body of a saved run; empty for a run on no incident or alert.
#[derive(Debug, Default, Deserialize, ToSchema)]
pub struct RunSavedBody {
    /// The incident the run works on, which the caller must be allowed to read; refused with 409
    /// while the incident has a live run.
    #[serde(default)]
    pub incident_id: Option<String>,
    /// The alert the run works on, which the caller must be allowed to read; not with
    /// `incident_id`.
    #[serde(default)]
    pub alert_id: Option<String>,
}

#[derive(Debug, Default, Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
pub struct ListSavedQuery {
    /// Only the AutoResolves with a link to this alert.
    #[serde(default)]
    pub alert_id: Option<String>,
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct TriggerEnabledBody {
    /// Off pauses this link and keeps its approval; on resumes it.
    pub enabled: bool,
}

/// AutoResolveListSaved
#[utoipa::path(
    get,
    path = "/v2/{org_id}/autoresolve/saved",
    context_path = "/api",
    tag = "AutoResolve",
    operation_id = "AutoResolveListSaved",
    summary = "List saved AutoResolves",
    description = "The org's saved AutoResolves, sorted by name, with their connections and the alerts they start from. With `alert_id`, only those with a link to that alert.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name"), ListSavedQuery),
    responses(
        (status = 200, description = "Saved AutoResolves; a link's `alert_enabled` is null when its alert is gone", content_type = "application/json", body = openobserve_core::autoresolve::saved::SavedList),
        (status = 400, description = "A query parameter is malformed", content_type = "application/json", body = Object),
        (status = 404, description = "AutoResolve is not enabled", content_type = "application/json", body = Object),
        (status = 500, description = "Internal error", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "AutoResolve", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn list_saved(
    Path(org_id): Path<String>,
    Headers(user): Headers<UserEmail>,
    query: Result<Query<ListSavedQuery>, QueryRejection>,
) -> Response {
    if let Some(off) = disabled() {
        return off;
    }
    let Ok(Query(query)) = query else {
        return refusal(StatusCode::BAD_REQUEST, "A query parameter is malformed.");
    };
    let alert_id = query.alert_id.as_deref().map(str::trim).unwrap_or_default();
    let reader = CallerAlerts(&user.user_id);
    let listed = if alert_id.is_empty() {
        saved::list(&org_id, &reader).await
    } else {
        saved::list_for_alert(&org_id, alert_id, &reader).await
    };
    match listed {
        Ok(list) => MetaHttpResponse::json(list),
        Err(e) => saved_error("list saved", e),
    }
}

/// AutoResolveCreateSaved
#[utoipa::path(
    post,
    path = "/v2/{org_id}/autoresolve/saved",
    context_path = "/api",
    tag = "AutoResolve",
    operation_id = "AutoResolveCreateSaved",
    summary = "Save an AutoResolve",
    description = "Saves a goal with its connections. The caller must be allowed to make changes through every connection. Each of `triggers`, at most 10, attaches it to an alert the caller may update, and needs the caller to be allowed to edit AutoResolve: the link starts on, approved by the caller. A refusal carries `reason`, a word that stays the same when the sentence is reworded.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    request_body(content = openobserve_core::autoresolve::saved::SavedInput, description = "The AutoResolve", content_type = "application/json"),
    responses(
        (status = 201, description = "Saved", content_type = "application/json", body = openobserve_core::autoresolve::saved::SavedView),
        (status = 400, description = "The body is not valid, `triggers` names more than 10 alerts or an alert that is gone or real-time, or the connections are not valid: none, more than the summary's `max_connections`, an unknown one, or one named in `connection` (removed, not an MCP connection, or turned off)", content_type = "application/json", body = Object),
        (status = 403, description = "With `triggers`: the caller may not edit AutoResolve or update one of the alerts. Or the caller may not make changes through a connection; `connection` and `approvers` say which and who may", content_type = "application/json", body = Object),
        (status = 404, description = "AutoResolve is not enabled", content_type = "application/json", body = Object),
        (status = 409, description = "An AutoResolve with this name already exists, or an alert of `triggers` opens incidents and already starts another AutoResolve", content_type = "application/json", body = Object),
        (status = 500, description = "Internal error", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "AutoResolve", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn create_saved(
    Path(org_id): Path<String>,
    Headers(user): Headers<UserEmail>,
    body: Bytes,
) -> Response {
    if let Some(off) = disabled() {
        return off;
    }
    let input: SavedInput = match parse_body(&body) {
        Ok(input) => input,
        Err(bad) => return bad,
    };
    if let Err(e) = saved::check_new_triggers(&org_id, &user.user_id, &input).await {
        return saved_error("save", e);
    }
    for link in &input.triggers {
        if let Err(refused) = guard_alert_update(&org_id, &user.user_id, &link.alert_id).await {
            return refused;
        }
    }
    let reader = CallerAlerts(&user.user_id);
    match saved::save(&org_id, &user.user_id, input, &reader).await {
        Ok(view) => (StatusCode::CREATED, Json(view)).into_response(),
        Err(e) => saved_error("save", e),
    }
}

/// AutoResolveGetSaved
#[utoipa::path(
    get,
    path = "/v2/{org_id}/autoresolve/saved/{autoresolve_id}",
    context_path = "/api",
    tag = "AutoResolve",
    operation_id = "AutoResolveGetSaved",
    summary = "Get a saved AutoResolve",
    description = "One saved AutoResolve with its connections and the alerts it starts from.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("autoresolve_id" = String, Path, description = "Saved AutoResolve id"),
    ),
    responses(
        (status = 200, description = "The saved AutoResolve and who may approve changes through its MCPs", content_type = "application/json", body = openobserve_core::autoresolve::saved::SavedDetail),
        (status = 404, description = "Not found, or AutoResolve is not enabled", content_type = "application/json", body = Object),
        (status = 500, description = "Internal error", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "AutoResolve", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn get_saved(
    Path((org_id, autoresolve_id)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
) -> Response {
    if let Some(off) = disabled() {
        return off;
    }
    match saved::get(&org_id, &autoresolve_id, &CallerAlerts(&user.user_id)).await {
        Ok(view) => MetaHttpResponse::json(view),
        Err(e) => saved_error("get saved", e),
    }
}

/// AutoResolveUpdateSaved
#[utoipa::path(
    put,
    path = "/v2/{org_id}/autoresolve/saved/{autoresolve_id}",
    context_path = "/api",
    tag = "AutoResolve",
    operation_id = "AutoResolveUpdateSaved",
    summary = "Edit a saved AutoResolve",
    description = "Replaces the name, goal and connections. The alerts it starts from stay as they are.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("autoresolve_id" = String, Path, description = "Saved AutoResolve id"),
    ),
    request_body(content = openobserve_core::autoresolve::saved::SavedInput, description = "The AutoResolve; `triggers` and `from_run_id` are ignored", content_type = "application/json"),
    responses(
        (status = 200, description = "Saved", content_type = "application/json", body = openobserve_core::autoresolve::saved::SavedView),
        (status = 400, description = "The body is not valid, or the connections are not: none, more than the summary's `max_connections`, an unknown one, or one named in `connection` (removed, not an MCP connection, or turned off)", content_type = "application/json", body = Object),
        (status = 403, description = "The caller may not make changes through a connection; `connection` and `approvers` say which and who may", content_type = "application/json", body = Object),
        (status = 404, description = "Not found, or AutoResolve is not enabled", content_type = "application/json", body = Object),
        (status = 409, description = "An AutoResolve with this name already exists, or it changed since it was read", content_type = "application/json", body = Object),
        (status = 500, description = "Internal error", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "AutoResolve", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn update_saved(
    Path((org_id, autoresolve_id)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
    body: Bytes,
) -> Response {
    if let Some(off) = disabled() {
        return off;
    }
    let input: SavedInput = match parse_body(&body) {
        Ok(input) => input,
        Err(bad) => return bad,
    };
    let reader = CallerAlerts(&user.user_id);
    match saved::update(&org_id, &user.user_id, &autoresolve_id, input, &reader).await {
        Ok(view) => MetaHttpResponse::json(view),
        Err(e) => saved_error("update saved", e),
    }
}

/// AutoResolveStopStanding
#[utoipa::path(
    post,
    path = "/v2/{org_id}/autoresolve/saved/{autoresolve_id}/standing/stop",
    context_path = "/api",
    tag = "AutoResolve",
    operation_id = "AutoResolveStopStanding",
    summary = "Stop automatic blocking",
    description = "Ends every standing approval of the saved AutoResolve; its later plans wait for approval again. The member who approved, or anyone who may approve through its MCP, may stop it.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("autoresolve_id" = String, Path, description = "Saved AutoResolve id"),
    ),
    responses(
        (status = 200, description = "Stopped", content_type = "application/json", body = StoppedStanding),
        (status = 403, description = "The caller may not stop it; `approvers` lists who may", content_type = "application/json", body = Object),
        (status = 404, description = "AutoResolve is not enabled", content_type = "application/json", body = Object),
        (status = 500, description = "Internal error", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "AutoResolve", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn stop_standing(
    Path((org_id, autoresolve_id)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
) -> Response {
    if let Some(off) = disabled() {
        return off;
    }
    match standing::stop(&org_id, &autoresolve_id, &user.user_id).await {
        Ok(stopped) => MetaHttpResponse::json(StoppedStanding { stopped }),
        Err(e) => approve_error(e),
    }
}

/// AutoResolveDeleteSaved
#[utoipa::path(
    delete,
    path = "/v2/{org_id}/autoresolve/saved/{autoresolve_id}",
    context_path = "/api",
    tag = "AutoResolve",
    operation_id = "AutoResolveDeleteSaved",
    summary = "Delete a saved AutoResolve",
    description = "Deletes the AutoResolve with its links to alerts. Its past runs stay. The caller needs what an edit needs: the right to make changes through every one of its MCPs that still exists, and the right to update every alert it is linked to. A refusal carries `reason`: `no_mcp_rights` or `no_alert_rights`.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("autoresolve_id" = String, Path, description = "Saved AutoResolve id"),
    ),
    responses(
        (status = 204, description = "Deleted"),
        (status = 403, description = "The caller may not update a linked alert, or may not make changes through a connection; `connection` and `approvers` say which and who may", content_type = "application/json", body = Object),
        (status = 404, description = "Not found, or AutoResolve is not enabled", content_type = "application/json", body = Object),
        (status = 409, description = "It changed since this request read it", content_type = "application/json", body = Object),
        (status = 500, description = "Internal error", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "AutoResolve", "operation": "delete"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn delete_saved(
    Path((org_id, autoresolve_id)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
) -> Response {
    if let Some(off) = disabled() {
        return off;
    }
    let (org, who) = (org_id.as_str(), user.user_id.as_str());
    let target = match saved::delete_target(org, &autoresolve_id).await {
        Ok(target) => target,
        Err(e) => return saved_error("read saved", e),
    };
    // One check per linked alert, as attaching makes one per alert; no batch update check exists.
    for alert_id in &target.alert_ids {
        if let Err(refused) = guard_alert_update(org, who, alert_id).await {
            return refused;
        }
    }
    match saved::delete(org, who, target).await {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(e) => saved_error("delete saved", e),
    }
}

/// AutoResolveAddSavedTrigger
#[utoipa::path(
    post,
    path = "/v2/{org_id}/autoresolve/saved/{autoresolve_id}/triggers",
    context_path = "/api",
    tag = "AutoResolve",
    operation_id = "AutoResolveAddSavedTrigger",
    summary = "Attach a saved AutoResolve to an alert",
    description = "Adds a link from an alert: kind `alert` runs the AutoResolve each time the alert fires, kind `incident` proposes it when the alert opens an incident. The caller must be allowed to update the alert and to make changes through every connection, and is recorded as the link's approver. Slack is not needed: without a Slack channel for approvals, a run the link starts waits for approval on its page. A refusal carries `reason`: `invalid`, `not_found`, `already_linked`, `second_automatic`, `changed_since_read`, `run_in_progress`, `alert_gone`, `realtime_alert`, `no_mcp_rights`, `no_alert_rights`, `cannot_attach` or `invalid_mcps`.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("autoresolve_id" = String, Path, description = "Saved AutoResolve id"),
    ),
    request_body(content = openobserve_core::autoresolve::saved::AttachInput, description = "The alert and the kind of link", content_type = "application/json"),
    responses(
        (status = 200, description = "Attached; the link is on", content_type = "application/json", body = openobserve_core::autoresolve::saved::SavedView),
        (status = 400, description = "The body is not valid, the alert is gone or real-time, or a connection was removed (named in `connection`)", content_type = "application/json", body = Object),
        (status = 403, description = "The caller may not update the alert, or may not make changes through a connection; `connection` and `approvers` say which and who may", content_type = "application/json", body = Object),
        (status = 404, description = "Not found, or AutoResolve is not enabled", content_type = "application/json", body = Object),
        (status = 409, description = "It already starts from this alert, it changed since it was read, or the alert opens incidents and already starts another AutoResolve", content_type = "application/json", body = Object),
        (status = 500, description = "Internal error", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "AutoResolve", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn add_saved_trigger(
    Path((org_id, autoresolve_id)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
    body: Bytes,
) -> Response {
    if let Some(off) = disabled() {
        return off;
    }
    let input: AttachInput = match parse_body(&body) {
        Ok(input) => input,
        Err(bad) => return bad,
    };
    if let Err(refused) = guard_alert_update(&org_id, &user.user_id, &input.alert_id).await {
        return refused;
    }
    let reader = CallerAlerts(&user.user_id);
    match saved::add_trigger(&org_id, &user.user_id, &autoresolve_id, input, &reader).await {
        Ok(view) => MetaHttpResponse::json(view),
        Err(e) => saved_error("add trigger", e),
    }
}

/// AutoResolveSetSavedTriggerEnabled
#[utoipa::path(
    put,
    path = "/v2/{org_id}/autoresolve/saved/{autoresolve_id}/triggers/{trigger_id}",
    context_path = "/api",
    tag = "AutoResolve",
    operation_id = "AutoResolveSetSavedTriggerEnabled",
    summary = "Pause or resume one alert of a saved AutoResolve",
    description = "Switches one link. The caller must be allowed to update the link's alert. Pausing needs nothing more. Resuming also needs the right to make changes through every connection, and records the caller as the link's approver.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("autoresolve_id" = String, Path, description = "Saved AutoResolve id"),
        ("trigger_id" = String, Path, description = "Link id"),
    ),
    request_body(content = TriggerEnabledBody, description = "On or off", content_type = "application/json"),
    responses(
        (status = 200, description = "Switched", content_type = "application/json", body = openobserve_core::autoresolve::saved::SavedView),
        (status = 400, description = "The body is not valid; on resume, the alert is gone or real-time, or a connection was removed (named in `connection`)", content_type = "application/json", body = Object),
        (status = 403, description = "The caller may not update the alert, or may not make changes through a connection; `connection` and `approvers` say which and who may", content_type = "application/json", body = Object),
        (status = 404, description = "The AutoResolve or the link is not found, or AutoResolve is not enabled", content_type = "application/json", body = Object),
        (status = 409, description = "On resume: the AutoResolve changed since it was read, or the alert opens incidents and already starts another AutoResolve", content_type = "application/json", body = Object),
        (status = 500, description = "Internal error", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "AutoResolve", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn set_saved_trigger_enabled(
    Path((org_id, autoresolve_id, trigger_id)): Path<(String, String, String)>,
    Headers(user): Headers<UserEmail>,
    body: Bytes,
) -> Response {
    if let Some(off) = disabled() {
        return off;
    }
    let body: TriggerEnabledBody = match parse_body(&body) {
        Ok(body) => body,
        Err(bad) => return bad,
    };
    let (org, who) = (org_id.as_str(), user.user_id.as_str());
    if let Err(refused) = guard_link(org, who, &autoresolve_id, &trigger_id).await {
        return refused;
    }
    let (reader, on) = (CallerAlerts(who), body.enabled);
    let switched = saved::set_trigger_enabled(org, who, &autoresolve_id, &trigger_id, on, &reader);
    match switched.await {
        Ok(view) => MetaHttpResponse::json(view),
        Err(e) => saved_error("set trigger", e),
    }
}

/// AutoResolveRemoveSavedTrigger
#[utoipa::path(
    delete,
    path = "/v2/{org_id}/autoresolve/saved/{autoresolve_id}/triggers/{trigger_id}",
    context_path = "/api",
    tag = "AutoResolve",
    operation_id = "AutoResolveRemoveSavedTrigger",
    summary = "Remove one alert from a saved AutoResolve",
    description = "Deletes one link; the AutoResolve and its other links stay. The caller must be allowed to update the link's alert, unless the alert is gone, and to make changes through every one of the AutoResolve's MCPs that still exists.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("autoresolve_id" = String, Path, description = "Saved AutoResolve id"),
        ("trigger_id" = String, Path, description = "Link id"),
    ),
    responses(
        (status = 200, description = "Removed", content_type = "application/json", body = openobserve_core::autoresolve::saved::SavedView),
        (status = 403, description = "The caller may not update the alert, or may not make changes through a connection; `connection` and `approvers` say which and who may", content_type = "application/json", body = Object),
        (status = 404, description = "The AutoResolve or the link is not found, or AutoResolve is not enabled", content_type = "application/json", body = Object),
        (status = 409, description = "The AutoResolve changed since this request read it", content_type = "application/json", body = Object),
        (status = 500, description = "Internal error", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "AutoResolve", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn remove_saved_trigger(
    Path((org_id, autoresolve_id, trigger_id)): Path<(String, String, String)>,
    Headers(user): Headers<UserEmail>,
) -> Response {
    if let Some(off) = disabled() {
        return off;
    }
    let (org, who) = (org_id.as_str(), user.user_id.as_str());
    if let Err(refused) = guard_link(org, who, &autoresolve_id, &trigger_id).await {
        return refused;
    }
    let reader = CallerAlerts(who);
    match saved::remove_trigger(org, who, &autoresolve_id, &trigger_id, &reader).await {
        Ok(view) => MetaHttpResponse::json(view),
        Err(e) => saved_error("remove trigger", e),
    }
}

/// AutoResolveRunSaved
#[utoipa::path(
    post,
    path = "/v2/{org_id}/autoresolve/saved/{autoresolve_id}/run",
    context_path = "/api",
    tag = "AutoResolve",
    operation_id = "AutoResolveRunSaved",
    summary = "Run a saved AutoResolve",
    description = "Starts a run of the AutoResolve's goal over its connections as saved now, as the caller; later edits to the AutoResolve do not change the run. With an `incident_id`, the run is the incident's one live run. With an `alert_id`, the run works on that alert and is told its query and condition. The run proposes a plan; nothing changes until someone approves an option on the run's page, or in Slack when the org has Slack approval.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("autoresolve_id" = String, Path, description = "Saved AutoResolve id"),
    ),
    request_body(content = RunSavedBody, description = "Optional: the incident or the alert the run works on", content_type = "application/json"),
    responses(
        (status = 201, description = "Started", content_type = "application/json", body = StartedRun),
        (status = 400, description = "The body is not valid, or names both an incident and an alert", content_type = "application/json", body = Object),
        (status = 403, description = "The caller may not list one of its MCPs (the body names it)", content_type = "application/json", body = Object),
        (status = 404, description = "Not found, the incident or the alert is not found or the caller may not read it, or AutoResolve is not enabled", content_type = "application/json", body = Object),
        (status = 409, description = "A run of this AutoResolve on the same alert is still in progress, or one on no alert is when the body names none, or a run on the incident is; runs on other alerts do not block it", content_type = "application/json", body = Object),
        (status = 422, description = "Its connections were all deleted", content_type = "application/json", body = Object),
        (status = 500, description = "Internal error", content_type = "application/json", body = Object),
        (status = 503, description = "The AI turn could not start", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "AutoResolve", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn run_saved(
    Path((org_id, autoresolve_id)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
    delegated: Option<Extension<DelegatedCaller>>,
    body: Bytes,
) -> Response {
    if let Some(off) = disabled() {
        return off;
    }
    let body: RunSavedBody = if body.is_empty() {
        RunSavedBody::default()
    } else {
        match parse_body(&body) {
            Ok(body) => body,
            Err(bad) => return bad,
        }
    };
    let subject = run_subject(&org_id, &user.user_id, body.incident_id, body.alert_id);
    let subject = match subject.await {
        Ok(subject) => subject,
        Err(refused) => return refused,
    };
    // Only the validator sets the extension, so a client cannot claim a Slack click.
    let approval = match delegated
        .as_deref()
        .is_some_and(DelegatedCaller::is_slack_action)
    {
        true => ApprovalChannel::Slack,
        false => ApprovalChannel::Screen,
    };
    let started = saved::run_saved(&org_id, &user.user_id, &autoresolve_id, subject, approval);
    match started.await {
        Ok(run_id) => (StatusCode::CREATED, Json(StartedRun { run_id })).into_response(),
        Err(e) => saved_error("run saved", e),
    }
}

/// AutoResolveListSavedCorrections
#[utoipa::path(
    get,
    path = "/v2/{org_id}/autoresolve/saved/{autoresolve_id}/corrections",
    context_path = "/api",
    tag = "AutoResolve",
    operation_id = "AutoResolveListSavedCorrections",
    summary = "List a saved AutoResolve's corrections",
    description = "The corrections people asked this AutoResolve's later runs to remember, newest first, and whether the caller may remove them. Every planning turn of a later run reads the newest of them.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("autoresolve_id" = String, Path, description = "Saved AutoResolve id"),
    ),
    responses(
        (status = 200, description = "Active corrections", content_type = "application/json", body = openobserve_core::autoresolve::corrections::CorrectionList),
        (status = 404, description = "Not found, or AutoResolve is not enabled", content_type = "application/json", body = Object),
        (status = 500, description = "Internal error", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "AutoResolve", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn list_corrections(
    Path((org_id, autoresolve_id)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
) -> Response {
    if let Some(off) = disabled() {
        return off;
    }
    let reader = CallerAlerts(&user.user_id);
    match corrections::list(&org_id, &autoresolve_id, &user.user_id, &reader).await {
        Ok(list) => MetaHttpResponse::json(list),
        Err(e) => approve_error(e),
    }
}

/// AutoResolveRemoveSavedCorrection
#[utoipa::path(
    delete,
    path = "/v2/{org_id}/autoresolve/saved/{autoresolve_id}/corrections/{correction_id}",
    context_path = "/api",
    tag = "AutoResolve",
    operation_id = "AutoResolveRemoveSavedCorrection",
    summary = "Remove a correction from a saved AutoResolve",
    description = "Later runs stop reading the correction; past runs keep it in their record. Needs the right to edit the AutoResolve.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("autoresolve_id" = String, Path, description = "Saved AutoResolve id"),
        ("correction_id" = String, Path, description = "Correction id"),
    ),
    responses(
        (status = 204, description = "Removed"),
        (status = 403, description = "The caller may not edit the AutoResolve; `message` names what is missing and `approvers` who may", content_type = "application/json", body = Object),
        (status = 404, description = "Not found, already removed, or AutoResolve is not enabled", content_type = "application/json", body = Object),
        (status = 500, description = "Internal error", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "AutoResolve", "operation": "delete"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn remove_correction(
    Path((org_id, autoresolve_id, correction_id)): Path<(String, String, String)>,
    Headers(user): Headers<UserEmail>,
) -> Response {
    if let Some(off) = disabled() {
        return off;
    }
    let removed = corrections::remove(&org_id, &autoresolve_id, &correction_id, &user.user_id);
    match removed.await {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(e) => approve_error(e),
    }
}

/// [guard_alert_update] for the alert of a stored link.
async fn guard_link(
    org_id: &str,
    user_id: &str,
    autoresolve_id: &str,
    trigger_id: &str,
) -> Result<(), Response> {
    match saved::trigger_alert_id(org_id, autoresolve_id, trigger_id).await {
        Ok(alert_id) => guard_alert_update(org_id, user_id, &alert_id).await,
        Err(e) => Err(saved_error("read trigger", e)),
    }
}

/// Refuses a caller who may not update the alert, as the alert routes check it. An alert that
/// is gone passes: the link rules refuse to attach it and let anyone remove its link.
async fn guard_alert_update(org_id: &str, user_id: &str, alert_id: &str) -> Result<(), Response> {
    updatable_alert(org_id, user_id, alert_id).await.map(|_| ())
}

/// A 403 names the connection and who may approve on it, so the person knows whom to ask.
fn saved_error(context: &str, e: SavedError) -> Response {
    let (message, reason) = (e.to_string(), e.reason());
    let (status, more) = match e {
        SavedError::Db(e) => return db_failed(context, &e),
        SavedError::Run(e) => return autoresolve_error(context, e),
        SavedError::Connections(e) => return connection_refusal(context, e),
        SavedError::NoPermission {
            connection,
            approvers,
        } => {
            let more = json!({ "connection": connection, "approvers": approvers });
            (StatusCode::FORBIDDEN, more)
        }
        SavedError::NotListable(connection) => {
            (StatusCode::FORBIDDEN, json!({ "connection": connection }))
        }
        SavedError::Invalid(_) | SavedError::AlertGone | SavedError::RealTimeAlert => {
            (StatusCode::BAD_REQUEST, Value::Null)
        }
        SavedError::CannotAttach => (StatusCode::FORBIDDEN, Value::Null),
        SavedError::NotFound => (StatusCode::NOT_FOUND, Value::Null),
        SavedError::NameTaken
        | SavedError::Changed
        | SavedError::RunInProgress
        | SavedError::AlreadyLinked
        | SavedError::AlertHasAutoResolve { .. } => (StatusCode::CONFLICT, Value::Null),
    };
    reasoned(status, message, reason, more)
}
