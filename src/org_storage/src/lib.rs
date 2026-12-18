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

pub use checks::{StorageProviderPolicy, enforce_checks};
use config::meta::secret_refs::mentions_secrets;
use db::OSP_PREFIX;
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

/// One account per org with a provider row; an org whose provider cannot be built gets an
/// account that fails every call, never node storage.
pub async fn get_provider_list() -> Result<Vec<(String, Box<dyn ObjectStore>)>, anyhow::Error> {
    let mut list = db::list_all()
        .await
        .inspect_err(|e| log::error!("error listing object store providers from db : {e}"))?;
    let unreadable = infra::table::org_storage_providers::list_all_rows().await?;
    list.extend(unreadable.into_iter().filter(|row| row.data.is_empty()));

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

/// The org's store, or one whose every call fails when the provider cannot be built.
pub(crate) async fn build_or_unavailable(provider: &OrgStorageProvider) -> Box<dyn ObjectStore> {
    match get_provider(provider).await {
        Ok(store) => store,
        Err(e) => {
            log::error!(
                "[org_storage] org {}: its storage provider cannot be built, so its reads and writes fail: {e}",
                provider.org_id
            );
            Box::new(UnavailableStore::new(&provider.org_id))
        }
    }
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
        infra::coordinator::get_coordinator()
            .await
            .put(
                OSP_PREFIX,
                serde_json::to_vec(&provider_data)?.into(),
                true,
                None,
            )
            .await?;
    } else {
        db::add(provider_data.clone()).await?;
        infra::table::org_storage_providers::update_cache(org_id, provider_data);
    }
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
