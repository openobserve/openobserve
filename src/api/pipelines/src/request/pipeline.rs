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

use ahash::HashMap;
use axum::{
    Json,
    extract::{Path, Query},
    http::StatusCode,
    response::Response,
};
use config::{
    ider,
    meta::{
        audit::{AuditChange, ChangeAction, ObjectType},
        pipeline::Pipeline,
    },
};
use openobserve_api_common::{
    extractors::Headers,
    request::{bulk_change, bulk_change_named},
};
use openobserve_core::auth::UserEmail;
#[cfg(feature = "enterprise")]
use openobserve_core::authz::unavailable::{list_error_response, require_permission};
#[cfg(feature = "enterprise")]
use openobserve_core::background_access::StreamReadCheck;

#[cfg(feature = "enterprise")]
use crate::request::{
    Target, allowed,
    security_owned::{self, Change},
};
use crate::{
    common::meta::http::HttpResponse as MetaHttpResponse,
    models::pipelines::{PipelineBulkEnableRequest, PipelineBulkEnableResponse, PipelineList},
    request::{BulkDeleteRequest, BulkDeleteResponse},
    service::pipeline,
};

/// CreatePipeline

#[utoipa::path(
    post,
    path = "/{org_id}/pipelines",
    context_path = "/api",
    tag = "Pipelines",
    operation_id = "createPipeline",
    summary = "Create new pipeline",
    description = "Creates a new data processing pipeline with specified transformations and routing rules. Pipelines define how incoming data is processed before storage",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    request_body(content = inline(Pipeline), description = "Pipeline data", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = MetaHttpResponse),
        (status = 400, description = "Failure", content_type = "application/json", body = ()),
        (status = 409, description = "The pipeline is running, retry after the run ends", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Pipeline", "operation": "create"})),
        ("x-o2-mcp" = json!({
            "enabled": true,
            "readOnlyHint": false,
            "description": r#"Create a data pipeline for processing and transforming data streams.

PIPELINE STRUCTURE:
- name: Pipeline name (required, lowercase)
- source: { "source_type": "realtime" } for real-time pipelines
- nodes: Array of processing nodes (required)
- edges: Array of connections between nodes (required)

NODE STRUCTURE (each node requires):
- id: Unique identifier (use UUID format)
- io_type: MUST be one of: "input" (source stream), "output" (destination stream), "default" (processing node like function/condition)
- position: { "x": number, "y": number } for visual layout
- data: Node configuration (structure depends on node_type)

NODE DATA TYPES:
1. Stream node (input/output): { "node_type": "stream", "org_id": "default", "stream_name": "your_stream", "stream_type": "logs"|"metrics"|"traces" }
2. Function node: { "node_type": "function", "name": "function_name", "after_flatten": true|false }
3. Condition node (MUST use version 2): { "node_type": "condition", "version": 2, "conditions": <group> }

CONDITION FORMAT (version 2):
The conditions field is a group containing a flat array of items. Each item has a logicalOperator field (AND/OR) — this is the boolean connector BEFORE that item. The first item's logicalOperator is ignored but must be present (use AND). AND has higher precedence than OR. Use nested groups for explicit parentheses.
- Group: { "filterType": "group", "logicalOperator": "AND", "conditions": [...] }
- Condition: { "filterType": "condition", "column": "field", "operator": "<op>", "value": "val", "logicalOperator": "AND"|"OR" }
- Operators: =, !=, >, >=, <, <=, contains, not_contains, is_null, is_not_null, is_empty, is_not_empty (null/empty checks ignore "value"; pass an empty string. is_empty matches null OR empty string)

EXAMPLE - status = "error" AND (level > 5 OR source = "nginx"):
{ "node_type": "condition", "version": 2, "conditions": { "filterType": "group", "logicalOperator": "AND", "conditions": [{ "filterType": "condition", "column": "status", "operator": "=", "value": "error", "logicalOperator": "AND" }, { "filterType": "group", "logicalOperator": "AND", "conditions": [{ "filterType": "condition", "column": "level", "operator": ">", "value": "5", "logicalOperator": "OR" }, { "filterType": "condition", "column": "source", "operator": "=", "value": "nginx", "logicalOperator": "OR" }] }] } }

EDGE STRUCTURE:
- id: Format "e{source_id}-{target_id}"
- source: Source node id
- target: Target node id

EXAMPLE - Simple pipeline with function:
{
  "name": "my_pipeline",
  "source": { "source_type": "realtime" },
  "nodes": [
    { "id": "input-1", "io_type": "input", "position": {"x": 100, "y": 100}, "data": {"node_type": "stream", "org_id": "default", "stream_name": "source_stream", "stream_type": "logs"} },
    { "id": "func-1", "io_type": "default", "position": {"x": 100, "y": 200}, "data": {"node_type": "function", "name": "my_function", "after_flatten": true} },
    { "id": "output-1", "io_type": "output", "position": {"x": 100, "y": 300}, "data": {"node_type": "stream", "org_id": "default", "stream_name": "dest_stream", "stream_type": "logs"} }
  ],
  "edges": [
    { "id": "einput-1-func-1", "source": "input-1", "target": "func-1" },
    { "id": "efunc-1-output-1", "source": "func-1", "target": "output-1" }
  ]
}"#,
            "category": "pipelines"
        }))
    )
)]
pub async fn save_pipeline(
    Path(org_id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    Json(mut pipeline): Json<Pipeline>,
) -> Response {
    pipeline.name = pipeline.name.trim().to_lowercase();
    pipeline.org = org_id;

    let overwrite = query
        .get("overwrite")
        .and_then(|v| v.parse::<bool>().ok())
        .unwrap_or_default();
    if !overwrite {
        pipeline.id = ider::generate();
    }
    let pipeline_id = pipeline.id.to_string();
    let pipeline_name = pipeline.name.clone();
    #[cfg(feature = "enterprise")]
    let stored = if overwrite {
        match stored_pipeline(&pipeline.org, &pipeline_id).await {
            Ok(stored) => stored,
            Err(res) => return res,
        }
    } else {
        None
    };
    // The route checks create only, so overwriting a stored pipeline also needs its edit right.
    #[cfg(feature = "enterprise")]
    if stored.is_some()
        && let Err(res) = require_permission(
            allowed(
                &pipeline.org,
                &user_email.user_id,
                "pipelines",
                Target::One(&pipeline_id),
                "PUT",
            )
            .await,
            "Unauthorized Access",
        )
    {
        return res;
    }
    #[cfg(feature = "enterprise")]
    let owned = security_owned::owned_change(
        stored.as_ref(),
        Some(&pipeline),
        security_owned::created_by_attach(&pipeline.org, stored.as_ref()).await,
    );
    #[cfg(feature = "enterprise")]
    if let Err(res) = security_owned::guard(
        &pipeline.org,
        &user_email.user_id,
        Change::Edit,
        owned.as_ref(),
    )
    .await
    {
        return res;
    }
    #[cfg(feature = "enterprise")]
    let saved = {
        let org_id = pipeline.org.clone();
        let check = StreamReadCheck {
            org_id: &org_id,
            user_id: &user_email.user_id,
        };
        pipeline::save_user_pipeline_checked(pipeline, Some(&check)).await
    };
    #[cfg(not(feature = "enterprise"))]
    let saved = pipeline::save_user_pipeline(pipeline).await;
    match saved {
        Ok(()) => config::meta::audit::AuditChange::created(
            config::meta::audit::ObjectType::Pipeline,
            &pipeline_id,
        )
        .attach(MetaHttpResponse::json(
            MetaHttpResponse::message(StatusCode::OK, "Pipeline created successfully")
                .with_id(pipeline_id)
                .with_name(pipeline_name),
        )),
        Err(e) => e.into(),
    }
}

/// ListPipelines

#[utoipa::path(
    get,
    path = "/{org_id}/pipelines",
    context_path = "/api",
    tag = "Pipelines",
    operation_id = "listPipelines",
    summary = "List organization pipelines",
    description = "Retrieves all data processing pipelines configured for the organization, including their status and associated triggers",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = inline(PipelineList)),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Pipeline", "operation": "list"})),
        ("x-o2-mcp" = json!({
            "enabled": true,
            "readOnlyHint": true,
            "description": "List all pipelines",
            "category": "pipelines",
            "summary_fields": ["pipeline_id", "name", "description", "enabled"]
        }))
    )
)]
pub async fn list_pipelines(
    Path(org_id): Path<String>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    #[cfg(not(feature = "enterprise"))] Headers(_user_email): Headers<UserEmail>,
) -> Response {
    let mut _permitted = None;
    // Get List of allowed objects
    #[cfg(feature = "enterprise")]
    {
        use o2_openfga::meta::mapping::OFGA_MODELS;

        match openobserve_api_common::auth::validator::list_objects_for_user(
            &org_id,
            &user_email.user_id,
            "GET",
            OFGA_MODELS
                .get("pipelines")
                .map_or("pipelines", |model| model.key),
        )
        .await
        {
            Ok(list) => {
                _permitted = list;
            }
            Err(e) => {
                return list_error_response(&e);
            }
        }
        // Get List of allowed objects ends
    }

    let pipelines = match pipeline::list_user_pipelines(&org_id, _permitted).await {
        Ok(pipelines) => pipelines,
        Err(e) => return e.into(),
    };

    let pipeline_triggers = match pipeline::list_pipeline_triggers(&org_id).await {
        Ok(pipelines) => pipelines,
        Err(e) => return e.into(),
    };

    // Fetch pipeline errors from DB
    let pipeline_errors = match db::pipeline_errors::list_by_org(&org_id).await {
        Ok(errors) => errors
            .into_iter()
            .map(|error| {
                (
                    error.pipeline_id.clone(),
                    crate::models::pipelines::PipelineErrorInfo {
                        last_error_timestamp: error.last_error_timestamp,
                        error_summary: error.error_summary,
                        node_errors: error.node_errors,
                    },
                )
            })
            .collect::<std::collections::HashMap<_, _>>(),
        Err(e) => {
            log::error!("[Pipeline] Failed to fetch pipeline errors: {}", e);
            std::collections::HashMap::default() // Continue without errors if DB fetch fails
        }
    };

    MetaHttpResponse::json(PipelineList::from(
        pipelines,
        pipeline_triggers,
        pipeline_errors,
    ))
}

