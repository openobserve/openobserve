// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

use arrow_schema::Schema;
use axum::{extract::Path, http::HeaderMap, response::Response};
use config::{
    get_config,
    meta::{
        search::Request,
        stream::StreamType,
        traces::{
            GEN_AI_OPERATION_NAME_COLUMN,
            session::{quote_identifier, quote_sql_string},
        },
    },
    metrics,
    utils::json,
};
use hashbrown::HashMap;
use openobserve_api_common::extractors::Headers;
use openobserve_core::auth::UserEmail;
use search_service::input::{CacheMode, RangeLimit, SearchInput};
use serde::Serialize;
use tracing::{Instrument, Span};

use crate::{
    common::{
        meta::http::HttpResponse as MetaHttpResponse,
        utils::http::{get_or_create_trace_id, get_use_cache_from_request},
    },
    search::error_utils::map_error_to_http_response,
};

/// GetTraceDAG
///
/// #{"ratelimit_module":"Traces", "ratelimit_module_operation":"list"}#
#[utoipa::path(
    get,
    path = "/{org_id}/{stream_name}/traces/{trace_id}/dag",
    context_path = "/api",
    tag = "Traces",
    operation_id = "GetTraceDAG",
    summary = "Get trace DAG structure",
    description = "Retrieves the DAG (Directed Acyclic Graph) structure of all spans for a specific trace. Returns nodes (spans) and edges (parent-child relationships) that can be visualized as a trace execution graph. Each node contains span details like service name, operation, and status information.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("stream_name" = String, Path, description = "Stream name"),
        ("trace_id" = String, Path, description = "Trace ID"),
        ("start_time" = i64, Query, description = "start time in microseconds"),
        ("end_time" = i64, Query, description = "end time in microseconds"),
        ("timeout" = Option<i64>, Query, description = "timeout, seconds"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Object, example = json!({
            "trace_id": "12345678",
            "nodes": [
                {
                    "span_id": "span1",
                    "parent_span_id": null,
                    "service_name": "frontend",
                    "operation_name": "GET /api",
                    "span_status": "OK"
                }
            ],
            "edges": [
                {
                    "from": "span1",
                    "to": "span2"
                }
            ]
        })),
        (status = 400, description = "Failure", content_type = "application/json", body = ()),
        (status = 500, description = "Failure", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true, "description": "Get the span DAG (nodes and parent-child edges) for a specific trace by trace_id.", "category": "traces"})),
        ("x-o2-ratelimit" = json!({"module": "Traces", "operation": "list"}))
    )
)]
pub async fn get_trace_dag(
    Path((org_id, stream_name, trace_id)): Path<(String, String, String)>,
    axum::extract::Query(query): axum::extract::Query<HashMap<String, String>>,
    headers: HeaderMap,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    let start = std::time::Instant::now();
    let cfg = get_config();

    #[cfg(feature = "enterprise")]
    {
        if let Err(e) = search_service::gate::check_search_allowed(
            &org_id,
            Some((&stream_name, StreamType::Traces)),
        ) {
            return MetaHttpResponse::too_many_requests(e.to_string());
        }
    }

    let http_span = if cfg.common.should_create_span() {
        tracing::info_span!(
            "/api/{org_id}/{stream_name}/traces/{trace_id}/dag",
            org_id = org_id.clone(),
            stream_name = stream_name.clone(),
            trace_id = tracing::field::Empty
        )
    } else {
        Span::none()
    };
    // A caller's trace id header names the search, so its cancel reaches it with tracing on too.
    let internal_trace_id = get_or_create_trace_id(&headers, &http_span);
    http_span.record("trace_id", internal_trace_id.as_str());
    let user_id = &user_email.user_id;

    if let Some(response) = super::check_stream_permissions(&org_id, &stream_name, user_id).await {
        return response;
    }

    // Parse required start_time and end_time from query parameters
    let start_time = match query.get("start_time") {
        Some(v) => match v.parse::<i64>() {
            Ok(val) => val,
            Err(_) => return MetaHttpResponse::bad_request("Invalid start_time parameter"),
        },
        None => return MetaHttpResponse::bad_request("start_time parameter is required"),
    };

    let end_time = match query.get("end_time") {
        Some(v) => match v.parse::<i64>() {
            Ok(val) => val,
            Err(_) => return MetaHttpResponse::bad_request("Invalid end_time parameter"),
        },
        None => return MetaHttpResponse::bad_request("end_time parameter is required"),
    };

    // Validate time range
    if start_time >= end_time {
        return MetaHttpResponse::bad_request("start_time must be less than end_time");
    }

    let timeout = query
        .get("timeout")
        .map_or(0, |v| v.parse::<i64>().unwrap_or(0));

    // Omit optional columns absent from the schema so DataFusion does not reject the query.
    let columns = infra::schema::get_stream_schema_from_cache(
        org_id.as_str(),
        stream_name.as_str(),
        StreamType::Traces,
    )
    .await
    .map(|s| DagColumns::of(&s))
    .unwrap_or_default();

    let query_sql = build_trace_dag_sql(&stream_name, &trace_id, columns);

    let req = Request::new(query_sql, start_time, end_time)
        .with_size(10000)
        .with_timeout(timeout);
    let cache = CacheMode::from_flags(get_use_cache_from_request(&query), false);

    let stream_type = StreamType::Traces;
    let user_id_opt = Some(user_id.to_string());

    let search_res = search_service::search(
        SearchInput::new(&internal_trace_id, &org_id, stream_type, req)
            .with_cache(cache)
            .with_user_id(user_id_opt.as_deref())
            .with_range_limit(RangeLimit::Skip),
    )
    .instrument(http_span)
    .await;

    let resp_search = match search_res {
        Ok(res) => res,
        Err(err) => {
            let time = start.elapsed().as_secs_f64();
            metrics::HTTP_RESPONSE_TIME
                .with_label_values(&[
                    "/api/org/traces/dag",
                    "500",
                    &org_id,
                    stream_type.as_str(),
                    "",
                    "",
                ])
                .observe(time);
            metrics::HTTP_INCOMING_REQUESTS
                .with_label_values(&[
                    "/api/org/traces/dag",
                    "500",
                    &org_id,
                    stream_type.as_str(),
                    "",
                    "",
                ])
                .inc();
            log::error!("get trace dag data error: {err:?}");
            return map_error_to_http_response(&err, Some(internal_trace_id));
        }
    };

    if resp_search.hits.is_empty() {
        return MetaHttpResponse::not_found("Trace not found");
    }

    // Build DAG structure
    let mut nodes: Vec<SpanNode> = Vec::with_capacity(resp_search.hits.len());
    let mut edges: Vec<SpanEdge> = Vec::new();

    for item in resp_search.hits {
        let span_id = item
            .get("span_id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let parent_span_id = item
            .get("reference_parent_span_id")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string());

        // Create node
        let node = SpanNode {
            span_id: span_id.clone(),
            parent_span_id: parent_span_id.clone(),
            service_name: item
                .get("service_name")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
            operation_name: item
                .get("operation_name")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
            span_status: item
                .get("span_status")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
            start_time: item.get("start_time").and_then(|v| v.as_i64()).unwrap_or(0),
            end_time: item.get("end_time").and_then(|v| v.as_i64()).unwrap_or(0),
            gen_ai_operation_name: item
                .get("gen_ai_operation_name")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string()),
        };
        nodes.push(node);

        // Create edge if there's a parent
        if let Some(parent_id) = parent_span_id {
            edges.push(SpanEdge {
                from: parent_id,
                to: span_id,
            });
        }
    }

    let time = start.elapsed().as_secs_f64();
    metrics::HTTP_RESPONSE_TIME
        .with_label_values(&[
            "/api/org/traces/dag",
            "200",
            &org_id,
            stream_type.as_str(),
            "",
            "",
        ])
        .observe(time);
    metrics::HTTP_INCOMING_REQUESTS
        .with_label_values(&[
            "/api/org/traces/dag",
            "200",
            &org_id,
            stream_type.as_str(),
            "",
            "",
        ])
        .inc();

    let mut resp: HashMap<&str, json::Value> = HashMap::new();
    resp.insert("took", json::Value::from((time * 1000.0) as usize));
    resp.insert("trace_id", json::Value::from(trace_id));
    resp.insert("nodes", json::to_value(nodes).unwrap());
    resp.insert("edges", json::to_value(edges).unwrap());
    resp.insert("internal_trace_id", json::Value::from(internal_trace_id));

    MetaHttpResponse::json(resp)
}

