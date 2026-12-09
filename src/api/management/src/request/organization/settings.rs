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

use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};

use axum::{
    Json,
    extract::Path,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use config::meta::stream::DataRetentionDefaults;
#[cfg(feature = "cloud")]
use config::utils::str::is_valid_domain;
use db::organization::{get_org_setting, set_org_setting};
use infra::errors::{DbError, Error};
#[cfg(feature = "enterprise")]
use {
    axum::extract::{Multipart, Query},
    o2_enterprise::enterprise::common::settings,
    openobserve_api_common::extractors::Headers,
    openobserve_core::auth::UserEmail,
};
#[cfg(feature = "cloud")]
use {
    o2_enterprise::enterprise::cloud::{
        billing_group::list_billing_group_members_of, billings::MeteringProvider, customer_billings,
    },
    std::collections::HashSet,
};

use crate::common::meta::{
    http::HttpResponse as MetaHttpResponse,
    organization::{OrganizationSetting, OrganizationSettingPayload, OrganizationSettingResponse},
};

#[cfg(any(feature = "cloud", test))]
const DOMAIN_IN_TRANSFER: &str = "This domain is still verified by another organization; try again after the transfer completes.";
#[cfg(any(feature = "cloud", test))]
const DOMAIN_METHOD_ADMINS_ONLY: &str =
    "Only an organization admin can change a domain's sign-in method.";
#[cfg(any(feature = "cloud", test))]
const DOMAIN_METHOD_UNAVAILABLE: &str =
    "This sign-in method isn't available to this organization. Choose another one.";

// Only documents the multipart body: the handler concatenates every part it receives.
#[derive(utoipa::ToSchema)]
#[allow(dead_code)]
struct LogoUploadForm {
    /// Image file.
    #[schema(value_type = String, format = Binary)]
    file: Vec<u8>,
}

/// Organization specific settings

#[utoipa::path(
    post,
    path = "/{org_id}/settings",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "OrganizationSettingCreate",
    summary = "Update organization settings",
    description = "Creates or updates organization-specific settings such as scrape interval, trace field names, ingestion \
                   toggles, and streaming configurations. Allows administrators to customize organizational behavior and \
                   operational parameters to match specific requirements and use cases.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    request_body(content = inline(OrganizationSettingPayload), description = "Organization settings", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Object),
        (status = 400, description = "Failure", content_type = "application/json", body = ()),
        (status = 403, description = "The retention defaults shorten a Security source stream and the user lacks the Security delete permission", content_type = "application/json", body = ()),
        (status = 409, description = "The retention defaults changed during the update", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Settings", "operation": "create"})),
        ("x-o2-mcp" = json!({"description": "Create/update org settings", "category": "users"}))
    )
)]
pub async fn create(
    Path(org_id): Path<String>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    Json(settings): Json<OrganizationSettingPayload>,
) -> Response {
    if let Err(msg) = validate_settings_payload(&settings) {
        return MetaHttpResponse::bad_request(msg);
    }
    #[cfg(feature = "cloud")]
    let settings = match check_domain_org_mappings(&org_id, settings).await {
        Ok(settings) => settings,
        Err(refusal) => return MetaHttpResponse::bad_request(refusal),
    };
    #[cfg(feature = "cloud")]
    if let Err(response) = check_budget_config(&org_id, &settings).await {
        return response;
    }

    #[cfg(feature = "cloud")]
    let settings = match check_domain_management_config(settings).await {
        Ok(settings) => settings,
        Err(msg) => return MetaHttpResponse::bad_request(msg),
    };

    // a shorter org default deletes the data of every Security source that inherits it
    #[cfg(feature = "enterprise")]
    let judged = match &settings.data_retention {
        Some(update) => match crate::request::security::streams::guard_org_retention_update(
            &org_id,
            &user_email.user_id,
            update,
        )
        .await
        {
            Ok(judged) => judged,
            Err(refusal) => return refusal,
        },
        None => None,
    };
    #[cfg(not(feature = "enterprise"))]
    let judged = None;
    #[cfg(feature = "cloud")]
    let (sso_domains, sso_admin) = match &settings.sso_domain_connectors {
        Some(connectors) => {
            match sso_domains_touched(&org_id, &user_email.user_id, connectors).await {
                Ok(touched) => touched,
                Err(refusal) => return refusal,
            }
        }
        None => (Vec::new(), true),
    };
    let moved = Arc::new(AtomicBool::new(false));
    let flag = moved.clone();
    #[cfg(feature = "cloud")]
    let (denied, denied_flag) = {
        let denied = Arc::new(AtomicBool::new(false));
        (denied.clone(), denied)
    };
    let write = db::organization::update_org_setting(&org_id, move |data| {
        #[cfg(feature = "cloud")]
        if non_admin_change_under_lock(
            &data.sso_domain_connectors,
            settings.sso_domain_connectors.as_deref(),
            sso_admin,
        ) {
            denied_flag.store(true, Ordering::Relaxed);
            return false;
        }
        apply_judged_payload(data, settings, judged).unwrap_or_else(|| {
            flag.store(true, Ordering::Relaxed);
            false
        })
    });
    #[cfg(feature = "cloud")]
    let written = {
        let keys: Vec<_> = sso_domains
            .iter()
            .map(|domain| db::sso_lock::LockKey::Domain(domain))
            .collect();
        let fenced = async {
            db::sso_lock::fence().await?;
            write.await
        };
        match db::sso_lock::serialized(&keys, fenced).await {
            Err(e) if e.is::<db::sso_lock::WritersBusy>() => {
                return MetaHttpResponse::service_unavailable(
                    "Another change to this domain's sign-in method is running. Try again in a moment.",
                );
            }
            written => written,
        }
    };
    #[cfg(not(feature = "cloud"))]
    let written = write.await;
    #[cfg(feature = "cloud")]
    if denied.load(Ordering::Relaxed) {
        return MetaHttpResponse::forbidden(DOMAIN_METHOD_ADMINS_ONLY);
    }
    if moved.load(Ordering::Relaxed) {
        return MetaHttpResponse::conflict(
            "The organization retention defaults changed, try again",
        );
    }
    match written {
        Ok(true) => (
            StatusCode::OK,
            Json(serde_json::json!({"successful": "true"})),
        )
            .into_response(),
        Ok(false) => MetaHttpResponse::bad_request("No valid field found"),
        Err(e) => MetaHttpResponse::bad_request(e.to_string().as_str()),
    }
}

