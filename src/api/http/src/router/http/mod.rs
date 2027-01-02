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

use std::{collections::HashMap as StdHashMap, sync::OnceLock};

use axum::{
    body::{Body, Bytes},
    extract::Request,
    http::{HeaderMap, Method, StatusCode, header},
    response::{IntoResponse, Response},
};
use common::utils::http::get_search_type_from_request;
use config::{
    RouteDispatchStrategy,
    axum::middlewares::mask_log_url,
    get_config,
    meta::{
        cluster::{Node, Role, RoleGroup},
        search::{MultiStreamRequest, Request as SearchRequest, ValuesRequest},
    },
    router::{
        extract_path_without_query, is_exact_querier_route, is_fixed_querier_route,
        is_public_dashboard_slug, is_querier_request, is_querier_route_by_body,
        public_dashboard_slug,
    },
    utils::{json, rand::get_rand_element},
};
use futures::{Stream, StreamExt};
use hashbrown::HashMap;
use http_body_util::{BodyExt, Limited};
use infra::cluster;
use openobserve_api_ingest::request::datadog::DATADOG_MAX_BODY_BYTES;
use openobserve_api_management::request::public_dashboards;

mod hec;

pub use hec::is_splunk_collector_route;
use hec::{splunk_payload_too_large, splunk_server_busy};

/// Seconds a viewer waits after the router found no querier for a public dashboard read.
const PUBLIC_RETRY_AFTER_SECS: &str = "5";

/// Global HTTP client for connection pooling.
/// Using OnceLock ensures thread-safe lazy initialization.
static HTTP_CLIENT: OnceLock<reqwest::Client> = OnceLock::new();

/// Returns a reference to the global HTTP client, initializing it if necessary.
fn get_http_client() -> &'static reqwest::Client {
    HTTP_CLIENT.get_or_init(|| {
        openobserve_tls::reqwest_client_tls_config()
            .expect("Failed to create HTTP client with TLS config")
    })
}

/// Details about the target URL for proxying a request to one node.
struct ProxyTarget {
    path: String,
    full_url: String,
    node_addr: String,
}

impl ProxyTarget {
    fn new(path: &str, node: &Node) -> Self {
        ProxyTarget {
            path: path.to_string(),
            full_url: format!("{}{}", node.http_addr, path),
            node_addr: node
                .http_addr
                .replace("http://", "")
                .replace("https://", ""),
        }
    }
}

/// Payload types for querier requests that need body-based routing.
enum QuerierPayload {
    /// No payload (GET request)
    Empty,
    /// PromQL query form data
    PromQL(HashMap<String, String>),
    /// Search request JSON
    Search(Box<SearchRequest>),
    /// Search request JSON
    MultiSearch(Box<MultiStreamRequest>),
    /// Values stream request JSON
    Values(Box<ValuesRequest>),
}

/// Main dispatch handler for all routes
pub async fn dispatch(req: Request) -> Response {
    let path = req
        .uri()
        .path_and_query()
        .map(|x| x.as_str())
        .unwrap_or("")
        .to_string();
    let public_slug = public_dashboard_slug(&path).map(str::to_string);
    if public_slug.is_none() {
        return route(req, path, None).await;
    }
    // The router's own 404, 502 and 503 answer the anonymous viewer too.
    public_dashboards::public::with_headers(route(req, path, public_slug).await)
}

async fn route(req: Request, path: String, public_slug: Option<String>) -> Response {
    let start = std::time::Instant::now();
    let cfg = get_config();
    if public_slug
        .as_deref()
        .is_some_and(|slug| !is_public_dashboard_slug(slug))
    {
        return (StatusCode::NOT_FOUND, "not found").into_response();
    }

    // Resolve the candidate nodes (preferred node first, the rest are fail-over
    // targets used when the preferred node can't be reached).
    let (full_path, nodes) =
        match resolve_candidates(req.method(), &path, &cfg.common.base_uri).await {
            Ok(v) => v,
            Err(error) => {
                log::error!(
                    "dispatch: {}, resolve target error: {}, took: {} ms",
                    mask_log_url(&path),
                    mask_log_url(&error),
                    start.elapsed().as_millis()
                );
                return no_nodes(&path, error);
            }
        };

    // Route based on request type
    if let Some(slug) = public_slug.filter(|_| req.method() == Method::GET) {
        let headers = req.headers().clone();
        let group = Some(RoleGroup::Interactive);
        let payload = QuerierPayload::Empty;
        proxy_by_key(full_path, nodes, &slug, group, &headers, &payload, start).await
    } else if cfg.common.result_cache_enabled && is_querier_route_by_body(&path) {
        proxy_with_body_routing(req, full_path, nodes, start).await
    } else {
        proxy_request(req, full_path, nodes, start).await
    }
}

/// Resolves the candidate nodes for a given request path.
///
/// Returns the full proxied path together with the ordered list of nodes that
/// can serve it. The first node is the preferred pick (per the dispatch
/// strategy); the remaining nodes are fail-over candidates the proxy retries on
/// when the preferred node is unreachable (e.g. while it is being restarted).
async fn resolve_candidates(
    method: &Method,
    path: &str,
    base_uri: &str,
) -> Result<(String, Vec<Node>), String> {
    let (node_type, nodes) = if goes_to_querier(method, path, base_uri) {
        (Role::Querier, get_querier_nodes(path).await)
    } else {
        (
            Role::Ingester,
            cluster::get_cached_schedulable_ingester_nodes().await,
        )
    };

    let nodes = nodes.ok_or_else(|| format!("No online {node_type} nodes"))?;
    if nodes.is_empty() {
        return Err(format!("No online {node_type} nodes"));
    }

    let nodes = order_nodes(nodes);
    Ok((format!("{}{}", base_uri, path), nodes))
}

fn goes_to_querier(method: &Method, path: &str, base_uri: &str) -> bool {
    // Strip base URI if present
    let api_path = if !base_uri.is_empty() {
        path.strip_prefix(base_uri).unwrap_or(path)
    } else {
        path
    };
    // Mounting has already removed the base URI, so the exact match takes `path` itself.
    is_querier_request(method.as_str(), api_path) || is_exact_querier_route(method, path)
}

/// Orders the candidate nodes so the preferred node (per dispatch strategy) is
/// first and the remaining nodes follow as fail-over candidates.
fn order_nodes(nodes: Vec<Node>) -> Vec<Node> {
    if nodes.len() <= 1 {
        return nodes;
    }
    let primary_uuid = select_node(&nodes).uuid.clone();
    let (primary, rest): (Vec<Node>, Vec<Node>) =
        nodes.into_iter().partition(|n| n.uuid == primary_uuid);
    primary.into_iter().chain(rest).collect()
}

/// Number of nodes to try for a single request: the preferred node plus up to
/// `ZO_ROUTE_MAX_RETRIES` fail-over nodes, bounded by how many nodes exist.
/// With no candidate nodes this is 0, so the caller returns "No online nodes".
fn max_attempts(node_count: usize) -> usize {
    node_count.min(1 + get_config().route.max_retries)
}

/// A connect error guarantees the upstream never received the request
fn is_retryable_send_error(e: &reqwest::Error) -> bool {
    e.is_connect()
}

