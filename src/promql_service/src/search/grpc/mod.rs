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

use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use ::search::datafusion::physical_optimizer::sdr_redact::{join_digest_parts, stream_digest_part};
use async_trait::async_trait;
use config::{
    memory::{MemoryConsumer, memory_budget},
    meta::{
        promql::value,
        search::{ScanStats, SearchEventType},
        stream::{FileKey, PartitionTimeLevel, StreamType},
    },
    utils::time::{now_micros, second_micros},
};
use datafusion::{arrow::datatypes::Schema, error::DataFusionError, prelude::SessionContext};
use hashbrown::HashSet;
use infra::errors::Result;
use promql::{
    DEFAULT_LOOKBACK, ScanContext, TableProvider,
    ast::{
        name_visitor,
        selector_window::{SelectorWindow, selector_window},
        visitor::walk_expr,
    },
    exec::PromqlContext,
    micros,
    utils::absent_label_rejects_all,
};
use promql_parser::{label::Matchers, parser};
use proto::cluster_rpc;
use rayon::slice::ParallelSliceMut;
use search_service::QueryTracker;
use tokio::sync::mpsc;

mod storage;
mod wal;
pub(crate) mod wal_probe;

/// What a range query's groups are planned from.
struct GroupPlan {
    /// The heaviest stream's files, oldest `max_ts` first.
    files: Vec<FileKey>,
    /// What the query reads beyond its evaluation range.
    window: SelectorWindow,
    /// The streams the query's selectors read.
    streams: std::collections::HashSet<String>,
}

struct StorageProvider {
    trace_id: String,
    #[cfg_attr(not(feature = "enterprise"), allow(dead_code))]
    query_tracker: QueryTracker,
    need_wal: bool,
    scan_digests: ScanDigests,
}

#[async_trait]
impl TableProvider for StorageProvider {
    async fn create_context(
        &self,
        org_id: &str,
        stream_name: &str,
        time_range: (i64, i64),
        matchers: Matchers,
        label_selector: HashSet<String>,
        filters: &mut [(String, Vec<String>)],
        streaming: bool,
    ) -> datafusion::error::Result<Vec<ScanContext>> {
        if matches_nothing(org_id, stream_name, &matchers).await? {
            storage::record_unscanned(org_id, stream_name, &self.scan_digests).await;
            return Ok(vec![]);
        }
        // WAL before storage: a sample moved in between is then read twice, never missed.
        let (wal_ctx, wal_warnings) = if self.need_wal {
            let trace_id = self.trace_id.to_owned() + "-wal-" + stream_name;
            wal::create_context(
                &trace_id,
                org_id,
                stream_name,
                time_range,
                matchers.clone(),
                label_selector.clone(),
                &self.scan_digests,
            )
            .await?
        } else {
            (None, Vec::new())
        };
        let trace_id = self.trace_id.to_owned() + "-storage-" + stream_name;
        let storage_ctx = storage::create_context(
            &trace_id,
            org_id,
            stream_name,
            time_range,
            matchers,
            filters,
            storage::SourcePreference {
                // WAL rows are merged by materializing, which a streaming-only source cannot feed
                streaming: streaming && wal_ctx.is_none(),
                output_labels: &label_selector,
            },
            &self.scan_digests,
        )
        .await?;
        Ok(scan_contexts(storage_ctx, wal_ctx, wal_warnings))
    }

    #[cfg(feature = "enterprise")]
    async fn register_cancellation(
        &self,
        trace_id: &str,
    ) -> datafusion::error::Result<Option<tokio::sync::oneshot::Receiver<()>>> {
        let Ok(abort_receiver) = self
            .query_tracker
            .abort_receiver(search_service::QueryPhase::Running)
        else {
            log::info!("[trace_id {trace_id}] [PromQL] grpc search canceled before execution plan");
            return Err(infra::errors::ErrorCodes::SearchCancelQuery(format!(
                "[trace_id {trace_id}] [PromQL] grpc search canceled before execution plan"
            ))
            .into());
        };
        Ok(Some(abort_receiver))
    }
}

/// Every redaction state each stream's scans ran under during one request, so the leader
/// caches a result only when it names the state the scans applied.
#[derive(Clone, Default)]
pub struct ScanDigests(Arc<Mutex<BTreeMap<String, BTreeSet<ScanState>>>>);

impl ScanDigests {
    /// `None` for a scan that redacted nothing.
    pub fn record(&self, stream_name: &str, digest: Option<&str>) {
        let state = match digest {
            Some(digest) => ScanState::Protected(digest.to_string()),
            None => ScanState::Unprotected,
        };
        self.insert(stream_name, state);
    }

    /// For rows redacted under a state this node cannot name, such as an ingester's.
    pub fn record_unknown(&self, stream_name: &str) {
        self.insert(stream_name, ScanState::Unknown);
    }

    fn insert(&self, stream_name: &str, state: ScanState) {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entry(stream_name.to_string())
            .or_default()
            .insert(state);
    }

