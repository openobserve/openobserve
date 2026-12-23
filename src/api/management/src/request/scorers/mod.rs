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

use axum::{
    extract::{Path, Query},
    response::Response,
};
use db::authz::{remove_ownership, set_ownership};
#[cfg(feature = "enterprise")]
use o2_enterprise::enterprise::secret_store::SecretError;
#[cfg(feature = "enterprise")]
use openobserve_api_common::extractors::Headers;
#[cfg(feature = "enterprise")]
use openobserve_core::{
    auth::{
        ReadCheck, UserEmail, UserReads, is_ofga_object_visible, try_check_permissions,
        try_first_unreadable,
    },
    authz::unavailable::{
        AuthzUnavailable, SITE_PERMISSION_CHECK, list_error_response, unavailable_response,
        writable_ids,
    },
};

use crate::{
    common::meta::{authz::Authz, http::HttpResponse as MetaHttpResponse},
    models::scorers::{
        ListScorerVersionsResponseBody, ListScorersQuery, ListScorersResponseBody,
        LlmJudgeOutputSchemaRequestBody, LlmJudgeOutputSchemaResponseBody, ScorerRequestBody,
        ScorerResponseBody, ScorerTestRequestBody, ScorerTestResponseBody, ScorerUpdateRequestBody,
    },
    service::llm_evaluations::scorers::{
        llm_judge::ScoreConfigInfo,
        registry::{self as scorers, ScorerError},
        schema_derivation::derive_output_schema,
    },
};

/// Most scorers one request may name; each costs a permission check before anything runs.
pub(crate) const MAX_SCORERS_PER_REQUEST: usize = 50;

/// A provider read refused by the scorer rules, or unanswered because OpenFGA is unavailable.
#[cfg(feature = "enterprise")]
enum ProviderReadError {
    Scorer(ScorerError),
    Unavailable(AuthzUnavailable),
}

#[cfg(feature = "enterprise")]
impl ProviderReadError {
    fn into_response(self) -> Response {
        match self {
            Self::Scorer(err) => scorer_error_response(err),
            Self::Unavailable(err) => unavailable_response(SITE_PERMISSION_CHECK, err),
        }
    }
}

#[cfg(feature = "enterprise")]
impl From<ScorerError> for ProviderReadError {
    fn from(err: ScorerError) -> Self {
        Self::Scorer(err)
    }
}

fn scorer_error_response(value: ScorerError) -> Response {
    match value {
        ScorerError::InfraError(err) => {
            log::error!("[Scorer] internal error: {err}");
            MetaHttpResponse::internal_error("Internal server error")
        }
        ScorerError::MissingName => MetaHttpResponse::bad_request("Scorer name cannot be empty"),
        ScorerError::NotFound => MetaHttpResponse::not_found("Scorer not found"),
        ScorerError::ProviderNotFound(_) => MetaHttpResponse::not_found(value),
        ScorerError::ProviderNotReadable(_) => MetaHttpResponse::forbidden(value),
        ScorerError::InvalidScorerType(_)
        | ScorerError::ScorerTypeImmutable
        | ScorerError::ProducesScoreConfigIdImmutable
        | ScorerError::ScoreConfigVersionNotFound
        | ScorerError::InvalidOutputSchema(_)
        | ScorerError::InvalidProviderConfig(_)
        | ScorerError::InvalidCodeSignature => MetaHttpResponse::bad_request(value),
        ScorerError::DuplicateName => MetaHttpResponse::conflict(value),
        ScorerError::InUseByEvalJob => MetaHttpResponse::conflict(value),
        ScorerError::SecretRef(code) => {
            openobserve_core::http::secret_ref_response(code.as_str(), &value.to_string())
        }
    }
}

/// Remote scorer credentials stay with those who may change the scorer.
async fn redact_unwritable(
    org_id: &str,
    user_id: &str,
    scorers: &mut [ScorerResponseBody],
) -> Result<(), AuthzUnavailable> {
    let ids: Vec<String> = scorers
        .iter()
        .filter(|s| s.has_credentials())
        .map(|s| s.entity_id.clone())
        .collect();
    let every = try_check_permissions(
        org_id, org_id, user_id, "scorers", "PUT", None, true, false, false,
    );
    let writable = writable_ids(ids, every, |id| async move {
        try_check_permissions(
            &id, org_id, user_id, "scorers", "PUT", None, false, false, true,
        )
        .await
    })
    .await?;
    let Some(writable) = writable else {
        return Ok(());
    };
    for scorer in scorers
        .iter_mut()
        .filter(|s| s.has_credentials() && !writable.contains(&s.entity_id))
    {
        scorer.redact_credentials();
    }
    Ok(())
}

