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

use config::ider;
use db;
use infra::table::org_ingestion_tokens;

use crate::{
    common::meta::organization::OrgIngestionToken, ingestion::feature_writer::RESERVED_NAME,
};

/// Days a deleted token can be restored before the reaper removes it for good.
pub const RESTORE_DAYS: i64 = 30;

/// Create the default ingestion token for a newly created org.
pub async fn create_default_token(org_id: &str, created_by: &str) -> Result<(), anyhow::Error> {
    let token_value = org_ingestion_tokens::generate_token();
    let record = org_ingestion_tokens::OrgIngestionTokenRecord {
        id: ider::ksuid(),
        org_id: org_id.to_string(),
        name: "default".to_string(),
        token: token_value.clone(),
        description: "Default org ingestion token".to_string(),
        is_default: true,
        enabled: true,
        created_by: created_by.to_string(),
        created_at: chrono::Utc::now().timestamp_micros(),
        updated_at: chrono::Utc::now().timestamp_micros(),
        splunk_token: Some(None),
        deleted_at: Some(None),
    };
    db::org_ingestion_tokens::add(&record).await?;
    Ok(())
}

/// Lists the org's tokens, first making `default` when only feature writers' tokens exist.
pub async fn list_tokens(org_id: &str) -> Result<Vec<OrgIngestionToken>, anyhow::Error> {
    let mut records = db::org_ingestion_tokens::list_by_org(org_id).await?;
    if records
        .iter()
        .all(|r| org_ingestion_tokens::is_writer_token_name(&r.name))
    {
        // No tokens exist (including disabled) — create a system default
        create_default_token(org_id, "system").await?;
        records = db::org_ingestion_tokens::list_by_org(org_id).await?;
    }
    let tokens = records
        .into_iter()
        .map(|r| OrgIngestionToken {
            name: r.name,
            token: r.token,
            description: r.description,
            is_default: r.is_default,
            enabled: r.enabled,
            created_by: r.created_by,
            created_at: r.created_at,
            splunk_token: r.splunk_token,
            deleted_at: r.deleted_at,
        })
        .collect();
    Ok(tokens)
}

/// Create a named ingestion token; returns the full, unmasked value.
pub async fn create_token(
    org_id: &str,
    name: &str,
    description: &str,
    created_by: &str,
    with_splunk_token: bool,
) -> Result<OrgIngestionToken, anyhow::Error> {
    // Validate name
    let name = name.trim();
    if name.is_empty() {
        return Err(anyhow::anyhow!("Token name cannot be empty"));
    }
    if name.len() > 256 {
        return Err(anyhow::anyhow!(
            "Token name must be 256 characters or fewer"
        ));
    }
    if !name
        .chars()
        .all(|c| c.is_alphanumeric() || c == '-' || c == '_')
    {
        return Err(anyhow::anyhow!(
            "Token name can only contain alphanumeric characters, hyphens, and underscores"
        ));
    }

    // Check that a token with this name doesn't already exist
    if let Ok(Some(existing)) = db::org_ingestion_tokens::get_by_name(org_id, name).await {
        // A deleted token keeps its name until it is removed for good, so it can be restored.
        if existing.deleted_at.flatten().is_some() {
            anyhow::bail!(
                "A deleted token is named '{}'. Restore it, or choose another name.",
                existing.name
            );
        }
        return Err(anyhow::anyhow!(
            "Token with name '{}' already exists in this org",
            existing.name
        ));
    }

    let token_value = org_ingestion_tokens::generate_token();
    let splunk_token = with_splunk_token.then(org_ingestion_tokens::generate_splunk_token);
    let now = chrono::Utc::now().timestamp_micros();
    let record = org_ingestion_tokens::OrgIngestionTokenRecord {
        id: ider::ksuid(),
        org_id: org_id.to_string(),
        name: name.to_string(),
        token: token_value.clone(),
        description: description.to_string(),
        is_default: false,
        enabled: true,
        created_by: created_by.to_string(),
        created_at: now,
        updated_at: now,
        splunk_token: Some(splunk_token.clone()),
        deleted_at: Some(None),
    };
    db::org_ingestion_tokens::add(&record).await?;
    if let Some(guid) = &splunk_token {
        common::infra::config::SPLUNK_HEC_TOKENS.insert(
            guid.clone(),
            infra::table::org_ingestion_tokens::SplunkHecTokenEntry {
                org_id: org_id.to_string(),
                token_id: record.id.clone(),
                o2oi_token: token_value.clone(),
                enabled: true,
            },
        );
    }

    Ok(OrgIngestionToken {
        name: name.to_string(),
        token: token_value,
        description: description.to_string(),
        is_default: false,
        enabled: true,
        created_by: created_by.to_string(),
        created_at: now,
        splunk_token,
        deleted_at: None,
    })
}

