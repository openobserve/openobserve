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

use common::meta::stream::Stream;
use config::{
    DEFAULT_ORG, META_ORG_ID, ider,
    meta::{
        alerts::alert::ListAlertsParams,
        pipeline::components::PipelineSource,
        self_reporting::usage,
        stream::StreamType,
        user::{UserOrg, UserRole},
    },
    utils::{json, rand::generate_random_string, time},
};
use db::{self, org_users, user::is_root_user};
use infra::table::{self, org_users::UserOrgExpandedRecord};
#[cfg(feature = "enterprise")]
use o2_openfga::config::get_config as get_openfga_config;
use stream::get_streams;
#[cfg(feature = "cloud")]
use {
    chrono::{Duration, Utc},
    common::meta::organization::{
        OrganizationInviteResponse, OrganizationInviteResponseData, OrganizationInviteUserRecord,
        OrganizationInvites,
    },
    config::get_config,
    lettre::{Message, message::SinglePart},
    o2_enterprise::enterprise::cloud::{
        InvitationRecord, OrgInviteStatus, billing_group::add_as_billing_member,
        billings::get_billing_by_org_id, org_invites,
    },
};
#[cfg(any(feature = "cloud", test))]
use {
    common::meta::organization::{InviteeResult, InviteeStatus, NotInvitedReason},
    std::collections::{HashMap, HashSet},
};

#[cfg(feature = "cloud")]
use super::self_reporting::cloud_events::{CloudEvent, EventType, enqueue_cloud_event};
use crate::{
    auth::{delete_org_tuples, save_org_tuples},
    common::{
        infra::config::ORG_USERS,
        meta::organization::{
            AlertSummary, CUSTOM, IngestionPasscode, IngestionTokensContainer, OrgSummary,
            Organization, PipelineSummary, RumIngestionToken, StreamSummary, TriggerStatus,
            TriggerStatusSearchResult,
        },
    },
    ingestion::feature_writer::{FeatureWriter, SYSTEM_CREATOR},
    ingestion_tokens, self_reporting,
    users::{add_admin_to_org, create_service_account_if_not_exists},
};

const MASKED_TOKEN: &str = "NOT_AVAILABLE";
// API version and public dashboard route prefixes: such an org id makes `/api/<id>/` ambiguous.
/// Org ids that auto-provisioning refuses. A static `/api/<segment>/` route wins over
/// `/api/{org_id}/...` in the router, so an org with one of these names would reach the
/// static handler instead of its own API. The router
/// tests `static_api_prefixes_are_reserved_org_ids` and
/// `nested_static_segments_are_reserved_org_ids` keep this list in step with the routes.
pub const RESERVED_ORG_IDS: [&str; 8] = [
    "v1",
    "v2",
    "v3",
    "invites",
    "public",
    "public_dashboards",
    "slack",
    "status_pages_public",
];
#[cfg(feature = "cloud")]
const INVITE_ROLE_REFUSED: &str = "Invitations can grant Admin, Editor, Viewer or User";
#[cfg(any(feature = "cloud", test))]
const INVITE_NO_LONGER_VALID: &str = "This invitation is no longer valid";
/// The one answer for an unknown token, another account's token and an expired invitation.
pub const INVITE_REFUSED: &str =
    "This invitation can't be used. Ask an admin of the organization to invite you again.";

/// An invitation refused with [`INVITE_REFUSED`]; the reason travels only as context for the log.
#[derive(Debug)]
pub struct InviteRefused;

impl std::fmt::Display for InviteRefused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(INVITE_REFUSED)
    }
}

impl std::error::Error for InviteRefused {}

/// The org's row or its publish to the other regions failed, which a retry may get past.
#[derive(Debug, thiserror::Error)]
#[error("Error creating org: {0}")]
pub struct OrgNotSaved(anyhow::Error);

/// What a cloud login does with a user's orgs once the orgs every gate refuses are dropped.
#[cfg(any(feature = "cloud", test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LoginOrgs {
    UseUsable,
    AwaitInvites,
    RefuseBlocked,
    CreateDefault,
}

/// An invitation a domain join may take its role from, as the invite store holds it.
#[cfg(any(feature = "cloud", test))]
#[derive(Clone)]
pub struct JoinInvite {
    pub org_id: String,
    pub token: String,
    pub role: String,
    pub pending: bool,
    /// Accepted by this email already: a claim that landed before its join did.
    pub accepted: bool,
    pub expires_at: i64,
}

/// How a domain join treats one mapped org.
#[cfg(any(feature = "cloud", test))]
#[derive(Debug, PartialEq, Eq)]
pub enum DomainJoin {
    /// Joins with the invite's role, the invite claimed as accepted; a failed join reopens it.
    Invited(UserRole, String),
    /// Joins with the mapping role, then deletes the invites to the org it read, never a newer one.
    Mapped(UserRole, Vec<String>),
    /// Not through the bound method, with a usable invite pending: only accepting it joins.
    Skip,
}

/// What one batch sends each invitee it emails.
#[cfg(feature = "cloud")]
struct SentInvite<'a> {
    org: &'a Organization,
    inviter: &'a str,
    role: UserRole,
    expires_at: i64,
}

/// Checks if a service account token should be masked
/// Returns true if:
/// - The service account has allow_static_token set to false
/// - This prevents exposure of tokens that should only be used via assume_service_account API
fn should_mask_token(org_id: Option<&str>, user_email: &str) -> bool {
    // Check if this user has allow_static_token flag set to false in the requesting org
    if let Some(org) = org_id {
        let key = format!("{}/{}", org, user_email);
        if let Some(user_record) = ORG_USERS.get(&key) {
            return !user_record.allow_static_token;
        }
    }

    false
}

/// Masks a token if necessary based on org context
fn mask_token_if_needed(token: String, org_id: Option<&str>, user_email: &str) -> String {
    if should_mask_token(org_id, user_email) {
        MASKED_TOKEN.to_string()
    } else {
        token
    }
}

#[cfg(feature = "enterprise")]
/// Wrapper function to call o2-enterprise's tenant admin role creation logic
async fn create_and_assign_tenant_admin_role(
    org_id: &str,
    service_account_email: &str,
) -> Result<(), anyhow::Error> {
    o2_openfga::authorizer::roles::create_and_assign_tenant_admin_role(
        org_id,
        service_account_email,
    )
    .await
}

#[cfg(feature = "enterprise")]
/// Wrapper function to create and assign the system-managed SRE read-only role.
async fn create_and_assign_sre_readonly_role(
    org_id: &str,
    service_account_email: &str,
) -> Result<(), anyhow::Error> {
    o2_openfga::authorizer::roles::create_and_assign_sre_readonly_role(
        org_id,
        service_account_email,
    )
    .await
}

fn summarize_streams(org_id: &str, streams: &[Stream]) -> (StreamSummary, bool) {
    let mut stream_summary = StreamSummary::default();
    let mut has_trigger_stream = false;
    for stream in streams.iter() {
        if stream.name == usage::TRIGGERS_STREAM {
            has_trigger_stream = true;
        }
        if !stream.stream_type.eq(&StreamType::Index)
            && !stream.stream_type.eq(&StreamType::Metadata)
        {
            stream_summary.num_streams += 1;
            if usage::is_user_data_stream(org_id, &stream.name, stream.stream_type) {
                stream_summary.num_user_streams += 1;
            }
            stream_summary.total_records += stream.stats.doc_num;
            stream_summary.total_storage_size += stream.stats.storage_size;
            stream_summary.total_compressed_size += stream.stats.compressed_size;
            stream_summary.total_index_size += stream.stats.index_size;
            stream_summary.total_mindex_size += stream.stats.mindex_size;
        }
    }
    (stream_summary, has_trigger_stream)
}

pub async fn get_summary(org_id: &str) -> OrgSummary {
    let streams = get_streams(org_id, None, false, None).await;
    let (stream_summary, has_trigger_stream) = summarize_streams(org_id, &streams);

    let trigger_status_results = if !has_trigger_stream {
        vec![]
    } else {
        let sql = format!(
            "SELECT module, status FROM {} WHERE org = '{}' GROUP BY module, status, key",
            usage::TRIGGERS_STREAM,
            org_id
        );
        let end_time = time::now_micros();
        let start_time = end_time - time::second_micros(900); // 15 mins
        self_reporting::search::get_usage(sql, start_time, end_time, false)
            .await
            .unwrap_or_default()
            .into_iter()
            .filter_map(|v| json::from_value::<TriggerStatusSearchResult>(v).ok())
            .collect::<Vec<_>>()
    };

    let pipelines = super::pipeline::list_user_pipelines(org_id, None)
        .await
        .unwrap_or_default();
    let pipeline_summary = PipelineSummary {
        num_realtime: pipelines
            .iter()
            .filter(|p| matches!(p.source, PipelineSource::Realtime(_)))
            .count() as i64,
        num_scheduled: pipelines
            .iter()
            .filter(|p| matches!(p.source, PipelineSource::Scheduled(_)))
            .count() as i64,
        trigger_status: TriggerStatus::from_search_results(
            &trigger_status_results,
            usage::TriggerDataType::DerivedStream,
        ),
    };

    let alerts = super::alerts::alert::list_with_folders_db(ListAlertsParams::new(org_id))
        .await
        .unwrap_or_default();
    let alert_summary = AlertSummary {
        num_realtime: alerts.iter().filter(|(_, a)| a.is_real_time).count() as i64,
        num_scheduled: alerts.iter().filter(|(_, a)| !a.is_real_time).count() as i64,
        trigger_status: TriggerStatus::from_search_results(
            &trigger_status_results,
            usage::TriggerDataType::Alert,
        ),
    };

    let functions = db::functions::list(org_id).await.unwrap_or_default();

    OrgSummary {
        streams: stream_summary,
        pipelines: pipeline_summary,
        alerts: alert_summary,
        total_functions: functions.len() as i64,
        total_dashboards: db::dashboards::list_by_org(org_id).len() as i64,
    }
}

pub async fn get_passcode(
    org_id: Option<&str>,
    user_id: &str,
) -> Result<IngestionPasscode, anyhow::Error> {
    get_passcode_inner(org_id, user_id, false).await
}

async fn get_passcode_inner(
    org_id: Option<&str>,
    user_id: &str,
    is_service_account: bool,
) -> Result<IngestionPasscode, anyhow::Error> {
    let lookup_org_id = org_id.unwrap_or(DEFAULT_ORG);

    // The org-wide "default" ingestion token is only the right answer for the
    // org ingestion passcode — never for a service account, which must return
    // its own per-account token.
    if !is_service_account {
        let default_org_token = db::org_ingestion_tokens::get_by_name(lookup_org_id, "default")
            .await
            .ok()
            .flatten();
        // Try default org ingestion token first — returns actual unmasked value
        if should_use_org_ingestion_token(is_service_account, default_org_token.is_some())
            && let Some(token_record) = default_org_token
        {
            return Ok(IngestionPasscode {
                user: user_id.to_string(),
                passcode: token_record.token,
            });
        }
    }

    // Fall back to existing user token lookup
    let Ok(Some(user)) = db::user::get(org_id, user_id).await else {
        return Err(anyhow::Error::msg("User not found"));
    };
    if user.role.eq(&UserRole::ServiceAccount) && user.is_external {
        return Err(anyhow::Error::msg(
            "Not allowed for external service accounts",
        ));
    }
    let passcode = mask_token_if_needed(user.token, org_id, &user.email);
    Ok(IngestionPasscode {
        user: user.email,
        passcode,
    })
}

