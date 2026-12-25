// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.

use std::collections::HashSet;

use axum::{
    extract::{Path, Query},
    http::StatusCode,
    response::Response,
};
use config::{meta::stream::StreamType, utils::str::into_ofga_supported_format};
use db::authz::{list_permitted_objects, remove_ownership, set_ownership};
use openobserve_api_common::extractors::Headers;
use openobserve_core::{
    auth::{UserEmail, is_ofga_object_visible},
    authz::{
        StreamAccessChecker, StreamPermissionResourceType,
        list::{
            SITE_ANNOTATION_QUEUES, Scope, StreamSet, authz_unavailable_response, readable_streams,
        },
        try_check_stream_permissions,
    },
    llm_evaluations::annotation_queues::{
        self, AnnotationQueue, AnnotationQueueError, AnnotationQueueItem, BatchItemError,
        EnqueueAnnotationQueueItem, ListAnnotationQueueItemsFilter, PinnedScoreConfig,
        ResolvedBatchEnqueueItem,
    },
    self_reporting::llm_scores_writer,
};

use crate::{
    common::meta::{authz::Authz, http::HttpResponse as MetaHttpResponse},
    models::{
        annotation_queues::{
            AnnotationQueueItemDetailResponseBody, AnnotationQueueItemResponseBody,
            AnnotationQueueItemSelectionRequestBody, AnnotationQueueResponseBody,
            ArchiveAnnotationQueueItemsResponseBody, BatchEnqueueAnnotationQueueItemsRequestBody,
            BatchEnqueueAnnotationQueueItemsResponseBody, BatchEnqueueItemErrorResponseBody,
            ClearAnnotationQueueItemsResponseBody, CreateAnnotationQueueRequestBody,
            EnqueueAnnotationQueueItemRequestBody, ListAnnotationQueueItemsQuery,
            ListAnnotationQueueItemsResponseBody, ListAnnotationQueuesResponseBody,
            ListQueueReviewsResponseBody, MAX_BATCH_ENQUEUE_ITEMS,
            ReviewAnnotationQueueItemRequestBody, UpdateAnnotationQueueRequestBody,
        },
        annotations::AnnotateResponseBody,
    },
};

pub const MAX_BATCH_ENQUEUE_BODY_BYTES: usize = 1024 * 1024;

/// If `err`'s root cause is a retryable search-admission error (cancellation or
/// ratelimit), return the 429 message it should map to instead of a 500.
fn retryable_search_error_message(err: &anyhow::Error) -> Option<String> {
    let infra::errors::Error::ErrorCode(code) = err.downcast_ref::<infra::errors::Error>()? else {
        return None;
    };
    matches!(
        code,
        infra::errors::ErrorCodes::SearchCancelQuery(_)
            | infra::errors::ErrorCodes::RatelimitExceeded(_)
    )
    .then(|| code.get_message())
}

fn annotation_queue_error_parts(value: AnnotationQueueError) -> (StatusCode, String) {
    match value {
        AnnotationQueueError::Database(err) => {
            log::error!("[AnnotationQueue] internal error: {err}");
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "Internal server error".to_string(),
            )
        }
        AnnotationQueueError::Publish(err) => {
            log::error!("[AnnotationQueue] failed to publish review Scores: {err}");
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "Failed to publish review Scores".to_string(),
            )
        }
        AnnotationQueueError::Search(err) => {
            if let Some(message) = retryable_search_error_message(&err) {
                log::warn!(
                    "[AnnotationQueue] Workbench Scores query cancelled/rate-limited: {err}"
                );
                return (StatusCode::TOO_MANY_REQUESTS, message);
            }
            log::error!("[AnnotationQueue] failed to query Workbench Scores: {err}");
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "Failed to query Workbench Scores".to_string(),
            )
        }
        AnnotationQueueError::MalformedReviewScore(err) => {
            log::error!("[AnnotationQueue] malformed review Score: {err}");
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "Malformed review Score".to_string(),
            )
        }
        AnnotationQueueError::MalformedMachineScore(err) => {
            log::error!("[AnnotationQueue] malformed machine Score: {err}");
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "Malformed machine Score".to_string(),
            )
        }
        AnnotationQueueError::QueueItemSourceStreamNotFound => {
            log::error!("[AnnotationQueue] Queue Item has no machine Score source stream");
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "Queue Item source stream not found".to_string(),
            )
        }
        AnnotationQueueError::AmbiguousQueueItemSourceStream => {
            log::error!("[AnnotationQueue] Queue Item resolves to multiple source streams");
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "Queue Item source stream is ambiguous".to_string(),
            )
        }
        AnnotationQueueError::Hydration(err) => {
            if let Some(message) = retryable_search_error_message(&err) {
                log::warn!("[AnnotationQueue] Queue Item hydration cancelled/rate-limited: {err}");
                return (StatusCode::TOO_MANY_REQUESTS, message);
            }
            log::error!("[AnnotationQueue] failed to hydrate Queue Item: {err}");
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "Failed to hydrate Queue Item".to_string(),
            )
        }
        error @ (AnnotationQueueError::MissingName
        | AnnotationQueueError::MissingScoreConfigs
        | AnnotationQueueError::DuplicateScoreConfigRowIds
        | AnnotationQueueError::TargetDatasetNotFound
        | AnnotationQueueError::InvalidQueueItemStatus(_)
        | AnnotationQueueError::InvalidQueueItemScope(_)
        | AnnotationQueueError::InvalidQueueId
        | AnnotationQueueError::InvalidQueueItemReference(_)
        | AnnotationQueueError::QueueItemRefTypeNotAllowed(_)
        | AnnotationQueueError::MissingQueueItemIds
        | AnnotationQueueError::InvalidQueueItemIds
        | AnnotationQueueError::DuplicateQueueItemIds
        | AnnotationQueueError::Annotation(_)) => (StatusCode::BAD_REQUEST, error.to_string()),
        error @ AnnotationQueueError::InvalidScoreConfigRowIds(_) => {
            (StatusCode::BAD_REQUEST, error.to_string())
        }
        error @ AnnotationQueueError::DuplicateLogicalScoreConfig { .. } => {
            (StatusCode::BAD_REQUEST, error.to_string())
        }
        AnnotationQueueError::NotFound => (
            StatusCode::NOT_FOUND,
            "Annotation Queue not found".to_string(),
        ),
        AnnotationQueueError::QueueItemNotFound => (
            StatusCode::NOT_FOUND,
            "Annotation Queue Item not found".to_string(),
        ),
        error @ (AnnotationQueueError::DuplicateName
        | AnnotationQueueError::StaleBindings
        | AnnotationQueueError::ArchivedQueueItem
        | AnnotationQueueError::QueueItemAlreadyQueued) => {
            (StatusCode::CONFLICT, error.to_string())
        }
    }
}

