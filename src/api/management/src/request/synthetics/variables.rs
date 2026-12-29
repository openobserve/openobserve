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

use std::collections::HashSet;

use axum::{
    Json,
    extract::{Path, Query},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use common::meta::http::HttpResponse as MetaHttpResponse;
#[cfg(any(feature = "enterprise", test))]
use config::meta::synthetics_variables::SyntheticsEnvironmentView;
use config::meta::synthetics_variables::{
    PromoteVariableRequest, SplitTarget, SplitVariableRequest, SyntheticsEnvironmentRequest,
    SyntheticsVariableRequest,
};
#[cfg(feature = "enterprise")]
use openobserve_api_common::extractors::Headers;
#[cfg(feature = "enterprise")]
use openobserve_core::auth::UserEmail;
use openobserve_synthetics::service::{
    NameConflict, ResyncUnavailable, SyntheticsEnvironmentRecord, UsageConflict,
};

/// Confirmation that the caller has seen the deletion guard's list.
#[derive(Debug, Default, serde::Deserialize)]
pub struct ForceQuery {
    #[serde(default)]
    pub force: bool,
}

/// Selects the resolved-variables response shape; only `all` is recognised.
#[derive(Debug, Default, serde::Deserialize)]
pub struct ResolvedQuery {
    #[serde(default)]
    pub envs: Option<String>,
}

#[cfg(feature = "enterprise")]
const ENVIRONMENT_RESOURCE: &str = "synthetic_environment";

/// Most permission lookups one request keeps in flight.
#[cfg(feature = "enterprise")]
const PERMISSION_CONCURRENCY: usize = 16;
#[cfg(feature = "enterprise")]
const ENVIRONMENT_GET: GetCheck = GetCheck {
    resource: ENVIRONMENT_RESOURCE,
    use_self_context: false,
    use_self_parent: true,
};
#[cfg(feature = "enterprise")]
const CHECK_GET: GetCheck = GetCheck {
    resource: "synthetics",
    use_self_context: true,
    use_self_parent: false,
};

/// The service's batch question "which of these ids may the caller GET?".
type Permitted =
    std::pin::Pin<Box<dyn std::future::Future<Output = anyhow::Result<HashSet<String>>> + Send>>;

/// A resource and the flags its per-object GET is resolved with.
#[cfg(feature = "enterprise")]
struct GetCheck {
    resource: &'static str,
    use_self_context: bool,
    use_self_parent: bool,
}

// Only documents the resolved-variables answer, whose shape the `envs` query parameter picks.
#[derive(serde::Serialize, utoipa::ToSchema)]
#[serde(untagged)]
#[allow(dead_code)]
enum ResolvedVariablesVariants {
    Flat(Vec<config::meta::synthetics_variables::ResolvedVariableView>),
    Grouped(config::meta::synthetics_variables::ResolvedVariablesGrouped),
}

config::any_of_schema!(ResolvedVariablesAnswer, ResolvedVariablesVariants);

#[utoipa::path(
    get,
    path = "/{org_id}/synthetics/variables",
    context_path = "/api",
    tag = "Synthetics",
    operation_id = "ListSyntheticsVariables",
    summary = "List org-level variables that apply to every environment",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Vec<config::meta::synthetics_variables::SyntheticsVariableView>),
        (status = 500, description = "Error",   content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})),
        ("x-o2-ratelimit" = json!({"module": "Synthetics", "operation": "list"}))
    )
)]
pub async fn list_synthetics_variables(
    Path(org_id): Path<String>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    let readable_checks = permitted(&org_id, &user_email.user_id, &CHECK_GET);
    #[cfg(not(feature = "enterprise"))]
    let readable_checks = permitted_all();
    match openobserve_synthetics::service::list_global_variables(&org_id, readable_checks).await {
        Ok(vars) => MetaHttpResponse::json(vars),
        Err(e) => variables_error("list_global_variables", e),
    }
}

#[utoipa::path(
    post,
    path = "/{org_id}/synthetics/variables",
    context_path = "/api",
    tag = "Synthetics",
    operation_id = "CreateSyntheticsVariable",
    summary = "Create an org-level variable that applies to every environment",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    request_body(content = Object, description = "Variable definition", content_type = "application/json"),
    responses(
        (status = 200, description = "Created", content_type = "application/json", body = config::meta::synthetics_variables::SyntheticsVariableView),
        (status = 400, description = "Invalid", content_type = "application/json", body = Object),
        (status = 409, description = "A variable or environment with that name already exists", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false})),
        ("x-o2-ratelimit" = json!({"module": "Synthetics", "operation": "create"}))
    )
)]
pub async fn create_synthetics_variable(
    Path(org_id): Path<String>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    Json(body): Json<SyntheticsVariableRequest>,
) -> Response {
    // OSS has no per-request identity to attribute a write to.
    #[cfg(feature = "enterprise")]
    let created_by = user_email.user_id.clone();
    #[cfg(not(feature = "enterprise"))]
    let created_by = String::new();
    match openobserve_synthetics::service::create_variable(&org_id, None, body, &created_by).await {
        Ok(view) => MetaHttpResponse::json(view),
        Err(e) => update_error(e),
    }
}

