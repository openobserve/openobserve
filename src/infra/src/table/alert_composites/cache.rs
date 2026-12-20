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

use dashmap::DashMap;
use hashbrown::HashMap;
use tokio::sync::mpsc;

use super::CompositeSummary;
use crate::{
    coordinator::alert_composites::{ALERT_COMPOSITES_WATCH_PREFIX, parse_key},
    db::{self, Event},
    errors,
};

/// Every composite of every org, so an org's composites list without a database read.
static ALERT_COMPOSITES: LazyLock<CompositeCache> = LazyLock::new(Default::default);

/// Composites by org, then by id. Sharded by org, so orgs do not share one lock.
#[derive(Debug, Default)]
struct CompositeCache {
    orgs: DashMap<String, HashMap<String, CompositeSummary>>,
}

impl CompositeCache {
    /// Replaces, not merges: an entry written before the subscription may never see its delete.
    fn load(&self, composites: Vec<CompositeSummary>) {
        self.orgs.clear();
        for composite in composites {
            self.upsert(composite);
        }
    }

    fn upsert(&self, composite: CompositeSummary) {
        self.orgs
            .entry(composite.org.clone())
            .or_default()
            .insert(composite.id.clone(), composite);
    }

    /// Drops an org left with no composites, so a deleted org holds no memory.
    fn remove(&self, org: &str, id: &str) {
        self.orgs.remove_if_mut(org, |_, composites| {
            composites.remove(id);
            composites.is_empty()
        });
    }

    /// Applies what a put event's read of the primary found.
    fn apply_put(
        &self,
        org: &str,
        id: &str,
        read: Result<Option<CompositeSummary>, errors::Error>,
    ) {
        match read {
            Ok(Some(composite)) => self.upsert(composite),
            Ok(None) => self.remove(org, id),
            // Kept: a real delete arrives as its own event, and the next put re-reads the row.
            Err(e) => log::warn!("[COMPOSITE_ALERT::watch] {org}/{id} kept as cached: {e}"),
        }
    }

    fn list(&self, org: &str) -> Vec<CompositeSummary> {
        self.orgs
            .get(org)
            .map(|composites| composites.values().cloned().collect())
            .unwrap_or_default()
    }
}

/// Loads every composite, then keeps the cache in sync on this node.
/// Subscribes before the load, so a write during the load is applied after it, not lost.
pub async fn init() -> Result<(), anyhow::Error> {
    let events = db::get_coordinator()
        .await
        .watch(ALERT_COMPOSITES_WATCH_PREFIX)
        .await?;
    let composites = super::list_summaries_primary().await?;
    log::info!("[COMPOSITE_ALERT] cached {} composites", composites.len());
    // A write racing the load is either what the select read or has its event queued in `events`.
    ALERT_COMPOSITES.load(composites);
    tokio::task::spawn(watch(events));
    Ok(())
}

/// Every composite of `org`, in no particular order, from memory.
pub fn list(org: &str) -> Vec<CompositeSummary> {
    ALERT_COMPOSITES.list(org)
}

/// Records a composite this node just committed, before its own event comes back.
pub(super) fn upsert(composite: CompositeSummary) {
    ALERT_COMPOSITES.upsert(composite);
}

/// Forgets a composite this node just deleted, before its own event comes back.
pub(super) fn remove(org: &str, id: &str) {
    ALERT_COMPOSITES.remove(org, id);
}

async fn watch(mut events: Arc<mpsc::Receiver<Event>>) {
    let Some(events) = Arc::get_mut(&mut events) else {
        log::error!("[COMPOSITE_ALERT::watch] event receiver is shared");
        return;
    };
    log::info!("[COMPOSITE_ALERT::watch] started");
    while let Some(event) = events.recv().await {
        apply_event(event).await;
    }
    log::error!("[COMPOSITE_ALERT::watch] event channel closed");
}

async fn apply_event(event: Event) {
    let (Event::Put(ev) | Event::Delete(ev)) = &event else {
        return;
    };
    let Some((org, id)) = parse_key(&ev.key) else {
        log::warn!("[COMPOSITE_ALERT::watch] malformed key: {}", ev.key);
        return;
    };
    if matches!(event, Event::Delete(_)) {
        ALERT_COMPOSITES.remove(org, id);
        return;
    }
    // A put can arrive after the delete that followed it, so the primary decides.
    let read = super::get_summary_primary(org, id).await;
    ALERT_COMPOSITES.apply_put(org, id, read);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn composite(org: &str, id: &str) -> CompositeSummary {
        CompositeSummary {
            id: id.to_string(),
            org: org.to_string(),
            folder_id: "default".to_string(),
            name: format!("Name {id}"),
            enabled: true,
            is_siem: false,
        }
    }

    fn cache_of(composites: Vec<CompositeSummary>) -> CompositeCache {
        let cache = CompositeCache::default();
        cache.load(composites);
        cache
    }

    fn sorted(mut composites: Vec<CompositeSummary>) -> Vec<CompositeSummary> {
        composites.sort_by(|a, b| a.id.cmp(&b.id));
        composites
    }

    #[test]
    fn list_answers_one_org_only() {
        let cache = cache_of(vec![
            composite("a", "c1"),
            composite("a", "c2"),
            composite("b", "c3"),
        ]);
        assert_eq!(
            sorted(cache.list("a")),
            [composite("a", "c1"), composite("a", "c2")]
        );
        assert_eq!(cache.list("b"), [composite("b", "c3")]);
        assert!(cache.list("missing").is_empty());
    }

    #[test]
    fn a_load_drops_entries_its_rows_no_longer_hold() {
        let cache = cache_of(vec![composite("a", "deleted"), composite("b", "deleted")]);
        cache.load(vec![composite("a", "c1")]);
        assert_eq!(cache.list("a"), [composite("a", "c1")]);
        assert!(cache.list("b").is_empty());
    }

    #[test]
    fn upsert_replaces_the_cached_fields() {
        let cache = cache_of(vec![composite("a", "c1")]);
        let changed = CompositeSummary {
            folder_id: "moved".to_string(),
            name: "Renamed".to_string(),
            enabled: false,
            is_siem: true,
            ..composite("a", "c1")
        };
        cache.upsert(changed.clone());
        assert_eq!(cache.list("a"), [changed]);
    }

    #[test]
    fn remove_drops_the_composite_and_an_emptied_org() {
        let cache = cache_of(vec![
            composite("a", "c1"),
            composite("b", "c2"),
            composite("b", "c3"),
        ]);
        cache.remove("a", "c1");
        cache.remove("b", "c2");
        cache.remove("b", "missing");
        cache.remove("missing", "c3");
        assert!(!cache.orgs.contains_key("a"));
        assert_eq!(cache.list("b"), [composite("b", "c3")]);
    }

    #[test]
    fn a_put_event_applies_the_primary_row_its_absence_or_keeps_on_a_failed_read() {
        let cache = cache_of(vec![composite("a", "c1"), composite("a", "c2")]);
        let disabled = CompositeSummary {
            enabled: false,
            ..composite("a", "c1")
        };
        cache.apply_put("a", "c1", Ok(Some(disabled.clone())));
        cache.apply_put("a", "c3", Ok(Some(composite("a", "c3"))));
        cache.apply_put("a", "c2", Ok(None));
        let failed = Err(errors::Error::Message("primary down".to_string()));
        cache.apply_put("a", "c1", failed);
        assert_eq!(sorted(cache.list("a")), [disabled, composite("a", "c3")]);
    }
}