/// GetPipeline

#[utoipa::path(
    get,
    path = "/{org_id}/pipelines/{pipeline_id}",
    context_path = "/api",
    tag = "Pipelines",
    operation_id = "getPipeline",
    summary = "Get pipeline by ID",
    description = "Retrieves the details of a specific data processing pipeline by its ID, including its status, trigger info, and any recent errors",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("pipeline_id" = String, Path, description = "Pipeline ID"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = inline(crate::models::pipelines::Pipeline)),
        (status = 404, description = "NotFound", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Pipeline", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true, "description": "Get pipeline details by ID", "category": "pipelines"}))
    )
)]
pub async fn get_pipeline(Path((org_id, pipeline_id)): Path<(String, String)>) -> Response {
    let meta_pipeline = match pipeline::get_user_pipeline(&org_id, &pipeline_id).await {
        Ok(pipeline) => pipeline,
        Err(e) => return e.into(),
    };

    // Get paused_at from trigger if this is a scheduled pipeline
    let paused_at = if let Some(derived_stream) = meta_pipeline.get_derived_stream() {
        let module_key =
            derived_stream.get_scheduler_module_key(&meta_pipeline.name, &meta_pipeline.id);
        match db::scheduler::get(
            &meta_pipeline.org,
            config::meta::triggers::TriggerModule::DerivedStream,
            &module_key,
        )
        .await
        {
            Ok(trigger) => trigger.end_time,
            Err(_) => None,
        }
    } else {
        None
    };

    // Get last error info
    let last_error = match db::pipeline_errors::get_by_pipeline_id(&pipeline_id).await {
        Ok(Some(error)) => Some(crate::models::pipelines::PipelineErrorInfo {
            last_error_timestamp: error.last_error_timestamp,
            error_summary: error.error_summary,
            node_errors: error.node_errors,
        }),
        _ => None,
    };

    MetaHttpResponse::json(crate::models::pipelines::Pipeline::from(
        meta_pipeline,
        paused_at,
        last_error,
    ))
}

/// GetStreamsWithPipeline

#[utoipa::path(
    get,
    path = "/{org_id}/pipelines/streams",
    context_path = "/api",
    tag = "Pipelines",
    operation_id = "getStreamsWithPipeline",
    summary = "Get streams with pipelines",
    description = "Retrieves a list of streams that have associated data processing pipelines, showing the relationship between streams and their transformation rules",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = inline(PipelineList)),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Pipeline", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true, "description": "List streams using pipelines", "category": "pipelines"}))
    )
)]
pub async fn list_streams_with_pipeline(Path(org_id): Path<String>) -> Response {
    match pipeline::list_streams_with_pipeline(&org_id).await {
        Ok(stream_params) => MetaHttpResponse::json(stream_params),
        Err(e) => e.into(),
    }
}

/// DeletePipeline