pub async fn get_rum_token(
    org_id: Option<&str>,
    user_id: &str,
) -> Result<RumIngestionToken, anyhow::Error> {
    let Ok(Some(user)) = db::user::get(org_id, user_id).await else {
        return Err(anyhow::Error::msg("User not found"));
    };
    Ok(RumIngestionToken {
        user: user.email,
        rum_token: user.rum_token,
    })
}

pub async fn update_rum_token(
    org_id: Option<&str>,
    user_id: &str,
) -> Result<RumIngestionToken, anyhow::Error> {
    let is_rum_update = true;
    match update_passcode_inner(org_id, user_id, is_rum_update, false).await {
        Ok(IngestionTokensContainer::RumToken(response)) => Ok(response),
        _ => Err(anyhow::Error::msg("User not found")),
    }
}

pub async fn update_passcode(
    org_id: Option<&str>,
    user_id: &str,
) -> Result<IngestionPasscode, anyhow::Error> {
    let is_rum_update = false;
    match update_passcode_inner(org_id, user_id, is_rum_update, false).await {
        Ok(IngestionTokensContainer::Passcode(response)) => Ok(response),
        Err(e) => Err(e),
        _ => Err(anyhow::Error::msg("User not found")),
    }
}

/// Rotate a service account's own API token.
///
/// Unlike [`update_passcode`], this never diverts to the org-level "default"
/// ingestion token (the `o2oi_`-prefixed org token). A service account must
/// always receive its own per-account token; handing back the org ingestion
/// token would be both wrong (org-wide scope) and a security issue.
pub async fn update_service_account_passcode(
    org_id: Option<&str>,
    user_id: &str,
) -> Result<IngestionPasscode, anyhow::Error> {
    match update_passcode_inner(org_id, user_id, false, true).await {
        Ok(IngestionTokensContainer::Passcode(response)) => Ok(response),
        Err(e) => Err(e),
        _ => Err(anyhow::Error::msg("User not found")),
    }
}

/// Whether a passcode read/rotation should use the org-wide "default" ingestion
/// token (`o2oi_`-prefixed) instead of the caller's own token.
///
/// This is only correct for the org-level ingestion passcode. A service account
/// must NEVER be handed the org ingestion token — its token is its own
/// credential, authorized by the account's assigned role/group.
fn should_use_org_ingestion_token(
    is_service_account: bool,
    default_org_token_exists: bool,
) -> bool {
    !is_service_account && default_org_token_exists
}

async fn update_passcode_inner(
    org_id: Option<&str>,
    user_id: &str,
    is_rum_update: bool,
    is_service_account: bool,
) -> Result<IngestionTokensContainer, anyhow::Error> {
    let mut local_org_id = "";
    let Ok(db_user) = db::user::get_db_user(user_id).await else {
        return Err(anyhow::Error::msg("User not found"));
    };

    if let Some(org_id) = org_id {
        local_org_id = org_id;
    }
    let token = generate_random_string(16);
    let rum_token = format!("rum{}", generate_random_string(16));

    if !is_root_user(user_id) {
        let orgs = db_user
            .organizations
            .iter()
            .filter(|org| org.name.eq(local_org_id))
            .collect::<Vec<&UserOrg>>();
        if orgs.is_empty() {
            return Err(anyhow::Error::msg("User not found"));
        }
        let org_to_update = orgs[0];
        if org_to_update.role.eq(&UserRole::ServiceAccount) && db_user.is_external {
            return Err(anyhow::Error::msg(
                "Not allowed for external service accounts",
            ));
        }
    } else {
        local_org_id = DEFAULT_ORG;
    }

    // Update the org with the new token
    if is_rum_update {
        org_users::update_rum_token(local_org_id, user_id, &rum_token).await?;
    } else {
        // For a "default" org ingestion token (the org-wide passcode), rotating
        // it here is intentional. But a service account must always rotate its
        // OWN per-account token — never the org ingestion token, which is
        // org-wide and `o2oi_`-prefixed. Diverting a service-account rotation to
        // the org token is wrong (scope) and a security issue.
        let default_org_token_exists =
            db::org_ingestion_tokens::get_by_name(local_org_id, "default")
                .await
                .is_ok_and(|r| r.is_some());
        if should_use_org_ingestion_token(is_service_account, default_org_token_exists) {
            let new_token = rotate_org_passcode(local_org_id).await?;
            return Ok(IngestionTokensContainer::Passcode(IngestionPasscode {
                user: db_user.email,
                passcode: new_token,
            }));
        }
        org_users::update_token(local_org_id, user_id, &token).await?;
    }

    // TODO : Fix for root users
    let ret = if is_rum_update {
        IngestionTokensContainer::RumToken(RumIngestionToken {
            user: db_user.email.clone(),
            rum_token: Some(rum_token),
        })
    } else {
        let passcode = mask_token_if_needed(token, org_id, &db_user.email);
        IngestionTokensContainer::Passcode(IngestionPasscode {
            user: db_user.email,
            passcode,
        })
    };
    Ok(ret)
}

/// Rotates the org's `default` token and, with it, the tokens its feature writers hold.
async fn rotate_org_passcode(org_id: &str) -> Result<String, anyhow::Error> {
    use infra::table::org_ingestion_tokens::get_by_name_rw;

    let mut reads = Vec::new();
    for writer in FeatureWriter::ALL {
        // From the primary: a writer token made moments ago may not have reached a replica.
        let row = get_by_name_rw(org_id, writer.token_name()).await;
        reads.push((
            writer,
            row.map(|r| r.map(|r| r.created_by)).map_err(Into::into),
        ));
    }
    let writers = system_writers(org_id, reads)?;
    rotate_writers_then_default(org_id, &writers).await
}

/// The writers whose token the system made, from each writer's `created_by` read.
fn system_writers(
    org_id: &str,
    reads: Vec<(FeatureWriter, Result<Option<String>, anyhow::Error>)>,
) -> Result<Vec<FeatureWriter>, anyhow::Error> {
    let mut writers = Vec::new();
    for (writer, read) in reads {
        match read {
            Ok(created_by) if created_by.as_deref() == Some(SYSTEM_CREATOR) => writers.push(writer),
            Ok(_) => {}
            Err(e) => {
                let name = writer.token_name();
                log::error!("[ORG] could not read {org_id}'s {name} ingestion token: {e}");
                anyhow::bail!(writer.rotation_failed_message());
            }
        }
    }
    Ok(writers)
}

/// Rotates writer tokens before `default`, so a failed one leaves `default` unrotated.
async fn rotate_writers_then_default(
    org_id: &str,
    writers: &[FeatureWriter],
) -> Result<String, anyhow::Error> {
    // A writer looks its token up by name before each pass, so it picks the new value up.
    for writer in writers {
        let name = writer.token_name();
        if let Err(e) = db::org_ingestion_tokens::rotate_token(org_id, name).await {
            log::error!("[ORG] rotating {org_id}'s {name} ingestion token failed: {e}");
            anyhow::bail!(writer.rotation_failed_message());
        }
    }
    db::org_ingestion_tokens::rotate_token(org_id, "default").await
}

pub async fn list_all_orgs(limit: Option<i64>) -> Result<Vec<Organization>, anyhow::Error> {
    db::organization::list(limit).await
}

/// Same as [`list_all_orgs`], paired with each org's creation time in microseconds.
pub async fn list_all_orgs_with_created_at(
    limit: Option<i64>,
) -> Result<Vec<(Organization, i64)>, anyhow::Error> {
    db::organization::list_with_created_at(limit).await
}

pub async fn list_orgs_by_user(user_email: &str) -> Result<Vec<Organization>, anyhow::Error> {
    Ok(list_orgs_by_user_with_created_at(user_email, false)
        .await?
        .into_iter()
        .map(|(org, _)| org)
        .collect())
}

/// Same as [`list_orgs_by_user`], paired with each org's (not the membership's) creation time.
/// `skip_service_accounts` leaves out the orgs the user is only a service account of.
pub async fn list_orgs_by_user_with_created_at(
    user_email: &str,
    skip_service_accounts: bool,
) -> Result<Vec<(Organization, i64)>, anyhow::Error> {
    let records = db::org_users::list_orgs_by_user(user_email).await?;
    Ok(records
        .into_iter()
        .filter(|record| !(skip_service_accounts && record.role.is_service_account()))
        .map(|record| {
            let org = Organization {
                identifier: record.org_id,
                name: record.org_name,
                org_type: record.org_type.to_string(),
                service_account: None,
            };
            (org, record.org_created_at)
        })
        .collect())
}

pub async fn list_org_users_by_user(
    user_email: &str,
) -> Result<Vec<UserOrgExpandedRecord>, anyhow::Error> {
    db::org_users::list_orgs_by_user(user_email).await
}

/// A user left with no usable org and no invite, but with a blocked one, gets no default org.
#[cfg(any(feature = "cloud", test))]
pub fn login_orgs(
    has_usable_org: bool,
    has_pending_invites: bool,
    has_blocked_org: bool,
) -> LoginOrgs {
    match (has_usable_org, has_pending_invites, has_blocked_org) {
        (true, ..) => LoginOrgs::UseUsable,
        (false, true, _) => LoginOrgs::AwaitInvites,
        (false, false, true) => LoginOrgs::RefuseBlocked,
        (false, false, false) => LoginOrgs::CreateDefault,
    }
}

/// Always creates a new org. Also, makes the user an admin of the org
pub async fn create_org(
    org: &mut Organization,
    user_email: &str,
    _make_billed_member_of: Option<String>,
    _free_limit_exempt: bool,
) -> Result<
    (
        Organization,
        Option<common::meta::organization::ServiceAccountTokenInfo>,
    ),
    anyhow::Error,