/// Retrieve organization specific settings

#[utoipa::path(
    get,
    path = "/{org_id}/settings",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "OrganizationSettingGet",
    summary = "Get organization settings",
    description = "Retrieves the current configuration settings for an organization, including scrape intervals, field \
                   mappings, ingestion preferences, and streaming options. Returns default settings if none have been \
                   configured previously for the organization.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = OrganizationSettingResponse),
        (status = 400, description = "Failure", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Settings", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true, "description": "Get organization settings", "category": "users"}))
    )
)]
pub async fn get(Path(org_id): Path<String>) -> Response {
    match get_org_setting(&org_id).await {
        Ok(data) => settings_response(&org_id, without_ai(data)).await,
        Err(err) => {
            if let Error::DbError(DbError::KeyNotExists(_e)) = &err {
                let setting = OrganizationSetting::default();
                if let Ok(()) = set_org_setting(&org_id, &setting).await {
                    return settings_response(&org_id, setting).await;
                }
            };
            MetaHttpResponse::bad_request(&err)
        }
    }
}

#[cfg(feature = "enterprise")]
#[utoipa::path(
    post,
    path = "/{org_id}/settings/logo",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "UploadOrgLogo",
    summary = "Upload the organization logo",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("theme" = Option<String>, Query, description = "Logo theme"),
    ),
    request_body(content = inline(LogoUploadForm), description = "Image file", content_type = "multipart/form-data"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Settings", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn upload_logo(
    Query(query): Query<std::collections::HashMap<String, String>>,
    mut payload: Multipart,
) -> Response {
    let theme = query.get("theme").map(|s| s.to_string());

    let mut data: Vec<u8> = Vec::<u8>::new();
    while let Ok(Some(field)) = payload.next_field().await {
        if let Ok(bytes) = field.bytes().await {
            data.extend(bytes);
        }
    }

    if data.is_empty() {
        return MetaHttpResponse::bad_request("Image data not present");
    }

    match settings::upload_logo(data, theme).await {
        Ok(_) => (
            StatusCode::OK,
            Json(serde_json::json!({"successful": "true"})),
        )
            .into_response(),
        Err(e) => MetaHttpResponse::bad_request(e),
    }
}

#[cfg(not(feature = "enterprise"))]
#[utoipa::path(
    post,
    path = "/{org_id}/settings/logo",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "UploadOrgLogo",
    summary = "Upload the organization logo",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    responses(
        (status = 403, description = "Not supported outside enterprise", content_type = "application/json", body = String),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Settings", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn upload_logo() -> Response {
    (StatusCode::FORBIDDEN, Json("Not Supported")).into_response()
}

#[cfg(feature = "enterprise")]
#[utoipa::path(
    delete,
    path = "/{org_id}/settings/logo",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "DeleteOrgLogo",
    summary = "Delete the organization logo",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("theme" = Option<String>, Query, description = "Logo theme"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Settings", "operation": "delete"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn delete_logo(
    Query(query): Query<std::collections::HashMap<String, String>>,
) -> Response {
    let theme = query.get("theme").map(|s| s.to_string());

    match settings::delete_logo(theme).await {
        Ok(_) => (
            StatusCode::OK,
            Json(serde_json::json!({"successful": "true"})),
        )
            .into_response(),
        Err(e) => MetaHttpResponse::internal_error(e),
    }
}