#[utoipa::path(
    put,
    path = "/{org_id}/synthetics/variables/{id}",
    context_path = "/api",
    tag = "Synthetics",
    operation_id = "UpdateSyntheticsVariable",
    summary = "Update an org-level variable",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("id" = String, Path, description = "Variable ID"),
        ("force" = Option<bool>, Query, description = "Rename even while checks reference the old name"),
    ),
    request_body(content = Object, description = "Variable definition", content_type = "application/json"),
    responses(
        (status = 200, description = "Updated",   content_type = "application/json", body = config::meta::synthetics_variables::SyntheticsVariableView),
        (status = 404, description = "Not found", content_type = "application/json", body = Object),
        (status = 409, description = "The new name is already taken, or checks still reference the old name; re-send with force=true", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false})),
        ("x-o2-ratelimit" = json!({"module": "Synthetics", "operation": "update"}))
    )
)]
pub async fn update_synthetics_variable(
    Path((org_id, id)): Path<(String, String)>,
    Query(q): Query<ForceQuery>,
    Json(body): Json<SyntheticsVariableRequest>,
) -> Response {
    match openobserve_synthetics::service::update_variable(&org_id, None, &id, body, q.force).await
    {
        Ok(Some(view)) => MetaHttpResponse::json(view),
        Ok(None) => MetaHttpResponse::not_found("variable not found"),
        Err(e) => update_error(e),
    }
}

#[utoipa::path(
    delete,
    path = "/{org_id}/synthetics/variables/{id}",
    context_path = "/api",
    tag = "Synthetics",
    operation_id = "DeleteSyntheticsVariable",
    summary = "Delete an org-level variable",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("id" = String, Path, description = "Variable ID"),
    ),
    responses(
        (status = 200, description = "Deleted",   content_type = "application/json", body = MetaHttpResponse),
        (status = 404, description = "Not found", content_type = "application/json", body = Object),
        (status = 409, description = "Checks still reference the variable; re-send with force=true", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false, "requires_confirmation": true})),
        ("x-o2-ratelimit" = json!({"module": "Synthetics", "operation": "delete"}))
    )
)]
pub async fn delete_synthetics_variable(
    Path((org_id, id)): Path<(String, String)>,
    Query(q): Query<ForceQuery>,
) -> Response {
    match openobserve_synthetics::service::delete_variable(&org_id, None, &id, q.force).await {
        Ok(true) => MetaHttpResponse::ok("variable deleted"),
        Ok(false) => MetaHttpResponse::not_found("variable not found"),
        Err(e) => MetaHttpResponse::conflict(e),
    }
}

#[utoipa::path(
    get,
    path = "/{org_id}/synthetics/environments",
    context_path = "/api",
    tag = "Synthetics",
    operation_id = "ListSyntheticsEnvironments",
    summary = "List environments, each with its variables inline",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Vec<config::meta::synthetics_variables::SyntheticsEnvironmentView>),
        (status = 500, description = "Error",   content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})),
        ("x-o2-ratelimit" = json!({"module": "Synthetics", "operation": "list"}))
    )
)]
pub async fn list_synthetics_environments(
    Path(org_id): Path<String>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    let readable_checks = permitted(&org_id, &user_email.user_id, &CHECK_GET);
    #[cfg(not(feature = "enterprise"))]
    let readable_checks = permitted_all();
    let environments =
        match openobserve_synthetics::service::list_environments(&org_id, readable_checks).await {
            Ok(envs) => envs,
            Err(e) => return variables_error("list_environments", e),
        };

    // Per environment: `list_objects_for_user` is None unless list-only-permitted is on.
    #[cfg(feature = "enterprise")]
    let environments = {
        let keys = environments
            .iter()
            .filter(|env| !env.is_global)
            .map(|env| env.id.clone())
            .collect();
        let readable = match gettable(&org_id, &user_email.user_id, &ENVIRONMENT_GET, keys).await {
            Ok(readable) => readable,
            Err(err) => {
                return openobserve_core::authz::unavailable::unavailable_response(
                    openobserve_core::authz::unavailable::SITE_PERMISSION_CHECK,
                    err,
                );
            }
        };
        readable_environments(environments, &readable)
    };

    MetaHttpResponse::json(environments)
}

#[utoipa::path(
    post,
    path = "/{org_id}/synthetics/environments",
    context_path = "/api",
    tag = "Synthetics",
    operation_id = "CreateSyntheticsEnvironment",
    summary = "Create an environment",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    request_body(content = Object, description = "Environment definition", content_type = "application/json"),
    responses(
        (status = 200, description = "Created", content_type = "application/json", body = config::meta::synthetics_variables::SyntheticsEnvironmentView),
        (status = 400, description = "Invalid", content_type = "application/json", body = Object),
        (status = 409, description = "A variable or environment with that name already exists", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false})),
        ("x-o2-ratelimit" = json!({"module": "Synthetics", "operation": "create"}))
    )
)]
pub async fn create_synthetics_environment(
    Path(org_id): Path<String>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    Json(body): Json<SyntheticsEnvironmentRequest>,
) -> Response {
    // OSS has no per-request identity to attribute a write to.
    #[cfg(feature = "enterprise")]
    let created_by = user_email.user_id.clone();
    #[cfg(not(feature = "enterprise"))]
    let created_by = String::new();
    match openobserve_synthetics::service::create_environment(&org_id, body, &created_by).await {
        Ok(view) => MetaHttpResponse::json(view),
        Err(e) => update_error(e),
    }
}