    /// Folded as the leader folds its key digest, `""` when nothing was redacted. A stream seen
    /// under two states gets a part no cache key names.
    pub fn digest(&self) -> String {
        let states = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let parts: Vec<String> = states
            .iter()
            .filter_map(|(stream, seen)| {
                let mut seen = seen.iter();
                let digest = match (seen.next(), seen.next()) {
                    (Some(ScanState::Unprotected), None) => return None,
                    (Some(ScanState::Protected(digest)), None) => Some(digest.as_str()),
                    _ => None,
                };
                Some(stream_digest_part(StreamType::Metrics, stream, digest))
            })
            .collect();
        join_digest_parts(&parts).unwrap_or_default()
    }
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum ScanState {
    Unprotected,
    Protected(String),
    Unknown,
}

#[tracing::instrument(name = "promql:search:grpc:search", skip_all, fields(org_id = req.org_id))]
pub async fn search(
    req: &cluster_rpc::MetricsQueryRequest,
    query_tracker: &QueryTracker,
) -> Result<cluster_rpc::MetricsQueryResponse> {
    let cfg = config::get_config();
    let start_ts = std::time::Instant::now();
    let query = req.query.as_ref().unwrap();

    let start = query.start;
    let end = query.end;
    let step = query.step;
    let trace_id = req.job.as_ref().unwrap().trace_id.to_string();
    let org_id = &req.org_id;
    let scan_digests = ScanDigests::default();

    let mut results = Vec::new();
    if start == end {
        let need_wal = instant_need_wal(&trace_id, req, false).await?;
        results.push(search_inner(req, need_wal, query_tracker, &scan_digests).await?);
    } else {
        // 1. get max records stream
        let start_ts = std::time::Instant::now();
        let plan = match get_max_file_list(
            &trace_id,
            org_id,
            &query.query,
            start,
            end,
            query.query_exemplars,
        )
        .await
        {
            Ok(v) => v,
            Err(e) => {
                log::error!(
                    "[trace_id {trace_id}] promql->search->grpc: get max records stream error: {e}"
                );
                return Err(e);
            }
        };
        log::info!(
            "[trace_id {trace_id}] promql->search->grpc: get max records stream, took: {} ms",
            start_ts.elapsed().as_millis()
        );

        // 2. generate search group with max records stream
        let start_ts = std::time::Instant::now();
        let wal_floor = request_floor(req.wal_start_time);
        // no cut without streaming, or with an `@` pin on the WAL
        let cut = if cfg.search.feature_metrics_streaming_agg_enabled
            && !query.query_exemplars
            && !req.is_super_cluster
            && plan.window.pinned.is_none()
        {
            wal_cut(start, end, step, micros(plan.window.ahead), wal_head())
        } else {
            None
        };
        let memory_limit = memory_budget().quota(MemoryConsumer::DataFusionPool);
        let group_step = grouping_step(step, query.query_exemplars);
        let group = match generate_search_groups(
            memory_limit,
            plan.files,
            start,
            end,
            group_step,
            cut,
        )
        .await
        {
            Ok(v) => v,
            Err(e) => {
                log::error!(
                    "[trace_id {trace_id}] promql->search->grpc: generate search group error: {e}"
                );
                return Err(e);
            }
        };
        if group.len() > 1 {
            log::info!(
                "[trace_id {trace_id}] promql->search->grpc: get groups {group:?}, wal cut {cut:?}"
            );
        }
        log::info!(
            "[trace_id {trace_id}] promql->search->grpc: generate search group, took: {} ms",
            start_ts.elapsed().as_millis()
        );

        // 3. search each group
        for (start, end) in group {
            let need_wal = plan.window.reaches(end, wal_floor);
            let mut req = req.clone();
            req.query.as_mut().unwrap().start = start;
            req.query.as_mut().unwrap().end = end;
            let resp = search_inner(&req, need_wal, query_tracker, &scan_digests).await?;
            log::info!(
                "[trace_id {trace_id}] promql->search->grpc: group[{start}, {end}] need_wal: {need_wal}, get resp, took: {} ms",
                start_ts.elapsed().as_millis()
            );
            results.push(resp);
        }
    }

    let mut resp = cluster_rpc::MetricsQueryResponse {
        job: req.job.clone(),
        took: start_ts.elapsed().as_millis() as i32,
        result_type: results[0].1.clone(),
        redaction_digest: Some(scan_digests.digest()),
        ..Default::default()
    };

    let mut scan_stats = ScanStats::default();
    for (value, _result_type, stats, _took, warnings) in results {
        add_value(&mut resp, value);
        scan_stats.add(&stats);
        resp.warnings.extend(warnings);
    }
    resp.scan_stats = Some(cluster_rpc::ScanStats::from(&scan_stats));

    Ok(resp)
}

#[tracing::instrument(name = "promql:search:grpc:data", skip_all, fields(org_id = req.org_id))]
pub async fn data(
    req: &cluster_rpc::MetricsQueryRequest,
    query_tracker: &QueryTracker,
    tx: mpsc::Sender<Result<cluster_rpc::MetricsQueryResponse, tonic::Status>>,
) -> Result<()> {
    let query = req.query.as_ref().unwrap();

    let start = query.start;
    let end = query.end;
    let step = query.step;
    let trace_id = req.job.as_ref().unwrap().trace_id.to_string();
    let org_id = &req.org_id;

    let (data_tx, mut data_rx) =
        mpsc::channel::<(value::Value, String, ScanStats, i64, Vec<String>)>(2);
    let data_trace_id = trace_id.clone();
    let job = req.job.clone();
    let scan_digests = ScanDigests::default();
    let sent_digests = scan_digests.clone();
    tokio::task::spawn(async move {
        loop {
            match data_rx.recv().await {
                None => {
                    log::info!("[trace_id {data_trace_id}] promql->data->grpc: data streaming end");
                    break;
                }
                Some((value, result_type, stats, took, warnings)) => {
                    let mut resp = cluster_rpc::MetricsQueryResponse {
                        job: job.clone(),
                        took: took as i32,
                        result_type: result_type.clone(),
                        warnings,
                        redaction_digest: Some(sent_digests.digest()),
                        ..Default::default()
                    };

                    add_value(&mut resp, value);
                    resp.scan_stats = Some(cluster_rpc::ScanStats::from(&stats));
                    if let Err(e) = tx.send(Ok(resp)).await {
                        log::error!(
                            "[trace_id {data_trace_id}] promql->data->grpc: group[{start}, {end}] data streaming error: {e}",
                        );
                    }
                }
            }
        }
    });

    let start_ts = std::time::Instant::now();
    if start == end {
        let need_wal = instant_need_wal(&trace_id, req, true).await?;
        let ret = search_inner(req, need_wal, query_tracker, &scan_digests).await?;
        if let Err(e) = data_tx.send(ret).await {
            log::error!("[trace_id {trace_id}] promql->data->grpc: send data error: {e}");
        }
        log::info!(
            "[trace_id {trace_id}] promql->data->grpc: get data done, took: {} ms",
            start_ts.elapsed().as_millis()
        );
        return Ok(());
    }
    // 1. get max records stream
    let plan = match get_max_file_list(
        &trace_id,
        org_id,
        &query.query,
        start,
        end,
        query.query_exemplars,
    )
    .await
    {
        Ok(v) => v,
        Err(e) => {
            log::error!(
                "[trace_id {trace_id}] promql->data->grpc: get max records stream error: {e}"
            );
            return Err(e);
        }
    };
    log::info!(
        "[trace_id {trace_id}] promql->data->grpc: get max records stream, took: {} ms",
        start_ts.elapsed().as_millis()
    );

    // 2. generate search group with max records stream
    let start_ts = std::time::Instant::now();
    let memory_limit = memory_budget().quota(MemoryConsumer::DataFusionPool);
    let group_step = grouping_step(step, query.query_exemplars);
    let group = match generate_search_group(memory_limit, plan.files, start, end, group_step).await
    {
        Ok(v) => v,
        Err(e) => {
            log::error!(
                "[trace_id {trace_id}] promql->data->grpc: generate search group error: {e}"
            );
            return Err(e);
        }
    };
    if group.len() > 1 {
        log::info!("[trace_id {trace_id}] promql->data->grpc: get groups {group:?}");
    }
    log::info!(
        "[trace_id {trace_id}] promql->data->grpc: generate data group, took: {} ms",
        start_ts.elapsed().as_millis()
    );

    // 3. search each group
    // a super-cluster peer cannot see this cluster's ingesters, so it never sends a probe result
    let wal_start_time =
        if req.wal_start_time == 0 && wal_probe::needs_probe(&plan.window, start, end) {
            wal_probe::wal_start_time(&trace_id, org_id, &plan.streams).await
        } else {
            req.wal_start_time
        };
    let wal_floor = request_floor(wal_start_time);
    for (start, end) in group {
        let need_wal = plan.window.reaches(end, wal_floor);
        let mut req = req.clone();
        req.query.as_mut().unwrap().start = start;
        req.query.as_mut().unwrap().end = end;
        let resp = search_inner(&req, need_wal, query_tracker, &scan_digests).await?;
        log::info!(
            "[trace_id {trace_id}] promql->data->grpc: group[{start}, {end}] need_wal: {need_wal}, get resp, took: {} ms",
            start_ts.elapsed().as_millis()
        );
        if let Err(e) = data_tx.send(resp).await {
            log::error!(
                "[trace_id {trace_id}] promql->data->grpc: group[{start}, {end}] send data error: {e}"
            );
            return Err(infra::errors::Error::Message(format!(
                "Send to stream error: {e}"
            )));
        }
    }

    log::info!(
        "[trace_id {trace_id}] promql->data->grpc: get data done, took: {} ms",
        start_ts.elapsed().as_millis()
    );

    Ok(())
}

#[tracing::instrument(name = "promql:search:grpc:search_inner", skip_all, fields(org_id = req.org_id))]
pub async fn search_inner(
    req: &cluster_rpc::MetricsQueryRequest,
    need_wal: bool,
    query_tracker: &QueryTracker,
    scan_digests: &ScanDigests,
) -> Result<(value::Value, String, ScanStats, i64, Vec<String>)> {
    let start = std::time::Instant::now();
    let trace_id = req.job.as_ref().unwrap().trace_id.to_string();
    let org_id = &req.org_id;
    let query = req.query.as_ref().unwrap();
    let prom_expr = promql::parse(&query.query).map_err(DataFusionError::Execution)?;
    let (eval_start, eval_end, interval) = eval_window(query)?;

    let eval_stmt = parser::EvalStmt {
        expr: prom_expr,
        start: eval_start,
        end: eval_end,
        interval,
        lookback_delta: DEFAULT_LOOKBACK,
    };

    let timeout = if req.timeout > 0 {
        req.timeout as u64
    } else {
        config::get_config().limit.query_timeout
    };

    let query_ctx = Arc::new(value::QueryContext {
        trace_id: trace_id.to_string(),
        org_id: org_id.to_string(),
        query_exemplars: query.query_exemplars,
        query_data: query.query_data,
        use_cache: req.use_cache,
        timeout,
        search_event_type: req.search_event_type.parse::<SearchEventType>().ok(),
        regions: req.regions.clone(),
        clusters: req.clusters.clone(),
        is_super_cluster: req.is_super_cluster,
        search_event_context: req.search_event_context.clone().map(Into::into),
    });
    let mut ctx = PromqlContext::new(
        query_ctx,
        StorageProvider {
            trace_id: trace_id.to_string(),
            query_tracker: query_tracker.clone(),
            need_wal,
            scan_digests: scan_digests.clone(),
        },
        query.label_selector.clone(),
    );

    let (value, result_type, mut scan_stats, warnings) = if query.query_exemplars {
        ctx.query_exemplars(&trace_id, eval_stmt).await?
    } else {
        ctx.exec(&trace_id, eval_stmt).await?
    };
    let result_type = match result_type {
        Some(v) => v,
        None => value.get_type().to_string(),
    };

    // clear session
    ::search::datafusion::storage::file_list::clear(&trace_id);

    scan_stats.format_to_mb();
    let took = start.elapsed().as_millis() as i64;
    Ok((value, result_type, scan_stats, took, warnings))
}

/// The request's microsecond window as evaluator times, rejecting values they cannot hold.
fn eval_window(
    query: &cluster_rpc::MetricsQueryStmt,
) -> Result<(SystemTime, SystemTime, Duration)> {
    let to_duration = |name: &str, v: i64| {
        u64::try_from(v).map(Duration::from_micros).map_err(|_| {
            DataFusionError::Execution(format!("promql {name} must not be negative, got {v}"))
        })
    };
    let start = to_duration("start", query.start)?;
    let end = to_duration("end", query.end)?;
    let step = to_duration("step", query.step)?;
    if end < start {
        return Err(DataFusionError::Execution(format!(
            "promql end {} must not be before start {}",
            query.end, query.start
        ))
        .into());
    }
    let to_time = |name: &str, d: Duration| {
        UNIX_EPOCH.checked_add(d).ok_or_else(|| {
            DataFusionError::Execution(format!("promql {name} is out of range, got {d:?}"))
        })
    };
    Ok((to_time("start", start)?, to_time("end", end)?, step))
}

async fn get_max_file_list(
    trace_id: &str,
    org_id: &str,
    query: &str,
    start: i64,
    end: i64,
    query_exemplars: bool,
) -> Result<GroupPlan> {
    // 1. get metrics name
    let ast = promql::parse(query).map_err(DataFusionError::Execution)?;
    let metrics_name = query_streams(org_id, &ast, query_exemplars)
        .await
        .map_err(|e| DataFusionError::Execution(e.to_string()))?;
    let window = selector_window(&ast);

    // 2. get max records stream
    let mut file_list = Vec::new();
    let mut max_records = 0;
    for stream_name in &metrics_name {
        let stream_file_list = search_service::file_list::query(
            trace_id,
            org_id,
            StreamType::Metrics,
            stream_name,
            PartitionTimeLevel::default(),
            start,
            end,
        )
        .await?;
        let stream_records = stream_file_list.iter().map(|f| f.meta.records).sum::<i64>();
        if stream_records > max_records {
            max_records = stream_records;
            file_list = stream_file_list;
        }
    }
    file_list.par_sort_unstable_by(|a, b| a.meta.max_ts.cmp(&b.meta.max_ts));
    Ok(GroupPlan {
        files: file_list,
        window,
        streams: metrics_name,
    })
}

/// A label the stream lacks reads as "", so a matcher rejecting "" leaves nothing to scan.
async fn matches_nothing(
    org_id: &str,
    stream_name: &str,
    matchers: &Matchers,
) -> datafusion::error::Result<bool> {
    let schema = infra::schema::get_cache(org_id, stream_name, StreamType::Metrics)
        .await
        .map_err(|err| DataFusionError::Execution(err.to_string()))?;
    Ok(matchers
        .matchers
        .iter()
        .any(|mat| absent_label_rejects_all(schema.schema(), mat)))
}

/// Storage and WAL contexts, with the WAL's warnings kept even when it returned no rows.
fn scan_contexts(
    storage_ctx: Option<ScanContext>,
    wal_ctx: Option<ScanContext>,
    wal_warnings: Vec<String>,
) -> Vec<ScanContext> {
    let mut ctxs: Vec<ScanContext> = storage_ctx.into_iter().chain(wal_ctx).collect();
    if wal_warnings.is_empty() {
        return ctxs;
    }
    match ctxs.first_mut() {
        Some(ctx) => ctx.warnings.extend(wal_warnings),
        None => ctxs.push(
            ScanContext::table(
                SessionContext::new(),
                Arc::new(Schema::empty()),
                ScanStats::default(),
                true,
            )
            .with_warnings(wal_warnings),
        ),
    }
    ctxs
}

/// The floor a request's groups read the WAL from, the widest when its sender did not probe.
fn request_floor(wal_start_time: i64) -> i64 {
    if wal_start_time > 0 {
        wal_start_time
    } else {
        wal_floor()
    }
}

/// Whether an unsplit request reads the WAL, decided as a group ending at its end would be.
async fn instant_need_wal(
    trace_id: &str,
    req: &cluster_rpc::MetricsQueryRequest,
    probe_if_unknown: bool,
) -> Result<bool> {
    let query = req.query.as_ref().unwrap();
    let ast = promql::parse(&query.query).map_err(DataFusionError::Execution)?;
    let window = selector_window(&ast);
    let mut wal_start_time = req.wal_start_time;
    if probe_if_unknown
        && wal_start_time == 0
        && wal_probe::needs_probe(&window, query.start, query.end)
        && let Ok(streams) = query_streams(&req.org_id, &ast, query.query_exemplars).await
    {
        wal_start_time = wal_probe::wal_start_time(trace_id, &req.org_id, &streams).await;
    }
    Ok(window.reaches(query.end, request_floor(wal_start_time)))
}

/// The grid-aligned cut before the WAL head, `None` when the range does not straddle it.
fn wal_cut(start: i64, end: i64, step: i64, ahead: i64, wal_head: i64) -> Option<i64> {
    // a group ending before the cut still reads `ahead` past its end, which must stay off the head
    let cut = wal_head - ahead;
    if step <= 0 || cut <= start || cut > end {
        return None;
    }
    // groups evaluate on the query's own grid
    let cut = start + (cut - start + step - 1) / step * step;
    // a lone point evaluates as an instant vector the leader cannot merge: both pieces keep two
    (cut >= start + 2 * step && cut + step <= end).then_some(cut)
}

/// Exemplars are off the step grid, so their groups must abut without a step gap.
fn grouping_step(step: i64, query_exemplars: bool) -> i64 {
    // grouping takes `% step`, and a sender may forward a zero step
    if query_exemplars || step <= 0 {
        1
    } else {
        step
    }
}

/// Sizes the groups by memory on each side of the cut, so no group straddles it.
async fn generate_search_groups(
    memory_limit: usize,
    files: Vec<FileKey>,
    start: i64,
    end: i64,
    step: i64,
    cut: Option<i64>,
) -> Result<Vec<(i64, i64)>> {
    let Some(cut) = cut else {
        return generate_search_group(memory_limit, files, start, end, step).await;
    };
    let head = files
        .iter()
        .filter(|f| f.meta.min_ts <= cut - step)
        .cloned()
        .collect();
    let tail = files.into_iter().filter(|f| f.meta.max_ts >= cut).collect();
    let mut groups = generate_search_group(memory_limit, head, start, cut - step, step).await?;
    groups.extend(generate_search_group(memory_limit, tail, cut, end, step).await?);
    Ok(groups)
}

/// generate search group
async fn generate_search_group(
    memory_limit: usize,
    file_list: Vec<FileKey>,
    start: i64,
    end: i64,
    step: i64,
) -> Result<Vec<(i64, i64)>> {
    if start >= end {
        return Ok(vec![]);
    }

    // generate search group by records
    // each point = 24byte (timestamp: 8byte, value: 8byte, hash: 8byte)
    // 1GB = 1024 * 1024 * 1024 / 24 = 42,949,672 points
    // one record is one point, so we can use records to predict memory
    let point_size = 24; // bytes
    let mut groups = Vec::new();
    let mut group_memory_predicted = 0;
    let mut group_start = start;
    let mut group_max_ts = start;
    for file in file_list {
        let records = file.meta.records as usize;
        let memory_predicted = records * point_size;
        if group_memory_predicted > 0 && group_memory_predicted + memory_predicted > memory_limit {
            if file.meta.max_ts > group_max_ts {
                group_max_ts = file.meta.max_ts;
            }
            // align group_end to step
            let group_end = group_max_ts - group_max_ts % step;
            if group_end <= group_start {
                continue;
            }
            // if group_end is greater than end - step * 5, we can merge the last group
            if group_end >= end - step * 5 {
                groups.push((group_start, end));
                group_start = end;
                break;
            }
            groups.push((group_start, group_end));
            group_start = group_end + step;
            group_max_ts = group_start;
            group_memory_predicted = 0;
        }
        if file.meta.max_ts > group_max_ts {
            group_max_ts = file.meta.max_ts;
        }
        group_memory_predicted += memory_predicted;
    }
    if group_start < end {
        groups.push((group_start, end));
    }
    Ok(groups)
}

/// The oldest sample time the WAL may hold: a sample the ingest window still accepts can wait
/// there as long as the head does before it is flushed.
pub(crate) fn wal_floor() -> i64 {
    wal_head() - config::get_config().limit.ingest_allowed_upto_micro
}

/// The time from which the WAL routinely holds samples that are not flushed yet.
pub(crate) fn wal_head() -> i64 {
    let retention = config::get_config().limit.max_file_retention_time as i64;
    now_micros() - second_micros(retention * 3)
}

/// The streams the query's selectors read; an exemplar query reads each metric's exemplar stream.
pub(crate) async fn query_streams(
    org_id: &str,
    ast: &parser::Expr,
    query_exemplars: bool,
) -> std::result::Result<std::collections::HashSet<String>, &'static str> {
    let mut visitor = name_visitor::MetricNameVisitor::default();
    walk_expr(&mut visitor, ast)?;
    let names = visitor.into_names();
    if !query_exemplars {
        return Ok(names);
    }
    let mut mapped = std::collections::HashSet::with_capacity(names.len());
    for name in &names {
        mapped.insert(promql::utils::exemplars_stream_for(org_id, name).await);
    }
    Ok(mapped)
}

