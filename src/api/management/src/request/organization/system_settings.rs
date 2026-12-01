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

//! System Settings HTTP Handler
//!
//! Provides REST API endpoints for multi-level system settings.
//! Settings resolution order (most specific wins): User -> Org -> System

use axum::{
    Json,
    extract::{Path, Query},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use common::meta::incidents_v2::incidents_v2_enabled;
use config::{
    meta::{
        alerts::auto_investigate::{AUTO_INVESTIGATE_GATE_SETTING_KEY, GateSettings},
        system_settings::{
            SettingCategory, SettingScope, SystemSetting, SystemSettingPayload, SystemSettingQuery,
            is_chat_setting_key, is_incident_route_only_key, is_incident_setting_key,
        },
        user::UserRole,
    },
    utils::json::Value,
};
use db::system_settings;
use openobserve_api_common::extractors::Headers;
use openobserve_core::auth::UserEmail;

use crate::common::meta::http::HttpResponse as MetaHttpResponse;

/// Keys of the retired org default templates level; nothing reads them, so they read as absent.
const RETIRED_KEYS: [&str; 2] = ["default_templates", "default_alert_template"];
/// System rows the template renames keep for every org; no org may read or write them here.
const INTERNAL_KEYS: [&str; 2] = [
    infra::table::templates::RENAMED_ALIASES_KEY,
    infra::table::templates::RENAMES_PENDING_KEY,
];

/// Keys owned by endpoints with stricter authorization than the generic settings API.
fn is_reserved_key(key: &str) -> bool {
    key.trim()
        .to_ascii_lowercase()
        .starts_with(db::prompt_settings::PROMPT_SETTINGS_PREFIX)
}

/// A key this API treats as absent: retired, or internal to the server.
fn is_hidden_key(key: &str) -> bool {
    let key = key.trim();
    RETIRED_KEYS.contains(&key) || INTERNAL_KEYS.contains(&key)
}

fn hidden_key_response() -> Response {
    MetaHttpResponse::not_found("Setting not found")
}

fn reserved_key_response() -> Response {
    MetaHttpResponse::forbidden("This setting is managed by /prompts/settings")
}

fn incident_route_only_response() -> Response {
    MetaHttpResponse::forbidden("This setting is managed by the incidents settings")
}

fn status_page_setting_response() -> Response {
    MetaHttpResponse::forbidden("This setting is managed by the incidents settings")
}

fn reserved_write_response(key: &str) -> Option<Response> {
    if is_incident_route_only_key(key) || is_chat_setting_key(key) {
        return Some(incident_route_only_response());
    }
    if config::meta::system_settings::is_status_page_setting_key(key) {
        return Some(status_page_setting_response());
    }
    is_reserved_key(key).then(reserved_key_response)
}

/// Typed keys are refused here, since their readers silently fall back to defaults on a bad value.
pub(crate) fn invalid_value_response(key: &str, value: &Value) -> Option<Response> {
    #[cfg(feature = "enterprise")]
    if key == config::meta::system_settings::keys::RECOVERY_DEFAULTS {
        use config::meta::system_settings::IncidentRecoveryDefaults;

        let Ok(defaults) = serde_json::from_value::<IncidentRecoveryDefaults>(value.clone()) else {
            return Some(MetaHttpResponse::bad_request("Invalid recovery_defaults"));
        };
        let config = &o2_enterprise::enterprise::common::config::get_config().incidents;
        if !config
            .accepts_recovery_defaults(defaults.pass_window_multiplier, defaults.soak_min_secs)
        {
            return Some(MetaHttpResponse::bad_request(
                "Recovery defaults exceed deployment bounds",
            ));
        }
    }
    if key != AUTO_INVESTIGATE_GATE_SETTING_KEY {
        return None;
    }
    GateSettings::parse(value)
        .err()
        .map(|e| MetaHttpResponse::bad_request(format!("invalid {key}: {e}").as_str()))
}

/// Own settings are the caller's; another user's need root, Admin, or an OpenFGA users write.
async fn may_access_user_settings(org_id: &str, caller: &str, subject: &str) -> bool {
    if caller.eq_ignore_ascii_case(subject) || db::user::is_root_user(caller) {
        return true;
    }
    if matches!(
        openobserve_core::users::get_user(Some(org_id), caller).await,
        Some(user) if matches!(user.role, UserRole::Root | UserRole::Admin)
    ) {
        return true;
    }
    // With OpenFGA off `check_permissions` allows everyone, so only the role check above applies.
    openfga_enabled()
        && openobserve_core::auth::check_permissions(
            org_id, org_id, caller, "users", "PUT", None, true, false, false,
        )
        .await
}

#[cfg(feature = "enterprise")]
fn openfga_enabled() -> bool {
    o2_openfga::config::get_config().enabled
}

#[cfg(not(feature = "enterprise"))]
fn openfga_enabled() -> bool {
    false
}

fn foreign_user_response() -> Response {
    MetaHttpResponse::forbidden(
        "Accessing settings of another user requires user administration permissions",
    )
}

fn incident_setting_off(key: &str) -> Option<Response> {
    (is_incident_setting_key(key) && !incidents_v2_enabled())
        .then(crate::request::alerts::incident_status_update::off_response)
}

async fn guard_incident_admin(org_id: &str, caller: &str, key: &str) -> Result<(), Response> {
    if is_incident_setting_key(key) && !openobserve_core::users::is_org_admin(org_id, caller).await
    {
        return Err(MetaHttpResponse::forbidden(
            "An organization admin must manage incident settings",
        ));
    }
    Ok(())
}

/// Get a specific system setting with resolution (user -> org -> system)
#[utoipa::path(
    get,
    path = "/{org_id}/settings/v2/{key}",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "SystemSettingGetResolved",
    summary = "Get resolved system setting",
    description = "Retrieves a setting value with multi-level resolution. Checks user-level first, \
                   then org-level, then system-level defaults. Returns the most specific setting found, \
                   or null if no setting exists at any level.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("key" = String, Path, description = "Setting key"),
        ("user_id" = Option<String>, Query, description = "User ID for user-level resolution"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Option<SystemSetting>),
        (status = 400, description = "Failure", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Settings", "operation": "get"})),
        ("x-o2-mcp" = json!({"description": "Get resolved system setting", "category": "system"}))
    )
)]
pub async fn get_setting(
    Path((org_id, key)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    Query(query): Query<SystemSettingQuery>,
) -> Response {
    if let Some(response) = incident_setting_off(&key) {
        return response;
    }
    let user_id = query.user_id.as_deref();
    if let Some(subject) = user_id
        && !may_access_user_settings(&org_id, &user_email.user_id, subject).await
    {
        return foreign_user_response();
    }
    if is_hidden_key(&key) {
        return hidden_key_response();
    }

    let result = if is_incident_setting_key(&key) {
        system_settings::get(&SettingScope::Org, Some(&org_id), None, &key).await
    } else {
        system_settings::get_resolved(Some(&org_id), user_id, &key).await
    };
    match result {
        // The cached stand-in for an unsaved row is not a setting, so it reads as null.
        Ok(setting) => (
            StatusCode::OK,
            Json(setting.filter(|s| !system_settings::is_absent_semantic_field_groups(s))),
        )
            .into_response(),
        Err(e) => MetaHttpResponse::bad_request(e.to_string().as_str()),
    }
}

/// List all resolved settings for an organization/user
#[utoipa::path(
    get,
    path = "/{org_id}/settings/v2",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "SystemSettingListResolved",
    summary = "List all resolved system settings",
    description = "Lists all settings with multi-level resolution applied. Merges system, org, and user \
                   levels, returning the most specific value for each key.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("user_id" = Option<String>, Query, description = "User ID for user-level resolution"),
        ("category" = Option<String>, Query, description = "Filter by setting category"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = std::collections::HashMap<String, config::meta::system_settings::SystemSetting>),
        (status = 400, description = "Failure", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Settings", "operation": "list"})),
        ("x-o2-mcp" = json!({"description": "List resolved system settings", "category": "system"}))
    )
)]
pub async fn list_settings(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    Query(query): Query<SystemSettingQuery>,
) -> Response {
    let category = query.category.as_deref();
    let v2 = incidents_v2_enabled();
    if !v2 && category == Some(SettingCategory::Incidents.as_str()) {
        return crate::request::alerts::incident_status_update::off_response();
    }
    let user_id = query.user_id.as_deref();
    if let Some(subject) = user_id
        && !may_access_user_settings(&org_id, &user_email.user_id, subject).await
    {
        return foreign_user_response();
    }
    match system_settings::list_resolved(Some(&org_id), user_id, category).await {
        Ok(settings) => {
            let settings: std::collections::HashMap<_, _> = settings
                .into_iter()
                .filter(|(key, setting)| {
                    !is_hidden_key(key)
                        && (!is_incident_setting_key(key)
                            || (v2 && setting.scope == SettingScope::Org))
                })
                .collect();
            (StatusCode::OK, Json(settings)).into_response()
        }
        Err(e) => MetaHttpResponse::bad_request(e.to_string().as_str()),
    }
}

