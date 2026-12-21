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

//! The public serving plane: no auth, the slug is the credential, every gate reads the primary.

use std::{sync::LazyLock, time::Duration};

use axum::{
    Json,
    extract::{Extension, Path, Query, rejection::QueryRejection},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
};
use config::{
    axum::middlewares::RealIp,
    meta::{
        dashboards::Dashboard,
        public_dashboards::{
            KeyedRange, NotReadyResponse, PublicVariable, SanitizedDashboard, TimeRange,
        },
    },
    router::is_public_dashboard_slug,
    utils::time::now_micros,
};
use infra::table::{
    dashboards,
    entity::{public_dashboard_org_settings::Model as OrgSettings, public_dashboards::Model},
    public_dashboards as table,
};
use openobserve_core::{
    authz::unavailable::AUTHZ_HEADER,
    public_dashboards::{
        self as core_pd, ENGINE, access,
        flight::FLIGHTS,
        formula,
        materialize::{self, MIN_RETRY_SECS, ReadRequest, Served},
        store,
    },
};
use sea_orm::ConnectionTrait;
use serde::Deserialize;

use crate::request::public_rate_limit::{Counters, client_ip, too_many_requests};

const READ_WINDOW: Duration = Duration::from_secs(60);

/// Per-IP read counters for both public dashboard routes.
static READS: LazyLock<Counters> = LazyLock::new(Counters::default);
/// Per-link counters of data responses that carry a body.
static SLUG_READS: LazyLock<Counters> = LazyLock::new(Counters::default);

#[derive(Deserialize)]
pub struct DataParams {
    range: Option<String>,
}

enum Servable {
    NotFound,
    Unavailable,
    Expired,
    Error,
    Ok(Box<Model>, i64),
}

/// A servable link and its org's settings rev, or why not: 404 (no existence oracle), 503, 410.
async fn resolve(slug: &str) -> Servable {
    resolve_on(core_pd::gate_db().await, slug).await
}

async fn resolve_on<C: ConnectionTrait>(db: &C, slug: &str) -> Servable {
    if !config::get_config().public_dashboards.enabled || !is_public_dashboard_slug(slug) {
        return Servable::NotFound;
    }
    let pd = match table::get_by_slug(db, slug).await {
        Ok(Some(pd)) => pd,
        Ok(None) => return Servable::NotFound,
        Err(e) => {
            log::error!("public dashboard lookup failed: {e}");
            return Servable::Error;
        }
    };
    let settings = match table::get_settings(db, &pd.org_id).await {
        Ok(settings) => settings,
        Err(e) => {
            log::error!("public dashboard settings lookup failed: {e}");
            return Servable::Error;
        }
    };
    // a contract leaving out dashboards stops the links, as blocking the org does
    let trial = if db::org_status::is_blocked(&pd.org_id) || !serves_links(&pd.org_id) {
        Ok(false)
    } else {
        trial_ok(&pd.org_id).await
    };
    decide(pd, settings.as_ref(), trial, now_micros()).await
}

#[cfg(feature = "enterprise")]
fn serves_links(org_id: &str) -> bool {
    o2_enterprise::enterprise::license::check_org_features(
        org_id,
        &[config::meta::feature::Feature::Dashboards],
    )
}

#[cfg(not(feature = "enterprise"))]
fn serves_links(_org_id: &str) -> bool {
    true
}

/// The verdict for a loaded link; a failed trial check is an error that keeps the link's files.
async fn decide(
    pd: Model,
    settings: Option<&OrgSettings>,
    trial: Result<bool, anyhow::Error>,
    now: i64,
) -> Servable {
    let trial_ok = match trial {
        Ok(ok) => ok,
        Err(e) => {
            log::error!("public dashboard trial check failed: {e}");
            return Servable::Error;
        }
    };
    let (org_enabled, settings_rev) = org_gate(settings);
    let verdict = servable(pd.clone(), settings_rev, org_enabled, !trial_ok, now);
    if !matches!(verdict, Servable::Ok(..)) {
        // This querier owns the slug, so its files go on the first read that finds the link off.
        evict_link(&pd).await;
    }
    verdict
}

/// The org switch and settings revision; a missing row means enabled at revision 0.
fn org_gate(settings: Option<&OrgSettings>) -> (bool, i64) {
    settings.map_or((true, 0), |s| (s.enabled, s.rev))
}

/// Cloud: an org past its trial is served nothing, warm results and 304s included.
#[cfg_attr(not(feature = "cloud"), allow(unused_variables))]
async fn trial_ok(org: &str) -> Result<bool, anyhow::Error> {
    #[cfg(feature = "cloud")]
    return openobserve_core::organization::is_org_in_free_trial_period(org).await;
    #[cfg(not(feature = "cloud"))]
    Ok(true)
}

async fn evict_link(pd: &Model) {
    for range in core_pd::time_ranges(pd).ranges {
        store::evict_if_indexed(&store::key(&pd.org_id, &pd.id, &range.key())).await;
    }
}