> {
    #[cfg(not(feature = "enterprise"))]
    let is_allowed = false;
    #[cfg(feature = "enterprise")]
    let is_allowed = if get_openfga_config().enabled {
        // In this case, openfga takes care of permission checks
        // If the request reaches here, it means the user is allowed
        true
    } else {
        false
    };
    if !is_allowed && !is_root_user(user_email) {
        return Err(anyhow::anyhow!("Only root user can create organization"));
    }

    #[cfg(feature = "cloud")]
    {
        let o2cfg = o2_enterprise::enterprise::common::config::get_config();
        let orgs = list_orgs_by_user(user_email).await?;
        let mut payer_org_checked = false;
        for org in orgs {
            if let Some(oid) = _make_billed_member_of.as_ref()
                && &org.identifier == oid
            {
                let Some(billing) = get_billing_by_org_id(&org.identifier).await? else {
                    return Err(anyhow::anyhow!(
                        "org {oid} is not a paid org, so cannot make the new org billing member"
                    ));
                };
                if !billing.provider.is_billing_group_eligible() {
                    return Err(anyhow::anyhow!(
                        "org {oid} uses {} as billing provider and thus cannot be made a billing group org",
                        billing.provider
                    ));
                }
                payer_org_checked = true;
            }
        }
        if o2_enterprise::enterprise::cloud::mailbox::free_org_limit_reached(
            user_email,
            _free_limit_exempt,
        )
        .await?
        {
            return Err(anyhow::anyhow!(
                "Can't join another free organization. One person can be in up to {} free \
                 organizations, and addresses that differ only by a +tag or letter case count as \
                 one person. Leave a free organization or move one to a paid plan, then try again.",
                o2cfg.cloud.max_free_orgs_allowed
            ));
        }

        // make sure that the to-be-made super org is not a member itself
        if let Some(oid) = _make_billed_member_of.as_ref() {
            let membership =
                o2_enterprise::enterprise::cloud::billing_group::list_billing_membership_of(oid)
                    .await?;
            if membership.is_some() {
                return Err(anyhow::anyhow!(
                    "{oid} org itself is part of another billing group, and thus cannot make a new org its member",
                ));
            }

            // check if the super org is in the allowlist
            if o2cfg
                .cloud
                .billing_group_allowed_orgs
                .split(",")
                .find(|v| *v == oid)
                .is_none()
            {
                return Err(anyhow::anyhow!(
                    "Billing groups is not enabled for org {oid}",
                ));
            }
        }

        // if for some reason the "super" org was not part of user's org
        // it should anyways fail the  rbac check, but in any case
        // we do the check here
        if let Some(oid) = _make_billed_member_of.as_ref()
            && !payer_org_checked
        {
            let billings = get_billing_by_org_id(oid).await?;

            let Some(billing) = billings else {
                return Err(anyhow::anyhow!(
                    "org {oid} is not a paid org, so cannot make the new org billing member"
                ));
            };
            if !billing.provider.is_billing_group_eligible() {
                return Err(anyhow::anyhow!(
                    "org {oid} uses {} as billing provider and thus cannot be made a billing group org",
                    billing.provider
                ));
            }
        }
    }

    org.name = org.name.trim().to_owned();

    let has_valid_chars = org
        .name
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == ' ' || c == '_');
    if !has_valid_chars {
        return Err(anyhow::anyhow!(
            "Only alphanumeric characters (A-Z, a-z, 0-9), spaces, and underscores are allowed"
        ));
    }

    // Root already has access to every org, and a service account row would stand in for it.
    if org
        .service_account
        .as_ref()
        .is_some_and(|email| is_root_user(&email.trim().to_lowercase()))
    {
        return Err(anyhow::anyhow!(
            "User is root user and cannot be the service account of an organization"
        ));
    }

    org.identifier = ider::ksuid();
    #[cfg(not(feature = "cloud"))]
    let org_type = CUSTOM.to_owned();
    #[cfg(feature = "cloud")]
    let org_type = org.org_type.clone();
    org.org_type = org_type;
    match db::organization::save_org(org).await {
        Ok(_) => {
            save_org_tuples(&org.identifier).await;

            // Create the default org-level ingestion token
            if let Err(e) =
                ingestion_tokens::create_default_token(&org.identifier, user_email).await
            {
                log::error!(
                    "Failed to create default ingestion token for org '{}': {e}",
                    org.identifier
                );
            }
            if let Err(e) =
                crate::synthetics::create_default_probe_token(&org.identifier, user_email).await
            {
                log::error!(
                    "Failed to create synthetics probe token for org '{}': {e}",
                    org.identifier
                );
            }

            // Determine which user to add to the org
            // If service_account is specified, add it instead of the caller
            if let Some(ref service_account_email) = org.service_account {
                // Validate email format
                if !service_account_email.contains('@') {
                    return Err(anyhow::anyhow!("Invalid service account email format"));
                }

                log::info!(
                    "Creating/adding service account '{}' to organization '{}' (caller: '{}')",
                    service_account_email,
                    org.identifier,
                    user_email
                );

                // Create user record if it doesn't exist as ServiceAccount
                create_service_account_if_not_exists(service_account_email).await?;

                // Add service account to the org with ServiceAccount role
                // Set allow_static_token = false to force use of assume_service_account API
                let token = generate_random_string(32); // Generate random token (won't be exposed)
                let rum_token = format!("rum{}", generate_random_string(16));

                db::org_users::add_with_flags(
                    &org.identifier,
                    service_account_email,
                    UserRole::ServiceAccount,
                    &token,
                    Some(rum_token),
                    false,
                )
                .await?;

                // Update OpenFGA and create tenant admin role
                #[cfg(feature = "enterprise")]
                {
                    use o2_openfga::authorizer::authz::{
                        get_add_user_to_org_tuples, update_tuples,
                    };
                    if get_openfga_config().enabled {
                        let mut tuples = vec![];
                        get_add_user_to_org_tuples(
                            &org.identifier,
                            service_account_email,
                            &UserRole::ServiceAccount.to_string(),
                            &mut tuples,
                        );
                        match update_tuples(tuples, vec![]).await {
                            Ok(_) => {
                                log::info!("Service account added to org successfully in openfga");
                            }
                            Err(e) => {
                                log::error!(
                                    "Error adding service account to the org in openfga: {e}"
                                );
                            }
                        }

                        // Create tenant admin role and assign service account to it
                        if let Err(e) = create_and_assign_tenant_admin_role(
                            &org.identifier,
                            service_account_email,
                        )
                        .await
                        {
                            log::error!(
                                "Failed to create/assign tenant admin role for '{}' in org '{}': {}",
                                service_account_email,
                                org.identifier,
                                e
                            );
                            // Don't fail org creation if role assignment fails
                            // The org and service account are already created
                        } else {
                            log::info!(
                                "Created and assigned tenant admin role to '{}' in org '{}'",
                                service_account_email,
                                org.identifier
                            );
                        }
                    }
                }
            } else {
                // No service_account provided: add caller as admin to new org
                log::info!(
                    "No service_account provided, adding caller '{}' as admin for organization '{}'",
                    user_email,
                    org.identifier
                );
                add_admin_to_org(&org.identifier, user_email).await?;
            }
            #[cfg(feature = "enterprise")]
            {
                if let Err(e) = ensure_sys_rca_agent(&org.identifier).await {
                    log::warn!(
                        "Failed to create SysRcaAgent for org '{}': {e}",
                        org.identifier
                    );
                }
                crate::alerts::alert_calibration::ensure_org_config(&org.identifier).await;
            }
            #[cfg(feature = "cloud")]
            enqueue_cloud_event(CloudEvent {
                org_id: org.identifier.clone(),
                org_name: org.name.clone(),
                org_type: org.org_type.clone(),
                user: Some(user_email.to_string()),
                event: EventType::OrgCreated,
                subscription_type: None,
                stream_name: None,
            })
            .await;

            // if service account provided, and that SA is also SA in _meta,
            // send the info in response, else ignore
            let service_account_info = if let Some(sa) = org.service_account.as_ref() {
                // Check if they're a service account in _meta org
                if let Some(meta_user) = crate::users::get_user(Some(config::META_ORG_ID), sa).await
                {
                    if meta_user.role == UserRole::ServiceAccount {
                        // Return service account info with instructions to use
                        // assume_service_account API Tokens are no longer
                        // returned directly for security reasons
                        Some(common::meta::organization::ServiceAccountTokenInfo {
                            email: sa.clone(),
                            token: String::new(), // Not returned for security
                            role: UserRole::ServiceAccount.to_string(),
                            message: format!(
                                "Use POST /api/_meta/assume_service_account with org_id='{}' and service_account='{}' to obtain a temporary session token",
                                org.identifier, sa
                            ),
                        })
                    } else {
                        None
                    }
                } else {
                    None
                }
            } else {
                None
            };

            #[cfg(feature = "cloud")]
            if let Some(payer_org) = _make_billed_member_of {
                add_as_billing_member(user_email, &payer_org, &org.identifier, None)
                    .await
                    .map_err(|e| {
                        anyhow::anyhow!(
                            "org created, but error in making new org billing member : {e}"
                        )
                    })?;
            }

            Ok((org.clone(), service_account_info))
        }
        Err(e) => {
            log::error!("Error creating org: {e}");
            Err(anyhow::anyhow!("Error creating org: {}", e))
        }
    }
}

/// Auto-provisioned orgs take their identifier verbatim from a URL path or an IdP claim, unlike
/// [`create_org`] which validates the name and assigns a generated identifier. The identifier then
/// flows into object store keys, headers and log lines, so restrict it to the same character set
/// the rest of the system can carry safely.
fn validate_auto_created_org_id(org_id: &str) -> Result<(), anyhow::Error> {
    if org_id.is_empty() {
        return Err(anyhow::anyhow!("Organization identifier cannot be empty"));
    }
    if !org_id
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err(anyhow::anyhow!(
            "Organization identifier can only contain alphanumeric characters (A-Z, a-z, 0-9), hyphens, and underscores"
        ));
    }
    if RESERVED_ORG_IDS
        .iter()
        .any(|reserved| org_id.eq_ignore_ascii_case(reserved))
    {
        return Err(anyhow::anyhow!(
            "Organization identifier {org_id} is reserved"
        ));
    }
    if let Some(violation) = infra::file_list::org_id_violation(org_id) {
        return Err(anyhow::anyhow!(violation));
    }
    Ok(())
}

/// Refuses blocked or tombstoned ids, so auto-provisioning never revives a deleted org.
async fn refuse_deleted_org(org_id: &str) -> Result<(), anyhow::Error> {
    let tombstoned = || async {
        table::organizations::get(org_id)
            .await
            .is_ok_and(|org| org.status == "deleted")
    };
    if db::org_status::is_blocked_status(org_id) {
        return Err(anyhow::anyhow!("Organization {org_id} is blocked"));
    }
    if db::org_status::is_blocked(org_id) || tombstoned().await {
        return Err(anyhow::anyhow!("Organization {org_id} is deleted"));
    }
    Ok(())
}

/// Refuses an invite into a missing org or one that is being deleted or deleted.
#[cfg(any(feature = "cloud", test))]
async fn refuse_inactive_invite_org(org_id: &str) -> Result<(), anyhow::Error> {
    if !db::org_status::is_active(org_id).await {
        return Err(anyhow::anyhow!("Organization is not active"));
    }
    Ok(())
}

/// How a domain join treats `org_id`, read from the store every time: through the bound method a
/// usable invite's role once `claim` accepts it, else an accepted one's; see `DomainJoin`.
#[cfg(any(feature = "cloud", test))]
pub async fn claim_domain_join_role<R, RFut, F, Fut>(
    default_role: UserRole,
    org_id: &str,
    through_bound: bool,
    now: i64,
    mut stored: R,
    mut claim: F,
) -> Result<DomainJoin, anyhow::Error>
where
    R: FnMut() -> RFut,
    RFut: std::future::Future<Output = Result<Vec<JoinInvite>, anyhow::Error>>,
    F: FnMut(String) -> Fut,
    Fut: std::future::Future<Output = Result<bool, anyhow::Error>>,
{
    use std::str::FromStr;

    let role_of = |invite: &JoinInvite| {
        UserRole::from_str(&invite.role)
            .ok()
            .filter(UserRole::is_member_role)
    };
    let invites = stored().await?;
    let read: Vec<String> = invites
        .iter()
        .filter(|i| i.org_id == org_id)
        .map(|i| i.token.clone())
        .collect();
    let mut usable = invites
        .iter()
        .filter(|i| i.org_id == org_id && usable_invite(i.expires_at, i.pending, now).is_ok())
        .filter_map(|invite| Some((role_of(invite)?, invite)));
    // Only the bound method proves the invitee's email, so another sign-in leaves the org to it.
    if !through_bound {
        return Ok(match usable.next() {
            Some(_) => DomainJoin::Skip,
            None => DomainJoin::Mapped(default_role, read),
        });
    }
    for (role, invite) in usable {
        if claim(invite.token.clone()).await? {
            return Ok(DomainJoin::Invited(role, invite.token.clone()));
        }
    }
    // A lost or absent claim may be one a failed join landed, so a fresh read's acceptance decides;
    // its expiry was checked when that claim landed, and a removal deletes the invites.
    let accepted = stored()
        .await?
        .into_iter()
        .filter(|i| i.org_id == org_id && i.accepted)
        .find_map(|i| Some((role_of(&i)?, i.token)));
    Ok(match accepted {
        Some((role, token)) => DomainJoin::Invited(role, token),
        None => DomainJoin::Mapped(default_role, read),
    })
}