fn annotation_queue_error_response(value: AnnotationQueueError) -> Response {
    let (status, message) = annotation_queue_error_parts(value);
    match status {
        StatusCode::BAD_REQUEST => MetaHttpResponse::bad_request(message),
        StatusCode::NOT_FOUND => MetaHttpResponse::not_found(message),
        StatusCode::CONFLICT => MetaHttpResponse::conflict(message),
        StatusCode::TOO_MANY_REQUESTS => MetaHttpResponse::too_many_requests(message),
        _ => MetaHttpResponse::internal_error(message),
    }
}

async fn permitted_objects(
    org_id: &str,
    user_id: &str,
    permission: &str,
    object_type: &str,
) -> Result<Option<Vec<String>>, Response> {
    openobserve_api_common::auth::validator::list_objects_for_user(
        org_id,
        user_id,
        permission,
        object_type,
    )
    .await
    .map_err(|error| openobserve_core::authz::unavailable::list_error_response(&error))
}

fn score_configs_visible(
    org_id: &str,
    score_configs: &[PinnedScoreConfig],
    permitted_score_configs: Option<&[String]>,
) -> bool {
    score_configs.iter().all(|score_config| {
        is_ofga_object_visible(
            org_id,
            "score_config",
            &score_config.entity_id,
            permitted_score_configs,
        )
    })
}

/// Return Queues for which the caller can see both the Queue object and every
/// pinned Score Config. Discovery shares this projection so Queue membership
/// cannot leak an otherwise hidden Queue.
pub(crate) async fn visible_annotation_queues_for_user(
    org_id: &str,
    user_id: &str,
) -> Result<Vec<AnnotationQueue>, Response> {
    let permitted_queues = permitted_objects(org_id, user_id, "GET", "annotation_queue").await?;
    let permitted_score_configs = permitted_objects(org_id, user_id, "GET", "score_config").await?;
    let queues = annotation_queues::list(org_id)
        .await
        .map_err(annotation_queue_error_response)?;

    Ok(queues
        .into_iter()
        .filter(|queue| {
            is_ofga_object_visible(
                org_id,
                "annotation_queue",
                &queue.id,
                permitted_queues.as_deref(),
            ) && score_configs_visible(
                org_id,
                &queue.score_configs,
                permitted_score_configs.as_deref(),
            )
        })
        .collect())
}

/// Enforce the Queue's transitive Score Config dependency for an individual
/// Queue route. Route middleware checks the primary Queue permission; this
/// secondary check protects the Queue's rubric dimensions.
pub(crate) async fn ensure_annotation_queue_score_configs_visible(
    org_id: &str,
    user_id: &str,
    queue_id: &str,
) -> Result<AnnotationQueue, Response> {
    let queue = annotation_queues::get(org_id, queue_id)
        .await
        .map_err(annotation_queue_error_response)?;
    let permitted_score_configs = permitted_objects(org_id, user_id, "GET", "score_config").await?;
    if !score_configs_visible(
        org_id,
        &queue.score_configs,
        permitted_score_configs.as_deref(),
    ) {
        return Err(MetaHttpResponse::forbidden(
            "One or more Queue Score Configs are not accessible",
        ));
    }
    Ok(queue)
}

async fn ensure_requested_score_configs_visible(
    org_id: &str,
    user_id: &str,
    row_ids: &[String],
) -> Result<(), Response> {
    let score_configs = annotation_queues::resolve_pinned_score_configs(org_id, row_ids)
        .await
        .map_err(annotation_queue_error_response)?;
    let permitted_score_configs = permitted_objects(org_id, user_id, "GET", "score_config").await?;
    if !score_configs_visible(org_id, &score_configs, permitted_score_configs.as_deref()) {
        return Err(MetaHttpResponse::forbidden(
            "One or more selected Score Configs are not accessible",
        ));
    }
    Ok(())
}

/// Forbidden naming `stream` unless the caller may search that traces stream; one OpenFGA Check.
pub(crate) async fn ensure_source_stream_readable(
    org_id: &str,
    user_id: &str,
    stream: &str,
    action: &str,
) -> Result<(), Response> {
    match try_check_stream_permissions(
        stream,
        org_id,
        user_id,
        &StreamType::Traces,
        StreamPermissionResourceType::Search,
    )
    .await
    {
        Ok(true) => Ok(()),
        Ok(false) => Err(MetaHttpResponse::forbidden(format!(
            "Read access to traces stream '{stream}' is required to {action}"
        ))),
        Err(e) => Err(openobserve_core::authz::unavailable::unavailable_response(
            openobserve_core::authz::unavailable::SITE_STREAM_CHECK,
            e,
        )),
    }
}

fn traces_ofga_key() -> &'static str {
    o2_openfga::meta::mapping::OFGA_MODELS
        .get("traces")
        .map_or("traces", |model| model.key)
}

/// `items` with previews hidden where the caller cannot read the source stream; at most one List.
async fn hide_previews_for_user(
    org_id: &str,
    user_id: &str,
    items: Vec<AnnotationQueueItem>,
) -> Result<Vec<AnnotationQueueItem>, Response> {
    if items.iter().all(|item| item.input_preview.is_none()) {
        return Ok(items);
    }
    let permitted = list_permitted_objects(org_id, user_id, "GET", traces_ofga_key())
        .await
        .map_err(|error| openobserve_core::authz::unavailable::list_error_response(&error))?;
    Ok(hide_unreadable_previews(
        org_id,
        items,
        permitted.as_deref(),
    ))
}

