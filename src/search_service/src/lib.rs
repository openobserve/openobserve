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

#![recursion_limit = "256"]

use std::sync::{Arc, LazyLock as Lazy};

use arrow::array::RecordBatch;
use arrow_schema::{DataType, Field, Schema};
use chrono::Utc;
#[cfg(any(feature = "enterprise", test))]
use config::{
    META_ORG_ID,
    meta::self_reporting::usage::{AUDIT_STREAM, USAGE_STREAM},
};
use config::{
    TIMESTAMP_COL_NAME,
    cluster::LOCAL_NODE,
    get_config, ider,
    meta::{
        cluster::RoleGroup,
        function::RESULT_ARRAY,
        search::{self},
        self_reporting::{
            ai_chat::AI_CHAT_EVENTS_STREAM,
            usage::{RequestStats, UsageType},
        },
        sql::resolve_stream_names,
        stream::{FileKey, StreamParams, StreamPartition, StreamType},
    },
    utils::{base64, json, schema::filter_source_by_partition_key, time::now_micros},
};
use hashbrown::HashMap;
use infra::errors::{Error, ErrorCodes};
use opentelemetry::trace::TraceContextExt;
use proto::cluster_rpc::SearchQuery;
use sql::Sql;
use tracing::Instrument;
use tracing_opentelemetry::OpenTelemetrySpanExt;
use transform::{get_all_transform_keys, init_vrl_runtime};
use usage_reporting::report_request_usage_stats;
#[cfg(feature = "enterprise")]
use {
    infra::{client::grpc::make_grpc_search_client, cluster::get_cached_online_query_nodes},
    o2_enterprise::enterprise::common::config::get_config as get_o2_config,
    tracing::info_span,
};

use crate::{
    inspector::{SearchInspectorFieldsBuilder, search_inspector_fields},
    partition::{
        aggregate::{prepare_streaming_aggregate, run_agg_without_cache},
        cpu_cores::estimated_secs,
        generate_partitions,
        settings::calculate_partition_settings,
        sql_context::PartitionSqlContext,
        stream_files::collect_stream_files,
    },
};

pub mod cache;
pub mod cardinality;
pub mod cluster;
pub mod file_list;
pub mod file_list_dump;
pub mod grpc;
pub mod grpc_search;
pub mod grpc_server;
pub mod partition;
pub mod query_range;
pub mod raw_streams;
#[cfg(feature = "enterprise")]
pub mod search_jobs;
pub mod searcher;
pub mod streaming;
#[cfg(feature = "enterprise")]
pub mod super_cluster;
pub mod work_group;

use ::search::{
    bloom_pruner,
    datafusion::{self, physical_plan::streaming_aggs_exec},
    index, inspector, sql, tantivy, utils,
};
#[cfg(feature = "enterprise")]
pub use searcher::QueryPhase;
use searcher::Searcher;
pub use searcher::{LeaderInfo, QueryRegistration, QueryTracker};

/// Streams no customer can write that every org still reads while search is blocked.
pub const OPERATIONAL_STREAMS: [&str; 1] = [AI_CHAT_EVENTS_STREAM];

/// The result of search in cluster
/// data, scan_stats, wait_in_queue, is_partial, partial_err
type SearchResult = (Vec<RecordBatch>, search::ScanStats, usize, bool, String);

// search manager
pub static SEARCH_SERVER: Lazy<Searcher> = Lazy::new(Searcher::new);

/// Whether one `search` call writes its own Search usage row.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum UsageReport {
    /// Only for search types that no outer caller reports.
    ByType,
    Always,
    /// The caller writes the row, for example `cache::search` for its deltas.
    Never,
}

impl UsageReport {
    fn reports(self, search_type: Option<search::SearchEventType>) -> bool {
        match self {
            Self::Never => false,
            Self::Always => true,
            Self::ByType => search_type.is_some_and(|t| {
                !matches!(
                    t,
                    search::SearchEventType::UI
                        | search::SearchEventType::Dashboards
                        | search::SearchEventType::Values
                        | search::SearchEventType::Other
                        | search::SearchEventType::Alerts
                        | search::SearchEventType::DerivedStream
                        | search::SearchEventType::PublicDashboard
                )
            }),
        }
    }
}

/// How partition planning may use the aggregation cache.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum AggsCache {
    /// Only for callers that cannot run partitions through the streaming pipeline.
    Off,
    /// Streaming aggregation, without reusing cache files from earlier runs.
    Fresh,
    Reuse,
}

// Please note: `query_fn` which is the vrl needs to be base64::decoded
// when using this search
pub async fn search(
    trace_id: &str,
    org_id: &str,
    stream_type: StreamType,
    user_id: Option<String>,
    in_req: &search::Request,
) -> Result<search::Response, Error> {
    search_with_usage(
        trace_id,
        org_id,
        stream_type,
        user_id,
        in_req,
        UsageReport::ByType,
    )
    .await
}

