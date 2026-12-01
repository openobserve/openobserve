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

use std::sync::Arc;

use axum::{
    body::Body,
    extract::{Path, Query},
    http::{StatusCode, header},
    response::{IntoResponse, Response},
};
use axum_extra::extract::{
    CookieJar,
    cookie::{Cookie, SameSite},
};
use config::{
    Config, META_ORG_ID, QUICK_MODEL_FIELDS, SQL_FULL_TEXT_SEARCH_FIELDS,
    SQL_SECONDARY_INDEX_SEARCH_FIELDS, TIMESTAMP_COL_NAME,
    cluster::LOCAL_NODE,
    get_config, get_instance_id,
    meta::{
        cluster::{NodeStatus, Role, RoleGroup},
        feature::{Feature, FeatureState},
        function::ZoFunction,
        search::{HashFileRequest, HashFileResponse},
        slack::DisabledReason,
        stream::DataRetentionDefaults,
    },
    stats::{CacheStats, CacheStatsAsync},
    utils::{base64, json},
};
use db::{self, alerts::realtime_triggers::REALTIME_ALERT_TRIGGERS, user::is_root_user};
use enrichment_data::enrichment_table::geoip::wait_for_initialization;
use hashbrown::HashMap;
use infra::{
    cache, cluster, file_list,
    schema::{
        STREAM_RECORD_ID_GENERATOR, STREAM_SCHEMAS, STREAM_SCHEMAS_LATEST, STREAM_STATS_EXISTS,
    },
};
use openobserve_api_common::extractors::Headers;
use openobserve_core::{
    auth::{AuthExtractor, UserEmail},
    cache::STREAM_EXECUTABLE_PIPELINES,
};
use search::{
    datafusion::{storage::file_statistics_cache, udf::DEFAULT_FUNCTIONS},
    tantivy::cache as tantivy_result_cache,
};
use serde::Serialize;
use time;
use utoipa::ToSchema;
#[cfg(feature = "enterprise")]
use {
    audit::audit,
    axum::{Extension, http::HeaderMap},
    common::utils::jwt::verify_decode_token,
    config::{axum::middlewares::RealIp, ider, utils::time::now_micros},
    o2_dex::{
        config::{get_config as get_dex_config, refresh_config as refresh_dex_config},
        service::auth::{exchange_code, get_dex_jwks, get_dex_login, refresh_token},
    },
    o2_enterprise::enterprise::common::{
        auditor::{AuditMessage, Protocol, ResponseMeta},
        config::{get_config as get_o2_config, refresh_config as refresh_o2_config},
        settings::{get_logo, get_logo_dark, get_logo_text},
    },
    o2_enterprise::enterprise::license::{
        Denial, block_feature_for_report_failure, check_org_features, last_reported_timestamp,
        org_denial, runtime_definition,
    },
    o2_openfga::config::{
        get_config as get_openfga_config, refresh_config as refresh_openfga_config,
    },
    openobserve_api_common::auth::{
        jwt::process_token,
        validator::{ID_TOKEN_HEADER, PKCE_STATE_ORG, get_user_email_from_auth_str},
    },
};

use crate::common::meta::{
    http::HttpResponse as MetaHttpResponse,
    user::{AuthTokens, AuthTokensExt},
};

/// Macro to conditionally select a value based on the "enterprise" feature flag.
///
/// # Usage
/// ```ignore
/// let value = enterprise_value!(default_expr, enterprise_expr);
/// ```
///
/// If the "enterprise" feature is enabled, returns `enterprise_expr`.
/// Otherwise, returns `default_expr`.
macro_rules! enterprise_value {
    ($default:expr, $enterprise:expr) => {{
        #[cfg(feature = "enterprise")]
        {
            $enterprise
        }
        #[cfg(not(feature = "enterprise"))]
        {
            $default
        }
    }};

    ($default:expr, $enterprise:expr, $block_feat:expr) => {{
        #[cfg(feature = "enterprise")]
        {
            if $block_feat { $default } else { $enterprise }
        }
        #[cfg(not(feature = "enterprise"))]
        {
            $default
        }
    }};
}

#[cfg(feature = "enterprise")]
const LOGIN_STATE_COOKIE: &str = "o2_login_state";
#[cfg(feature = "enterprise")]
const LOGIN_STATE_MAX_AGE_SECS: i64 = 600;
/// How long a refreshed login's old session stays valid, so a sign-out racing the new cookie finds
/// it.
#[cfg(feature = "enterprise")]
const ROTATED_SESSION_GRACE_MICROS: i64 = 60 * 1_000_000;

/// This node's lock per login; an entry lives only while someone holds or waits on it.
#[cfg(feature = "enterprise")]
static LOGIN_LOCKS: std::sync::LazyLock<
    std::sync::Mutex<HashMap<String, std::sync::Weak<tokio::sync::Mutex<()>>>>,
> = std::sync::LazyLock::new(Default::default);

#[cfg(feature = "enterprise")]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum LoginStateFailure {
    Invalid { clear_cookie: bool },
    StoreFailure,
}

#[derive(Serialize, serde::Deserialize, ToSchema)]
pub struct HealthzResponse {
    status: String,
}

/// A login's node-local lock; dropping the last holder removes its entry from `LOGIN_LOCKS`.
#[cfg(feature = "enterprise")]
struct LoginMutex {
    login: String,
    mutex: Arc<tokio::sync::Mutex<()>>,
}

#[cfg(feature = "enterprise")]
impl LoginMutex {
    fn of(login: &str) -> Self {
        let mut locks = LOGIN_LOCKS
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let mutex = match locks.get(login).and_then(std::sync::Weak::upgrade) {
            Some(mutex) => mutex,
            None => {
                let mutex = Arc::new(tokio::sync::Mutex::new(()));
                locks.insert(login.to_string(), Arc::downgrade(&mutex));
                mutex
            }
        };
        Self {
            login: login.to_string(),
            mutex,
        }
    }
}

#[cfg(feature = "enterprise")]
impl Drop for LoginMutex {
    fn drop(&mut self) {
        let mut locks = LOGIN_LOCKS
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        // Clones are only made under the map lock, so a count of one here means no other holder.
        if Arc::strong_count(&self.mutex) == 1 {
            locks.remove(&self.login);
        }
    }
}

#[cfg(feature = "enterprise")]
pub fn reload_enterprise_config() -> Result<(), anyhow::Error> {
    refresh_o2_config()
        .and_then(|_| refresh_dex_config())
        .and_then(|_| refresh_openfga_config())
}

/// Authenticated full UI configuration (`GET /api/{org_id}/config`).
#[derive(Serialize, utoipa::ToSchema)]
struct ConfigResponse<'a> {
    version: String,
    commit_hash: String,
    build_date: String,
    build_type: String,
    default_fts_keys: Vec<String>,
    default_secondary_index_fields: Vec<String>,
    default_quick_mode_fields: Vec<String>,
    telemetry_enabled: bool,
    default_functions: Vec<ZoFunction<'a>>,
    sql_reserved_keywords: Vec<String>,
    sql_base64_enabled: bool,
    timestamp_column: String,
    data_retention_days: i64,
    data_retention_defaults: DataRetentionDefaults,
    resolved_data_retention: DataRetentionDefaults,
    extended_data_retention_days: i64,
    restricted_routes_on_empty_data: bool,
    sample_data_onboarding_enabled: bool,
    sso_enabled: bool,
    native_login_enabled: bool,
    service_account_enabled: bool,
    rbac_enabled: bool,
    super_cluster_enabled: bool,
    query_on_stream_selection: bool,
    show_stream_stats_doc_num: bool,
    custom_logo_text: String,
    custom_slack_url: String,
    custom_docs_url: String,
    rum: Rum,
    custom_logo_img: Option<String>,
    custom_logo_dark_img: Option<String>,
    custom_hide_menus: String,
    custom_hide_self_logo: bool,
    meta_org: String,
    quick_mode_enabled: bool,
    user_defined_schemas_enabled: bool,
    user_defined_schema_max_fields: usize,
    all_fields_name: String,
    usage_enabled: bool,
    usage_publish_interval: i64,
    ingestion_url: String,
    web_url: String,
    #[cfg(feature = "enterprise")]
    streaming_aggregation_enabled: bool,
    min_auto_refresh_interval: u32,
    query_default_limit: i64,
    max_dashboard_series: usize,
    max_dashboard_state_timeline_series: usize,
    max_dashboard_hostmap_cells: usize,
    streaming_enabled: bool,
    histogram_enabled: bool,
    timechart_enabled: bool,
    editor_suggest_mode: String,
    max_query_range: i64,
    cluster_name: String,
    /// Hours back the ingester accepts a record's timestamp.
    ingest_allowed_upto: i64,
    /// Hours ahead the ingester accepts a record's timestamp.
    ingest_allowed_in_future: i64,
    ai_enabled: bool,
    /// AI conversations are stored server-side (`/ai/chats`); IndexedDB is then only a cache.
    ai_chat_persistence_enabled: bool,
    /// Persisted AI chats may be shared through public links.
    public_ai_chat_enabled: bool,
    /// Longest expiry, in days, a public AI chat link may have.
    public_ai_chat_max_expiry_days: u64,
    /// AI chat shares accept `hide_attachments` (CT-B2); clients send it only when this is true.
    ai_share_redact_attachments: bool,
    /// The caller is root or an admin of the URL org (may list and revoke every AI chat share).
    is_org_admin: bool,
    /// Days a soft-deleted org stays recoverable; `0` (every OSS build) means none.
    org_deletion_grace_period_days: i64,
    dashboard_placeholder: String,
    dashboard_show_symbol_enabled: bool,
    dashboard_show_field_as_json_enabled: bool,
    ingest_flatten_level: u32,
    #[cfg(feature = "enterprise")]
    #[serde(flatten)]
    license: LicenseConfig,
    log_page_default_field_list: String,
    query_values_default_num: i64,
    alert_preview_timerange_minutes: i64,
    incidents_enabled: bool,
    incidents_rca_enabled: bool,
    /// Incident analysis can run: incidents, RCA and AI are on and o2-ai has a target.
    rca_enabled: bool,
    downtimes_enabled: bool,
    fleet_enabled: bool,
    alert_calibration_enabled: bool,
    autoresolve_enabled: bool,
    service_streams_enabled: bool,
    model_pricing_enabled: bool,
    online_evals_enabled: bool,
    anomaly_detection_enabled: bool,
    /// O2_AUTOOBSERVE_CONTEXT_ENABLED, only while O2_AUTOOBSERVE_ENABLED is on.
    autoobserve_context_enabled: bool,
    /// O2_AUTOOBSERVE_AI_EVIDENCE_ENABLED; off, the drawers hide the engine step too.
    autoobserve_next_step_enabled: bool,
    composite_alerts_available: bool,
    synthetics_enabled: bool,
    /// Hides the publish button and the Public links view when the feature is off.
    public_dashboards_enabled: bool,
    /// The clamped operator refresh floor; the share form shows each range's floor from it.
    public_dashboard_min_refresh_secs: u32,
    oncall_enabled: bool,
    /// Not `SMTP_CLIENT.is_some()`: same value, and building it here panics on a bad host.
    smtp_enabled: bool,
    /// Per org: an incident-only alert reaches a person, so on-call is on and the org has a team.
    incidents_page_oncall: bool,
    slack_enabled: bool,
    /// The same reason for every org, null when on.
    slack_disabled_reason: Option<DisabledReason>,
    /// Enterprise-only private locations; the UI gates their views on this flag.
    synthetics_private_locations_enabled: bool,
    /// Server-side step cap (`ZO_SYNTHETICS_BROWSER_MAX_STEPS`); the UI budget must follow it.
    synthetics_browser_max_steps: usize,
    /// Chrome Web Store URL of the Recorder extension (`ZO_SYNTHETICS_RECORDER_EXTENSION_URL`).
    synthetics_recorder_extension_url: String,
    /// The only DBM flag (`ZO_DB_MONITORING_ENABLED`): one OSS switch for every signal.
    database_monitoring_enabled: bool,
    /// Off hides recent searches in the UI; the server then records nothing.
    query_history_enabled: bool,
    /// Days unstarred recent searches are kept; 0 or less keeps them until the per-page cap.
    query_history_retention_days: i64,
    /// Days alert level changes are kept; 0 or less keeps them all.
    alert_transitions_retention_days: i64,
    enable_cross_linking: bool,
    show_fts_field_values: bool,
    search_inspector_enabled: bool,
    auto_query_enabled: bool,
    profiling_enabled: bool,
    experimental: bool,
    #[cfg(feature = "enterprise")]
    last_usage_report_ts: i64,
    #[cfg(feature = "enterprise")]
    org_storage_providers: String,
    #[cfg(feature = "enterprise")]
    org_storage_region: String,
    #[cfg(feature = "cloud")]
    billing_group_allowed_orgs: String,
    #[cfg(feature = "enterprise")]
    workflows_enabled: bool,
    workflow_hooks_enabled: bool,
    #[cfg(feature = "enterprise")]
    feature_revision: u32,
    features: HashMap<Feature, FeatureState>,
    /// What locks each locked feature: "license", "usage_limit" or "contract".
    feature_locks: HashMap<Feature, &'static str>,
    feature_names: HashMap<String, String>,
    /// Set while the org is over a contract usage limit, for the banner.
    contract_usage_block: Option<ContractUsageBlock>,
    /// Limits the org is over while its contract's overage buffer bills them, for the banner.
    contract_buffer_overages: Vec<ContractBufferOverage>,
}

/// The meters an org's contract usage limit blocks, until `until` (epoch microseconds).
#[derive(Serialize, utoipa::ToSchema)]
struct ContractUsageBlock {
    meters: Vec<String>,
    until: i64,
}

/// A limit billed at `unit_amount` USD per `divide_by` `unit`s until the buffer ends at `until`.
#[derive(Serialize, utoipa::ToSchema)]
struct ContractBufferOverage {
    meter: String,
    unit: String,
    unit_amount: String,
    divide_by: u64,
    until: i64,
}

#[cfg(feature = "enterprise")]
#[derive(Serialize, utoipa::ToSchema)]
struct LicenseConfig {
    license_expiry: i64,
    license_server_url: String,
    ingestion_quota_used: f64,
    ingestion_history: Vec<o2_enterprise::enterprise::license::UsageResult>,
    #[cfg(not(feature = "cloud"))]
    #[serde(flatten)]
    search: LicenseSearchConfig,
}

/// Cloud never shows the license search banner, so it does not serve these fields.
#[cfg(all(feature = "enterprise", not(feature = "cloud")))]
#[derive(Serialize, utoipa::ToSchema)]
struct LicenseSearchConfig {
    license_search_allowed: bool,
    license_waiver_until: Option<i64>,
}

#[cfg(all(feature = "enterprise", not(feature = "cloud")))]
impl LicenseSearchConfig {
    /// The flag is the gate `check_search_allowed` reads, never a follower's possibly newer status.
    fn new(
        gate_allowed: bool,
        status: &o2_enterprise::enterprise::license::LicenseStatus,
        now: i64,
    ) -> Self {
        Self {
            license_search_allowed: gate_allowed,
            license_waiver_until: status.search_unblock_until(now),
        }
    }
}

/// Unauthenticated `GET /config`: every field is public, so only what the login page consumes, plus
/// `editor_suggest_mode`.
#[derive(Serialize)]
struct ConfigBootstrapResponse {
    /// `enterprise` / `cloud` / `opensource`; the o2 CLI and o2-operator read it here.
    build_type: String,
    /// [`config::build_fingerprint`], not the commit: the UI's stale-build checker compares it.
    commit_hash: String,
    telemetry_enabled: bool,
    sso_enabled: bool,
    native_login_enabled: bool,
    custom_logo_text: String,
    custom_logo_img: Option<String>,
    custom_logo_dark_img: Option<String>,
    custom_hide_self_logo: bool,
    /// The editors need it before the authenticated config lands, or `off` arrives too late.
    editor_suggest_mode: String,
}

#[derive(Serialize, serde::Deserialize, utoipa::ToSchema)]
#[schema(as = RumConfig)]
struct Rum {
    pub enabled: bool,
    pub client_token: String,
    pub application_id: String,
    pub site: String,
    pub service: String,
    pub env: String,
    pub version: String,
    pub organization_identifier: String,
    pub api_version: String,
    pub insecure_http: bool,
}

