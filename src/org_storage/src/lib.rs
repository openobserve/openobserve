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

#![cfg(feature = "enterprise")]

mod aws_role_utils;
mod checks;
mod db;
mod utils;
pub mod watch;

use std::{collections::HashMap, sync::LazyLock};

pub use checks::{StorageProviderPolicy, enforce_checks};
use config::meta::secret_refs::mentions_secrets;
pub use db::get_for_org;
use infra::{
    storage::accounts::UnavailableStore,
    table::org_storage_providers::{
        AwsCredentials, AwsRoleArn, AzureCredentials, GcpCredentials, OrgStorageProvider,
        ProviderType,
    },
};
use o2_enterprise::enterprise::secret_refs::org_storage as refs;
use object_store::ObjectStore;
use utils::{get_aws, get_azure, get_gcp, get_with_refs, test_provider};

const BUILD_CONCURRENCY: usize = 16;

/// Orgs serving an `UnavailableStore`, with the `updated_at` of the row whose build failed.
static UNAVAILABLE: LazyLock<tokio::sync::Mutex<HashMap<String, i64>>> =
    LazyLock::new(Default::default);

pub(crate) async fn get_provider(
    provider: &OrgStorageProvider,
) -> Result<Box<dyn ObjectStore>, anyhow::Error> {
    if let Some(store) = get_with_refs(provider).await? {
        return Ok(store);
    }
    let (org_id, data) = (provider.org_id.as_str(), provider.data.as_str());
    let ret: Box<dyn ObjectStore> = match provider.provider_type {
        ProviderType::AwsCredentials => {
            let creds: AwsCredentials = serde_json::from_str(data)?;
            let store = get_aws(creds)?;
            Box::new(store)
        }
        ProviderType::AwsRoleArn => {
            let creds: AwsRoleArn = serde_json::from_str(data)?;
            let store = aws_role_utils::get_aws_from_role(org_id, creds).await?;
            Box::new(store)
        }
        ProviderType::GcpCredentials => {
            let creds: GcpCredentials = serde_json::from_str(data)?;
            let store = get_gcp(creds)?;
            Box::new(store)
        }
        ProviderType::AzureCredentials => {
            let creds: AzureCredentials = serde_json::from_str(data)?;
            let store = get_azure(creds)?;
            Box::new(store)
        }
    };
    Ok(ret)
}

/// One account per row of [`list_all_rows`](infra::table::org_storage_providers::list_all_rows);
/// an org whose provider cannot be built gets an account that fails every call, never node storage.
pub async fn get_provider_list(
    list: Vec<OrgStorageProvider>,
) -> Result<Vec<(String, Box<dyn ObjectStore>)>, anyhow::Error> {
    let mut ret: Vec<(String, Box<dyn ObjectStore>)> = Vec::with_capacity(list.len());
    // a build may resolve refs, one store fetch each; boot waits for the slowest, not the sum
    let gate = std::sync::Arc::new(tokio::sync::Semaphore::new(BUILD_CONCURRENCY));
    let mut builds = tokio::task::JoinSet::new();
    for provider in list {
        let gate = gate.clone();
        builds.spawn(async move {
            let _permit = gate.acquire_owned().await;
            let store = build_or_unavailable(&provider).await;
            (provider.org_id, store)
        });
    }
    while let Some(built) = builds.join_next().await {
        ret.push(built?);
    }
    Ok(ret)
}

/// The org's store, or one whose every call fails when the provider cannot be built; such an org
/// is retried by [`recover_unavailable`].
pub(crate) async fn build_or_unavailable(provider: &OrgStorageProvider) -> Box<dyn ObjectStore> {
    let built = get_provider(provider).await;
    let mut unavailable = UNAVAILABLE.lock().await;
    match built {
        Ok(store) => {
            unavailable.remove(&provider.org_id);
            store
        }
        Err(e) => {
            log::error!(
                "[org_storage] org {}: its storage provider cannot be built, so its reads and writes fail: {e}",
                provider.org_id
            );
            unavailable.insert(provider.org_id.clone(), provider.updated_at);
            Box::new(UnavailableStore::new(&provider.org_id))
        }
    }
}

/// Rebuilds and caches each org left on an `UnavailableStore` from its unchanged row, so a failure
/// heals without a restart; a changed row is the watch's to rebuild. Returns the orgs recovered.
pub async fn recover_unavailable() -> Vec<String> {
    recover_with(
        |org| async move {
            let conn = infra::db::get_orm_client_rw().await;
            infra::table::org_storage_providers::get_on(conn, &org).await
        },
        |row| async move { get_provider(&row).await },
        |row, store| async move {
            infra::storage::add_account(&row.org_id, store).await;
            db::update_cached_entry(row).await;
        },
    )
    .await
}

/// The org's provider config with no part of any stored key.
pub async fn get_redacted_config(
    org_id: &str,
) -> Result<Option<OrgStorageProvider>, anyhow::Error> {
    let mut provider = db::get_for_org(org_id).await?;
    if let Some(config) = provider.as_mut() {
        config.data = config.provider_type.redact(&config.data)?;
    }
    Ok(provider)
}

/// Saves the org's provider on `user`'s request once a test write through it succeeds. A key
/// ref needs the caller's use right, checked before the test and again in the write's transaction.
pub async fn set_storage(
    org_id: &str,
    user: &str,
    provider_data: OrgStorageProvider,
) -> Result<(), anyhow::Error> {
    refs::validate_unsaved(org_id, user, &provider_data).await?;
    let provider = get_provider(&provider_data).await?;

    test_provider(&provider).await?;

    if mentions_secrets(&provider_data.data) {
        refs::save(user, &provider_data).await?;
        db::update_cached_entry(provider_data.clone()).await;
        db::announce(&provider_data).await?;
    } else {
        db::add(provider_data.clone()).await?;
        infra::table::org_storage_providers::update_cache(org_id, provider_data);
    }
    UNAVAILABLE.lock().await.remove(org_id);
    infra::storage::add_account(org_id, provider).await;
    Ok(())
}