/// Nulls each preview whose source stream `permitted` does not cover; `None` permits all. [pure]
fn hide_unreadable_previews(
    org_id: &str,
    mut items: Vec<AnnotationQueueItem>,
    permitted: Option<&[String]>,
) -> Vec<AnnotationQueueItem> {
    let Some(permitted) = permitted else {
        return items;
    };
    for item in &mut items {
        // An unresolved stream is readable only under the org-wide traces grant.
        let object_id = item
            .source_stream
            .as_deref()
            .map_or_else(|| format!("_all_{org_id}"), into_ofga_supported_format);
        let readable =
            is_ofga_object_visible(org_id, traces_ofga_key(), &object_id, Some(permitted));
        if !readable {
            item.input_preview = None;
        }
    }
    items
}

fn validate_batch_enqueue_len(len: usize) -> Result<(), Response> {
    if len == 0 {
        return Err(MetaHttpResponse::bad_request("items cannot be empty"));
    }
    if len > MAX_BATCH_ENQUEUE_ITEMS {
        return Err(MetaHttpResponse::bad_request(format!(
            "Cannot enqueue more than {MAX_BATCH_ENQUEUE_ITEMS} items in a single batch"
        )));
    }
    Ok(())
}

async fn readable_traces_streams_with(
    checker: &dyn StreamAccessChecker,
    org_id: &str,
    user_id: &str,
    streams: HashSet<String>,
) -> Result<Option<HashSet<String>>, Response> {
    if streams.is_empty() {
        return Ok(None);
    }
    let wanted: StreamSet = streams
        .into_iter()
        .map(|name| (StreamType::Traces, name))
        .collect();
    readable_streams(
        checker,
        SITE_ANNOTATION_QUEUES,
        user_id,
        org_id,
        wanted,
        &Scope::every(),
    )
    .await
    .map(|allowed| allowed.map(|set| set.into_iter().map(|(_, name)| name).collect()))
    .map_err(authz_unavailable_response)
}

fn partition_authorized_batch_items(
    items: Vec<ResolvedBatchEnqueueItem>,
    readable: Option<&HashSet<String>>,
) -> (
    Vec<ResolvedBatchEnqueueItem>,
    Vec<BatchEnqueueItemErrorResponseBody>,
) {
    let mut authorized = Vec::with_capacity(items.len());
    let mut denied = Vec::new();
    for item in items {
        if readable.is_none_or(|allowed| allowed.contains(item.source_stream())) {
            authorized.push(item);
        } else {
            denied.push(BatchEnqueueItemErrorResponseBody {
                index: item.index(),
                ref_type: item.ref_type().to_string(),
                ref_id: item.ref_id().to_string(),
                status: StatusCode::FORBIDDEN.as_u16(),
                error: format!(
                    "Read access to traces stream '{}' is required to add this item",
                    item.source_stream()
                ),
            });
        }
    }
    (authorized, denied)
}

fn batch_item_error(
    index: usize,
    ref_type: String,
    ref_id: String,
    err: BatchItemError,
) -> BatchEnqueueItemErrorResponseBody {
    let (status, error) = match err {
        BatchItemError::AlreadyArchived => (StatusCode::CONFLICT, err.to_string()),
        BatchItemError::Queue(err) => annotation_queue_error_parts(err),
    };
    BatchEnqueueItemErrorResponseBody {
        index,
        ref_type,
        ref_id,
        status: status.as_u16(),
        error,
    }
}