#[utoipa::path(
    put,
    path = "/{org_id}/synthetics/environments/{env}",
    context_path = "/api",
    tag = "Synthetics",
    operation_id = "UpdateSyntheticsEnvironment",
    summary = "Update an environment's description",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("env" = String, Path, description = "Environment name"),
    ),
    request_body(content = Object, description = "Environment definition", content_type = "application/json"),
    responses(
        (status = 200, description = "Updated",   content_type = "application/json", body = config::meta::synthetics_variables::SyntheticsEnvironmentView),
        (status = 404, description = "Not found", content_type = "application/json", body = Object),
        (status = 409, description = "A variable or environment with that name already exists", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false})),
        ("x-o2-ratelimit" = json!({"module": "Synthetics", "operation": "update"}))
    )
)]
pub async fn update_synthetics_environment(
    Path((org_id, env)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    Json(body): Json<SyntheticsEnvironmentRequest>,
) -> Response {
    #[cfg(feature = "enterprise")]
    let user_id = user_email.user_id.as_str();
    #[cfg(not(feature = "enterprise"))]
    let user_id = "";
    let record = match authorized_environment(&org_id, &env, user_id, "PUT").await {
        Ok(record) => record,
        Err(response) => return response,
    };
    match openobserve_synthetics::service::update_environment(&org_id, &record.id, body).await {
        Ok(Some(view)) => MetaHttpResponse::json(view),
        Ok(None) => MetaHttpResponse::not_found("environment not found"),
        Err(e) => update_error(e),
    }
}

#[utoipa::path(
    delete,
    path = "/{org_id}/synthetics/environments/{env}",
    context_path = "/api",
    tag = "Synthetics",
    operation_id = "DeleteSyntheticsEnvironment",
    summary = "Delete an environment and the variables scoped to it",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("env" = String, Path, description = "Environment name"),
    ),
    responses(
        (status = 200, description = "Deleted",   content_type = "application/json", body = MetaHttpResponse),
        (status = 404, description = "Not found", content_type = "application/json", body = Object),
        (status = 409, description = "The environment is in use or still holds variables; see the message", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false, "requires_confirmation": true})),
        ("x-o2-ratelimit" = json!({"module": "Synthetics", "operation": "delete"}))
    )
)]
pub async fn delete_synthetics_environment(
    Path((org_id, env)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    Query(q): Query<ForceQuery>,
) -> Response {
    #[cfg(feature = "enterprise")]
    let user_id = user_email.user_id.as_str();
    #[cfg(not(feature = "enterprise"))]
    let user_id = "";
    let record = match authorized_environment(&org_id, &env, user_id, "DELETE").await {
        Ok(record) => record,
        Err(response) => return response,
    };
    match openobserve_synthetics::service::delete_environment(&org_id, &record.id, q.force).await {
        Ok(true) => MetaHttpResponse::ok("environment deleted"),
        Ok(false) => MetaHttpResponse::not_found("environment not found"),
        Err(e) => MetaHttpResponse::conflict(e),
    }
}

#[utoipa::path(
    get,
    path = "/{org_id}/synthetics/environments/{env}/variables",
    context_path = "/api",
    tag = "Synthetics",
    operation_id = "ListSyntheticsEnvironmentVariables",
    summary = "List one environment's variables",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("env" = String, Path, description = "Environment name"),
    ),
    responses(
        (status = 200, description = "Success",   content_type = "application/json", body = Vec<config::meta::synthetics_variables::SyntheticsVariableView>),
        (status = 404, description = "Not found", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})),
        ("x-o2-ratelimit" = json!({"module": "Synthetics", "operation": "list"}))
    )
)]
pub async fn list_synthetics_environment_variables(
    Path((org_id, env)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    let (user_id, readable_checks) = (
        user_email.user_id.as_str(),
        permitted(&org_id, &user_email.user_id, &CHECK_GET),
    );
    #[cfg(not(feature = "enterprise"))]
    let (user_id, readable_checks) = ("", permitted_all());
    let record = match authorized_environment(&org_id, &env, user_id, "GET").await {
        Ok(record) => record,
        Err(response) => return response,
    };
    match openobserve_synthetics::service::list_environment_variables(
        &org_id,
        &record.id,
        readable_checks,
    )
    .await
    {
        Ok(Some(vars)) => MetaHttpResponse::json(vars),
        Ok(None) => MetaHttpResponse::not_found("environment not found"),
        Err(e) => variables_error("list_environment_variables", e),
    }
}

#[utoipa::path(
    post,
    path = "/{org_id}/synthetics/environments/{env}/variables",
    context_path = "/api",
    tag = "Synthetics",
    operation_id = "CreateSyntheticsEnvironmentVariable",
    summary = "Create a variable scoped to one environment",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("env" = String, Path, description = "Environment name"),
    ),
    request_body(content = Object, description = "Variable definition", content_type = "application/json"),
    responses(
        (status = 200, description = "Created",   content_type = "application/json", body = config::meta::synthetics_variables::SyntheticsVariableView),
        (status = 404, description = "Not found", content_type = "application/json", body = Object),
        (status = 409, description = "A variable or environment with that name already exists", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false})),
        ("x-o2-ratelimit" = json!({"module": "Synthetics", "operation": "create"}))
    )
)]
pub async fn create_synthetics_environment_variable(
    Path((org_id, env)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    Json(body): Json<SyntheticsVariableRequest>,
) -> Response {
    // OSS has no per-request identity to attribute a write to.
    #[cfg(feature = "enterprise")]
    let created_by = user_email.user_id.clone();
    #[cfg(not(feature = "enterprise"))]
    let created_by = String::new();
    let record = match authorized_environment(&org_id, &env, &created_by, "PUT").await {
        Ok(record) => record,
        Err(response) => return response,
    };
    match openobserve_synthetics::service::create_variable(
        &org_id,
        Some(&record),
        body,
        &created_by,
    )
    .await
    {
        Ok(view) => MetaHttpResponse::json(view),
        Err(e) => update_error(e),
    }
}

#[utoipa::path(
    put,
    path = "/{org_id}/synthetics/environments/{env}/variables/{id}",
    context_path = "/api",
    tag = "Synthetics",
    operation_id = "UpdateSyntheticsEnvironmentVariable",
    summary = "Update a variable scoped to one environment",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("env" = String, Path, description = "Environment name"),
        ("id" = String, Path, description = "Variable ID"),
        ("force" = Option<bool>, Query, description = "Rename even while checks reference the old name"),
    ),
    request_body(content = Object, description = "Variable definition", content_type = "application/json"),
    responses(
        (status = 200, description = "Updated",   content_type = "application/json", body = config::meta::synthetics_variables::SyntheticsVariableView),
        (status = 404, description = "Not found", content_type = "application/json", body = Object),
        (status = 409, description = "The new name is already taken, or checks still reference the old name; re-send with force=true", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false})),
        ("x-o2-ratelimit" = json!({"module": "Synthetics", "operation": "update"}))
    )
)]
pub async fn update_synthetics_environment_variable(
    Path((org_id, env, id)): Path<(String, String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    Query(q): Query<ForceQuery>,
    Json(body): Json<SyntheticsVariableRequest>,
) -> Response {
    #[cfg(feature = "enterprise")]
    let user_id = user_email.user_id.as_str();
    #[cfg(not(feature = "enterprise"))]
    let user_id = "";
    let record = match authorized_environment(&org_id, &env, user_id, "PUT").await {
        Ok(record) => record,
        Err(response) => return response,
    };
    match openobserve_synthetics::service::update_variable(
        &org_id,
        Some(&record),
        &id,
        body,
        q.force,
    )
    .await
    {
        Ok(Some(view)) => MetaHttpResponse::json(view),
        Ok(None) => MetaHttpResponse::not_found("variable not found"),
        Err(e) => update_error(e),
    }
}

#[utoipa::path(
    delete,
    path = "/{org_id}/synthetics/environments/{env}/variables/{id}",
    context_path = "/api",
    tag = "Synthetics",
    operation_id = "DeleteSyntheticsEnvironmentVariable",
    summary = "Delete a variable scoped to one environment",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("env" = String, Path, description = "Environment name"),
        ("id" = String, Path, description = "Variable ID"),
    ),
    responses(
        (status = 200, description = "Deleted",   content_type = "application/json", body = MetaHttpResponse),
        (status = 404, description = "Not found", content_type = "application/json", body = Object),
        (status = 409, description = "Checks still reference the variable; re-send with force=true", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false, "requires_confirmation": true})),
        ("x-o2-ratelimit" = json!({"module": "Synthetics", "operation": "delete"}))
    )
)]
pub async fn delete_synthetics_environment_variable(
    Path((org_id, env, id)): Path<(String, String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    Query(q): Query<ForceQuery>,
) -> Response {
    #[cfg(feature = "enterprise")]
    let user_id = user_email.user_id.as_str();
    #[cfg(not(feature = "enterprise"))]
    let user_id = "";
    let record = match authorized_environment(&org_id, &env, user_id, "PUT").await {
        Ok(record) => record,
        Err(response) => return response,
    };
    match openobserve_synthetics::service::delete_variable(&org_id, Some(&record), &id, q.force)
        .await
    {
        Ok(true) => MetaHttpResponse::ok("variable deleted"),
        Ok(false) => MetaHttpResponse::not_found("variable not found"),
        Err(e) => MetaHttpResponse::conflict(e),
    }
}

/// Global reads are open (design §7); every other environment needs its own GET.
#[cfg(any(feature = "enterprise", test))]
fn readable_environments(
    environments: Vec<SyntheticsEnvironmentView>,
    readable: &HashSet<String>,
) -> Vec<SyntheticsEnvironmentView> {
    environments
        .into_iter()
        .filter(|env| env.is_global || readable.contains(&env.id))
        .collect()
}

/// The ids the caller may GET, asked at most `PERMISSION_CONCURRENCY` at a time.
#[cfg(feature = "enterprise")]
async fn gettable(
    org_id: &str,
    user_id: &str,
    target: &GetCheck,
    ids: Vec<String>,
) -> Result<HashSet<String>, openobserve_core::authz::unavailable::AuthzUnavailable> {
    use futures::StreamExt;
    let answers: Vec<_> = futures::stream::iter(ids)
        .map(|id| async move {
            openobserve_core::auth::try_check_permissions(
                &id,
                org_id,
                user_id,
                target.resource,
                "GET",
                None,
                false,
                target.use_self_context,
                target.use_self_parent,
            )
            .await
            .map(|allowed| allowed.then_some(id))
        })
        .buffer_unordered(PERMISSION_CONCURRENCY)
        .collect()
        .await;
    let mut readable = HashSet::new();
    for answer in answers {
        readable.extend(answer?);
    }
    Ok(readable)
}

/// [`gettable`] bound to the caller, in the shape the service's listings take.
#[cfg(feature = "enterprise")]
fn permitted(
    org_id: &str,
    user_id: &str,
    target: &'static GetCheck,
) -> impl FnOnce(Vec<String>) -> Permitted + use<> {
    let (org_id, user_id) = (org_id.to_string(), user_id.to_string());
    move |ids| {
        Box::pin(async move {
            gettable(&org_id, &user_id, target, ids)
                .await
                .map_err(|err| {
                    anyhow::Error::new(openobserve_core::authz::unavailable::unavailable(
                        openobserve_core::authz::unavailable::SITE_PERMISSION_CHECK,
                        err,
                    ))
                })
        })
    }
}

/// OSS has no per-object RBAC, so every id is readable.
#[cfg(not(feature = "enterprise"))]
fn permitted_all() -> impl FnOnce(Vec<String>) -> Permitted {
    |ids| Box::pin(async move { Ok(ids.into_iter().collect()) })
}

/// Turns the URL's environment name into the row the service works against.
async fn resolve_environment(
    org_id: &str,
    env: &str,
) -> Result<Option<SyntheticsEnvironmentRecord>, Response> {
    openobserve_synthetics::service::get_environment(org_id, env)
        .await
        .map_err(|e| variables_error("get_environment", e))
}

/// Finds the URL's environment and, with OpenFGA, checks `method` on its id-keyed object. The
/// route skips OpenFGA because the URL carries the name, and the object id is the environment id.
async fn authorized_environment(
    org_id: &str,
    env: &str,
    user_id: &str,
    method: &str,
) -> Result<SyntheticsEnvironmentRecord, Response> {
    let Some(record) = resolve_environment(org_id, env).await? else {
        // A 404 only for callers the router would have let through, so a name is not probed.
        #[cfg(feature = "enterprise")]
        environment_access(allowed(org_id, user_id, env, method).await, env)?;
        return Err(MetaHttpResponse::not_found("environment not found"));
    };
    // Global reads are open (design §7), as on `/synthetics/variables`.
    #[cfg(feature = "enterprise")]
    if !(record.is_global && method == "GET") {
        environment_access(
            allowed(org_id, user_id, record.fga_key(), method).await,
            &record.name,
        )?;
    }
    #[cfg(not(feature = "enterprise"))]
    let _ = (user_id, method);
    Ok(record)
}

#[cfg(feature = "enterprise")]
async fn allowed(
    org_id: &str,
    user_id: &str,
    key: &str,
    method: &str,
) -> Result<bool, openobserve_core::authz::unavailable::AuthzUnavailable> {
    openobserve_core::auth::try_check_permissions(
        key,
        org_id,
        user_id,
        ENVIRONMENT_RESOURCE,
        method,
        None,
        false,
        false,
        true,
    )
    .await
}

/// 403 for a deny, 503 for an OpenFGA outage, so an outage is not reported as a missing grant.
#[cfg(any(feature = "enterprise", test))]
fn environment_access(
    answer: Result<bool, openobserve_core::authz::unavailable::AuthzUnavailable>,
    name: &str,
) -> Result<(), Response> {
    openobserve_core::authz::unavailable::require_permission(
        answer,
        &format!("Forbidden: no access to environment '{name}'"),
    )
}

/// 409 for a taken name or the reference guard, like a delete, so the client can confirm or rename.
fn update_error(error: anyhow::Error) -> Response {
    if error.downcast_ref::<UsageConflict>().is_some()
        || error.downcast_ref::<NameConflict>().is_some()
    {
        MetaHttpResponse::conflict(error)
    } else {
        MetaHttpResponse::bad_request(error)
    }
}

fn variables_error(operation: &str, error: anyhow::Error) -> Response {
    if let Some(err) = openobserve_core::authz::unavailable::list_unavailable(&error) {
        return openobserve_core::authz::unavailable::authz_unavailable_response(err);
    }
    tracing::error!("[synthetics] {operation}: {error}");
    MetaHttpResponse::error(
        StatusCode::INTERNAL_SERVER_ERROR.as_u16(),
        error.to_string(),
    )
    .into_response()
}

#[utoipa::path(
    get,
    path = "/{org_id}/synthetics/{id}/resolved-variables",
    context_path = "/api",
    tag = "Synthetics",
    operation_id = "GetSyntheticResolvedVariables",
    summary = "The check's resolved variable set, with the scope each name comes from",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("id" = String, Path, description = "Check ID"),
        ("envs" = Option<String>, Query, description = "Pass `all` for every environment's resolved set, keyed by environment name; omit for the flat first-environment set"),
    ),
    responses(
        (status = 200, description = "Success",   content_type = "application/json", body = ResolvedVariablesAnswer),
        (status = 404, description = "Not found", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})),
        ("x-o2-ratelimit" = json!({"module": "Synthetics", "operation": "list"}))
    )
)]
pub async fn get_synthetic_resolved_variables(
    Path((org_id, id)): Path<(String, String)>,
    Query(q): Query<ResolvedQuery>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    let readable_envs = permitted(&org_id, &user_email.user_id, &ENVIRONMENT_GET);
    #[cfg(not(feature = "enterprise"))]
    let readable_envs = permitted_all();
    match q.envs.as_deref() {
        None => {
            match openobserve_synthetics::service::resolved_variables(&org_id, &id, readable_envs)
                .await
            {
                Ok(Some(resolved)) => MetaHttpResponse::json(resolved),
                Ok(None) => MetaHttpResponse::not_found("check not found"),
                Err(e) => variables_error("resolved_variables", e),
            }
        }
        Some("all") => {
            match openobserve_synthetics::service::resolved_variables_grouped(
                &org_id,
                &id,
                readable_envs,
            )
            .await
            {
                Ok(Some(grouped)) => MetaHttpResponse::json(grouped),
                Ok(None) => MetaHttpResponse::not_found("check not found"),
                Err(e) => variables_error("resolved_variables_grouped", e),
            }
        }
        Some(other) => {
            MetaHttpResponse::bad_request(format!("envs: '{other}' is not supported; use 'all'"))
        }
    }
}