/// Domains whose sign-ins join `org_id` on their own: mappings naming it in its own settings or
/// its billing group payer's, while the domain's cached owner is that org, as domain join reads.
#[cfg(feature = "cloud")]
pub async fn joining_domains(org_id: &str) -> Vec<String> {
    use o2_enterprise::enterprise::cloud::billing_group::list_billing_membership_of;

    use crate::org_domain_ownership::get_cached_org_for_domain;

    let mut owners = vec![org_id.to_string()];
    match list_billing_membership_of(org_id).await {
        Ok(Some(membership)) => owners.push(membership.payer_org_id),
        Ok(None) => {}
        Err(e) => log::warn!("reading the billing group of {org_id} failed: {e}"),
    }
    let mut domains = Vec::new();
    for owner in owners {
        let settings = match db::organization::get_org_setting(&owner).await {
            Ok(settings) => settings,
            Err(e) => {
                log::warn!("reading the domain mappings of {owner} failed: {e}");
                continue;
            }
        };
        for mapping in settings.domain_org_mappings {
            let domain = mapping.domain.to_lowercase();
            if mapping.org_id != org_id || domains.contains(&domain) {
                continue;
            }
            if get_cached_org_for_domain(&domain).await.as_deref() == Some(owner.as_str()) {
                domains.push(domain);
            }
        }
    }
    domains.sort();
    domains
}

/// One row per distinct invitee, in order: members are listed with their role and refused ones
/// as `refuse_invitee` answered, and neither is invited.
#[cfg(any(feature = "cloud", test))]
fn invitee_results(
    invitees: &[String],
    member_roles: &HashMap<String, UserRole>,
    refused: &HashMap<String, InviteeResult>,
) -> Vec<InviteeResult> {
    let mut seen = HashSet::new();
    invitees
        .iter()
        .filter(|email| seen.insert(email.as_str()))
        .map(
            |email| match (member_roles.get(email), refused.get(email)) {
                (Some(role), _) => InviteeResult {
                    email: email.clone(),
                    status: InviteeStatus::Member,
                    current_role: Some(role.to_string()),
                    reason: None,
                    reason_code: None,
                    free_org_limit: None,
                },
                (None, Some(refusal)) => refusal.clone(),
                (None, None) => InviteeResult {
                    email: email.clone(),
                    status: InviteeStatus::Invited,
                    current_role: None,
                    reason: None,
                    reason_code: None,
                    free_org_limit: None,
                },
            },
        )
        .collect()
}

/// The row for an invitee a batch refused, with the reason as text for API readers and as a code.
#[cfg(any(feature = "cloud", test))]
fn not_invited(
    email: &str,
    code: NotInvitedReason,
    free_org_limit: Option<usize>,
) -> InviteeResult {
    let reason = match code {
        NotInvitedReason::DomainNotAllowed => format!("Email domain not allowed for {email}"),
        NotInvitedReason::InvalidEmail => format!("Invalid email address {email}"),
        NotInvitedReason::FreeOrgLimit => format!(
            "Can't be invited to another free organization: {email}. One person can be in up to {} \
             free organizations, and addresses that differ only by a +tag or letter case count as \
             one person. Ask them to leave a free organization, or invite them from a paid \
             organization.",
            free_org_limit.unwrap_or_default()
        ),
    };
    InviteeResult {
        email: email.to_string(),
        status: InviteeStatus::NotInvited,
        current_role: None,
        reason: Some(reason),
        reason_code: Some(code),
        free_org_limit,
    }
}

/// An expired invitation is refused like a token that names none, before any other check.
#[cfg(any(feature = "cloud", test))]
fn usable_invite(expires_at: i64, pending: bool, now: i64) -> Result<(), anyhow::Error> {
    if expires_at < now {
        return Err(anyhow::Error::new(InviteRefused).context("the invitation expired"));
    }
    if !pending {
        return Err(anyhow::anyhow!(INVITE_NO_LONGER_VALID));
    }
    Ok(())
}

/// A token the lookup by token and email misses, unknown or another account's, answers as one.
#[cfg(any(feature = "cloud", test))]
fn invite_not_found(lookup: anyhow::Error) -> anyhow::Error {
    anyhow::Error::new(InviteRefused).context(format!("no invitation for this email: {lookup}"))
}

/// Refuses joining a free org when the user is already in the maximum number of free orgs.
#[cfg(feature = "cloud")]
async fn refuse_free_org_limit(
    org_id: &str,
    user_email: &str,
    exempt: bool,
) -> Result<(), anyhow::Error> {
    if get_billing_by_org_id(org_id).await?.is_some() {
        return Ok(());
    }
    let max = o2_enterprise::enterprise::common::config::get_config()
        .cloud
        .max_free_orgs_allowed;
    if o2_enterprise::enterprise::cloud::mailbox::free_org_limit_reached(user_email, exempt).await?
    {
        return Err(anyhow::anyhow!(
            "Can't join another free organization. One person can be in up to {max} free \
             organizations, and addresses that differ only by a +tag or letter case count as one \
             person. Leave a free organization or move one to a paid plan, then try again."
        ));
    }
    Ok(())
}

/// Checks if the org exists, otherwise creates the org. Does not associate any user
/// with the org, only saves the org in the meta and creates org tuples.
pub async fn check_and_create_org(org_id: &str) -> Result<Organization, anyhow::Error> {
    let org_id = org_id.trim();
    refuse_deleted_org(org_id).await?;
    if let Some(org) = get_org(org_id).await {
        return Ok(org);
    }
    validate_auto_created_org_id(org_id)?;

    let org = &Organization {
        identifier: org_id.to_owned(),
        name: org_id.to_owned(),
        org_type: if org_id.eq(DEFAULT_ORG) {
            DEFAULT_ORG.to_owned()
        } else {
            CUSTOM.to_owned()
        },
        service_account: None,
    };
    match db::organization::save_org(org).await {
        Ok(_) => {
            save_org_tuples(&org.identifier).await;
            #[cfg(feature = "enterprise")]
            crate::alerts::alert_calibration::ensure_org_config(&org.identifier).await;
            #[cfg(feature = "cloud")]
            enqueue_cloud_event(CloudEvent {
                org_id: org.identifier.clone(),
                org_name: org.name.clone(),
                org_type: org.org_type.clone(),
                user: None,
                subscription_type: None,
                event: EventType::OrgCreated,
                stream_name: None,
            })
            .await;
            // Create default org-level ingestion token for auto-provisioned orgs
            if let Err(e) = ingestion_tokens::create_default_token(&org.identifier, "system").await
            {
                log::error!(
                    "Failed to create default ingestion token for org '{}': {e}",
                    org.identifier
                );
            }
            if let Err(e) =
                crate::synthetics::create_default_probe_token(&org.identifier, "system").await
            {
                log::error!(
                    "Failed to create synthetics probe token for org '{}': {e}",
                    org.identifier
                );
            }
            Ok(org.clone())
        }
        Err(e) => {
            log::error!("Error creating org: {e}");
            Err(OrgNotSaved(e).into())
        }
    }
}

pub async fn check_and_create_org_without_ofga(
    org_id: &str,
) -> Result<Organization, anyhow::Error> {
    let org_id = org_id.trim();
    refuse_deleted_org(org_id).await?;
    if let Some(org) = get_org(org_id).await {
        return Ok(org);
    }
    validate_auto_created_org_id(org_id)?;

    let org = &Organization {
        identifier: org_id.to_owned(),
        name: org_id.to_owned(),
        org_type: if org_id.eq(DEFAULT_ORG) {
            DEFAULT_ORG.to_owned()
        } else {
            CUSTOM.to_owned()
        },
        service_account: None,
    };
    match db::organization::save_org(org).await {
        Ok(_) => {
            // Create default org-level ingestion token for auto-provisioned orgs
            if let Err(e) = ingestion_tokens::create_default_token(&org.identifier, "system").await
            {
                log::error!(
                    "Failed to create default ingestion token for org '{}': {e}",
                    org.identifier
                );
            }
            if let Err(e) =
                crate::synthetics::create_default_probe_token(&org.identifier, "system").await
            {
                log::error!(
                    "Failed to create synthetics probe token for org '{}': {e}",
                    org.identifier
                );
            }
            Ok(org.clone())
        }
        Err(e) => {
            log::error!("Error creating org: {e}");
            Err(OrgNotSaved(e).into())
        }
    }
}

pub async fn rename_org(
    org_id: &str,
    name: &str,
    user_email: &str,
) -> Result<Organization, anyhow::Error> {
    #[cfg(not(feature = "enterprise"))]
    let is_allowed = false;
    #[cfg(feature = "enterprise")]
    let is_allowed = if get_openfga_config().enabled {
        // In this case, openfga takes care of permission checks
        // If the request reaches here, it means the user is allowed
        true
    } else {
        false
    };
    if !is_allowed && !is_root_user(user_email) {
        return Err(anyhow::anyhow!("Not allowed to rename org"));
    }

    let has_valid_chars = name
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == ' ' || c == '_');
    if !has_valid_chars {
        return Err(anyhow::anyhow!(
            "Only alphanumeric characters (A-Z, a-z, 0-9), spaces, and underscores are allowed"
        ));
    }

    if get_org(org_id).await.is_none() {
        return Err(anyhow::anyhow!("Organization doesn't exist"));
    }
    match db::organization::rename_org(org_id, name).await {
        Ok(org) => Ok(org),
        Err(e) => {
            log::error!("Error creating org: {e}");
            Err(anyhow::anyhow!("Error creating org: {}", e))
        }
    }
}

pub async fn remove_org(org_id: &str) -> Result<(), anyhow::Error> {
    if org_id.eq(DEFAULT_ORG) {
        return Err(anyhow::anyhow!("Cannot delete default organization"));
    }
    if org_id.eq(META_ORG_ID) {
        return Err(anyhow::anyhow!("Cannot delete meta organization"));
    }

    // Snapshot the org BEFORE deleting — the cloud OrgDeleted event needs its
    // name/type, and after delete_org the record is gone. (Previously this was
    // fetched after deletion, so on cloud it always found None and errored out
    // without emitting the event.)
    #[cfg(feature = "cloud")]
    let org_snapshot = get_org(org_id).await;

    match db::organization::delete_org(org_id).await {
        Ok(_) => {
            // Returned after the event: a retry finds no row, so it would never emit it.
            let tuples = delete_org_tuples(org_id).await;
            crate::ingestion::rejections::clear_rejections(org_id).await;
            #[cfg(feature = "cloud")]
            if let Some(org) = org_snapshot {
                enqueue_cloud_event(CloudEvent {
                    org_id: org.identifier.clone(),
                    org_name: org.name.clone(),
                    org_type: org.org_type.clone(),
                    user: None,
                    subscription_type: None,
                    event: EventType::OrgDeleted,
                    stream_name: None,
                })
                .await;
            }
            tuples
        }
        Err(e) => {
            log::error!("Error deleting org: {e}");
            Err(anyhow::anyhow!("Error deleting org: {}", e))
        }
    }
}

