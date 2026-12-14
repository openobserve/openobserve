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

//! Instance-admin tools for SSO identity bindings: review, seed from Dex, allow one identity,
//! remap to another connector, and rename or reinstate one binding.

#[cfg(any(feature = "enterprise", test))]
use std::collections::{BTreeMap, HashSet};

use axum::{
    Json,
    extract::{Path, Query},
    response::Response,
};
use db::sso_binding::{BindMethod, Binding, BindingState, Identity, SubjectKind};
use openobserve_api_common::{auth::sso_binding::SeedRow, extractors::Headers};
use openobserve_core::auth::UserEmail;
use serde::{Deserialize, Serialize};
#[cfg(feature = "enterprise")]
use {
    crate::common::utils::jwt::DexSubject,
    config::{META_ORG_ID, meta::sso::ConnectorPolicies, utils::time::now_micros},
    db::{
        sso_binding::{EmailGuard, WriteOutcome},
        sso_lock::LockKey,
    },
    openobserve_api_common::auth::sso_binding::{
        SeedAccount, SeedHeld, SeedVerdict, build_identity, for_account, seed_verdict,
    },
    openobserve_core::{
        sign_in_methods::{UpdateOutcome, allow_identity, same_account, update_binding},
        sso_mail::{AddedHow, notify_method_added},
    },
};

use crate::common::meta::http::HttpResponse as MetaHttpResponse;

#[derive(Debug, Default, Deserialize, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
pub struct ListQuery {
    /// One of observed, seeded, bound, pending_remap, retired.
    pub state: Option<String>,
    pub email: Option<String>,
}

/// One binding as an admin reviews it, without its account and sign-up bookkeeping.
#[derive(Debug, Serialize, utoipa::ToSchema)]
pub struct BindingItem {
    /// The id `PUT /sso_bindings/{id}` takes; empty for a pending remap.
    pub id: String,
    #[serde(flatten)]
    pub identity: Identity,
    pub email: String,
    pub state: BindingState,
    pub subject_kind: SubjectKind,
    pub bind_method: BindMethod,
    /// For a pending remap, the connector whose bindings the confirming login retires.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remap_from: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

impl From<Binding> for BindingItem {
    fn from(binding: Binding) -> Self {
        Self {
            id: if binding.state == BindingState::PendingRemap {
                String::new()
            } else {
                binding.identity.id()
            },
            identity: binding.identity,
            email: binding.email,
            state: binding.state,
            subject_kind: binding.subject_kind,
            bind_method: binding.bind_method,
            remap_from: binding.remap_from,
            created_at: binding.created_at,
            updated_at: binding.updated_at,
        }
    }
}

#[derive(Debug, Deserialize, utoipa::ToSchema)]
pub struct SeedRequest {
    /// Microseconds; identities Dex last saw before it (the sweep) are skipped.
    pub cutoff: i64,
    pub rows: Vec<SeedRow>,
    /// Password accounts whose rows the seed may bind too; root is never seeded.
    #[serde(default)]
    pub password_accounts: Vec<String>,
}

#[derive(Debug, Deserialize, utoipa::ToSchema)]
pub struct AllowRequest {
    pub email: String,
    pub connector_id: String,
    /// The upstream user id the refused sign-in listed for the identity.
    pub subject: String,
}

#[derive(Debug, Default, Serialize, utoipa::ToSchema)]
pub struct SeedResponse {
    pub seeded: usize,
    pub skipped: std::collections::BTreeMap<String, usize>,
}

#[derive(Debug, Deserialize, utoipa::ToSchema)]
pub struct RemapRequest {
    pub to_connector: String,
    /// Without it, every SSO user that holds no binding gets a pending remap to `to_connector`.
    #[serde(default)]
    pub from_connector: Option<String>,
    #[serde(default)]
    pub emails: Vec<String>,
    #[serde(default)]
    pub all: bool,
    /// Only this org's SSO members.
    #[serde(default)]
    pub org: Option<String>,
    /// For a connector rename where the upstream IdP stays the same: bind the same subject now.
    #[serde(default)]
    pub keep_subject: bool,
}

#[derive(Debug, Default, Serialize, utoipa::ToSchema)]
pub struct RemapResponse {
    pub pending: usize,
    pub moved: usize,
    /// Named emails with no user account; nothing is written for them.
    pub no_account: usize,
    /// Emails whose account, or its bindings, changed since the remap selected them; skipped.
    pub account_changed: usize,
}

#[derive(Debug, Deserialize, utoipa::ToSchema)]
pub struct UpdateRequest {
    /// Moves the binding to this email.
    #[serde(default)]
    pub email: Option<String>,
    /// Binds a retired binding again, for example one a remap retired by mistake.
    #[serde(default)]
    pub reinstate: bool,
}

/// ListSsoBindings
#[utoipa::path(
    get,
    path = "/{org_id}/sso_bindings",
    context_path = "/api",
    tag = "Users",
    operation_id = "ListSsoBindings",
    summary = "List SSO identity bindings",
    description = "Lists which connector and upstream account each SSO email is bound to. Instance admins only, in `_meta`.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Must be _meta"), ListQuery),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Vec<BindingItem>),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Users", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
