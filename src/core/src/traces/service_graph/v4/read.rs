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

//! Read side of service graph v4: instant PromQL over the `traces_service_graph_*` metrics.

use std::{
    collections::{BTreeMap, HashMap},
    future::Future,
    sync::{Mutex, PoisonError},
    time::Duration,
};

use config::meta::{
    promql::value::{InstantValue, Labels, LabelsExt, RangeValue, Sample, Value},
    service_graph::{
        EdgeIdentity, Latencies, MetricEdge, MetricNode, TopologyInput, TopologyMeta,
        UnresolvedCounts,
        slices::{EdgeKey, EdgeSeries, EdgeSlices, Grid, SLICE_MICROS},
    },
};
use promql_parser::util::display_duration;
use promql_service::search::CallerKind;

use super::{
    PROCESSED_TIMESTAMP_STREAM,
    resolve::{
        CLIENT_TYPE_USER, CLIENT_USER, REASON_AMBIGUOUS, REASON_CARDINALITY, REASON_IP_ONLY,
        REASON_NO_PEER,
    },
    writer::{
        LABEL_TRACE_STREAM, M_AGENT_INSTANCES, M_CLIENT_SECONDS, M_REQUEST_FAILED_TOTAL,
        M_REQUEST_TOTAL, M_SERVER_FAILED_TOTAL, M_SERVER_SECONDS, M_UNRESOLVED_TOTAL,
    },
};

/// The extra millisecond makes consecutive slices meet, as in the live read.
const SLICE_RANGE: &str = "300001ms";
const SLICE_EDGE_BY: &str = "trace_stream, agent_env, client, server, client_type";
/// The day before a narrowed view's end, plus the millisecond the live read adds.
const NEIGHBOURHOOD_RANGE_MS: i64 = 86_400_001;
/// The Hosts page's liveness series, and its guard against language SDKs' own `system.*` metrics.
pub(crate) const M_HOST_LOAD: &str = "system_cpu_load_average_15m";
const HOST_PRODUCER_GUARD: &str =
    "instrumentation_library_name!~\".*instrumentation.system_metrics.*\"";
const EDGE_BY: &str = "client, client_type, server, connection_type";
const EDGE_BY_ENV: &str = "client, client_type, server, connection_type, agent_env";
const LABEL_AGENT_ENV: &str = "agent_env";
/// Only the v4 writer sets `trace_stream`; a collector connector's same-named series lack it.
pub(super) const V4_ONLY: &str = "trace_stream!=\"\"";
/// Collector series carry no `trace_stream`.
const COLLECTOR_ONLY: &str = "trace_stream=\"\"";
pub(super) const QUANTILES: [f64; 3] = [0.5, 0.95, 0.99];
/// The engine ignores `step` on an instant query; any positive value works.
const INSTANT_STEP_MICROS: i64 = 300_000_000;
/// Positions inside the per-quantile expansion of a plan's results; `assemble` reads by these.
const IDX_REQUESTS: usize = 0;
const IDX_FAILED: usize = 1;
const IDX_CLIENT_Q: usize = 2;
const IDX_SERVER_Q: usize = 5;
const IDX_SERVER_COUNT: usize = 8;
const IDX_SERVER_FAILED: usize = 9;
const IDX_UNRESOLVED: usize = 10;
const IDX_PROCESSED: usize = 11;
const IDX_INSTANCES: usize = 12;
const IDX_BASELINE_Q: usize = 13;
const IDX_ORG_INBOUND: usize = 16;
const IDX_ORG_SERVER_COUNT: usize = 17;
const PLAN_LEN_UNFILTERED: usize = 16;
const PLAN_LEN_FILTERED: usize = 18;
const PLAN_NAMES: [&str; PLAN_LEN_FILTERED] = [
    "requests",
    "failed",
    "client_p50",
    "client_p95",
    "client_p99",
    "server_p50",
    "server_p95",
    "server_p99",
    "server_count",
    "server_failed",
    "unresolved",
    "processed",
    "instances",
    "baseline_p50",
    "baseline_p95",
    "baseline_p99",
    "org_inbound",
    "org_server_count",
];
/// Slots filled by one `histogram_quantiles` query each, one slot per entry of [QUANTILES].
const QUANTILE_GROUPS: [usize; 3] = [IDX_CLIENT_Q, IDX_SERVER_Q, IDX_BASELINE_Q];
const LABEL_QUANTILE: &str = "quantile";
/// The OTel collector's servicegraph connector labels its entry and unresolved edges this way.
const COLLECTOR_VIRTUAL_NODE: &str = "virtual_node";
/// Results read through the edge matcher; an `agent_env` filter is enforced on these rows.
const IDX_EDGE_FAMILY: [usize; 9] = [
    IDX_REQUESTS,
    IDX_FAILED,
    IDX_CLIENT_Q,
    IDX_CLIENT_Q + 1,
    IDX_CLIENT_Q + 2,
    IDX_INSTANCES,
    IDX_BASELINE_Q,
    IDX_BASELINE_Q + 1,
    IDX_BASELINE_Q + 2,
];
const EDGE_QUANTILE_SLOTS: [fn(&mut MetricEdge) -> &mut Option<u64>; 3] =
    [|e| &mut e.p50_ns, |e| &mut e.p95_ns, |e| &mut e.p99_ns];
const NODE_QUANTILE_SLOTS: [fn(&mut MetricNode) -> &mut Option<u64>; 3] =
    [|n| &mut n.p50_ns, |n| &mut n.p95_ns, |n| &mut n.p99_ns];

/// Optional selector narrowing; an empty filter reads the whole org.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ReadFilter {
    pub trace_stream: Option<String>,
    pub agent_env: Option<String>,
    /// The trace streams the caller may read; `None` is every stream, collector series included.
    pub visible_streams: Option<Vec<String>>,
}

impl ReadFilter {
    /// No narrowing below what the caller may see; otherwise the org-scope queries run too.
    pub fn is_empty(&self) -> bool {
        self.trace_stream.is_none() && self.agent_env.is_none()
    }

    /// Values PromQL cannot quote are the caller's input error, not a read failure.
    pub fn validate(&self) -> Result<(), String> {
        self.edge_matcher(true)?;
        self.org_matcher(true).map(|_| ())
    }

    /// Collector series carry no `trace_stream`, so only a reader of every stream may fall back.
    fn reads_every_stream(&self) -> bool {
        self.trace_stream.is_none() && self.visible_streams.is_none()
    }

    fn stream_matcher(&self, v4_only: bool) -> Result<Option<String>, String> {
        match self.trace_stream.as_deref() {
            Some(s) => label_eq(LABEL_TRACE_STREAM, s).map(Some),
            None => self.org_matcher(v4_only),
        }
    }

    fn org_matcher(&self, v4_only: bool) -> Result<Option<String>, String> {
        visible_matcher(self.visible_streams.as_deref(), v4_only)
    }

    fn edge_matcher(&self, v4_only: bool) -> Result<String, String> {
        let mut parts = Vec::with_capacity(2);
        parts.extend(self.stream_matcher(v4_only)?);
        if let Some(env) = self.agent_env.as_deref() {
            parts.push(label_eq(LABEL_AGENT_ENV, env)?);
        }
        Ok(parts.join(","))
    }

    /// Node, unresolved and processed series carry no `agent_env` label.
    fn node_matcher(&self, v4_only: bool) -> Result<String, String> {
        Ok(self.stream_matcher(v4_only)?.unwrap_or_default())
    }
}

/// A read's value and the engine's warnings; non-empty means it may be truncated or partial.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Fetched<T> {
    pub value: T,
    pub warnings: Vec<String>,
}

/// A read that returned more series than its caller allows; none was converted.
#[derive(Debug, thiserror::Error)]
#[error("the read returned {0} series, past its cap")]
pub struct TooManySeries(pub usize);

/// Which series the live read used: the v4 rollup's, or the collector connector's when the org
/// has no v4 output.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Source {
    V4,
    Collector,
}

/// Whether a graph read runs its quantile queries, or leaves them to a read of what is drawn.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Quantiles {
    Read,
    Apart,
}

/// Quantiles read apart from the graph, and the queries that failed or warned.
#[derive(Debug)]
pub struct LatencyRead {
    pub value: Latencies,
    pub degraded: Vec<String>,
}

/// The most series a read may return, and each of its queries' engine timeout in seconds.
#[derive(Clone, Copy, Debug)]
pub struct ReadBudget {
    pub max_series: usize,
    pub timeout_secs: i64,
}

/// Every edge with traffic in the range per environment and trace stream, where names repeat;
/// `v4_only` leaves out a collector connector's same-named series.
pub fn q_edge_pairs(range_secs: i64, v4_only: bool) -> String {
    let series = selector(M_REQUEST_TOTAL, if v4_only { V4_ONLY } else { "" });
    format!(
        "sum by ({LABEL_AGENT_ENV}, {LABEL_TRACE_STREAM}, client, server) \
         (increase({series}[{range_secs}s]))"
    )
}

/// [q_edge_pairs] with the client and connection types that tell dependencies from services.
pub fn q_edge_kinds(range_secs: i64) -> String {
    let series = selector(M_REQUEST_TOTAL, V4_ONLY);
    format!(
        "sum by ({LABEL_AGENT_ENV}, {LABEL_TRACE_STREAM}, {EDGE_BY}) \
         (increase({series}[{range_secs}s])) > 0"
    )
}

/// Failed requests on one `[env, stream, client, server]` edge; an empty value matches a
/// series without the label.
pub fn q_edge_failures(edge: [&str; 4], range_secs: i64) -> Result<String, String> {
    let [env, stream, client, server] = edge;
    let matcher = format!(
        "{},{},{},{}",
        label_eq(LABEL_AGENT_ENV, env)?,
        label_eq(LABEL_TRACE_STREAM, stream)?,
        label_eq("client", client)?,
        label_eq("server", server)?
    );
    Ok(format!(
        "sum(increase({}[{range_secs}s]))",
        selector(M_REQUEST_FAILED_TOTAL, &matcher)
    ))
}

/// The `[env, stream, client, server]` edges of a [q_edge_pairs] result that carried traffic.
pub fn edge_pairs_from(rows: &[InstantValue]) -> Vec<[String; 4]> {
    rows.iter()
        .filter(|r| count(r.sample.value) > 0.0)
        .map(|r| {
            [LABEL_AGENT_ENV, LABEL_TRACE_STREAM, "client", "server"].map(|l| r.labels.get_value(l))
        })
        .filter(|[_, _, client, server]| !client.is_empty() && !server.is_empty())
        .collect()
}

/// The `[env, stream, client, client_type, server, connection_type]` edges of a [q_edge_kinds]
/// result that carried traffic.
pub fn edge_kinds_from(rows: &[InstantValue]) -> Vec<[String; 6]> {
    let labels = [
        LABEL_AGENT_ENV,
        LABEL_TRACE_STREAM,
        "client",
        "client_type",
        "server",
        "connection_type",
    ];
    rows.iter()
        .filter(|r| count(r.sample.value) > 0.0)
        .map(|r| labels.map(|l| r.labels.get_value(l)))
        .filter(|[_, _, client, _, server, _]| !client.is_empty() && !server.is_empty())
        .collect()
}

/// On-call blast radius: every client that called `server` within the range.
pub fn q_callers(server: &str, range_secs: i64) -> Result<String, String> {
    Ok(format!(
        "sum by (client, client_type, connection_type) (increase({}[{range_secs}s]))",
        selector(M_REQUEST_TOTAL, &label_eq("server", server)?)
    ))
}

/// Reports of the host load gauge per host in the last `range_secs`, for the named hosts.
pub fn q_host_reports(hosts: &[String], range_secs: i64) -> Result<String, String> {
    let matcher = format!("{},{HOST_PRODUCER_GUARD}", label_in("host_name", hosts)?);
    Ok(format!(
        "sum by (host_name) (count_over_time({}[{range_secs}s]))",
        selector(M_HOST_LOAD, &matcher)
    ))
}

/// Whether the org has any service graph traffic in the range at all.
pub fn q_org_requests(range_secs: i64) -> String {
    format!("sum(increase({M_REQUEST_TOTAL}[{range_secs}s]))")
}

/// Sorted callers with traffic; the synthetic `user` entry and the service itself are not callers.
pub fn callers_from(rows: &[InstantValue], server: &str) -> Vec<String> {
    let mut callers: Vec<String> = rows
        .iter()
        .filter(|r| count(r.sample.value) > 0.0)
        .map(edge_identity)
        .filter(drawn)
        .filter(|(client, client_type, ..)| {
            client_type != CLIENT_TYPE_USER && !client.is_empty() && client != server
        })
        .map(|(client, ..)| client)
        .collect();
    callers.sort();
    callers.dedup();
    callers
}

/// Whether a metrics selector can name a service; a value with a control character cannot.
pub fn is_quotable(value: &str) -> bool {
    escape_label_value(value).is_ok()
}

/// Runs one instant query; the internal call carries no user, so no stream-level RBAC applies.
pub async fn instant(
    org: &str,
    query: &str,
    at_micros: i64,
) -> Result<Vec<InstantValue>, anyhow::Error> {
    let fetched = instant_fetched(org, query, (at_micros, CallerKind::Interactive), 0).await?;
    Ok(fetched.value)
}

/// [instant] with the engine's warnings, for a reader that must not act on a partial result.
/// A `timeout_secs` of 0 is the engine's default.
pub async fn instant_fetched(
    org: &str,
    query: &str,
    (at_micros, kind): (i64, CallerKind),
    timeout_secs: i64,
) -> Result<Fetched<Vec<InstantValue>>, anyhow::Error> {
    let at = (at_micros, at_micros, INSTANT_STEP_MICROS);
    let response = run_query(org, query, at, kind, timeout_secs).await?;
    let value = match response.value {
        Value::Vector(v) => v,
        Value::Instant(i) => vec![i],
        Value::None => vec![],
        other => anyhow::bail!(
            "service graph query returned {} instead of a vector: {query}",
            other.get_type()
        ),
    };
    Ok(Fetched {
        value,
        warnings: response.warnings,
    })
}

/// Runs one range query over `[start, end]` evaluated every `step` microseconds.
pub async fn range(
    org: &str,
    query: &str,
    start: i64,
    end: i64,
    step: i64,
) -> Result<Vec<RangeValue>, anyhow::Error> {
    let response = run_query(org, query, (start, end, step), CallerKind::Interactive, 0).await?;
    Ok(matrix_of(response, query)?.value)
}

/// [range] with the engine's warnings, for a reader that must not act on a partial result, and
/// the read timeout. A `timeout_secs` of 0 is the engine's default.
pub async fn range_fetched(
    org: &str,
    query: &str,
    range: (i64, i64, i64),
    timeout_secs: i64,
) -> Result<Fetched<Vec<RangeValue>>, anyhow::Error> {
    range_fetched_as(org, query, range, (CallerKind::Interactive, timeout_secs)).await
}

/// [range_fetched] for a caller that is not a request: the linker's pass runs as `Background`.
pub async fn range_fetched_as(
    org: &str,
    query: &str,
    (start, end, step): (i64, i64, i64),
    (kind, timeout_secs): (CallerKind, i64),
) -> Result<Fetched<Vec<RangeValue>>, anyhow::Error> {
    let response = run_query(org, query, (start, end, step), kind, timeout_secs).await?;
    matrix_of(response, query)
}

/// Sum of a scalar-shaped result (`sum(...)`); no rows or NaN read as zero.
pub fn scalar_sum(rows: &[InstantValue]) -> f64 {
    rows.iter().map(|r| count(r.sample.value)).sum()
}

/// Reads the current graph plus the previous same-length range for baselines, and says which
/// series it came from, with the engine's warnings of every query it ran.
pub async fn fetch_topology(
    org: &str,
    filter: &ReadFilter,
    start: i64,
    end: i64,
    quantiles: Quantiles,
) -> Result<Fetched<(TopologyInput, TopologyMeta, Source)>, anyhow::Error> {
    let warnings = Mutex::new(Vec::new());
    let value = fetch_topology_with(filter, start, end, quantiles, |q, at| {
        let warnings = &warnings;
        async move {
            let fetched = instant_fetched(org, &q, (at, CallerKind::Interactive), 0).await?;
            let mut seen = warnings.lock().unwrap_or_else(PoisonError::into_inner);
            seen.extend(fetched.warnings);
            Ok(fetched.value)
        }
    })
    .await?;
    let warnings = warnings
        .into_inner()
        .unwrap_or_else(PoisonError::into_inner);
    Ok(Fetched { value, warnings })
}

/// The quantile queries a graph read with [Quantiles::Apart] left out, narrowed to the callees
/// `servers` and the `nodes` it draws, from the series and window of that read.
pub async fn fetch_latency(
    org: &str,
    filter: &ReadFilter,
    names: (&[String], &[String]),
    window: (i64, i64),
    (source, max_names): (Source, usize),
) -> LatencyRead {
    let run = |q: String, at: i64| async move {
        instant_fetched(org, &q, (at, CallerKind::Interactive), 0).await
    };
    fetch_latency_with(filter, names, window, (source, max_names), run).await
}

/// Adds a latency read's degraded queries in the order a single read lists them.
pub fn merge_degraded(degraded: &mut Vec<String>, latency: Vec<String>) {
    degraded.extend(latency);
    degraded.sort_by_key(|name| PLAN_NAMES.iter().position(|n| n == name));
}

#[cfg(any(feature = "enterprise", test))]
pub(in crate::traces::service_graph) fn service_identity_complete(
    meta: &TopologyMeta,
    warnings: &[String],
) -> bool {
    warnings.is_empty()
        && !meta
            .degraded
            .iter()
            .any(|name| name == PLAN_NAMES[IDX_SERVER_COUNT])
}

/// The edges touching `services` that carried calls in the day before `at`, from `source`'s
/// series. Past `budget.max_series` rows it fails with [TooManySeries].
pub async fn fetch_neighbourhood(
    org: &str,
    filter: &ReadFilter,
    services: &[String],
    at: i64,
    (source, budget): (Source, ReadBudget),
) -> Result<Fetched<Vec<MetricEdge>>, anyhow::Error> {
    let run = |q: String| async move {
        instant_fetched(org, &q, (at, CallerKind::Interactive), budget.timeout_secs).await
    };
    fetch_neighbourhood_with(filter, services, (source, budget.max_series), run).await
}

/// Calls and failed calls per slice of the v4 edges touching `services`, read on background
/// queriers. Past `budget.max_series` series it fails with [TooManySeries].
pub async fn fetch_edge_slices(
    org: &str,
    filter: &ReadFilter,
    services: &[String],
    grid: Grid,
    budget: ReadBudget,
) -> Result<Fetched<EdgeSlices>, anyhow::Error> {
    let run = |q: String| async move {
        let range = (grid.start, grid.end(), SLICE_MICROS);
        range_background(org, &q, range, budget.timeout_secs).await
    };
    fetch_edge_slices_with(filter, services, (grid, budget.max_series), run).await
}

/// [range] past the result cache, which would keep the zeros of slices the rollup has not
/// written yet.
async fn range_background(
    org: &str,
    query: &str,
    range: (i64, i64, i64),
    timeout_secs: i64,
) -> Result<Fetched<Vec<RangeValue>>, anyhow::Error> {
    let response = run_query(org, query, range, CallerKind::Background, timeout_secs).await?;
    matrix_of(response, query)
}

