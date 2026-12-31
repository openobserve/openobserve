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

use std::sync::{LazyLock as Lazy, RwLock};

use futures::StreamExt;
use hashbrown::HashMap;
use sea_orm::{
    ColumnTrait, ConnectionTrait, EntityTrait, QueryFilter, QuerySelect, Set, sea_query::OnConflict,
};
use serde::{Deserialize, Serialize};

use super::entity::org_storage_providers::*;
use crate::{
    db::{get_orm_client_ro, get_orm_client_rw},
    errors,
    table::cipher,
};

/// Coordinator prefix of provider events; a Delete on `{OSP_PREFIX}{org_id}` evicts that org.
pub const OSP_PREFIX: &str = "/org_storage_providers/";

/// Shown in place of a stored key; a key field sent back as this keeps the stored key.
pub const MASK: &str = "********";

const DECRYPT_CONCURRENCY: usize = 16;

// we cannot use service level cache in infra, and we have a 'if-storage-set' check on a hot path
// which means we cannot hit the db for non-existing orgs.
// hence we must also set up a cache here and take care of properly invalidating it in service layer
static CACHE: Lazy<RwLock<HashMap<String, Option<OrgStorageProvider>>>> =
    Lazy::new(|| RwLock::new(HashMap::new()));

#[derive(Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Debug)]
pub enum ProviderType {
    AwsCredentials,
    AwsRoleArn,
    GcpServiceAccount,
    AzureCredentials,
}

impl ProviderType {
    /// `data` as a reader sees it: no part of any stored key, so a GET never leaks one.
    pub fn redact(self, data: &str) -> Result<String, serde_json::Error> {
        Ok(match self {
            Self::AwsCredentials => {
                let mut creds: AwsCredentials = serde_json::from_str(data)?;
                creds.access_key = masked(&creds.access_key);
                creds.secret_key = masked(&creds.secret_key);
                serde_json::to_string(&creds)?
            }
            Self::AwsRoleArn | Self::GcpServiceAccount => data.to_string(),
            Self::AzureCredentials => {
                let mut creds: AzureCredentials = serde_json::from_str(data)?;
                creds.secret_key = masked(&creds.secret_key);
                serde_json::to_string(&creds)?
            }
        })
    }

    /// `new` over `existing`; a blank or masked key keeps the stored one.
    pub fn merge(self, existing: &str, new: &str) -> Result<String, serde_json::Error> {
        Ok(match self {
            Self::AwsCredentials => {
                let mut old: AwsCredentials = serde_json::from_str(existing)?;
                let new: AwsCredentials = serde_json::from_str(new)?;
                keep_or_set(&mut old.access_key, new.access_key);
                keep_or_set(&mut old.secret_key, new.secret_key);
                serde_json::to_string(&old)?
            }
            Self::AwsRoleArn => {
                let mut old: AwsRoleArn = serde_json::from_str(existing)?;
                let new: AwsRoleArn = serde_json::from_str(new)?;
                keep_or_set(&mut old.role_arn, new.role_arn);
                keep_or_set(&mut old.external_id, new.external_id);
                serde_json::to_string(&old)?
            }
            Self::GcpServiceAccount => {
                let mut old: GcpServiceAccount = serde_json::from_str(existing)?;
                let new: GcpServiceAccount = serde_json::from_str(new)?;
                keep_or_set(&mut old.service_account_name, new.service_account_name);
                serde_json::to_string(&old)?
            }
            Self::AzureCredentials => {
                let mut old: AzureCredentials = serde_json::from_str(existing)?;
                let new: AzureCredentials = serde_json::from_str(new)?;
                keep_or_set(&mut old.secret_key, new.secret_key);
                serde_json::to_string(&old)?
            }
        })
    }

    /// `data` with surrounding whitespace removed from the fields a user types; GCP only for now.
    pub fn trim(self, data: &str) -> Result<String, serde_json::Error> {
        Ok(match self {
            Self::GcpServiceAccount => {
                let mut creds: GcpServiceAccount = serde_json::from_str(data)?;
                for field in [
                    &mut creds.bucket_name,
                    &mut creds.project_name,
                    &mut creds.service_account_name,
                ] {
                    *field = field.trim().to_string();
                }
                serde_json::to_string(&creds)?
            }
            Self::AwsCredentials | Self::AwsRoleArn | Self::AzureCredentials => data.to_string(),
        })
    }
}

