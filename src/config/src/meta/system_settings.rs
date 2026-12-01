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

//! System Settings Types
//!
//! This module defines the types for the multi-level settings system.
//! Settings can be stored at three levels:
//! - System: Global defaults for all organizations
//! - Org: Organization-specific overrides
//! - User: User-specific preferences within an organization
//!
//! Resolution order (most specific wins):
//! 1. User level (if user_id provided)
//! 2. Org level (if org_id provided)
//! 3. System level (global defaults)

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use utoipa::ToSchema;

use crate::{
    meta::{
        alerts::{incident_chat::ChatSettings, incidents::IncidentSeverity},
        status_pages::Impact,
    },
    stats::MemorySize,
    utils::str::is_valid_email,
};

/// Setting scope levels
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum SettingScope {
    /// Global system-level settings (defaults for all orgs)
    System,
    /// Organization-level settings (overrides system defaults)
    Org,
    /// User-level settings within an organization
    User,
}

impl SettingScope {
    pub fn as_str(&self) -> &'static str {
        match self {
            SettingScope::System => "system",
            SettingScope::Org => "org",
            SettingScope::User => "user",
        }
    }
}

impl std::fmt::Display for SettingScope {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.as_str())
    }
}

impl std::str::FromStr for SettingScope {
    type Err = String;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.to_lowercase().as_str() {
            "system" => Ok(SettingScope::System),
            "org" => Ok(SettingScope::Org),
            "user" => Ok(SettingScope::User),
            _ => Err(format!("Invalid setting scope: {}", s)),
        }
    }
}

/// Common setting categories for organizing settings
///
/// NOTE: This enum provides a set of common categories but is not exhaustive.
/// The `setting_category` field in `SystemSetting` is an `Option<String>` to allow
/// for custom categories beyond these predefined ones. Use these constants for
/// consistency when applicable, but feel free to use custom category strings
/// for domain-specific settings.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum SettingCategory {
    /// Correlation and service identity settings
    Correlation,
    /// UI/UX preferences
    Ui,
    /// Alert and notification settings
    Alerts,
    /// Data retention settings
    Retention,
    /// Search settings
    Search,
    /// Ingestion settings
    Ingestion,
    /// General/miscellaneous settings
    General,
    /// Authentication and access-control settings
    Security,
    Incidents,
}

impl SettingCategory {
    pub fn as_str(&self) -> &'static str {
        match self {
            SettingCategory::Correlation => "correlation",
            SettingCategory::Ui => "ui",
            SettingCategory::Alerts => "alerts",
            SettingCategory::Retention => "retention",
            SettingCategory::Search => "search",
            SettingCategory::Ingestion => "ingestion",
            SettingCategory::General => "general",
            SettingCategory::Security => "security",
            SettingCategory::Incidents => "incidents",
        }
    }
}

impl std::fmt::Display for SettingCategory {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.as_str())
    }
}

impl std::str::FromStr for SettingCategory {
    type Err = String;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.to_lowercase().as_str() {
            "correlation" => Ok(SettingCategory::Correlation),
            "ui" => Ok(SettingCategory::Ui),
            "alerts" => Ok(SettingCategory::Alerts),
            "retention" => Ok(SettingCategory::Retention),
            "search" => Ok(SettingCategory::Search),
            "ingestion" => Ok(SettingCategory::Ingestion),
            "general" => Ok(SettingCategory::General),
            "security" => Ok(SettingCategory::Security),
            "incidents" => Ok(SettingCategory::Incidents),
            _ => Err(format!("Invalid setting category: {}", s)),
        }
    }
}