/// EnqueueAnnotationQueueItem
#[utoipa::path(
    post,
    path = "/{org_id}/annotation_queues/{queue_id}/items",
    context_path = "/api",
    tag = "AnnotationQueues",
    operation_id = "EnqueueAnnotationQueueItem",
    summary = "Add a discovered item to an Annotation Queue",
    description = "Adds a discovered span, trace, or session to one Annotation Queue. Returns a conflict when the same reference is already in the Queue. Requires read access to the item's traces stream.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("queue_id" = String, Path, description = "Destination Annotation Queue ID"),
    ),
    request_body(content = inline(EnqueueAnnotationQueueItemRequestBody), description = "Discovered item reference"),
    responses(
        (status = 200, body = inline(AnnotationQueueItemResponseBody)),
        (status = 400, description = "Bad Request", body = ()),
        (status = 403, description = "No read access to the item's traces stream", body = ()),
        (status = 404, description = "Annotation Queue not found", body = ()),
        (status = 409, description = "Item is already queued in this Annotation Queue", body = ()),
    ),
    extensions(("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false})), ("x-o2-ratelimit" = json!({"module": "AnnotationQueues", "operation": "create"}))),
)]
pub async fn enqueue_annotation_queue_item(
    Path((org_id, queue_id)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
    axum::Json(body): axum::Json<EnqueueAnnotationQueueItemRequestBody>,
) -> Response {
    if let Err(response) =
        ensure_annotation_queue_score_configs_visible(&org_id, &user.user_id, &queue_id).await
    {
        return response;
    }
    let resolved =
        match annotation_queues::resolve_enqueue_item(&org_id, &queue_id, body.into()).await {
            Ok(resolved) => resolved,
            Err(err) => return annotation_queue_error_response(err),
        };
    if let Err(response) = ensure_source_stream_readable(
        &org_id,
        &user.user_id,
        resolved.source_stream(),
        "add this item",
    )
    .await
    {
        return response;
    }
    match annotation_queues::insert_enqueue_item(resolved).await {
        Ok(item) => MetaHttpResponse::json(AnnotationQueueItemResponseBody::from(item)),
        Err(err) => annotation_queue_error_response(err),
    }
}

/// EnqueueAnnotationQueueItemsBatch
#[utoipa::path(
    post,
    path = "/{org_id}/annotation_queues/{queue_id}/items/batch",
    context_path = "/api",
    tag = "AnnotationQueues",
    operation_id = "EnqueueAnnotationQueueItemsBatch",
    summary = "Add a batch of discovered items to an Annotation Queue",
    description = "Adds up to 500 discovered spans, traces, or sessions to one Annotation Queue in a single request, performing one queue visibility check and one traces stream list check.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("queue_id" = String, Path, description = "Destination Annotation Queue ID"),
    ),
    request_body(content = inline(BatchEnqueueAnnotationQueueItemsRequestBody), description = "Discovered item references"),
    responses(
        (status = 200, body = inline(BatchEnqueueAnnotationQueueItemsResponseBody)),
        (status = 400, description = "Bad Request", body = ()),
        (status = 403, description = "One or more Queue Score Configs are not accessible", body = ()),
        (status = 404, description = "Annotation Queue not found", body = ()),
    ),
    extensions(("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false})), ("x-o2-ratelimit" = json!({"module": "AnnotationQueues", "operation": "create"}))),
)]
pub async fn enqueue_annotation_queue_items_batch(
    Path((org_id, queue_id)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
    axum::Json(body): axum::Json<BatchEnqueueAnnotationQueueItemsRequestBody>,
) -> Response {
    if let Err(response) = validate_batch_enqueue_len(body.items.len()) {
        return response;
    }
    let queue = match ensure_annotation_queue_score_configs_visible(
        &org_id,
        &user.user_id,
        &queue_id,
    )
    .await
    {
        Ok(queue) => queue,
        Err(response) => return response,
    };
    let items: Vec<EnqueueAnnotationQueueItem> = body.items.into_iter().map(Into::into).collect();
    let resolved =
        match annotation_queues::resolve_enqueue_items_batch(&org_id, &queue, items).await {
            Ok(resolved) => resolved,
            Err(err) => return annotation_queue_error_response(err),
        };
    let distinct_streams: HashSet<String> = resolved
        .items
        .iter()
        .map(|item| item.source_stream().to_string())
        .collect();
    let checker = openobserve_core::authz::active_checker();
    let readable = match readable_traces_streams_with(
        checker.as_ref(),
        &org_id,
        &user.user_id,
        distinct_streams,
    )
    .await
    {
        Ok(readable) => readable,
        Err(response) => return response,
    };

    let mut errors: Vec<BatchEnqueueItemErrorResponseBody> = resolved
        .errors
        .into_iter()
        .map(|err| batch_item_error(err.index, err.ref_type, err.ref_id, err.error))
        .collect();
    let (authorized, denied) = partition_authorized_batch_items(resolved.items, readable.as_ref());
    errors.extend(denied);

    let insert_outcome =
        match annotation_queues::insert_enqueue_items_batch(&org_id, &queue_id, authorized).await {
            Ok(outcome) => outcome,
            Err(err) => return annotation_queue_error_response(err),
        };
    for err in insert_outcome.errors {
        errors.push(batch_item_error(
            err.index,
            err.ref_type,
            err.ref_id,
            err.error,
        ));
    }
    errors.sort_by_key(|err| err.index);

    MetaHttpResponse::json(BatchEnqueueAnnotationQueueItemsResponseBody {
        enqueued: insert_outcome.enqueued,
        skipped: insert_outcome.skipped,
        errors,
    })
}

/// GetAnnotationQueueItem
#[utoipa::path(
    get,
    path = "/{org_id}/annotation_queues/{queue_id}/items/{queue_item_id}",
    context_path = "/api",
    tag = "AnnotationQueues",
    operation_id = "GetAnnotationQueueItem",
    summary = "Get one hydrated Annotation Queue Item",
    description = "Uses the Queue Item's stored trace start time through now to load its latest machine Scores, resolve the source trace stream, and hydrate its business input, output, and trace context. Requires read access to that traces stream.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("queue_id" = String, Path, description = "Annotation Queue ID"),
        ("queue_item_id" = String, Path, description = "Annotation Queue Item ID"),
    ),
    responses(
        (status = 200, body = inline(AnnotationQueueItemDetailResponseBody)),
        (status = 403, description = "No read access to the item's traces stream", body = ()),
        (status = 404, description = "Queue or Queue Item not found", body = ()),
        (status = 500, description = "Score lookup or source hydration failed", body = ()),
    ),
    extensions(("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})), ("x-o2-ratelimit" = json!({"module": "AnnotationQueues", "operation": "get"}))),
)]
pub async fn get_annotation_queue_item(
    Path((org_id, queue_id, queue_item_id)): Path<(String, String, String)>,
    Headers(user): Headers<UserEmail>,
) -> Response {
    if let Err(response) =
        ensure_annotation_queue_score_configs_visible(&org_id, &user.user_id, &queue_id).await
    {
        return response;
    }
    let resolved =
        match annotation_queues::resolve_item_detail(&org_id, &queue_id, &queue_item_id).await {
            Ok(resolved) => resolved,
            Err(err) => return annotation_queue_error_response(err),
        };
    if let Err(response) = ensure_source_stream_readable(
        &org_id,
        &user.user_id,
        resolved.source_stream(),
        "open this item",
    )
    .await
    {
        return response;
    }
    match annotation_queues::hydrate_item_detail(resolved).await {
        Ok(item) => MetaHttpResponse::json(AnnotationQueueItemDetailResponseBody::from(item)),
        Err(err) => annotation_queue_error_response(err),
    }
}