/// Gets available querier nodes for the request.
async fn get_querier_nodes(path: &str) -> Option<Vec<Node>> {
    let query_str = &path[path.find('?').unwrap_or(path.len())..];
    let query_str = query_str.strip_prefix('?').unwrap_or(query_str);
    let params: HashMap<String, String> = url::form_urlencoded::parse(query_str.as_bytes())
        .into_owned()
        .collect();

    let role_group = get_search_type_from_request(&params)
        .unwrap_or(None)
        .map(RoleGroup::from)
        .unwrap_or(RoleGroup::Interactive);

    let nodes = cluster::get_cached_online_querier_nodes(Some(role_group)).await;

    // For fixed querier routes, only use the first node
    if is_fixed_querier_route(path) {
        nodes.map(|v| v.into_iter().take(1).collect())
    } else {
        nodes
    }
}

/// Selects a node from the available nodes based on dispatch strategy.
fn select_node(nodes: &[Node]) -> &Node {
    match get_config().route.dispatch_strategy {
        RouteDispatchStrategy::Random => get_rand_element(nodes),
        _ => cluster::select_best_node(nodes).unwrap_or_else(|| get_rand_element(nodes)),
    }
}

/// Proxies a request to the target node, failing over to other candidate nodes
/// when the selected node can't be reached.
async fn proxy_request(
    req: Request,
    path: String,
    nodes: Vec<Node>,
    start: std::time::Instant,
) -> Response {
    let query_path = extract_path_without_query(&path);

    // Extract method and headers before consuming the request
    let method = req.method().clone();
    let is_streaming = is_streaming_request(query_path);
    let headers = build_request_headers(req.headers(), is_streaming);

    // Read the request body once and keep it buffered so it can be re-sent on
    // each fail-over attempt. The body is held fully in memory; buffering is
    // required because a consumed stream cannot be replayed onto another node.
    //
    // `collect()` bypasses the extractor-based DefaultBodyLimit, so unauthenticated
    // root-level routes have to carry their own cap here.
    let body = if is_splunk_collector_route(query_path) {
        match Limited::new(req.into_body(), get_config().limit.req_payload_limit / 10)
            .collect()
            .await
        {
            Ok(collected) => collected.to_bytes(),
            Err(e) => {
                log::warn!("Collector request body rejected: {e}");
                // A HEC client parses the body, so a plain-text 413 here reads
                // as a protocol error rather than "your batch is too big".
                return splunk_payload_too_large();
            }
        }
    } else if is_datadog_route(query_path) {
        match Limited::new(req.into_body(), DATADOG_MAX_BODY_BYTES)
            .collect()
            .await
        {
            Ok(collected) => collected.to_bytes(),
            Err(e) => {
                log::warn!("Datadog request body rejected: {e}");
                return StatusCode::PAYLOAD_TOO_LARGE.into_response();
            }
        }
    } else {
        match req.into_body().collect().await {
            Ok(collected) => collected.to_bytes(),
            Err(e) => {
                log::error!("Failed to read request body: {:?}", e);
                return (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Failed to read request body",
                )
                    .into_response();
            }
        }
    };

    let client = get_http_client();
    let attempts = max_attempts(nodes.len());
    let mut last_error: Option<(String, reqwest::Error)> = None;

    for (i, node) in nodes.iter().take(attempts).enumerate() {
        let target = ProxyTarget::new(&path, node);
        let mut upstream_req = client
            .request(method.clone(), &target.full_url)
            .headers(headers.clone());
        // Forward the buffered body for methods that carry one. `body` is
        // `Bytes`, so `clone()` is a cheap ref-count bump, not a copy.
        match method {
            Method::HEAD | Method::GET | Method::OPTIONS => {}
            Method::POST | Method::PUT | Method::DELETE | Method::PATCH => {
                upstream_req = upstream_req.body(body.clone());
            }
            _ => return (StatusCode::METHOD_NOT_ALLOWED).into_response(),
        }

        match upstream_req.send().await {
            Ok(resp) => return build_response(resp, &target, is_streaming, start).await,
            Err(e) => {
                let is_last = i + 1 >= attempts;
                if is_retryable_send_error(&e) && !is_last {
                    warn_retry(&target, &e);
                    last_error = Some((target.node_addr, e));
                    continue;
                }
                last_error = Some((target.node_addr, e));
                break;
            }
        }
    }

    proxy_error_response(&path, last_error, start)
}

/// Logs a connect failure the proxy retries on the next candidate node.
fn warn_retry(target: &ProxyTarget, e: &reqwest::Error) {
    log::warn!(
        "proxy request failed: {} -> {}, error: {}, retrying on another node",
        mask_log_url(&target.path),
        target.node_addr,
        mask_log_url(&e.to_string()),
    );
}

/// Builds the 502 response after all proxy attempts have failed.
fn proxy_error_response(
    path: &str,
    last_error: Option<(String, reqwest::Error)>,
    start: std::time::Instant,
) -> Response {
    match last_error {
        Some((node_addr, e)) => {
            log::error!(
                "proxy request failed: {} -> {}, error: {}, took: {} ms",
                mask_log_url(path),
                node_addr,
                mask_log_url(&format!("{e:?}")),
                start.elapsed().as_millis()
            );
            if is_splunk_collector_route(path) {
                return splunk_server_busy(StatusCode::BAD_GATEWAY);
            }
            if is_datadog_route(path) {
                return (StatusCode::BAD_GATEWAY, "Proxy request failed").into_response();
            }
            (
                StatusCode::BAD_GATEWAY,
                format!("Proxy request failed: {e}"),
            )
                .into_response()
        }
        None if is_splunk_collector_route(path) => {
            splunk_server_busy(StatusCode::SERVICE_UNAVAILABLE)
        }
        None => no_nodes(path, "No online nodes"),
    }
}

/// The `/datadog/` validate URL carries the API key, so its error bodies never echo the URL.
fn is_datadog_route(path: &str) -> bool {
    let cfg = get_config();
    path.strip_prefix(cfg.common.base_uri.as_str())
        .unwrap_or(path)
        .starts_with("/datadog/")
}

/// The router's own 503, with a retry hint on public paths; a querier's 503 passes through as is.
fn no_nodes(path: &str, body: impl Into<String>) -> Response {
    let mut resp = (StatusCode::SERVICE_UNAVAILABLE, body.into()).into_response();
    if public_dashboard_slug(path).is_some() {
        let hint = header::HeaderValue::from_static(PUBLIC_RETRY_AFTER_SECS);
        resp.headers_mut().insert(header::RETRY_AFTER, hint);
    }
    resp
}

/// Proxies a querier request with body-based routing for consistent hashing.
///
/// The consistent-hash node is preferred (for result-cache affinity); if it is
/// unreachable the request fails over to the other online querier nodes, which
/// only costs a cache miss.
async fn proxy_with_body_routing(
    req: Request,
    path: String,
    nodes: Vec<Node>,
    start: std::time::Instant,
) -> Response {
    let query_path = extract_path_without_query(&path);
    let headers = req.headers().clone();

    // Parse request payload based on endpoint type
    let (routing_key, querier_payload) = match parse_querier_payload(req, query_path).await {
        Ok(Some(result)) => result,
        Ok(None) => {
            // For None case, we can't fall back because we consumed the request
            // This shouldn't happen in practice since None is only for unknown endpoints
            return (
                StatusCode::BAD_REQUEST,
                "Unsupported endpoint for body-based routing",
            )
                .into_response();
        }
        Err(e) => return e,
    };
    proxy_by_key(
        path,
        nodes,
        &routing_key,
        None,
        &headers,
        &querier_payload,
        start,
    )
    .await
}