/// Whether a loaded link may be served; it is read fresh per request, so changes apply at once.
fn servable(
    pd: Model,
    settings_rev: i64,
    org_enabled: bool,
    org_blocked: bool,
    now: i64,
) -> Servable {
    // visibility: 0 draft, 1 public.
    if !org_enabled || pd.deleted_at.is_some() || pd.visibility != 1 {
        return Servable::NotFound;
    }
    if org_blocked {
        return Servable::Unavailable;
    }
    if pd.expires_at.is_some_and(|exp| exp <= now) {
        return Servable::Expired;
    }
    if !pd.enabled {
        return Servable::Unavailable;
    }
    Servable::Ok(Box::new(pd), settings_rev)
}

/// GET /api/public_dashboards/{slug} — the sanitized config the viewer renders.
pub async fn config(ip: Option<Extension<RealIp>>, Path(slug): Path<String>) -> Response {
    if rate_limited(ip.map(|e| e.0)) {
        return with_headers(too_many_requests(READ_WINDOW));
    }
    with_headers(serve_config(&slug).await)
}

/// GET /api/public_dashboards/{slug}/data?range= — one range's result, built on first read.
pub async fn data(
    ip: Option<Extension<RealIp>>,
    Path(slug): Path<String>,
    query: Result<Query<DataParams>, QueryRejection>,
    headers: HeaderMap,
) -> Response {
    let if_none_match = headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok());
    if rate_limited(ip.map(|e| e.0)) || shed_early(&slug, if_none_match) {
        return with_headers(too_many_requests(READ_WINDOW));
    }
    let Ok(Query(params)) = query else {
        return with_headers(invalid_range());
    };
    with_headers(serve_data(&slug, params.range.as_deref(), if_none_match).await)
}

async fn serve_config(slug: &str) -> Response {
    let (pd, settings_rev) = match resolve(slug).await {
        Servable::Ok(pd, settings_rev) => (pd, settings_rev),
        Servable::Unavailable => return unavailable(),
        Servable::Expired => return expired(),
        Servable::NotFound => return StatusCode::NOT_FOUND.into_response(),
        Servable::Error => return server_error(),
    };
    let dash = match dashboards::get_by_id_primary(&pd.org_id, &pd.dashboard_id).await {
        Ok(Some((_folder, dash))) => dash,
        Ok(None) => return StatusCode::NOT_FOUND.into_response(),
        Err(e) => {
            log::error!("public dashboard load failed: {e}");
            return server_error();
        }
    };
    let (title, layout) = project_layout(&dash);
    let frozen = pd
        .frozen_variables
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or_default();
    let policy = openobserve_core::public_dashboards::time_ranges(&pd);
    let min_refresh = i64::from(config::get_config().public_dashboards.min_refresh_secs);
    let selected = i64::from(pd.refresh_secs);
    Json(SanitizedDashboard {
        title,
        layout,
        ranges: policy
            .ranges
            .iter()
            .map(|range| KeyedRange {
                key: range.key(),
                range: *range,
                refresh_secs: range.effective_refresh_secs(selected, min_refresh),
            })
            .collect(),
        default_key: policy.default.key(),
        timestamp_column: config::TIMESTAMP_COL_NAME.to_string(),
        refresh_secs: policy.default.effective_refresh_secs(selected, min_refresh),
        variables: public_variables(&dash, pd.frozen_variables.as_deref()),
        dashboard_updated_at: dash.updated_at,
        link_rev: pd.rev,
        settings_rev,
        intents: core_pd::intent::intents(&dash, &frozen),
    })
    .into_response()
}

/// The materializer entry point (design 4.2); ETag and 304 are decided on the masked result.
async fn serve_data(slug: &str, range_key: Option<&str>, if_none_match: Option<&str>) -> Response {
    serve_data_on(core_pd::gate_db().await, slug, range_key, if_none_match).await
}

async fn serve_data_on<C: ConnectionTrait>(
    db: &C,
    slug: &str,
    range_key: Option<&str>,
    if_none_match: Option<&str>,
) -> Response {
    let (pd, settings_rev) = match resolve_on(db, slug).await {
        Servable::Ok(pd, settings_rev) => (pd, settings_rev),
        Servable::Unavailable => return unavailable(),
        Servable::Expired => return expired(),
        Servable::NotFound => return StatusCode::NOT_FOUND.into_response(),
        Servable::Error => return server_error(),
    };
    if let Some(refused) = search_refused(&pd.org_id) {
        return refused;
    }
    let range_key = range_key.map_or_else(|| default_range_key(&pd), str::to_string);
    let Some(range) = offered_range(&pd, &range_key) else {
        // A removed range's file goes on a later ask; a made-up key costs only a read lock.
        materialize::evict_removed_range(&pd, &range_key).await;
        return StatusCode::NOT_FOUND.into_response();
    };
    let dash = match dashboards::get_by_id_primary(&pd.org_id, &pd.dashboard_id).await {
        Ok(Some((_folder, dash))) => dash,
        Ok(None) => return StatusCode::NOT_FOUND.into_response(),
        Err(e) => {
            log::error!("public dashboard load failed: {e}");
            return server_error();
        }
    };
    let now = now_micros();
    access::record(&pd.id, now);
    let served = materialize::read(
        &ENGINE,
        &FLIGHTS,
        ReadRequest {
            link: &pd,
            settings_rev,
            dashboard: &dash,
            range,
            now,
            if_none_match,
        },
    )
    .await;
    respond(&pd, served, now)
}

