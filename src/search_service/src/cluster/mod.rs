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
pub mod http;

use arrow::array::RecordBatch;
use config::{
    cluster::LOCAL_NODE,
    get_config, ider,
    meta::{search, sql::resolve_stream_names},
    utils::time::now_micros,
};
use infra::errors::Error;
#[cfg(feature = "enterprise")]
use o2_enterprise::enterprise::common::config::get_config as get_o2_config;
use opentelemetry::trace::TraceContextExt;
use proto::cluster_rpc::SearchQuery;
use tracing::Instrument;
use tracing_opentelemetry::OpenTelemetrySpanExt;

use crate::{
    LeaderInfo, SEARCH_SERVER,
    datafusion::physical_plan::streaming_aggs_exec,
    input::{CacheMode, SearchInput},
    inspector::{SearchInspectorFieldsBuilder, search_inspector_fields},
    partition,
    sql::Sql,
    usage::{Served, report_partition},
};

/// The result of search in cluster
/// data, scan_stats, wait_in_queue, is_partial, partial_err
pub(crate) type SearchResult = (Vec<RecordBatch>, search::ScanStats, usize, bool, String);
/// The streaming aggregation a partition search belongs to; only the engine sets it.
#[derive(Clone, Copy, Debug)]
pub(crate) struct StreamingAggs<'a> {
    pub(crate) id: &'a str,
    /// The caller drops this slice's output, so a cache hit reads nothing.
    pub(crate) slice_only: bool,
}

#[tracing::instrument(name = "service:search:enter", skip_all)]
pub(crate) async fn search(
    input: &SearchInput,
    trace_id: &str,
    in_req: &search::Request,
    streaming: Option<StreamingAggs<'_>>,
) -> Result<search::Response, Error> {
    let (org_id, stream_type) = (input.org_id.as_str(), input.stream_type);
    let user_id = input.user_id.clone();
    let start = std::time::Instant::now();
    let started_at = now_micros();

    let search_role = search_role();

    let trace_id = leader_trace_id(trace_id);

    log::info!(
        "{}",
        search_inspector_fields(
            format!("[trace_id {trace_id}] in leader task start"),
            SearchInspectorFieldsBuilder::new()
                .trace_id(trace_id.to_string())
                .node_name(LOCAL_NODE.name.clone())
                .component("service:search leader start".to_string())
                .search_role(search_role.clone())
                .build()
        )
    );

    #[cfg(not(feature = "enterprise"))]
    let req_regions = vec![];
    #[cfg(not(feature = "enterprise"))]
    let req_clusters = vec![];
    #[cfg(feature = "enterprise")]
    let req_regions = in_req.regions.clone();
    #[cfg(feature = "enterprise")]
    let req_clusters = in_req.clusters.clone();

    let query: SearchQuery = in_req.query.clone().try_into()?;
    let mut request = config::datafusion::request::Request::new(
        trace_id.clone(),
        org_id.to_string(),
        stream_type,
        in_req.timeout,
        user_id.clone(),
        Some((query.start_time, query.end_time)),
        in_req.search_type.map(|v| v.to_string()),
        in_req.query.histogram_interval,
        input.cache == CacheMode::Refresh,
    );
    if let Some(streaming) = &streaming
        && !in_req.query.track_total_hits
    {
        request.set_streaming_output(true, Some(streaming.id.to_string()));
        request.streaming_slice_only = streaming.slice_only;
    }
    if let Some(v) = in_req.local_mode {
        request.set_local_mode(Some(v));
    }
    request.set_use_cache(input.cache == CacheMode::Use);
    request.set_use_index(in_req.use_index);
    request.set_analyze_profile(in_req.query.analyze_profile);
    let raw_streams = match &input.raw_streams {
        Some(raw_streams) => raw_streams.clone(),
        None => {
            crate::raw_streams::resolve_and_audit(
                &trace_id,
                org_id,
                stream_type,
                user_id.as_deref(),
                &in_req.query.sql,
            )
            .await
        }
    };
    request.set_raw_streams(raw_streams);
    partition::aggregate::check_streaming_owner(
        request.streaming_id.as_deref(),
        user_id.as_deref(),
    )?;
    // Before the query is planned again in spawned tasks (cluster::http).
    request.mark_protected_reader();
    let meta = Sql::new_from_req(&request, &query).await?;
    partition::aggregate::check_streaming_redaction(
        org_id,
        stream_type,
        request.streaming_id.as_deref(),
        &meta.stream_names,
        &request.raw_streams,
    )?;

    // callers may share one trace_id across concurrent requests, e.g. Grafana via traceparent
    let registration = SEARCH_SERVER.register_leader(
        org_id,
        &trace_id,
        LeaderInfo {
            user_id: user_id.as_deref(),
            stream_type: stream_type.as_str(),
            sql: &in_req.query.sql,
            start_time: in_req.query.start_time,
            end_time: in_req.query.end_time,
            search_type: in_req.search_type.map(|t| t.to_string()),
            search_event_context: in_req.search_event_context.as_ref(),
        },
    );

    let span = tracing::span::Span::current();
    let query_tracker = registration.tracker().clone();
    let handle = tokio::task::spawn(
        async move {
            http::search(
                request,
                &query_tracker,
                query,
                req_regions,
                req_clusters,
                true,
            )
            .await
        }
        .instrument(span),
    );
    let res = match handle.await {
        Ok(Ok(res)) => Ok(res),
        Ok(Err(e)) => Err(e),
        Err(e) => Err(Error::Message(e.to_string())),
    };

    log::info!(
        "{}",
        search_inspector_fields(
            format!("[trace_id {trace_id}] in leader task finish"),
            SearchInspectorFieldsBuilder::new()
                .trace_id(trace_id.to_string())
                .node_name(LOCAL_NODE.name.clone())
                .component("service:search leader finish".to_string())
                .search_role(search_role)
                .duration(start.elapsed().as_millis() as usize)
                .build()
        )
    );

    let work_group = registration.finish();

    match res {
        Ok(mut res) => {
            res.set_work_group(work_group.clone());
            let response_time = start.elapsed().as_secs_f64() * 1000.0;
            let served = Served::Searched { response_time };
            let streams = || match resolve_stream_names(&in_req.query.sql) {
                Ok(v) => v.join(","),
                Err(e) => {
                    log::error!("ParseSQLError(report_usage: parse sql error: {e:?})");
                    "".to_string()
                }
            };
            report_partition(input, &trace_id, in_req, &res, served, streams, started_at).await;
            Ok(res)
        }
        Err(e) => {
            if let Some(streaming) = &streaming {
                streaming_aggs_exec::registry::remove_cache(streaming.id)
            }
            Err(e)
        }
    }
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
}