/// Proxies to the querier the key hashes to, failing over to the other online queriers.
async fn proxy_by_key(
    path: String,
    nodes: Vec<Node>,
    routing_key: &str,
    group: Option<RoleGroup>,
    headers: &HeaderMap,
    querier_payload: &QuerierPayload,
    start: std::time::Instant,
) -> Response {
    let query_path = extract_path_without_query(&path);
    let Some(node_name) =
        cluster::get_node_from_consistent_hash(routing_key, &Role::Querier, group).await
    else {
        log::error!(
            "dispatch: {} consistent hash error: {:?}, took: {} ms",
            mask_log_url(&path),
            "No online querier nodes",
            start.elapsed().as_millis()
        );
        return no_nodes(&path, "No online querier nodes");
    };
    // get node by name
    let Some(primary) = cluster::get_cached_node_by_name(&node_name).await else {
        log::error!(
            "dispatch: {} get node {} from cache error: {:?}, took: {} ms",
            mask_log_url(&path),
            node_name,
            "No online querier nodes",
            start.elapsed().as_millis()
        );
        return no_nodes(&path, "No online querier nodes");
    };

    // Preferred (consistent-hash) node first, then the other online queriers as
    // fail-over candidates.
    let mut candidates = Vec::with_capacity(nodes.len() + 1);
    candidates.push(primary.clone());
    candidates.extend(nodes.into_iter().filter(|n| n.uuid != primary.uuid));

    let is_streaming = is_streaming_endpoint(query_path);
    let req_headers = build_request_headers(headers, is_streaming);
    let client = get_http_client();
    let attempts = max_attempts(candidates.len());
    let mut last_error: Option<(String, reqwest::Error)> = None;

    for (i, node) in candidates.iter().take(attempts).enumerate() {
        let target = ProxyTarget::new(&path, node);
        let upstream_req = build_payload_request(
            client,
            &target.full_url,
            req_headers.clone(),
            querier_payload,
        );

        match upstream_req.send().await {
            Ok(resp) => return build_response(resp, &target, is_streaming, start).await,
            Err(e) => {
                let is_last = i + 1 >= attempts;
                if is_retryable_send_error(&e) && !is_last {
                    warn_retry(&target, &e);
                    last_error = Some((target.node_addr, e));
                    continue;
                }
                last_error = Some((target.node_addr, e));
                break;
            }
        }
    }

    proxy_error_response(&path, last_error, start)
}

/// Builds the upstream request for a parsed querier payload against `url`.
fn build_payload_request(
    client: &reqwest::Client,
    url: &str,
    headers: reqwest::header::HeaderMap,
    payload: &QuerierPayload,
) -> reqwest::RequestBuilder {
    match payload {
        QuerierPayload::Empty => client.get(url).headers(headers),
        QuerierPayload::PromQL(form) => client.post(url).headers(headers).form(form),
        QuerierPayload::Search(json) => client.post(url).headers(headers).json(&**json),
        QuerierPayload::MultiSearch(json) => client.post(url).headers(headers).json(&**json),
        QuerierPayload::Values(json) => client.post(url).headers(headers).json(&**json),
    }
}

/// Parses the request payload for querier routing.
async fn parse_querier_payload(
    req: Request,
    query_path: &str,
) -> Result<Option<(String, QuerierPayload)>, Response> {
    let result = match query_path {
        // PromQL endpoints
        s if s.ends_with("/prometheus/api/v1/query_range")
            || s.ends_with("/prometheus/api/v1/query_exemplars") =>
        {
            parse_promql_payload(req).await?
        }

        // Values stream endpoint
        s if s.ends_with("/_values_stream") => {
            let body = read_payload_bytes(req, "values stream").await?;
            let query = json::from_slice::<ValuesRequest>(&body).map_err(|_| {
                (
                    StatusCode::BAD_REQUEST,
                    "Failed to parse values stream request",
                )
                    .into_response()
            })?;
            Some((
                query.sql.to_string(),
                QuerierPayload::Values(Box::new(query)),
            ))
        }

        // Search endpoints
        s if s.ends_with("/_search") || s.ends_with("/_search_stream") => {
            let body = read_payload_bytes(req, "search").await?;
            let query = json::from_slice::<SearchRequest>(&body).map_err(|_| {
                (StatusCode::BAD_REQUEST, "Failed to parse search request").into_response()
            })?;
            Some((
                query.query.sql.to_string(),
                QuerierPayload::Search(Box::new(query)),
            ))
        }

        // Multi stream Search endpoints
        s if s.ends_with("/_search_multi_stream") => {
            let body = read_payload_bytes(req, "multi search").await?;
            let query = json::from_slice::<MultiStreamRequest>(&body).map_err(|_| {
                (
                    StatusCode::BAD_REQUEST,
                    "Failed to parse multi search request",
                )
                    .into_response()
            })?;
            if query.sql.is_empty() {
                return Err((
                    StatusCode::BAD_REQUEST,
                    "Failed to parse multi search request",
                )
                    .into_response());
            }
            Some((
                // Only use the first sql query for routing
                query.sql[0].sql.clone(),
                QuerierPayload::MultiSearch(Box::new(query)),
            ))
        }

        // Unknown endpoint - fall back to default proxy
        _ => None,
    };

    Ok(result)
}

/// Parses PromQL request payload.
async fn parse_promql_payload(req: Request) -> Result<Option<(String, QuerierPayload)>, Response> {
    let method = req.method().clone();
    if method == Method::GET {
        let query_string = req.uri().query().unwrap_or("");
        let params: StdHashMap<String, String> =
            url::form_urlencoded::parse(query_string.as_bytes())
                .into_owned()
                .collect();

        let query = params.get("query").cloned().unwrap_or_default();
        Ok(Some((query, QuerierPayload::Empty)))
    } else {
        let body = read_payload_bytes(req, "promql").await?;
        let form_str = String::from_utf8(body.to_vec())
            .map_err(|_| (StatusCode::BAD_REQUEST, "Invalid UTF-8 in form data").into_response())?;

        // Parse form data
        let form: HashMap<String, String> = url::form_urlencoded::parse(form_str.as_bytes())
            .into_owned()
            .collect();

        let query = form.get("query").cloned().unwrap_or_default();
        Ok(Some((query, QuerierPayload::PromQL(form))))
    }
}