/// Well-known setting keys
pub mod keys {
    /// Semantic field groups for dimension extraction
    pub const SEMANTIC_FIELD_GROUPS: &str = "semantic_field_groups";
    /// Gen-AI agent name/id fallback mapping
    pub const GEN_AI_AGENT_MAPPING: &str = "gen_ai_agent_mapping";
    /// Agent-signals failure taxonomy (error-detail fields + classification rules)
    pub const AGENT_SIGNALS_TAXONOMY: &str = "agent_signals_taxonomy";
    /// UI theme preference
    pub const THEME: &str = "theme";
    /// Scrape interval for metrics
    pub const SCRAPE_INTERVAL: &str = "scrape_interval";
    /// Trace ID field name
    pub const TRACE_ID_FIELD_NAME: &str = "trace_id_field_name";
    /// Span ID field name
    pub const SPAN_ID_FIELD_NAME: &str = "span_id_field_name";
    /// Toggle ingestion logs
    pub const TOGGLE_INGESTION_LOGS: &str = "toggle_ingestion_logs";
    /// Streaming aggregation enabled
    pub const STREAMING_AGGREGATION_ENABLED: &str = "streaming_aggregation_enabled";
    /// Enable streaming search
    pub const ENABLE_STREAMING_SEARCH: &str = "enable_streaming_search";
    /// Minimum auto refresh interval
    pub const MIN_AUTO_REFRESH_INTERVAL: &str = "min_auto_refresh_interval";
    /// Light mode theme color
    pub const LIGHT_MODE_THEME_COLOR: &str = "light_mode_theme_color";
    /// Dark mode theme color
    pub const DARK_MODE_THEME_COLOR: &str = "dark_mode_theme_color";
    /// Instance-wide authentication policy for native users
    pub const PASSWORD_POLICY: &str = "password_policy";
    pub const APPROVERS: &str = "approvers";
    pub const REVIEW_POLICY: &str = "review_policy";
    pub const RECIPIENTS: &str = "recipients";
    pub const UPDATE_INTERVAL_MIN: &str = "update_interval_min";
    pub const RECOVERY_DEFAULTS: &str = "recovery_defaults";
    pub const AUTO_RESOLVE_AT_HELD: &str = "auto_resolve_at_held";
    pub const AUTO_RESOLVE_AUTORESOLVE_FIXES: &str = "auto_resolve_autoresolve_fixes";
    pub const AUTORESOLVE_REPLAN_ON_RELAPSE: &str = "autoresolve_replan_on_relapse";
    pub const AUTORESOLVE_APPROVE_IN_INCIDENT_CHANNEL: &str =
        "autoresolve_approve_in_incident_channel";
    pub const STATUS_PAGE_ID: &str = "status_page_id";
    pub const STATUS_PAGE_MODE: &str = "status_page_mode";
    pub const STATUS_PAGE_AUTO_SEVERITIES: &str = "status_page_auto_severities";
    pub const STATUS_PAGE_IMPACT_BY_SEVERITY: &str = "status_page_impact_by_severity";
    pub const STATUS_PAGE_COMPONENTS: &str = "status_page_components";
    pub const CHAT_CHANNEL_PER_INCIDENT: &str = "chat_channel_per_incident";
    pub const CHAT_CHANNEL_SEVERITIES: &str = "chat_channel_severities";
    pub const CHAT_CHANNEL_NAME_PATTERN: &str = "chat_channel_name_pattern";
    pub const CHAT_CHANNEL_VISIBILITY: &str = "chat_channel_visibility";
    pub const CHAT_CHANNEL_ARCHIVE_DAYS: &str = "chat_channel_archive_days";
}

pub const INCIDENT_SETTING_KEYS: [&str; 5] = [
    keys::REVIEW_POLICY,
    keys::APPROVERS,
    keys::RECIPIENTS,
    keys::UPDATE_INTERVAL_MIN,
    keys::RECOVERY_DEFAULTS,
];

pub const STATUS_PAGE_SETTING_KEYS: [&str; 5] = [
    keys::STATUS_PAGE_ID,
    keys::STATUS_PAGE_MODE,
    keys::STATUS_PAGE_AUTO_SEVERITIES,
    keys::STATUS_PAGE_IMPACT_BY_SEVERITY,
    keys::STATUS_PAGE_COMPONENTS,
];

pub const CHAT_SETTING_KEYS: [&str; 5] = [
    keys::CHAT_CHANNEL_PER_INCIDENT,
    keys::CHAT_CHANNEL_SEVERITIES,
    keys::CHAT_CHANNEL_NAME_PATTERN,
    keys::CHAT_CHANNEL_VISIBILITY,
    keys::CHAT_CHANNEL_ARCHIVE_DAYS,
];

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum StatusPageMode {
    #[default]
    Ask,
    Auto,
}

impl StatusPageMode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Ask => "ask",
            Self::Auto => "auto",
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StatusPageComponentMapping {
    pub component_id: String,
    pub service: String,
}

#[derive(Debug, Clone)]
pub struct StatusPageSettings {
    pub page_id: Option<String>,
    pub mode: StatusPageMode,
    pub auto_severities: Vec<IncidentSeverity>,
    pub impact_by_severity: BTreeMap<IncidentSeverity, Impact>,
    pub components: Vec<StatusPageComponentMapping>,
}

impl StatusPageSettings {
    pub fn parse(values: &BTreeMap<String, Value>) -> Result<Self, String> {
        let value = |key| {
            values
                .get(key)
                .cloned()
                .unwrap_or_else(|| Self::default_value(key))
        };
        let mut impact_by_severity =
            parse_impact_map(&Self::default_value(keys::STATUS_PAGE_IMPACT_BY_SEVERITY))?;
        impact_by_severity.extend(parse_impact_map(&value(
            keys::STATUS_PAGE_IMPACT_BY_SEVERITY,
        ))?);
        Ok(Self {
            page_id: parse_page_id(&value(keys::STATUS_PAGE_ID))?,
            mode: parse_mode(&value(keys::STATUS_PAGE_MODE))?,
            auto_severities: parse_severities(&value(keys::STATUS_PAGE_AUTO_SEVERITIES))?,
            impact_by_severity,
            components: parse_components(&value(keys::STATUS_PAGE_COMPONENTS))?,
        })
    }

