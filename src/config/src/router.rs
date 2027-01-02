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

use axum::http::Method;

/// usize indicates the number of parts to skip based on their actual paths.
const QUERIER_ROUTES: [(&str, usize); 58] = [
    ("config", 0),               // /config (unauthenticated bootstrap)
    ("config", 2),               // /api/{org_id}/config (authenticated full)
    ("resources/_search", 2),    // /api/{org_id}/resources/_search
    ("summary", 2),              // /api/{org_id}/summary
    ("overview", 2),             // /api/{org_id}/overview
    ("organizations", 1),        // /api/organizations
    ("settings", 2),             // /api/{org_id}/settings/...
    ("schema", 3),               // /api/{org_id}/streams/{stream_name}/schema
    ("streams", 2),              // /api/{org_id}/streams/...
    ("traces/latest", 3),        // /api/{org_id}/{stream_name}/traces/latest
    ("traces/latest_stream", 3), // /api/{org_id}/{stream_name}/traces/latest_stream
    ("traces/session", 3),       // /api/{org_id}/{stream_name}/traces/session
    ("traces/user", 3),          // /api/{org_id}/{stream_name}/traces/user
    ("dag", 5),                  // /api/{org_id}/{stream_name}/traces/{trace_id}/dag
    ("details", 5),              // /api/{org_id}/{stream_name}/traces/{trace_id}/details
    ("traces/time_range", 3),    // /api/{org_id}/{stream_name}/traces/time_range
    ("traces/time_range", 2),    // /api/{org_id}/traces/time_range
    ("profiles/meta", 3),        // /api/{org_id}/{stream_name}/profiles/meta
    ("profiles/tag_values", 3),  // /api/{org_id}/{stream_name}/profiles/tag_values
    ("profiles/series", 3),      // /api/{org_id}/{stream_name}/profiles/series
    ("profiles/merge", 3),       // /api/{org_id}/{stream_name}/profiles/merge
    ("profiles/diff", 3),        // /api/{org_id}/{stream_name}/profiles/diff
    ("rum/lookup", 2),           // /api/{org_id}/rum/lookup
    ("clusters", 1),             // /api/clusters
    ("query_manager", 2),        // /api/{org_id}/query_manager/...
    ("_search", 2),              // /api/{org_id}/_search
    ("_search_stream", 2),       // /api/{org_id}/_search_stream
    ("_values_stream", 2),       // /api/{org_id}/_values_stream
    ("_around", 3),              // /api/{org_id}/{stream_name}/_around
    ("_values", 3),              // /api/{org_id}/{stream_name}/_values
    ("patterns/extract", 3),     /* /api/{org_id}/streams/{stream_name}/patterns/
                                  * extract */
    ("functions?page_num=", 2),               // /api/{org_id}/functions
    ("prometheus/api/v1/series", 2),          // /api/{org_id}/prometheus/api/v1/series
    ("prometheus/api/v1/query", 2),           // /api/{org_id}/prometheus/api/v1/query
    ("prometheus/api/v1/query_range", 2),     // /api/{org_id}/prometheus/api/v1/query_range
    ("prometheus/api/v1/query_exemplars", 2), // /api/{org_id}/prometheus/api/v1/query_exemplars
    ("prometheus/api/v1/metadata", 2),        // /api/{org_id}/prometheus/api/v1/metadata
    ("prometheus/api/v1/labels", 2),          // /api/{org_id}/prometheus/api/v1/labels
    ("prometheus/api/v1/label/", 2),          // /api/{org_id}/prometheus/api/v1/label/
    ("chat_stream", 3),                       /* /api/{org_id}/ai/chat_stream
                                               * {label_name}/
                                               * values */
    ("discovery", 2),         // /api/{org_id}/discovery
    ("annotation_queues", 2), // /api/{org_id}/annotation_queues/...
    ("playground", 2),        // /api/{org_id}/playground/...
    ("service_versions", 2),
    ("service_identity", 2),
    ("traces/service_graph/topology/current", 2),
    ("service_streams", 2),     // /api/{org_id}/service_streams/...
    ("node/list", 2),           // /api/_meta/node/list
    ("gen_ai/data_health", 2),  // /api/{org_id}/gen_ai/data_health
    ("llm/models/unpriced", 2), // /api/{org_id}/llm/models/unpriced
    // Queriers own the built-in GitHub sync, so its node-local sync time lives there.
    ("llm/models/built-in", 2), // /api/{org_id}/llm/models/built-in
    ("llm/models/refresh-built-in", 2), // /api/{org_id}/llm/models/refresh-built-in
    // These answer a waiting user from a search, so a querier leads it.
    ("advisor/summary", 2),                   // /api/{org_id}/advisor/summary
    ("advisor/findings", 2),                  // /api/{org_id}/advisor/findings
    ("advisor/streams", 2),                   // /api/{org_id}/advisor/streams/...
    ("advisor/rules", 2),                     // /api/{org_id}/advisor/rules/...
    ("alerts/auto_investigate/decisions", 3), // /api/v2/{org_id}/alerts/auto_investigate/decisions
    ("alerts/evaluate", 3),                   // /api/v2/{org_id}/alerts/evaluate
];
/// Entries that match their whole remaining path, so `overview_x/...` stays unrouted.
const EXACT_QUERIER_ROUTES: [&str; 2] = ["overview", "resources/_search"];
/// Searches served as `/api/{org_id}/{route}`. The method is part of the match because other routes
/// can have the same shape.
const EXACT_QUERIER_REQUESTS: [(Method, &str); 4] = [
    (Method::GET, "traces/agent_signals"),
    (Method::POST, "traces/agent_signals/compare"),
    (Method::GET, "traces/service_graph/edge/history"),
    (Method::GET, "ai_factory/overview"),
];
const QUERIER_ROUTES_BY_BODY: [&str; 6] = [
    "/_search",
    "/_search_stream",
    "/_values_stream",
    "/_search_multi_stream",
    "/prometheus/api/v1/query_range",
    "/prometheus/api/v1/query_exemplars",
];
const FIXED_QUERIER_ROUTES: [&str; 3] = ["/summary", "/schema", "/streams"];
pub const INGESTER_ROUTES: [&str; 13] = [
    "/services/collector",
    "/_json",
    "/_bulk",
    "/_multi",
    "/_hec",
    "/_kinesis_firehose",
    "/_sub",
    "/v1/logs",
    "/loki/api/v1/push",
    "/ingest/metrics/_json",
    "/v1/metrics",
    "/traces",
    "/v1/traces",
];

