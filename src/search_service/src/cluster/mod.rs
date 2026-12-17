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

pub(crate) mod execute;
pub mod flight;
mod response;

use std::{sync::Arc, time::Instant};

use arrow::array::RecordBatch;
use config::{
    cluster::LOCAL_NODE,
    datafusion::request::Request,
    get_config, ider,
    meta::{
        search,
        self_reporting::usage::{RequestStats, UsageType},
        sql::TableReferenceExt,
    },
    utils::time::now_micros,
};
use infra::errors::Error;
#[cfg(feature = "enterprise")]
use o2_enterprise::enterprise::common::config::get_config as get_o2_config;
use opentelemetry::trace::TraceContextExt;
use proto::cluster_rpc::SearchQuery;
use tracing_opentelemetry::OpenTelemetrySpanExt;
use usage_reporting::report_request_usage_stats;

use crate::{
    LeaderInfo, QueryTracker, SEARCH_SERVER,
    input::{CacheMode, SearchInput},
    inspector::{SearchInspectorFieldsBuilder, search_inspector_fields},
    partition,
    sql::Sql,
};

/// What a leader's distributed query returns, before it is shaped into a response.
#[derive(Debug, Default)]
pub struct SearchResult {
    pub batches: Vec<RecordBatch>,
    pub scan_stats: search::ScanStats,
    pub wait_in_queue: usize,
    /// Empty unless the result is partial.
    pub partial_err: String,
}

/// The clusters a leader query runs on.
#[derive(Clone, Debug)]
pub enum Target {
    Local,
    #[cfg(feature = "enterprise")]
    SuperCluster {
        regions: Vec<String>,
        clusters: Vec<String>,
    },
}

impl Target {
    /// The super cluster when it is on, unless the request names only this cluster.
    #[cfg(feature = "enterprise")]
    pub fn new(regions: Vec<String>, clusters: Vec<String>) -> Self {
        let this_cluster =
            clusters == vec!["local"] || clusters == vec![config::get_cluster_name()];
        let local_only = regions == vec!["local"] && this_cluster;
        if !get_o2_config().super_cluster.enabled || local_only {
            return Self::Local;
        }
        Self::SuperCluster { regions, clusters }
    }

    #[cfg(not(feature = "enterprise"))]
    pub fn new(_regions: Vec<String>, _clusters: Vec<String>) -> Self {
        Self::Local
    }
}

/// The streaming aggregation a partition search belongs to; only the engine sets it.
#[derive(Clone, Copy, Debug)]
pub(crate) struct StreamingAggs<'a> {
    pub(crate) id: &'a str,
    /// The caller drops this slice's output, so a cache hit reads nothing.
    pub(crate) slice_only: bool,
}

/// Leads one search of `req` for `input` and writes its usage row when `input` asks for one.
#[tracing::instrument(name = "service:search:enter", skip_all)]
pub(crate) async fn search(
    input: &SearchInput,
    trace_id: &str,
    req: &search::Request,
    streaming: Option<StreamingAggs<'_>>,
) -> Result<search::Response, Error> {
    let start = Instant::now();
    let started_at = now_micros();
    log_leader_step(trace_id, "start", None);

    let query: SearchQuery = req.query.clone().try_into()?;
    let request = build_request(input, trace_id, req, &query, streaming).await?;
    let sql = Arc::new(Sql::new_from_req(&request, &query).await?);
    partition::aggregate::check_streaming_redaction(
        &input.org_id,
        input.stream_type,
        request.streaming_id.as_deref(),
        &sql.stream_names,
        &request.raw_streams,
    )?;

    // Callers may share one trace_id across concurrent requests, e.g. Grafana via traceparent.
    let registration = SEARCH_SERVER.register_leader(
        &input.org_id,
        trace_id,
        LeaderInfo {
            user_id: input.user_id.as_deref(),
            stream_type: input.stream_type.as_str(),
            sql: &req.query.sql,
            start_time: req.query.start_time,
            end_time: req.query.end_time,
            search_type: req.search_type.map(|t| t.to_string()),
            search_event_context: req.search_event_context.as_ref(),
        },
    );

    let target = Target::new(req.regions.clone(), req.clusters.clone());
    let result = run(request, registration.tracker(), sql.clone(), target).await;
    let work_group = registration.finish();
    log_leader_step(trace_id, "finish", Some(start));

    let mut res = response::build(trace_id, result?, &sql, start)?;
    res.set_work_group(work_group);
    if input.usage.reports(req.search_type) {
        report_search_usage(input, trace_id, req, &sql, &res, started_at).await;
    }
    Ok(res)
}