impl Rum {
    /// Create a new [`Rum`] instance from [`Config`]
    pub fn from_cfg(cfg: Arc<Config>) -> Self {
        Self {
            enabled: cfg.rum.enabled,
            client_token: cfg.rum.client_token.to_string(),
            application_id: cfg.rum.application_id.to_string(),
            site: cfg.rum.site.to_string(),
            service: cfg.rum.service.to_string(),
            env: cfg.rum.env.to_string(),
            version: config::VERSION.to_string(),
            organization_identifier: cfg.rum.organization_identifier.to_string(),
            api_version: cfg.rum.api_version.to_string(),
            insecure_http: cfg.rum.insecure_http,
        }
    }
}

/// Healthz
#[utoipa::path(
    get,
    path = "/healthz",
    tag = "Meta",
    operation_id = "HealthCheck",
    summary = "System health check",
    description = "Performs a basic health check to verify that the OpenObserve service is running and responding to \
                   requests. Returns a simple status indicator that can be used by load balancers, monitoring systems, \
                   and orchestration platforms to determine service availability and readiness.",
    responses(
        (status = 200, description="Status OK", content_type = "application/json", body = inline(HealthzResponse), example = json!({"status": "ok"}))
    ),
    security(),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn healthz() -> impl IntoResponse {
    axum::Json(HealthzResponse {
        status: "ok".to_string(),
    })
}

/// Healthz HEAD, for Vector pipeline healthchecks.
pub async fn healthz_head() -> impl IntoResponse {
    StatusCode::OK
}

/// Healthz of the node for scheduled status
#[utoipa::path(
    get,
    path = "/schedulez",
    tag = "Meta",
    operation_id = "SchedulerHealthCheck",
    summary = "Scheduler node health check",
    description = "Checks the health and scheduling availability of the current node. Returns success only if the node \
                   is both online and enabled for task scheduling. Used by cluster management systems to determine \
                   which nodes are available for workload distribution and background job processing.",
    responses(
        (status = 200, description="Status OK", content_type = "application/json", body = inline(HealthzResponse), example = json!({"status": "ok"})),
        (status = 404, description="Status Not OK", content_type = "application/json", body = inline(HealthzResponse), example = json!({"status": "not ok"})),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn schedulez() -> impl IntoResponse {
    let node_id = LOCAL_NODE.uuid.clone();

    let (code, status) = if let Some(node) = cluster::get_node_by_uuid(&node_id).await {
        if node.scheduled && node.status == NodeStatus::Online {
            (StatusCode::OK, "ok")
        } else {
            (StatusCode::NOT_FOUND, "not ok")
        }
    } else {
        (StatusCode::NOT_FOUND, "not ok")
    };

    (
        code,
        axum::Json(HealthzResponse {
            status: status.to_string(),
        }),
    )
}

/// Unauthenticated login-page bootstrap; the full config is served by [`zo_config`].
pub async fn zo_config_bootstrap() -> impl IntoResponse {
    let cfg = get_config();
    #[cfg(feature = "enterprise")]
    let o2cfg = get_o2_config();
    #[cfg(feature = "enterprise")]
    let dex_cfg = get_dex_config();

    #[cfg(feature = "enterprise")]
    let block_features = block_feature_for_report_failure().await;

    let sso_enabled = enterprise_value!(false, dex_cfg.dex_enabled, block_features);
    let native_login_enabled = enterprise_value!(true, dex_cfg.native_login_enabled);
    let custom_logo_text = enterprise_value!(
        "".to_string(),
        get_logo_text()
            .await
            .unwrap_or_else(|| o2cfg.common.custom_logo_text.clone())
    );
    let custom_logo_img = enterprise_value!(None, get_logo().await);
    let custom_logo_dark_img = enterprise_value!(None, get_logo_dark().await);
    let custom_hide_self_logo = enterprise_value!(false, o2cfg.common.custom_hide_self_logo);

    #[cfg(feature = "cloud")]
    let build_type = "cloud";
    #[cfg(all(feature = "enterprise", not(feature = "cloud")))]
    let build_type = "enterprise";
    #[cfg(not(any(feature = "cloud", feature = "enterprise")))]
    let build_type = "opensource";

    axum::Json(ConfigBootstrapResponse {
        build_type: build_type.to_string(),
        commit_hash: config::build_fingerprint(),
        telemetry_enabled: cfg.common.telemetry_enabled,
        sso_enabled,
        native_login_enabled,
        custom_logo_text,
        custom_logo_img,
        custom_logo_dark_img,
        custom_hide_self_logo,
        editor_suggest_mode: cfg.limit.editor_suggest_mode.clone(),
    })
}

/// Full UI configuration; `search_inspector_enabled` and `is_org_admin` are per caller and org.
#[utoipa::path(
    get,
    path = "/{org_id}/config",
    context_path = "/api",
    tag = "Meta",
    operation_id = "GetOrgConfig",
    summary = "Get the configuration for an organization",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = ConfigResponse<'static>),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Settings", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn zo_config(
    Path(org_id): Path<String>,
    user_email: Option<Headers<UserEmail>>,
) -> impl IntoResponse {
    let cfg = get_config();

    // per-user value: false unless this caller may use the search inspector
    let search_inspector_enabled = match &user_email {
        Some(Headers(user)) => {
            search_inspector_for_edition(search_inspector_permitted(&org_id, &user.user_id).await)
        }
        None => false,
    };
    let is_org_admin = match &user_email {
        Some(Headers(user)) => openobserve_core::users::is_org_admin(&org_id, &user.user_id).await,
        None => false,
    };
    #[cfg(feature = "enterprise")]
    let o2cfg = get_o2_config();
    #[cfg(feature = "enterprise")]
    let dex_cfg = get_dex_config();
    #[cfg(feature = "enterprise")]
    let openfga_cfg = get_openfga_config();

    #[cfg(feature = "enterprise")]
    let block_features = block_feature_for_report_failure().await;

    let sso_enabled = enterprise_value!(false, dex_cfg.dex_enabled, block_features);
    let native_login_enabled = enterprise_value!(true, dex_cfg.native_login_enabled);
    let service_account_enabled = cfg.auth.service_account_enabled;
    let rbac_enabled = enterprise_value!(false, openfga_cfg.enabled);
    let super_cluster_enabled = enterprise_value!(false, o2cfg.super_cluster.enabled);

    #[cfg(feature = "enterprise")]
    let org_storage_providers = o2cfg.org_storage.allowed_providers.clone();
    #[cfg(feature = "enterprise")]
    let org_storage_region = o2cfg.org_storage.region.clone();

    let custom_logo_text = enterprise_value!(
        "".to_string(),
        get_logo_text()
            .await
            .unwrap_or_else(|| o2cfg.common.custom_logo_text.clone())
    );
    let custom_slack_url = enterprise_value!("", &o2cfg.common.custom_slack_url);
    let custom_docs_url = enterprise_value!("", &o2cfg.common.custom_docs_url);
    let logo = enterprise_value!(None, get_logo().await);
    let logo_dark = enterprise_value!(None, get_logo_dark().await);
    let custom_hide_menus = enterprise_value!("", &o2cfg.common.custom_hide_menus);
    let custom_hide_self_logo = enterprise_value!(false, o2cfg.common.custom_hide_self_logo);
    // AI needs o2-ai to answer; with no agent target its buttons could only fail, so report it off.
    let ai_enabled = enterprise_value!(
        false,
        o2cfg.ai.enabled
            && o2cfg.ai.has_agent_target()
            && check_org_features(&org_id, &[Feature::AiAssistant])
    );
    let ai_chat_persistence_enabled =
        enterprise_value!(false, ai_enabled && o2cfg.ai.chat_persistence_enabled);
    let incidents_enabled = enterprise_value!(
        false,
        o2cfg.incidents.enabled && check_org_features(&org_id, &[Feature::Incidents])
    );
    let downtimes_enabled = enterprise_value!(
        false,
        o2cfg.downtimes.enabled && check_org_features(&org_id, &[Feature::Alerts])
    );
    let alert_calibration_enabled = enterprise_value!(
        false,
        o2cfg.alert_calibration.enabled && check_org_features(&org_id, &[Feature::Alerts])
    );
    // Incident analysis needs RCA on and an agent to answer.
    let incidents_rca_enabled = enterprise_value!(
        false,
        incidents_enabled
            && o2cfg.incidents.rca_enabled
            && openobserve_core::alerts::incidents::rca_agent_available(&org_id)
    );
    let rca_enabled = enterprise_value!(
        false,
        rca_enabled_for(
            incidents_enabled,
            o2cfg.incidents.rca_enabled,
            o2cfg.ai.enabled,
            o2cfg.ai.has_agent_target()
        )
    );
    let fleet_enabled = enterprise_value!(false, openobserve_core::fleet::enabled());
    let autoresolve_enabled =
        enterprise_value!(false, openobserve_core::autoresolve::autoresolve_on());
    let service_streams_enabled = enterprise_value!(false, o2cfg.service_streams.enabled);
    // Enterprise builds have it unless O2_ANOMALY_DETECTION_DISABLED turns it off.
    let anomaly_detection_enabled = enterprise_value!(false, !o2cfg.anomaly_detection.disabled);
    let autoobserve_context_enabled = enterprise_value!(
        false,
        o2_enterprise::enterprise::autoobserve::context::enabled()
    );
    let autoobserve_next_step_enabled = enterprise_value!(
        false,
        o2_enterprise::enterprise::autoobserve::next_step::enabled()
    );
    let composite_alerts_available = config::get_config().alert_composite.writes_enabled;
    let online_evals_enabled = enterprise_value!(
        false,
        o2cfg.llm_eval_config.enabled && check_org_features(&org_id, &[Feature::AiObservability])
    );
    let synthetics_enabled = cfg.synthetics.enabled;
    // Private agents stay enterprise, so an OSS build shows synthetics without them.
    let synthetics_private_locations_enabled = enterprise_value!(false, cfg.synthetics.enabled);
    let synthetics_recorder_extension_url = &cfg.synthetics.recorder_extension_url;
    let synthetics_browser_max_steps = cfg.synthetics.browser_max_steps;
    let oncall_enabled = enterprise_value!(
        false,
        o2cfg.oncall.enabled && check_org_features(&org_id, &[Feature::Oncall])
    );
    let incidents_page_oncall = enterprise_value!(false, incidents_page_oncall(&org_id).await);
    let slack_disabled_reason = enterprise_value!(
        Some(DisabledReason::Edition),
        o2_enterprise::enterprise::slack::disabled_reason(&org_id)
    );

    #[cfg(feature = "cloud")]
    let build_type = "cloud";
    #[cfg(all(feature = "enterprise", not(feature = "cloud")))]
    let build_type = "enterprise";
    #[cfg(not(any(feature = "cloud", feature = "enterprise")))]
    let build_type = "opensource";

    #[cfg(feature = "enterprise")]
    let license = license_config(o2cfg.common.license_server_url.to_string()).await;
    #[cfg(feature = "enterprise")]
    let last_usage_report_ts = last_reported_timestamp().await;

    let usage_enabled = enterprise_value!(false, true);

    let usage_publish_interval = enterprise_value!(
        cfg.common.usage_publish_interval,
        config::enterprise_usage_publish_interval(&cfg)
    );

    #[cfg(feature = "cloud")]
    let billing_group_allowed_orgs = o2cfg.cloud.billing_group_allowed_orgs.clone();

    #[cfg(feature = "enterprise")]
    let workflows_enabled =
        o2cfg.common.workflows_enabled && check_org_features(&org_id, &[Feature::Workflows]);
    #[cfg(feature = "enterprise")]
    let contract_usage_block =
        o2_enterprise::enterprise::license::usage_block(&org_id).map(|b| ContractUsageBlock {
            meters: b.meters,
            until: b.until,
        });
    #[cfg(not(feature = "enterprise"))]
    let contract_usage_block: Option<ContractUsageBlock> = None;
    #[cfg(feature = "cloud")]
    let contract_buffer_overages = contract_buffer_overages(&org_id).await;
    #[cfg(not(feature = "cloud"))]
    let contract_buffer_overages: Vec<ContractBufferOverage> = Vec::new();
    #[cfg(feature = "enterprise")]
    let workflow_hooks_enabled = openobserve_core::workflows::http_trigger::hooks_enabled();
    #[cfg(not(feature = "enterprise"))]
    let workflow_hooks_enabled = false;

    #[cfg(feature = "enterprise")]
    let mut feature_locks: HashMap<Feature, &'static str> = HashMap::new();
    #[cfg(not(feature = "enterprise"))]
    let feature_locks: HashMap<Feature, &'static str> = HashMap::new();
    #[cfg(feature = "enterprise")]
    let featuremap: HashMap<Feature, FeatureState> = Feature::all()
        .map(|variant| {
            // operator-off hides whatever the license says; operator-on but unlicensed locks
            let switched_on = match variant {
                Feature::AiAssistant => o2cfg.ai.enabled,
                Feature::Incidents => o2cfg.incidents.enabled,
                Feature::Oncall => o2cfg.oncall.enabled,
                Feature::Workflows => o2cfg.common.workflows_enabled,
                _ => true,
            };
            let denial = org_denial(&org_id, &[variant]);
            let key: &str = variant.into();
            let listed = o2cfg
                .common
                .custom_hide_menus
                .split(',')
                .any(|m| m.trim() == key);
            let state = if listed || !switched_on {
                FeatureState::Hidden
            } else if let Some(denial) = denial {
                let lock = match denial {
                    Denial::License(_) => "license",
                    Denial::UsageLimit(_) => "usage_limit",
                    Denial::Contract(_) => "contract",
                };
                feature_locks.insert(variant, lock);
                FeatureState::Locked
            } else {
                FeatureState::Enabled
            };
            (variant, state)
        })
        .collect();
    #[cfg(not(feature = "enterprise"))]
    let featuremap: HashMap<Feature, FeatureState> = [
        Feature::AiAssistant,
        Feature::AiObservability,
        Feature::Incidents,
        Feature::Oncall,
        Feature::Workflows,
    ]
    .into_iter()
    .map(|variant| (variant, FeatureState::Locked))
    .collect();
    #[cfg(feature = "enterprise")]
    let feature_names: HashMap<String, String> = runtime_definition()
        .features
        .iter()
        .filter_map(|(key, gate)| Some((key.clone(), gate.display_name.clone()?)))
        .collect();
    #[cfg(not(feature = "enterprise"))]
    let feature_names: HashMap<String, String> = featuremap
        .keys()
        .map(|f| (<&str>::from(*f).to_string(), f.display_name().to_string()))
        .collect();

    axum::Json(ConfigResponse {
        version: config::VERSION.to_string(),
        commit_hash: config::COMMIT_HASH.to_string(),
        build_date: config::BUILD_DATE.to_string(),
        build_type: build_type.to_string(),
        telemetry_enabled: cfg.common.telemetry_enabled,
        default_fts_keys: SQL_FULL_TEXT_SEARCH_FIELDS
            .iter()
            .map(|s| s.to_string())
            .collect(),
        default_secondary_index_fields: SQL_SECONDARY_INDEX_SEARCH_FIELDS
            .iter()
            .map(|s| s.to_string())
            .collect(),
        default_quick_mode_fields: QUICK_MODEL_FIELDS.to_vec(),
        default_functions: DEFAULT_FUNCTIONS.to_vec(),
        sql_reserved_keywords: config::meta::sql::sql_reserved_keywords().to_vec(),
        sql_base64_enabled: cfg.common.ui_sql_base64_enabled,
        timestamp_column: TIMESTAMP_COL_NAME.to_string(),
        data_retention_days: cfg.compact.data_retention_days,
        data_retention_defaults: db::organization::resolved_retention_defaults(
            &DataRetentionDefaults::default(),
        ),
        resolved_data_retention: org_resolved_retention(&org_id).await,
        extended_data_retention_days: cfg.compact.extended_data_retention_days,
        restricted_routes_on_empty_data: cfg.common.restricted_routes_on_empty_data,
        sample_data_onboarding_enabled: cfg.common.sample_data_onboarding_enabled,
        sso_enabled,
        native_login_enabled,
        service_account_enabled,
        rbac_enabled,
        super_cluster_enabled,
        query_on_stream_selection: cfg.common.query_on_stream_selection,
        show_stream_stats_doc_num: cfg.common.show_stream_dates_doc_num,
        custom_logo_text,
        custom_slack_url: custom_slack_url.to_string(),
        custom_docs_url: custom_docs_url.to_string(),
        custom_logo_img: logo,
        custom_logo_dark_img: logo_dark,
        custom_hide_menus: custom_hide_menus.to_string(),
        custom_hide_self_logo,
        rum: Rum::from_cfg(cfg.clone()),
        meta_org: META_ORG_ID.to_string(),
        quick_mode_enabled: cfg.limit.quick_mode_enabled,
        user_defined_schemas_enabled: cfg.common.allow_user_defined_schemas,
        user_defined_schema_max_fields: cfg.limit.user_defined_schema_max_fields,
        all_fields_name: cfg.common.column_all.to_string(),
        usage_enabled,
        usage_publish_interval,
        ingestion_url: cfg.common.ingestion_url.to_string(),
        web_url: cfg.common.web_url.to_string(),
        #[cfg(feature = "enterprise")]
        streaming_aggregation_enabled: cfg.search.feature_query_streaming_aggs,
        min_auto_refresh_interval: cfg.common.min_auto_refresh_interval,
        query_default_limit: cfg.limit.query_default_limit,
        max_dashboard_series: cfg.limit.max_dashboard_series,
        max_dashboard_state_timeline_series: cfg.limit.max_dashboard_state_timeline_series,
        max_dashboard_hostmap_cells: cfg.limit.max_dashboard_hostmap_cells,
        streaming_enabled: cfg.http_streaming.streaming_enabled,
        histogram_enabled: cfg.limit.histogram_enabled,
        timechart_enabled: cfg.limit.timechart_enabled,
        editor_suggest_mode: cfg.limit.editor_suggest_mode.clone(),
        max_query_range: cfg.limit.default_max_query_range_days * 24,
        cluster_name: cfg.common.cluster_name.clone(),
        ingest_allowed_upto: cfg.limit.ingest_allowed_upto,
        ingest_allowed_in_future: cfg.limit.ingest_allowed_in_future,
        ai_enabled,
        ai_chat_persistence_enabled,
        public_ai_chat_enabled: ai_chat_persistence_enabled && cfg.public_ai_chat.enabled,
        public_ai_chat_max_expiry_days: cfg.public_ai_chat.expiry_limit_days(),
        ai_share_redact_attachments: ai_chat_persistence_enabled,
        is_org_admin,
        org_deletion_grace_period_days: openobserve_core::org_cleanup::grace_period_days(),
        dashboard_placeholder: cfg.common.dashboard_placeholder.to_string(),
        dashboard_show_symbol_enabled: cfg.common.dashboard_show_symbol_enabled,
        dashboard_show_field_as_json_enabled: cfg.common.dashboard_show_field_as_json_enabled,
        ingest_flatten_level: cfg.limit.ingest_flatten_level,
        log_page_default_field_list: cfg.common.log_page_default_field_list.clone(),
        #[cfg(feature = "enterprise")]
        license,
        query_values_default_num: cfg.limit.query_values_default_num,
        alert_preview_timerange_minutes: cfg.limit.alert_preview_timerange_minutes,
        incidents_enabled,
        incidents_rca_enabled,
        rca_enabled,
        downtimes_enabled,
        fleet_enabled,
        alert_calibration_enabled,
        autoresolve_enabled,
        service_streams_enabled,
        model_pricing_enabled: cfg.common.model_pricing_enabled,
        online_evals_enabled,
        anomaly_detection_enabled,
        autoobserve_context_enabled,
        autoobserve_next_step_enabled,
        composite_alerts_available,
        synthetics_enabled,
        public_dashboards_enabled: cfg.public_dashboards.enabled,
        public_dashboard_min_refresh_secs: cfg.public_dashboards.min_refresh_secs,
        oncall_enabled,
        smtp_enabled: cfg.smtp.smtp_enabled,
        incidents_page_oncall,
        slack_enabled: slack_disabled_reason.is_none(),
        slack_disabled_reason,
        synthetics_private_locations_enabled,
        synthetics_browser_max_steps,
        synthetics_recorder_extension_url: synthetics_recorder_extension_url.to_string(),
        database_monitoring_enabled: cfg.db_monitoring.enabled,
        query_history_enabled: cfg.limit.query_history_enabled,
        query_history_retention_days: cfg.limit.query_history_retention_days,
        alert_transitions_retention_days: transitions_retention_days(&cfg),
        enable_cross_linking: cfg.common.enable_cross_linking,
        show_fts_field_values: cfg.common.show_fts_field_values,
        search_inspector_enabled,
        auto_query_enabled: cfg.common.auto_query_enabled,
        profiling_enabled: cfg.common.profiling_enabled,
        experimental: cfg.common.experimental,
        #[cfg(feature = "enterprise")]
        last_usage_report_ts,
        #[cfg(feature = "enterprise")]
        org_storage_providers,
        #[cfg(feature = "enterprise")]
        org_storage_region,
        #[cfg(feature = "cloud")]
        billing_group_allowed_orgs,
        #[cfg(feature = "enterprise")]
        workflows_enabled,
        workflow_hooks_enabled,
        #[cfg(feature = "enterprise")]
        feature_revision: runtime_definition().feature_revision,
        features: featuremap,
        feature_locks,
        feature_names,
        contract_usage_block,
        contract_buffer_overages,
    })
}

