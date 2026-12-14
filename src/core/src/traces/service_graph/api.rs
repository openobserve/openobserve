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

//! Service Graph API - HTTP Handlers
//!
//! HTTP handlers for the service graph, read from the v4 metrics.

#[cfg(feature = "enterprise")]
use std::collections::HashSet;
#[cfg(any(feature = "enterprise", test))]
use std::future::Future;

use axum::response::Response as HttpResponse;
use common::meta::http::HttpResponse as MetaHttpResponse;
#[cfg(feature = "enterprise")]
use config::meta::service_graph::{
    ItemMemory, RememberedStatus, ServiceEdge, ServiceNode, TopologyInput,
};
#[cfg(any(feature = "enterprise", test))]
use config::meta::stream::StreamType;
use serde::Deserialize;

#[cfg(feature = "enterprise")]
use super::v4::remembered::{RememberedRead, compute_states, seen_edges, seen_nodes};
#[cfg(feature = "enterprise")]
use crate::alerts::incident_links::{Listed, listed_in_window, overlay, services_of};
#[cfg(any(feature = "enterprise", test))]
use crate::authz::{
    StreamAccessChecker, check_each,
    list::{
        AuthzUnavailable, Bypass, Identity, LegacyChecks, ListCaller, ListMode, ObjectRef,
        ObjectsQuery, OrgWideCheck, SITE_SERVICE_GRAPH, Scope, ShadowComparison, StreamAnswer,
        StreamSet, answer_in_mode_with, request_wide_answers, scoped_type_answers,
    },
};

#[cfg(feature = "enterprise")]
const EDGE_HISTORY_WINDOW_MICROS: i64 = 24 * 60 * 60 * 1_000_000;
/// Past this many live edges the remembered read is skipped; the view must be narrowed.
#[cfg(feature = "enterprise")]
const REMEMBERED_MAX_LIVE_EDGES: usize = 1_000;
/// Past this many history series, edge variants and nodes together, the read is not converted.
#[cfg(feature = "enterprise")]
const REMEMBERED_MAX_SERIES: usize = 3_000;
/// Every graph load waits on the remembered read, so past this it comes back without it.
#[cfg(feature = "enterprise")]
const REMEMBERED_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);
// Allows clock skew while keeping every bound far from i64 overflow in the step alignment.
#[cfg(any(feature = "enterprise", test))]
const MAX_FUTURE_MICROS: i64 = 24 * 60 * 60 * 1_000_000;
// A stream's own retention can outlast the global one, so the cap never drops below the default.
#[cfg(any(feature = "enterprise", test))]
const MIN_MAX_WINDOW_DAYS: i64 = 3650;
#[cfg(any(feature = "enterprise", test))]
const DAY_MICROS: i64 = 24 * 60 * 60 * 1_000_000;
#[cfg(any(feature = "enterprise", test))]
const TRACE_STREAM_PRELUDE: OrgWideCheck<'static> = OrgWideCheck {
    resource: "traces",
    permission: "GET",
    use_all_org: true,
    use_self_context: false,
    use_self_parent: false,
};

/// Query parameters for service graph API
#[derive(Debug, Default, Deserialize)]
pub struct ServiceGraphQuery {
    pub start_time: Option<i64>,
    pub end_time: Option<i64>,
    pub filter: Option<String>,
    pub stream_name: Option<String>,
    pub agent_id: Option<String>,
    pub agent_name: Option<String>,
    pub agent_env: Option<String>,
    /// Adds the nodes and edges seen in the last fourteen days, and the state of each.
    pub remembered: Option<bool>,
    /// Comma-separated service names; narrows the reads to edges touching them.
    pub around: Option<String>,
    /// Adds the incidents active in the window, placed on the nodes, and the links among them.
    pub incidents: Option<bool>,
    /// With `incidents`: narrows the reads to the incidents' services and their neighbours.
    pub around_incidents: Option<bool>,
}

impl ServiceGraphQuery {
    #[cfg(any(feature = "enterprise", test))]
    fn around_services(&self) -> Option<Vec<String>> {
        let names: std::collections::BTreeSet<String> = self
            .around
            .as_deref()?
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .collect();
        (!names.is_empty()).then(|| names.into_iter().collect())
    }
}

/// Query parameters for edge trend endpoint
#[derive(Debug, Deserialize)]
pub struct EdgeHistoryQuery {
    pub client_service: Option<String>,
    pub server_service: Option<String>,
    pub start_time: Option<i64>,
    pub end_time: Option<i64>,
    pub stream_name: Option<String>,
}

/// The trace streams one request reads, after its user's stream permissions are applied.
#[cfg(any(feature = "enterprise", test))]
#[derive(Debug, PartialEq)]
struct StreamScope {
    trace_stream: Option<String>,
    /// `None` when the user may read every trace stream.
    visible_streams: Option<Vec<String>>,
}

/// What the remembered states are judged against.
#[cfg(feature = "enterprise")]
struct RememberedContext {
    at: i64,
    flush_secs: i64,
    env_scoped: bool,
    node_only_services: bool,
    /// A node outside it, read only through edges, gets no state.
    around: Option<Vec<String>>,
    /// Live nodes outside the neighbourhood; one the history brings back keeps its live record.
    pruned: Vec<ServiceNode>,
}

/// GetCurrentTopology
#[utoipa::path(
    get,
    path = "/{org_id}/traces/service_graph/topology/current",
    context_path = "/api",
    tag = "Traces",
    operation_id = "GetCurrentServiceGraphTopology",
    summary = "Get current service graph topology",
    description = "Returns the service graph topology for the time range (default: last 60 minutes), read from the service graph metrics. Only the trace streams the user may read are included.",
    security(
        ("Authorization" = [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("start_time" = Option<i64>, Query, description = "Start of the window (microseconds); with end_time, replaces the last 60 minutes"),
        ("end_time" = Option<i64>, Query, description = "End of the window (microseconds); with start_time, replaces the last 60 minutes"),
        ("stream_name" = Option<String>, Query, description = "Optional stream name to filter service graph topology"),
        ("remembered" = Option<bool>, Query, description = "Also return the nodes and edges seen in the fourteen days before end_time, with silent and idle states"),
        ("around" = Option<String>, Query, description = "Comma-separated service names; only edges touching them are read"),
        ("incidents" = Option<bool>, Query, description = "Also return the incidents active in the window, placed on the nodes, and the links among them; needs the permission to list incidents"),
        ("around_incidents" = Option<bool>, Query, description = "With incidents: read only the edges touching the incidents' services"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = config::meta::service_graph::ServiceGraphData),
        (status = 400, description = "Invalid time window (negative start_time, end_time not after start_time, end_time more than a day ahead, or longer than the data retention, at least 3650 days) or a stream name the metrics query cannot quote", content_type = "application/json", body = String),
        (status = 403, description = "Forbidden: an enterprise feature, the user may not read the requested trace stream or any trace stream, or incidents were asked for without the permission to list them", content_type = "application/json", body = String),
        (status = 500, description = "Internal Server Error", content_type = "application/json", body = ()),
        (status = 503, description = "Permission service unavailable", body = inline(crate::authz::list::AuthzUnavailableBody),
            headers(("Retry-After" = u32, description = "3 seconds"), ("X-O2-Authz" = String, description = "unavailable"))),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Traces", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true}))
    )
)]
#[cfg(feature = "enterprise")]
pub async fn get_current_topology(
    org_id: &str,
    user_id: &str,
    query: ServiceGraphQuery,
) -> HttpResponse {
    let (start_time, end_time) = match resolve_window(
        query.start_time,
        query.end_time,
        chrono::Utc::now().timestamp_micros(),
        super::DEFAULT_QUERY_WINDOW_MINUTES * 60 * 1_000_000,
        max_window_days(config::get_config().compact.data_retention_days),
    ) {
        Ok(window) => window,
        Err(e) => return MetaHttpResponse::bad_request(e),
    };

    let selected = trace_stream_filter(query.stream_name.clone());
    let readable =
        match readable_trace_streams(org_id, user_id, selected.as_deref(), &Scope::every()).await {
            Ok(readable) => readable,
            Err(err) => return crate::authz::list::authz_unavailable_response(err),
        };
    let viewer_streams = readable.clone();
    let Some(scope) = scope_streams(selected, readable) else {
        return MetaHttpResponse::forbidden("Unauthorized Access");
    };
    let filter = v4_read_filter(&query, scope);
    if let Err(e) = filter.validate() {
        return MetaHttpResponse::bad_request(e);
    }
    let listed = match listed_incidents(org_id, user_id, &query, (start_time, end_time)).await {
        Ok(listed) => listed,
        Err(response) => return response,
    };
    let around = narrowing(&query, listed.as_ref());
    // Incidents asked for, none naming a service: nothing to draw, so nothing to read.
    let nothing_to_draw =
        around.is_none() && query.around_incidents == Some(true) && listed.is_some();
    let data = if nothing_to_draw {
        Ok(empty_graph(&query))
    } else {
        topology_v4(org_id, &filter, &query, around, (start_time, end_time)).await
    };
    let mut data = match data {
        Ok(data) => data,
        Err(e) => {
            log::warn!("[ServiceGraph] v4 topology read failed for org '{org_id}': {e}");
            return MetaHttpResponse::internal_error(e);
        }
    };
    if let Some(listed) = listed {
        let nodes: HashSet<&str> = data.nodes.iter().map(|n| n.id.as_str()).collect();
        let narrowed = query.around_services().is_some();
        let built = overlay(org_id, listed, &nodes, viewer_streams.as_deref(), narrowed).await;
        match built {
            Ok(overlay) => data.incidents = Some(overlay),
            Err(e) => {
                log::warn!("[ServiceGraph] incident overlay failed for org '{org_id}': {e}");
                return MetaHttpResponse::internal_error(e);
            }
        }
    }
    MetaHttpResponse::json(data)
}

#[cfg(any(feature = "enterprise", test))]
pub fn trace_stream_query<'a>(org_id: &'a str, user_id: &'a str) -> ObjectsQuery<'a> {
    ObjectsQuery {
        site: SITE_SERVICE_GRAPH,
        org_id,
        user_id,
        stream_types: &[StreamType::Traces],
        permission: "GET",
        use_all_org: false,
        use_self_parent: true,
        use_self_context: false,
        parent_id: "",
        bypass: Bypass::RbacOffOrRoot,
        identity: Identity::StoredEmail,
        prelude: Some(TRACE_STREAM_PRELUDE),
    }
}

#[cfg(any(feature = "enterprise", test))]
pub fn trace_stream_object<'a>(stream: &'a str, placeholder: &str) -> Option<ObjectRef<'a>> {
    (stream != placeholder).then(|| ObjectRef::stream(StreamType::Traces, stream))
}

