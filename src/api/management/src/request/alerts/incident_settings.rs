// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

use std::collections::BTreeMap;

use axum::{
    Json,
    extract::{FromRequest, Path, Request},
    response::{IntoResponse, Response},
};
use common::meta::incidents_v2::incidents_v2_enabled;
use config::meta::{
    alerts::incident_chat::{ChatHealth, ChatSettings},
    system_settings::{
        CHAT_SETTING_KEYS, INCIDENT_SETTING_KEYS, STATUS_PAGE_SETTING_KEYS, StatusPageSettings,
        SystemSetting, autoresolve_incident_setting_default, is_chat_setting_key, keys,
    },
};
use infra::{db::get_orm_client_rw, table::system_settings};
use openobserve_api_common::extractors::{Headers, ValidatedJson};
use openobserve_core::auth::UserEmail;
use sea_orm::{ConnectionTrait, TransactionTrait};
use serde_json::{Value, json};

use super::incident_status_update::off_response;
use crate::{
    common::meta::http::HttpResponse as MetaHttpResponse,
    request::organization::system_settings::invalid_value_response,
};

const AUTORESOLVE_KEYS: [&str; 3] = [
    keys::AUTO_RESOLVE_AUTORESOLVE_FIXES,
    keys::AUTORESOLVE_REPLAN_ON_RELAPSE,
    keys::AUTORESOLVE_APPROVE_IN_INCIDENT_CHANNEL,
];

type Values = BTreeMap<String, Value>;

#[utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/incidents/settings",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "GetIncidentSettings",
    security(("Authorization" = [])),
    params(("org_id" = String, Path)),
    responses(
        (status = 200, description = "Organization incident settings", body = BTreeMap<String, Value>),
        (status = 403, description = "Organization admin required"),
        (status = 409, description = "Incidents v2 is off"),
    ),
    extensions(("x-o2-mcp" = json!({"enabled": false})))
)]
pub async fn get(Path(org): Path<String>, Headers(user): Headers<UserEmail>) -> Response {
    if let Err(response) = authorize(&org, &user.user_id).await {
        return response;
    }
    match read_with_slack_health(&org).await {
        Ok(values) => Json(values).into_response(),
        Err(error) => store_error(&org, error),
    }
}

#[utoipa::path(
    put,
    path = "/v2/{org_id}/alerts/incidents/settings",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "PutIncidentSettings",
    security(("Authorization" = [])),
    params(("org_id" = String, Path)),
    request_body = BTreeMap<String, Value>,
    responses(
        (status = 200, description = "Updated organization incident settings", body = BTreeMap<String, Value>),
        (status = 400, description = "Unknown key or invalid value"),
        (status = 403, description = "Organization admin required"),
        (status = 409, description = "Incidents v2 is off"),
    ),
    extensions(("x-o2-mcp" = json!({"enabled": false})))
)]
pub async fn put(
    Path(org): Path<String>,
    Headers(user): Headers<UserEmail>,
    request: Request,
) -> Response {
    if let Err(response) = authorize(&org, &user.user_id).await {
        return response;
    }
    let ValidatedJson(values) = match ValidatedJson::<Values>::from_request(request, &()).await {
        Ok(values) => values,
        Err(error) => return error.into_response(),
    };
    let allowed = route_keys();
    let mut settings = Vec::with_capacity(values.len());
    for (key, value) in values {
        if key == "slack" {
            continue;
        }
        if !allowed.contains(&key.as_str()) {
            return MetaHttpResponse::bad_request(format!("Unknown incident setting: {key}"));
        }
        if let Some(response) = invalid_value_response(&key, &value) {
            return response;
        }
        let mut setting = SystemSetting::new_org(&org, &key, value);
        if let Err(error) = setting.validate() {
            return MetaHttpResponse::bad_request(format!("{key}: {error}"));
        }
        if matches!(
            key.as_str(),
            keys::STATUS_PAGE_IMPACT_BY_SEVERITY | keys::STATUS_PAGE_COMPONENTS
        ) && !setting.setting_value.is_string()
        {
            setting.setting_value = Value::String(setting.setting_value.to_string());
        }
        setting.created_by = Some(user.user_id.clone());
        setting.updated_by = Some(user.user_id.clone());
        settings.push(setting);
    }
    match write(&org, &settings).await {
        Ok(values) => Json(values).into_response(),
        Err(error) => store_error(&org, error),
    }
}

