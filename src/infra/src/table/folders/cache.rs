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

use std::{
    collections::HashMap,
    sync::{Arc, LazyLock},
};

use config::meta::folder::FolderType;
use tokio::sync::{RwLock, mpsc};

use super::FolderRef;
use crate::{
    coordinator::folders::{FOLDERS_WATCH_PREFIX, parse_key},
    db::{self, Event},
    errors,
};

/// Every folder of every org and type, so folder names resolve without a database read.
static CACHE: LazyLock<RwLock<FolderCache>> = LazyLock::new(Default::default);

/// Folders by org, type and public id, plus where each primary key sits.
#[derive(Debug, Default)]
struct FolderCache {
    orgs: HashMap<String, HashMap<FolderType, HashMap<String, CachedFolder>>>,
    keys: HashMap<String, FolderKey>,
}

impl FolderCache {
    fn new(folders: Vec<FolderRef>) -> Self {
        let mut cache = Self::default();
        for folder in folders {
            cache.upsert(folder);
        }
        cache
    }

    /// A folder deleted and created again under the same public id has a new primary key.
    fn upsert(&mut self, folder: FolderRef) {
        self.remove(&folder.org, folder.folder_type, &folder.folder_id);
        self.remove_pk(&folder.id);
        self.keys.insert(
            folder.id.clone(),
            FolderKey {
                org: folder.org.clone(),
                folder_type: folder.folder_type,
                folder_id: folder.folder_id.clone(),
            },
        );
        self.orgs
            .entry(folder.org)
            .or_default()
            .entry(folder.folder_type)
            .or_default()
            .insert(
                folder.folder_id,
                CachedFolder {
                    id: folder.id,
                    name: folder.name,
                },
            );
    }

    /// Drops a type and an org left with no folders, so a deleted org holds no memory.
    fn remove(&mut self, org: &str, folder_type: FolderType, folder_id: &str) {
        let Some(types) = self.orgs.get_mut(org) else {
            return;
        };
        let Some(folders) = types.get_mut(&folder_type) else {
            return;
        };
        let Some(removed) = folders.remove(folder_id) else {
            return;
        };
        self.keys.remove(&removed.id);
        if folders.is_empty() {
            types.remove(&folder_type);
        }
        if types.is_empty() {
            self.orgs.remove(org);
        }
    }

    fn remove_pk(&mut self, id: &str) {
        if let Some(key) = self.keys.remove(id) {
            self.remove(&key.org, key.folder_type, &key.folder_id);
        }
    }

    /// Applies what a put event's read of the primary found.
    fn apply_put(
        &mut self,
        org: &str,
        folder_type: FolderType,
        folder_id: &str,
        read: Result<Option<FolderRef>, errors::Error>,
    ) {
        match read {
            Ok(Some(folder)) => self.upsert(folder),
            Ok(None) => self.remove(org, folder_type, folder_id),
            // Kept: a real delete arrives as its own event, and the next put re-reads the row.
            Err(e) => log::warn!("[FOLDERS::watch] {org}/{folder_id} kept as cached: {e}"),
        }
    }

    fn get(&self, org: &str, folder_type: FolderType, folder_id: &str) -> Option<FolderRef> {
        let cached = self.orgs.get(org)?.get(&folder_type)?.get(folder_id)?;
        Some(cached.to_ref(org, folder_type, folder_id))
    }

    fn get_by_pk(&self, id: &str) -> Option<FolderRef> {
        let key = self.keys.get(id)?;
        self.get(&key.org, key.folder_type, &key.folder_id)
    }

    fn list(&self, org: &str, folder_type: FolderType) -> Vec<FolderRef> {
        let Some(folders) = self.orgs.get(org).and_then(|types| types.get(&folder_type)) else {
            return vec![];
        };
        folders
            .iter()
            .map(|(folder_id, cached)| cached.to_ref(org, folder_type, folder_id))
            .collect()
    }
}

#[derive(Debug)]
struct CachedFolder {
    id: String,
    name: String,
}