/// Final org-delete step: keeps the row as a `deleted` tombstone; true only on the flipping call.
pub async fn tombstone_org(org_id: &str) -> Result<bool, anyhow::Error> {
    if org_id.eq(DEFAULT_ORG) || org_id.eq(META_ORG_ID) {
        return Err(anyhow::anyhow!("Cannot delete this organization"));
    }

    #[cfg(feature = "cloud")]
    let org_snapshot = get_org(org_id).await;

    delete_org_tuples(org_id).await?;
    // Only the call that flips the row emits OrgDeleted, so a step 900 retry does not repeat it.
    let flipped = db::organization::tombstone_org(org_id).await?;
    #[cfg(feature = "cloud")]
    if flipped && let Some(org) = org_snapshot {
        enqueue_cloud_event(CloudEvent {
            org_id: org.identifier.clone(),
            org_name: org.name.clone(),
            org_type: org.org_type.clone(),
            user: None,
            subscription_type: None,
            event: EventType::OrgDeleted,
            stream_name: None,
        })
        .await;
    }
    db::organization::evict_org(org_id).await?;
    crate::ingestion::rejections::clear_rejections(org_id).await;
    Ok(flipped)
}

#[cfg(feature = "cloud")]
pub async fn get_invitations_for_org(
    org_id: &str,
) -> Result<Vec<OrganizationInviteUserRecord>, anyhow::Error> {
    use common::meta::user::InviteStatus;

    let invites = org_invites::get_invite_list_for_org(org_id).await?;
    Ok(invites
        .into_iter()
        .map(|invite| OrganizationInviteUserRecord {
            email: invite.invitee_id,
            first_name: "".to_owned(),
            last_name: "".to_owned(),
            status: InviteStatus::from(&invite.status),
            expires_at: invite.expires_at,
            is_external: true,
            role: invite.role,
            token: invite.token,
        })
        .collect())
}

#[cfg(feature = "cloud")]
pub async fn delete_invite_by_token(org_id: &str, token: &str) -> Result<(), anyhow::Error> {
    org_invites::delete_invite_by_token(org_id, token).await?;
    Ok(())
}

#[cfg(feature = "cloud")]
pub async fn generate_invitation(
    org_id: &str,
    user_email: &str,
    mut invites: OrganizationInvites,
) -> Result<OrganizationInviteResponse, anyhow::Error> {
    use super::users::get_user;

    if !invites.role.is_member_role() {
        return Err(anyhow::anyhow!(INVITE_ROLE_REFUSED));
    }
    // Accept and decline look invitations up by the lowercased email.
    for invitee in invites.invites.iter_mut() {
        *invitee = invitee.trim().to_lowercase();
    }

    let mut inviter_name = "".to_owned();
    let cfg = get_config();
    if !is_root_user(user_email) {
        match get_user(Some(org_id), user_email).await {
            Some(user) => {
                inviter_name = format!("{} {}", user.first_name, user.last_name);
                if !(user.role.eq(&UserRole::Admin) || user.role.eq(&UserRole::Root)) {
                    return Err(anyhow::anyhow!("Unauthorized access"));
                }
            }
            None => return Err(anyhow::anyhow!("Unauthorized access")),
        }
    }

    let (mut member_roles, mut refused) = (HashMap::new(), HashMap::new());
    for invitee in &invites.invites {
        if let Some(member) = get_user(Some(org_id), invitee).await {
            member_roles.insert(invitee.clone(), member.role);
            continue;
        }
        if let Some(refusal) = refuse_invitee(org_id, invitee).await? {
            refused.insert(invitee.clone(), refusal);
        }
    }
    let results = invitee_results(&invites.invites, &member_roles, &refused);
    if results.is_empty() {
        return Err(anyhow::anyhow!("No email addresses to invite"));
    }
    let to_invite: Vec<String> = results
        .iter()
        .filter(|r| r.status == InviteeStatus::Invited)
        .map(|r| r.email.clone())
        .collect();
    let Some(org) = get_org(org_id).await else {
        return Err(anyhow::anyhow!("Organization doesn't exist"));
    };
    let sent = to_invite.len();
    if sent > 0 {
        let expires_at = Utc::now().timestamp_micros()
            + Duration::days(cfg.common.org_invite_expiry as i64)
                .num_microseconds()
                .unwrap();
        let tokens = org_invites::add_many(
            &invites.role.to_string(),
            &user_email.to_lowercase(),
            org_id,
            expires_at,
            to_invite,
        )
        .await?;
        if cfg.smtp.smtp_enabled {
            let inviter = org_invites::inviter_label(&inviter_name, &user_email.to_lowercase());
            for (invitee, token) in tokens {
                let invite = SentInvite {
                    org: &org,
                    inviter: &inviter,
                    role: invites.role.clone(),
                    expires_at,
                };
                send_invite_email(&invite, &invitee, &token).await;
            }
        }
    }
    Ok(OrganizationInviteResponse {
        data: OrganizationInviteResponseData {
            invitees: results,
            ..Default::default()
        },
        message: if sent > 0 {
            "Member invitation created successfully".to_owned()
        } else {
            "No invites sent".to_owned()
        },
    })
}

/// Why one invitee gets no invite: an address Cloud does not accept, or a free-org limit; a read
/// that fails still stops the batch.
#[cfg(feature = "cloud")]
async fn refuse_invitee(
    org_id: &str,
    invitee: &str,
) -> Result<Option<InviteeResult>, anyhow::Error> {
    let domain_allowed = async |email: &str| {
        o2_enterprise::enterprise::cloud::email::check_email(email)
            .await
            .is_ok()
    };
    if let Some(code) = address_refusal(invitee, domain_allowed).await {
        return Ok(Some(not_invited(invitee, code, None)));
    }
    if get_billing_by_org_id(org_id).await?.is_none() {
        // A free org may invite only someone whose other orgs are all paid, since a user can be in
        // at most one free org; a paid org invites anyone.
        use o2_enterprise::enterprise::cloud::mailbox;

        let o2cfg = o2_enterprise::enterprise::common::config::get_config();
        if mailbox::free_org_limit_reached(invitee, mailbox::invitee_exempt(invitee)).await? {
            let limit = Some(o2cfg.cloud.max_free_orgs_allowed);
            let code = NotInvitedReason::FreeOrgLimit;
            return Ok(Some(not_invited(invitee, code, limit)));
        }
    }
    Ok(None)
}

/// The shape of the address first, so a value that is no email never reads as a refused domain.
#[cfg(any(feature = "cloud", test))]
async fn address_refusal(
    invitee: &str,
    domain_allowed: impl AsyncFnOnce(&str) -> bool,
) -> Option<NotInvitedReason> {
    if !invitee.contains('@') {
        return Some(NotInvitedReason::InvalidEmail);
    }
    if !domain_allowed(invitee).await {
        return Some(NotInvitedReason::DomainNotAllowed);
    }
    None
}

/// One email per invitee, since each carries that invitee's own accept proof; a failed send is
/// logged and leaves the invite in the list.
#[cfg(feature = "cloud")]
async fn send_invite_email(invite: &SentInvite<'_>, invitee: &str, token: &str) {
    use org_invites::{get_invite_email_body, get_invite_email_subject, invite_accept_url};

    let cfg = get_config();
    let org = invite.org;
    let now = Utc::now().timestamp_micros();
    let proof =
        match db::sso_invite_proof::issue(invitee, &org.identifier, token, invite.expires_at, now)
            .await
        {
            Ok(proof) => Some(proof),
            Err(e) => {
                log::error!(
                    "[SSO] storing the accept proof of an invite to {} failed: {e}",
                    org.identifier
                );
                None
            }
        };
    let body = get_invite_email_body(
        &org.name,
        invite.inviter,
        invite.role.clone(),
        cfg.common.org_invite_expiry as i64,
        &invite_accept_url(proof.as_deref(), token),
    );
    let message = || -> Result<Message, anyhow::Error> {
        let mut email = Message::builder()
            .from(cfg.smtp.smtp_from_email.parse()?)
            .to(invitee.parse()?)
            .subject(get_invite_email_subject(&org.name));
        if !cfg.smtp.smtp_reply_to.is_empty() {
            email = email.reply_to(cfg.smtp.smtp_reply_to.parse()?);
        }
        Ok(email.singlepart(SinglePart::html(body))?)
    };
    let email = match message() {
        Ok(email) => email,
        Err(e) => {
            log::error!("Error building the invitation email to {invitee}: {e}");
            return;
        }
    };
    match crate::mail::send(email).await {
        Ok(resp) => log::info!("sent invite email response code: {}", resp.code()),
        Err(e) => log::error!("Error sending email for invitation: {e}"),
    }
}

#[cfg(feature = "cloud")]
pub async fn accept_invitation(
    user_email: &str,
    invite_token: &str,
    exempt: bool,
) -> Result<(), anyhow::Error> {
    use std::str::FromStr;

    use crate::db::org_users::get_cached_user_org;

    let invitee = user_email.to_lowercase();
    let invite = pending_invitation(&invitee, invite_token).await?;
    let invite_role = UserRole::from_str(&invite.role)
        .map_err(|_| anyhow::anyhow!("Invalid role: {}", invite.role))?;
    if !invite_role.is_member_role() {
        return Err(anyhow::anyhow!(INVITE_ROLE_REFUSED));
    }
    let org_id = invite.org_id.clone();
    refuse_inactive_invite_org(&org_id).await?;

    let org = match get_org(&org_id).await {
        Some(org) => org,
        None => return Err(anyhow::anyhow!("Organization doesn't exist")),
    };
    refuse_free_org_limit(&org_id, &invitee, exempt).await?;

    // The org_users foreign key and OpenFGA ids are case-sensitive, so both take the users row's
    // spelling; read before the claim, so a failed read leaves the invitation usable.
    let stored_email = db::user::get_user_record(user_email).await?.email;

    // The database decides: a declined, revoked, accepted or expired invitation changes no row.
    if !org_invites::claim(invite_token, &invitee, OrgInviteStatus::Accepted).await? {
        return Err(anyhow::anyhow!(INVITE_NO_LONGER_VALID));
    }

    if get_cached_user_org(&org_id, user_email).is_some() {
        log::info!("user {user_email} is already part of {org_id}; invite marked accepted");
        return Ok(());
    }

    org_users::add(
        &org_id,
        &stored_email,
        invite_role,
        &generate_random_string(16),
        Some(format!("rum{}", generate_random_string(16))),
    )
    .await
    .map_err(|e| anyhow::anyhow!("Failed to add user to org : {e}"))?;

    o2_openfga::authorizer::authz::add_user_to_org(&org_id, &stored_email, &invite.role).await;

    enqueue_cloud_event(CloudEvent {
        org_id: org.identifier.clone(),
        org_name: org.name.clone(),
        org_type: org.org_type.clone(),
        user: Some(invitee),
        event: EventType::UserJoined,
        subscription_type: None,
        stream_name: None,
    })
    .await;
    Ok(())
}

/// The invitation the token names for this email while it can be accepted; refused with the
/// messages accepting it answers.
#[cfg(feature = "cloud")]
pub async fn pending_invitation(
    user_email: &str,
    invite_token: &str,
) -> Result<InvitationRecord, anyhow::Error> {
    let user_email = user_email.to_lowercase();
    let invite = org_invites::get_by_token_user(invite_token, &user_email)
        .await
        .map_err(invite_not_found)?;
    let now = chrono::Utc::now().timestamp_micros();
    usable_invite(
        invite.expires_at,
        invite.status == OrgInviteStatus::Pending,
        now,
    )?;
    Ok(invite)
}

