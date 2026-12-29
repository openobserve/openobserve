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
    get_config,
    meta::destinations::{Destination, DestinationType, Email, Module, Template},
};
use db::{
    self,
    alerts::{destinations::DestinationError, templates::TemplateError},
    authz::{remove_ownership, set_ownership},
    org_users, user,
};
use infra::table::templates::NAME_MAX_CHARS;
use sea_orm::TransactionTrait;

use crate::{auth::is_ofga_unsupported, common::meta::authz::Authz};

/// Helper function to ensure a prebuilt template exists for the given type.
/// Returns the template name if successful.
///
/// This function implements template reuse: if a template with the standardized
/// name already exists, it returns that name. Otherwise, it creates a new template
/// from the prebuilt configuration.
async fn ensure_prebuilt_template(
    org_id: &str,
    prebuilt_type: &str,
) -> Result<String, DestinationError> {
    let template_name = format!("prebuilt_{}", prebuilt_type);

    // CRITICAL: Check if template already exists (avoid duplicates)
    match db::alerts::templates::get(org_id, &template_name).await {
        Ok(_existing_template) => {
            // Template exists, reuse it
            log::info!(
                "Reusing existing template '{}' for org '{}' and prebuilt type '{}'",
                template_name,
                org_id,
                prebuilt_type
            );
            Ok(template_name)
        }
        Err(TemplateError::NotFound) => {
            // Template doesn't exist, create it from prebuilt config
            log::info!(
                "Creating new template '{}' for org '{}' and prebuilt type '{}'",
                template_name,
                org_id,
                prebuilt_type
            );

            // Load template definition from prebuilt config
            let mut template_def = config::prebuilt_loader::get_prebuilt_template(prebuilt_type)
                .ok_or_else(|| {
                    DestinationError::PrebuiltTemplateNotFound(prebuilt_type.to_string())
                })?;

            // Set org_id and name
            template_def.org_id = org_id.to_string();
            template_def.name = template_name.clone();
            template_def.is_default = false;

            // Save to database
            // Note: With unique constraint on (org, name), concurrent creates will fail
            // gracefully with a database constraint violation
            match db::alerts::templates::set(template_def).await {
                Ok(_) => {}
                Err(e) => {
                    let error_msg = e.to_string();
                    // Check if this is a duplicate key error (race condition)
                    if error_msg.contains("UNIQUE constraint")
                        || error_msg.contains("duplicate key")
                        || error_msg.contains("Duplicate entry")
                    {
                        // Template was created by another concurrent request
                        // This is expected behavior with the race condition fix
                        log::info!(
                            "Template '{}' for org '{}' already exists (concurrent creation)",
                            template_name,
                            org_id
                        );
                        return Ok(template_name);
                    }
                    // Other database errors should still fail
                    log::error!(
                        "Failed to create template '{}' for org '{}': {}",
                        template_name,
                        org_id,
                        e
                    );
                    return Err(DestinationError::TemplateCreationFailed(error_msg));
                }
            }

            log::info!(
                "Successfully created template '{}' for org '{}'",
                template_name,
                org_id
            );

            Ok(template_name)
        }
        Err(e) => {
            // Other error (DB failure, etc.)
            log::error!(
                "Error checking for template '{}' in org '{}': {}",
                template_name,
                org_id,
                e
            );
            Err(DestinationError::TemplateRetrievalFailed(e.to_string()))
        }
    }
}

/// Rejects a recipient list naming any non-member of the org. [strong]
async fn ensure_org_members(org_id: &str, recipients: &[String]) -> Result<(), DestinationError> {
    reject_non_members(org_member_split(org_id, recipients).await)
}

/// Passes a split with nobody skipped; a lookup error stays an error, not a non-member. [pure]
fn reject_non_members(
    split: Result<(Vec<String>, Vec<String>), anyhow::Error>,
) -> Result<(), DestinationError> {
    let (_, skipped) = split
        .map_err(|e| DestinationError::InfraError(infra::errors::Error::Message(e.to_string())))?;
    if skipped.is_empty() {
        Ok(())
    } else {
        Err(DestinationError::UserNotPermitted(skipped.join(", ")))
    }
}

/// The stored row of a save, read so a row this node cannot decode is never overwritten.
async fn existing(
    org_id: &str,
    name: &str,
    create: bool,
) -> Result<Option<Destination>, DestinationError> {
    match db::alerts::destinations::get(org_id, name).await {
        Ok(_) if create => Err(DestinationError::AlreadyExists),
        Ok(found) => Ok(Some(found)),
        Err(DestinationError::NotFound) => {
            if infra::table::destinations::exists_row(org_id, name).await? {
                return Err(super::slack_destination::newer_row(name));
            }
            if create {
                Ok(None)
            } else {
                Err(DestinationError::NotFound)
            }
        }
        Err(e) => Err(e),
    }
}

/// An alert saved against a webhook skipped the Jira checks, so a turn into Jira runs them now.
async fn check_jira_conversion(
    destination: &Destination,
    previous: Option<&Destination>,
) -> Result<(), DestinationError> {
    if !super::notifications::jira::becomes_jira(destination, previous) {
        return Ok(());
    }
    let conn = infra::db::get_orm_client_ro().await;
    let alerts = db::alerts::alert::list_with_folders_fully_decoded(
        conn,
        config::meta::alerts::alert::ListAlertsParams::new(&destination.org_id),
    )
    .await?;
    match super::notifications::jira::conversion_refusal(
        &destination.name,
        alerts.iter().map(|(_, alert)| alert),
    ) {
        Some(refusal) => Err(DestinationError::JiraAlertsUnsupported(refusal)),
        None => Ok(()),
    }
}

/// Writes the row in one transaction with the check of its refs, so a refused ref leaves the
/// stored row as it was; the cluster hears of it only after the commit.
async fn put_checked(
    mut destination: Destination,
    by: &str,
    if_match: Option<&str>,
) -> Result<Destination, DestinationError> {
    let txn = infra::db::get_orm_client_rw()
        .await
        .begin()
        .await
        .map_err(infra::errors::Error::from)?;
    let locked = stored_locked(&txn, &destination).await?;
    if let Some(expected) = if_match.map(etag_value) {
        let stored = locked.as_ref().ok_or(DestinationError::NotFound)?;
        if !revision_matches(expected, &stored.revision()) {
            return Err(DestinationError::Stale);
        }
    }
    // The token merges from the locked row, so a save that landed after our read is not undone.
    super::notifications::jira::keep_saved_token(&mut destination, locked.as_ref())?;
    #[cfg(feature = "enterprise")]
    o2_enterprise::enterprise::alerts::destination_refs::validate_saved(
        &txn,
        &destination.org_id,
        by,
        &destination,
    )
    .await
    .map_err(|e| DestinationError::SecretRef(e.as_str()))?;
    #[cfg(not(feature = "enterprise"))]
    let _ = by;
    let saved = infra::table::destinations::put_in(&txn, destination).await?;
    txn.commit().await.map_err(infra::errors::Error::from)?;
    db::alerts::destinations::announce(&saved).await?;
    Ok(saved)
}

/// The stored row, locked until the write commits so no other save lands between this read, the
/// revision check and the write; `None` when there is no row yet.
async fn stored_locked<C: sea_orm::ConnectionTrait>(
    txn: &C,
    destination: &Destination,
) -> Result<Option<Destination>, DestinationError> {
    let (org_id, name) = (&destination.org_id, &destination.name);
    Ok(infra::table::destinations::get_for_update_on(txn, org_id, name).await?)
}

/// Whether an `If-Match` tag names the stored revision; `*` names any, and an empty tag none,
/// since a revision is never empty. [pure]
fn revision_matches(expected: &str, stored: &str) -> bool {
    expected == "*" || expected == stored
}

/// The tag of an `If-Match` value: quotes and a weak prefix dropped. [pure]
fn etag_value(header: &str) -> &str {
    let tag = header.trim();
    tag.strip_prefix("W/").unwrap_or(tag).trim_matches('"')
}

/// A ref the URL slot refuses is named before the URL guard, which would only see bad text.
fn check_url_refs(url: &str) -> Result<(), DestinationError> {
    use config::meta::secret_refs::{UrlRefError, mentions_secrets, parse_url_template};
    if !mentions_secrets(url) {
        return Ok(());
    }
    match parse_url_template(url) {
        Err(UrlRefError::RefTypo) => Err(DestinationError::SecretRef("ref_typo")),
        Err(UrlRefError::RefNotAllowed) => Err(DestinationError::SecretRef("ref_not_allowed")),
        Ok(_) | Err(UrlRefError::Invalid) => Ok(()),
    }
}

pub async fn save(
    name: &str,
    destination: Destination,
    create: bool,
) -> Result<Destination, DestinationError> {
    save_by(name, destination, create, "").await
}

/// [`save`] by `by`, who becomes the `updated_by` of a channel default a Slack app save fills.
pub async fn save_by(
    name: &str,
    destination: Destination,
    create: bool,
    by: &str,
) -> Result<Destination, DestinationError> {
    save_in(
        &super::slack_destination::LiveEnv,
        name,
        destination,
        create,
        by,
        None,
    )
    .await
}