impl CachedFolder {
    fn to_ref(&self, org: &str, folder_type: FolderType, folder_id: &str) -> FolderRef {
        FolderRef {
            id: self.id.clone(),
            org: org.to_string(),
            folder_type,
            folder_id: folder_id.to_string(),
            name: self.name.clone(),
        }
    }
}

#[derive(Debug)]
struct FolderKey {
    org: String,
    folder_type: FolderType,
    folder_id: String,
}

/// Loads every folder, then keeps the cache in sync on this node.
/// Subscribes before the load, so a write during the load is applied after it, not lost.
pub async fn init() -> Result<(), anyhow::Error> {
    let events = db::get_coordinator()
        .await
        .watch(FOLDERS_WATCH_PREFIX)
        .await?;
    let folders = super::list_refs_primary().await?;
    log::info!("[FOLDERS] cached {} folders", folders.len());
    *CACHE.write().await = FolderCache::new(folders);
    tokio::task::spawn(watch(events));
    Ok(())
}

/// One folder from memory; a folder this node has not heard of yet is `None`.
pub async fn get(org: &str, folder_type: FolderType, folder_id: &str) -> Option<FolderRef> {
    CACHE.read().await.get(org, folder_type, folder_id)
}

/// The folder with primary key `id`, from memory.
pub async fn get_by_pk(id: &str) -> Option<FolderRef> {
    CACHE.read().await.get_by_pk(id)
}

/// One org's folders of one type, in no particular order, from memory.
pub async fn list(org: &str, folder_type: FolderType) -> Vec<FolderRef> {
    CACHE.read().await.list(org, folder_type)
}

/// Records a folder this node just wrote, before its own event comes back.
pub(crate) async fn upsert(folder: FolderRef) {
    CACHE.write().await.upsert(folder);
}

/// Forgets a folder this node just deleted, before its own event comes back.
pub(crate) async fn remove(org: &str, folder_type: FolderType, folder_id: &str) {
    CACHE.write().await.remove(org, folder_type, folder_id);
}

async fn watch(mut events: Arc<mpsc::Receiver<Event>>) {
    let Some(events) = Arc::get_mut(&mut events) else {
        log::error!("[FOLDERS::watch] event receiver is shared");
        return;
    };
    log::info!("[FOLDERS::watch] started");
    while let Some(event) = events.recv().await {
        apply_event(event).await;
    }
    log::error!("[FOLDERS::watch] event channel closed");
}

