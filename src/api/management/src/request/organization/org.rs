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

use std::collections::{HashMap, HashSet};

use axum::{
    Json,
    extract::{Path, Query},
    response::{IntoResponse, Response},
};
use config::meta::cluster::NodeInfo;
use db::user::is_root_user;
#[cfg(feature = "enterprise")]
use o2_enterprise::enterprise::common::config::get_config as get_o2_config;
use openobserve_api_common::extractors::Headers;
use openobserve_core::{
    auth::{UserEmail, check_permissions},
    organization::{self, get_passcode, get_rum_token, update_passcode, update_rum_token},
    overview,
};
#[cfg(feature = "cloud")]
use {
    axum::body::Body,
    axum::http::StatusCode,
    common::meta::organization::OrganizationInvites,
    common::meta::organization::{
        AllOrgListDetails, AllOrganizationResponse, CreateExternalContractRequest,
        EnableOrgStorageRequest, ExtendExternalContractRequest, ExtendTrialPeriodRequest,
        OrganizationInviteUserRecord, SetQuotaUsageLimitRequest,
    },
    o2_enterprise::enterprise::cloud::{
        billings::{MeteringProvider, SubscriptionType},
        contracts::{
            admin::{contract_sync_status, list_invoices, resend_invoice, sync_and_reconcile_org},
            sync_active,
        },
        list_customer_billings,
    },
    svix_ksuid::KsuidLike,
};

use crate::common::meta::{
    http::HttpResponse as MetaHttpResponse,
    organization::{
        ClusterInfo, ClusterInfoResponse, NodeListResponse, OrgCreateRequest, OrgDetails,
        OrgRenameBody, OrgUser, Organization, OrganizationCreationResponse, OrganizationResponse,
        PasscodeResponse, RumIngestionResponse, THRESHOLD,
    },
};

#[cfg(not(feature = "cloud"))]
const NOT_SUPPORTED_HERE: &str = "Not supported on this deployment";

#[derive(serde::Serialize, utoipa::ToSchema)]
struct CleanupTaskView {
    #[serde(flatten)]
    task: infra::table::org_cleanup_tasks::CleanupTask,
    exhausted: bool,
}

/// What Accept may send: the proof the invitation email carried, when the browser holds one.
#[cfg(feature = "cloud")]
#[derive(Debug, Default, serde::Deserialize, utoipa::ToSchema)]
pub struct AcceptInviteBody {
    #[serde(default)]
    pub accept_proof: Option<String>,
}

/// GetOrganizations

#[utoipa::path(
    get,
    path = "/organizations",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "GetUserOrganizations",
    summary = "Get user's organizations",
    description = "Retrieves a list of all organizations that the authenticated user has access to, including organization details, permissions, and subscription information. Root users can see all organizations in the system.",
    security(
        ("Authorization"= [])
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = inline(OrganizationResponse)),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false})),
        ("x-o2-ratelimit" = json!({"module": "Organizations", "operation": "list"}))
    )
)]
pub async fn organizations(
    Headers(user_email): Headers<UserEmail>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let user_id = user_email.user_id.as_str();
    let mut id = 0;

    let mut orgs: Vec<OrgDetails> = vec![];
    let mut org_names = HashSet::new();
    let user_detail = OrgUser {
        first_name: "".to_string(),
        last_name: "".to_string(),
        email: user_id.to_string(),
    };

    let limit = query
        .get("page_size")
        .map(String::as_str)
        .unwrap_or("100")
        .parse::<i64>()
        .ok();
    let is_root_user = is_root_user(user_id);
    let all_orgs = if is_root_user {
        let Ok(records) = organization::list_all_orgs_with_created_at(limit).await else {
            return MetaHttpResponse::internal_error("Something went wrong");
        };
        records
    } else {
        let Ok(records) = organization::list_orgs_by_user_with_created_at(user_id).await else {
            return MetaHttpResponse::not_found("Something went wrong");
        };
        records
    };

    #[cfg(feature = "cloud")]
    let all_subscriptions = match list_customer_billings().await {
        Ok(orgs) => orgs
            .into_iter()
            .map(|cb| (cb.org_id, cb.subscription_type as i32))
            .collect::<HashMap<_, _>>(),
        Err(e) => {
            return MetaHttpResponse::internal_error(e.to_string());
        }
    };

    // Batch-resolve each org's admin/owner (one query for the whole list) so
    // the frontend can disambiguate two orgs that share a display name, e.g.
    // two orgs both named "default" — one the user's own, one they were
    // invited into. Best-effort: an org without a resolvable admin just gets
    // empty owner fields rather than failing the whole response.
    let org_ids: Vec<String> = all_orgs.iter().map(|(o, _)| o.identifier.clone()).collect();
    // `or_insert` keeps the first (lowest-email, per the query's order_by) admin per org.
    let admin_by_org: HashMap<String, (String, String)> =
        match infra::table::org_users::get_admins_for_orgs(&org_ids).await {
            Ok(admins) => admins.into_iter().fold(HashMap::new(), |mut map, a| {
                map.entry(a.org_id).or_insert((a.email, a.first_name));
                map
            }),
            Err(_) => HashMap::new(),
        };

    for (org, created_at) in all_orgs {
        // Hide blocked orgs (pending_deletion or deleting) from the regular org
        // list (switcher) so a soft-deleted org feels gone. _meta admins inspect
        // them via the dedicated all_organizations endpoint instead. This matches
        // the blocked_orgs middleware, which also gates on is_blocked.
        #[cfg(feature = "cloud")]
        if db::org_status::is_blocked(&org.identifier) {
            continue;
        }
        id += 1;
        #[cfg(feature = "cloud")]
        let org_subscription: i32 = all_subscriptions
            .get(&org.identifier)
            .cloned()
            .unwrap_or_default();
        #[cfg(not(feature = "cloud"))]
        let org_subscription = 0;
        let (owner_email, owner_first_name) = admin_by_org
            .get(&org.identifier)
            .cloned()
            .unwrap_or_default();
        // Gate owner PII behind the same permission /{org_id}/users itself requires.
        #[cfg(feature = "enterprise")]
        let (owner_email, owner_first_name) = {
            use o2_openfga::config::get_config as get_openfga_config;
            if is_root_user
                || !get_openfga_config().enabled
                || check_permissions(
                    &org.identifier,
                    &org.identifier,
                    user_id,
                    "users",
                    "GET",
                    None,
                    true,
                    false,
                    false,
                )
                .await
            {
                (owner_email, owner_first_name)
            } else {
                (String::new(), String::new())
            }
        };
        let org = OrgDetails {
            id,
            identifier: org.identifier.clone(),
            name: org.name,
            user_email: user_id.to_string(),
            ingest_threshold: THRESHOLD,
            search_threshold: THRESHOLD,
            org_type: org.org_type,
            user_obj: user_detail.clone(),
            plan: org_subscription,
            owner_email,
            owner_first_name,
            created_at,
        };
        if !org_names.contains(&org.identifier) {
            org_names.insert(org.identifier.clone());
            orgs.push(org)
        }
    }
    orgs.sort_by(|a, b| a.name.cmp(&b.name));
    let org_response = OrganizationResponse { data: orgs };

    MetaHttpResponse::json(org_response)
}

#[cfg(feature = "cloud")]
#[utoipa::path(
    get,
    path = "/{org_id}/organizations",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "GetAllOrganizations",
    summary = "Get all organizations (meta only)",
    description = "Retrieves a comprehensive list of all organizations in the system with detailed information including subscription types, trial periods, and creation dates. Only accessible through the '_meta' organization, and only to the root user or a member of '_meta'.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("page_size" = Option<i64>, Query, description = "Maximum number of organizations to return (default 100)"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = inline(AllOrganizationResponse)),
        (status = 403, description = "The caller is neither the root user nor a member of '_meta'", content_type = "application/json", body = Object),
    ),
    extensions(("x-o2-ratelimit" = json!({"module": "Organizations", "operation": "list"})), 
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn all_organizations(
    Headers(user_email): Headers<UserEmail>,
    Path(org_id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let org = org_id;
    if org != "_meta" {
        return MetaHttpResponse::unauthorized("not authorized to access this resource");
    }
    let allowed = is_root_user(&user_email.user_id)
        || openobserve_core::users::get_user(Some(config::META_ORG_ID), &user_email.user_id)
            .await
            .is_some();
    if !allowed {
        return MetaHttpResponse::forbidden("Not allowed");
    }

    let mut orgs = vec![];
    let mut org_names = HashSet::new();
    let limit = query
        .get("page_size")
        .map(String::as_str)
        .unwrap_or("100")
        .parse::<i64>()
        .ok();

    let filter = infra::table::organizations::ListFilter::with_limit(limit);
    let all_orgs = match infra::table::organizations::list(filter).await {
        Ok(orgs) => orgs,
        Err(e) => {
            return MetaHttpResponse::internal_error(e.to_string());
        }
    };

    let all_billings = match list_customer_billings().await {
        Ok(cbs) => cbs,
        Err(e) => {
            return MetaHttpResponse::internal_error(e.to_string());
        }
    };

    let all_billing_info: HashMap<_, _> = all_billings
        .iter()
        .map(|cb| {
            (
                cb.org_id.clone(),
                (cb.subscription_type, cb.end_date, cb.provider.to_string()),
            )
        })
        .collect();

    let contract_credits = contract_ai_credit_limits().await;
    let quota = openobserve_core::trial_quota::synthetics_quota_for_orgs(
        all_orgs.iter().map(|org| org.identifier.clone()).collect(),
    )
    .await;

    let mut id = 1;
    for org in all_orgs {
        let billing_info = all_billing_info.get(&org.identifier);
        let contract_end_date = billing_info.and_then(|(subscription, end_date, _)| {
            if *subscription == SubscriptionType::ExternalContract {
                *end_date
            } else {
                None
            }
        });
        let settings = db::organization::get_org_setting(&org.identifier)
            .await
            .unwrap_or_default();
        let synthetics = quota.get(&org.identifier).copied().unwrap_or_default();
        let org = AllOrgListDetails {
            id,
            identifier: org.identifier.clone(),
            name: org.org_name,
            org_type: org.org_type.to_string(),
            plan: billing_info
                .map(|(st, ..)| i16::from(*st) as i32)
                .unwrap_or_default(),
            credits_used: openobserve_core::trial_quota::get_used(&org.identifier),
            credits_limit: contract_credits
                .get(&org.identifier)
                .copied()
                .unwrap_or_else(|| openobserve_core::trial_quota::get_limit(&org.identifier)),
            browser_steps_used: synthetics.browser_used,
            browser_steps_limit: synthetics.browser_limit,
            protocol_steps_used: synthetics.protocol_used,
            protocol_steps_limit: synthetics.protocol_limit,
            status_steps_used: synthetics.status_used,
            status_steps_limit: synthetics.status_limit,
            created_at: org.created_at,
            updated_at: org.updated_at,
            trial_expires_at: Some(org.trial_ends_at),
            contract_end_date,
            billing_provider: billing_info
                .map(|(_, _, provider)| provider.clone())
                .unwrap_or_default(),
            org_storage_enabled: settings.org_storage_enabled,
            status: org.status.clone(),
            deleted_at: org.deleted_at,
            grace_period_days: if org.status == "pending_deletion" {
                Some(openobserve_core::org_cleanup::grace_period_days())
            } else {
                None
            },
        };
        if !org_names.contains(&org.identifier) {
            org_names.insert(org.identifier.clone());
            orgs.push(org);
            id += 1;
        }
    }
    orgs.sort_by(|a, b| a.name.cmp(&b.name));
    let org_response = AllOrganizationResponse { data: orgs };

    MetaHttpResponse::json(org_response)
}

/// GetOrganizationSummary

#[utoipa::path(
    get,
    path = "/{org_id}/summary",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "GetOrganizationSummary",
    summary = "Get organization summary",
    description = "Retrieves comprehensive summary statistics and information about an organization including data ingestion metrics, storage usage, stream counts, and other key performance indicators useful for monitoring organization health and usage.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
      ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = crate::common::meta::organization::OrgSummary),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Summary", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true, "description": "Get organization summary", "category": "organizations"}))
    )
)]
pub async fn org_summary(Path(org_id): Path<String>) -> impl IntoResponse {
    let org = org_id;
    let org_summary = organization::get_summary(&org).await;
    Json(org_summary)
}