#[cfg_attr(not(feature = "enterprise"), allow(unused_variables))]
pub async fn list(
    Headers(user_email): Headers<UserEmail>,
    Path(org_id): Path<String>,
    Query(query): Query<ListQuery>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Some(refused) = refuse_non_admin(&org_id, &user_email.user_id) {
            return refused;
        }
        let rows = match db::sso_binding::list_all().await {
            Ok(rows) => rows,
            Err(e) => return MetaHttpResponse::internal_error(e),
        };
        let state = match query.state.as_deref().map(|state| {
            serde_json::from_value::<BindingState>(serde_json::Value::String(state.into()))
        }) {
            Some(Err(_)) => return MetaHttpResponse::bad_request("unknown binding state"),
            state => state.and_then(Result::ok),
        };
        let email = query.email.as_deref().map(db::sso_binding::normalize_email);
        let items: Vec<BindingItem> = rows
            .into_iter()
            .filter(|b| state.is_none_or(|state| b.state == state))
            .filter(|b| email.as_ref().is_none_or(|email| b.email == *email))
            .map(BindingItem::from)
            .collect();
        MetaHttpResponse::json(items)
    }
    #[cfg(not(feature = "enterprise"))]
    MetaHttpResponse::forbidden("Not supported")
}

/// SeedSsoBindings
#[utoipa::path(
    post,
    path = "/{org_id}/sso_bindings/seed",
    context_path = "/api",
    tag = "Users",
    operation_id = "SeedSsoBindings",
    summary = "Seed SSO identity bindings from Dex storage",
    description = "Imports identities Dex saw since the sweep cutoff, and last saw before this build first checked SSO bindings, as seeded bindings, so no other identity can bind first. Instance admins only.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Must be _meta")),
    request_body(content = SeedRequest, content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = SeedResponse),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
        (status = 500, description = "The time this build first checked SSO bindings is not recorded or could not be read; nothing was seeded", content_type = "application/json", body = Object),
        (status = 503, description = "Another change to the same account is running; try again", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Users", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
#[cfg_attr(not(feature = "enterprise"), allow(unused_variables))]
pub async fn seed(
    Headers(user_email): Headers<UserEmail>,
    Path(org_id): Path<String>,
    Json(body): Json<SeedRequest>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let response = async {
            if let Some(refused) = refuse_non_admin(&org_id, &user_email.user_id) {
                return refused;
            }
            let epoch = match seed_epoch(db::sso_binding::upgrade_epoch().await) {
                Ok(epoch) => epoch,
                Err(refused) => return refused,
            };
            let policies = o2_dex::config::connector_policy();
            let mut response = SeedResponse::default();
            let named: HashSet<String> = body
                .password_accounts
                .iter()
                .map(|email| db::sso_binding::normalize_email(email))
                .collect();
            for row in &body.rows {
                let email = db::sso_binding::normalize_email(&row.email);
                let seeded = seed_one(row, body.cutoff, epoch, &policies, named.contains(&email));
                match db::sso_lock::serialized(&[LockKey::Email(&email)], seeded).await {
                    Ok(SeedVerdict::Seed) => response.seeded += 1,
                    Ok(verdict) => {
                        *response.skipped.entry(format!("{verdict:?}")).or_default() += 1
                    }
                    Err(e) => return write_failed(e),
                }
            }
            MetaHttpResponse::json(response)
        }
        .await;
        audit_action(
            &user_email.user_id,
            "POST",
            "seed",
            response.status().as_u16(),
            None,
        )
        .await;
        response
    }
    #[cfg(not(feature = "enterprise"))]
    MetaHttpResponse::forbidden("Not supported")
}

