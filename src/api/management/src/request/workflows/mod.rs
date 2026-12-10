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

pub mod hook_limits;
pub mod hooks;
pub mod http_trigger;

use std::collections::HashMap;

use axum::{
    Json,
    extract::{Path, Query},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use config::{
    ider,
    meta::{
        destinations::{Destination, Module},
        folder::DEFAULT_FOLDER,
        pipeline::components::{Edge, Node, NodeData},
        search::{Query as SearchQuery, Request as SearchRequest},
        self_reporting::{error::NodeErrors, usage::TRIGGERS_STREAM},
        stream::StreamType,
    },
    utils::{sql::quote_like_pattern, time::now_micros},
};
use db::workflows::{AssociationDeleteEvent, WorkflowTriggerType};
use infra::table::{
    entity::workflow_http_trigger_requests as ledger_rows,
    workflow_http_trigger_requests as ledger, workflow_http_triggers,
    workflows::{Workflow, WorkflowAssociation, WorkflowRunErrors, WorkflowTriggerEntity},
};
use openobserve_api_common::extractors::Headers;
#[cfg(feature = "enterprise")]
use openobserve_core::auth::try_check_permissions;
use openobserve_core::{auth::UserEmail, self_reporting::triggers_schema as trigger_stream};
use search_service::{self as SearchService, query_range::get_settings_max_query_range};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use utoipa::ToSchema;

use crate::{
    common::{meta::http::HttpResponse as MetaHttpResponse, utils::http::get_or_create_trace_id},
    request::{OutboundOutcome, OutboundTarget, with_outbound_audit},
    service::workflows::{self, InputMap, TriggerWorkflowError},
};

/// Bounded because a move runs one OpenFGA check per id before authorizing anything.
const MAX_MOVE_WORKFLOWS: usize = 100;

const HISTORY_COLUMNS: [&str; 9] = [
    "_timestamp",
    "org",
    "key",
    "start_time",
    "end_time",
    "status",
    "evaluation_took_in_secs",
    "source_node",
    "error",
];

#[derive(Deserialize)]
pub struct WorkflowTestInput {
    inputs: Vec<serde_json::Value>,
    workflow: Workflow,
    #[serde(default)]
    from_node: Option<String>,
    /// Defaults to true so a client that omits the field cannot page on-call by testing.
    #[serde(default = "default_suppress_destinations")]
    suppress_destinations: bool,
}

#[derive(Serialize, ToSchema)]
pub struct WorkflowTestResult {
    errors: HashMap<String, NodeErrors>,
    inputs: HashMap<String, Vec<Value>>,
    outputs: HashMap<String, Vec<Value>>,
}

#[derive(Serialize)]
pub struct WorkflowErrorList {
    errors: Vec<WorkflowRunErrors>,
}

#[derive(Deserialize)]
pub struct WorkflowRetryDetails {
    run_id: String,
    from_node: Option<String>,
}

#[derive(Serialize, ToSchema)]
pub struct WorkflowTriggerResponse {
    #[serde(flatten)]
    pub base: MetaHttpResponse,
    pub run_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkflowHistoryQuery {
    /// Start time in Unix timestamp microseconds
    pub start_time: Option<i64>,
    /// End time in Unix timestamp microseconds
    pub end_time: Option<i64>,
}

#[derive(Debug, Serialize, Deserialize, ToSchema)]
struct WorkflowHistoryRow {
    _timestamp: i64,
    org: String,
    start_time: i64,
    end_time: i64,
    #[serde(default, deserialize_with = "null_as_default")]
    evaluation_took_in_secs: f64,
    #[serde(default, deserialize_with = "null_as_default")]
    source_node: String,
    key: String,
    #[serde(default)]
    error: Option<String>,
    #[serde(default)]
    event_type: WorkflowTriggerType,
    #[serde(default)]
    source_id: String,
    #[serde(default)]
    run_id: String,
    #[serde(default)]
    status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    http_request: Option<HttpRequestFacts>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, ToSchema)]
struct HttpRequestFacts {
    credential_prefix: String,
    caller_ip: String,
    idempotency_key: Option<String>,
    content_type: Option<String>,
    body_bytes: i64,
    status: String,
    error: Option<String>,
}

#[derive(Serialize, ToSchema)]
pub struct WorkflowErrorResponse {
    errors: Option<WorkflowRunErrors>,
    data: Option<InputMap>,
}

#[derive(Serialize)]
pub struct WorkflowListItem {
    associations: Vec<WorkflowAssociation>,
    #[serde(flatten)]
    workflow: Workflow,
    is_draft: bool,
    /// The owning folder's URL slug. Overrides the flattened workflow's
    /// `folder_id`, which is the primary key — the browser puts this in the URL,
    /// and a primary key there addresses nothing.
    folder_id: Option<String>,
    /// Display name of the owning folder. The row stores the primary key, which
    /// is meaningless to a client, so the name is resolved here.
    #[serde(skip_serializing_if = "Option::is_none")]
    folder_name: Option<String>,
    http_endpoint_enabled: bool,
}

// Doc-only wire shape: flattening Workflow would intersect its non-null `folder_id` with the slug.
#[derive(Serialize, ToSchema)]
#[schema(as = WorkflowListItem)]
#[allow(dead_code)]
struct WorkflowListItemSchema {
    associations: Vec<WorkflowAssociation>,
    id: String,
    org_id: String,
    created_at: i64,
    updated_at: i64,
    created_by: String,
    enabled: bool,
    name: String,
    description: String,
    nodes: Vec<Node>,
    edges: Vec<Edge>,
    is_draft: bool,
    /// Owning folder's URL slug; null when the folder no longer resolves.
    folder_id: Option<String>,
    /// Display name of the owning folder.
    #[serde(skip_serializing_if = "Option::is_none")]
    folder_name: Option<String>,
}

/// Resolves a folder primary key to its `(slug, display name)`, memoized so a
/// cross-folder listing hits the folders table once per folder, not once per row.
async fn resolve_folder(
    cache: &mut HashMap<String, Option<(String, String)>>,
    folder_pk: &str,
) -> Option<(String, String)> {
    if let Some(hit) = cache.get(folder_pk) {
        return hit.clone();
    }
    let resolved = infra::table::folders::get_name_and_display_name_by_pk(folder_pk)
        .await
        .ok()
        .flatten();
    cache.insert(folder_pk.to_string(), resolved.clone());
    resolved
}

#[derive(Deserialize)]
pub struct WorkflowCreatePayload {
    trigger_type: WorkflowTriggerType,
    workflow: Workflow,
}

#[derive(Debug, PartialEq, Eq)]
enum WorkflowDeleteOutcome {
    DeletePublished,
    DraftOnly,
    NotFound,
}

fn default_suppress_destinations() -> bool {
    true
}

/// An unqualified delete must not report success for an id it never removed, so a draft-only
/// id is named as such rather than silently matching zero published rows.
fn workflow_delete_outcome(published_exists: bool, draft_exists: bool) -> WorkflowDeleteOutcome {
    match (published_exists, draft_exists) {
        (true, _) => WorkflowDeleteOutcome::DeletePublished,
        (false, true) => WorkflowDeleteOutcome::DraftOnly,
        (false, false) => WorkflowDeleteOutcome::NotFound,
    }
}

fn lookup_error(e: anyhow::Error) -> Response {
    if e.downcast_ref::<db::workflows::NotFound>().is_some() {
        MetaHttpResponse::not_found(e)
    } else {
        MetaHttpResponse::internal_error(e)
    }
}

/// CreateWorkflow

#[utoipa::path(
    post,
    path = "/{org_id}/workflows",
    context_path = "/api",
    tag = "Workflows",
    operation_id = "createWorkflow",
    summary = "Create new workflow",
    description = "",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization id"),
        ("folder" = Option<String>, Query, description = "Destination folder id, defaults to the org's default folder. Applies to drafts too."),
        ("draft" = Option<bool>, Query, description = "Save to the drafts table, skipping graph validation"),
    ),
    request_body(content = inline(Object), description = "Workflow data", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = MetaHttpResponse),
        (status = 400, description = "Failure", content_type = "application/json", body = ()),
        (status = 403, description = "No write access to the destination folder", content_type = "application/json", body = ()),
        (status = 500, description = "Internal Server Error", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Workflows", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false, "description": "Create a workflow or draft. Set the top-level folder argument to the destination workflow folder ID."}))
    )
)]
pub async fn save_workflow(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    Query(query): Query<HashMap<String, String>>,
    Json(payload): Json<WorkflowCreatePayload>,
) -> Response {
    let mut workflow = payload.workflow;
    workflow.name = workflow.name.trim().to_lowercase();
    workflow.org_id = org_id.clone();
    workflow.id = ider::generate();
    workflow.created_by = user_email.user_id.clone();

    let id = workflow.id.to_string();
    let name = workflow.name.clone();

    let is_draft = match query.get("draft") {
        Some(v) => v.as_str(),
        None => "false",
    };

    let is_draft: bool = is_draft.parse().unwrap_or(true);

    // The query parameter is authoritative so one request cannot name two
    // different destinations. Normalized so the slug authorized below is the one
    // the save resolves to.
    let folder = workflows::normalize_folder_slug(query.get("folder").map(|s| s.as_str()));

    // Drafts are folder-scoped too, so the same check gates both branches.
    if let Err(res) = openobserve_core::authz::unavailable::require_permission(
        openobserve_core::auth::try_check_folder_write_permissions(
            &org_id,
            &user_email.user_id,
            "workflow_folder",
            folder,
        )
        .await,
        "Unauthorized Access",
    ) {
        return res;
    }

    if !is_draft {
        match workflows::save_workflow(workflow, Some(folder)).await {
            Ok(()) => {
                if payload.trigger_type == WorkflowTriggerType::IncidentEvent
                    && let Err(e) = db::workflows::associate_workflow(
                        &org_id,
                        &id,
                        "system",
                        WorkflowTriggerEntity::Incident.to_string(),
                        WorkflowTriggerType::IncidentEvent.to_string(),
                    )
                    .await
                {
                    log::error!(
                        "error in associating workflow to incident after successful creation of workflow : {org_id}/{id} : {e}"
                    );
                    MetaHttpResponse::internal_error(format!(
                        "workflow created successfully , but failed to save the association : {e}"
                    ))
                } else {
                    MetaHttpResponse::json(
                        MetaHttpResponse::message(StatusCode::OK, "Workflow created successfully")
                            .with_id(id)
                            .with_name(name),
                    )
                }
            }
            Err(e) => MetaHttpResponse::bad_request(e),
        }
    } else {
        match workflows::save_draft(workflow, Some(folder)).await {
            Ok(()) => MetaHttpResponse::json(
                MetaHttpResponse::message(StatusCode::OK, "draft saved successfully")
                    .with_id(id)
                    .with_name(name),
            ),
            Err(e) => MetaHttpResponse::bad_request(e),
        }
    }
}