/// Prefix of the anonymous public dashboard routes `{slug}` and `{slug}/data`.
const PUBLIC_DASHBOARDS_PREFIX: &str = "/api/public_dashboards/";
/// Slugs are 22 alphanumeric characters (`generate_random_string(22)`).
const PUBLIC_DASHBOARD_SLUG_LEN: usize = 22;

#[inline]
pub fn is_querier_route(path: &str) -> bool {
    let path = remove_base_uri(path);
    if is_public_dashboard_querier_route(path) || is_detection_evidence_route(path) {
        return true;
    }
    QUERIER_ROUTES.iter().any(|(route, skip_segments)| {
        if path.contains(route) {
            let mut segments = path.split('/').filter(|s| !s.is_empty());
            // Skip the required number of segments
            for _ in 0..*skip_segments {
                if segments.next().is_none() {
                    return false;
                }
            }
            // Join remaining segments without collecting into a Vec
            let route_part = segments.collect::<Vec<_>>().join("/");
            let matched = if EXACT_QUERIER_ROUTES.contains(route) {
                extract_path_without_query(&route_part) == *route
            } else {
                route_part.starts_with(route)
            };
            matched
                && INGESTER_ROUTES
                    .iter()
                    .all(|ingest_route| !route_part.ends_with(ingest_route))
        } else {
            false
        }
    })
}

/// [`is_querier_route`] for a request, since a path whose GET searches may take writes too.
pub fn is_querier_request(method: &str, path: &str) -> bool {
    is_querier_route(path)
        || is_security_search_request(method, path, &crate::get_config().common.base_uri)
}

/// Takes the path as mounted, without the base URI. A query string can hold slashes and end like
/// any route, so it is dropped before the split.
pub fn is_exact_querier_route(method: &Method, path: &str) -> bool {
    let path = extract_path_without_query(path).trim_end_matches('/');
    let Some((org_id, route)) = path
        .strip_prefix("/api/")
        .and_then(|rest| rest.split_once('/'))
    else {
        return false;
    };
    // a GET route also answers HEAD
    let method = if *method == Method::HEAD {
        &Method::GET
    } else {
        method
    };
    !org_id.is_empty()
        && EXACT_QUERIER_REQUESTS
            .iter()
            .any(|(exact_method, exact)| exact_method == method && *exact == route)
}