/// GetEdgeTrend (Enterprise)
#[utoipa::path(
    get,
    path = "/{org_id}/traces/service_graph/edge/history",
    context_path = "/api",
    tag = "Traces",
    operation_id = "GetServiceGraphEdgeTrend",
    summary = "Get latency trend for a specific service graph edge",
    description = "Returns per-step request, error and client latency points for a client→server edge (default: last 24 hours). Only the trace streams the user may read are included.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("client_service" = Option<String>, Query, description = "Source service name"),
        ("server_service" = Option<String>, Query, description = "Target service name"),
        ("start_time" = Option<i64>, Query, description = "Start time (microseconds)"),
        ("end_time" = Option<i64>, Query, description = "End time (microseconds)"),
        ("stream_name" = Option<String>, Query, description = "Trace stream filter"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = config::meta::service_graph::EdgeTrendResponse),
        (status = 400, description = "Invalid time window (negative start_time, end_time not after start_time, end_time more than a day ahead, or longer than the data retention, at least 3650 days), or a service or stream name the metrics query cannot quote", content_type = "application/json", body = String),
        (status = 403, description = "Forbidden: an enterprise feature, or the user may not read the requested trace stream or any trace stream"),
        (status = 500, description = "Internal Server Error", content_type = "application/json", body = ()),
        (status = 503, description = "Permission service unavailable", body = inline(crate::authz::list::AuthzUnavailableBody),
            headers(("Retry-After" = u32, description = "3 seconds"), ("X-O2-Authz" = String, description = "unavailable"))),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Traces", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
#[cfg(feature = "enterprise")]
pub async fn get_edge_history(
    org_id: &str,
    user_id: &str,
    query: EdgeHistoryQuery,
) -> HttpResponse {
    use config::meta::service_graph::EdgeTrendResponse;

    use super::v4::history::{EdgeFilter, fetch_edge_history};

    let (start_time, end_time) = match resolve_window(
        query.start_time,
        query.end_time,
        chrono::Utc::now().timestamp_micros(),
        EDGE_HISTORY_WINDOW_MICROS,
        max_window_days(config::get_config().compact.data_retention_days),
    ) {
        Ok(window) => window,
        Err(e) => return MetaHttpResponse::bad_request(e),
    };
    let selected = trace_stream_filter(query.stream_name.clone());
    let scope = edge_history_scope(selected.as_deref());
    let readable = match readable_trace_streams(org_id, user_id, selected.as_deref(), &scope).await
    {
        Ok(readable) => readable,
        Err(err) => return crate::authz::list::authz_unavailable_response(err),
    };
    let Some(scope) = scope_streams(selected, readable) else {
        return MetaHttpResponse::forbidden("Unauthorized Access");
    };
    let non_empty = |v: Option<String>| v.filter(|s| !s.is_empty());
    let filter = EdgeFilter {
        client: non_empty(query.client_service),
        server: non_empty(query.server_service),
        trace_stream: scope.trace_stream,
        visible_streams: scope.visible_streams,
    };
    if let Err(e) = filter.validate() {
        return MetaHttpResponse::bad_request(e);
    }
    match fetch_edge_history(org_id, &filter, start_time, end_time).await {
        Ok(data_points) => MetaHttpResponse::json(EdgeTrendResponse { data_points }),
        Err(e) => {
            log::error!("[ServiceGraph] Edge history query failed for org '{org_id}': {e}");
            MetaHttpResponse::internal_error(e)
        }
    }
}

/// GetEdgeTrend (OSS - Not Supported)
#[cfg(not(feature = "enterprise"))]
pub async fn get_edge_history(
    _org_id: &str,
    _user_id: &str,
    _query: EdgeHistoryQuery,
) -> HttpResponse {
    MetaHttpResponse::forbidden("Not Supported")
}

/// GetCurrentTopology (OSS - Not Supported)
#[utoipa::path(
    get,
    path = "/{org_id}/traces/service_graph/topology/current",
    context_path = "/api",
    tag = "Traces",
    operation_id = "GetCurrentServiceGraphTopology",
    summary = "Get current service graph topology",
    description = "Returns the service graph topology (last 60 minutes). Enterprise feature only.",
    security(
        ("Authorization" = [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("stream_name" = Option<String>, Query, description = "Optional stream name to filter service graph topology"),
    ),
    responses(
        (status = 403, description = "Forbidden - Enterprise feature"),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})),
        ("x-o2-ratelimit" = json!({"module": "Traces", "operation": "list"}))
    )
)]
#[cfg(not(feature = "enterprise"))]
pub async fn get_current_topology(
    _org_id: &str,
    _user_id: &str,
    _query: ServiceGraphQuery,
) -> HttpResponse {
    MetaHttpResponse::forbidden("Not Supported")
}

#[cfg(any(feature = "enterprise", test))]
#[expect(clippy::too_many_arguments)]
pub(crate) async fn readable_among<F: Future<Output = Vec<String>>>(
    checker: &dyn StreamAccessChecker,
    checks: &dyn LegacyChecks,
    org_id: &str,
    user_id: &str,
    list: impl Fn() -> F,
    placeholder: &str,
    selected: Option<&str>,
    scope: &Scope,
) -> Result<Option<Vec<String>>, AuthzUnavailable> {
    let query = trace_stream_query(org_id, user_id);
    let streams = tokio::sync::OnceCell::<Vec<String>>::new();
    let list_scoped = || async {
        let mut listed = list().await;
        listed.retain(|name| scope.shows(StreamType::Traces, name));
        listed
    };
    // In shadow, legacy owns the snapshot whenever its prelude requires stream checks.
    let legacy_list_ready = tokio::sync::Notify::new();
    let (readable, _) = answer_in_mode_with(
        ListCaller {
            checker,
            site: SITE_SERVICE_GRAPH,
            user_id,
        },
        |_| {
            let streams = &streams;
            async move {
                streams
                    .get()
                    .map(Vec::as_slice)
                    .unwrap_or_default()
                    .iter()
                    .filter(move |stream| stream.as_str() != placeholder)
                    .map(|stream| (StreamType::Traces, stream.as_str()))
            }
        },
        ShadowComparison::PreserveUnscoped(StreamType::Traces),
        scope,
        || async {
            let readable = legacy_trace_stream_set(
                checker,
                checks,
                org_id,
                user_id,
                async {
                    streams
                        .get_or_init(|| {
                            legacy_list_ready.notify_one();
                            list_scoped()
                        })
                        .await
                        .as_slice()
                },
                placeholder,
            )
            .await;
            legacy_list_ready.notify_one();
            readable
        },
        |mode| {
            let streams = &streams;
            let list_scoped = &list_scoped;
            let legacy_list_ready = &legacy_list_ready;
            trace_stream_answers(
                checker,
                &query,
                async move {
                    if mode == ListMode::Shadow {
                        legacy_list_ready.notified().await;
                    }
                    streams.get_or_init(list_scoped).await.as_slice()
                },
                placeholder,
                if mode == ListMode::On { selected } else { None },
            )
        },
    )
    .await?;
    Ok(readable.map(|streams| {
        let mut names: Vec<_> = streams.into_iter().map(|(_, name)| name).collect();
        names.sort();
        names
    }))
}

/// The trace streams `user_id` may read in `org_id`, `None` for all of them; read once per
/// request, for the links whose evidence names streams.
#[cfg(feature = "enterprise")]
pub async fn viewer_trace_streams(
    org_id: &str,
    user_id: &str,
) -> Result<Option<Vec<String>>, AuthzUnavailable> {
    readable_trace_streams(org_id, user_id, None, &Scope::every()).await
}

/// The incidents the overlay lists when asked for; a viewer who may not list incidents is
/// refused, on top of the graph's own check.
#[cfg(feature = "enterprise")]
async fn listed_incidents(
    org_id: &str,
    user_id: &str,
    query: &ServiceGraphQuery,
    window: (i64, i64),
) -> Result<Option<Listed>, HttpResponse> {
    if query.incidents != Some(true) {
        return Ok(None);
    }
    let allowed = crate::auth::check_permissions(
        org_id,
        org_id,
        user_id,
        "incidents",
        "LIST",
        None,
        true,
        false,
        false,
    )
    .await;
    if let Some(refusal) = incidents_refusal(allowed) {
        return Err(refusal);
    }
    match listed_in_window(org_id, window, query.around_services().as_deref()).await {
        Ok(listed) => Ok(Some(listed)),
        Err(e) => {
            log::warn!("[ServiceGraph] incident listing failed for org '{org_id}': {e}");
            Err(MetaHttpResponse::internal_error(e))
        }
    }
}

#[cfg(feature = "enterprise")]
fn incidents_refusal(allowed: bool) -> Option<HttpResponse> {
    (!allowed).then(|| MetaHttpResponse::forbidden("Unauthorized Access"))
}

/// The services `around` names and, with `around_incidents`, the listed incidents; none when
/// the reads are not narrowed.
#[cfg(feature = "enterprise")]
fn narrowing(query: &ServiceGraphQuery, listed: Option<&Listed>) -> Option<Vec<String>> {
    let mut names: std::collections::BTreeSet<String> =
        query.around_services().into_iter().flatten().collect();
    if query.around_incidents == Some(true) {
        names.extend(listed.map(services_of).into_iter().flatten());
    }
    (!names.is_empty()).then(|| names.into_iter().collect())
}

#[cfg(feature = "enterprise")]
fn empty_graph(query: &ServiceGraphQuery) -> config::meta::service_graph::ServiceGraphData {
    config::meta::service_graph::ServiceGraphData {
        nodes: vec![],
        edges: vec![],
        meta: Some(config::meta::service_graph::TopologyMeta {
            source: "v4".to_string(),
            remembered: (query.remembered == Some(true)).then_some(RememberedStatus::Ok),
            ..Default::default()
        }),
        incidents: None,
    }
}

#[cfg(feature = "enterprise")]
async fn topology_v4(
    org_id: &str,
    filter: &super::v4::read::ReadFilter,
    query: &ServiceGraphQuery,
    around: Option<Vec<String>>,
    (start_time, end_time): (i64, i64),
) -> Result<config::meta::service_graph::ServiceGraphData, anyhow::Error> {
    use config::meta::service_graph::ServiceGraphData;

    use super::v4::read::fetch_topology;

    let (input, mut meta, source) = fetch_topology(org_id, filter, start_time, end_time).await?;
    let node_only_services = input.node_only_services;
    let (mut nodes, mut edges, pruned) = build_live(input, around.as_deref());
    if query.remembered == Some(true) {
        let flush_secs = super::v4::Settings::from_config().flush_secs as i64;
        let read = if edges.len() > REMEMBERED_MAX_LIVE_EDGES {
            Err(RememberedStatus::SkippedLarge)
        } else {
            let at = (end_time, flush_secs);
            remembered_read(org_id, filter, around.as_deref(), at, source).await
        };
        meta.remembered = Some(match read {
            Ok(read) => {
                let ctx = RememberedContext {
                    at: end_time,
                    flush_secs,
                    env_scoped: filter.agent_env.is_some(),
                    node_only_services,
                    around: around.clone(),
                    pruned,
                };
                meta.quiet_streams = apply_remembered(&read, &ctx, &mut nodes, &mut edges);
                RememberedStatus::Ok
            }
            Err(status) => status,
        });
    }
    Ok(ServiceGraphData {
        nodes,
        edges,
        meta: Some(meta),
        incidents: None,
    })
}

