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

use std::sync::{Arc, LazyLock};

use config::meta::folder::FolderType;
use dashmap::DashMap;
use hashbrown::HashMap;
use tokio::sync::mpsc;

use super::FolderRef;
use crate::{
    coordinator::folders::{FOLDERS_WATCH_PREFIX, parse_key},
    db::{self, Event},
    errors,
};

/// Every folder of every org and type, so folder names resolve without a database read.
static FOLDERS: LazyLock<FolderCache> = LazyLock::new(Default::default);

/// Folders sharded by org, plus the org, type and public id each primary key sits at.
/// `keys` changes only under its folder's `orgs` entry, so writers lock `orgs` before `keys`.
#[derive(Debug, Default)]
struct FolderCache {
    orgs: DashMap<String, HashMap<FolderType, HashMap<String, CachedFolder>>>,
    keys: DashMap<String, FolderKey>,
}

impl FolderCache {
    /// Replaces everything: a write made before `init` subscribed has no event to correct it.
    fn load(&self, folders: Vec<FolderRef>) {
        // `orgs` first: a writer racing the clear can only leave a slot without its key,
        // and that writer's own event, queued after the subscription, upserts both again.
        self.orgs.clear();
        self.keys.clear();
        for folder in folders {
            self.upsert(folder);
        }
    }

    /// A folder deleted and created again under the same public id has a new primary key.
    fn upsert(&self, folder: FolderRef) {
        let key = FolderKey {
            org: folder.org.clone(),
            folder_type: folder.folder_type,
            folder_id: folder.folder_id.clone(),
        };
        let moved_from = {
            let mut types = self.orgs.entry(folder.org).or_default();
            let folders = types.entry(folder.folder_type).or_default();
            let cached = CachedFolder {
                id: folder.id.clone(),
                name: folder.name,
            };
            if let Some(old) = folders.insert(folder.folder_id, cached)
                && old.id != folder.id
            {
                self.keys.remove_if(&old.id, |_, at| *at == key);
            }
            let moved = self.keys.insert(folder.id.clone(), key.clone());
            match moved {
                Some(old) if old.org == key.org && old != key => {
                    remove_slot(&mut types, &old, &folder.id);
                    None
                }
                old => old.filter(|old| old.org != key.org),
            }
        };
        // Only a corrupt input moves a primary key across orgs; its old org is locked after.
        if let Some(old) = moved_from {
            self.orgs.remove_if_mut(&old.org, |_, types| {
                remove_slot(types, &old, &folder.id);
                types.is_empty()
            });
        }
    }

    /// Drops a type and an org left with no folders, so a deleted org holds no memory.
    fn remove(&self, org: &str, folder_type: FolderType, folder_id: &str) {
        self.orgs.remove_if_mut(org, |_, types| {
            let Some(folders) = types.get_mut(&folder_type) else {
                return false;
            };
            if let Some(removed) = folders.remove(folder_id) {
                self.keys.remove_if(&removed.id, |_, at| {
                    at.folder_type == folder_type && at.org == org && at.folder_id == folder_id
                });
            }
            if folders.is_empty() {
                types.remove(&folder_type);
            }
            types.is_empty()
        });
    }

    /// Applies what a put event's read of the primary found.
    fn apply_put(
        &self,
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
        let types = self.orgs.get(org)?;
        let cached = types.get(&folder_type)?.get(folder_id)?;
        Some(cached.to_ref(org, folder_type, folder_id))
    }

    /// The `keys` guard is dropped before `orgs` is read; the id check skips a slot reused since.
    fn get_by_pk(&self, id: &str) -> Option<FolderRef> {
        let key = self.keys.get(id)?.clone();
        self.get(&key.org, key.folder_type, &key.folder_id)
            .filter(|folder| folder.id == id)
    }