/// An update of `name` by `by`; a sent `If-Match` must name the stored revision, else 412.
pub async fn update_if_match(
    name: &str,
    destination: Destination,
    by: &str,
    if_match: Option<&str>,
) -> Result<Destination, DestinationError> {
    save_in(
        &super::slack_destination::LiveEnv,
        name,
        destination,
        false,
        by,
        if_match,
    )
    .await
}

/// [`save_by`] with the Slack and cluster reads a test can replace.
pub async fn save_in(
    env: &dyn super::slack_destination::SaveEnv,
    name: &str,
    mut destination: Destination,
    create: bool,
    by: &str,
    if_match: Option<&str>,
) -> Result<Destination, DestinationError> {
    // First validate the `destination` according to its `destination_type`
    match &mut destination.module {
        Module::Alert {
            destination_type, ..
        } => match destination_type {
            DestinationType::Email(email) => {
                if email.recipients.is_empty() {
                    return Err(DestinationError::EmptyEmail);
                }
                if !config::get_config().smtp.smtp_enabled {
                    return Err(DestinationError::SMTPUnavailable);
                }
                let lowercase_emails: Vec<String> = email
                    .recipients
                    .iter()
                    .map(|email| email.trim().to_lowercase())
                    .collect();
                ensure_org_members(&destination.org_id, &lowercase_emails).await?;
                email.recipients = lowercase_emails;
            }
            DestinationType::Http(endpoint) => {
                if endpoint.url.is_empty() {
                    return Err(DestinationError::EmptyUrl);
                }
                if config::meta::secret_refs::has_encoded_ref(&endpoint.url) {
                    return Err(DestinationError::SecretRef("ref_typo"));
                }
                check_url_refs(&endpoint.url)?;
                config::meta::servicenow::check(endpoint)
                    .map_err(DestinationError::ServiceNowSignIn)?;
                // Validate the URL (incl. DNS) before saving, so a fire never reaches an
                // internal service through a destination saved with a malicious URL.
                if let Err(e) =
                    common::utils::ssrf_guard::SsrfGuard::validate_destination_url_with_config_async(
                        &endpoint.url,
                    )
                    .await
                {
                    return Err(DestinationError::SsrfBlocked(e));
                }
            }
            DestinationType::Sns(aws_sns) => {
                if aws_sns.sns_topic_arn.is_empty() || aws_sns.aws_region.is_empty() {
                    return Err(DestinationError::InvalidSns);
                }
            }
            DestinationType::SlackApp(target) => {
                super::slack_destination::validate_fields(target)?;
            }
        },
        Module::Pipeline { endpoint, .. } => {
            if endpoint.url.is_empty() {
                return Err(DestinationError::EmptyUrl);
            }
            if config::meta::secret_refs::has_encoded_ref(&endpoint.url) {
                return Err(DestinationError::SecretRef("ref_typo"));
            }
            check_url_refs(&endpoint.url)?;
            if let Err(e) =
                common::utils::ssrf_guard::SsrfGuard::validate_destination_url_with_config_async(
                    &endpoint.url,
                )
                .await
            {
                return Err(DestinationError::SsrfBlocked(e));
            }
        }
    }

    if !name.is_empty() {
        destination.name = name.to_string();
    }
    destination.name = destination.name.trim().to_string();
    if destination.name.is_empty() {
        return Err(DestinationError::EmptyName);
    }
    if destination.name.contains('/') || is_ofga_unsupported(&destination.name) {
        return Err(DestinationError::InvalidName);
    }
    // Create only: older rows over the limit (SQLite does not enforce it) stay editable.
    if create && destination.name.chars().count() > NAME_MAX_CHARS {
        return Err(DestinationError::NameTooLong(NAME_MAX_CHARS));
    }

    let previous = existing(&destination.org_id, &destination.name, create).await?;
    if let Some(target) = super::slack_destination::slack_app_target(&destination) {
        super::slack_destination::check_save(env, &destination, target, previous.as_ref()).await?;
    }
    // Refuses early only; the token itself is merged from the locked row in `put_checked`.
    super::notifications::jira::keep_saved_token(&mut destination.clone(), previous.as_ref())?;
    check_jira_conversion(&destination, previous.as_ref()).await?;

    // For prebuilt destinations, ensure template exists before saving destination
    // This implements template reuse: multiple destinations can share the same prebuilt template
    if let Module::Alert {
        ref mut template,
        ref destination_type,
    } = destination.module
    {
        // A missing template falls back to the org default at send time, so only an explicit
        // `prebuilt_*` reference triggers the auto-association below.
        let prebuilt_type = match destination_type {
            DestinationType::Http(endpoint) => endpoint.destination_type.as_deref(),
            DestinationType::Email(_) => {
                if template
                    .as_ref()
                    .is_some_and(|t| t.starts_with("prebuilt_"))
                {
                    Some("email")
                } else {
                    None
                }
            }
            DestinationType::Sns(_) => None, // SNS doesn't have prebuilt templates yet
            DestinationType::SlackApp(_) => template.is_none().then_some("slack"),
        };

        // If it's a prebuilt type and doesn't have a custom template, ensure prebuilt template
        // exists
        if let Some(pb_type) = prebuilt_type {
            // Skip "custom" type (user wants to use custom template)
            if pb_type != "custom" {
                // Ensure the prebuilt template exists (creates if needed, reuses if exists)
                let template_name = ensure_prebuilt_template(&destination.org_id, pb_type).await?;

                // Update destination to reference the template (only if not already set)
                if template.is_none() {
                    *template = Some(template_name);
                    log::info!(
                        "Associated destination '{}' with prebuilt template for type '{}'",
                        destination.name,
                        pb_type
                    );
                }
            }
        }
    }

    // The write fails on a name it finds no row for, so refuse it here with a clear error. The
    // lookup reads the default org only for a system template and follows renames.
    if let Module::Alert {
        template: Some(template_name),
        ..
    } = &mut destination.module
        && !template_name.is_empty()
    {
        match db::alerts::templates::get(&destination.org_id, template_name).await {
            Ok(found) => *template_name = found.name,
            Err(TemplateError::NotFound) => {
                return Err(DestinationError::UnknownTemplate(template_name.clone()));
            }
            Err(TemplateError::InfraError(e)) => return Err(DestinationError::InfraError(e)),
            Err(e) => return Err(DestinationError::TemplateRetrievalFailed(e.to_string())),
        }
    }

    let saved = put_checked(destination, by, if_match).await?;
    if name.is_empty() {
        set_ownership(&saved.org_id, "destinations", Authz::new(&saved.name)).await;
    }
    if let Some(target) = super::slack_destination::slack_app_target(&saved) {
        super::slack_destination::fill_channel_default(&saved.org_id, target, by).await;
    }
    Ok(saved)
}

/// Sends a test email after the same checks `save` runs on email destinations.
pub async fn test_email(
    org_id: &str,
    recipients: &[String],
    body: Option<&str>,
) -> Result<String, DestinationError> {
    if !get_config().smtp.smtp_enabled {
        return Err(DestinationError::SMTPUnavailable);
    }

    if recipients.is_empty() {
        return Err(DestinationError::EmptyEmail);
    }

    let validated_recipients: Vec<String> = recipients
        .iter()
        .map(|email| email.trim().to_lowercase())
        .collect();
    ensure_org_members(org_id, &validated_recipients).await?;

    let default_body = "<html><body><h2>OpenObserve Test Email</h2>\
         <p>This is a test email from OpenObserve to verify your email destination \
         is configured correctly.</p>\
         <p>If you received this email, your email destination is working.</p></body></html>";
    let email_body = body.unwrap_or(default_body).to_string();

    let email = Email {
        recipients: validated_recipients,
    };

    super::alert::send_email_notification(
        "OpenObserve - Test Email Destination",
        &email,
        None,
        email_body,
    )
    .await
    .map_err(|e| DestinationError::EmailSendFailed(e.to_string()))
}

/// Appends the skipped addresses to a send response; unchanged when none were skipped. [pure]
pub fn note_skipped(response: String, skipped: &[String]) -> String {
    if skipped.is_empty() {
        return response;
    }
    format!(
        "{response} (skipped recipients not part of this org: {})",
        skipped.join(", ")
    )
}

/// Splits recipients into org members and non-members; a failed lookup fails the split. [pure]
pub fn split_org_members(
    checked: Vec<(String, Result<bool, anyhow::Error>)>,
) -> Result<(Vec<String>, Vec<String>), anyhow::Error> {
    let mut kept = vec![];
    let mut skipped = vec![];
    for (recipient, member) in checked {
        if member? {
            kept.push(recipient);
        } else {
            skipped.push(recipient);
        }
    }
    Ok((kept, skipped))
}

/// Looks up each recipient's org membership and splits kept from skipped. [strong]
pub async fn org_member_split(
    org_id: &str,
    recipients: &[String],
) -> Result<(Vec<String>, Vec<String>), anyhow::Error> {
    let mut checked = Vec::with_capacity(recipients.len());
    for recipient in recipients {
        let email = recipient.trim().to_lowercase();
        let member = if user::is_root_user(&email) {
            Ok(true)
        } else {
            org_users::get_optional(org_id, &email)
                .await
                .map(|found| found.is_some())
        };
        checked.push((recipient.clone(), member));
    }
    split_org_members(checked)
}

