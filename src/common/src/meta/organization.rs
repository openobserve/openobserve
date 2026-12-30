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

use config::{
    meta::{stream::DataRetentionDefaults, user::UserRole},
    stats::MemorySize,
};
#[cfg(feature = "cloud")]
use o2_enterprise::enterprise::domain_management::meta::DomainManagementConfig;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

#[cfg(feature = "cloud")]
use super::user::InviteStatus;
pub const CUSTOM: &str = "custom";
pub const USER_DEFAULT: &str = "user_default";
pub const THRESHOLD: i64 = 9383939382;

/// Status of an organization — used to gate ingestion and query while deletion is
/// in progress. Cached in `common::infra::config::ORG_STATUS_CACHE`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OrgStatus {
    Active,
    PendingDeletion,
    Deleting,
    Deleted,
    Blocked,
}

use config::meta::{cluster::Node, self_reporting::usage};

#[derive(Serialize, Deserialize, ToSchema, Clone, Debug)]
pub struct Organization {
    #[serde(default)]
    pub identifier: String,
    /// Only alphanumeric characters (A-Z, a-z, 0-9), spaces, and underscores are allowed
    #[serde(alias = "label")]
    pub name: String,
    #[serde(default)]
    pub org_type: String,
    /// Optional service account email to add to the organization
    /// When specified, only this service account will be added (not the API caller)
    #[serde(default)]
    pub service_account: Option<String>,
}

impl MemorySize for Organization {
    fn mem_size(&self) -> usize {
        std::mem::size_of::<Organization>()
            + self.identifier.mem_size()
            + self.name.mem_size()
            + self.org_type.mem_size()
            + self.service_account.mem_size()
    }
}

#[derive(Serialize, Deserialize, ToSchema, Clone, Debug)]
pub struct OrgCreateRequest {
    #[serde(default)]
    pub identifier: String,
    #[serde(alias = "label")]
    pub name: String,
    #[serde(default)]
    pub org_type: String,
    #[serde(default)]
    pub service_account: Option<String>,
    // make this new org a billing group member of this org
    #[serde(default)]
    pub make_billed_member_of: Option<String>,
}

#[derive(Serialize, Deserialize, ToSchema, Clone, Debug)]
pub struct ServiceAccountTokenInfo {
    pub email: String,
    /// Token is no longer returned directly for security reasons
    /// Use the assume_service_account API to obtain temporary session tokens
    #[serde(skip_serializing)]
    pub token: String,
    pub role: String,
    /// Instructions for obtaining a temporary session token
    pub message: String,
}

#[derive(Serialize, Deserialize, ToSchema, Clone, Debug)]
pub struct OrganizationCreationResponse {
    #[serde(flatten)]
    pub organization: Organization,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub service_account: Option<ServiceAccountTokenInfo>,
}

#[derive(Serialize, Deserialize, ToSchema, Clone, Debug)]
pub struct OrgRenameBody {
    pub new_name: String,
}

#[cfg(feature = "cloud")]
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct OrganizationInvites {
    #[serde(default)]
    pub invites: Vec<String>, // user emails
    pub role: UserRole,
}

/// What a batch invite did for one invitee: a member gets no invite and no email.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct InviteeResult {
    pub email: String,
    pub status: InviteeStatus,
    /// The member's role in the org; only for `member`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_role: Option<String>,
    /// Why the invitee got no invite, as the user reads it; only for `not_invited`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// The same reason as a code, so the web can group and word it; only for `not_invited`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason_code: Option<NotInvitedReason>,
    /// How many free organizations one user may belong to; only for `free_org_limit`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub free_org_limit: Option<usize>,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum InviteeStatus {
    Invited,
    Member,
    NotInvited,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum NotInvitedReason {
    DomainNotAllowed,
    InvalidEmail,
    FreeOrgLimit,
}

#[cfg(feature = "cloud")]
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct OrganizationInviteResponse {
    #[serde(default)]
    pub data: OrganizationInviteResponseData, // user emails
    pub message: String,
}

#[cfg(feature = "cloud")]
#[derive(Serialize, Deserialize, Default, Clone, Debug)]
pub struct OrganizationInviteResponseData {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub valid_members: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub existing_members: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub invalid_email: Option<String>,
    /// One row per invitee, in the order asked.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub invitees: Vec<InviteeResult>,
}

#[cfg(feature = "cloud")]
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct OrganizationInviteUserRecord {
    pub email: String,
    pub first_name: String,
    pub last_name: String,
    pub role: String,
    pub status: InviteStatus,
    pub expires_at: i64,
    pub is_external: bool,
    pub token: String,
}

#[derive(Serialize, Deserialize, ToSchema, Clone, Debug)]
pub struct OrgRoleMapping {
    pub org_id: String,
    pub org_name: String,
    pub role: UserRole,
}

#[derive(Serialize, Clone, ToSchema)]
pub struct OrgUser {
    pub first_name: String,
    pub last_name: String,
    pub email: String,
}

#[derive(Serialize, ToSchema)]
pub struct OrgDetails {
    pub id: i64,
    pub identifier: String,
    pub name: String,
    pub user_email: String,
    pub ingest_threshold: i64,
    pub search_threshold: i64,
    #[serde(rename = "type")]
    pub org_type: String,
    #[serde(rename = "UserObj")]
    pub user_obj: OrgUser,
    #[serde(default)]
    pub plan: i32,
    /// The org admin/owner's email — used by the frontend to disambiguate
    /// two orgs that share a display name (e.g. two orgs both named
    /// "default"). Empty when no admin could be resolved (e.g. root-user
    /// view of a stale org).
    #[serde(default)]
    pub owner_email: String,
    /// The org admin/owner's first name, when set; the frontend falls back
    /// to the local part of `owner_email` when this is empty.
    #[serde(default)]
    pub owner_first_name: String,
    /// When the organization was created, as a Unix timestamp in microseconds; 0 when unknown.
    #[serde(default)]
    pub created_at: i64,
}

#[derive(Serialize, ToSchema)]
pub struct AllOrgListDetails {
    pub id: i64,
    pub identifier: String,
    pub name: String,
    pub created_at: i64,
    pub updated_at: i64,
    #[serde(rename = "type")]
    pub org_type: String,
    #[serde(default)]
    pub plan: i32,
    #[cfg(feature = "cloud")]
    pub credits_used: u64,
    #[cfg(feature = "cloud")]
    pub credits_limit: u64,
    /// Separate allowances from the AI pool, in a different unit: browser and protocol hold
    /// independent one-time grants.
    #[cfg(feature = "cloud")]
    pub browser_steps_used: u64,
    #[cfg(feature = "cloud")]
    pub browser_steps_limit: u64,
    #[cfg(feature = "cloud")]
    pub protocol_steps_used: u64,
    #[cfg(feature = "cloud")]
    pub status_steps_used: u64,
    #[cfg(feature = "cloud")]
    pub protocol_steps_limit: u64,
    #[cfg(feature = "cloud")]
    pub status_steps_limit: u64,
    pub trial_expires_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub contract_end_date: Option<i64>,
    #[serde(default)]
    pub billing_provider: String,
    pub org_storage_enabled: bool,
    /// Org lifecycle status, e.g. "active" or "deleting". Drives the _meta
    /// "View deletion progress" affordance in the UI.
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub deleted_at: Option<i64>,
    #[serde(default)]
    pub grace_period_days: Option<i64>,
}

#[derive(Serialize, ToSchema)]
pub struct OrganizationResponse {
    pub data: Vec<OrgDetails>,
}

#[derive(Serialize, ToSchema)]
pub struct AllOrganizationResponse {
    pub data: Vec<AllOrgListDetails>,
}

#[cfg(feature = "cloud")]
#[derive(Serialize, Deserialize)]
pub struct ExtendTrialPeriodRequest {
    pub org_id: String,
    pub new_end_date: i64,
}

/// `limit` is the pool's new ceiling, not an increment (spent 40 of 50, +20 => 70).
#[cfg(feature = "cloud")]
#[derive(Serialize, Deserialize, ToSchema)]
pub struct SetQuotaUsageLimitRequest {
    pub org_id: String,
    pub limit: u64,
    /// Confirms a limit below the pool's current usage, which is refused without it.
    #[serde(default)]
    pub force: bool,
}