/// ReviewAnnotationQueueItem
#[utoipa::path(
    post,
    path = "/{org_id}/annotation_queues/{queue_id}/items/{queue_item_id}/reviews",
    context_path = "/api",
    tag = "AnnotationQueues",
    operation_id = "ReviewAnnotationQueueItem",
    summary = "Submit one complete N/N Workbench review",
    description = "Validates exact pinned Score Config coverage, writes the immutable review to _llm_scores, and then advances the QueueItem workflow projection to reviewed.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("queue_id" = String, Path, description = "Annotation Queue ID"),
        ("queue_item_id" = String, Path, description = "Annotation Queue Item ID"),
    ),
    request_body(content = inline(ReviewAnnotationQueueItemRequestBody), description = "Complete N/N review"),
    responses(
        (status = 200, body = inline(AnnotateResponseBody)),
        (status = 400, description = "Incomplete or invalid review", body = ()),
        (status = 404, description = "Queue or Queue Item not found", body = ()),
        (status = 409, description = "Stale bindings or archived Queue Item", body = ()),
    ),
    extensions(("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false})), ("x-o2-ratelimit" = json!({"module": "AnnotationQueues", "operation": "update"}))),
)]
pub async fn review_annotation_queue_item(
    Path((org_id, queue_id, queue_item_id)): Path<(String, String, String)>,
    Headers(user): Headers<UserEmail>,
    axum::Json(body): axum::Json<ReviewAnnotationQueueItemRequestBody>,
) -> Response {
    if let Err(response) =
        ensure_annotation_queue_score_configs_visible(&org_id, &user.user_id, &queue_id).await
    {
        return response;
    }
    match annotation_queues::submit_review(
        &org_id,
        &queue_id,
        &queue_item_id,
        &user.user_id,
        body.into(),
        |publish_org_id, records| async move {
            llm_scores_writer::publish(&publish_org_id, &records).await
        },
    )
    .await
    {
        Ok(prepared) => MetaHttpResponse::json(AnnotateResponseBody::from(&prepared)),
        Err(err) => annotation_queue_error_response(err),
    }
}

/// ListAnnotationQueueItemReviews
#[utoipa::path(
    get,
    path = "/{org_id}/annotation_queues/{queue_id}/items/{queue_item_id}/reviews",
    context_path = "/api",
    tag = "AnnotationQueues",
    operation_id = "ListAnnotationQueueItemReviews",
    summary = "List complete Workbench reviews from _llm_scores",
    description = "Reads the authoritative annotation Score events, collapses idempotent retries, groups them by review submission ID, and omits incomplete N/N groups.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("queue_id" = String, Path, description = "Annotation Queue ID"),
        ("queue_item_id" = String, Path, description = "Annotation Queue Item ID"),
    ),
    responses(
        (status = 200, description = "Complete review submissions", content_type = "application/json", body = ListQueueReviewsResponseBody),
        (status = 404, description = "Queue or Queue Item not found", body = ()),
    ),
    extensions(("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})), ("x-o2-ratelimit" = json!({"module": "AnnotationQueues", "operation": "list"}))),
)]
pub async fn list_annotation_queue_item_reviews(
    Path((org_id, queue_id, queue_item_id)): Path<(String, String, String)>,
    Headers(user): Headers<UserEmail>,
) -> Response {
    if let Err(response) =
        ensure_annotation_queue_score_configs_visible(&org_id, &user.user_id, &queue_id).await
    {
        return response;
    }
    match annotation_queues::list_reviews(&org_id, &queue_id, &queue_item_id).await {
        Ok(list) => MetaHttpResponse::json(ListQueueReviewsResponseBody { list }),
        Err(err) => annotation_queue_error_response(err),
    }
}

/// ArchiveAnnotationQueueItems
#[utoipa::path(
    post,
    path = "/{org_id}/annotation_queues/{queue_id}/items/archive",
    context_path = "/api",
    tag = "AnnotationQueues",
    operation_id = "ArchiveAnnotationQueueItems",
    summary = "Archive selected Annotation Queue Items",
    description = "Soft-removes selected Queue Items from the active workflow by setting archivedAt. Existing review Scores in _llm_scores are retained.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("queue_id" = String, Path, description = "Annotation Queue ID"),
    ),
    request_body(content = inline(AnnotationQueueItemSelectionRequestBody), description = "Selected Queue Item IDs"),
    responses(
        (status = 200, body = inline(ArchiveAnnotationQueueItemsResponseBody)),
        (status = 400, description = "Bad Request", body = ()),
        (status = 404, description = "Annotation Queue not found", body = ()),
    ),
    extensions(("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false})), ("x-o2-ratelimit" = json!({"module": "AnnotationQueues", "operation": "update"}))),
)]
pub async fn archive_annotation_queue_items(
    Path((org_id, queue_id)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
    axum::Json(body): axum::Json<AnnotationQueueItemSelectionRequestBody>,
) -> Response {
    if let Err(response) =
        ensure_annotation_queue_score_configs_visible(&org_id, &user.user_id, &queue_id).await
    {
        return response;
    }
    match annotation_queues::archive_items(&org_id, &queue_id, body.into()).await {
        Ok(archived_count) => {
            MetaHttpResponse::json(ArchiveAnnotationQueueItemsResponseBody { archived_count })
        }
        Err(err) => annotation_queue_error_response(err),
    }
}

/// ClearAnnotationQueueItems
#[utoipa::path(
    delete,
    path = "/{org_id}/annotation_queues/{queue_id}/items",
    context_path = "/api",
    tag = "AnnotationQueues",
    operation_id = "ClearAnnotationQueueItems",
    summary = "Clear selected Annotation Queue Items",
    description = "Permanently removes selected QueueItem workflow rows. Existing immutable review Scores in _llm_scores are retained.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("queue_id" = String, Path, description = "Annotation Queue ID"),
    ),
    request_body(content = inline(AnnotationQueueItemSelectionRequestBody), description = "Selected Queue Item IDs"),
    responses(
        (status = 200, body = inline(ClearAnnotationQueueItemsResponseBody)),
        (status = 400, description = "Bad Request", body = ()),
        (status = 404, description = "Annotation Queue not found", body = ()),
    ),
    extensions(("x-o2-mcp" = json!({"enabled": true, "requires_confirmation": true, "readOnlyHint": false})), ("x-o2-ratelimit" = json!({"module": "AnnotationQueues", "operation": "delete"}))),
)]
pub async fn clear_annotation_queue_items(
    Path((org_id, queue_id)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
    axum::Json(body): axum::Json<AnnotationQueueItemSelectionRequestBody>,
) -> Response {
    if let Err(response) =
        ensure_annotation_queue_score_configs_visible(&org_id, &user.user_id, &queue_id).await
    {
        return response;
    }
    match annotation_queues::clear_items(&org_id, &queue_id, body.into()).await {
        Ok(cleared_count) => {
            MetaHttpResponse::json(ClearAnnotationQueueItemsResponseBody { cleared_count })
        }
        Err(err) => annotation_queue_error_response(err),
    }
}

/// ListAnnotationQueueItems
#[utoipa::path(
    get,
    path = "/{org_id}/annotation_queues/items",
    context_path = "/api",
    tag = "AnnotationQueues",
    operation_id = "ListAnnotationQueueItems",
    summary = "List Annotation Queue Items",
    description = "Lists queue memberships across every visible Annotation Queue in the organization. Each membership is returned independently, even when queues reference the same target. `inputPreview` is null for items whose traces stream the caller cannot read.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ListAnnotationQueueItemsQuery,
    ),
    responses(
        (status = 200, body = inline(ListAnnotationQueueItemsResponseBody)),
        (status = 400, description = "Bad Request", body = ()),
    ),
    extensions(("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})), ("x-o2-ratelimit" = json!({"module": "AnnotationQueues", "operation": "list"}))),
)]
pub async fn list_annotation_queue_items(
    Path(org_id): Path<String>,
    Headers(user): Headers<UserEmail>,
    Query(query): Query<ListAnnotationQueueItemsQuery>,
) -> Response {
    let filter = match ListAnnotationQueueItemsFilter::try_from((
        query.queue_id,
        query.queue_status,
        query.scope,
    )) {
        Ok(filter) => filter,
        Err(err) => return annotation_queue_error_response(err),
    };
    let visible_queue_ids: HashSet<String> =
        match visible_annotation_queues_for_user(&org_id, &user.user_id).await {
            Ok(queues) => queues.into_iter().map(|queue| queue.id).collect(),
            Err(response) => return response,
        };

    match annotation_queues::list_items(&org_id, filter).await {
        Ok(items) => {
            let items: Vec<_> = items
                .into_iter()
                .filter(|item| visible_queue_ids.contains(&item.queue_id))
                .collect();
            match hide_previews_for_user(&org_id, &user.user_id, items).await {
                Ok(items) => {
                    MetaHttpResponse::json(ListAnnotationQueueItemsResponseBody::from(items))
                }
                Err(response) => response,
            }
        }
        Err(err) => annotation_queue_error_response(err),
    }
}