    fn list(&self, org: &str, folder_type: FolderType) -> Vec<FolderRef> {
        let Some(types) = self.orgs.get(org) else {
            return vec![];
        };
        let Some(folders) = types.get(&folder_type) else {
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

#[derive(Clone, Debug, PartialEq, Eq)]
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
    FOLDERS.load(folders);
    tokio::task::spawn(watch(events));
    Ok(())
}

/// One folder from memory; a folder this node has not heard of yet is `None`.
pub fn get(org: &str, folder_type: FolderType, folder_id: &str) -> Option<FolderRef> {
    FOLDERS.get(org, folder_type, folder_id)
}

/// The folder with primary key `id`, from memory.
pub fn get_by_pk(id: &str) -> Option<FolderRef> {
    FOLDERS.get_by_pk(id)
}

/// One org's folders of one type, in no particular order, from memory.
pub fn list(org: &str, folder_type: FolderType) -> Vec<FolderRef> {
    FOLDERS.list(org, folder_type)
}

/// Records a folder this node just wrote, before its own event comes back.
pub(crate) fn upsert(folder: FolderRef) {
    FOLDERS.upsert(folder);
}

/// Forgets a folder this node just deleted, before its own event comes back.
pub(crate) fn remove(org: &str, folder_type: FolderType, folder_id: &str) {
    FOLDERS.remove(org, folder_type, folder_id);
}

/// Removes the slot at `key` if it still holds primary key `id`; `keys` is left to the caller.
fn remove_slot(
    types: &mut HashMap<FolderType, HashMap<String, CachedFolder>>,
    key: &FolderKey,
    id: &str,
) {
    let Some(folders) = types.get_mut(&key.folder_type) else {
        return;
    };
    if folders.get(&key.folder_id).is_some_and(|f| f.id == id) {
        folders.remove(&key.folder_id);
    }
    if folders.is_empty() {
        types.remove(&key.folder_type);
    }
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
        FOLDERS.remove(org, folder_type, folder_id);
        return;
    }
    // A put can arrive after the delete that followed it, so the primary decides.
    let read = super::get_ref_primary(org, folder_type, folder_id).await;
    FOLDERS.apply_put(org, folder_type, folder_id, read);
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

    fn cache_of(folders: Vec<FolderRef>) -> FolderCache {
        let cache = FolderCache::default();
        cache.load(folders);
        cache
    }

    /// Every slot has its primary key in `keys`, every key points at its slot, no map is empty.
    fn assert_indexes_agree(cache: &FolderCache) {
        let mut slots = 0;
        for org in cache.orgs.iter() {
            assert!(!org.is_empty(), "empty org {}", org.key());
            for (folder_type, folders) in org.iter() {
                assert!(!folders.is_empty(), "empty type in {}", org.key());
                for (folder_id, cached) in folders {
                    let key = cache.keys.get(&cached.id).expect("slot without key");
                    assert_eq!(
                        *key,
                        FolderKey {
                            org: org.key().clone(),
                            folder_type: *folder_type,
                            folder_id: folder_id.clone(),
                        }
                    );
                    slots += 1;
                }
            }
        }
        assert_eq!(cache.keys.len(), slots, "key without slot");
    }

    #[test]
    fn lookups_answer_by_key_by_primary_key_and_by_org_and_type() {
        let ops = folder("a", FolderType::Alerts, "ops", "pk1");
        let web = folder("a", FolderType::Alerts, "web", "pk2");
        let cache = cache_of(vec![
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
        assert_indexes_agree(&cache);
    }

    #[test]
    fn the_startup_load_drops_entries_written_before_it_that_the_primary_no_longer_has() {
        let cache = cache_of(vec![
            folder("a", FolderType::Alerts, "gone", "pk1"),
            folder("b", FolderType::Alerts, "kept", "pk2"),
        ]);
        let kept = renamed(folder("b", FolderType::Alerts, "kept", "pk2"), "Loaded");
        cache.load(vec![kept.clone()]);
        assert_eq!(cache.get_by_pk("pk1"), None);
        assert!(!cache.orgs.contains_key("a"));
        assert_eq!(cache.list("b", FolderType::Alerts), [kept]);
        assert_indexes_agree(&cache);
    }

    #[test]
    fn upsert_renames_and_a_recreated_folder_drops_its_old_primary_key() {
        let cache = cache_of(vec![folder("a", FolderType::Alerts, "ops", "pk1")]);
        let new_name = renamed(folder("a", FolderType::Alerts, "ops", "pk1"), "Renamed");
        cache.upsert(new_name.clone());
        assert_eq!(cache.list("a", FolderType::Alerts), [new_name]);

        let recreated = folder("a", FolderType::Alerts, "ops", "pk2");
        cache.upsert(recreated.clone());
        assert_eq!(cache.get_by_pk("pk1"), None);
        assert_eq!(cache.get_by_pk("pk2"), Some(recreated.clone()));
        assert_eq!(cache.list("a", FolderType::Alerts), [recreated]);
        assert_indexes_agree(&cache);
    }

    #[test]
    fn a_primary_key_seen_at_another_slot_leaves_its_old_slot() {
        let cache = cache_of(vec![folder("a", FolderType::Alerts, "ops", "pk1")]);
        let same_org = folder("a", FolderType::Reports, "web", "pk1");
        cache.upsert(same_org.clone());
        assert_eq!(cache.get("a", FolderType::Alerts, "ops"), None);
        assert_eq!(cache.get_by_pk("pk1"), Some(same_org));
        assert_indexes_agree(&cache);

        let other_org = folder("b", FolderType::Alerts, "ops", "pk1");
        cache.upsert(other_org.clone());
        assert!(!cache.orgs.contains_key("a"));
        assert_eq!(cache.get_by_pk("pk1"), Some(other_org));
        assert_indexes_agree(&cache);
    }

    #[test]
    fn remove_drops_the_folder_its_primary_key_and_emptied_maps() {
        let cache = cache_of(vec![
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
        assert!(
            !cache
                .orgs
                .get("b")
                .unwrap()
                .contains_key(&FolderType::Alerts)
        );
        assert_eq!(
            cache.get_by_pk("pk3"),
            Some(folder("b", FolderType::Dashboards, "ops", "pk3"))
        );
        assert_indexes_agree(&cache);
    }

    #[test]
    fn a_put_event_applies_the_primary_row_its_absence_or_keeps_on_a_failed_read() {
        let cache = cache_of(vec![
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
        assert_indexes_agree(&cache);
    }

    #[test]
    fn a_racing_writer_and_watcher_on_one_folder_leave_the_indexes_agreeing() {
        let cache = FolderCache::default();
        let ops = |pk: &str| folder("a", FolderType::Alerts, "ops", pk);
        for round in 0..2000 {
            let pk = format!("pk{}", round % 3);
            cache.upsert(ops(&pk));
            let barrier = std::sync::Barrier::new(2);
            std::thread::scope(|s| {
                s.spawn(|| {
                    barrier.wait();
                    cache.upsert(renamed(ops(&pk), "Renamed"));
                });
                s.spawn(|| {
                    barrier.wait();
                    match round % 3 {
                        0 => cache.remove("a", FolderType::Alerts, "ops"),
                        1 => cache.upsert(ops(&format!("other{round}"))),
                        _ => cache.upsert(folder("a", FolderType::Reports, "web", &pk)),
                    }
                });
            });
            assert_indexes_agree(&cache);
        }
    }

    #[tokio::test]
    async fn a_folder_this_node_writes_is_answered_from_memory_until_it_deletes_it() {
        let written = folder("memory-org", FolderType::Synthetics, "memory", "memory-pk");
        upsert(written.clone());
        assert_eq!(
            get("memory-org", FolderType::Synthetics, "memory"),
            Some(written.clone())
        );
        assert_eq!(get_by_pk("memory-pk"), Some(written.clone()));
        assert_eq!(list("memory-org", FolderType::Synthetics), [written]);
        // No test database holds this key, so only memory can answer the moved pk lookups.
        assert_eq!(
            super::super::get_name_and_display_name_by_pk("memory-pk")
                .await
                .unwrap(),
            Some(("memory".to_string(), "Name memory".to_string()))
        );
        remove("memory-org", FolderType::Synthetics, "memory");
        assert_eq!(get_by_pk("memory-pk"), None);
    }
}