/// RemapSsoBindings
#[utoipa::path(
    post,
    path = "/{org_id}/sso_bindings/remap",
    context_path = "/api",
    tag = "Users",
    operation_id = "RemapSsoBindings",
    summary = "Move SSO users to another connector",
    description = "Adds pending bindings to `to_connector`; each user's first sign-in through it confirms the binding and retires the old one, so nobody is locked out mid-move. Instance admins only.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Must be _meta")),
    request_body(content = RemapRequest, content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = RemapResponse),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
        (status = 503, description = "Another change to the same account is running; try again", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Users", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
#[cfg_attr(not(feature = "enterprise"), allow(unused_variables))]
pub async fn remap(
    Headers(user_email): Headers<UserEmail>,
    Path(org_id): Path<String>,
    Json(body): Json<RemapRequest>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let response = async {
            if let Some(refused) = refuse_non_admin(&org_id, &user_email.user_id) {
                return refused;
            }
            if body.emails.is_empty() && !body.all && body.org.is_none() {
                return MetaHttpResponse::bad_request("name emails or an organization, or set all");
            }
            if body.keep_subject && body.from_connector.is_none() {
                return MetaHttpResponse::bad_request("keep_subject needs from_connector");
            }
            match remap_bindings(&body).await {
                Ok(response) => MetaHttpResponse::json(response),
                Err(e) => write_failed(e),
            }
        }
        .await;
        audit_action(
            &user_email.user_id,
            "POST",
            "remap",
            response.status().as_u16(),
            None,
        )
        .await;
        response
    }
    #[cfg(not(feature = "enterprise"))]
    MetaHttpResponse::forbidden("Not supported")
}