/// GetOrganizationOverview

#[utoipa::path(
    get,
    path = "/{org_id}/overview",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "GetOrganizationOverview",
    summary = "Get organization overview",
    description = "Returns the streams, alerts, pipelines and license limits sections the Overview page needs in one call. Each section carries its own status (ok, error, locked or forbidden), so one failing section never fails the response, and results only include objects the caller may see. Responses are cached briefly per caller.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("top" = Option<u32>, Query, description = "Rows per list (top streams per type, firing alerts). Default 5, clamped to 1..20."),
        ("refresh" = Option<bool>, Query, description = "Set true (or 1) to skip the short-lived cache and rebuild now."),
      ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Object),
        (status = 400, description = "Failure", content_type = "application/json", body = ()),
        (status = 403, description = "Forbidden", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Summary", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn org_overview(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let top = match parse_top(&query) {
        Ok(top) => top,
        Err(message) => return MetaHttpResponse::bad_request(message),
    };
    let top_n = overview::normalize_top_n(top);
    let refresh = parse_refresh(&query);
    if !refresh && let Some(hit) = overview::cached_overview(&org_id, &user_email.user_id, top_n) {
        return Json(hit).into_response();
    }
    let scope = match overview::resolve_scope(&org_id, &user_email.user_id).await {
        Ok(scope) => scope,
        Err(e) => {
            log::error!("[overview] failed to resolve permissions for {org_id}: {e}");
            return match overview::scope_unavailable(&org_id, &user_email.user_id, top_n).await {
                Some(degraded) => Json(degraded).into_response(),
                None => MetaHttpResponse::forbidden("Forbidden"),
            };
        }
    };
    if scope.denies_everything() {
        return MetaHttpResponse::forbidden("Forbidden");
    }
    let result = overview::get_overview(&org_id, &scope, top_n).await;
    Json(result).into_response()
}

/// GetIngestToken

#[utoipa::path(
    get,
    path = "/{org_id}/passcode",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "GetOrganizationUserIngestToken",
    summary = "Get user's ingestion token",
    description = "Retrieves the current ingestion token (passcode) for the authenticated user within the specified organization. This token is used to authenticate data ingestion requests and can be used with various ingestion endpoints. Requires Admin or Root role.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
      ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = inline(PasscodeResponse)),
        (status = 403, description = "Forbidden", content_type = "application/json", body = ()),
        (status = 404, description = "NotFound", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Ingestion Token", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn get_user_passcode(
    Headers(user_email): Headers<UserEmail>,
    Path(org_id): Path<String>,
) -> Response {
    let org = org_id;
    let user_id = user_email.user_id.as_str();
    if let Err(resp) =
        super::require_credential_access(&org, user_id, "read the organization ingestion token")
            .await
    {
        return resp;
    }
    let mut org_id = Some(org.as_str());
    if is_root_user(user_id) {
        org_id = None;
    }
    match get_passcode(org_id, user_id).await {
        Ok(passcode) => MetaHttpResponse::json(PasscodeResponse { data: passcode }),
        Err(e) => MetaHttpResponse::not_found(e),
    }
}

/// UpdateIngestToken

#[utoipa::path(
    put,
    path = "/{org_id}/passcode",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "UpdateOrganizationUserIngestToken",
    summary = "Update user's ingestion token",
    description = "Generates a new ingestion token (passcode) for the authenticated user within the specified organization. The old token will be invalidated and all ingestion processes using the old token will need to be updated with the new token. Requires Admin or Root role.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
      ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = inline(PasscodeResponse)),
        (status = 403, description = "Forbidden", content_type = "application/json", body = ()),
        (status = 404, description = "NotFound", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Ingestion Token", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn update_user_passcode(
    Headers(user_email): Headers<UserEmail>,
    Path(org_id): Path<String>,
) -> Response {
    let org = org_id;
    let user_id = user_email.user_id.as_str();
    if let Err(resp) =
        super::require_credential_access(&org, user_id, "rotate the organization ingestion token")
            .await
    {
        return resp;
    }
    let mut org_id = Some(org.as_str());
    if is_root_user(user_id) {
        org_id = None;
    }
    match update_passcode(org_id, user_id).await {
        Ok(passcode) => MetaHttpResponse::json(PasscodeResponse { data: passcode }),
        Err(e) => MetaHttpResponse::not_found(e),
    }
}

/// GetRumIngestToken

#[utoipa::path(
    get,
    path = "/{org_id}/rumtoken",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "GetOrganizationUserRumIngestToken",
    summary = "Get user's RUM ingestion token",
    description = "Retrieves the current Real User Monitoring (RUM) ingestion token for the authenticated user within the specified organization. This token is specifically used for ingesting RUM data from web applications and mobile apps.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
      ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = inline(RumIngestionResponse)),
        (status = 403, description = "Forbidden: the caller's role may not read the RUM token", content_type = "application/json", body = ()),
        (status = 404, description = "NotFound", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Rumtokens", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn get_user_rumtoken(
    Headers(user_email): Headers<UserEmail>,
    Path(org_id): Path<String>,
) -> Response {
    let org = org_id;
    let user_id = user_email.user_id.as_str();
    let mut org_id = Some(org.as_str());
    if is_root_user(user_id) {
        org_id = None;
    }
    match get_rum_token(org_id, user_id).await {
        Ok(rumtoken) => MetaHttpResponse::json(RumIngestionResponse { data: rumtoken }),
        Err(e) => MetaHttpResponse::not_found(e),
    }
}

/// UpdateRumIngestToken

#[utoipa::path(
    put,
    path = "/{org_id}/rumtoken",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "UpdateOrganizationUserRumIngestToken",
    summary = "Update user's RUM ingestion token",
    description = "Generates a new Real User Monitoring (RUM) ingestion token for the authenticated user within the specified organization. The old RUM token will be invalidated and all RUM data collection processes using the old token will need to be updated.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
      ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = inline(RumIngestionResponse)),
        (status = 404, description = "NotFound", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Rumtokens", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn update_user_rumtoken(
    Headers(user_email): Headers<UserEmail>,
    Path(org_id): Path<String>,
) -> Response {
    let org = org_id;
    let user_id = user_email.user_id.as_str();
    let mut org_id = Some(org.as_str());
    if is_root_user(user_id) {
        org_id = None;
    }
    match update_rum_token(org_id, user_id).await {
        Ok(rumtoken) => MetaHttpResponse::json(RumIngestionResponse { data: rumtoken }),
        Err(e) => MetaHttpResponse::not_found(e),
    }
}

/// CreateRumIngestToken

#[utoipa::path(
    post,
    path = "/{org_id}/rumtoken",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "CreateOrganizationUserRumIngestToken",
    summary = "Create user's RUM ingestion token",
    description = "Creates a new Real User Monitoring (RUM) ingestion token for the authenticated user within the specified organization. This endpoint is used when no RUM token exists yet and you need to generate the initial token for RUM data collection.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
      ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = inline(RumIngestionResponse)),
        (status = 404, description = "NotFound", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Rumtokens", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn create_user_rumtoken(
    Headers(user_email): Headers<UserEmail>,
    Path(org_id): Path<String>,
) -> Response {
    let org = org_id;
    let user_id = user_email.user_id.as_str();
    let mut org_id = Some(org.as_str());
    if is_root_user(user_id) {
        org_id = None;
    }
    match update_rum_token(org_id, user_id).await {
        Ok(rumtoken) => MetaHttpResponse::json(RumIngestionResponse { data: rumtoken }),
        Err(e) => MetaHttpResponse::not_found(e),
    }
}

/// CreateOrganization

#[utoipa::path(
    post,
    path = "/organizations",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "CreateOrganization",
    summary = "Create new organization",
    description = "Creates a new organization with the specified configuration and settings. The authenticated user will be automatically added as an owner of the newly created organization and can then invite other users and configure the organization. If the creator is a service account, the response will include the service account's token for the newly created organization, enabling automated workflows to immediately access the new organization without additional token retrieval steps.",
    security(
        ("Authorization"= [])
    ),
    request_body(content = inline(Organization), description = "Organization data", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = inline(OrganizationCreationResponse)),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Organizations", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn create_org(
    Headers(user_email): Headers<UserEmail>,
    Json(req): Json<OrgCreateRequest>,
) -> Response {
    // Anyone can create an org on cloud, so the field must not place an account in a new org.
    if cfg!(feature = "cloud") && req.service_account.is_some() {
        return MetaHttpResponse::bad_request(
            "Creating an organization with a service account is not available on OpenObserve Cloud",
        );
    }
    let mut org = Organization {
        identifier: req.identifier,
        name: req.name,
        org_type: req.org_type,
        service_account: req.service_account,
    };

    if let Some(oid) = req.make_billed_member_of.as_ref()
        && !check_permissions(
            oid,
            oid,
            &user_email.user_id,
            "billing_group",
            "POST",
            None,
            true,
            false,
            false,
        )
        .await
    {
        return MetaHttpResponse::forbidden("Forbidden");
    };

    let result =
        organization::create_org(&mut org, &user_email.user_id, req.make_billed_member_of).await;
    match result {
        Ok((created_org, service_account_info)) => {
            use common::meta::organization::OrganizationCreationResponse;
            let response = OrganizationCreationResponse {
                organization: created_org,
                service_account: service_account_info,
            };
            MetaHttpResponse::json(response)
        }
        Err(err) => MetaHttpResponse::bad_request(err),
    }
}

