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

use chrono::Utc;
use config::{
    DEFAULT_SEARCH_AROUND_FIELDS, TIMESTAMP_COL_NAME,
    meta::{
        function::decode_query_fn,
        search::{SearchEventType, default_use_cache},
        self_reporting::usage::{RequestStats, UsageType},
    },
    utils::{base64, json, sql::quote_identifier},
};
use hashbrown::HashMap;
use search::sql::rewriter::{
    add_new_filter::add_new_filters_with_and_operator,
    add_ordering_term::check_or_add_order_by_timestamp,
};
use search_service::input::{CacheMode, SearchInput};
use tracing::{Instrument, Span};
use usage_reporting::{http_report_metrics, report_request_usage_stats};

use crate::{
    common::utils::http::get_work_group,
    search::{context::SearchCtx, utils::get_list_from_request},
};

/// How far an around search looks on each side of its key.
const AROUND_WINDOW_MICROS: i64 = 900 * 1_000_000;

/// The `around_size` rows around the URL's `key` (or `body`'s timestamp) in `stream_name`.
pub(crate) async fn around(
    ctx: &SearchCtx,
    trace_id: &str,
    http_span: Span,
    stream_name: &str,
    body: Option<bytes::Bytes>,
) -> Result<config::meta::search::Response, infra::errors::Error> {
    let start = std::time::Instant::now();
    let started_at = Utc::now().timestamp_micros();
    let (org_id, stream_type, query) = (ctx.org_id.as_str(), ctx.stream_type, &ctx.url_query);
    let user_id = Some(ctx.user_id.clone());

    let mut around_key = match query.get("key") {
        Some(v) => v.parse::<i64>().unwrap_or(0),
        None => 0,
    };
    let query_fn = query.get("query_fn").and_then(|v| decode_query_fn(v));

    let mut around_sql = around_base_sql(stream_name);

    // check playload
    let mut filters = HashMap::new();
    if let Some(body) = body {
        let data: json::Value = json::from_slice(&body).unwrap_or_default();
        if let Some(data) = data.as_object() {
            if let Some(key) = data.get(TIMESTAMP_COL_NAME)
                && let Some(ts) = key.as_i64()
            {
                around_key = ts;
            }
            for field in DEFAULT_SEARCH_AROUND_FIELDS.iter() {
                if let Some(value) = data.get(field) {
                    if value.is_null() {
                        continue;
                    }
                    filters.insert(field.to_string(), json::get_string_value(value));
                }
            }
        }
    }
    if !filters.is_empty() {
        around_sql = add_new_filters_with_and_operator(&around_sql, filters)?;
    }

    let around_size = query
        .get("size")
        .map_or(10, |v| v.parse::<i64>().unwrap_or(10));
    let (fw_size, bw_size) = around_subquery_sizes(around_size)?;
    let around_start_time = around_key - AROUND_WINDOW_MICROS;
    let around_end_time = around_key + AROUND_WINDOW_MICROS;

    let base_req = config::meta::search::Request {
        query: config::meta::search::Query {
            query_fn,
            ..Default::default()
        },
        regions: get_list_from_request(query, "regions"),
        clusters: get_list_from_request(query, "clusters"),
        timeout: query
            .get("timeout")
            .map_or(0, |v| v.parse::<i64>().unwrap_or(0)),
        search_type: Some(SearchEventType::UI),
        ..Default::default()
    };
    let cache = CacheMode::from_flags(default_use_cache(), false);

    // search forward
    let mut fw_req = base_req.clone();
    fw_req.query.sql = check_or_add_order_by_timestamp(&around_sql, false)
        .unwrap_or_else(|_| around_sql.to_string());
    fw_req.query.size = fw_size;
    fw_req.query.start_time = around_start_time;
    fw_req.query.end_time = around_key;
    let input = SearchInput::internal(trace_id, org_id, stream_type, fw_req)
        .with_cache(cache)
        .with_user_id(user_id.as_deref());
    let resp_forward = search_service::search(input)
        .instrument(http_span.clone())
        .await?;

    // search backward
    let mut req = base_req;
    req.query.sql = check_or_add_order_by_timestamp(&around_sql, true)
        .unwrap_or_else(|_| around_sql.to_string());
    req.query.size = bw_size;
    req.query.start_time = around_key;
    req.query.end_time = around_end_time;
    let input = SearchInput::internal(trace_id, org_id, stream_type, req.clone())
        .with_cache(cache)
        .with_user_id(user_id.as_deref());
    let resp_backward = search_service::search(input).instrument(http_span).await?;

    let resp = merge_around((&resp_forward, &resp_backward), around_size);

    let time = start.elapsed().as_secs_f64();
    http_report_metrics(start, org_id, stream_type, "200", "_around", "", "");

    let req_stats = RequestStats {
        records: resp.hits.len() as i64,
        response_time: time * 1000.0,
        size: resp.scan_size as f64,
        scan_files: if resp.scan_files > 0 {
            Some(resp.scan_files as i64)
        } else {
            None
        },
        request_body: Some(req.query.sql),
        user_email: user_id,
        min_ts: Some(around_start_time),
        max_ts: Some(around_end_time),
        cached_ratio: Some(resp.cached_ratio),
        trace_id: Some(trace_id.to_string()),
        took_wait_in_queue: Some(
            resp_forward.took_detail.wait_in_queue + resp_backward.took_detail.wait_in_queue,
        ),
        work_group: get_work_group(vec![
            resp_forward.work_group.clone(),
            resp_backward.work_group.clone(),
        ]),
        // get max peak memory usage from forward and backward
        peak_memory_usage: Some(
            resp_forward
                .peak_memory_usage
                .unwrap_or(0.0)
                .max(resp_backward.peak_memory_usage.unwrap_or(0.0)),
        ),
        ..Default::default()
    };
    let num_fn = req.query.query_fn.is_some() as u16;
    report_request_usage_stats(
        req_stats,
        org_id,
        stream_name,
        stream_type,
        UsageType::SearchAround,
        num_fn,
        started_at,
    )
    .await;

    Ok(resp)
}