/// ListScorers
#[utoipa::path(
    get,
    path = "/{org_id}/scorers",
    context_path = "/api",
    tag = "Scorers",
    operation_id = "ListScorers",
    summary = "List scorers",
    description = "Lists scorers in the organization. Filterable by scorer_type query parameter.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("scorerType" = Option<String>, Query, description = "Filter by scorer_type (llm_judge, remote or code)"),
    ),
    responses(
        (status = 200, body = inline(ListScorersResponseBody)),
    ),
    extensions(("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})), 
        ("x-o2-ratelimit" = json!({"module": "Scorers", "operation": "list"})),
    ),
)]
pub async fn list_scorers(
    Path(org_id): Path<String>,
    Query(query): Query<ListScorersQuery>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    let permitted_objects = {
        match openobserve_api_common::auth::validator::list_objects_for_user(
            &org_id,
            &user_email.user_id,
            "GET",
            "scorer",
        )
        .await
        {
            Ok(list) => list,
            Err(e) => return list_error_response(&e),
        }
    };
    match scorers::list_scorers(&org_id, query.scorer_type.as_ref()).await {
        Ok(list) => {
            let list: Vec<infra::table::scorers::Scorer> = list
                .into_iter()
                .filter(|scorer| {
                    is_ofga_object_visible(
                        &org_id,
                        "scorer",
                        &scorer.entity_id,
                        permitted_objects.as_deref(),
                    )
                })
                .collect();
            let mut body: ListScorersResponseBody = list.into();
            if let Err(err) = redact_unwritable(&org_id, &user_email.user_id, &mut body.list).await
            {
                return unavailable_response(SITE_PERMISSION_CHECK, err);
            }
            MetaHttpResponse::json(body)
        }
        Err(err) => scorer_error_response(err),
    }
}

/// CreateScorer
#[utoipa::path(
    post,
    path = "/{org_id}/scorers",
    context_path = "/api",
    tag = "Scorers",
    operation_id = "CreateScorer",
    summary = "Create scorer (v1)",
    description = "Creates a new scorer at version 1.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    request_body(content = inline(ScorerRequestBody), description = "Scorer payload"),
    responses(
        (status = 200, body = inline(ScorerResponseBody)),
        (status = 400, description = "Bad Request", body = ()),
        (status = 403, description = "Provider not accessible", body = ()),
        (status = 404, description = "Provider not found", body = ()),
        (status = 409, description = "Conflict", body = ()),
    ),
    extensions(("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false})), 
        ("x-o2-ratelimit" = json!({"module": "Scorers", "operation": "create"})),
    ),
)]
pub async fn create_scorer(
    Path(org_id): Path<String>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    axum::Json(body): axum::Json<ScorerRequestBody>,
) -> Response {
    let scorer: infra::table::scorers::Scorer = body.into();
    #[cfg(feature = "enterprise")]
    if let Err(err) = require_provider_read(&org_id, &user_email.user_id, &scorer).await {
        return err.into_response();
    }
    match scorers::save_scorer(&org_id, &user_email.user_id, scorer).await {
        Ok(s) => {
            set_ownership(&org_id, "scorers", Authz::new(&s.entity_id)).await;
            let resp: ScorerResponseBody = s.into();
            MetaHttpResponse::json(resp)
        }
        Err(err) => scorer_error_response(err),
    }
}

/// GetScorer
#[utoipa::path(
    get,
    path = "/{org_id}/scorers/{entity_id}",
    context_path = "/api",
    tag = "Scorers",
    operation_id = "GetScorer",
    summary = "Get latest scorer by entity id",
    description = "Retrieves the latest active version of a scorer by stable entity id.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("entity_id" = String, Path, description = "Scorer stable entity id"),
    ),
    responses(
        (status = 200, body = inline(ScorerResponseBody)),
        (status = 404, description = "Not Found", body = ()),
    ),
    extensions(("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})), 
        ("x-o2-ratelimit" = json!({"module": "Scorers", "operation": "get"})),
    ),
)]
pub async fn get_scorer(
    Path((org_id, entity_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    match scorers::get_scorer(&org_id, &entity_id).await {
        Ok(s) => {
            let mut resp: ScorerResponseBody = s.into();
            if let Err(err) = redact_unwritable(
                &org_id,
                &user_email.user_id,
                std::slice::from_mut(&mut resp),
            )
            .await
            {
                return unavailable_response(SITE_PERMISSION_CHECK, err);
            }
            MetaHttpResponse::json(resp)
        }
        Err(err) => scorer_error_response(err),
    }
}

/// ListScorerVersions
#[utoipa::path(
    get,
    path = "/{org_id}/scorers/{entity_id}/versions",
    context_path = "/api",
    tag = "Scorers",
    operation_id = "ListScorerVersions",
    summary = "List all versions of a scorer",
    description = "Lists every historical version of a scorer by stable entity id, ordered by version descending.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("entity_id" = String, Path, description = "Scorer stable entity id"),
    ),
    responses(
        (status = 200, body = inline(ListScorerVersionsResponseBody)),
    ),
    extensions(("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})), 
        ("x-o2-ratelimit" = json!({"module": "Scorers", "operation": "list"})),
    ),
)]
pub async fn list_scorer_versions(
    Path((org_id, entity_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    match scorers::get_scorer_versions(&org_id, &entity_id).await {
        Ok(versions) => {
            let mut body: ListScorerVersionsResponseBody = versions.into();
            if let Err(err) =
                redact_unwritable(&org_id, &user_email.user_id, &mut body.versions).await
            {
                return unavailable_response(SITE_PERMISSION_CHECK, err);
            }
            MetaHttpResponse::json(body)
        }
        Err(err) => scorer_error_response(err),
    }
}

/// UpdateScorer
#[utoipa::path(
    put,
    path = "/{org_id}/scorers/{entity_id}",
    context_path = "/api",
    tag = "Scorers",
    operation_id = "UpdateScorer",
    summary = "Update scorer (version bump)",
    description = "Creates a new immutable version of the scorer. scorer_type and produces_score_config_id are immutable across versions.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("entity_id" = String, Path, description = "Scorer stable entity id"),
    ),
    request_body(content = inline(ScorerUpdateRequestBody), description = "Scorer payload"),
    responses(
        (status = 200, body = inline(ScorerResponseBody)),
        (status = 403, description = "Provider not accessible", body = ()),
        (status = 404, description = "Scorer or provider not found", body = ()),
    ),
    extensions(("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false})), 
        ("x-o2-ratelimit" = json!({"module": "Scorers", "operation": "update"})),
    ),
)]
pub async fn update_scorer(
    Path((org_id, entity_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    axum::Json(body): axum::Json<ScorerUpdateRequestBody>,
) -> Response {
    let scorer: infra::table::scorers::Scorer = body.into();
    #[cfg(feature = "enterprise")]
    if let Err(err) =
        require_changed_provider_read(&org_id, &user_email.user_id, &entity_id, &scorer).await
    {
        return err.into_response();
    }
    match scorers::update_scorer(&org_id, &user_email.user_id, &entity_id, scorer).await {
        Ok(s) => {
            let resp: ScorerResponseBody = s.into();
            MetaHttpResponse::json(resp)
        }
        Err(err) => scorer_error_response(err),
    }
}

/// DeleteScorer
#[utoipa::path(
    delete,
    path = "/{org_id}/scorers/{entity_id}",
    context_path = "/api",
    tag = "Scorers",
    operation_id = "DeleteScorer",
    summary = "Deactivate scorer",
    description = "Soft-deletes the scorer by deactivating all its versions.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("entity_id" = String, Path, description = "Scorer stable entity id"),
    ),
    responses(
        (status = 200, description = "Deactivated", content_type = "application/json", body = inline(MetaHttpResponse)),
        (status = 404, description = "Not Found", body = ()),
        (status = 409, description = "Conflict", body = ()),
    ),
    extensions(("x-o2-mcp" = json!({"enabled": true, "requires_confirmation": true, "readOnlyHint": false})), 
        ("x-o2-ratelimit" = json!({"module": "Scorers", "operation": "delete"})),
    ),
)]
pub async fn delete_scorer(Path((org_id, entity_id)): Path<(String, String)>) -> Response {
    match scorers::delete_scorer(&org_id, &entity_id).await {
        Ok(()) => {
            remove_ownership(&org_id, "scorers", Authz::new(&entity_id)).await;
            MetaHttpResponse::ok("Scorer deactivated")
        }
        Err(err) => scorer_error_response(err),
    }
}

