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
    body::Bytes,
    extract::Path,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
#[cfg(feature = "cloud")]
use config::meta::stream::StreamType;
use config::{
    axum::middlewares::{get_process_time, insert_process_time_header},
    meta::otlp::OtlpRequestType,
};
use ingestion_common::{
    GCPIngestionRequest, HecResponse, HecStatus, IngestUser, IngestionRequest, IngestionResponse,
    KinesisFHIngestionResponse, KinesisFHRequest,
};
use openobserve_api_common::extractors::Headers;
use openobserve_core::auth::UserEmail;
#[cfg(feature = "cloud")]
use openobserve_core::ingestion::check_ingestion_allowed;
use opentelemetry_proto::tonic::collector::logs::v1::ExportLogsServiceRequest;
use prost::Message;

use crate::{
    common::meta::{
        http::{CONTENT_TYPE_JSON, CONTENT_TYPE_PROTO, HttpResponse as MetaHttpResponse},
        otlp::{otlp_error_response, otlp_rejection_response},
    },
    request::{failed_write_status, logs::otlp_utf8::sanitize_invalid_utf8},
    service::{
        ingestion::get_thread_id,
        logs::{self, otlp::handle_request},
    },
};

/// Matches on a prefix so a parameterised media type such as `application/json; charset=utf-8` is
/// still recognised.
fn otlp_request_type_from_content_type(content_type: &str) -> Option<OtlpRequestType> {
    if content_type.starts_with(CONTENT_TYPE_PROTO) {
        Some(OtlpRequestType::HttpProtobuf)
    } else if content_type.starts_with(CONTENT_TYPE_JSON) {
        Some(OtlpRequestType::HttpJson)
    } else {
        None
    }
}

/// Firehose treats 413 as a permanent failure and retries every other non-200 status.
fn kinesis_error_status(e: &infra::errors::Error) -> StatusCode {
    match e {
        infra::errors::Error::ResourceError(_) => StatusCode::SERVICE_UNAVAILABLE,
        infra::errors::Error::PayloadTooLarge(_) => StatusCode::PAYLOAD_TOO_LARGE,
        _ => StatusCode::BAD_REQUEST,
    }
}

/// Firehose and Pub/Sub push ack on a 200, so rows lost to a rejection or a failed write get none.
fn undelivered_status(resp: &IngestionResponse) -> Option<(StatusCode, String)> {
    if resp.write_failed {
        return Some((
            StatusCode::INTERNAL_SERVER_ERROR,
            "write to storage failed".to_string(),
        ));
    }
    if resp.stream_skipped {
        return Some((
            StatusCode::INTERNAL_SERVER_ERROR,
            "stream is being deleted".to_string(),
        ));
    }
    // a partial write stays 200: a retry resends the whole batch and duplicates the stored rows
    if resp.status.iter().any(|s| s.status.successful > 0) {
        return None;
    }
    // records outside the ingestion window are dropped by policy, not failed
    let rejected = resp
        .status
        .iter()
        .find(|s| s.status.failed > s.status.policy_dropped)?;
    let reason = if rejected.status.error.is_empty() {
        "records could not be ingested"
    } else {
        &rejected.status.error
    };
    Some((
        StatusCode::BAD_REQUEST,
        format!("stream {}: {reason}", rejected.name),
    ))
}

/// A failed write still carries `code` 200, so its own status replaces both the reply's and `code`.
fn ingested_response(mut v: IngestionResponse) -> Response {
    let status = match failed_write_status(&v) {
        Some(status) => status,
        None if v.code == 503 => StatusCode::SERVICE_UNAVAILABLE,
        None => return MetaHttpResponse::json(v),
    };
    v.code = status.as_u16();
    (status, Json(v)).into_response()
}