#[cfg(feature = "cloud")]
#[utoipa::path(
    put,
    path = "/{org_id}/extend_trial_period",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "ExtendTrialPeriod",
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    summary = "Extend organization trial period",
    description = "Extends the trial period for a specified organization to a new end date. This administrative endpoint allows extending trial periods for organizations, giving them more time to evaluate the service before requiring a paid subscription.",
    security(
        ("Authorization"= [])
    ),
    request_body(content = inline(ExtendTrialPeriodRequest), description = "Extend free trial request", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "text/plain", body = String),
    ),
    extensions(("x-o2-ratelimit" = json!({"module": "Organizations", "operation": "update"})), 
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn extend_trial_period(
    Path(org_id): Path<String>,
    Json(req): Json<ExtendTrialPeriodRequest>,
) -> Response {
    use db::organization::ORG_KEY_PREFIX;

    let org = org_id;
    if org != "_meta" {
        return MetaHttpResponse::unauthorized("not authorized to access this resource");
    }

    let org = match infra::table::organizations::get(&req.org_id).await {
        Ok(org) => org,
        Err(e) => {
            return MetaHttpResponse::not_found(e.to_string());
        }
    };
    if org.trial_ends_at > req.new_end_date {
        return MetaHttpResponse::bad_request("Existing trial end date is after the provided date");
    }

    let ret = match infra::table::organizations::set_trial_period_end(&req.org_id, req.new_end_date)
        .await
    {
        Ok(_) => axum::response::Response::builder()
            .status(StatusCode::OK)
            .body(Body::from("success"))
            .unwrap(),
        Err(err) => {
            return MetaHttpResponse::bad_request(err.to_string());
        }
    };

    let key = format!("{ORG_KEY_PREFIX}{}", req.org_id);
    let _ = infra::db::put_into_db_coordinator(&key, Default::default(), true, None).await;
    ret
}

/// Guards and applies a limit change for one pool, shared so the AI and
/// pool-generic routes cannot drift on who may call them.
#[cfg(feature = "cloud")]
async fn set_pool_limit(
    caller_org: &str,
    pool: openobserve_core::trial_quota::TrialQuotaPool,
    req: &SetQuotaUsageLimitRequest,
    actor: &str,
) -> Result<openobserve_core::trial_quota::PoolUsageResponse, Response> {
    use openobserve_core::trial_quota::{
        get_limit_for_pool, get_pool_usage, get_pool_used_from_db, set_limit_for_pool,
    };

    if caller_org != "_meta" {
        return Err(MetaHttpResponse::unauthorized(
            "not authorized to access this resource",
        ));
    }
    let target_org = req.org_id.as_str();
    if infra::table::organizations::get(target_org).await.is_err() {
        return Err(MetaHttpResponse::not_found("organization not found"));
    }
    let forced_below = apply_pool_limit(
        req.limit,
        req.force,
        get_limit_for_pool(target_org, pool),
        || get_pool_used_from_db(target_org, pool),
        || set_limit_for_pool(target_org, pool, req.limit),
    )
    .await?;
    if let Some(used) = forced_below {
        log::warn!(
            "[TRIAL_QUOTA] {actor} forced org={target_org} pool={} limit={} below used={used}",
            pool.key(),
            req.limit,
        );
    }
    Ok(get_pool_usage(target_org, pool).await)
}

/// Writes `limit` unless the floor refuses it; `Some(used)` when a forced write went below usage.
#[cfg(feature = "cloud")]
async fn apply_pool_limit<U, UF, W, WF>(
    limit: u64,
    force: bool,
    current_limit: u64,
    read_used: U,
    write: W,
) -> Result<Option<u64>, Response>
where
    U: FnOnce() -> UF,
    UF: std::future::Future<Output = Result<u64, anyhow::Error>>,
    W: FnOnce() -> WF,
    WF: std::future::Future<Output = Result<(), anyhow::Error>>,
{
    use openobserve_core::trial_quota::limit_is_below_usage;

    // A raise needs no usage read, so a DB hiccup can never block one.
    let used = if force || limit < current_limit {
        match read_used().await {
            Ok(used) => Some(used),
            // An operator who sent `force` already accepted any usage.
            Err(error) if force => {
                log::warn!("[TRIAL_QUOTA] forced limit written without a usage read: {error}");
                None
            }
            Err(error) => return Err(usage_unavailable(error)),
        }
    } else {
        None
    };
    if let Some(used) = used
        && limit_is_below_usage(used, current_limit, limit, force)
    {
        return Err(below_usage(used, limit));
    }
    write().await.map_err(MetaHttpResponse::internal_error)?;
    Ok(used.filter(|used| force && limit < *used))
}

#[cfg(feature = "cloud")]
fn below_usage(used: u64, limit: u64) -> Response {
    use crate::request::ai::error::{AiErrorCode, AiErrorEnvelope};

    AiErrorEnvelope::new(
        AiErrorCode::BelowUsage,
        format!("limit {limit} is below the {used} already used; send force to confirm"),
    )
    .with("used", used)
    .with("limit", limit)
    .into_response()
}

#[cfg(feature = "cloud")]
fn usage_unavailable(error: anyhow::Error) -> Response {
    use crate::request::ai::error::{AiErrorAction, AiErrorCode, AiErrorEnvelope};

    log::warn!("[TRIAL_QUOTA] usage read for the allowance floor failed: {error}");
    AiErrorEnvelope::new(
        AiErrorCode::AuthorizationUnavailable,
        "pool usage could not be read; retry, or send force to confirm",
    )
    .action(Some(AiErrorAction::Retry))
    .into_response()
}

/// SetQuotaUsageLimit — pool-generic replacement for `SetAiUsageLimit`.
#[cfg(feature = "cloud")]
#[utoipa::path(
    put,
    path = "/{org_id}/quota/{pool}/usage_limit",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "SetQuotaUsageLimit",
    summary = "Set an organization's allowance for one quota pool",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Must be _meta"),
        ("pool" = String, Path, description = "ai_credits | synthetics_browser_steps | synthetics_protocol_steps | synthetics_status_protocol (the pre-split key `synthetics_steps` is accepted as an alias for the protocol pool)"),
    ),
    request_body(content = inline(SetQuotaUsageLimitRequest), content_type = "application/json"),
    responses(
        (status = 200, description = "Updated pool usage", body = openobserve_core::trial_quota::PoolUsageResponse),
        (status = 400, description = "Unknown pool"),
        (status = 401, description = "Unauthorized"),
        (status = 404, description = "Organization not found"),
        (status = 409, description = "`below_usage`: the limit is below the pool's current usage and `force` is not set"),
    ),
    extensions(("x-o2-ratelimit" = json!({"module": "Organizations", "operation": "update"})), ("x-o2-mcp" = json!({"enabled": false})))
)]
pub async fn set_quota_usage_limit(
    Path((org_id, pool)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    Json(req): Json<SetQuotaUsageLimitRequest>,
) -> Response {
    use openobserve_core::trial_quota::TrialQuotaPool;

    // Rejected rather than defaulted: a fallback would credit the wrong pool.
    let Some(pool) = TrialQuotaPool::from_key(&pool) else {
        return MetaHttpResponse::bad_request(unknown_quota_pool_message(&pool));
    };

    match set_pool_limit(&org_id, pool, &req, &user_email.user_id).await {
        Ok(usage) => MetaHttpResponse::json(usage),
        Err(response) => response,
    }
}

#[cfg(feature = "cloud")]
#[derive(Debug, serde::Deserialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub struct PaidOverageUpdateRequest {
    pub enabled: bool,
}

/// The 200 body of a consent change; `Revoked` only when a stored revoke's status read failed.
#[cfg(feature = "cloud")]
#[derive(Debug, serde::Serialize, utoipa::ToSchema)]
#[serde(untagged)]
pub enum PaidOverageUpdateResponse {
    Status(Box<openobserve_core::trial_quota::PaidOverageStatus>),
    Revoked { effective: bool },
}

#[cfg(feature = "cloud")]
fn paid_overage_pool(
    feature: &str,
) -> Result<openobserve_core::trial_quota::TrialQuotaPool, Response> {
    use openobserve_core::trial_quota::TrialQuotaPool;

    let Some(pool) = TrialQuotaPool::from_key(feature) else {
        return Err(MetaHttpResponse::bad_request(unknown_quota_pool_message(
            feature,
        )));
    };
    if pool != TrialQuotaPool::AiCredits {
        return Err(MetaHttpResponse::bad_request(format!(
            "paid overage is not supported for quota feature '{feature}'"
        )));
    }
    Ok(pool)
}

#[cfg(feature = "cloud")]
fn paid_overage_unavailable(error: impl std::fmt::Display) -> Response {
    (
        StatusCode::SERVICE_UNAVAILABLE,
        Json(MetaHttpResponse::error(
            StatusCode::SERVICE_UNAVAILABLE,
            error.to_string(),
        )),
    )
        .into_response()
}

/// Enabling needs an eligible billing status; revoking never waits on the status read.
#[cfg(feature = "cloud")]
async fn apply_paid_overage_change<R, RF, W, WF>(enabled: bool, read: R, write: W) -> Response
where
    R: Fn() -> RF,
    RF: std::future::Future<
            Output = Result<openobserve_core::trial_quota::PaidOverageStatus, anyhow::Error>,
        >,
    W: FnOnce() -> WF,
    WF: std::future::Future<Output = Result<(), anyhow::Error>>,
{
    use openobserve_core::trial_quota::PaidOverageBillingStatus;

    if enabled {
        match read().await {
            Ok(status) if status.billing_status != PaidOverageBillingStatus::Eligible => {
                return (
                    StatusCode::CONFLICT,
                    Json(MetaHttpResponse::error(
                        StatusCode::CONFLICT,
                        "organization is not eligible for paid overage",
                    )),
                )
                    .into_response();
            }
            Ok(_) => {}
            Err(error) => return paid_overage_unavailable(error),
        }
    }
    if let Err(error) = write().await {
        return paid_overage_unavailable(error);
    }
    match read().await {
        Ok(status) => MetaHttpResponse::json(PaidOverageUpdateResponse::Status(Box::new(status))),
        Err(error) if enabled => paid_overage_unavailable(error),
        // The revoke is stored; a degraded read must not make the admin think it failed.
        Err(error) => {
            log::warn!("[TRIAL_QUOTA] paid-overage status read failed after revoke: {error}");
            MetaHttpResponse::json(PaidOverageUpdateResponse::Revoked { effective: false })
        }
    }
}