#[cfg(not(feature = "enterprise"))]
#[utoipa::path(
    delete,
    path = "/{org_id}/settings/logo",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "DeleteOrgLogo",
    summary = "Delete the organization logo",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    responses(
        (status = 403, description = "Not supported outside enterprise", content_type = "application/json", body = String),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Settings", "operation": "delete"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn delete_logo() -> Response {
    (StatusCode::FORBIDDEN, Json("Not Supported")).into_response()
}

#[cfg(feature = "enterprise")]
#[utoipa::path(
    post,
    path = "/{org_id}/settings/logo/text",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "SetOrgLogoText",
    summary = "Set the organization logo text",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    request_body(content = String, description = "Logo text", content_type = "text/plain"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Settings", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn set_logo_text(body: axum::body::Bytes) -> Response {
    match settings::set_logo_text(body).await {
        Ok(_) => (
            StatusCode::OK,
            Json(serde_json::json!({"successful": "true"})),
        )
            .into_response(),
        Err(e) => MetaHttpResponse::bad_request(e),
    }
}

#[cfg(not(feature = "enterprise"))]
#[utoipa::path(
    post,
    path = "/{org_id}/settings/logo/text",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "SetOrgLogoText",
    summary = "Set the organization logo text",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    responses(
        (status = 403, description = "Not supported outside enterprise", content_type = "application/json", body = String),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Settings", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn set_logo_text() -> Response {
    (StatusCode::FORBIDDEN, Json("Not Supported")).into_response()
}

#[cfg(feature = "enterprise")]
#[utoipa::path(
    delete,
    path = "/{org_id}/settings/logo/text",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "DeleteOrgLogoText",
    summary = "Delete the organization logo text",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Settings", "operation": "delete"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn delete_logo_text() -> Response {
    match settings::delete_logo_text().await {
        Ok(_) => (
            StatusCode::OK,
            Json(serde_json::json!({"successful": "true"})),
        )
            .into_response(),
        Err(e) => MetaHttpResponse::internal_error(e),
    }
}

#[cfg(not(feature = "enterprise"))]
#[utoipa::path(
    delete,
    path = "/{org_id}/settings/logo/text",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "DeleteOrgLogoText",
    summary = "Delete the organization logo text",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    responses(
        (status = 403, description = "Not supported outside enterprise", content_type = "application/json", body = String),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Settings", "operation": "delete"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn delete_logo_text() -> Response {
    (StatusCode::FORBIDDEN, Json("Not Supported")).into_response()
}

#[cfg_attr(not(feature = "enterprise"), allow(unused_mut))]
#[cfg_attr(not(feature = "cloud"), allow(clippy::unused_async, unused_variables))]
async fn settings_response(org_id: &str, mut data: OrganizationSetting) -> Response {
    // Security tuning has its own Security-gated routes; an org settings reader must not see it.
    #[cfg(feature = "enterprise")]
    {
        data.security_tuning = Default::default();
    }
    let resolved_data_retention = db::organization::resolved_retention_defaults(
        &db::organization::org_setting_retention_defaults(&data),
    );
    (
        StatusCode::OK,
        Json(OrganizationSettingResponse {
            data,
            resolved_data_retention,
            #[cfg(feature = "cloud")]
            joining_domains: openobserve_core::organization::joining_domains(org_id).await,
        }),
    )
        .into_response()
}

fn validate_settings_payload(settings: &OrganizationSettingPayload) -> Result<(), &'static str> {
    if settings.scrape_interval == Some(0) {
        return Err("scrape_interval should be a positive value");
    }
    if let Some(max_series_per_query) = settings.max_series_per_query
        && !(1_000..=1_000_000).contains(&max_series_per_query)
    {
        return Err("max_series_per_query must be between 1,000 and 1,000,000");
    }
    #[cfg(feature = "enterprise")]
    if let Some(data_retention) = &settings.data_retention
        && data_retention.validate().is_err()
    {
        return Err("data_retention values must be 0 or at least 3 days");
    }
    for link in settings.cross_links.iter().flatten() {
        if link.name.is_empty() {
            return Err("Cross-link name is required");
        }
        if link.name.len() > 256 {
            return Err("Cross-link name must be 256 characters or less");
        }
        if link.url.is_empty() {
            return Err("Cross-link URL is required");
        }
    }
    if let Some(content) = settings.oncall_lock_screen.as_deref()
        && !config::meta::oncall::LOCK_SCREEN_CONTENTS.contains(&content)
    {
        return Err("oncall_lock_screen must be full, title or none");
    }
    Ok(())
}