#[cfg(feature = "cloud")]
pub async fn decline_invitation(
    user_email: &str,
    token: &str,
) -> Result<Vec<InvitationRecord>, anyhow::Error> {
    let invite = org_invites::get_by_token_user(token, &user_email.to_lowercase())
        .await
        .map_err(invite_not_found)?;

    let now = chrono::Utc::now().timestamp_micros();

    if invite.expires_at < now {
        return Err(anyhow::Error::new(InviteRefused).context("the invitation expired"));
    }

    let claimed = org_invites::claim(token, &user_email.to_lowercase(), OrgInviteStatus::Rejected)
        .await
        .map_err(|e| {
            log::error!("Error updating the invite status in the db: {e}");
            anyhow::anyhow!("Error updating status")
        })?;
    if !claimed {
        return Err(anyhow::anyhow!(INVITE_NO_LONGER_VALID));
    }

    let invites = match db::user::list_user_invites(user_email).await {
        Ok(v) => v,
        Err(e) => {
            log::error!("error in listing invites for {user_email} : {e}");
            vec![]
        }
    };
    let pending = invites
        .into_iter()
        .filter(|invite| invite.status == OrgInviteStatus::Pending && invite.expires_at > now)
        .collect();

    Ok(pending)
}

/// 403 with [`INVITE_REFUSED`] for an [`InviteRefused`], logging why; any other error is a 400.
pub fn invite_error_response(err: &anyhow::Error) -> axum::response::Response {
    if err.downcast_ref::<InviteRefused>().is_some() {
        log::info!("[INVITE] refused an invitation: {err:#}");
        return invite_refused_response();
    }
    crate::common::meta::http::HttpResponse::bad_request(err)
}

pub fn invite_refused_response() -> axum::response::Response {
    crate::common::meta::http::HttpResponse::forbidden(INVITE_REFUSED)
}

pub async fn get_org(org: &str) -> Option<Organization> {
    db::organization::get_org(org).await.ok()
}

#[cfg(feature = "cloud")]
pub async fn is_org_in_free_trial_period(org_id: &str) -> Result<bool, anyhow::Error> {
    use o2_enterprise::enterprise::common::config::get_config as get_o2_config;
    let o2_config = get_o2_config();

    // if trial period check is disabled, everything is free trial period
    if !o2_config.cloud.trial_period_enabled {
        return Ok(true);
    }

    // exception for meta org
    if org_id == "_meta" {
        return Ok(true);
    }
    use o2_enterprise::enterprise::cloud::billings;
    // first check if the org is
    let subscription = billings::get_billing_by_org_id(org_id).await?;

    if subscription.is_none() || subscription.unwrap().subscription_type.is_free_sub() {
        let org = infra::table::organizations::get(org_id).await?;
        let now = Utc::now().timestamp_micros();
        if now > org.trial_ends_at {
            return Ok(false);
        }
    }
    Ok(true)
}

// Re-export the canonical constants from the config crate so callers can use
// O2_SRE_AGENT_EMAIL_PREFIX / O2_SRE_AGENT_EMAIL_SUFFIX as before.
pub use config::meta::user::SRE_AGENT_EMAIL_PREFIX as O2_SRE_AGENT_EMAIL_PREFIX;
use config::meta::user::SRE_AGENT_EMAIL_SUFFIX as O2_SRE_AGENT_EMAIL_SUFFIX;

/// Returns true if the given email belongs to a system-managed SRE agent service account.
pub fn is_system_service_account(email: &str) -> bool {
    email.starts_with(O2_SRE_AGENT_EMAIL_PREFIX) && email.ends_with(O2_SRE_AGENT_EMAIL_SUFFIX)
}

/// Build the SRE-agent SA email for an org. Always lowercase: the FK
/// `org_users.email -> users.email` is case-sensitive in PostgreSQL, but
/// `db::org_users::add_with_flags` lowercases its input — so the `users` row
/// must be written lowercase too, otherwise it never matches and the
/// `org_users` insert hits a foreign-key violation. This bites any org whose
/// identifier is a ksuid (mixed case by design).
#[cfg(feature = "enterprise")]
pub(crate) fn sre_agent_email(org_id: &str) -> String {
    format!("{O2_SRE_AGENT_EMAIL_PREFIX}{org_id}{O2_SRE_AGENT_EMAIL_SUFFIX}").to_lowercase()
}

/// Serializes [ensure_sys_rca_agent] on this node. Concurrent first analyses of a new org would
/// otherwise both take the not-found branch, and one would delete the account the other was
/// creating, failing its run with "SysRcaAgent SA not found".
#[cfg(feature = "enterprise")]
static ENSURE_SYS_RCA_AGENT: std::sync::LazyLock<tokio::sync::Mutex<()>> =
    std::sync::LazyLock::new(|| tokio::sync::Mutex::new(()));

/// Ensures the SysRcaAgent service account exists for the given org, creating it if needed.
/// Idempotent: returns Ok(()) immediately if the account already exists.
#[cfg(feature = "enterprise")]
pub async fn ensure_sys_rca_agent(org_id: &str) -> Result<(), anyhow::Error> {
    use o2_openfga::authorizer::authz::{get_add_user_to_org_tuples, update_tuples};

    let email = sre_agent_email(org_id);
    // Held only while provisioning: the FGA calls below are idempotent and may be slow.
    {
        let _serial = ENSURE_SYS_RCA_AGENT.lock().await;

        // Only create the DB record if the account doesn't exist yet.
        match db::org_users::get(org_id, &email).await {
            Ok(_) => {
                // Account already exists, skip creation
            }
            Err(err) => {
                // Only treat genuine "not found" errors as missing accounts
                // Other DB errors should bubble up rather than triggering creation
                if err.to_string().contains("User not found") {
                    // Drop an orphaned mixed-case row in `users` left over from a pre-fix run.
                    // `db::user::delete` is case-insensitive at the table layer and also fans
                    // out a cluster-wide invalidation so the in-mem user cache (and
                    // super_cluster) drop the stale row — `table::users::remove` would skip
                    // both. Only a row whose stored email differs in case is such an orphan:
                    // a lowercase row is this account, possibly being created by a concurrent
                    // call on another node, and deleting it (with its memberships) would break
                    // that call.
                    if db::user::get_user_record(&email)
                        .await
                        .is_ok_and(|user| user.email != email)
                    {
                        let now = config::utils::time::now_micros();
                        // fail closed: the row stays until its user-wide MCP cut-off is written
                        db::mcp_policy::revoke_user_everywhere(&email, now).await?;
                        db::user::delete(&email).await?.notified?;
                    }
                    create_service_account_if_not_exists(&email).await?;

                    let token = generate_random_string(32);
                    let rum_token = format!("rum{}", generate_random_string(16));

                    db::org_users::add_with_flags(
                        org_id,
                        &email,
                        UserRole::SreAgent,
                        &token,
                        Some(rum_token),
                        true,
                    )
                    .await?;
                } else {
                    // Return the original error for non-"not found" failures
                    return Err(err);
                }
            }
        }
    }

    // Always ensure FGA is set up — both calls are idempotent, so this self-heals
    // accounts provisioned by the DB migration (which has no FGA access).
    if get_openfga_config().enabled {
        let mut tuples = vec![];
        get_add_user_to_org_tuples(org_id, &email, &UserRole::SreAgent.to_string(), &mut tuples);
        if let Err(e) = update_tuples(tuples, vec![]).await {
            log::error!("Error adding SRE agent to org '{org_id}' in openfga: {e}");
        }

        if let Err(e) = create_and_assign_sre_readonly_role(org_id, &email).await {
            log::error!(
                "Failed to create/assign sre-readonly role for SRE agent in org '{org_id}': {e}"
            );
        }
    }

    Ok(())
}

/// Returns the (email, token) credentials for the SysRcaAgent service account in the given org.
/// Creates the account if it does not yet exist, and self-heals FGA tuples
/// regardless of whether the DB row already existed.
///
/// The DB migration (`m20260331_000001_create_sys_rca_agent_service_accounts`)
/// provisions the `users` / `org_users` rows but cannot touch OpenFGA. Without
/// running `ensure_sys_rca_agent` on every call, migration-provisioned accounts
/// authenticate successfully but carry zero RBAC grants — MCP then returns an
/// empty tool list, the agent comes up tool-less, and RCA fails with a
/// "Tool 'GetIncident' not found" error.
#[cfg(feature = "enterprise")]
pub async fn get_sre_agent_credentials(org_id: &str) -> Result<(String, String), anyhow::Error> {
    let email = sre_agent_email(org_id);

    // Always run the self-heal: creates the DB row if missing AND ensures FGA
    // tuples exist. Both branches inside ensure_sys_rca_agent are idempotent.
    ensure_sys_rca_agent(org_id).await?;

    match db::org_users::get(org_id, &email).await {
        Ok(record) => Ok((email, record.token)),
        Err(_) => Err(anyhow::anyhow!(
            "SysRcaAgent SA not found for org '{org_id}' after ensure_sys_rca_agent"
        )),
    }
}

#[cfg(test)]
mod tests {
    use infra::{db as infra_db, table as infra_table};

    use super::*;
    use crate::{common::meta::user::UserRequest, users};

    fn summary_stream(name: &str, stream_type: StreamType) -> Stream {
        stream::stream_res(
            "summary_org",
            name,
            stream_type,
            arrow_schema::Schema::empty(),
            None,
        )
    }

    #[test]
    fn test_summarize_streams_does_not_count_system_streams_as_user_data() {
        let streams = [summary_stream(
            "_o2_alert_calibration_digests",
            StreamType::Logs,
        )];
        let (summary, _) = summarize_streams("summary_org", &streams);
        assert_eq!(summary.num_streams, 1);
        assert_eq!(summary.num_user_streams, 0);
    }

    #[test]
    fn test_summarize_streams_counts_a_customer_stream_named_like_a_meta_stream() {
        let streams = [summary_stream(usage::ERROR_STREAM, StreamType::Logs)];
        let (summary, _) = summarize_streams("acme", &streams);
        assert_eq!(summary.num_user_streams, 1);
        let (summary, _) = summarize_streams(META_ORG_ID, &streams);
        assert_eq!(summary.num_user_streams, 0);
    }

    #[test]
    fn test_summarize_streams_does_not_count_slo_slices_as_user_data() {
        let streams = [summary_stream(
            config::meta::slo::stream::SLO_SLICES_STREAM,
            StreamType::Logs,
        )];
        let (summary, _) = summarize_streams("acme", &streams);
        assert_eq!(summary.num_streams, 1);
        assert_eq!(summary.num_user_streams, 0);
    }

    #[test]
    fn test_summarize_streams_counts_user_streams() {
        let streams = [
            summary_stream("_o2_alert_calibration_digests", StreamType::Logs),
            summary_stream(usage::TRIGGERS_STREAM, StreamType::Logs),
            summary_stream("default", StreamType::Logs),
            summary_stream("cpu_usage", StreamType::Metrics),
        ];
        let (summary, has_trigger_stream) = summarize_streams("summary_org", &streams);
        assert_eq!(summary.num_streams, 4);
        assert_eq!(summary.num_user_streams, 2);
        assert!(has_trigger_stream);
    }