/// A truncated or partial read would show services as silent that are not, so it is left out.
#[cfg(feature = "enterprise")]
async fn remembered_read(
    org_id: &str,
    filter: &super::v4::read::ReadFilter,
    around: Option<&[String]>,
    at: (i64, i64),
    source: super::v4::read::Source,
) -> Result<RememberedRead, RememberedStatus> {
    let opts = super::v4::read::RememberedOpts {
        max_series: Some(REMEMBERED_MAX_SERIES),
        timeout_secs: Some(REMEMBERED_TIMEOUT.as_secs() as i64),
        ..super::v4::read::RememberedOpts::new(source)
    };
    let read = super::v4::read::fetch_remembered(org_id, filter, around, at, opts);
    remembered_within(org_id, REMEMBERED_TIMEOUT, read).await
}

#[cfg(feature = "enterprise")]
async fn remembered_within(
    org_id: &str,
    budget: std::time::Duration,
    read: impl Future<Output = anyhow::Result<super::v4::read::Fetched<RememberedRead>>>,
) -> Result<RememberedRead, RememberedStatus> {
    let Ok(read) = tokio::time::timeout(budget, read).await else {
        log::warn!(
            "[ServiceGraph] remembered read for org '{org_id}' ran past {budget:?}, left out"
        );
        return Err(RememberedStatus::Failed);
    };
    match read {
        Ok(fetched) if fetched.warnings.is_empty() => Ok(fetched.value),
        Ok(fetched) => {
            log::warn!(
                "[ServiceGraph] remembered read for org '{org_id}' left out: {:?}",
                fetched.warnings
            );
            Err(RememberedStatus::Truncated)
        }
        Err(e) if e.is::<super::v4::read::TooManySeries>() => Err(RememberedStatus::SkippedLarge),
        Err(e) => {
            log::warn!("[ServiceGraph] remembered read failed for org '{org_id}': {e}");
            Err(RememberedStatus::Failed)
        }
    }
}

#[cfg(feature = "enterprise")]
fn take_verdict(memory: &mut ItemMemory, verdict: Option<&ItemMemory>) {
    if let Some(v) = verdict {
        *memory = ItemMemory {
            remembered: memory.remembered,
            ..v.clone()
        };
    }
}

/// The live graph of the whole window, pruned to the neighbourhood of `around`, so a node's
/// health is the one the full graph shows; the nodes pruned away come last.
#[cfg(feature = "enterprise")]
fn build_live(
    input: TopologyInput,
    around: Option<&[String]>,
) -> (Vec<ServiceNode>, Vec<ServiceEdge>, Vec<ServiceNode>) {
    let (mut nodes, mut edges) = o2_enterprise::enterprise::service_graph::build_topology_v4(input);
    let pruned = around.map_or_else(Vec::new, |names| {
        prune_to_services(&mut nodes, &mut edges, names)
    });
    (nodes, edges, pruned)
}

/// Keeps the edges touching `names` and the nodes of those and of the edges' endpoints; returns
/// the nodes it drops.
#[cfg(feature = "enterprise")]
fn prune_to_services(
    nodes: &mut Vec<ServiceNode>,
    edges: &mut Vec<ServiceEdge>,
    names: &[String],
) -> Vec<ServiceNode> {
    let wanted: HashSet<&str> = names.iter().map(String::as_str).collect();
    edges.retain(|e| {
        wanted.contains(e.to.as_str()) || e.from.as_deref().is_some_and(|f| wanted.contains(f))
    });
    let endpoints: HashSet<&str> = edges
        .iter()
        .flat_map(|e| [e.from.as_deref(), Some(e.to.as_str())])
        .flatten()
        .collect();
    let (kept, pruned) = std::mem::take(nodes)
        .into_iter()
        .partition(|n| wanted.contains(n.id.as_str()) || endpoints.contains(n.id.as_str()));
    *nodes = kept;
    pruned
}

/// Adds what the live graph lacks and the state of every node and edge; returns the quiet streams.
#[cfg(feature = "enterprise")]
fn apply_remembered(
    read: &RememberedRead,
    ctx: &RememberedContext,
    nodes: &mut Vec<ServiceNode>,
    edges: &mut Vec<ServiceEdge>,
) -> Vec<String> {
    use o2_enterprise::enterprise::service_graph::build_remembered_v4;

    let states = compute_states(
        read,
        ctx.at,
        ctx.flush_secs,
        ctx.env_scoped,
        ctx.around.as_deref(),
    );
    let (new_nodes, new_edges) = build_remembered_v4(
        &seen_edges(read),
        &seen_nodes(read),
        nodes,
        edges,
        ctx.node_only_services,
    );
    let remembered = ItemMemory {
        remembered: true,
        ..Default::default()
    };
    nodes.extend(new_nodes.into_iter().map(
        |n| match ctx.pruned.iter().find(|live| live.id == n.id) {
            Some(live) => live.clone(),
            None => ServiceNode {
                memory: remembered.clone(),
                ..n
            },
        },
    ));
    edges.extend(new_edges.into_iter().map(|e| ServiceEdge {
        memory: remembered.clone(),
        ..e
    }));
    for node in nodes.iter_mut() {
        take_verdict(&mut node.memory, states.nodes.get(&node.id));
    }
    for edge in edges.iter_mut() {
        let pair = edge.from.clone().map(|from| (from, edge.to.clone()));
        take_verdict(
            &mut edge.memory,
            pair.and_then(|pair| states.edges.get(&pair)),
        );
    }
    nodes.sort_by(|a, b| a.id.cmp(&b.id));
    edges.sort_by(|a, b| (&a.from, &a.to).cmp(&(&b.from, &b.to)));
    states.quiet_streams
}

#[cfg(feature = "enterprise")]
fn v4_read_filter(query: &ServiceGraphQuery, scope: StreamScope) -> super::v4::read::ReadFilter {
    super::v4::read::ReadFilter {
        trace_stream: scope.trace_stream,
        agent_env: query.agent_env.clone().filter(|s| !s.is_empty()),
        visible_streams: scope.visible_streams,
    }
}

/// Edge history with a selected stream reads only that stream, so no other stream's answer matters.
#[cfg(any(feature = "enterprise", test))]
fn edge_history_scope(selected: Option<&str>) -> Scope {
    selected.map_or_else(Scope::every, |name| {
        Scope::requested([(StreamType::Traces, name.to_string())])
    })
}

/// `stream_name=all` is the front end's "every stream" choice, not a stream.
#[cfg(feature = "enterprise")]
fn trace_stream_filter(stream_name: Option<String>) -> Option<String> {
    stream_name.filter(|s| !s.is_empty() && s != "all")
}

/// The trace streams `user_id` may read in `org_id`, sorted; `None` when it may read all of them.
#[cfg(feature = "enterprise")]
async fn readable_trace_streams(
    org_id: &str,
    user_id: &str,
    selected: Option<&str>,
    scope: &Scope,
) -> Result<Option<Vec<String>>, AuthzUnavailable> {
    let checker = crate::authz::active_checker();
    let placeholder = &config::get_config().common.dashboard_placeholder;
    readable_among(
        checker.as_ref(),
        &crate::authz::list::TodayChecks,
        org_id,
        user_id,
        || crate::db::schema::list_streams_from_cache(org_id, StreamType::Traces),
        placeholder,
        selected,
        scope,
    )
    .await
}

#[cfg(any(feature = "enterprise", test))]
async fn trace_stream_answers<'s>(
    checker: &dyn StreamAccessChecker,
    query: &ObjectsQuery<'_>,
    streams: impl Future<Output = &'s [String]>,
    placeholder: &str,
    selected: Option<&str>,
) -> StreamAnswer {
    if let Some(answers) = request_wide_answers(checker, query).await? {
        return Ok((None, answers));
    }
    let objects: Vec<_> = streams
        .await
        .iter()
        .filter_map(|stream| trace_stream_object(stream, placeholder))
        .collect();
    let chosen = selected.map(|name| {
        objects
            .iter()
            .find(|object| object.id == name)
            .map(std::slice::from_ref)
            .unwrap_or_default()
    });
    let cutoff = checker.list_settings(query.user_id).small_request_objects;
    // At or below the cutoff, one Check per stream costs less than the probes and the list.
    let types = if objects.len() <= cutoff || chosen.is_some_and(|objects| objects.is_empty()) {
        &[]
    } else {
        query.stream_types
    };
    let answers = scoped_type_answers(checker, query, types).await;
    // Other stream answers cannot change a 403 for the selected stream.
    if let Some(chosen) = chosen
        && answers
            .decide(checker, query.site, chosen)
            .await?
            .into_streams()
            .is_some_and(|streams| streams.is_empty())
    {
        return Ok((Some(StreamSet::new()), answers));
    }
    let readable = answers.decide(checker, query.site, &objects).await?;
    Ok((readable.into_streams(), answers))
}

#[cfg(any(feature = "enterprise", test))]
async fn legacy_trace_stream_set<'s>(
    checker: &dyn StreamAccessChecker,
    checks: &dyn LegacyChecks,
    org_id: &str,
    user_id: &str,
    streams: impl Future<Output = &'s [String]>,
    placeholder: &str,
) -> Option<StreamSet> {
    // an org-wide reader keeps the unscoped graph, collector series included
    if checks
        .org_wide(org_id, user_id, &TRACE_STREAM_PRELUDE)
        .await
    {
        return None;
    }
    // the engine drops a matcher whose value is the placeholder, which would unscope the read
    let wanted = streams
        .await
        .iter()
        .filter(|stream| stream.as_str() != placeholder)
        .map(|stream| (StreamType::Traces, stream.clone()))
        .collect();
    Some(check_each(checker, user_id, org_id, wanted).await)
}

/// `None` when the user may read no requested stream, which the handlers answer with 403.
#[cfg(any(feature = "enterprise", test))]
fn scope_streams(requested: Option<String>, readable: Option<Vec<String>>) -> Option<StreamScope> {
    match (requested, readable) {
        (trace_stream, None) => Some(StreamScope {
            trace_stream,
            visible_streams: None,
        }),
        (Some(stream), Some(readable)) => readable.contains(&stream).then_some(StreamScope {
            trace_stream: Some(stream),
            visible_streams: Some(readable),
        }),
        (None, Some(readable)) => (!readable.is_empty()).then_some(StreamScope {
            trace_stream: None,
            visible_streams: Some(readable),
        }),
    }
}

