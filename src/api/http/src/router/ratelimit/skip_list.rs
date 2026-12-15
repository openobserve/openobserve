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

const SYNTHETICS_AGENT: &str = "synthetics agent protocol, polled on the agent schedule";
const ES_HANDSHAKE: &str = "Elasticsearch wire-compatibility handshake of log shippers";
const THIRD_PARTY: &str = "third-party callback that cannot back off";
const INGESTION: &str = "data ingestion from agents and log shippers";
const QUOTA_PAGE: &str = "an admin must always reach the page that fixes a bad limit";
const STATUS_PAGE: &str = "anonymous public status page with its own per-IP limit";
const SLACK_OAUTH: &str =
    "Slack OAuth round trip of the destination editor; a 429 loses the one-time code";
const SLACK_ONE_TIME: &str =
    "Slack app setup or account linking; the UI drops the one-time code or ticket on a 429";
const AUTORESOLVE_WRITE_BACK: &str =
    "o2-ai writes run results back through it and does not retry a 429";

/// Routes under `/api` that are never rate limited. Every route outside `/api` is skipped too.
pub const SKIP_ROUTES: &[SkipRoute] = &[
    SkipRoute::new(
        &["GET"],
        "/api/{org_id}/config",
        "o2-ai checks every user's token with it and caches a 429 as an invalid token",
    ),
    SkipRoute::new(
        &["POST"],
        "/api/v2/{org_id}/autoresolve/runs/{run_id}/plan",
        AUTORESOLVE_WRITE_BACK,
    ),
    SkipRoute::new(
        &["POST"],
        "/api/v2/{org_id}/autoresolve/runs/{run_id}/outcome",
        AUTORESOLVE_WRITE_BACK,
    ),
    SkipRoute::new(
        &["POST"],
        "/api/v2/{org_id}/autoresolve/runs/{run_id}/consume",
        AUTORESOLVE_WRITE_BACK,
    ),
    SkipRoute::new(
        &["POST"],
        "/api/v2/{org_id}/autoresolve/runs/{run_id}/steps/{step_id}/result",
        AUTORESOLVE_WRITE_BACK,
    ),
    SkipRoute::new(
        &["POST"],
        "/api/v2/{org_id}/ai/memory/agent_edits",
        "o2-ai drops an assistant memory write on a 429",
    ),
    SkipRoute::new(&["GET"], "/api/{org_id}/ratelimit/api_modules", QUOTA_PAGE),
    SkipRoute::new(&["GET"], "/api/{org_id}/ratelimit/module_list", QUOTA_PAGE),
    SkipRoute::new(&["GET"], "/api/{org_id}/ratelimit/role_list", QUOTA_PAGE),
    SkipRoute::new(&["GET"], "/api/{org_id}/ratelimit/roles", QUOTA_PAGE),
    SkipRoute::new(&["PUT"], "/api/{org_id}/ratelimit/update", QUOTA_PAGE),
    SkipRoute::new(
        &["POST"],
        "/api/{org_id}/alerts/destinations/slack/oauth/start",
        SLACK_OAUTH,
    ),
    SkipRoute::new(
        &["POST"],
        "/api/{org_id}/alerts/destinations/slack/oauth/exchange",
        SLACK_OAUTH,
    ),
    SkipRoute::new(
        &["POST"],
        "/api/{org_id}/slack/install/exchange",
        SLACK_ONE_TIME,
    ),
    SkipRoute::new(
        &["POST"],
        "/api/{org_id}/slack/connection/confirm",
        SLACK_ONE_TIME,
    ),
    SkipRoute::new(
        &["POST"],
        "/api/{org_id}/slack/installations/{installation_id}/connection",
        SLACK_ONE_TIME,
    ),
    SkipRoute::new(
        &["POST"],
        "/api/{org_id}/slack/link-requests/confirm",
        SLACK_ONE_TIME,
    ),
    SkipRoute::new(&["POST"], "/api/slack/events", THIRD_PARTY),
    SkipRoute::new(&["POST"], "/api/slack/commands", THIRD_PARTY),
    SkipRoute::new(&["POST"], "/api/slack/interactions", THIRD_PARTY),
    SkipRoute::new(
        &["POST"],
        "/api/v2/{org_id}/incidents/events",
        "incident event ingest authenticated by an integration token",
    ),
    SkipRoute::new(
        &["POST"],
        "/api/v2/{org_id}/incidents/events/{token}",
        "incident event ingest authenticated by an integration token",
    ),
    SkipRoute::new(
        &["GET", "POST"],
        "/api/v2/{org_id}/oncall/ack",
        "OnCall acknowledge link opened from a notification",
    ),
    SkipRoute::new(
        &["POST"],
        "/api/v2/{org_id}/oncall/ack/voice/{token}",
        THIRD_PARTY,
    ),
    SkipRoute::new(
        &["POST"],
        "/api/v2/{org_id}/workflows/hooks/{trigger_id}",
        THIRD_PARTY,
    ),
    SkipRoute::new(
        &["GET"],
        "/api/v2/{org_id}/workflows/hooks/{trigger_id}/runs/{run_id}",
        THIRD_PARTY,
    ),
    SkipRoute::new(
        &["GET"],
        "/api/v2/{org_id}/alerts/charts/render",
        "signed chart image fetched by mail and chat clients",
    ),
    SkipRoute::new(
        &["POST"],
        "/api/{org_id}/billings/new_user_attribution",
        "browser marketing beacon",
    ),
    SkipRoute::new(
        &["POST"],
        "/api/{org_id}/synthetics/agent/register",
        SYNTHETICS_AGENT,
    ),
    SkipRoute::new(
        &["POST"],
        "/api/{org_id}/synthetics/agent/heartbeat",
        SYNTHETICS_AGENT,
    ),
    SkipRoute::new(
        &["POST"],
        "/api/{org_id}/synthetics/jobs/lease",
        SYNTHETICS_AGENT,
    ),
    SkipRoute::new(
        &["POST"],
        "/api/{org_id}/synthetics/jobs/ack",
        SYNTHETICS_AGENT,
    ),
    SkipRoute::new(
        &["POST"],
        "/api/{org_id}/synthetics/jobs/resolve",
        SYNTHETICS_AGENT,
    ),
    SkipRoute::new(
        &["POST"],
        "/api/{org_id}/synthetics/jobs/artifact-urls",
        SYNTHETICS_AGENT,
    ),
    SkipRoute::new(
        &["POST"],
        "/api/{org_id}/synthetics/jobs/upload",
        SYNTHETICS_AGENT,
    ),
    SkipRoute::new(&["GET", "HEAD"], "/api/{org_id}/", ES_HANDSHAKE),
    SkipRoute::new(&["GET"], "/api/{org_id}/_license", ES_HANDSHAKE),
    SkipRoute::new(&["GET"], "/api/{org_id}/_xpack", ES_HANDSHAKE),
    SkipRoute::new(
        &["GET", "HEAD"],
        "/api/{org_id}/_ilm/policy/{name}",
        ES_HANDSHAKE,
    ),
    SkipRoute::new(
        &["GET", "HEAD", "POST"],
        "/api/{org_id}/_index_template/{name}",
        ES_HANDSHAKE,
    ),
    SkipRoute::new(
        &["GET", "HEAD", "POST"],
        "/api/{org_id}/_data_stream/{name}",
        ES_HANDSHAKE,
    ),
    SkipRoute::new(
        &["GET", "HEAD", "POST"],
        "/api/{org_id}/_ingest/pipeline/{name}",
        ES_HANDSHAKE,
    ),
    SkipRoute::new(
        &["GET", "POST"],
        "/api/{org_id}/v1/opamp",
        "OpAMP agent protocol",
    ),
    SkipRoute::new(&["POST"], "/api/{org_id}/{stream_name}/_json", INGESTION),
    SkipRoute::new(&["POST"], "/api/{org_id}/{stream_name}/_multi", INGESTION),
    SkipRoute::new(&["POST"], "/api/{org_id}/_bulk", INGESTION),
    SkipRoute::new(&["POST"], "/api/{org_id}/_hec", INGESTION),
    SkipRoute::new(&["POST"], "/api/{org_id}/loki/api/v1/push", INGESTION),
    SkipRoute::new(&["POST"], "/api/{org_id}/v1/logs", INGESTION),
    SkipRoute::new(&["POST"], "/api/{org_id}/v1/metrics", INGESTION),
    SkipRoute::new(&["POST"], "/api/{org_id}/ingest/metrics/_json", INGESTION),
    SkipRoute::new(
        &["POST"],
        "/api/{org_id}/prometheus/api/v1/write",
        INGESTION,
    ),
    SkipRoute::new(&["POST"], "/api/{org_id}/v1/traces", INGESTION),
    SkipRoute::new(&["POST"], "/api/{org_id}/traces", INGESTION),
    SkipRoute::new(&["POST"], "/api/{org_id}/otel/v1/traces", INGESTION),
    SkipRoute::new(&["POST"], "/api/{org_id}/v1/profiles", INGESTION),
    SkipRoute::new(&["POST"], "/api/{org_id}/v1development/profiles", INGESTION),
    SkipRoute::new(&["GET"], "/api/status_pages_public/{slug}", STATUS_PAGE),
    SkipRoute::new(
        &["POST"],
        "/api/status_pages_public/{slug}/auth",
        STATUS_PAGE,
    ),
    SkipRoute::new(
        &["GET"],
        "/api/status_pages_public/{slug}/badge.svg",
        STATUS_PAGE,
    ),
    SkipRoute::new(
        &["GET"],
        "/api/status_pages_public/{slug}/feed.xml",
        STATUS_PAGE,
    ),
    SkipRoute::new(
        &["GET"],
        "/api/public_dashboards/{slug}",
        "anonymous public dashboard with no org to key a limit on",
    ),
    SkipRoute::new(
        &["GET"],
        "/api/public_dashboards/{slug}/data",
        "anonymous public dashboard with no org to key a limit on",
    ),
    SkipRoute::new(
        &["GET"],
        "/api/public/ai_chats/{token}",
        "anonymous shared-chat page with no org to key a limit on",
    ),
];