/// Turns a read into its response; a body counts against the slug's budget, a 304 never does.
fn respond(pd: &Model, served: Served, now: i64) -> Response {
    if let Served::NotModified { rev, retry_hint } = &served {
        materialize::count_read(&pd.org_id, "not_modified");
        let mut resp = StatusCode::NOT_MODIFIED.into_response();
        set_header(&mut resp, header::ETAG, &format!("\"{rev}\""));
        if let Some(secs) = retry_hint {
            set_header(&mut resp, header::RETRY_AFTER, &secs.to_string());
        }
        return resp;
    }
    if let Served::Data { outcome, .. } = &served {
        materialize::count_read(&pd.org_id, outcome);
    }
    if !matches!(served, Served::Gone) && slug_limited(&pd.slug) {
        return too_many_requests(READ_WINDOW);
    }
    match served {
        Served::Data {
            response,
            retry_hint,
            ..
        } => {
            let etag = format!("\"{}\"", response.rev);
            let mut resp = Json(response).into_response();
            set_header(&mut resp, header::ETAG, &etag);
            if let Some(secs) = retry_hint {
                set_header(&mut resp, header::RETRY_AFTER, &secs.to_string());
            }
            resp
        }
        Served::Building(body) => {
            let secs = match &body {
                NotReadyResponse::Building { estimated_secs, .. } => *estimated_secs,
                NotReadyResponse::Cooldown { .. } => 0,
            };
            not_ready(StatusCode::ACCEPTED, body, secs.max(MIN_RETRY_SECS))
        }
        Served::Cooldown(body) => {
            let secs = match &body {
                NotReadyResponse::Cooldown { next_retry_at, .. } => {
                    u64::try_from(next_retry_at - now).map_or(0, |us| us.div_ceil(1_000_000))
                }
                NotReadyResponse::Building { .. } => 0,
            };
            not_ready(StatusCode::SERVICE_UNAVAILABLE, body, secs.max(1))
        }
        Served::Unavailable { retry_after, authz } => {
            let mut resp = unavailable();
            set_header(&mut resp, header::RETRY_AFTER, &retry_after.to_string());
            if authz {
                let name = header::HeaderName::from_static(AUTHZ_HEADER);
                set_header(&mut resp, name, "unavailable");
            }
            resp
        }
        Served::Gone | Served::NotModified { .. } => unavailable(),
    }
}

fn not_ready(status: StatusCode, body: NotReadyResponse, retry_after: u64) -> Response {
    let mut resp = (status, Json(body)).into_response();
    set_header(&mut resp, header::RETRY_AFTER, &retry_after.to_string());
    resp
}

fn set_header(resp: &mut Response, name: header::HeaderName, value: &str) {
    if let Ok(value) = HeaderValue::from_str(value) {
        resp.headers_mut().insert(name, value);
    }
}

/// Counts one response with a body against the link's per-minute budget; 0 rpm disables it.
fn slug_limited(slug: &str) -> bool {
    let rpm = config::get_config().public_dashboards.slug_rpm;
    rpm != 0 && SLUG_READS.over_budget(slug, READ_WINDOW, rpm)
}

/// Refuses an unconditional request over budget at once; a conditional one may still earn a 304.
fn shed_early(slug: &str, if_none_match: Option<&str>) -> bool {
    if_none_match.is_none() && slug_exhausted(slug)
}

/// Whether the link already spent its budget; counts nothing.
fn slug_exhausted(slug: &str) -> bool {
    let rpm = config::get_config().public_dashboards.slug_rpm;
    rpm != 0 && SLUG_READS.exhausted(slug, READ_WINDOW, rpm)
}

/// The range a request without `range` gets: the link's default, as the page opens on.
fn default_range_key(pd: &Model) -> String {
    openobserve_core::public_dashboards::time_ranges(pd)
        .default
        .key()
}

fn offered_range(pd: &Model, range_key: &str) -> Option<TimeRange> {
    core_pd::time_ranges(pd)
        .ranges
        .into_iter()
        .find(|range| range.key() == range_key)
}

/// Visible variables with their frozen values; one missing from the capture shows as null.
fn public_variables(dash: &Dashboard, frozen: Option<&str>) -> Vec<PublicVariable> {
    let frozen = frozen
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or_default();
    PublicVariable::list(dash, &frozen)
}

/// True if this IP is over its per-minute budget; 0 rpm disables the limiter.
fn rate_limited(ip: Option<RealIp>) -> bool {
    let rpm = config::get_config().public_dashboards.rpm;
    rpm != 0 && READS.over_budget(&client_ip(ip), READ_WINDOW, rpm)
}

/// The privacy headers on every public response, the router's own included; the slug is a secret.
pub fn with_headers(mut resp: Response) -> Response {
    let headers = resp.headers_mut();
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        "x-robots-tag",
        HeaderValue::from_static("noindex, nofollow"),
    );
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    // A CDN or proxy copy would outlive a revoke, pause or expiry and serve stale data.
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    resp
}

fn expired() -> Response {
    (StatusCode::GONE, "expired").into_response()
}

// The extractor's own text names serde internals, e.g. a repeated `range`.
fn invalid_range() -> Response {
    (StatusCode::BAD_REQUEST, "invalid range").into_response()
}

// A failed read is temporary, so the viewer retries instead of treating the link as gone.
fn server_error() -> Response {
    (StatusCode::INTERNAL_SERVER_ERROR, "Something went wrong.").into_response()
}