/// The backward half is newest-first, so it is reversed to keep the merged hits in order.
fn merge_around(
    (resp_forward, resp_backward): (
        &config::meta::search::Response,
        &config::meta::search::Response,
    ),
    around_size: i64,
) -> config::meta::search::Response {
    let mut resp = config::meta::search::Response::default();
    resp.hits.extend(resp_backward.hits.iter().rev().cloned());
    resp.hits.extend(resp_forward.hits.iter().cloned());
    resp.total = resp.hits.len();
    resp.size = around_size;
    resp.scan_size = resp_forward.scan_size + resp_backward.scan_size;
    resp.took = resp_forward.took + resp_backward.took;
    resp.took_detail = resp_forward.took_detail.clone();
    resp.took_detail.add(&resp_backward.took_detail);
    resp.cached_ratio = (resp_forward.cached_ratio + resp_backward.cached_ratio) / 2;
    resp.is_partial = resp_forward.is_partial || resp_backward.is_partial;
    for err in resp_backward
        .function_error
        .iter()
        .chain(&resp_forward.function_error)
    {
        if !resp.function_error.contains(err) {
            resp.function_error.push(err.clone());
        }
    }
    resp
}

fn around_subquery_sizes(around_size: i64) -> Result<(i64, i64), infra::errors::Error> {
    if around_size <= 0 {
        return Err(infra::errors::Error::ErrorCode(
            infra::errors::ErrorCodes::InvalidParams("size must be a positive integer".to_string()),
        ));
    }
    // size<=0 would reach the search layer as "use the default limit", so halves clamp at 1.
    Ok((
        (around_size / 2 + around_size % 2).max(1),
        (around_size / 2).max(1),
    ))
}

/// The stream an around search reads, so the one to authorize, which `sql` overrides.
pub(crate) fn resolve_around_stream(
    stream_name: &str,
    sql: Option<&str>,
    query: &HashMap<String, String>,
) -> String {
    let sql = match sql {
        Some(sql) => Some(sql.to_string()),
        None => query.get("sql").and_then(|v| base64::decode_url(v).ok()),
    };
    sql.and_then(|sql| {
        config::meta::sql::resolve_stream_names_with_type(&sql)
            .ok()
            .and_then(|tables| tables.first().map(|t| t.to_string()))
    })
    .unwrap_or_else(|| stream_name.to_string())
}

pub(crate) fn around_base_sql(stream_name: &str) -> String {
    format!("SELECT * FROM {} ", quote_identifier(stream_name))
}