fn matrix_of(
    response: promql_service::search::SearchResponse,
    query: &str,
) -> Result<Fetched<Vec<RangeValue>>, anyhow::Error> {
    let value = match response.value {
        Value::Matrix(m) => m,
        Value::Range(r) => vec![r],
        Value::None => vec![],
        other => anyhow::bail!(
            "service graph query returned {} instead of a matrix: {query}",
            other.get_type()
        ),
    };
    Ok(Fetched {
        value,
        warnings: response.warnings,
    })
}

async fn fetch_neighbourhood_with<F, Fut>(
    filter: &ReadFilter,
    services: &[String],
    (source, max_series): (Source, usize),
    run: F,
) -> Result<Fetched<Vec<MetricEdge>>, anyhow::Error>
where
    F: Fn(String) -> Fut,
    Fut: Future<Output = Result<Fetched<Vec<InstantValue>>, anyhow::Error>>,
{
    let queries =
        q_neighbourhood(filter, services, source == Source::V4).map_err(anyhow::Error::msg)?;
    let Fetched {
        value: mut rows,
        warnings,
    } = run_all(&queries, run).await?;
    ensure_series(rows.len(), max_series)?;
    if let Some(env) = filter.agent_env.as_deref() {
        rows.retain(|r| in_env(r, env));
    }
    Ok(Fetched {
        value: neighbourhood_edges(&rows),
        warnings,
    })
}

async fn fetch_edge_slices_with<F, Fut>(
    filter: &ReadFilter,
    services: &[String],
    (grid, max_series): (Grid, usize),
    run: F,
) -> Result<Fetched<EdgeSlices>, anyhow::Error>
where
    F: Fn(String) -> Fut,
    Fut: Future<Output = Result<Fetched<Vec<RangeValue>>, anyhow::Error>>,
{
    let queries = |metric| q_edge_slices(metric, filter, services).map_err(anyhow::Error::msg);
    let (calls_queries, failed_queries) =
        (queries(M_REQUEST_TOTAL)?, queries(M_REQUEST_FAILED_TOTAL)?);
    let (calls, failed) = futures::future::join(
        run_all(&calls_queries, &run),
        run_all(&failed_queries, &run),
    )
    .await;
    let (calls, failed) = (calls?, failed?);
    ensure_series(calls.value.len() + failed.value.len(), max_series)?;
    let env = filter.agent_env.as_deref();
    let (edges, entries) = edge_series_from(calls.value, &grid, env);
    Ok(Fetched {
        value: EdgeSlices {
            grid,
            calls: edges,
            failed: edge_series_from(failed.value, &grid, env).0,
            entries,
        },
        warnings: [calls.warnings, failed.warnings].concat(),
    })
}

fn ensure_series(rows: usize, max: usize) -> Result<(), TooManySeries> {
    if rows > max {
        return Err(TooManySeries(rows));
    }
    Ok(())
}

/// Runs every query to completion, so none is dropped mid-search, then joins their rows.
async fn run_all<T, F, Fut>(queries: &[String], run: F) -> Result<Fetched<Vec<T>>, anyhow::Error>
where
    F: Fn(String) -> Fut,
    Fut: Future<Output = Result<Fetched<Vec<T>>, anyhow::Error>>,
{
    let mut joined = Fetched {
        value: vec![],
        warnings: vec![],
    };
    for result in futures::future::join_all(queries.iter().cloned().map(run)).await {
        let fetched = result?;
        joined.value.extend(fetched.value);
        joined.warnings.extend(fetched.warnings);
    }
    Ok(joined)
}

async fn fetch_topology_with<F, Fut>(
    filter: &ReadFilter,
    start: i64,
    end: i64,
    quantiles: Quantiles,
    run: F,
) -> Result<(TopologyInput, TopologyMeta, Source), anyhow::Error>
where
    F: Fn(String, i64) -> Fut,
    Fut: Future<Output = Result<Vec<InstantValue>, anyhow::Error>>,
{
    let range_ms = range_ms_of(start, end);
    let plan = |v4_only| {
        plan_queries(filter, v4_only, range_ms, (start, end), quantiles).map_err(anyhow::Error::msg)
    };
    let mut source = Source::V4;
    let mut results = expand_quantiles(run_plan(&plan(true)?, &run).await);
    if filter.reads_every_stream() && no_v4_output(&results) {
        source = Source::Collector;
        results = expand_quantiles(run_plan(&plan(false)?, &run).await);
    }
    let (results, degraded) = settle_plan(results)?;
    let (mut input, mut meta) = assemble(results, filter.agent_env.as_deref())?;
    if degraded.iter().any(|d| d == PLAN_NAMES[IDX_SERVER_FAILED]) {
        input.nodes.iter_mut().for_each(|n| n.errors_server = None);
    }
    meta.degraded = degraded;
    Ok((input, meta, source))
}

/// Every query of [latency_plan] runs to its end, as in [run_plan].
async fn fetch_latency_with<F, Fut>(
    filter: &ReadFilter,
    names: (&[String], &[String]),
    window: (i64, i64),
    (source, max_names): (Source, usize),
    run: F,
) -> LatencyRead
where
    F: Fn(String, i64) -> Fut,
    Fut: Future<Output = Result<Fetched<Vec<InstantValue>>, anyhow::Error>>,
{
    let plan = match latency_plan(filter, source == Source::V4, names, window, max_names) {
        Ok(plan) => plan,
        Err(e) => {
            log::warn!("[ServiceGraph] v4 latency read: queries not built, read as empty: {e}");
            let degraded = QUANTILE_GROUPS.iter().flat_map(|g| quantile_names(*g));
            return LatencyRead {
                value: Latencies::default(),
                degraded: degraded.map(|n| n.to_string()).collect(),
            };
        }
    };
    let run = &run;
    let results = futures::future::join_all(plan.iter().map(|planned| async move {
        match planned {
            Some((q, at)) => Some(run(q.clone(), *at).await),
            None => None,
        }
    }))
    .await;
    let env = filter.agent_env.as_deref();
    let mut degraded = vec![];
    let mut slots: [[Vec<InstantValue>; 3]; 3] = Default::default();
    for ((group, result), slot) in QUANTILE_GROUPS.into_iter().zip(results).zip(&mut slots) {
        let Some(mut rows) = settle_latency(group, result, &mut degraded) else {
            continue;
        };
        if let Some(env) = env.filter(|_| IDX_EDGE_FAMILY.contains(&group)) {
            rows.retain(|r| in_env(r, env));
        }
        *slot = split_rows(rows);
    }
    let [client, server, baseline] = slots;
    LatencyRead {
        value: Latencies {
            edges: quantile_map(&client, edge_identity),
            servers: quantile_map(&server, |r| r.labels.get_value("server")),
            baselines: assemble_baselines(&baseline),
        },
        degraded,
    }
}

/// A failed query reads as empty and a partial one keeps its rows; both name their slots degraded.
fn settle_latency(
    group: usize,
    result: Option<Result<Fetched<Vec<InstantValue>>, anyhow::Error>>,
    degraded: &mut Vec<String>,
) -> Option<Vec<InstantValue>> {
    let names = quantile_names(group);
    let (rows, problem) = match result? {
        Ok(fetched) if fetched.warnings.is_empty() => return Some(fetched.value),
        Ok(fetched) => (
            Some(fetched.value),
            format!("partial: {:?}", fetched.warnings),
        ),
        Err(e) => (None, format!("failed, read as empty: {e}")),
    };
    log::warn!(
        "[ServiceGraph] v4 latency read: {} query {problem}",
        names[0]
    );
    degraded.extend(names.iter().map(|n| n.to_string()));
    rows
}

/// The [PLAN_NAMES] of the slots one quantiles query fills.
fn quantile_names(group: usize) -> &'static [&'static str] {
    &PLAN_NAMES[group..group + QUANTILES.len()]
}

/// Range selectors are left-open; +1ms keeps the `start` sample, not a baseline 1ms before it.
fn range_ms_of(start: i64, end: i64) -> i64 {
    (end.saturating_sub(start) / 1_000).max(1_000) + 1
}

/// Never drops a running search: its task and search-server registration would leak. A query
/// left out of the plan reads as empty.
async fn run_plan<F, Fut>(
    plan: &[Option<(String, i64)>],
    run: &F,
) -> Vec<Result<Vec<InstantValue>, anyhow::Error>>
where
    F: Fn(String, i64) -> Fut,
    Fut: Future<Output = Result<Vec<InstantValue>, anyhow::Error>>,
{
    futures::future::join_all(plan.iter().map(|planned| async move {
        match planned {
            Some((q, at)) => run(q.clone(), *at).await,
            None => Ok(vec![]),
        }
    }))
    .await
}

/// Only the edge counts are load-bearing; any other failed query is read as empty and reported.
fn settle_plan(
    results: Vec<Result<Vec<InstantValue>, anyhow::Error>>,
) -> Result<(Vec<Vec<InstantValue>>, Vec<String>), anyhow::Error> {
    let mut degraded = vec![];
    let mut settled = Vec::with_capacity(results.len());
    for (i, r) in results.into_iter().enumerate() {
        let name = PLAN_NAMES.get(i).copied().unwrap_or("query");
        match r {
            Ok(rows) => settled.push(rows),
            Err(e) if i == IDX_REQUESTS || i == IDX_FAILED => {
                return Err(anyhow::anyhow!("{name} query failed: {e}"));
            }
            Err(e) => {
                log::warn!("[ServiceGraph] v4 read: {name} query failed, read as empty: {e}");
                degraded.push(name.to_string());
                settled.push(vec![]);
            }
        }
    }
    Ok((settled, degraded))
}

/// Lays each `histogram_quantiles` result out as one result per quantile, in `assemble` order.
fn expand_quantiles(
    issued: Vec<Result<Vec<InstantValue>, anyhow::Error>>,
) -> Vec<Result<Vec<InstantValue>, anyhow::Error>> {
    let mut expanded = Vec::with_capacity(issued.len() + 2 * QUANTILE_GROUPS.len());
    for r in issued {
        if QUANTILE_GROUPS.contains(&expanded.len()) {
            expanded.extend(split_quantiles(r));
        } else {
            expanded.push(r);
        }
    }
    expanded
}

/// Rows lose the `quantile` label so they match what one `histogram_quantile` per φ returned.
fn split_quantiles(
    r: Result<Vec<InstantValue>, anyhow::Error>,
) -> [Result<Vec<InstantValue>, anyhow::Error>; 3] {
    match r {
        Ok(rows) => split_rows(rows).map(Ok),
        Err(e) => {
            let msg = e.to_string();
            std::array::from_fn(|_| Err(anyhow::anyhow!("{msg}")))
        }
    }
}

/// One slot per φ of [QUANTILES]; a row of another φ is dropped.
fn split_rows(rows: Vec<InstantValue>) -> [Vec<InstantValue>; 3] {
    let mut slots: [Vec<InstantValue>; 3] = Default::default();
    for mut row in rows {
        let phi = row.labels.get_value(LABEL_QUANTILE).parse::<f64>().ok();
        let Some(slot) = QUANTILES.iter().position(|q| Some(*q) == phi) else {
            continue;
        };
        row.labels.retain(|l| l.name != LABEL_QUANTILE);
        slots[slot].push(row);
    }
    slots
}

/// No v4 edges and no processed mark: whatever graph the org has came from a collector connector.
fn no_v4_output(results: &[Result<Vec<InstantValue>, anyhow::Error>]) -> bool {
    [IDX_REQUESTS, IDX_PROCESSED]
        .iter()
        .all(|&i| matches!(results.get(i), Some(Ok(rows)) if rows.is_empty()))
}

/// Query text and evaluation time, none for a query left out; [expand_quantiles] turns the
/// results into `assemble` order.
fn plan_queries(
    filter: &ReadFilter,
    v4_only: bool,
    range_ms: i64,
    (start, end): (i64, i64),
    quantiles: Quantiles,
) -> Result<Vec<Option<(String, i64)>>, String> {
    let e = &filter.edge_matcher(v4_only)?;
    let n = &filter.node_matcher(v4_only)?;
    let org = &filter.org_matcher(v4_only)?.unwrap_or_default();
    let by_env = filter.agent_env.is_some();
    let quantile = |q: String, at: i64| (quantiles == Quantiles::Read).then_some((q, at));
    let mut plan = Vec::with_capacity(PLAN_LEN_FILTERED);
    plan.push(Some((q_requests(e, by_env, range_ms), end)));
    plan.push(Some((q_failed(e, by_env, range_ms), end)));
    plan.push(quantile(q_client_quantiles(e, by_env, range_ms), end));
    plan.push(quantile(q_server_quantiles(n, range_ms), end));
    plan.push(Some((q_server_count(n, range_ms), end)));
    plan.push(Some((q_server_failed(n, range_ms), end)));
    plan.push(Some((q_unresolved(n, range_ms), end)));
    plan.push(Some((q_processed(n), end)));
    plan.push(Some((q_instances(e, by_env, range_ms), end)));
    plan.push(quantile(q_client_quantiles(e, by_env, range_ms), start));
    if !filter.is_empty() {
        plan.push(Some((q_org_inbound(org, range_ms), end)));
        plan.push(Some((q_org_server_count(org, range_ms), end)));
    }
    Ok(plan)
}

/// The client, server and previous-range client quantile queries, in [QUANTILE_GROUPS] order,
/// narrowed by `server`: the client ones to `servers`, the server one to `nodes`.
fn latency_plan(
    filter: &ReadFilter,
    v4_only: bool,
    (servers, nodes): (&[String], &[String]),
    (start, end): (i64, i64),
    max_names: usize,
) -> Result<[Option<(String, i64)>; 3], String> {
    let range_ms = range_ms_of(start, end);
    let by_env = filter.agent_env.is_some();
    let client = server_narrowed(&filter.edge_matcher(v4_only)?, servers, max_names)?
        .map(|m| q_client_quantiles(&m, by_env, range_ms));
    let server = server_narrowed(&filter.node_matcher(v4_only)?, nodes, max_names)?
        .map(|m| q_server_quantiles(&m, range_ms));
    Ok([
        client.clone().map(|q| (q, end)),
        server.map(|q| (q, end)),
        client.map(|q| (q, start)),
    ])
}

/// `base` narrowed to series whose `server` is one of `names`; none to read without a name, and
/// not narrowed past `max` names.
fn server_narrowed(base: &str, names: &[String], max: usize) -> Result<Option<String>, String> {
    match names.len() {
        0 => Ok(None),
        n if n > max => Ok(Some(base.to_string())),
        _ => Ok(Some(join_matchers(base, &label_in("server", names)?))),
    }
}

/// Joins the results of `plan_queries` (same order) into the topology input.
fn assemble(
    mut results: Vec<Vec<InstantValue>>,
    agent_env: Option<&str>,
) -> Result<(TopologyInput, TopologyMeta), anyhow::Error> {
    let filtered = match results.len() {
        PLAN_LEN_UNFILTERED => false,
        PLAN_LEN_FILTERED => true,
        n => anyhow::bail!(
            "service graph read: {n} results for a plan of {PLAN_LEN_UNFILTERED} or {PLAN_LEN_FILTERED}"
        ),
    };
    if let Some(env) = agent_env {
        scope_to_env(&mut results, env);
    }
    let (edges, collector_unresolved) = assemble_edges(&results);
    let nodes = assemble_nodes(&results);
    let (org_inbound, org_requests_server) = if filtered {
        (
            count_map(&inbound_rows(&results[IDX_ORG_INBOUND])),
            count_map(&label_rows(&results[IDX_ORG_SERVER_COUNT], "server")),
        )
    } else {
        org_maps_from(&edges, &nodes)
    };
    let mut unresolved = unresolved_counts(&results[IDX_UNRESOLVED]);
    unresolved.no_peer += collector_unresolved;
    let meta = TopologyMeta {
        source: "v4".to_string(),
        processed_up_to: processed_up_to(&results[IDX_PROCESSED]),
        unresolved,
        degraded: vec![],
        ..Default::default()
    };
    let input = TopologyInput {
        edges,
        nodes,
        baselines: assemble_baselines(&results[IDX_BASELINE_Q..IDX_BASELINE_Q + QUANTILES.len()]),
        org_inbound,
        org_requests_server,
        instances: count_map(&label_rows(&results[IDX_INSTANCES], "server")),
        node_only_services: agent_env.is_none(),
    };
    Ok((input, meta))
}

/// A `timeout_secs` of 0 is the engine's default.
async fn run_query(
    org: &str,
    query: &str,
    (start, end, step): (i64, i64, i64),
    kind: CallerKind,
    timeout_secs: i64,
) -> Result<promql_service::search::SearchResponse, anyhow::Error> {
    let req = promql_service::MetricsQueryRequest {
        query: query.to_string(),
        start,
        end,
        step,
        query_exemplars: false,
        use_cache: None,
        search_type: Some(config::meta::search::SearchEventType::Other),
        search_event_context: None,
        regions: vec![],
        clusters: vec![],
    };
    #[cfg(not(feature = "enterprise"))]
    let is_super_cluster = false;
    #[cfg(feature = "enterprise")]
    let is_super_cluster = o2_enterprise::enterprise::common::config::get_config()
        .super_cluster
        .enabled;
    let trace_id = config::ider::generate_trace_id();
    let caller = ("", timeout_secs, is_super_cluster);
    Ok(promql_service::search::search_with(&trace_id, org, &req, caller, kind).await?)
}

/// PromQL string-literal escaping; control characters other than newline are refused.
fn escape_label_value(v: &str) -> Result<String, String> {
    let mut out = String::with_capacity(v.len());
    for c in v.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            c if c.is_control() => return Err(format!("control character {c:?} in label value")),
            c => out.push(c),
        }
    }
    Ok(out)
}

pub(super) fn label_eq(label: &str, value: &str) -> Result<String, String> {
    Ok(format!("{label}=\"{}\"", escape_label_value(value)?))
}

pub(super) fn selector(metric: &str, matcher: &str) -> String {
    if matcher.is_empty() {
        metric.to_string()
    } else {
        format!("{metric}{{{matcher}}}")
    }
}

/// `trace_stream` matcher for a reader limited to `visible`; `None` reads every v4 series.
pub(super) fn visible_matcher(
    visible: Option<&[String]>,
    v4_only: bool,
) -> Result<Option<String>, String> {
    match visible {
        Some(streams) => label_in(LABEL_TRACE_STREAM, streams).map(Some),
        None => Ok(v4_only.then(|| V4_ONLY.to_string())),
    }
}

fn label_in(label: &str, values: &[String]) -> Result<String, String> {
    label_regex(label, "=~", values)
}

/// An empty set is refused: `=~""` would match the unlabelled collector series.
fn label_regex(label: &str, op: &str, values: &[String]) -> Result<String, String> {
    if values.is_empty() {
        return Err(format!("no {label} value to match"));
    }
    let alternation = values
        .iter()
        .map(|v| regex::escape(v))
        .collect::<Vec<_>>()
        .join("|");
    Ok(format!(
        "{label}{op}\"{}\"",
        escape_label_value(&alternation)?
    ))
}

fn edge_by(by_env: bool) -> &'static str {
    if by_env { EDGE_BY_ENV } else { EDGE_BY }
}

/// A bare `<n>ms` range stops parsing past `u32::MAX` ms (~49 days); larger units do not.
fn range_selector(range_ms: i64) -> String {
    display_duration(&Duration::from_millis(range_ms.unsigned_abs()))
}

/// Grouped by `trace_stream` too so the per-stream split can pick a node's stream.
fn q_requests(edge_matcher: &str, by_env: bool, range_ms: i64) -> String {
    let range = range_selector(range_ms);
    format!(
        "sum by ({}, {LABEL_TRACE_STREAM}) (increase({}[{range}]))",
        edge_by(by_env),
        selector(M_REQUEST_TOTAL, edge_matcher)
    )
}

