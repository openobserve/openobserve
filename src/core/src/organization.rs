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
        dashboards::ListDashboardsParams,
        pipeline::components::PipelineSource,
        self_reporting::usage,
        stream::StreamType,
        user::{UserOrg, UserRole},
    },
    utils::{json, rand::generate_random_string, time},
};
#[cfg(feature = "cloud")]
use db::organization::get_org_setting;
use db::{self, org_users, user::is_root_user};
use infra::table::{self, org_users::UserOrgExpandedRecord};
#[cfg(feature = "enterprise")]
use o2_openfga::config::get_config as get_openfga_config;
use stream::get_streams;
#[cfg(feature = "cloud")]
use {
    chrono::{Duration, Utc},
    common::meta::organization::{
        OrganizationInviteResponse, OrganizationInviteUserRecord, OrganizationInvites,
    },
    config::{SMTP_CLIENT, get_config},
    lettre::{AsyncTransport, Message, message::SinglePart},
    o2_enterprise::enterprise::cloud::{
        InvitationRecord, OrgInviteStatus, billing_group::add_as_billing_member,
        billings::get_billing_by_org_id, org_invites,
    },
};

#[cfg(feature = "cloud")]
use super::self_reporting::cloud_events::{CloudEvent, EventType, enqueue_cloud_event};
#[cfg(feature = "cloud")]
use crate::org_domain_ownership::get_cached_org_for_domain;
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
    users::add_admin_to_org,
};

const MASKED_TOKEN: &str = "NOT_AVAILABLE";
// API version and public dashboard route prefixes: such an org id makes `/api/<id>/` ambiguous.
const RESERVED_ORG_IDS: [&str; 4] = ["v1", "v2", "v3", "public_dashboards"];
#[cfg(feature = "cloud")]
const INVITE_ROLE_REFUSED: &str = "Invitations can grant Admin, Editor, Viewer or User";
#[cfg(feature = "cloud")]
const INVITE_NO_LONGER_VALID: &str = "This invitation is no longer valid";

/// What a cloud login does with a user's orgs once the orgs every gate refuses are dropped.
#[cfg(any(feature = "cloud", test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LoginOrgs {
    UseUsable,
    AwaitInvites,
    RefuseBlocked,
    CreateDefault,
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
    let dashboards = table::dashboards::list(ListDashboardsParams::new(org_id))
        .await
        .unwrap_or_default();

    OrgSummary {
        streams: stream_summary,
        pipelines: pipeline_summary,
        alerts: alert_summary,
        total_functions: functions.len() as i64,
        total_dashboards: dashboards.len() as i64,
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
    Ok(list_orgs_by_user_with_created_at(user_email)
        .await?
        .into_iter()
        .map(|(org, _)| org)
        .collect())
}