async fn apply_event(event: Event) {
    let (Event::Put(ev) | Event::Delete(ev)) = &event else {
        return;
    };
    let Some((org, folder_type, folder_id)) = parse_key(&ev.key) else {
        log::warn!("[FOLDERS::watch] malformed key: {}", ev.key);
        return;
    };
    if matches!(event, Event::Delete(_)) {
        CACHE.write().await.remove(org, folder_type, folder_id);
        return;
    }
    // A put can arrive after the delete that followed it, so the primary decides.
    let read = super::get_ref_primary(org, folder_type, folder_id).await;
    CACHE
        .write()
        .await
        .apply_put(org, folder_type, folder_id, read);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder(org: &str, folder_type: FolderType, folder_id: &str, id: &str) -> FolderRef {
        FolderRef {
            id: id.to_string(),
            org: org.to_string(),
            folder_type,
            folder_id: folder_id.to_string(),
            name: format!("Name {folder_id}"),
        }
    }

    fn renamed(mut folder: FolderRef, name: &str) -> FolderRef {
        folder.name = name.to_string();
        folder
    }

    fn sorted(mut folders: Vec<FolderRef>) -> Vec<FolderRef> {
        folders.sort_by(|a, b| a.id.cmp(&b.id));
        folders
    }

    #[test]
    fn lookups_answer_by_key_by_primary_key_and_by_org_and_type() {
        let ops = folder("a", FolderType::Alerts, "ops", "pk1");
        let web = folder("a", FolderType::Alerts, "web", "pk2");
        let cache = FolderCache::new(vec![
            ops.clone(),
            web.clone(),
            folder("a", FolderType::Dashboards, "ops", "pk3"),
            folder("b", FolderType::Alerts, "ops", "pk4"),
        ]);
        assert_eq!(cache.get("a", FolderType::Alerts, "ops"), Some(ops.clone()));
        assert_eq!(cache.get("a", FolderType::Reports, "ops"), None);
        assert_eq!(cache.get_by_pk("pk1"), Some(ops.clone()));
        assert_eq!(cache.get_by_pk("missing"), None);
        assert_eq!(sorted(cache.list("a", FolderType::Alerts)), [ops, web]);
        assert!(cache.list("missing", FolderType::Alerts).is_empty());
    }

    #[test]
    fn upsert_renames_and_a_recreated_folder_drops_its_old_primary_key() {
        let mut cache = FolderCache::new(vec![folder("a", FolderType::Alerts, "ops", "pk1")]);
        let new_name = renamed(folder("a", FolderType::Alerts, "ops", "pk1"), "Renamed");
        cache.upsert(new_name.clone());
        assert_eq!(cache.list("a", FolderType::Alerts), [new_name]);

        let recreated = folder("a", FolderType::Alerts, "ops", "pk2");
        cache.upsert(recreated.clone());
        assert_eq!(cache.get_by_pk("pk1"), None);
        assert_eq!(cache.get_by_pk("pk2"), Some(recreated.clone()));
        assert_eq!(cache.list("a", FolderType::Alerts), [recreated]);
    }

    #[test]
    fn remove_drops_the_folder_its_primary_key_and_emptied_maps() {
        let mut cache = FolderCache::new(vec![
            folder("a", FolderType::Alerts, "ops", "pk1"),
            folder("b", FolderType::Alerts, "ops", "pk2"),
            folder("b", FolderType::Dashboards, "ops", "pk3"),
        ]);
        cache.remove("a", FolderType::Alerts, "ops");
        cache.remove("b", FolderType::Alerts, "ops");
        cache.remove("b", FolderType::Alerts, "missing");
        assert_eq!(cache.get_by_pk("pk1"), None);
        assert_eq!(cache.get_by_pk("pk2"), None);
        assert!(!cache.orgs.contains_key("a"));
        assert!(!cache.orgs["b"].contains_key(&FolderType::Alerts));
        assert_eq!(
            cache.get_by_pk("pk3"),
            Some(folder("b", FolderType::Dashboards, "ops", "pk3"))
        );
    }

    #[test]
    fn a_put_event_applies_the_primary_row_its_absence_or_keeps_on_a_failed_read() {
        let mut cache = FolderCache::new(vec![
            folder("a", FolderType::Alerts, "ops", "pk1"),
            folder("a", FolderType::Alerts, "web", "pk2"),
        ]);
        let ops = renamed(folder("a", FolderType::Alerts, "ops", "pk1"), "Renamed");
        let new = folder("a", FolderType::Alerts, "new", "pk3");
        cache.apply_put("a", FolderType::Alerts, "ops", Ok(Some(ops.clone())));
        cache.apply_put("a", FolderType::Alerts, "new", Ok(Some(new.clone())));
        cache.apply_put("a", FolderType::Alerts, "web", Ok(None));
        let failed = Err(errors::Error::Message("primary down".to_string()));
        cache.apply_put("a", FolderType::Alerts, "ops", failed);
        assert_eq!(sorted(cache.list("a", FolderType::Alerts)), [ops, new]);
    }

    #[tokio::test]
    async fn a_folder_this_node_writes_is_answered_from_memory_until_it_deletes_it() {
        let written = folder("memory-org", FolderType::Synthetics, "memory", "memory-pk");
        upsert(written.clone()).await;
        assert_eq!(
            get("memory-org", FolderType::Synthetics, "memory").await,
            Some(written.clone())
        );
        assert_eq!(get_by_pk("memory-pk").await, Some(written.clone()));
        assert_eq!(list("memory-org", FolderType::Synthetics).await, [written]);
        // No test database holds this key, so only memory can answer the moved pk lookups.
        assert_eq!(
            super::super::get_name_and_display_name_by_pk("memory-pk")
                .await
                .unwrap(),
            Some(("memory".to_string(), "Name memory".to_string()))
        );
        remove("memory-org", FolderType::Synthetics, "memory").await;
        assert_eq!(get_by_pk("memory-pk").await, None);
    }
}