/// ListAnnotationQueues
#[utoipa::path(
    get,
    path = "/{org_id}/annotation_queues",
    context_path = "/api",
    tag = "AnnotationQueues",
    operation_id = "ListAnnotationQueues",
    summary = "List Annotation Queues",
    description = "Lists the Annotation Queues in the organization and their pinned Score Config versions.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    responses((status = 200, body = inline(ListAnnotationQueuesResponseBody))),
    extensions(("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})), ("x-o2-ratelimit" = json!({"module": "AnnotationQueues", "operation": "list"}))),
)]
pub async fn list_annotation_queues(
    Path(org_id): Path<String>,
    Headers(user): Headers<UserEmail>,
) -> Response {
    match visible_annotation_queues_for_user(&org_id, &user.user_id).await {
        Ok(queues) => MetaHttpResponse::json(ListAnnotationQueuesResponseBody::from(queues)),
        Err(response) => response,
    }
}

/// CreateAnnotationQueue
#[utoipa::path(
    post,
    path = "/{org_id}/annotation_queues",
    context_path = "/api",
    tag = "AnnotationQueues",
    operation_id = "CreateAnnotationQueue",
    summary = "Create an Annotation Queue",
    description = "Creates an Annotation Queue whose rubric is pinned to immutable Score Config row IDs.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    request_body(content = inline(CreateAnnotationQueueRequestBody), description = "Annotation Queue payload"),
    responses(
        (status = 200, body = inline(AnnotationQueueResponseBody)),
        (status = 400, description = "Bad Request", body = ()),
        (status = 409, description = "Conflict", body = ()),
    ),
    extensions(("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false})), ("x-o2-ratelimit" = json!({"module": "AnnotationQueues", "operation": "create"}))),
)]
pub async fn create_annotation_queue(
    Path(org_id): Path<String>,
    Headers(user): Headers<UserEmail>,
    axum::Json(body): axum::Json<CreateAnnotationQueueRequestBody>,
) -> Response {
    if let Err(response) =
        ensure_requested_score_configs_visible(&org_id, &user.user_id, &body.score_config_row_ids)
            .await
    {
        return response;
    }
    match annotation_queues::create(&org_id, &user.user_id, body.into()).await {
        Ok(queue) => {
            set_ownership(&org_id, "annotation_queues", Authz::new(&queue.id)).await;
            MetaHttpResponse::json(AnnotationQueueResponseBody::from(queue))
        }
        Err(err) => annotation_queue_error_response(err),
    }
}