/// A route the rate limiter never counts; empty `methods` means every method.
pub struct SkipRoute {
    pub methods: &'static [&'static str],
    pub path: &'static str,
    pub reason: &'static str,
}

impl SkipRoute {
    const fn new(
        methods: &'static [&'static str],
        path: &'static str,
        reason: &'static str,
    ) -> Self {
        Self {
            methods,
            path,
            reason,
        }
    }

    /// `{name}` matches one segment and a trailing `{*name}` one or more, as in axum.
    pub fn matches(&self, method: &str, path: &str) -> bool {
        (self.methods.is_empty() || self.methods.contains(&method))
            && template_matches(self.path, path)
    }
}

/// Whether the rate limiter must let `path` through uncounted. The layer sits inside the
/// `base_uri` nest, so axum has already removed the base URI from `path`.
pub fn is_skipped(method: &Method, path: &str) -> bool {
    // Outside `/api` the first segment is not an org, so every tenant would share one counter.
    !path.starts_with("/api/")
        || SKIP_ROUTES
            .iter()
            .any(|route| route.matches(method.as_str(), path))
}

fn template_matches(template: &str, path: &str) -> bool {
    let mut segments = path.split('/');
    for expected in template.split('/') {
        if expected.starts_with("{*") {
            return segments.next().is_some_and(|segment| !segment.is_empty());
        }
        let Some(segment) = segments.next() else {
            return false;
        };
        let fits = if expected.starts_with('{') {
            !segment.is_empty()
        } else {
            expected == segment
        };
        if !fits {
            return false;
        }
    }
    segments.next().is_none()
}