fn q_failed(edge_matcher: &str, by_env: bool, range_ms: i64) -> String {
    let range = range_selector(range_ms);
    format!(
        "sum by ({}) (increase({}[{range}]))",
        edge_by(by_env),
        selector(M_REQUEST_FAILED_TOTAL, edge_matcher)
    )
}

/// Every φ of [QUANTILES] from one scan of the buckets, each row labelled `quantile="<φ>"`.
fn quantiles_of(buckets: &str) -> String {
    let phis = QUANTILES.map(|q| q.to_string()).join(", ");
    format!("histogram_quantiles({buckets}, \"{LABEL_QUANTILE}\", {phis})")
}

fn q_client_quantiles(edge_matcher: &str, by_env: bool, range_ms: i64) -> String {
    let range = range_selector(range_ms);
    quantiles_of(&format!(
        "sum by (le, {}) (rate({}[{range}]))",
        edge_by(by_env),
        selector(&format!("{M_CLIENT_SECONDS}_bucket"), edge_matcher)
    ))
}

fn q_server_quantiles(node_matcher: &str, range_ms: i64) -> String {
    let range = range_selector(range_ms);
    quantiles_of(&format!(
        "sum by (le, server) (rate({}[{range}]))",
        selector(&format!("{M_SERVER_SECONDS}_bucket"), node_matcher)
    ))
}

fn q_server_count(node_matcher: &str, range_ms: i64) -> String {
    let range = range_selector(range_ms);
    format!(
        "sum by (server, {LABEL_TRACE_STREAM}) (increase({}[{range}]))",
        selector(&format!("{M_SERVER_SECONDS}_count"), node_matcher)
    )
}

fn q_server_failed(node_matcher: &str, range_ms: i64) -> String {
    let range = range_selector(range_ms);
    format!(
        "sum by (server) (increase({}[{range}]))",
        selector(M_SERVER_FAILED_TOTAL, node_matcher)
    )
}

fn q_unresolved(node_matcher: &str, range_ms: i64) -> String {
    let range = range_selector(range_ms);
    format!(
        "sum by (reason) (increase({}[{range}]))",
        selector(M_UNRESOLVED_TOTAL, node_matcher)
    )
}

fn q_processed(node_matcher: &str) -> String {
    format!(
        "max({})",
        selector(PROCESSED_TIMESTAMP_STREAM, node_matcher)
    )
}

/// The gauge's `server` is the agent of the Q4 edge it rides on.
fn q_instances(edge_matcher: &str, by_env: bool, range_ms: i64) -> String {
    let range = range_selector(range_ms);
    let by = if by_env {
        "server, agent_env"
    } else {
        "server"
    };
    format!(
        "sum by ({by}) (max_over_time({}[{range}]))",
        selector(M_AGENT_INSTANCES, edge_matcher)
    )
}

/// Grouped, not matched: the writer omits an empty `connection_type` and `=""` skips null rows.
fn q_org_inbound(org_matcher: &str, range_ms: i64) -> String {
    let range = range_selector(range_ms);
    format!(
        "sum by (server, connection_type) (increase({}[{range}]))",
        selector(M_REQUEST_TOTAL, org_matcher)
    )
}

fn q_org_server_count(org_matcher: &str, range_ms: i64) -> String {
    let range = range_selector(range_ms);
    format!(
        "sum by (server) (increase({}[{range}]))",
        selector(&format!("{M_SERVER_SECONDS}_count"), org_matcher)
    )
}

/// One query per side: a selector cannot match client or server.
fn q_edge_slices(
    metric: &str,
    filter: &ReadFilter,
    services: &[String],
) -> Result<Vec<String>, String> {
    let sides = narrowed_sides(&filter.edge_matcher(true)?, services)?;
    Ok(sides
        .iter()
        .map(|m| {
            format!(
                "sum by ({SLICE_EDGE_BY}) (increase({}[{SLICE_RANGE}]))",
                selector(metric, m)
            )
        })
        .collect())
}

/// The live read's request counts over the day before the view's end, one query per side. After
/// a fallback the live read saw no v4 edges, so neither does its neighbourhood.
fn q_neighbourhood(
    filter: &ReadFilter,
    services: &[String],
    v4_only: bool,
) -> Result<Vec<String>, String> {
    let edges = filter.edge_matcher(v4_only)?;
    let base = if v4_only {
        edges
    } else {
        join_matchers(&edges, COLLECTOR_ONLY)
    };
    let sides = narrowed_sides(&base, services)?;
    let by_env = filter.agent_env.is_some();
    Ok(sides
        .iter()
        .map(|m| q_requests(m, by_env, NEIGHBOURHOOD_RANGE_MS))
        .collect())
}

/// `base` narrowed to edges whose client is one of `services`, then to the rest whose server is,
/// so an edge with both ends in `services` is read once.
fn narrowed_sides(base: &str, services: &[String]) -> Result<[String; 2], String> {
    let server_side = format!(
        "{},{}",
        label_in("server", services)?,
        label_regex("client", "!~", services)?
    );
    Ok([
        join_matchers(base, &label_in("client", services)?),
        join_matchers(base, &server_side),
    ])
}

fn join_matchers(a: &str, b: &str) -> String {
    if a.is_empty() {
        b.to_string()
    } else {
        format!("{a},{b}")
    }
}

/// Rounded call counts per slice; a point the engine left out is no calls.
fn dense(samples: Vec<Sample>, grid: &Grid) -> Vec<f64> {
    let mut slices = vec![0.0; grid.len];
    for s in samples {
        if let Some(i) = grid.index_of(s.timestamp) {
            slices[i] = count(s.value).round().max(0.0);
        }
    }
    slices
}

/// One series per `(trace_stream, agent_env, client, server)`, its client types summed, then the
/// entry traffic apart: a real service named like the entry client would share its key.
fn edge_series_from(
    rows: Vec<RangeValue>,
    grid: &Grid,
    env: Option<&str>,
) -> (Vec<EdgeSeries>, Vec<EdgeSeries>) {
    let mut edges: BTreeMap<EdgeKey, BTreeMap<String, Vec<f64>>> = BTreeMap::new();
    let mut entries: BTreeMap<EdgeKey, BTreeMap<String, Vec<f64>>> = BTreeMap::new();
    for row in rows {
        let (client, client_type, server, _) = identity_of(&row.labels);
        let agent_env = row.labels.get_value(LABEL_AGENT_ENV);
        if server.is_empty() || client.is_empty() || env.is_some_and(|e| e != agent_env) {
            continue;
        }
        let keys = if client_type == CLIENT_TYPE_USER {
            &mut entries
        } else {
            &mut edges
        };
        let key = EdgeKey {
            trace_stream: row.labels.get_value(LABEL_TRACE_STREAM),
            agent_env,
            client,
            server,
        };
        keys.entry(key)
            .or_default()
            .insert(client_type, dense(row.samples, grid));
    }
    let series = |keys: BTreeMap<EdgeKey, BTreeMap<String, Vec<f64>>>| -> Vec<EdgeSeries> {
        keys.into_iter()
            .map(|(key, variants)| merge_variants(key, variants, grid))
            .collect()
    };
    (series(edges), series(entries))
}

fn merge_variants(key: EdgeKey, variants: BTreeMap<String, Vec<f64>>, grid: &Grid) -> EdgeSeries {
    let mut variants = variants.into_values();
    let mut calls = variants.next().unwrap_or_else(|| vec![0.0; grid.len]);
    for v in variants {
        calls.iter_mut().zip(&v).for_each(|(sum, c)| *sum += c);
    }
    EdgeSeries { key, calls }
}

/// One edge per identity; a series read twice counts once.
fn neighbourhood_edges(rows: &[InstantValue]) -> Vec<MetricEdge> {
    let series: BTreeMap<(EdgeIdentity, String), f64> = edge_stream_rows(rows)
        .into_iter()
        .filter(|(id, ..)| drawn(id))
        .map(|(id, stream, v)| ((id, stream), count(v)))
        .collect();
    let mut edges: BTreeMap<EdgeIdentity, MetricEdge> = BTreeMap::new();
    for ((id, stream), v) in series {
        let e = edges.entry(id).or_default();
        e.requests += v;
        add_stream(&mut e.streams, stream, v);
    }
    edges
        .into_iter()
        .map(
            |((client, client_type, server, connection_type), e)| MetricEdge {
                client,
                client_type,
                server,
                connection_type,
                ..e
            },
        )
        .collect()
}

fn edge_rows(rows: &[InstantValue]) -> Vec<(EdgeIdentity, f64)> {
    rows.iter()
        .map(|r| (edge_identity(r), r.sample.value))
        .collect()
}

fn edge_stream_rows(rows: &[InstantValue]) -> Vec<(EdgeIdentity, String, f64)> {
    rows.iter()
        .map(|r| {
            (
                edge_identity(r),
                r.labels.get_value(LABEL_TRACE_STREAM),
                r.sample.value,
            )
        })
        .collect()
}

fn server_stream_rows(rows: &[InstantValue]) -> Vec<(String, String, f64)> {
    rows.iter()
        .map(|r| {
            (
                r.labels.get_value("server"),
                r.labels.get_value(LABEL_TRACE_STREAM),
                r.sample.value,
            )
        })
        .collect()
}

/// Instrumented inbound per server from `q_org_inbound` rows; a missing label reads as "".
fn inbound_rows(rows: &[InstantValue]) -> Vec<(String, f64)> {
    rows.iter()
        .filter(|r| r.labels.get_value("connection_type").is_empty())
        .map(|r| (r.labels.get_value("server"), r.sample.value))
        .collect()
}

fn label_rows(rows: &[InstantValue], label: &str) -> Vec<(String, f64)> {
    rows.iter()
        .map(|r| (r.labels.get_value(label), r.sample.value))
        .collect()
}

/// A collector `user` virtual node is our entry edge; other virtual-node edges stay marked to be
/// dropped.
fn edge_identity(r: &InstantValue) -> EdgeIdentity {
    identity_of(&r.labels)
}

fn identity_of(l: &Labels) -> EdgeIdentity {
    let client = l.get_value("client");
    let connection_type = l.get_value("connection_type");
    if connection_type == COLLECTOR_VIRTUAL_NODE && client == CLIENT_USER {
        return (
            client,
            CLIENT_TYPE_USER.to_string(),
            l.get_value("server"),
            String::new(),
        );
    }
    (
        client,
        l.get_value("client_type"),
        l.get_value("server"),
        connection_type,
    )
}

/// The collector's `virtual_node` edges that `edge_identity` did not map are unresolved, not drawn.
fn drawn(id: &EdgeIdentity) -> bool {
    id.3 != COLLECTOR_VIRTUAL_NODE
}

/// A counter value; the engine yields NaN for an empty range, which is "no requests".
pub(crate) fn count(v: f64) -> f64 {
    if v.is_finite() { v } else { 0.0 }
}

/// Quantile seconds to whole nanoseconds; NaN means the histogram had no samples.
pub(super) fn secs_to_ns(v: f64) -> Option<u64> {
    v.is_finite().then(|| (v * 1e9).round() as u64)
}

/// The engine skips a matcher on a label the stream never stored, so the filter is re-applied here.
fn scope_to_env(results: &mut [Vec<InstantValue>], env: &str) {
    for idx in IDX_EDGE_FAMILY {
        results[idx].retain(|r| in_env(r, env));
    }
}

fn in_env(r: &InstantValue, env: &str) -> bool {
    r.labels
        .iter()
        .find(|l| l.name == LABEL_AGENT_ENV)
        .map_or("", |l| l.value.as_str())
        == env
}

fn count_map(rows: &[(String, f64)]) -> HashMap<String, f64> {
    let mut m: HashMap<String, f64> = HashMap::new();
    for (k, v) in rows {
        *m.entry(k.clone()).or_default() += count(*v);
    }
    m
}

/// A series without a `trace_stream` label has no stream to link to, so it adds none.
fn add_stream(streams: &mut Vec<(String, f64)>, stream: String, v: f64) {
    if stream.is_empty() {
        return;
    }
    match streams.iter_mut().find(|(s, _)| *s == stream) {
        Some((_, total)) => *total += v,
        None => streams.push((stream, v)),
    }
}

/// Without a filter the org-scope operands are the filtered rows themselves.
fn org_maps_from(
    edges: &[MetricEdge],
    nodes: &[MetricNode],
) -> (HashMap<String, f64>, HashMap<String, f64>) {
    let mut inbound: HashMap<String, f64> = HashMap::new();
    for e in edges.iter().filter(|e| e.connection_type.is_empty()) {
        *inbound.entry(e.server.clone()).or_default() += e.requests;
    }
    let servers = nodes
        .iter()
        .map(|n| (n.server.clone(), n.requests_server))
        .collect();
    (inbound, servers)
}

/// Counts create the edge; a quantile row without a count row is ignored.
/// Edges plus the requests of collector edges to `unknown`, which have no server to draw.
fn assemble_edges(results: &[Vec<InstantValue>]) -> (Vec<MetricEdge>, u64) {
    let mut edges: BTreeMap<EdgeIdentity, MetricEdge> = BTreeMap::new();
    for (id, stream, v) in edge_stream_rows(&results[IDX_REQUESTS]) {
        let e = edges.entry(id).or_default();
        e.requests += count(v);
        add_stream(&mut e.streams, stream, count(v));
    }
    for (id, v) in edge_rows(&results[IDX_FAILED]) {
        edges.entry(id).or_default().errors += count(v);
    }
    for (i, pick) in EDGE_QUANTILE_SLOTS.into_iter().enumerate() {
        for (id, v) in edge_rows(&results[IDX_CLIENT_Q + i]) {
            if let Some(e) = edges.get_mut(&id) {
                *pick(e) = secs_to_ns(v);
            }
        }
    }
    let mut unresolved = 0.0;
    let edges = edges
        .into_iter()
        .filter(|(id, e)| {
            if !drawn(id) {
                unresolved += e.requests;
            }
            drawn(id)
        })
        .map(|((client, client_type, server, connection_type), mut e)| {
            e.streams.sort_by(|a, b| a.0.cmp(&b.0));
            MetricEdge {
                client,
                client_type,
                server,
                connection_type,
                ..e
            }
        })
        .collect();
    (edges, unresolved.round() as u64)
}

fn assemble_nodes(results: &[Vec<InstantValue>]) -> Vec<MetricNode> {
    let mut nodes: BTreeMap<String, MetricNode> = BTreeMap::new();
    for (server, stream, v) in server_stream_rows(&results[IDX_SERVER_COUNT]) {
        let n = nodes.entry(server).or_default();
        n.requests_server += count(v);
        add_stream(&mut n.streams, stream, count(v));
    }
    // Written with every node sample, so a missing series predates the counter.
    for (server, v) in label_rows(&results[IDX_SERVER_FAILED], "server") {
        if let Some(n) = nodes.get_mut(&server) {
            *n.errors_server.get_or_insert(0.0) += count(v);
        }
    }
    for (i, pick) in NODE_QUANTILE_SLOTS.into_iter().enumerate() {
        for (server, v) in label_rows(&results[IDX_SERVER_Q + i], "server") {
            if let Some(n) = nodes.get_mut(&server) {
                *pick(n) = secs_to_ns(v);
            }
        }
    }
    nodes
        .into_iter()
        .map(|(server, mut n)| {
            n.streams.sort_by(|a, b| a.0.cmp(&b.0));
            MetricNode { server, ..n }
        })
        .collect()
}

/// A baseline needs all three quantiles; a partially NaN histogram yields none.
fn assemble_baselines(slots: &[Vec<InstantValue>]) -> HashMap<EdgeIdentity, (u64, u64, u64)> {
    quantile_map(slots, edge_identity)
        .into_iter()
        .filter_map(|(id, q)| Some((id, (q[0]?, q[1]?, q[2]?))))
        .collect()
}

/// Each row key's value per φ, one slot per φ of [QUANTILES]; a later row of a key wins.
fn quantile_map<K: Eq + std::hash::Hash>(
    slots: &[Vec<InstantValue>],
    key: impl Fn(&InstantValue) -> K,
) -> HashMap<K, [Option<u64>; 3]> {
    let mut acc: HashMap<K, [Option<u64>; 3]> = HashMap::new();
    for (i, rows) in slots.iter().take(QUANTILES.len()).enumerate() {
        for r in rows {
            acc.entry(key(r)).or_default()[i] = secs_to_ns(r.sample.value);
        }
    }
    acc
}

fn processed_up_to(rows: &[InstantValue]) -> Option<i64> {
    rows.iter()
        .map(|r| r.sample.value)
        .filter(|v| v.is_finite())
        .reduce(f64::max)
        .map(|v| v as i64)
}