#[derive(Clone, Serialize, Deserialize, Debug)]
pub struct OrgStorageProvider {
    pub org_id: String,
    pub provider_type: ProviderType,
    pub created_at: i64,
    pub updated_at: i64,
    pub data: String,
}

#[derive(Clone, Deserialize, Serialize)]
pub struct AwsCredentials {
    pub bucket_name: String,
    pub server_url: String,
    pub region: String,
    pub access_key: String,
    pub secret_key: String,
}

#[derive(Clone, Deserialize, Serialize)]
pub struct GcpServiceAccount {
    pub bucket_name: String,
    pub project_name: String,
    pub service_account_name: String,
}

#[derive(Clone, Deserialize, Serialize)]
pub struct AzureCredentials {
    pub bucket_name: String,
    pub server_url: String,
    pub storage_account: String,
    pub secret_key: String,
}

#[derive(Clone, Deserialize, Serialize)]
pub struct AwsRoleArn {
    pub bucket_name: String,
    pub region: String,
    pub role_arn: String,
    pub external_id: String,
}

impl From<String> for ProviderType {
    fn from(value: String) -> Self {
        match value.as_str() {
            "AwsCredentials" => Self::AwsCredentials,
            "GcpServiceAccount" => Self::GcpServiceAccount,
            "AzureCredentials" => Self::AzureCredentials,
            "AwsRoleArn" => Self::AwsRoleArn,
            _ => Self::AwsCredentials,
        }
    }
}

impl std::fmt::Display for ProviderType {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::AwsCredentials => write!(f, "AwsCredentials"),
            Self::AwsRoleArn => write!(f, "AwsRoleArn"),
            Self::AzureCredentials => write!(f, "AzureCredentials"),
            Self::GcpServiceAccount => write!(f, "GcpServiceAccount"),
        }
    }
}

impl From<Model> for OrgStorageProvider {
    fn from(value: Model) -> Self {
        Self {
            org_id: value.org_id,
            provider_type: value.provider_type.into(),
            created_at: value.created_at,
            updated_at: value.updated_at,
            data: value.data,
        }
    }
}

pub async fn add(entry: OrgStorageProvider) -> Result<(), errors::Error> {
    add_on(get_orm_client_rw().await, &entry).await?;
    let mut cache = CACHE.write().unwrap();
    cache.insert(entry.org_id.clone(), Some(entry));
    Ok(())
}

/// [`add`] on the caller's connection; the cache is the caller's to update after commit.
pub async fn add_on<C: ConnectionTrait>(
    conn: &C,
    entry: &OrgStorageProvider,
) -> Result<(), errors::Error> {
    let encrypted_data = cipher::encrypt_for_org(&entry.org_id, &entry.data).await?;
    let model = ActiveModel {
        org_id: Set(entry.org_id.clone()),
        provider_type: Set(entry.provider_type.to_string()),
        created_at: Set(entry.created_at),
        updated_at: Set(entry.updated_at),
        data: Set(encrypted_data),
    };
    Entity::insert(model)
        .on_conflict(
            OnConflict::column(Column::OrgId)
                .update_columns([Column::UpdatedAt, Column::Data, Column::ProviderType])
                .to_owned(),
        )
        .exec(conn)
        .await?;
    Ok(())
}

/// The org's row on the caller's connection, decrypted, never from the cache.
pub async fn get_on<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
) -> Result<Option<OrgStorageProvider>, errors::Error> {
    let row = Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .one(conn)
        .await?;
    decrypted(row).await
}

/// [`get_on`] with the row locked until the caller's transaction ends.
pub async fn get_for_update_on<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
) -> Result<Option<OrgStorageProvider>, errors::Error> {
    let row = Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .lock_exclusive()
        .one(conn)
        .await?;
    decrypted(row).await
}