/// Builds the proxied client response from an upstream response.
async fn build_response(
    resp: reqwest::Response,
    target: &ProxyTarget,
    is_streaming: bool,
    start: std::time::Instant,
) -> Response {
    let status =
        StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    let mut builder = Response::builder().status(status);

    // Copy headers
    let skip_headers = if is_streaming {
        SKIP_RESPONSE_HEADERS_STREAMING
    } else {
        SKIP_RESPONSE_HEADERS_NORMAL
    };

    for (key, value) in resp.headers() {
        if skip_headers.contains(&key.as_str()) {
            continue;
        }
        builder = builder.header(key, value);
    }

    // Add streaming-specific headers
    if is_streaming {
        builder = builder
            .header(header::CACHE_CONTROL, "no-cache, no-store, must-revalidate")
            .header(header::PRAGMA, "no-cache")
            .header(header::CONNECTION, "keep-alive")
            .header("X-Accel-Buffering", "no");
    }

    if is_streaming {
        let path_for_log = mask_log_url(&target.path);
        let node_for_log = target.node_addr.clone();
        let stream = relay_chunks(resp.bytes_stream(), move |e: &reqwest::Error| {
            log::error!(
                "proxy streaming error: {} -> {}, error: {}",
                path_for_log,
                node_for_log,
                mask_log_url(&format!("{e:?}")),
            );
        });
        match builder.body(Body::from_stream(stream)) {
            Ok(r) => r,
            Err(e) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("Failed to build streaming response: {e}"),
            )
                .into_response(),
        }
    } else {
        let body = match resp.bytes().await {
            Ok(b) => b,
            Err(e) => {
                log::error!(
                    "proxy response failed: {} -> {}, error: {}, took: {} ms",
                    mask_log_url(&target.path),
                    target.node_addr,
                    mask_log_url(&format!("{e:?}")),
                    start.elapsed().as_millis()
                );
                if is_datadog_route(&target.path) {
                    return (StatusCode::BAD_GATEWAY, "Failed to read response").into_response();
                }
                return (
                    StatusCode::BAD_GATEWAY,
                    format!("Failed to read response: {e}"),
                )
                    .into_response();
            }
        };
        match builder.body(Body::from(body)) {
            Ok(r) => r,
            Err(e) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("Failed to build response: {e}"),
            )
                .into_response(),
        }
    }
}

/// Headers to skip when forwarding requests.
const SKIP_REQUEST_HEADERS: &[&str] = &[
    "connection",
    "keep-alive",
    "transfer-encoding",
    "host",
    "content-length",
    // `x-o2-mcp` passes on purpose: only a cluster node can sign one, and it binds a single call.
];

/// Headers to skip when forwarding responses (streaming).
const SKIP_RESPONSE_HEADERS_STREAMING: &[&str] = &[
    "content-encoding",
    "transfer-encoding",
    "cache-control",
    "connection",
    "content-length",
    "x-accel-buffering",
];

/// Headers to skip when forwarding responses (non-streaming).
/// Note: reqwest auto-decompresses responses, so content-length refers to compressed size.
const SKIP_RESPONSE_HEADERS_NORMAL: &[&str] =
    &["content-encoding", "transfer-encoding", "content-length"];

/// Relays chunks; the first upstream error becomes one SSE error event and ends the stream.
fn relay_chunks<S, E>(
    upstream: S,
    on_error: impl Fn(&E) + Send + 'static,
) -> impl Stream<Item = Result<Bytes, std::io::Error>> + Send + 'static
where
    S: Stream<Item = Result<Bytes, E>> + Send + 'static,
    E: std::fmt::Display + 'static,
{
    // reqwest's total timeout fails every later poll too, so only the first error is relayed.
    upstream.scan(false, move |failed, chunk| {
        if *failed {
            return std::future::ready(None);
        }
        let bytes = match chunk {
            Ok(bytes) => bytes,
            Err(e) => {
                *failed = true;
                on_error(&e);
                let error_event = serde_json::json!({
                    "type": "error",
                    "error": format!("Stream interrupted: {e}")
                });
                Bytes::from(format!("data: {error_event}\n\n"))
            }
        };
        std::future::ready(Some(Ok::<_, std::io::Error>(bytes)))
    })
}

/// Builds request headers for the upstream request.
fn build_request_headers(headers: &HeaderMap, is_streaming: bool) -> reqwest::header::HeaderMap {
    let mut req_headers = reqwest::header::HeaderMap::new();

    for (key, value) in headers {
        let key_str = key.as_str();

        // Skip hop-by-hop headers
        if SKIP_REQUEST_HEADERS.contains(&key_str) {
            continue;
        }

        // For streaming, skip accept-encoding to request uncompressed response
        if is_streaming && key_str == "accept-encoding" {
            continue;
        }

        if let (Ok(name), Ok(val)) = (
            reqwest::header::HeaderName::from_bytes(key.as_ref()),
            reqwest::header::HeaderValue::from_bytes(value.as_bytes()),
        ) {
            req_headers.insert(name, val);
        }
    }

    // For streaming endpoints, request uncompressed response
    if is_streaming {
        req_headers.insert(
            reqwest::header::ACCEPT_ENCODING,
            reqwest::header::HeaderValue::from_static("identity"),
        );
    }

    req_headers
}

/// Search endpoints whose event stream ends with the search.
const SEARCH_STREAM_ENDPOINTS: &[&str] = &[
    "/_search_stream",
    "/_values_stream",
    "/_search_multi_stream",
    "/prometheus/api/v1/query_range",
];

/// Search route with path parameters; `{}` matches exactly one non-empty segment.
const TRACE_LIST_STREAM_TEMPLATE: &str = "/api/{}/{}/traces/latest_stream";

/// Endpoints with an open-ended event stream.
const LIVE_STREAM_ENDPOINTS: &[&str] = &["/ai/chat_stream", "/playground/run", "/rca/live_stream"];

/// Open-ended streams with path parameters, as in [`TRACE_LIST_STREAM_TEMPLATE`].
const LIVE_STREAM_TEMPLATES: &[&str] = &[
    "/api/{}/ai/chats/{}/turns/{}/stream",
    "/api/v2/{}/autoresolve/runs/{}/live_stream",
];

/// Whether an event stream on this path is a search answer, not a live stream.
pub(crate) fn is_search_stream(path: &str) -> bool {
    SEARCH_STREAM_ENDPOINTS.iter().any(|&ep| path.ends_with(ep))
        || matches_route_template(path, TRACE_LIST_STREAM_TEMPLATE)
}

/// Checks if the request path is for a streaming endpoint.
fn is_streaming_endpoint(path: &str) -> bool {
    is_search_stream(path)
        || LIVE_STREAM_ENDPOINTS.iter().any(|&ep| path.ends_with(ep))
        || LIVE_STREAM_TEMPLATES
            .iter()
            .any(|template| matches_route_template(path, template))
}

/// Whether the path ends with the template's segments; a base URI may precede `/api`.
fn matches_route_template(path: &str, template: &str) -> bool {
    let mut segments = path.rsplit('/');
    template
        .trim_start_matches('/')
        .rsplit('/')
        .all(|expected| match segments.next() {
            Some(segment) if expected == "{}" => !segment.is_empty(),
            Some(segment) => segment == expected,
            None => false,
        })
}

/// Whether the response must be relayed as a stream.
fn is_streaming_request(path: &str) -> bool {
    is_streaming_endpoint(path) || matches_route_template(path, "/api/{}/ai/events")
}

/// Reads payload bytes with error handling.
async fn read_payload_bytes(req: Request, request_type: &str) -> Result<Bytes, Response> {
    match req.into_body().collect().await {
        Ok(collected) => Ok(collected.to_bytes()),
        Err(e) => {
            log::error!("Failed to read {request_type} request body: {e}");
            Err((
                StatusCode::BAD_REQUEST,
                format!("Failed to read {request_type} request body"),
            )
                .into_response())
        }
    }
}

