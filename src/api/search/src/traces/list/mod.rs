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

mod plan;
mod query;
mod response;
mod stream;
mod topk;

use axum::response::Response;
use config::{
    meta::{
        search::{PaginatedResponse, Response as SearchResponse},
        stream::StreamType,
    },
    utils::json,
};
use hashbrown::HashMap;
use infra::errors::Error;
use plan::{TraceColumns, TraceListOptions, TraceSort, validate_filter};
pub use plan::{TraceListMode, TraceListPlan};
pub use query::TraceSearchContext;
use response::TraceBatch;
pub use stream::stream_response;

use crate::{common::meta::http::HttpResponse as MetaHttpResponse, traces::schema_compat};

pub enum TraceListResult {
    Empty(Box<SearchResponse>),
    Complete(TraceBatch),
}

pub async fn prepare(
    org_id: &str,
    stream_name: &str,
    user_id: &str,
    query: &HashMap<String, String>,
    mode: TraceListMode,
    trace_id: &str,
) -> Result<TraceListPlan, Response> {
    let mut options =
        TraceListOptions::parse(query, mode).map_err(MetaHttpResponse::bad_request)?;
    let max_query_range = search_service::query_range::get_max_query_range(
        &[stream_name.to_string()],
        org_id,
        user_id,
        StreamType::Traces,
    )
    .await;
    let is_llm = infra::schema::get_is_llm_stream(org_id, stream_name, StreamType::Traces).await;
    let schema =
        infra::schema::get_stream_schema_from_cache(org_id, stream_name, StreamType::Traces).await;
    let llm_schema = if is_llm {
        Some(match schema.as_ref() {
            Some(schema) => schema_compat::validate_llm_schema(schema, stream_name)
                .map_err(|error| MetaHttpResponse::bad_request(error.to_string()))?,
            None => schema_compat::ValidatedLlmSchema::fallback(false),
        })
    } else {
        None
    };
    options.restrict_range(max_query_range);
    let sort = TraceSort::parse(query).map_err(MetaHttpResponse::bad_request)?;
    // Kept last so the complete endpoint reports earlier 400s first, as before.
    if mode == TraceListMode::Complete {
        validate_filter(&options.filter).map_err(MetaHttpResponse::bad_request)?;
    }
    let plan = TraceListPlan {
        options,
        sort,
        llm_schema,
        columns: TraceColumns::from_schema(schema.as_ref()),
        mode,
    };
    let sql = plan.request(stream_name).query.sql;
    if let Some(response) =
        crate::traces::check_sql_permissions(org_id, user_id, &sql, trace_id).await
    {
        return Err(response);
    }
    Ok(plan)
}

pub async fn run(ctx: &TraceSearchContext, plan: &TraceListPlan) -> Result<TraceListResult, Error> {
    let options = &plan.options;
    let request = plan.request(&ctx.stream_name);
    let response = ctx.search(&request).await.inspect_err(|error| {
        log::error!("get traces latest data error: {error:?}");
    })?;
    if response.hits.is_empty() {
        return Ok(TraceListResult::Empty(Box::new(response)));
    }
    let page_partial = response.is_partial;
    let (hits, summary_partial) = ctx
        .summarize_traces(plan, &request, response.hits, options.range)
        .await
        .inspect_err(|error| {
            log::error!("get traces latest full-summary error: {error:?}");
        })?;
    let mut batch = summarized_batch(&hits, options.range, page_partial || summary_partial);
    drop(hits);
    let service_range = batch.range;
    ctx.fill_services(&mut batch, &request, &plan.columns, service_range)
        .await
        .inspect_err(|error| {
            log::error!("get traces latest service-breakdown error: {error:?}");
        })?;
    Ok(TraceListResult::Complete(batch))
}

/// The complete endpoint's page; it always states `is_partial` so a short page is not read as all.
pub fn page(
    batch: TraceBatch,
    plan: &TraceListPlan,
    took: usize,
    trace_id: String,
) -> PaginatedResponse {
    let is_partial = batch.is_partial;
    let traces = batch.into_sorted_items(plan.sort);
    PaginatedResponse {
        took,
        total: traces.len(),
        from: plan.options.from,
        size: plan.options.size,
        hits: traces
            .into_iter()
            .map(|trace| json::to_value(trace).unwrap())
            .collect(),
        trace_id,
        function_error: plan.options.range_error.clone(),
        is_partial: Some(is_partial),
    }
}

/// Every search behind a page can be cut, so the batch is partial if any of them was.
fn summarized_batch(hits: &[json::Value], range: (i64, i64), is_partial: bool) -> TraceBatch {
    let mut batch = TraceBatch::from_hits(hits, range);
    batch.is_partial = is_partial;
    batch
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plan() -> TraceListPlan {
        let query = HashMap::from_iter([
            ("start_time".to_string(), "100000000".to_string()),
            ("end_time".to_string(), "200000000".to_string()),
        ]);
        TraceListPlan {
            options: TraceListOptions::parse(&query, TraceListMode::Complete).unwrap(),
            sort: TraceSort::parse(&query).unwrap(),
            columns: TraceColumns::from_schema(None),
            llm_schema: None,
            mode: TraceListMode::Complete,
        }
    }

    fn batch(is_partial: bool) -> TraceBatch {
        let hit = json::json!({
            "trace_id": "a", "trace_start_time": 100_000, "trace_end_time": 150_000,
            "span_count": 3, "service_count": 1, "root_service_name": "gateway"
        });
        summarized_batch(&[hit], (100, 150), is_partial)
    }

    fn service_response(is_partial: bool) -> SearchResponse {
        let mut response = SearchResponse::default();
        response.add_hit(json::json!({
            "trace_id": "a", "service_name": "gateway", "svc_count": 3, "svc_duration": 10
        }));
        response.is_partial = is_partial;
        response
    }

    #[test]
    fn page_reports_a_partial_search() {
        let page = page(batch(true), &plan(), 5, "t".to_string());
        let body = json::to_value(&page).unwrap();
        assert_eq!(body["is_partial"], true);
        assert_eq!(body["total"], 1);
    }

    #[test]
    fn page_states_a_complete_search() {
        let body = json::to_value(page(batch(false), &plan(), 5, "t".to_string())).unwrap();
        assert_eq!(body["is_partial"], false);
    }

    #[test]
    fn page_reports_a_partial_service_fill() {
        let mut batch = batch(false);
        query::absorb_services(&mut batch, service_response(true));
        let body = json::to_value(page(batch, &plan(), 5, "t".to_string())).unwrap();
        assert_eq!(body["is_partial"], true);
    }

    #[test]
    fn complete_service_fill_keeps_a_partial_summary_partial() {
        let mut batch = batch(true);
        query::absorb_services(&mut batch, service_response(false));
        let body = json::to_value(page(batch, &plan(), 5, "t".to_string())).unwrap();
        assert_eq!(body["is_partial"], true);
    }

    #[test]
    fn page_stays_complete_when_every_search_is_complete() {
        let mut batch = batch(false);
        query::absorb_services(&mut batch, service_response(false));
        let body = json::to_value(page(batch, &plan(), 5, "t".to_string())).unwrap();
        assert_eq!(body["is_partial"], false);
    }

    #[test]
    fn other_paginated_lists_do_not_claim_completeness() {
        let body = json::to_value(PaginatedResponse::default()).unwrap();
        assert!(body.get("is_partial").is_none());
    }
}