#[utoipa::path(
    post,
    path = "/{org_id}/synthetics/{id}/variables/{name}/promote",
    context_path = "/api",
    tag = "Synthetics",
    operation_id = "PromoteSyntheticVariable",
    summary = "Move a check-scoped variable into the shared tier",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("id" = String, Path, description = "Check ID"),
        ("name" = String, Path, description = "Variable name on the check"),
    ),
    request_body(content = Object, description = "Destination scope", content_type = "application/json"),
    responses(
        (status = 200, description = "Promoted", content_type = "application/json", body = config::meta::synthetics_variables::SyntheticsVariableView),
        (status = 400, description = "Invalid",  content_type = "application/json", body = Object),
        (status = 409, description = "A variable or environment with that name already exists", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false})),
        ("x-o2-ratelimit" = json!({"module": "Synthetics", "operation": "create"}))
    )
)]
pub async fn promote_synthetic_variable(
    Path((org_id, id, name)): Path<(String, String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    Json(body): Json<PromoteVariableRequest>,
) -> Response {
    // OSS has no per-request identity to attribute a write to.
    #[cfg(feature = "enterprise")]
    let created_by = user_email.user_id.clone();
    #[cfg(not(feature = "enterprise"))]
    let created_by = String::new();

    let destination = match &body.environment {
        Some(env) => match resolve_environment(&org_id, env).await {
            Ok(Some(record)) => record,
            Ok(None) => return MetaHttpResponse::not_found("environment not found"),
            Err(response) => return response,
        },
        None => match openobserve_synthetics::service::global_environment(&org_id).await {
            Ok(record) => record,
            Err(e) => return variables_error("global_environment", e),
        },
    };
    #[cfg(feature = "enterprise")]
    if let Err(response) = require_scope_write(&org_id, &user_email.user_id, &destination).await {
        return response;
    }

    match openobserve_synthetics::service::promote_check_variable(
        &org_id,
        &id,
        &name,
        &destination,
        &created_by,
    )
    .await
    {
        Ok(view) => MetaHttpResponse::json(view),
        Err(e) => update_error(e),
    }
}

#[utoipa::path(
    post,
    path = "/{org_id}/synthetics/environments/{env}/variables/{id}/promote",
    context_path = "/api",
    tag = "Synthetics",
    operation_id = "PromoteEnvironmentVariableToGlobal",
    summary = "Move an environment-scoped variable into the global environment",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("env" = String, Path, description = "Environment name"),
        ("id" = String, Path, description = "Variable ID"),
    ),
    responses(
        (status = 200, description = "Promoted", content_type = "application/json", body = config::meta::synthetics_variables::SyntheticsVariableView),
        (status = 400, description = "Invalid",  content_type = "application/json", body = Object),
        (status = 409, description = "A variable or environment with that name already exists", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false})),
        ("x-o2-ratelimit" = json!({"module": "Synthetics", "operation": "create"}))
    )
)]
pub async fn promote_environment_variable(
    Path((org_id, env, id)): Path<(String, String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    let user_id = user_email.user_id.as_str();
    #[cfg(not(feature = "enterprise"))]
    let user_id = "";
    let record = match authorized_environment(&org_id, &env, user_id, "PUT").await {
        Ok(record) => record,
        Err(response) => return response,
    };
    // The route authorizes the environment being LEFT; entering global is a second object.
    #[cfg(feature = "enterprise")]
    {
        let global = match openobserve_synthetics::service::global_environment(&org_id).await {
            Ok(global) => global,
            Err(e) => return variables_error("global_environment", e),
        };
        if let Err(response) = require_scope_write(&org_id, &user_email.user_id, &global).await {
            return response;
        }
    }

    match openobserve_synthetics::service::promote_to_global(&org_id, &record, &id).await {
        Ok(Some(view)) => MetaHttpResponse::json(view),
        Ok(None) => MetaHttpResponse::not_found("variable not found"),
        Err(e) => update_error(e),
    }
}

#[utoipa::path(
    post,
    path = "/{org_id}/synthetics/variables/{id}/split",
    context_path = "/api",
    tag = "Synthetics",
    operation_id = "SplitSyntheticsVariable",
    summary = "Split a global variable into per-environment values",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("id" = String, Path, description = "Variable ID"),
    ),
    request_body(content = Object, description = "One value per destination environment", content_type = "application/json"),
    responses(
        (status = 200, description = "Split",   content_type = "application/json", body = Vec<config::meta::synthetics_variables::SyntheticsVariableView>),
        (status = 400, description = "Invalid", content_type = "application/json", body = Object),
        (status = 409, description = "A variable or environment with that name already exists", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false})),
        ("x-o2-ratelimit" = json!({"module": "Synthetics", "operation": "create"}))
    )
)]
pub async fn split_synthetics_variable(
    Path((org_id, id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    Json(body): Json<SplitVariableRequest>,
) -> Response {
    #[cfg(feature = "enterprise")]
    let created_by = user_email.user_id.clone();
    #[cfg(not(feature = "enterprise"))]
    let created_by = String::new();

    // The service gets the ids checked here, so a rename racing the request cannot redirect it.
    let mut targets = Vec::with_capacity(body.targets.len());
    for target in body.targets {
        let record = match resolve_environment(&org_id, &target.environment).await {
            Ok(Some(record)) => record,
            Ok(None) => return MetaHttpResponse::not_found("environment not found"),
            Err(response) => return response,
        };
        #[cfg(feature = "enterprise")]
        if let Err(response) = require_scope_write(&org_id, &user_email.user_id, &record).await {
            return response;
        }
        targets.push(SplitTarget {
            environment: record.id,
            value: target.value,
        });
    }

    match openobserve_synthetics::service::split_to_environments(&org_id, &id, targets, &created_by)
        .await
    {
        Ok(views) => MetaHttpResponse::json(views),
        Err(e) => update_error(e),
    }
}

/// Write permission on the environment a variable is moving into, `global` included.
#[cfg(feature = "enterprise")]
async fn require_scope_write(
    org_id: &str,
    user_id: &str,
    destination: &SyntheticsEnvironmentRecord,
) -> Result<(), Response> {
    if openobserve_core::auth::try_check_permissions(
        destination.fga_key(),
        org_id,
        user_id,
        ENVIRONMENT_RESOURCE,
        "PUT",
        None,
        false,
        false,
        true,
    )
    .await
    .map_err(|err| {
        openobserve_core::authz::unavailable::unavailable_response(
            openobserve_core::authz::unavailable::SITE_PERMISSION_CHECK,
            err,
        )
    })? {
        return Ok(());
    }
    Err(MetaHttpResponse::forbidden(format!(
        "Forbidden: no write access to environment '{}'",
        destination.name
    )))
}

#[derive(Debug, Default, serde::Deserialize, utoipa::ToSchema)]
pub struct DuplicateEnvironmentBody {
    pub name: String,
}

#[utoipa::path(
    post,
    path = "/{org_id}/synthetics/environments/{env}/duplicate",
    context_path = "/api",
    tag = "Synthetics",
    operation_id = "DuplicateSyntheticsEnvironment",
    summary = "Copy an environment's variables into a new environment",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("env" = String, Path, description = "Source environment name"),
    ),
    request_body(content = Object, description = "New environment name", content_type = "application/json"),
    responses(
        (status = 200, description = "Duplicated", content_type = "application/json", body = config::meta::synthetics_variables::SyntheticsEnvironmentView),
        (status = 400, description = "Invalid",    content_type = "application/json", body = Object),
        (status = 409, description = "A variable or environment with that name already exists", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false})),
        ("x-o2-ratelimit" = json!({"module": "Synthetics", "operation": "create"}))
    )
)]
pub async fn duplicate_synthetics_environment(
    Path((org_id, env)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    Json(body): Json<DuplicateEnvironmentBody>,
) -> Response {
    // OSS has no per-request identity to attribute a write to.
    #[cfg(feature = "enterprise")]
    let created_by = user_email.user_id.clone();
    #[cfg(not(feature = "enterprise"))]
    let created_by = String::new();

    // Reading the source needs its GET; creating the copy needs what `POST /environments` needs.
    let source = match authorized_environment(&org_id, &env, &created_by, "GET").await {
        Ok(record) => record,
        Err(response) => return response,
    };
    #[cfg(feature = "enterprise")]
    if let Err(res) = openobserve_core::authz::unavailable::require_permission(
        openobserve_core::auth::try_check_permissions(
            &org_id,
            &org_id,
            &user_email.user_id,
            ENVIRONMENT_RESOURCE,
            "POST",
            None,
            true,
            false,
            true,
        )
        .await,
        "Forbidden: no permission to create environments",
    ) {
        return res;
    }

    match openobserve_synthetics::service::duplicate_environment(
        &org_id,
        &source.id,
        &body.name,
        &created_by,
    )
    .await
    {
        Ok(view) => MetaHttpResponse::json(view),
        Err(e) => update_error(e),
    }
}

#[utoipa::path(
    post,
    path = "/{org_id}/synthetics/environments/_resync",
    context_path = "/api",
    tag = "Synthetics",
    operation_id = "ResyncSyntheticsEnvironments",
    summary = "Publish every environment and variable of the org to the other regions again",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    responses(
        (status = 200, description = "Counts of what was enqueued, and environments whose batch failed", content_type = "application/json", body = openobserve_synthetics::service::ResyncSummary),
        (status = 400, description = "Super cluster is not enabled", content_type = "application/json", body = Object),
        (status = 500, description = "Error", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false})),
        ("x-o2-ratelimit" = json!({"module": "Synthetics", "operation": "create"}))
    )
)]
pub async fn resync_synthetics_environments(Path(org_id): Path<String>) -> Response {
    match openobserve_synthetics::service::resync_environments(&org_id).await {
        Ok(summary) => MetaHttpResponse::json(summary),
        Err(e) => resync_error(e),
    }
}