/// ListWorkflows

#[utoipa::path(
    get,
    path = "/{org_id}/workflows",
    context_path = "/api",
    tag = "Workflows",
    operation_id = "listWorkflows",
    summary = "List organization workflows",
    description = "",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization id"),
        ("folder" = Option<String>, Query, description = "Folder ID to list within. The default folder is used when absent."),
        ("all_folders" = Option<bool>, Query, description = "List across every folder the caller may see. Overrides `folder`."),
        ("search_substring" = Option<String>, Query, description = "Case-insensitive substring the workflow name or description must contain."),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Vec<WorkflowListItemSchema>),
        (status = 403, description = "The caller's workflow listing was refused", content_type = "application/json", body = ()),
        (status = 404, description = "The folder does not exist", content_type = "application/json", body = ()),
        (status = 500, description = "Internal Server Error", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Workflows", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true}))
    )
)]
pub async fn list_workflows(
    Path(org_id): Path<String>,
    Headers(_user_email): Headers<UserEmail>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    // Get List of allowed objects
    use o2_openfga::meta::mapping::OFGA_MODELS;

    let permitted = match openobserve_api_common::auth::validator::list_objects_for_user(
        &org_id,
        &_user_email.user_id,
        "GET",
        OFGA_MODELS
            .get("workflows")
            .map_or("workflows", |model| model.key),
    )
    .await
    {
        Ok(list) => list,
        Err(e) => {
            return openobserve_core::authz::unavailable::list_error_response(&e);
        }
    };
    // Get List of allowed objects ends

    // `all_folders=true` lists across every folder. A `folder=all` sentinel
    // would instead be authorized against a folder that does not exist; rows
    // still pass the per-item permission filter below either way.
    let across_folders = query
        .get("all_folders")
        .is_some_and(|v| v.eq_ignore_ascii_case("true"));
    let folder = if across_folders {
        None
    } else {
        Some(
            query
                .get("folder")
                .map(|s| s.as_str())
                .unwrap_or(DEFAULT_FOLDER),
        )
    };

    // Matched in the database rather than in the browser, so a cross-folder
    // search does not depend on every workflow having been fetched first.
    let search_substring = query.get("search_substring").map(|s| s.as_str());

    let workflows =
        match workflows::list_workflows(&org_id, permitted.clone(), folder, search_substring).await
        {
            Ok(workflows) => workflows,
            Err(e) => return lookup_error(e),
        };

    let mut ret = Vec::with_capacity(workflows.len());
    // Resolved once per distinct folder rather than per row.
    let mut folders: HashMap<String, Option<(String, String)>> = HashMap::new();
    let endpoints = http_endpoint_workflows(&org_id).await;

    for w in workflows {
        let associations = match workflows::get_workflow_associations(&org_id, &w.id).await {
            Ok(v) => v,
            Err(e) => {
                log::error!(
                    "error getting workflow associations for {org_id}/{} : {e}",
                    w.id
                );
                continue;
            }
        };

        let folder = resolve_folder(&mut folders, &w.folder_id).await;

        let http_endpoint_enabled = endpoints.contains(&w.id);
        ret.push(WorkflowListItem {
            workflow: w,
            associations,
            is_draft: false,
            folder_id: folder.as_ref().map(|(slug, _)| slug.clone()),
            folder_name: folder.map(|(_, display)| display),
            http_endpoint_enabled,
        });
    }

    let drafts = match workflows::list_drafts(&org_id, permitted, folder).await {
        Ok(workflows) => workflows,
        Err(e) => return lookup_error(e),
    };

    // The draft rows come straight from the table rather than through the same
    // LIKE as the published ones, so the term is applied here: the browser stops
    // filtering locally once the search is server-side.
    let needle = search_substring
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_lowercase);
    for draft in drafts {
        if let Some(needle) = needle.as_deref()
            && !draft.name.to_lowercase().contains(needle)
            && !draft.description.to_lowercase().contains(needle)
        {
            continue;
        }
        let folder = resolve_folder(&mut folders, &draft.folder_id).await;
        let http_endpoint_enabled = endpoints.contains(&draft.id);
        ret.push(WorkflowListItem {
            workflow: draft,
            associations: vec![],
            is_draft: true,
            folder_id: folder.as_ref().map(|(slug, _)| slug.clone()),
            folder_name: folder.map(|(_, display)| display),
            http_endpoint_enabled,
        });
    }

    MetaHttpResponse::json(ret)
}

/// MoveWorkflows

#[derive(Debug, Deserialize, ToSchema)]
pub struct MoveWorkflowsRequestBody {
    /// IDs of the workflows to move.
    pub workflow_ids: Vec<String>,
    /// Destination folder id.
    pub dst_folder_id: String,
}