#[cfg(feature = "cloud")]
#[derive(Serialize, Deserialize)]
pub struct CreateExternalContractRequest {
    pub org_id: String,
    pub end_date: i64,
}

#[cfg(feature = "cloud")]
#[derive(Serialize, Deserialize)]
pub struct ExtendExternalContractRequest {
    pub org_id: String,
    pub new_end_date: i64,
}

#[cfg(feature = "cloud")]
#[derive(Serialize, Deserialize)]
pub struct EnableOrgStorageRequest {
    pub org_id: String,
}

#[derive(Serialize, Deserialize, ToSchema)]
pub struct OrgSummary {
    pub streams: StreamSummary,
    pub pipelines: PipelineSummary,
    pub alerts: AlertSummary,
    pub total_functions: i64,
    pub total_dashboards: i64,
}

#[derive(Default, Clone, Serialize, Deserialize, ToSchema)]
pub struct StreamSummary {
    pub num_streams: i64,
    /// Streams holding data the user sent; `num_streams` also counts the ones O2 writes itself.
    #[serde(default)]
    pub num_user_streams: i64,
    pub total_records: i64,
    pub total_storage_size: f64,
    pub total_compressed_size: f64,
    pub total_index_size: f64,
    #[serde(default)]
    pub total_mindex_size: f64,
}

#[derive(Clone, Serialize, Deserialize, ToSchema)]
pub struct PipelineSummary {
    pub num_realtime: i64,
    pub num_scheduled: i64,
    pub trigger_status: TriggerStatus,
}

#[derive(Serialize, Deserialize, ToSchema)]
pub struct AlertSummary {
    pub num_realtime: i64,
    pub num_scheduled: i64,
    pub trigger_status: TriggerStatus,
}
#[derive(Serialize, Deserialize, ToSchema, Clone)]
pub struct TriggerStatus {
    pub healthy: i64,
    pub failed: i64,
    pub warning: i64,
}

#[derive(Serialize, Deserialize, Debug)]
pub struct TriggerStatusSearchResult {
    pub module: usage::TriggerDataType,
    pub status: usage::RunOutcome,
}

impl TriggerStatus {
    pub fn from_search_results(
        results: &Vec<TriggerStatusSearchResult>,
        module: usage::TriggerDataType,
    ) -> Self {
        let mut status = TriggerStatus {
            healthy: 0,
            failed: 0,
            warning: 0,
        };

        for result in results {
            if result.module == module {
                match result.status {
                    // Health = did the evaluation run cleanly. A firing alert
                    // is a healthy trigger; a failed delivery is not.
                    usage::RunOutcome::Firing
                    | usage::RunOutcome::Normal
                    | usage::RunOutcome::Succeeded
                    | usage::RunOutcome::Pending
                    | usage::RunOutcome::Suppressed => status.healthy += 1,
                    usage::RunOutcome::Error | usage::RunOutcome::NotifyFailed => {
                        status.failed += 1
                    }
                    usage::RunOutcome::Skipped => status.warning += 1,
                    // An ack event is not a run, so it says nothing about the trigger health.
                    usage::RunOutcome::AckEvent => {}
                }
            }
        }

        status
    }
}

/// A container for passcodes and rumtokens
#[derive(Serialize, ToSchema)]
pub enum IngestionTokensContainer {
    Passcode(IngestionPasscode),
    RumToken(RumIngestionToken),
}

#[derive(Serialize, ToSchema, Clone)]
pub struct IngestionPasscode {
    pub passcode: String,
    pub user: String,
}

#[derive(Serialize, ToSchema)]
pub struct PasscodeResponse {
    pub data: IngestionPasscode,
}

#[derive(Serialize, ToSchema, Clone)]
pub struct RumIngestionToken {
    pub user: String,
    pub rum_token: Option<String>,
}

#[derive(Serialize, ToSchema)]
pub struct RumIngestionResponse {
    pub data: RumIngestionToken,
}

// --- Org-level ingestion tokens ---

#[derive(Serialize, Deserialize, ToSchema, Clone)]
pub struct OrgIngestionToken {
    pub name: String,
    pub token: String,
    pub description: String,
    pub is_default: bool,
    pub enabled: bool,
    pub created_by: String,
    pub created_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub splunk_token: Option<String>,
}

#[derive(Serialize, ToSchema)]
pub struct OrgIngestionTokenListResponse {
    pub data: Vec<OrgIngestionToken>,
}

#[derive(Serialize, Deserialize, ToSchema)]
pub struct CreateOrgIngestionTokenRequest {
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    /// Also mint a Splunk HEC token for this credential.
    #[serde(default)]
    pub splunk_token: bool,
}

/// Requested change to a Splunk HEC token.
#[derive(Serialize, Deserialize, ToSchema, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum SplunkTokenAction {
    Generate,
    Revoke,
}

/// At least one of the two fields must be present.
#[derive(Serialize, Deserialize, ToSchema)]
pub struct OrgIngestionTokenEnableRequest {
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub splunk_token: Option<SplunkTokenAction>,
}

#[derive(Serialize, ToSchema)]
pub struct OrgIngestionTokenResponse {
    pub data: OrgIngestionToken,
}

fn default_scrape_interval() -> u32 {
    config::get_config().common.default_scrape_interval
}

fn default_auto_refresh_interval() -> u32 {
    config::get_config().common.min_auto_refresh_interval
}

fn default_trace_id_field_name() -> String {
    "trace_id".to_string()
}

fn default_span_id_field_name() -> String {
    "span_id".to_string()
}

fn default_toggle_ingestion_logs() -> bool {
    false
}

fn default_enable_streaming_aggregation() -> bool {
    #[cfg(feature = "enterprise")]
    {
        config::get_config().search.feature_query_streaming_aggs
    }
    #[cfg(not(feature = "enterprise"))]
    {
        false
    }
}

fn default_enable_streaming_search() -> bool {
    false
}

/// Default for `usage_stream_enabled`. Own-org usage reporting is **OFF by
/// default** in every build — an org opts in explicitly, which persists a
/// `true` and populates its own `usage` stream so the daily chart works; an
/// absent setting means the per-org `usage` stream is not written and the
/// Usage tab shows only the billing-API cards plus an "Enable usage reporting"
/// CTA.
fn default_usage_stream_enabled() -> bool {
    false
}

fn default_oncall_lock_screen() -> String {
    config::meta::oncall::DEFAULT_LOCK_SCREEN.to_string()
}

#[cfg(feature = "enterprise")]
fn default_claim_parser_function() -> String {
    "".to_string()
}

/// The connector that speaks for a Cloud org's email domain; once set, domain auto-join goes only
/// through it.
#[derive(Deserialize, Serialize, Debug, Clone, PartialEq, ToSchema)]
pub struct SsoDomainConnector {
    pub domain: String,
    pub connector_id: String,
}

#[derive(Deserialize, Serialize, Debug, Clone, ToSchema)]
pub struct DomainOrgMapping {
    pub domain: String,
    pub org_id: String,
    pub base_role: String,
    #[serde(default)]
    pub role_claim_name: Option<String>,
    #[serde(default)]
    pub create_missing_roles: bool,
}

#[derive(Deserialize, Serialize, Debug, Clone, ToSchema)]
pub struct BudgetNotificationConfiguration {
    pub org_id: String,
    pub total_budget_amount: f64,
    pub warn_at_amount: f64,
    pub paused: bool,
}