/// GetPaidOverageStatus
#[cfg(feature = "cloud")]
#[utoipa::path(
    get,
    path = "/{org_id}/quota/{feature}/paid_overage",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "GetPaidOverageStatus",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization identifier"),
        ("feature" = String, Path, description = "Cumulative quota feature; currently ai_credits"),
    ),
    responses(
        (status = 200, description = "Cumulative paid-overage state", body = openobserve_core::trial_quota::PaidOverageStatus),
        (status = 400, description = "Unknown or unsupported quota feature"),
        (status = 503, description = "Billing or quota state unavailable"),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})),
        ("x-o2-ratelimit" = json!({"module": "Organizations", "operation": "list"}))
    )
)]
pub async fn get_paid_overage_status(
    Path((org_id, feature)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    let pool = match paid_overage_pool(&feature) {
        Ok(pool) => pool,
        Err(response) => return response,
    };
    match openobserve_core::trial_quota::get_paid_overage_status(&org_id, pool, &user_email.user_id)
        .await
    {
        Ok(status) => MetaHttpResponse::json(status),
        Err(error) => paid_overage_unavailable(error),
    }
}

/// SetPaidOverageStatus
#[cfg(feature = "cloud")]
#[utoipa::path(
    put,
    path = "/{org_id}/quota/{feature}/paid_overage",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "SetPaidOverageStatus",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization identifier"),
        ("feature" = String, Path, description = "Cumulative quota feature; currently ai_credits"),
    ),
    request_body(content = PaidOverageUpdateRequest, content_type = "application/json"),
    responses(
        (status = 200, description = "Updated cumulative paid-overage state; a revoke whose status read fails returns `{\"effective\": false}`", body = PaidOverageUpdateResponse),
        (status = 400, description = "Unknown or unsupported quota feature"),
        (status = 403, description = "Only organization administrators may change consent"),
        (status = 409, description = "Organization is not eligible for paid overage"),
        (status = 503, description = "Billing or quota state unavailable"),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false, "destructiveHint": true})),
        ("x-o2-ratelimit" = json!({"module": "Organizations", "operation": "update"}))
    )
)]
pub async fn set_paid_overage_status(
    Path((org_id, feature)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    Json(request): Json<PaidOverageUpdateRequest>,
) -> Response {
    use config::meta::user::UserRole;

    let pool = match paid_overage_pool(&feature) {
        Ok(pool) => pool,
        Err(response) => return response,
    };
    let is_admin = is_root_user(&user_email.user_id)
        || matches!(
            openobserve_core::users::get_user(Some(&org_id), &user_email.user_id).await,
            Some(user) if matches!(user.role, UserRole::Admin | UserRole::Root)
        );
    if !is_admin {
        return MetaHttpResponse::forbidden(
            "Only organization administrators can change paid usage consent",
        );
    }

    let actor = user_email.user_id.as_str();
    let read = || openobserve_core::trial_quota::get_paid_overage_status(&org_id, pool, actor);
    // One cumulative flag: the pool owns its backing rows, the API never names them.
    let write = || {
        openobserve_core::trial_quota::set_paid_overage_enabled_for_pool(
            &org_id,
            pool,
            request.enabled,
            actor,
        )
    };
    apply_paid_overage_change(request.enabled, read, write).await
}

/// Each contract org's AI-credit limit from its live contract, which the trial quota does not hold.
#[cfg(feature = "cloud")]
async fn contract_ai_credit_limits() -> HashMap<String, u64> {
    use o2_enterprise::enterprise::cloud::org_contracts_synced;

    let rows = match org_contracts_synced::list_active(config::utils::time::now_micros()).await {
        Ok(rows) => rows,
        Err(e) => {
            log::warn!("[CONTRACTS] listing live contracts for AI credit limits failed: {e}");
            return HashMap::new();
        }
    };
    // a contract cloud refused to apply sets nothing for its org
    rows.iter()
        .filter(|row| row.blocked_reason.is_none())
        .filter_map(|row| {
            let limit = row.document().ok()?.typed_limits().get("ai_credits")?.limit;
            Some((row.org_id.clone(), limit))
        })
        .collect()
}

#[cfg(feature = "cloud")]
fn external_contract_gone(sync_active: bool) -> Option<Response> {
    sync_active.then(|| {
        (
            StatusCode::GONE,
            Json(MetaHttpResponse::error(
                StatusCode::GONE,
                "external contracts are managed in the license server; use contract sync",
            )),
        )
            .into_response()
    })
}

/// SyncOrgContract
#[cfg(feature = "cloud")]
#[utoipa::path(
    post,
    path = "/{org_id}/contracts/{target_org_id}/sync",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "SyncOrgContract",
    summary = "Sync an organization's contracts from the license server",
    description = "Fetches the organization's contracts, applies them, and returns what was stored and the result.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Meta organization id"),
        ("target_org_id" = String, Path, description = "Target organization id"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Object),
    ),
    extensions(("x-o2-ratelimit" = json!({"module": "Organizations", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn sync_org_contract(Path((org_id, target_org_id)): Path<(String, String)>) -> Response {
    if org_id != "_meta" {
        return MetaHttpResponse::unauthorized("not authorized to access this resource");
    }
    if !sync_active() {
        return MetaHttpResponse::bad_request("contract sync is off on this cluster");
    }

    let now = chrono::Utc::now().timestamp_micros();
    match sync_and_reconcile_org(&target_org_id, now).await {
        Ok(result) => MetaHttpResponse::json(result),
        Err(e) => {
            log::error!("[CONTRACTS] sync of org {target_org_id} failed: {e:#}");
            MetaHttpResponse::internal_error(format!("{e:#}"))
        }
    }
}

/// GetContractSyncStatus
#[cfg(feature = "cloud")]
#[utoipa::path(
    get,
    path = "/{org_id}/contracts/status",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "GetContractSyncStatus",
    summary = "Get the state of contract sync",
    description = "Returns whether contract sync is on, the last successful sync, the last error, and the contracts that are not applied.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Meta organization id"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Object),
    ),
    extensions(("x-o2-ratelimit" = json!({"module": "Organizations", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn get_contract_sync_status(Path(org_id): Path<String>) -> Response {
    if org_id != "_meta" {
        return MetaHttpResponse::unauthorized("not authorized to access this resource");
    }
    match contract_sync_status().await {
        Ok(status) => MetaHttpResponse::json(status),
        Err(e) => MetaHttpResponse::internal_error(e),
    }
}

/// ListOrgContractInvoices
#[cfg(feature = "cloud")]
#[utoipa::path(
    get,
    path = "/{org_id}/contracts/{target_org_id}/invoices",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "ListOrgContractInvoices",
    summary = "List an organization's contract overage invoices",
    description = "Returns the overage invoices sent for usage over a contract's limits during its overage buffer, newest first.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Meta organization id"),
        ("target_org_id" = String, Path, description = "Target organization id"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Vec<Object>),
    ),
    extensions(("x-o2-ratelimit" = json!({"module": "Organizations", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn list_org_contract_invoices(
    Path((org_id, target_org_id)): Path<(String, String)>,
) -> Response {
    if org_id != "_meta" {
        return MetaHttpResponse::unauthorized("not authorized to access this resource");
    }
    match list_invoices(&target_org_id).await {
        Ok(invoices) => MetaHttpResponse::json(invoices),
        Err(e) => MetaHttpResponse::internal_error(e),
    }
}

/// ResendOrgContractInvoice
#[cfg(feature = "cloud")]
#[utoipa::path(
    post,
    path = "/{org_id}/contracts/{target_org_id}/invoices/{invoice_id}/resend",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "ResendOrgContractInvoice",
    summary = "Resend a contract overage invoice",
    description = "Sends the invoice again to the organization's current admins and the finance copy address, and returns it.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Meta organization id"),
        ("target_org_id" = String, Path, description = "Target organization id"),
        ("invoice_id" = String, Path, description = "Invoice number"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Object),
        (status = 404, description = "Not found", content_type = "application/json", body = ()),
    ),
    extensions(("x-o2-ratelimit" = json!({"module": "Organizations", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn resend_org_contract_invoice(
    Path((org_id, target_org_id, invoice_id)): Path<(String, String, String)>,
) -> Response {
    if org_id != "_meta" {
        return MetaHttpResponse::unauthorized("not authorized to access this resource");
    }
    let now = chrono::Utc::now().timestamp_micros();
    match resend_invoice(&target_org_id, &invoice_id, now).await {
        Ok(Some(invoice)) => MetaHttpResponse::json(invoice),
        Ok(None) => MetaHttpResponse::not_found(format!(
            "invoice {invoice_id} not found for organization {target_org_id}"
        )),
        Err(e) => {
            log::error!("[CONTRACTS] resending invoice {invoice_id} failed: {e:#}");
            MetaHttpResponse::internal_error(format!("{e:#}"))
        }
    }
}

/// CreateExternalContract
#[cfg(feature = "cloud")]
#[utoipa::path(
    post,
    path = "/{org_id}/external_contract",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "CreateExternalContract",
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    summary = "Create an external contract subscription for an organization",
    security(
        ("Authorization"= [])
    ),
    request_body(content = inline(CreateExternalContractRequest), description = "Create external contract request", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Object),
    ),
    extensions(("x-o2-ratelimit" = json!({"module": "Organizations", "operation": "create"})), 
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn create_external_contract(
    Path(org_id): Path<String>,
    Json(req): Json<CreateExternalContractRequest>,
) -> Response {
    use o2_enterprise::enterprise::cloud::billings::CustomerBilling;

    if org_id != "_meta" {
        return MetaHttpResponse::unauthorized("not authorized to access this resource");
    }
    if let Some(gone) = external_contract_gone(sync_active()) {
        return gone;
    }

    // Validate the target org exists
    if let Err(e) = infra::table::organizations::get(&req.org_id).await {
        return MetaHttpResponse::not_found(format!("Organization not found: {e}"));
    }

    // Get the org admin's email for the billing record
    let admin = match infra::table::org_users::get_admin(&req.org_id).await {
        Ok(admin) => admin,
        Err(e) => {
            return MetaHttpResponse::not_found(format!(
                "Could not find admin for organization: {e}"
            ));
        }
    };

    let now = chrono::Utc::now().timestamp_micros();
    if req.end_date <= now {
        return MetaHttpResponse::bad_request("end_date must be in the future");
    }

    let membership =
        match o2_enterprise::enterprise::cloud::billing_group::list_billing_membership_of(
            &req.org_id,
        )
        .await
        {
            Ok(v) => v,
            Err(e) => {
                log::error!("error listing membership of {} : {e}", req.org_id);
                return MetaHttpResponse::internal_error(format!(
                    "Error getting membership of {}: {e}",
                    req.org_id
                ));
            }
        };

    if membership.is_some() {
        return MetaHttpResponse::bad_request(
            "org is part of a billing group, cannot have external contract",
        );
    }

    // Block if the org already has any active billing record to avoid silently
    // overwriting a live Stripe/AWS/Azure subscription.
    if let Ok(Some(existing)) =
        o2_enterprise::enterprise::cloud::billings::get_billing_by_org_id(&req.org_id).await
    {
        let msg = if matches!(existing.provider, MeteringProvider::NoOp) {
            "Organization already has an active external contract"
        } else {
            log::warn!(
                "[EXT_CONTRACT] Refusing to create external contract for org {}: existing {} subscription would be overwritten",
                req.org_id,
                existing.provider
            );
            "Organization already has an active subscription; cancel it before creating an external contract"
        };
        return MetaHttpResponse::bad_request(msg);
    }

    let mut billing = CustomerBilling::new(&admin.email, &req.org_id);
    billing.provider = MeteringProvider::NoOp;
    billing.subscription_type = SubscriptionType::ExternalContract;
    billing.customer_id = Some("custom".to_string());
    billing.subscription_id = Some(svix_ksuid::Ksuid::new(None, None).to_string());
    billing.end_date = Some(req.end_date);
    billing.expiry_notified_stage = None;

    if let Err(e) = o2_enterprise::enterprise::cloud::update_customer_billing(billing).await {
        return MetaHttpResponse::internal_error(format!(
            "Failed to create external contract: {e}"
        ));
    }

    if let Err(e) = o2_enterprise::enterprise::cloud::billing_group::reinstate_billing_group_of(
        &admin.email,
        &req.org_id,
    )
    .await
    {
        return MetaHttpResponse::internal_error(format!(
            "External contract created, but failed to reinstate billing group members: {e}"
        ));
    }

    MetaHttpResponse::json(serde_json::json!({"status": "ok"}))
}

/// ExtendExternalContract
#[cfg(feature = "cloud")]
#[utoipa::path(
    put,
    path = "/{org_id}/external_contract",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "ExtendExternalContract",
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    summary = "Extend an external contract end date",
    security(
        ("Authorization"= [])
    ),
    request_body(content = inline(ExtendExternalContractRequest), description = "Extend external contract request", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Object),
    ),
    extensions(("x-o2-ratelimit" = json!({"module": "Organizations", "operation": "update"})), 
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn extend_external_contract(
    Path(org_id): Path<String>,
    Json(req): Json<ExtendExternalContractRequest>,
) -> Response {
    if org_id != "_meta" {
        return MetaHttpResponse::unauthorized("not authorized to access this resource");
    }
    if let Some(gone) = external_contract_gone(sync_active()) {
        return gone;
    }

    let mut billing = match o2_enterprise::enterprise::cloud::billings::get_billing_by_org_id(
        &req.org_id,
    )
    .await
    {
        Ok(Some(b)) if matches!(b.provider, MeteringProvider::NoOp) => b,
        Ok(_) => {
            return MetaHttpResponse::not_found(
                "No active external contract found for this organization",
            );
        }
        Err(e) => {
            return MetaHttpResponse::internal_error(e.to_string());
        }
    };

    let now = chrono::Utc::now().timestamp_micros();
    if req.new_end_date <= now {
        return MetaHttpResponse::bad_request("new_end_date must be in the future");
    }
    if billing
        .end_date
        .is_some_and(|current| req.new_end_date <= current)
    {
        return MetaHttpResponse::bad_request(
            "new_end_date must be after the current contract end date",
        );
    }

    billing.end_date = Some(req.new_end_date);
    // Reset expiry notifications so warnings fire again for the new window.
    billing.expiry_notified_stage = None;

    match o2_enterprise::enterprise::cloud::update_customer_billing(billing).await {
        Ok(_) => MetaHttpResponse::json(serde_json::json!({"status": "ok"})),
        Err(e) => {
            MetaHttpResponse::internal_error(format!("Failed to extend external contract: {e}"))
        }
    }
}

/// RevokeExternalContract
#[cfg(feature = "cloud")]
#[utoipa::path(
    delete,
    path = "/{org_id}/external_contract/{target_org_id}",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "RevokeExternalContract",
    summary = "Revoke an external contract",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Meta organization id"),
        ("target_org_id" = String, Path, description = "Target organization id"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Object),
    ),
    extensions(("x-o2-ratelimit" = json!({"module": "Organizations", "operation": "delete"})), 
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn revoke_external_contract(
    Path((org_id, target_org_id)): Path<(String, String)>,
) -> Response {
    if org_id != "_meta" {
        return MetaHttpResponse::unauthorized("not authorized to access this resource");
    }
    if let Some(gone) = external_contract_gone(sync_active()) {
        return gone;
    }

    // Verify the org has an external contract before deleting
    match o2_enterprise::enterprise::cloud::billings::get_billing_by_org_id(&target_org_id).await {
        Ok(Some(b)) if matches!(b.provider, MeteringProvider::NoOp) => {}
        Ok(_) => {
            return MetaHttpResponse::not_found(
                "No active external contract found for this organization",
            );
        }
        Err(e) => {
            return MetaHttpResponse::internal_error(e.to_string());
        }
    };

    // first try removing the billing members
    if let Err(e) =
        o2_enterprise::enterprise::cloud::billing_group::remove_member_billing_of(&target_org_id)
            .await
    {
        log::error!("error removing members of the billing group for org_id {target_org_id} : {e}");
        return MetaHttpResponse::internal_error(format!(
            "Failed to remove billing group members for {target_org_id} : {e}"
        ));
    }

    match o2_enterprise::enterprise::cloud::customer_billings::delete_by_org_id(&target_org_id)
        .await
    {
        Ok(_) => MetaHttpResponse::json(serde_json::json!({"status": "ok"})),
        Err(e) => {
            MetaHttpResponse::internal_error(format!("Failed to revoke external contract: {e}"))
        }
    }
}

#[cfg(feature = "cloud")]
#[utoipa::path(
    put,
    path = "/{org_id}/enable_org_storage",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "EnableOrgStorage",
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    summary = "Enable Org storage for an org",
    description = "Enables org level storage for an org.",
    security(
        ("Authorization"= [])
    ),
    request_body(content = inline(EnableOrgStorageRequest), description = "Enable org storage request", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = inline(MetaHttpResponse)),
    ),
    extensions(("x-o2-ratelimit" = json!({"module": "Organizations", "operation": "update"})), 
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn enable_org_storage(
    Path(org_id): Path<String>,
    Json(req): Json<EnableOrgStorageRequest>,
) -> Response {
    if org_id != "_meta" {
        return MetaHttpResponse::unauthorized("not authorized to access this resource");
    }

    let target_org_id = req.org_id;
    // The target comes from the body, so the blocked-org gate never saw it.
    match db::org_status::read_active(&target_org_id).await {
        Ok(true) => {}
        Ok(false) => {
            return MetaHttpResponse::bad_request(format!("org {target_org_id} is not active"));
        }
        Err(e) => {
            return MetaHttpResponse::internal_error(format!(
                "cannot read the status of org {target_org_id}: {e}"
            ));
        }
    }

    let enabled = db::organization::update_org_setting(&target_org_id, |org_settings| {
        !std::mem::replace(&mut org_settings.org_storage_enabled, true)
    })
    .await;
    match enabled {
        Ok(true) => MetaHttpResponse::ok("successfully enabled org storage"),
        Ok(false) => MetaHttpResponse::bad_request("org storage already enabled for this org"),
        Err(e) => MetaHttpResponse::internal_error(format!(
            "error while saving settings for org {target_org_id} : {e}"
        )),
    }
}

/// RenameOrganization
#[utoipa::path(
    put,
    path = "/{org_id}/rename",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "RenameOrganization",
    summary = "Rename organization",
    description = "Changes the display name of an organization. The organization identifier remains unchanged, but the human-readable name is updated. This helps with organization management and branding without affecting API integrations or data access.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization id"),
    ),
    request_body(content = inline(OrgRenameBody), description = "Organization new name", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = inline(Organization)),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true})),
        ("x-o2-ratelimit" = json!({"module": "Organizations", "operation": "update"}))
    )
)]
pub async fn rename_org(
    Headers(user_email): Headers<UserEmail>,
    Path(path): Path<String>,
    Json(new_name): Json<OrgRenameBody>,
) -> Response {
    let org = path;
    let new_name = new_name.new_name;
    if new_name.is_empty() {
        return MetaHttpResponse::bad_request("New name cannot be empty");
    }

    let result = organization::rename_org(&org, &new_name, &user_email.user_id).await;
    match result {
        Ok(org) => MetaHttpResponse::json(org),
        Err(err) => MetaHttpResponse::bad_request(err),
    }
}

/// InviteOrganizationMembers
#[cfg(feature = "cloud")]
#[utoipa::path(
    get,
    path = "/{org_id}/invites",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "GetOrganizationMemberInvites",
    summary = "Get pending organization invites",
    description = "Retrieves a list of all pending invitations for the organization. Shows invitations that have been sent but not yet accepted, allowing administrators to track and manage the invitation process for new team members.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization id"),
      ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = inline(Vec<OrganizationInviteUserRecord>)),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Organizations", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn get_org_invites(Path(path): Path<String>) -> Response {
    use common::meta::user::InviteStatus;

    let org = path;

    let result = organization::get_invitations_for_org(&org).await;
    match result {
        Ok(result) => {
            let result: Vec<_> = result
                .into_iter()
                .filter(|invite| invite.status == InviteStatus::Pending)
                .collect();
            MetaHttpResponse::json(result)
        }
        Err(err) => MetaHttpResponse::bad_request(err),
    }
}