#[cfg(test)]
mod tests {
    use axum::{
        Router,
        body::Body,
        extract::Request,
        http::StatusCode,
        middleware::{self, Next},
        response::IntoResponse,
        routing::get,
    };
    use tower::ServiceExt;

    use super::*;

    #[test]
    fn routes_outside_api_are_skipped() {
        for path in [
            "/config/token",
            "/config/dex_login",
            "/proxy/org1/https://example.com",
            "/rum/v1/org1/logs",
            "/datadog/org1/api/v2/series",
            "/webhook/stripe",
            "/.well-known/oauth-authorization-server",
            "/api",
        ] {
            assert!(is_skipped(&Method::POST, path), "{path}");
        }
    }

    /// Mounted beside the `/api` nest; routers dispatch `/aws`, `/gcp`, `/rum`, `/datadog` inside
    /// the layer.
    #[test]
    fn ingestion_outside_api_is_never_limited() {
        for path in [
            "/aws/org1/stream1/_kinesis_firehose",
            "/gcp/org1/stream1/_sub",
            "/rum/v1/org1/logs",
            "/rum/v1/org1/replay",
            "/rum/v1/org1/rum",
            "/datadog/org1/api/v2/series",
            "/datadog/org1/api/beta/sketches",
            "/datadog/org1/api/v1/check_run",
            "/datadog/org1/api/v0.2/traces",
            "/datadog/org1/api/v2/logs",
            "/datadog/org1/v1/input",
            "/services/collector",
            "/services/collector/event",
        ] {
            assert!(is_skipped(&Method::POST, path), "{path}");
        }
    }