/// 400 when this node has no other region to send to; any other failure is a 500.
fn resync_error(error: anyhow::Error) -> Response {
    if error.downcast_ref::<ResyncUnavailable>().is_some() {
        MetaHttpResponse::bad_request(error)
    } else {
        variables_error("resync_environments", error)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(name: &str, is_global: bool) -> SyntheticsEnvironmentView {
        SyntheticsEnvironmentView {
            id: format!("id-{name}"),
            name: name.into(),
            is_global,
            ..Default::default()
        }
    }

    #[test]
    fn a_rename_blocked_by_references_is_a_conflict_like_a_delete() {
        let in_use = update_error(UsageConflict("referenced".to_string()).into());
        assert_eq!(in_use.status(), StatusCode::CONFLICT);
        let taken = update_error(NameConflict("variable 'URL' already exists".to_string()).into());
        assert_eq!(taken.status(), StatusCode::CONFLICT);
        let invalid = update_error(anyhow::anyhow!("name: invalid"));
        assert_eq!(invalid.status(), StatusCode::BAD_REQUEST);
    }

    #[test]
    fn every_write_handler_routes_errors_through_the_shared_mapper() {
        let source = include_str!("variables.rs");
        let tests = source.find("#[cfg(test)]").unwrap();
        let inline = source[..tests].matches("bad_request(e)").count();
        assert_eq!(inline, 0, "{inline} handler(s) still map errors inline");
    }

    #[test]
    fn a_resync_without_super_cluster_is_a_bad_request() {
        assert_eq!(
            resync_error(ResyncUnavailable.into()).status(),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            resync_error(anyhow::anyhow!("db down")).status(),
            StatusCode::INTERNAL_SERVER_ERROR
        );
    }

    #[test]
    fn an_environment_the_caller_cannot_get_is_dropped_but_global_stays() {
        let envs = vec![
            env("global", true),
            env("staging", false),
            env("production", false),
        ];
        let readable = HashSet::from(["id-staging".to_string()]);
        let names: Vec<String> = readable_environments(envs, &readable)
            .into_iter()
            .map(|e| e.name)
            .collect();
        assert_eq!(names, ["global", "staging"]);
    }

    #[test]
    fn an_environment_check_answers_ok_403_or_503() {
        use openobserve_core::authz::unavailable::{AUTHZ_HEADER, UnavailableReason};

        assert!(environment_access(Ok(true), "staging").is_ok());
        let denied = environment_access(Ok(false), "staging").unwrap_err();
        assert_eq!(denied.status(), StatusCode::FORBIDDEN);
        let outage =
            environment_access(Err(UnavailableReason::Timeout.into()), "staging").unwrap_err();
        assert_eq!(outage.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(outage.headers()[AUTHZ_HEADER], "unavailable");
    }
}