/// The org's billed buffer overages; a failed read shows no banner rather than failing the config.
#[cfg(feature = "cloud")]
async fn contract_buffer_overages(org_id: &str) -> Vec<ContractBufferOverage> {
    use o2_enterprise::enterprise::cloud::contracts::blocks::org_buffer_overages;

    match org_buffer_overages(org_id).await {
        Ok(overages) => overages
            .into_iter()
            .map(|o| ContractBufferOverage {
                meter: o.meter,
                unit: o.unit,
                unit_amount: o.unit_amount,
                divide_by: o.divide_by,
                until: o.until,
            })
            .collect(),
        Err(e) => {
            log::warn!("[CONTRACTS] reading buffer overages of org {org_id} failed: {e:#}");
            Vec::new()
        }
    }
}

#[cfg(feature = "enterprise")]
async fn license_config(license_server_url: String) -> LicenseConfig {
    LicenseConfig {
        license_expiry: o2_enterprise::enterprise::license::get_expiry_time().await,
        license_server_url,
        ingestion_quota_used: o2_enterprise::enterprise::license::ingestion_used() * 100.0,
        ingestion_history: o2_enterprise::enterprise::license::get_ingestion_history().await,
        #[cfg(not(feature = "cloud"))]
        search: LicenseSearchConfig::new(
            o2_enterprise::enterprise::license::search_allowed(),
            &o2_enterprise::enterprise::license::license_status().await,
            now_micros(),
        ),
    }
}

// A failed team read says no one is paged: a false gap is visible, a hidden one is not.
#[cfg(feature = "enterprise")]
async fn incidents_page_oncall(org_id: &str) -> bool {
    o2_enterprise::enterprise::oncall::incidents_page_oncall_for(org_id)
        .await
        .unwrap_or_else(|e| {
            log::warn!("[CONFIG] org {org_id}: could not read on-call teams: {e}");
            false
        })
}

// Every org member reads this response, unlike org settings, so stream pages can rely on it.
async fn org_resolved_retention(org_id: &str) -> DataRetentionDefaults {
    let org = db::organization::org_retention_defaults(org_id)
        .await
        .unwrap_or_else(|e| {
            log::warn!("[RETENTION] org {org_id} settings unreadable for config: {e}");
            DataRetentionDefaults::default()
        });
    db::organization::resolved_retention_defaults(&org)
}

/// The route check of `GET /{org}/search/profile`, so the UI hides what the caller may not use.
async fn search_inspector_permitted(org_id: &str, user_id: &str) -> bool {
    if !get_config().common.search_inspector_enabled {
        return false;
    }
    if is_root_user(user_id) {
        return true;
    }
    let Some(user) = openobserve_core::users::get_user(Some(org_id), user_id).await else {
        return false;
    };
    openobserve_core::authz::check_permissions(
        user_id,
        AuthExtractor {
            auth: "".to_string(),
            method: "GET".to_string(),
            o2_type: format!("search_inspector:{org_id}"),
            org_id: org_id.to_string(),
            bypass_check: false,
            parent_id: "".to_string(),
            // module-level grants live on `search_inspector:_all_{org}`
            use_all_org: true,
            use_self_context: false,
            use_self_parent: false,
            feature: None,
        },
        user.role,
        user.is_external,
    )
    .await
}

#[cfg(any(feature = "enterprise", test))]
// The RCA trigger takes the agent client `init_agent_client` leaves unset while AI is off.
fn rca_enabled_for(
    incidents_enabled: bool,
    rca_enabled: bool,
    ai_enabled: bool,
    has_agent_target: bool,
) -> bool {
    incidents_enabled && rca_enabled && ai_enabled && has_agent_target
}

/// The search inspector is enterprise-only, so OSS never offers it even to root.
fn search_inspector_for_edition(permitted: bool) -> bool {
    cfg!(feature = "enterprise") && permitted
}

/// Only enterprise builds run the transitions reaper; 0 tells the UI nothing is ever dropped.
fn transitions_retention_days(cfg: &Config) -> i64 {
    if cfg!(feature = "enterprise") {
        cfg.limit.alert_transitions_retention_days
    } else {
        0
    }
}

pub async fn cache_status() -> impl IntoResponse {
    let cfg = get_config();
    let mut stats: HashMap<&str, json::Value> = HashMap::with_capacity(45);
    stats.insert("LOCAL_NODE_UUID", json::json!(LOCAL_NODE.uuid.clone()));
    stats.insert("LOCAL_NODE_NAME", json::json!(&cfg.common.instance_name));
    stats.insert("LOCAL_NODE_ROLE", json::json!(&cfg.common.node_role));

    let (stream_num, stream_schema_num) = get_stream_schema_status().await;
    stats.insert(
        "STREAMS",
        json::json!({"stream_num": stream_num,"schema_num": stream_schema_num}),
    );

    // Use trait-based approach for cache statistics
    // From src/infra/src/cache/stats.rs
    let (len, cap, mem_size) = cache::stats::get_cache_stats();
    stats.insert(
        "STREAM_STATS",
        json::json!({"len": len, "cap": cap, "mem_size": mem_size}),
    );

    // Schema caches - from src/infra/src/schema/mod.rs
    let (len, cap, mem_size) = STREAM_SCHEMAS.stats().await;
    stats.insert(
        "STREAM_SCHEMAS",
        json::json!({"len": len, "cap": cap, "mem_size": mem_size}),
    );

    let (len, cap, mem_size) = STREAM_SCHEMAS_LATEST.stats().await;
    stats.insert(
        "STREAM_SCHEMAS_LATEST",
        json::json!({"len": len, "cap": cap, "mem_size": mem_size}),
    );

    let (len, cap, mem_size) = infra::schema::get_stream_settings_stats().await;
    stats.insert(
        "STREAM_SETTINGS",
        json::json!({"len": len, "cap": cap, "mem_size": mem_size}),
    );

    let (len, cap, mem_size) = STREAM_RECORD_ID_GENERATOR.stats();
    stats.insert(
        "STREAM_RECORD_ID_GENERATOR",
        json::json!({"len": len, "cap": cap, "mem_size": mem_size}),
    );

    let (len, cap, mem_size) = STREAM_STATS_EXISTS.stats();
    stats.insert(
        "STREAM_STATS_EXISTS",
        json::json!({"len": len, "cap": cap, "mem_size": mem_size}),
    );

    // File data caches - from src/infra/src/cache/file_data/
    let (disk_data_total_size, disk_data_used_size, disk_data_items) =
        cache::file_data::disk::stats(cache::file_data::disk::FileType::Data).await;
    let (disk_result_total_size, disk_result_used_size, disk_result_items) =
        cache::file_data::disk::stats(cache::file_data::disk::FileType::Result).await;
    let (disk_aggregation_total_size, disk_aggregation_used_size, disk_aggregation_items) =
        cache::file_data::disk::stats(cache::file_data::disk::FileType::Aggregation).await;
    let (mem_total_size, mem_used_size, mem_items) = cache::file_data::memory::stats().await;
    stats.insert(
            "FILE_DATA",
            json::json!({
                "disk": {
                    "file_data":{"total_size": disk_data_total_size, "used_size": disk_data_used_size, "items": disk_data_items},
                    "result_cache":{"total_size": disk_result_total_size, "used_size": disk_result_used_size, "items": disk_result_items},
                    "aggregation_cache":{"total_size": disk_aggregation_total_size, "used_size": disk_aggregation_used_size, "items": disk_aggregation_items},
                },
                "memory":{"total_size": mem_total_size, "used_size": mem_used_size, "items": mem_items}
            }),
        );

    let file_list_num = file_list::len().await;
    let file_list_last_update_at = file_list::get_max_update_at().await.unwrap_or_default();
    let (last_check_updated_at, _) = db::compact::stats::get_offset().await;

    stats.insert(
        "FILE_LIST",
        json::json!({
            "num":file_list_num,
            "last_update_at": file_list_last_update_at,
            "last_check_updated_at": last_check_updated_at,
        }),
    );

    stats.insert(
        "DATAFUSION",
        json::json!({"file_stat_cache": {
            "file_num": file_statistics_cache::GLOBAL_CACHE.len(),
            "mem_size": file_statistics_cache::GLOBAL_CACHE.memory_size()
        }}),
    );
    stats.insert(
        "INVERTED_INDEX",
        json::json!({"result_cache": {
            "file_num": tantivy_result_cache::GLOBAL_CACHE.len(),
            "mem_size": tantivy_result_cache::GLOBAL_CACHE.memory_size()
        }}),
    );

    #[cfg(feature = "enterprise")]
    let (total_count, expired_count) = search_service::cardinality::get_cache_stats().await;
    #[cfg(not(feature = "enterprise"))]
    let (total_count, expired_count) = (0, 0);
    stats.insert(
        "CARDINALITY",
        json::json!({"total_count": total_count, "expired_count": expired_count}),
    );

    // query cache
    let (len, cap, mem_size) = promql_service::search::get_cache_stats().await;
    stats.insert(
        "PROMQL_QUERY_CACHE",
        json::json!({"len": len, "cap": cap, "mem_size": mem_size}),
    );

    // Config caches from src/core/src/common/infra/config.rs
    let (len, cap, mem_size) = common::infra::config::KVS.stats();
    stats.insert(
        "KVS_CACHE",
        json::json!({"len": len, "cap": cap, "mem_size": mem_size}),
    );

    let (len, cap, mem_size) = transform::QUERY_FUNCTIONS.stats();
    stats.insert(
        "QUERY_FUNCTIONS",
        json::json!({"len": len, "cap": cap, "mem_size": mem_size}),
    );

    let (len, cap, mem_size) = common::infra::config::ALERTS_TEMPLATES.stats();
    stats.insert(
        "ALERTS_TEMPLATES",
        json::json!({"len": len, "cap": cap, "mem_size": mem_size}),
    );

    let (len, cap, mem_size) = common::infra::config::DESTINATIONS.stats();
    stats.insert(
        "DESTINATIONS",
        json::json!({"len": len, "cap": cap, "mem_size": mem_size}),
    );

    let (len, cap, mem_size) = transform::enrichment::ENRICHMENT_TABLES.stats();
    stats.insert(
        "ENRICHMENT_TABLES",
        json::json!({"len": len, "cap": cap, "mem_size": mem_size}),
    );

    let (len, cap, mem_size) = common::infra::config::ORGANIZATION_SETTING.stats().await;
    stats.insert(
        "ORGANIZATION_SETTING",
        json::json!({"len": len, "cap": cap, "mem_size": mem_size}),
    );

    let (len, cap, mem_size) = common::infra::config::ORGANIZATIONS.stats().await;
    stats.insert(
        "ORGANIZATIONS",
        json::json!({"len": len, "cap": cap, "mem_size": mem_size}),
    );

    let (len, cap, mem_size) = common::infra::config::METRIC_CLUSTER_MAP.stats().await;
    stats.insert(
        "METRIC_CLUSTER_MAP",
        json::json!({"len": len, "cap": cap, "mem_size": mem_size}),
    );

    let (len, cap, mem_size) = common::infra::config::METRIC_CLUSTER_LEADER.stats().await;
    stats.insert(
        "METRIC_CLUSTER_LEADER",
        json::json!({"len": len, "cap": cap, "mem_size": mem_size}),
    );

    let (len, cap, mem_size) = common::infra::config::STREAM_ALERTS.stats().await;
    stats.insert(
        "STREAM_ALERTS",
        json::json!({"len": len, "cap": cap, "mem_size": mem_size}),
    );

    let (len, cap, mem_size) = common::infra::config::ALERTS.stats().await;
    stats.insert(
        "ALERTS",
        json::json!({"len": len, "cap": cap, "mem_size": mem_size}),
    );

    let (len, cap, mem_size) = REALTIME_ALERT_TRIGGERS.stats().await;
    stats.insert(
        "REALTIME_ALERT_TRIGGERS",
        json::json!({"len": len, "cap": cap, "mem_size": mem_size}),
    );

    let (len, cap, mem_size) = STREAM_EXECUTABLE_PIPELINES.stats().await;
    stats.insert(
        "STREAM_EXECUTABLE_PIPELINES",
        json::json!({"len": len, "cap": cap, "mem_size": mem_size}),
    );

    let (len, cap, mem_size) = common::infra::config::PIPELINE_STREAM_MAPPING.stats().await;
    stats.insert(
        "PIPELINE_STREAM_MAPPING",
        json::json!({"len": len, "cap": cap, "mem_size": mem_size}),
    );

    let (len, cap, mem_size) = common::infra::config::SCHEDULED_PIPELINES.stats().await;
    stats.insert(
        "SCHEDULED_PIPELINES",
        json::json!({"len": len, "cap": cap, "mem_size": mem_size}),
    );

    let (len, cap, mem_size) = common::infra::config::SYSTEM_SETTINGS.stats().await;
    stats.insert(
        "SYSTEM_SETTINGS",
        json::json!({"len": len, "cap": cap, "mem_size": mem_size}),
    );

    // Cluster caches (5) from src/infra/src/cluster/mod.rs
    let (len, cap, mem_size) = infra::cluster::QUERIER_INTERACTIVE_CONSISTENT_HASH
        .stats()
        .await;
    stats.insert(
        "QUERIER_INTERACTIVE_CONSISTENT_HASH",
        json::json!({"len": len, "cap": cap, "mem_size": mem_size}),
    );

    let (len, cap, mem_size) = infra::cluster::QUERIER_BACKGROUND_CONSISTENT_HASH
        .stats()
        .await;
    stats.insert(
        "QUERIER_BACKGROUND_CONSISTENT_HASH",
        json::json!({"len": len, "cap": cap, "mem_size": mem_size}),
    );

    let (len, cap, mem_size) = infra::cluster::COMPACTOR_CONSISTENT_HASH.stats().await;
    stats.insert(
        "COMPACTOR_CONSISTENT_HASH",
        json::json!({"len": len, "cap": cap, "mem_size": mem_size}),
    );

    let (len, cap, mem_size) = infra::cluster::FLATTEN_COMPACTOR_CONSISTENT_HASH
        .stats()
        .await;
    stats.insert(
        "FLATTEN_COMPACTOR_CONSISTENT_HASH",
        json::json!({"len": len, "cap": cap, "mem_size": mem_size}),
    );

    let (len, cap, mem_size) = infra::cluster::NODES_HEALTH_CHECK.stats().await;
    stats.insert(
        "NODES_HEALTH_CHECK",
        json::json!({"len": len, "cap": cap, "mem_size": mem_size}),
    );

    // File list caches (2) from src/core/src/service/db/file_list/mod.rs
    let (len, cap, mem_size) = db::file_list::DELETED_FILES.stats();
    stats.insert(
        "DELETED_FILES",
        json::json!({"len": len, "cap": cap, "mem_size": mem_size}),
    );

    let (len, cap, mem_size) = db::file_list::DEDUPLICATE_FILES.stats();
    stats.insert(
        "DEDUPLICATE_FILES",
        json::json!({"len": len, "cap": cap, "mem_size": mem_size}),
    );

    // Organization streams cache from
    // src/core/src/service/db/compact/organization.rs line 21
    let (len, cap, mem_size) = db::compact::organization::STREAMS.stats();
    stats.insert(
        "COMPACT_ORGANIZATION_STREAMS",
        json::json!({"len": len, "cap": cap, "mem_size": mem_size}),
    );

    // Ingester caches (conditional on role)
    let is_ingester =
        cfg.common.node_role.contains("ingester") || cfg.common.node_role.contains("all");
    if is_ingester {
        use ingester;

        let (len, cap, mem_size) = ingester::WAL_PARQUET_METADATA.stats().await;
        stats.insert(
            "INGESTER_WAL_METADATA",
            json::json!({"len": len, "cap": cap, "mem_size": mem_size}),
        );

        let (len, cap, mem_size) = ingester::get_immutables_cache_stats().await;
        stats.insert(
            "INGESTER_IMMUTABLES",
            json::json!({"len": len, "cap": cap, "mem_size": mem_size}),
        );

        let (len, cap, mem_size) = ingester::get_processing_tables_cache_stats().await;
        stats.insert(
            "INGESTER_PROCESSING_TABLES",
            json::json!({"len": len, "cap": cap, "mem_size": mem_size}),
        );
    }

    axum::Json(stats)
}