    // TODO: move these tests to integration tests,
    // the below test case will fail as is_root_user()
    // will not work as watchers are not initialized
    #[tokio::test]
    #[ignore]
    async fn test_organization() {
        let org_id = "default";
        let user_id = "user-org-1@example.com";
        let init_user = "root@example.com";
        let pwd = "Complexpass#123";

        infra_db::create_table().await.unwrap();
        infra_table::create_user_tables().await.unwrap();
        check_and_create_org_without_ofga(org_id).await.unwrap();
        users::create_root_user_if_not_exists(
            org_id,
            UserRequest {
                email: init_user.to_string(),
                password: pwd.to_string(),
                role: common::meta::user::UserOrgRole {
                    base_role: config::meta::user::UserRole::Root,
                    custom_role: None,
                },
                first_name: "root".to_owned(),
                last_name: "".to_owned(),
                is_external: false,
                token: None,
            },
        )
        .await
        .unwrap();

        let resp = users::post_user(
            org_id,
            UserRequest {
                email: user_id.to_string(),
                password: "pass".to_string(),
                role: common::meta::user::UserOrgRole {
                    base_role: config::meta::user::UserRole::Admin,
                    custom_role: None,
                },
                first_name: "admin".to_owned(),
                last_name: "".to_owned(),
                is_external: false,
                token: None,
            },
            init_user,
        )
        .await;
        assert!(resp.is_ok());
        let resp = resp.unwrap();
        println!("Test organization resp: {:?}", resp.body());
        assert!(resp.status().is_success());

        let resp = get_passcode(Some(org_id), user_id).await.unwrap();
        let passcode = resp.passcode.clone();
        assert!(!resp.passcode.is_empty());

        let resp = update_passcode(Some(org_id), user_id).await.unwrap();
        assert_ne!(resp.passcode, passcode);
    }

    #[tokio::test]
    async fn create_org_refuses_root_as_its_service_account() {
        let root = "create-org-root@example.com";
        infra_db::create_table().await.unwrap();
        infra_table::create_user_tables().await.unwrap();
        // `is_root_user` reads the org-user cache, which nothing populates under test.
        ORG_USERS.insert(
            format!("{DEFAULT_ORG}/{root}"),
            table::org_users::OrgUserRecord {
                role: UserRole::Root,
                token: "root-token".to_string(),
                rum_token: None,
                org_id: DEFAULT_ORG.to_string(),
                email: root.to_string(),
                created_at: 0,
                allow_static_token: true,
            },
        );
        for email in [root.to_string(), format!(" {} ", root.to_uppercase())] {
            let mut org = Organization {
                identifier: String::new(),
                name: "root_as_service_account".to_string(),
                org_type: String::new(),
                service_account: Some(email.clone()),
            };
            let result = create_org(&mut org, root, None, false).await;
            assert!(result.is_err(), "{email:?} was accepted");
        }
        let orgs = list_all_orgs(None).await.unwrap();
        assert!(orgs.iter().all(|o| o.name != "root_as_service_account"));
    }

    #[tokio::test]
    async fn rotating_the_org_passcode_rotates_its_writer_tokens() {
        use crate::ingestion::feature_writer::{self, FeatureWriter, tests::meta_store};
        meta_store().await;
        let org = format!("demo-org-rotate-{}", config::utils::time::now_micros());
        crate::ingestion_tokens::create_default_token(&org, "system")
            .await
            .unwrap();
        feature_writer::token(FeatureWriter::AlertCalibration, &org)
            .await
            .unwrap();
        crate::ingestion_tokens::create_token(&org, "ci-collector", "", "admin@demo-org", false)
            .await
            .unwrap();
        let values = || async {
            let mut rows = db::org_ingestion_tokens::list_by_org(&org).await.unwrap();
            rows.sort_by(|a, b| a.name.cmp(&b.name));
            rows.into_iter()
                .map(|r| (r.name, r.token))
                .collect::<Vec<_>>()
        };
        let before = values().await;
        let passcode = rotate_org_passcode(&org).await.unwrap();
        let after = values().await;
        let changed: Vec<&str> = before
            .iter()
            .zip(&after)
            .filter(|(b, a)| b.1 != a.1)
            .map(|(b, _)| b.0.as_str())
            .collect();
        assert_eq!(changed, ["_o2_alert_calibration", "default"]);
        assert!(after.contains(&("default".to_string(), passcode)));
    }

    fn assert_plain_rotation_failure(err: &anyhow::Error) {
        let msg = err.to_string();
        assert_eq!(
            msg,
            FeatureWriter::AlertCalibration.rotation_failed_message()
        );
        for internal in [
            "_o2_",
            "demo-org",
            "row 42",
            "connection reset",
            "not found",
        ] {
            assert!(!msg.contains(internal), "{msg}");
        }
    }

    #[test]
    fn a_failed_writer_token_lookup_fails_the_rotation() {
        let reads = vec![
            (
                FeatureWriter::AlertCalibration,
                Err(anyhow::anyhow!("connection reset reading token row 42")),
            ),
            (FeatureWriter::AutoObserve, Ok(None)),
        ];
        let err = system_writers("demo-org", reads).unwrap_err();
        assert_plain_rotation_failure(&err);
    }

    #[test]
    fn only_system_made_writer_tokens_are_rotated() {
        use FeatureWriter::{AlertCalibration, AutoObserve};
        let cases: [(Option<&str>, Option<&str>, &[FeatureWriter]); 4] = [
            (
                Some("system"),
                Some("system"),
                &[AlertCalibration, AutoObserve],
            ),
            (Some("system"), Some("admin@demo-org"), &[AlertCalibration]),
            (None, Some("system"), &[AutoObserve]),
            (Some("admin@demo-org"), None, &[]),
        ];
        for (calibration, autoobserve, want) in cases {
            let read = |c: Option<&str>| Ok(c.map(str::to_string));
            let reads = vec![
                (AlertCalibration, read(calibration)),
                (AutoObserve, read(autoobserve)),
            ];
            let got = system_writers("demo-org", reads).unwrap();
            assert_eq!(got, want, "{calibration:?} {autoobserve:?}");
        }
    }

    #[tokio::test]
    async fn a_failed_writer_token_rotation_fails_the_rotation_and_keeps_default() {
        use crate::ingestion::feature_writer::tests::meta_store;
        meta_store().await;
        let org = format!("demo-org-rotate-fail-{}", config::utils::time::now_micros());
        crate::ingestion_tokens::create_default_token(&org, "system")
            .await
            .unwrap();
        let default_token = || async {
            infra::table::org_ingestion_tokens::get_by_name_rw(&org, "default")
                .await
                .unwrap()
                .unwrap()
                .token
        };
        let before = default_token().await;
        // The org has no `_o2_alert_calibration` row, so the store fails to rotate it.
        let err = rotate_writers_then_default(&org, &[FeatureWriter::AlertCalibration])
            .await
            .unwrap_err();
        assert_plain_rotation_failure(&err);
        assert_eq!(default_token().await, before);
    }

    #[test]
    fn test_service_account_rotation_never_uses_org_ingestion_token() {
        // The bug: rotating a service account returned the org "default"
        // ingestion token (o2oi_…) when one existed. A service account must
        // always rotate its own token, regardless of the org token.
        assert!(!should_use_org_ingestion_token(true, true));
        assert!(!should_use_org_ingestion_token(true, false));
    }

    #[test]
    fn test_org_passcode_rotation_uses_org_ingestion_token_when_present() {
        // Non-service-account (org-level) passcode rotation keeps the original
        // behavior: rotate the org "default" ingestion token when it exists.
        assert!(should_use_org_ingestion_token(false, true));
        // …and falls back to the user token when no org token exists.
        assert!(!should_use_org_ingestion_token(false, false));
    }

    #[test]
    fn test_is_system_service_account_valid() {
        // Constructed the same way as ensure_sys_rca_agent does it
        let email = format!("{O2_SRE_AGENT_EMAIL_PREFIX}myorg{O2_SRE_AGENT_EMAIL_SUFFIX}");
        assert!(is_system_service_account(&email));
    }

    #[test]
    fn test_is_system_service_account_regular_user() {
        assert!(!is_system_service_account("user@example.com"));
        assert!(!is_system_service_account("admin@openobserve.ai"));
    }

    #[test]
    fn test_is_system_service_account_prefix_only() {
        // Has prefix but not suffix
        let email = format!("{O2_SRE_AGENT_EMAIL_PREFIX}someorg@notinternal.com");
        assert!(!is_system_service_account(&email));
    }

    #[test]
    fn test_is_system_service_account_suffix_only() {
        // Has suffix but not prefix
        let email = format!("regularuser{O2_SRE_AGENT_EMAIL_SUFFIX}");
        assert!(!is_system_service_account(&email));
    }

    #[test]
    fn test_is_system_service_account_empty() {
        assert!(!is_system_service_account(""));
    }

    #[test]
    fn test_should_mask_token_no_org() {
        // Without an org context, masking is never applied
        assert!(!should_mask_token(None, "user@example.com"));
    }

    #[test]
    fn test_validate_auto_created_org_id_accepts_identifiers() {
        for org_id in [
            "default",
            "_meta",
            "acme-corp",
            "team_1",
            "Org2",
            "v4",
            "v2org",
            "api_v2",
        ] {
            assert!(
                validate_auto_created_org_id(org_id).is_ok(),
                "expected {org_id} to be accepted"
            );
        }
    }

    #[tokio::test]
    async fn test_remove_org_refuses_meta_org() {
        let err = remove_org(META_ORG_ID).await.unwrap_err();
        assert_eq!(err.to_string(), "Cannot delete meta organization");
    }

    #[tokio::test]
    async fn test_accept_invitation_rejects_non_active_org() {
        use common::{infra::config::ORG_STATUS_CACHE, meta::organization::OrgStatus};

        let org = "invitegateorg";
        let _ = infra_db::create_table().await;
        let _ = infra_table::create_user_tables().await;
        check_and_create_org_without_ofga(org).await.unwrap();
        refuse_inactive_invite_org(org).await.unwrap();
        for status in [
            OrgStatus::Blocked,
            OrgStatus::PendingDeletion,
            OrgStatus::Deleting,
            OrgStatus::Deleted,
        ] {
            ORG_STATUS_CACHE.insert(org.to_string(), status.clone());
            let refused = refuse_inactive_invite_org(org).await;
            ORG_STATUS_CACHE.remove(org);
            assert!(
                refused.is_err(),
                "an invite into a {status:?} org was accepted"
            );
        }
        assert!(
            refuse_inactive_invite_org("invitegate-never-created")
                .await
                .is_err()
        );
    }

    #[cfg(feature = "cloud")]
    #[tokio::test]
    async fn test_accept_invitation_joins_under_the_stored_email_spelling() {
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
        infra_db::create_table().await.unwrap();
        infra::db_init().await.unwrap();
        infra_table::migrate().await.unwrap();
        o2_enterprise::enterprise::cloud::migrate().await.unwrap();
        let now = Utc::now().timestamp_micros();
        for (case, respell) in [
            ("exact", str::to_string as fn(&str) -> String),
            ("lower", |email| email.to_lowercase()),
            ("upper", |email| email.to_uppercase()),
        ] {
            let org = format!("invitecase{case}{now}");
            let stored = format!("Invite.{case}-{now}@Example.com");
            check_and_create_org_without_ofga(&org).await.unwrap();
            db::user::add(&config::meta::user::DBUser {
                email: stored.clone(),
                first_name: String::new(),
                last_name: String::new(),
                password: String::new(),
                salt: String::new(),
                organizations: vec![],
                is_external: true,
                password_ext: None,
            })
            .await
            .unwrap();
            let invites = org_invites::add_many(
                &UserRole::Editor.to_string(),
                "inviter@example.com",
                &org,
                now + 3_600_000_000,
                vec![stored.to_lowercase()],
            )
            .await
            .unwrap();

            accept_invitation(&respell(&stored), &invites[0].1, true)
                .await
                .unwrap();
            let member = infra_table::org_users::get(&org, &stored).await.unwrap();
            assert_eq!(member.email, stored, "{case}");
            assert_eq!(member.role, UserRole::Editor, "{case}");
        }
    }

