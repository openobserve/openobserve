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

use std::str::FromStr;

use axum::{
    Extension, Json,
    body::Bytes,
    extract::{Path, Query, rejection::QueryRejection},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use config::meta::autoresolve::ApprovalChannel;
use infra::db::get_orm_client_rw;
use openobserve_api_common::{auth::delegation::DelegatedCaller, extractors::Headers};
use openobserve_core::{
    alerts::alert::{self, AlertError},
    auth::check_permissions,
    autoresolve::{
        corrections,
        saved::{self, AttachInput, SavedError, SavedInput},
    },
};
use serde::Deserialize;
use serde_json::json;
use svix_ksuid::Ksuid;
use utoipa::{IntoParams, ToSchema};

use super::{
    autoresolve_error, connection_refusal, disabled, failed, parse_body, refusal,
    runs::{StartedRun, approve_error},
};
use crate::{
    common::meta::http::HttpResponse as MetaHttpResponse, request::security,
    service::auth::UserEmail,
};

/// The body of a saved run; empty runs the latest version on no incident.
#[derive(Debug, Default, Deserialize, ToSchema)]
pub struct RunSavedBody {
    /// The incident the run works on; refused with 409 while the incident has a live run.
    #[serde(default)]
    pub incident_id: Option<String>,
    /// Runs the version this link is pinned to instead of the latest.
    #[serde(default)]
    pub trigger_id: Option<String>,
}

#[derive(Debug, Default, Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
pub struct ListSavedQuery {
    /// Only the AutoResolves with a link to this alert.
    #[serde(default)]
    pub alert_id: Option<String>,
}

/// One change to a link: its switch, or the version it runs.
#[derive(Debug, Deserialize, ToSchema)]
pub struct TriggerPatchBody {
    /// Off pauses this link and keeps its approval; on resumes it.
    #[serde(default)]
    pub enabled: Option<bool>,
    /// Moves this link to that version of the AutoResolve, newer or older.
    #[serde(default)]
    pub version_n: Option<i32>,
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
    query: Result<Query<ListSavedQuery>, QueryRejection>,
) -> Response {
    if let Some(off) = disabled() {
        return off;
    }
    let Ok(Query(query)) = query else {
        return refusal(StatusCode::BAD_REQUEST, "A query parameter is malformed.");
    };
    let alert_id = query.alert_id.as_deref().map(str::trim).unwrap_or_default();
    let listed = if alert_id.is_empty() {
        saved::list(&org_id).await
    } else {
        saved::list_for_alert(&org_id, alert_id).await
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
    description = "Saves a goal with its connections. The caller must be allowed to make changes through every connection. Each of `triggers` attaches it to an alert the caller may update: the link starts on, approved by the caller, and needs the Slack channel for approvals.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    request_body(content = openobserve_core::autoresolve::saved::SavedInput, description = "The AutoResolve", content_type = "application/json"),
    responses(
        (status = 201, description = "Saved", content_type = "application/json", body = openobserve_core::autoresolve::saved::SavedView),
        (status = 400, description = "The body is not valid, an alert of `triggers` is gone or real-time, or the connections are not valid: none, more than the summary's `max_connections`, an unknown one, or one named in `connection` (removed, or not an MCP connection)", content_type = "application/json", body = Object),
        (status = 403, description = "The caller may not update an alert of `triggers`, or may not make changes through a connection; `connection` and `approvers` say which and who may", content_type = "application/json", body = Object),
        (status = 404, description = "AutoResolve is not enabled", content_type = "application/json", body = Object),
        (status = 409, description = "An AutoResolve with this name already exists, or an alert of `triggers` opens incidents and already starts another AutoResolve", content_type = "application/json", body = Object),
        (status = 422, description = "With `triggers`: Slack approval is off on this deployment, or no Slack channel is chosen for approvals", content_type = "application/json", body = Object),
        (status = 500, description = "Internal error", content_type = "application/json", body = Object),
        (status = 503, description = "With `triggers`: the Slack settings could not be read", content_type = "application/json", body = Object),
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
    for link in &input.triggers {
        if let Err(refused) = guard_alert_update(&org_id, &user.user_id, &link.alert_id).await {
            return refused;
        }
    }
    match saved::save(&org_id, &user.user_id, input).await {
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
pub async fn get_saved(Path((org_id, autoresolve_id)): Path<(String, String)>) -> Response {
    if let Some(off) = disabled() {
        return off;
    }
    match saved::get(&org_id, &autoresolve_id).await {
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
    description = "Replaces the name, goal and connections. A changed goal or connection list makes a new version; each alert keeps running the version it is on, except the alerts of `also_move_alert_ids`, which move to the new one in the same save. A changed name alone makes no version.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("autoresolve_id" = String, Path, description = "Saved AutoResolve id"),
    ),
    request_body(content = openobserve_core::autoresolve::saved::SavedInput, description = "The AutoResolve; `triggers` and `from_run_id` are ignored", content_type = "application/json"),
    responses(
        (status = 200, description = "Saved; `version_n` is the latest version", content_type = "application/json", body = openobserve_core::autoresolve::saved::SavedView),
        (status = 400, description = "The body is not valid, an alert of `also_move_alert_ids` is not one it starts from, or the connections are not valid: none, more than the summary's `max_connections`, an unknown one, or one named in `connection` (removed, or not an MCP connection)", content_type = "application/json", body = Object),
        (status = 403, description = "The caller may not update an alert of `also_move_alert_ids`, or may not make changes through a connection; `connection` and `approvers` say which and who may", content_type = "application/json", body = Object),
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
    match saved::update(&org_id, &user.user_id, &autoresolve_id, input).await {
        Ok(view) => MetaHttpResponse::json(view),
        Err(e) => saved_error("update saved", e),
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
    description = "Deletes the AutoResolve with its links to alerts and its versions. Its past runs stay.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("autoresolve_id" = String, Path, description = "Saved AutoResolve id"),
    ),
    responses(
        (status = 204, description = "Deleted"),
        (status = 404, description = "Not found, or AutoResolve is not enabled", content_type = "application/json", body = Object),
        (status = 500, description = "Internal error", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "AutoResolve", "operation": "delete"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn delete_saved(Path((org_id, autoresolve_id)): Path<(String, String)>) -> Response {
    if let Some(off) = disabled() {
        return off;
    }
    match saved::delete(&org_id, &autoresolve_id).await {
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
    description = "Adds a link from an alert: kind `alert` runs the AutoResolve each time the alert fires, kind `incident` proposes it in Slack when the alert opens an incident. The caller must be allowed to update the alert and to make changes through every connection, and is recorded as the link's approver. Needs the Slack channel for approvals.",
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
        (status = 422, description = "Slack approval is off on this deployment, or no Slack channel is chosen for approvals", content_type = "application/json", body = Object),
        (status = 500, description = "Internal error", content_type = "application/json", body = Object),
        (status = 503, description = "The Slack settings could not be read", content_type = "application/json", body = Object),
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
    match saved::add_trigger(&org_id, &user.user_id, &autoresolve_id, input).await {
        Ok(view) => MetaHttpResponse::json(view),
        Err(e) => saved_error("add trigger", e),
    }
}

/// AutoResolveUpdateSavedTrigger
#[utoipa::path(
    put,
    path = "/v2/{org_id}/autoresolve/saved/{autoresolve_id}/triggers/{trigger_id}",
    context_path = "/api",
    tag = "AutoResolve",
    operation_id = "AutoResolveUpdateSavedTrigger",
    summary = "Pause, resume or move one alert of a saved AutoResolve",
    description = "Changes one link; the body carries `enabled` or `version_n`, not both. The caller must be allowed to update the link's alert. Pausing needs nothing more. Resuming needs the Slack channel for approvals; a link nobody approved also needs the right to make changes through every connection of its version, and records the caller. Moving it to another version, newer or older, needs the right to make changes through every connection of that version, which must all still exist.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("autoresolve_id" = String, Path, description = "Saved AutoResolve id"),
        ("trigger_id" = String, Path, description = "Link id"),
    ),
    request_body(content = TriggerPatchBody, description = "On or off, or the version to run", content_type = "application/json"),
    responses(
        (status = 200, description = "Changed", content_type = "application/json", body = openobserve_core::autoresolve::saved::SavedView),
        (status = 400, description = "The body is not valid; on resume, the alert is gone or real-time; on resume or a move, a connection of the version was removed", content_type = "application/json", body = Object),
        (status = 403, description = "The caller may not update the alert, or may not make changes through a connection; `connection` and `approvers` say which and who may", content_type = "application/json", body = Object),
        (status = 404, description = "The AutoResolve, the link or the version is not found, or AutoResolve is not enabled", content_type = "application/json", body = Object),
        (status = 409, description = "On resume: the alert opens incidents and already starts another AutoResolve", content_type = "application/json", body = Object),
        (status = 422, description = "On resume: Slack approval is off on this deployment, or no Slack channel is chosen for approvals", content_type = "application/json", body = Object),
        (status = 500, description = "Internal error", content_type = "application/json", body = Object),
        (status = 503, description = "On resume: the Slack settings could not be read", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "AutoResolve", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn update_saved_trigger(
    Path((org_id, autoresolve_id, trigger_id)): Path<(String, String, String)>,
    Headers(user): Headers<UserEmail>,
    body: Bytes,
) -> Response {
    if let Some(off) = disabled() {
        return off;
    }
    let body: TriggerPatchBody = match parse_body(&body) {
        Ok(body) => body,
        Err(bad) => return bad,
    };
    let (org, who, id) = (
        org_id.as_str(),
        user.user_id.as_str(),
        autoresolve_id.as_str(),
    );
    if body.enabled.is_some() == body.version_n.is_some() {
        let one = "Send `enabled` or `version_n`, one of them.";
        return refusal(StatusCode::BAD_REQUEST, one);
    }
    if let Err(refused) = guard_link(org, who, id, &trigger_id).await {
        return refused;
    }
    let changed = match body.version_n {
        Some(n) => saved::set_trigger_version(org, who, id, &trigger_id, n).await,
        None => {
            let on = body.enabled == Some(true);
            saved::set_trigger_enabled(org, who, id, &trigger_id, on).await
        }
    };
    match changed {
        Ok(view) => MetaHttpResponse::json(view),
        Err(e) => saved_error("update trigger", e),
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
    description = "Deletes one link; the AutoResolve and its other links stay. The caller must be allowed to update the link's alert, unless the alert is gone.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("autoresolve_id" = String, Path, description = "Saved AutoResolve id"),
        ("trigger_id" = String, Path, description = "Link id"),
    ),
    responses(
        (status = 200, description = "Removed", content_type = "application/json", body = openobserve_core::autoresolve::saved::SavedView),
        (status = 403, description = "The caller may not update the alert", content_type = "application/json", body = Object),
        (status = 404, description = "The AutoResolve or the link is not found, or AutoResolve is not enabled", content_type = "application/json", body = Object),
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
    if let Err(refused) = guard_link(&org_id, &user.user_id, &autoresolve_id, &trigger_id).await {
        return refused;
    }
    match saved::remove_trigger(&org_id, &autoresolve_id, &trigger_id).await {
        Ok(view) => MetaHttpResponse::json(view),
        Err(e) => saved_error("remove trigger", e),
    }
}

/// AutoResolveListSavedVersions
#[utoipa::path(
    get,
    path = "/v2/{org_id}/autoresolve/saved/{autoresolve_id}/versions",
    context_path = "/api",
    tag = "AutoResolve",
    operation_id = "AutoResolveListSavedVersions",
    summary = "List a saved AutoResolve's versions",
    description = "Every version of the AutoResolve, newest first: who saved it and when, how many alerts run it, and the latest move of an alert onto it.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("autoresolve_id" = String, Path, description = "Saved AutoResolve id"),
    ),
    responses(
        (status = 200, description = "Versions, newest first", content_type = "application/json", body = Vec<openobserve_core::autoresolve::saved::VersionRow>),
        (status = 404, description = "Not found, or AutoResolve is not enabled", content_type = "application/json", body = Object),
        (status = 500, description = "Internal error", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "AutoResolve", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn list_saved_versions(
    Path((org_id, autoresolve_id)): Path<(String, String)>,
) -> Response {
    if let Some(off) = disabled() {
        return off;
    }
    match saved::versions(&org_id, &autoresolve_id).await {
        Ok(versions) => MetaHttpResponse::json(versions),
        Err(e) => saved_error("list versions", e),
    }
}

/// AutoResolveGetSavedVersion
#[utoipa::path(
    get,
    path = "/v2/{org_id}/autoresolve/saved/{autoresolve_id}/versions/{n}",
    context_path = "/api",
    tag = "AutoResolve",
    operation_id = "AutoResolveGetSavedVersion",
    summary = "Get one version of a saved AutoResolve",
    description = "The goal and connections one version runs, to compare with another.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("autoresolve_id" = String, Path, description = "Saved AutoResolve id"),
        ("n" = i32, Path, description = "Version number"),
    ),
    responses(
        (status = 200, description = "The version", content_type = "application/json", body = openobserve_core::autoresolve::saved::VersionDetail),
        (status = 404, description = "The version is not found, or AutoResolve is not enabled", content_type = "application/json", body = Object),
        (status = 500, description = "Internal error", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "AutoResolve", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn get_saved_version(
    Path((org_id, autoresolve_id, n)): Path<(String, String, i32)>,
) -> Response {
    if let Some(off) = disabled() {
        return off;
    }
    match saved::version(&org_id, &autoresolve_id, n).await {
        Ok(version) => MetaHttpResponse::json(version),
        Err(e) => saved_error("get version", e),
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
    description = "Starts a run of the AutoResolve as the caller: the version `trigger_id`'s link is pinned to, else the latest version. Later edits to the AutoResolve do not change the run. With an `incident_id`, the run is the incident's one live run. The run proposes a plan; nothing changes until someone approves an option. A run started from a Slack proposal is approved in Slack.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("autoresolve_id" = String, Path, description = "Saved AutoResolve id"),
    ),
    request_body(content = RunSavedBody, description = "Optional: the incident the run works on, and the link whose version it runs", content_type = "application/json"),
    responses(
        (status = 201, description = "Started", content_type = "application/json", body = StartedRun),
        (status = 403, description = "The caller may not list one of its MCPs; the body names it", content_type = "application/json", body = Object),
        (status = 404, description = "Not found, the incident or the link is not found, or AutoResolve is not enabled", content_type = "application/json", body = Object),
        (status = 409, description = "A run of this AutoResolve, or a run on the incident, is still in progress", content_type = "application/json", body = Object),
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
    let given = |id: Option<String>| {
        id.map(|id| id.trim().to_string())
            .filter(|id| !id.is_empty())
    };
    let (incident_id, trigger_id) = (given(body.incident_id), given(body.trigger_id));
    // Only the validator sets the extension, so a client cannot claim a Slack click.
    let approval = match delegated
        .as_deref()
        .is_some_and(DelegatedCaller::is_slack_action)
    {
        true => ApprovalChannel::Slack,
        false => ApprovalChannel::Screen,
    };
    match saved::run_saved(
        &org_id,
        &user.user_id,
        &autoresolve_id,
        incident_id,
        trigger_id,
        approval,
    )
    .await
    {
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
    match corrections::list(&org_id, &autoresolve_id, &user.user_id).await {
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
    let alert_id = alert_id.trim();
    let Ok(id) = Ksuid::from_str(alert_id) else {
        return Ok(());
    };
    let (folder, alert) = match alert::get_by_id(get_orm_client_rw().await, org_id, id).await {
        Ok(found) => found,
        Err(AlertError::AlertNotFound) => return Ok(()),
        Err(e) => return Err(failed("read alert", e)),
    };
    let folder = Some(folder.folder_id.as_str());
    let allowed = check_permissions(
        alert_id, org_id, user_id, "alerts", "PUT", folder, false, true, false,
    );
    if !allowed.await {
        return Err(refusal(
            StatusCode::FORBIDDEN,
            "You cannot update this alert.",
        ));
    }
    let siem = security::marks_siem(alert.context_attributes.as_ref());
    security::guard_siem(org_id, user_id, "POST", siem).await
}

/// A 403 names the connection and who may approve on it, so the person knows whom to ask.
fn saved_error(context: &str, e: SavedError) -> Response {
    let message = e.to_string();
    match e {
        SavedError::Db(e) => failed(context, e),
        SavedError::Run(e) => autoresolve_error(context, e),
        SavedError::NoPermission {
            connection,
            approvers,
        } => {
            let body = json!({
                "code": 403,
                "message": message,
                "connection": connection,
                "approvers": approvers,
            });
            (StatusCode::FORBIDDEN, Json(body)).into_response()
        }
        SavedError::Connections(e) => connection_refusal(context, e),
        SavedError::NotListable(connection) => {
            let body = json!({ "code": 403, "message": message, "connection": connection });
            (StatusCode::FORBIDDEN, Json(body)).into_response()
        }
        SavedError::Invalid(_) | SavedError::VersionMcpRemoved { .. } => {
            refusal(StatusCode::BAD_REQUEST, message)
        }
        SavedError::CannotUpdateAlert => refusal(StatusCode::FORBIDDEN, message),
        SavedError::NotFound | SavedError::VersionNotFound => MetaHttpResponse::not_found(message),
        SavedError::NameTaken
        | SavedError::Changed
        | SavedError::RunInProgress
        | SavedError::AlreadyLinked
        | SavedError::AlertHasAutoResolve { .. } => refusal(StatusCode::CONFLICT, message),
        SavedError::SlackOff | SavedError::NoSlackChannel => {
            refusal(StatusCode::UNPROCESSABLE_ENTITY, message)
        }
        SavedError::SlackUnreadable => refusal(StatusCode::SERVICE_UNAVAILABLE, message),
    }
}