#[derive(Serialize, ToSchema, Deserialize, Debug, Clone)]
pub struct OrganizationSettingPayload {
    /// Ideally this should be the same as prometheus-scrape-interval (in
    /// seconds).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scrape_interval: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trace_id_field_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub span_id_field_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub toggle_ingestion_logs: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub streaming_aggregation_enabled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enable_streaming_search: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub min_auto_refresh_interval: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub light_mode_theme_color: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dark_mode_theme_color: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_series_per_query: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage_stream_enabled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub red_insights_enabled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ai_rca_thread_tool_output: Option<bool>,
    /// `full`, `title` or `none`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub oncall_lock_screen: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub oncall_require_unlock: Option<bool>,
    #[cfg(feature = "enterprise")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub claim_parser_function: Option<String>,
    /// Replaces the stored values as a whole; a key left out inherits.
    #[cfg(feature = "enterprise")]
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "DataRetentionDefaults::deserialize_strict"
    )]
    pub data_retention: Option<DataRetentionDefaults>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cross_links: Option<Vec<config::meta::stream::CrossLink>>,
    #[cfg(feature = "cloud")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub domain_org_mappings: Option<Vec<DomainOrgMapping>>,
    #[cfg(feature = "cloud")]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sso_domain_connectors: Option<Vec<SsoDomainConnector>>,
    #[cfg(feature = "cloud")]
    #[serde(default)]
    pub domain_management_config: Option<DomainManagementConfig>,
    #[cfg(feature = "cloud")]
    #[serde(default)]
    pub enforce_allowed_orgs_only: Option<bool>,
    #[cfg(feature = "cloud")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub budget_config: Option<Vec<BudgetNotificationConfiguration>>,
}

#[derive(Serialize, ToSchema, Deserialize, Debug, Clone)]
pub struct OrganizationSetting {
    /// Ideally this should be the same as prometheus-scrape-interval (in
    /// seconds).
    #[serde(default = "default_scrape_interval")]
    pub scrape_interval: u32,
    #[serde(default = "default_trace_id_field_name")]
    pub trace_id_field_name: String,
    #[serde(default = "default_span_id_field_name")]
    pub span_id_field_name: String,
    #[serde(default = "default_toggle_ingestion_logs")]
    pub toggle_ingestion_logs: bool,
    #[serde(default = "default_enable_streaming_aggregation")]
    pub streaming_aggregation_enabled: bool,
    #[serde(default = "default_enable_streaming_search")]
    pub enable_streaming_search: bool,
    #[serde(default = "default_auto_refresh_interval")]
    pub min_auto_refresh_interval: u32,
    // we skip this as this is actually stored in another table
    // and only applicable for cloud
    #[serde(skip_serializing_if = "Option::is_none")]
    pub free_trial_expiry: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub light_mode_theme_color: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dark_mode_theme_color: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_series_per_query: Option<usize>,
    #[serde(default = "default_usage_stream_enabled")]
    pub usage_stream_enabled: bool,
    #[serde(default)]
    pub red_insights_enabled: bool,
    /// Show raw tool input and output in incident investigation threads.
    #[serde(default)]
    pub ai_rca_thread_tool_output: bool,
    /// What a page shows on a locked phone: `full`, `title` or `none` (MP-15).
    #[serde(default = "default_oncall_lock_screen")]
    pub oncall_lock_screen: String,
    /// The app acknowledges a page only once the phone is unlocked (MP-15).
    #[serde(default)]
    pub oncall_require_unlock: bool,
    /// Set through the Security case settings route, which checks the Security grant.
    #[cfg(feature = "enterprise")]
    #[serde(default)]
    pub security_cases: o2_enterprise::enterprise::security::cases::CaseSettings,
    /// Set only through the AutoObserve mode routes; the general settings writes keep it.
    #[cfg(feature = "enterprise")]
    #[serde(default)]
    #[schema(value_type = Object)]
    pub autoobserve: o2_enterprise::enterprise::autoobserve::org_mode::AoOrgSettings,
    /// Set through the Security tuning routes; the org settings response leaves it out.
    #[cfg(feature = "enterprise")]
    #[serde(default)]
    #[schema(value_type = o2_enterprise::enterprise::security::tuning::TuningSettings)]
    pub security_tuning: o2_enterprise::enterprise::security::tuning::SharedTuning,
    /// Set through the Security teams and view routes; left out of the org settings response.
    #[cfg(feature = "enterprise")]
    #[serde(default)]
    pub security_queue: o2_enterprise::enterprise::security::queue::QueueSettings,
    /// Set through the Security source-silence route, which checks the Security grant.
    #[cfg(feature = "enterprise")]
    #[serde(default)]
    pub security_source_silence:
        o2_enterprise::enterprise::security::sources::silence::SilenceSettings,
    /// Set through the Security risk settings route; left out of the org settings response.
    #[cfg(feature = "enterprise")]
    #[serde(default)]
    pub security_risk: o2_enterprise::enterprise::security::risk::settings::RiskSettings,
    #[cfg(feature = "enterprise")]
    #[serde(default = "default_claim_parser_function")]
    pub claim_parser_function: String,
    #[cfg(feature = "enterprise")]
    #[serde(default)]
    pub data_retention: DataRetentionDefaults,
    #[serde(default)]
    pub cross_links: Vec<config::meta::stream::CrossLink>,
    #[serde(default)]
    pub org_storage_enabled: bool,
    #[cfg(feature = "cloud")]
    #[serde(default)]
    pub domain_org_mappings: Vec<DomainOrgMapping>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ai: Option<OrgAiSettings>,
    #[cfg(feature = "cloud")]
    #[serde(default)]
    pub sso_domain_connectors: Vec<SsoDomainConnector>,
    #[cfg(feature = "cloud")]
    #[serde(default)]
    pub enforce_allowed_orgs_only: bool,
    #[cfg(feature = "cloud")]
    #[serde(default)]
    pub domain_management_config: DomainManagementConfig,
    #[cfg(feature = "cloud")]
    #[serde(default)]
    pub budget_config: Vec<BudgetNotificationConfiguration>,
}

impl Default for OrganizationSetting {
    fn default() -> Self {
        let cfg = config::get_config();
        let light_mode_theme_color = if cfg.common.default_theme_light_mode_color.is_empty() {
            None
        } else {
            Some(cfg.common.default_theme_light_mode_color.clone())
        };
        let dark_mode_theme_color = if cfg.common.default_theme_dark_mode_color.is_empty() {
            None
        } else {
            Some(cfg.common.default_theme_dark_mode_color.clone())
        };

        Self {
            scrape_interval: default_scrape_interval(),
            trace_id_field_name: default_trace_id_field_name(),
            span_id_field_name: default_span_id_field_name(),
            toggle_ingestion_logs: default_toggle_ingestion_logs(),
            streaming_aggregation_enabled: default_enable_streaming_aggregation(),
            enable_streaming_search: default_enable_streaming_search(),
            min_auto_refresh_interval: default_auto_refresh_interval(),
            free_trial_expiry: None,
            light_mode_theme_color,
            dark_mode_theme_color,
            max_series_per_query: None,
            usage_stream_enabled: default_usage_stream_enabled(),
            red_insights_enabled: false,
            ai_rca_thread_tool_output: false,
            oncall_lock_screen: default_oncall_lock_screen(),
            oncall_require_unlock: false,
            #[cfg(feature = "enterprise")]
            security_cases: Default::default(),
            #[cfg(feature = "enterprise")]
            autoobserve: Default::default(),
            #[cfg(feature = "enterprise")]
            security_tuning: Default::default(),
            #[cfg(feature = "enterprise")]
            security_queue: Default::default(),
            #[cfg(feature = "enterprise")]
            security_source_silence: Default::default(),
            #[cfg(feature = "enterprise")]
            security_risk: Default::default(),
            #[cfg(feature = "enterprise")]
            claim_parser_function: default_claim_parser_function(),
            #[cfg(feature = "enterprise")]
            data_retention: DataRetentionDefaults::default(),
            cross_links: Vec::new(),
            org_storage_enabled: false,
            #[cfg(feature = "cloud")]
            domain_org_mappings: Vec::new(),
            ai: None,
            #[cfg(feature = "cloud")]
            sso_domain_connectors: Vec::new(),
            #[cfg(feature = "cloud")]
            domain_management_config: Default::default(),
            #[cfg(feature = "cloud")]
            enforce_allowed_orgs_only: false,
            #[cfg(feature = "cloud")]
            budget_config: Vec::new(),
        }
    }
}

impl MemorySize for OrganizationSetting {
    fn mem_size(&self) -> usize {
        std::mem::size_of::<OrganizationSetting>()
            + self.trace_id_field_name.mem_size()
            + self.span_id_field_name.mem_size()
            + self.light_mode_theme_color.mem_size()
            + self.dark_mode_theme_color.mem_size()
            + self.oncall_lock_screen.mem_size()
    }
}