/// Leads `query` outside the engine, for a caller that reads the record batches itself.
pub async fn search_batches(
    req: Request,
    query: &SearchQuery,
    target: Target,
) -> Result<SearchResult, Error> {
    let sql = Arc::new(Sql::new_from_req(&req, query).await?);
    let registration = SEARCH_SERVER.register_leader(
        &req.org_id,
        &req.trace_id,
        LeaderInfo {
            user_id: req.user_id.as_deref(),
            stream_type: req.stream_type.as_str(),
            sql: &query.sql,
            start_time: query.start_time,
            end_time: query.end_time,
            search_type: req.search_event_type.clone(),
            search_event_context: None,
        },
    );
    run(req, registration.tracker(), sql, target).await
}

/// The id a leader search runs under: the caller's, else the span's, else a fresh one.
pub fn leader_trace_id(trace_id: &str) -> String {
    // A span without a parent context reports all zeros, which every org would share.
    let unset = |id: &str| id.bytes().all(|b| b == b'0');
    if !unset(trace_id) {
        return trace_id.to_string();
    }
    if get_config().common.should_create_span() {
        let span_context = tracing::Span::current().context();
        let span_trace_id = span_context.span().span_context().trace_id().to_string();
        if !unset(&span_trace_id) {
            return span_trace_id;
        }
    }
    ider::generate_trace_id()
}

/// The role a leader's search logs name: "super" when super cluster is on, else "leader".
pub(crate) fn search_role() -> String {
    #[cfg(feature = "enterprise")]
    if get_o2_config().super_cluster.enabled {
        return "super".to_string();
    }
    "leader".to_string()
}

/// The usage row fields every search of `input` fills, from its request and response.
pub(crate) fn usage_stats(
    input: &SearchInput,
    trace_id: &str,
    req: &search::Request,
    res: &search::Response,
) -> RequestStats {
    let query = &req.query;
    RequestStats {
        records: res.hits.len() as i64,
        response_time: res.took as f64,
        request_body: Some(query.sql.clone()),
        function: query.query_fn.clone().filter(|f| !f.is_empty()),
        user_email: input.user_id.clone(),
        min_ts: Some(query.start_time),
        max_ts: Some(query.end_time),
        search_type: req.search_type,
        search_event_context: req.search_event_context.clone(),
        trace_id: Some(trace_id.to_string()),
        result_cache_ratio: Some(res.result_cache_ratio),
        dashboard_info: input.dashboard_info.clone(),
        ..Default::default()
    }
}

/// Writes one Search usage row of `input` over `streams`, the comma-joined stream names.
pub(crate) async fn report_usage(
    input: &SearchInput,
    streams: &str,
    stats: RequestStats,
    started_at: i64,
) {
    let num_fn = u16::from(stats.function.is_some());
    report_request_usage_stats(
        stats,
        &input.org_id,
        streams,
        input.stream_type,
        UsageType::Search,
        num_fn,
        started_at,
    )
    .await;
}

/// Runs a planned query on `target`; the caller registers it with `SEARCH_SERVER` first.
async fn run(
    req: Request,
    query_tracker: &QueryTracker,
    sql: Arc<Sql>,
    target: Target,
) -> Result<SearchResult, Error> {
    match target {
        Target::Local => flight::search(query_tracker, sql, req).await,
        #[cfg(feature = "enterprise")]
        Target::SuperCluster { regions, clusters } => {
            crate::super_cluster::leader::search(query_tracker, sql, req, regions, clusters).await
        }
    }
}

