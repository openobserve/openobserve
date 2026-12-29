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
use common::meta::grpc::set_parent_or_trace_id;
use config::{cluster::LOCAL_NODE, get_config, ider, meta::search};
use infra::errors::Error;
#[cfg(feature = "enterprise")]
use o2_enterprise::enterprise::common::config::get_config as get_o2_config;
use opentelemetry::trace::TraceContextExt;
use proto::cluster_rpc::SearchQuery;
use tracing::Instrument;
use tracing_opentelemetry::OpenTelemetrySpanExt;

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
        let this_cluster = clusters == ["local"] || clusters == [config::get_cluster_name()];
        let local_only = regions == ["local"] && this_cluster;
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
    /// `SEARCH_SERVER` first, as dropping that registration is what cancels it.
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

        // Its own task, so admission and its release never stop mid-await when the caller drops.
        let query_tracker = query_tracker.clone();
        let task = tokio::spawn(
            async move {
                match self {
                    Self::Local => flight::search(&query_tracker, sql, req).await,
                    #[cfg(feature = "enterprise")]
                    Self::SuperCluster { regions, clusters } => {
                        leader::search(&query_tracker, sql, req, regions, clusters).await
                    }
                }
            }
            .instrument(tracing::Span::current()),
        );
        let mut res = task.await.map_err(|e| Error::Message(e.to_string()))??;
        res.scan_stats.aggs_cache_ratio = if cache_hit { 100 } else { 0 };
        Ok(res)
    }
}

/// Leads one partition `req` of a search the engine prepared as `sql`; the engine already
/// validated and authorized it, and reports the result.
#[tracing::instrument(name = "service:search:enter", skip_all)]
pub(crate) async fn search(
    input: &SearchInput,
    sql: &Sql,
    trace_id: &str,
    req: &search::Request,
    streaming: Option<StreamingAggsSlice>,
) -> Result<search::Response, Error> {
    let start = Instant::now();
    let query = &req.query;
    let window = (query.start_time, query.end_time);
    let sql = Arc::new(sql.for_partition(window));
    let request = partition_request(input, trace_id, req, &sql, streaming);
    let page = (request.offset, request.limit);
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

    let scope = ClusterScope::from_regions(req.regions.clone(), req.clusters.clone());
    let result = scope
        .search(request, registration.tracker(), sql.clone())
        .await;
    drop(registration);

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

    response::build(trace_id, result?, &sql, page, start)
}

/// Leads `query` outside the engine, for a caller that reads the record batches itself.
pub async fn search_batches(
    mut req: PartitionRequest,
    query: &SearchQuery,
    scope: ClusterScope,
) -> Result<SearchResult, Error> {
    let search_event_type = req.search_event_type.as_ref().and_then(|t| t.parse().ok());
    let mut sql = Sql::new(query, &req.org_id, req.stream_type, search_event_type).await?;
    sql.raw_streams = req.raw_streams.clone();
    req.limit = sql.limit_clause.unwrap_or(query.size as i64);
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
    let span = span_in_trace(
        tracing::info_span!("service:search:search_batches"),
        &req.trace_id,
    );
    scope
        .search(req, registration.tracker(), Arc::new(sql))
        .instrument(span)
        .await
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

/// Puts a new `span` in the trace `trace_id` names, so its events are stored under the id they log.
pub fn span_in_trace(span: tracing::Span, trace_id: &str) -> tracing::Span {
    set_parent_or_trace_id(&span, opentelemetry::Context::current(), trace_id);
    span
}

/// The role a leader's search logs name: "super" when super cluster is on, else "leader".
pub(crate) fn search_role() -> String {
    #[cfg(feature = "enterprise")]
    if get_o2_config().super_cluster.enabled {
        return "super".to_string();
    }
    "leader".to_string()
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

#[cfg(test)]
mod tests {
    use config::meta::{search::Request, stream::StreamType};
    use opentelemetry::{global, trace::TracerProvider};
    use opentelemetry_sdk::{
        propagation::TraceContextPropagator,
        trace::{InMemorySpanExporter, SdkTracerProvider, SpanData},
    };
    use tracing_subscriber::layer::SubscriberExt;

    use super::*;

    const LOGGED: &str = "01a2bfcf86897d12a4d0a44e449f8450";

    /// Runs `search` inside a span of another trace and returns the spans it left, by name.
    async fn spans_of<F: Future>(search: F) -> Vec<SpanData> {
        global::set_text_map_propagator(TraceContextPropagator::new());
        let exporter = InMemorySpanExporter::default();
        let provider = SdkTracerProvider::builder()
            .with_simple_exporter(exporter.clone())
            .build();
        let layer = tracing_opentelemetry::layer().with_tracer(provider.tracer("test"));
        // a lone dispatcher lets parallel tests cache the span callsites as disabled
        let _second = tracing::Dispatch::new(tracing::subscriber::NoSubscriber::default());
        let _guard = tracing::subscriber::set_default(tracing_subscriber::registry().with(layer));
        search.instrument(tracing::info_span!("outer")).await;
        let mut spans = exporter.get_finished_spans().unwrap();
        spans.retain(|span| span.name != "outer");
        spans
    }

    fn bad_search() -> SearchInput {
        SearchInput::new(LOGGED, "org", StreamType::Logs, Request::default())
    }

    #[tokio::test]
    async fn every_search_entry_stores_its_spans_under_the_id_it_logs() {
        let multi: search::MultiStreamRequest =
            config::utils::json::from_str(r#"{"start_time":0,"end_time":0}"#).unwrap();
        let runs = [
            spans_of(crate::search(bad_search())).await,
            spans_of(crate::search_by_partitions(bad_search())).await,
            spans_of(crate::search_multi(vec![bad_search()], false, None)).await,
            spans_of(crate::grpc_search::grpc_search(bad_search())).await,
            spans_of(crate::grpc_search::grpc_search_multi(
                LOGGED,
                "org",
                StreamType::Logs,
                None,
                &multi,
            ))
            .await,
        ];
        for spans in runs {
            assert!(!spans.is_empty());
            for span in spans {
                let trace_id = span.span_context.trace_id().to_string();
                assert_eq!(trace_id, LOGGED, "{}", span.name);
            }
        }
    }

    #[tokio::test]
    async fn a_span_already_in_the_trace_keeps_its_parent() {
        let spans = spans_of(async {
            let parent = span_in_trace(tracing::info_span!("parent"), LOGGED);
            async { span_in_trace(tracing::info_span!("child"), &format!("{LOGGED}-0")) }
                .instrument(parent)
                .await
        })
        .await;
        let id = |name| spans.iter().find(|span| span.name == name).unwrap();
        assert_eq!(
            id("child").parent_span_id,
            id("parent").span_context.span_id()
        );
    }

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
}