/// An org's assistant controls; every default is the behaviour before they existed.
#[derive(Serialize, ToSchema, Deserialize, Debug, Clone, PartialEq, Eq)]
#[serde(default)]
pub struct OrgAiSettings {
    pub enabled: bool,
    pub permission_tier: AiPermissionTier,
    /// `None` follows the deployment.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub org_sharing: Option<bool>,
    /// `None` follows the deployment.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub public_sharing: Option<bool>,
    pub data_sharing_level: AiDataSharingLevel,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_by: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<i64>,
}

impl Default for OrgAiSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            permission_tier: AiPermissionTier::ActWithApproval,
            org_sharing: None,
            public_sharing: None,
            data_sharing_level: AiDataSharingLevel::Raw,
            updated_by: None,
            updated_at: None,
        }
    }
}

#[derive(Serialize, ToSchema, Deserialize, Debug, Clone, Copy, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum AiPermissionTier {
    Read,
    Propose,
    #[default]
    ActWithApproval,
}

impl AiPermissionTier {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Read => "read",
            Self::Propose => "propose",
            Self::ActWithApproval => "act_with_approval",
        }
    }
}

#[derive(Serialize, ToSchema, Deserialize, Debug, Clone, Copy, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum AiDataSharingLevel {
    Schema,
    Aggregates,
    #[default]
    Raw,
}

impl AiDataSharingLevel {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Schema => "schema",
            Self::Aggregates => "aggregates",
            Self::Raw => "raw",
        }
    }
}

#[derive(Serialize, ToSchema, Deserialize, Debug, Clone)]
pub struct OrganizationSettingResponse {
    pub data: OrganizationSetting,
    /// The default each stream type resolves to here, computed on read and never stored.
    pub resolved_data_retention: DataRetentionDefaults,
    /// Domains whose sign-ins join this org, through its own mappings or its billing group's.
    #[cfg(feature = "cloud")]
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub joining_domains: Vec<String>,
}

/// Request struct for node listing with region filtering
///
/// Regions can be provided in the request body to filter nodes by region.
/// If no regions are provided, all nodes will be returned.
#[derive(Serialize, Deserialize, Default)]
pub struct NodeListRequest {
    /// List of region names to filter by
    pub regions: Vec<String>,
}
#[derive(Serialize, Deserialize, Debug, Clone, Default)]
pub struct RegionInfo<T> {
    #[serde(flatten)]
    pub clusters: std::collections::HashMap<String, T>,
}

/// Response struct for node listing with nested hierarchy
///
/// Contains a three-level hierarchy with a flat format:
/// 1. Regions at the top level as object keys
/// 2. Clusters within each region as object keys
/// 3. Nodes as arrays directly under each cluster
#[derive(Serialize, Deserialize, Default, ToSchema)]
pub struct NodeListResponse {
    #[serde(flatten)]
    #[schema(value_type = Object)]
    pub regions: std::collections::HashMap<String, RegionInfo<Vec<Node>>>,
}

impl NodeListResponse {
    pub fn new() -> Self {
        Self {
            regions: std::collections::HashMap::new(),
        }
    }

    /// Adds a node to the appropriate region and cluster
    ///
    /// This method will create the region and cluster if they don't exist
    pub fn add_node(&mut self, node: Node, region_name: String, cluster_name: String) {
        let region_entry = self
            .regions
            .entry(region_name.clone())
            .or_insert_with(|| RegionInfo {
                clusters: std::collections::HashMap::new(),
            });

        let cluster_entry = region_entry
            .clusters
            .entry(cluster_name.clone())
            .or_default();

        cluster_entry.push(node);
    }
}

#[derive(Serialize, Deserialize, Default, Clone, Debug, ToSchema)]
pub struct ClusterInfo {
    pub pending_jobs: u64,
}

/// Response struct for cluster info
///
/// Contains a three-level hierarchy with a flat format:
/// 1. Regions at the top level as object keys
/// 2. Clusters within each region as object keys
#[derive(Serialize, Deserialize, Default, ToSchema)]
pub struct ClusterInfoResponse {
    #[schema(value_type = Object)]
    pub regions: std::collections::HashMap<String, RegionInfo<ClusterInfo>>,
}

impl ClusterInfoResponse {
    pub fn add_cluster_info(
        &mut self,
        cluster_info: ClusterInfo,
        cluster_name: String,
        region_name: String,
    ) {
        let region_entry = self
            .regions
            .entry(region_name)
            .or_insert_with(|| RegionInfo {
                clusters: std::collections::HashMap::new(),
            });

        region_entry.clusters.insert(cluster_name, cluster_info);
    }
}

#[cfg(test)]
mod tests {
    use config::meta::cluster::Node;

    use super::*;

    #[test]
    fn test_organization_setting_defaults() {
        let setting = OrganizationSetting::default();
        assert_eq!(setting.trace_id_field_name, "trace_id");
        assert_eq!(setting.span_id_field_name, "span_id");
        assert!(!setting.toggle_ingestion_logs);
        assert!(!setting.enable_streaming_search);
    }

    #[test]
    fn test_node_list_response_add_node() {
        let node = Node {
            name: "node-1".into(),
            ..Default::default()
        };

        let mut response = NodeListResponse::new();
        response.add_node(node.clone(), "us-east".into(), "cluster-a".into());

        let nodes = &response
            .regions
            .get("us-east")
            .unwrap()
            .clusters
            .get("cluster-a")
            .unwrap();
        assert_eq!(nodes.len(), 1);
        assert_eq!(nodes[0].name, "node-1");
    }

    #[test]
    fn test_cluster_info_response_add() {
        let mut response = ClusterInfoResponse::default();
        let info = ClusterInfo { pending_jobs: 5 };

        response.add_cluster_info(info.clone(), "cluster-1".into(), "eu".into());

        let cluster = response
            .regions
            .get("eu")
            .unwrap()
            .clusters
            .get("cluster-1")
            .unwrap();
        assert_eq!(cluster.pending_jobs, 5);
    }

    #[cfg(feature = "cloud")]
    #[test]
    fn test_organization_invite_response_data_serialization() {
        let data = OrganizationInviteResponseData {
            valid_members: Some(vec!["user1@example.com".into(), "user2@example.com".into()]),
            existing_members: Some(vec!["existing@example.com".into()]),
            invalid_email: Some("bad-email".into()),
            ..Default::default()
        };

        let json = serde_json::to_string(&data).unwrap();
        assert!(json.contains("user1@example.com"));
        assert!(json.contains("bad-email"));
    }

    #[cfg(feature = "cloud")]
    #[test]
    fn test_organization_invites_creation() {
        // what does this test exactly?
        let invites = OrganizationInvites {
            invites: vec!["a@example.com".into(), "b@example.com".into()],
            role: UserRole::User,
        };

        assert_eq!(invites.invites.len(), 2);
        assert_eq!(invites.role, UserRole::User);
    }

    #[cfg(feature = "cloud")]
    #[test]
    fn test_organization_invite_user_record() {
        // what does this test exactly?
        let record = OrganizationInviteUserRecord {
            email: "user@example.com".into(),
            first_name: "First".into(),
            last_name: "Last".into(),
            role: "admin".into(),
            status: InviteStatus::Pending,
            expires_at: 999999,
            is_external: true,
            token: "12345".to_string(),
        };

        assert_eq!(record.status, InviteStatus::Pending);
        assert!(record.is_external);
    }

    #[test]
    fn test_organization_default_values() {
        let org = Organization {
            identifier: Default::default(),
            name: "Test Org".to_string(),
            org_type: Default::default(),
            service_account: None,
        };

        assert_eq!(org.identifier, "");
        assert_eq!(org.name, "Test Org");
        assert_eq!(org.org_type, "");
        assert_eq!(org.service_account, None);
    }