pub async fn get_for_org(org_id: &str) -> Result<Option<OrgStorageProvider>, errors::Error> {
    {
        let cache = CACHE.read().unwrap();
        if let Some(v) = cache.get(org_id) {
            return Ok(v.clone());
        }
    }

    let client = get_orm_client_rw().await;

    let res = Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .one(client)
        .await?;

    let ret = match res {
        Some(row) => {
            let mut provider = OrgStorageProvider::from(row);
            provider.data = cipher::decrypt_for_org(&provider.org_id, &provider.data).await?;
            Some(provider)
        }
        None => None,
    };

    // we always cache even when it is None, cause the check is on a hot path,
    // so better to return No quickly from cache and bear pain of invalidation
    // than to hit db every time we check for an org for which it is not set
    {
        let mut cache = CACHE.write().unwrap();
        cache.insert(org_id.to_string(), ret.clone());
    }

    Ok(ret)
}

/// Whether the org has a provider row, read from the database and never from the cache.
pub async fn exists_for_org(org_id: &str) -> Result<bool, errors::Error> {
    let client = get_orm_client_ro().await;
    let row = Entity::find()
        .select_only()
        .column(Column::OrgId)
        .filter(Column::OrgId.eq(org_id))
        .into_tuple::<String>()
        .one(client)
        .await?;
    Ok(row.is_some())
}

pub fn get_for_org_from_cache(org_id: &str) -> Option<OrgStorageProvider> {
    let cache = CACHE.read().unwrap();
    cache.get(org_id).and_then(|v| v.clone())
}

pub fn update_cache(org_id: &str, provider_info: OrgStorageProvider) {
    let mut cache = CACHE.write().unwrap();
    cache.insert(org_id.to_string(), Some(provider_info));
}

// be careful when using this fn. Ideally this should only be used when completely
// removing the org level storage for an org.
pub fn remove_from_cache(org_id: &str) {
    let mut cache = CACHE.write().unwrap();
    cache.remove(org_id);
}

/// Every org's provider; a row that cannot be decrypted is skipped, so the other orgs still load.
pub async fn list_all() -> Result<Vec<OrgStorageProvider>, errors::Error> {
    let mut rows = list_all_rows().await?;
    rows.retain(|row| !row.data.is_empty());
    Ok(rows)
}

/// Every org's provider row; one that cannot be decrypted has empty `data`, so its org still
/// routes to its own (failing) account and never to node storage.
pub async fn list_all_rows() -> Result<Vec<OrgStorageProvider>, errors::Error> {
    // The primary, never a lagging replica: the startup load gates readiness on these rows.
    let client = get_orm_client_rw().await;

    let rows = Entity::find().all(client).await?;
    // Startup reads every org's row, so the per-row DEK lookups overlap; `buffered` keeps order.
    Ok(futures::stream::iter(rows)
        .map(|row| async move {
            let mut t = OrgStorageProvider::from(row);
            match cipher::decrypt_for_org(&t.org_id, &t.data).await {
                Ok(decrypted) => t.data = decrypted,
                Err(e) => {
                    log::error!(
                        "[org_storage] org={}: its provider row cannot be decrypted, so its storage fails: {e}",
                        t.org_id
                    );
                    t.data = String::new();
                }
            }
            t
        })
        .buffered(DECRYPT_CONCURRENCY)
        .collect()
        .await)
}

pub async fn prime_cache() -> Result<(), anyhow::Error> {
    prime_cache_with(&list_all_rows().await?);
    Ok(())
}

/// Fills the cache from rows already read by [`list_all_rows`], so startup reads them once.
pub fn prime_cache_with(rows: &[OrgStorageProvider]) {
    let mut cache = CACHE.write().unwrap();
    for row in rows {
        cache.insert(row.org_id.clone(), Some(row.clone()));
    }
}

/// Deletes the storage provider entry for the given org.
pub async fn delete_by_org(org_id: &str) -> Result<(), errors::Error> {
    let client = get_orm_client_rw().await;
    Entity::delete_many()
        .filter(Column::OrgId.eq(org_id))
        .exec(client)
        .await?;
    Ok(())
}

async fn decrypted(row: Option<Model>) -> Result<Option<OrgStorageProvider>, errors::Error> {
    let Some(row) = row else {
        return Ok(None);
    };
    let mut provider = OrgStorageProvider::from(row);
    provider.data = cipher::decrypt_for_org(&provider.org_id, &provider.data).await?;
    Ok(Some(provider))
}