/// UpdateSsoBinding
#[utoipa::path(
    put,
    path = "/{org_id}/sso_bindings/{id}",
    context_path = "/api",
    tag = "Users",
    operation_id = "UpdateSsoBinding",
    summary = "Rename or reinstate one SSO identity binding",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Must be _meta"),
        ("id" = String, Path, description = "Binding id from the list"),
    ),
    request_body(content = UpdateRequest, content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = MetaHttpResponse),
        (status = 400, description = "No user account has the email", content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
        (status = 404, description = "Not found", content_type = "application/json", body = Object),
        (status = 409, description = "The user account changed during the update", content_type = "application/json", body = Object),
        (status = 503, description = "Another change to the same account is running; try again", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Users", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
#[cfg_attr(not(feature = "enterprise"), allow(unused_variables))]
pub async fn update(
    Headers(user_email): Headers<UserEmail>,
    Path((org_id, id)): Path<(String, String)>,
    Json(body): Json<UpdateRequest>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let response = async {
            if let Some(refused) = refuse_non_admin(&org_id, &user_email.user_id) {
                return refused;
            }
            let Some(identity) = Identity::from_id(&id) else {
                return MetaHttpResponse::not_found("binding not found");
            };
            let from = match db::sso_binding::get_pair(&identity).await {
                Ok(Some((held, _))) => held.email,
                Ok(None) => return MetaHttpResponse::not_found("binding not found"),
                Err(e) => return MetaHttpResponse::internal_error(e),
            };
            let mut keys = vec![LockKey::Email(&from)];
            keys.extend(body.email.as_deref().map(LockKey::Email));
            let updated = update_binding(&identity, body.email.as_deref(), body.reinstate);
            match db::sso_lock::serialized(&keys, updated).await {
                Ok(UpdateOutcome::Updated(notify)) => {
                    if let Some(to) = notify {
                        notify_method_added(&to, &identity.connector_id, AddedHow::Admin, None);
                    }
                    MetaHttpResponse::ok("binding updated")
                }
                Ok(UpdateOutcome::NotFound) => MetaHttpResponse::not_found("binding not found"),
                Ok(UpdateOutcome::NoAccount) => {
                    MetaHttpResponse::bad_request("no user account has this email")
                }
                Ok(UpdateOutcome::AccountChanged) => {
                    MetaHttpResponse::conflict("the user account changed; try again")
                }
                Err(e) => write_failed(e),
            }
        }
        .await;
        audit_action(
            &user_email.user_id,
            "PUT",
            &id,
            response.status().as_u16(),
            None,
        )
        .await;
        response
    }
    #[cfg(not(feature = "enterprise"))]
    MetaHttpResponse::forbidden("Not supported")
}

/// AllowSsoIdentity
#[utoipa::path(
    post,
    path = "/{org_id}/sso_bindings/allow",
    context_path = "/api",
    tag = "Users",
    operation_id = "AllowSsoIdentity",
    summary = "Let one SSO identity sign in as an existing account",
    description = "Binds a connector's identity to the account with this email, such as a password account when no emailed link can be sent. The account keeps its password. Never root. Instance admins only.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Must be _meta")),
    request_body(content = AllowRequest, content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = MetaHttpResponse),
        (status = 400, description = "Bad request", content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
        (status = 404, description = "No account has this email", content_type = "application/json", body = Object),
        (status = 409, description = "The account or the identity changed or is held elsewhere", content_type = "application/json", body = Object),
        (status = 503, description = "Another change to the same account is running; try again", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Users", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
#[cfg_attr(not(feature = "enterprise"), allow(unused_variables))]
pub async fn allow(
    Headers(user_email): Headers<UserEmail>,
    Path(org_id): Path<String>,
    Json(body): Json<AllowRequest>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        use openobserve_core::sign_in_methods::ActionError;

        let email = db::sso_binding::normalize_email(&body.email);
        let target = format!("{email} through connector {}", body.connector_id);
        let response = async {
            if let Some(refused) = refuse_non_admin(&org_id, &user_email.user_id) {
                return refused;
            }
            let policies = o2_dex::config::connector_policy();
            let entry = policies.get(&body.connector_id);
            if !policies.is_empty() && entry.is_none() {
                return MetaHttpResponse::bad_request(
                    "the connector is not in the connector policy",
                );
            }
            let issuer =
                policies.issuer_for(&body.connector_id, &o2_dex::config::get_config().dex_url);
            let subject = DexSubject {
                user_id: body.subject.clone(),
                connector: body.connector_id.clone(),
            };
            let (identity, subject_kind) = build_identity(issuer, &subject, entry, &email);
            match allow_identity(&email, &identity, subject_kind).await {
                Ok(()) => MetaHttpResponse::ok("identity allowed"),
                Err(ActionError::BadRequest(msg)) => MetaHttpResponse::bad_request(msg),
                Err(ActionError::Forbidden) => MetaHttpResponse::forbidden("Not allowed"),
                Err(ActionError::NotFound) => {
                    MetaHttpResponse::not_found("no user account has this email")
                }
                Err(ActionError::Conflict) => {
                    MetaHttpResponse::conflict("the account or the identity changed; try again")
                }
                Err(ActionError::Busy) => write_failed(db::sso_lock::WritersBusy.into()),
                Err(ActionError::Internal(e)) => MetaHttpResponse::internal_error(e),
            }
        }
        .await;
        audit_action(
            &user_email.user_id,
            "POST",
            "allow",
            response.status().as_u16(),
            Some(target),
        )
        .await;
        response
    }
    #[cfg(not(feature = "enterprise"))]
    MetaHttpResponse::forbidden("Not supported")
}

/// RepublishSsoBindings
#[utoipa::path(
    post,
    path = "/{org_id}/sso_bindings/republish",
    context_path = "/api",
    tag = "Users",
    operation_id = "RepublishSsoBindings",
    summary = "Resend this region's SSO bindings to the other regions",
    description = "Sends this region's SSO bindings, email records, tombstones and domain owners to the other regions of the super cluster. Each region applies them by version, so running it again changes nothing. Run it in each region once every region is upgraded. Instance admins only.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Must be _meta")),
    responses(
        (status = 200, description = "What was sent", content_type = "application/json", body = db::sso_resync::Republished),
        (status = 400, description = "The super cluster is not enabled", content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
        (status = 503, description = "Another change to the same account is running; try again", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Users", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
#[cfg_attr(not(feature = "enterprise"), allow(unused_variables))]
pub async fn republish(
    Headers(user_email): Headers<UserEmail>,
    Path(org_id): Path<String>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let response = async {
            if let Some(refused) = refuse_non_admin(&org_id, &user_email.user_id) {
                return refused;
            }
            if !db::sso_outbox::enabled() {
                return MetaHttpResponse::bad_request("The super cluster is not enabled");
            }
            match db::sso_resync::republish().await {
                Ok(sent) => MetaHttpResponse::json(sent),
                Err(e) => write_failed(e),
            }
        }
        .await;
        audit_action(
            &user_email.user_id,
            "POST",
            "republish",
            response.status().as_u16(),
            None,
        )
        .await;
        response
    }
    #[cfg(not(feature = "enterprise"))]
    MetaHttpResponse::forbidden("Not supported")
}

/// Root on self-hosted, a `_meta` admin on Cloud; the route permission checks `_meta` first.
#[cfg(feature = "enterprise")]
fn refuse_non_admin(org_id: &str, email: &str) -> Option<Response> {
    let admin = org_id == META_ORG_ID
        && (db::user::is_root_user(email)
            || cfg!(feature = "cloud")
                && db::org_users::get_cached_user_org(META_ORG_ID, email).is_some_and(|user| {
                    matches!(
                        user.role,
                        config::meta::user::UserRole::Admin | config::meta::user::UserRole::Root
                    )
                }));
    (!admin).then(|| MetaHttpResponse::forbidden("Not allowed"))
}

/// A writer lock that stayed taken is retryable; anything else is a server error.
#[cfg(feature = "enterprise")]
fn write_failed(e: anyhow::Error) -> Response {
    if e.is::<db::sso_lock::WritersBusy>() {
        MetaHttpResponse::service_unavailable(e)
    } else {
        MetaHttpResponse::internal_error(e)
    }
}

/// The epoch every seed row is judged by; without one nothing is seeded, since no row could be
/// told apart from an identity seen after the upgrade.
#[cfg(any(feature = "enterprise", test))]
fn seed_epoch(read: anyhow::Result<Option<i64>>) -> Result<i64, Response> {
    match read {
        Ok(Some(epoch)) => Ok(epoch),
        Ok(None) => Err(MetaHttpResponse::internal_error(
            "The time this build first checked SSO bindings is not recorded, so nothing was seeded; restart a node to record it, then try again",
        )),
        Err(e) => Err(MetaHttpResponse::internal_error(format!(
            "Reading the time this build first checked SSO bindings failed, so nothing was seeded: {e}"
        ))),
    }
}

#[cfg(feature = "enterprise")]
async fn seed_one(
    row: &SeedRow,
    cutoff: i64,
    epoch: i64,
    policies: &ConnectorPolicies,
    named: bool,
) -> anyhow::Result<SeedVerdict> {
    let email = db::sso_binding::normalize_email(&row.email);
    // The row id first: the identity is judged against it, and it is re-read before the write.
    let Some(account_id) = infra::table::users::get_id_by_email(&email).await? else {
        return Ok(SeedVerdict::NotExternalUser);
    };
    let issuer = policies.issuer_for(&row.connector_id, &o2_dex::config::get_config().dex_url);
    let subject = DexSubject {
        user_id: row.subject.clone(),
        connector: row.connector_id.clone(),
    };
    let entry = policies.get(&row.connector_id);
    let (identity, subject_kind) = build_identity(issuer, &subject, entry, &email);
    let account = db::user::get_user_record(&email).await.ok().map(|user| {
        let is_root = user.is_root || db::user::is_root_user(&email);
        SeedAccount::of(user.user_type.is_external(), is_root, named)
    });
    let pair = db::sso_binding::get_pair(&identity).await?;
    let current = db::sso_binding::load(&email).await?;
    let held = SeedHeld {
        identity: &identity,
        pair_owner: pair.as_ref().map(|(b, _)| b),
        email_bindings: &current,
        epoch,
    };
    let verdict = seed_verdict(row, cutoff, policies, account, &account_id, &held);
    if verdict != SeedVerdict::Seed {
        return Ok(verdict);
    }
    let now = now_micros();
    let binding = Binding {
        identity,
        email,
        state: BindingState::Seeded,
        subject_kind,
        bind_method: BindMethod::Seed,
        remap_from: None,
        sign_up_token: None,
        account_key: None,
        row_region: None,
        rows: Default::default(),
        first: false,
        moved_to: None,
        retired_at: None,
        account_id: Some(account_id),
        created_at: now,
        updated_at: now,
    };
    if !same_account(&binding).await? {
        return Ok(SeedVerdict::AccountChanged);
    }
    let revision = pair.map(|(_, rev)| rev);
    Ok(
        match db::sso_binding::commit(&binding, revision, EmailGuard::Latest).await? {
            WriteOutcome::Written => SeedVerdict::Seed,
            WriteOutcome::Changed => SeedVerdict::Conflict,
        },
    )
}

#[cfg(feature = "enterprise")]
async fn remap_bindings(body: &RemapRequest) -> anyhow::Result<RemapResponse> {
    let policies = o2_dex::config::connector_policy();
    let issuer = policies.issuer_for(&body.to_connector, &o2_dex::config::get_config().dex_url);
    let all = db::sso_binding::list_all().await?;
    let mut by_email: BTreeMap<String, Vec<Binding>> = BTreeMap::new();
    for binding in all {
        by_email
            .entry(binding.email.clone())
            .or_default()
            .push(binding);
    }
    let sso_users: Vec<String> = db::user::list_users(None)
        .await?
        .into_iter()
        .filter(|user| user.user_type.is_external())
        .map(|user| db::sso_binding::normalize_email(&user.email))
        .collect();
    let org_members = match &body.org {
        Some(org) => Some(
            db::org_users::list_users_by_org(org)
                .await?
                .into_iter()
                .map(|member| db::sso_binding::normalize_email(&member.email))
                .collect::<HashSet<_>>(),
        ),
        None => None,
    };
    let targets = select_remap_targets(body, &by_email, &sso_users, org_members.as_ref());
    let mut response = RemapResponse::default();
    for email in targets {
        let remapped = remap_one(body, &issuer, &email, &mut response);
        db::sso_lock::serialized(&[LockKey::Email(&email)], remapped).await?;
    }
    Ok(response)
}

/// Remaps one email against its row id, read first and re-read before each write; a changed
/// row skips the email.
#[cfg(feature = "enterprise")]
async fn remap_one(
    body: &RemapRequest,
    issuer: &str,
    email: &str,
    response: &mut RemapResponse,
) -> anyhow::Result<()> {
    let Some(account) = infra::table::users::get_id_by_email(email).await? else {
        response.no_account += 1;
        return Ok(());
    };
    let held = for_account(db::sso_binding::load(email).await?, &account).bindings;
    let now = now_micros();
    let fresh = |identity, state, subject_kind| Binding {
        identity,
        email: email.to_string(),
        state,
        subject_kind,
        bind_method: BindMethod::Admin,
        remap_from: body.from_connector.clone(),
        sign_up_token: None,
        account_key: None,
        row_region: None,
        rows: Default::default(),
        first: false,
        moved_to: None,
        retired_at: None,
        account_id: Some(account.clone()),
        created_at: now,
        updated_at: now,
    };
    // Selected by bindings, the email must still hold them for this row, read first and again
    // just before the write.
    let by_source = body.emails.is_empty();
    let from = body.from_connector.as_deref();
    if by_source && !source_holds(&held, from) {
        response.account_changed += 1;
        return Ok(());
    }
    if !body.keep_subject {
        let pending = fresh(
            Identity {
                issuer: issuer.to_string(),
                connector_id: body.to_connector.clone(),
                subject: String::new(),
            },
            BindingState::PendingRemap,
            SubjectKind::Awaiting,
        );
        let still = !by_source
            || source_holds(
                &for_account(db::sso_binding::load(email).await?, &account).bindings,
                from,
            );
        if !still || !same_account(&pending).await? {
            response.account_changed += 1;
            return Ok(());
        }
        db::sso_binding::put_pending(pending).await?;
        response.pending += 1;
        return Ok(());
    }
    let from = from.unwrap_or_default();
    for old in held
        .iter()
        .filter(|b| b.state.is_live() && b.identity.connector_id == from)
    {
        let identity = Identity {
            issuer: issuer.to_string(),
            connector_id: body.to_connector.clone(),
            subject: old.identity.subject.clone(),
        };
        let moved = Binding {
            remap_from: None,
            ..fresh(identity, BindingState::Bound, old.subject_kind)
        };
        if !same_account(&moved).await? {
            response.account_changed += 1;
            return Ok(());
        }
        if db::sso_binding::move_pair(old, &moved).await? {
            response.moved += 1;
        }
    }
    Ok(())
}

/// The emails a remap moves: the named ones, or the SSO users (of `org`, when given) holding a
/// live binding through `from_connector`, or no live binding (retired and pending are not).
#[cfg(any(feature = "enterprise", test))]
fn select_remap_targets(
    body: &RemapRequest,
    by_email: &BTreeMap<String, Vec<Binding>>,
    sso_users: &[String],
    org_members: Option<&HashSet<String>>,
) -> Vec<String> {
    if !body.emails.is_empty() {
        return body
            .emails
            .iter()
            .map(|email| db::sso_binding::normalize_email(email))
            .collect();
    }
    sso_users
        .iter()
        .filter(|email| org_members.is_none_or(|members| members.contains(*email)))
        .filter(|email| {
            let held = by_email.get(*email).map_or(&[][..], Vec::as_slice);
            source_holds(held, body.from_connector.as_deref())
        })
        .cloned()
        .collect()
}

/// Whether bindings still hold what a remap selects by: a live one through `from`, or with no
/// `from`, no live one.
#[cfg(any(feature = "enterprise", test))]
fn source_holds(held: &[Binding], from: Option<&str>) -> bool {
    let mut live = held.iter().filter(|b| b.state.is_live());
    match from {
        Some(from) => live.any(|b| b.identity.connector_id == from),
        None => live.next().is_none(),
    }
}

/// The route's only audit row: the router skips these writes, so every outcome is recorded here.
#[cfg(feature = "enterprise")]
async fn audit_action(
    user_email: &str,
    method: &str,
    action: &str,
    code: u16,
    target: Option<String>,
) {
    use o2_enterprise::enterprise::common::auditor::{AuditMessage, Protocol, ResponseMeta};

    audit::audit(AuditMessage {
        login_ip: None,
        user_agent: None,
        user_email: user_email.to_string(),
        org_id: META_ORG_ID.to_string(),
        _timestamp: now_micros(),
        protocol: Protocol::Http,
        response_meta: ResponseMeta {
            http_method: method.to_string(),
            http_path: format!(
                "/api/{META_ORG_ID}/sso_bindings/{}",
                openobserve_core::sign_in_methods::audit_value(action)
            ),
            http_body: String::new(),
            http_query_params: String::new(),
            http_response_code: code,
            error_msg: None,
            trace_id: None,
        },
        delegated: None,
        fleet_id: None,
        target,
        v2: Default::default(),
    })
    .await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_seed_with_no_upgrade_epoch_seeds_nothing() {
        for (name, read, want) in [
            ("recorded", Ok(Some(7)), Ok(7)),
            ("never recorded", Ok(None), Err(500)),
            (
                "unreadable",
                Err(anyhow::anyhow!("meta store down")),
                Err(500),
            ),
        ] {
            let got = seed_epoch(read).map_err(|refused| refused.status().as_u16());
            assert_eq!(got, want, "{name}");
        }
    }

    #[test]
    fn a_remap_moves_only_the_selected_users() {
        let binding = |email: &str, connector: &str| Binding {
            identity: Identity {
                issuer: format!("dex:x#{connector}"),
                connector_id: connector.into(),
                subject: email.into(),
            },
            email: email.into(),
            state: BindingState::Bound,
            subject_kind: SubjectKind::Upstream,
            bind_method: BindMethod::SignUp,
            remap_from: None,
            sign_up_token: None,
            account_key: None,
            row_region: None,
            rows: Default::default(),
            first: false,
            moved_to: None,
            retired_at: None,
            account_id: None,
            created_at: 1,
            updated_at: 1,
        };
        let mut by_email: BTreeMap<String, Vec<Binding>> = ["a@x.io", "b@x.io"]
            .into_iter()
            .map(|email| (email.to_string(), vec![binding(email, "corp-oidc")]))
            .collect();
        let retired = Binding {
            state: BindingState::Retired,
            ..binding("e@x.io", "corp-oidc")
        };
        by_email.insert("e@x.io".into(), vec![retired]);
        let sso_users: Vec<String> = ["a@x.io", "b@x.io", "c@x.io", "d@x.io", "e@x.io"]
            .into_iter()
            .map(String::from)
            .collect();
        let acme: HashSet<String> = ["a@x.io", "c@x.io"].into_iter().map(String::from).collect();
        let request = |emails: &[&str], all, org: Option<&str>, from: Option<&str>| RemapRequest {
            to_connector: "google".into(),
            from_connector: from.map(String::from),
            emails: emails.iter().map(|e| e.to_string()).collect(),
            all,
            org: org.map(String::from),
            keep_subject: false,
        };
        for (name, body, want) in [
            (
                "named emails",
                request(&["B@x.io"], false, None, None),
                vec!["b@x.io"],
            ),
            (
                "all, from corp-oidc: live only, retired skipped",
                request(&[], true, None, Some("corp-oidc")),
                vec!["a@x.io", "b@x.io"],
            ),
            (
                "all, unbound: absent and retired only",
                request(&[], true, None, None),
                vec!["c@x.io", "d@x.io", "e@x.io"],
            ),
            (
                "org, from corp-oidc",
                request(&[], false, Some("acme"), Some("corp-oidc")),
                vec!["a@x.io"],
            ),
            (
                "org, unbound",
                request(&[], false, Some("acme"), None),
                vec!["c@x.io"],
            ),
        ] {
            let members = body.org.as_ref().map(|_| &acme);
            assert_eq!(
                select_remap_targets(&body, &by_email, &sso_users, members),
                want,
                "{name}"
            );
        }

        // Re-checked for the email's current row, a source left by a deleted row is gone.
        let made_for = |account: &str| Binding {
            account_id: Some(account.into()),
            ..binding("a@x.io", "corp-oidc")
        };
        let for_row = |held: Binding| {
            let cached = db::sso_binding::CachedBindings {
                bindings: vec![held],
                ..Default::default()
            };
            openobserve_api_common::auth::sso_binding::for_account(cached, "acct").bindings
        };
        for (name, held, from, want) in [
            (
                "source live for this row",
                made_for("acct"),
                Some("corp-oidc"),
                true,
            ),
            (
                "source of a deleted row",
                made_for("gone"),
                Some("corp-oidc"),
                false,
            ),
            (
                "unbound but for a deleted row",
                made_for("gone"),
                None,
                true,
            ),
        ] {
            assert_eq!(source_holds(&for_row(held), from), want, "{name}");
        }

        let listed = serde_json::to_value(BindingItem::from(Binding {
            sign_up_token: Some("token-hash".into()),
            account_key: Some("key".into()),
            account_id: Some("acct".into()),
            row_region: Some("r1".into()),
            ..binding("a@x.io", "corp-oidc")
        }))
        .unwrap();
        for internal in [
            "sign_up_token",
            "account_key",
            "account_id",
            "row_region",
            "rows",
        ] {
            assert!(
                listed.get(internal).is_none(),
                "the list leaves out {internal}"
            );
        }
        assert!(!listed.to_string().contains("token-hash"), "{listed}");
        assert_eq!(listed["id"], binding("a@x.io", "corp-oidc").identity.id());
    }
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn only_an_instance_admin_passes_the_sso_bindings_check() {
        use axum::http::StatusCode;
        use common::infra::config::{ORG_USERS, USERS};
        use config::meta::user::{UserRole, UserType};
        use infra::table::{org_users::OrgUserRecord, users::UserRecord};

        for (org, email, role) in [
            (config::DEFAULT_ORG, "sb-root@x.io", UserRole::Root),
            (META_ORG_ID, "sb-meta-admin@x.io", UserRole::Admin),
            (META_ORG_ID, "sb-meta-editor@x.io", UserRole::Editor),
            ("acme", "sb-acme-admin@x.io", UserRole::Admin),
        ] {
            USERS.insert(
                email.into(),
                UserRecord {
                    email: email.into(),
                    first_name: String::new(),
                    last_name: String::new(),
                    password: String::new(),
                    salt: String::new(),
                    is_root: role == UserRole::Root,
                    password_ext: None,
                    user_type: UserType::Internal,
                    created_at: 0,
                    updated_at: 0,
                    must_reset_password: false,
                    password_reset_reason: None,
                    flagged_at: None,
                    password_updated_at: None,
                },
            );
            ORG_USERS.insert(
                format!("{org}/{email}"),
                OrgUserRecord {
                    role,
                    token: String::new(),
                    rum_token: None,
                    org_id: org.into(),
                    email: email.into(),
                    created_at: 0,
                    allow_static_token: true,
                },
            );
        }
        for (org, email, passes) in [
            (META_ORG_ID, "sb-root@x.io", true),
            (META_ORG_ID, "sb-meta-admin@x.io", cfg!(feature = "cloud")),
            (META_ORG_ID, "sb-meta-editor@x.io", false),
            (META_ORG_ID, "sb-acme-admin@x.io", false),
            ("acme", "sb-acme-admin@x.io", false),
        ] {
            assert_eq!(
                refuse_non_admin(org, email).is_none(),
                passes,
                "{org} {email}"
            );
            if passes {
                continue;
            }
            // Each handler refuses before its first read, write or audit, so 403 is all it can
            // answer.
            let user = || {
                Headers(UserEmail {
                    user_id: email.into(),
                })
            };
            let path = || Path(org.to_string());
            let responses = [
                list(user(), path(), Query(ListQuery::default())).await,
                seed(
                    user(),
                    path(),
                    Json(SeedRequest {
                        cutoff: 0,
                        rows: vec![],
                        password_accounts: vec![],
                    }),
                )
                .await,
                allow(
                    user(),
                    path(),
                    Json(AllowRequest {
                        email: email.into(),
                        connector_id: "corp-oidc".into(),
                        subject: "s".into(),
                    }),
                )
                .await,
                remap(
                    user(),
                    path(),
                    Json(RemapRequest {
                        to_connector: "google".into(),
                        from_connector: None,
                        emails: vec![],
                        all: true,
                        org: None,
                        keep_subject: false,
                    }),
                )
                .await,
                update(
                    user(),
                    Path((org.to_string(), "id".into())),
                    Json(UpdateRequest {
                        email: None,
                        reinstate: true,
                    }),
                )
                .await,
                republish(user(), path()).await,
            ];
            for (route, response) in ["list", "seed", "allow", "remap", "update", "republish"]
                .into_iter()
                .zip(responses)
            {
                assert_eq!(
                    response.status(),
                    StatusCode::FORBIDDEN,
                    "{route} {org} {email}"
                );
            }
        }
    }
}