pub(super) async fn authorize(org: &str, caller: &str) -> Result<(), Response> {
    if !incidents_v2_enabled() {
        return Err(off_response());
    }
    if !openobserve_core::users::is_org_admin(org, caller).await {
        return Err(MetaHttpResponse::forbidden(
            "An organization admin must manage incident settings",
        ));
    }
    Ok(())
}

fn route_keys() -> Vec<&'static str> {
    INCIDENT_SETTING_KEYS
        .into_iter()
        .chain(STATUS_PAGE_SETTING_KEYS)
        .chain(CHAT_SETTING_KEYS)
        .chain(AUTORESOLVE_KEYS)
        .collect()
}

async fn read_with_slack_health(org: &str) -> anyhow::Result<Values> {
    let mut values = read(get_orm_client_rw().await, org).await?;
    let slack: ChatHealth = {
        #[cfg(feature = "enterprise")]
        {
            o2_enterprise::enterprise::slack::incidents::health(org).await?
        }
        #[cfg(not(feature = "enterprise"))]
        {
            ChatHealth::default()
        }
    };
    values.insert("slack".to_owned(), json!(slack));
    Ok(values)
}

async fn read(conn: &impl ConnectionTrait, org: &str) -> Result<Values, sea_orm::DbErr> {
    let keys = route_keys();
    let mut values = system_settings::incident_values_with(conn, org, &keys).await?;
    for key in keys {
        values
            .entry(key.to_owned())
            .or_insert_with(|| default_value(key));
    }
    Ok(values)
}

fn default_value(key: &str) -> Value {
    match key {
        keys::APPROVERS | keys::RECIPIENTS => json!([]),
        keys::REVIEW_POLICY => json!(config::meta::alerts::reviews::ReviewPolicy::default()),
        keys::UPDATE_INTERVAL_MIN => {
            #[cfg(feature = "enterprise")]
            return json!(openobserve_core::alerts::incidents::status_update::DEFAULT_INTERVAL_MIN);
            #[cfg(not(feature = "enterprise"))]
            return json!(30);
        }
        keys::RECOVERY_DEFAULTS => recovery_defaults(),
        _ if is_chat_setting_key(key) => ChatSettings::default_value(key),
        _ => autoresolve_incident_setting_default(key)
            .map_or_else(|| StatusPageSettings::default_value(key), Value::Bool),
    }
}

#[cfg(feature = "enterprise")]
fn recovery_defaults() -> Value {
    json!(config::meta::system_settings::IncidentRecoveryDefaults {
        pass_window_multiplier: 2,
        soak_min_secs: common::meta::incidents_v2::recovery_settings().soak_floor_secs,
        per_scope: true,
    })
}

#[cfg(not(feature = "enterprise"))]
fn recovery_defaults() -> Value {
    Value::Null
}

async fn write(org: &str, settings: &[SystemSetting]) -> anyhow::Result<Values> {
    #[cfg(feature = "enterprise")]
    system_settings::install_recovery_defaults_validator(|defaults| {
        o2_enterprise::enterprise::common::config::get_config()
            .incidents
            .accepts_recovery_defaults(defaults.pass_window_multiplier, defaults.soak_min_secs)
    });
    let txn = get_orm_client_rw().await.begin().await?;
    let mut stored = Vec::with_capacity(settings.len());
    for setting in settings {
        stored.push(system_settings::set_with(&txn, setting).await?);
    }
    let values = read(&txn, org).await?;
    txn.commit().await?;
    db::system_settings::announce_committed(&stored).await;
    Ok(values)
}

fn store_error(org: &str, error: anyhow::Error) -> Response {
    log::error!("[incidents] Settings request failed for {org}: {error:#}");
    MetaHttpResponse::internal_error("Could not load or save incident settings")
}