#[inline]
/// Uses `ends_with`, hence path must end with the QUERIER_ROUTES_BY_BODY routes
pub fn is_querier_route_by_body(path: &str) -> bool {
    let path = extract_path_without_query(remove_base_uri(path));
    // Resource search is a GET without a body, so it has no SQL to route by.
    !path.ends_with("/resources/_search")
        && QUERIER_ROUTES_BY_BODY.iter().any(|x| path.ends_with(x))
}

/// Extracts the path without query string.
pub fn extract_path_without_query(path: &str) -> &str {
    let query_start = path.find('?').unwrap_or(path.len());
    &path[..query_start]
}

/// The slug of an anonymous public dashboard route, whatever its syntax; the router keys on it.
pub fn public_dashboard_slug(path: &str) -> Option<&str> {
    let rest =
        extract_path_without_query(remove_base_uri(path)).strip_prefix(PUBLIC_DASHBOARDS_PREFIX)?;
    match rest.split_once('/') {
        None => Some(rest),
        Some((slug, "data")) => Some(slug),
        Some(_) => None,
    }
}

/// A slug as `generate_random_string(22)` makes it; anything else is answered 404 unproxied.
pub fn is_public_dashboard_slug(slug: &str) -> bool {
    slug.len() == PUBLIC_DASHBOARD_SLUG_LEN && slug.bytes().all(|b| b.is_ascii_alphanumeric())
}

/// Whether `path` is the MCP endpoint `/api/{org}/mcp`, under any base URI.
pub fn is_mcp_endpoint(path: &str) -> bool {
    let mut segments = extract_path_without_query(path)
        .trim_end_matches('/')
        .rsplit('/');
    segments.next() == Some("mcp")
        && segments.next().is_some_and(|org| !org.is_empty())
        && segments.next() == Some("api")
}

#[inline]
pub fn is_fixed_querier_route(path: &str) -> bool {
    let path = remove_base_uri(path);
    // Advisor routes search the Advisor's own streams, not one stream's files, so any querier
    // serves.
    if path.contains("/advisor/") {
        return false;
    }
    FIXED_QUERIER_ROUTES.iter().any(|x| path.contains(x)) || is_org_overview_route(path)
}

/// Only `/api/{org}/overview` itself; a substring match would pin streams named `overview_*`.
fn is_org_overview_route(path: &str) -> bool {
    let segments: Vec<&str> = extract_path_without_query(path)
        .split('/')
        .filter(|s| !s.is_empty())
        .collect();
    matches!(segments.as_slice(), ["api", _, "overview"])
}

/// `/api/{org_id}/security/detections/{alert_id}/evidence`, which searches the detection's stream.
fn is_detection_evidence_route(path: &str) -> bool {
    let segments: Vec<&str> = extract_path_without_query(path)
        .split('/')
        .filter(|s| !s.is_empty())
        .collect();
    matches!(
        segments.as_slice(),
        ["api", _, "security", "detections", _, "evidence"]
    )
}

/// The Security reads that run searches, by method, since some of their paths also take writes.
fn is_security_search_request(method: &str, path: &str, base_uri: &str) -> bool {
    let segments: Vec<&str> = extract_path_without_query(path)
        .split('/')
        .filter(|s| !s.is_empty())
        .collect();
    let base: Vec<&str> = base_uri.split('/').filter(|s| !s.is_empty()).collect();
    // Callers may have stripped the base already, and a base of `/api` looks like the API prefix.
    let unprefixed = (!base.is_empty())
        .then(|| segments.strip_prefix(base.as_slice()))
        .flatten();
    [Some(segments.as_slice()), unprefixed]
        .into_iter()
        .flatten()
        .any(|api_path| is_security_search_path(method, api_path))
}