/// Same as [`list_orgs_by_user`], paired with each org's (not the membership's) creation time.
pub async fn list_orgs_by_user_with_created_at(
    user_email: &str,
) -> Result<Vec<(Organization, i64)>, anyhow::Error> {
    let records = db::org_users::list_orgs_by_user(user_email).await?;
    Ok(records
        .into_iter()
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
        let mut free_org_count = 0;
        let mut payer_org_checked = false;
        for org in orgs {
            let billings = get_billing_by_org_id(&org.identifier).await?;
            if billings.is_none() {
                free_org_count += 1;
            }

            // this check here allows us to use same db call to check eligibility if possible
            // instead of having to make another db call when we already had info of this org
            if let Some(oid) = _make_billed_member_of.as_ref()
                && &org.identifier == oid
            {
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
                payer_org_checked = true;
            }
        }
        // if we allow creating a new org, the free org count would be max+1
        // hence check of >= rather than >
        if free_org_count >= o2cfg.cloud.max_free_orgs_allowed {
            return Err(anyhow::anyhow!(
                "A user cannot be part of more than {} free organizations.",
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
                use crate::users::create_service_account_if_not_exists;
                create_service_account_if_not_exists(service_account_email).await?;

                // Add service account to the org with ServiceAccount role
                // Set allow_static_token = false to force use of assume_service_account API
                use config::{meta::user::UserRole, utils::rand::generate_random_string};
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

/// Refuses joining a free org when the user is already in the maximum number of free orgs.
#[cfg(feature = "cloud")]
async fn refuse_free_org_limit(org_id: &str, user_email: &str) -> Result<(), anyhow::Error> {
    if get_billing_by_org_id(org_id).await?.is_some() {
        return Ok(());
    }
    let max = o2_enterprise::enterprise::common::config::get_config()
        .cloud
        .max_free_orgs_allowed;
    let mut free_org_count = 0;
    for org in list_orgs_by_user(user_email).await? {
        if get_billing_by_org_id(&org.identifier).await?.is_none() {
            free_org_count += 1;
        }
    }
    // Counting the org being joined, the user would be at count + 1.
    if free_org_count >= max {
        return Err(anyhow::anyhow!(
            "User is already a part of {max} free organization. A user cannot join more than {max} free organizations."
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
            Err(anyhow::anyhow!("Error creating org: {}", e))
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
            Err(anyhow::anyhow!("Error creating org: {}", e))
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
    use org_invites::{get_invite_email_body, get_invite_email_subject};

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

    for invitee in &invites.invites {
        match get_user(Some(org_id), invitee).await {
            None => {}
            Some(_) => {
                return Err(anyhow::anyhow!(
                    "user with email {invitee} already part of the organization"
                ));
            }
        }

        if o2_enterprise::enterprise::cloud::email::check_email(invitee)
            .await
            .is_err()
        {
            return Err(anyhow::anyhow!("Email Domain not allowed for {invitee}"));
        }

        let Some((_, domain)) = invitee.split_once('@') else {
            return Err(anyhow::anyhow!("invalid email id {invitee}"));
        };

        if let Some(linked_org) = get_cached_org_for_domain(domain).await {
            let settings = get_org_setting(&linked_org).await?;
            for mapping in settings.domain_org_mappings {
                if mapping.domain == domain && mapping.org_id == org_id {
                    return Err(anyhow::anyhow!(
                        "invitee '{invitee}' domain is already mapped to org {org_id} so cannot send invite"
                    ));
                }
            }
        }

        if get_billing_by_org_id(org_id).await?.is_none() {
            // If the org we are inviting to is paid, its fine to send invitations
            // irrespective of what other orgs invitees are part of.
            // if it is a free org, we must check that the orgs invitee is already part
            // of are all paid, as one user cannot be part of more than one free org.
            let o2cfg = o2_enterprise::enterprise::common::config::get_config();
            let mut free_org_count = 0;
            let invitee_orgs = list_orgs_by_user(invitee).await?;
            for org in invitee_orgs {
                let billings = get_billing_by_org_id(&org.identifier).await?;
                if billings.is_none() {
                    free_org_count += 1;
                }
            }
            // if we allow the invite the potential count would be max+1 (after accepting)
            // hence >= instead of >
            if free_org_count >= o2cfg.cloud.max_free_orgs_allowed {
                return Err(anyhow::anyhow!(
                    "Invitee {invitee} is already part of {} free organizations, cannot be invited in this organization.",
                    o2cfg.cloud.max_free_orgs_allowed
                ));
            }
        }
    }
    if let Some(org) = get_org(org_id).await {
        let expires_at = Utc::now().timestamp_micros()
            + Duration::days(cfg.common.org_invite_expiry as i64)
                .num_microseconds()
                .unwrap();

        org_invites::add_many(
            &invites.role.to_string(),
            &user_email.to_lowercase(),
            org_id,
            expires_at,
            invites.invites.clone(),
        )
        .await?;

        if cfg.smtp.smtp_enabled {
            // TODO: Use an env to decide whether to send email or not
            let mut email = Message::builder()
                .from(cfg.smtp.smtp_from_email.parse()?)
                .subject(get_invite_email_subject(&org.name));
            for invite in invites.invites.iter() {
                email = email.to(invite.parse()?);
            }
            if !cfg.smtp.smtp_reply_to.is_empty() {
                email = email.reply_to(cfg.smtp.smtp_reply_to.parse()?);
            }
            let msg =
                get_invite_email_body(org_id, &org.name, &inviter_name, invites.role, expires_at);
            let email = email.singlepart(SinglePart::html(msg)).unwrap();

            // Send the email
            match SMTP_CLIENT.as_ref().unwrap().send(email).await {
                Ok(resp) => {
                    log::info!("sent invite email response code: {}", resp.code());
                }
                Err(e) => {
                    log::error!("Error sending email for invitation: {}", e);
                }
            }
        }
        Ok(OrganizationInviteResponse {
            data: Default::default(),
            message: "Member invitation created successfully".to_owned(),
        })
    } else {
        Err(anyhow::anyhow!("Organization doesn't exist"))
    }
}

#[cfg(feature = "cloud")]
pub async fn accept_invitation(user_email: &str, invite_token: &str) -> Result<(), anyhow::Error> {
    use std::str::FromStr;

    use crate::db::org_users::get_cached_user_org;

    let user_email = user_email.to_lowercase();
    let user_email = user_email.as_str();
    let invite = org_invites::get_by_token_user(invite_token, user_email)
        .await
        .map_err(|e| {
            log::info!("error getting invite token for email {user_email} : {e}");
            anyhow::anyhow!("Provided Token is not valid for this email id")
        })?;

    let now = chrono::Utc::now().timestamp_micros();

    if invite.expires_at < now {
        return Err(anyhow::anyhow!("Invalid token"));
    }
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
    refuse_free_org_limit(&org_id, user_email).await?;

    // The database decides: a declined, revoked, accepted or expired invitation changes no row.
    if !org_invites::claim(invite_token, user_email, OrgInviteStatus::Accepted, now).await? {
        return Err(anyhow::anyhow!(INVITE_NO_LONGER_VALID));
    }

    if get_cached_user_org(&org_id, user_email).is_some() {
        log::info!("user {user_email} is already part of {org_id}; invite marked accepted");
        return Ok(());
    }

    org_users::add(
        &org_id,
        user_email,
        invite_role,
        &generate_random_string(16),
        Some(format!("rum{}", generate_random_string(16))),
    )
    .await
    .map_err(|e| anyhow::anyhow!("Failed to add user to org : {e}"))?;

    o2_openfga::authorizer::authz::add_user_to_org(&org_id, user_email, &invite.role).await;

    enqueue_cloud_event(CloudEvent {
        org_id: org.identifier.clone(),
        org_name: org.name.clone(),
        org_type: org.org_type.clone(),
        user: Some(user_email.to_string()),
        event: EventType::UserJoined,
        subscription_type: None,
        stream_name: None,
    })
    .await;
    Ok(())
}

#[cfg(feature = "cloud")]
pub async fn decline_invitation(
    user_email: &str,
    token: &str,
) -> Result<Vec<InvitationRecord>, anyhow::Error> {
    let invite = org_invites::get_by_token_user(token, &user_email.to_lowercase())
        .await
        .map_err(|e| {
            log::info!("error getting invite token for email {user_email} : {e}");
            anyhow::anyhow!("Provided Token is not valid for this email id")
        })?;

    let now = chrono::Utc::now().timestamp_micros();

    if invite.expires_at < now {
        return Err(anyhow::anyhow!("Invalid token"));
    }

    let claimed = org_invites::claim(
        token,
        &user_email.to_lowercase(),
        OrgInviteStatus::Rejected,
        now,
    )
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
    use config::{meta::user::UserRole, utils::rand::generate_random_string};
    use o2_openfga::authorizer::authz::{get_add_user_to_org_tuples, update_tuples};

    use crate::users::create_service_account_if_not_exists;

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
        let bounded = infra::file_list::org_id_violation(&long_org).is_some();
        assert_eq!(validate_auto_created_org_id(&long_org).is_err(), bounded);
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
}