// ignore this for all non _meta orgs
#[cfg(feature = "cloud")]
async fn check_domain_org_mappings(
    org_id: &str,
    mut settings: OrganizationSettingPayload,
) -> Result<OrganizationSettingPayload, String> {
    use hashbrown::HashSet;
    let Some(mut mappings) = settings.domain_org_mappings.take() else {
        return Ok(settings);
    };
    let child_orgs =
        o2_enterprise::enterprise::cloud::billing_group::list_billing_group_members_of(&org_id)
            .await
            .unwrap_or_default();

    let mut allowed_orgs: HashSet<_> = child_orgs.into_iter().map(|v| v.member_org_id).collect();
    allowed_orgs.insert(org_id.to_string());

    let mut seen_domains = HashSet::new();
    for mapping in &mut mappings {
        use openobserve_core::org_domain_ownership;

        let domain = mapping.domain.trim().to_lowercase();

        if !is_valid_domain(&domain) {
            return Err(format!("domain {domain} is not a valid domain",));
        }

        if seen_domains.contains(&(domain.clone(), mapping.org_id.clone())) {
            return Err(format!(
                "domain {domain} is linked to {} multiple times",
                mapping.org_id
            ));
        }
        seen_domains.insert((domain.clone(), mapping.org_id.clone()));

        if !allowed_orgs.contains(&mapping.org_id) {
            return Err(format!(
                "Not allowed to setup a mapping for org {}",
                mapping.org_id
            ));
        }

        if openobserve_core::organization::get_org(&mapping.org_id)
            .await
            .is_none()
        {
            return Err(format!("No org with org id {} found", mapping.org_id));
        }

        // A deleted org keeps its row as a tombstone, so the row alone does not make it a target.
        match db::org_status::read_active(&mapping.org_id).await {
            Ok(true) => {}
            Ok(false) => return Err(inactive_mapping_target(&mapping.org_id).await),
            Err(e) => {
                return Err(format!(
                    "cannot read the status of org {}: {e}",
                    mapping.org_id
                ));
            }
        }

        if domain.is_empty() || domain.contains(' ') {
            return Err(format!(
                "domain cannot have space or be empty, bad domain '{}'",
                mapping.domain
            ));
        }

        if !matches!(
            mapping.base_role.as_str(),
            "admin" | "editor" | "viewer" | "allowed_user"
        ) {
            return Err(format!(
                "base role {} for org {} is not a valid base role - only admin, editor, viewer, allowed_user are supported",
                mapping.base_role, mapping.org_id
            ));
        }
        if let Some(claim) = mapping.role_claim_name.as_mut() {
            if claim.trim().is_empty() {
                return Err("role claim name must not be empty".into());
            }
            *claim = claim.trim().to_string();
        }

        match org_domain_ownership::get_domain_org_record(&org_id, &domain).await {
            Ok(None) => {
                return Err("This domain is not linked yet".to_string());
            }
            Err(e) => {
                return Err(format!("error getting domain mappings : {e}"));
            }
            Ok(Some(v)) => {
                use infra::table::org_domain_ownership::OwnershipState;

                if v.verification_state != OwnershipState::Verified as i32 {
                    return Err("This domain is not verified yet".to_string());
                }
            }
        }

        mapping.domain = domain;
    }
    settings.domain_org_mappings = Some(mappings);
    Ok(settings)
}

#[cfg(feature = "cloud")]
async fn check_domain_management_config(
    mut settings: OrganizationSettingPayload,
) -> Result<OrganizationSettingPayload, String> {
    if let Some(mut config) = settings.domain_management_config {
        config.blocked_emails = config
            .blocked_emails
            .into_iter()
            .map(|v| v.trim().to_lowercase())
            .collect();

        settings.domain_management_config = Some(config);
    }
    Ok(settings)
}
/// The refusal for a mapping whose target org is not active: missing, blocked, or unreadable.
#[cfg(feature = "cloud")]
async fn inactive_mapping_target(org_id: &str) -> String {
    match infra::table::organizations::find(org_id).await {
        Ok(None) => format!("No org with org id {org_id} found"),
        Ok(Some(_)) => format!("org {org_id} is not active"),
        Err(e) => format!("cannot read org {org_id}: {e}"),
    }
}