#[utoipa::path(
    patch,
    path = "/v2/{org_id}/workflows/move",
    context_path = "/api",
    tag = "Workflows",
    operation_id = "MoveWorkflows",
    summary = "Move workflows to a different folder",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization id"),
    ),
    request_body(content = MoveWorkflowsRequestBody, description = "IDs and destination folder", content_type = "application/json"),
    responses(
        (status = 200, description = "Moved"),
        (status = 400, description = "No workflow ids, too many ids, or an empty destination folder", content_type = "application/json", body = ()),
        (status = 403, description = "Forbidden"),
        (status = 404, description = "A workflow or the destination folder does not exist", content_type = "application/json", body = ()),
        (status = 500, description = "Error", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Workflows", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false}))
    )
)]
pub async fn move_workflows(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    Json(body): Json<MoveWorkflowsRequestBody>,
) -> Response {
    if body.workflow_ids.is_empty() {
        return MetaHttpResponse::bad_request("workflow_ids cannot be empty");
    }
    if body.workflow_ids.len() > MAX_MOVE_WORKFLOWS {
        return MetaHttpResponse::bad_request(format!(
            "workflow_ids cannot exceed {MAX_MOVE_WORKFLOWS} entries"
        ));
    }
    if body.dst_folder_id.trim().is_empty() {
        return MetaHttpResponse::bad_request("dst_folder_id cannot be empty");
    }

    // This route is bypass:true in the permission table, so the writes are
    // authorized here: PUT on every workflow being moved, plus write access to
    // the destination folder. Without both, a list+delete role could relocate
    // workflows between folders it cannot write.
    // Gated because the OSS `check_permissions` stub denies unconditionally, which
    // would 403 every caller instead of skipping RBAC.
    #[cfg(feature = "enterprise")]
    {
        let checks = body.workflow_ids.iter().map(|id| {
            try_check_permissions(
                id,
                &org_id,
                &user_email.user_id,
                "workflows",
                "PUT",
                None,
                false,
                true,
                false,
            )
        });
        let answer = futures::future::join_all(checks)
            .await
            .into_iter()
            .try_fold(true, |all, answer| answer.map(|allowed| all && allowed));
        if let Err(res) =
            openobserve_core::authz::unavailable::require_permission(answer, "Forbidden")
        {
            return res;
        }
    }

    if let Err(res) = openobserve_core::authz::unavailable::require_permission(
        openobserve_core::auth::try_check_folder_write_permissions(
            &org_id,
            &user_email.user_id,
            "workflow_folder",
            &body.dst_folder_id,
        )
        .await,
        "Forbidden",
    ) {
        return res;
    }

    match workflows::move_workflows(&org_id, &body.workflow_ids, &body.dst_folder_id).await {
        Ok(()) => MetaHttpResponse::ok("workflows moved"),
        Err(e) => {
            log::error!("[workflows] move_workflows: {e}");
            lookup_error(e)
        }
    }
}

#[utoipa::path(
    delete,
    path = "/{org_id}/workflows/{id}",
    context_path = "/api",
    tag = "Workflows",
    operation_id = "deleteWorkflows",
    summary = "Delete workflows",
    description = "",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization id"),
        ("id" = String, Path, description = "Workflow id"),
        ("draft" = Option<bool>, Query, description = "Target the draft instead of the published workflow, defaults to false"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = MetaHttpResponse),
        (status = 400, description = "Workflow is still associated with entities", content_type = "application/json", body = ()),
        (status = 404, description = "No published workflow with that id", content_type = "application/json", body = ()),
        (status = 500, description = "Internal Server Error", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Workflows", "operation": "delete"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false, "requires_confirmation": true}))
    )
)]
pub async fn delete_workflows(
    Path((org_id, id)): Path<(String, String)>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let is_draft = match query.get("draft") {
        Some(v) => v.as_str(),
        None => "false",
    };

    let is_draft: bool = is_draft.parse().unwrap_or(false);

    if !is_draft {
        let published_exists = match workflows::get_workflow_by_id(&org_id, &id).await {
            Ok(v) => v.is_some(),
            Err(e) => {
                log::error!("error getting workflow {org_id}/{id} before delete : {e}");
                return MetaHttpResponse::internal_error(e);
            }
        };
        let draft_exists = match workflows::get_draft_by_id(&org_id, &id).await {
            Ok(v) => v.is_some(),
            Err(e) => {
                log::error!("error getting draft {org_id}/{id} before delete : {e}");
                return MetaHttpResponse::internal_error(e);
            }
        };

        match workflow_delete_outcome(published_exists, draft_exists) {
            WorkflowDeleteOutcome::NotFound => {
                return MetaHttpResponse::not_found(format!(
                    "workflow with id {id} does not exist"
                ));
            }
            WorkflowDeleteOutcome::DraftOnly => {
                return MetaHttpResponse::not_found(format!(
                    "no published workflow with id {id}; it is a draft, delete it with ?draft=true"
                ));
            }
            WorkflowDeleteOutcome::DeletePublished => {}
        }

        let associations = match db::workflows::get_workflow_associations(&org_id, &id).await {
            Ok(v) => v,
            Err(e) => {
                log::error!(
                    "error listing workflow associations before delete for {org_id}/{id} : {e}"
                );
                return MetaHttpResponse::internal_error(e);
            }
        };
        if associations
            .iter()
            .any(|a| a.trigger_type != WorkflowTriggerType::IncidentEvent.to_string())
        {
            return MetaHttpResponse::bad_request(
                "workflow is still associated with entities, must remove the connection first",
            );
        }
        match workflows::delete_workflow(&org_id, &id).await {
            Ok(_) => MetaHttpResponse::ok("deleted successfully"),
            Err(e) => {
                log::error!("error deleting workflow {org_id}/{id} : {e}");
                MetaHttpResponse::internal_error(e)
            }
        }
    } else {
        let draft_exists = match workflows::get_draft_by_id(&org_id, &id).await {
            Ok(v) => v.is_some(),
            Err(e) => {
                log::error!("error getting draft {org_id}/{id} before delete : {e}");
                return MetaHttpResponse::internal_error(e);
            }
        };
        if !draft_exists {
            return MetaHttpResponse::bad_request("draft workflow with given id not found");
        }
        match workflows::delete_draft(&org_id, &id).await {
            Ok(_) => MetaHttpResponse::ok("deleted successfully"),
            Err(e) => {
                log::error!("error deleting workflow {org_id}/{id} : {e}");
                MetaHttpResponse::internal_error(e)
            }
        }
    }
}

/// UpdateWorkflows

