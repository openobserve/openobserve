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
    Json,
    extract::{Multipart, Path, Query},
    http::HeaderMap,
    response::Response,
};
use db::sourcemaps as db_sourcemaps;
use infra::table::source_maps::FileType;
use openobserve_sourcemaps::{self as sv_sourcemaps, TranslatedStack};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::common::meta::http::HttpResponse as MetaHttpResponse;

#[derive(Serialize, ToSchema)]
struct SourceMapRepr {
    pub service: Option<String>,
    pub env: Option<String>,
    pub version: Option<String>,
    pub source_file_name: String,
    pub source_map_file_name: String,
    pub file_type: FileType,
    pub created_at: i64,
}

#[derive(Deserialize, ToSchema)]
pub struct StacktraceRequest {
    service: Option<String>,
    env: Option<String>,
    version: Option<String>,
    stacktrace: String,
}

#[derive(Serialize, ToSchema)]
struct StacktraceResponse {
    stacktrace: TranslatedStack,
}

// Only documents the multipart body: the handler reads the form fields by hand.
#[derive(ToSchema)]
#[allow(dead_code)]
struct SourcemapUploadForm {
    /// ZIP with the minified sources and their sourcemaps.
    #[schema(value_type = String, format = Binary)]
    file: Vec<u8>,
    service: Option<String>,
    env: Option<String>,
    version: Option<String>,
}

/// ListSourcemaps
#[utoipa::path(
    get,
    path = "/{org_id}/sourcemaps",
    context_path = "/api",
    tag = "Sourcemaps",
    operation_id = "SourcemapList",
    summary = "List sourcemaps uploaded in org",
    description = "Lists sourcemaps in the organizations, filtering with provided service, env, version filters.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("service" = Option<String>, Query, description = "Service filter"),
        ("env" = Option<String>, Query, description = "Environment filter"),
        ("version" = Option<String>, Query, description = "Version filter"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Vec<SourceMapRepr>),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Sourcemaps", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false, "description": "List sourcemaps", "category": "sourcemaps"}))
    )
)]
pub async fn list(
    Path(org_id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let service = query.get("service").cloned();
    let env = query.get("env").cloned();
    let version = query.get("version").cloned();

    let sourcemaps = match db_sourcemaps::list_files(&org_id, service, env, version).await {
        Ok(v) => v,
        Err(e) => {
            log::error!("error listing sourcemaps for org_id {org_id} : {e}");
            return MetaHttpResponse::internal_error(e);
        }
    };

    let ret: Vec<_> = sourcemaps
        .into_iter()
        .map(|m| SourceMapRepr {
            service: m.service,
            env: m.env,
            version: m.version,
            source_file_name: m.source_file_name,
            source_map_file_name: m.source_map_file_name,
            file_type: m.file_type,
            created_at: m.created_at,
        })
        .collect();

    MetaHttpResponse::json(ret)
}

/// DeleteSourcemaps
#[utoipa::path(
    delete,
    path = "/{org_id}/sourcemaps",
    context_path = "/api",
    tag = "Sourcemaps",
    operation_id = "SourcemapDelete",
    summary = "Delete sourcemaps uploaded in org",
    description = "Deletes sourcemaps in the organizations, filtering with provided service, env, version filters.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("service" = Option<String>, Query, description = "Service filter"),
        ("env" = Option<String>, Query, description = "Environment filter"),
        ("version" = Option<String>, Query, description = "Version filter"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = MetaHttpResponse),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Sourcemaps", "operation": "delete"})),
        ("x-o2-mcp" = json!({"enabled": false, "description": "List sourcemaps", "category": "sourcemaps"}))
    )
)]
pub async fn delete(
    Path(org_id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let service = query.get("service").cloned();
    let env = query.get("env").cloned();
    let version = query.get("version").cloned();

    match db_sourcemaps::delete_group(&org_id, service, env, version).await {
        Ok(_) => MetaHttpResponse::ok("deleted successfully"),
        Err(e) => {
            log::error!("error listing sourcemaps for org_id {org_id} : {e}");
            MetaHttpResponse::internal_error(e)
        }
    }
}

/// TranslateStacktrace
#[utoipa::path(
    post,
    path = "/{org_id}/sourcemaps/stacktrace",
    context_path = "/api",
    tag = "Sourcemaps",
    operation_id = "SourcemapStacktrace",
    summary = "Translate stacktrace from minified to original source",
    description = "Converts the stacktrace from the minified files into original source stacktrace based on uploaded sourcemaps",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
      ),
    request_body(content = inline(StacktraceRequest), description = "Minified stacktrace and the sourcemap group to translate it with", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = StacktraceResponse),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Sourcemaps", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false, "description": "List sourcemaps", "category": "sourcemaps"}))
    )
)]
pub async fn translate_stacktrace(
    Path(org_id): Path<String>,
    Json(req): Json<StacktraceRequest>,
) -> Response {
    let service = req.service;
    let env = req.env;
    let version = req.version;
    let st = req.stacktrace;

    match sv_sourcemaps::translate_stacktrace(&org_id, service, env, version, st).await {
        Ok(res) => MetaHttpResponse::json(StacktraceResponse { stacktrace: res }),
        Err(e) => {
            log::error!("error translating stacktrace for org_id {org_id} : {e}");
            MetaHttpResponse::internal_error(e)
        }
    }
}