#[tracing::instrument(name = "service:search:enter", skip_all)]
pub async fn search_with_usage(
    trace_id: &str,
    org_id: &str,
    stream_type: StreamType,
    user_id: Option<String>,
    in_req: &search::Request,
    usage: UsageReport,
) -> Result<search::Response, Error> {
    let start = std::time::Instant::now();
    let started_at = now_micros();

    #[allow(unused_mut)]
    let mut search_role = "leader".to_string();
    #[cfg(feature = "enterprise")]
    if get_o2_config().super_cluster.enabled {
        search_role = "super".to_string();
    }

    let trace_id = leader_trace_id(trace_id);

    log::info!(
        "{}",
        search_inspector_fields(
            format!("[trace_id {trace_id}] in leader task start"),
            SearchInspectorFieldsBuilder::new()
                .trace_id(trace_id.to_string())
                .node_name(LOCAL_NODE.name.clone())
                .component("service:search leader start".to_string())
                .search_role(search_role.to_string())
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
    let req_query = query.clone();
    let mut request = config::datafusion::request::Request::new(
        trace_id.clone(),
        org_id.to_string(),
        stream_type,
        in_req.timeout,
        user_id.clone(),
        Some((query.start_time, query.end_time)),
        in_req.search_type.map(|v| v.to_string()),
        in_req.query.histogram_interval,
        in_req.clear_cache,
    );
    if in_req.query.streaming_output && !in_req.query.track_total_hits {
        request.set_streaming_output(true, in_req.query.streaming_id.clone());
        request.streaming_slice_only = in_req.query.streaming_slice_only;
    }
    if let Some(v) = in_req.local_mode {
        request.set_local_mode(Some(v));
    }
    request.set_use_cache(in_req.use_cache);
    request.set_use_index(in_req.use_index);
    request.set_analyze_profile(in_req.query.analyze_profile);
    let raw_streams = match &in_req.raw_streams {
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
            cluster::http::search(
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

    let _work_group = registration.finish();

    match res {
        Ok(mut res) => {
            if in_req.query.streaming_output && meta.order_by.is_empty() {
                res = crate::streaming::order_search_results(res, None);
            }
            res.set_work_group(_work_group.clone());
            let time = start.elapsed().as_secs_f64();
            if usage.reports(in_req.search_type) {
                let stream_name = match resolve_stream_names(&req_query.sql) {
                    Ok(v) => v.join(","),
                    Err(e) => {
                        log::error!("ParseSQLError(report_usage: parse sql error: {e:?})");
                        "".to_string()
                    }
                };
                let req_stats = RequestStats {
                    records: res.hits.len() as i64,
                    response_time: time * 1000.0,
                    size: res.scan_size as f64,
                    scan_files: if res.scan_files > 0 {
                        Some(res.scan_files as i64)
                    } else {
                        None
                    },
                    request_body: Some(req_query.sql.clone()),
                    function: if req_query.query_fn.is_empty() {
                        None
                    } else {
                        Some(req_query.query_fn.clone())
                    },
                    user_email: user_id,
                    min_ts: Some(req_query.start_time),
                    max_ts: Some(req_query.end_time),
                    cached_ratio: Some(res.cached_ratio),
                    search_type: in_req.search_type,
                    search_event_context: in_req.search_event_context.clone(),
                    trace_id: Some(trace_id),
                    took_wait_in_queue: Some(res.took_detail.wait_in_queue),
                    work_group: _work_group,
                    result_cache_ratio: Some(res.result_cache_ratio),
                    peak_memory_usage: res.peak_memory_usage,
                    ..Default::default()
                };
                let num_fn = if req_query.query_fn.is_empty() { 0 } else { 1 };
                report_request_usage_stats(
                    req_stats,
                    org_id,
                    &stream_name,
                    stream_type,
                    UsageType::Search,
                    num_fn,
                    started_at,
                )
                .await;
            }
            Ok(res)
        }
        Err(e) => {
            if let Some(streaming_id) = in_req.query.streaming_id.as_ref() {
                streaming_aggs_exec::registry::remove_cache(streaming_id)
            }
            Err(e)
        }
    }
}

/// Returns Error if the first query is failed, otherwise returns the partial results.
/// In case one query fails, the remaining queries are not executed.
#[tracing::instrument(name = "service:search_multi:enter", skip(multi_req))]
pub async fn search_multi(
    trace_id: &str,
    org_id: &str,
    stream_type: StreamType,
    user_id: Option<String>,
    raw_streams: Option<search::RawStreams>,
    multi_req: &search::MultiStreamRequest,
) -> Result<search::Response, Error> {
    let start = std::time::Instant::now();
    let started_at = Utc::now().timestamp_micros();
    let trace_id = leader_trace_id(trace_id);

    let mut per_query_resp = multi_req.per_query_response;

    let mut query_fn = multi_req
        .query_fn
        .as_ref()
        .and_then(|v| base64::decode_url(v).ok());

    if let Some(vrl_function) = &query_fn {
        if RESULT_ARRAY.is_match(vrl_function) {
            // The query function expects results array as input
            // Hence, per_query_resp should be true
            per_query_resp = true;
        }
        if !vrl_function.trim().ends_with('.') {
            query_fn = Some(format!("{vrl_function} \n ."));
        }
    }

    let mut queries = multi_req.to_query_req();
    log::info!(
        "search_multi: trace_id: {}, queries.len(): {}",
        trace_id,
        queries.len()
    );
    let mut multi_res = search::Response::new(multi_req.from, multi_req.size);
    // Before making any rpc requests, first check the sql expressions can be decoded correctly
    for req in queries.iter_mut() {
        if let Err(e) = req.decode() {
            return Err(Error::Message(format!("decode sql error: {e:?}")));
        }
    }
    let queries_len = queries.len();
    let mut stream_names = vec![];
    let mut sqls = vec![];
    let mut index = 0;

    for mut req in queries {
        stream_names = match resolve_stream_names(&req.query.sql) {
            Ok(v) => v,
            Err(e) => {
                log::error!("ParseSQLError(search_multi: parse sql error: {e:?})");
                vec![]
            }
        };
        sqls.push(req.query.sql.clone());
        if !per_query_resp {
            req.query.query_fn = query_fn.clone();
        }

        for fn_name in get_all_transform_keys(org_id).await {
            if req.query.sql.contains(&format!("{fn_name}(")) {
                req.query.uses_zo_fn = true;
                break;
            }
        }

        req.raw_streams = raw_streams.clone();
        // Multi-period alerts reach here; no outer caller writes their Search usage.
        let res = search_with_usage(
            &trace_id,
            org_id,
            stream_type,
            user_id.clone(),
            &req,
            UsageReport::Always,
        )
        .await;

        match res {
            Ok(res) => {
                index += 1;
                multi_res.took += res.took;
                multi_res.took_detail.add(&res.took_detail);

                if res.total > multi_res.total {
                    multi_res.total = res.total;
                }
                multi_res.from = res.from;
                multi_res.size += res.size;
                multi_res.scan_files += res.scan_files;
                multi_res.scan_size += res.scan_size;
                multi_res.scan_records += res.scan_records;
                multi_res.columns.extend(res.columns);

                multi_res.trace_id = res.trace_id;
                multi_res.cached_ratio = res.cached_ratio;
                log::debug!(
                    "search_multi: res.hits.len() for query timerange to {} from {} : {}",
                    req.query.end_time,
                    req.query.start_time,
                    res.hits.len()
                );

                if per_query_resp {
                    multi_res.hits.push(serde_json::Value::Array(res.hits));
                } else {
                    multi_res.hits.extend(res.hits);
                }
                merge_function_errors(&mut multi_res.function_error, res.function_error);
            }
            Err(e) => {
                log::error!("search_multi: search error: {e:?}");
                if index == 0 {
                    // Error in the first query, return the error
                    return Err(e); // TODO: return partial results
                } else {
                    // Error in subsequent queries, add the error to the response and break
                    // No need to run the remaining queries
                    multi_res.function_error.push(e.to_string());
                    multi_res.is_partial = true;
                    break;
                }
            }
        }
    }

    let mut report_function_usage = false;
    multi_res.hits = if let Some(query_fn) = query_fn.as_ref()
        && !multi_res.hits.is_empty()
        && !multi_res.is_partial
    {
        // compile vrl function & apply the same before returning the response
        let input_fn = query_fn.trim().to_string();

        let apply_over_hits = RESULT_ARRAY.is_match(&input_fn);
        let mut runtime = init_vrl_runtime();
        let program = match transform::compile_vrl_function(&input_fn, org_id) {
            Ok(program) => {
                let registry = program
                    .config
                    .get_custom::<vector_enrichment::TableRegistry>()
                    .unwrap();
                registry.finish_load();
                Some(program)
            }
            Err(err) => {
                log::error!("[trace_id {trace_id}] search->vrl: compile err: {err:?}");
                multi_res.function_error.push(err.to_string());
                multi_res.is_partial = true;
                None
            }
        };
        match program {
            Some(program) => {
                report_function_usage = true;
                let mut vrl_errors = transform::VrlRunErrors::default();
                let out: Vec<serde_json::Value> = if apply_over_hits {
                    let row_count = if per_query_resp {
                        multi_res
                            .hits
                            .iter()
                            .map(|v| v.as_array().map_or(1, |a| a.len()))
                            .sum()
                    } else {
                        multi_res.hits.len()
                    };
                    let (ret_val, err) = transform::apply_vrl_fn_checked(
                        &mut runtime,
                        &config::meta::function::VRLResultResolver {
                            program: program.program.clone(),
                            fields: program.fields.clone(),
                        },
                        json::Value::Array(multi_res.hits),
                        org_id,
                        &stream_names,
                    );
                    vrl_errors.record_rows(row_count, err);
                    flatten_result_array(&ret_val, per_query_resp)?
                } else {
                    multi_res
                        .hits
                        .into_iter()
                        .filter_map(|hit| {
                            let rows = hit.as_array().map_or(1, |a| a.len());
                            let (ret_val, err) = transform::apply_vrl_row_checked(
                                &mut runtime,
                                &config::meta::function::VRLResultResolver {
                                    program: program.program.clone(),
                                    fields: program.fields.clone(),
                                },
                                hit,
                                org_id,
                                &stream_names,
                            );
                            vrl_errors.record_rows(rows, err);
                            flatten_vrl_result(ret_val)
                        })
                        .collect()
                };
                if let Some(msg) = vrl_errors.message() {
                    log::error!("[trace_id {trace_id}] Error applying vrl function: {msg}");
                    multi_res.function_error.push(msg);
                }
                out
            }
            None => multi_res.hits,
        }
    } else {
        multi_res.hits
    };
    log::debug!("multi_res len after applying vrl: {}", multi_res.hits.len());
    let column_timestamp = TIMESTAMP_COL_NAME.to_string();
    multi_res.cached_ratio /= queries_len;
    multi_res.hits.sort_by(|a, b| {
        if a.get(&column_timestamp).is_none() || b.get(&column_timestamp).is_none() {
            return std::cmp::Ordering::Equal;
        }
        let a_ts = a.get(&column_timestamp).unwrap().as_i64().unwrap();
        let b_ts = b.get(&column_timestamp).unwrap().as_i64().unwrap();
        b_ts.cmp(&a_ts)
    });
    let time = start.elapsed().as_secs_f64();

    if report_function_usage {
        let req_stats = RequestStats {
            // For functions, records = records * num_function, in this case num_function = 1
            records: multi_res.total as i64,
            response_time: time * 1000.0,
            size: multi_res.scan_size as f64,
            request_body: Some(json::to_string(&sqls).unwrap()),
            user_email: None,
            min_ts: None,
            max_ts: None,
            cached_ratio: None,
            trace_id: None,
            search_type: multi_req.search_type,
            search_event_context: multi_req.search_event_context.clone(),
            ..Default::default()
        };
        report_request_usage_stats(
            req_stats,
            org_id,
            &stream_names.join(","),
            stream_type,
            UsageType::Functions,
            0, // The request stats already contains function event
            started_at,
        )
        .await;
    }
    Ok(multi_res)
}

/// Partitions split by time alone; the aggregation cache is never used, so no `streaming_id`
/// comes back and each partition can run as a plain search.
pub async fn time_partitions(
    trace_id: &str,
    org_id: &str,
    user_id: Option<&str>,
    stream_type: StreamType,
    req: &search::SearchPartitionRequest,
    skip_max_query_range: bool,
) -> Result<search::SearchPartitionResponse, Error> {
    search_partition(
        trace_id,
        org_id,
        user_id,
        stream_type,
        req,
        skip_max_query_range,
        AggsCache::Off,
    )
    .await
}

/// Uncompressed bytes the query would scan, from the file list or stream stats.
pub async fn estimate_scan_size(
    trace_id: &str,
    org_id: &str,
    user_id: Option<&str>,
    stream_type: StreamType,
    req: &search::SearchPartitionRequest,
) -> Result<usize, Error> {
    let ctx = PartitionSqlContext::new(trace_id, req, org_id, stream_type).await?;
    let stream_files = collect_stream_files(trace_id, user_id, &ctx).await?;
    Ok(stream_files.original_size as usize)
}

#[allow(clippy::too_many_arguments)]
#[tracing::instrument(name = "service:search_partition", skip(req))]
pub(crate) async fn search_partition(
    trace_id: &str,
    org_id: &str,
    user_id: Option<&str>,
    stream_type: StreamType,
    req: &search::SearchPartitionRequest,
    skip_max_query_range: bool,
    aggs_cache: AggsCache,
) -> Result<search::SearchPartitionResponse, Error> {
    let cfg = get_config();

    let role_group = req.search_type.map(RoleGroup::from);

    let ctx = PartitionSqlContext::new(trace_id, req, org_id, stream_type).await?;

    let stream_files = collect_stream_files(trace_id, user_id, &ctx).await?;

    let mut resp = search::SearchPartitionResponse {
        trace_id: trace_id.to_string(),
        file_num: stream_files.files.len(),
        records: stream_files.records as usize,
        original_size: stream_files.original_size as usize,
        compressed_size: 0, // there is no compressed size in file list
        max_query_range: stream_files.max_query_range_in_hour,
        histogram_interval: ctx.sql.histogram_interval,
        partitions: vec![],
        order_by: ctx.sql_order_by,
        limit: ctx.sql.limit,
        streaming_output: false,
        streaming_aggs: false,
        streaming_id: None,
        is_histogram_eligible: ctx.is_histogram_eligible,
    };

    let total_secs = estimated_secs(trace_id, &ctx, role_group, resp.original_size).await?;

    let small_agg = ctx.agg_cache_fields.is_some()
        && run_agg_without_cache(
            req.start_time,
            req.end_time,
            total_secs,
            cfg.limit.aggs_min_num_partition_secs,
        );
    if ctx.use_single_partition || small_agg {
        log::info!(
            "[trace_id {trace_id}] search_partition: return single partition because (using single partition {}) or (small aggregation {small_agg}: total_secs ({total_secs}) <= aggs_min_num_partition_secs ({}) and range <= 2 days) is true",
            ctx.use_single_partition,
            cfg.limit.aggs_min_num_partition_secs
        );
        resp.partitions = vec![[req.start_time, req.end_time]];
        return Ok(resp);
    }

    let (streaming_aggs, streaming_id, cache_strategy) = if aggs_cache == AggsCache::Off {
        (false, None, None)
    } else {
        let raw_streams = match &req.raw_streams {
            Some(raw_streams) => raw_streams.clone(),
            None => crate::raw_streams::resolve(org_id, stream_type, &req.sql, user_id).await,
        };
        let reuse = aggs_cache == AggsCache::Reuse;
        prepare_streaming_aggregate(trace_id, req, &ctx, &raw_streams, reuse).await?
    };
    if let Some(id) = streaming_id.as_deref() {
        streaming_aggs_exec::registry::set_owner(id, user_id.map(str::to_string));
    }
    resp.streaming_output = streaming_aggs;
    resp.streaming_aggs = streaming_aggs;
    resp.streaming_id = streaming_id;

    // Without the cache only time-ordered rows and bucket-aligned histograms split by time.
    if !streaming_aggs && !ctx.time_splittable_output {
        log::info!(
            "[trace_id {trace_id}] search_partition: return single partition because the query does not split by time without the aggregation cache"
        );
        resp.partitions = vec![[req.start_time, req.end_time]];
        return Ok(resp);
    }

    if let Some(strategy) = cache_strategy {
        resp.partitions = strategy.to_time_partitions(ctx.sql_order_by);
        return Ok(resp);
    }

    let partition_settings = calculate_partition_settings(
        trace_id,
        total_secs,
        &ctx,
        skip_max_query_range,
        stream_files.max_query_range,
    );

    resp.partitions = generate_partitions(&ctx, &partition_settings);
    Ok(resp)
}

#[cfg(feature = "enterprise")]
pub async fn query_status() -> Result<search::QueryStatusResponse, Error> {
    // get nodes from cluster

    let mut nodes = match get_cached_online_query_nodes(None).await {
        Some(nodes) => nodes,
        None => {
            log::error!("query_status: no querier node online");
            return Err(server_internal_error("no querier node online"));
        }
    };
    // sort nodes by node_id this will improve hit cache ratio
    nodes.dedup_by(|a, b| a.grpc_addr == b.grpc_addr);
    let nodes = nodes;

    // make cluster request
    let trace_id = config::ider::generate_trace_id();
    let mut tasks = Vec::with_capacity(nodes.len());
    for node in nodes {
        let node_addr = node.grpc_addr.clone();
        let grpc_span = info_span!(
            "service:search:cluster:grpc_query_status",
            node_id = node.id,
            node_addr = node_addr.as_str(),
        );

        let trace_id = trace_id.clone();
        let task = tokio::task::spawn(
            async move {
                let mut request = tonic::Request::new(proto::cluster_rpc::QueryStatusRequest {});
                let node = Arc::new(node) as _;
                let mut client = make_grpc_search_client(&trace_id, &mut request, &node, 0).await?;
                let response = match client.query_status(request).await {
                    Ok(res) => res.into_inner(),
                    Err(err) => {
                        log::error!(
                            "[trace_id {trace_id}] search->grpc: node: {}, search err: {err:?}",
                            node.get_grpc_addr(),
                        );
                        let err = ErrorCodes::from_json(err.message())?;
                        return Err(Error::ErrorCode(err));
                    }
                };
                Ok(response)
            }
            .instrument(grpc_span),
        );
        tasks.push(task);
    }

    let mut results = Vec::with_capacity(tasks.len());
    for task in tasks {
        match task.await {
            Ok(res) => match res {
                Ok(res) => results.push(res),
                Err(err) => {
                    return Err(err);
                }
            },
            Err(e) => {
                return Err(Error::ErrorCode(ErrorCodes::ServerInternalError(
                    e.to_string(),
                )));
            }
        }
    }

    let mut status = vec![];
    for result in unique_queries(results.into_iter().flat_map(|v| v.status.into_iter())) {
        let query = result.query.as_ref().map(|query| search::QueryInfo {
            sql: query.sql.clone(),
            start_time: query.start_time,
            end_time: query.end_time,
        });
        let scan_stats = result
            .scan_stats
            .as_ref()
            .map(|scan_stats| search::ScanStats {
                files: scan_stats.files,
                records: scan_stats.records,
                original_size: scan_stats.original_size / 1024 / 1024, // change to MB
                compressed_size: scan_stats.compressed_size / 1024 / 1024, // change to MB
                querier_files: scan_stats.querier_files,
                querier_memory_cached_files: scan_stats.querier_memory_cached_files,
                querier_disk_cached_files: scan_stats.querier_disk_cached_files,
                idx_scan_size: scan_stats.idx_scan_size / 1024 / 1024, // change to MB
                idx_took: scan_stats.idx_took,
                file_list_took: scan_stats.file_list_took,
                aggs_cache_ratio: scan_stats.aggs_cache_ratio,
                peak_memory_usage: scan_stats.peak_memory_usage / 1024 / 1024, // change to MB
                wait_in_queue: scan_stats.wait_in_queue,
            });
        let query_status = if result.is_queue {
            "waiting"
        } else {
            "processing"
        };
        let work_group = result.work_group.clone().unwrap_or_default();
        let search_type: Option<search::SearchEventType> = result.search_type.map(|s_event_type| {
            s_event_type
                .parse::<search::SearchEventType>()
                .unwrap_or(search::SearchEventType::UI)
        });
        status.push(search::QueryStatus {
            trace_id: result.trace_id,
            created_at: result.created_at,
            started_at: result.started_at,
            status: query_status.to_string(),
            user_id: result.user_id,
            org_id: result.org_id,
            stream_type: result.stream_type,
            query,
            scan_stats,
            work_group,
            search_type,
            search_event_context: result.search_event_context.map(Into::into),
        });
    }

    Ok(search::QueryStatusResponse { status })
}

/// Aborts this node's `trace_id` search and its `{trace_id}-` children in `org_id`; OSS no-op.
pub async fn abort_trace_family(org_id: &str, trace_id: &str) {
    #[cfg(feature = "enterprise")]
    SEARCH_SERVER.cancel(org_id, trace_id);
    #[cfg(not(feature = "enterprise"))]
    let _ = (org_id, trace_id);
}

/// Cancels `trace_id` in `org_id` on every querier.
#[cfg(feature = "enterprise")]
pub async fn cancel_query(
    org_id: &str,
    trace_id: &str,
) -> Result<search::CancelQueryResponse, Error> {
    // get nodes from cluster
    let mut nodes = match get_cached_online_query_nodes(None).await {
        Some(nodes) => nodes,
        None => {
            log::error!("cancel_query: no querier node online");
            return Err(server_internal_error("no querier node online"));
        }
    };
    // sort nodes by node_id this will improve hit cache ratio
    nodes.dedup_by(|a, b| a.grpc_addr == b.grpc_addr);
    let nodes = nodes;

    // make cluster request
    let mut tasks = Vec::new();
    for node in nodes.iter().cloned() {
        let node_addr = node.grpc_addr.clone();
        let grpc_span = info_span!(
            "service:search:cluster:grpc_cancel_query",
            node_id = node.id,
            node_addr = node_addr.as_str(),
        );

        let trace_id = trace_id.to_string();
        let org_id = org_id.to_string();
        let task = tokio::task::spawn(
            async move {
                let mut request = tonic::Request::new(proto::cluster_rpc::CancelQueryRequest {
                    trace_id: trace_id.clone(),
                    org_id,
                });
                let node = Arc::new(node) as _;
                let mut client = make_grpc_search_client(&trace_id, &mut request, &node, 0).await?;
                let response: proto::cluster_rpc::CancelQueryResponse = match client
                    .cancel_query(request)
                    .await
                {
                    Ok(res) => res.into_inner(),
                    Err(err) => {
                        log::error!(
                            "[trace_id {trace_id}] grpc_cancel_query: node: {}, search err: {err:?}",
                            node.get_grpc_addr(),
                        );
                        let err = ErrorCodes::from_json(err.message())?;
                        return Err(Error::ErrorCode(err));
                    }
                };
                Ok(response)
            }
            .instrument(grpc_span),
        );
        tasks.push(task);
    }

    let mut outcomes = Vec::with_capacity(tasks.len());
    for task in tasks {
        outcomes.push(match task.await {
            Ok(res) => res.map(|res| res.is_success),
            Err(e) => Err(Error::ErrorCode(ErrorCodes::ServerInternalError(
                e.to_string(),
            ))),
        });
    }

    Ok(search::CancelQueryResponse {
        trace_id: trace_id.to_string(),
        is_success: merge_cancel_outcomes(outcomes)?,
    })
}

/// match a source is a valid file or not
#[allow(clippy::too_many_arguments)]
pub async fn match_file(
    org_id: &str,
    stream_type: StreamType,
    stream_name: &str,
    time_range: Option<(i64, i64)>,
    source: &FileKey,
    partition_keys: &[StreamPartition],
    equal_items: &[(String, String)],
) -> bool {
    // fast path
    if partition_keys.is_empty()
        || !source.key.contains('=')
        || stream_type == StreamType::EnrichmentTables
    {
        return true;
    }

    // slow path
    let mut filters = generate_filter_from_equal_items(equal_items);
    let partition_keys: HashMap<&String, &StreamPartition> =
        partition_keys.iter().map(|v| (&v.field, v)).collect();
    for (key, value) in filters.iter_mut() {
        if let Some(partition_key) = partition_keys.get(key) {
            for val in value.iter_mut() {
                *val = partition_key.get_partition_value(val);
            }
        }
    }
    match_source(
        Arc::new(StreamParams::new(org_id, stream_name, stream_type)),
        time_range,
        &filters,
        source,
    )
    .await
}

/// before [("a", "3"), ("b", "5"), ("a", "4"), ("b", "6")]
/// after [("a", ["3", "4"]), ("b", ["5", "6"])]
pub fn generate_filter_from_equal_items(
    equal_items: &[(String, String)],
) -> Vec<(String, Vec<String>)> {
    let mut filters: HashMap<String, Vec<String>> = HashMap::new();
    for (field, value) in equal_items {
        filters
            .entry(field.to_string())
            .or_default()
            .push(value.to_string());
    }
    filters.into_iter().collect()
}

/// match a source is a valid file or not
pub async fn match_source(
    stream: Arc<StreamParams>,
    time_range: Option<(i64, i64)>,
    filters: &[(String, Vec<String>)],
    source: &FileKey,
) -> bool {
    // match org_id & table
    if !source.key.starts_with(
        format!(
            "files/{}/{}/{}/",
            stream.org_id, stream.stream_type, stream.stream_name
        )
        .as_str(),
    ) {
        return false;
    }

    // check partition key
    if !filter_source_by_partition_key(&source.key, filters) {
        return false;
    }

    // check time range
    if source.meta.min_ts == 0 || source.meta.max_ts == 0 {
        return true;
    }
    log::trace!(
        "time range: {:?}, file time: {}-{}, {}",
        time_range,
        source.meta.min_ts,
        source.meta.max_ts,
        source.key
    );

    // match partition clause
    if let Some((time_min, time_max)) = time_range {
        if time_min > 0 && time_min > source.meta.max_ts {
            return false;
        }
        if time_max > 0 && time_max < source.meta.min_ts {
            return false;
        }
    }
    true
}

/// Child warnings (e.g. a failing query function) must reach the caller even when the child
/// is not partial.
pub fn merge_function_errors(acc: &mut Vec<String>, child: Vec<String>) {
    for err in child {
        if !acc.contains(&err) {
            acc.push(err);
        }
    }
}

pub fn server_internal_error(error: impl ToString) -> Error {
    Error::ErrorCode(ErrorCodes::ServerInternalError(error.to_string()))
}

#[tracing::instrument(name = "service:search_partition_multi", skip(req))]
pub async fn search_partition_multi(
    trace_id: &str,
    org_id: &str,
    user_id: &str,
    stream_type: StreamType,
    req: &search::MultiSearchPartitionRequest,
) -> Result<search::SearchPartitionResponse, Error> {
    let mut res = search::SearchPartitionResponse::default();
    let mut total_rec = 0;
    let mut is_histogram_eligible = true;
    for query in &req.sql {
        match search_partition(
            trace_id,
            org_id,
            Some(user_id),
            stream_type,
            &search::SearchPartitionRequest {
                start_time: req.start_time,
                end_time: req.end_time,
                sql: query.to_string(),
                encoding: req.encoding,
                regions: req.regions.clone(),
                clusters: req.clusters.clone(),
                query_fn: req.query_fn.clone(),
                streaming_output: req.streaming_output,
                histogram_interval: req.histogram_interval,
                search_type: None,
                timezone: None,
                raw_streams: None,
            },
            false,
            AggsCache::Off,
        )
        .await
        {
            Ok(resp) => {
                if resp.partitions.len() > res.partitions.len() {
                    total_rec += resp.records;
                    if !resp.is_histogram_eligible {
                        is_histogram_eligible = false;
                    }
                    res = resp;
                }
            }
            Err(err) => {
                log::error!("search_partition_multi error: {err:?}");
            }
        };
    }
    res.records = total_rec;
    res.is_histogram_eligible = is_histogram_eligible;
    Ok(res)
}

// generate parquet file search schema
pub fn generate_search_schema_diff(
    schema: &Schema,
    latest_schema_map: &HashMap<&String, &Arc<Field>>,
) -> HashMap<String, DataType> {
    // calculate the diff between latest schema and group schema
    let mut diff_fields = HashMap::new();

    for field in schema.fields().iter() {
        if let Some(latest_field) = latest_schema_map.get(field.name())
            && field.data_type() != latest_field.data_type()
        {
            diff_fields.insert(field.name().clone(), latest_field.data_type().clone());
        }
    }

    diff_fields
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

#[inline]
pub fn check_search_allowed(
    _org_id: &str,
    _stream: Option<(&str, StreamType)>,
) -> Result<(), Error> {
    #[cfg(feature = "enterprise")]
    {
        if is_license_exempt_stream(_org_id, _stream) {
            return Ok(());
        }
        // this is installation level limit for all orgs combined
        if !o2_enterprise::enterprise::license::search_allowed() {
            Err(Error::Message(search_blocked_message(
                o2_enterprise::enterprise::license::current_license_id().as_deref(),
            )))
        } else {
            Ok(())
        }
    }

    #[cfg(not(feature = "enterprise"))]
    Ok(())
}

/// The gate for a handler whose request may read streams it does not name.
#[inline]
pub fn check_org_search_allowed(org_id: &str) -> Result<(), Error> {
    // the meta org passes as it does on the gated routes, where operators diagnose the gate
    #[cfg(feature = "enterprise")]
    if org_id == META_ORG_ID {
        return Ok(());
    }
    check_search_allowed(org_id, None)
}

pub fn is_operational_stream(stream: &str) -> bool {
    OPERATIONAL_STREAMS.contains(&stream)
}

/// The first row of each query; two orgs may run the same trace id, so a query is its org and id.
#[cfg(any(feature = "enterprise", test))]
fn unique_queries(
    rows: impl Iterator<Item = proto::cluster_rpc::QueryStatus>,
) -> Vec<proto::cluster_rpc::QueryStatus> {
    let mut seen = std::collections::HashSet::new();
    rows.filter(|row| seen.insert((row.org_id.clone(), row.trace_id.clone())))
        .collect()
}

/// A cancel succeeded when any node removed a match; a node error is reported only when none did.
#[cfg(any(feature = "enterprise", test))]
fn merge_cancel_outcomes(outcomes: Vec<Result<bool, Error>>) -> Result<bool, Error> {
    let mut first_err = None;
    for outcome in outcomes {
        match outcome {
            Ok(true) => return Ok(true),
            Ok(false) => {}
            Err(e) => {
                first_err.get_or_insert(e);
            }
        }
    }
    first_err.map_or(Ok(false), Err)
}

/// The meta org's usage and audit logs, and every org's own operational logs, stay searchable.
#[cfg(any(feature = "enterprise", test))]
#[inline]
fn is_license_exempt_stream(org_id: &str, stream: Option<(&str, StreamType)>) -> bool {
    // a customer can ingest traces or metrics under any name, so only the logs stream is exempt
    let Some((name, StreamType::Logs)) = stream else {
        return false;
    };
    (org_id == META_ORG_ID && (name == USAGE_STREAM || name == AUDIT_STREAM))
        || is_operational_stream(name)
}

#[cfg(any(feature = "enterprise", test))]
fn search_blocked_message(license_id: Option<&str>) -> String {
    match license_id.filter(|id| !id.is_empty()) {
        Some(id) => format!(
            "Search is temporarily disabled due to exceeding allotted ingestion limit. License ID: {id}. Please contact your administrator."
        ),
        None => "Search is temporarily disabled due to exceeding allotted ingestion limit. Please contact your administrator.".to_string(),
    }
}

fn flatten_vrl_result(value: json::Value) -> Option<json::Value> {
    (!value.is_null()).then(|| config::utils::flatten::flatten(value).unwrap())
}

/// Flattens a `#ResultArray#` function's output, one array per query when `per_query_resp`. [pure]
fn flatten_result_array(
    ret_val: &json::Value,
    per_query_resp: bool,
) -> Result<Vec<json::Value>, Error> {
    let expected_array = || Error::Message("Expected array".to_string());
    let mut out = Vec::new();
    for v in ret_val.as_array().ok_or_else(expected_array)? {
        if per_query_resp {
            let flattened_array = v
                .as_array()
                .ok_or_else(expected_array)?
                .iter()
                .map(|item| config::utils::flatten::flatten(item.clone()).unwrap())
                .collect::<Vec<_>>();
            out.push(json::Value::Array(flattened_array));
        } else if let Some(flattened) = flatten_vrl_result(v.clone()) {
            out.push(flattened);
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    #[test]
    fn test_merge_function_errors_keeps_non_partial_child_error_once() {
        let msg = "Query function failed on 1 of 2 rows: boom".to_string();
        let mut acc = vec![];
        merge_function_errors(&mut acc, vec![msg.clone()]);
        merge_function_errors(&mut acc, vec![msg.clone(), "other".to_string()]);
        merge_function_errors(&mut acc, vec![]);
        assert_eq!(acc, vec![msg, "other".to_string()]);
    }

    use std::sync::Arc;

    use arrow_schema::{DataType, Field, Schema};
    use hashbrown::HashMap;

    use super::*;

    #[test]
    fn test_usage_report_by_type_skips_types_an_outer_caller_reports() {
        use config::meta::search::SearchEventType as T;
        assert!(UsageReport::ByType.reports(Some(T::SearchJob)));
        assert!(UsageReport::ByType.reports(Some(T::RUM)));
        assert!(!UsageReport::ByType.reports(Some(T::UI)));
        assert!(!UsageReport::ByType.reports(Some(T::Alerts)));
        assert!(!UsageReport::ByType.reports(None));
        assert!(!UsageReport::Never.reports(Some(T::SearchJob)));
        assert!(UsageReport::Always.reports(Some(T::Alerts)));
        assert!(UsageReport::Always.reports(None));
    }

    #[test]
    fn test_result_array_output_that_is_not_an_array_is_an_error() {
        let rows = json::json!([{"a": {"b": 1}}, null]);
        assert_eq!(
            flatten_result_array(&rows, false).unwrap(),
            vec![json::json!({"a_b": 1})]
        );
        assert_eq!(
            flatten_result_array(&json::json!([[{"a": {"b": 1}}]]), true).unwrap(),
            vec![json::json!([{"a_b": 1}])]
        );
        for (ret_val, per_query_resp) in [
            (json::json!({"a": 1}), false),
            (json::json!({"a": 1}), true),
            (json::json!([{"a": 1}]), true),
        ] {
            let err = flatten_result_array(&ret_val, per_query_resp).unwrap_err();
            assert!(err.to_string().contains("Expected array"), "{err}");
        }
    }

    #[test]
    fn test_flatten_vrl_result_filters_null_and_preserves_nested_records() {
        assert_eq!(flatten_vrl_result(json::Value::Null), None);
        assert_eq!(
            flatten_vrl_result(json::json!({"nested": {"value": 42}})),
            Some(json::json!({"nested_value": 42}))
        );
        let values = vec![
            json::Value::Null,
            json::json!({"nested": {"value": 42}}),
            json::Value::Null,
        ];
        assert_eq!(
            values
                .into_iter()
                .filter_map(flatten_vrl_result)
                .collect::<Vec<_>>(),
            vec![json::json!({"nested_value": 42})]
        );
    }

    #[test]
    fn test_generate_filter_from_equal_items_empty() {
        let result = generate_filter_from_equal_items(&[]);
        assert!(result.is_empty());
    }

    #[test]
    fn test_generate_filter_from_equal_items_single_pair() {
        let items = vec![("field1".to_string(), "val1".to_string())];
        let result = generate_filter_from_equal_items(&items);
        assert_eq!(result.len(), 1);
        let (field, values) = &result[0];
        assert_eq!(field, "field1");
        assert_eq!(values, &["val1"]);
    }

    #[test]
    fn test_generate_filter_from_equal_items_groups_by_field() {
        let items = vec![
            ("a".to_string(), "3".to_string()),
            ("b".to_string(), "5".to_string()),
            ("a".to_string(), "4".to_string()),
            ("b".to_string(), "6".to_string()),
        ];
        let mut result = generate_filter_from_equal_items(&items);
        result.sort_by(|x, y| x.0.cmp(&y.0));
        assert_eq!(result.len(), 2);
        let (_, a_vals) = result.iter().find(|(f, _)| f == "a").unwrap();
        let mut a_vals = a_vals.clone();
        a_vals.sort();
        assert_eq!(a_vals, vec!["3", "4"]);
        let (_, b_vals) = result.iter().find(|(f, _)| f == "b").unwrap();
        let mut b_vals = b_vals.clone();
        b_vals.sort();
        assert_eq!(b_vals, vec!["5", "6"]);
    }

    #[test]
    fn test_generate_filter_from_equal_items_single_field_multiple_values() {
        let items = vec![
            ("status".to_string(), "200".to_string()),
            ("status".to_string(), "404".to_string()),
            ("status".to_string(), "500".to_string()),
        ];
        let result = generate_filter_from_equal_items(&items);
        assert_eq!(result.len(), 1);
        let (_, values) = &result[0];
        let mut v = values.clone();
        v.sort();
        assert_eq!(v, vec!["200", "404", "500"]);
    }

    #[test]
    fn test_generate_search_schema_diff_no_diff() {
        let field = Arc::new(Field::new("col1", DataType::Utf8, false));
        let schema = Schema::new(vec![field.clone()]);
        let map: HashMap<&String, &Arc<Field>> = [(field.name(), &field)].into_iter().collect();
        let diff = generate_search_schema_diff(&schema, &map);
        assert!(diff.is_empty());
    }

    #[test]
    fn test_generate_search_schema_diff_detects_type_change() {
        let old_field = Arc::new(Field::new("col1", DataType::Utf8, false));
        let new_field = Arc::new(Field::new("col1", DataType::Int64, false));
        let schema = Schema::new(vec![old_field.clone()]);
        let map: HashMap<&String, &Arc<Field>> =
            [(new_field.name(), &new_field)].into_iter().collect();
        let diff = generate_search_schema_diff(&schema, &map);
        assert_eq!(diff.len(), 1);
        assert_eq!(diff.get("col1").unwrap(), &DataType::Int64);
    }

    #[test]
    fn test_generate_search_schema_diff_missing_in_latest() {
        let field = Arc::new(Field::new("col1", DataType::Utf8, false));
        let schema = Schema::new(vec![field]);
        let map: HashMap<&String, &Arc<Field>> = HashMap::new();
        let diff = generate_search_schema_diff(&schema, &map);
        assert!(diff.is_empty());
    }

    #[test]
    fn test_server_internal_error_contains_message() {
        let err = server_internal_error("disk full");
        assert!(err.to_string().contains("disk full"));
    }

    #[cfg(not(feature = "enterprise"))]
    #[test]
    fn test_check_search_allowed_non_enterprise_always_ok() {
        assert!(check_search_allowed("myorg", None).is_ok());
        assert!(check_search_allowed("myorg", Some(("logs", StreamType::Logs))).is_ok());
    }

    #[test]
    fn test_search_blocked_message_names_the_license() {
        assert_eq!(
            search_blocked_message(Some("2HbQ7f3aZk")),
            "Search is temporarily disabled due to exceeding allotted ingestion limit. License ID: 2HbQ7f3aZk. Please contact your administrator."
        );
    }

    #[test]
    fn test_search_blocked_message_without_a_license_keeps_the_old_text() {
        let old = "Search is temporarily disabled due to exceeding allotted ingestion limit. Please contact your administrator.";
        assert_eq!(search_blocked_message(None), old);
        assert_eq!(search_blocked_message(Some("")), old);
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

    #[test]
    fn test_status_keeps_one_row_per_org_and_trace_id() {
        let row = |org: Option<&str>, trace_id: &str, user: &str| proto::cluster_rpc::QueryStatus {
            trace_id: trace_id.to_string(),
            org_id: org.map(str::to_string),
            user_id: Some(user.to_string()),
            ..Default::default()
        };
        let rows = vec![
            row(Some("a"), "t", "first"),
            row(Some("b"), "t", "first"),
            row(Some("a"), "t", "second"),
            row(None, "t", "first"),
            row(Some("a"), "u", "first"),
        ];
        let listed = unique_queries(rows.into_iter())
            .into_iter()
            .map(|row| (row.org_id, row.trace_id, row.user_id.unwrap()))
            .collect::<Vec<_>>();
        let expect = |org: Option<&str>, trace_id: &str| {
            (
                org.map(str::to_string),
                trace_id.to_string(),
                "first".to_string(),
            )
        };
        assert_eq!(
            listed,
            vec![
                expect(Some("a"), "t"),
                expect(Some("b"), "t"),
                expect(None, "t"),
                expect(Some("a"), "u"),
            ]
        );
    }

    #[test]
    fn test_cancel_succeeds_when_any_node_cancelled() {
        let err = || Err(Error::Message("node unreachable".to_string()));
        assert!(merge_cancel_outcomes(vec![Ok(false), Ok(true), Ok(false)]).unwrap());
        assert!(merge_cancel_outcomes(vec![Ok(true)]).unwrap());
        assert!(merge_cancel_outcomes(vec![err(), Ok(true)]).unwrap());
        assert!(merge_cancel_outcomes(vec![Ok(true), err()]).unwrap());
        assert!(!merge_cancel_outcomes(vec![Ok(false), Ok(false)]).unwrap());
        assert!(!merge_cancel_outcomes(vec![]).unwrap());
        assert!(merge_cancel_outcomes(vec![Ok(false), err()]).is_err());
        assert!(merge_cancel_outcomes(vec![err(), err()]).is_err());
    }

    #[test]
    fn usage_and_audit_stay_meta_only() {
        assert!(is_license_exempt_stream(
            META_ORG_ID,
            Some((USAGE_STREAM, StreamType::Logs))
        ));
        assert!(is_license_exempt_stream(
            META_ORG_ID,
            Some((AUDIT_STREAM, StreamType::Logs))
        ));
        assert!(!is_license_exempt_stream(
            "customer_org",
            Some((AUDIT_STREAM, StreamType::Logs))
        ));
        assert!(!is_license_exempt_stream(
            "customer_org",
            Some((USAGE_STREAM, StreamType::Logs))
        ));
        assert!(!is_license_exempt_stream(
            META_ORG_ID,
            Some(("logs", StreamType::Logs))
        ));
        assert!(!is_license_exempt_stream(META_ORG_ID, None));
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_abort_trace_family_reaches_every_child_and_delta() {
        let org = "abort_family_org";
        let family = ider::generate_trace_id();
        let other = ider::generate_trace_id();
        let leader = |trace_id: &str| {
            SEARCH_SERVER.register_leader(
                org,
                trace_id,
                LeaderInfo {
                    user_id: None,
                    stream_type: "logs",
                    sql: "select 1",
                    start_time: 0,
                    end_time: 0,
                    search_type: Some("public_dashboard".to_string()),
                    search_event_context: None,
                },
            )
        };
        let child = leader(&format!("{family}-0"));
        let sibling = leader(&format!("{family}-1"));
        let delta = leader(&format!("{family}-0-1"));
        let unrelated = leader(&other);
        let receiver = |r: &QueryRegistration, phase| r.tracker().abort_receiver(phase).unwrap();
        let aborts = [
            receiver(&child, QueryPhase::Queued),
            receiver(&sibling, QueryPhase::Running),
            receiver(&delta, QueryPhase::Queued),
        ];
        let mut unrelated_abort = receiver(&unrelated, QueryPhase::Queued);

        abort_trace_family(org, &family).await;

        for abort in aborts {
            tokio::time::timeout(std::time::Duration::from_secs(1), abort)
                .await
                .expect("every family search is aborted")
                .unwrap();
        }
        assert!(unrelated_abort.try_recv().is_err());
        assert!(
            child.tracker().abort_receiver(QueryPhase::Queued).is_err(),
            "a cancelled child cannot start afterwards"
        );
        assert!(
            unrelated
                .tracker()
                .abort_receiver(QueryPhase::Queued)
                .is_ok()
        );
    }

    #[test]
    fn operational_streams_are_exempt_in_every_org() {
        for org in ["acme", META_ORG_ID] {
            for stream in OPERATIONAL_STREAMS {
                assert!(is_operational_stream(stream), "{stream}");
                assert!(
                    is_license_exempt_stream(org, Some((stream, StreamType::Logs))),
                    "{org} {stream}"
                );
            }
        }
        assert!(!is_license_exempt_stream("acme", None));
        for stream in [
            "logs",
            "synthetics_step_results",
            "errors",
            "_anomalies",
            "_llm_scores",
            "_agent_signals",
        ] {
            assert!(!is_operational_stream(stream), "{stream}");
            assert!(
                !is_license_exempt_stream("acme", Some((stream, StreamType::Logs))),
                "{stream}"
            );
        }
    }

    #[test]
    fn only_logs_streams_are_exempt() {
        for stream_type in [
            StreamType::Traces,
            StreamType::Metrics,
            StreamType::Metadata,
        ] {
            for stream in OPERATIONAL_STREAMS {
                assert!(
                    !is_license_exempt_stream("acme", Some((stream, stream_type))),
                    "{stream} {stream_type}"
                );
            }
            for stream in [USAGE_STREAM, AUDIT_STREAM] {
                assert!(
                    !is_license_exempt_stream(META_ORG_ID, Some((stream, stream_type))),
                    "{stream} {stream_type}"
                );
            }
        }
    }

    #[test]
    fn user_writable_history_streams_are_not_exempt() {
        use config::meta::self_reporting::usage::TRIGGERS_STREAM;

        for stream in [TRIGGERS_STREAM, "synthetics_results"] {
            assert!(!is_operational_stream(stream), "{stream}");
            for org in ["acme", META_ORG_ID] {
                assert!(
                    !is_license_exempt_stream(org, Some((stream, StreamType::Logs))),
                    "{org} {stream}"
                );
            }
        }
    }

    #[test]
    fn every_exempt_operational_stream_is_refused_by_otlp_ingest() {
        for stream in OPERATIONAL_STREAMS {
            assert!(
                config::meta::self_reporting::ai_chat::is_protected_ai_chat_stream(stream),
                "{stream}"
            );
        }
    }

    #[test]
    fn otlp_writable_calibration_digests_stay_gated() {
        let digests = "_o2_alert_calibration_digests";
        assert!(!config::meta::self_reporting::ai_chat::is_protected_ai_chat_stream(digests));
        assert!(!is_operational_stream(digests));
        for org in ["acme", META_ORG_ID] {
            assert!(
                !is_license_exempt_stream(org, Some((digests, StreamType::Logs))),
                "{org}"
            );
        }
    }

    #[test]
    fn operational_allowlist_is_exactly_the_design_list() {
        assert_eq!(OPERATIONAL_STREAMS, ["_o2_ai_chat_events"]);
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn check_search_allowed_passes_operational_streams_with_the_gate_closed() {
        use config::meta::self_reporting::usage::TRIGGERS_STREAM;
        use o2_enterprise::enterprise::license::close_search_gate_for_tests;

        let _gate = close_search_gate_for_tests().await;
        for stream in OPERATIONAL_STREAMS {
            assert!(
                check_search_allowed("acme", Some((stream, StreamType::Logs))).is_ok(),
                "{stream}"
            );
        }
        let refused = check_search_allowed("acme", Some(("logs", StreamType::Logs)))
            .unwrap_err()
            .to_string();
        assert!(
            refused.starts_with("Error# Search is temporarily disabled"),
            "{refused}"
        );
        assert!(check_search_allowed("acme", None).is_err());
        assert!(check_search_allowed("acme", Some((TRIGGERS_STREAM, StreamType::Logs))).is_err());
        assert!(
            check_search_allowed("acme", Some((AI_CHAT_EVENTS_STREAM, StreamType::Traces)))
                .is_err()
        );
        assert!(
            check_search_allowed("acme", Some(("synthetics_results", StreamType::Logs))).is_err()
        );
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn the_org_wide_gate_passes_only_the_meta_org_while_search_is_blocked() {
        use o2_enterprise::enterprise::license::close_search_gate_for_tests;

        let _gate = close_search_gate_for_tests().await;
        assert!(check_org_search_allowed(META_ORG_ID).is_ok());
        let refused = check_org_search_allowed("acme").unwrap_err().to_string();
        assert!(
            refused.starts_with("Error# Search is temporarily disabled"),
            "{refused}"
        );
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn the_org_wide_gate_passes_every_org_while_search_is_open() {
        let _held = o2_enterprise::enterprise::license::TEST_STATICS_LOCK
            .lock()
            .await;
        assert!(check_org_search_allowed("acme").is_ok());
        assert!(check_org_search_allowed(META_ORG_ID).is_ok());
    }
}