#[derive(Debug, Serialize)]
struct SpanNode {
    span_id: String,
    parent_span_id: Option<String>,
    service_name: String,
    operation_name: String,
    span_status: String,
    start_time: i64,
    end_time: i64,
    gen_ai_operation_name: Option<String>,
}

#[derive(Debug, Serialize)]
struct SpanEdge {
    from: String,
    to: String,
}

/// The optional span columns the stream's schema holds; selecting an absent one fails the search.
#[derive(Debug, Clone, Copy, Default)]
struct DagColumns {
    ref_parent_id: bool,
    gen_ai_operation_name: bool,
}

impl DagColumns {
    fn of(schema: &Schema) -> Self {
        Self {
            ref_parent_id: schema.field_with_name("reference_parent_span_id").is_ok(),
            gen_ai_operation_name: schema.field_with_name(GEN_AI_OPERATION_NAME_COLUMN).is_ok(),
        }
    }
}

fn build_trace_dag_sql(stream_name: &str, trace_id: &str, columns: DagColumns) -> String {
    let ref_parent_col = if columns.ref_parent_id {
        "reference_parent_span_id, "
    } else {
        ""
    };
    let gen_ai_col = if columns.gen_ai_operation_name {
        ", gen_ai_operation_name"
    } else {
        ""
    };
    format!(
        "SELECT span_id, trace_id, service_name, operation_name, span_status, \
         {ref_parent_col}start_time, end_time{gen_ai_col} \
         FROM {} \
         WHERE trace_id = {}",
        quote_identifier(stream_name),
        quote_sql_string(trace_id),
    )
}