/// A body `code` of 500 or more keeps that status and any other error code is a 400; an error is
/// a 503 that senders retry when it is a `ResourceError`, with the same code in its body.
fn hec_reply(result: infra::errors::Result<HecResponse>) -> (StatusCode, HecResponse) {
    match result {
        Ok(v) if v.code >= 500 => {
            let status = StatusCode::from_u16(v.code).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
            (status, v)
        }
        Ok(v) if v.code > 299 => (StatusCode::BAD_REQUEST, v),
        Ok(v) => (StatusCode::OK, v),
        Err(e) => {
            let status = if matches!(e, infra::errors::Error::ResourceError(_)) {
                StatusCode::SERVICE_UNAVAILABLE
            } else {
                StatusCode::BAD_REQUEST
            };
            (
                status,
                HecResponse::from(HecStatus::Custom(e.to_string(), status.as_u16())),
            )
        }
    }
}

/// _bulk ES compatible ingestion API
#[utoipa::path(
    post,
    path = "/{org_id}/_bulk",
    context_path = "/api",
    tag = "Logs",
    operation_id = "LogsIngestionBulk",
    summary = "Bulk ingest logs (Elasticsearch compatible)",
    description = "Ingests multiple log records in bulk using Elasticsearch-compatible NDJSON format. Each line contains \
                   either an index/create action followed by the document data. This endpoint provides high-throughput \
                   ingestion for applications migrating from or integrating with Elasticsearch.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    request_body(content = String, description = "Ingest data (ndjson)", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = ingestion_common::BulkResponse, example = json!({"took":2,"errors":true,"items":[{"index":{"_index":"olympics","_id":1,"status":200,"error":{"type":"Too old data, only last 5 hours data can be ingested. Data discarded.","reason":"Too old data, only last 5 hours data can be ingested. Data discarded.","index_uuid":"1","shard":"1","index":"olympics"},"original_record":{"athlete":"CHASAPIS, Spiridon","city":"BER","country":"USA","discipline":"Swimming","event":"100M Freestyle For Sailors","gender":"Men","medal":"Silver","onemore":1,"season":"summer","sport":"Aquatics","year":1986}}}]})),
        (status = 500, description = "Failure", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn bulk(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    body: Bytes,
) -> Response {
    let user_email = &user_email.user_id;
    let thread_id = get_thread_id();

    #[cfg(feature = "cloud")]
    if let Err(e) = check_ingestion_allowed(&org_id, StreamType::Logs, None).await {
        return crate::request::ingestion_not_allowed_response(e);
    }

    // log start processing time
    let process_time = get_process_time();

    let mut resp = match logs::bulk::ingest(
        thread_id,
        &org_id,
        body,
        IngestUser::from_user_email(user_email.clone()),
    )
    .await
    {
        Ok(v) => MetaHttpResponse::json(v),
        Err(e) => {
            // we do not want to log trial period expired errors
            if !matches!(e, infra::errors::Error::TrialPeriodExpired) {
                log::error!("Error processing request {org_id}/_bulk: {e}");
            }
            if matches!(e, infra::errors::Error::ResourceError(_)) {
                (
                    StatusCode::SERVICE_UNAVAILABLE,
                    Json(MetaHttpResponse::error(StatusCode::SERVICE_UNAVAILABLE, e)),
                )
                    .into_response()
            } else {
                (
                    StatusCode::BAD_REQUEST,
                    Json(MetaHttpResponse::error(StatusCode::BAD_REQUEST, e)),
                )
                    .into_response()
            }
        }
    };

    insert_process_time_header(process_time, resp.headers_mut());

    resp
}

/// _multi ingestion API
#[utoipa::path(
    post,
    path = "/{org_id}/{stream_name}/_multi",
    context_path = "/api",
    tag = "Logs",
    operation_id = "LogsIngestionMulti",
    summary = "Ingest logs via multi-line JSON",
    description = "Ingests log data using multi-line JSON format where each line contains a separate JSON object \
                   representing a log record. This format is efficient for streaming applications and tools that \
                   generate logs in newline-delimited JSON format.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("stream_name" = String, Path, description = "Stream name"),
    ),
    request_body(content = String, description = "Ingest data (multiple line json)", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = ingestion_common::IngestionResponse, example = json!({"code": 200,"status": [{"name": "olympics","successful": 3,"failed": 0}]})),
        (status = 500, description = "Failure", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn multi(
    Path((org_id, stream_name)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    body: Bytes,
) -> Response {
    let user_email = &user_email.user_id;
    let thread_id = get_thread_id();

    #[cfg(feature = "cloud")]
    if let Err(e) = check_ingestion_allowed(&org_id, StreamType::Logs, None).await {
        return crate::request::ingestion_not_allowed_response(e);
    }

    // log start processing time
    let process_time = get_process_time();

    let mut resp = match logs::ingest::ingest(
        thread_id,
        &org_id,
        &stream_name,
        IngestionRequest::Multi(body),
        IngestUser::from_user_email(user_email.clone()),
        None,
        false,
    )
    .await
    {
        Ok(v) => ingested_response(v),
        Err(e) => {
            // we do not want to log trial period expired errors
            if !matches!(e, infra::errors::Error::TrialPeriodExpired) {
                log::error!("Error processing request {org_id}/{stream_name}/_multi: {e}");
            }
            if matches!(e, infra::errors::Error::ResourceError(_)) {
                (
                    StatusCode::SERVICE_UNAVAILABLE,
                    Json(MetaHttpResponse::error(StatusCode::SERVICE_UNAVAILABLE, e)),
                )
                    .into_response()
            } else {
                (
                    StatusCode::BAD_REQUEST,
                    Json(MetaHttpResponse::error(StatusCode::BAD_REQUEST, e)),
                )
                    .into_response()
            }
        }
    };

    insert_process_time_header(process_time, resp.headers_mut());

    resp
}

/// _json ingestion API
#[utoipa::path(
    post,
    path = "/{org_id}/{stream_name}/_json",
    context_path = "/api",
    tag = "Logs",
    operation_id = "LogsIngestionJson",
    summary = "Ingest logs via JSON array",
    description = "Ingests log data using a JSON array format where multiple log records are submitted as an array in a \
                   single request. This is ideal for batch processing scenarios where applications collect multiple \
                   log entries before sending them together for improved efficiency.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("stream_name" = String, Path, description = "Stream name"),
    ),
    request_body(content = String, description = "Ingest data (json array)", content_type = "application/json", example = json!([{"Year": 1896, "City": "Athens", "Sport": "Aquatics", "Discipline": "Swimming", "Athlete": "Alfred", "Country": "HUN"},{"Year": 1896, "City": "Athens", "Sport": "Aquatics", "Discipline": "Swimming", "Athlete": "HERSCHMANN", "Country":"CHN"}])),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = ingestion_common::IngestionResponse, example = json!({"code": 200,"status": [{"name": "olympics","successful": 3,"failed": 0}]})),
        (status = 500, description = "Failure", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-mcp" = json!({"description": "Ingest logs via JSON array", "category": "logs"}))
    )
)]
pub async fn json(
    Path((org_id, stream_name)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    body: Bytes,
) -> Response {
    let user_email = &user_email.user_id;
    let thread_id = get_thread_id();

    #[cfg(feature = "cloud")]
    if let Err(e) = check_ingestion_allowed(&org_id, StreamType::Logs, None).await {
        return crate::request::ingestion_not_allowed_response(e);
    }

    // log start processing time
    let process_time = get_process_time();

    let mut resp = match logs::ingest::ingest(
        thread_id,
        &org_id,
        &stream_name,
        IngestionRequest::JSON(body),
        IngestUser::from_user_email(user_email.clone()),
        None,
        false,
    )
    .await
    {
        Ok(v) => ingested_response(v),
        Err(e) => {
            // we do not want to log trial period expired errors
            if !matches!(e, infra::errors::Error::TrialPeriodExpired) {
                log::error!("Error processing request {org_id}/{stream_name}/_json: {e}");
            }
            if matches!(e, infra::errors::Error::ResourceError(_)) {
                (
                    StatusCode::SERVICE_UNAVAILABLE,
                    Json(MetaHttpResponse::error(StatusCode::SERVICE_UNAVAILABLE, e)),
                )
                    .into_response()
            } else {
                MetaHttpResponse::bad_request(e)
            }
        }
    };

    insert_process_time_header(process_time, resp.headers_mut());

    resp
}

/// _kinesis_firehose ingestion API
#[utoipa::path(
    post,
    path = "/{org_id}/{stream_name}/_kinesis_firehose",
    context_path = "/aws",
    tag = "Logs",
    operation_id = "AWSLogsIngestion",
    summary = "Ingest logs from AWS Kinesis Firehose",
    description = "Ingests log data from AWS Kinesis Data Firehose in the native Kinesis format. This endpoint handles \
                   the specific request/response structure expected by Kinesis Firehose, making it seamless to \
                   stream AWS CloudWatch logs and other AWS services directly into OpenObserve.",
    security(
        ("FirehoseAccessKey"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("stream_name" = String, Path, description = "Stream name"),
    ),
    request_body(content = inline(KinesisFHRequest), description = "Ingest data (json array)", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = inline(KinesisFHIngestionResponse), example = json!({ "requestId": "ed4acda5-034f-9f42-bba1-f29aea6d7d8f","timestamp": 1578090903599_i64})),
        (status = 400, description = "Request rejected, or no record stored because every record was rejected", content_type = "application/json", body = inline(KinesisFHIngestionResponse), example = json!({ "requestId": "ed4acda5-034f-9f42-bba1-f29aea6d7d8f", "timestamp": 1578090903599_i64, "errorMessage": "stream logs: Stream name too long"})),
        (status = 500, description = "Write to storage failed, or the stream started deleting mid-write", content_type = "application/json", body = inline(KinesisFHIngestionResponse), example = json!({ "requestId": "ed4acda5-034f-9f42-bba1-f29aea6d7d8f", "timestamp": 1578090903599_i64, "errorMessage": "write to storage failed"})),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn handle_kinesis_request(
    Path((org_id, stream_name)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    Json(post_data): Json<KinesisFHRequest>,
) -> Response {
    let user_email = &user_email.user_id;
    let request_id = post_data.request_id.clone();
    let thread_id = get_thread_id();

    #[cfg(feature = "cloud")]
    if let Err(e) = check_ingestion_allowed(&org_id, StreamType::Logs, None).await {
        return crate::request::ingestion_not_allowed_response(e);
    }

    let request_time = post_data
        .timestamp
        .unwrap_or(chrono::Utc::now().timestamp_millis());

    match logs::ingest::ingest(
        thread_id,
        &org_id,
        &stream_name,
        IngestionRequest::KinesisFH(post_data),
        IngestUser::from_user_email(user_email.clone()),
        None,
        false,
    )
    .await
    {
        Ok(v) => match undelivered_status(&v) {
            Some((status, reason)) => (
                status,
                Json(KinesisFHIngestionResponse {
                    request_id,
                    timestamp: request_time,
                    error_message: Some(reason),
                }),
            )
                .into_response(),
            None => MetaHttpResponse::json(KinesisFHIngestionResponse {
                request_id,
                timestamp: request_time,
                error_message: None,
            }),
        },
        Err(e) => {
            // we do not want to log trial period expired errors
            if !matches!(e, infra::errors::Error::TrialPeriodExpired) {
                log::error!("Error processing kinesis request:  org_id: {org_id} {e}");
            }
            (
                kinesis_error_status(&e),
                Json(KinesisFHIngestionResponse {
                    request_id,
                    timestamp: request_time,
                    error_message: e.to_string().into(),
                }),
            )
                .into_response()
        }
    }
}

#[utoipa::path(
    post,
    path = "/gcp/{org_id}/{stream_name}/_sub",
    tag = "Logs",
    operation_id = "GCPSubscription",
    summary = "Ingest logs from a GCP Pub/Sub push subscription",
    security(("GcpApiKey" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("stream_name" = String, Path, description = "Stream name"),
    ),
    request_body(content = inline(GCPIngestionRequest), description = "Pub/Sub push envelope", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = IngestionResponse),
        (status = 400, description = "Request rejected, or no record stored because the message was rejected", content_type = "application/json", body = Object, example = json!({"code": 400, "message": "stream logs: Stream name too long"})),
        (status = 500, description = "Write to storage failed, or the stream started deleting mid-write", content_type = "application/json", body = Object, example = json!({"code": 500, "message": "write to storage failed"})),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn handle_gcp_request(
    Path((org_id, stream_name)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    Json(post_data): Json<GCPIngestionRequest>,
) -> Response {
    let user_email = &user_email.user_id;
    let thread_id = get_thread_id();

    #[cfg(feature = "cloud")]
    if let Err(e) = check_ingestion_allowed(&org_id, StreamType::Logs, None).await {
        return crate::request::ingestion_not_allowed_response(e);
    }

    match logs::ingest::ingest(
        thread_id,
        &org_id,
        &stream_name,
        IngestionRequest::GCP(post_data),
        IngestUser::from_user_email(user_email.clone()),
        None,
        false,
    )
    .await
    {
        Ok(v) => match undelivered_status(&v) {
            Some((status, reason)) => {
                (status, Json(MetaHttpResponse::error(status, reason))).into_response()
            }
            None => MetaHttpResponse::json(v),
        },
        Err(e) => {
            // we do not want to log trial period expired errors
            if !matches!(e, infra::errors::Error::TrialPeriodExpired) {
                log::error!("Error processing request {org_id}/{stream_name}/_gcp: {e:?}");
            }
            if matches!(e, infra::errors::Error::ResourceError(_)) {
                (
                    StatusCode::SERVICE_UNAVAILABLE,
                    Json(MetaHttpResponse::error(StatusCode::SERVICE_UNAVAILABLE, e)),
                )
                    .into_response()
            } else {
                (
                    StatusCode::BAD_REQUEST,
                    Json(MetaHttpResponse::error(StatusCode::BAD_REQUEST, e)),
                )
                    .into_response()
            }
        }
    }
}

/// LogsIngest
#[utoipa::path(
    post,
    path = "/{org_id}/v1/logs",
    context_path = "/api",
    tag = "Logs",
    operation_id = "PostLogs",
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    summary = "Ingest logs via OTLP",
    description = "Ingests log data using OpenTelemetry Protocol (OTLP) format. Supports both Protocol Buffers and JSON \
                   content types for OTLP log ingestion. This is the standard endpoint for OpenTelemetry SDK and \
                   collector integrations to send structured log data with trace correlation.",
    request_body(description = "ExportLogsServiceRequest", content(("application/x-protobuf"), (Object = "application/json"))),
    security(("Authorization" = [])),
    responses(
        (status = 200, description = "ExportLogsServiceResponse, encoded like the request", content((common::meta::otlp::OtlpProtobufBody = "application/x-protobuf"), (common::meta::otlp::OtlpLogsExportJson = "application/json"))),
        (status = 400, description = "google.rpc.Status: invalid body, unsupported Content-Type, ingestion refused (e.g. stream being deleted), or write rejected (e.g. columns limit)", content(("application/x-protobuf"), (Object = "application/json"))),
        (status = 429, description = "google.rpc.Status: trial period expired", content(("application/x-protobuf"), (Object = "application/json"))),
        (status = 500, description = "google.rpc.Status: internal write error", content(("application/x-protobuf"), (Object = "application/json"))),
        (status = 503, description = "google.rpc.Status: ingester overloaded or unavailable, or ingestion not allowed (cloud)", content(("application/x-protobuf"), (Object = "application/json"))),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn otlp_logs_write(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let content_type = headers
        .get("Content-Type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or(CONTENT_TYPE_PROTO);
    let user_email = &user_email.user_id;
    let in_stream_name = headers
        .get(&config::get_config().grpc.stream_header_key)
        .and_then(|v| v.to_str().ok());
    let thread_id = get_thread_id();

    #[cfg(feature = "cloud")]
    if let Err(e) = check_ingestion_allowed(&org_id, StreamType::Logs, None).await {
        let req_type = otlp_request_type_from_content_type(content_type)
            .unwrap_or(OtlpRequestType::HttpProtobuf);
        let status = if matches!(e, infra::errors::Error::TrialPeriodExpired) {
            StatusCode::TOO_MANY_REQUESTS
        } else {
            StatusCode::SERVICE_UNAVAILABLE
        };
        return otlp_rejection_response(req_type, status, e.to_string());
    }

    let (request, request_type) = match otlp_request_type_from_content_type(content_type) {
        Some(OtlpRequestType::HttpProtobuf) => {
            match ExportLogsServiceRequest::decode(body.clone()) {
                Ok(req) => (req, OtlpRequestType::HttpProtobuf),
                Err(e) => {
                    // invalid utf8 in one record must not 400 the whole collector batch
                    let mut sanitized = body.to_vec();
                    let replaced = sanitize_invalid_utf8(&mut sanitized);
                    let retried = if replaced > 0 {
                        ExportLogsServiceRequest::decode(sanitized.as_slice()).ok()
                    } else {
                        None
                    };
                    match retried {
                        Some(req) => {
                            log::warn!(
                                "[LOGS:OTLP] replaced {replaced} invalid utf8 bytes: org_id: {org_id} stream: {in_stream_name:?}"
                            );
                            (req, OtlpRequestType::HttpProtobuf)
                        }
                        None => {
                            log::error!("[LOGS:OTLP] Invalid proto: org_id: {org_id} {e}");
                            return otlp_error_response(
                                OtlpRequestType::HttpProtobuf,
                                StatusCode::BAD_REQUEST,
                                3, // INVALID_ARGUMENT
                                format!("Invalid proto: {e}"),
                            );
                        }
                    }
                }
            }
        }
        Some(OtlpRequestType::HttpJson) => {
            match config::utils::json::from_slice_lenient_otlp::<ExportLogsServiceRequest>(
                body.as_ref(),
            ) {
                Ok(req) => (req, OtlpRequestType::HttpJson),
                Err(e) => {
                    log::error!("[LOGS:OTLP] Invalid json: org_id: {org_id} {e}");
                    return otlp_error_response(
                        OtlpRequestType::HttpJson,
                        StatusCode::BAD_REQUEST,
                        3, // INVALID_ARGUMENT
                        format!("Invalid json: {e}"),
                    );
                }
            }
        }
        _ => {
            return otlp_error_response(
                OtlpRequestType::HttpJson,
                StatusCode::BAD_REQUEST,
                3, // INVALID_ARGUMENT
                "Bad Request: Content-Type must be application/json or application/x-protobuf",
            );
        }
    };

    match handle_request(
        thread_id,
        &org_id,
        request,
        in_stream_name,
        user_email,
        request_type,
    )
    .await
    {
        Ok(v) => v,
        Err(e) => {
            // we do not want to log trial period expired errors
            if !matches!(e, infra::errors::Error::TrialPeriodExpired) {
                log::error!(
                    "Error processing otlp {content_type} logs write request {org_id}/{in_stream_name:?}: {e:?}"
                );
            }
            let status = match e {
                infra::errors::Error::ResourceError(_) => StatusCode::SERVICE_UNAVAILABLE,
                infra::errors::Error::TrialPeriodExpired => StatusCode::TOO_MANY_REQUESTS,
                _ => StatusCode::BAD_REQUEST,
            };
            otlp_rejection_response(request_type, status, e.to_string())
        }
    }
}

/// HEC format compatible ingestion API
#[utoipa::path(
    post,
    path = "/{org_id}/_hec",
    context_path = "/api",
    tag = "Logs",
    operation_id = "LogsIngestionHec",
    summary = "Ingest logs via Splunk HEC format",
    description = "Ingests log data using Splunk HTTP Event Collector (HEC) format, providing compatibility with Splunk \
                   forwarders and applications. This endpoint accepts the standard HEC JSON format, making it easy to \
                   migrate from or integrate with existing Splunk deployments.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    request_body(content = String, description = "Ingest data (hec)"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = inline(HecResponse), example = json!({"text":"Success","code": 200})),
        (status = 400, description = "Request rejected", content_type = "application/json", body = inline(HecResponse), example = json!({"text":"Invalid data format","code": 400})),
        (status = 500, description = "Write to storage failed, or the stream started deleting mid-write; retry", content_type = "application/json", body = inline(HecResponse), example = json!({"text":"write to storage failed","code": 500})),
        (status = 503, description = "Ingester overloaded; retry", content_type = "application/json", body = inline(HecResponse), example = json!({"text":"Error# DiskCircuitBreakerError","code": 503})),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn hec(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    body: Bytes,
) -> Response {
    let user_email = &user_email.user_id;
    let thread_id = get_thread_id();

    #[cfg(feature = "cloud")]
    if let Err(e) = check_ingestion_allowed(&org_id, StreamType::Logs, None).await {
        return crate::request::ingestion_not_allowed_response(e);
    }

    // log start processing time
    let process_time = get_process_time();

    let result = logs::hec::ingest(thread_id, &org_id, body, user_email).await;
    if let Err(e) = &result {
        // an overload refuses every request until it clears, so it is a warn, not an error;
        // we do not want to log trial period expired errors
        if matches!(e, infra::errors::Error::ResourceError(_)) {
            log::warn!("Error processing request {org_id}/_hec: {e}");
        } else if !matches!(e, infra::errors::Error::TrialPeriodExpired) {
            log::error!("Error processing request {org_id}/_hec: {e}");
        }
    }
    let (status, reply) = hec_reply(result);
    let mut resp = if status.is_success() {
        MetaHttpResponse::json(reply)
    } else {
        (status, Json(reply)).into_response()
    };

    insert_process_time_header(process_time, resp.headers_mut());

    resp
}

// cloud builds run check_ingestion_allowed first, which needs a live org
#[cfg(all(test, not(feature = "cloud")))]
mod tests {
    use axum::http::header::CONTENT_TYPE;
    use config::utils::json;
    use ingestion_common::{RecordStatus, StreamStatus};

    use super::*;

    async fn call_otlp_logs_write(
        content_type: &str,
        body: &'static [u8],
    ) -> (StatusCode, HeaderMap, json::Value) {
        let mut headers = HeaderMap::new();
        headers.insert(CONTENT_TYPE, content_type.parse().unwrap());
        let resp = otlp_logs_write(
            Path("default".to_string()),
            Headers(UserEmail {
                user_id: "a@a.com".to_string(),
            }),
            headers,
            Bytes::from_static(body),
        )
        .await;
        let status = resp.status();
        let resp_headers = resp.headers().clone();
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        (status, resp_headers, json::from_slice(&body).unwrap())
    }

    #[test]
    fn kinesis_refusals_over_the_decompressed_limit_are_not_retried_by_firehose() {
        let status = |e| kinesis_error_status(&e);
        assert_eq!(
            status(infra::errors::Error::PayloadTooLarge("x".into())),
            StatusCode::PAYLOAD_TOO_LARGE
        );
        assert_eq!(
            status(infra::errors::Error::ResourceError("x".into())),
            StatusCode::SERVICE_UNAVAILABLE
        );
        assert_eq!(
            status(infra::errors::Error::IngestionError("x".into())),
            StatusCode::BAD_REQUEST
        );
    }

    fn written(successful: u32, failed: u32, policy_dropped: u32) -> IngestionResponse {
        let mut stream = StreamStatus::new("s");
        stream.status = RecordStatus {
            successful,
            failed,
            error: if failed > 0 {
                "too long".into()
            } else {
                String::new()
            },
            policy_dropped,
        };
        IngestionResponse::new(200, vec![stream])
    }

    #[test]
    fn undelivered_status_fails_only_a_write_that_kept_nothing() {
        let status = |resp: IngestionResponse| undelivered_status(&resp).map(|(s, _)| s);
        assert_eq!(status(written(10, 0, 0)), None);
        assert_eq!(status(written(0, 0, 0)), None);
        assert_eq!(status(written(5, 5, 0)), None);
        assert_eq!(status(written(0, 5, 5)), None);
        assert_eq!(status(written(0, 5, 0)), Some(StatusCode::BAD_REQUEST));
        assert_eq!(status(written(0, 5, 2)), Some(StatusCode::BAD_REQUEST));
        assert_eq!(
            status(written(10, 0, 0).with_write_failed(true)),
            Some(StatusCode::INTERNAL_SERVER_ERROR)
        );
        assert_eq!(
            status(written(0, 0, 0).with_stream_skipped(true)),
            Some(StatusCode::INTERNAL_SERVER_ERROR)
        );
    }

    #[tokio::test]
    async fn a_failed_write_answers_its_status_in_the_reply_and_its_body() {
        let reply = |resp: IngestionResponse| async {
            let resp = ingested_response(resp);
            let status = resp.status();
            let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
                .await
                .unwrap();
            let body: json::Value = json::from_slice(&body).unwrap();
            (status, body["code"].as_u64())
        };
        assert_eq!(reply(written(3, 0, 0)).await, (StatusCode::OK, Some(200)));
        let overloaded = written(3, 0, 0)
            .with_write_failed(true)
            .with_write_status(Some(503));
        let expected = (StatusCode::SERVICE_UNAVAILABLE, Some(503));
        assert_eq!(reply(overloaded).await, expected);
        let faulted = written(3, 0, 0).with_write_failed(true);
        let expected = (StatusCode::INTERNAL_SERVER_ERROR, Some(500));
        assert_eq!(reply(faulted).await, expected);
    }

    #[test]
    fn undelivered_status_names_the_stream_and_its_error() {
        let (_, reason) = undelivered_status(&written(0, 3, 0)).unwrap();
        assert_eq!(reason, "stream s: too long");
    }

    #[tokio::test]
    async fn test_otlp_logs_invalid_json_is_rpc_status() {
        let (status, headers, body) = call_otlp_logs_write(CONTENT_TYPE_JSON, b"{not json").await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(headers[CONTENT_TYPE], CONTENT_TYPE_JSON);
        assert_eq!(body["code"], 3);
        assert!(
            body["message"]
                .as_str()
                .unwrap()
                .starts_with("Invalid json:")
        );
    }

    #[tokio::test]
    async fn test_otlp_logs_unsupported_content_type_is_rpc_status() {
        let (status, headers, body) = call_otlp_logs_write("text/plain", b"hello").await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(headers[CONTENT_TYPE], CONTENT_TYPE_JSON);
        assert_eq!(body["code"], 3);
        let message = body["message"].as_str().unwrap();
        assert!(message.contains(CONTENT_TYPE_JSON) && message.contains(CONTENT_TYPE_PROTO));
    }

    #[tokio::test]
    async fn hec_answers_a_blocked_org_with_its_400() {
        use common::{infra::config::ORG_STATUS_CACHE, meta::organization::OrgStatus};
        ORG_STATUS_CACHE.insert("hec_blocked_org".to_string(), OrgStatus::Blocked);
        let user = Headers(UserEmail {
            user_id: "a@a.com".into(),
        });
        let resp = hec(
            Path("hec_blocked_org".into()),
            user,
            Bytes::from_static(br#"{"event":"x"}"#),
        )
        .await;
        ORG_STATUS_CACHE.remove("hec_blocked_org");
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let body: json::Value = json::from_slice(&body).unwrap();
        assert_eq!(body, json::json!({"text": "Incorrect index", "code": 400}));
    }

    #[test]
    fn hec_reply_keeps_a_5xx_code_and_answers_an_overload_with_503() {
        use infra::errors::Error;
        let code = |c| Ok(HecStatus::Custom("x".to_string(), c).into());
        for (result, status) in [
            (Ok(HecStatus::Success.into()), StatusCode::OK),
            (Ok(HecStatus::InvalidIndex.into()), StatusCode::BAD_REQUEST),
            (code(503), StatusCode::SERVICE_UNAVAILABLE),
            (code(500), StatusCode::INTERNAL_SERVER_ERROR),
            (
                Err(Error::ResourceError("MemoryTableOverflowError".into())),
                StatusCode::SERVICE_UNAVAILABLE,
            ),
            (
                Err(Error::IngestionError("not an ingester".into())),
                StatusCode::BAD_REQUEST,
            ),
        ] {
            let (got, reply) = hec_reply(result);
            assert_eq!((got, reply.code), (status, status.as_u16()));
        }
    }
}