// Budgets are for Stripe-billed orgs only, and only for this org, its group members and the
// group total; checked before the settings lock, since it reads billing and group tables.
#[cfg(feature = "cloud")]
async fn check_budget_config(
    org_id: &str,
    settings: &OrganizationSettingPayload,
) -> Result<(), Response> {
    let Some(configs) = settings.budget_config.as_ref() else {
        return Ok(());
    };
    let billings = match customer_billings::get_by_org_id(org_id).await {
        Ok(v) => v,
        Err(e) => {
            log::error!("error getting customer billings for org_id {org_id} : {e}");
            return Err(MetaHttpResponse::internal_error(e));
        }
    };
    if !billings
        .first()
        .is_some_and(|v| v.provider == MeteringProvider::Stripe)
    {
        return Err(MetaHttpResponse::bad_request(
            "this org is not configured with stripe billing, so budget cannot be set".to_string(),
        ));
    }
    let child_orgs = match list_billing_group_members_of(org_id).await {
        Ok(v) => v,
        Err(e) => {
            log::error!("error in getting child orgs of {org_id} for budget config update : {e}");
            return Err(MetaHttpResponse::internal_error(e));
        }
    };
    let mut allowed_orgs: HashSet<_> = child_orgs.into_iter().map(|v| v.member_org_id).collect();
    allowed_orgs.insert(org_id.to_string());
    allowed_orgs.insert("total".to_string()); // special indicator for total of super org
    if let Some(config) = configs.iter().find(|c| !allowed_orgs.contains(&c.org_id)) {
        return Err(MetaHttpResponse::bad_request(format!(
            "cannot set budget notification configuration for org {}",
            config.org_id
        )));
    }
    for config in configs {
        if config.total_budget_amount <= 0.0 {
            return Err(MetaHttpResponse::bad_request(format!(
                "cannot set budget amount less than 0 for org {}",
                config.org_id
            )));
        }
        if config.warn_at_amount <= 0.0 || config.warn_at_amount > config.total_budget_amount {
            return Err(MetaHttpResponse::bad_request(format!(
                "invalid warning amount for org {}",
                config.org_id
            )));
        }
    }
    Ok(())
}

// Runs under the settings lock on a fresh read, so it must not await or fail.
/// `None`, with nothing applied, when the stored retention defaults are no longer the ones the
/// Security guard judged.
fn apply_judged_payload(
    data: &mut OrganizationSetting,
    settings: OrganizationSettingPayload,
    judged: Option<DataRetentionDefaults>,
) -> Option<bool> {
    if judged.is_some_and(|judged| judged != db::organization::org_setting_retention_defaults(data))
    {
        return None;
    }
    Some(apply_settings_payload(data, settings))
}

fn apply_settings_payload(
    data: &mut OrganizationSetting,
    settings: OrganizationSettingPayload,
) -> bool {
    let mut field_found = false;
    if let Some(scrape_interval) = settings.scrape_interval {
        field_found = true;
        data.scrape_interval = scrape_interval;
    }
    if let Some(trace_id_field_name) = settings.trace_id_field_name {
        field_found = true;
        data.trace_id_field_name = trace_id_field_name;
    }
    if let Some(span_id_field_name) = settings.span_id_field_name {
        field_found = true;
        data.span_id_field_name = span_id_field_name;
    }
    if let Some(toggle_ingestion_logs) = settings.toggle_ingestion_logs {
        field_found = true;
        data.toggle_ingestion_logs = toggle_ingestion_logs;
    }
    if let Some(enable_streaming_search) = settings.enable_streaming_search {
        field_found = true;
        data.enable_streaming_search = enable_streaming_search;
    }
    if let Some(light_mode_theme_color) = settings.light_mode_theme_color {
        field_found = true;
        data.light_mode_theme_color = Some(light_mode_theme_color);
    }
    if let Some(dark_mode_theme_color) = settings.dark_mode_theme_color {
        field_found = true;
        data.dark_mode_theme_color = Some(dark_mode_theme_color);
    }
    if let Some(max_series_per_query) = settings.max_series_per_query {
        field_found = true;
        data.max_series_per_query = Some(max_series_per_query);
    }
    #[cfg(feature = "enterprise")]
    if let Some(claim_parser_function) = settings.claim_parser_function {
        field_found = true;
        data.claim_parser_function = claim_parser_function;
    }
    #[cfg(feature = "enterprise")]
    if let Some(data_retention) = settings.data_retention {
        field_found = true;
        data.data_retention = data_retention;
    }
    if let Some(usage_stream_enabled) = settings.usage_stream_enabled {
        field_found = true;
        data.usage_stream_enabled = usage_stream_enabled;
    }
    if merge_red_insights_enabled(data, settings.red_insights_enabled) {
        field_found = true;
    }
    if let Some(ai_rca_thread_tool_output) = settings.ai_rca_thread_tool_output {
        field_found = true;
        data.ai_rca_thread_tool_output = ai_rca_thread_tool_output;
    }
    if let Some(cross_links) = settings.cross_links {
        field_found = true;
        data.cross_links = cross_links;
    }
    #[cfg(feature = "cloud")]
    if let Some(mappings) = settings.domain_org_mappings {
        field_found = true;
        data.domain_org_mappings = mappings;
    }
    #[cfg(feature = "cloud")]
    if let Some(connectors) = settings.sso_domain_connectors {
        field_found = true;
        data.sso_domain_connectors = connectors;
    }
    #[cfg(feature = "cloud")]
    if let Some(configs) = settings.budget_config {
        field_found = true;
        data.budget_config = configs;
    }
    #[cfg(feature = "cloud")]
    if let Some(enforce) = settings.enforce_allowed_orgs_only {
        field_found = true;
        data.enforce_allowed_orgs_only = enforce;
    }
    #[cfg(feature = "cloud")]
    if let Some(config) = settings.domain_management_config {
        field_found = true;
        data.domain_management_config = config;
    }
    if let Some(content) = settings.oncall_lock_screen {
        field_found = true;
        data.oncall_lock_screen = content;
    }
    if let Some(require_unlock) = settings.oncall_require_unlock {
        field_found = true;
        data.oncall_require_unlock = require_unlock;
    }
    // this will always be taken from orgs table, never from settings
    data.free_trial_expiry = None;
    field_found
}