pub async fn config_reload(
    Headers(user_email): Headers<UserEmail>,
    #[cfg(feature = "enterprise")] headers: HeaderMap,
    #[cfg(feature = "enterprise")] real_ip: Option<Extension<RealIp>>,
) -> impl IntoResponse {
    let user_id = user_email.user_id.as_str();
    if !is_root_user(user_id) {
        return (
            StatusCode::FORBIDDEN,
            axum::Json(serde_json::json!({"message": "Only root users can reload config"})),
        );
    }
    if let Err(e) = config::refresh_config() {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            axum::Json(serde_json::json!({"status": e.to_string()})),
        );
    }
    #[cfg(feature = "enterprise")]
    if let Err(e) = reload_enterprise_config() {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            axum::Json(serde_json::json!({"status": e.to_string()})),
        );
    }
    let status = "successfully reloaded config";
    // Audit this event
    #[cfg(feature = "enterprise")]
    audit(AuditMessage {
        login_ip: real_ip.map(|Extension(ip)| ip.0.to_string()),
        user_agent: crate::request::audit_user_agent(&headers),
        user_email: user_id.to_string(),
        org_id: "".to_string(),
        _timestamp: now_micros(),
        protocol: Protocol::Http,
        response_meta: ResponseMeta {
            http_method: "GET".to_string(),
            http_path: "/config/reload".to_string(),
            http_query_params: "".to_string(),
            http_body: "".to_string(),
            http_response_code: 200,
            error_msg: None,
            trace_id: None,
        },
        delegated: None,
        fleet_id: None,
        target: None,
    })
    .await;
    (
        StatusCode::OK,
        axum::Json(serde_json::json!({"status": status})),
    )
}

/// Recursively walk through a JSON object and redact sensitive values
fn hide_sensitive_fields(value: &mut serde_json::Value) {
    if let Some(obj) = value.as_object_mut() {
        for (key, val) in obj.iter_mut() {
            let key_lower = key.to_lowercase();

            // Simple rule: contains any of these sensitive keywords
            // Also hide header values that might contain credentials
            let is_sensitive = key_lower.contains("password")
                || key_lower.contains("secret")
                || key_lower.contains("key")
                || key_lower.contains("auth")
                || key_lower.contains("token")
                || key_lower.contains("credential")
                || (key_lower.contains("header") && key_lower.contains("value"));

            if is_sensitive && let Some(s) = val.as_str() {
                *val = if s.is_empty() {
                    serde_json::json!("[not set]")
                } else {
                    serde_json::json!("[hidden]")
                };
            }

            if val.is_object() {
                hide_sensitive_fields(val);
            }
        }
    }
}

pub async fn config_runtime() -> impl IntoResponse {
    let cfg = get_config();
    let mut config_value = match serde_json::to_value(cfg.as_ref()) {
        Ok(v) => v,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                axum::Json(
                    serde_json::json!({"error": format!("Failed to serialize config: {e}")}),
                ),
            );
        }
    };

    hide_sensitive_fields(&mut config_value);

    const METADATA_KEY: &str = "_metadata";
    let metadata_response = json::json!({
        "version": config::VERSION,
        "commit_hash": config::COMMIT_HASH,
        "build_date": config::BUILD_DATE,
        "instance_id": get_instance_id(),
    });

    let mut final_response = if let serde_json::Value::Object(o) = config_value {
        o
    } else {
        serde_json::Map::new()
    };

    final_response.insert(METADATA_KEY.to_string(), metadata_response);

    (
        StatusCode::OK,
        axum::Json(serde_json::Value::Object(final_response)),
    )
}

async fn get_stream_schema_status() -> (usize, usize) {
    let r = STREAM_SCHEMAS.read().await;
    let stream_num = r.len();
    let stream_schema_num = r.values().fold(0, |acc, val| acc + val.len());

    drop(r);
    (stream_num, stream_schema_num)
}

#[cfg(feature = "enterprise")]
pub async fn redirect(
    cookies: CookieJar,
    headers: HeaderMap,
    real_ip: Option<Extension<RealIp>>,
    Query(query): Query<std::collections::HashMap<String, String>>,
) -> Response {
    use axum_extra::extract::cookie::{Cookie, SameSite};
    use common::meta::user::AuthTokens;
    use config::meta::user::UserRole;

    use crate::request::{LoginFailure, audit_login_failure};

    let mut audit_message = AuditMessage {
        login_ip: real_ip.map(|Extension(ip)| ip.0.to_string()),
        user_agent: crate::request::audit_user_agent(&headers),
        user_email: "".to_string(),
        org_id: "".to_string(),
        _timestamp: now_micros(),
        protocol: Protocol::Http,
        response_meta: ResponseMeta {
            http_method: "GET".to_string(),
            http_path: "/config/redirect".to_string(),
            http_body: "".to_string(),
            http_query_params: String::new(),
            http_response_code: 302,
            error_msg: None,
            trace_id: None,
        },
        delegated: None,
        fleet_id: None,
        target: None,
    };

    let state_cookie = cookies.get(LOGIN_STATE_COOKIE).map(|c| c.value());
    let state = match validate_login_state(query.get("state"), state_cookie).await {
        Ok(state) => state,
        Err(failure) => {
            let response = login_state_failure_response(failure, &get_config());
            let reason = match failure {
                LoginStateFailure::Invalid { .. } => LoginFailure::InvalidLoginState,
                LoginStateFailure::StoreFailure => LoginFailure::LoginStateStoreFailed,
            };
            audit_login_failure(audit_message, reason, response.status()).await;
            return response;
        }
    };
    let code = match query.get("code") {
        Some(code) => code,
        None => {
            return Response::builder()
                .status(StatusCode::BAD_REQUEST)
                .body(Body::from("no code in request"))
                .unwrap();
        }
    };
    let _ = openobserve_core::kv::delete(PKCE_STATE_ORG, state).await;

    match exchange_code(code).await {
        Ok(login_data) => {
            let access_token = login_data.access_token;
            let keys = get_dex_jwks().await;
            let token_ver = verify_decode_token(
                &access_token,
                &keys,
                &get_dex_config().client_id,
                true,
                true,
            );
            let id_token;
            let login_url = match token_ver {
                Ok(res) => {
                    audit_message.user_email = res.0.user_email.clone();
                    // check for service accounts , do not to allow login
                    if let Some(db_user) = db::user::get_user_by_email(&res.0.user_email).await
                        && db_user
                            .organizations
                            .iter()
                            .any(|org| org.role.eq(&UserRole::ServiceAccount))
                    {
                        return Response::builder()
                            .status(StatusCode::UNAUTHORIZED)
                            .header(header::CONTENT_TYPE, "application/json")
                            .body(Body::from("\"Service accounts are not allowed to login\""))
                            .unwrap();
                    }

                    // Check if email is allowed by domain management system
                    match o2_enterprise::enterprise::domain_management::is_email_allowed(
                        &res.0.user_email,
                    )
                    .await
                    {
                        Ok(allowed) => {
                            if !allowed {
                                audit_login_failure(
                                    audit_message,
                                    LoginFailure::LoginPolicyDenied,
                                    StatusCode::UNAUTHORIZED,
                                )
                                .await;
                                return Response::builder()
                                    .status(StatusCode::UNAUTHORIZED)
                                    .header(header::CONTENT_TYPE, "application/json")
                                    .body(Body::from("\"Unauthorized\""))
                                    .unwrap();
                            }
                        }
                        Err(e) => {
                            log::error!("Failed to check domain management: {e}");
                            // Fail open - allow access if domain management check fails
                            // This prevents system lockouts due to configuration errors
                        }
                    }

                    id_token = json::to_string(&json::json!({
                        "email": res.0.user_email,
                        "name": res.0.user_name,
                        "family_name": res.0.family_name,
                        "given_name": res.0.given_name,
                        "is_valid": res.0.is_valid,
                    }))
                    .unwrap();
                    let url_params = match process_token(res).await {
                        Ok(v) => v.map(|(new_user, pending_invites)| {
                            format!("&new_user_login={new_user}&pending_invites={pending_invites}")
                        }),
                        Err(e) => {
                            return Response::builder()
                                .status(StatusCode::UNAUTHORIZED)
                                .header(header::CONTENT_TYPE, "application/json")
                                .body(Body::from(e.to_string()))
                                .unwrap();
                        }
                    };
                    format!(
                        "{}#id_token={}.{}{}",
                        login_data.url,
                        ID_TOKEN_HEADER,
                        base64::encode(&id_token),
                        url_params.unwrap_or_default()
                    )
                }
                Err(e) => {
                    audit_login_failure(
                        audit_message,
                        LoginFailure::TokenValidationFailed,
                        StatusCode::UNAUTHORIZED,
                    )
                    .await;
                    return Response::builder()
                        .status(StatusCode::UNAUTHORIZED)
                        .header(header::CONTENT_TYPE, "application/json")
                        .body(Body::from(format!("\"{e}\"")))
                        .unwrap();
                }
            };

            // generate new UUID for access token & store token in DB
            let session_id = ider::uuid();

            if access_token.is_empty() {
                audit_login_failure(
                    audit_message,
                    LoginFailure::TokenValidationFailed,
                    StatusCode::UNAUTHORIZED,
                )
                .await;
                return Response::builder()
                    .status(StatusCode::UNAUTHORIZED)
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from("\"access token is empty\""))
                    .unwrap();
            }

            // store session_id in cluster co-ordinator
            if openobserve_core::session::set_session(&session_id, &access_token)
                .await
                .is_none()
            {
                log::error!(
                    "Failed to store session {} in cluster coordinator",
                    session_id
                );
            }

            let login_id = crate::request::ai::chats::bound_login_id(
                &ider::uuid(),
                &session_id,
                &login_data.refresh_token,
            );
            let access_token = format!("session {session_id}");

            let tokens = json::to_string(&AuthTokens {
                access_token,
                refresh_token: login_data.refresh_token,
                login_id: Some(login_id),
            })
            .unwrap();
            let cfg = get_config();
            let tokens = base64::encode(&tokens);

            let mut auth_cookie = Cookie::new("auth_tokens", tokens);
            auth_cookie.set_expires(
                time::OffsetDateTime::now_utc()
                    + time::Duration::seconds(db::password_policy::cookie_max_age_secs().await),
            );
            auth_cookie.set_http_only(true);
            auth_cookie.set_secure(cfg.auth.cookie_secure_only);
            auth_cookie.set_path("/");
            if cfg.auth.cookie_same_site_lax {
                auth_cookie.set_same_site(SameSite::Lax);
            } else {
                auth_cookie.set_same_site(SameSite::None);
            }
            log::info!("Redirecting user after processing token");

            audit_message._timestamp = now_micros();
            audit(audit_message).await;
            Response::builder()
                .status(StatusCode::FOUND)
                .header(header::LOCATION, login_url)
                .header(header::SET_COOKIE, auth_cookie.to_string())
                .header(
                    header::SET_COOKIE,
                    login_state_cookie("", 0, &cfg).to_string(),
                )
                .body(Body::empty())
                .unwrap()
        }
        Err(e) => {
            audit_login_failure(
                audit_message,
                LoginFailure::TokenExchangeFailed,
                StatusCode::UNAUTHORIZED,
            )
            .await;
            Response::builder()
                .status(StatusCode::UNAUTHORIZED)
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(format!("\"{e}\"")))
                .unwrap()
        }
    }
}