    #[test]
    fn test_all_org_list_details_default_plan() {
        let details = AllOrgListDetails {
            id: 123,
            identifier: "org-123".to_string(),
            name: "Test Org".to_string(),
            created_at: 1640995200,
            updated_at: 1640995260,
            org_type: "standard".to_string(),
            plan: Default::default(),
            #[cfg(feature = "cloud")]
            credits_used: 125,
            #[cfg(feature = "cloud")]
            credits_limit: 1_000,
            #[cfg(feature = "cloud")]
            browser_steps_used: 0,
            #[cfg(feature = "cloud")]
            browser_steps_limit: 0,
            #[cfg(feature = "cloud")]
            protocol_steps_used: 0,
            #[cfg(feature = "cloud")]
            status_steps_used: 0,
            #[cfg(feature = "cloud")]
            protocol_steps_limit: 0,
            #[cfg(feature = "cloud")]
            status_steps_limit: 0,
            trial_expires_at: None,
            contract_end_date: None,
            billing_provider: String::new(),
            org_storage_enabled: false,
            status: "active".to_string(),
            deleted_at: None,
            grace_period_days: None,
        };

        assert_eq!(details.plan, 0);
        assert_eq!(details.trial_expires_at, None);
    }

    #[test]
    fn test_organization_response() {
        let user = OrgUser {
            first_name: "Test".to_string(),
            last_name: "User".to_string(),
            email: "test@example.com".to_string(),
        };

        let org_details = OrgDetails {
            id: 1,
            identifier: "org-1".to_string(),
            name: "Org One".to_string(),
            user_email: "admin1@example.com".to_string(),
            ingest_threshold: THRESHOLD,
            search_threshold: THRESHOLD,
            org_type: "basic".to_string(),
            user_obj: user,
            plan: 0,
            owner_email: "admin1@example.com".to_string(),
            owner_first_name: "Admin".to_string(),
            created_at: 1_700_000_000_000_000,
        };

        let response = OrganizationResponse {
            data: vec![org_details],
        };

        assert_eq!(response.data.len(), 1);
        assert_eq!(response.data[0].identifier, "org-1");
        assert_eq!(response.data[0].ingest_threshold, THRESHOLD);
        let json = serde_json::to_value(&response).unwrap();
        assert_eq!(json["data"][0]["created_at"], 1_700_000_000_000_000_i64);
    }

    #[test]
    fn test_all_organization_response() {
        let details1 = AllOrgListDetails {
            id: 1,
            identifier: "org-1".to_string(),
            name: "Org One".to_string(),
            created_at: 1640995200,
            updated_at: 1640995260,
            org_type: "basic".to_string(),
            plan: 0,
            #[cfg(feature = "cloud")]
            credits_used: 0,
            #[cfg(feature = "cloud")]
            credits_limit: 1_000,
            #[cfg(feature = "cloud")]
            browser_steps_used: 0,
            #[cfg(feature = "cloud")]
            browser_steps_limit: 0,
            #[cfg(feature = "cloud")]
            protocol_steps_used: 0,
            #[cfg(feature = "cloud")]
            status_steps_used: 0,
            #[cfg(feature = "cloud")]
            protocol_steps_limit: 0,
            #[cfg(feature = "cloud")]
            status_steps_limit: 0,
            trial_expires_at: None,
            contract_end_date: None,
            billing_provider: String::new(),
            org_storage_enabled: false,
            status: "active".to_string(),
            deleted_at: None,
            grace_period_days: None,
        };

        let details2 = AllOrgListDetails {
            id: 2,
            identifier: "org-2".to_string(),
            name: "Org Two".to_string(),
            created_at: 1640995300,
            updated_at: 1640995360,
            org_type: "premium".to_string(),
            plan: 1,
            #[cfg(feature = "cloud")]
            credits_used: 250,
            #[cfg(feature = "cloud")]
            credits_limit: 2_500,
            #[cfg(feature = "cloud")]
            browser_steps_used: 0,
            #[cfg(feature = "cloud")]
            browser_steps_limit: 0,
            #[cfg(feature = "cloud")]
            protocol_steps_used: 0,
            #[cfg(feature = "cloud")]
            status_steps_used: 0,
            #[cfg(feature = "cloud")]
            protocol_steps_limit: 0,
            #[cfg(feature = "cloud")]
            status_steps_limit: 0,
            trial_expires_at: Some(1641081600),
            contract_end_date: None,
            billing_provider: String::new(),
            org_storage_enabled: true,
            status: "active".to_string(),
            deleted_at: None,
            grace_period_days: None,
        };

        let response = AllOrganizationResponse {
            data: vec![details1, details2],
        };

        assert_eq!(response.data.len(), 2);
        assert_eq!(response.data[0].name, "Org One");
        assert_eq!(response.data[1].name, "Org Two");
    }

    #[cfg(feature = "cloud")]
    #[test]
    fn test_extend_trial_period_request() {
        let request = ExtendTrialPeriodRequest {
            org_id: "org-trial".to_string(),
            new_end_date: 1641081600,
        };

        assert_eq!(request.org_id, "org-trial");
        assert_eq!(request.new_end_date, 1641081600);
    }

    #[cfg(feature = "cloud")]
    #[test]
    fn test_create_external_contract_request_roundtrip() {
        let json = r#"{"org_id":"org-ext","end_date":1893456000000000}"#;
        let req: CreateExternalContractRequest = serde_json::from_str(json).unwrap();
        assert_eq!(req.org_id, "org-ext");
        assert_eq!(req.end_date, 1893456000000000);

        // Round-trip through serialize to ensure both directions agree on the
        // wire format used by the /external_contract endpoint.
        let serialized = serde_json::to_string(&req).unwrap();
        let req2: CreateExternalContractRequest = serde_json::from_str(&serialized).unwrap();
        assert_eq!(req2.org_id, req.org_id);
        assert_eq!(req2.end_date, req.end_date);
    }

    #[cfg(feature = "cloud")]
    #[test]
    fn test_extend_external_contract_request_roundtrip() {
        let json = r#"{"org_id":"org-ext","new_end_date":1893456000000000}"#;
        let req: ExtendExternalContractRequest = serde_json::from_str(json).unwrap();
        assert_eq!(req.org_id, "org-ext");
        assert_eq!(req.new_end_date, 1893456000000000);

        let serialized = serde_json::to_string(&req).unwrap();
        let req2: ExtendExternalContractRequest = serde_json::from_str(&serialized).unwrap();
        assert_eq!(req2.org_id, req.org_id);
        assert_eq!(req2.new_end_date, req.new_end_date);
    }

    #[test]
    fn test_all_org_list_details_with_contract_fields_serialization() {
        // External-contract orgs surface contract_end_date + billing_provider,
        // and contract_end_date must be omitted when null.
        let with_contract = AllOrgListDetails {
            id: 7,
            identifier: "org-ext".to_string(),
            name: "External Org".to_string(),
            created_at: 1640995200,
            updated_at: 1640995260,
            org_type: "custom".to_string(),
            plan: 3, // ExternalContract
            #[cfg(feature = "cloud")]
            credits_used: 400,
            #[cfg(feature = "cloud")]
            credits_limit: 5_000,
            #[cfg(feature = "cloud")]
            browser_steps_used: 0,
            #[cfg(feature = "cloud")]
            browser_steps_limit: 0,
            #[cfg(feature = "cloud")]
            protocol_steps_used: 0,
            #[cfg(feature = "cloud")]
            status_steps_used: 0,
            #[cfg(feature = "cloud")]
            protocol_steps_limit: 0,
            #[cfg(feature = "cloud")]
            status_steps_limit: 0,
            trial_expires_at: Some(1641081600),
            contract_end_date: Some(1893456000000000),
            billing_provider: "no_op".to_string(),
            org_storage_enabled: true,
            status: "active".to_string(),
            deleted_at: None,
            grace_period_days: None,
        };

        let v = serde_json::to_value(&with_contract).unwrap();
        assert_eq!(v["contract_end_date"], 1893456000000000_i64);
        assert_eq!(v["billing_provider"], "no_op");
        assert_eq!(v["plan"], 3);
        #[cfg(feature = "cloud")]
        {
            assert_eq!(v["credits_used"], 400);
            assert_eq!(v["credits_limit"], 5_000);
        }

        let without_contract = AllOrgListDetails {
            id: 8,
            identifier: "org-free".to_string(),
            name: "Free Org".to_string(),
            created_at: 1640995200,
            updated_at: 1640995260,
            org_type: "custom".to_string(),
            plan: 0,
            #[cfg(feature = "cloud")]
            credits_used: 0,
            #[cfg(feature = "cloud")]
            credits_limit: 1_000,
            #[cfg(feature = "cloud")]
            browser_steps_used: 0,
            #[cfg(feature = "cloud")]
            browser_steps_limit: 0,
            #[cfg(feature = "cloud")]
            protocol_steps_used: 0,
            #[cfg(feature = "cloud")]
            status_steps_used: 0,
            #[cfg(feature = "cloud")]
            protocol_steps_limit: 0,
            #[cfg(feature = "cloud")]
            status_steps_limit: 0,
            trial_expires_at: Some(1641081600),
            contract_end_date: None,
            billing_provider: String::new(),
            org_storage_enabled: true,
            status: "active".to_string(),
            deleted_at: None,
            grace_period_days: None,
        };

        let v = serde_json::to_value(&without_contract).unwrap();
        assert!(
            v.get("contract_end_date").is_none(),
            "contract_end_date should be omitted when None: {v}"
        );
        assert_eq!(v["billing_provider"], "");
    }