#[utoipa::path(
    delete,
    path = "/{org_id}/pipelines/{pipeline_id}",
    context_path = "/api",
    tag = "Pipelines",
    operation_id = "deletePipeline",
    summary = "Delete pipeline",
    description = "Permanently deletes a data processing pipeline. This will stop any ongoing data transformations using this pipeline",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("pipeline_id" = String, Path, description = "Pipeline ID"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = MetaHttpResponse),
        (status = 404, description = "NotFound", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Pipeline", "operation": "delete"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false, "description": "Delete a pipeline", "category": "pipelines", "requires_confirmation": true}))
    )
)]
pub async fn delete_pipeline(
    Path((org_id, pipeline_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    let owned = match stored_pipeline(&org_id, &pipeline_id).await {
        Ok(stored) => security_owned::stored_owned(&org_id, stored.as_ref(), Change::Delete).await,
        Err(res) => return res,
    };
    #[cfg(feature = "enterprise")]
    if let Err(res) =
        security_owned::guard(&org_id, &user_email.user_id, Change::Delete, owned.as_ref()).await
    {
        return res;
    }
    match pipeline::delete_user_pipeline(&org_id, &pipeline_id).await {
        Ok(_) => MetaHttpResponse::json(MetaHttpResponse::message(
            StatusCode::OK,
            "Pipeline deleted successfully",
        )),
        Err(e) => e.into(),
    }
}

/// DeletePipelineBulk

#[utoipa::path(
    delete,
    path = "/{org_id}/pipelines/bulk",
    context_path = "/api",
    tag = "Pipelines",
    operation_id = "deletePipelineBulk",
    summary = "Delete multiple pipelines",
    description = "Permanently deletes multiple data processing pipelines. This will stop any ongoing data transformations using these pipelines",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    request_body(content = BulkDeleteRequest, description = "Pipeline data", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = BulkDeleteResponse),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Pipeline", "operation": "delete"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn delete_pipeline_bulk(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    Json(req): Json<BulkDeleteRequest>,
) -> Response {
    let _user_id = user_email.user_id;

    #[cfg(feature = "enterprise")]
    for id in &req.ids {
        let answer = allowed(&org_id, &_user_id, "pipelines", Target::One(id), "DELETE").await;
        if let Err(res) = require_permission(answer, "Unauthorized Access") {
            return res;
        }
    }
    #[cfg(feature = "enterprise")]
    let refused = match security_refused(&org_id, &_user_id, &req.ids, Change::Delete).await {
        Ok(refused) => refused,
        Err(res) => return res,
    };

    let mut successful = Vec::with_capacity(req.ids.len());
    let mut unsuccessful = Vec::with_capacity(req.ids.len());
    let mut names = Vec::with_capacity(req.ids.len());
    let mut err = None;

    for id in req.ids {
        #[cfg(feature = "enterprise")]
        if let Some(message) = refused.get(&id).cloned() {
            err = Some(message);
            unsuccessful.push(id);
            continue;
        }
        match pipeline::delete_user_pipeline(&org_id, &id).await {
            Ok(name) => {
                successful.push(id);
                names.push(Some(name));
            }
            Err(e) => {
                log::error!("error deleting pipeline {org_id}/{id} : {e}");
                unsuccessful.push(id);
                err = Some(e.to_string());
            }
        }
    }

    let deleted = successful
        .iter()
        .zip(names)
        .map(|(id, name)| (ObjectType::Pipeline, id, name));
    bulk_change_named(&org_id, ChangeAction::Delete, deleted).attach(MetaHttpResponse::json(
        BulkDeleteResponse {
            successful,
            unsuccessful,
            err,
        },
    ))
}

/// UpdatePipeline

#[utoipa::path(
    put,
    path = "/{org_id}/pipelines",
    context_path = "/api",
    tag = "Pipelines",
    operation_id = "updatePipeline",
    summary = "Update pipeline",
    description = "Updates an existing data processing pipeline with new transformation rules, routing configurations, or other settings",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    request_body(content = inline(Pipeline), description = "Pipeline data", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = MetaHttpResponse),
        (status = 400, description = "Failure", content_type = "application/json", body = ()),
        (status = 409, description = "The pipeline is running or changed, refresh and retry", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Pipeline", "operation": "update"})),
        ("x-o2-mcp" = json!({
            "enabled": true,
            "readOnlyHint": false,
            "description": "Update an existing pipeline. Uses the same schema as createPipeline - include pipeline_id and version from the existing pipeline. See createPipeline for full node/edge structure documentation.",
            "category": "pipelines"
        }))
    )
)]
pub async fn update_pipeline(
    Path(org_id): Path<String>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    Json(mut pipeline): Json<Pipeline>,
) -> Response {
    pipeline.org = org_id;
    let org_id = pipeline.org.clone();
    // The route is bypassed, so a per-pipeline edit grant is honoured here.
    #[cfg(feature = "enterprise")]
    if let Err(res) = require_permission(
        allowed(
            &org_id,
            &user_email.user_id,
            "pipelines",
            Target::One(&pipeline.id),
            "PUT",
        )
        .await,
        "Unauthorized Access",
    ) {
        return res;
    }
    #[cfg(feature = "enterprise")]
    let owned = match stored_pipeline(&org_id, &pipeline.id).await {
        Ok(stored) => security_owned::owned_change(
            stored.as_ref(),
            Some(&pipeline),
            security_owned::created_by_attach(&org_id, stored.as_ref()).await,
        ),
        Err(res) => return res,
    };
    #[cfg(feature = "enterprise")]
    if let Err(res) =
        security_owned::guard(&org_id, &user_email.user_id, Change::Edit, owned.as_ref()).await
    {
        return res;
    }
    // The route has no id; the body names the pipeline.
    let change = AuditChange {
        object_type: Some(ObjectType::Pipeline),
        object_id: Some(pipeline.id.clone()),
        ..Default::default()
    };
    #[cfg(feature = "enterprise")]
    let check = StreamReadCheck {
        org_id: &org_id,
        user_id: &user_email.user_id,
    };
    #[cfg(feature = "enterprise")]
    let updated = pipeline::update_user_pipeline_checked(&org_id, pipeline, Some(&check)).await;
    #[cfg(not(feature = "enterprise"))]
    let updated = pipeline::update_user_pipeline(&org_id, pipeline).await;
    match updated {
        Ok(action) => AuditChange { action, ..change }
            .if_changed(action.is_some())
            .attach(MetaHttpResponse::json(MetaHttpResponse::message(
                StatusCode::OK,
                "Pipeline updated successfully",
            ))),
        Err(e) => e.into(),
    }
}

/// EnablePipeline