/// Creates router-specific routes that proxy requests to backend nodes.
/// This is used when the node is running in router mode.
pub fn create_router_routes() -> axum::Router {
    use axum::routing::any;

    axum::Router::new()
        .route("/config", any(dispatch))
        .route("/config/{*path}", any(dispatch))
        .route("/api/{*path}", any(dispatch))
        .route("/aws/{*path}", any(dispatch))
        .route("/gcp/{*path}", any(dispatch))
        .route("/rum/{*path}", any(dispatch))
        .route("/datadog/{*path}", any(dispatch))
}

/// Proxy routes for the Splunk HEC collector, for router nodes only.
///
/// Kept out of [`create_router_routes`] because these are mounted outside the
/// `base_uri` nest while everything there is mounted inside it; merging both
/// onto one path would give axum two fallbacks for it and panic at startup.
pub fn create_splunk_collector_proxy_routes() -> axum::Router {
    use axum::routing::any;

    // Splunk forwarders POST to a bare host, so the collector has to be
    // reachable on a router node too.
    axum::Router::new()
        .route("/services/collector", any(dispatch))
        .route("/services/collector/event", any(dispatch))
        .route("/services/collector/health", any(dispatch))
}

#[cfg(test)]
mod tests {
    use config::router::is_querier_route;

    use super::*;

    #[test]
    fn test_collector_is_an_ingester_route_not_a_querier_route() {
        // Wrong here means every forwarder is proxied to a querier.
        assert!(!is_querier_route("/services/collector"));
        assert!(!is_querier_route("/services/collector/event"));
    }

    #[test]
    fn test_collector_is_registered_as_an_ingester_route() {
        // INGESTER_ROUTES is not a rate-limit list: its consumers are
        // is_querier_route and the cloud trial gate.
        assert!(config::router::INGESTER_ROUTES.contains(&"/services/collector"));
    }

    #[test]
    fn test_is_querier_route() {
        assert!(is_querier_route("/api/default/_search"));
        assert!(is_querier_route("/api/acme/resources/_search?q=payment"));
        assert!(!is_querier_route("/api/acme/resources/_search_extra"));
        assert!(is_querier_route("/api/default/default/_around"));
        assert!(is_querier_route("/config"));
        assert!(is_querier_route(
            "/api/default/prometheus/api/v1/query_range"
        ));
        assert!(!is_querier_route("/api/config/_bulk"));
        assert!(!is_querier_route("/api/clusters/_bulk"));
        assert!(!is_querier_route("/api/clusters/ws/_multi"));
        assert!(is_querier_route("/api/default/config"));
        assert!(!is_querier_route("/api/default/config/_json"));
        assert!(is_querier_route("/api/default/ai/chat_stream"));
        assert!(is_querier_route(
            "/api/default/gen_ai/data_health?stream_name=default&start_time=1&end_time=2"
        ));
        assert!(is_querier_route("/api/default/llm/models/unpriced"));
        assert!(!is_querier_route("/api/default/llm/models"));
    }

    #[test]
    fn test_is_querier_route_by_body() {
        assert!(is_querier_route_by_body("/prometheus/api/v1/query_range"));
        assert!(is_querier_route_by_body(
            "/prometheus/api/v1/query_exemplars"
        ));
        assert!(!is_querier_route_by_body("/prometheus/api/v1/query"));
    }

    #[test]
    fn test_build_request_headers_skips_hop_by_hop_and_forwards_the_mcp_marker() {
        let mut headers = HeaderMap::new();
        headers.insert("connection", "keep-alive".parse().unwrap());
        headers.insert("host", "example.com".parse().unwrap());
        headers.insert("content-length", "100".parse().unwrap());
        headers.insert("transfer-encoding", "chunked".parse().unwrap());
        headers.insert("authorization", "Bearer token123".parse().unwrap());
        headers.insert("x-o2-mcp", "v1.default.StreamList.1.mac".parse().unwrap());

        let result = build_request_headers(&headers, false);

        assert_eq!(
            result.get("x-o2-mcp").unwrap(),
            "v1.default.StreamList.1.mac"
        );
        assert!(!result.contains_key("connection"));
        assert!(!result.contains_key("host"));
        assert!(!result.contains_key("content-length"));
        assert!(!result.contains_key("transfer-encoding"));
        assert!(result.contains_key("authorization"));
    }

    #[test]
    fn test_build_request_headers_streaming_replaces_accept_encoding() {
        let mut headers = HeaderMap::new();
        headers.insert("accept-encoding", "gzip, deflate".parse().unwrap());
        headers.insert("authorization", "Bearer token".parse().unwrap());

        let result = build_request_headers(&headers, true);

        let accept_encoding = result.get("accept-encoding").unwrap();
        assert_eq!(accept_encoding, "identity");
        assert!(result.contains_key("authorization"));
    }

    #[test]
    fn test_build_request_headers_non_streaming_keeps_accept_encoding() {
        let mut headers = HeaderMap::new();
        headers.insert("accept-encoding", "gzip".parse().unwrap());

        let result = build_request_headers(&headers, false);

        let accept_encoding = result.get("accept-encoding").unwrap();
        assert_eq!(accept_encoding, "gzip");
    }

    #[test]
    fn test_build_request_headers_empty_input() {
        let headers = HeaderMap::new();
        let result = build_request_headers(&headers, false);
        assert!(result.is_empty());
    }

    #[test]
    fn test_build_request_headers_streaming_adds_identity_even_without_accept_encoding() {
        let headers = HeaderMap::new();
        let result = build_request_headers(&headers, true);
        let accept_encoding = result.get("accept-encoding").unwrap();
        assert_eq!(accept_encoding, "identity");
    }

    #[test]
    fn the_ai_events_stream_matches_only_its_own_route() {
        for path in ["/api/org/ai/events", "/base/api/org/ai/events"] {
            assert!(is_streaming_request(path), "{path}");
        }
        for path in [
            "/api/org/x/ai/events",
            "/api/ai/events",
            "/api//ai/events",
            "/api/org/ai/events/extra",
            "/api/org/ai/chats",
        ] {
            assert!(!is_streaming_request(path), "{path}");
        }
    }

    #[test]
    fn test_is_streaming_endpoint() {
        assert!(is_streaming_endpoint("/api/org/_search_stream"));
        assert!(is_streaming_endpoint("/api/org/_values_stream"));
        assert!(is_streaming_endpoint("/api/org/_search_multi_stream"));
        assert!(is_streaming_endpoint("/api/org/ai/chat_stream"));
        assert!(is_streaming_endpoint(
            "/api/org/prometheus/api/v1/query_range"
        ));
        assert!(is_streaming_endpoint(
            "/api/v2/org/alerts/incidents/inc1/rca/live_stream"
        ));
        assert!(!is_streaming_endpoint("/api/org/_search"));
        assert!(!is_streaming_endpoint("/api/org/logs"));
    }

    #[test]
    fn only_streams_that_end_with_the_search_are_search_streams() {
        for path in [
            "/api/org/_search_stream",
            "/base/api/org/_search_stream",
            "/api/org/_values_stream",
            "/api/org/_search_multi_stream",
            "/api/org/prometheus/api/v1/query_range",
            "/api/org/logs/traces/latest_stream",
            "/base/api/org/logs/traces/latest_stream",
        ] {
            assert!(is_search_stream(path), "{path}");
        }
        for path in [
            "/api/org/ai/chat_stream",
            "/api/org/ai/chats/s1/turns/t1/stream",
            "/api/org/ai/events",
            "/api/org/playground/run",
            "/api/org/mcp",
            "/api/v2/org/alerts/incidents/i1/rca/live_stream",
            "/api/v2/org/autoresolve/runs/r1/live_stream",
            "/api/org/traces/latest_stream",
            "/api/org/_search_stream/extra",
            "/api/org/_search",
        ] {
            assert!(!is_search_stream(path), "{path}");
        }
    }

