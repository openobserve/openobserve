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

//! System Settings Service Layer
//!
//! Provides cached access to system settings with multi-level resolution.
//! Cache is populated on startup and updated on write operations.
//! Watch mechanism ensures cache is synchronized across cluster nodes.

use std::sync::Arc;

use common::infra::config::SYSTEM_SETTINGS;
use config::meta::system_settings::{SettingScope, SystemSetting};
use infra::{errors::Result, table::system_settings as db};
#[cfg(feature = "enterprise")]
use o2_enterprise::enterprise::{
    common::config::get_config as get_o2_config, super_cluster::queue::SystemSettingMessage,
};

/// Watcher prefix for system settings events
const SYSTEM_SETTINGS_WATCHER_PREFIX: &str = "/system_settings/";

/// Generate a cache key for a system setting
fn cache_key(
    scope: &SettingScope,
    org_id: Option<&str>,
    user_id: Option<&str>,
    key: &str,
) -> String {
    let org = org_id.unwrap_or("_");
    let user = user_id.unwrap_or("_");
    format!("{}:{}:{}:{}", scope.as_str(), org, user, key)
}

/// The cache key of a stored row; an unknown scope reads as `System`, as `model_to_setting` does.
fn row_cache_key((scope, org_id, user_id, key): &db::SettingRowKey) -> String {
    let scope = scope.parse().unwrap_or(SettingScope::System);
    cache_key(&scope, org_id.as_deref(), user_id.as_deref(), key)
}

fn has_separate_read_replica(meta_store: &str, dsn: &str, ro_dsn: &str) -> bool {
    use config::meta::meta_store::MetaStore;

    MetaStore::from(meta_store) == MetaStore::PostgreSQL && !ro_dsn.is_empty() && ro_dsn != dsn
}

/// Caches the stored row on this node and tells this region's other nodes to reload it.
async fn cache_and_announce(stored: &SystemSetting) {
    let cache_k = cache_key(
        &stored.scope,
        stored.org_id.as_deref(),
        stored.user_id.as_deref(),
        &stored.setting_key,
    );
    SYSTEM_SETTINGS
        .write()
        .await
        .insert(cache_k.clone(), stored.clone());
    refresh_dependents(stored.org_id.as_deref(), &stored.setting_key).await;

    let event_key = format!("{}{}", SYSTEM_SETTINGS_WATCHER_PREFIX, cache_k);
    if let Err(e) = infra::coordinator::emit_put(&event_key).await {
        log::error!("Failed to emit system settings put event: {}", e);
    }
}

/// Drops the row from this node's cache and tells this region's other nodes to drop it.
async fn uncache_and_announce(
    scope: &SettingScope,
    org_id: Option<&str>,
    user_id: Option<&str>,
    key: &str,
) {
    let cache_k = cache_key(scope, org_id, user_id, key);
    SYSTEM_SETTINGS.write().await.remove(&cache_k);
    refresh_dependents(org_id, key).await;

    let event_key = format!("{}{}", SYSTEM_SETTINGS_WATCHER_PREFIX, cache_k);
    if let Err(e) = infra::coordinator::emit_delete(&event_key).await {
        log::error!("Failed to emit system settings delete event: {}", e);
    }
}

/// Get a single setting from the populated in-memory cache, without a database lookup.
pub async fn get_cached(
    scope: &SettingScope,
    org_id: Option<&str>,
    user_id: Option<&str>,
    key: &str,
) -> Option<SystemSetting> {
    SYSTEM_SETTINGS
        .read()
        .await
        .get(&cache_key(scope, org_id, user_id, key))
        .cloned()
}

/// Get a single setting from cache or database
pub async fn get(
    scope: &SettingScope,
    org_id: Option<&str>,
    user_id: Option<&str>,
    key: &str,
) -> Result<Option<SystemSetting>> {
    if let Some(setting) = get_cached(scope, org_id, user_id, key).await {
        return Ok(Some(setting));
    }
    let cache_k = cache_key(scope, org_id, user_id, key);

    // Get from database
    let setting = db::get(scope, org_id, user_id, key)
        .await
        .map_err(|e| infra::errors::Error::Message(e.to_string()))?;

    // Cache the result if found
    if let Some(ref s) = setting {
        SYSTEM_SETTINGS.write().await.insert(cache_k, s.clone());
    }

    Ok(setting)
}

/// Get a resolved setting by checking all levels (user -> org -> system)
/// Returns the most specific setting found
pub async fn get_resolved(
    org_id: Option<&str>,
    user_id: Option<&str>,
    key: &str,
) -> Result<Option<SystemSetting>> {
    // Check user level first if user_id provided
    if let (Some(org), Some(user)) = (org_id, user_id)
        && let Some(setting) = get(&SettingScope::User, Some(org), Some(user), key).await?
    {
        return Ok(Some(setting));
    }

    // Check org level if org_id provided
    if let Some(org) = org_id
        && let Some(setting) = get(&SettingScope::Org, Some(org), None, key).await?
    {
        return Ok(Some(setting));
    }

    // For UI display config keys: serve embedded defaults directly, bypassing the system-level
    // DB/cache lookup. This avoids stale empty rows written by older builds, and means no
    // DB seeding is ever needed. Org-level overrides (checked above) still take precedence.
    #[cfg(feature = "enterprise")]
    {
        use config::meta::system_settings::SystemSetting;
        use o2_enterprise::enterprise::common::{
            config::{O2_FIELD_GROUPING_SETTING_KEY, O2_KEY_FIELDS_SETTING_KEY},
            semantic_config::{load_field_grouping, load_key_fields},
        };

        let value = if key == O2_KEY_FIELDS_SETTING_KEY {
            Some(serde_json::to_value(load_key_fields())?)
        } else if key == O2_FIELD_GROUPING_SETTING_KEY {
            Some(serde_json::to_value(load_field_grouping())?)
        } else {
            None
        };

        if let Some(v) = value {
            return Ok(Some(SystemSetting::new_system(key, v)));
        }
    }

    // Check system level
    get(&SettingScope::System, None, None, key).await
}

/// List all settings for a given scope
pub async fn list(
    scope: Option<&SettingScope>,
    org_id: Option<&str>,
    user_id: Option<&str>,
    category: Option<&str>,
) -> Result<Vec<SystemSetting>> {
    db::list(scope, org_id, user_id, category)
        .await
        .map_err(|e| infra::errors::Error::Message(e.to_string()))
}

/// List all resolved settings for org/user (merging all levels)
pub async fn list_resolved(
    org_id: Option<&str>,
    user_id: Option<&str>,
    category: Option<&str>,
) -> Result<std::collections::HashMap<String, SystemSetting>> {
    db::list_resolved(org_id, user_id, category)
        .await
        .map_err(|e| infra::errors::Error::Message(e.to_string()))
}

/// Create or update a setting (upsert)
pub async fn set(setting: &SystemSetting) -> Result<SystemSetting> {
    let result = db::set(setting)
        .await
        .map_err(|e| infra::errors::Error::Message(e.to_string()))?;
    cache_and_announce(&result).await;
    #[cfg(feature = "enterprise")]
    publish(put_message(&result)).await;
    Ok(result)
}