    #[test]
    fn listed_routes_are_skipped_on_their_methods_only() {
        for (method, path) in [
            (Method::GET, "/api/org1/config"),
            (Method::POST, "/api/v2/org1/autoresolve/runs/r1/plan"),
            (Method::POST, "/api/v2/org1/autoresolve/runs/r1/outcome"),
            (Method::POST, "/api/v2/org1/autoresolve/runs/r1/consume"),
            (
                Method::POST,
                "/api/v2/org1/autoresolve/runs/r1/steps/s1/result",
            ),
            (Method::POST, "/api/v2/org1/ai/memory/agent_edits"),
            (Method::GET, "/api/org1/ratelimit/api_modules"),
            (Method::GET, "/api/org1/ratelimit/module_list"),
            (Method::GET, "/api/org1/ratelimit/role_list"),
            (Method::GET, "/api/_meta/ratelimit/roles"),
            (Method::PUT, "/api/org1/ratelimit/update"),
            (
                Method::POST,
                "/api/org1/alerts/destinations/slack/oauth/start",
            ),
            (
                Method::POST,
                "/api/org1/alerts/destinations/slack/oauth/exchange",
            ),
            (Method::POST, "/api/org1/slack/install/exchange"),
            (Method::POST, "/api/org1/slack/connection/confirm"),
            (Method::POST, "/api/org1/slack/installations/i1/connection"),
            (Method::POST, "/api/org1/slack/link-requests/confirm"),
            (Method::POST, "/api/slack/events"),
            (Method::GET, "/api/v2/org1/oncall/ack"),
            (Method::HEAD, "/api/org1/"),
            (Method::POST, "/api/org1/_data_stream/logs"),
            (Method::POST, "/api/org1/v1/opamp"),
            (Method::POST, "/api/org1/v1development/profiles"),
            (Method::POST, "/api/org1/default/_json"),
            (Method::POST, "/api/org1/_bulk"),
            (Method::POST, "/api/org1/loki/api/v1/push"),
            (Method::POST, "/api/org1/v1/traces"),
            (Method::POST, "/api/org1/otel/v1/traces"),
            (Method::POST, "/api/org1/prometheus/api/v1/write"),
            (Method::GET, "/api/public_dashboards/abc/data"),
            (Method::GET, "/api/status_pages_public/s1"),
            (Method::POST, "/api/status_pages_public/s1/auth"),
            (Method::GET, "/api/status_pages_public/s1/badge.svg"),
            (Method::GET, "/api/status_pages_public/s1/feed.xml"),
            (Method::GET, "/api/public/ai_chats/t1"),
        ] {
            assert!(is_skipped(&method, path), "{method} {path}");
        }
    }