#[utoipa::path(
    put,
    path = "/{org_id}/workflows/{id}",
    context_path = "/api",
    tag = "Workflows",
    operation_id = "updateWorkflows",
    summary = "Update workflows",
    description = "",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization id"),
        ("id" = String, Path, description = "Workflow id"),
        ("draft" = Option<bool>, Query, description = "Target the draft instead of the published workflow, defaults to false"),
    ),
    request_body(content = inline(Object), description = "Workflow data", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = MetaHttpResponse),
        (status = 400, description = "Id mismatch, no such workflow or draft, or an invalid workflow", content_type = "application/json", body = ()),
        (status = 500, description = "Internal Server Error", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Workflows", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false}))
    )
)]
pub async fn update_workflows(
    Path((org_id, id)): Path<(String, String)>,
    Query(query): Query<HashMap<String, String>>,
    Json(payload): Json<WorkflowCreatePayload>,
) -> Response {
    let mut workflow = payload.workflow;
    workflow.name = workflow.name.trim().to_lowercase();
    workflow.org_id = org_id.clone();

    if workflow.id != id {
        return MetaHttpResponse::bad_request("id mismatch in payload and path");
    }

    let is_draft = match query.get("draft") {
        Some(v) => v.as_str(),
        None => "false",
    };

    let is_draft: bool = is_draft.parse().unwrap_or(false);

    let id = workflow.id.to_string();
    let name = workflow.name.clone();

    if !is_draft {
        match workflows::get_workflow_by_id(&org_id, &id).await {
            Err(e) => {
                log::error!("error getting workflow {org_id}/{id} : {e}");
                return MetaHttpResponse::internal_error(e);
            }
            Ok(None) => {
                return MetaHttpResponse::bad_request("workflow with given id does not exist");
            }
            _ => {}
        };
        let existing_associations = match workflows::get_workflow_associations(&org_id, &id).await {
            Ok(v) => v,
            Err(e) => {
                log::error!("error getting workflow associations for {org_id}/{id} : {e}");
                return MetaHttpResponse::internal_error(e);
            }
        };

        let incident_association_exists = existing_associations
            .iter()
            .any(|v| v.trigger_type == WorkflowTriggerType::IncidentEvent.to_string());

        if drops_incident_association(incident_association_exists, &payload.trigger_type)
            && let Err(e) = db::workflows::delete_workflow_association(
                AssociationDeleteEvent::TriggerWorkflow {
                    org_id: org_id.clone(),
                    trigger: WorkflowTriggerType::IncidentEvent.to_string(),
                    workflow_id: id.clone(),
                },
            )
            .await
        {
            log::error!(
                "error deleting incident trigger for workflow {org_id}/{id} after update : {e}"
            );
            return MetaHttpResponse::internal_error(e);
        };

        if let Err(e) = workflows::update_workflow(workflow).await {
            log::error!("error updating workflow {org_id}/{id} : {e}");
            return MetaHttpResponse::bad_request(e);
        };

        // there is no existing incident association, but the new trigger type is incident,
        // so we add an incident association. No reason to remove existing ones as workflows
        // themselves as trigger type agnostic
        if !incident_association_exists
            && payload.trigger_type == WorkflowTriggerType::IncidentEvent
            && let Err(e) = db::workflows::associate_workflow(
                &org_id,
                &id,
                "system",
                WorkflowTriggerEntity::Incident.to_string(),
                WorkflowTriggerType::IncidentEvent.to_string(),
            )
            .await
        {
            log::error!(
                "error in associating workflow to incident after successful updating of workflow : {org_id}/{id} : {e}"
            );
            return MetaHttpResponse::internal_error(format!(
                "workflow updated successfully , but failed to save the association : {e}"
            ));
        }
        MetaHttpResponse::json(
            MetaHttpResponse::message(StatusCode::OK, "Workflow updated successfully")
                .with_id(id)
                .with_name(name),
        )
    } else {
        match workflows::get_draft_by_id(&org_id, &id).await {
            Err(e) => {
                log::error!("error getting draft {org_id}/{id} : {e}");
                return MetaHttpResponse::internal_error(e);
            }
            Ok(None) => {
                return MetaHttpResponse::bad_request("draft with given id does not exist");
            }
            _ => {}
        };

        match workflows::update_draft(workflow).await {
            Ok(()) => MetaHttpResponse::json(
                MetaHttpResponse::message(StatusCode::OK, "Draft updated successfully")
                    .with_id(id)
                    .with_name(name),
            ),
            Err(e) => MetaHttpResponse::bad_request(e),
        }
    }
}

/// TestWorkflow

#[utoipa::path(
    post,
    path = "/{org_id}/workflows/test",
    context_path = "/api",
    tag = "Workflows",
    operation_id = "testWorkflow",
    summary = "Test a workflow with given input",
    description = "",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization id"),
        ("draft" = Option<bool>, Query, description = "Test as a draft, defaults to false"),
    ),
    request_body(content = inline(Object), description = "Workflow inputs", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = WorkflowTestResult),
        (status = 400, description = "Failure", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Workflows", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false}))
    )
)]
pub async fn test_workflow(
    Headers(user_email): Headers<UserEmail>,
    Path(org_id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
    Json(inputs): Json<WorkflowTestInput>,
) -> Response {
    let mut workflow = inputs.workflow;
    workflow.org_id = org_id.clone();
    // the run executes under a synthetic id; core keys history on this id only if it verifies
    let workflow_id = workflow.id.clone();
    workflow.id = format!("test-{}", config::ider::ksuid());

    let is_draft = match query.get("draft") {
        Some(v) => v.as_str(),
        None => "false",
    };

    let is_draft: bool = is_draft.parse().unwrap_or(false);
    let nodes = (!inputs.suppress_destinations).then(|| workflow.nodes.clone());

    let result = workflows::test_workflow(
        &org_id,
        &workflow_id,
        workflow,
        inputs.inputs,
        inputs.from_node,
        workflows::TestWorkflowOptions {
            is_draft,
            suppress_destinations: inputs.suppress_destinations,
        },
        &user_email.user_id,
    )
    .await;
    match result {
        Ok(v) => {
            let reached = nodes.map_or_else(Vec::new, |nodes| {
                reached_destinations(&nodes, &v.errors, &v.outputs)
            });
            let targets = destination_targets(&org_id, reached).await;
            let res = MetaHttpResponse::json(WorkflowTestResult {
                errors: v.errors,
                inputs: v.inputs,
                outputs: v.outputs,
            });
            with_outbound_audit(res, &targets)
        }
        Err(e) => MetaHttpResponse::bad_request(e),
    }
}

/// TriggerWorkflow

#[utoipa::path(
    post,
    path = "/{org_id}/workflows/{id}/trigger",
    context_path = "/api",
    tag = "Workflows",
    operation_id = "triggerWorkflow",
    summary = "Trigger an existing workflow with given input",
    description = "",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization id"),
        ("id" = String, Path, description = "Workflow id"),
    ),
    request_body(content = Vec<serde_json::Value>, description = "Workflow inputs, one JSON value per input event", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = WorkflowTriggerResponse),
        (status = 400, description = "Failure", content_type = "application/json", body = ()),
        (status = 409, description = "The workflow is disabled", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Workflows", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false}))
    )
)]
pub async fn trigger_workflow(
    Headers(user_email): Headers<UserEmail>,
    Path((org_id, workflow_id)): Path<(String, String)>,
    Json(inputs): Json<Vec<serde_json::Value>>,
) -> Response {
    match workflows::trigger_workflow(&org_id, &workflow_id, inputs, &user_email.user_id).await {
        Ok(run) => {
            let mut base =
                MetaHttpResponse::message(StatusCode::OK, "Workflow triggered successfully");
            base.with_trace_id(run.trace_id);
            MetaHttpResponse::json(WorkflowTriggerResponse {
                base,
                run_id: run.run_id,
            })
        }
        Err(TriggerWorkflowError::Disabled) => {
            let mut body = MetaHttpResponse::error(
                StatusCode::CONFLICT,
                "workflow is disabled, enable it before triggering a run",
            );
            body.error_detail = Some("workflow_disabled".to_string());
            body.into_response()
        }
        Err(TriggerWorkflowError::NotFound) => {
            MetaHttpResponse::bad_request(format!("workflow with id {workflow_id} not found"))
        }
        Err(TriggerWorkflowError::Other(e)) => MetaHttpResponse::bad_request(e),
    }
}

/// ListWorkflowErrors

#[utoipa::path(
    get,
    path = "/{org_id}/workflows/{id}/errors/{run_id}",
    context_path = "/api",
    tag = "Workflows",
    operation_id = "listWorkflowErrors",
    summary = "List Errored workflow with errors and inputs",
    description = "",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization id"),
        ("id" = String, Path, description = "Workflow id"),
        ("run_id" = String, Path, description = "Workflow run id"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = WorkflowErrorResponse),
        (status = 400, description = "Failure", content_type = "application/json", body = ()),
        (status = 500, description = "Internal Server Error", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Workflows", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true}))
    )
)]
pub async fn get_workflow_errors(
    Path((org_id, workflow_id, run_id)): Path<(String, String, String)>,
) -> Response {
    let errors = match workflows::get_workflow_errors(&org_id, &workflow_id, &run_id).await {
        Ok(v) => v,
        Err(e) => return MetaHttpResponse::bad_request(e),
    };

    let errors = match errors {
        Some(v) => v,
        None => {
            return MetaHttpResponse::json(WorkflowErrorResponse {
                errors: None,
                data: None,
            });
        }
    };

    let data = match openobserve_core::workflows::get_error_input_data(&errors).await {
        Ok(v) => v,
        Err(e) => {
            log::error!("error getting input data for {org_id}/{workflow_id}/{run_id}");
            return MetaHttpResponse::internal_error(e);
        }
    };

    let data: InputMap = match serde_json::from_str(&data) {
        Ok(v) => v,
        Err(e) => {
            log::error!("error deserializing input data for {org_id}/{workflow_id}/{run_id}");
            return MetaHttpResponse::internal_error(e);
        }
    };

    MetaHttpResponse::json(WorkflowErrorResponse {
        errors: Some(errors),
        data: Some(data),
    })
}

/// RetryWorkflowRun

