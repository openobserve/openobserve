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

pub mod flight;
mod response;

use std::{sync::Arc, time::Instant};

use arrow::array::RecordBatch;
use config::{
    cluster::LOCAL_NODE,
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
use tracing::Instrument;
use tracing_opentelemetry::OpenTelemetrySpanExt;
use usage_reporting::report_request_usage_stats;

#[cfg(feature = "enterprise")]
use crate::super_cluster::leader;
use crate::{
    LeaderInfo, QueryTracker, SEARCH_SERVER,
    datafusion::{
        physical_plan::streaming_aggs_exec::state::StreamingAggsSlice, request::PartitionRequest,
    },
    input::{CacheMode, SearchInput},
    inspector::{SearchInspectorFieldsBuilder, search_inspector_fields},
    partition::aggregate::check_streaming_redaction,
    sql::Sql,
};

/// What a leader's distributed query returns, before it is shaped into a response.
#[derive(Debug, Default)]
pub struct SearchResult {
    pub batches: Vec<RecordBatch>,
    /// Sizes in bytes; the response reports them in MB.
    pub scan_stats: search::ScanStats,
    /// Empty unless the result is partial.
    pub partial_err: String,
    /// The queue the search waited in; only the enterprise cluster leader picks one.
    pub work_group: Option<String>,
}

/// Which clusters a leader search reads: only this one, or the super cluster members it selects.
#[derive(Clone, Debug)]
pub enum ClusterScope {
    Local,
    #[cfg(feature = "enterprise")]
    SuperCluster {
        regions: Vec<String>,
        clusters: Vec<String>,
    },
}

impl ClusterScope {
    /// The super cluster when it is on, unless the request names only this cluster.
    #[cfg(feature = "enterprise")]
    pub fn from_regions(regions: Vec<String>, clusters: Vec<String>) -> Self {
        let this_cluster =
            clusters == vec!["local"] || clusters == vec![config::get_cluster_name()];
        let local_only = regions == vec!["local"] && this_cluster;
        if !get_o2_config().super_cluster.enabled || local_only {
            return Self::Local;
        }
        Self::SuperCluster { regions, clusters }
    }

    #[cfg(not(feature = "enterprise"))]
    pub fn from_regions(_regions: Vec<String>, _clusters: Vec<String>) -> Self {
        Self::Local
    }

    /// Leads the planned query on the clusters this scope selects; register it with
    /// `SEARCH_SERVER` first.
    async fn search(
        self,
        mut req: PartitionRequest,
        query_tracker: &QueryTracker,
        sql: Arc<Sql>,
    ) -> Result<SearchResult, Error> {
        if req.timeout <= 0 {
            req.timeout = get_config().limit.query_timeout as _;
        }
        if sql.schemas.values().any(|s| s.schema().fields().is_empty()) {
            return Ok(SearchResult::default());
        }

        // The slice's source is fixed before the plan runs, so either leader reports the same.
        let cache_hit = req
            .streaming_aggs
            .as_ref()
            .is_some_and(|s| s.is_complete_hit());
        let mut res = match self {
            Self::Local => flight::search(query_tracker, sql, req).await?,
            #[cfg(feature = "enterprise")]
            Self::SuperCluster { regions, clusters } => {
                leader::search(query_tracker, sql, req, regions, clusters).await?
            }
        };
        res.scan_stats.aggs_cache_ratio = if cache_hit { 100 } else { 0 };
        Ok(res)
    }
}

/// Cancels a leader query when its caller is dropped; a finished query is already gone, so it
/// only ever reaches one still running.
struct CancelOnDrop {
    org_id: String,
    query_id: String,
}

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        SEARCH_SERVER.cancel(&self.org_id, &self.query_id);
    }
}