/// InviteOrganizationMembers
#[cfg(feature = "cloud")]
#[utoipa::path(
    post,
    path = "/{org_id}/invites",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "InviteOrganizationMembers",
    summary = "Invite users to organization",
    description = "Sends invitations to one or more users to join the organization. Invited users will receive email invitations with links to accept and join the organization with the specified roles and permissions.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization id"),
      ),
    request_body(content = inline(OrganizationInvites), description = "Emails to invite and the role they join with", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = inline(common::meta::organization::OrganizationInviteResponse)),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Organizations", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn generate_org_invite(
    Headers(user_email): Headers<UserEmail>,
    Path(path): Path<String>,
    Json(invites): Json<OrganizationInvites>,
) -> Response {
    let org = path;

    let result = organization::generate_invitation(&org, &user_email.user_id, invites).await;
    match result {
        Ok(org) => MetaHttpResponse::json(org),
        Err(err) => MetaHttpResponse::bad_request(err),
    }
}

/// RemoveOrganizationInvite
#[cfg(feature = "cloud")]
#[utoipa::path(
    delete,
    path = "/{org_id}/invites/{token}",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "RemoveOrganizationInvite",
    summary = "Delete an organization invite",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization id"),
        ("token" = String, Path, description = "invitation token"),
      ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = String),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Organizations", "operation": "delete"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn delete_org_invite(Path(path): Path<(String, String)>) -> Response {
    let (org_id, token) = path;

    let result = organization::delete_invite_by_token(&org_id, &token).await;
    match result {
        Ok(_) => MetaHttpResponse::json("success"),
        Err(err) => MetaHttpResponse::bad_request(err),
    }
}
/// AcceptOrganizationInvite
#[cfg(feature = "cloud")]
#[utoipa::path(
    put,
    path = "/{org_id}/member_subscription/{invite_token}",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "AcceptOrganizationInvite",
    summary = "Accept organization invitation",
    description = "Accepts a pending organization invitation using the invitation token received via email. This adds the user to the organization with the roles and permissions specified in the original invitation.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization id"),
        ("invite_token" = String, Path, description = "The token sent to the user"),
      ),
    request_body(content = inline(AcceptInviteBody), description = "Optional: the accept proof the invitation email carried", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = inline(MetaHttpResponse)),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Organizations", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn accept_org_invite(
    Headers(user_email): Headers<UserEmail>,
    real_ip: Option<axum::Extension<config::axum::middlewares::RealIp>>,
    headers: axum::http::HeaderMap,
    Path(path): Path<(String, String)>,
    body: axum::body::Bytes,
) -> Response {
    let (_org, invite_token) = path;
    // Before the binding check, which emails a code even for a token accepting would refuse.
    if let Err(err) = organization::pending_invitation(&user_email.user_id, &invite_token).await {
        return organization::invite_error_response(&err);
    }
    let email = &user_email.user_id;
    let proof = accept_proof(&body);
    let now = config::utils::time::now_micros();
    let with_proof = organization::accept_invitation(email, &invite_token);
    let proven =
        db::sso_invite_proof::accept_with(proof.as_deref(), email, &invite_token, now, with_proof);
    let result = match proven.await {
        Some(result) => result,
        None => {
            if !openobserve_api_common::auth::sso_binding::may_accept_invite(email, &headers).await
            {
                let ip = real_ip.map(|axum::Extension(ip)| ip.0.to_string());
                return crate::request::status::sso_link::invite_link_response(
                    email,
                    &invite_token,
                    ip.as_deref(),
                    &headers,
                )
                .await;
            }
            organization::accept_invitation(email, &invite_token).await
        }
    };
    match result {
        Ok(_) => MetaHttpResponse::ok("Invitation accepted successfully"),
        Err(err) => organization::invite_error_response(&err),
    }
}