#[utoipa::path(
    post,
    path = "/{org_id}/workflows/{id}/retry",
    context_path = "/api",
    tag = "Workflows",
    operation_id = "retryWorkflowRun",
    summary = "Retry a particular failed workflow run",
    description = "",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization id"),
        ("id" = String, Path, description = "Workflow id"),
    ),
    request_body(content = inline(Object), description = "retry details", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = WorkflowTestResult),
        (status = 400, description = "Failure", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Workflows", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false}))
    )
)]
pub async fn retry_workflow(
    Path((org_id, workflow_id)): Path<(String, String)>,
    Json(details): Json<WorkflowRetryDetails>,
) -> Response {
    match workflows::retry_run(&org_id, &workflow_id, &details.run_id, details.from_node).await {
        Ok(v) => MetaHttpResponse::json(WorkflowTestResult {
            errors: v.errors,
            inputs: v.inputs,
            outputs: v.outputs,
        }),
        Err(e) => MetaHttpResponse::bad_request(e),
    }
}

/// EnableDisableWorkflowRun

#[utoipa::path(
    put,
    path = "/{org_id}/workflows/{id}/enable",
    context_path = "/api",
    tag = "Workflows",
    operation_id = "enableDisableWorkflow",
    summary = "Enable or disable a particular workflow",
    description = "",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization id"),
        ("id" = String, Path, description = "Workflow id"),
        ("value" = Option<bool>, Query, description = "true enables and false disables the workflow, defaults to true"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = MetaHttpResponse),
        (status = 400, description = "Failure", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Workflows", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false}))
    )
)]
pub async fn enable_workflow(
    Path((org_id, workflow_id)): Path<(String, String)>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let value = match query.get("value") {
        Some(v) => v.as_str(),
        None => "true",
    };

    let value: bool = value.parse().unwrap_or(true);

    match workflows::enable_disable_workflow(&org_id, &workflow_id, value).await {
        Ok(_) => MetaHttpResponse::ok("updated"),
        Err(e) => MetaHttpResponse::bad_request(e),
    }
}

/// GetWorkflowHistory

#[utoipa::path(
    get,
    path = "/{org_id}/workflows/{id}/history",
    context_path = "/api",
    tag = "Workflows",
    operation_id = "getWorkflowHistory",
    summary = "Get history of workflow executions",
    description = "",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization id"),
        ("id" = String, Path, description = "Workflow id"),
        ("start_time" = Option<i64>, Query, description = "Start time in Unix timestamp microseconds, defaults to 7 days before now"),
        ("end_time" = Option<i64>, Query, description = "End time in Unix timestamp microseconds, defaults to now"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Vec<WorkflowHistoryRow>),
        (status = 400, description = "Failure", content_type = "application/json", body = ()),
        (status = 500, description = "Internal Server Error", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Workflows", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true}))
    )
)]
pub async fn get_workflow_history(
    Path((org_id, workflow_id)): Path<(String, String)>,
    Query(query): Query<WorkflowHistoryQuery>,
    Headers(user_email): Headers<UserEmail>,
    req: axum::http::Request<axum::body::Body>,
) -> Response {
    // Set default time range (last 7 days if not specified)
    let end_time = query.end_time.unwrap_or_else(now_micros);
    let mut start_time = query.start_time.unwrap_or_else(|| {
        (chrono::Utc::now() - chrono::Duration::try_days(7).unwrap()).timestamp_micros()
    });

    // Check the max query range allowed on the triggers stream
    if let Some(settings) =
        infra::schema::get_settings(&org_id, TRIGGERS_STREAM, StreamType::Logs).await
    {
        let max_query_range = get_settings_max_query_range(
            settings.max_query_range,
            &org_id,
            Some(&user_email.user_id),
        )
        .await;
        if let Some(clamped) =
            config::utils::query_range::clamp_start_time(start_time, end_time, max_query_range)
        {
            start_time = clamped;
            log::warn!(
                "Start time for alert History api for org {org_id} updated as per max query range set for triggers stream"
            )
        }
    }

    // Validate time range
    if let Err(msg) = openobserve_api_common::request::validate_time_range(start_time, end_time) {
        return MetaHttpResponse::bad_request(msg);
    }

    let trace_id = get_or_create_trace_id(req.headers(), &tracing::Span::current());
    let cap = usize::try_from(config::get_config().limit.query_default_limit).unwrap_or(1000);
    let hook_runs = match ledger::list_for_workflow(
        infra::db::get_orm_client_rw().await,
        &org_id,
        &workflow_id,
        start_time,
        end_time,
        cap as u64,
    )
    .await
    {
        Ok(rows) => rows,
        Err(e) => {
            log::error!("error reading the HTTP run ledger of {org_id}/{workflow_id} : {e}");
            return MetaHttpResponse::internal_error(e);
        }
    };

    let schema = match trigger_stream::get(&org_id).await {
        Ok(schema) => schema,
        Err(e) => {
            log::error!("Failed to read the workflow history schema: {e}");
            return MetaHttpResponse::internal_error(format!(
                "Failed to read the workflow history schema: {e}"
            ));
        }
    };
    let data_sql = history_sql(&org_id, &workflow_id, start_time, end_time, &schema);

    let data_req = SearchRequest {
        query: SearchQuery {
            sql: data_sql,
            start_time,
            end_time,
            from: 0,
            size: -1,
            ..Default::default()
        },
        use_cache: false,
        ..Default::default()
    };

    // Execute search against organization's own triggers stream
    let search_result = match SearchService::search(
        &trace_id,
        &org_id,
        StreamType::Logs,
        Some(user_email.user_id.clone()),
        &data_req,
    )
    .await
    {
        Ok(result) => result,
        Err(e) => {
            let msg = e.to_string().to_lowercase();
            if msg.contains("not found") || msg.contains("stream not found") {
                return MetaHttpResponse::json(merge_ledger_rows(vec![], hook_runs, cap));
            }
            log::error!("Failed to search alert history: {}", e);
            return MetaHttpResponse::internal_error(format!(
                "Failed to search alert history: {e}"
            ));
        }
    };

    let results = search_result.hits;
    let parsed_results = match results
        .into_iter()
        .map(serde_json::from_value::<WorkflowHistoryRow>)
        .collect::<Result<Vec<_>, _>>()
    {
        Ok(v) => v,
        Err(e) => {
            log::error!("error in getting workflow history for {org_id}/{workflow_id} : {e}");
            return MetaHttpResponse::internal_error(format!(
                "Failed to search alert history: {e}"
            ));
        }
    };

    let ret: Vec<_> = parsed_results
        .into_iter()
        .map(|mut v| {
            if let Some((event_type, source_id, run_id)) = parse_workflow_history_key(&v.key) {
                v.run_id = run_id;
                v.source_id = source_id;
                v.event_type = event_type;
            } else {
                log::warn!(
                    "unexpected key for workflow history of {org_id}/{workflow_id} : {}",
                    v.key
                );
            }
            normalise_history_status(&mut v);
            v
        })
        .collect();

    MetaHttpResponse::json(merge_ledger_rows(ret, hook_runs, cap))
}

/// PromoteDraftWorkflow