/// The longest window a request may ask for: the global data retention, at least 3650 days.
#[cfg(any(feature = "enterprise", test))]
fn max_window_days(retention_days: i64) -> i64 {
    retention_days.max(MIN_MAX_WINDOW_DAYS)
}

#[cfg(any(feature = "enterprise", test))]
fn resolve_window(
    start: Option<i64>,
    end: Option<i64>,
    now: i64,
    default_span_micros: i64,
    max_days: i64,
) -> Result<(i64, i64), String> {
    let (Some(start), Some(end)) = (start, end) else {
        return Ok((now - default_span_micros, now));
    };
    if start < 0 {
        return Err("start_time must not be negative".to_string());
    }
    if end <= start {
        return Err("end_time must be after start_time".to_string());
    }
    if end > now.saturating_add(MAX_FUTURE_MICROS) {
        return Err("end_time must be at most one day after the current time".to_string());
    }
    if end - start > max_days.saturating_mul(DAY_MICROS) {
        return Err(format!(
            "the window from start_time to end_time must not exceed {max_days} days"
        ));
    }
    Ok((start, end))
}

#[cfg(test)]
mod tests {
    use std::sync::{
        Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    };

    use config::{meta::stream::StreamType, metrics::authz as metrics};

    use super::*;
    use crate::authz::{
        FakeStreamChecker, TypedStream,
        list::{
            CheckerChecks, ListMode, ListPolicy, SHADOW_TESTS, SMALL_REQUEST_OBJECTS,
            UnavailableReason,
        },
        within_budget,
    };

    const NOW: i64 = 1_800_000_000_000_000;
    const SPAN: i64 = 3_600_000_000;
    const MAX_DAYS: i64 = 3650;
    const ORG: &str = "service-graph";
    const PLACEHOLDER: &str = "_o2_all_";

    #[derive(Default)]
    struct DelayedLegacyPrelude {
        finished: AtomicBool,
    }

    #[async_trait::async_trait]
    impl LegacyChecks for DelayedLegacyPrelude {
        async fn org_wide(&self, _org_id: &str, _user_id: &str, _check: &OrgWideCheck<'_>) -> bool {
            tokio::task::yield_now().await;
            self.finished.store(true, Ordering::Relaxed);
            false
        }

        async fn object(
            &self,
            _org_id: &str,
            _user_id: &str,
            _query: &ObjectsQuery<'_>,
            _object: &ObjectRef<'_>,
        ) -> bool {
            unreachable!("service graph uses the stream checker for per-stream checks")
        }
    }

    fn trace_streams() -> Vec<String> {
        ["c", "a", "b", PLACEHOLDER].map(str::to_string).to_vec()
    }

    fn grant_trace_read(checker: &FakeStreamChecker, user: &str, name: &str) {
        checker.grant_read(
            user,
            &TypedStream {
                org_id: ORG.to_string(),
                stream_type: StreamType::Traces,
                name: name.to_string(),
            },
        );
    }

    #[test]
    fn test_resolve_window_uses_an_explicit_window() {
        assert_eq!(
            resolve_window(Some(1_000), Some(2_000), NOW, SPAN, MAX_DAYS),
            Ok((1_000, 2_000))
        );
        assert_eq!(
            resolve_window(Some(0), Some(1), NOW, SPAN, MAX_DAYS),
            Ok((0, 1))
        );
    }

    #[test]
    fn test_resolve_window_rejects_a_negative_start() {
        assert!(resolve_window(Some(-1), Some(2_000), NOW, SPAN, MAX_DAYS).is_err());
        assert!(resolve_window(Some(i64::MIN), Some(i64::MAX), NOW, SPAN, MAX_DAYS).is_err());
    }

    #[test]
    fn test_resolve_window_rejects_an_end_not_after_the_start() {
        assert!(resolve_window(Some(2_189_567), Some(-1_358), NOW, SPAN, MAX_DAYS).is_err());
        assert!(resolve_window(Some(2_000), Some(2_000), NOW, SPAN, MAX_DAYS).is_err());
        assert!(resolve_window(Some(2_000), Some(1_999), NOW, SPAN, MAX_DAYS).is_err());
    }

    #[test]
    fn test_resolve_window_rejects_an_end_beyond_tomorrow_and_near_i64_max() {
        assert_eq!(
            resolve_window(
                Some(NOW),
                Some(NOW + MAX_FUTURE_MICROS),
                NOW,
                SPAN,
                MAX_DAYS
            ),
            Ok((NOW, NOW + MAX_FUTURE_MICROS))
        );
        assert!(
            resolve_window(
                Some(NOW),
                Some(NOW + MAX_FUTURE_MICROS + 1),
                NOW,
                SPAN,
                MAX_DAYS
            )
            .is_err()
        );
        assert!(resolve_window(Some(i64::MAX - 1), Some(i64::MAX), NOW, SPAN, MAX_DAYS).is_err());
        assert!(resolve_window(Some(0), Some(i64::MAX), NOW, SPAN, MAX_DAYS).is_err());
        assert!(resolve_window(Some(0), Some(1), i64::MAX, SPAN, MAX_DAYS).is_ok());
    }

    #[test]
    fn test_resolve_window_caps_the_span_at_the_given_days() {
        let max_span = MAX_DAYS * DAY_MICROS;
        assert_eq!(
            resolve_window(Some(NOW - max_span), Some(NOW), NOW, SPAN, MAX_DAYS),
            Ok((NOW - max_span, NOW))
        );
        let err =
            resolve_window(Some(NOW - max_span - 1), Some(NOW), NOW, SPAN, MAX_DAYS).unwrap_err();
        assert!(err.contains("3650 days"), "{err}");
        let longer = 7300 * DAY_MICROS;
        assert!(resolve_window(Some(NOW - longer), Some(NOW), NOW, SPAN, 7300).is_ok());
        assert!(resolve_window(Some(0), Some(NOW), NOW, SPAN, i64::MAX).is_ok());
    }

    #[test]
    fn test_max_window_days_follows_a_longer_retention() {
        assert_eq!(max_window_days(7300), 7300);
        assert_eq!(max_window_days(3650), 3650);
        assert_eq!(
            max_window_days(30),
            3650,
            "a stream may keep data longer than the default"
        );
        assert_eq!(max_window_days(0), 3650, "0 means unbounded retention");
        assert_eq!(max_window_days(-1), 3650);
    }

    #[test]
    fn test_resolve_window_defaults_when_a_bound_is_missing() {
        let default = Ok((NOW - SPAN, NOW));
        assert_eq!(resolve_window(None, None, NOW, SPAN, MAX_DAYS), default);
        assert_eq!(resolve_window(Some(-5), None, NOW, SPAN, MAX_DAYS), default);
        assert_eq!(resolve_window(None, Some(-5), NOW, SPAN, MAX_DAYS), default);
    }