/// A closed licence search gate serves the viewer nothing, warm results included; meta passes.
fn search_refused(org: &str) -> Option<Response> {
    // The gate's own message names the licence id, which an anonymous viewer must not see.
    search_service::gate::check_org_search_allowed(org)
        .err()
        .map(|_| too_many_requests(READ_WINDOW))
}

fn unavailable() -> Response {
    (
        StatusCode::SERVICE_UNAVAILABLE,
        "This dashboard is currently unavailable.",
    )
        .into_response()
}

/// A viewer-safe v8 layout, with query text and stream names stripped.
fn project_layout(dash: &Dashboard) -> (String, serde_json::Value) {
    let Some(v8) = dash.v8.as_ref() else {
        return (String::new(), serde_json::Value::Null);
    };
    let mut layout = serde_json::to_value(&v8.tabs).unwrap_or(serde_json::Value::Null);
    name_formula_legends(&mut layout);
    strip_secrets(&mut layout);
    (v8.title.clone(), layout)
}

/// Gives formula panels a legend fallback, which the viewer would otherwise take from the formula.
fn name_formula_legends(layout: &mut serde_json::Value) {
    let panels = layout
        .as_array_mut()
        .into_iter()
        .flatten()
        .filter_map(|tab| tab.get_mut("panels")?.as_array_mut())
        .flatten();
    for panel in panels {
        let Some(queries) = panel.get_mut("queries").and_then(|q| q.as_array_mut()) else {
            continue;
        };
        let configs: Vec<serde_json::Value> = queries
            .iter()
            .map(|q| q.get("config").cloned().unwrap_or_default())
            .collect();
        for (query, name) in queries
            .iter_mut()
            .zip(formula::viewer_legend_fallbacks(&configs))
        {
            if let (Some(name), Some(cfg)) = (
                name,
                query.get_mut("config").and_then(|c| c.as_object_mut()),
            ) {
                cfg.insert("promql_legend_fallback".into(), name.into());
            }
        }
    }
}