#[utoipa::path(
    post,
    path = "/{org_id}/workflows/promote/{id}",
    context_path = "/api",
    tag = "Workflows",
    operation_id = "promoteDraftWorkflow",
    summary = "Promote draft to workflows",
    description = "",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization id"),
        ("id" = String, Path, description = "Workflow id"),
        ("trigger_type" = Option<String>, Query, description = "Trigger type of the promoted workflow; IncidentEvent also associates it with incidents. Defaults to AlertFired"),
        ("folder" = Option<String>, Query, description = "Folder to publish into. The draft's own folder is used when absent."),
    ),
    responses(
        (status = 201, description = "Created", content_type = "application/json", body = MetaHttpResponse),
        (status = 400, description = "No draft with that id, or the graph is still invalid", content_type = "application/json", body = ()),
        (status = 403, description = "No write access to the destination folder", content_type = "application/json", body = ()),
        (status = 500, description = "Internal Server Error", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Workflows", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false}))
    )
)]
pub async fn promote_draft(
    Path((org_id, id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let trigger_type = match query.get("trigger_type") {
        Some(v) => v.as_str(),
        None => "AlertFired",
    };

    let trigger_type: WorkflowTriggerType = trigger_type.into();

    // Publishing is a create into the destination folder, so authorize it like one.
    // A NAMED destination is checked ahead of the lookup, so a denied caller cannot
    // probe which draft ids exist; an absent one means "publish in place" and can
    // only be resolved once the draft is loaded.
    let folder = query
        .get("folder")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty());
    if let Some(folder) = folder
        && let Err(res) = openobserve_core::authz::unavailable::require_permission(
            openobserve_core::auth::try_check_folder_write_permissions(
                &org_id,
                &user_email.user_id,
                "workflow_folder",
                folder,
            )
            .await,
            "Unauthorized Access",
        )
    {
        return res;
    }

    let draft = match workflows::get_draft_by_id(&org_id, &id).await {
        Err(e) => {
            log::error!("error getting draft {org_id}/{id} : {e}");
            return MetaHttpResponse::internal_error(e);
        }
        Ok(None) => {
            return MetaHttpResponse::bad_request("draft with given id does not exist");
        }
        Ok(Some(v)) => v,
    };

    // Checking the default folder instead would 403 every draft that lives
    // anywhere else, whatever grants its own folder carries.
    if folder.is_none() {
        let own = infra::table::folders::get_name_by_pk(&draft.folder_id)
            .await
            .ok()
            .flatten();
        if let Err(res) = openobserve_core::authz::unavailable::require_permission(
            openobserve_core::auth::try_check_folder_write_permissions(
                &org_id,
                &user_email.user_id,
                "workflow_folder",
                workflows::normalize_folder_slug(own.as_deref()),
            )
            .await,
            "Unauthorized Access",
        ) {
            return res;
        }
    }

    if let Err(e) = workflows::promote_draft(&org_id, draft, folder).await {
        return MetaHttpResponse::bad_request(format!(
            "error in promoting draft to workflow : {e}"
        ));
    }

    if trigger_type == WorkflowTriggerType::IncidentEvent
        && let Err(e) = db::workflows::associate_workflow(
            &org_id,
            &id,
            "system",
            WorkflowTriggerEntity::Incident.to_string(),
            WorkflowTriggerType::IncidentEvent.to_string(),
        )
        .await
    {
        log::error!(
            "error in associating promoted workflow to incident after successful promotion of draft : {org_id}/{id} : {e}"
        );
        return MetaHttpResponse::internal_error(format!(
            "draft promoted successfully , but failed to save the association : {e}"
        ));
    };

    MetaHttpResponse::created("converted to workflow successfully")
}

/// Empty when hooks are off, so a stored trigger never advertises an endpoint that 404s.
async fn http_endpoint_workflows(org_id: &str) -> std::collections::HashSet<String> {
    if !openobserve_core::workflows::http_trigger::hooks_enabled() {
        return Default::default();
    }
    workflow_http_triggers::enabled_workflow_ids(infra::db::get_orm_client_rw().await, org_id)
        .await
        .unwrap_or_else(|e| {
            log::error!("error listing the HTTP endpoints of {org_id} : {e}");
            Default::default()
        })
}

/// Any trigger type but `IncidentEvent` drops the association, or incidents keep running it.
fn drops_incident_association(exists: bool, trigger_type: &WorkflowTriggerType) -> bool {
    exists && *trigger_type != WorkflowTriggerType::IncidentEvent
}

/// Stream rows win for timing; the ledger adds runs not yet streamed and the request facts.
fn merge_ledger_rows(
    stream: Vec<WorkflowHistoryRow>,
    ledger: Vec<ledger_rows::Model>,
    cap: usize,
) -> Vec<WorkflowHistoryRow> {
    let mut by_run: HashMap<String, ledger_rows::Model> = ledger
        .into_iter()
        .map(|row| (row.run_id.clone(), row))
        .collect();
    let mut merged: Vec<WorkflowHistoryRow> = stream
        .into_iter()
        .map(|mut row| {
            if let Some(request) = by_run.remove(&row.run_id) {
                row.http_request = Some(http_request_facts(&request));
            }
            row
        })
        .collect();
    merged.extend(by_run.into_values().map(ledger_history_row));
    merged.sort_by(|a, b| {
        b._timestamp
            .cmp(&a._timestamp)
            .then_with(|| b.run_id.cmp(&a.run_id))
    });
    merged.truncate(cap);
    merged
}

fn http_request_facts(row: &ledger_rows::Model) -> HttpRequestFacts {
    HttpRequestFacts {
        credential_prefix: row.credential_prefix.clone(),
        caller_ip: row.caller_ip.clone(),
        idempotency_key: row.idem_key.clone(),
        content_type: row.content_type.clone(),
        body_bytes: row.body_bytes,
        status: row.status.clone(),
        error: row.error.clone(),
    }
}

/// Keyed like the worker's stream row, so the client parses both the same way.
fn ledger_history_row(row: ledger_rows::Model) -> WorkflowHistoryRow {
    let start_time = row.claimed_at.unwrap_or(row.received_at);
    let end_time = row.finished_at.unwrap_or(start_time);
    let source_id = format!("hook:{}", row.trigger_id);
    let mut history = WorkflowHistoryRow {
        _timestamp: row.received_at,
        org: row.org_id.clone(),
        start_time,
        end_time,
        evaluation_took_in_secs: (end_time - start_time).max(0) as f64 / 1_000_000.0,
        source_node: row.claimed_by.clone().unwrap_or_default(),
        key: format!(
            "{}/{}/{source_id}/{}",
            row.workflow_id,
            WorkflowTriggerType::Webhook,
            row.run_id
        ),
        error: row.error.clone(),
        event_type: WorkflowTriggerType::Webhook,
        source_id,
        run_id: row.run_id.clone(),
        status: Some(row.status.clone()),
        http_request: Some(http_request_facts(&row)),
    };
    normalise_history_status(&mut history);
    history
}

fn history_sql(
    org_id: &str,
    workflow_id: &str,
    start_time: i64,
    end_time: i64,
    schema: &arrow_schema::Schema,
) -> String {
    let columns = trigger_stream::present_columns(HISTORY_COLUMNS, schema);
    format!(
        "SELECT {columns} FROM \"{TRIGGERS_STREAM}\" \
         WHERE module = 'workflow' AND org = '{org_id}' \
         AND key like {} \
         AND _timestamp >= {start_time} AND _timestamp <= {end_time}",
        quote_like_pattern("", workflow_id, "/%")
    )
}

/// A search hit carries a column the stream has but this row left empty as JSON `null`.
fn null_as_default<'de, D, T>(deserializer: D) -> Result<T, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Default + Deserialize<'de>,
{
    Ok(Option::<T>::deserialize(deserializer)?.unwrap_or_default())
}

/// Rows written before the stored-status fix say `succeeded` even when the run errored.
fn normalise_history_status(row: &mut WorkflowHistoryRow) {
    let errored = row.error.is_some();
    let status = match row.status.as_deref() {
        Some("queued" | "running" | "expired" | "failed") => return,
        Some("error") => "failed",
        Some("succeeded" | "completed")
            if errored && row.event_type != WorkflowTriggerType::Webhook =>
        {
            "failed"
        }
        Some("succeeded" | "completed") => "succeeded",
        _ if errored => "failed",
        _ => "succeeded",
    };
    row.status = Some(status.to_string());
}

/// Splits the 4-part run-history key. `rsplit_once` on the tail, not a
/// left-to-right split: a source_id may itself contain '/' (a user email or an
/// org/name pair), which would otherwise shift run_id into a source fragment.
fn parse_workflow_history_key(key: &str) -> Option<(WorkflowTriggerType, String, String)> {
    let mut parts = key.splitn(3, '/');
    let workflow_id = parts.next()?;
    let trigger_type = parts.next()?;
    let rest = parts.next()?;
    let (source_id, run_id) = rest.rsplit_once('/')?;
    if workflow_id.is_empty()
        || trigger_type.is_empty()
        || source_id.is_empty()
        || run_id.is_empty()
    {
        return None;
    }
    Some((
        WorkflowTriggerType::from(trigger_type),
        source_id.to_string(),
        run_id.to_string(),
    ))
}

/// The Destination nodes a test run reached, each with its destination id and how it ended.
fn reached_destinations(
    nodes: &[Node],
    errors: &HashMap<String, NodeErrors>,
    outputs: &HashMap<String, Vec<Value>>,
) -> Vec<(String, OutboundOutcome)> {
    let mut reached = Vec::new();
    // A disabled node passes its records through as output without sending them.
    for node in nodes.iter().filter(|node| !node.is_disabled) {
        let NodeData::Destination(destination) = &node.data else {
            continue;
        };
        // The executor reports the status only inside the node's error text.
        let outcome = if errors.contains_key(&node.id) {
            OutboundOutcome::Failed
        } else if outputs.contains_key(&node.id) {
            OutboundOutcome::Succeeded
        } else {
            continue;
        };
        if !destination.destination_id.is_empty() {
            reached.push((destination.destination_id.clone(), outcome));
        }
    }
    reached
}

/// The executor never returns the URLs, so they are looked up again; a deleted one is left out.
async fn destination_targets(
    org_id: &str,
    reached: Vec<(String, OutboundOutcome)>,
) -> Vec<OutboundTarget> {
    let mut targets = Vec::with_capacity(reached.len());
    for (destination_id, outcome) in reached {
        match openobserve_core::alerts::destinations::get(org_id, &destination_id).await {
            Ok(Destination {
                module: Module::Pipeline { endpoint },
                ..
            }) => targets.push(OutboundTarget::new(&endpoint.url, outcome)),
            Ok(_) => {}
            Err(e) => log::warn!("[{org_id}] workflow test destination {destination_id}: {e}"),
        }
    }
    targets
}

#[cfg(test)]
mod tests {
    use arrow_schema::{DataType, Field, Schema};

    use super::*;

    #[test]
    fn missing_folder_or_workflow_is_404_and_other_errors_stay_500() {
        let missing = lookup_error(db::workflows::NotFound("folder not found: x".into()).into());
        assert_eq!(missing.status(), StatusCode::NOT_FOUND);
        let failed = lookup_error(anyhow::anyhow!("db down"));
        assert_eq!(failed.status(), StatusCode::INTERNAL_SERVER_ERROR);
    }

    #[test]
    fn a_workflow_test_audits_only_the_destinations_it_reached() {
        let node = |id: &str, data: Value| -> Node {
            serde_json::from_value(serde_json::json!({
                "id": id, "data": data, "position": {"x": 0, "y": 0}, "io_type": "output",
            }))
            .unwrap()
        };
        let dest = |destination_id: &str| serde_json::json!({"node_type": "destination", "destination_id": destination_id});
        let nodes = [
            node(
                "trigger",
                serde_json::json!({"node_type": "workflow_trigger"}),
            ),
            node("ok", dest("d-ok")),
            node("err", dest("d-err")),
            node("unreached", dest("d-unreached")),
            node("unset", dest("")),
            serde_json::from_value(serde_json::json!({
                "id": "disabled", "data": dest("d-disabled"), "position": {"x": 0, "y": 0},
                "io_type": "output", "is_disabled": true,
            }))
            .unwrap(),
        ];
        let errors = HashMap::from([(
            "err".to_string(),
            NodeErrors::new("err".into(), "destination".into(), None),
        )]);
        let outputs = HashMap::from([
            ("trigger".to_string(), vec![Value::Null]),
            ("ok".to_string(), vec![Value::Null]),
            ("unset".to_string(), vec![Value::Null]),
            ("disabled".to_string(), vec![Value::Null]),
        ]);
        assert_eq!(
            reached_destinations(&nodes, &errors, &outputs),
            [
                ("d-ok".to_string(), OutboundOutcome::Succeeded),
                ("d-err".to_string(), OutboundOutcome::Failed),
            ]
        );
    }

    #[test]
    fn history_key_parses_into_trigger_type_source_id_and_run_id() {
        let (trigger_type, source_id, run_id) =
            parse_workflow_history_key("wf123/AlertFired/alert456/run789").unwrap();
        assert_eq!(trigger_type, WorkflowTriggerType::AlertFired);
        assert_eq!(source_id, "alert456");
        assert_eq!(run_id, "run789");
    }

    #[test]
    fn history_key_survives_a_source_id_containing_slashes() {
        // A manual run's source_id is a user email or an org/name pair, both of which can
        // contain '/', so a left-to-right split shifts run_id into a source_id fragment.
        let (trigger_type, source_id, run_id) =
            parse_workflow_history_key("wf123/AlertFired/myorg/my_alert/run789").unwrap();
        assert_eq!(trigger_type, WorkflowTriggerType::AlertFired);
        assert_eq!(source_id, "myorg/my_alert");
        assert_eq!(run_id, "run789");
    }

    #[test]
    fn history_key_for_a_manual_run_reports_manual_and_the_firing_user() {
        let (trigger_type, source_id, run_id) =
            parse_workflow_history_key("wf123/Manual/user@example.com/run789").unwrap();
        assert_eq!(trigger_type, WorkflowTriggerType::Manual);
        assert_eq!(source_id, "user@example.com");
        assert_eq!(run_id, "run789");
    }

    #[test]
    fn history_key_with_too_few_parts_is_rejected() {
        assert!(parse_workflow_history_key("wf123/AlertFired/alert456").is_none());
        assert!(parse_workflow_history_key("wf123/AlertFired").is_none());
        assert!(parse_workflow_history_key("").is_none());
    }

    #[test]
    fn history_key_round_trips_a_source_id_with_a_slash() {
        let source_id = "myorg/my alert";
        let key = format!("wf123/{}/{source_id}/run789", WorkflowTriggerType::Retry);
        let (trigger_type, parsed_source, run_id) = parse_workflow_history_key(&key).unwrap();
        assert_eq!(trigger_type, WorkflowTriggerType::Retry);
        assert_eq!(parsed_source, source_id);
        assert_eq!(run_id, "run789");
    }

    #[test]
    fn unqualified_delete_of_a_missing_workflow_is_not_reported_as_deleted() {
        assert_eq!(
            workflow_delete_outcome(false, false),
            WorkflowDeleteOutcome::NotFound
        );
    }

    #[test]
    fn unqualified_delete_of_an_id_that_names_only_a_draft_reports_draft_only() {
        assert_eq!(
            workflow_delete_outcome(false, true),
            WorkflowDeleteOutcome::DraftOnly
        );
    }

    #[test]
    fn unqualified_delete_of_a_published_workflow_deletes_it() {
        assert_eq!(
            workflow_delete_outcome(true, false),
            WorkflowDeleteOutcome::DeletePublished
        );
        assert_eq!(
            workflow_delete_outcome(true, true),
            WorkflowDeleteOutcome::DeletePublished
        );
    }

    fn history_row(
        event_type: WorkflowTriggerType,
        status: Option<&str>,
        error: Option<&str>,
    ) -> WorkflowHistoryRow {
        WorkflowHistoryRow {
            _timestamp: 0,
            org: "org1".to_string(),
            start_time: 0,
            end_time: 0,
            evaluation_took_in_secs: 0.0,
            source_node: String::new(),
            key: String::new(),
            error: error.map(str::to_string),
            event_type,
            source_id: String::new(),
            run_id: String::new(),
            status: status.map(str::to_string),
            http_request: None,
        }
    }

    fn stream_row(run_id: &str, at: i64) -> WorkflowHistoryRow {
        let mut row = history_row(WorkflowTriggerType::Webhook, Some("succeeded"), None);
        row._timestamp = at;
        row.start_time = at + 10;
        row.end_time = at + 20;
        row.run_id = run_id.to_string();
        row.key = format!("wf1/Webhook/hook:t1/{run_id}");
        row
    }

    fn ledger_row(run_id: &str, status: &str, at: i64) -> ledger_rows::Model {
        ledger_rows::Model {
            id: 0,
            trigger_id: "t1".to_string(),
            org_id: "org1".to_string(),
            workflow_id: "wf1".to_string(),
            run_id: run_id.to_string(),
            idem_key: Some(format!("key-{run_id}")),
            body_sha256: "ab".repeat(32),
            body_bytes: 42,
            content_type: Some("application/json".to_string()),
            meta: "{}".to_string(),
            status: status.to_string(),
            claimed_by: None,
            claimed_at: None,
            error: None,
            credential_id: "c1".to_string(),
            credential_prefix: "o2wh_abcd…wxyz".to_string(),
            caller_ip: "203.0.113.7".to_string(),
            received_at: at,
            finished_at: None,
        }
    }

    #[test]
    fn ledger_rows_merge_into_history_by_run_id() {
        let merged = merge_ledger_rows(
            vec![stream_row("done", 100)],
            vec![
                ledger_row("done", "succeeded", 90),
                ledger_row("waiting", "queued", 300),
                ledger_row("busy", "running", 200),
            ],
            1000,
        );
        let runs: Vec<(&str, Option<&str>)> = merged
            .iter()
            .map(|r| (r.run_id.as_str(), r.status.as_deref()))
            .collect();
        assert_eq!(
            runs,
            vec![
                ("waiting", Some("queued")),
                ("busy", Some("running")),
                ("done", Some("succeeded")),
            ]
        );
        let facts = merged[2].http_request.as_ref().unwrap();
        assert_eq!(facts.credential_prefix, "o2wh_abcd…wxyz");
        assert_eq!(facts.caller_ip, "203.0.113.7");
        assert_eq!(facts.idempotency_key.as_deref(), Some("key-done"));
        assert_eq!(facts.body_bytes, 42);
        let queued = &merged[0];
        assert_eq!(queued.event_type, WorkflowTriggerType::Webhook);
        assert_eq!(
            parse_workflow_history_key(&queued.key),
            Some((
                WorkflowTriggerType::Webhook,
                "hook:t1".to_string(),
                "waiting".to_string()
            ))
        );
    }

    #[test]
    fn the_stream_row_wins_for_timing() {
        let mut ledger = ledger_row("done", "succeeded", 90);
        ledger.claimed_at = Some(1);
        ledger.finished_at = Some(2);
        let merged = merge_ledger_rows(vec![stream_row("done", 100)], vec![ledger], 1000);
        assert_eq!(merged.len(), 1);
        assert_eq!(
            (
                merged[0]._timestamp,
                merged[0].start_time,
                merged[0].end_time
            ),
            (100, 110, 120)
        );
        assert!(merged[0].http_request.is_some());
    }

    #[test]
    fn merged_history_is_truncated_to_the_cap() {
        let stream = (0..3).map(|i| stream_row(&format!("s{i}"), i)).collect();
        let ledger = (0..3)
            .map(|i| ledger_row(&format!("l{i}"), "queued", 10 + i))
            .collect();
        let merged = merge_ledger_rows(stream, ledger, 4);
        let runs: Vec<&str> = merged.iter().map(|r| r.run_id.as_str()).collect();
        assert_eq!(runs, vec!["l2", "l1", "l0", "s2"]);
    }

    #[test]
    fn ledger_only_rows_keep_their_stored_status() {
        let mut lost = ledger_row("lost", "failed", 5);
        lost.error = Some("worker_lost".to_string());
        let merged = merge_ledger_rows(vec![], vec![lost, ledger_row("late", "expired", 6)], 1000);
        let runs: Vec<(&str, Option<&str>, Option<&str>)> = merged
            .iter()
            .map(|r| (r.run_id.as_str(), r.status.as_deref(), r.error.as_deref()))
            .collect();
        assert_eq!(
            runs,
            vec![
                ("late", Some("expired"), None),
                ("lost", Some("failed"), Some("worker_lost")),
            ]
        );
    }

    #[test]
    fn switching_an_incident_workflow_to_another_trigger_type_drops_the_incident_association() {
        for trigger_type in [
            WorkflowTriggerType::AlertFired,
            WorkflowTriggerType::AlertResolved,
            WorkflowTriggerType::Manual,
            WorkflowTriggerType::Webhook,
        ] {
            assert!(
                drops_incident_association(true, &trigger_type),
                "{trigger_type:?}"
            );
        }
        assert!(!drops_incident_association(
            true,
            &WorkflowTriggerType::IncidentEvent
        ));
        assert!(!drops_incident_association(
            false,
            &WorkflowTriggerType::Webhook
        ));
    }

    #[test]
    fn an_errored_row_stored_as_succeeded_renders_failed() {
        let mut row = history_row(
            WorkflowTriggerType::AlertFired,
            Some("succeeded"),
            Some("some node errored during execution"),
        );
        normalise_history_status(&mut row);
        assert_eq!(row.status.as_deref(), Some("failed"));
    }

    #[test]
    fn stream_error_maps_to_failed() {
        let mut row = history_row(WorkflowTriggerType::Manual, Some("error"), Some("boom"));
        normalise_history_status(&mut row);
        assert_eq!(row.status.as_deref(), Some("failed"));
    }

    #[test]
    fn a_clean_row_stays_succeeded() {
        let mut row = history_row(WorkflowTriggerType::AlertFired, Some("succeeded"), None);
        normalise_history_status(&mut row);
        assert_eq!(row.status.as_deref(), Some("succeeded"));
    }

    #[test]
    fn every_normalised_status_is_in_the_history_vocabulary() {
        let vocabulary = ["queued", "running", "succeeded", "failed", "expired"];
        let stored = [
            None,
            Some("succeeded"),
            Some("completed"),
            Some("error"),
            Some("failed"),
            Some("skipped"),
            Some("queued"),
            Some("running"),
            Some("expired"),
        ];
        for event_type in ["AlertFired", "Webhook"] {
            for status in stored {
                for error in [None, Some("boom")] {
                    let mut row = history_row(WorkflowTriggerType::from(event_type), status, error);
                    normalise_history_status(&mut row);
                    let got = row.status.as_deref().unwrap_or("<none>");
                    assert!(
                        vocabulary.contains(&got),
                        "{status:?} with error {error:?} on {event_type} normalised to {got}"
                    );
                }
            }
        }
    }

    #[test]
    fn the_history_query_selects_the_stored_status() {
        let sql = history_sql("org1", "wf1", 1, 2, &arrow_schema::Schema::empty());
        let select = sql.split(" FROM ").next().unwrap();
        assert!(
            select.split(',').any(|column| column.trim() == "status"),
            "the history SELECT must return status, got {select}"
        );
    }

    #[test]
    fn the_history_query_selects_only_the_optional_columns_the_stream_has() {
        let select = |schema: &Schema| {
            let sql = history_sql("org1", "wf1", 1, 2, schema);
            sql.split(" FROM ").next().unwrap().to_string()
        };
        let bare = select(&Schema::empty());
        for missing in ["evaluation_took_in_secs", "source_node", "error"] {
            assert!(!bare.contains(missing), "{missing} in {bare}");
        }
        let with_error = select(&Schema::new(vec![Field::new(
            "error",
            DataType::Utf8,
            true,
        )]));
        assert!(with_error.ends_with(", error"), "{with_error}");
        assert!(!with_error.contains("source_node"), "{with_error}");
    }

    #[test]
    fn a_history_row_without_the_optional_columns_still_parses() {
        let row: WorkflowHistoryRow = serde_json::from_value(serde_json::json!({
            "_timestamp": 1, "org": "org1", "key": "wf1/run1",
            "start_time": 1, "end_time": 2, "status": "succeeded"
        }))
        .unwrap();
        assert_eq!(row.source_node, "");
        assert!(row.evaluation_took_in_secs.abs() < f64::EPSILON);
    }

    #[test]
    fn a_history_row_with_null_optional_columns_still_parses() {
        let row: WorkflowHistoryRow = serde_json::from_value(serde_json::json!({
            "_timestamp": 1, "org": "org1", "key": "wf1/run1",
            "start_time": 1, "end_time": 2, "status": "succeeded",
            "evaluation_took_in_secs": null, "source_node": null, "error": null
        }))
        .unwrap();
        assert_eq!(row.source_node, "");
        assert!(row.evaluation_took_in_secs.abs() < f64::EPSILON);
        assert_eq!(row.error, None);
    }
}