pub async fn get(org_id: &str, name: &str) -> Result<Destination, DestinationError> {
    db::alerts::destinations::get(org_id, name).await
}

/// Gets a destination with its optional template.
/// Returns the destination and optionally the template if one is configured.
pub async fn get_with_template(
    org_id: &str,
    name: &str,
) -> Result<(Destination, Option<Template>), DestinationError> {
    let dest = get(org_id, name).await?;
    if let Module::Alert { template, .. } = &dest.module {
        if let Some(template_name) = template {
            let template = db::alerts::templates::get(org_id, template_name)
                .await
                .map_err(|_| DestinationError::TemplateNotFound)?;
            Ok((dest, Some(template)))
        } else {
            // Template is optional at destination level
            Ok((dest, None))
        }
    } else {
        // Pipeline destinations don't have templates
        Ok((dest, None))
    }
}

pub async fn list(
    org_id: &str,
    module: Option<&str>,
    permitted: Option<Vec<String>>,
) -> Result<Vec<Destination>, DestinationError> {
    Ok(db::alerts::destinations::list(org_id, module)
        .await?
        .into_iter()
        .filter(|dest| {
            permitted.is_none()
                || permitted
                    .as_ref()
                    .unwrap()
                    .contains(&format!("destination:{}", dest.name))
                || permitted
                    .as_ref()
                    .unwrap()
                    .contains(&format!("destination:_all_{org_id}"))
        })
        .collect())
}

pub async fn delete(org_id: &str, name: &str) -> Result<(), DestinationError> {
    // first_use decides cheaply; only a refusal pays for the full walk to name every blocker.
    if !super::destination_usage::first_use(org_id, name)
        .await?
        .is_empty()
    {
        let uses = super::destination_usage::destination_usage(org_id, name).await?;
        return Err(DestinationError::InUse(
            super::destination_usage::usage_message(name, &uses),
        ));
    }

    db::alerts::destinations::delete(org_id, name).await?;
    #[cfg(feature = "enterprise")]
    o2_enterprise::enterprise::secret_store::forget_deleted(
        org_id,
        o2_enterprise::enterprise::secret_store::Consumer::Destination,
        name,
    )
    .await;
    remove_ownership(org_id, "destinations", Authz::new(name)).await;
    Ok(())
}

/// Every consumer's references to every destination in the org — the usage endpoint's data.
pub async fn all_usage(
    org_id: &str,
) -> Result<
    std::collections::HashMap<String, Vec<super::destination_usage::DestinationUse>>,
    DestinationError,
> {
    super::destination_usage::all_usage(org_id).await
}

#[cfg(test)]
mod tests {
    use config::meta::destinations::{DestinationType, Endpoint, HTTPType, Module};

    use super::*;

    const PLAIN_URL: &str = "http://127.0.0.1:9/hook?token=plain-value";
    const EDITED_URL: &str = "http://127.0.0.1:9/hook?token={{secrets.hook_token}}";