/// UploadZippedSourcemaps
///
/// Upload a zipped fie with minified source and sourcemaps
/// This endpoint allows uploading a ZIP file containing minified source files and corresponding
/// sourcemaps which will be extracted, processed, and stored.
#[utoipa::path(
    post,
    path = "/{org_id}/sourcemaps",
    context_path = "/api",
    tag = "Sourcemaps",
    operation_id = "UploadZippedSourcemaps",
    summary = "Upload zippsed sourcemap files",
    description = "Uploads a ZIP file containing minified source files and corresponding sourcemaps.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    request_body(content = inline(SourcemapUploadForm), description = "ZIP file with its service, env and version", content_type = "multipart/form-data"),
    responses(
        (status = 201, description = "Sourcemaps stored successfully", content_type = "application/json", body = inline(MetaHttpResponse)),
        (status = 400, description = "Error processing action", content_type = "application/json", body = String),
        (status = 500, description = "Internal server error", content_type = "application/json", body = String),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Sourcemaps", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn upload_maps(
    Path(org_id): Path<String>,
    headers: HeaderMap,
    mut multipart: Multipart,
) -> Response {
    let mut file_data = Vec::new();

    let mut service = None;
    let mut env = None;
    let mut version = None;

    if let Some(v) = headers.get("content-length") {
        let Ok(content_length) = String::from_utf8_lossy(v.as_bytes()).parse::<u64>() else {
            return MetaHttpResponse::bad_request("Invalid Content-Length header");
        };
        let limit = &config::get_config().limit;
        if let Err(msg) = check_upload_size(
            content_length,
            limit.sourcemap_zip_max_size,
            limit.req_payload_limit as u64,
        ) {
            return MetaHttpResponse::bad_request(msg);
        }
    } else {
        return MetaHttpResponse::bad_request("Missing content-length header");
    }
    while let Ok(Some(field)) = multipart.next_field().await {
        let field_name = field.name().unwrap_or("").to_string();

        match field_name.as_str() {
            "service" => {
                let bytes = match field.bytes().await {
                    Ok(b) => b,
                    Err(_) => {
                        return MetaHttpResponse::bad_request("Failed to read service field");
                    }
                };
                if let Ok(svc) = String::from_utf8(bytes.to_vec()) {
                    service = Some(svc);
                } else {
                    return MetaHttpResponse::bad_request(
                        "service field contains invalid UTF-8 data",
                    );
                }
            }
            "env" => {
                let bytes = match field.bytes().await {
                    Ok(b) => b,
                    Err(_) => {
                        return MetaHttpResponse::bad_request("Failed to read env field");
                    }
                };
                if let Ok(e) = String::from_utf8(bytes.to_vec()) {
                    env = Some(e);
                } else {
                    return MetaHttpResponse::bad_request("env field contains invalid UTF-8 data");
                }
            }
            "version" => {
                let bytes = match field.bytes().await {
                    Ok(b) => b,
                    Err(_) => {
                        return MetaHttpResponse::bad_request("Failed to read version field");
                    }
                };
                if let Ok(v) = String::from_utf8(bytes.to_vec()) {
                    version = Some(v);
                } else {
                    return MetaHttpResponse::bad_request(
                        "version field contains invalid UTF-8 data",
                    );
                }
            }
            "file" => {
                let bytes = match field.bytes().await {
                    Ok(b) => b,
                    Err(_) => return MetaHttpResponse::bad_request("Failed to read file"),
                };
                file_data = bytes.to_vec();
                if file_data.is_empty() {
                    return MetaHttpResponse::bad_request("File is missing or empty");
                }
            }
            f => {
                log::debug!("unknown field {f} received in multipart sourcemap upload request");
            }
        }
    }

    if file_data.is_empty() {
        return MetaHttpResponse::bad_request("Uploaded file is empty");
    }

    match sv_sourcemaps::process_zip(&org_id, service, env, version, file_data).await {
        Ok(_) => {
            log::info!("successfully saved sourcemaps for {org_id}");
            MetaHttpResponse::created("successfully stored sourcemaps")
        }
        Err(e) => {
            log::info!("error in storing sourcemaps for org_id {org_id} : {e}");
            MetaHttpResponse::bad_request(e)
        }
    }
}