    #[test]
    fn streaming_route_templates_match_only_the_registered_path_shape() {
        for path in [
            "/api/org/ai/chats/s1/turns/t1/stream",
            "/base/api/org/ai/chats/s1/turns/t1/stream",
            "/api/v2/org/autoresolve/runs/r1/live_stream",
            "/api/org/logs/traces/latest_stream",
        ] {
            assert!(is_streaming_endpoint(path), "{path}");
        }
        for path in [
            "/api/org/ai/chats/s1/turns/t1",
            "/api/org/ai/chats/s1/turns/t1/stream/extra",
            "/api/org/ai/chats/s1/stream",
            "/api/org/ai/chats//turns/t1/stream",
            "/api/org/ai/sessions/s1/turns/t1/stream",
            "/api/org/autoresolve/runs/r1/live_stream",
            "/api/v2/org/autoresolve/runs/live_stream",
            "/api/v2/org/other/runs/r1/live_stream",
            "/api/org/traces/latest_stream",
            "/api/org/logs/traces/latest",
        ] {
            assert!(!is_streaming_endpoint(path), "{path}");
        }
    }

    #[test]
    fn test_is_streaming_request() {
        assert!(is_streaming_request("/api/org/_search_stream"));
        // A router serves `/api/{org}/mcp` itself, so only look-alikes reach dispatch.
        assert!(!is_streaming_request("/api/org/mcp/"));
        assert!(!is_streaming_request("/api/org/streams/mcp"));
    }

    #[tokio::test]
    async fn test_resolve_candidates_with_base_uri() {
        let result = resolve_candidates(&Method::GET, "/base/api/default/summary", "/base").await;
        match result {
            Ok((full_path, nodes)) => {
                assert!(full_path.contains("/api/default/summary"));
                assert!(!nodes.is_empty());
            }
            Err(e) => {
                assert!(e.contains("No online"));
            }
        }
    }

    #[test]
    fn test_exact_querier_routes_work_under_any_base_uri() {
        for base in ["", "/o2", "/a", "/api", "/api/acme", "/api/acme/traces"] {
            for (method, route) in [
                (Method::GET, "traces/agent_signals"),
                (Method::POST, "traces/agent_signals/compare"),
                (Method::GET, "traces/service_graph/edge/history"),
                (Method::GET, "ai_factory/overview"),
            ] {
                let path = format!("/api/acme/{route}?stream=x/traces");
                assert!(goes_to_querier(&method, &path, base), "{base:?} {path}");
                assert!(!goes_to_querier(&Method::DELETE, &path, ""), "{path}");
            }
        }
    }

    #[test]
    fn test_security_searches_go_to_a_querier_by_method() {
        for base in ["", "/o2"] {
            let audit = "/api/acme/security/audit?from=0";
            assert!(goes_to_querier(&Method::GET, audit, base), "{base:?}");
            assert!(!goes_to_querier(&Method::POST, audit, base), "{base:?}");
        }
    }

    fn test_node(id: i32) -> Node {
        use config::meta::cluster::NodeStatus;
        Node {
            id,
            uuid: format!("uuid-{id}"),
            name: format!("node-{id}"),
            http_addr: format!("http://10.0.0.{id}:5080"),
            grpc_addr: format!("http://10.0.0.{id}:5081"),
            role: vec![Role::Querier],
            role_group: RoleGroup::Interactive,
            cpu_num: 4,
            scheduled: true,
            broadcasted: true,
            status: NodeStatus::Online,
            metrics: Default::default(),
            version: String::new(),
            commit: String::new(),
        }
    }

    #[test]
    fn test_order_nodes_single_node_unchanged() {
        let nodes = vec![test_node(1)];
        let ordered = order_nodes(nodes);
        assert_eq!(ordered.len(), 1);
        assert_eq!(ordered[0].uuid, "uuid-1");
    }

    #[test]
    fn test_order_nodes_primary_first_and_preserves_set() {
        let nodes = vec![test_node(1), test_node(2), test_node(3)];
        let primary = select_node(&nodes).uuid.clone();
        let ordered = order_nodes(nodes.clone());

        // length preserved, preferred node first
        assert_eq!(ordered.len(), nodes.len());
        assert_eq!(ordered[0].uuid, primary);

        // every original node is still present exactly once
        let mut got: Vec<_> = ordered.iter().map(|n| n.uuid.clone()).collect();
        got.sort();
        let mut want: Vec<_> = nodes.iter().map(|n| n.uuid.clone()).collect();
        want.sort();
        assert_eq!(got, want);
    }

    #[test]
    fn test_max_attempts_bounds() {
        let max_retries = get_config().route.max_retries;
        // no candidates -> no attempts (caller returns "No online nodes")
        assert_eq!(max_attempts(0), 0);
        // a single node can't fail over
        assert_eq!(max_attempts(1), 1);
        // capped by 1 + max_retries when there are enough nodes
        assert_eq!(max_attempts(100), 1 + max_retries);
        // capped by the number of available nodes
        assert!(max_attempts(2) <= 2);
    }

    fn assert_public_headers(resp: &Response) {
        let h = resp.headers();
        assert_eq!(h[header::CACHE_CONTROL], "no-store");
        assert_eq!(h[header::X_CONTENT_TYPE_OPTIONS], "nosniff");
        assert_eq!(h["x-robots-tag"], "noindex, nofollow");
        assert_eq!(h[header::REFERRER_POLICY], "no-referrer");
    }

    #[tokio::test]
    async fn a_malformed_public_dashboard_slug_is_404_without_proxying() {
        for path in [
            "/api/public_dashboards/short",
            "/api/public_dashboards/k8Zt2mR7aB3cD4eF5gH6Q-/data?range=r3600",
            "/api/public_dashboards/..%2F..%2Fetc%2Fpasswd/data",
        ] {
            let req = Request::builder().uri(path).body(Body::empty()).unwrap();
            let resp = dispatch(req).await;
            assert_eq!(resp.status(), StatusCode::NOT_FOUND, "{path}");
            assert_public_headers(&resp);
        }
    }

