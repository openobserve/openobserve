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

#[cfg(any(feature = "enterprise", test))]
use std::future::Future;

use axum::response::Response as HttpResponse;
use common::meta::http::HttpResponse as MetaHttpResponse;
#[cfg(any(feature = "enterprise", test))]
use config::meta::stream::StreamType;
#[cfg(feature = "enterprise")]
use config::meta::{
    feature::Feature,
    service_graph::{
        MetricEdge, NeighbourhoodStatus, ServiceEdge, ServiceGraphData, ServiceNode, TopologyInput,
        TopologyMeta,
    },
};
#[cfg(feature = "enterprise")]
use infra::table::alert_incident_links;
#[cfg(feature = "enterprise")]
use o2_enterprise::enterprise::{
    alerts::{
        incident_links::view::{Listed, decode, metric_stream_names, visible},
        incident_map::{
            layer::AroundFacts,
            stages::{
                Asked, Context, GraphRead, Settled, apply_past_services, build, build_live,
                empty_graph, finish, graph_with_neighbourhood, place_on, settle_without_graph,
            },
        },
    },
    service_graph::topology_v4::{fill_latency, latency_names},
};
use serde::Deserialize;

#[cfg(feature = "enterprise")]
use super::{
    incidents,
    v4::read::{
        Fetched, Quantiles, ReadBudget, ReadFilter, Source, TooManySeries, fetch_latency,
        merge_degraded, service_identity_complete,
    },
};
#[cfg(feature = "enterprise")]
use crate::alerts::incident_links::{listed_in_window, listed_with_subject};
#[cfg(any(feature = "enterprise", test))]
use crate::authz::{
    StreamAccessChecker, check_each,
    list::{
        AfterError, AuthzUnavailable, Bypass, Identity, LegacyChecks, ListCaller, ListMode,
        ObjectRef, ObjectsQuery, OrgWideCheck, SITE_SERVICE_GRAPH, Scope, ShadowComparison,
        StreamAnswer, StreamSet, answer_in_mode_with, request_wide_answers, scoped_type_answers,
    },
};

#[cfg(feature = "enterprise")]
const EDGE_HISTORY_WINDOW_MICROS: i64 = 24 * 60 * 60 * 1_000_000;
/// Past this many rows the neighbourhood read is not converted; it is checked after the engine
/// merged them, so it bounds the response, while narrowing to the services bounds the scan.
#[cfg(feature = "enterprise")]
const NEIGHBOURHOOD_MAX_ROWS: usize = 3_000;
/// Past this many services the neighbourhood is not read: its selector and scan grow with them.
#[cfg(feature = "enterprise")]
const NEIGHBOURHOOD_MAX_SERVICES: usize = 500;
/// A narrowed view waits on the neighbourhood read, so the engine gives it up early.
#[cfg(feature = "enterprise")]
const NEIGHBOURHOOD_TIMEOUT_SECS: i64 = 10;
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

#[cfg(feature = "enterprise")]
type Graph = (Vec<ServiceNode>, Vec<ServiceEdge>);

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
    /// Comma-separated service names; the window's whole-org graph is pruned to the edges touching
    /// them, and only the day-long neighbourhood read is narrowed to them.
    pub around: Option<String>,
    /// Adds the incidents active in the window, placed on the nodes, and the links among them.
    pub incidents: Option<bool>,
    /// With `incidents`: as `around`, for the incidents' services.
    pub around_incidents: Option<bool>,
    /// With `incidents`: an incident's tab; adds its anchors, the infrastructure around them and
    /// the impact walk.
    pub subject: Option<String>,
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
    /// The user may read no trace stream, and the request is for incidents: no graph is read.
    no_traces: bool,
}

