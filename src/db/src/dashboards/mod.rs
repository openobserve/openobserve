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

pub mod reports;

use std::{
    collections::HashMap,
    sync::{Arc, LazyLock},
};

use infra::{
    coordinator::dashboards::DASHBOARDS_WATCH_PREFIX,
    db::{self, Event},
    table::{self, dashboards::DashboardRef},
};
use tokio::sync::{RwLock, mpsc};

/// Every dashboard's title and folder, so one org's list needs no database read.
static CACHE: LazyLock<RwLock<DashboardCache>> = LazyLock::new(Default::default);

/// Dashboards by org, then by dashboard id.
#[derive(Debug, Default)]
struct DashboardCache {
    orgs: HashMap<String, HashMap<String, CachedDashboard>>,
}

impl DashboardCache {
    fn new(dashboards: Vec<DashboardRef>) -> Self {
        let mut cache = Self::default();
        for dashboard in dashboards {
            cache.upsert(dashboard);
        }
        cache
    }

    fn upsert(&mut self, dashboard: DashboardRef) {
        self.orgs.entry(dashboard.org_id).or_default().insert(
            dashboard.dashboard_id,
            CachedDashboard {
                title: dashboard.title,
                folder_id: dashboard.folder_id,
            },
        );
    }

    /// Drops an org left with no dashboards, so a deleted org holds no memory.
    fn remove(&mut self, org_id: &str, dashboard_id: &str) {
        let Some(org) = self.orgs.get_mut(org_id) else {
            return;
        };
        org.remove(dashboard_id);
        if org.is_empty() {
            self.orgs.remove(org_id);
        }
    }

    fn apply_primary_read(
        &mut self,
        org_id: &str,
        dashboard_id: &str,
        read: Result<Option<DashboardRef>, infra::errors::Error>,
    ) {
        match read {
            Ok(Some(dashboard)) => self.upsert(dashboard),
            Ok(None) => self.remove(org_id, dashboard_id),
            // Kept: a dashboard never changes org, and a real delete arrives as its own event.
            Err(e) => log::warn!("[Dashboard::watch] {org_id}/{dashboard_id} kept as cached: {e}"),
        }
    }

    fn contains(&self, org_id: &str, dashboard_id: &str) -> bool {
        self.orgs
            .get(org_id)
            .is_some_and(|org| org.contains_key(dashboard_id))
    }

    fn list(&self, org_id: &str) -> Vec<DashboardRef> {
        let Some(org) = self.orgs.get(org_id) else {
            return vec![];
        };
        org.iter()
            .map(|(dashboard_id, cached)| DashboardRef {
                org_id: org_id.to_string(),
                dashboard_id: dashboard_id.clone(),
                title: cached.title.clone(),
                folder_id: cached.folder_id.clone(),
            })
            .collect()
    }
}

#[derive(Debug)]
struct CachedDashboard {
    title: String,
    folder_id: String,
}

/// Loads every dashboard, then keeps the cache in sync on this node.
/// Subscribes before the load, so a write during the load is applied after it, not lost.
pub async fn cache() -> Result<(), anyhow::Error> {
    let events = db::get_coordinator()
        .await
        .watch(DASHBOARDS_WATCH_PREFIX)
        .await?;
    let dashboards = table::dashboards::list_refs_primary().await?;
    log::info!("[Dashboard] cached {} dashboards", dashboards.len());
    *CACHE.write().await = DashboardCache::new(dashboards);
    tokio::task::spawn(watch(events));
    Ok(())
}

/// One org's dashboards, in no particular order, from memory.
pub async fn list_by_org(org_id: &str) -> Vec<DashboardRef> {
    CACHE.read().await.list(org_id)
}

/// Records a dashboard this node just saved, before its own event comes back.
pub async fn cache_upsert(dashboard: DashboardRef) {
    CACHE.write().await.upsert(dashboard);
}

/// Forgets a dashboard this node just deleted, before its own event comes back.
pub async fn cache_remove(org_id: &str, dashboard_id: &str) {
    CACHE.write().await.remove(org_id, dashboard_id);
}

/// Returns true iff `dashboard_id` exists in `org_id`. A miss asks the database but never fills
/// the cache, so a stale read cannot bring back a deleted dashboard. `false` means 404.
pub async fn dashboard_in_org(org_id: &str, dashboard_id: &str) -> bool {
    if CACHE.read().await.contains(org_id, dashboard_id) {
        return true;
    }
    match table::dashboards::get_by_id(org_id, dashboard_id).await {
        Ok(found) => found.is_some(),
        Err(e) => {
            log::error!("[Dashboard] error checking dashboard {dashboard_id} in org {org_id}: {e}");
            false
        }
    }
}

/// Returns true iff every ID in `dashboard_ids` belongs to `org_id`; only misses reach the DB.
pub async fn all_dashboards_in_org(org_id: &str, dashboard_ids: &[String]) -> bool {
    let missing: Vec<&String> = {
        let cache = CACHE.read().await;
        dashboard_ids
            .iter()
            .filter(|id| !cache.contains(org_id, id))
            .collect()
    };
    for id in missing {
        if !dashboard_in_org(org_id, id).await {
            return false;
        }
    }
    true
}