#[utoipa::path(
    get,
    path = "/{org_id}/sourcemaps/values",
    context_path = "/api",
    tag = "Sourcemaps",
    operation_id = "SourcemapValuesList",
    summary = "List distinct service, env, version values for uploaded sourcemaps in org",
    description = "List distinct service, env, version values for uploaded sourcemaps in org",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
      ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = db_sourcemaps::ParamValues),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Sourcemaps", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false, "description": "List sourcemaps", "category": "sourcemaps"}))
    )
)]
pub async fn list_values(Path(org_id): Path<String>) -> Response {
    let values = match db_sourcemaps::list_values(&org_id).await {
        Ok(v) => v,
        Err(e) => {
            log::error!("error listing sourcemaps values for org_id {org_id} : {e}");
            return MetaHttpResponse::internal_error(e);
        }
    };

    MetaHttpResponse::json(values)
}

fn check_upload_size(
    content_length: u64,
    zip_max_size: u64,
    payload_limit: u64,
) -> Result<(), String> {
    const MB: u64 = 1024 * 1024;
    // the body limit layer rejects past ZO_PAYLOAD_LIMIT with a generic error
    if content_length > payload_limit && payload_limit < zip_max_size {
        return Err(format!(
            "upload of {content_length} bytes exceeds the maximum of {payload_limit} bytes (ZO_PAYLOAD_LIMIT)"
        ));
    }
    if content_length > zip_max_size {
        return Err(format!(
            "upload of {} MB exceeds the maximum of {} MB (ZO_SOURCEMAP_ZIP_MAX_SIZE)",
            content_length.div_ceil(MB),
            zip_max_size / MB
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_check_upload_size_within_limit() {
        assert!(check_upload_size(500 * 1024 * 1024, 500 * 1024 * 1024, 600 * 1024 * 1024).is_ok());
    }

    #[test]
    fn test_check_upload_size_payload_limit_below_zip_budget_names_payload_limit() {
        let msg =
            check_upload_size(300 * 1024 * 1024, 500 * 1024 * 1024, 200 * 1024 * 1024).unwrap_err();
        assert_eq!(
            msg,
            "upload of 314572800 bytes exceeds the maximum of 209715200 bytes (ZO_PAYLOAD_LIMIT)"
        );
    }

    #[test]
    fn test_check_upload_size_over_limit_names_limit() {
        let msg =
            check_upload_size(601 * 1024 * 1024, 500 * 1024 * 1024, 900 * 1024 * 1024).unwrap_err();
        assert_eq!(
            msg,
            "upload of 601 MB exceeds the maximum of 500 MB (ZO_SOURCEMAP_ZIP_MAX_SIZE)"
        );
    }

    #[test]
    fn test_stacktrace_request_deserialize_with_all_fields() {
        let json = r#"{"service":"my-svc","env":"prod","version":"1.0.0","stacktrace":"Error\n  at foo.js:1:1"}"#;
        let req: StacktraceRequest = serde_json::from_str(json).unwrap();
        drop(req);
    }

    #[test]
    fn test_stacktrace_request_deserialize_minimal() {
        let json = r#"{"stacktrace":"Error at main.js:1:0"}"#;
        let req: StacktraceRequest = serde_json::from_str(json).unwrap();
        drop(req);
    }

    #[test]
    fn test_stacktrace_request_deserialize_missing_required_stacktrace_fails() {
        let json = r#"{"service":"svc","env":"prod"}"#;
        let result: Result<StacktraceRequest, _> = serde_json::from_str(json);
        assert!(result.is_err());
    }
}