#[cfg(test)]
mod tests {
    use config::meta::sql::resolve_stream_names;

    use super::*;

    fn sql_query(sql: &str) -> HashMap<String, String> {
        HashMap::from([("sql".to_string(), base64::encode_url(sql))])
    }

    // Regression: size=1 once produced two sub-queries of size 0, expanded to ~1000 rows each.
    #[test]
    fn test_around_subquery_sizes_reject_non_positive_and_clamp_halves() {
        assert!(around_subquery_sizes(0).is_err());
        assert!(around_subquery_sizes(-5).is_err());
        assert_eq!(around_subquery_sizes(1).unwrap(), (1, 1));
        assert_eq!(around_subquery_sizes(2).unwrap(), (1, 1));
        assert_eq!(around_subquery_sizes(3).unwrap(), (2, 1));
        assert_eq!(around_subquery_sizes(10).unwrap(), (5, 5));
        assert_eq!(around_subquery_sizes(1000001).unwrap(), (500001, 500000));
        // i64::MAX must not overflow (+1 would panic in debug / wrap in release)
        assert_eq!(
            around_subquery_sizes(i64::MAX).unwrap(),
            (i64::MAX / 2 + 1, i64::MAX / 2)
        );
    }

    #[test]
    fn test_merge_around_puts_the_backward_half_first_in_order() {
        let half = |ts: &[i64]| config::meta::search::Response {
            hits: ts.iter().map(|t| json::json!({"_timestamp": t})).collect(),
            ..Default::default()
        };
        let resp = merge_around((&half(&[3, 2]), &half(&[4, 5])), 4);
        let order: Vec<i64> = resp
            .hits
            .iter()
            .map(|h| h["_timestamp"].as_i64().unwrap())
            .collect();
        assert_eq!(order, [5, 4, 3, 2]);
        assert_eq!(resp.total, 4);
        assert_eq!(resp.size, 4);
    }

    #[test]
    fn test_merge_around_keeps_both_halves_errors_and_partial_flag() {
        let half = |errs: &[&str]| config::meta::search::Response {
            is_partial: errs.contains(&"partial"),
            function_error: errs.iter().map(|e| e.to_string()).collect(),
            ..Default::default()
        };
        let resp = merge_around(
            (&half(&["vrl failed", "partial"]), &half(&["vrl failed"])),
            4,
        );
        assert_eq!(resp.function_error, ["vrl failed", "partial"]);
        assert!(resp.is_partial);
    }

    #[test]
    fn test_merge_around_fills_took_detail_like_took() {
        let half = |took: usize, wait: usize| {
            let mut r = config::meta::search::Response::default();
            r.set_took(took);
            r.set_wait_in_queue(wait);
            r
        };
        let resp = merge_around((&half(300, 10), &half(100, 5)), 4);
        assert_eq!(resp.took, 400);
        assert_eq!(resp.took_detail.total, 400);
        assert_eq!(resp.took_detail.wait_in_queue, 15);
    }

    #[test]
    fn test_resolve_around_stream_uses_sql_param_table() {
        let query = sql_query("SELECT * FROM \"foreign_stream\"");
        assert_eq!(
            resolve_around_stream("allowed", None, &query),
            "foreign_stream"
        );
    }

    #[test]
    fn test_resolve_around_stream_uses_explicit_sql_table() {
        let query = sql_query("SELECT * FROM \"other\"");
        assert_eq!(
            resolve_around_stream("allowed", Some("SELECT * FROM foreign_stream"), &query),
            "foreign_stream"
        );
    }

    #[test]
    fn test_resolve_around_stream_falls_back_to_path() {
        assert_eq!(
            resolve_around_stream("allowed", None, &HashMap::new()),
            "allowed"
        );
        let query = sql_query("not sql at all");
        assert_eq!(resolve_around_stream("allowed", None, &query), "allowed");
    }

    #[test]
    fn test_around_base_sql_reads_only_the_resolved_stream() {
        let name = resolve_around_stream(
            "allowed",
            Some("SELECT * FROM \"allowed\"\" , \"\"foreign_stream\""),
            &HashMap::new(),
        );
        assert_eq!(name, "allowed\" , \"foreign_stream");
        assert_eq!(
            resolve_stream_names(&around_base_sql(&name)).unwrap(),
            vec![name]
        );
    }
}