/// TestScorer
#[utoipa::path(
    post,
    path = "/{org_id}/scorers/test",
    context_path = "/api",
    tag = "Scorers",
    operation_id = "TestScorer",
    summary = "Test-run a scorer",
    description = "Tests an inline scorer config with provided input variable values. Runs the scorer synchronously and returns the evaluation result.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    request_body(content = inline(ScorerTestRequestBody), description = "Template and input variables to evaluate"),
    responses(
        (status = 200, body = inline(ScorerTestResponseBody)),
        (status = 400, description = "Bad Request", body = ()),
        (status = 403, description = "Provider not accessible", body = ()),
        (status = 404, description = "Not Found", body = ()),
    ),
    extensions(("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false})), 
        ("x-o2-ratelimit" = json!({"module": "Scorers", "operation": "create"})),
    ),
)]
pub async fn test_scorer(
    Path(org_id): Path<String>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    axum::Json(body): axum::Json<ScorerTestRequestBody>,
) -> Response {
    if let Some(entity_id) = test_entity_id(&body) {
        let answer = (UserReads {
            org_id: &org_id,
            user_id: &user_email.user_id,
        })
        .try_can_read("scorers", entity_id)
        .await;
        if let Err(resp) = openobserve_core::authz::unavailable::require_permission(
            answer,
            "Not allowed to use this scorer",
        ) {
            return resp;
        }
    }
    match run_scorer_test(&org_id, &user_email.user_id, &body).await {
        Ok(resp) => MetaHttpResponse::json(resp),
        Err(err) => err.into_response(),
    }
}

/// PreviewLlmJudgeOutputSchema
#[utoipa::path(
    post,
    path = "/{org_id}/scorers/llm_judge/output_schema",
    context_path = "/api",
    tag = "Scorers",
    operation_id = "PreviewLlmJudgeOutputSchema",
    summary = "Preview derived LLM Judge output schema",
    description = "Derives the LLM Judge structured output schema from the selected score config and extra metadata fields.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    request_body(content = inline(LlmJudgeOutputSchemaRequestBody), description = "Schema derivation inputs"),
    responses(
        (status = 200, body = inline(LlmJudgeOutputSchemaResponseBody)),
        (status = 400, description = "Bad Request", body = ()),
    ),
    extensions(("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})), 
        ("x-o2-ratelimit" = json!({"module": "Scorers", "operation": "create"})),
    ),
)]
pub async fn preview_llm_judge_output_schema(
    Path(org_id): Path<String>,
    axum::Json(body): axum::Json<LlmJudgeOutputSchemaRequestBody>,
) -> Response {
    match derive_llm_judge_output_schema(&org_id, &body).await {
        Ok(output_schema) => {
            MetaHttpResponse::json(LlmJudgeOutputSchemaResponseBody { output_schema })
        }
        Err(err) => scorer_error_response(err),
    }
}

