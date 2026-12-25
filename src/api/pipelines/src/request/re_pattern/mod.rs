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
    Json,
    extract::{Path, Query},
    response::Response,
};
use config::meta::audit::{ChangeAction, ObjectType};
use db::authz::{remove_ownership, set_ownership};
use infra::table::re_pattern::PatternEntry;
use openobserve_api_common::{extractors::Headers, request::bulk_change};
use openobserve_core::auth::UserEmail;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::{
    common::meta::{authz::Authz, http::HttpResponse as MetaHttpResponse},
    request::{BulkDeleteRequest, BulkDeleteResponse},
};

#[derive(Clone, Debug, Serialize, Deserialize, ToSchema)]
pub struct PatternCreateRequest {
    name: String,
    description: String,
    pattern: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, ToSchema)]
struct PatternGetResponse {
    id: String,
    name: String,
    description: String,
    pattern: String,
    created_at: i64,
    updated_at: i64,
}

impl From<PatternEntry> for PatternGetResponse {
    fn from(value: PatternEntry) -> Self {
        Self {
            id: value.id,
            name: value.name,
            description: value.description,
            pattern: value.pattern,
            created_at: value.created_at,
            updated_at: value.updated_at,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, ToSchema)]
struct PatternInfo {
    id: String,
    name: String,
    pattern: String,
    description: String,
    created_at: i64,
    updated_at: i64,
}

impl From<PatternEntry> for PatternInfo {
    fn from(value: PatternEntry) -> Self {
        Self {
            id: value.id,
            name: value.name,
            pattern: value.pattern,
            description: value.description,
            created_at: value.created_at,
            updated_at: value.updated_at,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, ToSchema)]
struct PatternListResponse {
    patterns: Vec<PatternInfo>,
}

#[derive(Clone, Debug, Serialize, Deserialize, ToSchema)]
pub struct PatternTestRequest {
    pattern: String,
    test_records: Vec<String>,
    #[serde(default)]
    policy: Option<String>,
}
#[derive(Clone, Debug, Serialize, Deserialize, ToSchema)]
struct PatternTestResponse {
    results: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, ToSchema)]
struct BuiltInPatternsResponse {
    patterns: Vec<openobserve_builtins::github::adapters::BuiltInPatternResponse>,
    last_updated: i64,
    source_url: String,
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct BuiltInPatternsQuery {
    #[serde(default)]
    search: String,
    #[serde(default)]
    tags: Vec<String>,
}

/// Store a re_pattern in db
#[utoipa::path(
    post,
    path = "/{org_id}/re_patterns",
    context_path = "/api",
    operation_id = "SaveRegexPattern",
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    summary = "Create a new regex pattern",
    description = "Stores a new regular expression pattern for log processing and data extraction",
    request_body(
        content = inline(PatternCreateRequest),
        description = "re_pattern to add",
        content_type = "application/json",
    ),
    security(("Authorization" = [])),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = inline(MetaHttpResponse)),
        (status = 400, description = "Invalid request", content_type = "application/json")
    ),
    tag = "RePattern",
    extensions(
        ("x-o2-ratelimit" = json!({"module": "RePatterns", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn save(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    Json(req): Json<PatternCreateRequest>,
) -> Response {
    use infra::table::{re_pattern::PatternEntry, re_pattern_stream_map::PatternPolicy};
    use o2_enterprise::enterprise::re_patterns::PatternManager;

    if req.name.contains(":") {
        return MetaHttpResponse::bad_request("Pattern name cannot have ':' in it");
    }

    let user_id = &user_email.user_id;

    if let Err(e) =
        PatternManager::test_pattern(req.pattern.clone(), "".to_string(), PatternPolicy::Redact)
    {
        return MetaHttpResponse::bad_request(e);
    }

    match db::re_pattern::add(PatternEntry::new(
        &org_id,
        &req.name,
        &req.description,
        &req.pattern,
        user_id,
    ))
    .await
    {
        Ok(entry) => {
            set_ownership(&org_id, "re_patterns", Authz::new(&entry.id)).await;
            config::meta::audit::AuditChange::created(ObjectType::RegexPattern, &entry.id)
                .attach(MetaHttpResponse::ok("Pattern created successfully"))
        }
        Err(e) => MetaHttpResponse::bad_request(e),
    }
}

/// get pattern with given id if present
#[utoipa::path(
    get,
    path = "/{org_id}/re_patterns/{pattern_id}",
    context_path = "/api",
    operation_id = "GetRegexPattern",
    summary = "Get regex pattern by ID",
    description = "Retrieves a specific regex pattern using its unique identifier",
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("pattern_id" = String, Path, description = "id of the pattern to retrieve", example = "12345")
    ),
    security(("Authorization" = [])),
    responses(
        (
            status = 200,
            description = "Pattern info",
            body = inline(PatternGetResponse),
            content_type = "application/json",
        ),
        (status = 404, description = "Pattern not found", content_type = "text/plain")
    ),
    tag = "RePattern",
    extensions(
        ("x-o2-ratelimit" = json!({"module": "RePatterns", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn get(Path((org_id, id)): Path<(String, String)>) -> Response {
    use o2_enterprise::enterprise::re_patterns::get_pattern_manager;

    match get_pattern_manager().await {
        Ok(mgr) if mgr.get_pattern_org(&id).as_deref() == Some(org_id.as_str()) => {}
        Ok(_) => {
            return MetaHttpResponse::not_found(format!("Pattern with id {id} not found"));
        }
        Err(e) => {
            return MetaHttpResponse::internal_error(format!("Cannot get pattern manager : {e:?}"));
        }
    }

    let pattern = match infra::table::re_pattern::get(&id).await {
        Ok(Some(k)) => k,
        Ok(None) => {
            return MetaHttpResponse::not_found(format!("Pattern with id {id} not found"));
        }
        Err(e) => return MetaHttpResponse::internal_error(e),
    };

    let res: PatternGetResponse = pattern.into();
    MetaHttpResponse::json(res)
}

/// list all patterns for given org
#[utoipa::path(
    get,
    path = "/{org_id}/re_patterns",
    context_path = "/api",
    operation_id = "ListRegexPatterns",
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    summary = "List all regex patterns for organization",
    description = "Lists all regex patterns available within the specified organization",
    security(("Authorization" = [])),
    responses(
        (
            status = 200,
            description = "list all patterns in the org",
            body = inline(PatternListResponse),
            content_type = "application/json",
        ),
    ),
    tag = "RePattern",
    extensions(
        ("x-o2-ratelimit" = json!({"module": "RePatterns", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn list(Path(org_id): Path<String>) -> Response {
    let patterns = match infra::table::re_pattern::list_by_org(&org_id).await {
        Ok(list) => list,
        Err(e) => return MetaHttpResponse::internal_error(e),
    };

    let patterns = patterns.into_iter().map(|p| p.into()).collect::<Vec<_>>();

    let res = PatternListResponse { patterns };
    MetaHttpResponse::json(res)
}

/// delete pattern with given id
#[utoipa::path(
    delete,
    path = "/{org_id}/re_patterns/{pattern_id}",
    context_path = "/api",
    operation_id = "DeleteRegexPattern",
    summary = "Delete regex pattern by ID",
    description = "Removes a regex pattern from the system using its identifier",
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("pattern_id" = String, Path, description = "id of the pattern to delete", example = "12345")
    ),
    security(("Authorization" = [])),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = inline(MetaHttpResponse)),
    ),
    tag = "RePattern",
    extensions(
        ("x-o2-ratelimit" = json!({"module": "RePatterns", "operation": "delete"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn delete(Path((org_id, id)): Path<(String, String)>) -> Response {
    use o2_enterprise::enterprise::re_patterns::get_pattern_manager;

    let mgr = match get_pattern_manager().await {
        Ok(m) => m,
        Err(e) => {
            return MetaHttpResponse::internal_error(format!("Cannot get pattern manager : {e:?}"));
        }
    };

    if mgr.get_pattern_org(&id).as_deref() != Some(org_id.as_str()) {
        return MetaHttpResponse::not_found(format!("Pattern with id {id} not found"));
    }
    let pattern_usage = mgr.get_pattern_usage(&id);
    let (pattern_streams, extra) = if pattern_usage.len() > 5 {
        (
            &pattern_usage[0..5],
            format!(" and {} more", pattern_usage.len() - 5),
        )
    } else {
        (&pattern_usage[0..], "".to_string())
    };
    if !pattern_usage.is_empty() {
        return MetaHttpResponse::bad_request(format!(
            "Cannot delete pattern, associated with {pattern_streams:?}{extra}",
        ));
    }
    match db::re_pattern::remove(&org_id, &id).await {
        Ok(_) => {
            remove_ownership(&org_id, "re_patterns", Authz::new(&id)).await;
            MetaHttpResponse::ok("Pattern removed successfully")
        }
        Err(e) => MetaHttpResponse::internal_error(e),
    }
}

/// delete pattern with given id
#[utoipa::path(
    delete,
    path = "/{org_id}/re_patterns/bulk",
    context_path = "/api",
    operation_id = "DeleteRegexPatternsBulk",
    summary = "Delete regex pattern in bulk",
    description = "Removes multiple regex patterns from the system using its identifiers",
    params(
        ("org_id" = String, Path, description = "org id of for the patterns to delete", example = "default")
    ),
    request_body(
        content = BulkDeleteRequest,
        description = "re_patterns to delete",
        content_type = "application/json",
    ),
    security(("Authorization" = [])),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = crate::request::BulkDeleteResponse),
    ),
    tag = "RePattern",
    extensions(
        ("x-o2-ratelimit" = json!({"module": "RePatterns", "operation": "delete"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn delete_bulk(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    Json(req): Json<BulkDeleteRequest>,
) -> Response {
    use o2_enterprise::enterprise::re_patterns::get_pattern_manager;
    use openobserve_core::{auth::try_check_permissions, authz::unavailable::require_permission};

    let user_id = user_email.user_id;
    let mgr = match get_pattern_manager().await {
        Ok(m) => m,
        Err(e) => {
            return MetaHttpResponse::internal_error(
                format!("Cannot get pattern manager : {e:?}",),
            );
        }
    };

    let mut successful = Vec::with_capacity(req.ids.len());
    let mut unsuccessful = Vec::with_capacity(req.ids.len());
    let mut err = None;

    for id in &req.ids {
        let answer = try_check_permissions(
            id,
            &org_id,
            &user_id,
            "re_patterns",
            "DELETE",
            None,
            false,
            false,
            true,
        )
        .await;
        if let Err(res) = require_permission(answer, "Unauthorized Access") {
            return res;
        }

        match mgr.get_pattern_org(id) {
            None => {
                unsuccessful.push(id.to_string());
                err = Some(format!("pattern with id {id} not found in current org"));
                continue;
            }
            Some(v) => {
                if v != org_id {
                    unsuccessful.push(id.to_string());
                    err = Some(format!("pattern with id {id} not found in current org"));
                    continue;
                }
            }
        }

        let pattern_usage = mgr.get_pattern_usage(id);
        let (pattern_streams, extra) = if pattern_usage.len() > 5 {
            (
                &pattern_usage[0..5],
                format!(" and {} more", pattern_usage.len() - 5),
            )
        } else {
            (&pattern_usage[0..], "".to_string())
        };
        if !pattern_usage.is_empty() {
            unsuccessful.push(id.to_string());
            err = Some(format!(
                "Cannot delete pattern, associated with {pattern_streams:?}{extra}"
            ));
        }
    }
    if !unsuccessful.is_empty() {
        return bulk_delete_response(&org_id, successful, unsuccessful, err);
    }

    for id in req.ids {
        match db::re_pattern::remove(&org_id, &id).await {
            Ok(_) => {
                remove_ownership(&org_id, "re_patterns", Authz::new(&id)).await;
                successful.push(id);
            }
            Err(e) => {
                log::error!("error while deleting pattern {org_id}/{id} : {e}");
                unsuccessful.push(id);
                err = Some(e.to_string());
            }
        }
    }

    bulk_delete_response(&org_id, successful, unsuccessful, err)
}

/// update the pattern for given id
#[utoipa::path(
    put,
    path = "/{org_id}/re_patterns/{pattern_id}",
    context_path = "/api",
    operation_id = "UpdateRegexPattern",
    summary = "Update regex pattern by ID",
    description = "Modifies an existing regex pattern's configuration and rules",
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("pattern_id" = String, Path, description = "id of the pattern to update", example = "12345")
    ),
    request_body(
        content = inline(PatternCreateRequest),
        description = "updated pattern data",
        content_type = "application/json",
    ),
    security(("Authorization" = [])),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = inline(MetaHttpResponse)),
        (status = 400, description = "Invalid request", content_type = "application/json"),
        (status = 403, description = "The caller cannot change redaction on every associated stream", content_type = "application/json")
    ),
    tag = "RePattern",
    extensions(
        ("x-o2-ratelimit" = json!({"module": "RePatterns", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn update(
    Path((org_id, id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    Json(req): Json<PatternCreateRequest>,
) -> Response {
    use infra::table::re_pattern_stream_map::PatternPolicy;
    use o2_enterprise::enterprise::re_patterns::{PatternManager, get_pattern_manager};

    match get_pattern_manager().await {
        Ok(mgr) if mgr.get_pattern_org(&id).as_deref() == Some(org_id.as_str()) => {}
        Ok(_) => {
            return MetaHttpResponse::not_found(format!("Pattern with id {id} not found"));
        }
        Err(e) => {
            return MetaHttpResponse::internal_error(format!("Cannot get pattern manager : {e:?}"));
        }
    }

    match PatternManager::test_pattern(req.pattern.clone(), "".to_string(), PatternPolicy::Redact) {
        Ok(_) => {}
        Err(e) => return MetaHttpResponse::bad_request(e),
    }
    if let Err(resp) = guard_pattern_edit(&org_id, &user_email.user_id, &id, &req.pattern).await {
        return resp;
    }

    // we can be fairly certain that in db we have proper json

    match db::re_pattern::update(&id, &req.pattern).await {
        Ok(_) => MetaHttpResponse::ok("Pattern updated successfully"),
        Err(e) => MetaHttpResponse::bad_request(e),
    }
}

/// Store a re_pattern in db
#[utoipa::path(
    post,
    path = "/{org_id}/re_patterns/test",
    context_path = "/api",
    operation_id = "TestRegexPattern",
    summary = "Test regex pattern against sample data",
    description = "Tests a regex pattern against sample input strings to validate pattern matching",
    request_body(
        content = inline(PatternTestRequest),
        description = "re_pattern to test and strings to test against",
        content_type = "application/json",
    ),
    params(("org_id" = String, Path, description = "Organization name")),
    security(("Authorization" = [])),
    responses(
        (
            status = 200,
            description = "array of strings",
            body = inline(PatternTestResponse),
            content_type = "application/json",
        ),
        (status = 400, description = "Invalid request", content_type = "application/json")
    ),
    tag = "RePattern",
    extensions(
        ("x-o2-ratelimit" = json!({"module": "RePatterns", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn test(Json(req): Json<PatternTestRequest>) -> Response {
    use infra::table::re_pattern_stream_map::PatternPolicy;
    use o2_enterprise::enterprise::re_patterns::PatternManager;

    let pattern = req.pattern;
    let inputs = req.test_records;
    // Default to Redact if policy not specified for backward compatibility
    let policy = req.policy.as_deref().unwrap_or("Redact");
    // Strict here: a lossy coercion would preview a redaction the caller did not ask for.
    let policy = match PatternPolicy::parse_strict(policy) {
        Ok(policy) => policy,
        Err(e) => return MetaHttpResponse::bad_request(format!("invalid policy: {e}")),
    };

    let mut ret = Vec::with_capacity(inputs.len());
    for i in inputs {
        match PatternManager::test_pattern(pattern.clone(), i, policy) {
            Ok(v) => {
                ret.push(v);
            }
            Err(e) => {
                return MetaHttpResponse::bad_request(format!(
                    "Error in testing pattern for input : {e}"
                ));
            }
        }
    }

    MetaHttpResponse::json(PatternTestResponse { results: ret })
}

/// Get built-in patterns from GitHub (pyWhat)
#[utoipa::path(
    get,
    path = "/{org_id}/re_patterns/built-in",
    context_path = "/api",
    operation_id = "ListBuiltInRegexPatterns",
    summary = "Get built-in regex patterns from GitHub",
    description = "Fetches curated regex patterns from the pyWhat project on GitHub. Supports search and tag filtering. Each node caches the library for an hour.",
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("search" = Option<String>, Query, description = "Search query to filter patterns by name, description, or tags"),
        ("tags" = Option<Vec<String>>, Query, description = "Filter patterns by specific tags")
    ),
    security(("Authorization" = [])),
    responses(
        (
            status = 200,
            description = "Built-in patterns list",
            body = BuiltInPatternsResponse,
            content_type = "application/json",
        ),
        (status = 500, description = "Failed to fetch patterns", content_type = "application/json")
    ),
    tag = "RePattern",
    extensions(
        ("x-o2-ratelimit" = json!({"module": "RePatterns", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn get_built_in_patterns(
    // _org_id intentionally unused: this endpoint fetches public patterns from GitHub,
    // no per-org resource is accessed, so there is no IDOR risk.
    Path(_org_id): Path<String>,
    Query(query): Query<BuiltInPatternsQuery>,
) -> Response {
    use openobserve_builtins::github::{GITHUB_SERVICE, adapters::PyWhatAdapter};

    let config = config::get_config();
    let source_url = &config.common.regex_patterns_source_url;

    // The shared service holds the per-node cache; a new one per request re-downloads.
    let mut patterns =
        match PyWhatAdapter::fetch_built_in_patterns(&GITHUB_SERVICE, source_url).await {
            Ok(patterns) => patterns,
            Err(e) => {
                log::error!("Failed to fetch built-in patterns: {e}");
                return MetaHttpResponse::internal_error(format!(
                    "Failed to fetch built-in patterns: {e}"
                ));
            }
        };

    // Apply search filter
    if !query.search.is_empty() {
        patterns = PyWhatAdapter::filter_by_search(patterns, &query.search);
    }

    // Apply tag filter
    if !query.tags.is_empty() {
        patterns = PyWhatAdapter::filter_by_tags(patterns, &query.tags);
    }

    let response = BuiltInPatternsResponse {
        patterns,
        last_updated: chrono::Utc::now().timestamp(),
        source_url: source_url.clone(),
    };

    MetaHttpResponse::json(response)
}

/// Every bulk delete answer: one change row per deleted pattern, none on the request row itself.
fn bulk_delete_response(
    org_id: &str,
    successful: Vec<String>,
    unsuccessful: Vec<String>,
    err: Option<String>,
) -> Response {
    let deleted = successful.iter().map(|id| (ObjectType::RegexPattern, id));
    bulk_change(org_id, ChangeAction::Delete, deleted).attach(MetaHttpResponse::json(
        BulkDeleteResponse {
            successful,
            unsuccessful,
            err,
        },
    ))
}

/// A regex change affects every stream using the pattern, including legacy foreign associations.
async fn guard_pattern_edit(
    org_id: &str,
    user_id: &str,
    id: &str,
    new_regex: &str,
) -> Result<(), Response> {
    use axum::response::IntoResponse;
    use infra::table::{re_pattern, re_pattern_stream_map};
    use openobserve_core::authz::unredact::{refuse_unredacting, streams_hidden_by_pattern};

    if db::user::is_root_user(user_id) {
        return Ok(());
    }
    let stored = re_pattern::get_primary(id)
        .await
        .map_err(MetaHttpResponse::internal_error)?;
    if stored.is_none_or(|stored| stored.pattern == new_regex) {
        return Ok(());
    }
    let rows = re_pattern_stream_map::get_by_pattern_id_primary(id)
        .await
        .map_err(MetaHttpResponse::internal_error)?;
    let streams = streams_hidden_by_pattern(org_id, &rows).map_err(IntoResponse::into_response)?;
    refuse_unredacting(org_id, user_id, &streams)
        .await
        .map_err(IntoResponse::into_response)
}

#[cfg(test)]
mod tests {
    use config::meta::audit::AuditChange;
    use infra::table::re_pattern::PatternEntry;

    use super::*;

    #[test]
    fn a_bulk_delete_that_deleted_nothing_leaves_its_request_row_without_an_action() {
        let refused = bulk_delete_response(
            "o1",
            vec![],
            vec!["ghost".to_string()],
            Some("pattern with id ghost not found in current org".to_string()),
        );
        let mark = refused.extensions().get::<AuditChange>();
        assert!(mark.is_some_and(|mark| mark.unchanged && mark.action.is_none()));
    }

    fn make_entry() -> PatternEntry {
        PatternEntry {
            id: "id-1".to_string(),
            org: "myorg".to_string(),
            name: "test-pattern".to_string(),
            description: "a description".to_string(),
            created_by: "alice".to_string(),
            created_at: 1_000_000,
            updated_at: 2_000_000,
            pattern: r"\d+".to_string(),
        }
    }

    #[tokio::test]
    async fn legacy_foreign_association_blocks_regex_edits_without_disclosing_stream() {
        use config::meta::stream::StreamType;
        use infra::table::{
            re_pattern,
            re_pattern_stream_map::{self, ApplyPolicy, PatternAssociationEntry, PatternPolicy},
        };

        if std::env::var("ZO_META_STORE").is_err() {
            eprintln!("skipped: needs ZO_META_STORE");
            return;
        }
        infra::db_init().await.unwrap();
        infra::table::migrate().await.unwrap();
        let org = config::ider::ksuid();
        let foreign = config::ider::ksuid();
        let entry = PatternEntry::new(&org, "legacy", "", "abc", "owner");
        let id = entry.id.clone();
        re_pattern::add(entry).await.unwrap();
        re_pattern_stream_map::add(PatternAssociationEntry {
            id: 0,
            org: foreign.clone(),
            stream: "private_stream".into(),
            stream_type: StreamType::Logs,
            field: "body".into(),
            pattern_id: id.clone(),
            policy: PatternPolicy::Redact,
            policy_repr: None,
            apply_at: ApplyPolicy::Both,
        })
        .await
        .unwrap();
        let unchanged = guard_pattern_edit(&org, "editor", &id, "abc").await;
        let changed = guard_pattern_edit(&org, "editor", &id, "xyz").await;
        re_pattern_stream_map::remove_associations_by_stream(
            &foreign,
            "private_stream",
            StreamType::Logs,
        )
        .await
        .unwrap();
        re_pattern::remove(&org, &id).await.unwrap();
        assert!(unchanged.is_ok());
        let response = changed.unwrap_err();
        assert_eq!(response.status(), axum::http::StatusCode::FORBIDDEN);
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["error_code"], "sdr_foreign_association");
        assert!(!body.to_string().contains("private_stream"));
        assert!(!body.to_string().contains(&foreign));
    }

    #[test]
    fn test_pattern_get_response_from_entry() {
        let entry = make_entry();
        let resp = PatternGetResponse::from(entry);
        assert_eq!(resp.id, "id-1");
        assert_eq!(resp.name, "test-pattern");
        assert_eq!(resp.description, "a description");
        assert_eq!(resp.pattern, r"\d+");
        assert_eq!(resp.created_at, 1_000_000);
        assert_eq!(resp.updated_at, 2_000_000);
    }

    #[test]
    fn test_pattern_info_from_entry() {
        let entry = make_entry();
        let info = PatternInfo::from(entry);
        assert_eq!(info.id, "id-1");
        assert_eq!(info.name, "test-pattern");
        assert_eq!(info.description, "a description");
        assert_eq!(info.pattern, r"\d+");
        assert_eq!(info.created_at, 1_000_000);
        assert_eq!(info.updated_at, 2_000_000);
    }
}