    #[test]
    fn test_organization_setting_with_trial_expiry() {
        let setting = OrganizationSetting {
            free_trial_expiry: Some(1641081600),
            ..Default::default()
        };

        assert_eq!(setting.free_trial_expiry, Some(1641081600));
        assert_eq!(setting.trace_id_field_name, "trace_id");
        assert_eq!(setting.span_id_field_name, "span_id");
    }

    #[test]
    fn stored_settings_without_ai_keep_todays_assistant_behaviour() {
        let stored: OrganizationSetting =
            serde_json::from_str(r#"{"scrape_interval":15}"#).unwrap();
        assert!(stored.ai.is_none());
        let partial: OrgAiSettings = serde_json::from_str(r#"{"enabled":false}"#).unwrap();
        assert!(!partial.enabled);
        assert_eq!(partial.permission_tier, AiPermissionTier::ActWithApproval);
        assert_eq!(partial.data_sharing_level, AiDataSharingLevel::Raw);
        assert!(partial.org_sharing.is_none() && partial.public_sharing.is_none());
        let json = serde_json::to_value(OrganizationSetting::default()).unwrap();
        assert!(json.get("ai").is_none());
    }

    #[test]
    fn test_organization_setting_response() {
        let setting = OrganizationSetting::default();
        let response = OrganizationSettingResponse {
            data: setting.clone(),
            resolved_data_retention: DataRetentionDefaults::default(),
            #[cfg(feature = "cloud")]
            joining_domains: Vec::new(),
        };

        assert_eq!(
            response.data.trace_id_field_name,
            setting.trace_id_field_name
        );
        assert_eq!(response.data.span_id_field_name, setting.span_id_field_name);
    }

    #[test]
    fn test_node_list_response_multiple_regions() {
        let node1 = Node {
            name: "node-1".to_string(),
            ..Default::default()
        };

        let node2 = Node {
            name: "node-2".to_string(),
            ..Default::default()
        };

        let mut response = NodeListResponse::new();
        response.add_node(
            node1.clone(),
            "us-east".to_string(),
            "cluster-a".to_string(),
        );
        response.add_node(
            node2.clone(),
            "eu-west".to_string(),
            "cluster-b".to_string(),
        );

        assert_eq!(response.regions.len(), 2);
        assert!(response.regions.contains_key("us-east"));
        assert!(response.regions.contains_key("eu-west"));

        let us_nodes = &response
            .regions
            .get("us-east")
            .unwrap()
            .clusters
            .get("cluster-a")
            .unwrap();
        assert_eq!(us_nodes.len(), 1);
        assert_eq!(us_nodes[0].name, "node-1");

        let eu_nodes = &response
            .regions
            .get("eu-west")
            .unwrap()
            .clusters
            .get("cluster-b")
            .unwrap();
        assert_eq!(eu_nodes.len(), 1);
        assert_eq!(eu_nodes[0].name, "node-2");
    }

    #[test]
    fn test_cluster_info_response_multiple_clusters() {
        let mut response = ClusterInfoResponse::default();

        let info1 = ClusterInfo { pending_jobs: 5 };
        let info2 = ClusterInfo { pending_jobs: 10 };

        response.add_cluster_info(
            info1.clone(),
            "cluster-1".to_string(),
            "us-east".to_string(),
        );
        response.add_cluster_info(
            info2.clone(),
            "cluster-2".to_string(),
            "us-east".to_string(),
        );

        assert_eq!(response.regions.len(), 1);
        let region = response.regions.get("us-east").unwrap();
        assert_eq!(region.clusters.len(), 2);
        assert_eq!(region.clusters.get("cluster-1").unwrap().pending_jobs, 5);
        assert_eq!(region.clusters.get("cluster-2").unwrap().pending_jobs, 10);
    }

    #[cfg(feature = "cloud")]
    #[test]
    fn test_organization_invite_response() {
        let data = OrganizationInviteResponseData {
            valid_members: Some(vec!["user1@example.com".to_string()]),
            existing_members: None,
            invalid_email: None,
            ..Default::default()
        };

        let response = OrganizationInviteResponse {
            data,
            message: "Invitation sent successfully".to_string(),
        };

        assert_eq!(response.message, "Invitation sent successfully");
        assert!(response.data.valid_members.is_some());
        assert_eq!(response.data.valid_members.as_ref().unwrap().len(), 1);
    }

    #[test]
    fn test_trigger_status_from_search_results_pipelines_all_healthy() {
        let results = vec![
            TriggerStatusSearchResult {
                module: usage::TriggerDataType::DerivedStream,
                status: usage::RunOutcome::Firing,
            },
            TriggerStatusSearchResult {
                module: usage::TriggerDataType::DerivedStream,
                status: usage::RunOutcome::Normal,
            },
        ];

        let status =
            TriggerStatus::from_search_results(&results, usage::TriggerDataType::DerivedStream);

        assert_eq!(status.healthy, 2);
        assert_eq!(status.failed, 0);
        assert_eq!(status.warning, 0);
    }

    #[test]
    fn test_trigger_status_from_search_results_alerts_with_failures() {
        let results = vec![
            TriggerStatusSearchResult {
                module: usage::TriggerDataType::Alert,
                status: usage::RunOutcome::Firing,
            },
            TriggerStatusSearchResult {
                module: usage::TriggerDataType::Alert,
                status: usage::RunOutcome::Error,
            },
            TriggerStatusSearchResult {
                module: usage::TriggerDataType::Alert,
                status: usage::RunOutcome::Error,
            },
        ];

        let status = TriggerStatus::from_search_results(&results, usage::TriggerDataType::Alert);

        assert_eq!(status.healthy, 1);
        assert_eq!(status.failed, 2);
        assert_eq!(status.warning, 0);
    }

    #[test]
    fn test_trigger_status_from_search_results_with_warnings() {
        let results = vec![
            TriggerStatusSearchResult {
                module: usage::TriggerDataType::DerivedStream,
                status: usage::RunOutcome::Firing,
            },
            TriggerStatusSearchResult {
                module: usage::TriggerDataType::DerivedStream,
                status: usage::RunOutcome::Skipped,
            },
            TriggerStatusSearchResult {
                module: usage::TriggerDataType::DerivedStream,
                status: usage::RunOutcome::Skipped,
            },
        ];

        let status =
            TriggerStatus::from_search_results(&results, usage::TriggerDataType::DerivedStream);

        assert_eq!(status.healthy, 1);
        assert_eq!(status.failed, 0);
        assert_eq!(status.warning, 2);
    }

    #[test]
    fn test_trigger_status_from_search_results_mixed_statuses() {
        let results = vec![
            TriggerStatusSearchResult {
                module: usage::TriggerDataType::Alert,
                status: usage::RunOutcome::Firing,
            },
            TriggerStatusSearchResult {
                module: usage::TriggerDataType::Alert,
                status: usage::RunOutcome::Error,
            },
            TriggerStatusSearchResult {
                module: usage::TriggerDataType::Alert,
                status: usage::RunOutcome::Skipped,
            },
            TriggerStatusSearchResult {
                module: usage::TriggerDataType::Alert,
                status: usage::RunOutcome::Normal,
            },
        ];

        let status = TriggerStatus::from_search_results(&results, usage::TriggerDataType::Alert);

        assert_eq!(status.healthy, 2); // Completed + ConditionNotSatisfied
        assert_eq!(status.failed, 1);
        assert_eq!(status.warning, 1); // Skipped
    }

    #[test]
    fn test_trigger_status_from_search_results_empty() {
        let results = vec![];

        let status = TriggerStatus::from_search_results(&results, usage::TriggerDataType::Alert);

        assert_eq!(status.healthy, 0);
        assert_eq!(status.failed, 0);
        assert_eq!(status.warning, 0);
    }

    #[test]
    fn test_trigger_status_from_search_results_filter_by_module() {
        // Mix of different modules - should only count DerivedStream
        let results = vec![
            TriggerStatusSearchResult {
                module: usage::TriggerDataType::DerivedStream,
                status: usage::RunOutcome::Firing,
            },
            TriggerStatusSearchResult {
                module: usage::TriggerDataType::Alert,
                status: usage::RunOutcome::Error,
            },
            TriggerStatusSearchResult {
                module: usage::TriggerDataType::DerivedStream,
                status: usage::RunOutcome::Error,
            },
        ];

        let status =
            TriggerStatus::from_search_results(&results, usage::TriggerDataType::DerivedStream);

        assert_eq!(status.healthy, 1);
        assert_eq!(status.failed, 1);
        assert_eq!(status.warning, 0);
    }

    #[test]
    fn test_trigger_status_from_search_results_no_matching_module() {
        let results = vec![
            TriggerStatusSearchResult {
                module: usage::TriggerDataType::Alert,
                status: usage::RunOutcome::Firing,
            },
            TriggerStatusSearchResult {
                module: usage::TriggerDataType::Alert,
                status: usage::RunOutcome::Error,
            },
        ];

        // Query for DerivedStream when only Alert results exist
        let status =
            TriggerStatus::from_search_results(&results, usage::TriggerDataType::DerivedStream);

        assert_eq!(status.healthy, 0);
        assert_eq!(status.failed, 0);
        assert_eq!(status.warning, 0);
    }

    #[test]
    fn test_trigger_status_from_search_results_all_failed() {
        let results = vec![
            TriggerStatusSearchResult {
                module: usage::TriggerDataType::Alert,
                status: usage::RunOutcome::Error,
            },
            TriggerStatusSearchResult {
                module: usage::TriggerDataType::Alert,
                status: usage::RunOutcome::Error,
            },
            TriggerStatusSearchResult {
                module: usage::TriggerDataType::Alert,
                status: usage::RunOutcome::Error,
            },
        ];

        let status = TriggerStatus::from_search_results(&results, usage::TriggerDataType::Alert);

        assert_eq!(status.healthy, 0);
        assert_eq!(status.failed, 3);
        assert_eq!(status.warning, 0);
    }

    #[test]
    fn test_trigger_status_from_search_results_all_skipped() {
        let results = vec![
            TriggerStatusSearchResult {
                module: usage::TriggerDataType::DerivedStream,
                status: usage::RunOutcome::Skipped,
            },
            TriggerStatusSearchResult {
                module: usage::TriggerDataType::DerivedStream,
                status: usage::RunOutcome::Skipped,
            },
        ];

        let status =
            TriggerStatus::from_search_results(&results, usage::TriggerDataType::DerivedStream);

        assert_eq!(status.healthy, 0);
        assert_eq!(status.failed, 0);
        assert_eq!(status.warning, 2);
    }

    #[test]
    fn test_org_setting_payload_all_none_absent() {
        let payload = OrganizationSettingPayload {
            scrape_interval: None,
            trace_id_field_name: None,
            span_id_field_name: None,
            toggle_ingestion_logs: None,
            streaming_aggregation_enabled: None,
            enable_streaming_search: None,
            min_auto_refresh_interval: None,
            light_mode_theme_color: None,
            dark_mode_theme_color: None,
            max_series_per_query: None,
            usage_stream_enabled: None,
            red_insights_enabled: None,
            oncall_lock_screen: None,
            oncall_require_unlock: None,
            ai_rca_thread_tool_output: None,
            #[cfg(feature = "enterprise")]
            claim_parser_function: None,
            #[cfg(feature = "enterprise")]
            data_retention: None,
            cross_links: None,
            #[cfg(feature = "cloud")]
            domain_org_mappings: None,
            #[cfg(feature = "cloud")]
            sso_domain_connectors: None,
            #[cfg(feature = "cloud")]
            domain_management_config: None,
            #[cfg(feature = "cloud")]
            enforce_allowed_orgs_only: None,
            #[cfg(feature = "cloud")]
            budget_config: None,
        };
        let json = serde_json::to_value(&payload).unwrap();
        let obj = json.as_object().unwrap();
        assert!(!obj.contains_key("scrape_interval"));
        assert!(!obj.contains_key("trace_id_field_name"));
        assert!(!obj.contains_key("span_id_field_name"));
        assert!(!obj.contains_key("toggle_ingestion_logs"));
        assert!(!obj.contains_key("streaming_aggregation_enabled"));
        assert!(!obj.contains_key("enable_streaming_search"));
        assert!(!obj.contains_key("min_auto_refresh_interval"));
        assert!(!obj.contains_key("light_mode_theme_color"));
        assert!(!obj.contains_key("dark_mode_theme_color"));
        assert!(!obj.contains_key("max_series_per_query"));
        assert!(!obj.contains_key("usage_stream_enabled"));
        assert!(!obj.contains_key("red_insights_enabled"));
        assert!(!obj.contains_key("cross_links"));
    }

    #[test]
    fn test_org_creation_response_service_account_absent_when_none() {
        let resp = OrganizationCreationResponse {
            organization: Organization {
                identifier: "id".to_string(),
                name: "org".to_string(),
                org_type: "custom".to_string(),
                service_account: None,
            },
            service_account: None,
        };
        let json = serde_json::to_value(&resp).unwrap();
        let obj = json.as_object().unwrap();
        // Organization.service_account=None flattens in as null;
        // OrganizationCreationResponse.service_account=None is skipped via skip_serializing_if.
        // The key exists (null from Organization), but it is not a ServiceAccountTokenInfo object.
        let sa_val = obj.get("service_account");
        assert!(sa_val.map(|v| v.is_null()).unwrap_or(true));
    }

    #[test]
    fn test_org_creation_response_service_account_present_when_some() {
        let resp = OrganizationCreationResponse {
            organization: Organization {
                identifier: "id".to_string(),
                name: "org".to_string(),
                org_type: "custom".to_string(),
                service_account: None,
            },
            service_account: Some(ServiceAccountTokenInfo {
                email: "sa@test.com".to_string(),
                token: "tok".to_string(),
                role: "admin".to_string(),
                message: "msg".to_string(),
            }),
        };
        let json = serde_json::to_value(&resp).unwrap();
        assert!(json.as_object().unwrap().contains_key("service_account"));
    }

    #[test]
    fn test_org_setting_optional_fields_absent_when_none() {
        let setting = OrganizationSetting {
            scrape_interval: 15,
            trace_id_field_name: "traceid".to_string(),
            span_id_field_name: "spanid".to_string(),
            toggle_ingestion_logs: false,
            streaming_aggregation_enabled: false,
            enable_streaming_search: false,
            min_auto_refresh_interval: 0,
            free_trial_expiry: None,
            light_mode_theme_color: None,
            dark_mode_theme_color: None,
            max_series_per_query: None,
            usage_stream_enabled: false,
            red_insights_enabled: false,
            oncall_lock_screen: default_oncall_lock_screen(),
            oncall_require_unlock: false,
            ai_rca_thread_tool_output: false,
            #[cfg(feature = "enterprise")]
            security_cases: Default::default(),
            #[cfg(feature = "enterprise")]
            autoobserve: Default::default(),
            #[cfg(feature = "enterprise")]
            security_tuning: Default::default(),
            #[cfg(feature = "enterprise")]
            security_queue: Default::default(),
            #[cfg(feature = "enterprise")]
            security_source_silence: Default::default(),
            #[cfg(feature = "enterprise")]
            security_risk: Default::default(),
            #[cfg(feature = "enterprise")]
            claim_parser_function: String::new(),
            #[cfg(feature = "enterprise")]
            data_retention: DataRetentionDefaults::default(),
            cross_links: vec![],
            org_storage_enabled: false,
            #[cfg(feature = "cloud")]
            domain_org_mappings: vec![],
            ai: None,
            #[cfg(feature = "cloud")]
            sso_domain_connectors: vec![],
            #[cfg(feature = "cloud")]
            domain_management_config: Default::default(),
            #[cfg(feature = "cloud")]
            enforce_allowed_orgs_only: false,
            #[cfg(feature = "cloud")]
            budget_config: vec![],
        };
        let json = serde_json::to_value(&setting).unwrap();
        let obj = json.as_object().unwrap();
        assert!(!obj.contains_key("free_trial_expiry"));
        assert!(!obj.contains_key("light_mode_theme_color"));
        assert!(!obj.contains_key("dark_mode_theme_color"));
        assert!(!obj.contains_key("max_series_per_query"));
    }

    #[test]
    fn test_org_setting_optional_fields_present_when_some() {
        let setting = OrganizationSetting {
            scrape_interval: 15,
            trace_id_field_name: "traceid".to_string(),
            span_id_field_name: "spanid".to_string(),
            toggle_ingestion_logs: false,
            streaming_aggregation_enabled: false,
            enable_streaming_search: false,
            min_auto_refresh_interval: 0,
            free_trial_expiry: Some(9999999),
            light_mode_theme_color: Some("#fff".to_string()),
            dark_mode_theme_color: Some("#000".to_string()),
            max_series_per_query: Some(1000),
            usage_stream_enabled: false,
            red_insights_enabled: false,
            oncall_lock_screen: default_oncall_lock_screen(),
            oncall_require_unlock: false,
            ai_rca_thread_tool_output: false,
            #[cfg(feature = "enterprise")]
            security_cases: Default::default(),
            #[cfg(feature = "enterprise")]
            autoobserve: Default::default(),
            #[cfg(feature = "enterprise")]
            security_tuning: Default::default(),
            #[cfg(feature = "enterprise")]
            security_queue: Default::default(),
            #[cfg(feature = "enterprise")]
            security_source_silence: Default::default(),
            #[cfg(feature = "enterprise")]
            security_risk: Default::default(),
            #[cfg(feature = "enterprise")]
            claim_parser_function: String::new(),
            #[cfg(feature = "enterprise")]
            data_retention: DataRetentionDefaults::default(),
            cross_links: vec![],
            org_storage_enabled: false,
            #[cfg(feature = "cloud")]
            domain_org_mappings: vec![],
            ai: None,
            #[cfg(feature = "cloud")]
            sso_domain_connectors: vec![],
            #[cfg(feature = "cloud")]
            domain_management_config: Default::default(),
            #[cfg(feature = "cloud")]
            enforce_allowed_orgs_only: false,
            #[cfg(feature = "cloud")]
            budget_config: vec![],
        };
        let json = serde_json::to_value(&setting).unwrap();
        let obj = json.as_object().unwrap();
        assert!(obj.contains_key("free_trial_expiry"));
        assert!(obj.contains_key("light_mode_theme_color"));
        assert!(obj.contains_key("dark_mode_theme_color"));
        assert!(obj.contains_key("max_series_per_query"));
    }

    /// In OSS / self-hosted enterprise builds (cloud feature off), usage stream
    /// self-reporting must NOT be on by default — the default helper and the
    /// struct default both stay `false`, and a stored setting that omits the
    /// field deserializes to `false`.
    #[cfg(not(feature = "cloud"))]
    #[test]
    fn test_usage_stream_enabled_defaults_off_when_not_cloud() {
        assert!(!default_usage_stream_enabled());
        assert!(!OrganizationSetting::default().usage_stream_enabled);

        // A stored setting missing the field falls back to the (false) default.
        let json = r#"{
            "scrape_interval": 15,
            "trace_id_field_name": "trace_id",
            "span_id_field_name": "span_id"
        }"#;
        let parsed: OrganizationSetting = serde_json::from_str(json).unwrap();
        assert!(!parsed.usage_stream_enabled);
    }

    #[cfg(feature = "cloud")]
    #[test]
    fn test_usage_stream_enabled_defaults_off_in_cloud() {
        // Own-org usage reporting is OFF by default on cloud; orgs opt in explicitly.
        assert!(!default_usage_stream_enabled());
        assert!(!OrganizationSetting::default().usage_stream_enabled);

        // A stored setting missing the field falls back to the (false) default.
        let json = r#"{
            "scrape_interval": 15,
            "trace_id_field_name": "trace_id",
            "span_id_field_name": "span_id"
        }"#;
        let parsed: OrganizationSetting = serde_json::from_str(json).unwrap();
        assert!(!parsed.usage_stream_enabled);
    }