/// The provider each LLM-judge scorer calls.
pub(crate) fn judge_provider_ids(
    scorers: &[infra::table::scorers::Scorer],
) -> impl Iterator<Item = &str> {
    scorers
        .iter()
        .filter(|scorer| scorer.scorer_type == infra::table::scorers::ScorerType::LlmJudge)
        .filter_map(|scorer| scorer.params.get("provider_id")?.as_str())
        .map(str::trim)
        .filter(|id| !id.is_empty())
}

/// Scorers are loaded only after every named object is readable, then their providers are checked.
#[cfg(feature = "enterprise")]
pub(crate) async fn authorize_references(
    objects: &[(&'static str, &str)],
    reads: &(impl ReadCheck + Sync),
    scorer_definitions: impl Future<Output = Result<Vec<infra::table::scorers::Scorer>, Response>>,
) -> Result<(), Response> {
    let outage = |err| unavailable_response(SITE_PERMISSION_CHECK, err);
    if try_first_unreadable(objects, reads)
        .await
        .map_err(outage)?
        .is_some()
    {
        return Err(MetaHttpResponse::forbidden("Unauthorized Access"));
    }
    let definitions = scorer_definitions.await?;
    let providers: Vec<_> = judge_provider_ids(&definitions)
        .map(|id| ("providers", id))
        .collect();
    if try_first_unreadable(&providers, reads)
        .await
        .map_err(outage)?
        .is_some()
    {
        return Err(MetaHttpResponse::forbidden("Unauthorized Access"));
    }
    Ok(())
}

#[cfg(feature = "enterprise")]
async fn require_provider_read(
    org_id: &str,
    user_id: &str,
    scorer: &infra::table::scorers::Scorer,
) -> Result<(), ProviderReadError> {
    let providers: Vec<_> = judge_provider_ids(std::slice::from_ref(scorer))
        .map(|id| ("providers", id))
        .collect();
    match try_first_unreadable(&providers, &UserReads { org_id, user_id }).await {
        Ok(Some((_, id))) => Err(ScorerError::ProviderNotReadable(id.to_string()).into()),
        Ok(None) => Ok(()),
        Err(e) => Err(ProviderReadError::Unavailable(e)),
    }
}

/// A new version that keeps its provider needs no read on it; rebinding does.
#[cfg(feature = "enterprise")]
async fn require_changed_provider_read(
    org_id: &str,
    user_id: &str,
    entity_id: &str,
    incoming: &infra::table::scorers::Scorer,
) -> Result<(), ProviderReadError> {
    let existing = match scorers::get_scorer(org_id, entity_id).await {
        Ok(existing) => Some(existing),
        Err(ScorerError::NotFound) => None,
        Err(err) => return Err(err.into()),
    };
    let unchanged = existing.as_ref().is_some_and(|existing| {
        judge_provider_ids(std::slice::from_ref(existing))
            .eq(judge_provider_ids(std::slice::from_ref(incoming)))
    });
    if unchanged {
        return Ok(());
    }
    require_provider_read(org_id, user_id, incoming).await
}

async fn derive_llm_judge_output_schema(
    org_id: &str,
    body: &LlmJudgeOutputSchemaRequestBody,
) -> Result<serde_json::Value, ScorerError> {
    let score_config = score_config_info_for_schema_request(org_id, body).await?;
    let schema = derive_output_schema(
        score_config.data_type,
        score_config.numeric_range.as_ref(),
        score_config.categories.as_ref(),
        &body.extra_metadata_fields,
        body.include_reasoning.unwrap_or(true),
    )
    .map_err(|err| ScorerError::InvalidOutputSchema(err.to_string()))?;

    Ok(schema.json_schema)
}

async fn score_config_info_for_schema_request(
    org_id: &str,
    body: &LlmJudgeOutputSchemaRequestBody,
) -> Result<ScoreConfigInfo, ScorerError> {
    let Some(entity_id) = body
        .produces_score_config_id
        .as_deref()
        .filter(|id| !id.is_empty())
    else {
        return Ok(ScoreConfigInfo::default());
    };

    let score_config = match body.produces_score_config_version {
        Some(version) => {
            infra::table::score_configs::get_by_entity_id_and_version(org_id, entity_id, version)
                .await?
        }
        None => infra::table::score_configs::get_by_entity_id(org_id, entity_id).await?,
    };

    score_config
        .as_ref()
        .map(ScoreConfigInfo::from)
        .ok_or(ScorerError::ScoreConfigVersionNotFound)
}

fn scorer_for_test(
    org_id: &str,
    body: &ScorerTestRequestBody,
) -> Result<infra::table::scorers::Scorer, ScorerError> {
    let mut scorer: infra::table::scorers::Scorer = ScorerRequestBody {
        name: body.name.clone(),
        description: body.description.clone(),
        scorer: body.scorer.clone(),
    }
    .into();

    scorer.name = scorer.name.trim().to_string();
    if scorer.name.is_empty() {
        return Err(ScorerError::MissingName);
    }

    let entity_id = test_entity_id(body).unwrap_or("test_scorer");
    scorer.id = entity_id.to_string();
    scorer.entity_id = entity_id.to_string();
    scorer.org_id = org_id.to_string();
    scorer.version = 1;
    scorer.is_active = true;
    Ok(scorer)
}

/// The saved scorer a test names, if any; its refs are checked against that scorer's stored ones.
fn test_entity_id(body: &ScorerTestRequestBody) -> Option<&str> {
    body.entity_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
}

async fn score_config_info_for_test_scorer(
    org_id: &str,
    scorer: &mut infra::table::scorers::Scorer,
) -> Result<Option<ScoreConfigInfo>, ScorerError> {
    let Some(entity_id) = scorer
        .produces_score_config_id
        .as_deref()
        .filter(|id| !id.is_empty())
    else {
        return Ok(None);
    };

    let score_config = match scorer.produces_score_config_version {
        Some(version) => {
            infra::table::score_configs::get_by_entity_id_and_version(org_id, entity_id, version)
                .await?
        }
        None => infra::table::score_configs::get_by_entity_id(org_id, entity_id).await?,
    }
    .ok_or(ScorerError::ScoreConfigVersionNotFound)?;

    scorer.produces_score_config_version = Some(score_config.version);
    Ok(Some(ScoreConfigInfo::from(&score_config)))
}

async fn run_scorer_test(
    org_id: &str,
    user_id: &str,
    body: &ScorerTestRequestBody,
) -> Result<ScorerTestResponseBody, ProviderReadError> {
    use std::collections::HashMap;

    let mut scorer = scorer_for_test(org_id, body)?;
    require_provider_read(org_id, user_id, &scorer).await?;
    let score_config_info = score_config_info_for_test_scorer(org_id, &mut scorer).await?;

    let mut attrs: HashMap<String, serde_json::Value> = HashMap::new();
    if let Some(obj) = body.input_variables.as_object() {
        for (k, v) in obj {
            attrs.insert(k.clone(), v.clone());
        }
    }

    let start = std::time::Instant::now();

    match &scorer.scorer_type {
        infra::table::scorers::ScorerType::LlmJudge => {
            // Admins pass the read check, so this is what keeps another org's provider out.
            scorers::validate_llm_judge_provider_model(org_id, &scorer).await?;
            let prepared =
                openobserve_core::llm_evaluations::prepared_scorers::PreparedLlmJudgeScorer::prepare_with_score_config_info(
                    org_id,
                    &scorer,
                    score_config_info,
                )
                .await
                .map_err(judge_prepare_error)?;

            match prepared.run(&attrs).await {
                Ok(output) => {
                    let latency = start.elapsed();
                    Ok(ScorerTestResponseBody {
                        success: true,
                        value_numeric: output.value_numeric,
                        value_categorical: output.value_categorical,
                        value_boolean: output.value_boolean,
                        reasoning: output.reasoning,
                        raw_response: Some(output.raw_response),
                        model_used: Some(output.model_used),
                        latency_ms: latency.as_millis() as i64,
                        prompt_tokens: output.prompt_tokens,
                        completion_tokens: output.completion_tokens,
                        total_tokens: output.total_tokens,
                        error: None,
                        metadata: output.metadata,
                    })
                }
                Err(e) => {
                    let latency = start.elapsed();
                    log::warn!("[Scorer] org {org_id}: LLM judge test failed: {e}");
                    Ok(ScorerTestResponseBody {
                        success: false,
                        latency_ms: latency.as_millis() as i64,
                        error: Some(judge_test_error(&e)),
                        ..Default::default()
                    })
                }
            }
        }
        infra::table::scorers::ScorerType::Code => {
            let prepared =
                openobserve_core::llm_evaluations::prepared_scorers::PreparedCodeScorer::prepare(
                    org_id, &scorer,
                )
                .await
                .map_err(|e| {
                    ScorerError::InfraError(infra::errors::Error::Message(e.to_string()))
                })?;

            // Runs in the sandbox, so it calls no provider and costs nothing.
            let result = prepared.run(&attrs).await;
            let latency_ms = start.elapsed().as_millis() as i64;
            Ok(match result {
                Ok(output) => ScorerTestResponseBody {
                    success: true,
                    value_numeric: output.value_numeric,
                    value_categorical: output.value_categorical,
                    value_boolean: output.value_boolean,
                    raw_response: Some(output.raw_response),
                    latency_ms,
                    ..Default::default()
                },
                Err(e) => ScorerTestResponseBody {
                    success: false,
                    latency_ms,
                    error: Some(format!("{e}")),
                    ..Default::default()
                },
            })
        }
        infra::table::scorers::ScorerType::Remote => {
            openobserve_core::llm_evaluations::scorers::secret_refs::validate_unsaved(
                org_id, user_id, &scorer,
            )
            .await
            .map_err(ScorerError::SecretRef)?;
            let remote_cfg =
                openobserve_core::llm_evaluations::prepared_scorers::PreparedRemoteScorer::prepare(
                    org_id, &scorer,
                )
                .await
                // Prepare only validates the inline config, so its errors are the caller's.
                .map_err(|e| match e.downcast_ref::<SecretError>() {
                    Some(code) => ScorerError::SecretRef(*code),
                    None => ScorerError::InvalidProviderConfig(e.to_string()),
                })?;

            match remote_cfg.run(&attrs).await {
                Ok(output) => {
                    let latency = start.elapsed();
                    Ok(ScorerTestResponseBody {
                        success: true,
                        value_numeric: output.value.as_f64(),
                        value_categorical: output.value.as_str().map(|s| s.to_string()),
                        value_boolean: output.value.as_bool(),
                        reasoning: output.reasoning,
                        raw_response: None,
                        model_used: None,
                        latency_ms: latency.as_millis() as i64,
                        prompt_tokens: None,
                        completion_tokens: None,
                        total_tokens: None,
                        error: None,
                        metadata: output.metadata,
                    })
                }
                Err(e) => {
                    let latency = start.elapsed();
                    log::warn!("[Scorer] org {org_id}: remote scorer test failed: {e}");
                    Ok(ScorerTestResponseBody {
                        success: false,
                        latency_ms: latency.as_millis() as i64,
                        error: Some(remote_scorer_test_error(&e)),
                        ..Default::default()
                    })
                }
            }
        }
    }
}

/// Prepare resolves the provider key ref, so a refused ref keeps its store code.
fn judge_prepare_error(error: anyhow::Error) -> ScorerError {
    match error.downcast_ref::<SecretError>() {
        Some(code) => ScorerError::SecretRef(*code),
        None => ScorerError::InfraError(infra::errors::Error::Message(error.to_string())),
    }
}

/// A failed LLM judge test's error by failure class, as the provider's own text can echo its body.
fn judge_test_error(error: &anyhow::Error) -> String {
    use o2_enterprise::enterprise::llm_evaluations::error_kind::EvalErrorKind;
    let kind = EvalErrorKind::classify(error);
    if let Some(message) = failure_class_error(kind, "provider") {
        return message;
    }
    match kind {
        EvalErrorKind::ParseError => "The provider's answer could not be read as a score",
        _ => "Scoring failed. Check the provider settings.",
    }
    .to_string()
}

/// A failed remote scorer test's error by error type and kind, never the endpoint's text.
fn remote_scorer_test_error(error: &anyhow::Error) -> String {
    use infra::outbound_http::OutboundError;
    use o2_enterprise::enterprise::llm_evaluations::error_kind::EvalErrorKind;
    let outbound = error
        .chain()
        .find_map(|cause| cause.downcast_ref::<OutboundError>());
    let unreached = match outbound {
        // Our own URL and header rule text, never the endpoint's answer.
        Some(OutboundError::Policy(message)) => return message.clone(),
        Some(OutboundError::ResponseTooLarge(_) | OutboundError::InvalidResponse(_)) => {
            return "The scorer endpoint did not return a valid result".to_string();
        }
        Some(OutboundError::Connect(_) | OutboundError::Transport(_)) => true,
        Some(OutboundError::Timeout) => false,
        None => error.chain().any(|cause| cause.is::<reqwest::Error>()),
    };
    let kind = EvalErrorKind::classify(error);
    if let Some(message) = failure_class_error(kind, "scorer endpoint") {
        return message;
    }
    match kind {
        EvalErrorKind::ParseError => "The scorer endpoint did not return a valid result",
        EvalErrorKind::MappingError => "The scorer request template is invalid",
        _ if unreached => "Couldn't reach the scorer endpoint",
        _ => "Scoring failed. Check the scorer settings.",
    }
    .to_string()
}

/// The wording the judge and remote scorer tests share for a failure class of the called service.
fn failure_class_error(
    kind: o2_enterprise::enterprise::llm_evaluations::error_kind::EvalErrorKind,
    service: &str,
) -> Option<String> {
    use o2_enterprise::enterprise::llm_evaluations::error_kind::EvalErrorKind;
    match kind {
        EvalErrorKind::ProviderAuth => Some(format!("The {service} rejected the credentials")),
        EvalErrorKind::RateLimited => Some(format!(
            "The {service} is rate limiting requests; try again later"
        )),
        EvalErrorKind::Timeout => Some(format!("The {service} did not respond in time")),
        EvalErrorKind::Provider5xx => Some(format!("The {service} failed to answer")),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_failed_judge_test_names_the_failure_class_only() {
        use infra::outbound_http::OutboundError;
        use o2_enterprise::enterprise::llm_evaluations::error_kind::{
            ClassifiedError, EvalErrorKind,
        };
        let status = |code| anyhow::Error::new(ClassifiedError::http_status(code, "remote-body"));
        let kind = |kind| anyhow::Error::new(ClassifiedError::new(kind, "remote-body"));
        let judge: Vec<String> = [
            status(401),
            status(429),
            status(408),
            status(503),
            status(400),
            kind(EvalErrorKind::ParseError),
        ]
        .iter()
        .map(judge_test_error)
        .collect();
        let remote: Vec<String> = [
            status(401),
            status(429),
            status(503),
            kind(EvalErrorKind::ParseError),
            kind(EvalErrorKind::MappingError),
            anyhow::Error::new(OutboundError::Timeout),
            anyhow::Error::new(OutboundError::Connect("remote-body".to_string())),
            anyhow::anyhow!("Remote scorer returned code 'BAD': remote-body"),
        ]
        .iter()
        .map(remote_scorer_test_error)
        .collect();
        for messages in [&judge, &remote] {
            let distinct: std::collections::HashSet<_> = messages.iter().collect();
            assert_eq!(distinct.len(), messages.len(), "{messages:?}");
            assert!(
                !messages.iter().any(|m| m.contains("remote-body")),
                "{messages:?}"
            );
        }
        let policy = anyhow::Error::new(OutboundError::Policy("policy-text".to_string()));
        assert_eq!(remote_scorer_test_error(&policy), "policy-text");
    }

    #[test]
    fn test_scorer_error_conversion() {
        let cases: Vec<(ScorerError, u16)> = vec![
            (ScorerError::MissingName, 400),
            (ScorerError::NotFound, 404),
            (ScorerError::InvalidScorerType("x".to_string()), 400),
            (ScorerError::ScorerTypeImmutable, 400),
            (ScorerError::ProducesScoreConfigIdImmutable, 400),
            (ScorerError::InvalidOutputSchema("bad".to_string()), 400),
            (ScorerError::InvalidProviderConfig("bad".to_string()), 400),
            (ScorerError::ProviderNotFound("p".to_string()), 404),
            (ScorerError::ProviderNotReadable("p".to_string()), 403),
            (ScorerError::InvalidCodeSignature, 400),
            (ScorerError::DuplicateName, 409),
            (ScorerError::InUseByEvalJob, 409),
        ];
        for (err, expected) in cases {
            let resp = scorer_error_response(err);
            assert_eq!(resp.status().as_u16(), expected);
        }
    }

    #[tokio::test]
    async fn a_refused_judge_provider_key_ref_keeps_its_store_code() {
        let refused = scorer_error_response(judge_prepare_error(anyhow::Error::from(
            SecretError::UseDenied,
        )));
        assert_eq!(refused.status().as_u16(), 403);
        let body = axum::body::to_bytes(refused.into_body(), usize::MAX)
            .await
            .unwrap();
        let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(body["secret_error"], "use_denied");
        let other = judge_prepare_error(anyhow::anyhow!("db down"));
        assert_eq!(scorer_error_response(other).status().as_u16(), 500);
    }

    #[tokio::test]
    async fn the_judge_prepare_path_refuses_a_key_ref_with_its_store_code() {
        use o2_enterprise::enterprise::secret_store::test_utils::{
            as_admin, licensed, local_secret, meta_store, unlicensed,
        };
        use openobserve_core::llm_evaluations::prepared_scorers::PreparedLlmJudgeScorer;
        if !meta_store().await {
            return;
        }
        let org = format!("sc_{}", config::ider::ksuid().to_lowercase());
        local_secret(&org, "LLM_KEY", "sk-store-1234").await;
        let provider = infra::table::providers::Provider {
            id: String::new(),
            org_id: org.clone(),
            name: "judge provider".into(),
            provider_type: "openai_compatible".into(),
            endpoint: Some("https://llm.example.com/v1".into()),
            default_model: "gpt-4o".into(),
            available_models: vec!["gpt-4o".into()],
            auth_config: serde_json::json!({"api_key": "{{secrets.LLM_KEY}}"}),
            rate_limits: None,
            is_default: false,
            created_at: 0,
            updated_at: 0,
        };
        let saved = openobserve_core::providers::save_provider(&org, "owner@example.com", provider);
        let saved = licensed(as_admin(saved)).await.expect("an admin save");
        let body: ScorerTestRequestBody = serde_json::from_value(serde_json::json!({
            "name": "probe",
            "scorer": judge(&saved.id),
            "inputVariables": {}
        }))
        .unwrap();
        let scorer = scorer_for_test(&org, &body).unwrap();
        // With the store off, the recorded key ref is refused rather than sent as text.
        let prepared = PreparedLlmJudgeScorer::prepare_with_score_config_info(&org, &scorer, None);
        let Err(error) = unlicensed(prepared).await else {
            panic!("a key ref with the store off must not prepare");
        };
        let refused = scorer_error_response(judge_prepare_error(error));
        assert_eq!(refused.status().as_u16(), 403);
        let body = axum::body::to_bytes(refused.into_body(), usize::MAX)
            .await
            .unwrap();
        let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(body["secret_error"], "store_disabled", "{body}");
    }

    #[test]
    fn test_scorer_error_infra_is_500() {
        let err = ScorerError::InfraError(infra::errors::Error::Message("db".to_string()));
        let resp = scorer_error_response(err);
        assert_eq!(resp.status().as_u16(), 500);
    }

    #[test]
    fn test_scorer_for_test_uses_create_payload_fields() {
        let body: ScorerTestRequestBody = serde_json::from_value(serde_json::json!({
            "name": "draft scorer",
            "scorer": {
                "type": "llm_judge",
                "producesScoreConfigId": "scfg-entity-1",
                "producesScoreConfigVersion": 4,
                "template": "Judge {{input}}",
                "params": {
                    "provider_id": "p1"
                }
            },
            "inputVariables": {
                "input": "hello"
            }
        }))
        .unwrap();

        let scorer = scorer_for_test("org1", &body).unwrap();
        assert_eq!(scorer.entity_id, "test_scorer");
        assert_eq!(scorer.name, "draft scorer");
        assert_eq!(
            scorer.produces_score_config_id.as_deref(),
            Some("scfg-entity-1")
        );
        assert_eq!(scorer.produces_score_config_version, Some(4));
        assert_eq!(scorer.params["provider_id"], "p1");
    }

    #[test]
    fn test_scorer_for_test_validates_against_the_named_saved_scorer() {
        let body = |entity_id: serde_json::Value| -> ScorerTestRequestBody {
            serde_json::from_value(serde_json::json!({
                "name": "saved scorer",
                "scorer": {
                    "type": "remote",
                    "template": "{}",
                    "params": {"endpoint": "https://score.example.com/eval"}
                },
                "inputVariables": {},
                "entityId": entity_id,
            }))
            .unwrap()
        };
        let named = scorer_for_test("org1", &body(serde_json::json!(" scorer-7 "))).unwrap();
        assert_eq!(named.entity_id, "scorer-7");
        assert_eq!(named.id, "scorer-7");
        let blank = scorer_for_test("org1", &body(serde_json::json!(" "))).unwrap();
        assert_eq!(blank.entity_id, "test_scorer");
        let absent = scorer_for_test("org1", &body(serde_json::Value::Null)).unwrap();
        assert_eq!(absent.entity_id, "test_scorer");
    }

    #[test]
    fn test_scorer_for_test_rejects_empty_name() {
        let body: ScorerTestRequestBody = serde_json::from_value(serde_json::json!({
            "name": " ",
            "scorer": {
                "type": "remote",
                "template": "{\"input\": \"{{input}}\"}",
                "params": {
                    "endpoint": "http://localhost:8000/evaluate",
                    "timeout_ms": 60000
                }
            },
            "inputVariables": {
                "input": "hello"
            }
        }))
        .unwrap();

        let err = scorer_for_test("org1", &body).unwrap_err();
        assert!(matches!(err, ScorerError::MissingName));
    }

    fn denied_user() -> Headers<UserEmail> {
        Headers(UserEmail {
            user_id: format!("{}@example.com", config::ider::ksuid()),
        })
    }

    fn judge(provider_id: &str) -> serde_json::Value {
        serde_json::json!({
            "type": "llm_judge",
            "template": "Rate {{output}}",
            "params": {"provider_id": provider_id}
        })
    }

    #[tokio::test]
    async fn testing_a_judge_on_an_unreadable_provider_is_refused() {
        let body: ScorerTestRequestBody = serde_json::from_value(serde_json::json!({
            "name": "probe",
            "scorer": judge("provider-1"),
            "inputVariables": {"output": "hello"}
        }))
        .unwrap();
        let resp = test_scorer(Path("org1".to_string()), denied_user(), axum::Json(body)).await;
        assert_eq!(resp.status().as_u16(), 403);
    }

    #[tokio::test]
    async fn testing_as_an_unreadable_saved_scorer_is_refused() {
        let body: ScorerTestRequestBody = serde_json::from_value(serde_json::json!({
            "name": "probe",
            "scorer": {
                "type": "remote",
                "template": "{}",
                "params": {"endpoint": "https://score.example.com/eval"}
            },
            "inputVariables": {},
            "entityId": "scorer-1"
        }))
        .unwrap();
        let resp = test_scorer(Path("org1".to_string()), denied_user(), axum::Json(body)).await;
        assert_eq!(resp.status().as_u16(), 403);
    }

    #[tokio::test]
    async fn testing_a_remote_scorer_with_an_invalid_endpoint_is_a_bad_request() {
        for endpoint in ["", "/evaluate"] {
            let body: ScorerTestRequestBody = serde_json::from_value(serde_json::json!({
                "name": "default",
                "description": null,
                "scorer": {
                    "type": "remote",
                    "template": "",
                    "params": {"endpoint": endpoint}
                },
                "inputVariables": null
            }))
            .unwrap();
            let resp = test_scorer(Path("org1".to_string()), denied_user(), axum::Json(body)).await;
            assert_eq!(resp.status().as_u16(), 400, "endpoint {endpoint:?}");
        }
    }

    #[tokio::test]
    async fn creating_a_judge_on_an_unreadable_provider_is_refused() {
        let body: ScorerRequestBody = serde_json::from_value(
            serde_json::json!({"name": "judge", "scorer": judge("provider-1")}),
        )
        .unwrap();
        let resp = create_scorer(Path("org1".to_string()), denied_user(), axum::Json(body)).await;
        assert_eq!(resp.status().as_u16(), 403);
    }

    #[tokio::test]
    async fn rebinding_a_judge_needs_read_on_the_new_provider_but_keeping_it_does_not() {
        infra::table::scorers::create_table().await.unwrap();
        let org_id = format!("rebind_{}", config::ider::ksuid());
        let body: ScorerRequestBody = serde_json::from_value(
            serde_json::json!({"name": "judge", "scorer": judge("provider-a")}),
        )
        .unwrap();
        let mut existing: infra::table::scorers::Scorer = body.into();
        existing.id = config::ider::ksuid();
        existing.entity_id = config::ider::ksuid();
        existing.org_id = org_id.clone();
        existing.version = 1;
        existing.is_active = true;
        infra::table::scorers::add(&existing).await.unwrap();

        let user = denied_user().0.user_id;
        let kept = existing.clone();
        assert!(
            require_changed_provider_read(&org_id, &user, &existing.entity_id, &kept)
                .await
                .is_ok()
        );

        let rebound: ScorerUpdateRequestBody =
            serde_json::from_value(serde_json::json!({"scorer": judge("provider-b")})).unwrap();
        let resp = update_scorer(
            Path((org_id.clone(), existing.entity_id.clone())),
            denied_user(),
            axum::Json(rebound),
        )
        .await;
        assert_eq!(resp.status().as_u16(), 403);
        infra::table::scorers::delete_all_by_org(&org_id)
            .await
            .unwrap();
    }
}