#[cfg(feature = "enterprise")]
pub async fn dex_login() -> impl IntoResponse {
    use o2_dex::meta::auth::PreLoginData;

    if block_feature_for_report_failure().await {
        return common::meta::http::HttpResponse::internal_error(
            "feature blocked due to usage reporting failure",
        );
    }

    let login_data: PreLoginData = get_dex_login();
    let state = login_data.state.clone();
    let saved = openobserve_core::kv::set(PKCE_STATE_ORG, &state, state.clone().into()).await;
    dex_login_saved_response(&login_data.url, &state, saved)
}

/// Binds the login `state` to this browser so `/config/redirect` rejects a code started elsewhere.
#[cfg(feature = "enterprise")]
pub fn with_login_state_cookie(mut resp: Response, state: &str) -> Response {
    let cookie = login_state_cookie(state, LOGIN_STATE_MAX_AGE_SECS, &get_config());
    match header::HeaderValue::from_str(&cookie.to_string()) {
        Ok(v) => {
            resp.headers_mut().append(header::SET_COOKIE, v);
        }
        Err(e) => log::error!("failed to set login state cookie: {e}"),
    }
    resp
}

#[cfg(feature = "enterprise")]
pub async fn refresh_token_with_dex(
    cookies: CookieJar,
    headers: HeaderMap,
    real_ip: Option<Extension<RealIp>>,
    Query(query): Query<std::collections::HashMap<String, String>>,
) -> Response {
    use axum_extra::extract::cookie::{Cookie, SameSite};

    if block_feature_for_report_failure().await {
        return Response::builder()
            .status(StatusCode::FORBIDDEN)
            .body(Body::from("feature blocked due to usage reporting failure"))
            .unwrap();
    }

    let query_string = query
        .iter()
        .map(|(k, v)| format!("{}={}", k, v))
        .collect::<Vec<_>>()
        .join("&");
    let mut audit_message = AuditMessage {
        login_ip: real_ip.map(|Extension(ip)| ip.0.to_string()),
        user_agent: crate::request::audit_user_agent(&headers),
        user_email: "".to_string(),
        org_id: "".to_string(),
        _timestamp: now_micros(),
        protocol: Protocol::Http,
        response_meta: ResponseMeta {
            http_method: "GET".to_string(),
            http_path: "/config/dex_refresh".to_string(),
            http_body: "".to_string(),
            http_query_params: query_string,
            http_response_code: 302,
            error_msg: None,
            trace_id: None,
        },
        delegated: None,
        fleet_id: None,
        target: None,
    };

    let (token, login, old_session) = if let Some(cookie) = cookies.get("auth_tokens") {
        let decoded_cookie = config::utils::base64::decode(cookie.value()).unwrap_or_default();
        let auth_tokens: AuthTokens = json::from_str(&decoded_cookie).unwrap_or_default();
        // Carried into the new cookie, so racing refreshes of one login still name the same login.
        let live = match auth_tokens.session_id() {
            Some(session_id) => openobserve_core::session::get_session(session_id)
                .await
                .is_some(),
            None => false,
        };
        let login = crate::request::ai::chats::cookie_login(&auth_tokens, live);
        // The old session stays until the refresh settles, so a racing sign-out can still find it.
        let old_session = auth_tokens.session_id().map(|id| (id.to_string(), live));

        (auth_tokens.refresh_token, login, old_session)
    } else {
        return Response::builder()
            .status(StatusCode::UNAUTHORIZED)
            .body(Body::empty())
            .unwrap();
    };

    // Exchange the refresh token for a new access token
    match refresh_token(&token).await {
        Ok((access_token, refresh_token_str)) => {
            // generate new UUID for access token & store token in DB
            let session_id = ider::uuid();

            if access_token.is_empty() {
                drop_refreshed_session(old_session.as_ref()).await;
                audit_message.response_meta.http_response_code = 400;
                audit_message._timestamp = now_micros();
                audit(audit_message).await;
                return Response::builder()
                    .status(StatusCode::UNAUTHORIZED)
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from("\"access token is empty\""))
                    .unwrap();
            }

            // Blocklist: a refresh must not resurrect a blocked user. Decode the freshly minted
            // access token; if the identity is blocked, deny WITHOUT minting a session and clear
            // the auth cookie, so the FE's 401 → /dex_refresh → retry loop terminates
            // at the login page.
            {
                let keys = get_dex_jwks().await;
                let refreshed_email = verify_decode_token(
                    &access_token,
                    &keys,
                    &get_dex_config().client_id,
                    false,
                    true,
                )
                .ok()
                .map(|ver| ver.0.user_email);
                let blocked = match &refreshed_email {
                    Some(email) => matches!(
                        o2_enterprise::enterprise::domain_management::evaluate_cached(email).await,
                        o2_enterprise::enterprise::domain_management::meta::AccessDecision::Deny
                    ),
                    None => false,
                };
                if blocked {
                    let email = refreshed_email.unwrap_or_default();
                    log::warn!("Blocked external identity denied at token refresh: {email}");
                    drop_refreshed_session(old_session.as_ref()).await;
                    audit_message.response_meta.http_response_code = 401;
                    audit_message._timestamp = now_micros();
                    audit(audit_message).await;
                    return signed_out_refresh_response().await;
                }
            }

            let login = login.unwrap_or_else(ider::uuid);
            let old = old_session.as_ref().map(|(id, live)| (id.as_str(), *live));
            if !rotate_session(&login, old, &session_id, &access_token).await {
                log::warn!("Session refresh refused: the login signed out or could not be locked");
                drop_refreshed_session(old_session.as_ref()).await;
                audit_message.response_meta.http_response_code = 401;
                audit_message._timestamp = now_micros();
                audit(audit_message).await;
                return signed_out_refresh_response().await;
            }
            let login_id =
                crate::request::ai::chats::bound_login_id(&login, &session_id, &refresh_token_str);
            let access_token = format!("session {session_id}");

            let tokens = json::to_string(&AuthTokens {
                access_token,
                refresh_token: refresh_token_str,
                login_id: Some(login_id),
            })
            .unwrap();
            let conf = get_config();
            let tokens = base64::encode(&tokens);

            let mut auth_cookie = Cookie::new("auth_tokens", tokens);
            auth_cookie.set_expires(
                time::OffsetDateTime::now_utc()
                    + time::Duration::seconds(db::password_policy::cookie_max_age_secs().await),
            );
            auth_cookie.set_http_only(true);
            auth_cookie.set_secure(conf.auth.cookie_secure_only);
            auth_cookie.set_path("/");
            if conf.auth.cookie_same_site_lax {
                auth_cookie.set_same_site(SameSite::Lax);
            } else {
                auth_cookie.set_same_site(SameSite::None);
            }

            Response::builder()
                .status(StatusCode::OK)
                .header(header::SET_COOKIE, auth_cookie.to_string())
                .body(Body::empty())
                .unwrap()
        }
        Err(_) => {
            drop_refreshed_session(old_session.as_ref()).await;
            let conf = get_config();
            let tokens = json::to_string(&AuthTokens::default()).unwrap();
            let tokens = base64::encode(&tokens);

            let mut auth_cookie = Cookie::new("auth_tokens", tokens);
            auth_cookie.set_expires(
                time::OffsetDateTime::now_utc()
                    + time::Duration::seconds(db::password_policy::cookie_max_age_secs().await),
            );
            auth_cookie.set_http_only(true);
            auth_cookie.set_secure(conf.auth.cookie_secure_only);
            auth_cookie.set_path("/");
            if conf.auth.cookie_same_site_lax {
                auth_cookie.set_same_site(SameSite::Lax);
            } else {
                auth_cookie.set_same_site(SameSite::None);
            }

            Response::builder()
                .status(StatusCode::UNAUTHORIZED)
                .header(header::LOCATION, "/")
                .header(header::SET_COOKIE, auth_cookie.to_string())
                .body(Body::empty())
                .unwrap()
        }
    }
}

/// Stores the refreshed session; false, minting nothing, when a sign-out took the old one
/// meanwhile or the login's lock cannot be taken.
#[cfg(feature = "enterprise")]
async fn rotate_session(
    login: &str,
    old: Option<(&str, bool)>,
    new_session: &str,
    access_token: &str,
) -> bool {
    let rotated = under_login_lock(login, async {
        let current = match old {
            Some((id, _)) => openobserve_core::session::get_session(id).await,
            None => None,
        };
        if !refresh_may_mint(old.map(|(_, live)| live), current.is_some()) {
            return false;
        }
        if openobserve_core::session::set_session(new_session, access_token)
            .await
            .is_none()
        {
            log::error!("Failed to store session {new_session} in cluster coordinator");
        }
        if let (Some((id, _)), Some(token)) = (old, current) {
            openobserve_core::session::retire_session(
                id,
                &token,
                new_session,
                ROTATED_SESSION_GRACE_MICROS,
            )
            .await;
        }
        true
    })
    .await;
    rotated == Some(true)
}

/// A refresh whose old session was live when it began may only mint while that session still is.
#[cfg(feature = "enterprise")]
fn refresh_may_mint(old_was_live: Option<bool>, old_is_live: bool) -> bool {
    old_was_live != Some(true) || old_is_live
}

/// Runs `work` while holding the login's lock, so a refresh and a sign-out of it never interleave;
/// None, running nothing, when the cluster lock cannot be taken.
#[cfg(feature = "enterprise")]
async fn under_login_lock<T>(login: &str, work: impl std::future::Future<Output = T>) -> Option<T> {
    let node = LoginMutex::of(login);
    let _held = node.mutex.lock().await;
    let key = format!("/auth/login/{login}");
    let locker = match infra::dist_lock::lock(&key, 0).await {
        Ok(locker) => locker,
        Err(e) => {
            log::warn!("[AUTH] cannot lock a login for its session refresh or sign-out: {e}");
            return None;
        }
    };
    let out = work.await;
    if let Err(e) = infra::dist_lock::unlock(&locker).await {
        log::warn!("[AUTH] cannot unlock a login after its session refresh or sign-out: {e}");
    }
    Some(out)
}

/// Ends the session a failed refresh came with, as a refresh that succeeds retires it.
#[cfg(feature = "enterprise")]
async fn drop_refreshed_session(old_session: Option<&(String, bool)>) {
    if let Some((id, _)) = old_session {
        openobserve_core::session::remove_session(id).await;
    }
}

/// A 401 that clears the auth cookie, so the refresh-and-retry loop ends at the login page.
#[cfg(feature = "enterprise")]
async fn signed_out_refresh_response() -> Response {
    let conf = get_config();
    let cleared = base64::encode(&json::to_string(&AuthTokens::default()).unwrap());
    let mut auth_cookie = Cookie::new("auth_tokens", cleared);
    auth_cookie.set_expires(
        time::OffsetDateTime::now_utc()
            + time::Duration::seconds(db::password_policy::cookie_max_age_secs().await),
    );
    auth_cookie.set_http_only(true);
    auth_cookie.set_secure(conf.auth.cookie_secure_only);
    auth_cookie.set_path("/");
    if conf.auth.cookie_same_site_lax {
        auth_cookie.set_same_site(SameSite::Lax);
    } else {
        auth_cookie.set_same_site(SameSite::None);
    }
    Response::builder()
        .status(StatusCode::UNAUTHORIZED)
        .header(header::SET_COOKIE, auth_cookie.to_string())
        .body(Body::empty())
        .unwrap()
}

/// Removes a signed-out session and the sessions refreshed from it; a live one first signs its
/// login out, under the login's lock so a racing refresh cannot revive it.
async fn sign_out_session(tokens: &AuthTokens, session_id: &str) {
    #[cfg(feature = "enterprise")]
    if let Some(login) = crate::request::ai::chats::cookie_login(tokens, true) {
        let locked = under_login_lock(&login, end_signed_out_session(&login, session_id)).await;
        // A sign-out never fails; without the lock it still ends what it can find.
        if locked.is_none() {
            end_signed_out_session(&login, session_id).await;
        }
        return;
    }
    #[cfg(not(feature = "enterprise"))]
    let _ = tokens;
    openobserve_core::session::remove_session(session_id).await;
}

#[cfg(feature = "enterprise")]
async fn end_signed_out_session(login: &str, session_id: &str) {
    if openobserve_core::session::get_session(session_id)
        .await
        .is_some()
    {
        o2_enterprise::enterprise::ai::chat::lease::cancel_auth_session(login).await;
    }
    openobserve_core::session::remove_session_and_successors(session_id).await;
}

/// `max_age_secs` is passed in rather than read here: the policy read is async and this is not, and
/// logout builds two cookies from the one answer.
fn prepare_empty_cookie<'a, T: Serialize + ?Sized>(
    cookie_name: &'a str,
    token_struct: &T,
    conf: &Arc<Config>,
    max_age_secs: i64,
) -> Cookie<'a> {
    let tokens = json::to_string(token_struct).unwrap();
    let tokens = base64::encode(&tokens);
    let mut auth_cookie = Cookie::new(cookie_name, tokens);
    auth_cookie.set_max_age(time::Duration::seconds(max_age_secs));
    auth_cookie.set_http_only(true);
    auth_cookie.set_secure(conf.auth.cookie_secure_only);
    auth_cookie.set_path("/");
    if conf.auth.cookie_same_site_lax {
        auth_cookie.set_same_site(SameSite::Lax);
    } else {
        auth_cookie.set_same_site(SameSite::None);
    }
    auth_cookie
}

#[cfg(feature = "enterprise")]
fn login_state_cookie(state: &str, max_age_secs: i64, conf: &Config) -> Cookie<'static> {
    let mut cookie = Cookie::new(LOGIN_STATE_COOKIE, state.to_string());
    cookie.set_max_age(time::Duration::seconds(max_age_secs));
    cookie.set_http_only(true);
    cookie.set_secure(conf.auth.cookie_secure_only);
    cookie.set_path("/");
    // Must ride the top-level GET back from dex, so never Strict.
    if conf.auth.cookie_same_site_lax {
        cookie.set_same_site(SameSite::Lax);
    } else {
        cookie.set_same_site(SameSite::None);
    }
    cookie
}

#[cfg(feature = "enterprise")]
fn login_state_matches(cookie: Option<&str>, state: &str) -> bool {
    let Some(cookie) = cookie else {
        return false;
    };
    if cookie.is_empty() || cookie.len() != state.len() {
        return false;
    }
    cookie
        .bytes()
        .zip(state.bytes())
        .fold(0u8, |acc, (a, b)| acc | (a ^ b))
        == 0
}

#[cfg(feature = "enterprise")]
fn classify_login_state(
    state: Option<&str>,
    cookie: Option<&str>,
    saved: Result<Option<&[u8]>, ()>,
) -> Result<(), LoginStateFailure> {
    let Some(state) = state else {
        return Err(LoginStateFailure::Invalid {
            clear_cookie: false,
        });
    };
    if !login_state_matches(cookie, state) {
        return Err(LoginStateFailure::Invalid {
            clear_cookie: false,
        });
    }
    match saved {
        Ok(Some(value)) if value == state.as_bytes() => Ok(()),
        Ok(None) => Err(LoginStateFailure::Invalid { clear_cookie: true }),
        Ok(Some(_)) => Err(LoginStateFailure::Invalid {
            clear_cookie: false,
        }),
        Err(()) => Err(LoginStateFailure::StoreFailure),
    }
}