/// [`is_security_search_request`] on a path that starts at `/api`.
fn is_security_search_path(method: &str, segments: &[&str]) -> bool {
    let ["api", _, "security", rest @ ..] = segments else {
        return false;
    };
    // Axum answers HEAD with the GET handler.
    let reads = method.eq_ignore_ascii_case("GET") || method.eq_ignore_ascii_case("HEAD");
    match rest {
        ["audit"]
        | ["sources"]
        | ["intel", "lists", _, "indicators"]
        | ["detections", _, "evidence"] => reads,
        ["intel", "sweep" | "sightings"]
        | ["entities"]
        | ["entities", "graph" | "detail"]
        | ["ueba"]
        | ["events", "search"]
        | ["detections", "preview"]
        | ["sources", "classify"] => method.eq_ignore_ascii_case("POST"),
        _ => false,
    }
}

/// The public routes, and the status calls that answer from the querier owning a link's files.
fn is_public_dashboard_querier_route(path: &str) -> bool {
    let segments: Vec<&str> = extract_path_without_query(path)
        .split('/')
        .filter(|s| !s.is_empty())
        .collect();
    matches!(
        segments.as_slice(),
        ["api", "public_dashboards", _]
            | ["api", "public_dashboards", _, "data"]
            | ["api", _, "public_dashboards", "status"]
            | ["api", _, "dashboards", _, "public_links", _, "status"]
    )
}