#[cfg(test)]
mod tests {
    use arrow_schema::{DataType, Field};

    use super::*;

    const ALL_COLUMNS: DagColumns = DagColumns {
        ref_parent_id: true,
        gen_ai_operation_name: true,
    };

    fn span_schema(optional: &[&str]) -> Schema {
        let required = ["span_id", "trace_id", "service_name", "operation_name"];
        let fields: Vec<Field> = required
            .iter()
            .chain(["span_status", "start_time", "end_time"].iter())
            .chain(optional)
            .map(|name| Field::new(*name, DataType::Utf8, true))
            .collect();
        Schema::new(fields)
    }

    /// A stream that never stored the gen-AI operation selects without it instead of failing.
    #[test]
    fn a_stream_without_an_optional_column_does_not_select_it() {
        let plain = DagColumns::of(&span_schema(&[]));
        let sql = build_trace_dag_sql("default", "abc123", plain);
        assert!(!sql.contains("gen_ai_operation_name"), "{sql}");
        assert!(!sql.contains("reference_parent_span_id"), "{sql}");
        assert!(sql.contains("start_time, end_time FROM"), "{sql}");

        let full = span_schema(&["reference_parent_span_id", "gen_ai_operation_name"]);
        let sql = build_trace_dag_sql("default", "abc123", DagColumns::of(&full));
        assert!(
            sql.contains("end_time, gen_ai_operation_name FROM"),
            "{sql}"
        );
        assert!(
            sql.contains("reference_parent_span_id, start_time"),
            "{sql}"
        );
    }

    #[test]
    fn test_build_trace_dag_sql_quotes_stream_and_trace_id() {
        let sql = build_trace_dag_sql("default", "abc123", ALL_COLUMNS);
        assert_eq!(
            sql,
            "SELECT span_id, trace_id, service_name, operation_name, span_status, \
             reference_parent_span_id, start_time, end_time, gen_ai_operation_name \
             FROM \"default\" WHERE trace_id = 'abc123'"
        );
    }

    #[test]
    fn test_build_trace_dag_sql_omits_missing_ref_parent_column() {
        let columns = DagColumns {
            ref_parent_id: false,
            ..ALL_COLUMNS
        };
        let sql = build_trace_dag_sql("default", "abc123", columns);
        assert!(!sql.contains("reference_parent_span_id"));
        assert!(sql.contains("span_status, start_time"));
    }

    #[test]
    fn test_build_trace_dag_sql_escapes_quote_in_trace_id() {
        let sql = build_trace_dag_sql("default", "abc' OR '1'='1", DagColumns::default());
        assert!(sql.ends_with("WHERE trace_id = 'abc'' OR ''1''=''1'"));
    }

    #[test]
    fn test_build_trace_dag_sql_escapes_quote_in_stream_name() {
        let sql = build_trace_dag_sql("evil\" x", "abc123", DagColumns::default());
        assert!(sql.contains("FROM \"evil\"\" x\" WHERE"));
    }

    #[test]
    fn test_span_node_serializes() {
        let node = SpanNode {
            span_id: "span1".to_string(),
            parent_span_id: None,
            service_name: "svc".to_string(),
            operation_name: "GET /api".to_string(),
            span_status: "OK".to_string(),
            start_time: 100,
            end_time: 200,
            gen_ai_operation_name: None,
        };
        let json = serde_json::to_string(&node).unwrap();
        assert!(json.contains("span1"));
        assert!(json.contains("svc"));
    }

    #[test]
    fn test_span_node_with_parent_serializes() {
        let node = SpanNode {
            span_id: "child".to_string(),
            parent_span_id: Some("parent".to_string()),
            service_name: "svc".to_string(),
            operation_name: "op".to_string(),
            span_status: "OK".to_string(),
            start_time: 0,
            end_time: 1,
            gen_ai_operation_name: None,
        };
        let json = serde_json::to_string(&node).unwrap();
        assert!(json.contains("parent"));
    }

    #[test]
    fn test_span_edge_serializes() {
        let edge = SpanEdge {
            from: "a".to_string(),
            to: "b".to_string(),
        };
        let json = serde_json::to_string(&edge).unwrap();
        assert!(json.contains("\"from\":\"a\""));
        assert!(json.contains("\"to\":\"b\""));
    }
}