fn unresolved_counts(rows: &[InstantValue]) -> UnresolvedCounts {
    let mut u = UnresolvedCounts::default();
    for (reason, v) in label_rows(rows, "reason") {
        let n = count(v).round().max(0.0) as u64;
        match reason.as_str() {
            REASON_NO_PEER => u.no_peer += n,
            REASON_IP_ONLY => u.ip_only += n,
            REASON_AMBIGUOUS => u.ambiguous += n,
            REASON_CARDINALITY => u.cardinality += n,
            _ => {}
        }
    }
    u
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use arrow::{
        array::{ArrayRef, Float64Array, Int64Array, StringArray, UInt64Array},
        datatypes::{DataType, Field, Schema},
        record_batch::RecordBatch,
    };
    use config::meta::{
        promql::{
            HASH_LABEL, NAME_LABEL, VALUE_LABEL,
            value::{Label, QueryContext, Sample},
        },
        search::ScanStats,
    };
    use datafusion::{datasource::MemTable, prelude::SessionContext};
    use promql::exec::PromqlContext;

    use super::*;

    const WEDNESDAY_NOON: i64 = 1_796_817_600_000_000;

    #[test]
    fn test_read_filter_validate_refuses_control_chars() {
        let ok = ReadFilter {
            trace_stream: Some("default".to_string()),
            agent_env: Some("prod\"x".to_string()),
            visible_streams: None,
        };
        assert!(ok.validate().is_ok());
        let bad = ReadFilter {
            trace_stream: Some("z\u{96}".to_string()),
            agent_env: None,
            visible_streams: None,
        };
        assert!(bad.validate().is_err());
        let none_visible = ReadFilter {
            visible_streams: Some(vec![]),
            ..Default::default()
        };
        assert!(none_visible.validate().is_err());
    }

    const M: &str = "trace_stream=\"default\"";
    const ENV: &str = "agent_env=\"prod\"";
    const BOTH: &str = "trace_stream=\"default\",agent_env=\"prod\"";
    const SECOND: i64 = 1_000_000;
    const BASE: i64 = 1_000 * SECOND;
    const ISSUED_UNFILTERED: usize = 10;
    const ISSUED_FILTERED: usize = 12;
    /// Where the two org-scope queries start among the issued queries of a filtered read.
    const ISSUED_ORG: usize = ISSUED_FILTERED - 2;

    /// One `request_total` series per `(client, agent_env)`; `None` env writes a null label cell.
    struct RequestTotalProvider {
        ctx: SessionContext,
        schema: Arc<Schema>,
    }

    impl RequestTotalProvider {
        fn new(with_env_column: bool, series: &[(&str, Option<&str>)]) -> Self {
            Self::with_samples(with_env_column, series, &Self::default_samples())
        }

        /// One series per `(client, trace_stream)`; `None` is a collector connector's series.
        fn with_streams(series: &[(&str, Option<&str>)]) -> Self {
            let clients: Vec<(&str, Option<&str>)> =
                series.iter().map(|(client, _)| (*client, None)).collect();
            let streams: Vec<Option<&str>> = series.iter().map(|(_, stream)| *stream).collect();
            Self::build(false, &clients, &streams, &Self::default_samples())
        }

        fn default_samples() -> Vec<(i64, f64)> {
            (0..10)
                .map(|step| (BASE + step * 20 * SECOND, (step * 3) as f64))
                .collect()
        }

        /// Every series gets the same `(timestamp, value)` samples.
        fn with_samples(
            with_env_column: bool,
            series: &[(&str, Option<&str>)],
            samples: &[(i64, f64)],
        ) -> Self {
            let streams = vec![Some("default"); series.len()];
            Self::build(with_env_column, series, &streams, samples)
        }

        fn build(
            with_env_column: bool,
            series: &[(&str, Option<&str>)],
            streams: &[Option<&str>],
            samples: &[(i64, f64)],
        ) -> Self {
            let mut fields = vec![
                Field::new(config::TIMESTAMP_COL_NAME, DataType::Int64, false),
                Field::new(HASH_LABEL, DataType::UInt64, false),
                Field::new(VALUE_LABEL, DataType::Float64, false),
                Field::new(NAME_LABEL, DataType::Utf8, true),
                Field::new("client", DataType::Utf8, true),
                Field::new("server", DataType::Utf8, true),
                Field::new("trace_stream", DataType::Utf8, true),
            ];
            if with_env_column {
                fields.push(Field::new("agent_env", DataType::Utf8, true));
            }
            let schema = Arc::new(Schema::new(fields));
            let rows: Vec<(usize, (i64, f64))> = (0..series.len())
                .flat_map(|i| samples.iter().map(move |s| (i, *s)))
                .collect();
            let text = |f: &dyn Fn(usize) -> Option<String>| -> ArrayRef {
                Arc::new(StringArray::from_iter(rows.iter().map(|(i, _)| f(*i))))
            };
            let mut columns: Vec<ArrayRef> = vec![
                Arc::new(Int64Array::from_iter_values(
                    rows.iter().map(|(_, (ts, _))| *ts),
                )),
                Arc::new(UInt64Array::from_iter_values(
                    rows.iter().map(|(i, _)| *i as u64 + 1),
                )),
                Arc::new(Float64Array::from_iter_values(
                    rows.iter().map(|(_, (_, v))| *v),
                )),
                text(&|_| Some(M_REQUEST_TOTAL.to_string())),
                text(&|i| Some(series[i].0.to_string())),
                text(&|_| Some("b".to_string())),
                text(&|i| streams[i].map(str::to_string)),
            ];
            if with_env_column {
                columns.push(text(&|i| series[i].1.map(str::to_string)));
            }
            let batch = RecordBatch::try_new(schema.clone(), columns).unwrap();
            let ctx = SessionContext::new();
            let table = MemTable::try_new(schema.clone(), vec![vec![batch]]).unwrap();
            ctx.register_table(M_REQUEST_TOTAL, Arc::new(table))
                .unwrap();
            Self { ctx, schema }
        }
    }

    #[async_trait::async_trait]
    impl promql::TableProvider for RequestTotalProvider {
        async fn create_context(
            &self,
            _org_id: &str,
            _stream_name: &str,
            _time_range: (i64, i64),
            _matchers: promql_parser::label::Matchers,
            _label_selector: hashbrown::HashSet<String>,
            _filters: &mut [(String, Vec<String>)],
            _streaming: bool,
        ) -> datafusion::error::Result<Vec<promql::ScanContext>> {
            Ok(vec![promql::ScanContext::table(
                self.ctx.clone(),
                self.schema.clone(),
                ScanStats::default(),
                true,
            )])
        }
    }

    fn row(labels: &[(&str, &str)], value: f64) -> InstantValue {
        InstantValue {
            labels: labels
                .iter()
                .map(|(k, v)| Arc::new(Label::new(*k, *v)))
                .collect(),
            sample: Sample {
                timestamp: 0,
                value,
            },
        }
    }

    fn edge(client: &str, server: &str, ct: &str, v: f64) -> InstantValue {
        row(
            &[
                ("client", client),
                ("server", server),
                ("connection_type", ct),
            ],
            v,
        )
    }

    fn edge_in(client: &str, server: &str, stream: &str, v: f64) -> InstantValue {
        row(
            &[
                ("client", client),
                ("server", server),
                ("trace_stream", stream),
            ],
            v,
        )
    }

    fn empty_results(n: usize) -> Vec<Vec<InstantValue>> {
        vec![vec![]; n]
    }

    fn filter(trace_stream: Option<&str>, agent_env: Option<&str>) -> ReadFilter {
        ReadFilter {
            trace_stream: trace_stream.map(str::to_string),
            agent_env: agent_env.map(str::to_string),
            visible_streams: None,
        }
    }

    const VISIBLE: &str = "trace_stream=~\"a|b\"";

    fn visible(trace_stream: Option<&str>) -> ReadFilter {
        ReadFilter {
            visible_streams: Some(vec!["a".to_string(), "b".to_string()]),
            ..filter(trace_stream, None)
        }
    }

    async fn engine_rows(provider: RequestTotalProvider, query: &str) -> Vec<InstantValue> {
        engine_rows_at(provider, query, BASE + 180 * SECOND).await
    }

    async fn engine_rows_at(
        provider: RequestTotalProvider,
        query: &str,
        at_micros: i64,
    ) -> Vec<InstantValue> {
        let at = std::time::UNIX_EPOCH + std::time::Duration::from_micros(at_micros as u64);
        let query_ctx = Arc::new(QueryContext {
            trace_id: "sg_read_test".to_string(),
            org_id: "org".to_string(),
            query_exemplars: false,
            query_data: false,
            use_cache: false,
            timeout: 30,
            search_event_type: None,
            regions: vec![],
            clusters: vec![],
            is_super_cluster: false,
            search_event_context: None,
        });
        let stmt = promql_parser::parser::EvalStmt {
            expr: promql_parser::parser::parse(query).unwrap(),
            start: at,
            end: at,
            interval: std::time::Duration::from_micros(INSTANT_STEP_MICROS as u64),
            lookback_delta: std::time::Duration::from_secs(300),
        };
        let mut ctx = PromqlContext::new(query_ctx, provider, vec![]);
        match ctx.exec("sg_read_test", stmt).await.unwrap().0 {
            Value::Vector(v) => v,
            other => panic!("expected a vector, got {}", other.get_type()),
        }
    }

    /// The plan in `assemble` slots, each quantiles query repeated over its three slots.
    fn slots(plan: Vec<Option<(String, i64)>>) -> Vec<(String, i64)> {
        let mut out = vec![];
        for p in plan.into_iter().map(Option::unwrap) {
            let n = if QUANTILE_GROUPS.contains(&out.len()) {
                QUANTILES.len()
            } else {
                1
            };
            out.extend(std::iter::repeat_n(p, n));
        }
        out
    }

    /// The per-quantile queries the read issued before `histogram_quantiles`.
    fn legacy_client_quantile(q: f64, edge_matcher: &str, by_env: bool, range_ms: i64) -> String {
        format!(
            "histogram_quantile({q}, sum by (le, {}) (rate({}[{range_ms}ms])))",
            edge_by(by_env),
            selector(&format!("{M_CLIENT_SECONDS}_bucket"), edge_matcher)
        )
    }

    fn legacy_server_quantile(q: f64, node_matcher: &str, range_ms: i64) -> String {
        format!(
            "histogram_quantile({q}, sum by (le, server) (rate({}[{range_ms}ms])))",
            selector(&format!("{M_SERVER_SECONDS}_bucket"), node_matcher)
        )
    }

    type Series = (Vec<(&'static str, &'static str)>, Vec<(i64, f64)>);

    const LABEL_COLUMNS: [&str; 7] = [
        "le",
        "client",
        "client_type",
        "server",
        "connection_type",
        "trace_stream",
        "agent_env",
    ];

    /// One table per metric over [LABEL_COLUMNS]; a label a series lacks is a null cell.
    fn metric_provider(tables: &[(String, Vec<Series>)]) -> RequestTotalProvider {
        let mut fields = vec![
            Field::new(config::TIMESTAMP_COL_NAME, DataType::Int64, false),
            Field::new(HASH_LABEL, DataType::UInt64, false),
            Field::new(VALUE_LABEL, DataType::Float64, false),
            Field::new(NAME_LABEL, DataType::Utf8, true),
        ];
        fields.extend(LABEL_COLUMNS.map(|l| Field::new(l, DataType::Utf8, true)));
        let schema = Arc::new(Schema::new(fields));
        let ctx = SessionContext::new();
        let mut hash = 0u64;
        for (metric, series) in tables {
            let mut rows = vec![];
            for (labels, samples) in series {
                hash += 1;
                rows.extend(samples.iter().map(|s| (hash, labels, *s)));
            }
            let mut columns: Vec<ArrayRef> = vec![
                Arc::new(Int64Array::from_iter_values(rows.iter().map(|r| r.2.0))),
                Arc::new(UInt64Array::from_iter_values(rows.iter().map(|r| r.0))),
                Arc::new(Float64Array::from_iter_values(rows.iter().map(|r| r.2.1))),
                Arc::new(StringArray::from_iter(
                    rows.iter().map(|_| Some(metric.as_str())),
                )),
            ];
            for col in LABEL_COLUMNS {
                columns
                    .push(Arc::new(StringArray::from_iter(rows.iter().map(|r| {
                        r.1.iter().find(|(k, _)| *k == col).map(|(_, v)| *v)
                    }))));
            }
            let batch = RecordBatch::try_new(schema.clone(), columns).unwrap();
            let table = MemTable::try_new(schema.clone(), vec![vec![batch]]).unwrap();
            ctx.register_table(metric.as_str(), Arc::new(table))
                .unwrap();
        }
        RequestTotalProvider { ctx, schema }
    }

    /// Cumulative buckets of one histogram, each growing by its rate every 20 s step.
    fn histogram(
        labels: &[(&'static str, &'static str)],
        rates: &[(&'static str, f64)],
    ) -> Vec<Series> {
        rates
            .iter()
            .map(|(le, rate)| {
                let mut l = labels.to_vec();
                l.push(("le", le));
                let samples = (0..10)
                    .map(|step| (BASE + step * 20 * SECOND, (step * step) as f64 * rate))
                    .collect();
                (l, samples)
            })
            .collect()
    }

    /// Client and server latency histograms, including one without enough buckets for a quantile.
    fn latency_provider() -> RequestTotalProvider {
        let rates = [
            ("0.005", 1.0),
            ("0.01", 3.0),
            ("0.1", 7.5),
            ("1", 9.0),
            ("+Inf", 10.0),
        ];
        let skewed = [("0.005", 0.0), ("0.01", 0.25), ("0.1", 0.5), ("+Inf", 4.0)];
        let edge = |client, client_type, server, ct, env| {
            vec![
                ("client", client),
                ("client_type", client_type),
                ("server", server),
                ("connection_type", ct),
                ("trace_stream", "default"),
                ("agent_env", env),
            ]
        };
        let mut client = vec![];
        client.extend(histogram(&edge("a", "", "b", "", "prod"), &rates));
        client.extend(histogram(&edge("a", "", "b", "", "dev"), &skewed));
        client.extend(histogram(&edge("a", "", "db", "database", "prod"), &skewed));
        client.extend(histogram(&edge("user", "user", "a", "", "prod"), &rates));
        client.extend(histogram(&edge("x", "", "y", "", "prod"), &[("+Inf", 2.0)]));
        let node = |server| vec![("server", server), ("trace_stream", "default")];
        let mut server = vec![];
        server.extend(histogram(&node("b"), &rates));
        server.extend(histogram(&node("db"), &skewed));
        server.extend(histogram(&node("y"), &[("+Inf", 2.0)]));
        metric_provider(&[
            (format!("{M_CLIENT_SECONDS}_bucket"), client),
            (format!("{M_SERVER_SECONDS}_bucket"), server),
        ])
    }

    /// Order-free rows with exact value bits, so two result sets compare bit for bit.
    fn row_bits(rows: &[InstantValue]) -> Vec<(Vec<(String, String)>, u64)> {
        let mut out: Vec<_> = rows
            .iter()
            .map(|r| {
                let mut labels: Vec<_> = r
                    .labels
                    .iter()
                    .map(|l| (l.name.clone(), l.value.clone()))
                    .collect();
                labels.sort();
                (labels, r.sample.value.to_bits())
            })
            .collect();
        out.sort();
        out
    }

    /// Edge and node counts for the latency fixture; every other non-histogram query is empty.
    fn latency_counts(q: &str) -> Vec<InstantValue> {
        let edge = |client, client_type, server, ct, v| {
            row(
                &[
                    ("client", client),
                    ("client_type", client_type),
                    ("server", server),
                    ("connection_type", ct),
                    ("trace_stream", "default"),
                ],
                v,
            )
        };
        if q.starts_with("sum by (client, client_type, server, connection_type, trace_stream)") {
            return vec![
                edge("a", "", "b", "", 10.0),
                edge("a", "", "db", "database", 4.0),
                edge("user", "user", "a", "", 3.0),
                edge("x", "", "y", "", 2.0),
            ];
        }
        if q.starts_with("sum by (server, trace_stream)") {
            return ["b", "db", "y"]
                .map(|s| row(&[("server", s), ("trace_stream", "default")], 5.0))
                .to_vec();
        }
        vec![]
    }

    async fn assemble_requests_via_engine(
        provider: RequestTotalProvider,
        agent_env: &str,
    ) -> (usize, TopologyInput) {
        let f = filter(None, Some(agent_env));
        let query = q_requests(&f.edge_matcher(false).unwrap(), true, 60_000);
        let rows = engine_rows(provider, &query).await;
        let raw = rows.len();
        let mut r = empty_results(PLAN_LEN_FILTERED);
        r[IDX_REQUESTS] = rows;
        (raw, assemble(r, f.agent_env.as_deref()).unwrap().0)
    }

    async fn issued(f: &ReadFilter) -> (Vec<(String, i64)>, TopologyInput) {
        let seen = Mutex::new(vec![]);
        let seen_ref = &seen;
        let (input, ..) = fetch_topology_with(
            f,
            1_000_000_000,
            1_060_000_000,
            Quantiles::Read,
            |q, at| async move {
                let processed = q.contains(PROCESSED_TIMESTAMP_STREAM);
                seen_ref.lock().unwrap().push((q, at));
                Ok(if processed {
                    vec![row(&[], 1_000.0)]
                } else {
                    vec![]
                })
            },
        )
        .await
        .unwrap();
        (seen.into_inner().unwrap(), input)
    }

    #[test]
    fn test_escape_label_value() {
        assert_eq!(escape_label_value(r#"a\b"c"#).unwrap(), r#"a\\b\"c"#);
        assert_eq!(escape_label_value("a\nb").unwrap(), "a\\nb");
        assert_eq!(
            escape_label_value("plain-name.svc").unwrap(),
            "plain-name.svc"
        );
        assert!(escape_label_value("a\tb").is_err());
        assert!(escape_label_value("a\u{7}b").is_err());
    }

    #[test]
    fn test_read_filter_matchers() {
        let empty = ReadFilter::default();
        assert!(empty.is_empty());
        assert_eq!(empty.edge_matcher(false).unwrap(), "");
        assert_eq!(empty.node_matcher(false).unwrap(), "");
        assert_eq!(empty.edge_matcher(true).unwrap(), V4_ONLY);
        assert_eq!(empty.node_matcher(true).unwrap(), V4_ONLY);

        let stream = filter(Some("de\"f"), None);
        assert!(!stream.is_empty());
        for v4_only in [true, false] {
            assert_eq!(
                stream.edge_matcher(v4_only).unwrap(),
                "trace_stream=\"de\\\"f\""
            );
            assert_eq!(
                stream.node_matcher(v4_only).unwrap(),
                "trace_stream=\"de\\\"f\""
            );
        }

        let env = filter(None, Some("prod"));
        assert!(!env.is_empty());
        assert_eq!(env.edge_matcher(false).unwrap(), ENV);
        assert_eq!(env.node_matcher(false).unwrap(), "");
        assert_eq!(env.edge_matcher(true).unwrap(), format!("{V4_ONLY},{ENV}"));
        assert_eq!(env.node_matcher(true).unwrap(), V4_ONLY);

        let both = filter(Some("default"), Some("prod"));
        assert_eq!(both.edge_matcher(true).unwrap(), BOTH);
        assert_eq!(both.node_matcher(true).unwrap(), M);

        assert!(filter(Some("a\u{1}"), None).edge_matcher(true).is_err());
        assert!(filter(Some("a\u{1}"), None).node_matcher(true).is_err());
        assert!(filter(None, Some("a\u{1}")).edge_matcher(true).is_err());
    }

    #[test]
    fn test_builders_without_matcher() {
        assert_eq!(
            q_requests("", false, 60_000),
            "sum by (client, client_type, server, connection_type, trace_stream) (increase(traces_service_graph_request_total[1m]))"
        );
        assert_eq!(
            q_failed("", false, 60_000),
            "sum by (client, client_type, server, connection_type) (increase(traces_service_graph_request_failed_total[1m]))"
        );
        assert_eq!(
            q_client_quantiles("", false, 60_000),
            "histogram_quantiles(sum by (le, client, client_type, server, connection_type) (rate(traces_service_graph_request_client_seconds_bucket[1m])), \"quantile\", 0.5, 0.95, 0.99)"
        );
        assert_eq!(
            q_server_quantiles("", 60_000),
            "histogram_quantiles(sum by (le, server) (rate(traces_service_graph_request_server_seconds_bucket[1m])), \"quantile\", 0.5, 0.95, 0.99)"
        );
        assert_eq!(
            q_server_count("", 60_000),
            "sum by (server, trace_stream) (increase(traces_service_graph_request_server_seconds_count[1m]))"
        );
        assert_eq!(
            q_unresolved("", 60_000),
            "sum by (reason) (increase(traces_service_graph_unresolved_total[1m]))"
        );
        assert_eq!(
            q_processed(""),
            "max(traces_service_graph_processed_timestamp)"
        );
        assert_eq!(
            q_instances("", false, 60_000),
            "sum by (server) (max_over_time(traces_service_graph_agent_instances[1m]))"
        );
        assert_eq!(
            q_org_inbound("", 60_000),
            "sum by (server, connection_type) (increase(traces_service_graph_request_total[1m]))"
        );
        assert_eq!(
            q_org_server_count("", 60_000),
            "sum by (server) (increase(traces_service_graph_request_server_seconds_count[1m]))"
        );
        assert_eq!(
            q_org_server_count(V4_ONLY, 60_000),
            "sum by (server) (increase(traces_service_graph_request_server_seconds_count{trace_stream!=\"\"}[1m]))"
        );
    }

    #[test]
    fn test_builders_with_trace_stream_matcher() {
        assert_eq!(
            q_requests(M, false, 3_600_000),
            "sum by (client, client_type, server, connection_type, trace_stream) (increase(traces_service_graph_request_total{trace_stream=\"default\"}[1h]))"
        );
        assert_eq!(
            q_failed(M, false, 3_600_000),
            "sum by (client, client_type, server, connection_type) (increase(traces_service_graph_request_failed_total{trace_stream=\"default\"}[1h]))"
        );
        assert_eq!(
            q_client_quantiles(M, false, 3_600_000),
            "histogram_quantiles(sum by (le, client, client_type, server, connection_type) (rate(traces_service_graph_request_client_seconds_bucket{trace_stream=\"default\"}[1h])), \"quantile\", 0.5, 0.95, 0.99)"
        );
        assert_eq!(
            q_server_quantiles(M, 3_600_000),
            "histogram_quantiles(sum by (le, server) (rate(traces_service_graph_request_server_seconds_bucket{trace_stream=\"default\"}[1h])), \"quantile\", 0.5, 0.95, 0.99)"
        );
        assert_eq!(
            q_server_count(M, 3_600_000),
            "sum by (server, trace_stream) (increase(traces_service_graph_request_server_seconds_count{trace_stream=\"default\"}[1h]))"
        );
        assert_eq!(
            q_unresolved(M, 3_600_000),
            "sum by (reason) (increase(traces_service_graph_unresolved_total{trace_stream=\"default\"}[1h]))"
        );
        assert_eq!(
            q_processed(M),
            "max(traces_service_graph_processed_timestamp{trace_stream=\"default\"})"
        );
        assert_eq!(
            q_instances(M, false, 3_600_000),
            "sum by (server) (max_over_time(traces_service_graph_agent_instances{trace_stream=\"default\"}[1h]))"
        );
    }

    #[test]
    fn test_range_past_u32_millis_parses() {
        for ms in [60_001, 96_635_712_786] {
            let parsed = promql_parser::util::parse_duration(&range_selector(ms));
            assert_eq!(parsed, Ok(Duration::from_millis(ms as u64)));
            let q = q_requests("", false, ms);
            assert!(promql_parser::parser::parse(&q).is_ok(), "{q}");
        }
    }

    #[test]
    fn test_edge_builders_with_agent_env_and_both_matchers() {
        assert_eq!(
            q_requests(ENV, true, 60_000),
            "sum by (client, client_type, server, connection_type, agent_env, trace_stream) (increase(traces_service_graph_request_total{agent_env=\"prod\"}[1m]))"
        );
        assert_eq!(
            q_failed(ENV, true, 60_000),
            "sum by (client, client_type, server, connection_type, agent_env) (increase(traces_service_graph_request_failed_total{agent_env=\"prod\"}[1m]))"
        );
        assert_eq!(
            q_client_quantiles(ENV, true, 60_000),
            "histogram_quantiles(sum by (le, client, client_type, server, connection_type, agent_env) (rate(traces_service_graph_request_client_seconds_bucket{agent_env=\"prod\"}[1m])), \"quantile\", 0.5, 0.95, 0.99)"
        );
        assert_eq!(
            q_instances(ENV, true, 60_000),
            "sum by (server, agent_env) (max_over_time(traces_service_graph_agent_instances{agent_env=\"prod\"}[1m]))"
        );
        assert_eq!(
            q_requests(BOTH, true, 60_000),
            "sum by (client, client_type, server, connection_type, agent_env, trace_stream) (increase(traces_service_graph_request_total{trace_stream=\"default\",agent_env=\"prod\"}[1m]))"
        );
        assert_eq!(
            q_failed(BOTH, true, 60_000),
            "sum by (client, client_type, server, connection_type, agent_env) (increase(traces_service_graph_request_failed_total{trace_stream=\"default\",agent_env=\"prod\"}[1m]))"
        );
        assert_eq!(
            q_client_quantiles(BOTH, true, 60_000),
            "histogram_quantiles(sum by (le, client, client_type, server, connection_type, agent_env) (rate(traces_service_graph_request_client_seconds_bucket{trace_stream=\"default\",agent_env=\"prod\"}[1m])), \"quantile\", 0.5, 0.95, 0.99)"
        );
        assert_eq!(
            q_instances(BOTH, true, 60_000),
            "sum by (server, agent_env) (max_over_time(traces_service_graph_agent_instances{trace_stream=\"default\",agent_env=\"prod\"}[1m]))"
        );
    }

    #[test]
    fn test_host_reports_query_names_hosts_and_the_producer_guard() {
        assert_eq!(
            q_host_reports(&["db-vm-1".to_string(), "a.b".to_string()], 600).unwrap(),
            "sum by (host_name) (count_over_time(system_cpu_load_average_15m{host_name=~\"db\\\\-vm\\\\-1|a\\\\.b\",instrumentation_library_name!~\".*instrumentation.system_metrics.*\"}[600s]))"
        );
        assert!(q_host_reports(&[], 600).is_err());
    }

    #[test]
    fn test_blast_radius_queries() {
        assert_eq!(
            q_callers("checkout", 3600).unwrap(),
            "sum by (client, client_type, connection_type) (increase(traces_service_graph_request_total{server=\"checkout\"}[3600s]))"
        );
        assert!(q_callers("a\u{7}", 3600).is_err());
        assert_eq!(
            q_org_requests(3600),
            "sum(increase(traces_service_graph_request_total[3600s]))"
        );
    }

    #[test]
    fn test_callers_from_skips_user_self_idle_and_unnamed() {
        let rows = vec![
            row(&[("client", "frontend"), ("client_type", "")], 5.0),
            row(&[("client", "user"), ("client_type", "user")], 9.0),
            row(
                &[("client", "user"), ("connection_type", "virtual_node")],
                7.0,
            ),
            row(&[("client", "checkout")], 3.0),
            row(&[("client", "api")], 0.0),
            row(&[("client", "batch")], f64::NAN),
            row(&[("client", "")], 4.0),
            row(&[("client", "cart")], 1.0),
            row(&[("client", "frontend"), ("client_type", "queue")], 2.0),
        ];
        assert_eq!(callers_from(&rows, "checkout"), vec!["cart", "frontend"]);
    }

    #[test]
    fn test_row_parsing() {
        let rows = vec![
            row(&[("client", "a"), ("server", "b")], 10.0),
            row(
                &[
                    ("client", "q"),
                    ("client_type", "queue"),
                    ("server", "b"),
                    ("connection_type", "database"),
                ],
                f64::NAN,
            ),
        ];
        let parsed = edge_rows(&rows);
        assert_eq!(
            parsed[0].0,
            (
                "a".to_string(),
                String::new(),
                "b".to_string(),
                String::new()
            )
        );
        assert_eq!(parsed[0].1, 10.0);
        assert_eq!(
            parsed[1].0,
            (
                "q".to_string(),
                "queue".to_string(),
                "b".to_string(),
                "database".to_string()
            )
        );
        assert!(parsed[1].1.is_nan());
        let with_stream = edge_stream_rows(&[edge_in("a", "b", "s1", 4.0), rows[0].clone()]);
        assert_eq!(with_stream[0].1, "s1");
        assert_eq!(with_stream[1].1, "");
        assert_eq!(
            label_rows(&[row(&[("server", "s")], 2.0)], "server"),
            vec![("s".to_string(), 2.0)]
        );
        assert_eq!(
            server_stream_rows(&[row(&[("server", "s"), ("trace_stream", "x")], 2.0)]),
            vec![("s".to_string(), "x".to_string(), 2.0)]
        );
        assert_eq!(
            label_rows(&[row(&[("reason", "no_peer")], 7.0)], "reason"),
            vec![("no_peer".to_string(), 7.0)]
        );
        assert_eq!(scalar_sum(&[row(&[], 1.5), row(&[], f64::NAN)]), 1.5);
        assert_eq!(scalar_sum(&[]), 0.0);
    }

    #[test]
    fn test_inbound_rows_take_missing_and_empty_connection_type_only() {
        let rows = vec![
            row(&[("server", "b")], 100.0),
            row(&[("server", "b"), ("connection_type", "")], 5.0),
            row(&[("server", "db1"), ("connection_type", "database")], 40.0),
            row(&[("server", "b"), ("connection_type", "rpc")], 7.0),
        ];
        assert_eq!(
            inbound_rows(&rows),
            vec![("b".to_string(), 100.0), ("b".to_string(), 5.0)]
        );
        assert_eq!(count_map(&inbound_rows(&rows))["b"], 105.0);
        assert!(!count_map(&inbound_rows(&rows)).contains_key("db1"));
    }

    #[test]
    fn test_value_conversions() {
        assert_eq!(count(f64::NAN), 0.0);
        assert_eq!(count(f64::INFINITY), 0.0);
        assert_eq!(count(3.2), 3.2);
        assert_eq!(secs_to_ns(f64::NAN), None);
        assert_eq!(secs_to_ns(f64::NEG_INFINITY), None);
        assert_eq!(secs_to_ns(0.0015), Some(1_500_000));
        assert_eq!(secs_to_ns(1.2345678915), Some(1_234_567_892));
    }

    #[test]
    fn test_plan_queries_count_and_times() {
        let plan = plan_queries(
            &ReadFilter::default(),
            false,
            60_000,
            (1_000_000_000, 1_060_000_000),
            Quantiles::Read,
        )
        .unwrap();
        assert_eq!(plan.len(), ISSUED_UNFILTERED);
        let plan = slots(plan);
        assert_eq!(plan.len(), PLAN_LEN_UNFILTERED);
        assert!(
            plan[..IDX_BASELINE_Q]
                .iter()
                .all(|(_, at)| *at == 1_060_000_000)
        );
        assert!(
            plan[IDX_BASELINE_Q..]
                .iter()
                .all(|(_, at)| *at == 1_000_000_000)
        );
        assert_eq!(plan[IDX_REQUESTS].0, q_requests("", false, 60_000));
        assert_eq!(plan[IDX_PROCESSED].0, q_processed(""));
        assert_eq!(plan[IDX_INSTANCES].0, q_instances("", false, 60_000));
        assert_eq!(
            plan[IDX_BASELINE_Q + 2].0,
            q_client_quantiles("", false, 60_000)
        );
        assert_eq!(plan[IDX_CLIENT_Q].0, plan[IDX_BASELINE_Q].0);

        let both = filter(Some("default"), Some("prod"));
        let window = (1_000_000_000, 1_060_000_000);
        let plan = plan_queries(&both, true, 60_000, window, Quantiles::Read).unwrap();
        assert_eq!(plan.len(), ISSUED_FILTERED);
        let plan = slots(plan);
        assert_eq!(plan.len(), PLAN_LEN_FILTERED);
        assert_eq!(plan[IDX_SERVER_Q + 1].0, q_server_quantiles(M, 60_000));
        assert_eq!(plan[IDX_SERVER_COUNT].0, q_server_count(M, 60_000));
        assert_eq!(plan[IDX_SERVER_FAILED].0, q_server_failed(M, 60_000));
        assert_eq!(
            q_server_failed("", 60_000),
            "sum by (server) (increase(traces_service_graph_request_server_failed_total[1m]))"
        );
        assert_eq!(plan[IDX_UNRESOLVED].0, q_unresolved(M, 60_000));
        assert_eq!(plan[IDX_INSTANCES].0, q_instances(BOTH, true, 60_000));
        assert_eq!(
            plan[IDX_BASELINE_Q + 1].0,
            q_client_quantiles(BOTH, true, 60_000)
        );
        assert_eq!(plan[IDX_ORG_INBOUND].0, q_org_inbound(V4_ONLY, 60_000));
        assert_eq!(
            plan[IDX_ORG_SERVER_COUNT].0,
            q_org_server_count(V4_ONLY, 60_000)
        );
        assert!(!plan[IDX_ORG_SERVER_COUNT].0.contains(M));
    }

    #[test]
    fn test_edge_family_indices_match_edge_matcher_queries() {
        for f in [
            filter(None, Some("prod")),
            filter(Some("default"), Some("prod")),
        ] {
            let plan = plan_queries(
                &f,
                true,
                60_000,
                (1_000_000_000, 1_060_000_000),
                Quantiles::Read,
            );
            let plan = slots(plan.unwrap());
            for (idx, (query, _)) in plan.iter().enumerate() {
                assert_eq!(
                    IDX_EDGE_FAMILY.contains(&idx),
                    query.contains(ENV),
                    "plan[{idx}] = {query}"
                );
            }
        }
    }

    #[tokio::test]
    async fn test_fetch_issues_10_unfiltered_and_12_filtered() {
        let (queries, input) = issued(&ReadFilter::default()).await;
        assert_eq!(queries.len(), ISSUED_UNFILTERED);
        assert!(input.node_only_services);
        assert!(queries.iter().all(|(q, _)| q.contains(V4_ONLY)));
        assert!(queries.iter().all(|(q, _)| !q.contains("[1m]")));
        assert_eq!(
            queries
                .iter()
                .filter(|(_, at)| *at == 1_000_000_000)
                .count(),
            1
        );
        assert!(queries.contains(&(q_requests(V4_ONLY, false, 60_001), 1_060_000_000)));

        let (queries, input) = issued(&filter(Some("default"), None)).await;
        assert_eq!(queries.len(), ISSUED_FILTERED);
        assert!(input.node_only_services);
        assert!(queries.contains(&(q_server_count(M, 60_001), 1_060_000_000)));
        assert!(queries.contains(&(q_org_server_count(V4_ONLY, 60_001), 1_060_000_000)));

        let (queries, input) = issued(&filter(None, Some("prod"))).await;
        assert_eq!(queries.len(), ISSUED_FILTERED);
        assert!(!input.node_only_services);
        let v4_env = format!("{V4_ONLY},{ENV}");
        assert!(queries.contains(&(q_requests(&v4_env, true, 60_001), 1_060_000_000)));
        assert!(queries.contains(&(q_server_count(V4_ONLY, 60_001), 1_060_000_000)));
        assert!(queries.contains(&(q_org_inbound(V4_ONLY, 60_001), 1_060_000_000)));
        assert!(queries.contains(&(q_client_quantiles(&v4_env, true, 60_001), 1_000_000_000)));

        let (queries, input) = issued(&filter(Some("default"), Some("prod"))).await;
        assert_eq!(queries.len(), ISSUED_FILTERED);
        assert!(!input.node_only_services);
        assert!(queries.contains(&(q_instances(BOTH, true, 60_001), 1_060_000_000)));
        assert!(queries.contains(&(q_processed(M), 1_060_000_000)));

        assert!(
            fetch_topology_with(
                &filter(Some("a\u{1}"), None),
                0,
                1,
                Quantiles::Read,
                |_, _| async { Ok(vec![]) }
            )
            .await
            .is_err()
        );
    }

    async fn issued_with<F>(f: &ReadFilter, answer: F) -> Vec<String>
    where
        F: Fn(&str) -> Vec<InstantValue>,
    {
        let seen = Mutex::new(vec![]);
        let (seen_ref, answer_ref) = (&seen, &answer);
        fetch_topology_with(
            f,
            1_000_000_000,
            1_060_000_000,
            Quantiles::Read,
            |q, _| async move {
                let rows = answer_ref(&q);
                seen_ref.lock().unwrap().push(q);
                Ok(rows)
            },
        )
        .await
        .unwrap();
        seen.into_inner().unwrap()
    }

    #[tokio::test]
    async fn test_fetch_reads_all_series_only_without_any_v4_output() {
        let queries = issued_with(&ReadFilter::default(), |_| vec![]).await;
        assert_eq!(queries.len(), 2 * ISSUED_UNFILTERED);
        assert!(
            queries[..ISSUED_UNFILTERED]
                .iter()
                .all(|q| q.contains(V4_ONLY))
        );
        assert!(
            queries[ISSUED_UNFILTERED..]
                .iter()
                .all(|q| !q.contains('{'))
        );

        let queries = issued_with(&filter(None, Some("prod")), |_| vec![]).await;
        assert_eq!(queries.len(), 2 * ISSUED_FILTERED);
        assert!(
            queries[ISSUED_FILTERED..]
                .iter()
                .all(|q| !q.contains(V4_ONLY))
        );
    }

    #[tokio::test]
    async fn test_fetch_stays_v4_only_once_v4_wrote_edges_or_a_processed_mark() {
        let edges = issued_with(&ReadFilter::default(), |q| {
            if q.starts_with("sum by (client, client_type, server, connection_type, trace_stream)")
            {
                vec![edge_in("a", "b", "default", 1.0)]
            } else {
                vec![]
            }
        })
        .await;
        assert_eq!(edges.len(), ISSUED_UNFILTERED);

        let processed = issued_with(&ReadFilter::default(), |q| {
            if q.contains(PROCESSED_TIMESTAMP_STREAM) {
                vec![row(&[], 1_000.0)]
            } else {
                vec![]
            }
        })
        .await;
        assert_eq!(processed.len(), ISSUED_UNFILTERED);
    }

    #[tokio::test]
    async fn test_fetch_reads_only_the_visible_streams() {
        let all = visible(None);
        assert!(all.is_empty());
        for v4_only in [true, false] {
            assert_eq!(all.edge_matcher(v4_only).unwrap(), VISIBLE);
            assert_eq!(all.node_matcher(v4_only).unwrap(), VISIBLE);
        }
        let queries = issued_with(&all, |_| vec![]).await;
        assert_eq!(queries.len(), ISSUED_UNFILTERED);
        assert!(queries.iter().all(|q| q.contains(VISIBLE)));

        let one = visible(Some("a"));
        let queries = issued_with(&one, |_| vec![]).await;
        assert_eq!(queries.len(), ISSUED_FILTERED);
        let a = "trace_stream=\"a\"";
        assert!(queries[..ISSUED_ORG].iter().all(|q| q.contains(a)));
        assert!(queries[ISSUED_ORG..].iter().all(|q| q.contains(VISIBLE)));
    }

    #[tokio::test]
    async fn test_fetch_never_falls_back_under_a_stream_filter() {
        let queries = issued_with(&filter(Some("default"), None), |_| vec![]).await;
        assert_eq!(queries.len(), ISSUED_FILTERED);
        assert!(queries[..ISSUED_ORG].iter().all(|q| q.contains(M)));
        assert!(queries[ISSUED_ORG..].iter().all(|q| q.contains(V4_ONLY)));
    }

    #[tokio::test]
    async fn test_v4_only_matcher_through_engine_drops_collector_series() {
        let series = [("svc", Some("default")), ("svc", None)];
        let all = engine_rows(
            RequestTotalProvider::with_streams(&series),
            &q_requests("", false, 60_000),
        )
        .await;
        assert_eq!(all.len(), 2, "a collector series groups apart from v4's");
        let v4 = engine_rows(
            RequestTotalProvider::with_streams(&series),
            &q_requests(V4_ONLY, false, 60_000),
        )
        .await;
        assert_eq!(v4.len(), 1);
        assert_eq!(v4[0].labels.get_value(LABEL_TRACE_STREAM), "default");
    }

    #[test]
    fn test_assemble_rejects_wrong_length() {
        assert!(assemble(empty_results(15), None).is_err());
        assert!(assemble(empty_results(17), None).is_err());
        let (input, meta) = assemble(empty_results(16), Some("prod")).unwrap();
        assert_eq!(input, TopologyInput::default());
        assert_eq!(meta.source, "v4");
        assert_eq!(meta.processed_up_to, None);
        assert_eq!(meta.unresolved, UnresolvedCounts::default());
        assert!(
            assemble(empty_results(18), None)
                .unwrap()
                .0
                .node_only_services
        );
    }

    #[test]
    fn test_assemble_edges_nodes_and_meta() {
        let mut r = empty_results(PLAN_LEN_UNFILTERED);
        r[IDX_REQUESTS] = vec![
            edge("a", "b", "", 100.0),
            edge("b", "db1", "database", 40.0),
            row(
                &[("client", "user"), ("client_type", "user"), ("server", "a")],
                30.0,
            ),
        ];
        r[IDX_FAILED] = vec![edge("a", "b", "", 5.0), edge("ghost", "x", "", 1.0)];
        r[IDX_CLIENT_Q] = vec![edge("a", "b", "", 0.001), edge("nobody", "b", "", 0.5)];
        r[IDX_CLIENT_Q + 1] = vec![edge("a", "b", "", f64::NAN)];
        r[IDX_CLIENT_Q + 2] = vec![edge("a", "b", "", 0.01)];
        r[IDX_SERVER_COUNT] = vec![
            row(&[("server", "b")], 100.0),
            row(&[("server", "lonely")], 7.0),
        ];
        r[IDX_SERVER_Q] = vec![
            row(&[("server", "b")], 0.002),
            row(&[("server", "nope")], 1.0),
        ];
        r[IDX_SERVER_Q + 2] = vec![row(&[("server", "b")], f64::NAN)];
        r[IDX_SERVER_FAILED] = vec![
            row(&[("server", "b")], 4.0),
            row(&[("server", "nope")], 1.0),
        ];
        r[IDX_UNRESOLVED] = vec![
            row(&[("reason", "no_peer")], 3.4),
            row(&[("reason", "ip_only")], 1.0),
            row(&[("reason", "ambiguous")], 2.0),
            row(&[("reason", "cardinality")], f64::NAN),
            row(&[("reason", "other")], 9.0),
        ];
        r[IDX_PROCESSED] = vec![row(&[], 1_700_000_000.0)];
        r[IDX_INSTANCES] = vec![
            row(&[("server", "planner")], 2.0),
            row(&[("server", "planner")], 3.0),
            row(&[("server", "helper")], f64::NAN),
        ];
        r[IDX_BASELINE_Q] = vec![edge("a", "b", "", 0.001), edge("b", "db1", "database", 0.1)];
        r[IDX_BASELINE_Q + 1] = vec![
            edge("a", "b", "", 0.002),
            edge("b", "db1", "database", f64::NAN),
        ];
        r[IDX_BASELINE_Q + 2] = vec![edge("a", "b", "", 0.003), edge("b", "db1", "database", 0.3)];

        let (input, meta) = assemble(r, None).unwrap();
        assert!(input.node_only_services);
        assert_eq!(input.edges.len(), 4);
        let ab = &input.edges[0];
        assert_eq!((ab.client.as_str(), ab.server.as_str()), ("a", "b"));
        assert_eq!(ab.requests, 100.0);
        assert_eq!(ab.errors, 5.0);
        assert_eq!(ab.p50_ns, Some(1_000_000));
        assert_eq!(ab.p95_ns, None);
        assert_eq!(ab.p99_ns, Some(10_000_000));
        assert!(ab.streams.is_empty());
        let bdb = &input.edges[1];
        assert_eq!(bdb.connection_type, "database");
        assert_eq!(bdb.requests, 40.0);
        assert_eq!(bdb.p50_ns, None);
        let ghost = &input.edges[2];
        assert_eq!(
            (ghost.client.as_str(), ghost.requests, ghost.errors),
            ("ghost", 0.0, 1.0)
        );
        let entry = &input.edges[3];
        assert_eq!(
            (entry.client_type.as_str(), entry.server.as_str()),
            ("user", "a")
        );
        assert!(!input.edges.iter().any(|e| e.client == "nobody"));

        assert_eq!(input.nodes.len(), 2);
        assert_eq!(input.nodes[0].server, "b");
        assert_eq!(input.nodes[0].requests_server, 100.0);
        assert_eq!(input.nodes[0].p50_ns, Some(2_000_000));
        assert_eq!(input.nodes[0].p95_ns, None);
        assert_eq!(input.nodes[0].p99_ns, None);
        assert_eq!(input.nodes[0].errors_server, Some(4.0));
        assert_eq!(input.nodes[1].server, "lonely");
        assert_eq!(input.nodes[1].errors_server, None);

        let key = (
            "a".to_string(),
            String::new(),
            "b".to_string(),
            String::new(),
        );
        assert_eq!(
            input.baselines.get(&key),
            Some(&(1_000_000, 2_000_000, 3_000_000))
        );
        assert_eq!(input.baselines.len(), 1);

        assert_eq!(input.org_inbound.get("b"), Some(&100.0));
        assert_eq!(input.org_inbound.get("a"), Some(&30.0));
        assert_eq!(input.org_inbound.get("db1"), None);
        assert_eq!(input.org_requests_server.get("b"), Some(&100.0));
        assert_eq!(input.org_requests_server.get("lonely"), Some(&7.0));

        assert_eq!(input.instances.get("planner"), Some(&5.0));
        assert_eq!(input.instances.get("helper"), Some(&0.0));

        assert_eq!(meta.source, "v4");
        assert_eq!(meta.processed_up_to, Some(1_700_000_000));
        assert_eq!(
            meta.unresolved,
            UnresolvedCounts {
                no_peer: 3,
                ip_only: 1,
                ambiguous: 2,
                cardinality: 0
            }
        );
    }

    #[test]
    fn test_assemble_env_filter_keeps_only_rows_carrying_that_env() {
        let env = |client: &str, env: Option<&str>, v: f64| {
            let mut labels = vec![("client", client), ("server", "agent-a")];
            if let Some(e) = env {
                labels.push(("agent_env", e));
            }
            row(&labels, v)
        };
        let mut r = empty_results(PLAN_LEN_FILTERED);
        r[IDX_REQUESTS] = vec![
            env("svc", None, 50.0),
            env("svc", Some("prod"), 10.0),
            env("svc", Some("dev"), 7.0),
            env("other", Some(""), 3.0),
        ];
        r[IDX_FAILED] = vec![env("svc", Some("prod"), 1.0), env("svc", None, 9.0)];
        r[IDX_CLIENT_Q] = vec![
            env("svc", Some("dev"), 0.5),
            env("svc", Some("prod"), 0.001),
        ];
        r[IDX_INSTANCES] = vec![
            row(&[("server", "agent-a"), ("agent_env", "prod")], 2.0),
            row(&[("server", "agent-a")], 40.0),
        ];
        r[IDX_BASELINE_Q] = vec![env("svc", None, 0.1), env("svc", Some("prod"), 0.001)];
        r[IDX_BASELINE_Q + 1] = vec![env("svc", Some("prod"), 0.002)];
        r[IDX_BASELINE_Q + 2] = vec![env("svc", Some("prod"), 0.003)];
        r[IDX_SERVER_COUNT] = vec![row(&[("server", "svc")], 70.0)];
        r[IDX_ORG_INBOUND] = vec![row(&[("server", "agent-a")], 67.0)];

        let (input, _) = assemble(r.clone(), Some("prod")).unwrap();
        assert!(!input.node_only_services);
        assert_eq!(input.edges.len(), 1);
        let e = &input.edges[0];
        assert_eq!(
            (e.client.as_str(), e.requests, e.errors),
            ("svc", 10.0, 1.0)
        );
        assert_eq!(e.p50_ns, Some(1_000_000));
        assert_eq!(input.instances.get("agent-a"), Some(&2.0));
        assert_eq!(input.baselines.len(), 1);
        assert_eq!(input.nodes.len(), 1);
        assert_eq!(input.org_inbound.get("agent-a"), Some(&67.0));

        let (unfiltered, _) = assemble(r, None).unwrap();
        assert!(unfiltered.node_only_services);
        assert_eq!(unfiltered.edges.len(), 2);
        assert_eq!(unfiltered.instances.get("agent-a"), Some(&42.0));
    }

    #[tokio::test]
    async fn test_range_keeps_start_sample_but_not_the_restart_baseline_before_it() {
        let start = BASE + 60 * SECOND;
        let samples = [
            (start - super::super::state::BASELINE_OFFSET_MICROS, 0.0),
            (start, 2.0),
            (BASE + 120 * SECOND, 8.0),
            (BASE + 180 * SECOND, 10.0),
        ];
        let provider = RequestTotalProvider::with_samples(false, &[("svc", None)], &samples);
        let range_ms = (BASE + 180 * SECOND - start) / 1_000 + 1;
        let rows = engine_rows(provider, &q_requests("", false, range_ms)).await;
        assert_eq!(rows.len(), 1);
        assert!(
            (rows[0].sample.value - 8.0).abs() < 0.01,
            "{}",
            rows[0].sample.value
        );
    }

    #[tokio::test]
    async fn test_env_filter_through_engine_when_schema_lacks_agent_env() {
        let provider = RequestTotalProvider::new(false, &[("svc", None), ("agent", None)]);
        let (raw, input) = assemble_requests_via_engine(provider, "prod").await;
        assert_eq!(
            raw, 2,
            "the engine skips a matcher on a column the schema lacks"
        );
        assert!(input.edges.is_empty());
        assert!(!input.node_only_services);
    }

    #[tokio::test]
    async fn test_env_filter_through_engine_when_schema_has_agent_env() {
        let provider = RequestTotalProvider::new(
            true,
            &[
                ("svc", None),
                ("agent", Some("prod")),
                ("agent2", Some("dev")),
            ],
        );
        let (raw, input) = assemble_requests_via_engine(provider, "prod").await;
        assert_eq!(raw, 1);
        assert_eq!(input.edges.len(), 1);
        assert_eq!(input.edges[0].client, "agent");
        assert!(input.edges[0].requests > 0.0);
        assert_eq!(
            input.edges[0].streams.first().map(|s| s.0.as_str()),
            Some("default")
        );
    }

    #[test]
    fn test_assemble_sums_per_stream_split_into_one_identity() {
        let mut r = empty_results(PLAN_LEN_UNFILTERED);
        r[IDX_REQUESTS] = vec![
            edge_in("a", "b", "zeta", 30.0),
            edge_in("a", "b", "alpha", 70.0),
            edge_in("a", "b", "", 1.0),
            edge_in("a", "b", "mid", f64::NAN),
        ];
        r[IDX_SERVER_COUNT] = vec![
            row(&[("server", "b"), ("trace_stream", "zeta")], 20.0),
            row(&[("server", "b"), ("trace_stream", "alpha")], 5.0),
        ];
        let (input, _) = assemble(r, None).unwrap();
        assert_eq!(input.edges.len(), 1);
        let ab = &input.edges[0];
        assert_eq!(ab.requests, 101.0);
        assert_eq!(
            ab.streams,
            vec![
                ("alpha".to_string(), 70.0),
                ("mid".to_string(), 0.0),
                ("zeta".to_string(), 30.0)
            ]
        );
        assert_eq!(input.nodes.len(), 1);
        assert_eq!(input.nodes[0].requests_server, 25.0);
        assert_eq!(
            input.nodes[0].streams,
            vec![("alpha".to_string(), 5.0), ("zeta".to_string(), 20.0)]
        );
    }

    #[test]
    fn test_assemble_cross_stream_case_unfiltered() {
        let mut r = empty_results(PLAN_LEN_UNFILTERED);
        r[IDX_REQUESTS] = vec![edge_in("A", "B", "X", 100.0)];
        r[IDX_SERVER_COUNT] = vec![row(&[("server", "B"), ("trace_stream", "Y")], 100.0)];
        let (input, _) = assemble(r, None).unwrap();
        let unattributed = input.org_requests_server["B"] - input.org_inbound["B"];
        assert_eq!(unattributed, 0.0);
    }

    #[test]
    fn test_assemble_cross_stream_case_filtered() {
        let org_inbound = vec![
            row(&[("server", "B")], 100.0),
            row(&[("server", "B"), ("connection_type", "database")], 30.0),
        ];
        let mut r = empty_results(PLAN_LEN_FILTERED);
        r[IDX_REQUESTS] = vec![edge_in("A", "B", "X", 100.0)];
        r[IDX_ORG_INBOUND] = org_inbound.clone();
        r[IDX_ORG_SERVER_COUNT] = vec![row(&[("server", "B")], 100.0)];
        let (input, _) = assemble(r, None).unwrap();
        assert_eq!(input.edges.len(), 1);
        assert!(input.nodes.is_empty());
        assert_eq!(input.org_inbound["B"], 100.0);
        assert_eq!(input.org_requests_server["B"] - input.org_inbound["B"], 0.0);

        let mut r = empty_results(PLAN_LEN_FILTERED);
        r[IDX_SERVER_COUNT] = vec![row(&[("server", "B"), ("trace_stream", "Y")], 100.0)];
        r[IDX_ORG_INBOUND] = org_inbound;
        r[IDX_ORG_SERVER_COUNT] = vec![row(&[("server", "B")], 100.0)];
        let (input, _) = assemble(r, None).unwrap();
        assert!(input.edges.is_empty());
        assert_eq!(input.nodes.len(), 1);
        assert_eq!(input.org_requests_server["B"] - input.org_inbound["B"], 0.0);
    }

    #[tokio::test]
    async fn test_run_plan_lets_siblings_finish_before_failing() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let plan: Vec<Option<(String, i64)>> = (0..4).map(|i| Some((format!("q{i}"), 0))).collect();
        let completed = AtomicUsize::new(0);
        let completed = &completed;
        let ret = run_plan(&plan, &|q, _| async move {
            if q == "q0" {
                return Err(anyhow::anyhow!("boom"));
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            completed.fetch_add(1, Ordering::SeqCst);
            Ok(vec![])
        })
        .await;
        assert!(ret[0].is_err());
        assert!(ret[1..].iter().all(Result::is_ok));
        assert_eq!(completed.load(Ordering::SeqCst), 3);

        let ok = run_plan(&plan, &|_, _| async move { Ok(vec![row(&[], 1.0)]) }).await;
        assert_eq!(ok.len(), 4);
        assert_eq!(ok[3].as_ref().unwrap()[0].sample.value, 1.0);
    }

    #[tokio::test]
    async fn test_node_errors_are_unknown_when_the_error_query_fails_or_has_no_series() {
        let read = |failed: Result<Option<f64>, ()>| async move {
            fetch_topology_with(
                &ReadFilter::default(),
                0,
                60_000_000,
                Quantiles::Read,
                |q, _| async move {
                    if q.contains(M_SERVER_FAILED_TOTAL) {
                        return match failed {
                            Err(()) => Err(anyhow::anyhow!("boom")),
                            Ok(v) => Ok(v
                                .map(|v| vec![row(&[("server", "b")], v)])
                                .unwrap_or_default()),
                        };
                    }
                    if q.starts_with("sum by (server, trace_stream)") {
                        return Ok(vec![row(&[("server", "b"), ("trace_stream", "t")], 10.0)]);
                    }
                    Ok(vec![])
                },
            )
            .await
            .unwrap()
        };
        let (input, meta, _) = read(Err(())).await;
        assert_eq!(meta.degraded, vec!["server_failed"]);
        assert_eq!(input.nodes[0].requests_server, 10.0);
        assert_eq!(input.nodes[0].errors_server, None);
        let (input, meta, _) = read(Ok(None)).await;
        assert!(meta.degraded.is_empty());
        assert_eq!(input.nodes[0].errors_server, None);
        let (input, ..) = read(Ok(Some(0.0))).await;
        assert_eq!(input.nodes[0].errors_server, Some(0.0));
    }

    #[tokio::test]
    async fn test_service_identity_requires_server_counts_and_no_warnings() {
        for (failed, key, complete) in [
            (q_server_quantiles(V4_ONLY, 60_001), "server_p95", true),
            (q_server_count(V4_ONLY, 60_001), "server_count", false),
        ] {
            let failed = &failed;
            let (input, meta, _) = fetch_topology_with(
                &ReadFilter::default(),
                0,
                60_000_000,
                Quantiles::Read,
                |q, _| async move {
                    if &q == failed {
                        anyhow::bail!("query failed");
                    }
                    if q == q_requests(V4_ONLY, false, 60_001) {
                        return Ok(vec![edge("api", "orders", "database", 1.0)]);
                    }
                    Ok(vec![])
                },
            )
            .await
            .unwrap();
            assert_eq!(input.edges.len(), 1);
            assert!(meta.degraded.iter().any(|name| name == key));
            assert_eq!(service_identity_complete(&meta, &[]), complete, "{key}");
            assert!(!service_identity_complete(&meta, &["truncated".into()]));
        }
    }

    #[test]
    fn test_settle_plan_degrades_optional_queries_only() {
        let mut results: Vec<Result<Vec<InstantValue>, anyhow::Error>> =
            (0..PLAN_LEN_UNFILTERED).map(|_| Ok(vec![])).collect();
        results[IDX_INSTANCES] = Err(anyhow::anyhow!("boom"));
        results[IDX_BASELINE_Q] = Err(anyhow::anyhow!("boom"));
        let (settled, degraded) = settle_plan(results).unwrap();
        assert_eq!(settled.len(), PLAN_LEN_UNFILTERED);
        assert_eq!(degraded, vec!["instances", "baseline_p50"]);

        let mut results: Vec<Result<Vec<InstantValue>, anyhow::Error>> =
            (0..PLAN_LEN_UNFILTERED).map(|_| Ok(vec![])).collect();
        results[IDX_FAILED] = Err(anyhow::anyhow!("boom"));
        assert!(
            settle_plan(results)
                .unwrap_err()
                .to_string()
                .starts_with("failed query failed")
        );
    }

    #[test]
    fn test_collector_virtual_node_edges() {
        let mut r = empty_results(PLAN_LEN_UNFILTERED);
        r[IDX_REQUESTS] = vec![
            row(
                &[
                    ("client", "user"),
                    ("connection_type", "virtual_node"),
                    ("server", "gateway"),
                ],
                7.0,
            ),
            row(
                &[
                    ("client", "gateway"),
                    ("connection_type", "virtual_node"),
                    ("server", "unknown"),
                ],
                5.0,
            ),
            row(&[("client", "gateway"), ("server", "api")], 3.0),
        ];
        let (edges, dropped) = assemble_edges(&r);
        assert_eq!(dropped, 5);
        let ids: Vec<(&str, &str, &str, &str)> = edges
            .iter()
            .map(|e| {
                (
                    e.client.as_str(),
                    e.client_type.as_str(),
                    e.server.as_str(),
                    e.connection_type.as_str(),
                )
            })
            .collect();
        assert_eq!(
            ids,
            vec![("gateway", "", "api", ""), ("user", "user", "gateway", "")]
        );
        let (_, meta) = assemble(r, None).unwrap();
        assert_eq!(meta.unresolved.no_peer, 5);
    }

    #[test]
    fn test_processed_up_to_takes_max_and_skips_nan() {
        let rows = vec![row(&[], 5.0), row(&[], f64::NAN), row(&[], 9.0)];
        assert_eq!(processed_up_to(&rows), Some(9));
        assert_eq!(processed_up_to(&[row(&[], f64::NAN)]), None);
    }

    #[tokio::test]
    async fn test_quantiles_query_matches_one_query_per_quantile_bit_for_bit() {
        let range_ms = 120_001;
        let env = format!("{V4_ONLY},{ENV}");
        let cases = [
            (
                q_client_quantiles(V4_ONLY, false, range_ms),
                QUANTILES.map(|q| legacy_client_quantile(q, V4_ONLY, false, range_ms)),
            ),
            (
                q_client_quantiles(&env, true, range_ms),
                QUANTILES.map(|q| legacy_client_quantile(q, &env, true, range_ms)),
            ),
            (
                q_server_quantiles(V4_ONLY, range_ms),
                QUANTILES.map(|q| legacy_server_quantile(q, V4_ONLY, range_ms)),
            ),
        ];
        for (merged, legacy) in cases {
            for at in [BASE + 60 * SECOND, BASE + 180 * SECOND] {
                let rows = engine_rows_at(latency_provider(), &merged, at).await;
                let split = split_quantiles(Ok(rows));
                for (slot, legacy_q) in split.into_iter().zip(&legacy) {
                    let expected = engine_rows_at(latency_provider(), legacy_q, at).await;
                    assert!(!expected.is_empty(), "{legacy_q}");
                    assert_eq!(row_bits(&slot.unwrap()), row_bits(&expected), "{legacy_q}");
                }
            }
        }
    }

    #[tokio::test]
    async fn test_fetch_matches_the_per_quantile_plan() {
        let (start, end) = (BASE + 60 * SECOND, BASE + 180 * SECOND);
        let range_ms = (end - start) / 1_000 + 1;
        let f = ReadFilter::default();
        let new = fetch_topology_with(&f, start, end, Quantiles::Read, |q, at| async move {
            Ok(if q.contains("_bucket") {
                engine_rows_at(latency_provider(), &q, at).await
            } else {
                latency_counts(&q)
            })
        })
        .await
        .map(|(input, meta, _)| (input, meta))
        .unwrap();

        let mut legacy = vec![];
        let plan = plan_queries(&f, true, range_ms, (start, end), Quantiles::Read);
        let plan = slots(plan.unwrap());
        for (i, (q, at)) in plan.into_iter().enumerate() {
            let group = QUANTILE_GROUPS
                .into_iter()
                .find(|g| (*g..*g + 3).contains(&i));
            legacy.push(match group {
                Some(IDX_SERVER_Q) => {
                    let q = legacy_server_quantile(QUANTILES[i - IDX_SERVER_Q], V4_ONLY, range_ms);
                    engine_rows_at(latency_provider(), &q, at).await
                }
                Some(g) => {
                    let q = legacy_client_quantile(QUANTILES[i - g], V4_ONLY, false, range_ms);
                    engine_rows_at(latency_provider(), &q, at).await
                }
                None => latency_counts(&q),
            });
        }
        let old = assemble(legacy, None).unwrap();
        assert_eq!(new, old);
        let ab = new.0.edges.iter().find(|e| e.server == "b").unwrap();
        assert!(ab.p50_ns.is_some() && ab.p99_ns.is_some());
        assert!(
            new.0
                .edges
                .iter()
                .any(|e| e.server == "y" && e.p50_ns.is_none())
        );
        assert_eq!(new.0.baselines.len(), 3);
        assert!(
            new.0
                .nodes
                .iter()
                .any(|n| n.server == "db" && n.p95_ns.is_some())
        );
    }

    #[test]
    fn test_expand_quantiles_restores_assemble_slots() {
        let q = |phi: &str, v: f64| row(&[("server", "b"), (LABEL_QUANTILE, phi)], v);
        let mut issued: Vec<Result<Vec<InstantValue>, anyhow::Error>> =
            (0..ISSUED_FILTERED).map(|_| Ok(vec![])).collect();
        issued[IDX_SERVER_Q - 2] = Ok(vec![
            q("0.5", 1.0),
            q("0.95", 2.0),
            q("0.99", 3.0),
            q("0.42", 9.0),
        ]);
        issued[IDX_CLIENT_Q] = Err(anyhow::anyhow!("boom"));
        let expanded = expand_quantiles(issued);
        assert_eq!(expanded.len(), PLAN_LEN_FILTERED);
        for i in 0..3 {
            let rows = expanded[IDX_SERVER_Q + i].as_ref().unwrap();
            assert_eq!(rows.len(), 1);
            assert_eq!(rows[0].labels.len(), 1);
            assert_eq!(rows[0].sample.value, (i + 1) as f64);
        }
        let (_, degraded) = settle_plan(expanded).unwrap();
        assert_eq!(degraded, vec!["client_p50", "client_p95", "client_p99"]);

        let unfiltered = (0..ISSUED_UNFILTERED).map(|_| Ok(vec![])).collect();
        assert_eq!(expand_quantiles(unfiltered).len(), PLAN_LEN_UNFILTERED);
    }

    fn day_grid() -> Grid {
        Grid::spanning(WEDNESDAY_NOON - 24 * 3600 * SECOND, WEDNESDAY_NOON)
    }

    fn slice_row(labels: &[(&str, &str)], grid: &Grid, points: &[(usize, f64)]) -> RangeValue {
        RangeValue {
            labels: labels
                .iter()
                .map(|(k, v)| Arc::new(Label::new(*k, *v)))
                .collect(),
            samples: points
                .iter()
                .map(|(i, v)| Sample {
                    timestamp: grid.slice_end(*i),
                    value: *v,
                })
                .collect(),
            exemplars: None,
            time_window: None,
        }
    }

    fn edge_labels<'a>(
        stream: &'a str,
        client: &'a str,
        server: &'a str,
        client_type: &'a str,
    ) -> Vec<(&'a str, &'a str)> {
        vec![
            ("trace_stream", stream),
            ("client", client),
            ("server", server),
            ("client_type", client_type),
        ]
    }

    /// Answers the call and failed-call queries from canned rows and records the text.
    struct Canned<T> {
        calls: Vec<T>,
        failed: Vec<T>,
        warnings: Vec<String>,
        asked: Mutex<Vec<String>>,
    }

    impl<T: Clone> Canned<T> {
        async fn answer(&self, query: String) -> Result<Fetched<Vec<T>>, anyhow::Error> {
            let failed = query.contains(M_REQUEST_FAILED_TOTAL);
            self.asked.lock().unwrap().push(query);
            Ok(Fetched {
                value: if failed {
                    self.failed.clone()
                } else {
                    self.calls.clone()
                },
                warnings: self.warnings.clone(),
            })
        }

        fn asked(&self) -> Vec<String> {
            self.asked.lock().unwrap().clone()
        }
    }

    impl<T> Default for Canned<T> {
        fn default() -> Self {
            Self {
                calls: vec![],
                failed: vec![],
                warnings: vec![],
                asked: Mutex::new(vec![]),
            }
        }
    }

    async fn slices(
        canned: &Canned<RangeValue>,
        filter: &ReadFilter,
        max_series: usize,
    ) -> Result<Fetched<EdgeSlices>, anyhow::Error> {
        let services = ["b".to_string()];
        let budget = (day_grid(), max_series);
        fetch_edge_slices_with(filter, &services, budget, |q| canned.answer(q)).await
    }

    async fn neighbourhood(
        canned: &Canned<InstantValue>,
        filter: &ReadFilter,
        (source, max_series): (Source, usize),
    ) -> Result<Fetched<Vec<MetricEdge>>, anyhow::Error> {
        let services = ["b".to_string()];
        let budget = (source, max_series);
        fetch_neighbourhood_with(filter, &services, budget, |q| canned.answer(q)).await
    }

    #[test]
    fn test_edge_slice_queries_read_both_sides_of_v4_edges_on_the_meeting_range() {
        let services = ["x".to_string(), "y.z".to_string()];
        let narrowed = q_edge_slices(
            M_REQUEST_FAILED_TOTAL,
            &filter(Some("a"), Some("prod")),
            &services,
        )
        .unwrap();
        let sides = [
            "client=~\"x|y\\\\.z\"",
            "server=~\"x|y\\\\.z\",client!~\"x|y\\\\.z\"",
        ];
        assert_eq!(
            narrowed,
            sides.map(|side| format!(
                "sum by (trace_stream, agent_env, client, server, client_type) \
                 (increase({M_REQUEST_FAILED_TOTAL}{{trace_stream=\"a\",agent_env=\"prod\",\
                 {side}}}[300001ms]))"
            ))
        );
        let whole = q_edge_slices(M_REQUEST_TOTAL, &filter(None, None), &services).unwrap();
        assert!(whole.iter().all(|q| q.contains(V4_ONLY)));
        assert!(q_edge_slices(M_REQUEST_TOTAL, &filter(None, None), &[]).is_err());
    }

    #[test]
    fn test_edge_pairs_read_every_series_or_only_the_v4_ones() {
        let every = "sum by (agent_env, trace_stream, client, server) \
                     (increase(traces_service_graph_request_total[86400s]))";
        assert_eq!(q_edge_pairs(86_400, false), every);
        let v4 = every.replace("total[", "total{trace_stream!=\"\"}[");
        assert_eq!(q_edge_pairs(86_400, true), v4);
    }

    #[test]
    fn test_edge_kinds_read_the_v4_series_with_their_types_and_map_labels_to_fields() {
        assert_eq!(
            q_edge_kinds(86_400),
            "sum by (agent_env, trace_stream, client, client_type, server, connection_type) \
             (increase(traces_service_graph_request_total{trace_stream!=\"\"}[86400s])) > 0"
        );
        let labels = [
            ("agent_env", "prod"),
            ("trace_stream", "traces"),
            ("client", "checkout"),
            ("client_type", "queue"),
            ("server", "orders"),
            ("connection_type", "database"),
        ];
        let rows = [row(&labels, 3.0), row(&labels, 0.0)];
        let want = ["prod", "traces", "checkout", "queue", "orders", "database"];
        assert_eq!(edge_kinds_from(&rows), [want.map(str::to_string)]);
        let four = ["prod", "traces", "checkout", "orders"];
        assert_eq!(edge_pairs_from(&rows), [four.map(str::to_string)]);
    }

    #[tokio::test]
    async fn test_edge_slices_convert_rows_and_drop_what_is_not_drawn() {
        let grid = day_grid();
        let last = grid.len - 1;
        let canned = Canned {
            calls: vec![
                slice_row(&edge_labels("s", "a", "b", ""), &grid, &[(last - 1, 2.6)]),
                // the calls of both client types add up
                slice_row(
                    &edge_labels("s", "a", "b", "queue"),
                    &grid,
                    &[(last, 4.0), (last - 1, 1.0), (last - 2, f64::NAN)],
                ),
                slice_row(
                    &edge_labels("s", "user", "b", "user"),
                    &grid,
                    &[(last, 5.0)],
                ),
                slice_row(&edge_labels("s", "", "orphan", ""), &grid, &[(last, 9.0)]),
            ],
            failed: vec![slice_row(
                &edge_labels("s", "a", "b", ""),
                &grid,
                &[(last, 3.0)],
            )],
            ..Default::default()
        };
        let read = slices(&canned, &filter(None, None), 100)
            .await
            .unwrap()
            .value;

        assert_eq!(read.grid, grid);
        assert_eq!(read.calls.len(), 1);
        let ab = &read.calls[0];
        assert_eq!((ab.key.client.as_str(), ab.key.server.as_str()), ("a", "b"));
        assert_eq!(ab.calls[last], 4.0);
        // 2.6 rounds to 3 and the other variant adds 1; the NaN point reads as no calls
        assert_eq!(ab.calls[last - 1], 4.0);
        assert_eq!(ab.calls[last - 2], 0.0);
        assert_eq!(read.failed.len(), 1);
        assert_eq!(read.failed[0].calls[last], 3.0);
        assert_eq!(read.entries.len(), 1);
        assert_eq!(read.entries[0].calls[last], 5.0);
        // both sides of both metrics
        let asked = canned.asked();
        assert_eq!(asked.len(), 4);
        let failed = asked.iter().filter(|q| q.contains(M_REQUEST_FAILED_TOTAL));
        assert_eq!(failed.count(), 2);
    }

    #[test]
    fn test_a_service_named_user_keeps_its_calls_apart_from_entry_traffic() {
        let grid = day_grid();
        let rows = |entry: f64| {
            vec![
                slice_row(&edge_labels("s", "user", "b", ""), &grid, &[(3, 6.0)]),
                slice_row(&edge_labels("s", "user", "b", "user"), &grid, &[(3, entry)]),
            ]
        };
        for entry in [50.0, 0.0] {
            let (series, entries) = edge_series_from(rows(entry), &grid, None);
            assert_eq!(series.len(), 1);
            assert_eq!(series[0].key.client, "user");
            assert_eq!(series[0].calls[3], 6.0);
            assert_eq!(entries.len(), 1);
            assert_eq!(entries[0].calls[3], entry);
        }
    }

    #[test]
    fn test_edge_series_move_one_variant_and_sum_several() {
        let grid = day_grid();
        let row = |client_type: &str, at: usize, v: f64| {
            slice_row(&edge_labels("s", "a", "b", client_type), &grid, &[(at, v)])
        };
        let (alone, _) = edge_series_from(vec![row("", 3, 2.0)], &grid, None);
        assert_eq!(alone.len(), 1);
        assert_eq!(alone[0].calls.len(), grid.len);
        assert_eq!(alone[0].calls[3], 2.0);
        let rows = vec![row("", 3, 2.0), row("queue", 3, 5.0), row("db", 9, 1.0)];
        let (summed, _) = edge_series_from(rows, &grid, None);
        assert_eq!(summed.len(), 1);
        assert_eq!((summed[0].calls[3], summed[0].calls[9]), (7.0, 1.0));
    }

    #[tokio::test]
    async fn test_edge_slices_keep_only_the_selected_environment() {
        let grid = day_grid();
        let with_env = |env: &str| {
            let mut labels = edge_labels("s", "a", "b", "");
            labels.push(("agent_env", env));
            slice_row(&labels, &grid, &[(grid.len - 1, 3.0)])
        };
        let canned = Canned {
            calls: vec![with_env("prod"), with_env("dev")],
            ..Default::default()
        };
        let read = slices(&canned, &filter(None, Some("prod")), 100)
            .await
            .unwrap()
            .value;
        assert_eq!(read.calls.len(), 1);
        assert_eq!(read.calls[0].key.agent_env, "prod");
    }

    #[tokio::test]
    async fn test_edge_slices_past_the_series_cap_are_not_converted() {
        let grid = day_grid();
        let rows = ["a", "c"]
            .map(|c| slice_row(&edge_labels("s", c, "b", ""), &grid, &[(0, 2.0)]))
            .to_vec();
        let canned = Canned {
            failed: rows[..1].to_vec(),
            calls: rows,
            ..Default::default()
        };
        // each side answers both rows, and the failed-call side one
        let err = slices(&canned, &visible(None), 5).await.unwrap_err();
        assert_eq!(err.downcast_ref::<TooManySeries>().unwrap().0, 6);
        let read = slices(&canned, &visible(None), 6).await.unwrap().value;
        assert_eq!((read.calls.len(), read.failed.len()), (2, 1));
    }

    #[tokio::test]
    async fn test_edge_slices_pass_the_engine_warnings_through() {
        let canned = Canned {
            warnings: vec!["PromQL result truncated from 9 to 3 series".to_string()],
            ..Default::default()
        };
        let fetched = slices(&canned, &visible(None), 100).await.unwrap();
        assert_eq!(fetched.warnings.len(), 4);
        assert!(fetched.warnings[0].contains("truncated"));
    }

    #[test]
    fn test_neighbourhood_queries_read_a_day_of_requests_on_both_sides() {
        let services = ["b".to_string()];
        let v4 = q_neighbourhood(&filter(Some("a"), None), &services, true).unwrap();
        assert_eq!(
            v4,
            ["client=~\"b\"", "server=~\"b\",client!~\"b\""].map(|side| q_requests(
                &format!("trace_stream=\"a\",{side}"),
                false,
                86_400_001
            ))
        );
        let collector = q_neighbourhood(&filter(None, None), &services, false).unwrap();
        assert!(collector.iter().all(|q| !q.contains(V4_ONLY)));
        assert!(collector[0].contains("{trace_stream=\"\",client=~\"b\"}[1d1ms]"));
        let by_env = q_neighbourhood(&filter(None, Some("prod")), &services, true).unwrap();
        assert!(by_env[1].starts_with(&format!("sum by ({EDGE_BY_ENV}, trace_stream)")));
    }

    #[tokio::test]
    async fn test_neighbourhood_counts_a_series_both_sides_returned_once() {
        // b calls c and is called by a; both queries answer every row
        let canned = Canned {
            calls: vec![
                edge_in("a", "b", "s", 40.0),
                edge_in("a", "b", "t", 2.0),
                edge_in("b", "c", "s", 7.0),
                edge("b", "unknown", COLLECTOR_VIRTUAL_NODE, 3.0),
            ],
            ..Default::default()
        };
        let read = neighbourhood(&canned, &visible(None), (Source::V4, 100))
            .await
            .unwrap();
        assert!(read.warnings.is_empty());
        let edges: Vec<_> = read
            .value
            .iter()
            .map(|e| (e.client.as_str(), e.server.as_str(), e.requests))
            .collect();
        assert_eq!(edges, [("a", "b", 42.0), ("b", "c", 7.0)]);
        assert_eq!(
            read.value[0].streams,
            [("s".to_string(), 40.0), ("t".to_string(), 2.0)]
        );
        assert_eq!(canned.asked().len(), 2);
    }

    #[tokio::test]
    async fn test_neighbourhood_keeps_the_selected_environment_and_its_cap() {
        let in_env = |client: &str, env: &str| {
            row(
                &[("client", client), ("server", "b"), ("agent_env", env)],
                5.0,
            )
        };
        let canned = Canned {
            calls: vec![in_env("a", "prod"), in_env("x", "dev")],
            ..Default::default()
        };
        let prod = filter(None, Some("prod"));
        let read = neighbourhood(&canned, &prod, (Source::V4, 4))
            .await
            .unwrap();
        assert_eq!(read.value.len(), 1);
        assert_eq!(read.value[0].client, "a");
        // the cap counts the rows of both sides before any is dropped
        let err = neighbourhood(&canned, &prod, (Source::V4, 3))
            .await
            .unwrap_err();
        assert_eq!(err.downcast_ref::<TooManySeries>().unwrap().0, 4);
    }

    #[tokio::test]
    async fn test_neighbourhood_reads_the_series_the_live_read_used() {
        let canned = Canned::<InstantValue>::default();
        neighbourhood(&canned, &filter(None, None), (Source::Collector, 100))
            .await
            .unwrap();
        assert!(canned.asked().iter().all(|q| q.contains(COLLECTOR_ONLY)));
        let canned = Canned::<InstantValue>::default();
        neighbourhood(&canned, &filter(None, None), (Source::V4, 100))
            .await
            .unwrap();
        assert!(canned.asked().iter().all(|q| q.contains(V4_ONLY)));
    }

    #[tokio::test]
    async fn test_neighbourhood_sides_through_engine_read_each_series_once() {
        // every series is served by `b`; the self edge has both ends among the services
        let clients = [("a", None), ("b", None), ("a", None)];
        let streams = [None, None, Some("default")];
        let samples: Vec<(i64, f64)> = (0..10)
            .map(|step| (WEDNESDAY_NOON - (10 - step) * 60 * SECOND, step as f64))
            .collect();
        let services = ["b".to_string()];
        let mut found = vec![];
        for q in q_neighbourhood(&filter(None, None), &services, false).unwrap() {
            let provider = RequestTotalProvider::build(false, &clients, &streams, &samples);
            let rows = engine_rows_at(provider, &q, WEDNESDAY_NOON).await;
            found.push(
                rows.iter()
                    .map(|r| r.labels.get_value("client"))
                    .collect::<Vec<_>>(),
            );
        }
        assert_eq!(
            found,
            [["b"], ["a"]],
            "the v4 series is not the collector view's"
        );
    }

    #[test]
    fn test_a_range_read_keeps_the_engines_warnings_and_its_series() {
        use promql_service::search::SearchResponse;
        let series = RangeValue::default();
        let partial = SearchResponse {
            value: Value::Matrix(vec![series.clone()]),
            warnings: vec!["node 2 failed".to_string()],
        };
        let kept = matrix_of(partial, "q").unwrap();
        assert_eq!(kept.value.len(), 1);
        assert_eq!(kept.warnings, ["node 2 failed"]);
        let single = SearchResponse {
            value: Value::Range(series),
            warnings: vec![],
        };
        assert_eq!(matrix_of(single, "q").unwrap().value.len(), 1);
        let none = SearchResponse {
            value: Value::None,
            warnings: vec![],
        };
        assert!(matrix_of(none, "q").unwrap().value.is_empty());
        let scalar = SearchResponse {
            value: Value::Float(1.0),
            warnings: vec![],
        };
        assert!(matrix_of(scalar, "q").is_err());
    }

    #[tokio::test]
    async fn test_a_graph_read_without_quantiles_leaves_their_slots_empty_not_degraded() {
        let read = |quantiles| async move {
            let seen = Mutex::new(vec![]);
            let seen_ref = &seen;
            let window = (0, 60_000_000);
            let (input, meta, _) = fetch_topology_with(
                &ReadFilter::default(),
                window.0,
                window.1,
                quantiles,
                |q, _| async move {
                    let bucket = q.contains("_bucket");
                    let requests = q == q_requests(V4_ONLY, false, 60_001);
                    seen_ref.lock().unwrap().push(q);
                    if bucket {
                        anyhow::bail!("quantiles timed out");
                    }
                    Ok(match requests {
                        true => vec![edge("api", "orders", "", 1.0)],
                        false => vec![],
                    })
                },
            )
            .await
            .unwrap();
            (seen.into_inner().unwrap(), input, meta)
        };
        let (issued, input, meta) = read(Quantiles::Apart).await;
        assert_eq!(issued.len(), ISSUED_UNFILTERED - QUANTILE_GROUPS.len());
        assert!(issued.iter().all(|q| !q.contains("_bucket")));
        assert!(meta.degraded.is_empty());
        assert_eq!(input.edges.len(), 1);
        let (issued, _, meta) = read(Quantiles::Read).await;
        assert_eq!(issued.len(), ISSUED_UNFILTERED);
        assert_eq!(meta.degraded.len(), 3 * QUANTILE_GROUPS.len());
    }

    #[test]
    fn test_latency_queries_narrow_to_the_drawn_names_up_to_the_cap() {
        let names = |n: usize| (0..n).map(|i| format!("s{i}")).collect::<Vec<_>>();
        let window = (BASE, BASE + 60 * SECOND);
        let range = range_ms_of(window.0, window.1);
        let both = filter(Some("default"), Some("prod"));
        let plan = |f: &ReadFilter, v4_only, servers: &[String], nodes: &[String]| {
            latency_plan(f, v4_only, (servers, nodes), window, 500).unwrap()
        };
        let one = names(1);
        let narrowed = |base: &str| format!("{base},server=~\"s0\"");
        let [client, server, baseline] = plan(&both, true, &one, &one);
        let client_q = q_client_quantiles(&narrowed(BOTH), true, range);
        assert_eq!(client, Some((client_q.clone(), window.1)));
        assert_eq!(
            server,
            Some((q_server_quantiles(&narrowed(M), range), window.1))
        );
        assert_eq!(baseline, Some((client_q, window.0)));

        let at_cap = names(500);
        let every = format!("server=~\"{}\"", at_cap.join("|"));
        let [client, server, baseline] = plan(&both, true, &at_cap, &at_cap);
        for planned in [client, server, baseline] {
            assert!(planned.unwrap().0.contains(&every));
        }
        let past_cap = names(501);
        let [client, server, baseline] = plan(&both, true, &past_cap, &past_cap);
        assert_eq!(client.unwrap().0, q_client_quantiles(BOTH, true, range));
        assert_eq!(server.unwrap().0, q_server_quantiles(M, range));
        assert_eq!(baseline.unwrap().0, q_client_quantiles(BOTH, true, range));

        let [client, server, baseline] = plan(&both, true, &[], &one);
        assert!(client.is_none() && baseline.is_none() && server.is_some());
        assert_eq!(plan(&both, true, &one, &[])[1], None);

        let [client, server, _] = plan(&ReadFilter::default(), false, &one, &one);
        let bare = "server=~\"s0\"";
        assert_eq!(client.unwrap().0, q_client_quantiles(bare, false, range));
        assert_eq!(server.unwrap().0, q_server_quantiles(bare, range));
        let [client, ..] = plan(&ReadFilter::default(), true, &one, &one);
        let v4 = narrowed(V4_ONLY);
        assert_eq!(client.unwrap().0, q_client_quantiles(&v4, false, range));
    }

    fn latency_row(env: &str, phi: &str, secs: f64) -> InstantValue {
        let labels = [
            ("client", "a"),
            ("server", "b"),
            ("agent_env", env),
            (LABEL_QUANTILE, phi),
        ];
        row(&labels, secs)
    }

    #[tokio::test]
    async fn test_a_failed_or_partial_latency_query_is_named_degraded() {
        let names = vec!["b".to_string()];
        let read = |q: String, _| async move {
            if q.contains(M_SERVER_SECONDS) {
                anyhow::bail!("server quantiles timed out");
            }
            Ok(Fetched {
                value: vec![latency_row("", "0.5", 0.002)],
                warnings: vec!["a querier did not answer".to_string()],
            })
        };
        let names = (names.as_slice(), names.as_slice());
        let window = (0, 60_000_000);
        let f = ReadFilter::default();
        let latency = fetch_latency_with(&f, names, window, (Source::V4, 500), read).await;
        let all: Vec<&str> = QUANTILE_GROUPS
            .iter()
            .flat_map(|g| PLAN_NAMES[*g..*g + 3].iter().copied())
            .collect();
        let mut degraded = latency.degraded.clone();
        degraded.sort_by_key(|d| PLAN_NAMES.iter().position(|n| n == d));
        assert_eq!(degraded, all);
        let ab = (
            "a".to_string(),
            String::new(),
            "b".to_string(),
            String::new(),
        );
        assert_eq!(latency.value.edges[&ab], [Some(2_000_000), None, None]);
        assert!(latency.value.servers.is_empty());
        assert!(latency.value.baselines.is_empty());
    }

    #[tokio::test]
    async fn test_latency_rows_keep_only_the_selected_environment() {
        let names = vec!["b".to_string()];
        let read = |_, _| async move {
            Ok(Fetched {
                value: QUANTILES
                    .iter()
                    .flat_map(|q| {
                        let phi = q.to_string();
                        [
                            latency_row("prod", &phi, 0.002),
                            latency_row("dev", &phi, 0.009),
                        ]
                    })
                    .collect(),
                warnings: vec![],
            })
        };
        let names = (names.as_slice(), names.as_slice());
        let f = filter(None, Some("prod"));
        let latency = fetch_latency_with(&f, names, (0, 60_000_000), (Source::V4, 500), read).await;
        assert!(latency.degraded.is_empty());
        let edges: Vec<_> = latency.value.edges.values().copied().collect();
        assert_eq!(edges, [[Some(2_000_000); 3]]);
        let baselines: Vec<_> = latency.value.baselines.values().copied().collect();
        assert_eq!(baselines, [(2_000_000, 2_000_000, 2_000_000)]);
    }

    #[test]
    fn test_latency_degraded_queries_join_in_the_single_read_order() {
        let mut degraded = vec!["server_count".to_string(), "unresolved".to_string()];
        let latency = vec!["baseline_p99".to_string(), "client_p50".to_string()];
        merge_degraded(&mut degraded, latency);
        assert_eq!(
            degraded,
            ["client_p50", "server_count", "unresolved", "baseline_p99"]
        );
    }

    #[cfg(feature = "enterprise")]
    mod latency_apart {
        use std::ops::Range;

        use config::meta::service_graph::{NeighbourhoodStatus, ServiceEdge, ServiceGraphData};
        use infra::table::alert_incident_links::IncidentSummary;
        use o2_enterprise::enterprise::{
            alerts::{
                incident_links::view::Listed,
                incident_map::{
                    reads::Anchored,
                    stages::{Asked, Context, GraphRead, build, graph_with_neighbourhood},
                },
            },
            service_graph::{
                build_topology_v4,
                topology_v4::{fill_latency, latency_names},
            },
        };

        use super::*;

        const WINDOW: (i64, i64) = (BASE + 90 * SECOND, BASE + 180 * SECOND);
        const ALL: Range<i64> = 0..10;
        /// Steps before the window: the previous same-length range only.
        const EARLY: Range<i64> = 0..5;
        const CLIENT_BUCKETS: &str = "client_seconds_bucket";
        const SERVER_BUCKETS: &str = "server_seconds_bucket";

        #[derive(Clone, Copy)]
        enum Fault {
            Fails(&'static str),
            Warns(&'static str),
        }

        type SeriesLabels = Vec<(&'static str, &'static str)>;

        fn counter(labels: SeriesLabels, steps: Range<i64>, rate: f64) -> Series {
            let samples = steps.map(|s| (BASE + s * 20 * SECOND, s as f64 * rate));
            (labels, samples.collect())
        }

        fn buckets(
            labels: &SeriesLabels,
            steps: Range<i64>,
            rates: &[(&'static str, f64)],
        ) -> Vec<Series> {
            rates
                .iter()
                .map(|(le, rate)| {
                    let mut labels = labels.clone();
                    labels.push(("le", le));
                    counter(labels, steps.clone(), *rate)
                })
                .collect()
        }

        /// Entry, two-type, previous-range-only, walk and quiet edges, and a dependency with a
        /// node series; without `stream`, a collector-only organization.
        fn fixture(stream: Option<&'static str>) -> RequestTotalProvider {
            let labelled = |pairs: &[(&'static str, &'static str)]| {
                let mut labels = pairs.to_vec();
                labels.extend(stream.map(|s| ("trace_stream", s)));
                labels
            };
            let edge = |client, client_type, server, ct| {
                labelled(&[
                    ("client", client),
                    ("client_type", client_type),
                    ("server", server),
                    ("connection_type", ct),
                ])
            };
            let node = |server| labelled(&[("server", server)]);
            let fast = [("0.005", 2.0), ("0.01", 3.0), ("0.1", 4.0), ("+Inf", 4.0)];
            let slow = [("0.01", 1.0), ("0.1", 2.0), ("1", 4.0), ("+Inf", 4.0)];
            let calls = [
                (edge("user", "user", "a", ""), ALL, &fast),
                (edge("a", "", "b", ""), ALL, &fast),
                (edge("a", "", "cache", "database"), ALL, &fast),
                (edge("a", "", "cache", "rpc"), ALL, &slow),
                (edge("a", "", "cache", "queue"), EARLY, &slow),
                (edge("b", "", "c", ""), ALL, &slow),
                (edge("a", "", "pg", "database"), ALL, &fast),
                (edge("z", "", "q", ""), ALL, &fast),
            ];
            let (mut requests, mut client) = (vec![], vec![]);
            for (labels, steps, rates) in calls {
                client.extend(buckets(&labels, steps.clone(), rates));
                requests.push(counter(labels, steps, 5.0));
            }
            requests.push(counter(edge("a", "", "q", ""), EARLY, 5.0));
            let failed = ["b", "c"].map(|to| {
                let from = if to == "b" { "a" } else { "b" };
                counter(edge(from, "", to, ""), ALL, 1.0)
            });
            let (mut server, mut counts) = (vec![], vec![]);
            for s in ["a", "b", "c", "q"] {
                server.extend(buckets(&node(s), ALL, &slow));
                counts.push(counter(node(s), ALL, 5.0));
            }
            server.extend(buckets(&node("pg"), ALL, &fast));
            counts.push(counter(node("pg"), ALL, 0.0));
            let empty = |metric: &str| (metric.to_string(), vec![]);
            metric_provider(&[
                (M_REQUEST_TOTAL.to_string(), requests),
                (M_REQUEST_FAILED_TOTAL.to_string(), failed.to_vec()),
                (format!("{M_CLIENT_SECONDS}_bucket"), client),
                (format!("{M_SERVER_SECONDS}_bucket"), server),
                (format!("{M_SERVER_SECONDS}_count"), counts),
                empty(M_SERVER_FAILED_TOTAL),
                empty(M_UNRESOLVED_TOTAL),
                empty(M_AGENT_INSTANCES),
                empty(PROCESSED_TIMESTAMP_STREAM),
            ])
        }

        /// The engine's answer as [instant_fetched] converts it.
        async fn engine_value(
            provider: RequestTotalProvider,
            query: &str,
            at_micros: i64,
        ) -> Result<Vec<InstantValue>, anyhow::Error> {
            let at = std::time::UNIX_EPOCH + std::time::Duration::from_micros(at_micros as u64);
            let query_ctx = Arc::new(QueryContext {
                trace_id: "sg_latency_test".to_string(),
                org_id: "org".to_string(),
                query_exemplars: false,
                query_data: false,
                use_cache: false,
                timeout: 30,
                search_event_type: None,
                regions: vec![],
                clusters: vec![],
                is_super_cluster: false,
                search_event_context: None,
            });
            let stmt = promql_parser::parser::EvalStmt {
                expr: promql_parser::parser::parse(query).map_err(anyhow::Error::msg)?,
                start: at,
                end: at,
                interval: std::time::Duration::from_micros(INSTANT_STEP_MICROS as u64),
                lookback_delta: std::time::Duration::from_secs(300),
            };
            let mut ctx = PromqlContext::new(query_ctx, provider, vec![]);
            match ctx.exec("sg_latency_test", stmt).await?.0 {
                Value::Vector(v) => Ok(v),
                Value::Instant(i) => Ok(vec![i]),
                Value::None => Ok(vec![]),
                other => anyhow::bail!("{} instead of a vector: {query}", other.get_type()),
            }
        }

        async fn engine_read(
            stream: Option<&'static str>,
            fault: Option<Fault>,
            (q, at): (String, i64),
        ) -> Result<Fetched<Vec<InstantValue>>, anyhow::Error> {
            if let Some(Fault::Fails(m)) = fault
                && q.contains(m)
            {
                anyhow::bail!("{m} timed out");
            }
            let warned = matches!(fault, Some(Fault::Warns(m)) if q.contains(m));
            Ok(Fetched {
                value: engine_value(fixture(stream), &q, at).await?,
                warnings: match warned {
                    true => vec!["a querier did not answer".to_string()],
                    false => vec![],
                },
            })
        }

        fn tab() -> Context {
            let row = IncidentSummary {
                id: "i0".to_string(),
                status: "open".to_string(),
                severity: "P2".to_string(),
                title: None,
                group_values: serde_json::json!({"service": "a"}),
                first_alert_at: WINDOW.0,
                last_alert_at: WINDOW.1,
                resolved_at: None,
            };
            let listed = Listed {
                rows: vec![row],
                total: 1,
            };
            let asked = Asked {
                subject: Some("i0".to_string()),
                around: vec![],
                around_incidents: false,
            };
            Context::new((listed, Anchored::default()), asked, true)
        }

        /// The tab's graph as the incident response builds it, the latency read beside the drawn
        /// services' reads when the graph read left it out.
        async fn tab_graph(
            stream: Option<&'static str>,
            quantiles: Quantiles,
            fault: Option<Fault>,
        ) -> (ServiceGraphData, Source) {
            let (f, (start, end)) = (ReadFilter::default(), WINDOW);
            let warnings = Mutex::new(vec![]);
            let warnings_ref = &warnings;
            let read = fetch_topology_with(&f, start, end, quantiles, |q, at| async move {
                let read = engine_read(stream, fault, (q, at)).await?;
                warnings_ref.lock().unwrap().extend(read.warnings);
                Ok(read.value)
            });
            let (input, meta, source) = read.await.unwrap();
            let warnings = warnings.into_inner().unwrap();
            let ctx = tab();
            let complete = service_identity_complete(&meta, &warnings);
            let built = build(
                &ctx,
                GraphRead {
                    input,
                    meta,
                    complete,
                },
            );
            let seeds = built.seeds.clone().unwrap();
            assert!(!seeds.is_empty());
            let quiet = match warnings.is_empty() {
                true => {
                    let run = |q| engine_read(stream, fault, (q, end));
                    let read = fetch_neighbourhood_with(&f, &seeds, (source, 3_000), run).await;
                    let edges = read.unwrap().value;
                    Ok(build_topology_v4(TopologyInput {
                        edges,
                        ..Default::default()
                    }))
                }
                false => Err(NeighbourhoodStatus::Truncated),
            };
            let (graph, meta, _, parts) = built.into_parts();
            let mut data = graph_with_neighbourhood(graph, meta, Some(quiet));
            if quantiles == Quantiles::Apart {
                let names = latency_names(&data.nodes, &data.edges);
                let names = (names.servers.as_slice(), names.nodes.as_slice());
                let run = |q, at| engine_read(stream, fault, (q, at));
                let read = fetch_latency_with(&f, names, WINDOW, (source, 500), run).await;
                fill_latency(&mut data.nodes, &mut data.edges, &parts, &read.value);
                let meta = data.meta.as_mut().unwrap();
                merge_degraded(&mut meta.degraded, read.degraded);
            }
            (data, source)
        }

        fn edge_of<'a>(
            data: &'a ServiceGraphData,
            from: Option<&str>,
            to: &str,
        ) -> &'a ServiceEdge {
            data.edges
                .iter()
                .find(|e| e.from.as_deref() == from && e.to == to)
                .unwrap_or_else(|| panic!("edge {from:?} -> {to} missing"))
        }

        #[tokio::test]
        async fn test_latency_read_apart_gives_the_single_read_response_field_by_field() {
            for (stream, source) in [(Some("default"), Source::V4), (None, Source::Collector)] {
                let (single, read_from) = tab_graph(stream, Quantiles::Read, None).await;
                assert_eq!(read_from, source);
                let (two_step, _) = tab_graph(stream, Quantiles::Apart, None).await;
                assert_eq!(
                    serde_json::to_value(&two_step).unwrap(),
                    serde_json::to_value(&single).unwrap(),
                    "{source:?}"
                );
                assert!(edge_of(&single, None, "a").p50_latency_ns > 0);
                let cache = edge_of(&single, Some("a"), "cache");
                assert!(cache.baseline_p99_latency_ns.is_some());
                assert!(edge_of(&single, Some("b"), "c").p99_latency_ns > 0);
                assert!(edge_of(&single, Some("a"), "q").no_traffic);
                let node = |id: &str| single.nodes.iter().find(|n| n.id == id).unwrap();
                assert!(node("q").p50_server_ns.is_some());
                assert_eq!(node("pg").kind, "database");
                assert_eq!(node("pg").p50_server_ns, None);
            }
        }

        #[tokio::test]
        async fn test_a_failed_or_partial_quantile_query_keeps_the_neighbours_and_is_named() {
            let client_names = [
                "client_p50",
                "client_p95",
                "client_p99",
                "baseline_p50",
                "baseline_p95",
                "baseline_p99",
            ];
            for (fault, kept) in [
                (Fault::Fails(CLIENT_BUCKETS), false),
                (Fault::Warns(CLIENT_BUCKETS), true),
            ] {
                let (data, _) = tab_graph(Some("default"), Quantiles::Apart, Some(fault)).await;
                let meta = data.meta.as_ref().unwrap();
                assert_eq!(meta.neighbourhood, Some(NeighbourhoodStatus::Ok));
                assert!(edge_of(&data, Some("a"), "q").no_traffic);
                for name in client_names {
                    assert!(meta.degraded.iter().any(|d| d == name), "{name}");
                }
                assert_eq!(edge_of(&data, None, "a").p50_latency_ns > 0, kept);
            }
            let failed = Some(Fault::Fails(SERVER_BUCKETS));
            let (data, _) = tab_graph(Some("default"), Quantiles::Apart, failed).await;
            let meta = data.meta.as_ref().unwrap();
            assert!(meta.degraded.iter().any(|d| d == "server_p50"));
            assert!(data.nodes.iter().all(|n| n.p50_server_ns.is_none()));

            let partial = Some(Fault::Warns(CLIENT_BUCKETS));
            let (single, _) = tab_graph(Some("default"), Quantiles::Read, partial).await;
            let neighbourhood = single.meta.unwrap().neighbourhood;
            assert_eq!(neighbourhood, Some(NeighbourhoodStatus::Truncated));
        }
    }
}