pub async fn validate_provider(provider: &OrgStorageProvider) -> Result<(), anyhow::Error> {
    let provider = get_provider(provider).await?;
    test_provider(&provider).await?;
    Ok(())
}

/// `new` over the stored `existing` config; a blank or masked key keeps the stored one.
pub fn merge_configs(
    provider_type: ProviderType,
    existing: &str,
    new: &str,
) -> Result<String, anyhow::Error> {
    Ok(provider_type.merge(existing, new)?)
}

/// Installs only while the org still waits on the same row, under the lock a watch rebuild takes,
/// so a newer build is never replaced by this one.
async fn recover_with<R, RF, B, BF, I, IF>(read: R, build: B, install: I) -> Vec<String>
where
    R: Fn(String) -> RF,
    RF: Future<Output = Result<Option<OrgStorageProvider>, infra::errors::Error>>,
    B: Fn(OrgStorageProvider) -> BF,
    BF: Future<Output = Result<Box<dyn ObjectStore>, anyhow::Error>>,
    I: Fn(OrgStorageProvider, Box<dyn ObjectStore>) -> IF,
    IF: Future<Output = ()>,
{
    let waiting: Vec<(String, i64)> = UNAVAILABLE
        .lock()
        .await
        .iter()
        .map(|(org, at)| (org.clone(), *at))
        .collect();
    let mut recovered = Vec::new();
    for (org, failed_at) in waiting {
        let row = match read(org.clone()).await {
            Ok(Some(row)) if row.updated_at == failed_at => row,
            Ok(Some(_)) => continue,
            Ok(None) => {
                let mut unavailable = UNAVAILABLE.lock().await;
                if unavailable.get(&org) == Some(&failed_at) {
                    unavailable.remove(&org);
                }
                continue;
            }
            Err(e) => {
                log::warn!("[org_storage] org {org}: provider re-read failed: {e}");
                continue;
            }
        };
        let store = match build(row.clone()).await {
            Ok(store) => store,
            Err(e) => {
                log::warn!("[org_storage] org {org}: storage provider still cannot be built: {e}");
                continue;
            }
        };
        let mut unavailable = UNAVAILABLE.lock().await;
        if unavailable.get(&org) == Some(&failed_at) {
            install(row, store).await;
            unavailable.remove(&org);
            log::info!("[org_storage] org {org}: storage provider recovered");
            recovered.push(org);
        }
    }
    recovered
}

#[cfg(test)]
mod tests {
    use std::{future::ready, sync::Mutex};

    use infra::table::org_storage_providers::ProviderType;
    use object_store::memory::InMemory;

    use super::*;

    fn row(org: &str, updated_at: i64) -> OrgStorageProvider {
        OrgStorageProvider {
            org_id: org.to_string(),
            provider_type: ProviderType::AwsCredentials,
            created_at: 1,
            updated_at,
            data: String::new(),
        }
    }

    #[tokio::test]
    async fn a_failed_build_heals_from_its_unchanged_row_without_a_restart() {
        let org = format!("osp_recover_{}", config::ider::ksuid());
        UNAVAILABLE.lock().await.insert(org.clone(), 7);
        let installed = Mutex::new(Vec::new());
        let install = |row: OrgStorageProvider, _: Box<dyn ObjectStore>| {
            installed.lock().unwrap().push((row.org_id, row.updated_at));
            ready(())
        };
        let ours = |orgs: Vec<String>| orgs.contains(&org);
        let built = || ready(Ok(Box::new(InMemory::new()) as Box<dyn ObjectStore>));

        let still_down = recover_with(
            |o| ready(Ok(Some(row(&o, 7)))),
            |_| ready(Err(anyhow::anyhow!("backend blip"))),
            install,
        )
        .await;
        assert!(!ours(still_down));
        let changed = recover_with(|o| ready(Ok(Some(row(&o, 8)))), |_| built(), install).await;
        assert!(!ours(changed), "a changed row is the watch's to rebuild");
        assert!(UNAVAILABLE.lock().await.contains_key(&org));

        let healed = recover_with(|o| ready(Ok(Some(row(&o, 7)))), |_| built(), install).await;
        assert!(ours(healed));
        assert!(
            installed.lock().unwrap().contains(&(org.clone(), 7)),
            "the re-read row must reach the install, which caches it"
        );
        assert!(!UNAVAILABLE.lock().await.contains_key(&org));
    }

    #[tokio::test]
    async fn failing_or_unreadable_credentials_fail_closed_instead_of_using_node_storage() {
        use infra::table::org_storage_providers::GcpCredentials;
        let missing_key = serde_json::to_string(&GcpCredentials {
            bucket_name: "b".to_string(),
            server_url: String::new(),
            access_key: "/nonexistent/o2/service-account.json".to_string(),
        })
        .unwrap();
        let failing = OrgStorageProvider {
            provider_type: ProviderType::GcpCredentials,
            data: missing_key,
            ..row(&format!("osp_failing_{}", config::ider::ksuid()), 3)
        };
        let unreadable = row(&format!("osp_unreadable_{}", config::ider::ksuid()), 4);

        for provider in [failing, unreadable] {
            let store = build_or_unavailable(&provider).await;

            assert!(
                store.to_string().starts_with("UnavailableStore"),
                "org {} got {store}",
                provider.org_id
            );
            assert_eq!(
                UNAVAILABLE.lock().await.get(&provider.org_id),
                Some(&provider.updated_at),
                "the recover loop must retry this org"
            );
        }
    }
}