pub(crate) fn add_value(resp: &mut cluster_rpc::MetricsQueryResponse, value: value::Value) {
    match value {
        value::Value::None => {}
        value::Value::Instant(v) => {
            resp.series.push(cluster_rpc::Series {
                metric: v.labels.iter().map(|x| x.as_ref().into()).collect(),
                sample: Some((&v.sample).into()),
                ..Default::default()
            });
        }
        value::Value::Range(v) => {
            resp.series.push(cluster_rpc::Series {
                metric: v.labels.iter().map(|x| x.as_ref().into()).collect(),
                samples: v.samples.iter().map(|x| x.into()).collect(),
                ..Default::default()
            });
        }
        value::Value::Vector(v) => {
            v.iter().for_each(|v| {
                resp.series.push(cluster_rpc::Series {
                    metric: v.labels.iter().map(|x| x.as_ref().into()).collect(),
                    sample: Some((&v.sample).into()),
                    ..Default::default()
                });
            });
        }
        value::Value::Matrix(v) => {
            v.iter().for_each(|v| {
                let samples = v.samples.iter().map(|x| x.into()).collect::<Vec<_>>();
                let exemplars = v.exemplars.as_ref().map(|v| {
                    let exemplars = v.iter().map(|x| x.as_ref().into()).collect::<Vec<_>>();
                    cluster_rpc::Exemplars { exemplars }
                });
                if !samples.is_empty() || exemplars.is_some() {
                    resp.series.push(cluster_rpc::Series {
                        metric: v.labels.iter().map(|x| x.as_ref().into()).collect(),
                        samples,
                        exemplars,
                        ..Default::default()
                    });
                }
            });
        }
        value::Value::Sample(v) => {
            resp.series.push(cluster_rpc::Series {
                sample: Some((&v).into()),
                ..Default::default()
            });
        }
        value::Value::Float(v) => {
            resp.series.push(cluster_rpc::Series {
                scalar: Some(v),
                ..Default::default()
            });
        }
        value::Value::String(v) => {
            resp.series.push(cluster_rpc::Series {
                stringliteral: Some(v),
                ..Default::default()
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use config::meta::stream::FileMeta;
    use datafusion::arrow::datatypes::{DataType, Field};

    use super::*;

    #[test]
    fn test_scan_digests_fold_like_the_leader_key() {
        let digests = ScanDigests::default();
        digests.record("up", None);
        assert_eq!(digests.digest(), "");

        digests.record("login_total", Some("d2"));
        digests.record("auth_total", Some("d1"));
        digests.record("auth_total", Some("d1"));
        let leader = join_digest_parts(&[
            stream_digest_part(StreamType::Metrics, "auth_total", Some("d1")),
            stream_digest_part(StreamType::Metrics, "login_total", Some("d2")),
        ]);
        assert_eq!(Some(digests.digest()), leader);

        digests.record("login_total", None);
        assert!(
            ::search::datafusion::physical_optimizer::sdr_redact::is_unresolved_digest(
                &digests.digest()
            )
        );
    }

    #[test]
    fn test_scan_digests_unknown_state_never_matches() {
        let unprotected = ScanDigests::default();
        unprotected.record("up", None);
        unprotected.record("up", None);
        assert_eq!(unprotected.digest(), "");

        let wal = ScanDigests::default();
        wal.record("login_total", Some("d1"));
        wal.record_unknown("login_total");
        let key = join_digest_parts(&[stream_digest_part(
            StreamType::Metrics,
            "login_total",
            Some("d1"),
        )]);
        assert_ne!(Some(wal.digest()), key);
        assert!(
            ::search::datafusion::physical_optimizer::sdr_redact::is_unresolved_digest(
                &wal.digest()
            )
        );
    }

    #[tokio::test]
    async fn test_promql_generate_search_group() {
        // test case 1: normal case
        let memory_limit = 200_usize;
        let file_list = vec![
            FileKey {
                meta: FileMeta {
                    records: 100,
                    min_ts: 0,
                    max_ts: 100,
                    ..Default::default()
                },
                ..Default::default()
            },
            FileKey {
                meta: FileMeta {
                    records: 100,
                    min_ts: 100,
                    max_ts: 200,
                    ..Default::default()
                },
                ..Default::default()
            },
            FileKey {
                meta: FileMeta {
                    records: 100,
                    min_ts: 200,
                    max_ts: 300,
                    ..Default::default()
                },
                ..Default::default()
            },
            FileKey {
                meta: FileMeta {
                    records: 100,
                    min_ts: 300,
                    max_ts: 400,
                    ..Default::default()
                },
                ..Default::default()
            },
            FileKey {
                meta: FileMeta {
                    records: 30,
                    min_ts: 400,
                    max_ts: 430,
                    ..Default::default()
                },
                ..Default::default()
            },
        ];
        let resp = generate_search_group(memory_limit, file_list.clone(), 0, 400, 30).await;
        let expected = vec![(0, 180), (210, 400)];
        assert!(resp.is_ok());
        assert_eq!(resp.unwrap(), expected);

        // test case 2: start == end
        let resp = generate_search_group(memory_limit, file_list.clone(), 0, 0, 30).await;
        let expected = vec![];
        assert!(resp.is_ok());
        assert_eq!(resp.unwrap(), expected);

        // test case 3: start > end
        let resp = generate_search_group(memory_limit, file_list.clone(), 10, 0, 30).await;
        let expected = vec![];
        assert!(resp.is_ok());
        assert_eq!(resp.unwrap(), expected);

        // test case 4, the last group is greater than step * 5
        let memory_limit = 100_usize;
        let resp = generate_search_group(memory_limit, file_list.clone(), 0, 430, 5).await;
        let expected = vec![(0, 200), (205, 300), (305, 400), (405, 430)];
        assert!(resp.is_ok());
        assert_eq!(resp.unwrap(), expected);

        // test case 5, the last group is less than step * 5
        let resp = generate_search_group(memory_limit, file_list.clone(), 0, 430, 10).await;
        let expected = vec![(0, 200), (210, 300), (310, 430)];
        assert!(resp.is_ok());
        assert_eq!(resp.unwrap(), expected);
    }

    fn file(min_ts: i64, max_ts: i64, records: i64) -> FileKey {
        FileKey {
            meta: FileMeta {
                records,
                min_ts,
                max_ts,
                ..Default::default()
            },
            ..Default::default()
        }
    }

    fn table_ctx(warnings: &[&str]) -> ScanContext {
        ScanContext::table(
            SessionContext::new(),
            Arc::new(Schema::empty()),
            ScanStats::default(),
            true,
        )
        .with_warnings(warnings.iter().map(|w| w.to_string()).collect())
    }

    #[test]
    fn test_wal_floor_reaches_back_over_the_ingest_window_behind_the_head() {
        let upto = config::get_config().limit.ingest_allowed_upto_micro;
        let before = wal_head();
        let floor = wal_floor();
        let after = wal_head();
        assert!(upto > 0);
        assert!(floor >= before - upto && floor <= after - upto);
    }

    #[test]
    fn test_request_floor_uses_the_probe_and_falls_back_to_the_ingest_window() {
        assert_eq!(request_floor(42), 42);
        let before = wal_floor();
        let floor = request_floor(0);
        assert!(floor >= before && floor <= wal_floor());
    }

    #[tokio::test]
    async fn test_instant_need_wal_decides_like_a_group_ending_at_the_instant() {
        let req = |at: i64, wal_start_time: i64| cluster_rpc::MetricsQueryRequest {
            org_id: "org".to_string(),
            query: Some(cluster_rpc::MetricsQueryStmt {
                query: "m".to_string(),
                start: at,
                end: at,
                ..Default::default()
            }),
            wal_start_time,
            ..Default::default()
        };
        let hour = second_micros(3600);
        assert!(
            instant_need_wal("t", &req(now_micros(), 0), false)
                .await
                .unwrap()
        );
        assert!(
            !instant_need_wal("t", &req(wal_floor() - hour, 0), false)
                .await
                .unwrap()
        );
        // between floor and head: read only when the probe saw a late sample that old
        let late = wal_head() - hour;
        assert!(instant_need_wal("t", &req(late, 0), false).await.unwrap());
        assert!(
            !instant_need_wal("t", &req(late, wal_head()), false)
                .await
                .unwrap()
        );
        assert!(
            instant_need_wal("t", &req(late, late - hour), false)
                .await
                .unwrap()
        );
    }

    #[test]
    fn test_an_empty_wal_leaves_storage_as_the_only_context() {
        let ctxs = scan_contexts(Some(table_ctx(&[])), None, vec![]);
        assert_eq!(ctxs.len(), 1);
        assert!(ctxs[0].warnings.is_empty());
    }

    #[test]
    fn test_wal_rows_add_a_second_context_after_storage() {
        let ctxs = scan_contexts(Some(table_ctx(&["s"])), Some(table_ctx(&[])), vec![]);
        assert_eq!(ctxs.len(), 2);
        assert_eq!(ctxs[0].warnings, vec!["s"]);
    }

    #[test]
    fn test_wal_warnings_survive_an_empty_wal() {
        let ctxs = scan_contexts(Some(table_ctx(&["s"])), None, vec!["ingester down".into()]);
        assert_eq!(ctxs.len(), 1);
        assert_eq!(ctxs[0].warnings, vec!["s", "ingester down"]);

        let ctxs = scan_contexts(None, None, vec!["ingester down".into()]);
        assert_eq!(ctxs.len(), 1);
        assert_eq!(ctxs[0].warnings, vec!["ingester down"]);
        assert!(scan_contexts(None, None, vec![]).is_empty());
    }

    #[test]
    fn test_wal_cut_lands_on_the_query_grid() {
        // the floor rounds up to the query's own grid
        assert_eq!(wal_cut(0, 3000, 30, 0, 2000), Some(2010));
        assert_eq!(wal_cut(5, 3000, 30, 0, 2000), Some(2015));
        // a floor outside (start, end] leaves one group
        assert_eq!(wal_cut(1400, 3000, 30, 0, 1000), None);
        assert_eq!(wal_cut(0, 3000, 30, 0, 4000), None);
        // both pieces keep at least two points
        assert_eq!(wal_cut(0, 2010, 30, 0, 2000), None);
        assert_eq!(wal_cut(0, 3000, 30, 0, 2970), Some(2970));
        assert_eq!(wal_cut(0, 3000, 30, 0, 2980), None);
        assert_eq!(wal_cut(0, 3000, 30, 0, 30), None);
        assert_eq!(wal_cut(0, 3000, 30, 0, 31), Some(60));
        // a negative offset reads past the group end, so the cut moves that far earlier
        assert_eq!(wal_cut(0, 3000, 30, 100, 2000), Some(1920));
    }

    #[tokio::test]
    async fn test_exemplar_groups_abut_so_no_exemplar_falls_between_them() {
        let files: Vec<FileKey> = (0..5)
            .map(|i| FileKey {
                meta: FileMeta {
                    records: 100,
                    min_ts: i * 100,
                    max_ts: (i + 1) * 100,
                    ..Default::default()
                },
                ..Default::default()
            })
            .collect();
        let step = 30;

        let samples = generate_search_group(200, files.clone(), 0, 500, grouping_step(step, false))
            .await
            .unwrap();
        assert!(samples.windows(2).any(|w| w[1].0 > w[0].1 + 1));

        let exemplars = generate_search_group(200, files, 0, 500, grouping_step(step, true))
            .await
            .unwrap();
        assert!(exemplars.len() > 1);
        assert_eq!(exemplars.first().unwrap().0, 0);
        assert_eq!(exemplars.last().unwrap().1, 500);
        assert!(exemplars.windows(2).all(|w| w[1].0 == w[0].1 + 1));
    }

    #[test]
    fn test_grouping_step_is_never_zero_for_exemplars() {
        assert_eq!(grouping_step(0, true), 1);
        assert_eq!(grouping_step(300_000_000, true), 1);
        assert_eq!(grouping_step(30, false), 30);
    }

    #[tokio::test]
    async fn test_non_positive_step_from_a_sender_groups_without_panicking() {
        assert_eq!(grouping_step(0, false), 1);
        assert_eq!(grouping_step(-30, false), 1);
        assert_eq!(wal_cut(0, 3000, 0, 0, 2000), None);
        assert_eq!(wal_cut(0, 3000, -30, 0, 2000), None);
        let files: Vec<FileKey> = (0..5).map(|i| file(i * 100, (i + 1) * 100, 100)).collect();
        for step in [0, -30] {
            let groups = generate_search_groups(
                200,
                files.clone(),
                0,
                500,
                grouping_step(step, false),
                None,
            )
            .await
            .unwrap();
            assert!(groups.len() > 1);
            assert_eq!(groups.first().unwrap().0, 0);
            assert_eq!(groups.last().unwrap().1, 500);
        }
    }

    #[tokio::test]
    async fn test_generate_search_groups_never_straddle_the_cut() {
        let files = vec![
            file(0, 100, 100),
            file(100, 200, 100),
            file(200, 300, 100),
            file(300, 400, 100),
            file(400, 430, 30),
        ];
        // no cut: the memory sizing alone
        assert_eq!(
            generate_search_groups(100, files.clone(), 0, 430, 5, None)
                .await
                .unwrap(),
            vec![(0, 200), (205, 300), (305, 400), (405, 430)]
        );
        // each side is sized on its own and the tail starts exactly at the cut
        assert_eq!(
            generate_search_groups(100, files.clone(), 0, 430, 5, Some(300))
                .await
                .unwrap(),
            vec![(0, 200), (205, 295), (300, 400), (405, 430)]
        );
        // the tail may be a two-point group of its own
        assert_eq!(
            generate_search_groups(100_000, files, 0, 430, 10, Some(420))
                .await
                .unwrap(),
            vec![(0, 410), (420, 430)]
        );
    }

    #[tokio::test]
    async fn test_matches_nothing_on_a_label_the_stream_lacks() {
        let (org_id, stream_name) = ("test_org_absent_label", "absent_label_metric");
        {
            let mut w = infra::schema::STREAM_SCHEMAS_LATEST.write().await;
            infra::schema::insert_latest(
                &mut w,
                format!("{org_id}/{}/{stream_name}", StreamType::Metrics),
                infra::schema::SchemaCache::new(Schema::new(vec![Field::new(
                    "job",
                    DataType::Utf8,
                    true,
                )])),
            );
        }
        for (query, nothing) in [
            (r#"absent_label_metric{uuid="x"}"#, true),
            (r#"absent_label_metric{uuid=~"x.+"}"#, true),
            (r#"absent_label_metric{uuid!="x"}"#, false),
            (r#"absent_label_metric{uuid=""}"#, false),
            (r#"absent_label_metric{job="x"}"#, false),
        ] {
            let parser::Expr::VectorSelector(selector) = parser::parse(query).unwrap() else {
                panic!("expected a vector selector");
            };
            assert_eq!(
                matches_nothing(org_id, stream_name, &selector.matchers)
                    .await
                    .unwrap(),
                nothing,
                "{query}"
            );
        }
    }

    fn stmt(start: i64, end: i64, step: i64) -> cluster_rpc::MetricsQueryStmt {
        cluster_rpc::MetricsQueryStmt {
            start,
            end,
            step,
            ..Default::default()
        }
    }

    #[test]
    fn eval_window_converts_a_valid_window() {
        let (start, end, step) = eval_window(&stmt(1_000_000, 61_000_000, 15_000_000)).unwrap();
        assert_eq!(start, UNIX_EPOCH + Duration::from_secs(1));
        assert_eq!(end, UNIX_EPOCH + Duration::from_secs(61));
        assert_eq!(step, Duration::from_secs(15));
        let (start, end, step) = eval_window(&stmt(5, 5, 0)).unwrap();
        assert_eq!(start, end);
        assert_eq!(step, Duration::ZERO);
        // Whether a max end fits SystemTime is platform dependent; it must error, never panic.
        let max_end_fits = UNIX_EPOCH
            .checked_add(Duration::from_micros(i64::MAX as u64))
            .is_some();
        assert_eq!(eval_window(&stmt(0, i64::MAX, 1)).is_ok(), max_end_fits);
    }

    #[test]
    fn eval_window_rejects_negative_times_and_inverted_ranges() {
        for (start, end, step, needle) in [
            (-1, 10, 1, "start must not be negative"),
            (i64::MIN, 10, 1, "start must not be negative"),
            (0, -1, 1, "end must not be negative"),
            (0, 10, -1, "step must not be negative"),
            (10, 5, 1, "end 5 must not be before start 10"),
        ] {
            let err = eval_window(&stmt(start, end, step))
                .unwrap_err()
                .to_string();
            assert!(err.contains(needle), "{start},{end},{step}: {err}");
        }
    }
}