    #[test]
    fn matching_is_by_segment_not_by_substring() {
        for (method, path) in [
            (Method::PUT, "/api/org1/config"),
            (Method::GET, "/api/org1/config/extra"),
            (Method::GET, "/api/org1/settings/config"),
            (Method::GET, "/api/org1/autoresolve/runs"),
            (Method::GET, "/api/v2/org1/autoresolve"),
            (Method::GET, "/api/v2/org1/autoresolve/"),
            (Method::POST, "/api/v2/org1/autoresolve/runs"),
            (Method::GET, "/api/v2/org1/autoresolve/runs"),
            (Method::GET, "/api/v2/org1/autoresolve/runs/r1"),
            (Method::POST, "/api/v2/org1/autoresolve/runs/r1/approve"),
            (Method::POST, "/api/v2/org1/autoresolve/runs/r1/replan"),
            (Method::POST, "/api/v2/org1/autoresolve/runs/r1/decline"),
            (Method::POST, "/api/v2/org1/autoresolve/saved/a1/run"),
            (Method::DELETE, "/api/v2/org1/autoresolve/saved/a1"),
            (Method::GET, "/api/v2/org1/autoresolve/runs/r1/plan"),
            (Method::GET, "/api/org1/ratelimit"),
            (Method::GET, "/api/v2/ratelimit/alerts"),
            (Method::POST, "/api/v2/ratelimit/alerts"),
            (Method::DELETE, "/api/org1/ratelimit/update"),
            (Method::GET, "/api/status_pages_public/advisor/config"),
            (Method::GET, "/api/status_pages_public/s1/feed.xml/extra"),
            (Method::DELETE, "/api/status_pages_public/s1"),
            (Method::GET, "/api/org1/dashboards/ratelimit/x"),
            (Method::GET, "/api/v2/org1/ai/memory/agent_edits"),
            (Method::POST, "/api/org1/slack/events"),
            (Method::POST, "/api/org1/slack/install/start"),
            (
                Method::DELETE,
                "/api/org1/slack/installations/i1/connection",
            ),
            (
                Method::POST,
                "/api/org1/slack/installations/i1/connection/start",
            ),
            (Method::POST, "/api/org1/slack/link-requests/r1/start"),
            (Method::POST, "/api/org1/slack/link-requests/r1/resend"),
            (
                Method::GET,
                "/api/org1/alerts/destinations/slack/oauth/start",
            ),
            (Method::GET, "/api/org1"),
            (Method::DELETE, "/api/org1/"),
            (Method::GET, "/api//config"),
            (Method::GET, "/api/org1/dashboards"),
            (Method::GET, "/api/org1/default/traces/latest"),
            (
                Method::GET,
                "/api/org1/traces/service_graph/topology/current",
            ),
            (Method::POST, "/api/org1/service_identity/aliases/_bulk"),
            (Method::GET, "/api/org1/default/_json"),
            (Method::POST, "/api/org1/ratelimit_json"),
            (Method::GET, "/api/org1/prometheus/api/v1/write"),
            (Method::GET, "/api/org1/prometheus/api/v1/query"),
            (Method::POST, "/api/org1/prometheus/api/v1/query"),
            (Method::GET, "/api/org1/prometheus/api/v1/query_range"),
        ] {
            assert!(!is_skipped(&method, path), "{method} {path}");
        }
    }

    /// With `ZO_BASE_URI=/api` the layer must still see `/api/{org_id}/...`, never `/{org_id}/...`.
    #[tokio::test]
    async fn the_base_uri_nest_strips_its_prefix_before_the_layer() {
        let skipped = |req: Request, next: Next| async move {
            if is_skipped(req.method(), req.uri().path()) {
                StatusCode::NO_CONTENT.into_response()
            } else {
                next.run(req).await
            }
        };
        let routes = Router::new()
            .route("/api/{org_id}/config", get(|| async {}))
            .route("/api/{org_id}/dashboards", get(|| async {}))
            .layer(middleware::from_fn(skipped));
        let app = Router::new().nest("/api", routes);
        for (uri, status) in [
            ("/api/api/org1/config", StatusCode::NO_CONTENT),
            ("/api/api/org1/dashboards", StatusCode::OK),
        ] {
            let request = Request::get(uri).body(Body::empty()).unwrap();
            let response = app.clone().oneshot(request).await.unwrap();
            assert_eq!(response.status(), status, "{uri}");
        }
    }

    #[test]
    fn templates_match_whole_segments() {
        assert!(template_matches("/api/{org}/x", "/api/o/x"));
        assert!(!template_matches("/api/{org}/x", "/api//x"));
        assert!(!template_matches("/api/{org}/x", "/api/o/x/y"));
        assert!(!template_matches("/api/{org}/x/y", "/api/o/x"));
        assert!(template_matches("/api/{org}/x/{*rest}", "/api/o/x/a/b"));
        assert!(!template_matches("/api/{org}/x/{*rest}", "/api/o/x"));
        assert!(template_matches("/api/{org}/", "/api/o/"));
        assert!(!template_matches("/api/{org}/", "/api/o"));
    }
}