fn masked(v: &str) -> String {
    if v.is_empty() {
        String::new()
    } else {
        MASK.to_string()
    }
}

fn keep_or_set(old: &mut String, new: String) {
    if !new.is_empty() && new != MASK {
        *old = new;
    }
}

#[cfg(test)]
mod tests {
    use sea_orm::ConnectionTrait;

    use super::*;

    const ACCESS: &str = "AKIAIOSFODNN7EXAMPLE";
    const SECRET: &str = "wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY";

    fn aws(access: &str, secret: &str) -> String {
        serde_json::to_string(&AwsCredentials {
            bucket_name: "b".into(),
            server_url: String::new(),
            region: "us-east-1".into(),
            access_key: access.into(),
            secret_key: secret.into(),
        })
        .unwrap()
    }

    /// Every 3-char window of `key`: the old redaction kept the first and last three.
    fn leaks(text: &str, key: &str) -> bool {
        key.as_bytes()
            .windows(3)
            .any(|w| text.contains(std::str::from_utf8(w).unwrap()))
    }

    #[test]
    fn a_redacted_config_holds_no_part_of_any_key() {
        let redacted = ProviderType::AwsCredentials
            .redact(&aws(ACCESS, SECRET))
            .unwrap();
        assert!(!leaks(&redacted, ACCESS), "{redacted}");
        assert!(!leaks(&redacted, SECRET), "{redacted}");
        assert!(redacted.contains(MASK));
        let azure = serde_json::json!({
            "bucket_name": "b", "server_url": "", "storage_account": "acct", "secret_key": SECRET,
        });
        let redacted = ProviderType::AzureCredentials
            .redact(&azure.to_string())
            .unwrap();
        assert!(!leaks(&redacted, SECRET), "{redacted}");
        assert!(redacted.contains("acct"));
    }

    #[test]
    fn gcp_fields_are_trimmed_and_other_providers_left_as_sent() {
        let gcp = serde_json::json!({
            "bucket_name": " b ", "project_name": "\tp\n", "service_account_name": " sa@p.iam ",
        });
        let trimmed = ProviderType::GcpServiceAccount
            .trim(&gcp.to_string())
            .unwrap();
        let trimmed: GcpServiceAccount = serde_json::from_str(&trimmed).unwrap();
        assert_eq!(
            (
                trimmed.bucket_name.as_str(),
                trimmed.project_name.as_str(),
                trimmed.service_account_name.as_str()
            ),
            ("b", "p", "sa@p.iam")
        );
        let data = aws(" AKIA ", SECRET);
        assert_eq!(ProviderType::AwsCredentials.trim(&data).unwrap(), data);
    }

    #[test]
    fn a_masked_or_blank_key_keeps_the_stored_one() {
        let typ = ProviderType::AwsCredentials;
        let merged = typ.merge(&aws(ACCESS, SECRET), &aws(MASK, "")).unwrap();
        let merged: AwsCredentials = serde_json::from_str(&merged).unwrap();
        assert_eq!(
            (merged.access_key.as_str(), merged.secret_key.as_str()),
            (ACCESS, SECRET)
        );
        let merged = typ
            .merge(&aws(ACCESS, SECRET), &aws("AKIANEW", MASK))
            .unwrap();
        let merged: AwsCredentials = serde_json::from_str(&merged).unwrap();
        assert_eq!(
            (merged.access_key.as_str(), merged.secret_key.as_str()),
            ("AKIANEW", SECRET)
        );
    }

    /// The global meta store CI configures through `ZO_META_STORE`, migrated once per binary.
    async fn meta_store() -> bool {
        static ONCE: tokio::sync::OnceCell<()> = tokio::sync::OnceCell::const_new();
        if std::env::var("ZO_META_STORE").is_err() {
            eprintln!("skipped: needs the meta store CI configures through ZO_META_STORE");
            return false;
        }
        ONCE.get_or_init(|| async {
            crate::db_init().await.expect("meta store");
            crate::table::migrate().await.expect("migrations");
            if cipher::master_key().is_err() {
                cipher::boot(None).await.expect("cipher");
            }
        })
        .await;
        true
    }