#[inline]
fn remove_base_uri(path: &str) -> &str {
    let base_uri = &crate::get_config().common.base_uri;
    if base_uri.is_empty() {
        return path;
    }
    if let Some(stripped) = path.strip_prefix(base_uri) {
        stripped
    } else {
        path
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_is_querier_route() {
        // Test config routes: the unauthenticated bootstrap and the
        // authenticated per-org config are both served by queriers.
        assert!(is_querier_route("/config"));
        assert!(is_querier_route("/api/org1/config"));

        // Test summary route
        assert!(is_querier_route("/api/org1/summary"));
        assert!(!is_querier_route("/summary")); // Should fail as it needs org_id

        assert!(is_querier_route("/api/org1/overview"));
        assert!(!is_querier_route("/overview"));
        assert!(is_querier_route("/api/org1/overview?top=5"));
        assert!(is_querier_route("/api/org1/overview/"));
        assert!(!is_querier_route("/api/default/overview_x/_json"));
        assert!(!is_querier_route("/api/default/overview_events/_search"));
        assert!(!is_querier_route("/api/default/overview/extra"));

        // Test streams route
        assert!(is_querier_route("/api/org1/streams"));
        assert!(is_querier_route("/api/org1/streams/mystream"));

        // Test RUM lookup route
        assert!(is_querier_route("/api/org1/rum/lookup"));
        assert!(!is_querier_route("/api/org1/rum/analytics/funnels"));

        // Test prometheus routes
        assert!(is_querier_route("/api/org1/prometheus/api/v1/query"));
        assert!(is_querier_route("/api/org1/prometheus/api/v1/query_range"));

        assert!(is_querier_route(
            "/api/org1/traces/service_graph/topology/current"
        ));
        assert!(!is_querier_route(
            "/api/org1/traces/service_graph/edge_history"
        ));
        // Test service_streams routes
        assert!(is_querier_route("/api/org1/service_streams/_analytics"));
        assert!(is_querier_route("/api/org1/service_streams/_correlate"));
        assert!(is_querier_route("/api/org1/service_streams/_grouped"));

        // AI evaluation reads execute searches and must never fall through to
        // the default ingester route.
        assert!(is_querier_route("/api/org1/discovery"));
        assert!(is_querier_route(
            "/api/org1/annotation_queues/queue-1/items/item-1"
        ));
        assert!(is_querier_route(
            "/api/org1/annotation_queues/queue-1/items/item-1/reviews"
        ));
        assert!(is_querier_route("/api/org1/playground/run"));
        // Test trace detail routes
        assert!(is_querier_route(
            "/api/org1/default/traces/trace-id/details"
        ));
        assert!(is_querier_route(
            "/api/org1/default/traces/time_range?trace_id=trace-id"
        ));
        assert!(is_querier_route(
            "/api/org1/default/traces/time_range?session_id=session-id"
        ));
        assert!(is_querier_route(
            "/api/org1/traces/time_range?trace_id=a,b,c"
        ));
        // Built-in catalogue status and refresh read the querier's sync state.
        assert!(is_querier_route(
            "/api/org1/llm/models/built-in?metadata_only=true"
        ));
        assert!(is_querier_route("/api/org1/llm/models/refresh-built-in"));
        assert!(!is_querier_route("/api/org1/llm/models"));
        // the org-level entry must not swallow the OTLP ingest route
        assert!(!is_querier_route("/api/org1/traces"));
        for leaf in ["meta", "tag_values", "series", "merge", "diff"] {
            assert!(is_querier_route(&format!(
                "/api/org1/default/profiles/{leaf}"
            )));
        }
        assert!(!is_querier_route("/api/org1/v1/profiles"));
    }

    #[test]
    fn a_search_a_user_waits_on_goes_to_a_querier() {
        assert!(is_querier_route(
            "/api/org1/advisor/streams/logs/default/analyse"
        ));
        assert!(is_querier_route(
            "/api/v2/org1/alerts/auto_investigate/decisions?limit=10"
        ));
        assert!(is_querier_route("/api/v2/org1/alerts/evaluate"));
        assert!(is_querier_route("/api/v2/org1/alerts/evaluate?folder=ops"));
        assert!(is_querier_route("/api/org1/advisor/summary"));
        assert!(is_querier_route(
            "/api/org1/advisor/findings?stream_name=app"
        ));
        assert!(is_querier_route(
            "/api/org1/advisor/streams?stream_type=logs"
        ));
        assert!(is_querier_route("/api/org1/advisor/rules/preview"));
        assert!(is_querier_route("/api/org1/advisor/rules/r1/effect"));
        assert!(!is_querier_route("/api/org1/advisor/config"));
        assert!(!is_querier_route(
            "/api/org1/billings/data_usage/2026-12-01"
        ));
        assert!(!is_querier_route("/api/v2/org1/alerts"));
    }

    #[test]
    fn test_is_mcp_endpoint() {
        for path in [
            "/api/default/mcp",
            "/api/default/mcp?x=1",
            "/api/default/mcp/",
            "/o2/api/default/mcp",
            "/api/3GjLqZseGw8M8qmh6zEx7dgGUTY/mcp",
        ] {
            assert!(is_mcp_endpoint(path), "{path}");
        }
        // a stream named "mcp", or anything that only resembles the endpoint
        for path in [
            "/api/default/streams/mcp",
            "/api/mcp",
            "/api//mcp",
            "/mcp",
            "/web/mcp",
            "/api/default/mcp/extra",
            "/api/default/mcpx",
            "/api/default/_search",
        ] {
            assert!(!is_mcp_endpoint(path), "{path}");
        }
    }

    #[test]
    fn test_is_querier_route_by_body() {
        assert!(is_querier_route_by_body("/_search"));
        assert!(is_querier_route_by_body("/_search?foo=bar"));
        assert!(is_querier_route_by_body("/_search_multi_stream"));
        assert!(is_querier_route_by_body("/_search_multi_stream?foo=bar"));
        assert!(is_querier_route_by_body("/_search_stream"));
        assert!(is_querier_route_by_body("/_search_stream?foo=bar"));
        assert!(is_querier_route_by_body("/_values_stream"));
        assert!(is_querier_route_by_body("/_values_stream?foo=bar"));
        assert!(is_querier_route_by_body("/prometheus/api/v1/query_range"));
        assert!(is_querier_route_by_body(
            "/prometheus/api/v1/query_exemplars"
        ));

        assert!(!is_querier_route_by_body("/other_route"));
        assert!(!is_querier_route_by_body("/_search_other"));
        assert!(!is_querier_route_by_body(
            "/api/acme/resources/_search?q=payment"
        ));
        assert!(is_querier_route_by_body("/api/acme/resources_x/_search"));
    }

    #[test]
    fn advisor_stream_routes_keep_every_querier_for_failover() {
        assert!(!is_fixed_querier_route(
            "/api/org1/advisor/streams/logs/default/analyse"
        ));
        assert!(!is_fixed_querier_route("/api/org1/advisor/summary"));
        assert!(is_fixed_querier_route("/api/org1/streams/default/schema"));
    }

    #[test]
    fn test_is_fixed_querier_route() {
        assert!(is_fixed_querier_route("/summary"));
        assert!(is_fixed_querier_route("/api/org1/overview"));
        assert!(is_fixed_querier_route("/schema"));
        assert!(is_fixed_querier_route("/streams"));

        assert!(!is_fixed_querier_route("/other_route"));
        assert!(is_fixed_querier_route("/summary_other"));
    }

    #[test]
    fn test_overview_pin_matches_only_the_org_route() {
        assert!(is_fixed_querier_route("/api/default/overview"));
        assert!(is_fixed_querier_route("/api/default/overview/"));
        assert!(is_fixed_querier_route("/api/default/overview?top=5"));
        assert!(!is_fixed_querier_route(
            "/api/default/overview_events/_search"
        ));
        for path in [
            "/api/default/streams/overview/schema",
            "/api/default/streams/overview_x/_around",
            "/api/default/overview_events/_search",
            "/api/default/overview/extra",
            "/overview",
        ] {
            assert!(!is_org_overview_route(path), "{path}");
        }
    }

    #[test]
    fn test_detection_evidence_is_led_by_a_querier() {
        assert!(is_querier_route(
            "/api/org1/security/detections/3Nb5fZvz/evidence"
        ));
        assert!(is_querier_route(
            "/api/org1/security/detections/3Nb5fZvz/evidence?firing_time=1&start_time=0&end_time=2"
        ));
        for path in [
            "/api/org1/security/detections/3Nb5fZvz",
            "/api/org1/security/detections/3Nb5fZvz/exceptions",
            "/api/org1/security/detections/3Nb5fZvz/evidence/extra",
            "/api/org1/evidence",
            "/api/acme/prompts/p1/labels/evidence",
        ] {
            assert!(!is_querier_route(path), "{path}");
        }
    }

    #[test]
    fn test_intel_list_writes_reach_an_ingester() {
        for path in [
            "/api/org1/security/intel/lists/ioc_streams/indicators",
            "/api/org1/security/intel/lists/ioc_schema/indicators/remove",
            "/api/org1/security/intel/lists/threat_intel_summary/indicators",
        ] {
            assert!(!is_querier_route(path), "{path}");
            assert!(!is_fixed_querier_route(path), "{path}");
            assert!(!is_querier_request("POST", path), "{path}");
        }
    }

    #[test]
    fn test_an_intel_list_page_read_is_led_by_a_querier() {
        for path in [
            "/api/org1/security/intel/lists/ioc_manual/indicators?limit=100",
            "/api/org1/security/intel/lists/ioc_manual/indicators",
        ] {
            assert!(is_querier_request("GET", path), "{path}");
        }
        for path in [
            "/api/org1/security/intel/lists/ioc_manual/indicators/remove",
            "/api/org1/security/intel/lists",
            "/api/org1/security/intel/lists/ioc_manual/indicators/extra",
        ] {
            assert!(!is_querier_request("GET", path), "{path}");
        }
        assert!(is_querier_request("POST", "/api/org1/_search"));
    }

    // The router strips the base before asking, and the base may itself be `/api`.
    #[test]
    fn test_security_reads_find_their_querier_under_any_base_uri() {
        for base in ["", "/api", "/api/", "/o2", "/o2/api"] {
            let prefixed = |path: &str| format!("{}{path}", base.trim_end_matches('/'));
            for path in [
                "/api/acme/security/audit",
                "/api/api/security/audit",
                "/api/acme/security/detections/d1/evidence?firing_time=1",
            ] {
                assert!(
                    is_security_search_request("GET", path, base),
                    "{base} {path}"
                );
                let full = prefixed(path);
                assert!(
                    is_security_search_request("GET", &full, base),
                    "{base} {full}"
                );
            }
            let entities = prefixed("/api/acme/security/entities");
            assert!(
                is_security_search_request("POST", &entities, base),
                "{base}"
            );
            for (method, path) in [
                ("POST", "/api/acme/security/sources/app/attach"),
                ("POST", "/api/acme/security/intel/lists/ioc/indicators"),
                ("GET", "/api/acme/security/audit/extra"),
                ("GET", "/api/acme/streams/api/x/security/audit"),
            ] {
                assert!(
                    !is_security_search_request(method, path, base),
                    "{base} {path}"
                );
                let full = prefixed(path);
                assert!(
                    !is_security_search_request(method, &full, base),
                    "{base} {full}"
                );
            }
        }
    }

    // MCP loops these back through the router, so its tools land where the UI's calls do.
    #[test]
    fn test_security_reads_that_search_are_led_by_a_querier() {
        for (method, path) in [
            ("GET", "/api/org1/security/audit?from=0&size=100"),
            ("HEAD", "/api/org1/security/audit"),
            ("GET", "/api/org1/security/sources"),
            ("POST", "/api/org1/security/intel/sweep"),
            ("POST", "/api/org1/security/intel/sightings"),
            ("POST", "/api/org1/security/entities"),
            ("POST", "/api/org1/security/entities/graph"),
            ("POST", "/api/org1/security/entities/detail"),
            ("POST", "/api/org1/security/ueba"),
            ("POST", "/api/org1/security/events/search"),
            ("POST", "/api/org1/security/detections/preview"),
            ("POST", "/api/org1/security/sources/classify"),
            (
                "GET",
                "/api/org1/security/intel/lists/ioc_manual/indicators",
            ),
            (
                "HEAD",
                "/api/org1/security/intel/lists/ioc_manual/indicators",
            ),
        ] {
            assert!(is_querier_request(method, path), "{method} {path}");
        }
        for (method, path) in [
            ("POST", "/api/org1/security/sources"),
            ("POST", "/api/org1/security/sources/app/attach"),
            ("GET", "/api/org1/security/entities"),
            ("PUT", "/api/org1/security/ueba"),
            ("POST", "/api/org1/security/intel/sweep/extra"),
            (
                "POST",
                "/api/org1/security/intel/lists/ioc_manual/indicators",
            ),
            ("POST", "/api/org1/security/detections/preview/x"),
            ("GET", "/api/org1/audit"),
        ] {
            assert!(!is_querier_request(method, path), "{method} {path}");
        }
    }

    #[test]
    fn test_is_exact_querier_route() {
        for (method, route) in EXACT_QUERIER_REQUESTS {
            for tail in ["", "/", "?a=1", "/?a=1", "?a=x/traces", "?a=x/_json"] {
                let path = format!("/api/org1/{route}{tail}");
                assert!(is_exact_querier_route(&method, &path), "{path}");
            }
            for path in [
                format!("/{route}"),
                format!("/org1/{route}"),
                format!("/api//{route}"),
                format!("//api/org1/{route}"),
                format!("/api/org1//{route}"),
                format!("/api/org1/{}", route.replace('/', "//")),
                format!("/api/org1/x/{route}"),
                format!("/api/org1/{route}/x"),
                format!("/api/org1/{route}_x"),
                format!("/v2/user/{route}"),
            ] {
                assert!(!is_exact_querier_route(&method, &path), "{path}");
            }
        }
        for path in ["", "/", "/api", "/api/org1", "/api/org1/traces"] {
            assert!(!is_exact_querier_route(&Method::GET, path), "{path}");
        }
    }

    #[test]
    fn test_exact_querier_routes_need_their_registered_method() {
        for (registered, route) in EXACT_QUERIER_REQUESTS {
            let path = format!("/api/org1/{route}");
            for method in [
                Method::GET,
                Method::HEAD,
                Method::POST,
                Method::PUT,
                Method::PATCH,
                Method::DELETE,
                Method::OPTIONS,
            ] {
                let expected =
                    method == registered || (method == Method::HEAD && registered == Method::GET);
                assert_eq!(
                    is_exact_querier_route(&method, &path),
                    expected,
                    "{method} {path}"
                );
            }
        }
    }

    #[test]
    fn test_ingestion_never_matches_an_exact_querier_route() {
        for path in [
            "/services/collector",
            "/services/collector/event",
            "/api/org1/_bulk",
            "/api/org1/_hec",
            "/api/org1/s/_multi",
            "/api/org1/s/_json",
            "/api/org1/loki/api/v1/push",
            "/api/org1/v1/logs",
            "/api/org1/v1/metrics",
            "/api/org1/v1/profiles",
            "/api/org1/v1development/profiles",
            "/api/org1/v1/traces",
            "/api/org1/traces",
            "/api/org1/otel/v1/traces",
            "/api/org1/ingest/metrics/_json",
            "/api/org1/prometheus/api/v1/write",
            "/api/org1/v1/opamp",
            "/api/v2/org1/incidents/events",
            "/aws/org1/s/_kinesis_firehose",
            "/gcp/org1/s/_sub",
            "/rum/v1/org1/logs",
            "/rum/v1/org1/replay",
            "/rum/v1/org1/rum",
            "/datadog/org1/api/v2/series",
            "/datadog/org1/api/beta/sketches",
            "/datadog/org1/api/v1/check_run",
            "/datadog/org1/api/v0.2/traces",
            "/datadog/org1/api/v2/logs",
            "/datadog/org1/v1/input",
        ] {
            for (method, route) in EXACT_QUERIER_REQUESTS {
                for query in ["", "?a=x/", "?a=/api/org1/", "?/api/org1/"] {
                    let uri = format!("{path}{query}{}", if query.is_empty() { "" } else { route });
                    assert!(!is_exact_querier_route(&method, &uri), "{method} {uri}");
                    assert!(!is_exact_querier_route(&Method::POST, &uri), "{uri}");
                }
            }
        }
    }

    #[test]
    fn test_is_querier_route_ingester_exclusion() {
        // streams/_json is a querier-prefix route but ends with an ingester suffix
        assert!(!is_querier_route("/api/org1/streams/_json"));
        assert!(!is_querier_route("/api/org1/streams/_bulk"));
        assert!(!is_querier_route("/api/org1/streams/v1/logs"));
        // regular streams route should pass
        assert!(is_querier_route("/api/org1/streams"));
    }

    #[test]
    fn test_is_querier_route_not_enough_segments() {
        // "traces/latest" needs skip_segments=3, but "/traces/latest" only has 2 segments
        assert!(!is_querier_route("/traces/latest"));
        // "summary" needs skip_segments=2, "/summary" only has 1 segment
        assert!(!is_querier_route("/summary"));
    }

    #[test]
    fn test_extract_path_without_query_edge_cases() {
        assert_eq!(extract_path_without_query(""), "");
        assert_eq!(extract_path_without_query("?only_query"), "");
        assert_eq!(extract_path_without_query("/path"), "/path");
    }

    #[test]
    fn public_dashboard_routes_are_keyed_by_the_slug_alone() {
        let slug = "k8Zt2mR7aB3cD4eF5gH6Qx";
        let config = format!("/api/public_dashboards/{slug}");
        let data = format!("/api/public_dashboards/{slug}/data?range=r3600");
        let other_range = format!("/api/public_dashboards/{slug}/data?range=r86400");
        assert_eq!(public_dashboard_slug(&config), Some(slug));
        assert_eq!(public_dashboard_slug(&data), Some(slug));
        assert_eq!(public_dashboard_slug(&other_range), Some(slug));
        assert_eq!(public_dashboard_slug("/api/public_dashboards/x/y"), None);
        assert_eq!(public_dashboard_slug("/api/org1/public_dashboards"), None);
        assert_eq!(public_dashboard_slug("/api/org1/_search"), None);
        assert_eq!(
            public_dashboard_slug("/api/public_dashboards/../data"),
            Some("..")
        );
    }

    #[test]
    fn a_public_dashboard_slug_is_twenty_two_alphanumerics() {
        assert!(is_public_dashboard_slug("k8Zt2mR7aB3cD4eF5gH6Qx"));
        assert!(!is_public_dashboard_slug("k8Zt2mR7aB3cD4eF5gH6Q"));
        assert!(!is_public_dashboard_slug("k8Zt2mR7aB3cD4eF5gH6Qxy"));
        assert!(!is_public_dashboard_slug("k8Zt2mR7aB3cD4eF5gH6Q-"));
        assert!(!is_public_dashboard_slug("../../etc/passwd000000"));
        assert!(!is_public_dashboard_slug(""));
    }

    #[test]
    fn public_dashboard_reads_and_status_calls_go_to_queriers() {
        assert!(is_querier_route(
            "/api/public_dashboards/k8Zt2mR7aB3cD4eF5gH6Qx"
        ));
        assert!(is_querier_route(
            "/api/public_dashboards/k8Zt2mR7aB3cD4eF5gH6Qx/data?range=r3600"
        ));
        assert!(is_querier_route(
            "/api/org1/dashboards/d1/public_links/l1/status"
        ));
        assert!(is_querier_route(
            "/api/org1/public_dashboards/status?ids=a,b"
        ));
        assert!(!is_querier_route("/api/org1/public_dashboards"));
        assert!(!is_querier_route("/api/org1/dashboards/d1/public_links/l1"));
    }

    #[test]
    fn test_is_querier_route_by_body_false_cases() {
        assert!(!is_querier_route_by_body("/"));
        assert!(!is_querier_route_by_body(""));
        assert!(!is_querier_route_by_body("/api/org1/something"));
    }
}
