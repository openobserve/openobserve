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
    body::Bytes,
    extract::{Path, Query},
    http::HeaderMap,
    response::Response,
};
use config::{
    meta::search::{
        Request, Response as SearchResponse, SearchEventType, StreamResponses, ValuesRequest,
    },
    utils::json,
};
use futures::{FutureExt, stream::StreamExt};
use hashbrown::HashMap;
use openobserve_api_common::extractors::Headers;
use openobserve_core::auth::UserEmail;
use search_service::streaming::{EVENT_CHANNEL_SIZE, QueryError, stream_search};
use tokio::sync::mpsc;
use tracing::Instrument;
use usage_reporting::http_report_metrics;

use crate::search::{
    context::{self, Refusal, SearchCtx},
    error_utils::map_error_to_http_response,
    utils::{SearchStreamGuard, StreamPermissionResourceType},
};

/// An error in a search stream, as the SSE event the client receives.
pub(crate) trait StreamError: std::fmt::Display + Send + 'static {
    fn event(&self) -> StreamResponses;

    /// Whether the stream sends nothing after this error, so dropping it no longer cancels.
    fn ends_stream(&self) -> bool {
        true
    }
}

impl StreamError for infra::errors::Error {
    fn event(&self) -> StreamResponses {
        stream_error_event(self)
    }
}

impl StreamError for QueryError {
    fn event(&self) -> StreamResponses {
        let mut event = stream_error_event(&self.error);
        if let StreamResponses::Error { query_index, .. } = &mut event {
            *query_index = Some(self.query_index);
        }
        event
    }

    // The other queries keep running until the multi search sends Done.
    fn ends_stream(&self) -> bool {
        false
    }
}

/// A search's events, marking the guard finished on a terminal one. Fields drop in order, so the
/// guard records a left client before the closed receiver lets the run end.
struct GuardedEvents<E> {
    guard: SearchStreamGuard,
    rx: mpsc::Receiver<Result<StreamResponses, E>>,
}

impl<E: StreamError> futures::Stream for GuardedEvents<E> {
    type Item = Result<StreamResponses, E>;