    fn addrs(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    /// Nothing else in this binary migrates the meta store `save` writes to.
    async fn meta_store() {
        static ONCE: tokio::sync::OnceCell<()> = tokio::sync::OnceCell::const_new();
        ONCE.get_or_init(|| async {
            std::fs::create_dir_all(&config::get_config().common.data_db_dir).expect("db dir");
            infra::db_init().await.expect("meta store");
            infra::table::migrate().await.expect("migrations");
        })
        .await;
    }

    #[test]
    fn test_split_org_members() {
        type Checked<'a> = &'a [(&'a str, Option<bool>)];
        type Split = (Vec<String>, Vec<String>);
        let cases: Vec<(Checked, Option<Split>)> = vec![
            (
                &[("a@x.com", Some(true)), ("b@x.com", Some(true))],
                Some((addrs(&["a@x.com", "b@x.com"]), vec![])),
            ),
            (
                &[("a@x.com", Some(true)), ("gone@x.com", Some(false))],
                Some((addrs(&["a@x.com"]), addrs(&["gone@x.com"]))),
            ),
            (
                &[("gone@x.com", Some(false)), ("left@x.com", Some(false))],
                Some((vec![], addrs(&["gone@x.com", "left@x.com"]))),
            ),
            (&[], Some((vec![], vec![]))),
            (&[("a@x.com", Some(true)), ("db@x.com", None)], None),
            (&[("gone@x.com", Some(false)), ("db@x.com", None)], None),
        ];
        for (checked, expected) in cases {
            let input = checked
                .iter()
                .map(|(r, m)| (r.to_string(), m.ok_or_else(|| anyhow::anyhow!("db down"))))
                .collect();
            let got = split_org_members(input);
            assert_eq!(got.ok(), expected, "split for {checked:?}");
        }
    }

    #[test]
    fn test_reject_non_members() {
        type Split = Result<(Vec<String>, Vec<String>), anyhow::Error>;
        let cases: Vec<(Split, Result<(), String>)> = vec![
            (Ok((addrs(&["a@x.com"]), vec![])), Ok(())),
            (Ok((vec![], vec![])), Ok(())),
            (
                Ok((addrs(&["a@x.com"]), addrs(&["gone@x.com"]))),
                Err("UserNotPermitted(\"gone@x.com\")".to_string()),
            ),
            (
                Ok((vec![], addrs(&["gone@x.com", "left@x.com"]))),
                Err("UserNotPermitted(\"gone@x.com, left@x.com\")".to_string()),
            ),
            (
                Err(anyhow::anyhow!("db down")),
                Err("InfraError(Message(\"db down\"))".to_string()),
            ),
        ];
        for (split, expected) in cases {
            let got = reject_non_members(split).map_err(|e| format!("{e:?}"));
            assert_eq!(got, expected);
        }
    }

    #[test]
    fn test_note_skipped() {
        assert_eq!(note_skipped("sent".to_string(), &[]), "sent");
        assert_eq!(
            note_skipped("sent".to_string(), &addrs(&["gone@x.com", "left@x.com"])),
            "sent (skipped recipients not part of this org: gone@x.com, left@x.com)"
        );
    }

    #[test]
    fn test_user_not_permitted_names_the_address() {
        let msg = DestinationError::UserNotPermitted("gone@x.com".to_string()).to_string();
        assert!(msg.contains("gone@x.com"), "{msg}");
    }

    /// Test that ensure_prebuilt_template creates a new template when it doesn't exist
    #[tokio::test]
    #[ignore] // Test requires full infrastructure (NATS/DB)
    async fn test_ensure_prebuilt_template_creates_new() {
        let org_id = "test_org_create";
        let prebuilt_type = "slack";

        // Clean up any existing template
        let _ = db::alerts::templates::delete(org_id, &format!("prebuilt_{}", prebuilt_type)).await;

        // Ensure template - should create new one
        let result = ensure_prebuilt_template(org_id, prebuilt_type).await;

        assert!(
            result.is_ok(),
            "Should successfully create template, error: {:?}",
            result.as_ref().err()
        );
        let template_name = result.unwrap();
        assert_eq!(template_name, "prebuilt_slack");

        // Verify template was created in database
        let template = db::alerts::templates::get(org_id, &template_name).await;
        assert!(template.is_ok(), "Template should exist in database");

        // Clean up
        let _ = db::alerts::templates::delete(org_id, &template_name).await;
    }

    /// Test that ensure_prebuilt_template reuses existing template
    #[tokio::test]
    #[ignore] // Test requires full infrastructure (NATS/DB)
    async fn test_ensure_prebuilt_template_reuses_existing() {
        let org_id = "test_org_reuse";
        let prebuilt_type = "slack";
        let template_name = format!("prebuilt_{}", prebuilt_type);

        // Clean up
        let _ = db::alerts::templates::delete(org_id, &template_name).await;

        // Create template first time
        let result1 = ensure_prebuilt_template(org_id, prebuilt_type).await;
        assert!(
            result1.is_ok(),
            "Should successfully create template on first call, error: {:?}",
            result1.as_ref().err()
        );

        // Get template ID to verify it's the same one later
        let template1 = db::alerts::templates::get(org_id, &template_name)
            .await
            .unwrap();

        // Try to ensure template again - should reuse existing
        let result2 = ensure_prebuilt_template(org_id, prebuilt_type).await;
        assert!(
            result2.is_ok(),
            "Should successfully reuse existing template, error: {:?}",
            result2.as_ref().err()
        );
        assert_eq!(result2.unwrap(), template_name);

        // Verify it's the same template (not recreated)
        let template2 = db::alerts::templates::get(org_id, &template_name)
            .await
            .unwrap();
        assert_eq!(template1.name, template2.name);
        assert_eq!(template1.body, template2.body);

        // Clean up
        let _ = db::alerts::templates::delete(org_id, &template_name).await;
    }

    /// Test that multiple destinations of same type share one template
    #[tokio::test]
    #[ignore] // Test requires full infrastructure (NATS/DB)
    async fn test_multiple_destinations_share_template() {
        let org_id = "test_org_share";

        // Clean up
        let _ = db::alerts::destinations::delete(org_id, "slack_dest_1").await;
        let _ = db::alerts::destinations::delete(org_id, "slack_dest_2").await;
        let _ = db::alerts::templates::delete(org_id, "prebuilt_slack").await;

        // Create first Slack destination
        let dest1 = Destination {
            id: None,
            org_id: org_id.to_string(),
            name: "slack_dest_1".to_string(),
            module: Module::Alert {
                template: None,
                destination_type: DestinationType::Http(Endpoint {
                    url: "https://hooks.slack.com/services/TEST1".to_string(),
                    method: HTTPType::POST,
                    destination_type: Some("slack".to_string()),
                    ..Default::default()
                }),
            },
        };

        let saved1 = save("slack_dest_1", dest1.clone(), true).await;
        assert!(
            saved1.is_ok(),
            "First destination should save successfully: {:?}",
            saved1.err()
        );

        // Verify template was created
        let template_check1 = db::alerts::templates::get(org_id, "prebuilt_slack").await;
        assert!(
            template_check1.is_ok(),
            "Template should be created after first destination"
        );

        // Create second Slack destination
        let dest2 = Destination {
            id: None,
            org_id: org_id.to_string(),
            name: "slack_dest_2".to_string(),
            module: Module::Alert {
                template: None,
                destination_type: DestinationType::Http(Endpoint {
                    url: "https://hooks.slack.com/services/TEST2".to_string(),
                    method: HTTPType::POST,
                    destination_type: Some("slack".to_string()),
                    ..Default::default()
                }),
            },
        };

        let saved2 = save("slack_dest_2", dest2.clone(), true).await;
        assert!(
            saved2.is_ok(),
            "Second destination should save successfully: {:?}",
            saved2.err()
        );

        // Verify both destinations reference the same template
        let dest1_retrieved = get(org_id, "slack_dest_1").await.unwrap();
        let dest2_retrieved = get(org_id, "slack_dest_2").await.unwrap();

        if let Module::Alert {
            template: template1,
            ..
        } = dest1_retrieved.module
            && let Module::Alert {
                template: template2,
                ..
            } = dest2_retrieved.module
        {
            assert_eq!(template1, Some("prebuilt_slack".to_string()));
            assert_eq!(template2, Some("prebuilt_slack".to_string()));
            assert_eq!(
                template1, template2,
                "Both destinations should use the same template"
            );
        }

        // Verify only ONE template exists
        let templates = db::alerts::templates::list(org_id).await.unwrap();
        let slack_templates: Vec<_> = templates
            .iter()
            .filter(|t| t.name == "prebuilt_slack")
            .collect();
        assert_eq!(
            slack_templates.len(),
            1,
            "Should have exactly one prebuilt_slack template"
        );

        // Clean up
        let _ = db::alerts::destinations::delete(org_id, "slack_dest_1").await;
        let _ = db::alerts::destinations::delete(org_id, "slack_dest_2").await;
        let _ = db::alerts::templates::delete(org_id, "prebuilt_slack").await;
    }

    /// Test that template is auto-recreated if manually deleted
    #[tokio::test]
    #[ignore] // Test requires full infrastructure (NATS/DB)
    async fn test_template_recreation_after_deletion() {
        let org_id = "test_org_recreate";

        // Clean up
        let _ = db::alerts::destinations::delete(org_id, "slack_dest_recreate").await;
        let _ = db::alerts::templates::delete(org_id, "prebuilt_slack").await;

        // Create first destination (creates template)
        let dest1 = Destination {
            id: None,
            org_id: org_id.to_string(),
            name: "slack_dest_recreate".to_string(),
            module: Module::Alert {
                template: None,
                destination_type: DestinationType::Http(Endpoint {
                    url: "https://hooks.slack.com/services/TEST".to_string(),
                    method: HTTPType::POST,
                    destination_type: Some("slack".to_string()),
                    ..Default::default()
                }),
            },
        };

        let _ = save("slack_dest_recreate", dest1.clone(), true).await;

        // Verify template exists
        assert!(
            db::alerts::templates::get(org_id, "prebuilt_slack")
                .await
                .is_ok()
        );

        // Force delete the template (simulating manual deletion)
        let _ = db::alerts::templates::delete(org_id, "prebuilt_slack").await;

        // Verify template is gone
        assert!(
            db::alerts::templates::get(org_id, "prebuilt_slack")
                .await
                .is_err()
        );

        // Create another destination of same type - should recreate template
        let dest2 = Destination {
            id: None,
            org_id: org_id.to_string(),
            name: "slack_dest_recreate2".to_string(),
            module: Module::Alert {
                template: None,
                destination_type: DestinationType::Http(Endpoint {
                    url: "https://hooks.slack.com/services/TEST2".to_string(),
                    method: HTTPType::POST,
                    destination_type: Some("slack".to_string()),
                    ..Default::default()
                }),
            },
        };

        let result = save("slack_dest_recreate2", dest2.clone(), true).await;
        assert!(
            result.is_ok(),
            "Should successfully create destination and recreate template: {:?}",
            result.err()
        );

        // Verify template was recreated
        assert!(
            db::alerts::templates::get(org_id, "prebuilt_slack")
                .await
                .is_ok(),
            "Template should be recreated"
        );

        // Clean up
        let _ = db::alerts::destinations::delete(org_id, "slack_dest_recreate").await;
        let _ = db::alerts::destinations::delete(org_id, "slack_dest_recreate2").await;
        let _ = db::alerts::templates::delete(org_id, "prebuilt_slack").await;
    }

    /// Test that custom destination type is skipped from auto-template
    #[tokio::test]
    #[ignore] // Test requires full infrastructure (NATS/DB)
    async fn test_custom_destination_no_auto_template() {
        let org_id = "test_org_custom";

        // Clean up
        let _ = db::alerts::destinations::delete(org_id, "custom_webhook").await;

        // Create custom destination with "custom" type
        let dest = Destination {
            id: None,
            org_id: org_id.to_string(),
            name: "custom_webhook".to_string(),
            module: Module::Alert {
                template: Some("my_custom_template".to_string()),
                destination_type: DestinationType::Http(Endpoint {
                    url: "https://my-service.com/webhook".to_string(),
                    method: HTTPType::POST,
                    destination_type: Some("custom".to_string()),
                    ..Default::default()
                }),
            },
        };

        let _ = save("custom_webhook", dest.clone(), true).await;

        // Verify no "prebuilt_custom" template was created
        let template_check = db::alerts::templates::get(org_id, "prebuilt_custom").await;
        assert!(
            template_check.is_err(),
            "Should not create prebuilt template for 'custom' type"
        );

        // Clean up
        let _ = db::alerts::destinations::delete(org_id, "custom_webhook").await;
    }

    /// Templates are optional at the destination level (design §4.4) — a
    /// missing or empty template no longer fails save(); resolution falls
    /// through to the org default / compiled-in fallback at send time
    /// instead. Supersedes the old `test_alert_destination_requires_template`.
    #[tokio::test]
    async fn test_alert_destination_template_is_optional() {
        meta_store().await;
        let org_id = "test_org_no_template";

        // Clean up any leftover state
        let _ = db::alerts::destinations::delete(org_id, "test_no_template").await;
        let _ = db::alerts::destinations::delete(org_id, "test_empty_template").await;

        let dest = Destination {
            id: None,
            org_id: org_id.to_string(),
            name: "test_no_template".to_string(),
            module: Module::Alert {
                template: None,
                destination_type: DestinationType::Http(Endpoint {
                    url: "https://example.com/webhook".to_string(),
                    method: HTTPType::POST,
                    ..Default::default()
                }),
            },
        };

        let result = save("test_no_template", dest, true).await;
        assert!(
            result.is_ok(),
            "Should save when template is None: {result:?}"
        );
        let saved = result.unwrap();
        if let Module::Alert { template, .. } = &saved.module {
            assert!(
                template.is_none(),
                "template stays None — no auto-association without an explicit prebuilt_* reference, got {template:?}"
            );
        } else {
            panic!("expected Module::Alert");
        }

        let dest_empty = Destination {
            id: None,
            org_id: org_id.to_string(),
            name: "test_empty_template".to_string(),
            module: Module::Alert {
                template: Some("".to_string()),
                destination_type: DestinationType::Http(Endpoint {
                    url: "https://example.com/webhook".to_string(),
                    method: HTTPType::POST,
                    ..Default::default()
                }),
            },
        };

        let result_empty = save("test_empty_template", dest_empty, true).await;
        assert!(
            result_empty.is_ok(),
            "Should save when template is an empty string: {result_empty:?}"
        );

        // Clean up
        let _ = db::alerts::destinations::delete(org_id, "test_no_template").await;
        let _ = db::alerts::destinations::delete(org_id, "test_empty_template").await;
    }

    fn sns_destination(org_id: &str, name: &str, template: Option<&str>) -> Destination {
        Destination {
            id: None,
            org_id: org_id.to_string(),
            name: name.to_string(),
            module: Module::Alert {
                template: template.map(str::to_string),
                destination_type: DestinationType::Sns(config::meta::destinations::AwsSns {
                    sns_topic_arn: "arn:aws:sns:us-east-1:000000000000:t".to_string(),
                    aws_region: "us-east-1".to_string(),
                }),
            },
        }
    }

    #[cfg(not(feature = "enterprise"))]
    #[test]
    fn a_saved_secret_reference_header_goes_out_as_literal_bytes() {
        crate::ssrf_test_support::isolated(
            concat!(
                module_path!(),
                "::a_saved_secret_reference_header_goes_out_as_literal_bytes"
            ),
            &[("ZO_SSRF_ALLOWED_CIDRS", "127.0.0.1/32")],
            || async {
                meta_store().await;
                let (base, heads) = crate::ssrf_test_support::capture_server().await;
                let (org_id, name) = ("test_org_literal_secret_ref", "literal_ref");
                let _ = db::alerts::destinations::delete(org_id, name).await;
                let dest = Destination {
                    id: None,
                    org_id: org_id.to_string(),
                    name: name.to_string(),
                    module: Module::Alert {
                        template: None,
                        destination_type: DestinationType::Http(Endpoint {
                            url: format!("{base}/hook"),
                            method: HTTPType::POST,
                            headers: Some(
                                [(
                                    "Authorization".to_string(),
                                    "Bearer {{secrets.Api_Key}}".to_string(),
                                )]
                                .into_iter()
                                .collect(),
                            ),
                            ..Default::default()
                        }),
                    },
                };
                save(name, dest, true).await.expect("saves");
                let mut ctx = crate::alerts::notifications::NotificationContext::default();
                let sent =
                    crate::alerts::notifications::notify::notify(org_id, name, &[], None, &mut ctx)
                        .await;
                let _ = db::alerts::destinations::delete(org_id, name).await;
                assert!(sent.is_ok(), "{sent:?}");
                let heads = heads.lock().unwrap();
                assert_eq!(heads.len(), 1, "{heads:?}");
                // HTTP/1 lowercases header names; the value bytes must arrive exactly as saved.
                assert!(
                    heads[0].contains("\r\nauthorization: Bearer {{secrets.Api_Key}}\r\n"),
                    "{}",
                    heads[0]
                );
            },
        );
    }

    /// An unknown name and a user template of the `_meta` org are refused; a system template
    /// of the `_meta` org still saves.
    #[tokio::test]
    async fn test_save_refuses_an_unknown_template_and_shares_only_system_templates() {
        meta_store().await;
        let org_id = "test_org_unknown_template";
        let (user, system) = ("b22_shared_template", "o2_default_b22_shared_template");
        let _ = db::alerts::destinations::delete(org_id, "b22_typo").await;
        let _ = db::alerts::destinations::delete(org_id, "b22_shared").await;

        let err = save(
            "b22_typo",
            sns_destination(org_id, "", Some("no_such_t")),
            true,
        )
        .await
        .unwrap_err();
        assert!(
            matches!(err, DestinationError::UnknownTemplate(ref n) if n == "no_such_t"),
            "{err:?}"
        );
        assert_eq!(err.to_string(), "template 'no_such_t' does not exist");

        for name in [user, system] {
            infra::table::templates::put(Template {
                org_id: config::META_ORG_ID.to_string(),
                name: name.to_string(),
                body: "{}".to_string(),
                template_type: config::meta::destinations::TemplateType::Http,
                ..Default::default()
            })
            .await
            .expect("template");
        }
        let err = save("b22_shared", sns_destination(org_id, "", Some(user)), true)
            .await
            .unwrap_err();
        assert!(
            matches!(err, DestinationError::UnknownTemplate(ref n) if n == user),
            "{err:?}"
        );
        let saved = save(
            "b22_shared",
            sns_destination(org_id, "", Some(system)),
            true,
        )
        .await
        .expect("a system template of the _meta org saves");
        assert!(
            matches!(&saved.module, Module::Alert { template: Some(t), .. } if t == system),
            "{saved:?}"
        );
        // Read the row back: the write stored the _meta org template's id, not null.
        let stored = infra::table::destinations::get(org_id, "b22_shared")
            .await
            .expect("read back")
            .expect("row");
        assert!(
            matches!(&stored.module, Module::Alert { template: Some(t), .. } if t == system),
            "{stored:?}"
        );

        let _ = db::alerts::destinations::delete(org_id, "b22_shared").await;
        for name in [user, system] {
            let _ = infra::table::templates::delete(config::META_ORG_ID, name).await;
        }
    }

    /// A create over the 256-character column refuses with a 400 error, not the raw DB error.
    #[tokio::test]
    async fn test_save_refuses_a_name_over_256_chars_on_create() {
        meta_store().await;
        let org_id = "test_org_long_name";
        let over = "é".repeat(257);
        let err = save(&over, sns_destination(org_id, "", None), true)
            .await
            .unwrap_err();
        assert!(matches!(err, DestinationError::NameTooLong(256)), "{err:?}");

        // 256 multi-byte characters still fit the varchar(256) column.
        let fits = "é".repeat(256);
        let _ = db::alerts::destinations::delete(org_id, &fits).await;
        save(&fits, sns_destination(org_id, "", None), true)
            .await
            .expect("256 characters save");
        let _ = db::alerts::destinations::delete(org_id, &fits).await;
    }

    /// A delete blocked by three kinds names all three, not just the one `first_use` stopped at.
    #[tokio::test]
    #[ignore] // requires the local sqlite/coordinator infra to be initialized
    async fn test_delete_names_every_blocker_not_just_the_first() {
        use config::meta::{
            alerts::alert::Alert,
            folder::{Folder, FolderType},
            synthetics::{Synthetic, SyntheticType},
        };

        let org_id = "test_org_delete_multi";
        let name = "du-dest-delete-multi";
        let folder = Folder {
            folder_id: "default".to_string(),
            name: "default".to_string(),
            ..Default::default()
        };
        infra::table::folders::get_or_create(org_id, folder, FolderType::Alerts)
            .await
            .unwrap();

        let alert_conn = infra::db::get_orm_client_rw().await;
        let alert: Alert = serde_json::from_value(serde_json::json!({
            "name": "du-multi-alert",
            "destinations": [name],
        }))
        .unwrap();
        infra::table::alerts::create(alert_conn, org_id, "default", alert, false)
            .await
            .unwrap();

        let check_conn = infra::db::get_orm_client_rw().await;
        let check = Synthetic {
            name: "du-multi-check".to_string(),
            check_type: SyntheticType::Http,
            target: "https://example.com".to_string(),
            destinations: vec![name.to_string()],
            ..Default::default()
        };
        infra::table::synthetics_checks::create(check_conn, org_id, check, false)
            .await
            .unwrap();

        let team_id = "du-multi-team";
        let policy = infra::table::oncall_policies::get_or_create(org_id, team_id)
            .await
            .unwrap();
        infra::table::oncall_policies::update_rungs(
            org_id,
            team_id,
            &policy.rungs,
            Some(&[name.to_string()]),
            None,
        )
        .await
        .unwrap();

        let err = delete(org_id, name).await.unwrap_err();
        let msg = err.to_string();
        assert!(msg.contains("alert"), "should name the alert: {msg}");
        assert!(
            msg.contains("synthetic check"),
            "should name the synthetic check: {msg}"
        );
        assert!(
            msg.contains("escalation policy"),
            "should name the escalation policy: {msg}"
        );
    }

    /// Pure regression for D1, no DB: `usage_message` itself must name every kind it is given.
    #[test]
    fn test_usage_message_names_every_consumer_kind_it_is_given() {
        use crate::alerts::destination_usage::{
            DestinationConsumer, DestinationUse, usage_message,
        };

        let uses = vec![
            DestinationUse {
                consumer: DestinationConsumer::Alert,
                id: "a1".to_string(),
                name: "cpu-hot".to_string(),
                folder_id: Some("default".to_string()),
                destination_name: "dest-shared".to_string(),
            },
            DestinationUse {
                consumer: DestinationConsumer::CompositeAlert,
                id: "c1".to_string(),
                name: "disk-full".to_string(),
                folder_id: Some("default".to_string()),
                destination_name: "dest-shared".to_string(),
            },
            DestinationUse {
                consumer: DestinationConsumer::Pipeline,
                id: "p1".to_string(),
                name: "ingest-pipe".to_string(),
                folder_id: None,
                destination_name: "dest-shared".to_string(),
            },
        ];

        let msg = usage_message("dest-shared", &uses);
        assert!(msg.contains("cpu-hot"), "should name the alert: {msg}");
        assert!(
            msg.contains("disk-full"),
            "should name the composite alert: {msg}"
        );
        assert!(
            msg.contains("ingest-pipe"),
            "should name the pipeline: {msg}"
        );
    }

    #[tokio::test]
    async fn an_incomplete_servicenow_sign_in_is_refused_before_the_write() {
        meta_store().await;
        let (org_id, name) = ("test_org_sn_sign_in", "sn");
        let padded = ("X-SN-ApiKey ".to_string(), "{{secrets.K}}".to_string());
        for (method, headers, expected) in [
            ("basic", None, "servicenow_username"),
            ("api_key", Some([padded].into()), "spaces"),
        ] {
            let mut dest = http_destination(org_id, name, "https://acme.service-now.invalid/x");
            if let Module::Alert {
                destination_type: DestinationType::Http(endpoint),
                ..
            } = &mut dest.module
            {
                endpoint.destination_type = Some("servicenow".into());
                endpoint
                    .metadata
                    .insert("servicenow_auth".into(), method.into());
                endpoint.headers = headers;
            }
            let refused = save("", dest, true).await.unwrap_err();
            assert!(
                matches!(&refused, DestinationError::ServiceNowSignIn(why)
                    if why.contains(expected)),
                "{refused:?}"
            );
            let stored = infra::table::destinations::get(org_id, name).await;
            assert!(stored.unwrap().is_none(), "nothing was written");
        }
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn every_servicenow_sender_gets_the_basic_credential_the_store_resolved() {
        use o2_enterprise::enterprise::secret_store::test_utils::{
            as_admin, fetch_audits, licensed, local_secret, save_destination_refs,
        };

        use crate::alerts::notifications::{secret_headers, test_send};
        if !o2_enterprise::enterprise::secret_store::test_utils::meta_store().await {
            return;
        }
        let org = format!("sn_{}", config::ider::ksuid().to_lowercase());
        local_secret(&org, "SN_PW", "pw-1234").await;
        let mut dest = http_destination(&org, "sn", "https://acme.service-now.invalid/incident");
        let Module::Alert {
            destination_type, ..
        } = &mut dest.module
        else {
            unreachable!()
        };
        let DestinationType::Http(endpoint) = destination_type else {
            unreachable!()
        };
        endpoint.destination_type = Some("servicenow".into());
        endpoint.metadata = [
            ("servicenow_auth", "basic"),
            ("servicenow_username", "abcd"),
            ("servicenow_password", "{{secrets.SN_PW}}"),
        ]
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .into();
        let (endpoint, sn) = (endpoint.clone(), destination_type.clone());
        save_destination_refs(&org, &dest).await;

        let credential = config::utils::base64::encode("abcd:pw-1234");
        let sent = |endpoint: &Endpoint| {
            let headers = endpoint.headers.clone().unwrap_or_default();
            assert_eq!(headers["Authorization"], format!("Basic {credential}"));
            assert!(!endpoint.metadata.contains_key("servicenow_password"));
            Ok(format!("saw {credential}"))
        };
        let fired = secret_headers::send_resolved(&org, "sn", &sn, async |sn| match sn {
            DestinationType::Http(endpoint) => sent(endpoint),
            _ => unreachable!(),
        });
        assert_eq!(licensed(fired).await.unwrap(), "saw [REDACTED]");
        let closed = secret_headers::send_endpoint(&org, "sn", &endpoint, async |e| sent(e));
        assert_eq!(licensed(closed).await.unwrap(), "saw [REDACTED]");

        // An unsaved form names no row, so the saver's use right is what lets it resolve.
        let form = licensed(as_admin(async {
            secret_headers::check_unsent(&org, "u", "", &sn).await?;
            secret_headers::resolve_send_type(&org, "", &sn).await
        }));
        let (form, values) = form.await.unwrap().expect("a resolved form");
        let body = test_send::render_form_body(
            &org,
            r#"{"who":"{servicenow_username}","pw":"{servicenow_password}"}"#,
            &sn,
            &form,
        );
        assert_eq!(body, r#"{"who":"abcd","pw":"{servicenow_password}"}"#);
        let DestinationType::Http(form) = form else {
            unreachable!()
        };
        sent(&form).unwrap();
        let shown = values.redactor().redact("abcd:pw-1234");
        assert_eq!(shown, "[REDACTED]");

        let spec = config::meta::alerts::content_spec::ContentSpec {
            title: "t".into(),
            body: "b".into(),
            ..Default::default()
        };
        let kind = config::meta::alerts::notification_kind::NotificationKind::Alert;
        let tested = test_send(&org, "u", "sn", &sn, &spec, kind);
        let (tested, audits) = licensed(fetch_audits(as_admin(tested))).await;
        let why = tested.expect_err("the host does not exist").to_string();
        assert!(!why.contains("not resolved"), "{why}");
        assert_eq!(audits.len(), 1, "{audits:?}");
        assert_eq!(audits[0]["slot"], "metadata.servicenow_password");
    }

    /// Answers as the ServiceNow Table API does: 401 unless signed in the way its path names.
    #[cfg(feature = "enterprise")]
    fn table_api(head: &str) -> String {
        let signed = |name: &str, value: &str| {
            head.lines().any(|line| {
                line.split_once(": ")
                    .is_some_and(|(n, v)| n.eq_ignore_ascii_case(name) && v == value)
            })
        };
        let basic = format!("Basic {}", config::utils::base64::encode("abcd:p:w-1234"));
        let allowed = match head.split('/').nth(1) {
            Some("basic") => signed("authorization", &basic),
            Some("key") => signed("x-sn-apikey", "k-1234") && !head.contains("authorization"),
            _ => false,
        };
        let (status, body) = match (allowed, head.split(' ').next()) {
            (false, _) => ("401 Unauthorized", r#"{"error":{},"status":"failure"}"#),
            (true, Some("POST")) => ("201 Created", r#"{"result":{"sys_id":"a1"}}"#),
            (true, _) => ("200 OK", r#"{"result":[{"sys_id":"a1"}]}"#),
        };
        format!(
            "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn a_stored_servicenow_secret_signs_the_alert_and_the_resolve_on_the_wire() {
        use config::meta::alerts::{
            content_spec::ContentSpec, notification_kind::NotificationKind,
        };
        use o2_enterprise::enterprise::secret_store::test_utils::{
            as_member, licensed, local_secret, meta_store, save_destination_refs,
        };

        use crate::{
            alerts::{
                alert::send_http_notification,
                notifications::{
                    platform::{Platform, send_resolve},
                    secret_headers,
                    test_send::{TestSendError, test_send},
                },
            },
            ssrf_test_support::{isolated, reply_server},
        };
        isolated(
            concat!(
                module_path!(),
                "::a_stored_servicenow_secret_signs_the_alert_and_the_resolve_on_the_wire"
            ),
            &[
                ("ZO_SSRF_ALLOWED_CIDRS", "127.0.0.1/32"),
                ("ZO_SSRF_ALLOW_LOOPBACK", "true"),
            ],
            || async {
                if !meta_store().await {
                    return;
                }
                let org = format!("sn_{}", config::ider::ksuid().to_lowercase());
                local_secret(&org, "GOOD_PW", "p:w-1234").await;
                local_secret(&org, "BAD_PW", "wrong-1234").await;
                local_secret(&org, "GOOD_KEY", "k-1234").await;
                let (base, heads) = reply_server(table_api).await;
                let spec = ContentSpec {
                    title: "{alert_name}".into(),
                    body: "{alert_name}".into(),
                    ..Default::default()
                };
                let basic = |secret: &str| {
                    let metadata = [
                        ("servicenow_auth", "basic".to_string()),
                        ("servicenow_username", "abcd".to_string()),
                        ("servicenow_password", format!("{{{{secrets.{secret}}}}}")),
                    ];
                    metadata.map(|(k, v)| (k.to_string(), v)).into()
                };
                let key = [("servicenow_auth".to_string(), "api_key".to_string())].into();
                let key_header = (
                    "X-SN-ApiKey".to_string(),
                    "{{secrets.GOOD_KEY}}".to_string(),
                );
                for (name, path, metadata, headers, refused) in [
                    ("pw", "basic", basic("GOOD_PW"), None, None),
                    ("key", "key", key, Some([key_header].into()), None),
                    (
                        "bad",
                        "basic",
                        basic("BAD_PW"),
                        None,
                        Some("username and password"),
                    ),
                ] {
                    let mut dest =
                        http_destination(&org, name, "https://acme.service-now.invalid/incident");
                    let Module::Alert {
                        destination_type, ..
                    } = &mut dest.module
                    else {
                        unreachable!()
                    };
                    let DestinationType::Http(endpoint) = destination_type else {
                        unreachable!()
                    };
                    endpoint.destination_type = Some("servicenow".into());
                    endpoint.metadata = metadata;
                    endpoint.headers = headers;
                    let endpoint = endpoint.clone();
                    save_destination_refs(&org, &dest).await;
                    infra::table::destinations::put(dest).await.unwrap();
                    let stored = DestinationType::Http(endpoint.clone());
                    let tested = test_send(
                        &org,
                        "u@example.com",
                        name,
                        &stored,
                        &spec,
                        NotificationKind::Alert,
                    );
                    let tested = licensed(as_member(tested)).await.unwrap_err();
                    // An unsigned test stops before it reaches the `.invalid` host.
                    assert!(
                        matches!(tested, TestSendError::DispatchFailed(_)),
                        "{name}: {tested:?}"
                    );
                    assert!(!tested.to_string().contains("Not sent"), "{name}: {tested}");
                    heads.lock().unwrap().clear();

                    // The store refuses plain http, so only the last hop is turned to the stand-in.
                    let local = |e: &Endpoint| Endpoint {
                        url: format!("{base}/{path}/incident"),
                        ..e.clone()
                    };
                    let fired = secret_headers::send_endpoint(&org, name, &endpoint, async |e| {
                        send_http_notification(&local(e), "{}".into()).await
                    });
                    let fired = licensed(fired).await.map_err(|e| e.to_string());
                    let closed = secret_headers::send_endpoint(&org, name, &endpoint, async |e| {
                        send_resolve(Platform::ServiceNow, &local(e), "ep-1").await
                    });
                    let closed = licensed(closed).await.map_err(|e| e.to_string());

                    for outcome in [&fired, &closed] {
                        match refused {
                            None => assert!(outcome.is_ok(), "{name}: {outcome:?}"),
                            Some(why) => {
                                let error = outcome.as_ref().unwrap_err();
                                assert!(error.contains(why), "{name}: {error}");
                                assert!(!error.contains("wrong-1234"), "{error}");
                            }
                        }
                    }
                    let methods: Vec<String> = heads
                        .lock()
                        .unwrap()
                        .iter()
                        .map(|head| head.split(' ').next().unwrap_or_default().to_string())
                        .collect();
                    let expected: &[&str] = match refused {
                        None => &["POST", "GET", "PATCH"],
                        Some(_) => &["POST", "GET"],
                    };
                    assert_eq!(methods, expected, "{name}");
                }
            },
        );
    }

    #[cfg(feature = "enterprise")]
    fn webhook(org_id: &str, url: &str, headers: &[(&str, &str)]) -> Destination {
        let headers = headers
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        Destination {
            id: None,
            org_id: org_id.to_string(),
            name: "hook".to_string(),
            module: Module::Alert {
                template: None,
                destination_type: DestinationType::Http(Endpoint {
                    url: url.to_string(),
                    method: HTTPType::POST,
                    headers: Some(headers),
                    ..Default::default()
                }),
            },
        }
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn a_header_ref_saves_only_when_the_saver_may_use_it_and_a_refusal_writes_nothing() {
        use o2_enterprise::enterprise::secret_store::test_utils::{
            as_admin, as_member, licensed, local_secret,
        };
        if !o2_enterprise::enterprise::secret_store::test_utils::meta_store().await {
            return;
        }
        let org = format!("dr_{}", config::ider::ksuid().to_lowercase());
        local_secret(&org, "HOOK_KEY", "key-1234").await;
        local_secret(&org, "OTHER_KEY", "other-5678").await;
        let url = "https://example.com/hook";
        let dest = |text: &str| webhook(&org, url, &[("X-Api-Key", text), ("X-Team", "ops")]);
        let stored = || infra::table::destinations::get(&org, "hook");
        let key = "{{secrets.HOOK_KEY}}";

        let denied = licensed(as_member(save_by("", dest(key), true, "u"))).await;
        let response = crate::http::destination_error_response(denied.unwrap_err());
        assert_eq!(response.status(), axum::http::StatusCode::FORBIDDEN);
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(body["secret_error"], "use_denied");
        assert!(stored().await.unwrap().is_none(), "rolled back");

        licensed(as_admin(save_by("", dest(key), true, "u")))
            .await
            .unwrap();
        // A kept ref needs no use right; a new one does, and its refusal keeps the saved row.
        licensed(as_member(save_by("hook", dest(key), false, "u")))
            .await
            .unwrap();
        let added = licensed(as_member(save_by(
            "hook",
            dest("{{secrets.OTHER_KEY}}"),
            false,
            "u",
        )))
        .await;
        assert!(matches!(
            added,
            Err(DestinationError::SecretRef("use_denied"))
        ));
        let mut insecure = dest(key);
        if let Module::Alert {
            destination_type: DestinationType::Http(endpoint),
            ..
        } = &mut insecure.module
        {
            endpoint.skip_tls_verify = true;
        }
        let refused = licensed(as_admin(save_by("hook", insecure, false, "u"))).await;
        let response = crate::http::destination_error_response(refused.unwrap_err());
        assert_eq!(response.status(), axum::http::StatusCode::BAD_REQUEST);
        let Some(Destination {
            module:
                Module::Alert {
                    destination_type: DestinationType::Http(saved),
                    ..
                },
            ..
        }) = stored().await.unwrap()
        else {
            panic!("the saved webhook");
        };
        assert!(!saved.skip_tls_verify);
        assert_eq!(saved.headers.unwrap()["X-Api-Key"], key);
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn a_send_resolves_each_header_ref_once_hides_its_echo_and_fails_closed_unlicensed() {
        use o2_enterprise::enterprise::secret_store::test_utils::{
            as_admin, as_member, fetch_audits, licensed, local_secret,
        };

        use crate::alerts::notifications::{notify, secret_headers, test_send};
        if !o2_enterprise::enterprise::secret_store::test_utils::meta_store().await {
            return;
        }
        let org = format!("ds_{}", config::ider::ksuid().to_lowercase());
        local_secret(&org, "HOOK_KEY", "key-1234").await;
        let dest = webhook(
            &org,
            "https://example.com/hook",
            &[
                ("Authorization", "Bearer {{secrets.HOOK_KEY}}"),
                ("X-Team", "ops"),
            ],
        );
        let saved = licensed(as_admin(save_by("", dest, true, "u")))
            .await
            .unwrap();
        let Module::Alert {
            destination_type, ..
        } = saved.module
        else {
            panic!("an alert destination");
        };

        let seen = std::sync::Mutex::new(Vec::new());
        let send = secret_headers::send_resolved(&org, "hook", &destination_type, async |sent| {
            let DestinationType::Http(endpoint) = sent else {
                panic!("an HTTP destination");
            };
            let headers = endpoint.headers.clone().unwrap();
            seen.lock().unwrap().push(headers["X-Team"].clone());
            let logged = secret_headers::loggable(&headers["Authorization"]);
            seen.lock().unwrap().push(logged.into_owned());
            Err(anyhow::anyhow!(
                "401: {} rejected",
                headers["Authorization"]
            ))
        });
        let (sent, audits) = licensed(fetch_audits(send)).await;
        assert_eq!(audits.len(), 1, "one fetch per ref per send: {audits:?}");
        assert_eq!(audits[0]["consumer"], "destination");
        assert_eq!(audits[0]["object_id"], "hook");
        assert_eq!(audits[0]["slot"], "headers.Authorization");
        assert_eq!(*seen.lock().unwrap(), ["ops", "[REDACTED]"]);
        let echoed = format!("{:#}", sent.unwrap_err());
        assert!(!echoed.contains("key-1234"), "{echoed}");
        assert!(echoed.contains("[REDACTED]"), "{echoed}");

        // Without the store a send with a ref stops before it reaches the receiver.
        let mut ctx = crate::alerts::notifications::NotificationContext::default();
        let off = notify::notify(&org, "hook", &[], None, &mut ctx).await;
        let Err(notify::NotifyError::Blocked(why)) = off else {
            panic!("an unlicensed send fails closed: {off:?}");
        };
        assert!(why.contains("store_disabled"), "{why}");

        // A test-send by a member of a ref they never saved is refused before any fetch (D3).
        let spec = config::meta::alerts::content_spec::ContentSpec {
            title: "t".into(),
            body: "b".into(),
            ..Default::default()
        };
        let kind = config::meta::alerts::notification_kind::NotificationKind::Alert;
        let tested = test_send(&org, "u", "", &destination_type, &spec, kind);
        let (tested, audits) = licensed(fetch_audits(as_member(tested))).await;
        assert!(
            matches!(
                tested,
                Err(test_send::TestSendError::SecretRef(
                    secret_headers::SecretRefused("use_denied")
                ))
            ),
            "{tested:?}"
        );
        assert!(audits.is_empty(), "{audits:?}");
    }

    fn http_destination(org_id: &str, name: &str, url: &str) -> Destination {
        Destination {
            id: None,
            org_id: org_id.to_string(),
            name: name.to_string(),
            module: Module::Alert {
                template: None,
                destination_type: DestinationType::Http(Endpoint {
                    url: url.to_string(),
                    method: HTTPType::POST,
                    ..Default::default()
                }),
            },
        }
    }

    fn stored_url(destination: &Destination) -> String {
        match &destination.module {
            Module::Alert {
                destination_type: DestinationType::Http(endpoint),
                ..
            } => endpoint.url.clone(),
            other => panic!("not an HTTP destination: {other:?}"),
        }
    }

    async fn stored(org_id: &str, name: &str) -> Destination {
        db::alerts::destinations::get_stored(org_id, name)
            .await
            .expect("stored row")
    }

    /// Writes the row the way another tab's save does: the literal replaced by a ref.
    async fn edited_row(org_id: &str, name: &str) -> Destination {
        let row = http_destination(org_id, name, EDITED_URL);
        infra::table::destinations::put(row)
            .await
            .expect("edited row")
    }

    /// B6.1: a form read before another edit saves with its old ETag; the save is refused and the
    /// stored ref stays, while the current ETag and a save without If-Match still update.
    #[test]
    fn a_stale_if_match_is_refused_and_the_newer_ref_is_kept() {
        crate::ssrf_test_support::isolated(
            concat!(
                module_path!(),
                "::a_stale_if_match_is_refused_and_the_newer_ref_is_kept"
            ),
            &[("ZO_SSRF_ALLOWED_CIDRS", "127.0.0.1/32")],
            || async {
                meta_store().await;
                let (org_id, name) = ("test_org_if_match", "if_match_hook");
                let _ = db::alerts::destinations::delete(org_id, name).await;
                save("", http_destination(org_id, name, PLAIN_URL), true)
                    .await
                    .expect("create");
                let read = format!("\"{}\"", stored(org_id, name).await.revision());
                edited_row(org_id, name).await;

                let form = http_destination(org_id, "", PLAIN_URL);
                let err = update_if_match(name, form.clone(), "u", Some(&read))
                    .await
                    .unwrap_err();
                assert!(matches!(err, DestinationError::Stale), "{err:?}");
                assert_eq!(stored_url(&stored(org_id, name).await), EDITED_URL);
                let status = crate::http::destination_error_response(err).status();
                assert_eq!(status, axum::http::StatusCode::PRECONDITION_FAILED);

                let fresh = format!("W/\"{}\"", stored(org_id, name).await.revision());
                let edited = http_destination(org_id, "", "http://127.0.0.1:9/edited");
                update_if_match(name, edited, "u", Some(&fresh))
                    .await
                    .expect("the current ETag saves");
                assert_eq!(
                    stored_url(&stored(org_id, name).await),
                    "http://127.0.0.1:9/edited"
                );

                update_if_match(name, form, "u", None)
                    .await
                    .expect("no If-Match saves as before");
                assert_eq!(stored_url(&stored(org_id, name).await), PLAIN_URL);

                // B8.10: a ref an editor percent-encoded would send to the wrong URL.
                let encoded = "http://127.0.0.1:9/hook/%7B%7Bsecrets.PATH%7D%7D";
                let err = update_if_match(name, http_destination(org_id, "", encoded), "u", None)
                    .await
                    .unwrap_err();
                assert!(
                    matches!(err, DestinationError::SecretRef("ref_typo")),
                    "{err:?}"
                );
                assert_eq!(stored_url(&stored(org_id, name).await), PLAIN_URL);
                let _ = db::alerts::destinations::delete(org_id, name).await;
            },
        );
    }

    /// Two writes from the same read race under the row lock: exactly one commits and the other
    /// is refused, whichever order they take.
    #[test]
    fn concurrent_saves_from_one_read_commit_only_one() {
        crate::ssrf_test_support::isolated(
            concat!(
                module_path!(),
                "::concurrent_saves_from_one_read_commit_only_one"
            ),
            &[("ZO_SSRF_ALLOWED_CIDRS", "127.0.0.1/32")],
            || async {
                meta_store().await;
                let (org_id, name) = ("test_org_if_match_race", "if_match_race");
                let _ = db::alerts::destinations::delete(org_id, name).await;
                save("", http_destination(org_id, name, PLAIN_URL), true)
                    .await
                    .expect("create");
                let read = stored(org_id, name).await.revision();
                let mover = http_destination(org_id, "", "http://127.0.0.1:9/moved");
                let editor = http_destination(org_id, "", "http://127.0.0.1:9/edited");
                let (moved, edited) = tokio::join!(
                    update_if_match(name, mover, "u", Some(&read)),
                    update_if_match(name, editor, "u", Some(&read)),
                );
                let url = stored_url(&stored(org_id, name).await);
                match (&moved, &edited) {
                    (Ok(_), Err(DestinationError::Stale)) => {
                        assert_eq!(url, "http://127.0.0.1:9/moved");
                    }
                    (Err(DestinationError::Stale), Ok(_)) => {
                        assert_eq!(url, "http://127.0.0.1:9/edited");
                    }
                    other => panic!("exactly one write must commit: {other:?}"),
                }
                let _ = db::alerts::destinations::delete(org_id, name).await;
            },
        );
    }

    #[test]
    fn etag_value_drops_quotes_and_the_weak_prefix() {
        assert_eq!(etag_value("\"abc\""), "abc");
        assert_eq!(etag_value(" W/\"abc\" "), "abc");
        assert_eq!(etag_value("abc"), "abc");
        assert_eq!(etag_value("\"\""), "");
    }

    #[test]
    fn an_if_match_header_is_checked_as_sent_and_an_empty_tag_matches_nothing() {
        let stored = "0123abcd";
        let matches = |header: &str| revision_matches(etag_value(header), stored);
        assert!(matches("\"0123abcd\""), "quoted tag");
        assert!(matches("W/\"0123abcd\""), "weak tag");
        assert!(matches("*"), "wildcard");
        assert!(!matches("\"other\""), "another revision");
        for empty in ["\"\"", "W/\"\"", "", "   "] {
            assert!(!matches(empty), "empty tag {empty:?} must answer 412");
        }
    }

    #[tokio::test]
    async fn a_ref_in_the_scheme_or_host_is_refused_by_name_before_the_url_guard() {
        for url in [
            "{{secrets.X}}://h/",
            "https://{{secrets.X}}/hook",
            "https://h/hook?{{secrets.X}}=1",
        ] {
            let err = save("", http_destination("o", "d", url), true)
                .await
                .unwrap_err();
            assert!(
                matches!(err, DestinationError::SecretRef("ref_not_allowed")),
                "{url}: {err:?}"
            );
        }
        let typo = save(
            "",
            http_destination("o", "d", "https://h/{{secrets.}}"),
            true,
        )
        .await;
        assert!(
            matches!(typo, Err(DestinationError::SecretRef("ref_typo"))),
            "{typo:?}"
        );
        assert!(check_url_refs("https://h/hook/{{secrets.X}}?k={{secrets.Y}}").is_ok());
        assert!(check_url_refs("not a url").is_ok());
    }

    #[test]
    fn an_empty_if_match_is_stale_and_an_absent_one_saves() {
        crate::ssrf_test_support::isolated(
            concat!(
                module_path!(),
                "::an_empty_if_match_is_stale_and_an_absent_one_saves"
            ),
            &[("ZO_SSRF_ALLOWED_CIDRS", "127.0.0.1/32")],
            || async {
                meta_store().await;
                let (org_id, name) = ("test_org_if_match_empty", "if_match_empty");
                let _ = db::alerts::destinations::delete(org_id, name).await;
                save("", http_destination(org_id, name, PLAIN_URL), true)
                    .await
                    .expect("create");
                let edited = || http_destination(org_id, "", "http://127.0.0.1:9/edited");
                let err = update_if_match(name, edited(), "u", Some("\"\""))
                    .await
                    .unwrap_err();
                assert!(matches!(err, DestinationError::Stale), "{err:?}");
                assert_eq!(stored_url(&stored(org_id, name).await), PLAIN_URL);
                update_if_match(name, edited(), "u", Some("*"))
                    .await
                    .expect("a wildcard saves");
                update_if_match(name, http_destination(org_id, "", PLAIN_URL), "u", None)
                    .await
                    .expect("an absent header saves");
                assert_eq!(stored_url(&stored(org_id, name).await), PLAIN_URL);
                let _ = db::alerts::destinations::delete(org_id, name).await;
            },
        );
    }

    fn jira_destination(org_id: &str, name: &str, authorization: Option<&str>) -> Destination {
        let headers = authorization
            .map(|token| ("Authorization".to_string(), token.to_string()))
            .into_iter()
            .collect();
        let metadata = [
            ("jira_deployment", "cloud"),
            ("jira_email", "ops@example.com"),
            ("jira_project_key", "OPS"),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
        Destination {
            id: None,
            org_id: org_id.to_string(),
            name: name.to_string(),
            module: Module::Alert {
                template: None,
                destination_type: DestinationType::Http(Endpoint {
                    url: "http://127.0.0.1:9/jira".to_string(),
                    method: HTTPType::POST,
                    headers: Some(headers),
                    destination_type: Some(
                        config::meta::destinations::JIRA_DESTINATION_TYPE.to_string(),
                    ),
                    metadata,
                    ..Default::default()
                }),
            },
        }
    }

    fn stored_authorization(destination: &Destination) -> Option<String> {
        match &destination.module {
            Module::Alert {
                destination_type: DestinationType::Http(endpoint),
                ..
            } => endpoint
                .headers
                .iter()
                .flatten()
                .find(|(k, _)| k.eq_ignore_ascii_case("authorization"))
                .map(|(_, v)| v.clone()),
            _ => None,
        }
    }

    #[test]
    fn a_jira_save_without_a_token_keeps_the_token_of_the_locked_row() {
        crate::ssrf_test_support::isolated(
            concat!(
                module_path!(),
                "::a_jira_save_without_a_token_keeps_the_token_of_the_locked_row"
            ),
            &[("ZO_SSRF_ALLOWED_CIDRS", "127.0.0.1/32")],
            || async {
                meta_store().await;
                let (org_id, name) = ("test_org_jira_token", "jira_token");
                let _ = db::alerts::destinations::delete(org_id, name).await;
                let old = jira_destination(org_id, name, Some("Basic old-token"));
                save("", old, true).await.expect("create");
                let stale = stored(org_id, name).await;
                infra::table::destinations::put(jira_destination(
                    org_id,
                    name,
                    Some("Basic new-token"),
                ))
                .await
                .expect("another save");
                common::infra::config::DESTINATIONS.insert(format!("{org_id}/{name}"), stale);

                update_if_match(name, jira_destination(org_id, "", None), "u", None)
                    .await
                    .expect("a token-less save keeps the stored token");
                assert_eq!(
                    stored_authorization(&stored(org_id, name).await).as_deref(),
                    Some("Basic new-token")
                );
                let _ = db::alerts::destinations::delete(org_id, name).await;
            },
        );
    }
}