#[cfg(feature = "enterprise")]
fn login_state_failure_response(failure: LoginStateFailure, conf: &Config) -> Response {
    match failure {
        LoginStateFailure::Invalid { clear_cookie } => {
            let location = format!(
                "{}{}/web/login",
                conf.common.web_url.trim_end_matches('/'),
                conf.common.base_uri.trim_end_matches('/')
            );
            let mut response = Response::builder()
                .status(StatusCode::FOUND)
                .header(header::LOCATION, location);
            if clear_cookie {
                response = response.header(
                    header::SET_COOKIE,
                    login_state_cookie("", 0, conf).to_string(),
                );
            }
            response.body(Body::empty()).unwrap()
        }
        LoginStateFailure::StoreFailure => Response::builder()
            .status(StatusCode::SERVICE_UNAVAILABLE)
            .body(Body::from("login state unavailable"))
            .unwrap(),
    }
}

#[cfg(feature = "enterprise")]
fn dex_login_saved_response(url: &str, state: &str, saved: Result<(), anyhow::Error>) -> Response {
    match saved {
        Ok(()) => with_login_state_cookie(common::meta::http::HttpResponse::json(url), state),
        Err(error) => {
            log::error!("failed to save login state: {error}");
            Response::builder()
                .status(StatusCode::SERVICE_UNAVAILABLE)
                .body(Body::from("login state unavailable"))
                .unwrap()
        }
    }
}

#[cfg(feature = "enterprise")]
async fn validate_login_state<'a>(
    state: Option<&'a String>,
    cookie: Option<&str>,
) -> Result<&'a str, LoginStateFailure> {
    let Some(state) = state else {
        return Err(LoginStateFailure::Invalid {
            clear_cookie: false,
        });
    };
    if !login_state_matches(cookie, state) {
        return Err(LoginStateFailure::Invalid {
            clear_cookie: false,
        });
    }
    let saved = openobserve_core::kv::get_optional(PKCE_STATE_ORG, state)
        .await
        .map_err(|error| {
            log::error!("failed to load login state: {error}");
        });
    classify_login_state(
        Some(state),
        cookie,
        saved.as_ref().map(|value| value.as_deref()).map_err(|_| ()),
    )?;
    Ok(state)
}

pub async fn logout(
    cookies: CookieJar,
    #[cfg(feature = "enterprise")] headers: axum::http::HeaderMap,
    #[cfg(feature = "enterprise")] real_ip: Option<Extension<RealIp>>,
) -> Response {
    // remove the session
    let conf = get_config();

    #[cfg(feature = "enterprise")]
    let auth_str = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();

    // Only get the user email from the auth_str, no need to check for permissions and others
    #[cfg(feature = "enterprise")]
    let user_email = get_user_email_from_auth_str(&auth_str).await;

    if let Some(cookie) = cookies.get("auth_tokens") {
        let val = config::utils::base64::decode_raw(cookie.value()).unwrap_or_default();
        let auth_tokens: AuthTokens =
            json::from_str(std::str::from_utf8(&val).unwrap_or_default()).unwrap_or_default();
        if let Some(session_id) = auth_tokens.session_id() {
            sign_out_session(&auth_tokens, session_id).await;
        }
    };
    let max_age_secs = db::password_policy::cookie_max_age_secs().await;
    let auth_cookie =
        prepare_empty_cookie("auth_tokens", &AuthTokens::default(), &conf, max_age_secs);
    let auth_ext_cookie =
        prepare_empty_cookie("auth_ext", &AuthTokensExt::default(), &conf, max_age_secs);

    #[cfg(feature = "enterprise")]
    if let Some(user_email) = user_email {
        audit(AuditMessage {
            login_ip: real_ip.map(|Extension(ip)| ip.0.to_string()),
            user_agent: crate::request::audit_user_agent(&headers),
            user_email,
            org_id: "".to_string(),
            _timestamp: now_micros(),
            protocol: Protocol::Http,
            response_meta: ResponseMeta {
                http_method: "GET".to_string(),
                http_path: "/config/logout".to_string(),
                http_query_params: "".to_string(),
                http_body: "".to_string(),
                http_response_code: 200,
                error_msg: None,
                trace_id: None,
            },
            delegated: None,
            fleet_id: None,
            target: None,
        })
        .await;
    }

    Response::builder()
        .status(StatusCode::OK)
        .header(header::LOCATION, "/")
        .header(header::SET_COOKIE, auth_cookie.to_string())
        .header(header::SET_COOKIE, auth_ext_cookie.to_string())
        .body(Body::empty())
        .unwrap()
}

pub async fn enable_node(
    Query(query): Query<std::collections::HashMap<String, String>>,
) -> Response {
    let node_id = LOCAL_NODE.uuid.clone();
    let Some(mut node) = cluster::get_node_by_uuid(&node_id).await else {
        return MetaHttpResponse::not_found("node not found");
    };

    let enable = match query.get("value").and_then(|v| v.parse::<bool>().ok()) {
        Some(v) => v,
        None => {
            return MetaHttpResponse::bad_request(
                "invalid or missing 'value' query parameter (expected true or false)",
            );
        }
    };
    node.scheduled = enable;
    if !node.scheduled {
        // release all the searching files
        common::infra::wal::clean_lock_files();

        #[cfg(feature = "enterprise")]
        {
            log::info!("[NODE] Disabling node, initiating graceful drain");

            // If this is an ingester node, set draining mode and flush
            if LOCAL_NODE.is_ingester() {
                // Flush memory to WAL
                if let Err(e) = ingester::flush_all().await {
                    log::error!("[NODE] Error flushing ingester during disable: {e}");
                    return MetaHttpResponse::internal_error(e);
                }
                // Set draining flag to trigger immediate S3 upload after flush memory to disk
                o2_enterprise::enterprise::drain::set_draining(true);
                log::info!("[NODE] Ingester flushed successfully, S3 upload will be prioritized");
            }
        }
    } else {
        #[cfg(feature = "enterprise")]
        {
            // Re-enabling the node
            if LOCAL_NODE.is_ingester() {
                o2_enterprise::enterprise::drain::set_draining(false);
            }
        }
    }
    match common::infra::cluster::update_local_node(&node).await {
        Ok(_) => MetaHttpResponse::json(true),
        Err(e) => MetaHttpResponse::internal_error(e),
    }
}

pub async fn flush_node() -> Response {
    if !LOCAL_NODE.is_ingester() {
        return MetaHttpResponse::not_found("local node is not an ingester");
    };

    // release all the searching files
    common::infra::wal::clean_lock_files();

    match ingester::flush_all().await {
        Ok(_) => MetaHttpResponse::json(true),
        Err(e) => MetaHttpResponse::internal_error(e),
    }
}

#[cfg(feature = "enterprise")]
pub async fn drain_status() -> Response {
    let is_ingester = LOCAL_NODE.is_ingester();
    let response = o2_enterprise::enterprise::drain::get_drain_status(is_ingester);
    MetaHttpResponse::json(response)
}

pub async fn list_node() -> Response {
    let nodes = cluster::get_cached_nodes(|_| true).await;
    MetaHttpResponse::json(nodes)
}

pub async fn node_metrics() -> Response {
    let metrics = config::utils::sysinfo::get_node_metrics();
    MetaHttpResponse::json(metrics)
}

pub async fn consistent_hash(axum::Json(body): axum::Json<HashFileRequest>) -> Response {
    let mut ret = HashFileResponse::default();
    for file in body.files.iter() {
        let mut nodes = hashbrown::HashMap::new();
        nodes.insert(
            "querier_interactive".to_string(),
            cluster::get_node_from_consistent_hash(
                file,
                &Role::Querier,
                Some(RoleGroup::Interactive),
            )
            .await
            .unwrap_or_default(),
        );
        nodes.insert(
            "querier_background".to_string(),
            cluster::get_node_from_consistent_hash(
                file,
                &Role::Querier,
                Some(RoleGroup::Background),
            )
            .await
            .unwrap_or_default(),
        );
        ret.files.insert(file.clone(), nodes);
    }
    MetaHttpResponse::json(ret)
}

pub async fn refresh_nodes_list() -> Response {
    match cluster::cache_node_list().await {
        Ok(node_ids) => MetaHttpResponse::json(node_ids),
        Err(e) => {
            log::error!("[CLUSTER] refresh_node_list failed: {e}");
            MetaHttpResponse::internal_error(e.to_string())
        }
    }
}

pub async fn refresh_user_sessions() -> Response {
    let _ = db::session::cache().await.map_err(|e| {
        log::error!("[CLUSTER] refresh_user_sessions failed: {e}");
        e
    });
    MetaHttpResponse::json("user sessions refreshed")
}

// List of all available cache modules
const CACHE_MODULES: &[&str] = &[
    "schema",
    "organization",
    "user",
    "session",
    "functions",
    "pipeline",
    "alerts",
    "destinations",
    "templates",
    "short_url",
    "realtime_triggers",
    "org_users",
    "compact_retention",
    "downtimes",
];

// Helper function to reload cache for a specific module
async fn reload_module_cache(module: &str) -> Result<(), anyhow::Error> {
    match module {
        "schema" => db::schema::cache().await,
        "organization" => db::organization::cache().await,
        "user" => db::user::cache().await,
        "session" => db::session::cache().await,
        "functions" => openobserve_core::functions_cache::cache().await,
        "pipeline" => openobserve_core::pipeline::db::cache(wait_for_initialization).await,
        "alerts" => db::alerts::alert::cache().await,
        "destinations" => db::alerts::destinations::cache().await,
        "templates" => db::alerts::templates::cache().await,
        "short_url" => db::short_url::cache().await,
        "realtime_triggers" => db::alerts::realtime_triggers::cache().await,
        "org_users" => db::org_users::cache().await,
        "org_ingestion_tokens" => db::org_ingestion_tokens::cache().await,
        "compact_retention" => db::compact::retention::cache().await,
        "downtimes" => {
            reload_downtimes(enterprise_value!(false, get_o2_config().downtimes.enabled)).await
        }
        _ => Err(anyhow::anyhow!("unsupported module")),
    }
}

/// `all` lists downtimes only with the flag on, so the reply and total match main otherwise.
fn all_cache_modules(downtimes_enabled: bool) -> Vec<&'static str> {
    CACHE_MODULES
        .iter()
        .copied()
        .filter(|module| downtimes_enabled || *module != "downtimes")
        .collect()
}

/// With the flag off the cache stays empty, so no evaluation or SLO pass reads a downtime.
async fn reload_downtimes(enabled: bool) -> Result<(), anyhow::Error> {
    if enabled {
        db::downtimes::cache().await
    } else {
        Ok(())
    }
}

pub async fn cache_reload(
    Query(query): Query<std::collections::HashMap<String, String>>,
) -> Response {
    let modules_str = match query.get("module") {
        Some(m) => m,
        None => {
            return MetaHttpResponse::bad_request(
                "missing 'module' query parameter (e.g., ?module=schema,user,functions or ?module=all)",
            );
        }
    };

    let mut modules: Vec<&str> = modules_str.split(',').map(|s| s.trim()).collect();
    if modules.is_empty() {
        return MetaHttpResponse::bad_request("module parameter cannot be empty");
    }

    // Expand "all" to all available modules
    if modules.contains(&"all") {
        let downtimes_enabled = enterprise_value!(false, get_o2_config().downtimes.enabled);
        modules = all_cache_modules(downtimes_enabled);
    }

    let total_modules = modules.len();
    let mut results: std::collections::HashMap<String, String> = std::collections::HashMap::new();
    let mut success_count = 0;
    let mut failed_count = 0;

    for module in modules {
        match reload_module_cache(module).await {
            Ok(_) => {
                results.insert(module.to_string(), "success".to_string());
                success_count += 1;
                log::info!("[CACHE_RELOAD] Successfully reloaded cache for module: {module}",);
            }
            Err(e) => {
                let error_msg = format!("failed: {}", e);
                results.insert(module.to_string(), error_msg.clone());
                failed_count += 1;
                log::error!("[CACHE_RELOAD] Failed to reload cache for module {module}: {e}",);
            }
        }
    }

    let status = if failed_count == 0 {
        "success"
    } else if success_count > 0 {
        "partial"
    } else {
        "failed"
    };

    let response = json::json!({
        "status": status,
        "results": results,
        "summary": {
            "total": total_modules,
            "success": success_count,
            "failed": failed_count,
        }
    });

    MetaHttpResponse::json(response)
}

#[cfg(test)]
mod tests {
    use arrow_schema::Schema;
    use serde_json;