/// Leads one partition `req` of a search the engine prepared as `sql`, and writes its usage row
/// when `input` asks for one; the engine already validated and authorized it.
#[tracing::instrument(name = "service:search:enter", skip_all)]
pub(crate) async fn search(
    input: &SearchInput,
    sql: &Sql,
    trace_id: &str,
    req: &search::Request,
    streaming: Option<StreamingAggsSlice>,
) -> Result<search::Response, Error> {
    let start = Instant::now();
    let started_at = now_micros();
    let query = &req.query;
    let window = (query.start_time, query.end_time);
    let sql = Arc::new(sql.for_partition(window));
    let request = partition_request(input, trace_id, req, &sql, streaming);
    check_streaming_redaction(
        &sql,
        request.streaming_aggs.as_ref().map(|s| s.state.as_ref()),
    )?;

    // Callers may share one trace_id across concurrent requests, e.g. Grafana via traceparent.
    let registration = SEARCH_SERVER.register_leader(
        &input.org_id,
        trace_id,
        LeaderInfo {
            user_id: input.user_id.as_deref(),
            stream_type: input.stream_type.as_str(),
            sql: &query.sql,
            start_time: query.start_time,
            end_time: query.end_time,
            search_type: req.search_type.map(|t| t.to_string()),
            search_event_context: req.search_event_context.as_ref(),
        },
    );

    // The leader runs to the end in its own task, so admission and its release are never cut
    // short; a caller that leaves cancels it the way the cancel API does.
    let _cancel = CancelOnDrop {
        org_id: input.org_id.clone(),
        query_id: registration.tracker().query_id().to_string(),
    };
    let scope = ClusterScope::from_regions(req.regions.clone(), req.clusters.clone());
    let leader_sql = sql.clone();
    let task = tokio::spawn(
        async move {
            let result = scope
                .search(request, registration.tracker(), leader_sql)
                .await;
            drop(registration);
            result
        }
        .instrument(tracing::Span::current()),
    );
    let result = task.await.map_err(|e| Error::Message(e.to_string()))?;
    log::info!(
        "{}",
        search_inspector_fields(
            format!("[trace_id {trace_id}] in leader task finish"),
            SearchInspectorFieldsBuilder::new()
                .trace_id(trace_id.to_string())
                .node_name(LOCAL_NODE.name.clone())
                .component("service:search leader finish".to_string())
                .search_role(search_role())
                .duration(start.elapsed().as_millis() as usize)
                .build()
        )
    );

    let res = response::build(trace_id, result?, &sql, req, start)?;
    if input.usage.should_report(req.search_type) {
        report_search_usage(input, trace_id, req, &sql, &res, started_at).await;
    }
    Ok(res)
}

/// Leads `query` outside the engine, for a caller that reads the record batches itself.
pub async fn search_batches(
    mut req: PartitionRequest,
    query: &SearchQuery,
    scope: ClusterScope,
) -> Result<SearchResult, Error> {
    let sql = Arc::new(Sql::new_from_req(&req, query).await?);
    req.limit = query.size as i64;
    req.offset = query.from as i64;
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
    scope.search(req, registration.tracker(), sql).await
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
pub(crate) fn request_stats(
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

/// The request a leader sends its nodes for one partition `req` of `sql`.
fn partition_request(
    input: &SearchInput,
    trace_id: &str,
    req: &search::Request,
    sql: &Sql,
    streaming: Option<StreamingAggsSlice>,
) -> PartitionRequest {
    let mut request = PartitionRequest::new(
        trace_id.to_string(),
        input.org_id.clone(),
        input.stream_type,
        req.timeout,
        input.user_id.clone(),
        Some(sql.time_range),
        req.search_type.map(|v| v.to_string()),
        req.query.histogram_interval,
        input.cache == CacheMode::Refresh,
    );
    request.streaming_aggs = streaming;
    request.set_local_mode(req.local_mode);
    request.set_use_cache(input.cache == CacheMode::Use);
    request.set_use_index(req.use_index);
    request.set_analyze_profile(req.query.analyze_profile);
    request.set_raw_streams(sql.raw_streams.clone());
    request.limit = req.query.size;
    request.offset = req.query.from;
    request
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
        ..request_stats(input, trace_id, req, res)
    };
    let num_fn = u16::from(stats.function.is_some());
    report_request_usage_stats(
        stats,
        &input.org_id,
        &streams,
        input.stream_type,
        UsageType::Search,
        num_fn,
        started_at,
    )
    .await;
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
            ClusterScope::from_regions(vec![], vec!["other".to_string()]),
            ClusterScope::Local
        ));
    }
}