/// `ai` is read only through `/ai/settings`, which hides all but `enabled` from non-admins.
fn without_ai(mut data: OrganizationSetting) -> OrganizationSetting {
    data.ai = None;
    data
}

/// The domains a write of the bound connectors may change and whether the caller is an org admin;
/// a newly bound domain the org has not verified is refused before any domain lock is taken.
#[cfg(feature = "cloud")]
async fn sso_domains_touched(
    org_id: &str,
    user: &str,
    connectors: &[common::meta::organization::SsoDomainConnector],
) -> Result<(Vec<String>, bool), Response> {
    use openobserve_core::sign_in_methods::{
        Caller, available_methods, caller_role, known_connectors,
    };

    let current = get_org_setting(org_id)
        .await
        .map(|settings| settings.sso_domain_connectors)
        .unwrap_or_default();
    let admin = matches!(
        caller_role(org_id, user).await,
        Caller::Admin | Caller::Root
    );
    let offered: Vec<String> = available_methods(org_id, &known_connectors())
        .into_iter()
        .map(|method| method.id)
        .collect();
    if let Some(refusal) = domain_method_refused(&current, connectors, admin, &offered) {
        return Err(refusal);
    }
    for bound in connectors {
        if current
            .iter()
            .any(|c| c.domain.eq_ignore_ascii_case(&bound.domain))
        {
            continue;
        }
        let domain = bound.domain.trim_end_matches('.').to_ascii_lowercase();
        let verified = openobserve_core::org_domain_ownership::get_verified_org_for_domain(&domain)
            .await
            .map_err(MetaHttpResponse::internal_error)?;
        if verified.as_deref() == Some(org_id) {
            continue;
        }
        let own = infra::table::org_domain_ownership::get_domain_org_record(org_id, &domain)
            .await
            .map_err(MetaHttpResponse::internal_error)?;
        let verified_here = own.is_some_and(|row| {
            row.verification_state
                == infra::table::org_domain_ownership::OwnershipState::Verified as i32
        });
        return Err(domain_binding_refused(&domain, verified_here));
    }
    let domains = current
        .iter()
        .chain(connectors)
        .map(|bound| bound.domain.clone())
        .collect();
    Ok((domains, admin))
}

/// An org that verified the domain while another still owns it is mid-transfer, so it is told to
/// wait rather than that the domain is not its own.
#[cfg(any(feature = "cloud", test))]
fn domain_binding_refused(domain: &str, verified_here: bool) -> Response {
    if verified_here {
        return MetaHttpResponse::conflict(DOMAIN_IN_TRANSFER);
    }
    MetaHttpResponse::bad_request(format!(
        "{domain} is not a verified domain of this organization"
    ))
}

/// A change to any domain's sign-in method, clearing included, needs an org admin and a method the
/// org may offer; re-sending the stored list changes nothing.
#[cfg(any(feature = "cloud", test))]
fn domain_method_refused(
    current: &[common::meta::organization::SsoDomainConnector],
    next: &[common::meta::organization::SsoDomainConnector],
    admin: bool,
    offered: &[String],
) -> Option<Response> {
    let held = |list: &[common::meta::organization::SsoDomainConnector],
                bound: &common::meta::organization::SsoDomainConnector| {
        list.iter().any(|c| {
            c.domain.eq_ignore_ascii_case(&bound.domain) && c.connector_id == bound.connector_id
        })
    };
    let added: Vec<_> = next.iter().filter(|bound| !held(current, bound)).collect();
    if added.is_empty() && current.iter().all(|bound| held(next, bound)) {
        return None;
    }
    if !admin {
        return Some(MetaHttpResponse::forbidden(DOMAIN_METHOD_ADMINS_ONLY));
    }
    added
        .iter()
        .any(|bound| !offered.contains(&bound.connector_id))
        .then(|| MetaHttpResponse::bad_request(DOMAIN_METHOD_UNAVAILABLE))
}