/// The datafusion request one leader search of `req` runs, with its raw streams resolved.
async fn build_request(
    input: &SearchInput,
    trace_id: &str,
    req: &search::Request,
    query: &SearchQuery,
    streaming: Option<StreamingAggs<'_>>,
) -> Result<Request, Error> {
    let mut request = Request::new(
        trace_id.to_string(),
        input.org_id.clone(),
        input.stream_type,
        req.timeout,
        input.user_id.clone(),
        Some((query.start_time, query.end_time)),
        req.search_type.map(|v| v.to_string()),
        req.query.histogram_interval,
        input.cache == CacheMode::Refresh,
    );
    if let Some(streaming) = streaming {
        request.set_streaming_output(true, Some(streaming.id.to_string()));
        request.streaming_slice_only = streaming.slice_only;
    }
    request.set_local_mode(req.local_mode);
    request.set_use_cache(input.cache == CacheMode::Use);
    request.set_use_index(req.use_index);
    request.set_analyze_profile(req.query.analyze_profile);

    let raw_streams = match &input.raw_streams {
        Some(raw_streams) => raw_streams.clone(),
        None => {
            let user_id = input.user_id.as_deref();
            crate::raw_streams::resolve_and_audit(
                trace_id,
                &input.org_id,
                input.stream_type,
                user_id,
                &req.query.sql,
            )
            .await
        }
    };
    request.set_raw_streams(raw_streams);
    partition::aggregate::check_streaming_owner(
        request.streaming_id.as_deref(),
        input.user_id.as_deref(),
    )?;

    // The reader is task-local, and the plan runs again in tasks spawned on the datafusion runtime.
    request.mark_protected_reader();
    Ok(request)
}

async fn report_search_usage(
    input: &SearchInput,
    trace_id: &str,
    req: &search::Request,
    sql: &Sql,
    res: &search::Response,
    started_at: i64,
) {
    let streams = sql.stream_names.iter().map(|s| s.stream_name());
    let streams = streams.collect::<Vec<_>>().join(",");
    let stats = RequestStats {
        size: res.scan_size as f64,
        scan_files: (res.scan_files > 0).then_some(res.scan_files as i64),
        cached_ratio: Some(res.cached_ratio),
        took_wait_in_queue: Some(res.took_detail.wait_in_queue),
        work_group: res.work_group.clone(),
        peak_memory_usage: res.peak_memory_usage,
        ..usage_stats(input, trace_id, req, res)
    };
    report_usage(input, &streams, stats, started_at).await;
}

fn log_leader_step(trace_id: &str, step: &str, start: Option<Instant>) {
    let mut fields = SearchInspectorFieldsBuilder::new()
        .trace_id(trace_id.to_string())
        .node_name(LOCAL_NODE.name.clone())
        .component(format!("service:search leader {step}"))
        .search_role(search_role());
    if let Some(start) = start {
        fields = fields.duration(start.elapsed().as_millis() as usize);
    }
    log::info!(
        "{}",
        search_inspector_fields(
            format!("[trace_id {trace_id}] in leader task {step}"),
            fields.build()
        )
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_an_unset_trace_id_gets_a_fresh_one() {
        let zeros = "0".repeat(32);
        for unset in ["", zeros.as_str()] {
            let trace_id = leader_trace_id(unset);
            assert!(
                !trace_id.bytes().all(|b| b == b'0'),
                "{unset:?} -> {trace_id:?}"
            );
        }
        assert_ne!(leader_trace_id(""), leader_trace_id(""));
        assert_eq!(leader_trace_id("abc123"), "abc123");
    }

    #[cfg(not(feature = "enterprise"))]
    #[test]
    fn test_oss_runs_every_search_on_the_local_cluster() {
        assert!(matches!(
            Target::new(vec![], vec!["other".to_string()]),
            Target::Local
        ));
    }
}