    #[test]
    fn test_scope_streams_keeps_a_request_inside_the_readable_streams() {
        let names = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let scope = |requested: Option<&str>, readable: Option<&[&str]>| {
            scope_streams(requested.map(str::to_string), readable.map(names))
                .map(|s| (s.trace_stream, s.visible_streams))
        };
        let ab = names(&["a", "b"]);
        assert_eq!(scope(None, None), Some((None, None)));
        assert_eq!(scope(Some("a"), None), Some((Some("a".to_string()), None)));
        assert_eq!(
            scope(None, Some(&["a", "b"])),
            Some((None, Some(ab.clone())))
        );
        assert_eq!(
            scope(Some("a"), Some(&["a", "b"])),
            Some((Some("a".to_string()), Some(ab)))
        );
        assert_eq!(scope(Some("c"), Some(&["a", "b"])), None);
        assert_eq!(scope(None, Some(&[])), None);
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_trace_query_matches_the_live_stream_check() {
        let query = trace_stream_query(ORG, "user");
        assert_eq!(query.permission, "GET");
        assert_eq!(query.identity, Identity::StoredEmail);
        assert!(query.use_self_parent);
        assert!(!query.use_self_context);
        assert!(!query.use_all_org);
        assert!(query.parent_id.is_empty());
    }

    #[tokio::test]
    async fn test_off_sends_the_prelude_before_listing_streams() {
        let checker = FakeStreamChecker::default();
        let scoped = "off-scoped@example.com";
        let wide = "off-wide@example.com";
        checker.grant_org_wide_check(wide, ORG, "traces");
        for user in [scoped, wide] {
            checker.set_list_mode(user, ListMode::Off);
            let snapshots = Mutex::new(Vec::new());
            let readable = readable_among(
                &checker,
                &CheckerChecks(&checker),
                ORG,
                user,
                || {
                    let calls = checker.calls(user);
                    snapshots
                        .lock()
                        .unwrap()
                        .push((calls.org_wide_checks, calls.streams));
                    std::future::ready(trace_streams())
                },
                PLACEHOLDER,
                None,
                &Scope::every(),
            )
            .await
            .unwrap();
            if user == scoped {
                assert_eq!(*snapshots.lock().unwrap(), vec![(1, 0)]);
                assert_eq!(readable, Some(vec![]));
            } else {
                assert!(snapshots.lock().unwrap().is_empty());
                assert_eq!(readable, None);
            }
        }
    }

    #[tokio::test]
    async fn test_on_lists_streams_only_after_the_wide_check_denies() {
        let checker = FakeStreamChecker::default();
        let root = "on-root@example.com";
        let wide = "on-wide@example.com";
        let scoped = "on-scoped@example.com";
        checker.grant_root(root);
        checker.grant_org_wide_check(wide, ORG, "traces");
        checker.set_role(ORG, scoped, "custom");
        grant_trace_read(&checker, scoped, "a");
        for user in [root, wide, scoped] {
            checker.set_list_mode(user, ListMode::On);
            let snapshots = Mutex::new(Vec::new());
            let readable = readable_among(
                &checker,
                &CheckerChecks(&checker),
                ORG,
                user,
                || {
                    let calls = checker.calls(user);
                    snapshots
                        .lock()
                        .unwrap()
                        .push((calls.org_wide_checks, calls.types_access));
                    std::future::ready(trace_streams())
                },
                PLACEHOLDER,
                None,
                &Scope::every(),
            )
            .await
            .unwrap();
            if user == scoped {
                assert_eq!(*snapshots.lock().unwrap(), vec![(1, 0)]);
                assert_eq!(readable, Some(vec!["a".to_string()]));
            } else {
                assert!(snapshots.lock().unwrap().is_empty());
                assert_eq!(readable, None);
            }
        }
    }

    #[tokio::test]
    async fn test_shadow_lists_streams_at_most_once() {
        let _serial = SHADOW_TESTS.lock().await;
        let checker = FakeStreamChecker::default();
        let user = "shadow-lazy@example.com";
        checker.set_list_mode(user, ListMode::Shadow);
        checker.set_shadow_sample(user, 1.0);
        grant_trace_read(&checker, user, "a");
        let listings = AtomicUsize::new(0);
        let readable = readable_among(
            &checker,
            &CheckerChecks(&checker),
            ORG,
            user,
            || {
                listings.fetch_add(1, Ordering::Relaxed);
                std::future::ready(trace_streams())
            },
            PLACEHOLDER,
            None,
            &Scope::every(),
        )
        .await
        .unwrap();
        assert_eq!(readable, Some(vec!["a".to_string()]));
        assert_eq!(listings.load(Ordering::Relaxed), 1);
    }

    #[tokio::test]
    async fn test_shadow_snapshots_streams_after_the_legacy_prelude() {
        let _serial = SHADOW_TESTS.lock().await;
        let checker = FakeStreamChecker::default();
        let user = "shadow-legacy-snapshot@example.com";
        checker.set_list_mode(user, ListMode::Shadow);
        checker.set_shadow_sample(user, 1.0);
        for name in ["early", "late"] {
            grant_trace_read(&checker, user, name);
        }
        let checks = DelayedLegacyPrelude::default();
        let listings = AtomicUsize::new(0);
        let readable = readable_among(
            &checker,
            &checks,
            ORG,
            user,
            || {
                assert_eq!(checker.calls(user).types_access, 0);
                listings.fetch_add(1, Ordering::Relaxed);
                let mut snapshot = vec!["early".to_string()];
                if checks.finished.load(Ordering::Relaxed) {
                    snapshot.push("late".to_string());
                }
                std::future::ready(snapshot)
            },
            PLACEHOLDER,
            None,
            &Scope::every(),
        )
        .await
        .unwrap();

        assert_eq!(
            readable,
            Some(vec!["early".to_string(), "late".to_string()])
        );
        assert_eq!(listings.load(Ordering::Relaxed), 1);
        assert_eq!(checker.calls(user).types_access, 1);
    }

    #[tokio::test]
    async fn test_shadow_reports_unscoped_legacy_and_all_cached_streams_as_different() {
        let _serial = SHADOW_TESTS.lock().await;
        let checker = FakeStreamChecker::default();
        let legacy_checker = FakeStreamChecker::default();
        let user = "shadow-scope-mismatch@example.com";
        checker.set_list_mode(user, ListMode::Shadow);
        checker.set_shadow_sample(user, 1.0);
        for name in ["a", "b", "c"] {
            grant_trace_read(&checker, user, name);
        }
        legacy_checker.grant_org_wide_check(user, ORG, TRACE_STREAM_PRELUDE.resource);
        let mismatch = metrics::AUTHZ_LIST_SHADOW_MISMATCH_TOTAL.with_label_values(&[
            SITE_SERVICE_GRAPH,
            StreamType::Traces.as_str(),
            "new_allows_less",
        ]);
        let compared = metrics::AUTHZ_LIST_SHADOW_COMPARED_TOTAL
            .with_label_values(&[SITE_SERVICE_GRAPH, "list"]);
        let before = (mismatch.get(), compared.get());

        let readable = readable_among(
            &checker,
            &CheckerChecks(&legacy_checker),
            ORG,
            user,
            || std::future::ready(trace_streams()),
            PLACEHOLDER,
            None,
            &Scope::every(),
        )
        .await
        .unwrap();

        assert_eq!(readable, None);
        assert_eq!(
            (mismatch.get() - before.0, compared.get() - before.1),
            (1, 1)
        );
    }

    #[tokio::test]
    async fn test_readable_among_checks_each_stream_and_skips_the_placeholder() {
        let checker = FakeStreamChecker::default();
        let user = "placeholder@example.com";
        for name in ["a", "c", PLACEHOLDER] {
            grant_trace_read(&checker, user, name);
        }
        let checks = CheckerChecks(&checker);
        assert_eq!(
            readable_among(
                &checker,
                &checks,
                ORG,
                user,
                || std::future::ready(trace_streams()),
                PLACEHOLDER,
                None,
                &Scope::every(),
            )
            .await
            .unwrap(),
            Some(vec!["a".to_string(), "c".to_string()])
        );
        assert_eq!(checker.calls(user).streams, 3);
        assert!(checker.calls(user).org_wide.is_empty());
        assert_eq!(
            readable_among(
                &checker,
                &checks,
                ORG,
                user,
                || std::future::ready(Vec::new()),
                PLACEHOLDER,
                None,
                &Scope::every(),
            )
            .await
            .unwrap(),
            Some(vec![])
        );
    }

    #[tokio::test]
    async fn test_on_skips_type_authorization_for_empty_and_placeholder_only_inventories() {
        for names in [vec![], vec![PLACEHOLDER.to_string()]] {
            let checker = FakeStreamChecker::default();
            let user = "empty-traces@example.com";
            checker.set_list_mode(user, ListMode::On);
            checker.fail_types_access_once(user, UnavailableReason::Transport);
            let readable = readable_among(
                &checker,
                &CheckerChecks(&checker),
                ORG,
                user,
                || std::future::ready(names.clone()),
                PLACEHOLDER,
                None,
                &Scope::every(),
            )
            .await
            .unwrap();
            assert_eq!(readable, Some(vec![]));
            let calls = checker.calls(user);
            assert_eq!((calls.total(), calls.org_wide_checks), (1, 1));
            assert_eq!((calls.types_access, calls.streams), (0, 0));
        }
    }

    #[tokio::test]
    async fn test_on_sends_the_same_calls_as_off_for_one_eligible_trace() {
        let checker = FakeStreamChecker::default();
        let off_user = "small-traces-off@example.com";
        let on_user = "small-traces-on@example.com";
        checker.set_list_mode(on_user, ListMode::On);
        checker.set_small_request_objects(on_user, 1);
        for user in [off_user, on_user] {
            grant_trace_read(&checker, user, "a");
            let listings = AtomicUsize::new(0);
            let readable = readable_among(
                &checker,
                &CheckerChecks(&checker),
                ORG,
                user,
                || {
                    listings.fetch_add(1, Ordering::Relaxed);
                    std::future::ready(vec!["a".to_string(), PLACEHOLDER.to_string()])
                },
                PLACEHOLDER,
                None,
                &Scope::every(),
            )
            .await
            .unwrap();

            assert_eq!(readable, Some(vec!["a".to_string()]));
            assert_eq!(listings.load(Ordering::Relaxed), 1);
        }
        let legacy = checker.calls(off_user);
        assert_eq!((legacy.org_wide_checks, legacy.streams), (1, 1));
        let on = checker.calls(on_user);
        assert_eq!(
            (
                on.org_wide_checks,
                on.object_checks,
                on.types_access,
                on.lists
            ),
            (1, 1, 0, 0)
        );
        assert_eq!(on.total() + on.streams, legacy.total() + legacy.streams);
    }

    #[tokio::test]
    async fn test_on_answers_403_for_a_denied_selected_stream_when_another_check_fails() {
        let checker = FakeStreamChecker::default();
        let on_user = "denied-selected-on@example.com";
        let off_user = "denied-selected-off@example.com";
        checker.set_list_mode(on_user, ListMode::On);
        checker.set_small_request_objects(on_user, SMALL_REQUEST_OBJECTS);
        checker.set_list_mode(off_user, ListMode::Off);
        let checks = CheckerChecks(&checker);
        let list = || std::future::ready(["sel", "other"].map(str::to_string).to_vec());
        for user in [on_user, off_user] {
            checker.fail_object_check_of(user, "other", UnavailableReason::Timeout);
            let readable = readable_among(
                &checker,
                &checks,
                ORG,
                user,
                list,
                PLACEHOLDER,
                Some("sel"),
                &Scope::every(),
            )
            .await
            .unwrap();
            if user == on_user {
                assert_eq!(readable, Some(vec![]));
            }
            assert_eq!(scope_streams(Some("sel".into()), readable), None);
        }
        let on = checker.calls(on_user);
        let off = checker.calls(off_user);
        assert_eq!(on.object_checks, 1);
        assert!(on.total() + on.streams <= off.total() + off.streams);
    }

    #[tokio::test]
    async fn test_selected_stream_coverage_determines_whether_a_failed_list_changes_the_graph() {
        let checker = FakeStreamChecker::default();
        let uncovered = "s".repeat(300);
        for (user, mode, selected) in [
            ("uncovered-off", ListMode::Off, uncovered.as_str()),
            ("uncovered-on", ListMode::On, uncovered.as_str()),
            ("covered-on", ListMode::On, "covered"),
        ] {
            checker.set_list_mode(user, mode);
            checker.set_small_request_objects(user, SMALL_REQUEST_OBJECTS);
            checker.fail_list_once(user, UnavailableReason::Timeout);
            grant_trace_read(&checker, user, "covered");
            let streams: Vec<_> = [selected.to_string()]
                .into_iter()
                .chain((0..SMALL_REQUEST_OBJECTS).map(|i| format!("other_{i}")))
                .collect();
            let result = readable_among(
                &checker,
                &CheckerChecks(&checker),
                ORG,
                user,
                || std::future::ready(streams.clone()),
                PLACEHOLDER,
                Some(selected),
                &Scope::every(),
            )
            .await;
            if selected == "covered" {
                assert_eq!(result, Err(UnavailableReason::Timeout.into()));
            } else {
                let readable = result.unwrap();
                if mode == ListMode::On {
                    assert_eq!(readable, Some(vec![]));
                }
                assert_eq!(scope_streams(Some(selected.to_string()), readable), None);
            }
            if mode == ListMode::On {
                let calls = checker.calls(user);
                assert_eq!(calls.lists, 1, "{user}");
                assert_eq!(calls.object_checks, usize::from(selected != "covered"));
                assert!(calls.total() + calls.streams <= 6, "{calls:?}");
            }
        }
    }

    #[tokio::test]
    async fn test_topology_scope_reports_a_failing_unselected_trace_stream() {
        let checker = FakeStreamChecker::default();
        let user = "granted-selected@example.com";
        grant_trace_read(&checker, user, "sel");
        let checks = CheckerChecks(&checker);
        let scope = Scope::every();
        let read = || {
            readable_among(
                &checker,
                &checks,
                ORG,
                user,
                || std::future::ready(["sel", "other"].map(str::to_string).to_vec()),
                PLACEHOLDER,
                Some("sel"),
                &scope,
            )
        };
        checker.fail_stream_read_once(user, "other");
        assert_eq!(read().await, Ok(Some(vec!["sel".into()])));

        checker.set_list_mode(user, ListMode::On);
        checker.set_small_request_objects(user, SMALL_REQUEST_OBJECTS);
        checker.fail_object_check_of(user, "other", UnavailableReason::Timeout);
        assert_eq!(read().await, Err(UnavailableReason::Timeout.into()));
        assert_eq!(checker.calls(user).object_checks, 2);
    }

    #[tokio::test]
    async fn test_history_scope_skips_a_failing_unselected_trace_stream() {
        let checker = FakeStreamChecker::default();
        let off_user = "history-other-off@example.com";
        let on_user = "history-other-on@example.com";
        checker.set_list_mode(on_user, ListMode::On);
        checker.set_small_request_objects(on_user, SMALL_REQUEST_OBJECTS);
        for user in [off_user, on_user] {
            grant_trace_read(&checker, user, "sel");
        }
        checker.fail_stream_read_once(off_user, "other");
        checker.fail_object_check_of(on_user, "other", UnavailableReason::Timeout);
        let checks = CheckerChecks(&checker);
        let scope = edge_history_scope(Some("sel"));
        let read = |user| {
            readable_among(
                &checker,
                &checks,
                ORG,
                user,
                || std::future::ready(["sel", "other"].map(str::to_string).to_vec()),
                PLACEHOLDER,
                Some("sel"),
                &scope,
            )
        };

        let off = read(off_user).await;
        assert_eq!(off, Ok(Some(vec!["sel".into()])));
        assert_eq!(read(on_user).await, off);
        assert_eq!(checker.calls(off_user).streams, 1);
        assert_eq!(checker.calls(on_user).object_checks, 1);
    }

    #[tokio::test]
    async fn test_history_scope_reports_a_failing_selected_trace_stream() {
        let checker = FakeStreamChecker::default();
        let user = "history-selected-on@example.com";
        checker.set_list_mode(user, ListMode::On);
        checker.set_small_request_objects(user, SMALL_REQUEST_OBJECTS);
        grant_trace_read(&checker, user, "sel");
        checker.fail_object_check_of(user, "sel", UnavailableReason::Timeout);
        let result = readable_among(
            &checker,
            &CheckerChecks(&checker),
            ORG,
            user,
            || std::future::ready(["sel", "other"].map(str::to_string).to_vec()),
            PLACEHOLDER,
            Some("sel"),
            &edge_history_scope(Some("sel")),
        )
        .await;
        assert_eq!(result, Err(UnavailableReason::Timeout.into()));
        assert_eq!(checker.calls(user).object_checks, 1);
    }

    #[tokio::test]
    async fn test_on_skips_unrelated_checks_when_the_selected_stream_is_missing() {
        let checker = FakeStreamChecker::default();
        let user = "missing-selected@example.com";
        checker.set_list_mode(user, ListMode::On);
        checker.set_small_request_objects(user, 1);
        checker.fail_types_access_once(user, UnavailableReason::Timeout);
        checker.fail_object_check_of(user, "other", UnavailableReason::Timeout);
        let readable = readable_among(
            &checker,
            &CheckerChecks(&checker),
            ORG,
            user,
            || std::future::ready(["sel", "other"].map(str::to_string).to_vec()),
            PLACEHOLDER,
            Some("missing"),
            &Scope::every(),
        )
        .await
        .unwrap();
        assert_eq!(readable, Some(vec![]));
        let calls = checker.calls(user);
        assert_eq!((calls.types_access, calls.object_checks), (0, 0));
    }

    #[tokio::test]
    async fn test_on_lists_no_streams_for_a_request_wide_answer() {
        let checker = FakeStreamChecker::default();
        let root = "cutoff-root@example.com";
        let wide = "cutoff-wide@example.com";
        checker.grant_root(root);
        checker.grant_org_wide_check(wide, ORG, TRACE_STREAM_PRELUDE.resource);
        for user in [root, wide] {
            checker.set_list_mode(user, ListMode::On);
            checker.set_small_request_objects(user, SMALL_REQUEST_OBJECTS);
            let listings = AtomicUsize::new(0);
            let readable = readable_among(
                &checker,
                &CheckerChecks(&checker),
                ORG,
                user,
                || {
                    listings.fetch_add(1, Ordering::Relaxed);
                    std::future::ready(trace_streams())
                },
                PLACEHOLDER,
                None,
                &Scope::every(),
            )
            .await
            .unwrap();

            assert_eq!(readable, None, "{user}");
            assert_eq!(listings.load(Ordering::Relaxed), 0, "{user}");
        }
    }

    #[tokio::test]
    async fn test_on_uses_the_list_path_above_the_trace_cutoff() {
        let checker = FakeStreamChecker::default();
        let user = "above-trace-cutoff@example.com";
        checker.set_list_mode(user, ListMode::On);
        checker.set_small_request_objects(user, 1);
        grant_trace_read(&checker, user, "a");
        let listings = AtomicUsize::new(0);
        let readable = readable_among(
            &checker,
            &CheckerChecks(&checker),
            ORG,
            user,
            || {
                listings.fetch_add(1, Ordering::Relaxed);
                std::future::ready(trace_streams())
            },
            PLACEHOLDER,
            None,
            &Scope::every(),
        )
        .await
        .unwrap();

        assert_eq!(readable, Some(vec!["a".to_string()]));
        assert_eq!(listings.load(Ordering::Relaxed), 1);
        let calls = checker.calls(user);
        assert_eq!(
            (calls.org_wide_checks, calls.lists, calls.streams),
            (1, 1, 0)
        );
    }

    #[tokio::test]
    async fn test_readable_among_on_matches_legacy_for_each_role() {
        let cases: [(&str, &str, bool, &[&str]); 5] = [
            ("user@example.com", "user", true, &["a", "c"]),
            ("custom@example.com", "custom", true, &["a", "c"]),
            ("editor@example.com", "editor", false, &["a", "b", "c"]),
            (ORG, "admin", false, &[]),
            (ORG, "admin", true, &["a", "c"]),
        ];
        for (user, role, granted, expected) in cases {
            let checker = FakeStreamChecker::default();
            checker.set_role(ORG, user, role);
            if role == "admin" {
                checker.grant_admin(ORG, user);
            }
            if granted {
                for name in ["a", "c", PLACEHOLDER] {
                    grant_trace_read(&checker, user, name);
                }
            }
            let checks = CheckerChecks(&checker);
            let legacy = readable_among(
                &checker,
                &checks,
                ORG,
                user,
                || std::future::ready(trace_streams()),
                PLACEHOLDER,
                None,
                &Scope::every(),
            )
            .await
            .unwrap();
            checker.set_list_mode(user, ListMode::On);
            let actual = readable_among(
                &checker,
                &checks,
                ORG,
                user,
                || std::future::ready(trace_streams()),
                PLACEHOLDER,
                None,
                &Scope::every(),
            )
            .await
            .unwrap();
            assert_eq!(actual, legacy, "{user}: {role}");
            assert_eq!(
                actual,
                Some(expected.iter().map(|name| name.to_string()).collect()),
                "{user}: {role}"
            );
        }
    }

    #[tokio::test]
    async fn test_readable_among_off_and_shadow_match_legacy() {
        let _serial = SHADOW_TESTS.lock().await;
        let checker = FakeStreamChecker::default();
        let user = "legacy@example.com";
        grant_trace_read(&checker, user, "a");
        let checks = CheckerChecks(&checker);
        let scope = Scope::every();
        let resolve = || {
            readable_among(
                &checker,
                &checks,
                ORG,
                user,
                || std::future::ready(trace_streams()),
                PLACEHOLDER,
                None,
                &scope,
            )
        };
        let legacy = resolve().await.unwrap();
        assert_eq!(legacy, Some(vec!["a".to_string()]));
        assert_eq!(checker.calls(user).types_access, 0);

        checker.set_list_mode(user, ListMode::Shadow);
        checker.set_shadow_sample(user, 1.0);
        checker.fail_types_access_once(user, UnavailableReason::Timeout);
        assert_eq!(resolve().await.unwrap(), legacy);
        assert_eq!(checker.calls(user).types_access, 1);
    }

    #[tokio::test]
    async fn test_readable_among_root_and_prelude_keep_an_unscoped_graph() {
        let checker = FakeStreamChecker::default();
        let root = "root@example.com";
        let reader = "wide@example.com";
        checker.grant_root(root);
        checker.grant_org_wide_check(reader, ORG, "traces");
        for user in [root, reader] {
            checker.set_list_mode(user, ListMode::On);
            assert_eq!(
                within_budget(
                    1,
                    readable_among(
                        &checker,
                        &CheckerChecks(&checker),
                        ORG,
                        user,
                        || std::future::ready(trace_streams()),
                        PLACEHOLDER,
                        None,
                        &Scope::every(),
                    ),
                )
                .await
                .unwrap(),
                None
            );
            assert_eq!(checker.calls(user).types_access, 0);
            assert_eq!(checker.calls(user).object_checks, 0);
        }
        assert_eq!(checker.calls(root).org_wide_checks, 0);
        assert_eq!(checker.calls(reader).org_wide_checks, 1);
    }

    #[tokio::test]
    async fn test_readable_among_probe_all_keeps_a_scoped_graph() {
        let checker = FakeStreamChecker::default();
        let user = "all-streams@example.com";
        checker.set_list_mode(user, ListMode::On);
        checker.grant_read_every_stream(user, ORG);
        assert_eq!(
            within_budget(
                5,
                readable_among(
                    &checker,
                    &CheckerChecks(&checker),
                    ORG,
                    user,
                    || std::future::ready(trace_streams()),
                    PLACEHOLDER,
                    None,
                    &Scope::every(),
                ),
            )
            .await
            .unwrap(),
            Some(["a", "b", "c"].map(str::to_string).to_vec())
        );
        assert_eq!(checker.calls(user).lists, 0);
        assert_eq!(checker.calls(user).object_checks, 0);
    }

    #[tokio::test]
    async fn test_readable_among_stays_within_five_calls() {
        let checker = FakeStreamChecker::default();
        let user = "budget@example.com";
        checker.set_role(ORG, user, "custom");
        checker.set_list_mode(user, ListMode::On);
        let mut streams: Vec<String> = (0..2000).rev().map(|i| format!("stream_{i:04}")).collect();
        let mut expected: Vec<String> = streams.iter().step_by(2).cloned().collect();
        for name in &expected {
            grant_trace_read(&checker, user, name);
        }
        expected.sort();
        streams.push(PLACEHOLDER.to_string());
        let readable = within_budget(
            5,
            readable_among(
                &checker,
                &CheckerChecks(&checker),
                ORG,
                user,
                || std::future::ready(streams.clone()),
                PLACEHOLDER,
                None,
                &Scope::every(),
            ),
        )
        .await
        .unwrap();
        assert_eq!(readable, Some(expected));
        let calls = checker.calls(user);
        assert!(calls.total() <= 5, "{calls:?}");
        assert_eq!(calls.lists, 1);
        assert_eq!(calls.object_checks, 0);
        assert_eq!(calls.stored_email_types, 1);
    }

    #[tokio::test]
    async fn test_readable_among_on_propagates_authz_failures() {
        let failures: [fn(&FakeStreamChecker, &str, UnavailableReason); 3] = [
            FakeStreamChecker::fail_org_wide_check_once,
            FakeStreamChecker::fail_types_access_once,
            FakeStreamChecker::fail_list_once,
        ];
        for fail in failures {
            let checker = FakeStreamChecker::default();
            let user = "failure@example.com";
            checker.set_list_mode(user, ListMode::On);
            fail(&checker, user, UnavailableReason::Timeout);
            let err = within_budget(
                5,
                readable_among(
                    &checker,
                    &CheckerChecks(&checker),
                    ORG,
                    user,
                    || std::future::ready(trace_streams()),
                    PLACEHOLDER,
                    None,
                    &Scope::every(),
                ),
            )
            .await
            .unwrap_err();
            assert_eq!(err.reason, UnavailableReason::Timeout);
        }
    }

    #[tokio::test]
    async fn test_readable_among_on_propagates_fallback_failure() {
        let checker = FakeStreamChecker::default();
        let user = "fallback-failure@example.com";
        checker.set_list_mode(user, ListMode::On);
        checker.set_list_policy(user, ListPolicy::Disabled);
        checker.fail_object_check_once(user, UnavailableReason::Timeout);
        let result = readable_among(
            &checker,
            &CheckerChecks(&checker),
            ORG,
            user,
            || std::future::ready(trace_streams()),
            PLACEHOLDER,
            None,
            &Scope::every(),
        )
        .await;
        assert_eq!(result.unwrap_err().reason, UnavailableReason::Timeout);
    }

    #[cfg(all(feature = "enterprise", feature = "test-utils"))]
    async fn assert_authz_unavailable_response(response: HttpResponse) {
        assert_eq!(
            response.status(),
            axum::http::StatusCode::SERVICE_UNAVAILABLE
        );
        assert_eq!(response.headers()["retry-after"], "3");
        assert_eq!(response.headers()["x-o2-authz"], "unavailable");
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&body).unwrap(),
            serde_json::json!({
                "code": 503,
                "error_code": "authz_unavailable",
                "message": "Permission service unavailable, try again",
            })
        );
    }

    #[cfg(all(feature = "enterprise", feature = "test-utils"))]
    #[tokio::test]
    async fn test_handlers_return_authz_unavailable_with_503() {
        let checker = crate::authz::fake_checker();
        let user = "service-graph-handler-failure@example.com";
        checker.set_list_mode(user, ListMode::On);
        checker.fail_org_wide_check_once(user, UnavailableReason::Timeout);
        let topology = within_budget(
            5,
            get_current_topology(
                ORG,
                user,
                ServiceGraphQuery {
                    start_time: None,
                    end_time: None,
                    filter: None,
                    stream_name: None,
                    agent_id: None,
                    agent_name: None,
                    agent_env: None,
                    ..Default::default()
                },
            ),
        )
        .await;
        assert_authz_unavailable_response(topology).await;

        checker.fail_org_wide_check_once(user, UnavailableReason::Timeout);
        let history = within_budget(
            5,
            get_edge_history(
                ORG,
                user,
                EdgeHistoryQuery {
                    client_service: None,
                    server_service: None,
                    start_time: None,
                    end_time: None,
                    stream_name: None,
                },
            ),
        )
        .await;
        assert_authz_unavailable_response(history).await;
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_v4_read_filter_maps_scope_and_env_only() {
        let query = |stream: Option<&str>, env: Option<&str>| ServiceGraphQuery {
            start_time: None,
            end_time: None,
            filter: None,
            stream_name: stream.map(str::to_string),
            agent_id: Some("id".to_string()),
            agent_name: Some("name".to_string()),
            agent_env: env.map(str::to_string),
            ..Default::default()
        };
        assert_eq!(trace_stream_filter(Some("all".to_string())), None);
        assert_eq!(trace_stream_filter(Some(String::new())), None);
        let unscoped = || StreamScope {
            trace_stream: None,
            visible_streams: None,
        };
        assert!(v4_read_filter(&query(None, Some("")), unscoped()).is_empty());
        let f = v4_read_filter(
            &query(Some("ignored"), Some("prod")),
            StreamScope {
                trace_stream: Some("default".to_string()),
                visible_streams: Some(vec!["default".to_string()]),
            },
        );
        assert_eq!(f.trace_stream.as_deref(), Some("default"));
        assert_eq!(f.agent_env.as_deref(), Some("prod"));
        assert_eq!(f.visible_streams, Some(vec!["default".to_string()]));
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_handlers_reject_an_invalid_window_with_400() {
        let topology = get_current_topology(
            "default",
            "root@example.com",
            ServiceGraphQuery {
                start_time: Some(2_189_567),
                end_time: Some(-1_358),
                filter: None,
                stream_name: None,
                agent_id: None,
                agent_name: None,
                agent_env: None,
                ..Default::default()
            },
        )
        .await;
        assert_eq!(topology.status(), axum::http::StatusCode::BAD_REQUEST);

        let history = get_edge_history(
            "default",
            "root@example.com",
            EdgeHistoryQuery {
                client_service: None,
                server_service: None,
                start_time: Some(-1),
                end_time: Some(10),
                stream_name: None,
            },
        )
        .await;
        assert_eq!(history.status(), axum::http::StatusCode::BAD_REQUEST);

        let near_max = get_edge_history(
            "default",
            "root@example.com",
            EdgeHistoryQuery {
                client_service: None,
                server_service: None,
                start_time: Some(i64::MAX - 1),
                end_time: Some(i64::MAX),
                stream_name: None,
            },
        )
        .await;
        assert_eq!(near_max.status(), axum::http::StatusCode::BAD_REQUEST);

        let near_max_topology = get_current_topology(
            "default",
            "root@example.com",
            ServiceGraphQuery {
                start_time: Some(i64::MAX - 1),
                end_time: Some(i64::MAX),
                filter: None,
                stream_name: None,
                agent_id: None,
                agent_name: None,
                agent_env: None,
                ..Default::default()
            },
        )
        .await;
        assert_eq!(
            near_max_topology.status(),
            axum::http::StatusCode::BAD_REQUEST
        );
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn graph_routes_document_the_authz_unavailable_response() {
        use utoipa::Path;

        for operation in [
            __path_get_current_topology::operation(),
            __path_get_edge_history::operation(),
        ] {
            let docs = serde_json::to_value(operation).unwrap();
            let unavailable = &docs["responses"]["503"];
            assert!(unavailable["headers"]["Retry-After"].is_object());
            assert!(unavailable["headers"]["X-O2-Authz"].is_object());
            let schema = &unavailable["content"]["application/json"]["schema"];
            assert_eq!(
                schema["properties"]["error_code"]["example"],
                "authz_unavailable"
            );
        }
    }

    #[test]
    fn test_remembered_and_around_come_from_the_query_string() {
        let uri: axum::http::Uri = "/x?remembered=true&around=%20checkout,payments,,checkout"
            .parse()
            .unwrap();
        let axum::extract::Query(query) =
            axum::extract::Query::<ServiceGraphQuery>::try_from_uri(&uri).unwrap();
        assert_eq!(query.remembered, Some(true));
        assert_eq!(
            query.around_services(),
            Some(vec!["checkout".to_string(), "payments".to_string()])
        );
        let uri: axum::http::Uri = "/x?around=,".parse().unwrap();
        let axum::extract::Query(query) =
            axum::extract::Query::<ServiceGraphQuery>::try_from_uri(&uri).unwrap();
        assert_eq!((query.remembered, query.around_services()), (None, None));
    }

    #[cfg(feature = "enterprise")]
    mod incidents {
        use axum::http::StatusCode;
        use infra::table::alert_incident_links::IncidentSummary;

        use super::*;

        fn query(uri: &str) -> ServiceGraphQuery {
            let uri: axum::http::Uri = uri.parse().unwrap();
            axum::extract::Query::<ServiceGraphQuery>::try_from_uri(&uri)
                .unwrap()
                .0
        }

        fn listed(services: &[Option<&str>]) -> Listed {
            let rows: Vec<IncidentSummary> = services
                .iter()
                .enumerate()
                .map(|(i, service)| IncidentSummary {
                    id: format!("i{i}"),
                    status: "open".to_string(),
                    severity: "P2".to_string(),
                    title: None,
                    group_values: service
                        .map_or(serde_json::json!({}), |s| serde_json::json!({"service": s})),
                    first_alert_at: i as i64,
                    last_alert_at: i as i64,
                    resolved_at: None,
                })
                .collect();
            let total = rows.len() as u64;
            Listed { rows, total }
        }

        #[test]
        fn test_incident_flags_come_from_the_query_string() {
            let asked = query("/x?incidents=true&around_incidents=true");
            assert_eq!(
                (asked.incidents, asked.around_incidents),
                (Some(true), Some(true))
            );
            let plain = query("/x?remembered=true");
            assert_eq!((plain.incidents, plain.around_incidents), (None, None));
        }

        #[test]
        fn test_a_viewer_who_may_not_list_incidents_is_refused_with_403() {
            let refusal = incidents_refusal(false).expect("refused");
            assert_eq!(refusal.status(), StatusCode::FORBIDDEN);
            assert!(incidents_refusal(true).is_none());
        }

        #[test]
        fn test_around_incidents_narrows_to_the_listed_incidents_services() {
            let listed = listed(&[Some("payments"), None, Some("checkout"), Some("payments")]);
            let asked = query("/x?incidents=true&around_incidents=true");
            assert_eq!(
                narrowing(&asked, Some(&listed)),
                Some(vec!["checkout".to_string(), "payments".to_string()])
            );
            // without the flag the listed incidents narrow nothing
            let plain = query("/x?incidents=true");
            assert_eq!(narrowing(&plain, Some(&listed)), None);
            // an explicit around joins them
            let both = query("/x?incidents=true&around_incidents=true&around=ledger");
            assert_eq!(
                narrowing(&both, Some(&listed)),
                Some(vec![
                    "checkout".to_string(),
                    "ledger".to_string(),
                    "payments".to_string()
                ])
            );
            // the flag alone does nothing
            let flag_only = query("/x?around_incidents=true");
            assert_eq!(narrowing(&flag_only, None), None);
        }

        #[test]
        fn test_no_incident_names_a_service_leaves_an_empty_narrowing() {
            let listed = listed(&[None, None]);
            let asked = query("/x?incidents=true&around_incidents=true");
            assert_eq!(narrowing(&asked, Some(&listed)), None);
        }

        #[test]
        fn test_an_empty_graph_reports_the_remembered_read_only_when_asked() {
            let graph = empty_graph(&query("/x?remembered=true"));
            assert!(graph.nodes.is_empty() && graph.edges.is_empty());
            assert_eq!(graph.meta.unwrap().remembered, Some(RememberedStatus::Ok));
            assert!(empty_graph(&query("/x")).meta.unwrap().remembered.is_none());
        }

        #[test]
        fn test_a_response_without_the_overlay_keeps_its_shape() {
            let json = serde_json::to_value(empty_graph(&query("/x"))).unwrap();
            assert!(json.get("incidents").is_none());
        }
    }

    #[cfg(feature = "enterprise")]
    mod remembered {
        use config::meta::service_graph::{GraphState, MetricEdge, MetricNode};

        use super::*;
        use crate::traces::service_graph::v4::remembered::{EdgeKey, EdgeSeries, Grid, NodeSeries};

        const STREAM: &str = "default";

        fn end() -> i64 {
            // a Wednesday noon
            1_796_817_600_000_000
        }

        fn edge(client: &str, server: &str, connection_type: &str, calls: Vec<f64>) -> EdgeSeries {
            EdgeSeries {
                key: EdgeKey {
                    trace_stream: STREAM.to_string(),
                    agent_env: String::new(),
                    client: client.to_string(),
                    server: server.to_string(),
                },
                client_type: String::new(),
                connection_type: connection_type.to_string(),
                calls,
            }
        }

        fn read(edges: Vec<EdgeSeries>, nodes: Vec<NodeSeries>) -> RememberedRead {
            let grid = Grid::ending_at(end());
            RememberedRead {
                grid,
                edges,
                nodes,
                v4_only: true,
                coverage: [(STREAM.to_string(), vec![true; grid.len])].into(),
                stream_totals: Default::default(),
            }
            .with_edge_totals()
        }

        fn silent_tail(grid: &Grid) -> Vec<f64> {
            let mut calls = vec![20.0; grid.len];
            calls[grid.len - 1] = 0.0;
            calls
        }

        fn live_graph() -> (Vec<ServiceNode>, Vec<ServiceEdge>) {
            let (nodes, edges) =
                o2_enterprise::enterprise::service_graph::build_topology_v4(TopologyInput {
                    edges: vec![MetricEdge {
                        client: "a".to_string(),
                        server: "b".to_string(),
                        requests: 10.0,
                        ..Default::default()
                    }],
                    nodes: vec![MetricNode {
                        server: "b".to_string(),
                        requests_server: 10.0,
                        ..Default::default()
                    }],
                    node_only_services: true,
                    ..Default::default()
                });
            (nodes, edges)
        }

        fn ctx(node_only_services: bool) -> RememberedContext {
            RememberedContext {
                at: end(),
                flush_secs: 60,
                env_scoped: false,
                node_only_services,
                around: None,
                pruned: vec![],
            }
        }

        #[test]
        fn test_apply_remembered_adds_what_the_live_graph_lacks() {
            let grid = Grid::ending_at(end());
            let read = read(
                vec![
                    edge("a", "b", "", silent_tail(&grid)),
                    edge("a", "db", "database", silent_tail(&grid)),
                ],
                vec![NodeSeries {
                    trace_stream: STREAM.to_string(),
                    server: "d".to_string(),
                    calls: silent_tail(&grid),
                }],
            );
            let (mut nodes, mut edges) = live_graph();
            let quiet = apply_remembered(&read, &ctx(true), &mut nodes, &mut edges);
            assert_eq!(quiet, vec![STREAM.to_string()]);

            let ids: Vec<_> = nodes.iter().map(|n| n.id.as_str()).collect();
            assert_eq!(ids, ["a", "b", "d", "db"]);
            let db = nodes.iter().find(|n| n.id == "db").unwrap();
            assert!(db.memory.remembered);
            assert_eq!(db.kind, "database");
            assert_eq!(db.requests, 0);
            let live = nodes.iter().find(|n| n.id == "b").unwrap();
            assert!(!live.memory.remembered);
            assert_eq!(live.memory.state, Some(GraphState::Silent));
            assert_eq!(db.memory.state, Some(GraphState::Silent));

            let live_edge = edges.iter().find(|e| e.to == "b").unwrap();
            assert!(!live_edge.memory.remembered);
            assert_eq!(live_edge.memory.state, Some(GraphState::Silent));
            assert_eq!(live_edge.total_requests, 10);
            let added = edges.iter().find(|e| e.to == "db").unwrap();
            assert!(added.memory.remembered);
            assert_eq!(added.total_requests, 0);
            assert_eq!(added.connection_type.as_deref(), Some("database"));
            assert_eq!(added.memory.state, Some(GraphState::Silent));
            assert_eq!(added.memory.last_seen, Some(grid.slice_end(grid.len - 2)));
        }

        #[test]
        fn test_apply_remembered_adds_server_only_nodes_unless_env_scoped() {
            let grid = Grid::ending_at(end());
            let nodes_of = |node_only_services| {
                let read = read(
                    vec![],
                    vec![NodeSeries {
                        trace_stream: STREAM.to_string(),
                        server: "d".to_string(),
                        calls: silent_tail(&grid),
                    }],
                );
                let (mut nodes, mut edges) = live_graph();
                apply_remembered(&read, &ctx(node_only_services), &mut nodes, &mut edges);
                nodes.len()
            };
            assert_eq!(nodes_of(true), 3);
            assert_eq!(nodes_of(false), 2);
        }

        #[test]
        fn test_apply_remembered_reports_quiet_streams() {
            let grid = Grid::ending_at(end());
            let read = read(
                vec![
                    edge("a", "b", "", {
                        let mut c = silent_tail(&grid);
                        c.iter_mut().for_each(|v| *v = v.min(6.0));
                        c
                    }),
                    edge("b", "c", "", {
                        let mut c = silent_tail(&grid);
                        c.iter_mut().for_each(|v| *v = v.min(6.0));
                        c
                    }),
                ],
                vec![],
            );
            let (mut nodes, mut edges) = live_graph();
            let quiet = apply_remembered(&read, &ctx(true), &mut nodes, &mut edges);
            assert_eq!(quiet, vec![STREAM.to_string()]);
            let narrowed = RememberedContext {
                around: Some(vec!["a".to_string()]),
                ..ctx(true)
            };
            let quiet = apply_remembered(&read, &narrowed, &mut nodes, &mut edges);
            assert_eq!(quiet, vec![STREAM.to_string()]);
            let mut busy = read;
            busy.stream_totals
                .insert(STREAM.to_string(), vec![500.0; grid.len]);
            let quiet = apply_remembered(&busy, &narrowed, &mut nodes, &mut edges);
            assert!(quiet.is_empty(), "the stream's own total decides");
        }

        #[test]
        fn test_build_live_prunes_to_the_neighbourhood_after_building_the_whole_graph() {
            let edge = |client: &str, server: &str, errors: f64| MetricEdge {
                client: client.to_string(),
                server: server.to_string(),
                requests: 100.0,
                errors,
                ..Default::default()
            };
            let node = |server: &str| MetricNode {
                server: server.to_string(),
                requests_server: 5.0,
                ..Default::default()
            };
            let input = TopologyInput {
                edges: vec![
                    edge("a", "b", 0.0),
                    edge("x", "b", 100.0),
                    edge("b", "c", 0.0),
                    edge("p", "q", 0.0),
                ],
                nodes: vec![node("a"), node("p")],
                node_only_services: false,
                ..Default::default()
            };
            let (whole, ..) = build_live(input.clone(), None);
            let health = |nodes: &[ServiceNode]| nodes.iter().find(|n| n.id == "b").unwrap().errors;
            assert_eq!(health(&whole), 100);
            let (nodes, edges, pruned) = build_live(input, Some(&["a".to_string()]));
            assert_eq!(health(&nodes), 100, "x's failing calls still count for b");
            let ids: Vec<_> = nodes.iter().map(|n| n.id.as_str()).collect();
            assert_eq!(ids, ["a", "b"]);
            assert_eq!(edges.len(), 1);
            let dropped: Vec<_> = pruned.iter().map(|n| n.id.as_str()).collect();
            assert_eq!(dropped, ["c", "p", "q", "x"]);
        }

        #[test]
        fn test_a_node_the_history_brings_back_keeps_its_live_record() {
            let input = TopologyInput {
                edges: vec![
                    MetricEdge {
                        client: "x".to_string(),
                        server: "b".to_string(),
                        requests: 40.0,
                        errors: 4.0,
                        ..Default::default()
                    },
                    MetricEdge {
                        client: "b".to_string(),
                        server: "c".to_string(),
                        requests: 40.0,
                        ..Default::default()
                    },
                ],
                nodes: vec![MetricNode {
                    server: "b".to_string(),
                    requests_server: 40.0,
                    ..Default::default()
                }],
                node_only_services: true,
                ..Default::default()
            };
            let around = vec!["a".to_string()];
            let (mut nodes, mut edges, pruned) = build_live(input, Some(&around));
            assert!(nodes.is_empty() && edges.is_empty());
            let live_b = pruned.iter().find(|n| n.id == "b").unwrap().clone();
            assert!(live_b.requests > 0);
            let grid = Grid::ending_at(end());
            let read = read(vec![edge("a", "b", "", silent_tail(&grid))], vec![]);
            let ctx = RememberedContext {
                around: Some(around),
                pruned,
                ..ctx(true)
            };
            apply_remembered(&read, &ctx, &mut nodes, &mut edges);
            let b = nodes.iter().find(|n| n.id == "b").unwrap();
            assert!(!b.memory.remembered);
            assert_eq!(
                (b.requests, b.errors, b.error_rate),
                (live_b.requests, live_b.errors, live_b.error_rate)
            );
            let a = nodes.iter().find(|n| n.id == "a").unwrap();
            assert!(a.memory.remembered);
            assert!(edges.iter().all(|e| e.memory.remembered));
        }

        #[tokio::test(start_paused = true)]
        async fn test_a_remembered_read_past_its_budget_is_left_out_as_failed() {
            let budget = std::time::Duration::from_secs(1);
            let slow = async {
                tokio::time::sleep(budget * 2).await;
                Ok(crate::traces::service_graph::v4::read::Fetched {
                    value: read(vec![], vec![]),
                    warnings: vec![],
                })
            };
            let got = remembered_within("org", budget, slow).await;
            assert_eq!(got, Err(RememberedStatus::Failed));
        }

        #[test]
        fn test_a_response_without_remembered_keeps_its_shape() {
            let (nodes, edges) = live_graph();
            let json = serde_json::to_value((&nodes, &edges)).unwrap();
            let keys = |v: &serde_json::Value| -> Vec<String> {
                v.as_object().unwrap().keys().cloned().collect()
            };
            for key in ["state", "remembered", "last_seen", "expected"] {
                assert!(!keys(&json[0][0]).iter().any(|k| k == key));
                assert!(!keys(&json[1][0]).iter().any(|k| k == key));
            }
        }
    }
}