    async fn add_provider(org: &str) {
        add(OrgStorageProvider {
            org_id: org.to_string(),
            provider_type: ProviderType::AwsCredentials,
            created_at: 1,
            updated_at: 1,
            data: "{\"bucket_name\":\"b\"}".to_string(),
        })
        .await
        .unwrap();
    }

    async fn has_dek(org: &str) -> bool {
        cipher::get_data(org, cipher::EntryKind::CipherKey, cipher::DEFAULT_DEK_NAME)
            .await
            .unwrap()
            .is_some()
    }

    #[tokio::test]
    async fn get_for_org_mints_no_key_for_an_org_without_a_row() {
        if !meta_store().await {
            return;
        }
        let now = config::utils::time::now_micros();
        let (none, some) = (format!("t_osp_none_{now}"), format!("t_osp_some_{now}"));
        add_provider(&some).await;
        for org in [&none, &some] {
            remove_from_cache(org);
        }

        let missing = get_for_org(&none).await;
        let minted = has_dek(&none).await;
        let found = get_for_org(&some).await;
        for org in [&none, &some] {
            delete_by_org(org).await.unwrap();
            remove_from_cache(org);
            cipher::delete_by_org(org).await.unwrap();
        }

        assert!(missing.unwrap().is_none());
        assert!(
            !minted,
            "a read minted a DEK for an org with no provider row"
        );
        assert_eq!(found.unwrap().unwrap().data, "{\"bucket_name\":\"b\"}");
    }

    #[tokio::test]
    async fn list_all_skips_a_row_it_cannot_decrypt() {
        if !meta_store().await {
            return;
        }
        let now = config::utils::time::now_micros();
        let live = format!("t_osp_live_{now}");
        let no_dek = format!("t_osp_no_dek_{now}");
        let garbled = format!("t_osp_garbled_{now}");
        for org in [&live, &no_dek, &garbled] {
            add_provider(org).await;
        }
        cipher::delete_by_org(&no_dek).await.unwrap();
        get_orm_client_rw()
            .await
            .execute_unprepared(&format!(
                "UPDATE org_storage_providers SET data = 'x' WHERE org_id = '{garbled}'"
            ))
            .await
            .unwrap();

        let listed = list_all().await;
        let minted = has_dek(&no_dek).await;
        for org in [&live, &no_dek, &garbled] {
            delete_by_org(org).await.unwrap();
            remove_from_cache(org);
            cipher::delete_by_org(org).await.unwrap();
        }

        let listed = listed.expect("one bad row failed the listing of every org");
        let found = |org: &str| listed.iter().find(|p| p.org_id == org);
        assert_eq!(found(&live).unwrap().data, "{\"bucket_name\":\"b\"}");
        assert!(found(&no_dek).is_none());
        assert!(found(&garbled).is_none());
        assert!(
            !minted,
            "the listing minted a DEK for a row it cannot decrypt"
        );
    }

    #[tokio::test]
    async fn an_unreadable_row_still_routes_its_org_to_its_own_storage() {
        if !meta_store().await {
            return;
        }
        let org = format!("t_osp_unreadable_{}", config::utils::time::now_micros());
        add_provider(&org).await;
        cipher::delete_by_org(&org).await.unwrap();
        remove_from_cache(&org);

        let primed = prime_cache().await;
        let routed = get_for_org_from_cache(&org);
        let node = config::S3 {
            accounts: "default".to_string(),
            provider: "aws".to_string(),
            bucket_name: "node".to_string(),
            ..Default::default()
        };
        let factory = crate::storage::accounts::StorageClientFactory::new_with_config(&node, false);
        let account =
            factory.get_name_by_path(&org, &object_store::path::Path::from("files/x.parquet"));
        delete_by_org(&org).await.unwrap();
        remove_from_cache(&org);
        cipher::delete_by_org(&org).await.unwrap();

        primed.unwrap();
        let routed = routed.expect("an unreadable row let its org fall back to node storage");
        assert!(routed.data.is_empty(), "no stale or partial config is kept");
        assert_eq!(
            account,
            Some(format!("{org}:default")),
            "routed to node storage"
        );
    }
}