#[utoipa::path(
    put,
    path = "/{org_id}/pipelines/{pipeline_id}/enable",
    context_path = "/api",
    tag = "Pipelines",
    operation_id = "enablePipeline",
    summary = "Enable or disable pipeline",
    description = "Enables or disables a data processing pipeline. Disabled pipelines will not process incoming data until re-enabled",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("pipeline_id" = String, Path, description = "Pipeline ID"),
        ("value" = bool, Query, description = "Enable or disable pipeline"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = MetaHttpResponse),
        (status = 404, description = "NotFound", content_type = "application/json", body = ()),
        (status = 500, description = "Failure",  content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Pipeline", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false, "description": "Enable or disable a pipeline", "category": "pipelines"}))
    )
)]
pub async fn enable_pipeline(
    Path((org_id, pipeline_id)): Path<(String, String)>,
    Query(query): Query<HashMap<String, String>>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    let enable = query
        .get("value")
        .and_then(|v| v.parse::<bool>().ok())
        .unwrap_or_default();
    #[cfg(feature = "enterprise")]
    let owned = match stored_pipeline(&org_id, &pipeline_id).await {
        Ok(stored) => security_owned::stored_owned(&org_id, stored.as_ref(), Change::Edit).await,
        Err(res) => return res,
    };
    #[cfg(feature = "enterprise")]
    if let Err(res) =
        security_owned::guard(&org_id, &user_email.user_id, Change::Edit, owned.as_ref()).await
    {
        return res;
    }
    #[cfg(feature = "enterprise")]
    if enable
        && let Err(resp) = openobserve_core::background_access::guard_loaded(
            &org_id,
            &user_email.user_id,
            stored_pipeline_sources(&org_id, &pipeline_id),
        )
        .await
    {
        return resp;
    }

    let starts_from_now = query
        .get("from_now")
        .and_then(|v| v.parse::<bool>().ok())
        .unwrap_or_default();

    match pipeline::enable_user_pipeline(&org_id, &pipeline_id, enable, starts_from_now).await {
        Ok(flipped) => {
            let resp_msg = format!(
                "Pipeline successfully {}",
                if enable { "enabled" } else { "disabled" }
            );
            let change = AuditChange::toggled(ObjectType::Pipeline, &pipeline_id, enable)
                .if_changed(flipped);
            change.attach(MetaHttpResponse::json(MetaHttpResponse::message(
                StatusCode::OK,
                resp_msg,
            )))
        }
        Err(e) => e.into(),
    }
}