/// GetNodeList
///
/// This endpoint returns a hierarchical list of all nodes in the OpenObserve cluster organized by
/// regions and clusters, along with node details including versions and other essential
/// information. It can be useful for:
///
/// - Monitoring which nodes are online/offline in a distributed deployment
/// - Checking version consistency across the cluster
/// - Identifying nodes by their roles
/// - Filtering nodes by region when using a multi-region setup
///
/// NOTE: This endpoint is only accessible through the "_meta" organization and requires
/// the user to have access to this special organization.
#[utoipa::path(
    get,
    path = "/{org_id}/node/list",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "GetMetaOrganizationNodeList",
    summary = "Get cluster node list",
    description = "Retrieves a hierarchical list of all nodes in the OpenObserve cluster organized by regions and clusters, with detailed information about each node including versions and roles. Useful for monitoring cluster health and managing distributed deployments.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Must be '_meta'"),
        ("regions" = Option<String>, Query, description = "Optional comma-separated list of regions to filter by (e.g., 'us-east-1,us-west-2')")
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = inline(NodeListResponse)),
        (status = 403, description = "Forbidden - Not the _meta organization", content_type = "application/json", body = ()),
        (status = 404, description = "NotFound", content_type = "application/json", body = ()),
    ),
    extensions(("x-o2-ratelimit" = json!({"module": "Clusters", "operation": "list"})), 
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn node_list(
    Path(org_id): Path<String>,
    Query(query): Query<std::collections::HashMap<String, String>>,
) -> Response {
    node_list_impl(&org_id, query).await
}

pub async fn node_list_impl(
    org_id: &str,
    query: std::collections::HashMap<String, String>,
) -> Response {
    // Ensure this API is only available for the "_meta" organization
    if org_id != config::META_ORG_ID {
        return MetaHttpResponse::forbidden(
            "This API is only available for the _meta organization",
        );
    }

    // Extract regions from query params
    let _regions = query.get("regions").map_or_else(Vec::new, |regions_str| {
        regions_str
            .split(',')
            .filter(|s| !s.is_empty())
            .map(String::from)
            .collect()
    });

    // Configure and populate the response based on environment
    #[cfg(feature = "enterprise")]
    let mut response = if get_o2_config().super_cluster.enabled {
        // Super cluster is enabled, get nodes from super cluster
        match get_super_cluster_nodes(&_regions).await {
            Ok(response) => response,
            Err(e) => return MetaHttpResponse::bad_request(e),
        }
    } else {
        // Super cluster not enabled, get local nodes
        get_local_nodes().await
    };

    #[cfg(not(feature = "enterprise"))]
    let mut response = get_local_nodes().await;

    // Sort the nodes by id
    for region in response.regions.values_mut() {
        for cluster in region.clusters.values_mut() {
            cluster.sort_by_key(|node| node.id);
        }
    }

    // Return the nested response
    MetaHttpResponse::json(response)
}

/// GetClusterInfo
///
/// This endpoint returns detailed information about the OpenObserve cluster, organized by
/// regions and clusters. It provides comprehensive visibility into cluster status and can be used
/// for:
///
/// - Monitoring cluster health and status across regions
/// - Viewing current workload information including pending jobs
/// - Identifying potential bottlenecks or issues
/// - Checking resource utilization across nodes
/// - Filtering information by region when using a multi-region setup
///
/// NOTE: This endpoint is only accessible through the "_meta" organization and requires
/// the user to have access to this special organization.
#[utoipa::path(
    get,
    path = "/{org_id}/cluster/info",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "GetMetaOrganizationClusterInfo",
    summary = "Get cluster information",
    description = "Retrieves comprehensive information about the OpenObserve cluster organized by regions and clusters, including workload information, pending jobs, and resource utilization metrics. Essential for monitoring cluster performance and identifying bottlenecks.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Must be '_meta'"),
        ("regions" = Option<String>, Query, description = "Optional comma-separated list of regions to filter by (e.g., 'us-east-1,us-west-2')")
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = inline(ClusterInfoResponse)),
        (status = 403, description = "Forbidden - Not the _meta organization", content_type = "application/json", body = ()),
        (status = 404, description = "NotFound", content_type = "application/json", body = ()),
    ),
    extensions(("x-o2-ratelimit" = json!({"module": "Clusters", "operation": "get"})), 
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn cluster_info(
    Path(org_id): Path<String>,
    Query(query): Query<std::collections::HashMap<String, String>>,
) -> Response {
    let org = org_id;

    // Ensure this API is only available for the "_meta" organization
    if org != config::META_ORG_ID {
        return MetaHttpResponse::forbidden(
            "This API is only available for the _meta organization",
        );
    }

    // Extract regions from query params
    let _regions = query.get("regions").map_or_else(Vec::new, |regions_str| {
        regions_str
            .split(',')
            .filter(|s| !s.is_empty())
            .map(String::from)
            .collect()
    });

    // Configure and populate the response based on environment
    #[cfg(feature = "enterprise")]
    let cluster_info_response = if get_o2_config().super_cluster.enabled {
        // Super cluster is enabled, get info from super cluster
        match get_super_cluster_info(&_regions).await {
            Ok(resp) => resp,
            Err(e) => return MetaHttpResponse::bad_request(e),
        }
    } else {
        // Super cluster not enabled, get local info
        match get_local_cluster_info().await {
            Ok(resp) => resp,
            Err(e) => return MetaHttpResponse::bad_request(e),
        }
    };

    #[cfg(not(feature = "enterprise"))]
    let cluster_info_response = match get_local_cluster_info().await {
        Ok(resp) => resp,
        Err(e) => return MetaHttpResponse::bad_request(e),
    };

    // Return the response
    MetaHttpResponse::json(cluster_info_response)
}

/// InitiateOrgDeletion
#[cfg(feature = "cloud")]
#[utoipa::path(
    delete,
    path = "/{org_id}/organizations",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "InitiateOrgDeletion",
    summary = "Start deleting an organization",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = MetaHttpResponse),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Organizations", "operation": "delete"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn initiate_org_deletion(
    Headers(user_email): Headers<UserEmail>,
    Path(org_id): Path<String>,
) -> Response {
    use config::meta::user::UserRole;

    // Cloud authorization for self-service org deletion is intentionally NOT
    // routed through OpenFGA: cloud orgs are frequently created without per-org
    // `admin` membership tuples (org creation bypasses the OFGA POST check), so
    // an OFGA `organizations:DELETE` check would 403 legitimate org admins.
    // Instead, gate on the DB-resolved membership role for this org: allow root
    // users (members of no org) and users whose role in *this* org is Admin.
    let allowed = is_root_user(&user_email.user_id)
        || matches!(
            openobserve_core::users::get_user(Some(&org_id), &user_email.user_id).await,
            Some(user) if user.role == UserRole::Admin
        );
    if !allowed {
        return MetaHttpResponse::forbidden("Not allowed");
    }

    match openobserve_core::org_cleanup::initiate_deletion(&org_id, &user_email.user_id).await {
        Ok(()) => MetaHttpResponse::ok("Organization deletion initiated"),
        Err(e) => MetaHttpResponse::bad_request(e),
    }
}

/// ResurrectOrg — _meta admin action to cancel a pending deletion.
#[cfg(feature = "cloud")]
#[utoipa::path(
    post,
    path = "/{org_id}/organizations/{target_org_id}/resurrect",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "ResurrectOrg",
    summary = "Cancel the deletion of an organization",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("target_org_id" = String, Path, description = "Target org id"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = MetaHttpResponse),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Organizations", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn resurrect_org_deletion(
    Headers(user_email): Headers<UserEmail>,
    Path((meta_org, target_org_id)): Path<(String, String)>,
) -> Response {
    // Access is enforced by the route middleware: this endpoint requires the
    // `organizations:CREATE` permission in `_meta` (see route_permissions.rs), so a
    // delegated _meta admin can resurrect without being root. We keep the `_meta`
    // context check as defense-in-depth (this action only makes sense from _meta).
    if meta_org != "_meta" {
        return MetaHttpResponse::forbidden("Not allowed");
    }
    match openobserve_core::org_cleanup::resurrect_org(&target_org_id, &user_email.user_id).await {
        Ok(()) => MetaHttpResponse::ok("Organization resurrected"),
        Err(e) => MetaHttpResponse::bad_request(e),
    }
}

#[cfg(not(feature = "cloud"))]
#[utoipa::path(
    post,
    path = "/{org_id}/organizations/{target_org_id}/resurrect",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "ResurrectOrg",
    summary = "Cancel the deletion of an organization",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("target_org_id" = String, Path, description = "Target org id"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = MetaHttpResponse),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Organizations", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn resurrect_org_deletion(
    Path((_meta_org, _target_org_id)): Path<(String, String)>,
) -> Response {
    MetaHttpResponse::forbidden(NOT_SUPPORTED_HERE)
}

/// BlockOrg — _meta admin action that stops an org's ingestion, queries and logins.
#[cfg(feature = "cloud")]
#[utoipa::path(
    post,
    path = "/{org_id}/organizations/{target_org_id}/block",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "BlockOrg",
    summary = "Block an organization",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("target_org_id" = String, Path, description = "Target org id"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = MetaHttpResponse),
        (status = 400, description = "Failure", content_type = "application/json", body = MetaHttpResponse),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Organizations", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn block_org(
    Headers(user_email): Headers<UserEmail>,
    Path((meta_org, target_org_id)): Path<(String, String)>,
) -> Response {
    // The route permission already requires `organizations:CREATE` in `_meta`; this is defense.
    if meta_org != config::META_ORG_ID {
        return MetaHttpResponse::forbidden("Not allowed");
    }
    match openobserve_core::org_cleanup::block_org(&target_org_id, &user_email.user_id).await {
        Ok(()) => MetaHttpResponse::ok("Organization blocked"),
        Err(e) => MetaHttpResponse::bad_request(e),
    }
}

#[cfg(not(feature = "cloud"))]
#[utoipa::path(
    post,
    path = "/{org_id}/organizations/{target_org_id}/block",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "BlockOrg",
    summary = "Block an organization",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("target_org_id" = String, Path, description = "Target org id"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = MetaHttpResponse),
        (status = 400, description = "Failure", content_type = "application/json", body = MetaHttpResponse),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Organizations", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn block_org(Path((_meta_org, _target_org_id)): Path<(String, String)>) -> Response {
    MetaHttpResponse::forbidden(NOT_SUPPORTED_HERE)
}

/// UnblockOrg — _meta admin action that lifts a block and makes the org active again.
#[cfg(feature = "cloud")]
#[utoipa::path(
    post,
    path = "/{org_id}/organizations/{target_org_id}/unblock",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "UnblockOrg",
    summary = "Unblock an organization",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("target_org_id" = String, Path, description = "Target org id"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = MetaHttpResponse),
        (status = 400, description = "Failure", content_type = "application/json", body = MetaHttpResponse),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Organizations", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn unblock_org(
    Headers(user_email): Headers<UserEmail>,
    Path((meta_org, target_org_id)): Path<(String, String)>,
) -> Response {
    // The route permission already requires `organizations:CREATE` in `_meta`; this is defense.
    if meta_org != config::META_ORG_ID {
        return MetaHttpResponse::forbidden("Not allowed");
    }
    use openobserve_core::org_cleanup::UnblockError;
    match openobserve_core::org_cleanup::unblock_org(&target_org_id, &user_email.user_id).await {
        Ok(()) => MetaHttpResponse::ok("Organization unblocked"),
        Err(e @ (UnblockError::StillBlocked(_) | UnblockError::PartlyUnblocked(_))) => {
            MetaHttpResponse::service_unavailable(e)
        }
        Err(e @ (UnblockError::NotBlocked | UnblockError::Other(_))) => {
            MetaHttpResponse::bad_request(e)
        }
    }
}

#[cfg(not(feature = "cloud"))]
#[utoipa::path(
    post,
    path = "/{org_id}/organizations/{target_org_id}/unblock",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "UnblockOrg",
    summary = "Unblock an organization",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("target_org_id" = String, Path, description = "Target org id"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = MetaHttpResponse),
        (status = 400, description = "Failure", content_type = "application/json", body = MetaHttpResponse),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Organizations", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn unblock_org(Path((_meta_org, _target_org_id)): Path<(String, String)>) -> Response {
    MetaHttpResponse::forbidden(NOT_SUPPORTED_HERE)
}

/// ListOrgCleanupTasks - admin endpoint to inspect cleanup task state for an org
#[utoipa::path(
    get,
    path = "/{org_id}/org_cleanup_tasks/{target_org_id}",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "ListOrgCleanupTasks",
    summary = "List cleanup tasks of a deleted organization",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("target_org_id" = String, Path, description = "Target org id"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Vec<CleanupTaskView>),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Organizations", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn list_org_cleanup_tasks(
    Path((meta_org, target_org_id)): Path<(String, String)>,
) -> Response {
    // Access is enforced by the route middleware: this endpoint requires the
    // `organizations:LIST` permission in `_meta` (see route_permissions.rs), so a
    // delegated _meta admin can inspect deletion progress without being root. We keep
    // the `_meta` context check as defense-in-depth.
    if meta_org != "_meta" {
        return MetaHttpResponse::forbidden("Not allowed");
    }
    match infra::table::org_cleanup_tasks::list_by_org_status(&target_org_id, None).await {
        Ok(tasks) => MetaHttpResponse::json(
            tasks
                .into_iter()
                .map(|task| CleanupTaskView {
                    exhausted: openobserve_core::org_cleanup::is_exhausted(&task),
                    task,
                })
                .collect::<Vec<_>>(),
        ),
        Err(e) => MetaHttpResponse::bad_request(e),
    }
}

#[cfg(feature = "cloud")]
#[utoipa::path(
    post,
    path = "/{org_id}/org_cleanup_tasks/{target_org_id}/retry",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "RetryOrgCleanup",
    summary = "Retry cleanup of a deleted organization",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("target_org_id" = String, Path, description = "Target org id"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = MetaHttpResponse),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Organizations", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn retry_org_cleanup(
    Headers(user_email): Headers<UserEmail>,
    Path((_org_id, target_org_id)): Path<(String, String)>,
) -> Response {
    if !may_retry_cleanup(&user_email.user_id, &target_org_id).await {
        return MetaHttpResponse::forbidden("Not allowed");
    }
    match openobserve_core::org_cleanup::retry(&target_org_id).await {
        Ok(()) => MetaHttpResponse::ok("Organization cleanup retry scheduled"),
        Err(e) => MetaHttpResponse::bad_request(e),
    }
}

