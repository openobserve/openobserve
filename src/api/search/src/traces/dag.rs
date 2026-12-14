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
use hashbrown::{HashMap, HashSet};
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

/// Spans a DAG returns when the caller sends no `size`, and the most it may ask for.
const DAG_MAX_SPANS: i64 = 10_000;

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
        ("size" = Option<i64>, Query, description = "Default and maximum of 10,000 spans per request. A cut result keeps the earliest spans, sets is_partial and has_more, and ends new_end_time where the rest starts: call again with start_time=new_end_time."),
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
            ],
            "is_partial": false,
            "has_more": false,
            "new_start_time": 1700000000000000_i64,
            "new_end_time": 1700000600000000_i64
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

    let (http_span, internal_trace_id) = if cfg.common.should_create_span() {
        let uuid_v7_trace_id = config::ider::generate_trace_id();
        let span = tracing::info_span!(
            "/api/{org_id}/{stream_name}/traces/{trace_id}/dag",
            org_id = org_id.clone(),
            stream_name = stream_name.clone(),
            trace_id = uuid_v7_trace_id.clone()
        );

        (span, uuid_v7_trace_id)
    } else {
        let internal_trace_id = get_or_create_trace_id(&headers, &Span::none());
        (Span::none(), internal_trace_id)
    };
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

    let size = match parse_dag_size(query.get("size").map(String::as_str)) {
        Ok(size) => size,
        Err(msg) => return MetaHttpResponse::bad_request(msg),
    };

    // Check whether reference_parent_span_id exists in the stream schema.
    // If missing, omit it from the SELECT to avoid query errors; the DAG
    // will still show all spans but without parent-child edges.
    let columns = infra::schema::get_stream_schema_from_cache(
        org_id.as_str(),
        stream_name.as_str(),
        StreamType::Traces,
    )
    .await
    .map(|s| DagColumns::of(&s))
    .unwrap_or_default();

    let query_sql = build_trace_dag_sql(&stream_name, &trace_id, columns);

    // One extra row tells a cut trace from one that fits exactly.
    let req = Request::new(query_sql, start_time, end_time)
        .with_size(size + 1)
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

    if trace_absent(resp_search.hits.is_empty(), resp_search.is_partial) {
        return MetaHttpResponse::not_found("Trace not found");
    }
    let server_partial = resp_search.is_partial;
    let searched = searched_window(
        (start_time, end_time),
        resp_search.new_start_time,
        resp_search.new_end_time,
    );
    let (hits, cut) = cut_hits(resp_search.hits, size);
    let (new_start_time, new_end_time) = kept_window(searched, &hits, cut);

    // Build DAG structure
    let mut nodes: Vec<SpanNode> = Vec::with_capacity(hits.len());
    let mut edges: Vec<SpanEdge> = Vec::new();

    for item in hits {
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

    if cut {
        edges = kept_edges(&nodes, edges);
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
    resp.insert("is_partial", json::Value::from(server_partial || cut));
    resp.insert("has_more", json::Value::from(cut));
    resp.insert("new_start_time", json::Value::from(new_start_time));
    resp.insert("new_end_time", json::Value::from(new_end_time));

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

/// `size` must be a positive integer; it is capped at [DAG_MAX_SPANS].
fn parse_dag_size(raw: Option<&str>) -> Result<i64, &'static str> {
    match raw {
        None => Ok(DAG_MAX_SPANS),
        Some(v) => match v.parse::<i64>() {
            Ok(size) if size > 0 => Ok(size.min(DAG_MAX_SPANS)),
            _ => Err("size must be a positive integer"),
        },
    }
}

/// A partial search may have skipped the shard holding the trace, so empty is not absent.
fn trace_absent(no_hits: bool, partial: bool) -> bool {
    no_hits && !partial
}

fn cut_hits(mut hits: Vec<json::Value>, size: i64) -> (Vec<json::Value>, bool) {
    let keep = usize::try_from(size).unwrap_or(usize::MAX);
    let cut = hits.len() > keep;
    hits.truncate(keep);
    (hits, cut)
}

/// A cut ends the window at the last kept span's start (µs); when no kept span starts after the
/// window's first µs, narrowing would never advance, so only `has_more` reports the cut.
fn kept_window(searched: (i64, i64), kept: &[json::Value], cut: bool) -> (i64, i64) {
    let last_start_us = kept
        .last()
        .and_then(|hit| match hit.get("start_time")? {
            json::Value::String(ns) => ns.parse::<i64>().ok(),
            ns => ns.as_i64(),
        })
        .map(|ns| ns.div_euclid(1000));
    match last_start_us {
        Some(us) if cut && us > searched.0 => (searched.0, searched.1.min(us)),
        _ => searched,
    }
}

fn kept_edges(nodes: &[SpanNode], mut edges: Vec<SpanEdge>) -> Vec<SpanEdge> {
    let ids: HashSet<&str> = nodes.iter().map(|n| n.span_id.as_str()).collect();
    edges.retain(|e| ids.contains(e.from.as_str()));
    edges
}

fn searched_window(
    requested: (i64, i64),
    new_start: Option<i64>,
    new_end: Option<i64>,
) -> (i64, i64) {
    (
        new_start.unwrap_or(requested.0),
        new_end.unwrap_or(requested.1),
    )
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
         WHERE trace_id = {} \
         ORDER BY start_time ASC, span_id ASC",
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
             FROM \"default\" WHERE trace_id = 'abc123' \
             ORDER BY start_time ASC, span_id ASC"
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
        assert!(sql.contains("WHERE trace_id = 'abc'' OR ''1''=''1' ORDER BY"));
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
    fn dag_size_defaults_caps_and_rejects() {
        assert_eq!(parse_dag_size(None), Ok(DAG_MAX_SPANS));
        assert_eq!(parse_dag_size(Some("200")), Ok(200));
        assert_eq!(parse_dag_size(Some("50000")), Ok(DAG_MAX_SPANS));
        assert!(parse_dag_size(Some("0")).is_err());
        assert!(parse_dag_size(Some("-1")).is_err());
        assert!(parse_dag_size(Some("ten")).is_err());
    }

    #[test]
    fn a_dag_reports_the_window_its_search_covered() {
        assert_eq!(searched_window((10, 90), None, None), (10, 90));
        assert_eq!(searched_window((10, 90), Some(40), Some(90)), (40, 90));
        assert_eq!(searched_window((10, 90), None, Some(60)), (10, 60));
    }

    #[test]
    fn a_dag_over_size_is_cut_and_one_that_fits_is_not() {
        let hits: Vec<json::Value> = (0..3).map(|i| json::json!({ "span_id": i })).collect();
        let (kept, cut) = cut_hits(hits.clone(), 2);
        assert!(cut);
        assert_eq!(kept.len(), 2);
        assert_eq!(kept[0]["span_id"], 0);
        let (kept, cut) = cut_hits(hits, 3);
        assert!(!cut);
        assert_eq!(kept.len(), 3);
    }

    /// Over the cap, the ordered result keeps the root and earliest spans and ends its window
    /// where the first dropped span may start, so a narrowed call fetches the rest.
    #[test]
    fn a_dag_larger_than_the_cap_keeps_the_root_and_reports_where_the_rest_starts() {
        let sql = build_trace_dag_sql("default", "t1", ALL_COLUMNS);
        assert!(
            sql.ends_with("ORDER BY start_time ASC, span_id ASC"),
            "{sql}"
        );
        let base_ns: i64 = 1_700_000_000_000_000_000;
        let span =
            |i: i64| json::json!({ "span_id": format!("s{i}"), "start_time": base_ns + i * 1_500 });
        let ordered: Vec<json::Value> = (0..=DAG_MAX_SPANS).map(span).collect();
        let searched = (base_ns / 1000 - 10, base_ns / 1000 + 60_000_000);
        let (kept, cut) = cut_hits(ordered, DAG_MAX_SPANS);
        assert!(cut);
        assert_eq!(kept[0]["span_id"], "s0", "the root survives the cut");
        let (start, end) = kept_window(searched, &kept, cut);
        let last_kept_us = (base_ns + (DAG_MAX_SPANS - 1) * 1_500) / 1000;
        let first_dropped_us = (base_ns + DAG_MAX_SPANS * 1_500) / 1000;
        assert_eq!((start, end), (searched.0, last_kept_us));
        assert!(
            end <= first_dropped_us,
            "no dropped span starts before the window end"
        );
        let as_text = [json::json!({ "start_time": (base_ns + 2_000).to_string() })];
        assert_eq!(kept_window(searched, &as_text, true).1, base_ns / 1000 + 2);
        assert_eq!(
            kept_window(searched, &kept, false),
            searched,
            "uncut keeps the window"
        );
        let first_us = json::json!({ "start_time": searched.0 * 1000 });
        assert_eq!(
            kept_window(searched, &[first_us.clone(), first_us], true),
            searched,
            "a cut at the first instant cannot narrow"
        );
    }

    #[test]
    fn an_empty_partial_search_is_not_a_missing_trace() {
        assert!(trace_absent(true, false));
        assert!(
            !trace_absent(true, true),
            "a timed-out shard may hold the trace"
        );
        assert!(!trace_absent(false, false));
    }

    #[test]
    fn a_cut_dag_keeps_no_edge_from_a_dropped_parent() {
        let node = |id: &str| SpanNode {
            span_id: id.to_string(),
            parent_span_id: None,
            service_name: String::new(),
            operation_name: String::new(),
            span_status: String::new(),
            start_time: 0,
            end_time: 0,
            gen_ai_operation_name: None,
        };
        let edge = |from: &str, to: &str| SpanEdge {
            from: from.to_string(),
            to: to.to_string(),
        };
        let kept = kept_edges(
            &[node("root"), node("child")],
            vec![edge("root", "child"), edge("cut", "root")],
        );
        assert_eq!(kept.len(), 1);
        assert_eq!(
            (kept[0].from.as_str(), kept[0].to.as_str()),
            ("root", "child")
        );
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