/// Create or update a setting at org level
#[utoipa::path(
    post,
    path = "/{org_id}/settings/v2",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "SystemSettingSetOrg",
    summary = "Set organization-level setting",
    description = "Creates or updates an organization-level setting. This setting applies to all users \
                   in the organization unless overridden at the user level.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    request_body(content = SystemSettingPayload, description = "Setting to create/update", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = SystemSetting),
        (status = 400, description = "Failure", content_type = "application/json", body = ()),
        (status = 403, description = "Only organization admins can change incident settings"),
        (status = 409, description = "Incidents v2 is off"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Settings", "operation": "create"})),
        ("x-o2-mcp" = json!({"description": "Set org-level system setting", "category": "system"}))
    )
)]
pub async fn set_org_setting(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    Json(payload): Json<SystemSettingPayload>,
) -> Response {
    if let Some(response) = reserved_write_response(&payload.setting_key) {
        return response;
    }
    if let Some(response) = incident_setting_off(&payload.setting_key) {
        return response;
    }
    if is_hidden_key(&payload.setting_key) {
        return MetaHttpResponse::bad_request(
            "This setting is retired: a template applies through an override or its destination",
        );
    }
    if let Err(response) =
        guard_incident_admin(&org_id, &user_email.user_id, &payload.setting_key).await
    {
        return response;
    }
    if let Some(response) = invalid_value_response(&payload.setting_key, &payload.setting_value) {
        return response;
    }
    let mut setting = SystemSetting::new_org(&org_id, &payload.setting_key, payload.setting_value);
    if is_incident_setting_key(&setting.setting_key) {
        setting = setting.with_category(SettingCategory::Incidents);
    } else if let Some(cat) = payload.setting_category.as_deref() {
        setting.setting_category = Some(cat.to_string());
    }
    if let Some(desc) = payload.description.as_deref() {
        setting.description = Some(desc.to_string());
    }

    match system_settings::set(&setting).await {
        Ok(result) => (StatusCode::OK, Json(result)).into_response(),
        Err(e) => MetaHttpResponse::bad_request(e.to_string().as_str()),
    }
}