/// Rotate a token's value; returns the new full, unmasked value.
pub async fn rotate_token(org_id: &str, name: &str) -> Result<OrgIngestionToken, anyhow::Error> {
    let existing = db::org_ingestion_tokens::get_by_name(org_id, name)
        .await?
        .ok_or_else(|| anyhow::anyhow!("Token '{}' not found", name))?;

    let new_token = db::org_ingestion_tokens::rotate_token(org_id, name).await?;

    Ok(OrgIngestionToken {
        name: existing.name,
        token: new_token,
        description: existing.description,
        is_default: existing.is_default,
        enabled: existing.enabled,
        created_by: existing.created_by,
        created_at: existing.created_at,
        splunk_token: existing.splunk_token.flatten(),
        deleted_at: existing.deleted_at.flatten(),
    })
}

/// Delete a named token: it stops authenticating on every node and can be restored for
/// [`RESTORE_DAYS`].
pub async fn delete_token(org_id: &str, name: &str) -> Result<(), anyhow::Error> {
    // Read-WRITE, like the delete, so a token made moments ago is not answered 404.
    let existing = org_ingestion_tokens::get_by_name_rw(org_id, name)
        .await?
        .ok_or_else(|| anyhow::anyhow!("Token '{}' not found", name))?;
    refuse_protected_token(&existing)?;
    db::org_ingestion_tokens::soft_delete(org_id, name).await
}

/// Restore a deleted token, enabled, with its old value and Splunk HEC token.
pub async fn restore_token(org_id: &str, name: &str) -> Result<(), anyhow::Error> {
    let existing = org_ingestion_tokens::get_by_name_rw(org_id, name)
        .await?
        .ok_or_else(|| anyhow::anyhow!("Token '{}' not found", name))?;
    if existing.deleted_at.flatten().is_none() {
        anyhow::bail!("Token '{name}' is not deleted.");
    }
    db::org_ingestion_tokens::restore(org_id, name).await
}

/// Permanently delete the tokens deleted more than [`RESTORE_DAYS`] before `now` (µs).
pub async fn purge_deleted(now: i64) -> Result<usize, anyhow::Error> {
    db::org_ingestion_tokens::purge_deleted(now - RESTORE_DAYS * 86_400 * 1_000_000).await
}

/// Enable or disable a named token.
pub async fn set_enabled_token(
    org_id: &str,
    name: &str,
    enabled: bool,
) -> Result<(), anyhow::Error> {
    refuse_deleted(org_id, name).await?;
    db::org_ingestion_tokens::set_enabled(org_id, name, enabled).await
}

/// Generate or revoke a token's Splunk HEC GUID. Returns the new GUID, or `None`
/// when revoked.
pub async fn set_splunk_token(
    org_id: &str,
    name: &str,
    generate: bool,
) -> Result<Option<String>, anyhow::Error> {
    refuse_deleted(org_id, name).await?;
    db::org_ingestion_tokens::set_splunk_token(org_id, name, generate).await
}

/// Validate an org token credential. Returns Some(token_record) if valid, None if not found.
pub async fn validate_token(
    org_id: &str,
    token: &str,
) -> Result<Option<org_ingestion_tokens::OrgIngestionTokenRecord>, anyhow::Error> {
    if !token.starts_with(org_ingestion_tokens::ORG_INGESTION_TOKEN_PREFIX) {
        return Ok(None);
    }
    db::org_ingestion_tokens::find_enabled_token(org_id, token).await
}

/// Refuses `default` and the system's `_o2_` writer tokens: code finds them by name, and
/// `PUT /passcode` rotates them.
fn refuse_protected_token(
    row: &org_ingestion_tokens::OrgIngestionTokenRecord,
) -> Result<(), anyhow::Error> {
    if row.name == "default" {
        anyhow::bail!("The default token cannot be deleted.");
    }
    // A user-made `_o2_` row never authenticates, and under a writer's name it stops that
    // feature from writing, so deleting it has to stay possible.
    if org_ingestion_tokens::is_writer_token_name(&row.name)
        && row.created_by == org_ingestion_tokens::WRITER_TOKEN_CREATOR
    {
        anyhow::bail!(RESERVED_NAME);
    }
    Ok(())
}

/// A deleted token changes only through a restore, which re-enables it.
async fn refuse_deleted(org_id: &str, name: &str) -> Result<(), anyhow::Error> {
    if let Some(row) = org_ingestion_tokens::get_by_name_rw(org_id, name).await?
        && row.deleted_at.flatten().is_some()
    {
        anyhow::bail!("Token '{name}' is deleted. Restore it first.");
    }
    Ok(())
}

#[cfg(test)]
mod tests {

    #[test]
    fn test_validate_name_rejects_whitespace_only() {
        let name = "   ";
        assert!(name.trim().is_empty());
    }

    #[test]
    fn test_validate_name_allows_alphanumeric() {
        let name = "prod-pipeline_01";
        assert!(
            name.chars()
                .all(|c| c.is_alphanumeric() || c == '-' || c == '_')
        );
    }

    #[test]
    fn test_validate_name_rejects_special_chars() {
        let name = "bad name!";
        assert!(
            !name
                .chars()
                .all(|c| c.is_alphanumeric() || c == '-' || c == '_')
        );
    }
}