/// Put a setting into this node's cache without writing it to the database.
///
/// For a setting whose absence has a defined meaning: caching that meaning stops every subsequent
/// [`get`] falling through to a database read that can only return nothing. A real row, written
/// here or on any other node, replaces it through [`set`] or [`watch`].
pub async fn set_only_cached(setting: &SystemSetting) {
    let cache_k = cache_key(
        &setting.scope,
        setting.org_id.as_deref(),
        setting.user_id.as_deref(),
        &setting.setting_key,
    );
    SYSTEM_SETTINGS
        .write()
        .await
        .insert(cache_k, setting.clone());
}

/// Delete a setting
pub async fn delete(
    scope: &SettingScope,
    org_id: Option<&str>,
    user_id: Option<&str>,
    key: &str,
) -> Result<bool> {
    let result = db::delete(scope, org_id, user_id, key)
        .await
        .map_err(|e| infra::errors::Error::Message(e.to_string()))?;
    uncache_and_announce(scope, org_id, user_id, key).await;
    #[cfg(feature = "enterprise")]
    publish(delete_message(scope, org_id, key)).await;
    Ok(result)
}

/// Applies an org setting written in another region; false when the stored row is newer.
pub async fn apply_replicated_put(setting: &SystemSetting) -> Result<bool> {
    if setting.scope != SettingScope::Org {
        return Err(infra::errors::Error::Message(format!(
            "only org settings replicate, got scope {}",
            setting.scope.as_str()
        )));
    }
    // Through `infra`, not `set`: `set` would publish the row to the other regions again.
    let Some(stored) = db::apply_replicated(setting)
        .await
        .map_err(|e| infra::errors::Error::Message(e.to_string()))?
    else {
        return Ok(false);
    };
    cache_and_announce(&stored).await;
    Ok(true)
}

/// Applies an org setting delete made in another region.
pub async fn apply_replicated_delete(org_id: &str, key: &str) -> Result<bool> {
    let removed = db::delete(&SettingScope::Org, Some(org_id), None, key)
        .await
        .map_err(|e| infra::errors::Error::Message(e.to_string()))?;
    uncache_and_announce(&SettingScope::Org, Some(org_id), None, key).await;
    Ok(removed)
}

/// Delete all settings for an organization
pub async fn delete_org_settings(org_id: &str) -> Result<u64> {
    // Read before the delete: other nodes may cache rows this node never loaded.
    let stored = db::list_keys_by_org(org_id)
        .await
        .map_err(|e| infra::errors::Error::Message(e.to_string()))?;
    let mut keys: Vec<String> = SYSTEM_SETTINGS
        .read()
        .await
        .keys()
        .filter(|k| k.split(':').nth(1) == Some(org_id))
        .cloned()
        .collect();
    keys.extend(stored.iter().map(row_cache_key));
    keys.sort();
    keys.dedup();
    // Events before the row delete, so a failed one leaves the rows for the retry to list.
    evict_settings(&keys).await?;
    let deleted = db::delete_org_settings(org_id)
        .await
        .map_err(|e| infra::errors::Error::Message(e.to_string()))?;
    // The delete names any row the listing missed; that row is evicted only after it.
    let missed: Vec<String> = deleted
        .iter()
        .map(row_cache_key)
        .filter(|key| keys.binary_search(key).is_err())
        .collect();
    evict_settings(&missed).await?;
    // A read miss before the delete can refill the caches, and no retry lists a deleted row.
    if let Err(e) = evict_settings(&keys).await {
        log::warn!("[SYSTEM_SETTINGS] eviction after the org {org_id} row delete failed: {e}");
    }
    Ok(deleted.len() as u64)
}

/// Delete all settings for a user in an organization
pub async fn delete_user_settings(org_id: &str, user_id: &str) -> Result<u64> {
    let result = db::delete_user_settings(org_id, user_id)
        .await
        .map_err(|e| infra::errors::Error::Message(e.to_string()))?;

    // Clear user settings from cache, then emit events after releasing lock
    let keys_to_remove: Vec<String> = {
        let mut cache = SYSTEM_SETTINGS.write().await;
        let keys: Vec<String> = cache
            .iter()
            .filter(|(k, _)| {
                let parts: Vec<&str> = k.split(':').collect();
                parts.len() >= 3 && parts[1] == org_id && parts[2] == user_id
            })
            .map(|(k, _)| k.clone())
            .collect();
        for key in &keys {
            cache.remove(key);
        }
        keys
    }; // Lock released here

    // Emit events without holding lock
    for key in &keys_to_remove {
        let event_key = format!("{}{}", SYSTEM_SETTINGS_WATCHER_PREFIX, key);
        if let Err(e) = infra::coordinator::emit_delete(&event_key).await {
            log::error!(
                "Failed to emit system settings delete event for {}: {}",
                key,
                e
            );
        }
    }

    Ok(result)
}

/// Initialize cache with all system settings from database
pub async fn cache() -> Result<()> {
    let settings = db::list_rw(None, None, None, None)
        .await
        .map_err(|e| infra::errors::Error::Message(e.to_string()))?;

    let mut cache = SYSTEM_SETTINGS.write().await;
    for setting in settings {
        let cache_k = cache_key(
            &setting.scope,
            setting.org_id.as_deref(),
            setting.user_id.as_deref(),
            &setting.setting_key,
        );
        cache.insert(cache_k, setting);
    }
    log::info!("System settings cached");
    Ok(())
}

/// Register for settings events before loading the database snapshot.
pub async fn create_watcher() -> Result<impl Future<Output = Result<()>>> {
    let cluster_coordinator = super::get_coordinator().await;
    let events = cluster_coordinator
        .watch(SYSTEM_SETTINGS_WATCHER_PREFIX)
        .await
        .map_err(|e| infra::errors::Error::Message(e.to_string()))?;
    Ok(watch_events(events))
}

/// Invalidate cache for a specific setting
pub async fn invalidate_cache(
    scope: &SettingScope,
    org_id: Option<&str>,
    user_id: Option<&str>,
    key: &str,
) {
    let cache_k = cache_key(scope, org_id, user_id, key);
    SYSTEM_SETTINGS.write().await.remove(&cache_k);
}

/// Invalidate entire cache
pub async fn invalidate_all_cache() {
    SYSTEM_SETTINGS.write().await.clear();
}

/// Get semantic field groups for an organization
///
/// Resolution order:
/// 1. Check settings v2 for org-level setting
/// 2. Fall back to enterprise defaults from JSON file
///
/// Returns empty vec for OSS builds.
pub async fn get_semantic_field_groups(org_id: &str) -> Vec<config::meta::correlation::FieldAlias> {
    use config::meta::{correlation::FieldAlias, system_settings::keys::SEMANTIC_FIELD_GROUPS};

    let setting = match get_resolved(Some(org_id), None, SEMANTIC_FIELD_GROUPS).await {
        Ok(Some(setting)) => Some(setting),
        // Empty means "use the defaults" here, and caching it spares every later read two misses.
        Ok(None) => cache_semantic_field_groups_miss(org_id).await,
        Err(_) => None,
    };
    if let Some(setting) = setting
        && let Ok(groups) = serde_json::from_value::<Vec<FieldAlias>>(setting.setting_value)
        && !groups.is_empty()
    {
        #[cfg(feature = "enterprise")]
        let groups =
            o2_enterprise::enterprise::common::semantic_config::without_metric_name(groups);
        return groups;
    }

    // Fall back to enterprise defaults
    get_default_semantic_field_groups()
}

/// Whether this is the stand-in cached for an org with no saved semantic field groups.
pub fn is_absent_semantic_field_groups(setting: &SystemSetting) -> bool {
    use config::meta::system_settings::keys::SEMANTIC_FIELD_GROUPS;

    setting.setting_key == SEMANTIC_FIELD_GROUPS
        && setting.created_at == 0
        && setting.updated_at == 0
}