    #[tokio::test]
    async fn test_an_invite_is_refused_as_accepting_it_would_be() {
        let refused = Some((403, INVITE_REFUSED));
        #[rustfmt::skip]
        let cases = [
            ("an unknown token, or another account's: the lookup by token and email misses", Some(invite_not_found(anyhow::anyhow!("not found"))), refused),
            ("expired", usable_invite(1, true, 2).err(), refused),
            ("expired and used", usable_invite(1, false, 2).err(), refused),
            ("used", usable_invite(3, false, 2).err(), Some((400, INVITE_NO_LONGER_VALID))),
            ("pending, as a domain join that skipped its org leaves it", usable_invite(3, true, 2).err(), None),
        ];
        let mut refused_bodies = HashSet::new();
        for (name, error, want) in cases {
            let Some(error) = error else {
                assert_eq!(want, None, "{name}");
                continue;
            };
            let response = invite_error_response(&error);
            let status = response.status().as_u16();
            let body = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap();
            let answer: json::Value = json::from_slice(&body).unwrap();
            let message = answer["message"].as_str().unwrap_or_default();
            assert_eq!(Some((status, message)), want, "{name}");
            if status == 403 {
                refused_bodies.insert(body);
            }
        }
        assert_eq!(refused_bodies.len(), 1, "every refusal has the same body");
    }

    #[test]
    fn test_validate_auto_created_org_id_rejects_unsafe_identifiers() {
        // Non-ascii, control bytes, path separators and spaces all reach object store keys,
        // headers and log lines verbatim when an org is auto-provisioned.
        for org_id in ["", "Q\u{b4}\u{ed}\u{cd}j", "a\u{11}b", "a/b", "a b", "a.b"] {
            assert!(
                validate_auto_created_org_id(org_id).is_err(),
                "expected {org_id:?} to be rejected"
            );
        }
    }

    #[test]
    fn test_validate_auto_created_org_id_follows_the_org_column_limit() {
        let fits = "o".repeat(infra::file_list::ORG_ID_MAX_LEN);
        assert!(validate_auto_created_org_id(&fits).is_ok());
        let long_org = format!("{fits}o");
        assert!(validate_auto_created_org_id(&long_org).is_err());
    }

    #[test]
    fn test_validate_auto_created_org_id_rejects_api_version_prefixes() {
        for org_id in ["v1", "v2", "v3", "V2"] {
            let err = validate_auto_created_org_id(org_id).unwrap_err();
            assert!(err.to_string().contains("reserved"), "{org_id}: {err}");
        }
    }

    #[test]
    fn test_validate_auto_created_org_id_rejects_the_public_dashboards_prefix() {
        for org_id in ["public_dashboards", "Public_Dashboards"] {
            let err = validate_auto_created_org_id(org_id).unwrap_err();
            assert!(err.to_string().contains("reserved"), "{org_id}: {err}");
        }
    }

    #[test]
    fn test_validate_auto_created_org_id_rejects_static_api_prefixes() {
        for org_id in [
            "status_pages_public",
            "Status_Pages_Public",
            "slack",
            "public",
            "invites",
        ] {
            let err = validate_auto_created_org_id(org_id).unwrap_err();
            assert!(err.to_string().contains("reserved"), "{org_id}: {err}");
        }
    }

    #[tokio::test]
    async fn test_auto_provisioning_names_an_operator_block_apart_from_a_deletion() {
        use common::{infra::config::ORG_STATUS_CACHE, meta::organization::OrgStatus};
        let mut texts = vec![];
        for (org, status) in [
            ("provision-refused-blocked", OrgStatus::Blocked),
            ("provision-refused-pending", OrgStatus::PendingDeletion),
        ] {
            ORG_STATUS_CACHE.insert(org.to_string(), status);
            let refused = refuse_deleted_org(org).await;
            ORG_STATUS_CACHE.remove(org);
            texts.push(refused.unwrap_err().to_string());
        }
        assert_eq!(
            texts,
            [
                "Organization provision-refused-blocked is blocked",
                "Organization provision-refused-pending is deleted",
            ]
        );
    }

    #[test]
    fn test_login_orgs_refuses_only_a_user_left_with_nothing_but_blocked_orgs() {
        use LoginOrgs::*;
        // (usable org left, pending invite, a blocked org) -> outcome
        let table = [
            ((true, false, false), UseUsable),
            ((true, true, false), UseUsable),
            ((true, false, true), UseUsable),
            ((true, true, true), UseUsable),
            ((false, true, false), AwaitInvites),
            ((false, true, true), AwaitInvites),
            ((false, false, true), RefuseBlocked),
            ((false, false, false), CreateDefault),
        ];
        for ((usable, invites, blocked), expected) in table {
            assert_eq!(
                login_orgs(usable, invites, blocked),
                expected,
                "usable={usable} invites={invites} blocked={blocked}"
            );
        }
    }

    #[tokio::test]
    async fn test_a_batch_invites_non_members_and_lists_members_without_an_invite() {
        let asked: Vec<String> = [
            "gina@acme.io",
            "carol@acme.io",
            "ed@globex.io",
            "carol@acme.io",
            "fay@free.io",
        ]
        .map(String::from)
        .to_vec();
        let members = HashMap::from([("gina@acme.io".to_string(), UserRole::Viewer)]);
        let fay = not_invited("fay@free.io", NotInvitedReason::FreeOrgLimit, Some(3));
        let refused = HashMap::from([("fay@free.io".to_string(), fay.clone())]);
        let row = |email: &str, status, role: Option<&str>| InviteeResult {
            email: email.to_string(),
            status,
            current_role: role.map(String::from),
            reason: None,
            reason_code: None,
            free_org_limit: None,
        };
        assert_eq!(
            invitee_results(&asked, &members, &refused),
            [
                row("gina@acme.io", InviteeStatus::Member, Some("viewer")),
                row("carol@acme.io", InviteeStatus::Invited, None),
                row("ed@globex.io", InviteeStatus::Invited, None),
                fay,
            ]
        );
        for (invitee, domain_allowed, want) in [
            ("no-at-sign", false, Some(NotInvitedReason::InvalidEmail)),
            (
                "ed@blocked.io",
                false,
                Some(NotInvitedReason::DomainNotAllowed),
            ),
            ("ed@globex.io", true, None),
        ] {
            let got = address_refusal(invitee, async |_: &str| domain_allowed).await;
            assert_eq!(
                got, want,
                "a value with no @ is not a refused domain: {invitee}"
            );
        }
    }

    #[tokio::test]
    async fn test_a_domain_join_takes_the_role_of_a_usable_invite_to_that_org() {
        let invite = |org_id: &str, role: &str, state: &str, expires_at| JoinInvite {
            org_id: org_id.into(),
            token: "t".into(),
            role: role.into(),
            pending: state == "pending",
            accepted: state == "accepted",
            expires_at,
        };
        let pending = |org_id, role| vec![invite(org_id, role, "pending", 9)];
        let accepted = || vec![invite("acme", "editor", "accepted", 1)];
        let took = |role| DomainJoin::Invited(role, "t".into());
        let mapped = |read: &[&str]| {
            DomainJoin::Mapped(
                UserRole::Viewer,
                read.iter().map(|t| t.to_string()).collect(),
            )
        };
        let newer = JoinInvite {
            token: "t2".into(),
            ..invite("acme", "admin", "pending", 9)
        };
        // `reads` are the store's answers to the join's first and second read, as other joins and
        // revokes change it; `claimed` is what the conditional claim answers.
        for (name, bound, reads, claimed, want) in [
            ("nothing at all", true, [vec![], vec![]], true, mapped(&[])),
            (
                "claim won",
                true,
                [pending("acme", "editor"), vec![]],
                true,
                took(UserRole::Editor),
            ),
            (
                "accepted only by the second read",
                true,
                [vec![], accepted()],
                true,
                took(UserRole::Editor),
            ),
            (
                "pending expired but accepted by a claim that landed",
                true,
                [vec![invite("acme", "editor", "pending", 1)], accepted()],
                true,
                took(UserRole::Editor),
            ),
            (
                "claim lost, then the other join crashed",
                true,
                [pending("acme", "editor"), accepted()],
                false,
                took(UserRole::Editor),
            ),
            (
                "revoked before the claim",
                true,
                [pending("acme", "admin"), vec![]],
                false,
                mapped(&["t"]),
            ),
            (
                "invite to another org",
                true,
                [pending("globex", "admin"), vec![]],
                true,
                mapped(&[]),
            ),
            (
                "declined",
                true,
                [vec![invite("acme", "editor", "declined", 9)], vec![]],
                true,
                mapped(&["t"]),
            ),
            (
                "an invite never grants root",
                true,
                [pending("acme", "root"), vec![]],
                true,
                mapped(&["t"]),
            ),
            (
                "bound domain, through its method: a pending admin invite is accepted",
                true,
                [pending("acme", "admin"), vec![]],
                true,
                took(UserRole::Admin),
            ),
            (
                "unbound domain: a pending admin invite leaves that org to the invite",
                false,
                [pending("acme", "admin"), vec![]],
                true,
                DomainJoin::Skip,
            ),
            (
                "unbound domain: an org the invites do not name joins with the mapping role",
                false,
                [pending("globex", "admin"), vec![]],
                true,
                mapped(&[]),
            ),
            (
                "unbound domain: an expired invite joins with the mapping role",
                false,
                [
                    vec![invite("acme", "admin", "pending", 1)],
                    vec![invite("acme", "admin", "pending", 1)],
                ],
                true,
                mapped(&["t"]),
            ),
            (
                "unbound domain: an invite created after the join read survives its cleanup",
                false,
                [
                    vec![invite("acme", "admin", "pending", 1)],
                    vec![invite("acme", "admin", "pending", 1), newer],
                ],
                true,
                mapped(&["t"]),
            ),
        ] {
            let mut reads = reads.into_iter();
            let stored = || {
                let read = reads.next().unwrap_or_default();
                async move { Ok(read) }
            };
            let claims = std::cell::Cell::new(0);
            let claim = |_token: String| {
                claims.set(claims.get() + 1);
                async move { Ok(claimed) }
            };
            let joined = claim_domain_join_role(UserRole::Viewer, "acme", bound, 5, stored, claim)
                .await
                .unwrap();
            assert_eq!(joined, want, "{name}");
            assert!(
                bound || claims.get() == 0,
                "{name}: the invite stays pending"
            );
        }
        let unread = || async { Err(anyhow::anyhow!("invite store down")) };
        let claim = |_token: String| async move { Ok(true) };
        assert!(
            claim_domain_join_role(UserRole::Viewer, "acme", true, 5, unread, claim)
                .await
                .is_err(),
            "unread invites refuse the join, so the default role never replaces an invited one"
        );
    }
}