async fn watch(mut events: Arc<mpsc::Receiver<Event>>) {
    let Some(events) = Arc::get_mut(&mut events) else {
        log::error!("[Dashboard::watch] event receiver is shared");
        return;
    };
    log::info!("[Dashboard::watch] started");
    while let Some(event) = events.recv().await {
        apply_event(event).await;
    }
    log::error!("[Dashboard::watch] event channel closed");
}

async fn apply_event(event: Event) {
    let (Event::Put(ev) | Event::Delete(ev)) = &event else {
        return;
    };
    let Some((org_id, dashboard_id)) = parse_key(&ev.key) else {
        log::warn!("[Dashboard::watch] malformed key: {}", ev.key);
        return;
    };
    if matches!(event, Event::Delete(_)) {
        CACHE.write().await.remove(org_id, dashboard_id);
        return;
    }
    // A put can arrive after the delete that followed it, so the primary decides.
    let read = table::dashboards::get_ref_primary(org_id, dashboard_id).await;
    CACHE
        .write()
        .await
        .apply_primary_read(org_id, dashboard_id, read);
}

/// Parses `/dashboards/{org}/{dashboard_id}` into `(org, dashboard_id)`.
fn parse_key(key: &str) -> Option<(&str, &str)> {
    let rest = key.strip_prefix(DASHBOARDS_WATCH_PREFIX)?;
    rest.split_once('/')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_key_valid() {
        assert_eq!(
            parse_key("/dashboards/my-org/dash-123"),
            Some(("my-org", "dash-123"))
        );
    }

    #[test]
    fn test_parse_key_wrong_prefix() {
        assert_eq!(parse_key("/pipelines/foo/bar"), None);
    }

    #[test]
    fn test_parse_key_missing_separator() {
        assert_eq!(parse_key("/dashboards/just-org"), None);
    }

    fn dashboard(org: &str, id: &str, title: &str, folder: &str) -> DashboardRef {
        DashboardRef {
            org_id: org.to_string(),
            dashboard_id: id.to_string(),
            title: title.to_string(),
            folder_id: folder.to_string(),
        }
    }

    fn sorted(mut list: Vec<DashboardRef>) -> Vec<DashboardRef> {
        list.sort_by(|a, b| a.dashboard_id.cmp(&b.dashboard_id));
        list
    }

    #[tokio::test]
    async fn cross_org_checks_are_answered_from_memory() {
        cache_upsert(dashboard("memory-org", "memory-dash", "T", "f")).await;
        // No test database holds these ids, so a `true` can only come from memory.
        assert!(dashboard_in_org("memory-org", "memory-dash").await);
        assert!(all_dashboards_in_org("memory-org", &["memory-dash".to_string()]).await);
        assert!(!dashboard_in_org("memory-other-org", "memory-dash").await);
    }

    #[test]
    fn a_primary_read_updates_removes_or_keeps_the_entry() {
        let cached = || DashboardCache::new(vec![dashboard("a", "1", "Old", "f1")]);
        let failed = || Err(infra::errors::Error::Message("primary down".to_string()));
        let cases = [
            (
                Ok(Some(dashboard("a", "1", "New", "f2"))),
                vec![dashboard("a", "1", "New", "f2")],
            ),
            (Ok(None), vec![]),
            (failed(), vec![dashboard("a", "1", "Old", "f1")]),
        ];
        for (read, expected) in cases {
            let mut cache = cached();
            cache.apply_primary_read("a", "1", read);
            assert_eq!(cache.list("a"), expected);
        }
    }

    #[test]
    fn list_returns_only_the_orgs_dashboards() {
        let cache = DashboardCache::new(vec![
            dashboard("a", "1", "One", "f1"),
            dashboard("a", "2", "Two", "f2"),
            dashboard("b", "3", "Three", "f1"),
        ]);
        assert_eq!(
            sorted(cache.list("a")),
            [
                dashboard("a", "1", "One", "f1"),
                dashboard("a", "2", "Two", "f2")
            ]
        );
        assert!(cache.list("missing").is_empty());
    }

    #[test]
    fn upsert_replaces_title_and_folder() {
        let mut cache = DashboardCache::new(vec![dashboard("a", "1", "Old", "f1")]);
        cache.upsert(dashboard("a", "1", "New", "f2"));
        assert_eq!(cache.list("a"), [dashboard("a", "1", "New", "f2")]);
    }

    #[test]
    fn remove_drops_the_dashboard_and_an_emptied_org() {
        let mut cache = DashboardCache::new(vec![
            dashboard("a", "1", "One", "f1"),
            dashboard("b", "2", "Two", "f1"),
        ]);
        cache.remove("a", "1");
        cache.remove("b", "missing");
        assert!(!cache.contains("a", "1"));
        assert!(!cache.orgs.contains_key("a"));
        assert_eq!(cache.list("b"), [dashboard("b", "2", "Two", "f1")]);
    }
}