/// Decided on the list the write's lock read: a non-admin's list must still match it, so an old
/// list never undoes an admin's change made after the check before the lock.
#[cfg(any(feature = "cloud", test))]
fn non_admin_change_under_lock(
    stored: &[common::meta::organization::SsoDomainConnector],
    next: Option<&[common::meta::organization::SsoDomainConnector]>,
    admin: bool,
) -> bool {
    !admin && next.is_some_and(|next| domain_method_refused(stored, next, false, &[]).is_some())
}

fn merge_red_insights_enabled(data: &mut OrganizationSetting, value: Option<bool>) -> bool {
    let Some(enabled) = value else {
        return false;
    };
    data.red_insights_enabled = enabled;
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_a_payload_is_applied_only_to_the_retention_defaults_that_were_judged() {
        let payload = || -> OrganizationSettingPayload {
            serde_json::from_value(serde_json::json!({"data_retention": {"logs": 3}})).unwrap()
        };
        let stored = DataRetentionDefaults {
            logs: 30,
            ..Default::default()
        };
        let mut data = OrganizationSetting {
            data_retention: stored,
            ..Default::default()
        };
        let moved = DataRetentionDefaults {
            logs: 90,
            ..Default::default()
        };
        assert_eq!(
            apply_judged_payload(&mut data, payload(), Some(moved)),
            None
        );
        assert_eq!(data.data_retention, stored, "nothing is written");
        assert_eq!(
            apply_judged_payload(&mut data, payload(), Some(stored)),
            Some(true)
        );
        assert_eq!(data.data_retention.logs, 3);
        // a holder of the Security delete grant is bound to no stored value
        assert_eq!(apply_judged_payload(&mut data, payload(), None), Some(true));
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_data_retention_payload_is_validated_and_replaces_as_a_whole() {
        let payload = |json: serde_json::Value| -> OrganizationSettingPayload {
            serde_json::from_value(json).unwrap()
        };
        let metrics = |days: i64| payload(serde_json::json!({"data_retention": {"metrics": days}}));
        assert!(validate_settings_payload(&metrics(2)).is_err());
        assert!(validate_settings_payload(&metrics(0)).is_ok());
        assert!(validate_settings_payload(&metrics(3)).is_ok());

        let mut data = OrganizationSetting::default();
        let both = payload(serde_json::json!({"data_retention": {"default": 40, "logs": 21}}));
        assert!(apply_settings_payload(&mut data, both));
        assert_eq!(data.data_retention.default, 40);
        assert_eq!(data.data_retention.logs, 21);

        // a request carrying the field replaces the object: what it leaves out is removed
        assert!(apply_settings_payload(&mut data, metrics(180)));
        assert_eq!(data.data_retention.metrics, 180);
        assert_eq!(data.data_retention.default, 0);
        assert_eq!(data.data_retention.logs, 0);

        // a request without it leaves the stored values alone
        let other = payload(serde_json::json!({"scrape_interval": 30}));
        assert!(apply_settings_payload(&mut data, other));
        assert_eq!(data.data_retention.metrics, 180);
    }

    #[test]
    fn the_general_settings_read_never_carries_the_assistant_settings() {
        let data = OrganizationSetting {
            ai: Some(Default::default()),
            ..Default::default()
        };
        let body = serde_json::to_value(OrganizationSettingResponse {
            data: without_ai(data),
            resolved_data_retention: Default::default(),
            #[cfg(feature = "cloud")]
            joining_domains: Vec::new(),
        })
        .unwrap();
        assert!(body["data"].get("ai").is_none(), "{body}");
    }

    /// A6-R5: both lock-screen fields round-trip; an unknown content is refused; unset is default.
    #[test]
    fn test_oncall_lock_screen_settings_round_trip() {
        let payload = |json: serde_json::Value| -> OrganizationSettingPayload {
            serde_json::from_value(json).unwrap()
        };
        let unset: OrganizationSetting = serde_json::from_str("{}").unwrap();
        assert_eq!(
            (
                unset.oncall_lock_screen.as_str(),
                unset.oncall_require_unlock
            ),
            ("full", false)
        );
        let refused = payload(serde_json::json!({"oncall_lock_screen": "loud"}));
        assert!(validate_settings_payload(&refused).is_err());

        let mut data = OrganizationSetting::default();
        for content in ["full", "title", "none"] {
            let set = payload(
                serde_json::json!({"oncall_lock_screen": content, "oncall_require_unlock": true}),
            );
            assert!(validate_settings_payload(&set).is_ok(), "{content}");
            assert!(apply_settings_payload(&mut data, set));
            let stored: OrganizationSetting =
                serde_json::from_value(serde_json::to_value(&data).unwrap()).unwrap();
            assert_eq!(
                (
                    stored.oncall_lock_screen.as_str(),
                    stored.oncall_require_unlock
                ),
                (content, true)
            );
        }
        let other = payload(serde_json::json!({"scrape_interval": 30}));
        assert!(apply_settings_payload(&mut data, other));
        assert_eq!(
            data.oncall_lock_screen, "none",
            "a write without it leaves it"
        );
        assert!(data.oncall_require_unlock);
    }

    #[test]
    fn test_merge_red_insights_enabled_sets_and_leaves() {
        let mut data = OrganizationSetting::default();
        assert!(!merge_red_insights_enabled(&mut data, None));
        assert!(!data.red_insights_enabled);
        assert!(merge_red_insights_enabled(&mut data, Some(true)));
        assert!(data.red_insights_enabled);
        assert!(!merge_red_insights_enabled(&mut data, None));
        assert!(data.red_insights_enabled);
        assert!(merge_red_insights_enabled(&mut data, Some(false)));
        assert!(!data.red_insights_enabled);
    }

    #[test]
    fn test_max_series_per_query_validation_valid_values() {
        // Test minimum valid value
        let value = 1_000;
        assert!((1_000..=1_000_000).contains(&value));

        // Test maximum valid value
        let value = 1_000_000;
        assert!((1_000..=1_000_000).contains(&value));

        // Test mid-range value (default)
        let value = 40_000;
        assert!((1_000..=1_000_000).contains(&value));

        // Test another mid-range value
        let value = 500_000;
        assert!((1_000..=1_000_000).contains(&value));
    }

    #[test]
    fn test_max_series_per_query_validation_invalid_values() {
        // Test below minimum
        let value = 999;
        assert!(!(1_000..=1_000_000).contains(&value));

        // Test above maximum
        let value = 1_000_001;
        assert!(!(1_000..=1_000_000).contains(&value));

        // Test zero
        let value = 0;
        assert!(!(1_000..=1_000_000).contains(&value));

        // Test very large value
        let value = 10_000_000;
        assert!(!(1_000..=1_000_000).contains(&value));

        // Test value just below minimum
        let value = 500;
        assert!(!(1_000..=1_000_000).contains(&value));
    }

    #[test]
    fn only_an_org_admin_changes_a_domains_sign_in_method() {
        let bound = |domain: &str, id: &str| common::meta::organization::SsoDomainConnector {
            domain: domain.into(),
            connector_id: id.into(),
        };
        let offered = ["okta".to_string(), "google".to_string()];
        let current = [bound("acme.io", "okta")];
        let (forbidden, bad) = (Some(StatusCode::FORBIDDEN), Some(StatusCode::BAD_REQUEST));
        #[rustfmt::skip]
        let rows = [
            ("a non-admin sets a method", vec![bound("acme.io", "google")], false, forbidden),
            ("a non-admin clears it", vec![], false, forbidden),
            ("a non-admin re-sends the stored list", vec![bound("ACME.io", "okta")], false, None),
            ("an admin picks a method it can't offer", vec![bound("acme.io", "local")], true, bad),
            ("an admin sets a method", vec![bound("acme.io", "google")], true, None),
            ("an admin clears it", vec![], true, None),
        ];
        for (name, next, admin, want) in rows {
            let got = domain_method_refused(&current, &next, admin, &offered).map(|r| r.status());
            assert_eq!(got, want, "{name}");
        }

        // A non-admin's save that read the list before an admin changed it lands after the change.
        let (old, admins) = ([bound("acme.io", "okta")], [bound("acme.io", "google")]);
        assert!(domain_method_refused(&old, &old, false, &offered).is_none());
        let mut stored = admins.to_vec();
        if !non_admin_change_under_lock(&stored, Some(&old), false) {
            stored = old.to_vec();
        }
        assert_eq!(stored, admins, "the admin's method stays");
        assert!(
            !non_admin_change_under_lock(&stored, Some(&old), true),
            "an admin's save"
        );
    }

    #[tokio::test]
    async fn binding_a_domain_mid_transfer_says_to_wait_for_the_transfer() {
        for (verified_here, status, says) in [
            (true, StatusCode::CONFLICT, DOMAIN_IN_TRANSFER.to_string()),
            (
                false,
                StatusCode::BAD_REQUEST,
                "x.io is not a verified domain of this organization".to_string(),
            ),
        ] {
            let response = domain_binding_refused("x.io", verified_here);
            assert_eq!(response.status(), status, "{verified_here}");
            let body = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap();
            assert!(
                String::from_utf8_lossy(&body).contains(&says),
                "{verified_here}"
            );
        }
    }
}