/// Create or update a setting at user level
#[utoipa::path(
    post,
    path = "/{org_id}/settings/v2/user/{user_id}",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "SystemSettingSetUser",
    summary = "Set user-level setting",
    description = "Creates or updates a user-level setting. This setting applies only to the specific \
                   user and overrides org-level and system-level settings.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("user_id" = String, Path, description = "User ID"),
    ),
    request_body(content = SystemSettingPayload, description = "Setting to create/update", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = SystemSetting),
        (status = 400, description = "Failure", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Settings", "operation": "create"})),
        ("x-o2-mcp" = json!({"description": "Set user-level system setting", "category": "system"}))
    )
)]
pub async fn set_user_setting(
    Path((org_id, user_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    Json(payload): Json<SystemSettingPayload>,
) -> Response {
    if let Some(response) = reserved_write_response(&payload.setting_key) {
        return response;
    }
    if is_hidden_key(&payload.setting_key) {
        return MetaHttpResponse::bad_request("This setting is not writable here");
    }
    if let Some(response) = incident_setting_off(&payload.setting_key) {
        return response;
    }
    if is_incident_setting_key(&payload.setting_key) {
        return MetaHttpResponse::bad_request("Incident settings require organization scope");
    }
    if let Some(response) = invalid_value_response(&payload.setting_key, &payload.setting_value) {
        return response;
    }
    if !may_access_user_settings(&org_id, &user_email.user_id, &user_id).await {
        return foreign_user_response();
    }
    let mut setting = SystemSetting::new_user(
        &org_id,
        &user_id,
        &payload.setting_key,
        payload.setting_value,
    );
    if let Some(cat) = payload.setting_category.as_deref() {
        setting.setting_category = Some(cat.to_string());
    }
    if let Some(desc) = payload.description.as_deref() {
        setting.description = Some(desc.to_string());
    }

    match system_settings::set(&setting).await {
        Ok(result) => (StatusCode::OK, Json(result)).into_response(),
        Err(e) => MetaHttpResponse::bad_request(e.to_string().as_str()),
    }
}

/// Delete an organization-level setting
#[utoipa::path(
    delete,
    path = "/{org_id}/settings/v2/{key}",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "SystemSettingDeleteOrg",
    summary = "Delete organization-level setting",
    description = "Deletes an organization-level setting. After deletion, queries for this key will \
                   fall back to system-level defaults.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("key" = String, Path, description = "Setting key"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Object),
        (status = 404, description = "Not Found", content_type = "application/json", body = ()),
        (status = 400, description = "Failure", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Settings", "operation": "delete"})),
        ("x-o2-mcp" = json!({"description": "Delete org system setting", "category": "system", "requires_confirmation": true}))
    )
)]
pub async fn delete_org_setting(
    Path((org_id, key)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    if let Some(response) = reserved_write_response(&key) {
        return response;
    }
    if is_hidden_key(&key) {
        return hidden_key_response();
    }
    if let Some(response) = incident_setting_off(&key) {
        return response;
    }
    if let Err(response) = guard_incident_admin(&org_id, &user_email.user_id, &key).await {
        return response;
    }
    match system_settings::delete(&SettingScope::Org, Some(&org_id), None, &key).await {
        Ok(true) => (StatusCode::OK, Json(serde_json::json!({"deleted": true}))).into_response(),
        Ok(false) => MetaHttpResponse::not_found("Setting not found"),
        Err(e) => MetaHttpResponse::bad_request(e.to_string().as_str()),
    }
}

/// Delete a user-level setting
#[utoipa::path(
    delete,
    path = "/{org_id}/settings/v2/user/{user_id}/{key}",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "SystemSettingDeleteUser",
    summary = "Delete user-level setting",
    description = "Deletes a user-level setting. After deletion, queries for this key will fall back \
                   to org-level or system-level settings.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("user_id" = String, Path, description = "User ID"),
        ("key" = String, Path, description = "Setting key"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Object),
        (status = 404, description = "Not Found", content_type = "application/json", body = ()),
        (status = 400, description = "Failure", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Settings", "operation": "delete"})),
        ("x-o2-mcp" = json!({"description": "Delete user system setting", "category": "system", "requires_confirmation": true}))
    )
)]
pub async fn delete_user_setting(
    Path((org_id, user_id, key)): Path<(String, String, String)>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    if let Some(response) = reserved_write_response(&key) {
        return response;
    }
    if is_hidden_key(&key) {
        return hidden_key_response();
    }
    if let Some(response) = incident_setting_off(&key) {
        return response;
    }
    if is_incident_setting_key(&key) {
        return MetaHttpResponse::bad_request("Incident settings require organization scope");
    }
    if !may_access_user_settings(&org_id, &user_email.user_id, &user_id).await {
        return foreign_user_response();
    }
    match system_settings::delete(&SettingScope::User, Some(&org_id), Some(&user_id), &key).await {
        Ok(true) => (StatusCode::OK, Json(serde_json::json!({"deleted": true}))).into_response(),
        Ok(false) => MetaHttpResponse::not_found("Setting not found"),
        Err(e) => MetaHttpResponse::bad_request(e.to_string().as_str()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prompt_settings_keys_are_reserved() {
        assert!(is_reserved_key("prompt_settings/default"));
        assert!(is_reserved_key(" PROMPT_SETTINGS/default"));
        assert!(!is_reserved_key("gen_ai_agent_mapping"));
        assert!(!is_reserved_key("my_prompt_settings/default"));
    }

    #[tokio::test]
    async fn generic_api_rejects_incidents_route_only_writes() {
        use config::meta::system_settings::keys;

        assert!(reserved_write_response(keys::AUTO_RESOLVE_AT_HELD).is_none());
        assert!(reserved_write_response(keys::GEN_AI_AGENT_MAPPING).is_none());

        let org = "default".to_string();
        let email = "u@x.com";
        for key in [
            keys::AUTO_RESOLVE_AUTORESOLVE_FIXES,
            keys::AUTORESOLVE_REPLAN_ON_RELAPSE,
            keys::AUTORESOLVE_APPROVE_IN_INCIDENT_CHANNEL,
        ] {
            for key in [key.to_owned(), format!(" {} ", key.to_ascii_uppercase())] {
                let payload = || incident_setting(&key, serde_json::json!(true));
                for response in [
                    set_org_setting(Path(org.clone()), caller(email), payload()).await,
                    set_user_setting(
                        Path((org.clone(), email.to_owned())),
                        caller(email),
                        payload(),
                    )
                    .await,
                    delete_org_setting(Path((org.clone(), key.clone())), caller(email)).await,
                    delete_user_setting(
                        Path((org.clone(), email.to_owned(), key.clone())),
                        caller(email),
                    )
                    .await,
                ] {
                    assert_eq!(response.status(), StatusCode::FORBIDDEN, "{key}");
                    let body = axum::body::to_bytes(response.into_body(), 1024)
                        .await
                        .unwrap();
                    let error: MetaHttpResponse = serde_json::from_slice(&body).unwrap();
                    assert_eq!(
                        error.message,
                        "This setting is managed by the incidents settings"
                    );
                }
            }
        }
    }

    #[tokio::test]
    async fn generic_api_refuses_status_page_settings_in_all_four_writers() {
        let org = "default".to_owned();
        let email = "u@x.com";
        let key = " STATUS_PAGE_MODE ".to_owned();
        let payload = || incident_setting(&key, serde_json::json!("auto"));
        for response in [
            set_org_setting(Path(org.clone()), caller(email), payload()).await,
            set_user_setting(
                Path((org.clone(), email.to_owned())),
                caller(email),
                payload(),
            )
            .await,
            delete_org_setting(Path((org.clone(), key.clone())), caller(email)).await,
            delete_user_setting(Path((org, email.to_owned(), key)), caller(email)).await,
        ] {
            assert_eq!(response.status(), StatusCode::FORBIDDEN);
            let body = axum::body::to_bytes(response.into_body(), 1024)
                .await
                .unwrap();
            let error: MetaHttpResponse = serde_json::from_slice(&body).unwrap();
            assert_eq!(
                error.message,
                "This setting is managed by the incidents settings"
            );
        }
    }

    #[test]
    fn generic_api_reserves_incident_chat_settings() {
        for key in config::meta::system_settings::CHAT_SETTING_KEYS {
            let key = format!(" {} ", key.to_uppercase());
            assert_eq!(
                reserved_write_response(&key).unwrap().status(),
                StatusCode::FORBIDDEN
            );
        }
    }

    #[test]
    fn the_org_default_template_keys_are_retired() {
        assert!(is_hidden_key("default_templates"));
        assert!(is_hidden_key(" default_alert_template"));
        assert!(!is_hidden_key("default_templates_v2"));
        assert!(is_hidden_key("templates_renamed"));
        assert!(is_hidden_key("templates_renamed_pending"));
    }

    #[tokio::test]
    async fn generic_api_rejects_prompt_settings_writes() {
        let payload = || {
            Json(SystemSettingPayload {
                setting_key: "prompt_settings/default".to_string(),
                setting_value: serde_json::json!({"protectedLabels": ["x"]}),
                setting_category: None,
                description: None,
            })
        };
        let key = "prompt_settings/default".to_string();
        let org = "default".to_string();
        for response in [
            set_org_setting(Path(org.clone()), caller("u@x.com"), payload()).await,
            set_user_setting(
                Path((org.clone(), "u@x.com".to_string())),
                caller("u@x.com"),
                payload(),
            )
            .await,
            delete_org_setting(Path((org.clone(), key.clone())), caller("u@x.com")).await,
            delete_user_setting(
                Path((org.clone(), "u@x.com".to_string(), key.clone())),
                caller("u@x.com"),
            )
            .await,
        ] {
            assert_eq!(response.status(), StatusCode::FORBIDDEN);
        }
    }

    #[tokio::test]
    async fn an_org_cannot_read_or_write_the_template_rename_lists() {
        let org = "default".to_string();
        for key in ["templates_renamed", "templates_renamed_pending"] {
            let payload = || {
                Json(SystemSettingPayload {
                    setting_key: key.to_string(),
                    setting_value: serde_json::json!([]),
                    setting_category: None,
                    description: None,
                })
            };
            let read = get_setting(
                Path((org.clone(), key.to_string())),
                caller("u@x.com"),
                Query(SystemSettingQuery::default()),
            )
            .await;
            assert_eq!(read.status(), StatusCode::NOT_FOUND, "{key}");
            for response in [
                set_org_setting(Path(org.clone()), caller("u@x.com"), payload()).await,
                set_user_setting(
                    Path((org.clone(), "u@x.com".to_string())),
                    caller("u@x.com"),
                    payload(),
                )
                .await,
            ] {
                assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{key}");
            }
            for response in [
                delete_org_setting(Path((org.clone(), key.to_string())), caller("u@x.com")).await,
                delete_user_setting(
                    Path((org.clone(), "u@x.com".to_string(), key.to_string())),
                    caller("u@x.com"),
                )
                .await,
            ] {
                assert_eq!(response.status(), StatusCode::NOT_FOUND, "{key}");
            }
        }
    }

    #[tokio::test]
    async fn s38_settings_return_conflict_when_v2_is_off() {
        use config::meta::system_settings::keys;

        let check = async {
            let org = "s38-settings-off".to_string();
            let email = "editor@s38-settings-off.test";
            let response = set_org_setting(
                Path(org.clone()),
                caller(email),
                incident_setting(keys::UPDATE_INTERVAL_MIN, serde_json::json!(30)),
            )
            .await;
            assert_eq!(response.status(), StatusCode::CONFLICT);
            let response = get_setting(
                Path((org.clone(), keys::UPDATE_INTERVAL_MIN.to_string())),
                caller(email),
                Query(SystemSettingQuery::default()),
            )
            .await;
            assert_eq!(response.status(), StatusCode::CONFLICT);
            let response = list_settings(
                Path(org),
                caller(email),
                Query(SystemSettingQuery {
                    category: Some("incidents".to_string()),
                    ..Default::default()
                }),
            )
            .await;
            assert_eq!(response.status(), StatusCode::CONFLICT);
        };
        #[cfg(feature = "enterprise")]
        o2_enterprise::enterprise::common::config::with_incidents_v2(false, check).await;
        #[cfg(not(feature = "enterprise"))]
        check.await;
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn s38_settings_require_org_admin_and_org_scope() {
        use config::meta::system_settings::keys;

        let org = "s38-settings-auth".to_string();
        let editor = "editor@s38-settings-auth.test";
        let admin = "admin@s38-settings-auth.test";
        join(&org, editor, UserRole::Editor);
        join(&org, admin, UserRole::Admin);
        let payload = || incident_setting(keys::APPROVERS, serde_json::json!([admin]));
        o2_enterprise::enterprise::common::config::with_incidents_v2(true, async {
            let denied = set_org_setting(Path(org.clone()), caller(editor), payload()).await;
            assert_eq!(denied.status(), StatusCode::FORBIDDEN);
            let denied =
                delete_org_setting(Path((org.clone(), keys::APPROVERS.into())), caller(editor))
                    .await;
            assert_eq!(denied.status(), StatusCode::FORBIDDEN);
            let bad_scope =
                set_user_setting(Path((org.clone(), admin.into())), caller(admin), payload()).await;
            assert_eq!(bad_scope.status(), StatusCode::BAD_REQUEST);
            assert!(
                guard_incident_admin(&org, admin, keys::APPROVERS)
                    .await
                    .is_ok()
            );
        })
        .await;
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn s38_recovery_defaults_obey_deployment_bounds() {
        use config::meta::system_settings::keys::RECOVERY_DEFAULTS;
        use o2_enterprise::enterprise::common::config::get_config;
        use serde_json::json;

        let cfg = get_config();
        let limits = &cfg.incidents;
        let recovery = |multiplier, soak| {
            json!({
                "pass_window_multiplier": multiplier,
                "soak_min_secs": soak,
                "per_scope": true,
            })
        };
        let max_multiplier =
            (limits.recovery_pass_window_cap_secs / limits.recovery_grid_secs) as u32;
        if max_multiplier > 0 {
            assert!(
                invalid_value_response(
                    RECOVERY_DEFAULTS,
                    &recovery(max_multiplier, limits.recovery_soak_floor_secs),
                )
                .is_none()
            );
        }
        for rejected in [
            recovery(0, limits.recovery_soak_floor_secs),
            recovery(max_multiplier + 1, limits.recovery_soak_floor_secs),
            recovery(1, limits.recovery_soak_floor_secs - 1),
        ] {
            assert_eq!(
                invalid_value_response(RECOVERY_DEFAULTS, &rejected)
                    .unwrap()
                    .status(),
                StatusCode::BAD_REQUEST
            );
        }
    }

    fn incident_setting(key: &str, value: Value) -> Json<SystemSettingPayload> {
        Json(SystemSettingPayload {
            setting_key: key.to_owned(),
            setting_value: value,
            setting_category: None,
            description: None,
        })
    }

    fn caller(email: &str) -> Headers<UserEmail> {
        Headers(UserEmail {
            user_id: email.to_string(),
        })
    }

    fn join(org_id: &str, email: &str, role: UserRole) {
        common::infra::config::USERS.insert(
            email.to_string(),
            infra::table::users::UserRecord {
                email: email.to_string(),
                first_name: "F".to_string(),
                last_name: "L".to_string(),
                password: "hash".to_string(),
                salt: "salt".to_string(),
                is_root: false,
                password_ext: None,
                user_type: config::meta::user::UserType::Internal,
                created_at: 0,
                updated_at: 0,
                must_reset_password: false,
                password_reset_reason: None,
                flagged_at: None,
                password_updated_at: None,
            },
        );
        common::infra::config::ORG_USERS.insert(
            format!("{org_id}/{email}"),
            infra::table::org_users::OrgUserRecord {
                role,
                token: "token".to_string(),
                rum_token: None,
                org_id: org_id.to_string(),
                email: email.to_string(),
                created_at: 0,
                allow_static_token: true,
            },
        );
    }

    async fn seed_user_setting(org_id: &str, user_id: &str, key: &str) {
        common::infra::config::SYSTEM_SETTINGS.write().await.insert(
            format!("user:{org_id}:{user_id}:{key}"),
            SystemSetting::new_user(org_id, user_id, key, serde_json::json!({"secret": user_id})),
        );
    }

    fn user_query(user_id: &str) -> Query<SystemSettingQuery> {
        Query(serde_json::from_value(serde_json::json!({ "user_id": user_id })).unwrap())
    }

    #[tokio::test]
    async fn user_settings_of_another_user_are_forbidden() {
        let org = "settings-other-user-org";
        let (viewer, other) = (
            "viewer@settings-other-user.test",
            "other@settings-other-user.test",
        );
        join(org, viewer, UserRole::Viewer);
        seed_user_setting(org, other, "favorite_dashboards").await;

        let read = get_setting(
            Path((org.to_string(), "favorite_dashboards".to_string())),
            caller(viewer),
            user_query(other),
        )
        .await;
        assert_eq!(read.status(), StatusCode::FORBIDDEN);

        let list = list_settings(Path(org.to_string()), caller(viewer), user_query(other)).await;
        assert_eq!(list.status(), StatusCode::FORBIDDEN);

        let write = set_user_setting(
            Path((org.to_string(), other.to_string())),
            caller(viewer),
            Json(SystemSettingPayload {
                setting_key: "favorite_dashboards".to_string(),
                setting_value: serde_json::json!([]),
                setting_category: None,
                description: None,
            }),
        )
        .await;
        assert_eq!(write.status(), StatusCode::FORBIDDEN);

        let delete = delete_user_setting(
            Path((
                org.to_string(),
                other.to_string(),
                "favorite_dashboards".to_string(),
            )),
            caller(viewer),
        )
        .await;
        assert_eq!(delete.status(), StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn user_settings_of_the_caller_are_readable() {
        let org = "settings-own-org";
        let viewer = "viewer@settings-own.test";
        join(org, viewer, UserRole::Viewer);
        seed_user_setting(org, viewer, "favorite_dashboards").await;

        let read = get_setting(
            Path((org.to_string(), "favorite_dashboards".to_string())),
            caller(viewer),
            user_query(viewer),
        )
        .await;
        assert_eq!(read.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn user_settings_of_another_user_are_open_to_an_admin() {
        let org = "settings-admin-org";
        let (admin, member) = ("admin@settings-admin.test", "member@settings-admin.test");
        join(org, admin, UserRole::Admin);
        seed_user_setting(org, member, "favorite_dashboards").await;

        let read = get_setting(
            Path((org.to_string(), "favorite_dashboards".to_string())),
            caller(admin),
            user_query(member),
        )
        .await;
        assert_eq!(read.status(), StatusCode::OK);
    }
}
