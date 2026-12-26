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

use std::sync::LazyLock as Lazy;

use hashbrown::HashMap;
pub use infra::table::org_storage_providers::OSP_PREFIX;
use infra::{coordinator::get_coordinator, table::org_storage_providers::OrgStorageProvider};
use tokio::sync::RwLock;

static CACHE: Lazy<RwLock<HashMap<String, Option<OrgStorageProvider>>>> =
    Lazy::new(|| RwLock::new(HashMap::new()));

pub async fn add(entry: OrgStorageProvider) -> Result<(), anyhow::Error> {
    add_with(
        entry,
        infra::table::org_storage_providers::add,
        |entry| async move { publish(&entry).await },
    )
    .await
}

/// Tells the other nodes of a committed row; a failure is only logged, since each node's storage
/// check installs a row newer than its own.
pub async fn announce(entry: &OrgStorageProvider) {
    if let Err(e) = publish(entry).await {
        unannounced(&entry.org_id, &e);
    }
}

pub async fn get_for_org(org_id: &str) -> Result<Option<OrgStorageProvider>, anyhow::Error> {
    {
        let cache = CACHE.read().await;
        if let Some(v) = cache.get(org_id) {
            return Ok(v.clone());
        }
    }

    let ret = infra::table::org_storage_providers::get_for_org(org_id).await?;

    // usually we would not insert None in the cache, however given that storage providers will
    // rarely change and the get for these are on hot paths like search , compaction, ingestion etc
    // we do store None and handler the cache invalidation in nats queue handlers
    // that way we don't hit db each time for an org which does not have a provider, instead we hit
    // it once, cache the None, and keep it till  org sets a provider
    {
        let mut cache = CACHE.write().await;
        cache.insert(org_id.to_string(), ret.clone());
    }

    Ok(ret)
}

pub async fn remove_cached_entry(org_id: &str) {
    crate::forget(org_id).await;
    CACHE.write().await.remove(org_id);
}

pub async fn update_cached_entry(entry: OrgStorageProvider) {
    infra::table::org_storage_providers::update_cache(&entry.org_id, entry.clone());
    cache_config(entry).await;
}

pub async fn cache_config(entry: OrgStorageProvider) {
    CACHE
        .write()
        .await
        .insert(entry.org_id.clone(), Some(entry));
}

async fn add_with<S, SF, A, AF>(
    entry: OrgStorageProvider,
    save: S,
    announce: A,
) -> Result<(), anyhow::Error>
where
    S: FnOnce(OrgStorageProvider) -> SF,
    SF: Future<Output = Result<(), infra::errors::Error>>,
    A: FnOnce(OrgStorageProvider) -> AF,
    AF: Future<Output = Result<(), anyhow::Error>>,
{
    if let Err(e) = save(entry.clone()).await {
        log::info!(
            "error while saving storage provider for org {} to db : {e}",
            entry.org_id
        );
        return Err(anyhow::anyhow!(e));
    }

    {
        let mut cache = CACHE.write().await;
        cache.insert(entry.org_id.clone(), Some(entry.clone()));
    }

    // no need for SC, as org storage is cluster scoped
    let org_id = entry.org_id.clone();
    if let Err(e) = announce(entry).await {
        unannounced(&org_id, &e);
    }
    Ok(())
}

async fn publish(entry: &OrgStorageProvider) -> Result<(), anyhow::Error> {
    get_coordinator()
        .await
        .put(OSP_PREFIX, serde_json::to_vec(entry)?.into(), true, None)
        .await?;
    Ok(())
}

fn unannounced(org_id: &str, e: &anyhow::Error) {
    log::error!(
        "[org_storage] org {org_id}: the saved provider was not announced, other nodes install it at their next storage check: {e}"
    );
}

#[cfg(test)]
mod tests {
    use std::future::ready;

    use infra::table::org_storage_providers::ProviderType;

    use super::*;

    #[tokio::test]
    async fn a_failed_announce_after_the_commit_still_saves() {
        let entry = OrgStorageProvider {
            org_id: format!("osp_announce_{}", config::ider::ksuid()),
            provider_type: ProviderType::AwsCredentials,
            created_at: 1,
            updated_at: 1,
            data: String::new(),
        };

        let failed = add_with(
            entry.clone(),
            |_| ready(Ok(())),
            |_| ready(Err(anyhow::anyhow!("coordinator down"))),
        )
        .await;
        let saved = add_with(entry, |_| ready(Ok(())), |_| ready(Ok(()))).await;

        assert!(
            failed.is_ok(),
            "the row is committed, so the save succeeded"
        );
        assert!(saved.is_ok());
    }
}