/// The trace streams one incident response reads, and whether it reads none.
#[cfg(feature = "enterprise")]
struct TraceReads<'a> {
    filter: &'a ReadFilter,
    streams: &'a [String],
    readable: Option<&'a [String]>,
    no_traces: bool,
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
        ("around" = Option<String>, Query, description = "Comma-separated service names; the window's graph, read for the whole organization, keeps only the edges touching them, and their dependencies of the day before end_time are added without traffic from a read narrowed to them"),
        ("incidents" = Option<bool>, Query, description = "Also return the incidents active in the window, placed on the nodes and the network devices, and the links among them; needs the permission to list incidents and the Incidents license feature, and answers without the Traces license feature or a readable trace stream, with an empty graph"),
        ("around_incidents" = Option<bool>, Query, description = "With incidents: as around, for the incidents' services"),
        ("subject" = Option<String>, Query, description = "With incidents: the id of the incident whose tab this is; it is listed whatever its key, and the impact walk runs from its graph nodes"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = config::meta::service_graph::ServiceGraphData),
        (status = 400, description = "Invalid time window (negative start_time, end_time not after start_time, end_time more than a day ahead, or longer than the data retention, at least 3650 days), a stream name the metrics query cannot quote, a subject sent without incidents=true, or a subject that is not an incident of the organization", content_type = "application/json", body = String),
        (status = 403, description = "Forbidden: without incidents=true, the Traces license feature is missing or the user may read no trace stream; the user may not read the requested trace stream; or incidents were asked for without the permission to list them or without the Incidents license feature", content_type = "application/json", body = String),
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
    let incidents = query.incidents == Some(true);
    let traces_licensed = o2_enterprise::enterprise::license::check_features(&[Feature::Traces]);
    if !incidents && !traces_licensed {
        return traces_denial();
    }
    let now = chrono::Utc::now().timestamp_micros();
    let window = match resolve_window(
        query.start_time,
        query.end_time,
        now,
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
    let Some(scope) = scope_streams(selected, readable, incidents) else {
        return MetaHttpResponse::forbidden("Unauthorized Access");
    };
    let no_traces = scope.no_traces || !traces_licensed;
    let filter = v4_read_filter(&query, scope);
    if !no_traces && let Err(e) = filter.validate() {
        return MetaHttpResponse::bad_request(e);
    }
    let Some(listed) = (match listed_incidents(org_id, user_id, &query, window).await {
        Ok(listed) => listed,
        Err(response) => return response,
    }) else {
        let around = query.around_services();
        return plain_response(org_id, &filter, around, window).await;
    };
    let viewer = incidents::Viewer {
        org: org_id,
        user_id,
    };
    let streams = match no_traces {
        true => Vec::new(),
        false => trace_streams_to_read(org_id, &filter, &viewer_streams).await,
    };
    let reads = TraceReads {
        filter: &filter,
        streams: streams.as_slice(),
        readable: viewer_streams.as_deref(),
        no_traces,
    };
    incident_response(&viewer, &query, (listed, (window, now)), reads).await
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
    let Some(scope) = scope_streams(selected, readable, false) else {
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

/// The metric streams among `names` that `user_id` may read in `org_id`, `None` for all of them;
/// read once per request, for the cable links whose evidence names streams.
#[cfg(feature = "enterprise")]
pub async fn viewer_metric_streams(
    org_id: &str,
    user_id: &str,
    names: std::collections::BTreeSet<String>,
) -> Option<Vec<String>> {
    if names.is_empty() {
        return None;
    }
    let wanted: StreamSet = names
        .into_iter()
        .map(|name| (StreamType::Metrics, name))
        .collect();
    let checker = crate::authz::active_checker();
    let readable = crate::authz::list::readable_streams(
        checker.as_ref(),
        SITE_SERVICE_GRAPH,
        user_id,
        org_id,
        wanted,
        &Scope::every(),
    )
    .await;
    readable_names(readable)
}

/// An outage reads no stream, so the links that need one are hidden.
#[cfg(feature = "enterprise")]
fn readable_names<E: std::fmt::Display>(
    readable: Result<Option<StreamSet>, E>,
) -> Option<Vec<String>> {
    match readable {
        Ok(None) => None,
        Ok(Some(streams)) => {
            let mut names: Vec<String> = streams.into_iter().map(|(_, name)| name).collect();
            names.sort();
            Some(names)
        }
        Err(e) => {
            log::warn!("[ServiceGraph] metric stream permissions unavailable: {e}");
            Some(Vec::new())
        }
    }
}

/// The 403 the router answers when the licence lacks `Traces`.
#[cfg(feature = "enterprise")]
fn traces_denial() -> HttpResponse {
    use axum::response::IntoResponse;

    let feature: &str = Feature::Traces.into();
    let err = infra::errors::ErrorCodes::LicenseFeatureNotEntitled(feature.to_string());
    (
        axum::http::StatusCode::FORBIDDEN,
        axum::Json(MetaHttpResponse::error_code(err)),
    )
        .into_response()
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
        return match query.subject {
            Some(_) => Err(MetaHttpResponse::bad_request(
                "subject needs incidents=true",
            )),
            None => Ok(None),
        };
    }
    let allowed = crate::auth::try_check_permissions(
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
    .await
    .map_err(|e| {
        use crate::authz::unavailable::{SITE_PERMISSION_CHECK, unavailable_response};
        unavailable_response(SITE_PERMISSION_CHECK, e)
    })?;
    if let Some(refusal) = incidents_refusal(allowed) {
        return Err(refusal);
    }
    if !o2_enterprise::enterprise::license::check_features(&[
        config::meta::feature::Feature::Incidents,
    ]) {
        return Err(MetaHttpResponse::forbidden("Unauthorized Access"));
    }
    let around = query.around_services();
    let listed = match &query.subject {
        Some(subject) => {
            match listed_with_subject(org_id, window, (subject, around.as_deref())).await {
                Ok(found) => return subject_listing(found).map(Some),
                Err(e) => Err(e),
            }
        }
        None => listed_in_window(org_id, window, around.as_deref()).await,
    };
    match listed {
        Ok(listed) => Ok(Some(listed)),
        Err(e) => {
            log::warn!("[ServiceGraph] incident listing failed for org '{org_id}': {e}");
            Err(MetaHttpResponse::internal_error(e))
        }
    }
}

/// Whether the viewer may read an incident's detail, which holds the firings' labels; a failed
/// check reads as no, so the map still loads from the group values.
#[cfg(feature = "enterprise")]
async fn incident_get(org_id: &str, user_id: &str) -> bool {
    let allowed = crate::auth::try_check_permissions(
        org_id,
        org_id,
        user_id,
        "incidents",
        "GET",
        None,
        true,
        false,
        false,
    )
    .await;
    allowed.unwrap_or_else(|e| {
        log::warn!("[ServiceGraph] incident GET check failed for org '{org_id}': {e}");
        false
    })
}

#[cfg(feature = "enterprise")]
fn incidents_refusal(allowed: bool) -> Option<HttpResponse> {
    (!allowed).then(|| MetaHttpResponse::forbidden("Unauthorized Access"))
}

/// The listing of a subject's tab; an id that is no ops incident of the org is a bad request.
#[cfg(feature = "enterprise")]
fn subject_listing(found: Option<Listed>) -> Result<Listed, HttpResponse> {
    found.ok_or_else(|| {
        MetaHttpResponse::bad_request("subject is not an incident of the organization")
    })
}

/// The trace streams the viewer may read, narrowed to the one asked for.
#[cfg(feature = "enterprise")]
async fn trace_streams_to_read(
    org_id: &str,
    filter: &ReadFilter,
    visible: &Option<Vec<String>>,
) -> Vec<String> {
    if let Some(stream) = &filter.trace_stream {
        return vec![stream.clone()];
    }
    if let Some(visible) = visible {
        return visible.clone();
    }
    let placeholder = &config::get_config().common.dashboard_placeholder;
    crate::db::schema::list_streams_from_cache(org_id, StreamType::Traces)
        .await
        .into_iter()
        .filter(|stream| stream != placeholder)
        .collect()
}

/// The live graph, and when narrowed to `around`, its one-hop dependencies of the day before the
/// window's end that carried no calls in the window.
#[cfg(feature = "enterprise")]
async fn plain_response(
    org_id: &str,
    filter: &ReadFilter,
    around: Option<Vec<String>>,
    (start_time, end_time): (i64, i64),
) -> HttpResponse {
    use super::v4::read::fetch_topology;

    let fetched = fetch_topology(org_id, filter, start_time, end_time, Quantiles::Read).await;
    let Fetched {
        value: (input, meta, source),
        warnings,
    } = match fetched {
        Ok(fetched) => fetched,
        Err(e) => return read_failed(org_id, e),
    };
    let live = build_live(input, around.as_deref());
    let built = match &around {
        Some(names) => {
            Some(neighbourhood(org_id, filter, names, end_time, (source, &warnings)).await)
        }
        None => None,
    };
    MetaHttpResponse::json(graph_with_neighbourhood(live, meta, built))
}

/// The response of a request for incidents: the reads between the pure stages of
/// `incident_map::stages`, the graph read beside the anchors' when it is known to be needed.
#[cfg(feature = "enterprise")]
async fn incident_response(
    viewer: &incidents::Viewer<'_>,
    query: &ServiceGraphQuery,
    (listed, (window, now)): (Listed, ((i64, i64), i64)),
    reads: TraceReads<'_>,
) -> HttpResponse {
    let TraceReads {
        filter,
        streams,
        readable,
        no_traces,
    } = reads;
    let org_id = viewer.org;
    let may_get = incident_get(org_id, viewer.user_id).await;
    let subject = query.subject.as_deref();
    let reads = incidents::Reads::of(viewer).await;
    let asked = Asked {
        subject: query.subject.clone(),
        around: query.around_services().unwrap_or_default(),
        around_incidents: query.around_incidents == Some(true),
    };
    let early = !no_traces && asked.needs_graph(&listed);
    let quantiles = match asked.narrows() {
        true => Quantiles::Apart,
        false => Quantiles::Read,
    };
    let anchors = incidents::read_live(
        viewer,
        (&listed, subject, may_get),
        (streams, window),
        &reads,
    );
    let topology =
        || super::v4::read::fetch_topology(org_id, filter, window.0, window.1, quantiles);
    let (anchored, early_read) = anchors_with_graph(early, anchors, topology()).await;
    let mut ctx = Context::new((listed, anchored), asked, may_get);
    apply_past_services(&mut ctx, (window.1, now));
    let skip = no_traces || ctx.nothing_to_read();
    let read = graph_to_build(skip, early_read, topology()).await;
    let (data, settled, around) = if let Some(fetched) = read {
        let fetched = match fetched {
            Ok(fetched) => fetched,
            Err(e) => return read_failed(org_id, e),
        };
        let reads = (filter, streams, &reads);
        drawn_graph(viewer, &ctx, (fetched, quantiles), (window, reads)).await
    } else {
        (
            empty_graph(),
            settle_without_graph(&ctx),
            AroundFacts::default(),
        )
    };
    let placed = place_on(&ctx, &data, settled, &around);
    let stored = match alert_incident_links::among(org_id, &placed.incident_ids()).await {
        Ok(stored) => stored,
        Err(e) => return read_failed(org_id, e.into()),
    };
    let links = decode(&stored);
    let metrics = viewer_metric_streams(org_id, viewer.user_id, metric_stream_names(&links)).await;
    MetaHttpResponse::json(finish(
        &ctx,
        data,
        (
            placed,
            visible(links, (readable, metrics.as_deref()), may_get),
        ),
    ))
}

/// The graph built with its quiet neighbours, then the drawn services' reads beside the latency
/// of what is drawn when the graph read left it out; both run to their end.
#[cfg(feature = "enterprise")]
async fn drawn_graph(
    viewer: &incidents::Viewer<'_>,
    ctx: &Context,
    (fetched, quantiles): (Fetched<(TopologyInput, TopologyMeta, Source)>, Quantiles),
    (window, (filter, streams, reads)): ((i64, i64), (&ReadFilter, &[String], &incidents::Reads)),
) -> (ServiceGraphData, Settled, AroundFacts) {
    let Fetched {
        value: (input, meta, source),
        warnings,
    } = fetched;
    let read = GraphRead {
        complete: service_identity_complete(&meta, &warnings),
        input,
        meta,
    };
    let built = build(ctx, read);
    let quiet = match &built.seeds {
        Some(names) => {
            let read = (source, warnings.as_slice());
            Some(neighbourhood(viewer.org, filter, names, window.1, read).await)
        }
        None => None,
    };
    let (graph, meta, settled, parts) = built.into_parts();
    let mut data = graph_with_neighbourhood(graph, meta, quiet);
    let names = (quantiles == Quantiles::Apart).then(|| latency_names(&data.nodes, &data.edges));
    let latency = async {
        let names = names.as_ref()?;
        let names = (names.servers.as_slice(), names.nodes.as_slice());
        let read = (source, NEIGHBOURHOOD_MAX_SERVICES);
        Some(fetch_latency(viewer.org, filter, names, window, read).await)
    };
    let drawn = incidents::read_drawn(
        viewer,
        (ctx, &settled, &data),
        (streams, window),
        (NEIGHBOURHOOD_MAX_SERVICES, reads),
    );
    let (around, latency) = tokio::join!(drawn, latency);
    if let Some(read) = latency {
        fill_latency(&mut data.nodes, &mut data.edges, &parts, &read.value);
        if let Some(meta) = data.meta.as_mut() {
            merge_degraded(&mut meta.degraded, read.degraded);
        }
    }
    (data, settled, around)
}

/// The anchors, and the graph read beside them when `early`; a started graph read is awaited, since
/// a dropped search leaks its task and its search-server registration.
#[cfg(any(feature = "enterprise", test))]
async fn anchors_with_graph<A: Future, G: Future>(
    early: bool,
    anchors: A,
    graph: G,
) -> (A::Output, Option<G::Output>) {
    if !early {
        return (anchors.await, None);
    }
    let (anchored, graph) = tokio::join!(anchors, graph);
    (anchored, Some(graph))
}

/// The graph read to build from, none when there is nothing to draw: an early read and its error
/// are then ignored.
#[cfg(any(feature = "enterprise", test))]
async fn graph_to_build<R>(
    skip: bool,
    early: Option<R>,
    late: impl Future<Output = R>,
) -> Option<R> {
    match (skip, early) {
        (true, _) => None,
        (false, Some(read)) => Some(read),
        (false, None) => Some(late.await),
    }
}

#[cfg(feature = "enterprise")]
fn read_failed(org_id: &str, e: anyhow::Error) -> HttpResponse {
    log::warn!("[ServiceGraph] v4 topology read failed for org '{org_id}': {e}");
    MetaHttpResponse::internal_error(e)
}

/// The graph of the edges touching `names` in the day before `end_time`, read from the series
/// the live read used; none after a partial live read, whose missed edges would show no traffic.
#[cfg(feature = "enterprise")]
async fn neighbourhood(
    org_id: &str,
    filter: &ReadFilter,
    names: &[String],
    end_time: i64,
    (source, live_warnings): (Source, &[String]),
) -> Result<Graph, NeighbourhoodStatus> {
    if names.is_empty() {
        return Ok((Vec::new(), Vec::new()));
    }
    if names.len() > NEIGHBOURHOOD_MAX_SERVICES {
        log::warn!(
            "[ServiceGraph] neighbourhood of {} services for org '{org_id}' left out, past \
             {NEIGHBOURHOOD_MAX_SERVICES}",
            names.len()
        );
        return Err(NeighbourhoodStatus::SkippedLarge);
    }
    if !live_warnings.is_empty() {
        log::warn!(
            "[ServiceGraph] live read for org '{org_id}' may be partial, neighbourhood left out: \
             {live_warnings:?}"
        );
        return Err(NeighbourhoodStatus::Truncated);
    }
    let budget = ReadBudget {
        max_series: NEIGHBOURHOOD_MAX_ROWS,
        timeout_secs: NEIGHBOURHOOD_TIMEOUT_SECS,
    };
    let read =
        super::v4::read::fetch_neighbourhood(org_id, filter, names, end_time, (source, budget))
            .await;
    let edges = settle_neighbourhood(org_id, read)?;
    Ok(o2_enterprise::enterprise::service_graph::build_topology_v4(
        TopologyInput {
            edges,
            ..Default::default()
        },
    ))
}

/// A truncated or partial read could leave dependencies out unseen, so it is not used.
#[cfg(feature = "enterprise")]
fn settle_neighbourhood(
    org_id: &str,
    read: anyhow::Result<Fetched<Vec<MetricEdge>>>,
) -> Result<Vec<MetricEdge>, NeighbourhoodStatus> {
    match read {
        Ok(fetched) if fetched.warnings.is_empty() => Ok(fetched.value),
        Ok(fetched) => {
            log::warn!(
                "[ServiceGraph] neighbourhood read for org '{org_id}' left out: {:?}",
                fetched.warnings
            );
            Err(NeighbourhoodStatus::Truncated)
        }
        Err(e) if e.is::<TooManySeries>() => Err(NeighbourhoodStatus::SkippedLarge),
        Err(e) => {
            log::warn!("[ServiceGraph] neighbourhood read failed for org '{org_id}': {e}");
            Err(NeighbourhoodStatus::Failed)
        }
    }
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
    Some(check_each(checker, user_id, org_id, wanted, AfterError::Continue).await)
}

/// `None` when the user may read no requested stream, which the handlers answer with 403.
#[cfg(any(feature = "enterprise", test))]
fn scope_streams(
    requested: Option<String>,
    readable: Option<Vec<String>>,
    incidents: bool,
) -> Option<StreamScope> {
    match (requested, readable) {
        (trace_stream, None) => Some(StreamScope {
            trace_stream,
            visible_streams: None,
            no_traces: false,
        }),
        (Some(stream), Some(readable)) => readable.contains(&stream).then_some(StreamScope {
            trace_stream: Some(stream),
            visible_streams: Some(readable),
            no_traces: false,
        }),
        (None, Some(readable)) => (incidents || !readable.is_empty()).then_some(StreamScope {
            no_traces: readable.is_empty(),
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

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_metric_streams_a_viewer_may_read_fail_closed_on_an_outage() {
        let set = |names: &[&str]| -> StreamSet {
            names
                .iter()
                .map(|n| (StreamType::Metrics, n.to_string()))
                .collect()
        };
        assert_eq!(readable_names::<String>(Ok(None)), None);
        let some = readable_names::<String>(Ok(Some(set(&["b", "a"]))));
        assert_eq!(some, Some(vec!["a".to_string(), "b".to_string()]));
        assert_eq!(readable_names(Err("down")), Some(Vec::new()));
    }

    #[test]
    fn test_scope_streams_keeps_a_request_inside_the_readable_streams() {
        let names = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let scope = |requested: Option<&str>, readable: Option<&[&str]>| {
            scope_streams(requested.map(str::to_string), readable.map(names), false)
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
            assert_eq!(scope_streams(Some("sel".into()), readable, false), None);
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
                assert_eq!(
                    scope_streams(Some(selected.to_string()), readable, false),
                    None
                );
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
        assert_eq!(read().await, Err(UnavailableReason::Timeout.into()));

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
            no_traces: false,
        };
        assert!(v4_read_filter(&query(None, Some("")), unscoped()).is_empty());
        let f = v4_read_filter(
            &query(Some("ignored"), Some("prod")),
            StreamScope {
                trace_stream: Some("default".to_string()),
                visible_streams: Some(vec!["default".to_string()]),
                no_traces: false,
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

        let docs = serde_json::to_value(__path_get_current_topology::operation()).unwrap();
        let unavailable = &docs["responses"]["503"];
        assert!(unavailable["headers"]["Retry-After"].is_object());
        assert!(unavailable["headers"]["X-O2-Authz"].is_object());
        let schema = &unavailable["content"]["application/json"]["schema"];
        assert_eq!(
            schema["properties"]["error_code"]["example"],
            "authz_unavailable"
        );
    }

    #[test]
    fn test_around_comes_from_the_query_string() {
        let uri: axum::http::Uri = "/x?around=%20checkout,payments,,checkout".parse().unwrap();
        let axum::extract::Query(query) =
            axum::extract::Query::<ServiceGraphQuery>::try_from_uri(&uri).unwrap();
        assert_eq!(
            query.around_services(),
            Some(vec!["checkout".to_string(), "payments".to_string()])
        );
        let uri: axum::http::Uri = "/x?around=,".parse().unwrap();
        let axum::extract::Query(query) =
            axum::extract::Query::<ServiceGraphQuery>::try_from_uri(&uri).unwrap();
        assert_eq!(query.around_services(), None);
    }

    #[tokio::test]
    async fn an_early_graph_read_that_outlasts_the_anchors_runs_to_its_end() {
        let finished = AtomicBool::new(false);
        let graph = async {
            for _ in 0..10 {
                tokio::task::yield_now().await;
            }
            finished.store(true, Ordering::SeqCst);
            "graph"
        };
        let read = anchors_with_graph(true, async { "anchors" }, graph).await;
        assert_eq!(read, ("anchors", Some("graph")));
        assert!(finished.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn a_graph_read_not_known_to_be_needed_waits_for_the_anchors() {
        let started = AtomicBool::new(false);
        let graph = async { started.store(true, Ordering::SeqCst) };
        let read = anchors_with_graph(false, async { "anchors" }, graph).await;
        assert_eq!(read, ("anchors", None));
        assert!(!started.load(Ordering::SeqCst));
        let late = graph_to_build(false, None, async { Ok::<_, &str>("late") }).await;
        assert_eq!(late, Some(Ok("late")));
    }

    #[tokio::test]
    async fn with_nothing_to_draw_an_early_graph_read_and_its_error_are_ignored() {
        let late = || async { panic!("nothing to draw reads no graph") };
        let failed: Option<Result<(), &str>> = Some(Err("timed out"));
        assert_eq!(graph_to_build(true, failed, late()).await, None);
        assert_eq!(graph_to_build(true, Some(Ok(())), late()).await, None);
        let early = graph_to_build(false, Some(Err("timed out")), late()).await;
        assert_eq!(early, Some(Err::<(), _>("timed out")));
    }

    #[cfg(feature = "enterprise")]
    mod incidents {
        use axum::http::StatusCode;

        use super::*;

        fn query(uri: &str) -> ServiceGraphQuery {
            let uri: axum::http::Uri = uri.parse().unwrap();
            axum::extract::Query::<ServiceGraphQuery>::try_from_uri(&uri)
                .unwrap()
                .0
        }

        #[test]
        fn test_incident_flags_come_from_the_query_string() {
            let asked = query("/x?incidents=true&around_incidents=true");
            assert_eq!(
                (asked.incidents, asked.around_incidents),
                (Some(true), Some(true))
            );
            let plain = query("/x?around=checkout");
            assert_eq!((plain.incidents, plain.around_incidents), (None, None));
        }

        #[test]
        fn test_a_subject_that_is_no_incident_of_the_org_is_a_bad_request() {
            let Err(refusal) = subject_listing(None) else {
                panic!("refused")
            };
            assert_eq!(refusal.status(), StatusCode::BAD_REQUEST);
            let listed = Listed {
                rows: vec![],
                total: 0,
            };
            assert!(subject_listing(Some(listed)).is_ok());
        }

        #[test]
        fn test_a_viewer_who_may_not_list_incidents_is_refused_with_403() {
            let refusal = incidents_refusal(false).expect("refused");
            assert_eq!(refusal.status(), StatusCode::FORBIDDEN);
            assert!(incidents_refusal(true).is_none());
        }
    }

    #[cfg(all(feature = "enterprise", feature = "test-utils"))]
    mod handler {
        use axum::http::StatusCode;
        use config::meta::feature::Feature;
        use o2_enterprise::enterprise::license::entitle_for_tests;

        use super::*;

        const HANDLER_ORG: &str = "fabric-handler";

        /// The meta store CI configures through `ZO_META_STORE`, migrated once per binary.
        async fn meta_store() -> bool {
            static ONCE: tokio::sync::OnceCell<()> = tokio::sync::OnceCell::const_new();
            if std::env::var("ZO_META_STORE").is_err() {
                eprintln!("skipped: needs the meta store CI configures through ZO_META_STORE");
                return false;
            }
            ONCE.get_or_init(|| async {
                infra::db_init().await.expect("meta store");
                infra::table::migrate().await.expect("migrations");
            })
            .await;
            true
        }

        /// Lets `user` pass the permission checks that name no stream, as the root user does.
        fn as_root(user: &str) {
            use common::infra::config::ORG_USERS;
            use config::meta::user::UserRole;
            ORG_USERS.insert(
                format!("{}/{user}", config::DEFAULT_ORG),
                infra::table::org_users::OrgUserRecord::new(
                    config::DEFAULT_ORG,
                    user,
                    UserRole::Root,
                    "",
                    None,
                ),
            );
        }

        fn asked(incidents: bool, stream: Option<&str>) -> ServiceGraphQuery {
            ServiceGraphQuery {
                incidents: incidents.then_some(true),
                stream_name: stream.map(str::to_string),
                ..Default::default()
            }
        }

        async fn body(response: HttpResponse) -> serde_json::Value {
            let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap();
            serde_json::from_slice(&bytes).unwrap()
        }

        #[tokio::test]
        async fn without_the_traces_licence_incidents_answer_200_with_an_empty_graph() {
            if !meta_store().await {
                return;
            }
            let _licence = entitle_for_tests(&[Feature::Incidents, Feature::Metrics]).await;
            as_root("root@example.com");
            let plain =
                get_current_topology(HANDLER_ORG, "root@example.com", asked(false, None)).await;
            assert_eq!(plain.status(), StatusCode::FORBIDDEN);
            let denied = body(plain).await;
            assert!(denied.to_string().contains("traces"), "{denied}");
            let response =
                get_current_topology(HANDLER_ORG, "root@example.com", asked(true, None)).await;
            let status = response.status();
            let overlay_or_error = body(response).await;
            assert_eq!(status, StatusCode::OK, "{overlay_or_error}");
            let overlay = overlay_or_error;
            assert_eq!(overlay["nodes"], serde_json::json!([]));
            assert_eq!(overlay["edges"], serde_json::json!([]));
            assert!(overlay["incidents"].is_object());
        }

        #[tokio::test]
        async fn an_rbac_viewer_with_no_readable_trace_stream_gets_the_overlay_and_no_graph() {
            if !meta_store().await {
                return;
            }
            let _licence =
                entitle_for_tests(&[Feature::Incidents, Feature::Metrics, Feature::Traces]).await;
            let checker = crate::authz::fake_checker();
            let user = "fabric-viewer@example.com";
            as_root(user);
            checker.set_list_mode(user, ListMode::On);
            let response = get_current_topology(HANDLER_ORG, user, asked(true, None)).await;
            let status = response.status();
            let overlay = body(response).await;
            assert_eq!(status, StatusCode::OK, "{overlay}");
            assert_eq!(overlay["nodes"], serde_json::json!([]));
            assert!(overlay["incidents"].is_object());
            let plain = get_current_topology(HANDLER_ORG, user, asked(false, None)).await;
            assert_eq!(plain.status(), StatusCode::FORBIDDEN);
            let named = get_current_topology(HANDLER_ORG, user, asked(true, Some("secret"))).await;
            assert_eq!(named.status(), StatusCode::FORBIDDEN);
        }
    }

    #[test]
    fn test_an_empty_readable_list_is_a_no_trace_scope_only_for_incidents() {
        let readable = Some(Vec::new());
        assert_eq!(scope_streams(None, readable.clone(), false), None);
        let scope = scope_streams(None, readable.clone(), true).expect("a scope");
        assert!(scope.no_traces && scope.trace_stream.is_none());
        assert_eq!(scope.visible_streams, Some(Vec::new()));
        assert_eq!(scope_streams(Some("a".to_string()), readable, true), None);
        let some = scope_streams(None, Some(vec!["a".to_string()]), true).expect("a scope");
        assert!(!some.no_traces);
    }

    #[cfg(feature = "enterprise")]
    mod neighbourhood {
        use config::meta::service_graph::TopologyMeta;

        use super::*;

        fn metric_edge(client: &str, server: &str, requests: f64) -> MetricEdge {
            MetricEdge {
                client: client.to_string(),
                server: server.to_string(),
                requests,
                ..Default::default()
            }
        }

        fn built(edges: Vec<MetricEdge>) -> (Vec<ServiceNode>, Vec<ServiceEdge>) {
            o2_enterprise::enterprise::service_graph::build_topology_v4(TopologyInput {
                edges,
                ..Default::default()
            })
        }

        fn live_graph() -> (Vec<ServiceNode>, Vec<ServiceEdge>) {
            let mut edge = metric_edge("a", "b", 10.0);
            edge.errors = 2.0;
            built(vec![edge])
        }

        #[test]
        fn test_a_partial_large_or_failed_read_is_left_out_with_its_status() {
            let edges = vec![metric_edge("a", "b", 1.0)];
            let fetched = |warnings: Vec<String>| -> anyhow::Result<Fetched<Vec<MetricEdge>>> {
                Ok(Fetched {
                    value: edges.clone(),
                    warnings,
                })
            };
            assert_eq!(
                settle_neighbourhood("org", fetched(vec![])),
                Ok(edges.clone())
            );
            assert_eq!(
                settle_neighbourhood("org", fetched(vec!["partial".to_string()])),
                Err(NeighbourhoodStatus::Truncated)
            );
            let large: anyhow::Result<Fetched<Vec<MetricEdge>>> = Err(TooManySeries(3_001).into());
            assert_eq!(
                settle_neighbourhood("org", large),
                Err(NeighbourhoodStatus::SkippedLarge)
            );
            let down: anyhow::Result<Fetched<Vec<MetricEdge>>> = Err(anyhow::anyhow!("timeout"));
            assert_eq!(
                settle_neighbourhood("org", down),
                Err(NeighbourhoodStatus::Failed)
            );
        }

        #[tokio::test]
        async fn test_a_partial_live_read_adds_no_dependencies_without_traffic() {
            let names = ["a".to_string()];
            let partial = ["a querier did not answer".to_string()];
            let read = (Source::V4, partial.as_slice());
            let built = neighbourhood("org", &ReadFilter::default(), &names, 0, read).await;
            assert!(matches!(built, Err(NeighbourhoodStatus::Truncated)));
            let (nodes, edges) = live_graph();
            let graph = graph_with_neighbourhood(
                (nodes, edges, vec![]),
                TopologyMeta::default(),
                Some(built),
            );
            assert_eq!(
                graph.meta.unwrap().neighbourhood,
                Some(NeighbourhoodStatus::Truncated)
            );
            assert!(graph.edges.iter().all(|e| !e.no_traffic));
            assert!(graph.nodes.iter().all(|n| !n.no_traffic));
        }

        #[tokio::test]
        async fn test_a_neighbourhood_of_too_many_services_is_not_read() {
            let names: Vec<String> = (0..=NEIGHBOURHOOD_MAX_SERVICES)
                .map(|i| format!("svc{i}"))
                .collect();
            let read = (Source::V4, [].as_slice());
            let built = neighbourhood("org", &ReadFilter::default(), &names, 0, read).await;
            assert!(matches!(built, Err(NeighbourhoodStatus::SkippedLarge)));
            let (nodes, edges) = live_graph();
            let graph = graph_with_neighbourhood(
                (nodes, edges, vec![]),
                TopologyMeta::default(),
                Some(built),
            );
            assert_eq!(
                graph.meta.unwrap().neighbourhood,
                Some(NeighbourhoodStatus::SkippedLarge)
            );
            assert!(graph.edges.iter().all(|e| !e.no_traffic));
        }
    }
}