    /// Both public-route proxy tests read the global querier ring, so they take turns.
    static RING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    // No querier is online in a unit test, so a well-formed slug reaching the proxy answers 503.
    #[tokio::test]
    async fn a_well_formed_public_dashboard_slug_is_proxied_to_a_querier() {
        let _ring = RING.lock().await;
        for path in [
            "/api/public_dashboards/k8Zt2mR7aB3cD4eF5gH6Qx",
            "/api/public_dashboards/k8Zt2mR7aB3cD4eF5gH6Qx/data?range=r3600",
        ] {
            let req = Request::builder().uri(path).body(Body::empty()).unwrap();
            let resp = dispatch(req).await;
            assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE, "{path}");
            assert_public_headers(&resp);
            assert_eq!(resp.headers()[header::RETRY_AFTER], PUBLIC_RETRY_AFTER_SECS);
        }
    }

    /// A querier's 503 for a paused link has no Retry-After by contract; the router adds none.
    #[tokio::test]
    async fn a_queriers_public_503_passes_through_without_a_retry_hint() {
        let _ring = RING.lock().await;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let upstream =
            axum::Router::new().fallback(|| async { (StatusCode::SERVICE_UNAVAILABLE, "paused") });
        tokio::spawn(async move { axum::serve(listener, upstream).await.unwrap() });

        let mut node = test_node(9100);
        node.name = format!("public-dashboard-upstream-{port}");
        node.uuid = format!("public-dashboard-upstream-{port}");
        node.http_addr = format!("http://127.0.0.1:{port}");
        cluster::add_node_to_cache(node.clone()).await;
        cluster::add_node_to_consistent_hash(&node, &Role::Querier, Some(RoleGroup::Interactive))
            .await;

        let path = "/api/public_dashboards/k8Zt2mR7aB3cD4eF5gH6Qx/data?range=r3600";
        let req = Request::builder().uri(path).body(Body::empty()).unwrap();
        let resp = dispatch(req).await;

        cluster::remove_node_from_consistent_hash(
            &node,
            &Role::Querier,
            Some(RoleGroup::Interactive),
        )
        .await;
        node.status = config::meta::cluster::NodeStatus::Offline;
        cluster::add_node_to_cache(node).await;

        assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert!(resp.headers().get(header::RETRY_AFTER).is_none());
        assert_public_headers(&resp);
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(&body[..], b"paused");
    }

    static LOG_LINES: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());

    struct CaptureLogger;

    impl log::Log for CaptureLogger {
        fn enabled(&self, _: &log::Metadata) -> bool {
            true
        }

        fn log(&self, record: &log::Record) {
            LOG_LINES.lock().unwrap().push(record.args().to_string());
        }

        fn flush(&self) {}
    }

    static CAPTURE_LOGGER: CaptureLogger = CaptureLogger;

    async fn refused_node(id: i32) -> Node {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        let mut node = test_node(id);
        node.name = format!("refused-{port}");
        node.uuid = format!("refused-{port}");
        node.http_addr = format!("http://127.0.0.1:{port}");
        node
    }

    #[tokio::test]
    async fn router_logs_never_carry_a_public_dashboard_slug() {
        let _ring = RING.lock().await;
        let _ = log::set_logger(&CAPTURE_LOGGER);
        log::set_max_level(log::LevelFilter::Trace);
        let slug = "Zq9LmN3pR5sT7uV1wX2yA4";
        let path = format!("/api/public_dashboards/{slug}/data?range=r3600");
        let start = std::time::Instant::now();

        let req = Request::builder().uri(&path).body(Body::empty()).unwrap();
        assert_eq!(
            dispatch(req).await.status(),
            StatusCode::SERVICE_UNAVAILABLE
        );

        let headers = HeaderMap::new();
        let group = Some(RoleGroup::Interactive);
        let empty = QuerierPayload::Empty;
        let resp = proxy_by_key(path.clone(), vec![], slug, group, &headers, &empty, start).await;
        assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);

        let mut primary = refused_node(9200).await;
        let fallback = refused_node(9201).await;
        cluster::add_node_to_cache(primary.clone()).await;
        cluster::add_node_to_consistent_hash(&primary, &Role::Querier, group).await;
        let resp = proxy_by_key(
            path.clone(),
            vec![fallback],
            slug,
            group,
            &headers,
            &empty,
            start,
        )
        .await;
        cluster::remove_node_from_consistent_hash(&primary, &Role::Querier, group).await;
        primary.status = config::meta::cluster::NodeStatus::Offline;
        cluster::add_node_to_cache(primary).await;
        assert_eq!(resp.status(), StatusCode::BAD_GATEWAY);

        let lines = LOG_LINES.lock().unwrap().clone();
        let masked = |a: &str, b: &str| {
            lines
                .iter()
                .any(|l| l.contains(a) && l.contains(b) && l.contains("public_dashboards/Zq9LmN…"))
        };
        assert!(masked("resolve target error", "took:"), "{lines:?}");
        assert!(masked("consistent hash error", "took:"), "{lines:?}");
        assert!(masked("proxy request failed", "retrying"), "{lines:?}");
        assert!(masked("proxy request failed", "took:"), "{lines:?}");
        let leaked: Vec<_> = lines.iter().filter(|l| l.contains(slug)).collect();
        assert!(leaked.is_empty(), "slug in router logs: {leaked:?}");
    }

    #[tokio::test]
    async fn collector_proxy_failures_are_splunk_shaped_and_leak_nothing() {
        let start = std::time::Instant::now();
        for path in ["/services/collector", "/services/collector/event"] {
            let resp = proxy_error_response(path, None, start);
            assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);
            let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
                .await
                .unwrap();
            let json: json::Value = json::from_slice(&body).unwrap();
            assert_eq!(json["code"], 9, "{path}");
            assert_eq!(json["text"], "Server is busy", "{path}");
        }
    }

    #[tokio::test]
    async fn non_collector_proxy_failures_keep_their_plain_text_body() {
        let resp = proxy_error_response("/api/default/_bulk", None, std::time::Instant::now());
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(&body[..], b"No online nodes");
    }

    #[test]
    fn test_datadog_route_detection() {
        assert!(is_datadog_route("/datadog/default/api/v2/series"));
        assert!(is_datadog_route(
            "/datadog/default/api/v1/validate?api_key=x"
        ));
        assert!(!is_datadog_route("/datadogx/default"));
        assert!(!is_datadog_route("/api/default/datadog/x"));
    }

    #[tokio::test]
    async fn a_failed_datadog_validate_hop_leaks_the_key_nowhere() {
        let _ring = RING.lock().await;
        let _ = log::set_logger(&CAPTURE_LOGGER);
        log::set_max_level(log::LevelFilter::Trace);
        let secret = "o2oi_ddProxySecret42";
        let path = format!("/datadog/default/api/v1/validate?api_key={secret}");
        let req = Request::builder().uri(&path).body(Body::empty()).unwrap();
        let nodes = vec![refused_node(9300).await];

        let resp = proxy_request(req, path, nodes, std::time::Instant::now()).await;

        assert_eq!(resp.status(), StatusCode::BAD_GATEWAY);
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(&body[..], b"Proxy request failed");
        let lines = LOG_LINES.lock().unwrap().clone();
        assert!(lines.iter().any(|l| l.contains("api_key=…")), "{lines:?}");
        let leaked: Vec<_> = lines.iter().filter(|l| l.contains(secret)).collect();
        assert!(leaked.is_empty(), "key in router logs: {leaked:?}");
    }

    #[tokio::test]
    async fn an_oversized_datadog_body_is_refused_before_proxying() {
        let path = "/datadog/default/api/v2/logs".to_string();
        let req = Request::builder()
            .method(Method::POST)
            .uri(&path)
            .body(Body::from(vec![b' '; DATADOG_MAX_BODY_BYTES + 1]))
            .unwrap();
        let resp = proxy_request(req, path, vec![], std::time::Instant::now()).await;
        assert_eq!(resp.status(), StatusCode::PAYLOAD_TOO_LARGE);
    }

    fn chunk(text: &'static str) -> Result<Bytes, &'static str> {
        Ok(Bytes::from_static(text.as_bytes()))
    }

    #[tokio::test]
    async fn relayed_chunks_pass_through_untouched_until_the_upstream_ends() {
        let upstream = futures::stream::iter([chunk(": connected\n\n"), chunk(": keepalive\n\n")]);

        let relayed: Vec<_> = relay_chunks(upstream, |_| panic!("nothing failed"))
            .map(|chunk| chunk.unwrap())
            .collect()
            .await;

        assert_eq!(relayed, [": connected\n\n", ": keepalive\n\n"]);
    }

    #[tokio::test]
    async fn an_upstream_that_fails_forever_is_cut_after_one_error_event() {
        // A body past the client's total timeout errors again on every later poll.
        let upstream = futures::stream::iter([chunk(": connected\n\n")])
            .chain(futures::stream::repeat_with(|| Err("deadline has elapsed")));
        let reports = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counter = reports.clone();

        // `take` turns a regression into a failed assertion instead of a hang.
        let relayed: Vec<_> = relay_chunks(upstream, move |_| {
            counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        })
        .take(10)
        .map(|chunk| chunk.unwrap())
        .collect()
        .await;

        assert_eq!(relayed.len(), 2, "{relayed:?}");
        assert_eq!(relayed[0], ": connected\n\n");
        let event = std::str::from_utf8(&relayed[1]).unwrap();
        let payload = event.strip_prefix("data: ").unwrap();
        assert!(payload.ends_with("\n\n"), "{event:?}");
        let payload: serde_json::Value = serde_json::from_str(payload.trim_end()).unwrap();
        assert_eq!(payload["type"], "error");
        assert_eq!(payload["error"], "Stream interrupted: deadline has elapsed");
        assert_eq!(reports.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn a_response_body_that_fails_forever_reaches_the_client_as_one_error_event() {
        // How a body past the client's total timeout looks: a chunk, then an error on every poll.
        let body = futures::stream::iter([Ok(Bytes::from_static(b": connected\n\n"))]).chain(
            futures::stream::repeat_with(|| Err(std::io::Error::other("deadline has elapsed"))),
        );
        let resp: reqwest::Response = Response::builder()
            .header(header::CONTENT_TYPE, "text/event-stream")
            .body(reqwest::Body::wrap_stream(body))
            .unwrap()
            .into();
        let target = ProxyTarget {
            path: "/api/default/mcp".to_string(),
            full_url: "http://127.0.0.1:5080/api/default/mcp".to_string(),
            node_addr: "127.0.0.1:5080".to_string(),
        };

        let response = build_response(resp, &target, true, std::time::Instant::now()).await;

        // `take` turns a regression into a failed assertion instead of a hang.
        let frames: Vec<_> = response
            .into_body()
            .into_data_stream()
            .take(10)
            .collect()
            .await;
        assert_eq!(frames.len(), 2, "{frames:?}");
        assert_eq!(frames[0].as_ref().unwrap(), ": connected\n\n");
        let event = frames[1].as_ref().unwrap();
        assert!(event.starts_with(b"data: {"), "{event:?}");
    }

    #[tokio::test]
    async fn a_relayed_stream_carries_one_buffering_header() {
        let resp: reqwest::Response = Response::builder()
            .header("X-Accel-Buffering", "no")
            .body("")
            .unwrap()
            .into();
        let target = ProxyTarget {
            path: "/api/default/_search_stream".to_string(),
            full_url: "http://127.0.0.1:5080/api/default/_search_stream".to_string(),
            node_addr: "127.0.0.1:5080".to_string(),
        };

        let response = build_response(resp, &target, true, std::time::Instant::now()).await;

        let headers = response.headers().get_all("X-Accel-Buffering");
        assert_eq!(headers.iter().collect::<Vec<_>>(), ["no"]);
    }

    /// An SSE upstream that holds its last event until the client has read the first one.
    async fn gated_sse_upstream(release: std::sync::Arc<tokio::sync::Notify>) -> u16 {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let upstream = axum::Router::new().fallback(move || {
            let release = release.clone();
            async move {
                let last = async move {
                    // A buffering router never shows the first event, so the gate gives up.
                    let wait = std::time::Duration::from_secs(2);
                    let _ = tokio::time::timeout(wait, release.notified()).await;
                    Ok::<_, std::io::Error>(Bytes::from_static(b"id: 1\ndata: last\n\n"))
                };
                let first = async { Ok(Bytes::from_static(b"id: 0\ndata: first\n\n")) };
                let body = futures::stream::once(first).chain(futures::stream::once(last));
                Response::builder()
                    .header(header::CONTENT_TYPE, "text/event-stream")
                    .body(Body::from_stream(body))
                    .unwrap()
            }
        });
        tokio::spawn(async move { axum::serve(listener, upstream).await.unwrap() });
        port
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn sse_routes_reach_the_client_before_the_upstream_ends() {
        let _ring = RING.lock().await;
        let release = std::sync::Arc::new(tokio::sync::Notify::new());
        let port = gated_sse_upstream(release.clone()).await;
        let mut node = test_node(9200);
        node.name = format!("sse-upstream-{port}");
        node.uuid = format!("sse-upstream-{port}");
        node.http_addr = format!("http://127.0.0.1:{port}");
        node.role = vec![Role::Querier, Role::Ingester];
        cluster::add_node_to_cache(node.clone()).await;
        cluster::add_node_to_consistent_hash(&node, &Role::Querier, Some(RoleGroup::Interactive))
            .await;
        cluster::add_node_to_consistent_hash(&node, &Role::Ingester, None).await;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let router_port = listener.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(listener, create_router_routes()).await.unwrap() });

        let cases = [
            (Method::POST, "/api/default/ai/chat_stream", true),
            (
                Method::GET,
                "/api/default/ai/chats/s1/turns/t1/stream",
                true,
            ),
            (
                Method::GET,
                "/api/default/ai/chats/s1/turns/t1/stream?after=3",
                true,
            ),
            (
                Method::GET,
                "/api/v2/default/autoresolve/runs/r1/live_stream",
                true,
            ),
            (Method::GET, "/api/default/logs/traces/latest_stream", true),
            (Method::GET, "/api/default/ai/chats/s1/turns/t1", false),
        ];
        let client = reqwest::Client::new();
        let mut outcomes = Vec::new();
        for (method, path, want_streamed) in cases {
            let url = format!("http://127.0.0.1:{router_port}{path}");
            let resp = client.request(method, url).send().await.unwrap();
            let mut body = resp.bytes_stream();
            let first = body.next().await.unwrap().unwrap();
            let streamed = !first.windows(5).any(|w| w == b"id: 1");
            if streamed {
                release.notify_one();
            }
            while body.next().await.is_some() {}
            outcomes.push((path, want_streamed, streamed));
        }

        cluster::remove_node_from_consistent_hash(
            &node,
            &Role::Querier,
            Some(RoleGroup::Interactive),
        )
        .await;
        cluster::remove_node_from_consistent_hash(&node, &Role::Ingester, None).await;
        node.status = config::meta::cluster::NodeStatus::Offline;
        cluster::add_node_to_cache(node).await;

        for (path, want_streamed, streamed) in outcomes {
            assert_eq!(streamed, want_streamed, "{path}");
        }
    }
}