    /// An explicit value always wins over the default, in every build — this is
    /// what makes a per-org opt-out (or opt-in) stick.
    #[test]
    fn test_usage_stream_enabled_explicit_value_is_respected() {
        let json_true = r#"{
            "scrape_interval": 15,
            "trace_id_field_name": "trace_id",
            "span_id_field_name": "span_id",
            "usage_stream_enabled": true
        }"#;
        let parsed: OrganizationSetting = serde_json::from_str(json_true).unwrap();
        assert!(parsed.usage_stream_enabled);

        let json_false = r#"{
            "scrape_interval": 15,
            "trace_id_field_name": "trace_id",
            "span_id_field_name": "span_id",
            "usage_stream_enabled": false
        }"#;
        let parsed: OrganizationSetting = serde_json::from_str(json_false).unwrap();
        assert!(!parsed.usage_stream_enabled);
    }

    #[test]
    fn test_red_insights_enabled_defaults_off_and_round_trips() {
        assert!(!OrganizationSetting::default().red_insights_enabled);
        let legacy: OrganizationSetting =
            serde_json::from_str(r#"{"scrape_interval": 15}"#).unwrap();
        assert!(!legacy.red_insights_enabled);
        let on: OrganizationSetting =
            serde_json::from_str(r#"{"scrape_interval": 15, "red_insights_enabled": true}"#)
                .unwrap();
        assert!(on.red_insights_enabled);
        let payload: OrganizationSettingPayload =
            serde_json::from_str(r#"{"red_insights_enabled": true}"#).unwrap();
        assert_eq!(payload.red_insights_enabled, Some(true));
    }

    #[cfg(not(feature = "enterprise"))]
    #[test]
    fn test_org_data_retention_absent_outside_enterprise() {
        let json = serde_json::to_value(OrganizationSetting::default()).unwrap();
        assert!(json.get("data_retention").is_none());
        let payload: OrganizationSettingPayload =
            serde_json::from_str(r#"{"data_retention": {"default": 30}}"#).unwrap();
        assert!(
            serde_json::to_value(payload)
                .unwrap()
                .get("data_retention")
                .is_none()
        );
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_org_data_retention_defaults_to_inherit_on_stored_records() {
        let legacy: OrganizationSetting = serde_json::from_str("{}").unwrap();
        assert_eq!(legacy.data_retention, DataRetentionDefaults::default());
        let partial: OrganizationSetting =
            serde_json::from_str(r#"{"data_retention": {"metrics": 180}}"#).unwrap();
        assert_eq!(partial.data_retention.metrics, 180);
        assert_eq!(partial.data_retention.logs, 0);
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_org_data_retention_payload_refuses_unknown_keys() {
        let payload = |json| serde_json::from_str::<OrganizationSettingPayload>(json);
        assert!(payload(r#"{"data_retention": {"index": 7}}"#).is_err());
        let accepted = payload(r#"{"data_retention": {"profiles": 7}}"#).unwrap();
        assert_eq!(accepted.data_retention.unwrap().profiles, 7);
        assert!(payload("{}").unwrap().data_retention.is_none());
    }
}