/// GetAnnotationQueue
#[utoipa::path(
    get,
    path = "/{org_id}/annotation_queues/{queue_id}",
    context_path = "/api",
    tag = "AnnotationQueues",
    operation_id = "GetAnnotationQueue",
    summary = "Get an Annotation Queue",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("queue_id" = String, Path, description = "Annotation Queue ID"),
    ),
    responses(
        (status = 200, body = inline(AnnotationQueueResponseBody)),
        (status = 404, description = "Not Found", body = ()),
    ),
    extensions(("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})), ("x-o2-ratelimit" = json!({"module": "AnnotationQueues", "operation": "get"}))),
)]
pub async fn get_annotation_queue(
    Path((org_id, queue_id)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
) -> Response {
    match ensure_annotation_queue_score_configs_visible(&org_id, &user.user_id, &queue_id).await {
        Ok(queue) => MetaHttpResponse::json(AnnotationQueueResponseBody::from(queue)),
        Err(response) => response,
    }
}

/// UpdateAnnotationQueue
#[utoipa::path(
    put,
    path = "/{org_id}/annotation_queues/{queue_id}",
    context_path = "/api",
    tag = "AnnotationQueues",
    operation_id = "UpdateAnnotationQueue",
    summary = "Update an Annotation Queue",
    description = "Replaces the Queue rubric when the submitted physical Score Config binding set is still current.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("queue_id" = String, Path, description = "Annotation Queue ID"),
    ),
    request_body(content = inline(UpdateAnnotationQueueRequestBody), description = "Annotation Queue payload"),
    responses(
        (status = 200, body = inline(AnnotationQueueResponseBody)),
        (status = 400, description = "Bad Request", body = ()),
        (status = 404, description = "Not Found", body = ()),
        (status = 409, description = "Conflict", body = ()),
    ),
    extensions(("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false})), ("x-o2-ratelimit" = json!({"module": "AnnotationQueues", "operation": "update"}))),
)]
pub async fn update_annotation_queue(
    Path((org_id, queue_id)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
    axum::Json(body): axum::Json<UpdateAnnotationQueueRequestBody>,
) -> Response {
    if let Err(response) =
        ensure_annotation_queue_score_configs_visible(&org_id, &user.user_id, &queue_id).await
    {
        return response;
    }
    if let Err(response) =
        ensure_requested_score_configs_visible(&org_id, &user.user_id, &body.score_config_row_ids)
            .await
    {
        return response;
    }
    match annotation_queues::update(&org_id, &queue_id, &user.user_id, body.into()).await {
        Ok(queue) => MetaHttpResponse::json(AnnotationQueueResponseBody::from(queue)),
        Err(err) => annotation_queue_error_response(err),
    }
}

/// DeleteAnnotationQueue
#[utoipa::path(
    delete,
    path = "/{org_id}/annotation_queues/{queue_id}",
    context_path = "/api",
    tag = "AnnotationQueues",
    operation_id = "DeleteAnnotationQueue",
    summary = "Delete an Annotation Queue",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("queue_id" = String, Path, description = "Annotation Queue ID"),
    ),
    responses(
        (status = 200, description = "Deleted", content_type = "application/json", body = inline(MetaHttpResponse)),
        (status = 404, description = "Not Found", body = ()),
    ),
    extensions(("x-o2-mcp" = json!({"enabled": true, "requires_confirmation": true, "readOnlyHint": false})), ("x-o2-ratelimit" = json!({"module": "AnnotationQueues", "operation": "delete"}))),
)]
pub async fn delete_annotation_queue(
    Path((org_id, queue_id)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
) -> Response {
    if let Err(response) =
        ensure_annotation_queue_score_configs_visible(&org_id, &user.user_id, &queue_id).await
    {
        return response;
    }
    match annotation_queues::delete(&org_id, &queue_id).await {
        Ok(()) => {
            remove_ownership(&org_id, "annotation_queues", Authz::new(&queue_id)).await;
            MetaHttpResponse::ok("Annotation Queue deleted")
        }
        Err(err) => annotation_queue_error_response(err),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Case name, permitted traces objects, item source stream, preview shown.
    type PreviewCase<'a> = (&'a str, Option<&'a [String]>, Option<&'a str>, bool);

    fn pinned_score_config(entity_id: &str) -> PinnedScoreConfig {
        PinnedScoreConfig {
            row_id: format!("row-{entity_id}"),
            entity_id: entity_id.to_string(),
            name: entity_id.to_string(),
            version: 1,
            data_type: infra::table::score_configs::ScoreConfigDataType::Numeric,
        }
    }

    #[test]
    fn queue_requires_visibility_of_every_pinned_score_config() {
        let configs = vec![
            pinned_score_config("config-1"),
            pinned_score_config("config-2"),
        ];

        assert!(score_configs_visible("org-1", &configs, None));
        assert!(score_configs_visible(
            "org-1",
            &configs,
            Some(&["score_config:_all_org-1".to_string()]),
        ));
        assert!(!score_configs_visible(
            "org-1",
            &configs,
            Some(&["score_config:config-1".to_string()]),
        ));
        assert!(score_configs_visible(
            "org-1",
            &configs,
            Some(&[
                "score_config:config-1".to_string(),
                "score_config:config-2".to_string(),
            ]),
        ));
    }

    #[test]
    fn hides_previews_of_unreadable_source_streams() {
        let item = |source_stream: Option<&str>| AnnotationQueueItem {
            id: "item-1".to_string(),
            org_id: "org-1".to_string(),
            queue_id: "queue-1".to_string(),
            queue_name: None,
            ref_type: "trace".to_string(),
            ref_id: "trace-1".to_string(),
            ref_trace_id: None,
            ref_trace_start_time: 1,
            input_preview: Some("secret prompt".to_string()),
            source_stream: source_stream.map(str::to_string),
            status: "pending".to_string(),
            reviewed_at: None,
            archived_at: None,
            created_at: 1,
            updated_at: 1,
        };
        let key = traces_ofga_key();
        let own = vec![format!("{key}:s1")];
        let other = vec![format!("{key}:s2")];
        let all = vec![format!("{key}:_all_org-1")];
        let cases: [PreviewCase; 7] = [
            ("root or RBAC off", None, Some("s1"), true),
            ("root or RBAC off, legacy row", None, None, true),
            ("permitted stream", Some(&own), Some("s1"), true),
            ("unpermitted stream", Some(&other), Some("s1"), false),
            ("org-wide traces grant", Some(&all), Some("s1"), true),
            ("legacy row, org-wide traces grant", Some(&all), None, true),
            ("legacy row, single-stream grant", Some(&own), None, false),
        ];
        for (case, permitted, source_stream, shown) in cases {
            let items = hide_unreadable_previews("org-1", vec![item(source_stream)], permitted);
            assert_eq!(items[0].input_preview.is_some(), shown, "{case}");
        }
    }

    #[test]
    fn maps_client_and_conflict_errors() {
        assert_eq!(
            annotation_queue_error_response(AnnotationQueueError::DuplicateLogicalScoreConfig {
                entity_id: "config-1".to_string(),
            })
            .status()
            .as_u16(),
            400
        );
        assert_eq!(
            annotation_queue_error_response(AnnotationQueueError::InvalidQueueItemScope(
                "run".to_string(),
            ))
            .status()
            .as_u16(),
            400
        );
        assert_eq!(
            annotation_queue_error_response(AnnotationQueueError::InvalidQueueItemReference(
                "refId cannot be empty".to_string(),
            ))
            .status()
            .as_u16(),
            400
        );
        assert_eq!(
            annotation_queue_error_response(AnnotationQueueError::MissingQueueItemIds)
                .status()
                .as_u16(),
            400
        );
        assert_eq!(
            annotation_queue_error_response(AnnotationQueueError::StaleBindings)
                .status()
                .as_u16(),
            409
        );
        assert_eq!(
            annotation_queue_error_response(AnnotationQueueError::QueueItemAlreadyQueued)
                .status()
                .as_u16(),
            409
        );
    }

    #[test]
    fn maps_search_cancellation_to_too_many_requests() {
        let cancelled = || {
            anyhow::anyhow!(infra::errors::Error::ErrorCode(
                infra::errors::ErrorCodes::SearchCancelQuery("canceled".to_string())
            ))
        };
        assert_eq!(
            annotation_queue_error_response(AnnotationQueueError::Search(cancelled()))
                .status()
                .as_u16(),
            429
        );
        assert_eq!(
            annotation_queue_error_response(AnnotationQueueError::Hydration(cancelled()))
                .status()
                .as_u16(),
            429
        );
    }

    #[test]
    fn maps_other_search_errors_to_internal_error() {
        assert_eq!(
            annotation_queue_error_response(AnnotationQueueError::Search(anyhow::anyhow!(
                "unexpected SQL error"
            )))
            .status()
            .as_u16(),
            500
        );
    }

    #[test]
    fn validates_batch_enqueue_item_count() {
        assert_eq!(
            validate_batch_enqueue_len(0).unwrap_err().status().as_u16(),
            400
        );
        assert!(validate_batch_enqueue_len(1).is_ok());
        assert!(validate_batch_enqueue_len(MAX_BATCH_ENQUEUE_ITEMS).is_ok());
        assert_eq!(
            validate_batch_enqueue_len(MAX_BATCH_ENQUEUE_ITEMS + 1)
                .unwrap_err()
                .status()
                .as_u16(),
            400
        );
    }

    #[tokio::test]
    async fn authorizes_batch_traces_streams_via_shared_list_helper_and_surfaces_outages() {
        use openobserve_core::authz::{
            FakeStreamChecker, TypedStream,
            list::{ListMode, UnavailableReason},
            unavailable::AUTHZ_HEADER,
        };

        let fake = FakeStreamChecker::default();
        let user = "annotator@example.com";
        fake.set_role("org-1", user, "user");
        fake.set_list_mode(user, ListMode::On);
        fake.grant_read(
            user,
            &TypedStream {
                org_id: "org-1".to_string(),
                stream_type: StreamType::Traces,
                name: "s1".to_string(),
            },
        );

        let allowed = readable_traces_streams_with(
            &fake,
            "org-1",
            user,
            HashSet::from(["s1".to_string(), "s2".to_string()]),
        )
        .await
        .unwrap()
        .unwrap();
        assert!(allowed.contains("s1"));
        assert!(!allowed.contains("s2"));

        assert!(
            readable_traces_streams_with(&fake, "org-1", user, HashSet::new())
                .await
                .unwrap()
                .is_none()
        );

        fake.fail_list_once(user, UnavailableReason::Timeout);
        let outage =
            readable_traces_streams_with(&fake, "org-1", user, HashSet::from(["s1".to_string()]))
                .await
                .unwrap_err();
        assert_eq!(outage.status().as_u16(), 503);
        assert_eq!(
            outage
                .headers()
                .get(AUTHZ_HEADER)
                .and_then(|v| v.to_str().ok()),
            Some("unavailable")
        );
    }

    #[test]
    fn maps_and_sanitizes_batch_item_errors() {
        let client_err = batch_item_error(
            4,
            "span".to_string(),
            "span-9".to_string(),
            AnnotationQueueError::InvalidQueueItemScope("run".to_string()).into(),
        );
        assert_eq!(client_err.index, 4);
        assert_eq!(client_err.ref_type, "span");
        assert_eq!(client_err.ref_id, "span-9");
        assert_eq!(client_err.status, 400);
        assert!(client_err.error.contains("run"));

        let db_err = batch_item_error(
            1,
            "trace".to_string(),
            "trace-1".to_string(),
            AnnotationQueueError::Database(sea_orm::DbErr::Custom("secret sql detail".to_string()))
                .into(),
        );
        assert_eq!(db_err.status, 500);
        assert_eq!(db_err.error, "Internal server error");
        assert!(!db_err.error.contains("secret sql detail"));

        let search_err = batch_item_error(
            2,
            "trace".to_string(),
            "trace-2".to_string(),
            AnnotationQueueError::Search(anyhow::anyhow!("internal table password")).into(),
        );
        assert_eq!(search_err.status, 500);
        assert_eq!(search_err.error, "Failed to query Workbench Scores");
        assert!(!search_err.error.contains("password"));

        let throttled = batch_item_error(
            3,
            "trace".to_string(),
            "trace-3".to_string(),
            AnnotationQueueError::Search(anyhow::anyhow!(infra::errors::Error::ErrorCode(
                infra::errors::ErrorCodes::SearchCancelQuery("canceled".to_string())
            )))
            .into(),
        );
        assert_eq!(throttled.status, 429);

        let archived = batch_item_error(
            5,
            "trace".to_string(),
            "trace-archived".to_string(),
            BatchItemError::AlreadyArchived,
        );
        assert_eq!(archived.status, 409);
        assert_eq!(archived.error, "Item is archived in this Annotation Queue");
    }
}