#[cfg(not(feature = "cloud"))]
#[utoipa::path(
    post,
    path = "/{org_id}/org_cleanup_tasks/{target_org_id}/retry",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "RetryOrgCleanup",
    summary = "Retry cleanup of a deleted organization",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("target_org_id" = String, Path, description = "Target org id"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = MetaHttpResponse),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Organizations", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn retry_org_cleanup(
    Path((_org_id, _target_org_id)): Path<(String, String)>,
) -> Response {
    MetaHttpResponse::forbidden(NOT_SUPPORTED_HERE)
}

/// Root, or an Admin of the org being deleted; the path org plays no part.
#[cfg(any(feature = "cloud", test))]
async fn may_retry_cleanup(user_id: &str, target_org_id: &str) -> bool {
    use config::meta::user::UserRole;

    is_root_user(user_id)
        || matches!(
            openobserve_core::users::get_user(Some(target_org_id), user_id).await,
            Some(user) if user.role == UserRole::Admin
        )
}

/// The invitation email's proof, which stands in for confirming the email; a body without one
/// (or none at all) leaves the confirmation as before.
#[cfg(feature = "cloud")]
fn accept_proof(body: &[u8]) -> Option<String> {
    config::utils::json::from_slice::<AcceptInviteBody>(body)
        .ok()
        .and_then(|body| body.accept_proof)
}

/// Helper function to collect nodes from the local cluster
async fn get_local_nodes() -> NodeListResponse {
    let mut response = NodeListResponse::new();

    // Get all nodes from cache if available
    if let Some(nodes) = infra::cluster::get_cached_nodes(|_| true).await {
        for node in nodes {
            response.add_node(node.clone(), node.get_region(), node.get_cluster());
        }
    }

    response
}

#[cfg(feature = "enterprise")]
/// Helper function to collect nodes from all clusters in a super cluster
async fn get_super_cluster_nodes(regions: &[String]) -> Result<NodeListResponse, anyhow::Error> {
    let mut response = NodeListResponse::new();

    // Get all clusters in the super cluster
    let clusters = match o2_enterprise::enterprise::super_cluster::search::get_cluster_nodes(
        "list_clusters_for_nodes",
        regions.to_vec(),
        vec![],
        Some(config::meta::cluster::RoleGroup::Interactive),
    )
    .await
    {
        Ok(nodes) => nodes,
        Err(e) => {
            log::error!("Failed to get super clusters: {e}");
            return Ok(response); // Return empty response instead of failing
        }
    };

    log::info!(
        "Super cluster clusters: {:?}",
        clusters.iter().map(|c| c.get_name()).collect::<Vec<_>>()
    );

    // For each node in the super cluster
    let trace_id = config::ider::generate_trace_id();
    for cluster in clusters {
        let region = cluster.get_region();
        let cluster_name = cluster.get_cluster();

        // Fetch child nodes from this cluster
        match openobserve_node::node::get_node_list(&trace_id, cluster).await {
            Ok(cluster_nodes) => {
                for node in cluster_nodes {
                    response.add_node(node.clone(), region.clone(), cluster_name.clone());
                }
            }
            Err(e) => {
                log::error!("Failed to get node list from cluster {cluster_name}: {e:?}");
                return Err(anyhow::anyhow!("Failed to get node list: {e}"));
            }
        }
    }

    Ok(response)
}

/// Helper function to collect cluster info from the local cluster
async fn get_local_cluster_info() -> Result<ClusterInfoResponse, anyhow::Error> {
    let mut response = ClusterInfoResponse::default();

    let pending_jobs_map = infra::file_list::get_pending_jobs_count().await?;
    let local_cluster = config::get_cluster_name();

    // Sum up all pending jobs across all organizations and stream types
    let total_pending_jobs: u64 = pending_jobs_map
        .values()
        .flat_map(|inner_map| inner_map.values())
        .map(|&count| count as u64)
        .sum();

    let cluster_info_obj = ClusterInfo {
        pending_jobs: total_pending_jobs,
    };
    response.add_cluster_info(cluster_info_obj, local_cluster, "openobserve".to_string());

    Ok(response)
}

#[cfg(feature = "enterprise")]
/// Helper function to collect cluster info from all clusters in a super cluster
async fn get_super_cluster_info(regions: &[String]) -> Result<ClusterInfoResponse, anyhow::Error> {
    let mut response = ClusterInfoResponse::default();

    // Get all clusters in the super cluster
    let clusters = match o2_enterprise::enterprise::super_cluster::search::get_cluster_nodes(
        "list_clusters_for_info",
        regions.to_vec(),
        vec![],
        Some(config::meta::cluster::RoleGroup::Interactive),
    )
    .await
    {
        Ok(nodes) => nodes,
        Err(e) => {
            log::error!("Failed to get super cluster nodes: {e}");
            return Ok(response); // Return empty response instead of failing
        }
    };

    log::info!(
        "Super cluster clusters: {:?}",
        clusters.iter().map(|c| c.get_name()).collect::<Vec<_>>()
    );

    // For each node in the super cluster
    let trace_id = config::ider::generate_trace_id();
    for cluster in clusters {
        let region = cluster.get_region();
        let cluster_name = cluster.get_cluster();

        // Fetch cluster info from this cluster node
        match openobserve_node::cluster_info::get_super_cluster_info(&trace_id, cluster).await {
            Ok(cluster_info_obj) => {
                response.add_cluster_info(cluster_info_obj, cluster_name.clone(), region.clone());
            }
            Err(e) => {
                log::error!("Failed to get cluster info from cluster {cluster_name}: {e:?}");
                // Return error
                return Err(anyhow::anyhow!("Failed to get cluster info: {e}"));
            }
        }
    }

    Ok(response)
}

/// The 400 body for an unrecognised pool, listed from `ALL_POOLS` so none is left out.
#[cfg(feature = "cloud")]
fn unknown_quota_pool_message(pool: &str) -> String {
    let expected = openobserve_core::trial_quota::TrialQuotaPool::ALL_POOLS
        .iter()
        .map(|pool| pool.key())
        .collect::<Vec<_>>()
        .join(", ");
    format!("unknown quota pool '{pool}' (expected one of: {expected})")
}

fn parse_top(query: &HashMap<String, String>) -> Result<Option<usize>, &'static str> {
    match query.get("top").map(|v| v.parse::<usize>()) {
        Some(Err(_)) => Err("'top' must be a non-negative integer; values are clamped to 1..20"),
        Some(Ok(n)) => Ok(Some(n)),
        None => Ok(None),
    }
}