/// EnablePipelineBulk
#[utoipa::path(
    post,
    path = "/{org_id}/pipelines/bulk/enable",
    context_path = "/api",
    tag = "Pipelines",
    operation_id = "enablePipelineBulk",
    summary = "Enable or disable pipeline in bulk",
    description = "Enables or disables data processing pipelines in bulk. Disabled pipelines will not process incoming data until re-enabled",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("value" = bool, Query, description = "Enable or disable pipeline"),
    ),
    request_body(content = inline(PipelineBulkEnableRequest), description = "Pipeline id list", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = PipelineBulkEnableResponse),
        (status = 404, description = "NotFound", content_type = "application/json", body = ()),
        (status = 500, description = "Failure",  content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Pipeline", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn enable_pipeline_bulk(
    Path(org_id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
    Headers(_user_email): Headers<UserEmail>,
    Json(req): Json<PipelineBulkEnableRequest>,
) -> Response {
    let enable = query
        .get("value")
        .and_then(|v| v.parse::<bool>().ok())
        .unwrap_or_default();
    let starts_from_now = query
        .get("from_now")
        .and_then(|v| v.parse::<bool>().ok())
        .unwrap_or_default();

    #[cfg(feature = "enterprise")]
    {
        let user_id = &_user_email.user_id;

        for id in &req.ids {
            let answer = allowed(&org_id, user_id, "pipelines", Target::One(id), "PUT").await;
            if let Err(res) = require_permission(answer, "Unauthorized Access") {
                return res;
            }
        }
    }
    // Every denial is asked before any pipeline changes, so an outage leaves none half-enabled.
    #[cfg(feature = "enterprise")]
    let mut denials =
        match security_refused(&org_id, &_user_email.user_id, &req.ids, Change::Edit).await {
            Ok(refused) => refused,
            Err(res) => return res,
        };
    #[cfg(feature = "enterprise")]
    if enable {
        for id in &req.ids {
            if denials.contains_key(id) {
                continue;
            }
            match enable_denial(&org_id, &_user_email.user_id, id).await {
                Ok(Some(message)) => {
                    denials.insert(id.clone(), message);
                }
                Ok(None) => {}
                Err(e) => {
                    return openobserve_core::authz::unavailable::unavailable_response(
                        openobserve_core::authz::unavailable::SITE_STREAM_CHECK,
                        e,
                    );
                }
            }
        }
    }

    let mut successful = Vec::with_capacity(req.ids.len());
    let mut unsuccessful = Vec::with_capacity(req.ids.len());
    let mut err = None;
    let mut toggled = Vec::with_capacity(req.ids.len());

    for id in req.ids {
        #[cfg(feature = "enterprise")]
        if let Some(message) = denials.get(&id).cloned() {
            err = Some(message);
            unsuccessful.push(id);
            continue;
        }
        match pipeline::enable_user_pipeline(&org_id, &id, enable, starts_from_now).await {
            Ok(flipped) => {
                if flipped {
                    toggled.push((ObjectType::Pipeline, id.clone()));
                }
                successful.push(id);
            }
            Err(e) => {
                log::error!("error in enabling pipeline {id} : {e}");
                err = Some(e.to_string());
                unsuccessful.push(id);
            }
        }
    }
    bulk_change(&org_id, ChangeAction::toggle(enable), toggled).attach(MetaHttpResponse::json(
        PipelineBulkEnableResponse {
            successful,
            unsuccessful,
            err,
        },
    ))
}

#[cfg(feature = "enterprise")]
async fn enable_denial(
    org_id: &str,
    user_id: &str,
    id: &str,
) -> Result<Option<String>, openobserve_core::authz::unavailable::AuthzUnavailable> {
    openobserve_core::background_access::try_loaded_denial_message(
        org_id,
        user_id,
        stored_pipeline_sources(org_id, id),
    )
    .await
}

/// The stored pipeline, `None` only when the org definitely has none.
#[cfg(feature = "enterprise")]
async fn stored_pipeline(org_id: &str, id: &str) -> Result<Option<Pipeline>, Response> {
    security_owned::stored_answer(id, pipeline::get_user_pipeline(org_id, id).await)
}

/// The refusal for each of `ids` that needs the Security grant `change` asks and the caller lacks,
/// read from the store, so one Security pipeline is left out of a bulk change, not the rest.
#[cfg(feature = "enterprise")]
async fn security_refused(
    org_id: &str,
    user_id: &str,
    ids: &[String],
    change: Change,
) -> Result<std::collections::HashMap<String, String>, Response> {
    let mut refused = std::collections::HashMap::new();
    let mut granted = None;
    for id in ids {
        let stored = stored_pipeline(org_id, id).await?;
        let Some(owned) = security_owned::stored_owned(org_id, stored.as_ref(), change).await
        else {
            continue;
        };
        let allowed = match granted {
            Some(allowed) => allowed,
            None => match security_owned::guard(org_id, user_id, change, Some(&owned)).await {
                Ok(()) => true,
                Err(res) if res.status() == StatusCode::FORBIDDEN => false,
                Err(res) => return Err(res),
            },
        };
        granted = Some(allowed);
        if !allowed {
            refused.insert(id.clone(), change.refusal(&owned));
        }
    }
    Ok(refused)
}

#[cfg(feature = "enterprise")]
async fn stored_pipeline_sources(
    org_id: &str,
    id: &str,
) -> Result<Option<Vec<openobserve_core::authz::QuerySource>>, anyhow::Error> {
    let stored = pipeline::get_user_pipeline(org_id, id)
        .await
        .map_err(|e| anyhow::anyhow!(e.to_string()))?;
    openobserve_core::background_access::pipeline_sources(&stored)
        .await
        .map(Some)
}

#[cfg(test)]
mod tests {
    use axum::{http::StatusCode, response::Response};
    use openobserve_core::pipeline::db::PipelineError;

    fn status(err: PipelineError) -> StatusCode {
        Response::from(err).status()
    }

    // 404 Not Found
    #[test]
    fn test_not_found_is_not_found() {
        assert_eq!(
            status(PipelineError::NotFound("abc".to_string())),
            StatusCode::NOT_FOUND
        );
    }

    // 409 Conflict
    #[test]
    fn test_modified_is_conflict() {
        assert_eq!(
            status(PipelineError::Modified("abc".to_string())),
            StatusCode::CONFLICT
        );
    }

    #[test]
    fn test_run_in_progress_is_conflict() {
        assert_eq!(
            status(PipelineError::RunInProgress("abc".to_string())),
            StatusCode::CONFLICT
        );
    }

    // 400 Bad Request
    #[test]
    fn test_stream_in_use_is_bad_request() {
        assert_eq!(status(PipelineError::StreamInUse), StatusCode::BAD_REQUEST);
    }

    #[test]
    fn test_pipeline_does_not_apply_is_bad_request() {
        assert_eq!(
            status(PipelineError::PipelineDoesNotApply),
            StatusCode::BAD_REQUEST
        );
    }

    #[test]
    fn test_invalid_pipeline_is_bad_request() {
        assert_eq!(
            status(PipelineError::InvalidPipeline("bad config".to_string())),
            StatusCode::BAD_REQUEST
        );
    }

    #[test]
    fn test_invalid_derived_stream_is_bad_request() {
        assert_eq!(
            status(PipelineError::InvalidDerivedStream(
                "missing field".to_string()
            )),
            StatusCode::BAD_REQUEST
        );
    }

    #[test]
    fn test_delete_derived_stream_is_bad_request() {
        assert_eq!(
            status(PipelineError::DeleteDerivedStream("failed".to_string())),
            StatusCode::BAD_REQUEST
        );
    }

    // 500 Internal Server Error
    #[test]
    fn test_infra_error_is_internal_server_error() {
        let err = infra::errors::Error::DbError(infra::errors::DbError::SeaORMError(
            "db down".to_string(),
        ));
        assert_eq!(
            status(PipelineError::InfraError(err)),
            StatusCode::INTERNAL_SERVER_ERROR
        );
    }

    #[cfg(feature = "enterprise")]
    mod stream_access {
        use axum::{Json, body::to_bytes, extract::Query, http::StatusCode};
        use config::meta::{pipeline::Pipeline, stream::StreamType};
        use openobserve_api_common::extractors::Headers;
        use openobserve_core::{
            auth::UserEmail,
            authz::{TypedStream, WriteCheck, fake_checker},
        };
        use serde_json::json;

        use super::super::*;

        async fn guard_pipeline(user_id: &str, pipeline: &Pipeline) -> Result<(), Response> {
            let check = StreamReadCheck {
                org_id: &pipeline.org,
                user_id,
            };
            check.check(pipeline).await
        }

        fn user() -> String {
            format!("{}@example.com", config::ider::ksuid())
        }

        fn node(id: &str, org: &str, stream: &str, io_type: &str) -> serde_json::Value {
            json!({
                "id": id,
                "data": {
                    "node_type": "stream",
                    "org_id": org,
                    "stream_name": stream,
                    "stream_type": "logs"
                },
                "position": {"x": 0.0, "y": 0.0},
                "io_type": io_type
            })
        }

        fn pipeline(org: &str, source_org: &str, stream: &str) -> Pipeline {
            let mut pipeline: Pipeline = serde_json::from_value(json!({
                "pipeline_id": "p1_id",
                "name": "p1",
                "nodes": [
                    node("n1", source_org, stream, "input"),
                    node("n2", "", "p_out", "output")
                ],
                "edges": [{"id": "e1", "source": "n1", "target": "n2"}]
            }))
            .unwrap();
            pipeline.org = org.to_string();
            pipeline
        }

        fn first_node_pipeline(source: serde_json::Value, input: &str) -> Pipeline {
            let mut body = json!({
                "pipeline_id": "p1_id",
                "name": "p1",
                "nodes": [node("n1", "", input, "input"), node("n2", "", "fp_out", "output")],
                "edges": [{"id": "e1", "source": "n1", "target": "n2"}]
            });
            if !source.is_null() {
                body["source"] = source;
            }
            let mut pipeline: Pipeline = serde_json::from_value(body).unwrap();
            pipeline.org = "sp_org1".to_string();
            pipeline
        }

        async fn message(resp: axum::response::Response) -> String {
            let bytes = to_bytes(resp.into_body(), usize::MAX).await.unwrap();
            let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
            body["message"].as_str().unwrap_or_default().to_string()
        }

        #[tokio::test]
        async fn pipeline_denied_source_is_refused() {
            fake_checker();
            let caller = user();
            let resp = save_pipeline(
                Path("sp_org1".to_string()),
                Query(HashMap::default()),
                Headers(UserEmail {
                    user_id: caller.clone(),
                }),
                Json(pipeline("ignored", "", "secret")),
            )
            .await;
            assert_eq!(resp.status(), StatusCode::FORBIDDEN);
            // an empty source org is the pipeline's own org, named without a prefix
            assert_eq!(
                message(resp).await,
                "Unauthorized Access: no read permission on logs/secret"
            );
        }

        #[tokio::test]
        async fn a_body_its_save_refuses_gets_that_400_not_403() {
            fake_checker();
            let mut invalid = pipeline("sp_org1", "", "secret");
            invalid.edges.clear();
            let resp = save_pipeline(
                Path("sp_org1".to_string()),
                Query(HashMap::default()),
                Headers(UserEmail { user_id: user() }),
                Json(invalid),
            )
            .await;
            assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
        }

        #[tokio::test]
        async fn an_update_answers_its_own_404_or_409_before_the_stream_check() {
            fake_checker();
            let body = pipeline("sp_org1", "", "secret");
            let main = Response::from(
                pipeline::update_user_pipeline("sp_org1", body.clone())
                    .await
                    .unwrap_err(),
            )
            .status();
            let caller = user();
            crate::request::tests::grant(&caller, &[("pipelines", Target::One("p1_id"), "PUT")]);
            let resp = update_pipeline(
                Path("sp_org1".to_string()),
                Headers(UserEmail { user_id: caller }),
                Json(body),
            )
            .await;
            assert_ne!(main, StatusCode::FORBIDDEN);
            assert_eq!(resp.status(), main);
        }

        #[tokio::test]
        async fn pipeline_cross_org_source_needs_read() {
            fake_checker();
            let caller = user();
            let cross = pipeline("sp_org1", "sp_org2", "b_stream");
            let resp = guard_pipeline(&caller, &cross).await.unwrap_err();
            assert_eq!(
                message(resp).await,
                "Unauthorized Access: no read permission on sp_org2/logs/b_stream"
            );

            fake_checker().grant_read(
                &caller,
                &TypedStream {
                    org_id: "sp_org2".to_string(),
                    stream_type: StreamType::Logs,
                    name: "b_stream".to_string(),
                },
            );
            assert!(guard_pipeline(&caller, &cross).await.is_ok());
        }

        #[tokio::test]
        async fn pipeline_cross_org_source_refused_for_other_org_admin() {
            let admin = user();
            fake_checker().grant_admin("sp_org1", &admin);
            assert!(
                guard_pipeline(&admin, &pipeline("sp_org1", "", "own"))
                    .await
                    .is_ok()
            );
            assert!(
                guard_pipeline(&admin, &pipeline("sp_org1", "sp_org2", "b_stream"))
                    .await
                    .is_err()
            );

            fake_checker().grant_admin("sp_org2", &admin);
            assert!(
                guard_pipeline(&admin, &pipeline("sp_org1", "sp_org2", "b_stream"))
                    .await
                    .is_ok()
            );
        }

        #[tokio::test]
        async fn pipeline_source_is_its_first_node() {
            let caller = user();
            fake_checker().grant_read(
                &caller,
                &TypedStream {
                    org_id: "sp_org1".to_string(),
                    stream_type: StreamType::Logs,
                    name: "fp_in".to_string(),
                },
            );
            // an omitted or minimal source is rebuilt from the first node, never checked as logs/
            for source in [serde_json::Value::Null, json!({"source_type": "realtime"})] {
                let pipeline = first_node_pipeline(source, "fp_in");
                assert!(guard_pipeline(&caller, &pipeline).await.is_ok());
            }
            // a stale body source is discarded by validate(), so only the first node is read
            let stale = json!({
                "source_type": "realtime",
                "org_id": "",
                "stream_name": "fp_old",
                "stream_type": "logs"
            });
            assert!(
                guard_pipeline(&caller, &first_node_pipeline(stale, "fp_in"))
                    .await
                    .is_ok()
            );

            let resp = guard_pipeline(
                &caller,
                &first_node_pipeline(serde_json::Value::Null, "fp_secret"),
            )
            .await
            .unwrap_err();
            assert_eq!(
                message(resp).await,
                "Unauthorized Access: no read permission on logs/fp_secret"
            );
        }
    }

    #[cfg(feature = "enterprise")]
    mod edit_rights {
        use axum::{Json, extract::Query, http::StatusCode};
        use config::meta::{pipeline::Pipeline, stream::StreamType};
        use openobserve_api_common::extractors::Headers;
        use openobserve_core::{
            auth::UserEmail,
            authz::{TypedStream, fake_checker},
        };
        use serde_json::json;

        use super::super::*;
        use crate::request::tests::grant;

        /// The meta store CI configures through `ZO_META_STORE`, migrated once per binary.
        async fn meta_store() -> bool {
            static ONCE: tokio::sync::OnceCell<()> = tokio::sync::OnceCell::const_new();
            if std::env::var("ZO_META_STORE").is_err() {
                eprintln!("skipped: needs ZO_META_STORE");
                return false;
            }
            ONCE.get_or_init(|| async {
                infra::db_init().await.unwrap();
                infra::table::migrate().await.unwrap();
            })
            .await;
            true
        }

        /// A caller who may read both streams of [`stream_pipeline`].
        fn reader(org: &str, id: &str) -> String {
            let caller = format!("{}@example.com", config::ider::ksuid());
            for name in [format!("{id}_in"), format!("{id}_out")] {
                fake_checker().grant_read(
                    &caller,
                    &TypedStream {
                        org_id: org.to_string(),
                        stream_type: StreamType::Logs,
                        name,
                    },
                );
            }
            caller
        }

        fn stream_pipeline(org: &str, id: &str) -> Pipeline {
            let node = |node_id: &str, stream: String, io_type: &str| {
                json!({
                    "id": node_id,
                    "data": {"node_type": "stream", "org_id": org, "stream_name": stream, "stream_type": "logs"},
                    "position": {"x": 0.0, "y": 0.0},
                    "io_type": io_type
                })
            };
            let mut pipeline: Pipeline = serde_json::from_value(json!({
                "pipeline_id": id,
                "name": id,
                "nodes": [node("n1", format!("{id}_in"), "input"), node("n2", format!("{id}_out"), "output")],
                "edges": [{"id": "e1", "source": "n1", "target": "n2"}]
            }))
            .unwrap();
            pipeline.org = org.to_string();
            pipeline
        }

        async fn post(caller: &str, body: Pipeline, overwrite: bool) -> StatusCode {
            let query = [("overwrite".to_string(), overwrite.to_string())];
            save_pipeline(
                Path(body.org.clone()),
                Query(query.into_iter().collect()),
                Headers(UserEmail {
                    user_id: caller.to_string(),
                }),
                Json(body),
            )
            .await
            .status()
        }

        #[tokio::test]
        async fn update_needs_the_edit_right_on_that_pipeline() {
            let body = stream_pipeline("er_org1", "er_update");
            let denied = reader("er_org1", "er_update");
            grant(&denied, &[("pipelines", Target::All, "POST")]);
            let resp = update_pipeline(
                Path("er_org1".to_string()),
                Headers(UserEmail { user_id: denied }),
                Json(body.clone()),
            )
            .await;
            assert_eq!(resp.status(), StatusCode::FORBIDDEN);

            let editor = reader("er_org1", "er_update");
            grant(&editor, &[("pipelines", Target::One("er_update"), "PUT")]);
            let resp = update_pipeline(
                Path("er_org1".to_string()),
                Headers(UserEmail { user_id: editor }),
                Json(body),
            )
            .await;
            assert_ne!(resp.status(), StatusCode::FORBIDDEN);
        }

        #[tokio::test]
        async fn overwriting_a_stored_pipeline_needs_its_edit_right() {
            if !meta_store().await {
                return;
            }
            let id = format!("er_{}", config::ider::generate().to_lowercase());
            let stored = stream_pipeline("er_org2", &id);
            openobserve_core::pipeline::db::set(&stored).await.unwrap();
            assert!(
                pipeline::get_user_pipeline("er_org2", &id).await.is_ok(),
                "the stored pipeline must read back before the overwrite"
            );

            let creator = reader("er_org2", &id);
            grant(&creator, &[("pipelines", Target::All, "POST")]);
            assert_eq!(
                post(&creator, stored.clone(), true).await,
                StatusCode::FORBIDDEN
            );

            let editor = reader("er_org2", &id);
            grant(&editor, &[("pipelines", Target::One(&id), "PUT")]);
            assert_eq!(post(&editor, stored, true).await, StatusCode::OK);
            openobserve_core::pipeline::delete_pipeline(&id)
                .await
                .unwrap();
        }

        #[tokio::test]
        async fn an_overwrite_import_of_a_new_id_needs_no_edit_right() {
            if !meta_store().await {
                return;
            }
            let id = format!("er_{}", config::ider::generate().to_lowercase());
            let creator = reader("er_org3", &id);
            grant(&creator, &[("pipelines", Target::All, "POST")]);
            assert_eq!(
                post(&creator, stream_pipeline("er_org3", &id), true).await,
                StatusCode::OK
            );
            let saved = pipeline::get_user_pipeline("er_org3", &id).await.unwrap();
            assert_eq!(saved.id, id);
            openobserve_core::pipeline::delete_pipeline(&id)
                .await
                .unwrap();
        }

        /// `pipeline` with the pack tag attach writes on its output node.
        fn tagged(mut pipeline: Pipeline) -> Pipeline {
            let key = o2_enterprise::enterprise::security::sources::attach::PACK_META_KEY;
            let tag = [(key.to_string(), "aws_vpc_flow@1".to_string())];
            pipeline.nodes[1].meta = Some(tag.into_iter().collect());
            pipeline
        }

        async fn stored_ocsf(org: &str) -> Pipeline {
            let id = format!("ocsf_{}", config::ider::generate().to_lowercase());
            let mut pipeline = tagged(stream_pipeline(org, &id));
            // The stored source comes from the first node, so two pipelines of one org stay apart.
            pipeline.validate().unwrap();
            openobserve_core::pipeline::db::set(&pipeline)
                .await
                .unwrap();
            pipeline
        }

        /// Records `pipeline` as one attach created, as the attach route writes its source's
        /// setting.
        async fn record_attach(pipeline: &Pipeline) {
            let settings = config::meta::stream::StreamSettings {
                security: Some(config::meta::stream::SecuritySourceSetting {
                    pack_id: "aws_vpc_flow".to_string(),
                    pack_version: 1,
                    pipeline_id: pipeline.id.clone(),
                    pipeline_created: true,
                    ..Default::default()
                }),
                ..Default::default()
            };
            let meta = [(
                "settings".to_string(),
                serde_json::to_string(&settings).unwrap(),
            )];
            let source = format!("{}_in", pipeline.id);
            infra::schema::update_setting(
                &pipeline.org,
                &source,
                StreamType::Logs,
                std::collections::HashMap::from(meta),
            )
            .await
            .unwrap();
        }

        async fn bulk_body(resp: Response) -> serde_json::Value {
            assert_eq!(resp.status(), StatusCode::OK);
            let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
                .await
                .unwrap();
            serde_json::from_slice(&bytes).unwrap()
        }

        async fn stored_plain(org: &str) -> Pipeline {
            let id = format!("plain_{}", config::ider::generate().to_lowercase());
            let mut pipeline = stream_pipeline(org, &id);
            pipeline.validate().unwrap();
            openobserve_core::pipeline::db::set(&pipeline)
                .await
                .unwrap();
            pipeline
        }

        /// A reader of `pipeline`'s streams holding every pipeline right on it plus `security`.
        fn editor(pipeline: &Pipeline, security: &[&'static str]) -> String {
            let caller = reader(&pipeline.org, &pipeline.id);
            let mut grants = vec![];
            for method in ["POST", "PUT", "DELETE"] {
                grants.push(("pipelines", Target::All, method));
                grants.push(("pipelines", Target::One(&pipeline.id), method));
            }
            grants.extend(security.iter().map(|m| ("security", Target::All, *m)));
            grant(&caller, &grants);
            caller
        }

        fn headers(user_id: &str) -> Headers<UserEmail> {
            Headers(UserEmail {
                user_id: user_id.to_string(),
            })
        }

        async fn disable(caller: &str, pipeline: &Pipeline) -> Response {
            let query = [("value".to_string(), "false".to_string())];
            enable_pipeline(
                Path((pipeline.org.clone(), pipeline.id.clone())),
                Query(query.into_iter().collect()),
                headers(caller),
            )
            .await
        }

        async fn message(resp: Response) -> String {
            let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
                .await
                .unwrap();
            let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
            body["message"].as_str().unwrap_or_default().to_string()
        }

        async fn still_stored(pipeline: &Pipeline) -> Pipeline {
            pipeline::get_user_pipeline(&pipeline.org, &pipeline.id)
                .await
                .unwrap()
        }

        #[tokio::test]
        async fn a_pipeline_editor_cannot_change_a_pipeline_attach_created() {
            if !meta_store().await {
                return;
            }
            let stored = stored_ocsf("so_org1").await;
            record_attach(&stored).await;
            let caller = editor(&stored, &[]);
            let mut untagged = stored.clone();
            untagged.nodes[1].meta = None;
            let (resp, marked) = o2_enterprise::enterprise::security::audit::tracked(
                update_pipeline(Path(stored.org.clone()), headers(&caller), Json(untagged)),
            )
            .await;
            assert_eq!(resp.status(), StatusCode::FORBIDDEN);
            assert!(marked, "a refused Security change is a Security row");
            assert!(message(resp).await.ends_with("(security POST)"));
            assert_eq!(
                disable(&caller, &stored).await.status(),
                StatusCode::FORBIDDEN
            );
            let resp = delete_pipeline(
                Path((stored.org.clone(), stored.id.clone())),
                headers(&caller),
            )
            .await;
            assert_eq!(resp.status(), StatusCode::FORBIDDEN);
            assert_eq!(
                message(resp).await,
                format!(
                    "Pipeline '{}' is managed by Security: deleting it needs the Security \
                     delete permission (security DELETE)",
                    stored.name
                )
            );
            let kept = still_stored(&stored).await;
            assert!(kept.enabled && security_owned::pipeline_owned(&kept));

            let author = editor(&stored, &["POST"]);
            let (resp, marked) =
                o2_enterprise::enterprise::security::audit::tracked(disable(&author, &stored))
                    .await;
            assert_eq!(resp.status(), StatusCode::OK);
            assert!(marked);
            assert!(!still_stored(&stored).await.enabled);
            let resp = delete_pipeline(
                Path((stored.org.clone(), stored.id.clone())),
                headers(&author),
            )
            .await;
            assert_eq!(
                resp.status(),
                StatusCode::FORBIDDEN,
                "deleting needs DELETE"
            );

            let admin = editor(&stored, &["DELETE"]);
            let resp = delete_pipeline(
                Path((stored.org.clone(), stored.id.clone())),
                headers(&admin),
            )
            .await;
            assert_eq!(resp.status(), StatusCode::OK);
        }

        #[tokio::test]
        async fn adding_the_pack_tag_needs_the_security_grant() {
            if !meta_store().await {
                return;
            }
            let stored = stored_plain("so_org2").await;
            let caller = editor(&stored, &[]);
            let resp = update_pipeline(
                Path(stored.org.clone()),
                headers(&caller),
                Json(tagged(stored.clone())),
            )
            .await;
            assert_eq!(resp.status(), StatusCode::FORBIDDEN);
            assert!(!security_owned::pipeline_owned(
                &still_stored(&stored).await
            ));
            assert_eq!(
                post(&caller, tagged(stored.clone()), true).await,
                StatusCode::FORBIDDEN
            );
            let (resp, marked) =
                o2_enterprise::enterprise::security::audit::tracked(disable(&caller, &stored))
                    .await;
            assert_eq!(
                resp.status(),
                StatusCode::OK,
                "an ordinary pipeline is unaffected"
            );
            assert!(!marked);
            openobserve_core::pipeline::delete_pipeline(&stored.id)
                .await
                .unwrap();
        }

        #[tokio::test]
        async fn a_pipeline_editor_changes_a_user_pipeline_around_its_attached_pack_node() {
            if !meta_store().await {
                return;
            }
            let stored = stored_ocsf("so_org4").await;
            let caller = editor(&stored, &[]);
            let mut edited = stored.clone();
            edited.name = format!("{}_renamed", stored.name);
            edited.description = "mine".to_string();
            let resp = update_pipeline(Path(stored.org.clone()), headers(&caller), Json(edited));
            let (resp, marked) = o2_enterprise::enterprise::security::audit::tracked(resp).await;
            assert_eq!(resp.status(), StatusCode::OK, "{}", message(resp).await);
            assert!(
                !marked,
                "an edit away from the pack node asks no Security grant"
            );
            assert_eq!(disable(&caller, &stored).await.status(), StatusCode::OK);
            assert!(!still_stored(&stored).await.enabled);

            let key = o2_enterprise::enterprise::security::sources::attach::PACK_META_KEY;
            let mut repinned = still_stored(&stored).await;
            repinned.nodes[1].meta = Some([(key.to_string(), "aws_vpc_flow@2".to_string())].into());
            let resp = update_pipeline(Path(stored.org.clone()), headers(&caller), Json(repinned));
            assert_eq!(resp.await.status(), StatusCode::FORBIDDEN);
            let resp = delete_pipeline(
                Path((stored.org.clone(), stored.id.clone())),
                headers(&caller),
            )
            .await;
            assert_eq!(
                resp.status(),
                StatusCode::FORBIDDEN,
                "a delete removes the pack node"
            );
            assert!(security_owned::pipeline_owned(&still_stored(&stored).await));
            openobserve_core::pipeline::delete_pipeline(&stored.id)
                .await
                .unwrap();
        }

        #[tokio::test]
        async fn bulk_routes_leave_out_only_the_pipelines_that_need_security() {
            if !meta_store().await {
                return;
            }
            let plain = stored_plain("so_org3").await;
            let attached = stored_ocsf("so_org3").await;
            let created = stored_ocsf("so_org3").await;
            record_attach(&created).await;
            let caller = editor(&plain, &[]);
            let mut grants = vec![];
            for pipeline in [&plain, &attached, &created] {
                for method in ["PUT", "DELETE"] {
                    grants.push(("pipelines", Target::One(&pipeline.id), method));
                }
            }
            grant(&caller, &grants);
            for pipeline in [&attached, &created] {
                for name in [
                    format!("{}_in", pipeline.id),
                    format!("{}_out", pipeline.id),
                ] {
                    fake_checker().grant_read(
                        &caller,
                        &TypedStream {
                            org_id: pipeline.org.clone(),
                            stream_type: StreamType::Logs,
                            name,
                        },
                    );
                }
            }
            let ids = vec![plain.id.clone(), attached.id.clone(), created.id.clone()];

            let query = [("value".to_string(), "false".to_string())];
            let resp = enable_pipeline_bulk(
                Path(plain.org.clone()),
                Query(query.into_iter().collect()),
                headers(&caller),
                Json(PipelineBulkEnableRequest { ids: ids.clone() }),
            )
            .await;
            let body = bulk_body(resp).await;
            assert_eq!(body["successful"], json!([plain.id, attached.id]));
            assert_eq!(body["unsuccessful"], json!([created.id]));
            assert!(
                body["err"]
                    .as_str()
                    .unwrap()
                    .contains(&format!("'{}'", created.name))
            );
            assert!(!still_stored(&attached).await.enabled);
            assert!(still_stored(&created).await.enabled);

            let resp = delete_pipeline_bulk(
                Path(plain.org.clone()),
                headers(&caller),
                Json(BulkDeleteRequest { ids }),
            )
            .await;
            let body = bulk_body(resp).await;
            assert_eq!(body["successful"], json!([plain.id]));
            assert_eq!(body["unsuccessful"], json!([attached.id, created.id]));
            assert!(
                pipeline::get_user_pipeline(&plain.org, &plain.id)
                    .await
                    .is_err()
            );
            for pipeline in [&attached, &created] {
                still_stored(pipeline).await;
                openobserve_core::pipeline::delete_pipeline(&pipeline.id)
                    .await
                    .unwrap();
            }
        }
    }
}