/// Get the Gen-AI agent fallback mapping config for an organization.
///
/// Uses the cached org override when non-empty, otherwise the in-memory defaults.
pub async fn get_gen_ai_agent_mapping_config(
    org_id: &str,
) -> config::meta::gen_ai::GenAiAgentMappingConfig {
    use config::meta::{
        gen_ai::GenAiAgentMappingConfig, system_settings::keys::GEN_AI_AGENT_MAPPING,
    };

    // A meaningful cached org override wins. Absent and saved-but-empty values
    // use the current defaults without querying the database or fetching a URL.
    if let Some(setting) =
        get_cached(&SettingScope::Org, Some(org_id), None, GEN_AI_AGENT_MAPPING).await
        && let Ok(config) = serde_json::from_value::<GenAiAgentMappingConfig>(setting.setting_value)
        && let Ok(config) = config.normalize_and_validate()
    {
        if !config.is_all_empty() {
            return config;
        }
        // Only attribution fallbacks saved: keep them on top of the identity defaults.
        let mut defaults = get_default_gen_ai_agent_mapping_config();
        defaults.attribution_fields = config.attribution_fields;
        return defaults;
    }

    get_default_gen_ai_agent_mapping_config()
}

/// The RAW per-org saved Gen-AI agent-mapping config (no defaults filled in) —
/// returns exactly what the user saved, empty when nothing is saved. Used by the
/// settings GET so the editor reflects the user's own config, not the effective
/// defaults. Discovery uses `get_gen_ai_agent_mapping_config` (with precedence).
pub async fn get_saved_gen_ai_agent_mapping_config(
    org_id: &str,
) -> config::meta::gen_ai::GenAiAgentMappingConfig {
    use config::meta::{
        gen_ai::GenAiAgentMappingConfig, system_settings::keys::GEN_AI_AGENT_MAPPING,
    };
    if let Ok(Some(setting)) =
        get(&SettingScope::Org, Some(org_id), None, GEN_AI_AGENT_MAPPING).await
        && let Ok(config) = serde_json::from_value::<GenAiAgentMappingConfig>(setting.setting_value)
        && let Ok(config) = config.normalize_and_validate()
    {
        return config;
    }
    GenAiAgentMappingConfig::default()
}

/// Reads the cached org mapping without deep-cloning the row or re-validating saved regexes.
pub async fn get_cached_saved_gen_ai_agent_mapping_config(
    org_id: &str,
) -> config::meta::gen_ai::GenAiAgentMappingConfig {
    use config::meta::{
        gen_ai::GenAiAgentMappingConfig, system_settings::keys::GEN_AI_AGENT_MAPPING,
    };
    use serde::Deserialize;

    let key = cache_key(&SettingScope::Org, Some(org_id), None, GEN_AI_AGENT_MAPPING);
    let cache = SYSTEM_SETTINGS.read().await;
    cache
        .get(&key)
        .and_then(|setting| GenAiAgentMappingConfig::deserialize(&setting.setting_value).ok())
        .unwrap_or_default()
}

/// In-memory Gen-AI agent-mapping defaults (enterprise), used when an org has
/// no meaningful per-org config. Mirrors `get_default_semantic_field_groups`.
pub fn get_default_gen_ai_agent_mapping_config() -> config::meta::gen_ai::GenAiAgentMappingConfig {
    #[cfg(feature = "enterprise")]
    {
        o2_enterprise::enterprise::common::gen_ai_mappings_config::load_defaults_from_file()
    }
    #[cfg(not(feature = "enterprise"))]
    {
        config::meta::gen_ai::GenAiAgentMappingConfig::default()
    }
}

/// Save the Gen-AI agent fallback mapping config for an organization.
pub async fn set_gen_ai_agent_mapping_config(
    org_id: &str,
    user_id: &str,
    config: config::meta::gen_ai::GenAiAgentMappingConfig,
) -> Result<SystemSetting> {
    use config::meta::system_settings::{SettingCategory, keys::GEN_AI_AGENT_MAPPING};

    let value = serde_json::to_value(config)?;
    let mut setting = SystemSetting::new_org(org_id, GEN_AI_AGENT_MAPPING, value)
        .with_category(SettingCategory::Ingestion)
        .with_description("Gen-AI agent name/id fallback mapping");
    setting.updated_by = Some(user_id.to_string());

    set(&setting).await
}

/// Get the default semantic field groups from enterprise config
///
/// For enterprise builds, loads from enterprise JSON file.
/// For OSS builds, returns empty vec.
pub fn get_default_semantic_field_groups() -> Vec<config::meta::correlation::FieldAlias> {
    #[cfg(feature = "enterprise")]
    {
        o2_enterprise::enterprise::common::semantic_config::load_defaults_from_file()
    }
    #[cfg(not(feature = "enterprise"))]
    {
        vec![]
    }
}

/// Save the agent-signals failure taxonomy for an organization.
///
/// Validates before persisting — org input is compiled into generated SQL, so an
/// invalid taxonomy is rejected here rather than at query time.
pub async fn set_agent_signals_taxonomy(
    org_id: &str,
    user_id: &str,
    taxonomy: config::meta::agent_signals::AgentSignalsTaxonomy,
) -> Result<SystemSetting> {
    use config::meta::system_settings::{SettingCategory, keys::AGENT_SIGNALS_TAXONOMY};

    let taxonomy = taxonomy.normalize_and_validate().map_err(|e| {
        infra::errors::Error::Message(format!("invalid agent-signals taxonomy: {e}"))
    })?;

    let value = serde_json::to_value(taxonomy)?;
    let mut setting = SystemSetting::new_org(org_id, AGENT_SIGNALS_TAXONOMY, value)
        .with_category(SettingCategory::Correlation)
        .with_description("Agent-signals failure taxonomy (error-detail fields + rules)");
    setting.updated_by = Some(user_id.to_string());

    set(&setting).await
}

/// Normalize a semantic group category name to a consistent identity set ID
///
/// Converts category names to lowercase, dash-separated format while maintaining
/// consistency to prevent duplicate groups in the UI.
///
/// Examples:
/// - "Kubernetes" -> "kubernetes"
/// - "AWS EC2" -> "aws-ec2"
/// - "Common" -> "common"
fn normalize_category_to_id(category: &str) -> String {
    category.to_lowercase().replace(' ', "-")
}