fn parse_refresh(query: &HashMap<String, String>) -> bool {
    query
        .get("refresh")
        .is_some_and(|v| v.eq_ignore_ascii_case("true") || v == "1")
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use openobserve_core::overview;
    #[cfg(feature = "cloud")]
    use openobserve_core::trial_quota::TrialQuotaPool;

    #[cfg(feature = "cloud")]
    use super::*;

    fn q(key: &str, value: &str) -> HashMap<String, String> {
        HashMap::from([(key.to_string(), value.to_string())])
    }

    #[cfg(feature = "cloud")]
    #[tokio::test]
    async fn cloud_refuses_creating_an_org_for_a_service_account() {
        let req: OrgCreateRequest = serde_json::from_value(serde_json::json!({
            "name": "acme",
            "service_account": "jane@company.com",
        }))
        .unwrap();
        let caller = Headers(UserEmail {
            user_id: "eve@company.com".to_string(),
        });
        let resp = create_org(caller, Json(req)).await;
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
    }

    #[test]
    fn parse_top_handles_absent_invalid_and_numeric_values() {
        assert_eq!(super::parse_top(&HashMap::new()), Ok(None));
        assert!(super::parse_top(&q("top", "abc")).is_err());
        assert!(super::parse_top(&q("top", "-1")).is_err());
        let top_n = |v: &str| overview::normalize_top_n(super::parse_top(&q("top", v)).unwrap());
        assert_eq!(top_n("0"), 1);
        assert_eq!(top_n("7"), 7);
        assert_eq!(top_n("500"), 20);
        assert_eq!(overview::normalize_top_n(None), 5);
    }

    #[test]
    fn parse_refresh_accepts_only_true_or_one() {
        for v in ["true", "1", "TRUE"] {
            assert!(super::parse_refresh(&q("refresh", v)), "{v}");
        }
        for v in ["false", "0", "yes", ""] {
            assert!(!super::parse_refresh(&q("refresh", v)), "{v}");
        }
        assert!(!super::parse_refresh(&HashMap::new()));
    }

    /// The route accepts every key in `ALL_POOLS`, so a hand-written list leaves an admin who
    /// typos the pool they want reading a 400 that never names it.
    #[cfg(feature = "cloud")]
    #[test]
    fn the_unknown_pool_message_names_every_accepted_pool() {
        let message = unknown_quota_pool_message("synthetics_stpes");
        assert!(message.contains("synthetics_stpes"), "{message}");
        for pool in TrialQuotaPool::ALL_POOLS {
            assert!(
                message.contains(pool.key()),
                "`{}` is accepted by the route but missing from its own 400: {message}",
                pool.key(),
            );
            assert_eq!(
                TrialQuotaPool::from_key(pool.key()),
                Some(*pool),
                "the message lists a key the route would itself reject",
            );
        }
    }

    #[cfg(feature = "cloud")]
    #[test]
    fn paid_overage_api_only_accepts_the_cumulative_ai_feature() {
        assert_eq!(
            paid_overage_pool("ai_credits").unwrap(),
            TrialQuotaPool::AiCredits
        );
        assert_eq!(
            paid_overage_pool("synthetics_browser_steps")
                .unwrap_err()
                .status(),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            paid_overage_pool("ai_chat").unwrap_err().status(),
            StatusCode::BAD_REQUEST
        );
    }

    #[cfg(feature = "cloud")]
    #[test]
    fn paid_overage_update_payload_rejects_extra_fields() {
        assert!(
            serde_json::from_value::<PaidOverageUpdateRequest>(
                serde_json::json!({"enabled": true, "feature": "ai_chat"})
            )
            .is_err()
        );
    }

    fn join(org_id: &str, email: &str, role: config::meta::user::UserRole) {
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

    #[tokio::test]
    async fn cleanup_retry_is_root_or_an_admin_of_the_target_org() {
        use config::meta::user::UserRole;
        let (target, other) = ("retry-target-org", "retry-other-org");
        join(config::DEFAULT_ORG, "root@retry-rule.test", UserRole::Root);
        join(target, "admin@retry-rule.test", UserRole::Admin);
        join(target, "editor@retry-rule.test", UserRole::Editor);
        join(other, "other-admin@retry-rule.test", UserRole::Admin);
        assert!(super::may_retry_cleanup("root@retry-rule.test", target).await);
        assert!(super::may_retry_cleanup("admin@retry-rule.test", target).await);
        assert!(!super::may_retry_cleanup("editor@retry-rule.test", target).await);
        assert!(!super::may_retry_cleanup("other-admin@retry-rule.test", target).await);
    }

    #[cfg(feature = "cloud")]
    #[test]
    fn old_contract_routes_are_gone_only_while_sync_is_on() {
        assert_eq!(
            external_contract_gone(true).unwrap().status(),
            StatusCode::GONE
        );
        assert!(external_contract_gone(false).is_none());
    }

    #[cfg(feature = "cloud")]
    #[tokio::test]
    async fn contract_sync_routes_refuse_any_org_but_meta() {
        let sync = sync_org_contract(Path(("acme".to_string(), "target".to_string()))).await;
        assert_eq!(sync.status(), StatusCode::FORBIDDEN);
        let status = get_contract_sync_status(Path("acme".to_string())).await;
        assert_eq!(status.status(), StatusCode::FORBIDDEN);
        let invoices =
            list_org_contract_invoices(Path(("acme".to_string(), "target".to_string()))).await;
        assert_eq!(invoices.status(), StatusCode::FORBIDDEN);
        let resend = resend_org_contract_invoice(Path((
            "acme".to_string(),
            "target".to_string(),
            "CO-1-20261101T0000-day".to_string(),
        )))
        .await;
        assert_eq!(resend.status(), StatusCode::FORBIDDEN);
    }

    #[cfg(feature = "cloud")]
    #[tokio::test]
    async fn non_admin_cannot_change_paid_overage() {
        let response = set_paid_overage_status(
            Path(("missing-org".to_string(), "ai_credits".to_string())),
            Headers(UserEmail {
                user_id: "not-an-admin@example.invalid".to_string(),
            }),
            Json(PaidOverageUpdateRequest { enabled: true }),
        )
        .await;

        assert_eq!(response.status(), StatusCode::FORBIDDEN);
    }

    #[cfg(feature = "cloud")]
    fn overage_status(
        billing_status: openobserve_core::trial_quota::PaidOverageBillingStatus,
    ) -> openobserve_core::trial_quota::PaidOverageStatus {
        use openobserve_core::trial_quota::{PaidOverageOrganizationStatus, PaidOverageStatus};

        PaidOverageStatus {
            feature: "ai_credits".to_string(),
            organization: PaidOverageOrganizationStatus {
                org_id: "acme".to_string(),
                enabled: false,
                can_manage: true,
                enabled_by: None,
                disabled_by: None,
            },
            payer: None,
            effective: false,
            billing_status,
        }
    }

    #[cfg(feature = "cloud")]
    async fn body_of(response: Response) -> serde_json::Value {
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    #[cfg(feature = "cloud")]
    async fn add_member(org: &str, email: &str, role: config::meta::user::UserRole) {
        use config::meta::user::UserType;
        use infra::table::users::UserRecord;

        infra::table::users::add(UserRecord {
            email: email.to_string(),
            first_name: "Org".to_string(),
            last_name: "Lister".to_string(),
            password: String::new(),
            salt: String::new(),
            is_root: false,
            password_ext: None,
            user_type: UserType::Internal,
            created_at: 0,
            updated_at: 0,
            must_reset_password: false,
            password_reset_reason: None,
            flagged_at: None,
            password_updated_at: None,
        })
        .await
        .unwrap();
        infra::table::org_users::add(org, email, role, "lister-token", None)
            .await
            .unwrap();
    }

    #[cfg(feature = "cloud")]
    #[tokio::test]
    async fn revoke_is_stored_and_answered_when_the_status_read_fails() {
        let wrote = std::sync::atomic::AtomicBool::new(false);
        let response = apply_paid_overage_change(
            false,
            || async { Err(anyhow::anyhow!("billing database unavailable")) },
            || async {
                wrote.store(true, std::sync::atomic::Ordering::SeqCst);
                Ok(())
            },
        )
        .await;

        assert!(wrote.load(std::sync::atomic::Ordering::SeqCst));
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            body_of(response).await,
            serde_json::json!({ "effective": false })
        );
    }

    #[cfg(feature = "cloud")]
    #[tokio::test]
    async fn revoke_ignores_billing_status() {
        use openobserve_core::trial_quota::PaidOverageBillingStatus;

        let response = apply_paid_overage_change(
            false,
            || async {
                Ok(overage_status(
                    PaidOverageBillingStatus::SubscriptionRequired,
                ))
            },
            || async { Ok(()) },
        )
        .await;

        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(body_of(response).await["effective"], false);
    }

    #[cfg(feature = "cloud")]
    #[tokio::test]
    async fn enabling_still_fails_closed_on_a_degraded_status_read() {
        let wrote = std::sync::atomic::AtomicBool::new(false);
        let response = apply_paid_overage_change(
            true,
            || async { Err(anyhow::anyhow!("billing database unavailable")) },
            || async {
                wrote.store(true, std::sync::atomic::Ordering::SeqCst);
                Ok(())
            },
        )
        .await;

        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert!(!wrote.load(std::sync::atomic::Ordering::SeqCst));
    }

    #[cfg(feature = "cloud")]
    #[tokio::test]
    async fn enabling_an_ineligible_org_is_a_conflict() {
        use openobserve_core::trial_quota::PaidOverageBillingStatus;

        let response = apply_paid_overage_change(
            true,
            || async {
                Ok(overage_status(
                    PaidOverageBillingStatus::SubscriptionRequired,
                ))
            },
            || async { panic!("an ineligible org must not be enabled") },
        )
        .await;

        assert_eq!(response.status(), StatusCode::CONFLICT);
    }

    #[cfg(feature = "cloud")]
    #[tokio::test]
    async fn a_failed_revoke_write_is_still_reported() {
        let response = apply_paid_overage_change(
            false,
            || async {
                Ok(overage_status(
                    openobserve_core::trial_quota::PaidOverageBillingStatus::Eligible,
                ))
            },
            || async { Err(anyhow::anyhow!("write failed")) },
        )
        .await;

        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    }

    #[cfg(feature = "cloud")]
    #[tokio::test]
    async fn below_usage_is_a_typed_conflict_with_used_and_limit() {
        let response = below_usage(500, 400);

        assert_eq!(response.status(), StatusCode::CONFLICT);
        let body = body_of(response).await;
        assert_eq!(body["code"], "below_usage");
        assert_eq!(body["used"], 500);
        assert_eq!(body["limit"], 400);
        assert_eq!(body["retryable"], false);
        assert_eq!(body["action"], "none");
    }

    #[cfg(feature = "cloud")]
    #[test]
    fn usage_limit_force_defaults_to_false_for_old_clients() {
        let req: SetQuotaUsageLimitRequest =
            serde_json::from_value(serde_json::json!({"org_id": "acme", "limit": 10})).unwrap();
        assert!(!req.force);
        let req: SetQuotaUsageLimitRequest = serde_json::from_value(
            serde_json::json!({"org_id": "acme", "limit": 10, "force": true}),
        )
        .unwrap();
        assert!(req.force);
    }

    #[cfg(feature = "cloud")]
    async fn floor(
        limit: u64,
        force: bool,
        current_limit: u64,
        used: Result<u64, &'static str>,
    ) -> (Result<Option<u64>, Response>, bool) {
        let wrote = std::sync::atomic::AtomicBool::new(false);
        let result = apply_pool_limit(
            limit,
            force,
            current_limit,
            || async move { used.map_err(|e| anyhow::anyhow!(e)) },
            || async {
                wrote.store(true, std::sync::atomic::Ordering::SeqCst);
                Ok(())
            },
        )
        .await;
        (result, wrote.load(std::sync::atomic::Ordering::SeqCst))
    }

    #[cfg(feature = "cloud")]
    #[tokio::test]
    async fn a_limit_below_usage_without_force_is_refused_before_any_write() {
        let (result, wrote) = floor(400, false, 1000, Ok(500)).await;
        let body = body_of(result.unwrap_err()).await;
        assert_eq!(body["code"], "below_usage");
        assert!(!wrote);
    }

    #[cfg(feature = "cloud")]
    #[tokio::test]
    async fn a_forced_limit_below_usage_is_written_and_reported() {
        let (result, wrote) = floor(400, true, 1000, Ok(500)).await;
        assert_eq!(result.unwrap(), Some(500));
        assert!(wrote);
    }

    #[cfg(feature = "cloud")]
    #[tokio::test]
    async fn a_limit_equal_to_usage_is_accepted() {
        let (result, wrote) = floor(500, false, 1000, Ok(500)).await;
        assert_eq!(result.unwrap(), None);
        assert!(wrote);
    }

    #[cfg(feature = "cloud")]
    #[tokio::test]
    async fn a_raise_still_below_usage_is_accepted_without_reading_usage() {
        let (result, wrote) = floor(300, false, 100, Err("db down")).await;
        assert_eq!(result.unwrap(), None);
        assert!(wrote);
    }

    #[cfg(feature = "cloud")]
    #[tokio::test]
    async fn an_unreadable_usage_refuses_a_lowering_with_a_retryable_error() {
        let (result, wrote) = floor(400, false, 1000, Err("db down")).await;
        let response = result.unwrap_err();
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        let body = body_of(response).await;
        assert_eq!(body["code"], "authorization_unavailable");
        assert_eq!(body["retryable"], true);
        assert_eq!(body["action"], "retry");
        assert!(!wrote);
    }

    #[cfg(feature = "cloud")]
    #[tokio::test]
    async fn a_forced_limit_is_written_even_when_usage_is_unreadable() {
        let (result, wrote) = floor(400, true, 1000, Err("db down")).await;
        assert_eq!(result.unwrap(), None);
        assert!(wrote);
    }

    #[cfg(feature = "cloud")]
    #[tokio::test]
    async fn the_usage_limit_route_is_meta_only() {
        let response = set_quota_usage_limit(
            Path(("acme".to_string(), "ai_credits".to_string())),
            Headers(UserEmail {
                user_id: "admin@acme.io".to_string(),
            }),
            Json(SetQuotaUsageLimitRequest {
                org_id: "acme".to_string(),
                limit: 0,
                force: true,
            }),
        )
        .await;
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
    }

    #[cfg(feature = "cloud")]
    #[test]
    fn the_revoke_fallback_body_is_the_documented_variant() {
        let body =
            serde_json::to_value(PaidOverageUpdateResponse::Revoked { effective: false }).unwrap();
        assert_eq!(body, serde_json::json!({ "effective": false }));
        let schema =
            serde_json::to_value(<PaidOverageUpdateResponse as utoipa::PartialSchema>::schema())
                .unwrap();
        assert!(schema.get("oneOf").is_some(), "{schema}");
    }

    #[cfg(feature = "cloud")]
    #[tokio::test]
    async fn only_root_or_a_meta_member_lists_every_organization() {
        use common::infra::config::ORG_USERS;
        use config::meta::{organization::OrganizationType, user::UserRole};
        use infra::table::org_users::OrgUserRecord;

        for key in [
            "O2_STRIPE_SECRET_KEY",
            "O2_STRIPE_WEBHOOK_SECRET",
            "O2_AZURE_TENANT_ID",
            "O2_AZURE_CLIENT_ID",
            "O2_AZURE_CLIENT_SECRET",
        ] {
            // SAFETY: placeholders the Cloud config demands before it loads; no test reads them.
            unsafe { std::env::set_var(key, "test-placeholder") };
        }
        infra::db::create_table().await.unwrap();
        infra::db_init().await.unwrap();
        infra::table::migrate().await.unwrap();
        o2_enterprise::enterprise::cloud::migrate().await.unwrap();
        for org in [config::META_ORG_ID, "acme-lister"] {
            let _ = infra::table::organizations::add(org, org, OrganizationType::Custom).await;
        }
        let root = "org-list-root@example.com";
        let meta_member = "org-list-meta-viewer@example.com";
        let org_member = "org-list-acme-admin@example.com";
        ORG_USERS.insert(
            format!("{}/{root}", config::DEFAULT_ORG),
            OrgUserRecord {
                email: root.to_string(),
                org_id: config::DEFAULT_ORG.to_string(),
                role: UserRole::Root,
                token: String::new(),
                rum_token: None,
                created_at: 0,
                allow_static_token: true,
            },
        );
        add_member(config::META_ORG_ID, meta_member, UserRole::Viewer).await;
        add_member("acme-lister", org_member, UserRole::Admin).await;

        for (email, expected) in [
            (org_member, StatusCode::FORBIDDEN),
            (meta_member, StatusCode::OK),
            (root, StatusCode::OK),
        ] {
            let response = all_organizations(
                Headers(UserEmail {
                    user_id: email.to_string(),
                }),
                Path(config::META_ORG_ID.to_string()),
                Query(HashMap::new()),
            )
            .await;
            assert_eq!(response.status(), expected, "{email}");
        }
    }
}