/// Drops every key that can carry query text, filter literals or stream internals.
fn strip_secrets(v: &mut serde_json::Value) {
    match v {
        serde_json::Value::Object(map) => {
            for key in [
                "query",
                "vrlFunctionQuery",
                "vrl_function_query",
                "sql",
                "stream",
                "rawQuery",
                "raw_query",
                "filter",
                "havingConditions",
                "having_conditions",
                "promqlLabels",
                "promql_labels",
                "promqlOperations",
                "promql_operations",
                "customChartContent",
                "custom_chart_content",
                "drilldown",
                "joins",
                "formula",
            ] {
                map.remove(key);
            }
            for val in map.values_mut() {
                strip_secrets(val);
            }
        }
        serde_json::Value::Array(arr) => {
            for val in arr.iter_mut() {
                strip_secrets(val);
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strip_secrets_removes_query_sql_stream_at_every_level() {
        let mut v = serde_json::json!({
            "title": "keep me",
            "query": "select * from top",
            "sql": "select 1",
            "stream": "top_stream",
            "vrlFunctionQuery": "vrl_a",
            "vrl_function_query": "vrl_b",
            "tabs": [{
                "panels": [{
                    "id": "p1",
                    "query": "select * from leak",
                    "queries": [{
                        "stream": "secret_stream",
                        "fields": {
                            "stream": "nested_stream",
                            "x": [{ "alias": "x_axis", "rawQuery": "SELECT secret_col FROM s" }],
                            "filter": { "conditions": [{ "column": "cust_id", "value": "acme-secret-123" }] }
                        }
                    }]
                }]
            }]
        });
        strip_secrets(&mut v);
        let s = serde_json::to_string(&v).unwrap();
        // Every query/sql/stream/filter value must be gone, at all nesting levels.
        assert!(!s.contains("select") && !s.contains("SELECT"), "{s}");
        assert!(!s.contains("secret_col"), "{s}");
        assert!(!s.contains("top_stream"), "{s}");
        assert!(!s.contains("secret_stream"), "{s}");
        assert!(!s.contains("nested_stream"), "{s}");
        assert!(
            !s.contains("cust_id") && !s.contains("acme-secret-123"),
            "{s}"
        );
        assert!(!s.contains("vrl_a") && !s.contains("vrl_b"), "{s}");
        let mut chart = serde_json::json!({ "panels": [{ "customChartContent": "alert(1)" }] });
        strip_secrets(&mut chart);
        assert!(!chart.to_string().contains("alert(1)"));
        // Non-secret render structure is preserved.
        assert!(s.contains("keep me"), "{s}");
        assert!(s.contains("\"id\":\"p1\""), "{s}");
        assert!(s.contains("x_axis"), "{s}");
    }

    #[test]
    fn strip_secrets_removes_promql_formulas_at_every_level() {
        let formula = "A / sum(private_revenue{customer=\"internal\"})";
        let mut v = serde_json::json!({
            "formula": formula,
            "tabs": [{
                "panels": [{
                    "id": "p1",
                    "queries": [
                        { "config": { "promql_legend": "rev", "formula": formula } },
                        { "config": { "nested": { "formula": formula } } }
                    ]
                }]
            }]
        });
        strip_secrets(&mut v);
        let s = serde_json::to_string(&v).unwrap();
        assert!(!s.contains("formula"), "{s}");
        assert!(
            !s.contains("private_revenue") && !s.contains("internal"),
            "{s}"
        );
        assert!(s.contains("\"promql_legend\":\"rev\""), "{s}");
    }

    #[test]
    fn a_formula_panel_keeps_legend_names_without_its_formula() {
        let query = |config: serde_json::Value| {
            serde_json::json!({
                "query": "up", "customQuery": true,
                "fields": { "stream": "m", "stream_type": "metrics", "x": [], "y": [],
                            "filter": { "filterType": "group", "logicalOperator": "AND", "conditions": [] } },
                "config": config
            })
        };
        let panel = |id: &str, queries: Vec<serde_json::Value>| {
            serde_json::json!({
                "id": id, "type": "line", "title": id, "description": "",
                "config": { "show_legends": true, "legends_position": null },
                "queryType": "promql", "queries": queries
            })
        };
        let formula = "A / sum(private_revenue{customer=\"internal\"})";
        let dash = Dashboard {
            version: 8,
            v8: Some(
                serde_json::from_value(serde_json::json!({ "title": "t", "tabs": [{
                    "tabId": "t1", "name": "", "panels": [
                        panel("f", vec![
                            query(serde_json::json!({ "promql_legend": "" })),
                            query(serde_json::json!({ "promql_legend": "{pod}" })),
                            query(serde_json::json!({ "promql_legend": "", "formula": formula })),
                        ]),
                        panel("plain", vec![query(serde_json::json!({ "promql_legend": "" }))]),
                    ]
                }]}))
                .unwrap(),
            ),
            ..Default::default()
        };
        let (_, layout) = project_layout(&dash);
        let configs = |panel: usize| -> Vec<serde_json::Value> {
            layout[0]["panels"][panel]["queries"]
                .as_array()
                .unwrap()
                .iter()
                .map(|q| q["config"]["promql_legend_fallback"].clone())
                .collect()
        };
        assert_eq!(
            configs(0),
            [
                serde_json::json!("A"),
                serde_json::Value::Null,
                serde_json::json!("F1")
            ]
        );
        assert_eq!(
            configs(1),
            [serde_json::Value::Null],
            "no formula, no change"
        );
        let s = layout.to_string();
        assert!(
            !s.contains("formula") && !s.contains("private_revenue"),
            "{s}"
        );
    }

    #[test]
    fn strip_secrets_removes_drilldowns_and_joins() {
        let mut v = serde_json::json!({
            "config": {
                "show_legends": true,
                "drilldown": [{
                    "type": "logs",
                    "data": { "logsQuery": "SELECT * FROM hidden WHERE tenant='acme'", "dashboard": "d-42" }
                }]
            },
            "queries": [{ "joins": [{ "stream": "orders", "on": "customer_id" }] }]
        });
        strip_secrets(&mut v);
        let s = serde_json::to_string(&v).unwrap();
        assert!(
            !s.contains("drilldown") && !s.contains("acme") && !s.contains("d-42"),
            "{s}"
        );
        assert!(!s.contains("joins") && !s.contains("customer_id"), "{s}");
        assert!(s.contains("show_legends"), "{s}");
    }

    #[test]
    fn public_variables_list_each_scope_instance_with_its_value() {
        let dash = Dashboard {
            v8: Some(
                serde_json::from_value(serde_json::json!({
                    "variables": { "list": [
                        { "type": "custom", "name": "env", "label": "Env" },
                        { "type": "custom", "name": "svc", "scope": "tabs", "tabs": ["t1", "t2"] },
                        { "type": "custom", "name": "pod", "scope": "panels", "panels": ["p1"] },
                        { "type": "custom", "name": "hidden", "hideOnDashboard": true }
                    ] }
                }))
                .unwrap(),
            ),
            ..Default::default()
        };
        let frozen = r#"{"env":"prod","svc.t.t1":"api","pod.p.p1":["a","b"]}"#;
        let got: Vec<_> = public_variables(&dash, Some(frozen))
            .into_iter()
            .map(|v| (v.label, v.value, v.tab_id, v.panel_id))
            .collect();
        let s = |x: &str| Some(x.to_string());
        assert_eq!(
            got,
            vec![
                ("Env".to_string(), serde_json::json!("prod"), None, None),
                ("svc".to_string(), serde_json::json!("api"), s("t1"), None),
                ("svc".to_string(), serde_json::Value::Null, s("t2"), None),
                (
                    "pod".to_string(),
                    serde_json::json!(["a", "b"]),
                    None,
                    s("p1")
                ),
            ]
        );
    }

    #[test]
    fn strip_secrets_is_a_noop_on_scalars() {
        let mut v = serde_json::json!("plain");
        strip_secrets(&mut v);
        assert_eq!(v, serde_json::json!("plain"));
    }

    fn link() -> Model {
        Model {
            id: "l1".into(),
            org_id: "o".into(),
            folder_id: "f".into(),
            dashboard_id: "d".into(),
            slug: "s".into(),
            name: "n".into(),
            visibility: 1,
            time_ranges: None,
            default_range_key: None,
            frozen_variables: None,
            refresh_secs: 300,
            dashboard_version: 1,
            published_by: "p".into(),
            enabled: true,
            expires_at: None,
            created_by: "p".into(),
            updated_by: None,
            created_at: 0,
            updated_at: 0,
            rev: 7,
            deleted_at: None,
            last_accessed_at: None,
            access_count: 0,
        }
    }

    #[test]
    fn only_a_live_public_link_is_served() {
        let now = 1_000_000;
        let live = link;
        let check = |pd, org_enabled, blocked| servable(pd, 3, org_enabled, blocked, now);
        assert!(matches!(check(live(), true, false), Servable::Ok(_, 3)));
        let draft = Model {
            visibility: 0,
            ..live()
        };
        assert!(matches!(check(draft, true, false), Servable::NotFound));
        let revoked = Model {
            deleted_at: Some(1),
            ..live()
        };
        assert!(matches!(check(revoked, true, false), Servable::NotFound));
        // The org switch wins over every other state, so a switched-off org leaks nothing.
        assert!(matches!(check(live(), false, true), Servable::NotFound));
        let paused = Model {
            enabled: false,
            ..live()
        };
        assert!(matches!(check(paused, true, false), Servable::Unavailable));
        assert!(matches!(check(live(), true, true), Servable::Unavailable));
        let expired = Model {
            expires_at: Some(now),
            ..live()
        };
        assert!(matches!(check(expired, true, false), Servable::Expired));
        let not_yet = Model {
            expires_at: Some(now + 1),
            ..live()
        };
        assert!(matches!(check(not_yet, true, false), Servable::Ok(_, _)));
    }

    #[test]
    fn only_an_offered_range_is_served() {
        let pd = Model {
            time_ranges: Some(
                r#"[{"type":"relative","secs":3600},{"type":"absolute","start":10,"end":20}]"#
                    .into(),
            ),
            ..link()
        };
        assert!(offered_range(&pd, "r3600").is_some());
        assert!(offered_range(&pd, "a10-20").is_some());
        assert!(offered_range(&pd, "r86400").is_none());
        assert!(offered_range(&pd, "a10-21").is_none());
        assert!(offered_range(&link(), "r3600").is_none());
    }

    #[test]
    fn a_request_without_a_range_gets_the_default() {
        let ranges = r#"[{"type":"relative","secs":3600},{"type":"relative","secs":86400}]"#;
        let with_default = Model {
            time_ranges: Some(ranges.into()),
            default_range_key: Some("r86400".into()),
            ..link()
        };
        assert_eq!(default_range_key(&with_default), "r86400");
        let without_default = Model {
            time_ranges: Some(ranges.into()),
            default_range_key: None,
            ..link()
        };
        assert_eq!(default_range_key(&without_default), "r3600");
    }

    #[test]
    fn every_public_response_carries_the_privacy_headers() {
        for resp in [
            StatusCode::OK.into_response(),
            StatusCode::NOT_FOUND.into_response(),
            expired(),
            invalid_range(),
            unavailable(),
            too_many_requests(READ_WINDOW),
            server_error(),
        ] {
            let resp = with_headers(resp);
            let h = resp.headers();
            assert_eq!(h[header::X_CONTENT_TYPE_OPTIONS], "nosniff");
            assert_eq!(h["x-robots-tag"], "noindex, nofollow");
            assert_eq!(h[header::REFERRER_POLICY], "no-referrer");
            assert_eq!(h[header::CACHE_CONTROL], "no-store", "{}", resp.status());
        }
    }

    #[tokio::test]
    async fn a_query_the_extractor_refuses_is_a_plain_invalid_range() {
        let uri: axum::http::Uri = "/data?range=r3600&range=r60".parse().unwrap();
        let resp = data(
            None,
            Path("Qz8Zt2mR7aB3cD4eF5gH6Q".into()),
            Query::try_from_uri(&uri),
            HeaderMap::new(),
        )
        .await;
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
        assert_eq!(resp.headers()[header::CACHE_CONTROL], "no-store");
        let body = axum::body::to_bytes(resp.into_body(), 1024).await.unwrap();
        assert_eq!(&body[..], b"invalid range");
    }

    #[test]
    fn gate12_a_missing_settings_row_means_enabled_and_a_disabled_row_stops_serving() {
        assert_eq!(org_gate(None), (true, 0));
        let row = |enabled| OrgSettings {
            org_id: "o".into(),
            rev: 9,
            enabled,
            max_links: None,
            max_links_set_by: None,
            updated_at: 1,
            updated_by: "a".into(),
        };
        assert_eq!(org_gate(Some(&row(true))), (true, 9));
        let (enabled, rev) = org_gate(Some(&row(false)));
        assert!(matches!(
            servable(link(), rev, enabled, false, 1),
            Servable::NotFound
        ));
    }

    fn data_response(rev: &str) -> Served {
        Served::Data {
            response: Box::new(config::meta::public_dashboards::DataResponse {
                rev: rev.into(),
                built_at: 1,
                window: config::meta::public_dashboards::Window { start: 0, end: 1 },
                refresh_secs: 300,
                fresh_until: Some(2),
                stale: true,
                stale_reason: None,
                refreshing: true,
                next_retry_at: None,
                last_error_at: None,
                dashboard_updated_at: 1,
                link_rev: 1,
                settings_rev: 0,
                variables: vec![],
                panels: Default::default(),
            }),
            retry_hint: Some(4),
            outcome: "stale",
        }
    }

    #[test]
    fn gate12_the_slug_limit_counts_bodies_and_never_a_304() {
        let pd = Model {
            slug: config::ider::ksuid(),
            ..link()
        };
        let rpm = config::get_config().public_dashboards.slug_rpm as usize;
        for _ in 0..rpm + 50 {
            let not_modified = Served::NotModified {
                rev: "r1".into(),
                retry_hint: Some(4),
            };
            let resp = respond(&pd, not_modified, 0);
            assert_eq!(resp.status(), StatusCode::NOT_MODIFIED);
            assert_eq!(resp.headers()[header::ETAG], "\"r1\"");
            assert_eq!(resp.headers()[header::RETRY_AFTER], "4");
        }
        assert!(!slug_exhausted(&pd.slug), "a 304 never counts");
        for _ in 0..rpm {
            let resp = respond(&pd, data_response("r2"), 0);
            assert_eq!(resp.status(), StatusCode::OK);
            assert_eq!(resp.headers()[header::ETAG], "\"r2\"");
            assert_eq!(resp.headers()[header::RETRY_AFTER], "4");
        }
        // The data handler now answers 429 before resolve() or any flight work.
        assert!(slug_exhausted(&pd.slug));
        let resp = respond(&pd, data_response("r2"), 0);
        assert_eq!(resp.status(), StatusCode::TOO_MANY_REQUESTS);
    }

    #[test]
    fn not_ready_responses_carry_retry_after() {
        let pd = Model {
            slug: config::ider::ksuid(),
            ..link()
        };
        let building = Served::Building(NotReadyResponse::Building {
            started_at: 1,
            estimated_secs: 1,
            progress: 0.5,
        });
        let resp = respond(&pd, building, 0);
        assert_eq!(resp.status(), StatusCode::ACCEPTED);
        assert_eq!(resp.headers()[header::RETRY_AFTER], "3");
        let cooldown = Served::Cooldown(NotReadyResponse::Cooldown {
            last_error_at: Some(1),
            next_retry_at: 90_500_000,
        });
        let resp = respond(&pd, cooldown, 0);
        assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(resp.headers()[header::RETRY_AFTER], "91");
        let resp = respond(
            &pd,
            Served::Unavailable {
                retry_after: 6,
                authz: false,
            },
            0,
        );
        assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(resp.headers()[header::RETRY_AFTER], "6");
        assert!(resp.headers().get(AUTHZ_HEADER).is_none());
    }

    #[test]
    fn only_an_authz_outage_at_the_deadline_check_is_labelled() {
        let pd = Model {
            slug: config::ider::ksuid(),
            ..link()
        };
        let served = |authz| Served::Unavailable {
            retry_after: 60,
            authz,
        };
        let resp = respond(&pd, served(true), 0);
        assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(resp.headers()[header::RETRY_AFTER], "60");
        assert_eq!(resp.headers()[AUTHZ_HEADER], "unavailable");
        let resp = respond(&pd, served(false), 0);
        assert_eq!(resp.headers()[header::RETRY_AFTER], "60");
        assert!(resp.headers().get(AUTHZ_HEADER).is_none());
    }

    async fn sqlite() -> sea_orm::DatabaseConnection {
        let mut opts = sea_orm::ConnectOptions::new("sqlite::memory:".to_string());
        opts.max_connections(1);
        let db = sea_orm::Database::connect(opts).await.unwrap();
        table::create_tables_for_tests(&db).await.unwrap();
        db
    }

    /// A stale replica still shows the link live; the primary-read gates never serve data or a 304.
    #[tokio::test]
    async fn gate08_a_stale_replica_never_decides_a_gate() {
        let slug = "k8Zt2mR7aB3cD4eF5gH6Qx";
        let live = Model {
            slug: slug.into(),
            time_ranges: Some(r#"[{"type":"relative","secs":3600}]"#.into()),
            default_range_key: Some("r3600".into()),
            ..link()
        };
        let replica = sqlite().await;
        table::insert_capped(&replica, &live, 50, 10, false)
            .await
            .unwrap();
        assert!(matches!(resolve_on(&replica, slug).await, Servable::Ok(..)));

        let paused = Model {
            enabled: false,
            ..live.clone()
        };
        let revoked = Model {
            deleted_at: Some(1),
            ..live.clone()
        };
        for (row, org_on, expected) in [
            (paused, true, StatusCode::SERVICE_UNAVAILABLE),
            (revoked, true, StatusCode::NOT_FOUND),
            (live.clone(), false, StatusCode::NOT_FOUND),
        ] {
            let primary = sqlite().await;
            table::insert_capped(&primary, &row, 50, 10, false)
                .await
                .unwrap();
            if !org_on {
                table::set_settings_enabled(&primary, "o", false, "admin", 1)
                    .await
                    .unwrap();
            }
            let resp = serve_data_on(&primary, slug, Some("r3600"), Some("\"r1\"")).await;
            assert_eq!(resp.status(), expected);
            assert!(resp.headers().get(header::ETAG).is_none());
        }
    }

    /// A failed trial check answers an error and keeps the files; an expired trial evicts them.
    #[tokio::test]
    async fn a_failed_trial_check_keeps_the_cached_file_and_an_expired_trial_evicts_it() {
        let live = Model {
            id: config::ider::ksuid(),
            slug: "Tr8Zt2mR7aB3cD4eF5gH6Q".into(),
            time_ranges: Some(r#"[{"type":"relative","secs":3600}]"#.into()),
            default_range_key: Some("r3600".into()),
            ..link()
        };
        let key = store::key(&live.org_id, &live.id, "r3600");
        infra::cache::file_data::disk::public_dashboards_replace(
            &key,
            store::next_incarnation(),
            bytes::Bytes::from_static(b"a cached result"),
        )
        .await
        .unwrap();
        let cached = || async { infra::cache::file_data::disk::get(&key, None).await };
        let failed = decide(live.clone(), None, Err(anyhow::anyhow!("db down")), 1).await;
        assert!(matches!(failed, Servable::Error));
        assert!(cached().await.is_some());
        assert!(matches!(
            decide(live.clone(), None, Ok(true), 1).await,
            Servable::Ok(..)
        ));
        assert!(matches!(
            decide(live, None, Ok(false), 1).await,
            Servable::Unavailable
        ));
        assert!(cached().await.is_none());
    }

    /// Every gate of this plane reads through `gate_db`, never the read-only pool.
    #[test]
    fn gate08_the_public_plane_reads_no_replica() {
        let src = include_str!("public.rs");
        let (production, _) = src.split_once("#[cfg(test)]").unwrap();
        assert!(!production.contains("get_orm_client_ro"));
        assert!(!production.contains("dashboards::get_by_id("));
        assert!(production.contains("resolve_on(core_pd::gate_db().await, slug)"));
        assert!(production.contains("serve_data_on(core_pd::gate_db().await"));
    }

    #[test]
    fn gate12_over_budget_a_current_etag_still_gets_304_and_a_stale_one_gets_429() {
        let pd = Model {
            slug: config::ider::ksuid(),
            ..link()
        };
        let rpm = config::get_config().public_dashboards.slug_rpm as usize;
        for _ in 0..rpm {
            assert_eq!(
                respond(&pd, data_response("r2"), 0).status(),
                StatusCode::OK
            );
        }
        // Unconditional requests are refused before any read.
        assert!(shed_early(&pd.slug, None));
        // A conditional request runs the read; its outcome decides.
        assert!(!shed_early(&pd.slug, Some("\"r2\"")));
        let current = Served::NotModified {
            rev: "r2".into(),
            retry_hint: None,
        };
        assert_eq!(respond(&pd, current, 0).status(), StatusCode::NOT_MODIFIED);
        // The rev moved on: the answer has a body, so the spent budget refuses it.
        let stale = respond(&pd, data_response("r3"), 0);
        assert_eq!(stale.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(stale.headers()[header::RETRY_AFTER], "60");
    }

    #[tokio::test]
    async fn a_read_of_a_removed_range_answers_404_and_evicts_its_file() {
        // the closed-gate test below shares the search gate, and the range check runs after it
        #[cfg(feature = "enterprise")]
        let _held = o2_enterprise::enterprise::license::TEST_STATICS_LOCK
            .lock()
            .await;
        let slug = "Rm8Zt2mR7aB3cD4eF5gH6Q";
        let live = Model {
            id: config::ider::ksuid(),
            slug: slug.into(),
            time_ranges: Some(r#"[{"type":"relative","secs":3600}]"#.into()),
            default_range_key: Some("r3600".into()),
            ..link()
        };
        let primary = sqlite().await;
        table::insert_capped(&primary, &live, 50, 10, false)
            .await
            .unwrap();
        // The file of a range the link offered before an edit removed it.
        let key = store::key(&live.org_id, &live.id, "r86400");
        infra::cache::file_data::disk::public_dashboards_replace(
            &key,
            store::next_incarnation(),
            bytes::Bytes::from_static(b"from before the edit"),
        )
        .await
        .unwrap();
        let resp = serve_data_on(&primary, slug, Some("r86400"), None).await;
        assert_eq!(resp.status(), StatusCode::NOT_FOUND);
        assert!(
            infra::cache::file_data::disk::get(&key, None)
                .await
                .is_none()
        );
        assert!(store::read_header(&key).await.is_none());
        let resp = serve_data_on(&primary, slug, Some("../r60"), None).await;
        assert_eq!(resp.status(), StatusCode::NOT_FOUND);
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn a_closed_search_gate_refuses_the_public_data_read_with_429() {
        use o2_enterprise::enterprise::license::close_search_gate_for_tests;

        let slug = "Lc8Zt2mR7aB3cD4eF5gH6Q";
        let live = Model {
            id: config::ider::ksuid(),
            slug: slug.into(),
            time_ranges: Some(r#"[{"type":"relative","secs":3600}]"#.into()),
            default_range_key: Some("r3600".into()),
            ..link()
        };
        let primary = sqlite().await;
        table::insert_capped(&primary, &live, 50, 10, false)
            .await
            .unwrap();
        let _gate = close_search_gate_for_tests().await;
        for etag in [None, Some("\"r1\"")] {
            let resp = serve_data_on(&primary, slug, Some("r3600"), etag).await;
            assert_eq!(resp.status(), StatusCode::TOO_MANY_REQUESTS);
            assert_eq!(resp.headers()[header::RETRY_AFTER], "60");
            let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
                .await
                .unwrap();
            let body = String::from_utf8_lossy(&body);
            assert!(!body.contains("License ID"), "{body}");
        }
        assert!(search_refused(config::META_ORG_ID).is_none());
    }
}