    pub fn default_value(key: &str) -> Value {
        match key {
            keys::STATUS_PAGE_MODE => json!(StatusPageMode::default()),
            keys::STATUS_PAGE_AUTO_SEVERITIES => json!("P1,P2"),
            keys::STATUS_PAGE_IMPACT_BY_SEVERITY => {
                json!(r#"{"P1":"major_outage","P2":"partial_outage","P3":"degraded","P4":"none"}"#)
            }
            keys::STATUS_PAGE_COMPONENTS => json!("[]"),
            _ => Value::Null,
        }
    }
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct IncidentRecoveryDefaults {
    pub pass_window_multiplier: u32,
    pub soak_min_secs: i32,
    pub per_scope: bool,
}

/// A system setting record
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct SystemSetting {
    /// Unique identifier
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<i64>,
    /// Setting scope (system, org, user)
    pub scope: SettingScope,
    /// Organization ID (required for org/user scope)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub org_id: Option<String>,
    /// User ID (required for user scope)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_id: Option<String>,
    /// Setting key identifier
    pub setting_key: String,
    /// Optional category for grouping
    #[serde(skip_serializing_if = "Option::is_none")]
    pub setting_category: Option<String>,
    /// The setting value (JSON)
    pub setting_value: serde_json::Value,
    /// Optional description
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Created timestamp (microseconds)
    #[serde(default)]
    pub created_at: i64,
    /// Updated timestamp (microseconds)
    #[serde(default)]
    pub updated_at: i64,
    /// User who created this setting
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_by: Option<String>,
    /// User who last updated this setting
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_by: Option<String>,
}

impl MemorySize for SystemSetting {
    fn mem_size(&self) -> usize {
        std::mem::size_of::<SystemSetting>()
            + self.org_id.mem_size()
            + self.user_id.mem_size()
            + self.setting_key.mem_size()
            + self.setting_category.mem_size()
            + self.setting_value.to_string().mem_size()
            + self.description.mem_size()
            + self.updated_at.mem_size()
            + self.created_by.mem_size()
            + self.updated_by.mem_size()
    }
}

impl SystemSetting {
    /// Create a new system-level setting
    pub fn new_system(key: impl Into<String>, value: serde_json::Value) -> Self {
        let now = chrono::Utc::now().timestamp_micros();
        Self {
            id: None,
            scope: SettingScope::System,
            org_id: None,
            user_id: None,
            setting_key: key.into(),
            setting_category: None,
            setting_value: value,
            description: None,
            created_at: now,
            updated_at: now,
            created_by: None,
            updated_by: None,
        }
    }

    /// Create a new org-level setting
    pub fn new_org(
        org_id: impl Into<String>,
        key: impl Into<String>,
        value: serde_json::Value,
    ) -> Self {
        let now = chrono::Utc::now().timestamp_micros();
        Self {
            id: None,
            scope: SettingScope::Org,
            org_id: Some(org_id.into()),
            user_id: None,
            setting_key: key.into(),
            setting_category: None,
            setting_value: value,
            description: None,
            created_at: now,
            updated_at: now,
            created_by: None,
            updated_by: None,
        }
    }

    /// Create a new user-level setting
    pub fn new_user(
        org_id: impl Into<String>,
        user_id: impl Into<String>,
        key: impl Into<String>,
        value: serde_json::Value,
    ) -> Self {
        let now = chrono::Utc::now().timestamp_micros();
        Self {
            id: None,
            scope: SettingScope::User,
            org_id: Some(org_id.into()),
            user_id: Some(user_id.into()),
            setting_key: key.into(),
            setting_category: None,
            setting_value: value,
            description: None,
            created_at: now,
            updated_at: now,
            created_by: None,
            updated_by: None,
        }
    }

    /// Set the category for this setting
    pub fn with_category(mut self, category: SettingCategory) -> Self {
        self.setting_category = Some(category.as_str().to_string());
        self
    }

    /// Set the description for this setting
    pub fn with_description(mut self, description: impl Into<String>) -> Self {
        self.description = Some(description.into());
        self
    }

    /// Validate the setting based on scope rules
    pub fn validate(&self) -> Result<(), String> {
        if self.setting_key == keys::AUTO_RESOLVE_AT_HELD
            && (self.scope != SettingScope::Org || !self.setting_value.is_boolean())
        {
            return Err("auto_resolve_at_held requires an org-level boolean".to_owned());
        }
        if is_incident_route_only_key(&self.setting_key)
            && (self.scope != SettingScope::Org || !self.setting_value.is_boolean())
        {
            return Err(format!(
                "{} requires an org-level boolean",
                self.setting_key
            ));
        }
        self.validate_incident_setting()?;
        match self.scope {
            SettingScope::System => {
                if self.org_id.is_some() || self.user_id.is_some() {
                    return Err("System-level settings cannot have org_id or user_id".to_string());
                }
            }
            SettingScope::Org => {
                if self.org_id.is_none() {
                    return Err("Org-level settings require org_id".to_string());
                }
                if self.user_id.is_some() {
                    return Err("Org-level settings cannot have user_id".to_string());
                }
            }
            SettingScope::User => {
                if self.org_id.is_none() {
                    return Err("User-level settings require org_id".to_string());
                }
                if self.user_id.is_none() {
                    return Err("User-level settings require user_id".to_string());
                }
            }
        }
        Ok(())
    }

    fn validate_incident_setting(&self) -> Result<(), String> {
        if is_status_page_setting_key(&self.setting_key) {
            return self.validate_status_page_setting();
        }
        if is_chat_setting_key(&self.setting_key) {
            if self.scope != SettingScope::Org {
                return Err("Incident settings require organization scope".to_owned());
            }
            return ChatSettings::validate(&self.setting_key, &self.setting_value);
        }
        if !is_incident_setting_key(&self.setting_key) {
            return Ok(());
        }
        if self.scope != SettingScope::Org {
            return Err("Incident settings require organization scope".to_owned());
        }
        match self.setting_key.as_str() {
            keys::REVIEW_POLICY => validate_review_policy(&self.setting_value),
            keys::APPROVERS | keys::RECIPIENTS => validate_emails(&self.setting_value),
            keys::UPDATE_INTERVAL_MIN => {
                match self
                    .setting_value
                    .as_u64()
                    .filter(|min| (5..=240).contains(min))
                {
                    Some(_) => Ok(()),
                    None => {
                        Err("update_interval_min must be an integer between 5 and 240".to_owned())
                    }
                }
            }
            keys::RECOVERY_DEFAULTS => {
                let defaults: IncidentRecoveryDefaults =
                    serde_json::from_value(self.setting_value.clone())
                        .map_err(|e| format!("Invalid recovery_defaults: {e}"))?;
                if defaults.pass_window_multiplier == 0 || defaults.soak_min_secs <= 0 {
                    return Err("Recovery defaults must be positive".to_owned());
                }
                Ok(())
            }
            _ => Err("Use the canonical spelling of the incident setting key".to_owned()),
        }
    }

    fn validate_status_page_setting(&self) -> Result<(), String> {
        if self.scope != SettingScope::Org {
            return Err("Incident settings require organization scope".to_owned());
        }
        let value = &self.setting_value;
        match self.setting_key.as_str() {
            keys::STATUS_PAGE_ID => parse_page_id(value).map(drop),
            keys::STATUS_PAGE_MODE => parse_mode(value).map(drop),
            keys::STATUS_PAGE_AUTO_SEVERITIES => parse_severities(value).map(drop),
            keys::STATUS_PAGE_IMPACT_BY_SEVERITY => parse_impact_map(value).map(drop),
            keys::STATUS_PAGE_COMPONENTS => parse_components(value).map(drop),
            _ => Err("Use the canonical spelling of the incident setting key".to_owned()),
        }
    }
}

/// Request to create or update a setting
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct SystemSettingPayload {
    /// Setting key
    pub setting_key: String,
    /// Setting value (JSON)
    pub setting_value: serde_json::Value,
    /// Optional category
    #[serde(skip_serializing_if = "Option::is_none")]
    pub setting_category: Option<String>,
    /// Optional description
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

/// Query parameters for fetching settings
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SystemSettingQuery {
    /// Filter by specific key
    pub key: Option<String>,
    /// Filter by category
    pub category: Option<String>,
    /// User ID for user-level resolution
    pub user_id: Option<String>,
    /// Include system-level defaults in response
    #[serde(default = "default_include_defaults")]
    pub include_defaults: bool,
}

pub fn is_incident_setting_key(key: &str) -> bool {
    INCIDENT_SETTING_KEYS
        .iter()
        .any(|known| key.trim().eq_ignore_ascii_case(known))
}

pub fn autoresolve_incident_setting_default(key: &str) -> Option<bool> {
    let key = key.trim();
    [
        (keys::AUTO_RESOLVE_AUTORESOLVE_FIXES, false),
        (keys::AUTORESOLVE_REPLAN_ON_RELAPSE, true),
        (keys::AUTORESOLVE_APPROVE_IN_INCIDENT_CHANNEL, true),
    ]
    .into_iter()
    .find_map(|(known, default)| key.eq_ignore_ascii_case(known).then_some(default))
}

pub fn is_incident_route_only_key(key: &str) -> bool {
    autoresolve_incident_setting_default(key).is_some()
}

pub fn is_status_page_setting_key(key: &str) -> bool {
    STATUS_PAGE_SETTING_KEYS
        .iter()
        .any(|known| key.trim().eq_ignore_ascii_case(known))
}

pub fn is_chat_setting_key(key: &str) -> bool {
    CHAT_SETTING_KEYS
        .iter()
        .any(|known| key.trim().eq_ignore_ascii_case(known))
}

pub(super) fn parse_incident_severities(
    value: &Value,
    key: &str,
) -> Result<Vec<IncidentSeverity>, String> {
    let invalid = || format!("{key} must be CSV of P1, P2, P3 or P4");
    value
        .as_str()
        .ok_or_else(invalid)?
        .split(',')
        .map(|severity| serde_json::from_value(json!(severity.trim())).map_err(|_| invalid()))
        .collect()
}

fn parse_page_id(value: &Value) -> Result<Option<String>, String> {
    if value.is_null() {
        return Ok(None);
    }
    value
        .as_str()
        .filter(|id| !id.trim().is_empty() && id.len() <= 27)
        .map(|id| Some(id.to_owned()))
        .ok_or_else(|| "status_page_id must be a page ID or null".to_owned())
}

fn parse_mode(value: &Value) -> Result<StatusPageMode, String> {
    serde_json::from_value(value.clone())
        .map_err(|_| "status_page_mode must be ask or auto".to_owned())
}

fn parse_severities(value: &Value) -> Result<Vec<IncidentSeverity>, String> {
    parse_incident_severities(value, keys::STATUS_PAGE_AUTO_SEVERITIES)
}

fn parse_impact_map(value: &Value) -> Result<BTreeMap<IncidentSeverity, Impact>, String> {
    parse_status_page_json(value)
        .map_err(|error| format!("Invalid status_page_impact_by_severity: {error}"))
}

fn parse_components(value: &Value) -> Result<Vec<StatusPageComponentMapping>, String> {
    let components: Vec<StatusPageComponentMapping> = parse_status_page_json(value)
        .map_err(|error| format!("Invalid status_page_components: {error}"))?;
    if components.iter().any(|mapping| {
        mapping.component_id.trim().is_empty()
            || mapping.component_id.len() > 27
            || mapping.service.trim().is_empty()
    }) {
        return Err("status_page_components requires a component_id and service".to_owned());
    }
    Ok(components)
}

fn parse_status_page_json<T: serde::de::DeserializeOwned>(
    value: &Value,
) -> Result<T, serde_json::Error> {
    match value {
        Value::String(text) => serde_json::from_str(text),
        _ => serde_json::from_value(value.clone()),
    }
}

fn validate_review_policy(value: &serde_json::Value) -> Result<(), String> {
    let Some(fields) = value.as_object() else {
        return Err("review_policy must be an object".to_owned());
    };
    if fields.keys().any(|key| {
        !matches!(
            key.as_str(),
            "required_severities"
                | "due_business_days"
                | "customer_statement"
                | "leadership_recipients"
        )
    }) {
        return Err("Unknown review_policy field".to_owned());
    }
    if serde_json::from_value::<Vec<IncidentSeverity>>(value["required_severities"].clone())
        .is_err()
    {
        return Err("required_severities must contain P1, P2, P3 or P4".to_owned());
    }
    if !value["due_business_days"]
        .as_u64()
        .is_some_and(|days| (1..=30).contains(&days))
    {
        return Err("due_business_days must be an integer between 1 and 30".to_owned());
    }
    if !value["customer_statement"].is_boolean() {
        return Err("customer_statement must be a boolean".to_owned());
    }
    if let Some(recipients) = fields.get("leadership_recipients")
        && serde_json::from_value::<Vec<String>>(recipients.clone()).is_err()
    {
        return Err("leadership_recipients must contain destination names".to_owned());
    }
    Ok(())
}

fn validate_emails(value: &serde_json::Value) -> Result<(), String> {
    if value.as_array().is_some_and(|addresses| {
        addresses
            .iter()
            .all(|address| address.as_str().is_some_and(is_valid_email))
    }) {
        return Ok(());
    }
    Err("Expected an array of email addresses".to_owned())
}

fn default_include_defaults() -> bool {
    true
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn autoresolve_incident_settings_are_org_booleans_with_defaults() {
        for (key, default) in [
            (keys::AUTO_RESOLVE_AUTORESOLVE_FIXES, false),
            (keys::AUTORESOLVE_REPLAN_ON_RELAPSE, true),
            (keys::AUTORESOLVE_APPROVE_IN_INCIDENT_CHANNEL, true),
        ] {
            assert_eq!(autoresolve_incident_setting_default(key), Some(default));
            for value in [true, false] {
                assert!(
                    SystemSetting::new_org("org", key, json!(value))
                        .validate()
                        .is_ok()
                );
            }
            assert!(
                SystemSetting::new_org("org", key, json!("true"))
                    .validate()
                    .is_err()
            );
            assert!(
                SystemSetting::new_system(key, json!(true))
                    .validate()
                    .is_err()
            );
            assert!(
                SystemSetting::new_user("org", "user", key, json!(true))
                    .validate()
                    .is_err()
            );
        }
        assert_eq!(autoresolve_incident_setting_default("unknown"), None);
    }

    #[test]
    fn s38_settings_validation_matrix() {
        let policy = |severity, days, statement| {
            json!({
                "required_severities": severity,
                "due_business_days": days,
                "customer_statement": statement,
            })
        };
        for (key, value, valid) in [
            (
                keys::REVIEW_POLICY,
                policy(json!(["P1", "P4"]), json!(1), json!(false)),
                true,
            ),
            (
                keys::REVIEW_POLICY,
                policy(json!([]), json!(30), json!(true)),
                true,
            ),
            (
                keys::REVIEW_POLICY,
                policy(json!(["p1"]), json!(5), json!(true)),
                false,
            ),
            (
                keys::REVIEW_POLICY,
                policy(json!(["P1"]), json!(0), json!(true)),
                false,
            ),
            (
                keys::REVIEW_POLICY,
                policy(json!(["P1"]), json!(31), json!(true)),
                false,
            ),
            (
                keys::REVIEW_POLICY,
                policy(json!(["P1"]), json!(5), json!("true")),
                false,
            ),
            (keys::REVIEW_POLICY, json!({}), false),
            (keys::APPROVERS, json!(["admin@example.com"]), true),
            (
                keys::APPROVERS,
                json!(["admin", "admin@example.com"]),
                false,
            ),
            (keys::APPROVERS, json!("admin@example.com"), false),
            (keys::RECIPIENTS, json!([]), true),
            (keys::RECIPIENTS, json!(["recipient@example.com"]), true),
            (keys::RECIPIENTS, json!([{}]), false),
            (keys::UPDATE_INTERVAL_MIN, json!(5), true),
            (keys::UPDATE_INTERVAL_MIN, json!(240), true),
            (keys::UPDATE_INTERVAL_MIN, json!(4), false),
            (keys::UPDATE_INTERVAL_MIN, json!(241), false),
            (keys::UPDATE_INTERVAL_MIN, json!(30.5), false),
            (
                keys::RECOVERY_DEFAULTS,
                json!({"pass_window_multiplier": 2, "soak_min_secs": 900, "per_scope": true}),
                true,
            ),
            (
                keys::RECOVERY_DEFAULTS,
                json!({"pass_window_multiplier": 0, "soak_min_secs": 900, "per_scope": true}),
                false,
            ),
            (
                keys::RECOVERY_DEFAULTS,
                json!({"pass_window_multiplier": 2, "soak_min_secs": 0, "per_scope": true}),
                false,
            ),
            (
                keys::RECOVERY_DEFAULTS,
                json!({"pass_window_multiplier": 2, "soak_min_secs": 900, "per_scope": 1}),
                false,
            ),
        ] {
            assert_eq!(
                SystemSetting::new_org("org", key, value.clone())
                    .validate()
                    .is_ok(),
                valid,
                "{key} {value}"
            );
            assert!(
                SystemSetting::new_system(key, value.clone())
                    .validate()
                    .is_err(),
                "{key}"
            );
            assert!(
                SystemSetting::new_user("org", "user", key, value)
                    .validate()
                    .is_err(),
                "{key}"
            );
        }
    }

    #[test]
    fn test_setting_scope_from_str() {
        assert_eq!(
            "system".parse::<SettingScope>().unwrap(),
            SettingScope::System
        );
        assert_eq!("org".parse::<SettingScope>().unwrap(), SettingScope::Org);
        assert_eq!("user".parse::<SettingScope>().unwrap(), SettingScope::User);
        assert!("invalid".parse::<SettingScope>().is_err());
    }

    #[test]
    fn test_setting_scope_as_str() {
        assert_eq!(SettingScope::System.as_str(), "system");
        assert_eq!(SettingScope::Org.as_str(), "org");
        assert_eq!(SettingScope::User.as_str(), "user");
    }

    #[test]
    fn test_setting_scope_display() {
        assert_eq!(SettingScope::System.to_string(), "system");
        assert_eq!(SettingScope::Org.to_string(), "org");
        assert_eq!(SettingScope::User.to_string(), "user");
    }

    #[test]
    fn test_setting_scope_from_str_case_insensitive() {
        assert_eq!(
            "SYSTEM".parse::<SettingScope>().unwrap(),
            SettingScope::System
        );
        assert_eq!("ORG".parse::<SettingScope>().unwrap(), SettingScope::Org);
        assert_eq!("USER".parse::<SettingScope>().unwrap(), SettingScope::User);
    }

    #[test]
    fn test_setting_category_as_str() {
        assert_eq!(SettingCategory::Correlation.as_str(), "correlation");
        assert_eq!(SettingCategory::Ui.as_str(), "ui");
        assert_eq!(SettingCategory::Alerts.as_str(), "alerts");
        assert_eq!(SettingCategory::Retention.as_str(), "retention");
        assert_eq!(SettingCategory::Search.as_str(), "search");
        assert_eq!(SettingCategory::Ingestion.as_str(), "ingestion");
        assert_eq!(SettingCategory::General.as_str(), "general");
        assert_eq!(SettingCategory::Security.as_str(), "security");
    }

    #[test]
    fn test_setting_category_display() {
        assert_eq!(SettingCategory::Correlation.to_string(), "correlation");
        assert_eq!(SettingCategory::Ui.to_string(), "ui");
    }

    #[test]
    fn test_setting_category_from_str() {
        assert_eq!(
            "correlation".parse::<SettingCategory>().unwrap(),
            SettingCategory::Correlation
        );
        assert_eq!(
            "ui".parse::<SettingCategory>().unwrap(),
            SettingCategory::Ui
        );
        assert_eq!(
            "alerts".parse::<SettingCategory>().unwrap(),
            SettingCategory::Alerts
        );
        assert_eq!(
            "retention".parse::<SettingCategory>().unwrap(),
            SettingCategory::Retention
        );
        assert_eq!(
            "search".parse::<SettingCategory>().unwrap(),
            SettingCategory::Search
        );
        assert_eq!(
            "ingestion".parse::<SettingCategory>().unwrap(),
            SettingCategory::Ingestion
        );
        assert_eq!(
            "general".parse::<SettingCategory>().unwrap(),
            SettingCategory::General
        );
        assert_eq!(
            "security".parse::<SettingCategory>().unwrap(),
            SettingCategory::Security
        );
        assert!("unknown".parse::<SettingCategory>().is_err());
    }

    #[test]
    fn test_setting_category_from_str_case_insensitive() {
        assert_eq!(
            "SEARCH".parse::<SettingCategory>().unwrap(),
            SettingCategory::Search
        );
    }

    #[test]
    fn test_new_system_fields() {
        let s = SystemSetting::new_system("mykey", serde_json::json!(42));
        assert_eq!(s.scope, SettingScope::System);
        assert_eq!(s.setting_key, "mykey");
        assert_eq!(s.setting_value, serde_json::json!(42));
        assert!(s.org_id.is_none());
        assert!(s.user_id.is_none());
        assert!(s.id.is_none());
        assert!(s.setting_category.is_none());
        assert!(s.description.is_none());
    }

    #[test]
    fn test_new_org_fields() {
        let s = SystemSetting::new_org("myorg", "mykey", serde_json::json!(true));
        assert_eq!(s.scope, SettingScope::Org);
        assert_eq!(s.org_id.as_deref(), Some("myorg"));
        assert_eq!(s.setting_key, "mykey");
        assert!(s.user_id.is_none());
    }

    #[test]
    fn test_new_user_fields() {
        let s = SystemSetting::new_user("myorg", "myuser", "mykey", serde_json::json!("val"));
        assert_eq!(s.scope, SettingScope::User);
        assert_eq!(s.org_id.as_deref(), Some("myorg"));
        assert_eq!(s.user_id.as_deref(), Some("myuser"));
        assert_eq!(s.setting_key, "mykey");
    }

    #[test]
    fn test_with_category() {
        let s = SystemSetting::new_system("k", serde_json::json!(1))
            .with_category(SettingCategory::Search);
        assert_eq!(s.setting_category.as_deref(), Some("search"));
    }

    #[test]
    fn test_with_description() {
        let s = SystemSetting::new_system("k", serde_json::json!(1)).with_description("my desc");
        assert_eq!(s.description.as_deref(), Some("my desc"));
    }

    #[test]
    fn test_validate_system_with_user_id_fails() {
        let mut s = SystemSetting::new_system("k", serde_json::json!(1));
        s.user_id = Some("u".to_string());
        assert!(s.validate().is_err());
    }

    #[test]
    fn test_validate_org_with_user_id_fails() {
        let mut s = SystemSetting::new_org("org", "k", serde_json::json!(1));
        s.user_id = Some("u".to_string());
        assert!(s.validate().is_err());
    }

    #[test]
    fn test_validate_user_without_org_fails() {
        let mut s = SystemSetting::new_user("org", "u", "k", serde_json::json!(1));
        s.org_id = None;
        assert!(s.validate().is_err());
    }

    #[test]
    fn test_system_setting_validation() {
        // Valid system setting
        let system_setting = SystemSetting::new_system("test_key", serde_json::json!("value"));
        assert!(system_setting.validate().is_ok());

        // Valid org setting
        let org_setting = SystemSetting::new_org("default", "test_key", serde_json::json!("value"));
        assert!(org_setting.validate().is_ok());

        // Valid user setting
        let user_setting = SystemSetting::new_user(
            "default",
            "user@example.com",
            "test_key",
            serde_json::json!("value"),
        );
        assert!(user_setting.validate().is_ok());

        // Invalid: system with org_id
        let mut invalid = SystemSetting::new_system("test_key", serde_json::json!("value"));
        invalid.org_id = Some("default".to_string());
        assert!(invalid.validate().is_err());

        // Invalid: org without org_id
        let mut invalid = SystemSetting::new_org("default", "test_key", serde_json::json!("value"));
        invalid.org_id = None;
        assert!(invalid.validate().is_err());

        // Invalid: user without user_id
        let mut invalid = SystemSetting::new_user(
            "default",
            "user@example.com",
            "test_key",
            serde_json::json!("value"),
        );
        invalid.user_id = None;
        assert!(invalid.validate().is_err());
    }

    #[test]
    fn test_system_setting_skip_serializing_if_none_fields_absent() {
        let s = SystemSetting::new_system("key1", serde_json::json!(1));
        let json = serde_json::to_value(&s).unwrap();
        let obj = json.as_object().unwrap();
        // All optional fields are None → skip_serializing_if omits them
        assert!(!obj.contains_key("id"));
        assert!(!obj.contains_key("org_id"));
        assert!(!obj.contains_key("user_id"));
        assert!(!obj.contains_key("setting_category"));
        assert!(!obj.contains_key("description"));
        assert!(!obj.contains_key("created_by"));
        assert!(!obj.contains_key("updated_by"));
    }

    #[test]
    fn test_system_setting_skip_serializing_if_some_fields_present() {
        let mut s = SystemSetting::new_system("key2", serde_json::json!(2));
        s.id = Some(42);
        s.setting_category = Some("search".to_string());
        s.description = Some("desc".to_string());
        s.created_by = Some("user@example.com".to_string());
        s.updated_by = Some("admin@example.com".to_string());
        let json = serde_json::to_value(&s).unwrap();
        let obj = json.as_object().unwrap();
        assert!(obj.contains_key("id"));
        assert_eq!(obj["id"], serde_json::json!(42));
        assert!(obj.contains_key("setting_category"));
        assert!(obj.contains_key("description"));
        assert!(obj.contains_key("created_by"));
        assert!(obj.contains_key("updated_by"));
    }

    #[test]
    fn test_system_setting_payload_skip_serializing_if_none() {
        let p = SystemSettingPayload {
            setting_key: "k".to_string(),
            setting_value: serde_json::json!(true),
            setting_category: None,
            description: None,
        };
        let json = serde_json::to_value(&p).unwrap();
        let obj = json.as_object().unwrap();
        assert!(!obj.contains_key("setting_category"));
        assert!(!obj.contains_key("description"));
    }

    #[test]
    fn test_system_setting_payload_skip_serializing_if_some() {
        let p = SystemSettingPayload {
            setting_key: "k".to_string(),
            setting_value: serde_json::json!(false),
            setting_category: Some("ui".to_string()),
            description: Some("some desc".to_string()),
        };
        let json = serde_json::to_value(&p).unwrap();
        let obj = json.as_object().unwrap();
        assert!(obj.contains_key("setting_category"));
        assert!(obj.contains_key("description"));
    }

    #[test]
    fn test_default_include_defaults() {
        assert!(default_include_defaults());
    }

    #[test]
    fn incident_status_page_settings_use_typed_defaults_and_validate_overrides() {
        let defaults = StatusPageSettings::parse(&BTreeMap::new()).unwrap();
        assert_eq!(defaults.page_id, None);
        assert_eq!(defaults.mode, StatusPageMode::Ask);
        assert_eq!(
            defaults.auto_severities,
            [IncidentSeverity::P1, IncidentSeverity::P2]
        );
        assert_eq!(
            defaults.impact_by_severity[&IncidentSeverity::P1],
            Impact::MajorOutage
        );
        assert_eq!(
            defaults.impact_by_severity[&IncidentSeverity::P4],
            Impact::None
        );
        assert!(defaults.components.is_empty());

        for (key, valid, invalid) in [
            (keys::STATUS_PAGE_ID, json!(null), json!(123)),
            (keys::STATUS_PAGE_MODE, json!("auto"), json!("always")),
            (
                keys::STATUS_PAGE_AUTO_SEVERITIES,
                json!("P2, P4"),
                json!("P5"),
            ),
            (
                keys::STATUS_PAGE_IMPACT_BY_SEVERITY,
                json!({"P2": "major_outage"}),
                json!({"P5": "none"}),
            ),
            (
                keys::STATUS_PAGE_COMPONENTS,
                json!(r#"[{"component_id":"api","service":"checkout"}]"#),
                json!([{"component_id": "api"}]),
            ),
        ] {
            assert!(
                SystemSetting::new_org("org", key, valid.clone())
                    .validate()
                    .is_ok(),
                "{key}"
            );
            assert!(
                SystemSetting::new_org("org", key, invalid)
                    .validate()
                    .is_err(),
                "{key}"
            );
            assert!(
                SystemSetting::new_user("org", "user", key, valid)
                    .validate()
                    .is_err(),
                "{key}"
            );
        }
    }
}