    use super::*;

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_a_refresh_mints_nothing_once_a_sign_out_took_its_live_session() {
        assert!(refresh_may_mint(Some(true), true));
        assert!(!refresh_may_mint(Some(true), false));
        // An expired session proved no login, so neither does its absence now.
        assert!(refresh_may_mint(Some(false), false));
        assert!(refresh_may_mint(None, false));
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_a_sign_out_waits_for_a_refresh_of_the_same_login() {
        use std::sync::{
            Arc,
            atomic::{AtomicBool, Ordering},
        };
        let rotating = Arc::new(AtomicBool::new(false));
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let refresh = {
            let rotating = rotating.clone();
            tokio::spawn(async move {
                under_login_lock("login-a", async {
                    rotating.store(true, Ordering::SeqCst);
                    let _ = started_tx.send(());
                    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                    rotating.store(false, Ordering::SeqCst);
                })
                .await;
            })
        };
        started_rx.await.unwrap();
        let overlapped =
            under_login_lock("login-a", async { rotating.load(Ordering::SeqCst) }).await;
        refresh.await.unwrap();
        assert_eq!(
            overlapped,
            Some(false),
            "a sign-out ran inside a refresh of its login"
        );
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_a_slow_login_does_not_hold_up_another_login() {
        let (a, b) = (
            format!("login-{}", ider::uuid()),
            format!("login-{}", ider::uuid()),
        );
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel::<()>();
        let slow = {
            let a = a.clone();
            tokio::spawn(async move {
                under_login_lock(&a, async {
                    let _ = started_tx.send(());
                    let _ = release_rx.await;
                })
                .await
            })
        };
        started_rx.await.unwrap();
        let other = under_login_lock(&b, async {});
        let ran = tokio::time::timeout(std::time::Duration::from_secs(2), other).await;
        assert_eq!(ran, Ok(Some(())), "a login waited on another login's lock");
        release_tx.send(()).unwrap();
        slow.await.unwrap();
        let locks = LOGIN_LOCKS.lock().unwrap();
        assert!(!locks.contains_key(&a) && !locks.contains_key(&b));
    }

    #[cfg(feature = "enterprise")]
    async fn session_store() -> bool {
        static ONCE: tokio::sync::OnceCell<()> = tokio::sync::OnceCell::const_new();
        if std::env::var("ZO_META_STORE").is_err() {
            eprintln!("skipped: needs the meta store CI configures through ZO_META_STORE");
            return false;
        }
        ONCE.get_or_init(|| async {
            std::fs::create_dir_all(&config::get_config().common.data_db_dir).expect("db dir");
            infra::db_init().await.expect("meta store");
            infra::table::migrate().await.expect("migrations");
        })
        .await;
        true
    }

    #[cfg(feature = "enterprise")]
    fn signed_in(session_id: &str, login: &str) -> AuthTokens {
        AuthTokens {
            access_token: format!("session {session_id}"),
            refresh_token: "refresh-1".to_string(),
            login_id: Some(crate::request::ai::chats::bound_login_id(
                login,
                session_id,
                "refresh-1",
            )),
        }
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_a_sign_out_with_the_old_cookie_after_a_refresh_ends_the_new_session() {
        use openobserve_core::session::{get_session, set_session};
        if !session_store().await {
            return;
        }
        let (login, old, new) = (ider::uuid(), ider::uuid(), ider::uuid());
        set_session(&old, "token-old").await.unwrap();
        assert!(rotate_session(&login, Some((old.as_str(), true)), &new, "token-new").await);
        assert!(
            get_session(&old).await.is_some(),
            "the old session lost its grace"
        );
        sign_out_session(&signed_in(&old, &login), &old).await;
        assert!(get_session(&old).await.is_none());
        assert!(
            get_session(&new).await.is_none(),
            "the refreshed session outlived the sign-out"
        );
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_a_refresh_after_a_sign_out_mints_no_session() {
        use openobserve_core::session::{get_session, set_session};
        if !session_store().await {
            return;
        }
        let (login, old, new) = (ider::uuid(), ider::uuid(), ider::uuid());
        set_session(&old, "token-old").await.unwrap();
        sign_out_session(&signed_in(&old, &login), &old).await;
        assert!(!rotate_session(&login, Some((old.as_str(), true)), &new, "token-new").await);
        assert!(
            get_session(&new).await.is_none(),
            "a signed-out login was refreshed"
        );
    }

    #[cfg(not(feature = "enterprise"))]
    #[test]
    fn oss_never_reports_the_search_inspector_enabled() {
        assert!(!search_inspector_for_edition(true));
    }

    #[test]
    fn with_downtimes_off_all_names_the_modules_main_names() {
        assert!(!all_cache_modules(false).contains(&"downtimes"));
        assert_eq!(all_cache_modules(false).len(), CACHE_MODULES.len() - 1);
        assert!(all_cache_modules(true).contains(&"downtimes"));
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn with_downtimes_off_a_cache_reload_loads_no_downtime() {
        use config::meta::folder::{DEFAULT_FOLDER, Folder, FolderType};
        crate::request::security::tests::meta_store().await;
        // Other tests fill the process-wide cache, so only this test's own org is asked about.
        let org = format!("reload_off_{}", config::utils::time::now_micros());
        let folder = Folder {
            folder_id: DEFAULT_FOLDER.to_string(),
            name: DEFAULT_FOLDER.to_string(),
            description: String::new(),
            icon: None,
        };
        infra::table::folders::get_or_create(&org, folder, FolderType::Downtimes)
            .await
            .unwrap();
        let row: config::meta::downtimes::Downtime = serde_json::from_value(serde_json::json!({
            "id": org, "org": org, "name": "stored", "targets": [],
            "schedule": { "repeat": "none", "starts_at": 0, "timezone": "UTC", "duration_secs": 60 },
            "created_by": "root@example.com", "created_at": 0,
            "updated_by": "root@example.com", "updated_at": 0
        }))
        .unwrap();
        infra::table::downtimes::put_with(infra::db::get_orm_client_rw().await, &row)
            .await
            .unwrap();
        reload_downtimes(false).await.unwrap();
        assert!(db::downtimes::list_cached(&org).is_empty());
    }

    #[test]
    fn rca_is_enabled_only_with_incidents_rca_ai_and_an_agent_target() {
        let on: Vec<_> = (0..16u8)
            .map(|bits| (bits & 1 != 0, bits & 2 != 0, bits & 4 != 0, bits & 8 != 0))
            .filter(|&(incidents, rca, ai, target)| rca_enabled_for(incidents, rca, ai, target))
            .collect();
        assert_eq!(on, vec![(true, true, true, true)]);
    }

    #[test]
    fn test_healthz_response_different_status() {
        let response = HealthzResponse {
            status: "not ok".to_string(),
        };

        let json = serde_json::to_string(&response).unwrap();
        assert!(json.contains("\"status\":\"not ok\""));
    }

    #[test]
    fn test_rum_serialization() {
        let rum = Rum {
            enabled: true,
            client_token: "test_token".to_string(),
            application_id: "test_app".to_string(),
            site: "test_site".to_string(),
            service: "test_service".to_string(),
            env: "test_env".to_string(),
            version: "1.0.0".to_string(),
            organization_identifier: "test_org".to_string(),
            api_version: "v1".to_string(),
            insecure_http: false,
        };

        let json = serde_json::to_string(&rum).unwrap();
        assert!(json.contains("\"enabled\":true"));
        assert!(json.contains("\"client_token\":\"test_token\""));
        assert!(json.contains("\"application_id\":\"test_app\""));
        assert!(json.contains("\"insecure_http\":false"));
    }

    #[test]
    fn test_rum_serialization_disabled() {
        let rum = Rum {
            enabled: false,
            client_token: "".to_string(),
            application_id: "".to_string(),
            site: "".to_string(),
            service: "".to_string(),
            env: "".to_string(),
            version: "".to_string(),
            organization_identifier: "".to_string(),
            api_version: "".to_string(),
            insecure_http: true,
        };

        let json = serde_json::to_string(&rum).unwrap();
        assert!(json.contains("\"enabled\":false"));
        assert!(json.contains("\"insecure_http\":true"));
    }

    #[test]
    fn test_rum_with_special_characters() {
        let rum = Rum {
            enabled: true,
            client_token: "token_with_special_chars!@#$%".to_string(),
            application_id: "app-id.with.dots".to_string(),
            site: "site with spaces".to_string(),
            service: "service/with/slashes".to_string(),
            env: "env_with_underscores".to_string(),
            version: "1.0.0-beta+build.1".to_string(),
            organization_identifier: "org-123-test".to_string(),
            api_version: "v2.1".to_string(),
            insecure_http: false,
        };

        let json = serde_json::to_string(&rum).unwrap();
        assert!(json.contains("token_with_special_chars!@#$%"));
        assert!(json.contains("app-id.with.dots"));
        assert!(json.contains("site with spaces"));
        assert!(json.contains("service/with/slashes"));
        assert!(json.contains("1.0.0-beta+build.1"));
    }

    #[test]
    fn test_prepare_empty_cookie_basic() {
        use std::sync::Arc;

        use serde::Serialize;

        #[derive(Serialize)]
        struct TestToken {
            value: String,
        }

        let test_token = TestToken {
            value: "test_value".to_string(),
        };

        let config = Arc::new(Config::default());
        let cookie = prepare_empty_cookie(
            "test_cookie",
            &test_token,
            &config,
            config.auth.cookie_max_age,
        );
        let cookie_str = cookie.to_string();

        assert!(cookie_str.starts_with("test_cookie="));
        assert!(cookie_str.contains("Path=/"));
        assert!(cookie_str.contains("HttpOnly"));
    }

    #[test]
    fn test_prepare_empty_cookie_security_settings() {
        use std::sync::Arc;

        use serde::Serialize;

        #[derive(Serialize)]
        struct EmptyToken {}

        let empty_token = EmptyToken {};
        let config = Arc::new(Config::default());
        let cookie = prepare_empty_cookie(
            "auth_cookie",
            &empty_token,
            &config,
            config.auth.cookie_max_age,
        );
        let cookie_str = cookie.to_string();

        assert!(cookie_str.contains("HttpOnly"));
        assert!(cookie_str.contains("Path=/"));
        assert!(cookie_str.contains("Max-Age="));
    }

    #[test]
    fn test_prepare_empty_cookie_different_names() {
        use std::sync::Arc;

        use serde::Serialize;

        #[derive(Serialize)]
        struct TestData {
            id: i32,
        }

        let test_data = TestData { id: 42 };
        let config = Arc::new(Config::default());

        let cookie1 =
            prepare_empty_cookie("cookie1", &test_data, &config, config.auth.cookie_max_age);
        let cookie2 =
            prepare_empty_cookie("cookie2", &test_data, &config, config.auth.cookie_max_age);
        let cookie1_str = cookie1.to_string();
        let cookie2_str = cookie2.to_string();

        assert!(cookie1_str.starts_with("cookie1="));
        assert!(cookie2_str.starts_with("cookie2="));
    }

    #[tokio::test]
    async fn test_get_stream_schema_status_empty() {
        let mut w = STREAM_SCHEMAS.write().await;
        w.insert("test".to_string(), vec![(1, Schema::empty())]);
        drop(w);
        let (stream_num, stream_schema_num) = get_stream_schema_status().await;
        assert!(stream_num > 0);
        assert!(stream_schema_num > 0);
    }

    #[test]
    fn test_rum_deserialization() {
        let json = r#"{
            "enabled": true,
            "client_token": "token123",
            "application_id": "app123",
            "site": "site123",
            "service": "service123",
            "env": "prod",
            "version": "2.0.0",
            "organization_identifier": "org123",
            "api_version": "v2",
            "insecure_http": true
        }"#;

        let rum: Rum = serde_json::from_str(json).unwrap();
        assert!(rum.enabled);
        assert_eq!(rum.client_token, "token123");
        assert_eq!(rum.application_id, "app123");
        assert!(rum.insecure_http);
    }

    #[test]
    fn test_rum_round_trip_serialization() {
        let original = Rum {
            enabled: false,
            client_token: "round_trip_token".to_string(),
            application_id: "round_trip_app".to_string(),
            site: "round_trip_site".to_string(),
            service: "round_trip_service".to_string(),
            env: "staging".to_string(),
            version: "0.1.0".to_string(),
            organization_identifier: "round_trip_org".to_string(),
            api_version: "v1.5".to_string(),
            insecure_http: false,
        };

        let json = serde_json::to_string(&original).unwrap();
        let deserialized: Rum = serde_json::from_str(&json).unwrap();

        assert_eq!(original.enabled, deserialized.enabled);
        assert_eq!(original.client_token, deserialized.client_token);
        assert_eq!(original.application_id, deserialized.application_id);
        assert_eq!(original.site, deserialized.site);
        assert_eq!(original.service, deserialized.service);
        assert_eq!(original.env, deserialized.env);
        assert_eq!(original.version, deserialized.version);
        assert_eq!(
            original.organization_identifier,
            deserialized.organization_identifier
        );
        assert_eq!(original.api_version, deserialized.api_version);
        assert_eq!(original.insecure_http, deserialized.insecure_http);
    }

    #[test]
    fn test_healthz_response_round_trip_serialization() {
        let original = HealthzResponse {
            status: "healthy".to_string(),
        };

        let json = serde_json::to_string(&original).unwrap();
        let deserialized: HealthzResponse = serde_json::from_str(&json).unwrap();

        assert_eq!(original.status, deserialized.status);
    }

    #[test]
    fn test_prepare_empty_cookie_with_complex_data() {
        use std::sync::Arc;

        use serde::Serialize;

        #[derive(Serialize)]
        struct ComplexData {
            nested: NestedData,
            array: Vec<String>,
            flag: bool,
        }

        #[derive(Serialize)]
        struct NestedData {
            id: u64,
            name: String,
        }

        let complex_data = ComplexData {
            nested: NestedData {
                id: 12345,
                name: "test_nested".to_string(),
            },
            array: vec!["item1".to_string(), "item2".to_string()],
            flag: true,
        };

        let config = Arc::new(Config::default());
        let cookie = prepare_empty_cookie(
            "complex_cookie",
            &complex_data,
            &config,
            config.auth.cookie_max_age,
        );

        assert_eq!(cookie.name(), "complex_cookie");
        assert!(!cookie.value().is_empty());

        // Verify the cookie value is base64 encoded JSON
        let decoded_str = base64::decode(cookie.value()).unwrap();
        let json_str = decoded_str;
        let parsed: serde_json::Value = serde_json::from_str(&json_str).unwrap();

        assert_eq!(parsed["nested"]["id"], 12345);
        assert_eq!(parsed["nested"]["name"], "test_nested");
        assert_eq!(parsed["flag"], true);
        assert_eq!(parsed["array"][0], "item1");
    }

    #[test]
    fn test_rum_with_unicode_characters() {
        let rum = Rum {
            enabled: true,
            client_token: "тестовый_токен".to_string(),
            application_id: "应用程序_id".to_string(),
            site: "サイト名".to_string(),
            service: "خدمة_اختبار".to_string(),
            env: "環境_test".to_string(),
            version: "1.0.0-α".to_string(),
            organization_identifier: "org_测试".to_string(),
            api_version: "v1.0-β".to_string(),
            insecure_http: false,
        };

        let json = serde_json::to_string(&rum).unwrap();
        let deserialized: Rum = serde_json::from_str(&json).unwrap();

        assert_eq!(rum.client_token, deserialized.client_token);
        assert_eq!(rum.application_id, deserialized.application_id);
        assert_eq!(rum.site, deserialized.site);
        assert_eq!(rum.version, deserialized.version);
    }

    #[test]
    fn test_healthz_response_with_long_status() {
        let long_status = "a".repeat(1000);
        let response = HealthzResponse {
            status: long_status.clone(),
        };

        let json = serde_json::to_string(&response).unwrap();
        let deserialized: HealthzResponse = serde_json::from_str(&json).unwrap();
        assert_eq!(deserialized.status, long_status);
    }

    #[test]
    fn test_rum_default_values() {
        let rum = Rum {
            enabled: false,
            client_token: String::new(),
            application_id: String::new(),
            site: String::new(),
            service: String::new(),
            env: String::new(),
            version: String::new(),
            organization_identifier: String::new(),
            api_version: String::new(),
            insecure_http: false,
        };

        let json = serde_json::to_string(&rum).unwrap();
        assert!(json.contains("\"enabled\":false"));
        assert!(json.contains("\"client_token\":\"\""));
        assert!(json.contains("\"insecure_http\":false"));
    }

    #[test]
    fn test_prepare_empty_cookie_with_empty_data() {
        use std::sync::Arc;

        use serde::Serialize;

        #[derive(Serialize)]
        struct EmptyStruct;

        let empty_data = EmptyStruct;
        let config = Arc::new(Config::default());
        let cookie = prepare_empty_cookie(
            "empty_cookie",
            &empty_data,
            &config,
            config.auth.cookie_max_age,
        );

        assert_eq!(cookie.name(), "empty_cookie");
        assert!(!cookie.value().is_empty()); // Even empty struct gets base64 encoded

        // Verify it's valid base64 encoded JSON
        let decoded_str = base64::decode(cookie.value()).unwrap();
        let json_str = decoded_str;
        let parsed: serde_json::Value = serde_json::from_str(&json_str).unwrap();
        // Empty structs serialize as null in serde, not as objects
        assert!(parsed.is_null() || parsed.is_object());
    }

    #[test]
    fn test_prepare_empty_cookie_serialization_error_handling() {
        use std::sync::Arc;

        use serde::Serialize;

        #[derive(Serialize)]
        struct ValidData {
            value: String,
        }

        let valid_data = ValidData {
            value: "test".to_string(),
        };
        let config = Arc::new(Config::default());
        let cookie = prepare_empty_cookie(
            "valid_cookie",
            &valid_data,
            &config,
            config.auth.cookie_max_age,
        );

        // Should not panic and should produce valid cookie
        assert_eq!(cookie.name(), "valid_cookie");
        assert!(!cookie.value().is_empty());
    }

    #[test]
    fn test_rum_field_types() {
        let rum = Rum {
            enabled: true,
            client_token: "token".to_string(),
            application_id: "app".to_string(),
            site: "site".to_string(),
            service: "service".to_string(),
            env: "env".to_string(),
            version: "1.0".to_string(),
            organization_identifier: "org".to_string(),
            api_version: "v1".to_string(),
            insecure_http: false,
        };

        // Test that all boolean fields work correctly
        assert!(rum.enabled);
        assert!(!rum.insecure_http);

        // Test that all string fields are properly set
        assert!(!rum.client_token.is_empty());
        assert!(!rum.application_id.is_empty());
        assert!(!rum.site.is_empty());
        assert!(!rum.service.is_empty());
        assert!(!rum.env.is_empty());
        assert!(!rum.version.is_empty());
        assert!(!rum.organization_identifier.is_empty());
        assert!(!rum.api_version.is_empty());
    }

    #[test]
    fn test_rum_from_cfg_uses_build_version() {
        let rum = Rum::from_cfg(get_config());
        assert_eq!(rum.version, config::VERSION);
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_login_state_matches() {
        let state = "AbCdEfGhIjKlMnOpQrStUvWxYz012345";
        assert!(login_state_matches(Some(state), state));
        assert!(!login_state_matches(None, state));
        assert!(!login_state_matches(Some(""), state));
        assert!(!login_state_matches(Some(""), ""));
        assert!(!login_state_matches(
            Some("AbCdEfGhIjKlMnOpQrStUvWxYz012346"),
            state
        ));
        assert!(!login_state_matches(Some(&state[..31]), state));
        assert!(!login_state_matches(Some(&format!("{state}x")), state));
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_login_state_cookie_attributes() {
        let mut conf = Config::default();
        conf.auth.cookie_secure_only = true;
        conf.auth.cookie_same_site_lax = true;
        let cookie = login_state_cookie("abc", LOGIN_STATE_MAX_AGE_SECS, &conf);
        assert_eq!(cookie.name(), LOGIN_STATE_COOKIE);
        assert_eq!(cookie.value(), "abc");
        assert_eq!(cookie.http_only(), Some(true));
        assert_eq!(cookie.secure(), Some(true));
        assert_eq!(cookie.same_site(), Some(SameSite::Lax));
        assert_eq!(cookie.path(), Some("/"));
        assert_eq!(cookie.max_age(), Some(time::Duration::seconds(600)));

        conf.auth.cookie_secure_only = false;
        conf.auth.cookie_same_site_lax = false;
        let cleared = login_state_cookie("", 0, &conf);
        assert_eq!(cleared.secure(), Some(false));
        assert_eq!(cleared.same_site(), Some(SameSite::None));
        assert_eq!(cleared.max_age(), Some(time::Duration::ZERO));
        assert!(cleared.to_string().contains("Max-Age=0"));
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_validate_login_state_rejects_without_kv_lookup() {
        assert_eq!(
            validate_login_state(None, Some("abc")).await,
            Err(LoginStateFailure::Invalid {
                clear_cookie: false
            })
        );
        let state = "abc".to_string();
        assert_eq!(
            validate_login_state(Some(&state), None).await,
            Err(LoginStateFailure::Invalid {
                clear_cookie: false
            })
        );
        assert_eq!(
            validate_login_state(Some(&state), Some("abd")).await,
            Err(LoginStateFailure::Invalid {
                clear_cookie: false
            })
        );
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_login_state_decisions() {
        let state = "callback-state";
        for (callback, cookie, saved, expected) in [
            (
                None,
                Some(state),
                Ok(Some(state.as_bytes())),
                Err(LoginStateFailure::Invalid {
                    clear_cookie: false,
                }),
            ),
            (
                Some(state),
                None,
                Ok(Some(state.as_bytes())),
                Err(LoginStateFailure::Invalid {
                    clear_cookie: false,
                }),
            ),
            (
                Some(state),
                Some("other"),
                Ok(Some(state.as_bytes())),
                Err(LoginStateFailure::Invalid {
                    clear_cookie: false,
                }),
            ),
            (
                Some(state),
                Some(state),
                Ok(None),
                Err(LoginStateFailure::Invalid { clear_cookie: true }),
            ),
            (
                Some(state),
                Some(state),
                Ok(Some(b"other".as_slice())),
                Err(LoginStateFailure::Invalid {
                    clear_cookie: false,
                }),
            ),
            (Some(state), Some(state), Ok(Some(state.as_bytes())), Ok(())),
            (
                Some(state),
                Some(state),
                Err(()),
                Err(LoginStateFailure::StoreFailure),
            ),
        ] {
            assert_eq!(classify_login_state(callback, cookie, saved), expected);
        }
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_login_state_failure_response() {
        let mut conf = Config::default();
        conf.common.web_url = "https://observe.example/".to_string();
        conf.common.base_uri = "/o2".to_string();
        conf.auth.cookie_secure_only = true;
        conf.auth.cookie_same_site_lax = true;
        for (decision, status, cleared) in [
            (
                LoginStateFailure::Invalid {
                    clear_cookie: false,
                },
                StatusCode::FOUND,
                false,
            ),
            (
                LoginStateFailure::Invalid { clear_cookie: true },
                StatusCode::FOUND,
                true,
            ),
            (
                LoginStateFailure::StoreFailure,
                StatusCode::SERVICE_UNAVAILABLE,
                false,
            ),
        ] {
            let response = login_state_failure_response(decision, &conf);
            assert_eq!(response.status(), status);
            assert_eq!(
                response
                    .headers()
                    .get(header::LOCATION)
                    .map(|v| v.to_str().unwrap()),
                (status == StatusCode::FOUND).then_some("https://observe.example/o2/web/login")
            );
            let cookie = response
                .headers()
                .get(header::SET_COOKIE)
                .map(|v| v.to_str().unwrap());
            assert_eq!(cookie.is_some(), cleared);
            if let Some(cookie) = cookie {
                assert!(cookie.contains("Max-Age=0"));
                assert!(cookie.contains("Path=/"));
                assert!(cookie.contains("Secure"));
                assert!(cookie.contains("SameSite=Lax"));
            }
        }
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_failed_state_save_has_no_dex_url_or_cookie() {
        let state = "state";
        let url = "https://dex.example/login";
        let failed =
            dex_login_saved_response(url, state, Err(anyhow::anyhow!("store unavailable")));
        assert_eq!(failed.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert!(failed.headers().get(header::SET_COOKIE).is_none());
        let body = axum::body::to_bytes(failed.into_body(), usize::MAX)
            .await
            .unwrap();
        assert!(!String::from_utf8_lossy(&body).contains(url));
        let saved = dex_login_saved_response(url, state, Ok(()));
        assert_eq!(saved.status(), StatusCode::OK);
        assert!(saved.headers().get(header::SET_COOKIE).is_some());
    }

    #[tokio::test]
    async fn test_zo_config_serves_the_ingest_window_and_cluster_name() {
        let cfg = get_config();
        let response = zo_config(Path("default".to_string()), None)
            .await
            .into_response();
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json["cluster_name"], cfg.common.cluster_name.as_str());
        assert_eq!(json["ingest_allowed_upto"], cfg.limit.ingest_allowed_upto);
        assert_eq!(
            json["ingest_allowed_in_future"],
            cfg.limit.ingest_allowed_in_future
        );
    }

    #[tokio::test]
    async fn test_zo_config_says_whether_an_orgs_incidents_page_someone() {
        async fn paging(org: &str) -> serde_json::Value {
            let response = zo_config(Path(org.to_string()), None).await.into_response();
            let body = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap();
            serde_json::from_slice::<serde_json::Value>(&body).unwrap()["incidents_page_oncall"]
                .clone()
        }
        #[cfg(feature = "enterprise")]
        crate::request::security::tests::meta_store().await;
        assert_eq!(
            paging("zo_config_no_team_org").await,
            serde_json::json!(false)
        );
        #[cfg(feature = "enterprise")]
        {
            let org = "zo_config_team_org";
            infra::table::oncall_teams::create(org, "platform", "UTC", None)
                .await
                .unwrap();
            let gate = o2_enterprise::enterprise::oncall::incidents_page_oncall();
            assert_eq!(paging(org).await, serde_json::json!(gate));
        }
    }

    #[tokio::test]
    async fn test_zo_config_serves_the_global_and_merged_retention() {
        let org_id = "zo_config_retention_org";
        #[cfg(feature = "enterprise")]
        crate::common::infra::config::ORGANIZATION_SETTING
            .write()
            .await
            .insert(
                format!("{}/{org_id}", db::organization::ORG_SETTINGS_KEY_PREFIX),
                crate::common::meta::organization::OrganizationSetting {
                    data_retention: DataRetentionDefaults {
                        default: 50,
                        ..Default::default()
                    },
                    ..Default::default()
                },
            );
        let response = zo_config(Path(org_id.to_string()), None)
            .await
            .into_response();
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        let global = db::organization::resolved_retention_defaults(&Default::default());
        assert_eq!(
            json["data_retention_defaults"],
            serde_json::to_value(global).unwrap()
        );
        #[cfg(not(feature = "enterprise"))]
        assert_eq!(
            json["resolved_data_retention"],
            serde_json::to_value(global).unwrap()
        );
        #[cfg(feature = "enterprise")]
        assert_eq!(json["resolved_data_retention"]["logs"], 50);
    }

    #[tokio::test]
    async fn test_zo_config_serves_the_public_dashboard_refresh_floor() {
        let response = zo_config(Path("default".to_string()), None)
            .await
            .into_response();
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json["public_dashboard_min_refresh_secs"], 60);
        assert_eq!(json["public_dashboards_enabled"], true);
    }

    #[tokio::test]
    async fn test_zo_config_serves_query_history_settings() {
        let cfg = get_config();
        let json = zo_config_json().await;
        assert_eq!(
            json["query_history_enabled"],
            cfg.limit.query_history_enabled
        );
        assert_eq!(
            json["query_history_retention_days"],
            cfg.limit.query_history_retention_days
        );
    }

    #[tokio::test]
    async fn test_zo_config_reports_slack_per_org() {
        let reason = if cfg!(feature = "enterprise") {
            "flag"
        } else {
            "edition"
        };
        for org in ["default", "acme_eu", "_meta"] {
            let response = zo_config(Path(org.to_string()), None).await.into_response();
            let body = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap();
            let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(json["slack_enabled"], false, "{org}: {json}");
            assert_eq!(json["slack_disabled_reason"], reason, "{org}: {json}");
            assert_ne!(json["slack_disabled_reason"], "allowlist", "{org}: {json}");
            assert!(json.get("slack_home_region").is_none(), "{org}: {json}");
        }
    }

    #[tokio::test]
    async fn test_zo_config_serves_the_transitions_retention() {
        let json = zo_config_json().await;
        let served = if cfg!(feature = "enterprise") {
            get_config().limit.alert_transitions_retention_days
        } else {
            0
        };
        assert_eq!(json["alert_transitions_retention_days"], served);
    }

    #[tokio::test]
    async fn test_zo_config_serves_smtp_enabled_and_no_other_smtp_detail() {
        let json = zo_config_json().await;
        assert_eq!(json["smtp_enabled"], get_config().smtp.smtp_enabled);
        let smtp_keys: Vec<&String> = json
            .as_object()
            .unwrap()
            .keys()
            .filter(|k| k.contains("smtp"))
            .collect();
        assert_eq!(smtp_keys, vec!["smtp_enabled"]);
    }

    async fn zo_config_json() -> serde_json::Value {
        let response = zo_config(Path("default".to_string()), None)
            .await
            .into_response();
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        serde_json::from_slice(&body).unwrap()
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_zo_config_serves_incidents_rca_enabled() {
        let o2cfg = o2_enterprise::enterprise::common::config::get_config();
        let json = zo_config_json().await;
        assert_eq!(
            json["incidents_rca_enabled"],
            openobserve_core::alerts::incidents::incidents_enabled("default")
                && o2cfg.incidents.rca_enabled
                && openobserve_core::alerts::incidents::rca_agent_available("default")
        );
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_zo_config_online_evals_need_the_observability_license() {
        let o2cfg = o2_enterprise::enterprise::common::config::get_config();
        let json = zo_config_json().await;
        assert_eq!(
            json["online_evals_enabled"],
            o2cfg.llm_eval_config.enabled
                && check_org_features("default", &[Feature::AiObservability])
        );
    }

    #[tokio::test]
    async fn test_zo_config_has_no_usage_block_for_an_unblocked_org() {
        let json = zo_config_json().await;
        assert!(json.get("contract_usage_block").is_some(), "{json}");
        assert!(json["contract_usage_block"].is_null());
        assert_eq!(
            json["contract_buffer_overages"],
            serde_json::json!([]),
            "{json}"
        );
    }

    // Without contracts the license is the only thing that can lock a feature.
    #[cfg(all(feature = "enterprise", not(feature = "cloud")))]
    #[tokio::test]
    async fn test_zo_config_names_what_locks_each_locked_feature() {
        let json = zo_config_json().await;
        for (key, state) in json["features"].as_object().unwrap() {
            let lock = json["feature_locks"][key].as_str();
            if state == "locked" {
                assert_eq!(lock, Some("license"), "{key}");
            } else {
                assert_eq!(lock, None, "{key}");
            }
        }
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_zo_config_feature_names_come_from_the_embedded_definition() {
        let json = zo_config_json().await;
        for (key, gate) in &runtime_definition().features {
            assert_eq!(
                json["feature_names"][key].as_str(),
                gate.display_name.as_deref(),
                "{key}"
            );
        }
        for feature in Feature::all() {
            let key: &str = feature.into();
            assert_eq!(
                runtime_definition().features[key].display_name.as_deref(),
                Some(feature.display_name()),
                "{key}"
            );
        }
    }

    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn test_zo_config_has_no_license_fields_in_oss() {
        let json = zo_config_json().await;
        for k in [
            "license_search_allowed",
            "license_waiver_until",
            "ingestion_quota_used",
        ] {
            assert!(json.get(k).is_none(), "{k}");
        }
    }

    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn test_zo_config_names_every_locked_feature_in_oss() {
        let json = zo_config_json().await;
        let locked: Vec<&str> = json["features"]
            .as_object()
            .unwrap()
            .iter()
            .filter(|(_, state)| *state == "locked")
            .map(|(key, _)| key.as_str())
            .collect();
        assert!(!locked.is_empty());
        for key in locked {
            let feature = Feature::all().find(|f| <&str>::from(*f) == key).unwrap();
            assert_eq!(
                json["feature_names"][key].as_str(),
                Some(feature.display_name()),
                "{key}"
            );
        }
    }

    #[cfg(feature = "cloud")]
    #[tokio::test]
    async fn test_zo_config_has_no_license_search_fields_on_cloud() {
        let json = zo_config_json().await;
        for k in ["license_search_allowed", "license_waiver_until"] {
            assert!(json.get(k).is_none(), "{k}");
        }
        assert!(json.get("license_expiry").is_some());
    }

    #[cfg(all(feature = "enterprise", not(feature = "cloud")))]
    #[test]
    fn test_license_search_flag_follows_the_gate_not_the_status() {
        let mut status = o2_enterprise::enterprise::license::LicenseStatus::default();
        status.decision.search_allowed = true;
        assert!(!LicenseSearchConfig::new(false, &status, 0).license_search_allowed);
        status.decision.search_allowed = false;
        assert!(LicenseSearchConfig::new(true, &status, 0).license_search_allowed);
    }

    #[cfg(all(feature = "enterprise", not(feature = "cloud")))]
    #[tokio::test]
    async fn test_zo_config_serves_license_search_state() {
        let json = zo_config_json().await;
        assert_eq!(
            json["license_search_allowed"],
            serde_json::Value::Bool(o2_enterprise::enterprise::license::search_allowed())
        );
        assert!(json.get("license_waiver_until").is_some());
        for k in [
            "license_expiry",
            "license_server_url",
            "ingestion_quota_used",
            "ingestion_history",
        ] {
            assert!(json.get(k).is_some(), "flatten must keep {k}");
        }
    }

    #[cfg(feature = "enterprise")]
    fn report_grace_license(now: i64, active: bool) -> o2_enterprise::enterprise::license::License {
        serde_json::from_value(serde_json::json!({
            "version":2,"license_id":"grace-authz","installation_id":"*","active":true,
            "created_at":now-1_000_000,"expires_at":now+86_400_000_000i64,"msv":"0.0.0",
            "company":"Test Co","address":"1 Test Way","contact_name":"Test User",
            "contact_email":"test@example.com","additional_emails":[],"base_urls":[],
            "limits":{"Ingestion":{"typ":"PerDayCount","value":100}},"company_id":"test",
            "environment_type":"online","limit_breach_allowed_count":0,
            "allow_search_after_limit_exceeded":false,"validator_url":"","validator_auth":"",
            "no_usage_report_allowed_duration":1,
            "waivers":[{"id":"g","type":"report_grace","starts_at":now-3_600_000_000i64,
                "ends_at":if active {now+3_600_000_000i64} else {now-1}}]
        }))
        .unwrap()
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn report_grace_sso_availability_and_unauthenticated_refresh_denial() {
        use o2_enterprise::enterprise::license::{
            TEST_STATICS_LOCK, replace_license_for_tests, set_last_reported_timestamp_for_tests,
        };
        let held = TEST_STATICS_LOCK.lock().await;
        let previous_ts = o2_enterprise::enterprise::license::last_reported_timestamp().await;
        let now = chrono::Utc::now().timestamp_micros();
        let previous = replace_license_for_tests(
            &held,
            Some(("grace".into(), report_grace_license(now, true))),
        )
        .await;
        set_last_reported_timestamp_for_tests(&held, now - 86_400_000_000i64);
        for active in [true, false] {
            replace_license_for_tests(
                &held,
                Some(("grace".into(), report_grace_license(now, active))),
            )
            .await;
            let response = zo_config_bootstrap().await.into_response();
            let body = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap();
            let config: serde_json::Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(
                config["sso_enabled"],
                get_dex_config().dex_enabled && active
            );
            let denied = refresh_token_with_dex(
                CookieJar::new(),
                HeaderMap::new(),
                None,
                Query(std::collections::HashMap::new()),
            )
            .await;
            assert_eq!(
                denied.status(),
                if active {
                    StatusCode::UNAUTHORIZED
                } else {
                    StatusCode::FORBIDDEN
                }
            );
        }
        replace_license_for_tests(&held, previous).await;
        set_last_reported_timestamp_for_tests(&held, previous_ts);
    }
}