/// Normalize a semantic group category name to a consistent label format
///
/// Uses title case to ensure consistent display in the UI.
/// This ensures that auto-generated identity sets have consistent casing
/// with manually defined semantic groups.
///
/// Examples:
/// - "kubernetes" -> "Kubernetes"
/// - "aws ec2" -> "Aws Ec2"
/// - "COMMON" -> "Common"
fn normalize_category_to_label(category: &str) -> String {
    // Convert to title case: first letter of each word capitalized, rest lowercase
    // Special case for common acronyms to match frontend expectations
    category
        .split_whitespace()
        .map(|word| {
            let upper_word = word.to_uppercase();
            match upper_word.as_str() {
                "AWS" | "GCP" => upper_word,
                _ => {
                    let mut chars = word.chars();
                    match chars.next() {
                        None => String::new(),
                        Some(first) => {
                            first.to_uppercase().collect::<String>()
                                + &chars.collect::<String>().to_lowercase()
                        }
                    }
                }
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

/// Load the service identity config for an org, applying env-default tracked_alias_ids
/// when the stored config has an empty list (pre-migration records or first run).
/// Also applies auto-config when sets is empty but tracked_alias_ids is not empty.
pub async fn get_service_identity_config(
    org_id: &str,
) -> config::meta::correlation::ServiceIdentityConfig {
    use config::meta::{
        correlation::{IdentitySet, ServiceIdentityConfig},
        system_settings::SettingScope,
    };

    let cfg = config::get_config();
    // The watcher reloads from a separate read replica, which can lag a save and pin a stale row.
    let stored = if has_separate_read_replica(
        &cfg.common.meta_store,
        &cfg.common.meta_postgres_dsn,
        &cfg.common.meta_postgres_ro_dsn,
    ) {
        db::get(&SettingScope::Org, Some(org_id), None, "service_identity")
            .await
            .ok()
            .flatten()
    } else {
        get_cached(&SettingScope::Org, Some(org_id), None, "service_identity").await
    };
    // Intentionally kept here since there's no way to satisfy non-enterprise path
    // TODO: move the entire module to enterprise so that there's no access restrictions
    #[cfg_attr(not(feature = "enterprise"), allow(unused_mut))]
    let mut config = match stored {
        Some(s) => serde_json::from_value::<ServiceIdentityConfig>(s.setting_value)
            .unwrap_or_else(|_| ServiceIdentityConfig::new_default()),
        None => ServiceIdentityConfig::new_default(),
    };

    // If tracked_alias_ids is empty (old stored config or default), populate from env default
    #[cfg(feature = "enterprise")]
    if config.tracked_alias_ids.is_empty() {
        config.tracked_alias_ids = o2_enterprise::enterprise::common::config::get_config()
            .service_streams
            .tracked_alias_ids
            .split(',')
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
    }

    // Auto-config: if sets is empty but tracked_alias_ids is not empty, create category-based sets.
    // Only aliases with is_workload_type=true are used as distinguish_by fields — this prevents
    // HTTP, Database, System, Observability, and Network aliases from being treated as workload
    // identity discriminators.
    if config.sets.is_empty() && !config.tracked_alias_ids.is_empty() {
        // Group tracked alias IDs by their semantic categories.
        // If the DB-stored groups predate the is_workload_type field (all false/missing), patch
        // them from the defaults file by ID so user-customised fields are preserved.
        let mut semantic_groups = get_semantic_field_groups(org_id).await;
        let has_workload_types = semantic_groups.iter().any(|g| g.is_workload_type);
        if !has_workload_types {
            log::debug!(
                "[ServiceIdentityConfig] DB semantic groups for org {} have no is_workload_type=true entries (stale), patching from defaults",
                org_id
            );
            let default_groups = get_default_semantic_field_groups();
            let default_workload: std::collections::HashMap<&str, bool> = default_groups
                .iter()
                .map(|g| (g.id.as_str(), g.is_workload_type))
                .collect();
            for group in &mut semantic_groups {
                if let Some(&is_workload) = default_workload.get(group.id.as_str()) {
                    group.is_workload_type = is_workload;
                }
            }
        }
        let mut category_groups = std::collections::HashMap::new();

        // Only include aliases that are explicitly marked as workload-type dimensions.
        // The group field on those aliases is used as the identity set id/label.
        for alias_id in &config.tracked_alias_ids {
            if let Some(group) = semantic_groups
                .iter()
                .find(|g| g.id == *alias_id && g.is_workload_type)
            {
                let category = group.group.as_deref().unwrap_or("Common").to_string();
                category_groups
                    .entry(category)
                    .or_insert_with(Vec::new)
                    .push(alias_id.clone());
            }
        }

        // Create identity sets for each category that has tracked aliases
        // Sort categories to ensure deterministic order
        let mut categories: Vec<_> = category_groups.keys().cloned().collect();
        categories.sort();

        for category in categories {
            let alias_ids = category_groups.remove(&category).unwrap();
            if !alias_ids.is_empty() {
                let set_id = normalize_category_to_id(&category);
                let normalized_label = normalize_category_to_label(&category);
                let identity_set = IdentitySet {
                    id: set_id,
                    label: normalized_label,
                    distinguish_by: alias_ids,
                };
                config.sets.push(identity_set);
            }
        }

        log::debug!(
            "[ServiceIdentityConfig] Auto-configured {} identity sets for org {}: categories {:?}",
            config.sets.len(),
            org_id,
            config.sets.iter().map(|s| &s.label).collect::<Vec<_>>()
        );
    }

    config
}

/// Save an org's identity config in this region only, where its service-stream cleanup runs.
pub async fn set_service_identity_config(setting: &SystemSetting) -> Result<SystemSetting> {
    let stored = db::set(setting)
        .await
        .map_err(|e| infra::errors::Error::Message(e.to_string()))?;
    cache_and_announce(&stored).await;
    Ok(stored)
}

/// Get the updated_at timestamp for semantic_field_groups setting
///
/// Returns the timestamp (in microseconds since epoch) when the semantic field groups
/// configuration was last updated. This is used for time-based FQN selection to prefer
/// services that were processed after the most recent configuration change.
///
/// Returns 0 if no org-level setting exists (uses defaults).
pub async fn get_semantic_field_groups_updated_at(org_id: &str) -> i64 {
    use config::meta::system_settings::keys::SEMANTIC_FIELD_GROUPS;

    // Get the settings record (not just the value)
    if let Ok(Some(setting)) = get_resolved(Some(org_id), None, SEMANTIC_FIELD_GROUPS).await {
        setting.updated_at
    } else {
        // No org-level setting found - using defaults (return 0 = epoch)
        0
    }
}

/// Rebuilds what is parsed from a setting once its cached row changed.
async fn refresh_dependents(org_id: Option<&str>, key: &str) {
    #[cfg(feature = "enterprise")]
    if key == config::meta::system_settings::keys::SEMANTIC_FIELD_GROUPS
        && let Some(org_id) = org_id
    {
        super::service_identity::refresh_fields(org_id).await;
    }
    #[cfg(not(feature = "enterprise"))]
    let _ = (org_id, key);
}

/// Caches what an org's semantic-groups miss means and returns it; `None` when left uncached.
async fn cache_semantic_field_groups_miss(org_id: &str) -> Option<SystemSetting> {
    use config::meta::system_settings::keys::SEMANTIC_FIELD_GROUPS;

    let cfg = config::get_config();
    // A replica can lag a save past its watch event, and a cached miss would outlive that lag.
    if has_separate_read_replica(
        &cfg.common.meta_store,
        &cfg.common.meta_postgres_dsn,
        &cfg.common.meta_postgres_ro_dsn,
    ) {
        return None;
    }
    let mut absent = SystemSetting::new_org(org_id, SEMANTIC_FIELD_GROUPS, serde_json::json!([]));
    // Zero timestamps mark the stand-in, and keep `get_semantic_field_groups_updated_at` at 0.
    absent.created_at = 0;
    absent.updated_at = 0;
    // A row cached since the database miss is newer than the miss, so it must win.
    let cached = SYSTEM_SETTINGS
        .write()
        .await
        .entry(cache_key(
            &SettingScope::Org,
            Some(org_id),
            None,
            SEMANTIC_FIELD_GROUPS,
        ))
        .or_insert(absent)
        .clone();
    Some(cached)
}

async fn evict_settings(keys: &[String]) -> Result<()> {
    let local = async {
        let mut cache = SYSTEM_SETTINGS.write().await;
        for key in keys {
            cache.remove(key);
        }
    };
    let broadcast = async {
        for key in keys {
            let event_key = format!("{SYSTEM_SETTINGS_WATCHER_PREFIX}{key}");
            infra::coordinator::emit_delete(&event_key).await?;
        }
        Ok(())
    };
    crate::teardown::evict(local, broadcast).await
}

async fn watch_events(mut events: Arc<tokio::sync::mpsc::Receiver<super::Event>>) -> Result<()> {
    let events = Arc::get_mut(&mut events).unwrap();
    log::info!("Start watching system settings");
    loop {
        let ev = match events.recv().await {
            Some(ev) => ev,
            None => {
                log::error!("watch_system_settings: event channel closed");
                break;
            }
        };
        match ev {
            super::Event::Put(ev) => {
                let cache_k = match ev.key.strip_prefix(SYSTEM_SETTINGS_WATCHER_PREFIX) {
                    Some(k) => k,
                    None => {
                        log::error!("Invalid system settings event key: {}", ev.key);
                        continue;
                    }
                };
                // Parse cache key: scope:org:user:key
                let parts: Vec<&str> = cache_k.split(':').collect();
                if parts.len() != 4 {
                    log::error!("Invalid cache key format: {}", cache_k);
                    continue;
                }
                let scope = match parts[0].parse::<SettingScope>() {
                    Ok(s) => s,
                    Err(e) => {
                        log::error!("Invalid scope in cache key: {} - {}", parts[0], e);
                        continue;
                    }
                };
                let org_id = if parts[1] == "_" {
                    None
                } else {
                    Some(parts[1])
                };
                let user_id = if parts[2] == "_" {
                    None
                } else {
                    Some(parts[2])
                };
                let key = parts[3];

                // Reload from primary so replica lag cannot drop a newly saved row.
                match db::get_rw(&scope, org_id, user_id, key).await {
                    Ok(Some(setting)) => {
                        SYSTEM_SETTINGS
                            .write()
                            .await
                            .insert(cache_k.to_string(), setting);
                        refresh_dependents(org_id, key).await;
                        log::debug!("Updated system setting in cache: {}", cache_k);
                    }
                    Ok(None) => {
                        log::warn!("System setting not found in db: {}", cache_k);
                    }
                    Err(e) => {
                        log::error!("Error fetching system setting from db: {}", e);
                    }
                }
            }
            super::Event::Delete(ev) => {
                let cache_k = match ev.key.strip_prefix(SYSTEM_SETTINGS_WATCHER_PREFIX) {
                    Some(k) => k,
                    None => {
                        log::error!("Invalid system settings delete event key: {}", ev.key);
                        continue;
                    }
                };
                SYSTEM_SETTINGS.write().await.remove(cache_k);
                if let [_, org, _, key] = cache_k.split(':').collect::<Vec<_>>()[..] {
                    refresh_dependents((org != "_").then_some(org), key).await;
                }
                log::debug!("Removed system setting from cache: {}", cache_k);
            }
            super::Event::Empty => {}
        }
    }
    Ok(())
}

/// The message for the other regions, or `None` for a scope that does not replicate.
#[cfg(feature = "enterprise")]
fn put_message(stored: &SystemSetting) -> Option<SystemSettingMessage> {
    (stored.scope == SettingScope::Org).then(|| SystemSettingMessage::Put {
        setting: Box::new(SystemSetting {
            id: None,
            ..stored.clone()
        }),
    })
}

/// The message for the other regions, or `None` for a scope that does not replicate.
#[cfg(feature = "enterprise")]
fn delete_message(
    scope: &SettingScope,
    org_id: Option<&str>,
    key: &str,
) -> Option<SystemSettingMessage> {
    match (scope, org_id) {
        (SettingScope::Org, Some(org_id)) => Some(SystemSettingMessage::Delete {
            org_id: org_id.to_string(),
            setting_key: key.to_string(),
        }),
        _ => None,
    }
}

#[cfg(feature = "enterprise")]
async fn publish(msg: Option<SystemSettingMessage>) {
    let Some(msg) = msg else {
        return;
    };
    if !get_o2_config().super_cluster.enabled {
        return;
    }
    if let Err(e) = o2_enterprise::enterprise::super_cluster::queue::system_settings(&msg).await {
        log::error!(
            "[SUPER_CLUSTER:sync] Failed to publish the settings write {}: {e}",
            msg.key()
        );
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    async fn announced(event_key: &str) -> bool {
        let keys = super::super::get_coordinator()
            .await
            .list_keys(event_key)
            .await
            .unwrap();
        !keys.is_empty()
    }

    #[tokio::test]
    async fn a_missing_semantic_field_groups_row_is_cached_until_a_real_one_is_saved() {
        use config::meta::{correlation::FieldAlias, system_settings::keys::SEMANTIC_FIELD_GROUPS};

        infra::db::create_table().await.unwrap();
        db::create_table().await.unwrap();
        let org = "b16560-no-semantic-groups";
        let _ = db::delete(&SettingScope::Org, Some(org), None, SEMANTIC_FIELD_GROUPS).await;
        SYSTEM_SETTINGS.write().await.remove(&cache_key(
            &SettingScope::Org,
            Some(org),
            None,
            SEMANTIC_FIELD_GROUPS,
        ));

        let defaults = get_default_semantic_field_groups();
        assert_eq!(get_semantic_field_groups(org).await, defaults);
        let cached = get_cached(&SettingScope::Org, Some(org), None, SEMANTIC_FIELD_GROUPS)
            .await
            .expect("the miss is cached");
        assert_eq!(cached.setting_value, json!([]));
        assert!(is_absent_semantic_field_groups(&cached));
        assert_eq!(get_semantic_field_groups_updated_at(org).await, 0);

        // Written behind the cache's back: still seeing the defaults proves no database read.
        let groups = vec![FieldAlias::new("b16560-host", "Host", &["host"])];
        let row = SystemSetting::new_org(org, SEMANTIC_FIELD_GROUPS, json!(groups));
        db::set(&row).await.unwrap();
        assert_eq!(get_semantic_field_groups(org).await, defaults);

        set(&row).await.unwrap();
        assert_eq!(get_semantic_field_groups(org).await, groups);
        assert!(get_semantic_field_groups_updated_at(org).await > 0);

        // A miss that lost the race to a save must not replace the saved row.
        cache_semantic_field_groups_miss(org).await;
        assert_eq!(get_semantic_field_groups(org).await, groups);
        let saved = get_cached(&SettingScope::Org, Some(org), None, SEMANTIC_FIELD_GROUPS)
            .await
            .unwrap();
        assert!(!is_absent_semantic_field_groups(&saved));

        let _ = delete(&SettingScope::Org, Some(org), None, SEMANTIC_FIELD_GROUPS).await;
    }

    #[tokio::test]
    async fn a_replicated_org_write_lands_in_the_table_and_the_cache_and_is_announced() {
        infra::db::create_table().await.unwrap();
        db::create_table().await.unwrap();
        let (org, key) = ("b6r-replicated-org", "auto_investigate_gate");
        let cache_k = cache_key(&SettingScope::Org, Some(org), None, key);
        let event_key = format!("{SYSTEM_SETTINGS_WATCHER_PREFIX}{cache_k}");
        let _ = db::delete(&SettingScope::Org, Some(org), None, key).await;
        let _ = infra::coordinator::emit_delete(&event_key).await;
        SYSTEM_SETTINGS.write().await.remove(&cache_k);
        assert!(!announced(&event_key).await);

        let mut incoming = SystemSetting::new_org(org, key, json!({"mode": "p1"}));
        incoming.created_at = 1_000;
        incoming.updated_at = 2_000;
        assert!(apply_replicated_put(&incoming).await.unwrap());
        let row = db::get(&SettingScope::Org, Some(org), None, key)
            .await
            .unwrap()
            .expect("the row is written");
        assert_eq!(row.setting_value, incoming.setting_value);
        assert_eq!(row.updated_at, 2_000);
        let cached = get_cached(&SettingScope::Org, Some(org), None, key).await;
        assert_eq!(
            cached.map(|s| s.setting_value),
            Some(incoming.setting_value.clone())
        );
        assert!(
            announced(&event_key).await,
            "this region's nodes reload the row"
        );
        let resolved = get_resolved(Some(org), None, key).await.unwrap();
        assert_eq!(
            resolved.map(|s| s.setting_value),
            Some(incoming.setting_value.clone())
        );

        let mut stale = incoming.clone();
        stale.updated_at = 1_500;
        stale.setting_value = json!({"mode": "off"});
        assert!(!apply_replicated_put(&stale).await.unwrap());
        let row = db::get(&SettingScope::Org, Some(org), None, key)
            .await
            .unwrap();
        assert_eq!(
            row.map(|s| s.setting_value),
            Some(incoming.setting_value.clone())
        );

        assert!(apply_replicated_delete(org, key).await.unwrap());
        assert!(
            db::get(&SettingScope::Org, Some(org), None, key)
                .await
                .unwrap()
                .is_none()
        );
        assert!(
            get_cached(&SettingScope::Org, Some(org), None, key)
                .await
                .is_none()
        );
        assert!(
            !announced(&event_key).await,
            "this region's nodes drop the row"
        );

        let user = SystemSetting::new_user(org, "dana@acme.com", key, json!({"mode": "p1"}));
        assert!(apply_replicated_put(&user).await.is_err());
    }

    #[test]
    fn only_a_distinct_postgres_read_dsn_is_a_separate_replica() {
        let (dsn, ro) = ("postgres://primary/o2", "postgres://replica/o2");
        assert!(!has_separate_read_replica("sqlite", dsn, ro));
        assert!(!has_separate_read_replica("postgres", dsn, ""));
        assert!(!has_separate_read_replica("postgres", dsn, dsn));
        assert!(has_separate_read_replica("postgres", dsn, ro));
        assert!(has_separate_read_replica("postgresql", dsn, ro));
    }

    #[tokio::test]
    async fn the_identity_config_is_read_from_the_cache_its_save_keeps_current() {
        use config::meta::correlation::{IdentitySet, ServiceIdentityConfig};

        infra::db::create_table().await.unwrap();
        db::create_table().await.unwrap();
        let org = "b16575-identity-config";
        let _ = delete(&SettingScope::Org, Some(org), None, "service_identity").await;

        let saved = ServiceIdentityConfig {
            sets: vec![IdentitySet {
                id: "b16575".to_string(),
                label: "B16575".to_string(),
                distinguish_by: vec!["k8s-namespace".to_string()],
            }],
            tracked_alias_ids: vec!["k8s-namespace".to_string()],
            service_optional: false,
        };
        let row = SystemSetting::new_org(org, "service_identity", json!(saved));

        // Written behind the cache's back: still seeing the defaults proves no database read.
        db::set(&row).await.unwrap();
        assert_ne!(get_service_identity_config(org).await.sets, saved.sets);

        set_service_identity_config(&row).await.unwrap();
        assert_eq!(get_service_identity_config(org).await.sets, saved.sets);
        let cache_k = cache_key(&SettingScope::Org, Some(org), None, "service_identity");
        assert!(
            announced(&format!("{SYSTEM_SETTINGS_WATCHER_PREFIX}{cache_k}")).await,
            "the other nodes reload the saved config"
        );

        delete(&SettingScope::Org, Some(org), None, "service_identity")
            .await
            .unwrap();
        assert_ne!(get_service_identity_config(org).await.sets, saved.sets);
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn only_org_scope_writes_produce_a_replication_message() {
        let mut org =
            SystemSetting::new_org("acme", "auto_investigate_gate", json!({"mode": "p1"}));
        org.id = Some(7);
        let Some(SystemSettingMessage::Put { setting }) = put_message(&org) else {
            panic!("an org put replicates");
        };
        assert_eq!(
            setting.id, None,
            "the row id is local to the region that wrote it"
        );
        assert_eq!(setting.org_id.as_deref(), Some("acme"));
        assert_eq!(setting.setting_value, org.setting_value);
        assert_eq!(setting.updated_at, org.updated_at);
        let Some(SystemSettingMessage::Delete {
            org_id,
            setting_key,
        }) = delete_message(&SettingScope::Org, Some("acme"), "auto_investigate_gate")
        else {
            panic!("an org delete replicates");
        };
        assert_eq!(
            (org_id.as_str(), setting_key.as_str()),
            ("acme", "auto_investigate_gate")
        );

        assert!(put_message(&SystemSetting::new_system("k", json!(1))).is_none());
        assert!(put_message(&SystemSetting::new_user("acme", "dana", "k", json!(1))).is_none());
        assert!(delete_message(&SettingScope::System, None, "k").is_none());
        assert!(delete_message(&SettingScope::User, Some("acme"), "k").is_none());
    }

    #[tokio::test]
    async fn gen_ai_mapping_uses_cached_org_override_or_defaults() {
        use config::meta::{
            gen_ai::GenAiAgentMappingConfig, system_settings::keys::GEN_AI_AGENT_MAPPING,
        };

        let org = "gen-ai-mapping-cache-only-test";
        let key = cache_key(&SettingScope::Org, Some(org), None, GEN_AI_AGENT_MAPPING);
        SYSTEM_SETTINGS.write().await.remove(&key);
        assert!(
            get_cached(&SettingScope::Org, Some(org), None, GEN_AI_AGENT_MAPPING)
                .await
                .is_none()
        );

        let defaults = get_gen_ai_agent_mapping_config(org).await;
        assert_eq!(defaults, get_default_gen_ai_agent_mapping_config());

        let override_config = GenAiAgentMappingConfig {
            agent_name_fields: vec!["custom.agent.name".to_owned()],
            ..Default::default()
        };
        SYSTEM_SETTINGS.write().await.insert(
            key.clone(),
            SystemSetting::new_org(
                org,
                GEN_AI_AGENT_MAPPING,
                serde_json::to_value(&override_config).unwrap(),
            ),
        );
        assert_eq!(get_gen_ai_agent_mapping_config(org).await, override_config);

        SYSTEM_SETTINGS.write().await.insert(
            key.clone(),
            SystemSetting::new_org(
                org,
                GEN_AI_AGENT_MAPPING,
                serde_json::to_value(GenAiAgentMappingConfig::default()).unwrap(),
            ),
        );
        assert_eq!(get_gen_ai_agent_mapping_config(org).await, defaults);
        SYSTEM_SETTINGS.write().await.remove(&key);
    }

    #[tokio::test]
    async fn cached_saved_gen_ai_mapping_reads_only_the_cache() {
        use config::meta::{
            gen_ai::GenAiAgentMappingConfig, system_settings::keys::GEN_AI_AGENT_MAPPING,
        };

        let org = "gen-ai-saved-mapping-cache-only-test";
        let key = cache_key(&SettingScope::Org, Some(org), None, GEN_AI_AGENT_MAPPING);
        SYSTEM_SETTINGS.write().await.remove(&key);
        assert_eq!(
            get_cached_saved_gen_ai_agent_mapping_config(org).await,
            GenAiAgentMappingConfig::default()
        );

        let saved = GenAiAgentMappingConfig {
            agent_name_fields: vec!["custom.agent.name".to_owned()],
            ..Default::default()
        };
        SYSTEM_SETTINGS.write().await.insert(
            key.clone(),
            SystemSetting::new_org(
                org,
                GEN_AI_AGENT_MAPPING,
                serde_json::to_value(&saved).unwrap(),
            ),
        );
        assert_eq!(
            get_cached_saved_gen_ai_agent_mapping_config(org).await,
            saved
        );
        SYSTEM_SETTINGS.write().await.remove(&key);
    }

    #[tokio::test]
    async fn queued_delete_after_hydration_removes_saved_agent_mapping() {
        use config::meta::{
            gen_ai::GenAiAgentMappingConfig, system_settings::keys::GEN_AI_AGENT_MAPPING,
        };

        let org = "gen-ai-mapping-queued-delete-test";
        let key = cache_key(&SettingScope::Org, Some(org), None, GEN_AI_AGENT_MAPPING);
        let (tx, rx) = tokio::sync::mpsc::channel(1);
        tx.send(infra::db::Event::Delete(infra::db::EventData {
            key: format!("{SYSTEM_SETTINGS_WATCHER_PREFIX}{key}"),
            value: None,
            start_dt: None,
        }))
        .await
        .unwrap();
        drop(tx);

        let old_config = GenAiAgentMappingConfig {
            agent_name_fields: vec!["old.agent.name".to_owned()],
            ..Default::default()
        };
        SYSTEM_SETTINGS.write().await.insert(
            key.clone(),
            SystemSetting::new_org(
                org,
                GEN_AI_AGENT_MAPPING,
                serde_json::to_value(&old_config).unwrap(),
            ),
        );
        assert_eq!(get_gen_ai_agent_mapping_config(org).await, old_config);

        watch_events(Arc::new(rx)).await.unwrap();

        assert_eq!(
            get_gen_ai_agent_mapping_config(org).await,
            get_default_gen_ai_agent_mapping_config()
        );
        SYSTEM_SETTINGS.write().await.remove(&key);
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn semantic_group_changes_rebuild_the_cached_identity_fields() {
        use config::meta::{correlation::FieldAlias, system_settings::keys::SEMANTIC_FIELD_GROUPS};
        use o2_enterprise::enterprise::service_identity::fields::{IdentityFields, Need};

        use super::super::service_identity::get_cached_fields;

        infra::db::create_table().await.unwrap();
        db::create_table().await.unwrap();
        let org = "s10-identity-fields";
        let _ = delete(&SettingScope::Org, Some(org), None, SEMANTIC_FIELD_GROUPS).await;
        // admin fields follow the standard environment keys, which are always read first (D249)
        let admin_env =
            |fields: &Arc<IdentityFields>| fields.fields(Need::Env).last().map(|f| f.flat.clone());
        let defaults = admin_env(&get_cached_fields(org).await);
        assert_ne!(defaults.as_deref(), Some("service_app_stage"));

        let groups = vec![FieldAlias::new(
            "environment",
            "Environment",
            &["service_app.stage"],
        )];
        set(&SystemSetting::new_org(
            org,
            SEMANTIC_FIELD_GROUPS,
            json!(groups),
        ))
        .await
        .unwrap();
        let saved = admin_env(&get_cached_fields(org).await);
        assert_eq!(saved.as_deref(), Some("service_app_stage"));

        // Another node's save arrives as a watch event after the row is in the database.
        let other = vec![FieldAlias::new(
            "environment",
            "Environment",
            &["service_tier"],
        )];
        db::set(&SystemSetting::new_org(
            org,
            SEMANTIC_FIELD_GROUPS,
            json!(other),
        ))
        .await
        .unwrap();
        assert_eq!(admin_env(&get_cached_fields(org).await), saved);
        let key = cache_key(&SettingScope::Org, Some(org), None, SEMANTIC_FIELD_GROUPS);
        let (tx, rx) = tokio::sync::mpsc::channel(1);
        tx.send(infra::db::Event::Put(infra::db::EventData {
            key: format!("{SYSTEM_SETTINGS_WATCHER_PREFIX}{key}"),
            value: None,
            start_dt: None,
        }))
        .await
        .unwrap();
        drop(tx);
        watch_events(Arc::new(rx)).await.unwrap();
        assert_eq!(
            admin_env(&get_cached_fields(org).await).as_deref(),
            Some("service_tier")
        );

        delete(&SettingScope::Org, Some(org), None, SEMANTIC_FIELD_GROUPS)
            .await
            .unwrap();
        assert_eq!(admin_env(&get_cached_fields(org).await), defaults);
    }

    #[test]
    fn test_cache_key() {
        // System scope
        assert_eq!(
            cache_key(&SettingScope::System, None, None, "test_key"),
            "system:_:_:test_key"
        );

        // Org scope
        assert_eq!(
            cache_key(&SettingScope::Org, Some("default"), None, "test_key"),
            "org:default:_:test_key"
        );

        // User scope
        assert_eq!(
            cache_key(
                &SettingScope::User,
                Some("default"),
                Some("user@example.com"),
                "test_key"
            ),
            "user:default:user@example.com:test_key"
        );
    }

    #[test]
    fn test_normalize_category_to_id() {
        assert_eq!(normalize_category_to_id("Kubernetes"), "kubernetes");
        assert_eq!(normalize_category_to_id("AWS EC2"), "aws-ec2");
        assert_eq!(normalize_category_to_id("Common"), "common");
        assert_eq!(normalize_category_to_id("GCP"), "gcp");
        assert_eq!(
            normalize_category_to_id("Custom Category"),
            "custom-category"
        );
        assert_eq!(normalize_category_to_id("UPPERCASE"), "uppercase");
        assert_eq!(normalize_category_to_id("mixed CaSe"), "mixed-case");
    }

    #[test]
    fn test_normalize_category_to_label() {
        assert_eq!(normalize_category_to_label("kubernetes"), "Kubernetes");
        assert_eq!(normalize_category_to_label("aws ec2"), "AWS Ec2");
        assert_eq!(normalize_category_to_label("Common"), "Common");
        assert_eq!(normalize_category_to_label("GCP"), "GCP");
        assert_eq!(
            normalize_category_to_label("custom category"),
            "Custom Category"
        );
        assert_eq!(normalize_category_to_label("UPPERCASE"), "Uppercase");
        assert_eq!(normalize_category_to_label("mixed CaSe"), "Mixed Case");
        // Test edge cases
        assert_eq!(normalize_category_to_label(""), "");
        assert_eq!(normalize_category_to_label("a"), "A");
        assert_eq!(normalize_category_to_label("a b"), "A B");
    }

    #[test]
    fn test_category_normalization_consistency() {
        // Ensure that normalizing a category to ID and then back creates consistent results
        let test_cases = vec![
            "Kubernetes",
            "AWS EC2",
            "Common",
            "GCP",
            "Custom Category",
            "kubernetes", // Already lowercase
            "mixed CaSe",
        ];

        for category in test_cases {
            let id = normalize_category_to_id(category);
            let label = normalize_category_to_label(category);

            // ID should always be lowercase with dashes
            assert!(
                !id.contains(char::is_uppercase),
                "ID '{}' contains uppercase",
                id
            );
            assert!(!id.contains(' '), "ID '{}' contains spaces", id);

            // Label should be title case
            let words: Vec<&str> = label.split_whitespace().collect();
            for word in words {
                let first_char = word.chars().next().unwrap();
                assert!(
                    first_char.is_uppercase(),
                    "Label '{}' word '{}' should start with uppercase",
                    label,
                    word
                );
            }
        }
    }

    #[test]
    fn test_service_identity_config_no_auto_config_when_sets_exist() {
        // Test that auto-config doesn't run when sets already exist
        // (This condition check still applies in the new logic)
        use config::meta::correlation::{IdentitySet, ServiceIdentityConfig};

        let mut config = ServiceIdentityConfig::new_default();
        config.tracked_alias_ids = vec!["service".to_string(), "environment".to_string()];
        config.sets = vec![IdentitySet {
            id: "existing".to_string(),
            label: "Existing Set".to_string(),
            distinguish_by: vec!["service".to_string()],
        }];

        let original_sets_len = config.sets.len();

        // Test the condition that prevents auto-config (still relevant)
        let should_auto_config = config.sets.is_empty() && !config.tracked_alias_ids.is_empty();
        assert!(
            !should_auto_config,
            "Auto-config should not run when sets already exist"
        );

        // Verify sets are unchanged
        assert_eq!(config.sets.len(), original_sets_len);
        assert_eq!(config.sets[0].id, "existing");
    }

    #[test]
    fn test_service_identity_config_default_from_env_has_defaults() {
        // new_default() returns an intentionally empty config — sets and tracked_alias_ids are
        // populated dynamically at runtime by get_service_identity_config(), not hardcoded here.
        use config::meta::correlation::ServiceIdentityConfig;

        let config = ServiceIdentityConfig::new_default();

        assert_eq!(config.sets.len(), 0);
        assert_eq!(config.tracked_alias_ids.len(), 0);
    }

    #[test]
    fn test_auto_config_category_grouping_simulation() {
        // Test that demonstrates the new category-based grouping logic
        // (This simulates the behavior without requiring async calls)
        use std::collections::HashMap;

        use config::meta::correlation::{FieldAlias, IdentitySet};

        // Simulate semantic groups that would be loaded
        let semantic_groups = [
            FieldAlias::with_group("environment", "Environment", "Common", &["env"]),
            FieldAlias::with_group("region", "Region", "Common", &["region"]),
            FieldAlias::with_group("k8s-cluster", "K8s Cluster", "Kubernetes", &["cluster"]),
            FieldAlias::with_group(
                "k8s-namespace",
                "K8s Namespace",
                "Kubernetes",
                &["namespace"],
            ),
            FieldAlias::with_group("aws-ecs-cluster", "ECS Cluster", "AWS", &["ecs_cluster"]),
            FieldAlias::with_group("gcp-instance", "GCP Instance", "GCP", &["gcp_instance"]),
        ];

        let tracked_alias_ids = vec![
            "environment".to_string(),
            "region".to_string(),
            "k8s-cluster".to_string(),
            "k8s-namespace".to_string(),
            "aws-ecs-cluster".to_string(),
            "gcp-instance".to_string(),
        ];

        // Simulate the new category-based grouping logic
        let mut category_groups = HashMap::new();

        for alias_id in &tracked_alias_ids {
            if let Some(group) = semantic_groups.iter().find(|g| g.id == *alias_id) {
                let category = group.group.as_deref().unwrap_or("Common");
                category_groups
                    .entry(category)
                    .or_insert_with(Vec::new)
                    .push(alias_id.clone());
            }
        }

        let mut identity_sets = Vec::new();
        for (category, alias_ids) in category_groups {
            if !alias_ids.is_empty() {
                let set_id = normalize_category_to_id(category);
                let normalized_label = normalize_category_to_label(category);
                let identity_set = IdentitySet {
                    id: set_id,
                    label: normalized_label,
                    distinguish_by: alias_ids,
                };
                identity_sets.push(identity_set);
            }
        }

        // Verify the expected category-based grouping
        assert_eq!(identity_sets.len(), 4); // Common, Kubernetes, AWS, GCP

        // Check that we have the expected categories
        let set_ids: Vec<&str> = identity_sets.iter().map(|s| s.id.as_str()).collect();
        assert!(set_ids.contains(&"common"));
        assert!(set_ids.contains(&"kubernetes"));
        assert!(set_ids.contains(&"aws"));
        assert!(set_ids.contains(&"gcp"));

        // Check the Common category contains environment and region
        let common_set = identity_sets.iter().find(|s| s.id == "common").unwrap();
        assert!(
            common_set
                .distinguish_by
                .iter()
                .any(|i: &String| i == "environment")
        );
        assert!(
            common_set
                .distinguish_by
                .iter()
                .any(|i: &String| i == "region")
        );

        // Check the Kubernetes category contains k8s fields
        let k8s_set = identity_sets.iter().find(|s| s.id == "kubernetes").unwrap();
        assert!(
            k8s_set
                .distinguish_by
                .iter()
                .any(|i: &String| i == "k8s-cluster")
        );
        assert!(
            k8s_set
                .distinguish_by
                .iter()
                .any(|i: &String| i == "k8s-namespace")
        );

        // Verify that labels are normalized to title case
        let labels: Vec<&str> = identity_sets.iter().map(|s| s.label.as_str()).collect();
        assert!(labels.contains(&"Common"));
        assert!(labels.contains(&"Kubernetes"));
        assert!(labels.contains(&"AWS"));
        assert!(labels.contains(&"GCP"));
    }

    #[test]
    fn test_category_normalization_prevents_duplicates() {
        // Test that demonstrates how normalization prevents duplicate categories
        // This addresses the issue where auto-config creates "kubernetes" (lowercase ID)
        // while semantic groups have "Kubernetes" (capitalized), causing UI duplicates
        use std::collections::{HashMap, HashSet};

        // Simulate mixed-case category input that could cause duplicates
        let mixed_case_categories = vec![
            "Kubernetes",  // From semantic group
            "kubernetes",  // From potential auto-config without normalization
            "AWS",         // Uppercase
            "aws",         // Lowercase
            "Common",      // Title case
            "COMMON",      // All caps
            "custom test", // Lowercase with space
            "Custom Test", // Title case with space
        ];

        // Normalize all categories and verify no duplicates
        let mut normalized_ids = HashSet::new();
        let mut normalized_labels = HashMap::new();

        for category in mixed_case_categories {
            let id = normalize_category_to_id(category);
            let label = normalize_category_to_label(category);

            // Store the first occurrence for comparison
            normalized_labels.entry(id.clone()).or_insert(label.clone());
            normalized_ids.insert(id);
        }

        // Should have only 4 unique categories after normalization
        assert_eq!(normalized_ids.len(), 4);
        assert!(normalized_ids.contains("kubernetes"));
        assert!(normalized_ids.contains("aws"));
        assert!(normalized_ids.contains("common"));
        assert!(normalized_ids.contains("custom-test"));

        // All labels should be consistently title case
        assert_eq!(normalized_labels["kubernetes"], "Kubernetes");
        assert_eq!(normalized_labels["aws"], "AWS");
        assert_eq!(normalized_labels["common"], "Common");
        assert_eq!(normalized_labels["custom-test"], "Custom Test");
    }
}