    fn poll_next(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Option<Self::Item>> {
        let event = std::task::ready!(self.rx.poll_recv(cx));
        let ends = match &event {
            Some(Ok(v)) => matches!(v, StreamResponses::Done),
            Some(Err(err)) => err.ends_stream(),
            None => false,
        };
        if ends {
            self.guard.mark_finished();
        }
        std::task::Poll::Ready(event)
    }
}

#[utoipa::path(
    post,
    path = "/{org_id}/_search_stream",
    context_path = "/api",
    tag = "Search",
    operation_id = "SearchStreamHttp2",
    summary = "Stream search results",
    description = "Executes a search query and streams the results back in real-time using HTTP/2 server-sent events. This is ideal for large result sets or long-running queries where you want to receive data as it becomes available rather than waiting for the complete response. Results are streamed as JSON objects separated by newlines.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("is_ui_histogram" = bool, Query, description = "Whether to return histogram data for UI"),
        ("use_cache" = Option<bool>, Query, description = "Read and write the search caches (default: true)"),
        ("clear_cache" = Option<bool>, Query, description = "Drop the cached results of this query and search again (default: false)"),
    ),
    request_body(content = String, description = "Search query", content_type = "application/json", example = json!({
        "sql": "select * from logs LIMIT 10",
        "start_time": 1675182660872049i64,
        "end_time": 1675185660872049i64
    })),
    responses(
        (status = 200, description = "Success", content_type = "text/event-stream"),
        (status = 400, description = "Failure", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Search", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn search_stream(
    Path(org_id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
    Headers(user_email): Headers<UserEmail>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let http_span = context::http_span!("/api/{org_id}/_search_stream", org_id = org_id.clone());
    let ctx = match SearchCtx::from_request(org_id, user_email, &headers, &http_span, query).await {
        Ok(ctx) => ctx.with_audit("_search_stream", &body),
        Err(refusal) => return refusal.response,
    };
    log::debug!(
        "[SEARCH_STREAM trace_id {}] Received stream request at handler for org_id: {}",
        ctx.trace_id,
        ctx.org_id
    );

    let checked = match json::from_slice::<Request>(&body) {
        Ok(req) => ctx.check(req, stream_resource_type).await,
        Err(e) => Err(Refusal::error(e.into(), &ctx.trace_id)),
    };
    let (input, shape, _) = match checked {
        Ok(v) => v,
        Err(refusal) => return ctx.refuse(refusal).await,
    };

    let metric = ("_search_stream", input.req.search_type);
    let run = |tx| stream_search(input, tx).map(Some);
    serve_stream_search(ctx, metric, run, http_span, move |results| {
        shape.apply(results)
    })
}

#[utoipa::path(
    post,
    path = "/{org_id}/_values_stream",
    context_path = "/api",
    tag = "Search",
    operation_id = "ValuesStreamHttp2",
    summary = "Get field values with HTTP/2 streaming",
    description = "Retrieves the values of one field over HTTP/2 streaming; more than one field is a 400, use `_values` for several",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    request_body(content = String, description = "Values query", content_type = "application/json", example = json!({
        "sql": "select * from logs LIMIT 10",
        "start_time": 1675182660872049i64,
        "end_time": 1675185660872049i64
    })),
    responses(
        (status = 200, description = "Success", content_type = "text/event-stream"),
        (status = 400, description = "Failure", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Search", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn values_stream(
    Path(org_id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
    Headers(user_email): Headers<UserEmail>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let http_span = context::http_span!("/api/{org_id}/_values_stream", org_id = org_id.clone());
    let mut ctx =
        match SearchCtx::from_request(org_id, user_email, &headers, &http_span, query).await {
            Ok(ctx) => ctx.with_audit("_values_stream", &body),
            Err(refusal) => return refusal.response,
        };
    log::debug!(
        "[SEARCH_STREAM trace_id {}] Received values stream request for org_id: {}",
        ctx.trace_id,
        ctx.org_id
    );

    let values_req = match json::from_slice::<ValuesRequest>(&body) {
        Ok(v) => v,
        Err(e) => return ctx.refuse(Refusal::error(e.into(), &ctx.trace_id)).await,
    };
    // One SSE stream carries one search, so several fields would silently lose all but one.
    if values_req.fields.len() > 1 {
        let refusal =
            Refusal::bad_request("_values_stream takes one field; use _values for several");
        return ctx.refuse(refusal).await;
    }
    ctx.stream_type = values_req.stream_type;
    let first_field = super::prepare_values(&ctx, values_req)
        .await
        .and_then(|(reqs, from)| {
            let first = reqs
                .into_iter()
                .next()
                .map(|(input, field)| (input, field, from));
            first.ok_or_else(|| Refusal::bad_request("No valid fields to process"))
        });
    let (input, field, from) = match first_field {
        Ok(v) => v,
        Err(refusal) => return ctx.refuse(refusal).await,
    };

    let metric = ("_values_stream", input.req.search_type);
    let run = |tx| stream_search(input, tx).map(Some);
    serve_stream_search(ctx, metric, run, http_span, move |results| {
        reshape_values_page(results, &field, from);
    })
}

/// Runs a streaming search behind an SSE response; once it ends, reports one HTTP metric under
/// `endpoint` (499 when the client left) and audits its outcome.
pub(crate) fn serve_stream_search<E, F>(
    ctx: SearchCtx,
    (endpoint, search_type): (&'static str, Option<SearchEventType>),
    run: impl FnOnce(mpsc::Sender<Result<StreamResponses, E>>) -> F,
    http_span: tracing::Span,
    shape: impl FnMut(&mut SearchResponse) + Send + 'static,
) -> Response
where
    E: StreamError,
    F: Future<Output = Option<Result<(), (u16, String)>>> + Send + 'static,
{
    let start = std::time::Instant::now();
    let (tx, rx) = mpsc::channel(EVENT_CHANNEL_SIZE);
    let guard = SearchStreamGuard::new(ctx.org_id.clone(), ctx.trace_id.clone());
    let client_left = guard.client_left();
    let search = run(tx).instrument(http_span);

    // Reports and audits after the run, also when the client left before it ended.
    config::meta::audit::audit_ctx::spawn(async move {
        let outcome = search.await;
        let code = match &outcome {
            _ if client_left.load(std::sync::atomic::Ordering::Acquire) => 499,
            Some(Ok(())) => 200,
            Some(Err((status, _))) => *status,
            None => 499,
        };
        let search_type = search_type.map(|t| t.to_string()).unwrap_or_default();
        http_report_metrics(
            start,
            &ctx.org_id,
            ctx.stream_type,
            &code.to_string(),
            endpoint,
            &search_type,
            "",
        );
        if let Some(outcome) = outcome {
            ctx.audit_outcome(outcome).await;
        }
    });

    sse_response(rx, guard, shape)
}

/// Streams a search's events as SSE, letting `shape` edit each result page.
/// Dropping the response before a terminal event cancels the search.
fn sse_response<E: StreamError>(
    rx: mpsc::Receiver<Result<StreamResponses, E>>,
    guard: SearchStreamGuard,
    mut shape: impl FnMut(&mut SearchResponse) + Send + 'static,
) -> Response {
    let trace_id = guard.trace_id().to_string();

    let stream = GuardedEvents { guard, rx }.flat_map(move |event| {
        let event = match event {
            Ok(mut v) => {
                if let StreamResponses::SearchResponse { results, .. } = &mut v {
                    shape(results);
                }
                v
            }
            Err(err) => {
                log::error!("[SEARCH_STREAM trace_id {trace_id}] Error in search stream: {err}");
                err.event()
            }
        };
        futures::stream::iter(event.into_chunks())
    });

    Response::builder()
        .header("content-type", "text/event-stream")
        .body(axum::body::Body::from_stream(stream))
        .unwrap()
}

/// The SSE event a failed search ends its stream with.
fn stream_error_event(err: &infra::errors::Error) -> StreamResponses {
    match err {
        infra::errors::Error::ErrorCode(infra::errors::ErrorCodes::SearchCancelQuery(_)) => {
            StreamResponses::Cancelled
        }
        infra::errors::Error::ErrorCode(code) => StreamResponses::error(
            map_error_to_http_response(err, None).status().into(),
            code.get_message(),
            Some(code.get_error_detail()),
        ),
        // A server-side refusal (e.g. ZO_SDR_FAIL_CLOSED) keeps its 503.
        infra::errors::Error::ResourceError(_) => {
            StreamResponses::error(err.http_status(), err.to_string(), None)
        }
        _ => StreamResponses::error(500, err.to_string(), None),
    }
}

/// Reshapes a `_values` page's GROUP BY rows past `from` into the `[{field, values}]` hit clients
/// read; every streaming aggs page holds all rows so far, so each one skips `from` again.
fn reshape_values_page(res: &mut SearchResponse, field: &str, from: usize) {
    let hit = super::values_hit(field, &res.hits, from);
    res.total = hit["values"].as_array().map_or(0, Vec::len);
    res.hits = vec![hit];
}

/// The permission a stream search needs; Insights has its own grant.
fn stream_resource_type(search_type: Option<SearchEventType>) -> StreamPermissionResourceType {
    match search_type {
        Some(SearchEventType::Insights) => StreamPermissionResourceType::Insights,
        _ => StreamPermissionResourceType::Search,
    }
}

#[cfg(test)]
mod tests {
    use axum::{
        body::Bytes,
        extract::{Path, Query},
        http::{HeaderMap, StatusCode},
    };
    use config::meta::search::Response;
    use hashbrown::HashMap;
    use openobserve_api_common::extractors::Headers;
    use openobserve_core::auth::UserEmail;

    const DIGEST: &str = "_o2_alert_calibration_digests";

    fn caller() -> Headers<UserEmail> {
        Headers(UserEmail {
            user_id: "user@example.com".to_string(),
        })
    }

    async fn assert_protected(resp: axum::response::Response) {
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        let code = resp
            .headers()
            .get(crate::common::meta::http::ERROR_HEADER)
            .map(|v| v.to_str().unwrap().to_string());
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let body = String::from_utf8_lossy(&body);
        assert_eq!(code.as_deref(), Some("20014"), "{body}");
    }

    #[tokio::test]
    async fn a_client_leaving_before_done_is_flagged_and_one_after_done_is_not() {
        use std::sync::atomic::Ordering;

        use futures::StreamExt;

        use super::{GuardedEvents, SearchStreamGuard, StreamResponses};

        let events = |guard: SearchStreamGuard| {
            let (tx, rx) = tokio::sync::mpsc::channel::<Result<_, infra::errors::Error>>(4);
            (tx, GuardedEvents { guard, rx })
        };

        let guard = SearchStreamGuard::new("org".to_string(), "t".to_string());
        let left = guard.client_left();
        let (tx, mut stream) = events(guard);
        tx.send(Ok(StreamResponses::Progress { percent: 10 }))
            .await
            .unwrap();
        stream.next().await;
        drop(stream);
        assert!(left.load(Ordering::Acquire));
        assert!(tx.is_closed());

        let guard = SearchStreamGuard::new("org".to_string(), "t".to_string());
        let left = guard.client_left();
        let (tx, mut stream) = events(guard);
        tx.send(Ok(StreamResponses::Done)).await.unwrap();
        stream.next().await;
        drop(stream);
        assert!(!left.load(Ordering::Acquire));
    }

    // Enterprise answers the same refusal from its audited stream-permission check.
    #[cfg(not(any(feature = "cloud", feature = "enterprise")))]
    #[tokio::test]
    async fn search_stream_refuses_a_digest_query_with_403_before_streaming() {
        let body = serde_json::json!({
            "query": {
                "sql": format!(r#"SELECT * FROM "{DIGEST}""#),
                "start_time": 1,
                "end_time": 2,
            }
        });
        let resp = super::search_stream(
            Path("default".to_string()),
            Query(HashMap::new()),
            caller(),
            HeaderMap::new(),
            Bytes::from(body.to_string()),
        )
        .await;
        assert_protected(resp).await;
    }

    #[tokio::test]
    async fn values_stream_refuses_more_than_one_field() {
        let body = serde_json::json!({
            "fields": ["a", "b"],
            "no_count": false,
            "start_time": 1,
            "end_time": 2,
            "stream_name": "logs",
            "stream_type": "logs",
            "sql": "",
        });
        let resp = super::values_stream(
            Path("default".to_string()),
            Query(HashMap::new()),
            caller(),
            HeaderMap::new(),
            Bytes::from(body.to_string()),
        )
        .await;
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
    }

    #[cfg(not(feature = "cloud"))]
    #[tokio::test]
    async fn values_stream_refuses_the_digest_with_403_before_streaming() {
        use arrow_schema::{DataType, Field, Schema};
        use infra::schema::{STREAM_SCHEMAS_LATEST, SchemaCache};

        let schema = Schema::new(vec![
            Field::new(config::TIMESTAMP_COL_NAME, DataType::Int64, false),
            Field::new("rule_id", DataType::Utf8, true),
        ]);
        STREAM_SCHEMAS_LATEST
            .write()
            .await
            .insert(format!("default/logs/{DIGEST}"), SchemaCache::new(schema));
        let body = serde_json::json!({
            "fields": ["rule_id"],
            "no_count": false,
            "start_time": 1,
            "end_time": 2,
            "stream_name": DIGEST,
            "stream_type": "logs",
            "sql": "",
        });
        let resp = super::values_stream(
            Path("default".to_string()),
            Query(HashMap::new()),
            caller(),
            HeaderMap::new(),
            Bytes::from(body.to_string()),
        )
        .await;
        assert_protected(resp).await;
    }

    #[test]
    fn reshape_values_page_skips_from_on_every_page() {
        use serde_json::json;

        let page = || Response {
            hits: vec![
                json!({"zo_sql_key": "a", "zo_sql_num": 3}),
                json!({"zo_sql_key": "b", "zo_sql_num": 2}),
                json!({"zo_sql_key": "c", "zo_sql_num": 1}),
            ],
            ..Default::default()
        };

        for _ in 0..2 {
            let mut res = page();
            super::reshape_values_page(&mut res, "level", 1);
            let values = &res.hits[0]["values"];
            assert_eq!(values[0]["zo_sql_key"], "b");
            assert_eq!(res.total, 2);
        }
    }

    #[test]
    fn reshape_values_page_nests_group_by_rows_under_the_field() {
        use serde_json::json;

        let mut res = Response {
            hits: vec![
                json!({"zo_sql_key": "a", "zo_sql_num": 10}),
                json!({"zo_sql_key": 7}),
                json!({"zo_sql_num": i64::MIN}),
            ],
            total: 99,
            ..Default::default()
        };
        super::reshape_values_page(&mut res, "level", 0);
        let values = json!([
            {"zo_sql_key": "a", "zo_sql_num": 10},
            {"zo_sql_key": "7", "zo_sql_num": 0},
            {"zo_sql_key": "", "zo_sql_num": i64::MIN},
        ]);
        assert_eq!(res.hits, vec![json!({"field": "level", "values": values})]);
        assert_eq!(res.total, 3);

        let mut empty = Response::default();
        super::reshape_values_page(&mut empty, "level", 0);
        assert_eq!(empty.hits, vec![json!({"field": "level", "values": []})]);
        assert_eq!(empty.total, 0);

        let mut range_cut = Response {
            is_partial: true,
            ..Default::default()
        };
        super::reshape_values_page(&mut range_cut, "level", 0);
        assert_eq!(
            range_cut.hits,
            vec![json!({"field": "level", "values": []})]
        );
    }

    #[test]
    fn a_multi_query_error_event_names_its_query() {
        use super::{QueryError, StreamError};

        let err = QueryError {
            query_index: 2,
            error: infra::errors::Error::Message("broken".to_string()),
        };
        let event = serde_json::to_value(err.event()).unwrap();
        assert_eq!(event["query_index"], 2);
        let single = infra::errors::Error::Message("broken".to_string());
        let event = serde_json::to_value(single.event()).unwrap();
        assert!(event.get("query_index").is_none());
    }

    #[test]
    fn only_a_single_search_error_ends_the_stream() {
        use super::{QueryError, StreamError};

        let err = QueryError {
            query_index: 0,
            error: infra::errors::Error::Message("broken".to_string()),
        };
        assert!(!err.ends_stream());
        assert!(infra::errors::Error::Message("broken".to_string()).ends_stream());
    }

    #[test]
    fn test_stream_resource_type_follows_the_feature_run() {
        use config::meta::search::SearchEventType::{Insights, UI};

        use super::{StreamPermissionResourceType as R, stream_resource_type};

        let cases = [
            (None, "search"),
            (Some(UI), "search"),
            (Some(Insights), "insights"),
        ];
        for (search_type, expected) in cases {
            let got = match stream_resource_type(search_type) {
                R::Search => "search",
                R::Insights => "insights",
                R::PatternExtract => "patterns",
            };
            assert_eq!(got, expected, "{search_type:?}");
        }
    }
}
