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

use super::ConfigSummary;
use crate::{
    coordinator::anomaly_detection::{ANOMALY_CONFIG_WATCH_PREFIX, parse_key},
    db::{self, Event},
    errors,
};

/// Every config of every org, so an org's configs list without a database read.
static ANOMALY_CONFIGS: LazyLock<ConfigCache> = LazyLock::new(Default::default);

/// Configs by org, then by anomaly id. Sharded by org, so orgs do not share one lock.
#[derive(Debug, Default)]
struct ConfigCache {
    orgs: DashMap<String, HashMap<String, ConfigSummary>>,
}

impl ConfigCache {
    /// Replaces everything: super cluster consumers on compactors can write before the load.
    fn load(&self, configs: Vec<ConfigSummary>) {
        self.orgs.clear();
        for config in configs {
            self.upsert(config);
        }
    }

    fn upsert(&self, config: ConfigSummary) {
        self.orgs
            .entry(config.org_id.clone())
            .or_default()
            .insert(config.anomaly_id.clone(), config);
    }

    /// Drops an org left with no configs, so a deleted org holds no memory.
    fn remove(&self, org_id: &str, anomaly_id: &str) {
        self.orgs.remove_if_mut(org_id, |_, configs| {
            configs.remove(anomaly_id);
            configs.is_empty()
        });
    }

    /// Applies what a put event's read of the primary found.
    fn apply_put(
        &self,
        org_id: &str,
        anomaly_id: &str,
        read: Result<Option<ConfigSummary>, errors::Error>,
    ) {
        match read {
            Ok(Some(config)) => self.upsert(config),
            Ok(None) => self.remove(org_id, anomaly_id),
            // Kept: a real delete arrives as its own event, and the next put re-reads the row.
            Err(e) => {
                log::warn!("[ANOMALY_CONFIG::watch] {org_id}/{anomaly_id} kept as cached: {e}")
            }
        }
    }

    fn list(&self, org_id: &str) -> Vec<ConfigSummary> {
        self.orgs
            .get(org_id)
            .map(|configs| configs.values().cloned().collect())
            .unwrap_or_default()
    }
}

/// Loads every config, then keeps the cache in sync on this node.
/// Subscribes before the load, so a write during the load is applied after it, not lost.
pub async fn init() -> Result<(), anyhow::Error> {
    let events = db::get_coordinator()
        .await
        .watch(ANOMALY_CONFIG_WATCH_PREFIX)
        .await?;
    let configs = super::list_summaries_primary().await?;
    log::info!("[ANOMALY_CONFIG] cached {} configs", configs.len());
    ANOMALY_CONFIGS.load(configs);
    tokio::task::spawn(watch(events));
    Ok(())
}

/// Every anomaly detection config of `org_id`, in no particular order, from memory.
pub fn list(org_id: &str) -> Vec<ConfigSummary> {
    ANOMALY_CONFIGS.list(org_id)
}

/// Records a config this node just committed, before its own event comes back.
pub(super) fn upsert(config: ConfigSummary) {
    ANOMALY_CONFIGS.upsert(config);
}

/// Forgets a config this node just deleted, before its own event comes back.
pub(super) fn remove(org_id: &str, anomaly_id: &str) {
    ANOMALY_CONFIGS.remove(org_id, anomaly_id);
}

async fn watch(mut events: Arc<mpsc::Receiver<Event>>) {
    let Some(events) = Arc::get_mut(&mut events) else {
        log::error!("[ANOMALY_CONFIG::watch] event receiver is shared");
        return;
    };
    log::info!("[ANOMALY_CONFIG::watch] started");
    while let Some(event) = events.recv().await {
        apply_event(event).await;
    }
    log::error!("[ANOMALY_CONFIG::watch] event channel closed");
}

async fn apply_event(event: Event) {
    let (Event::Put(ev) | Event::Delete(ev)) = &event else {
        return;
    };
    let Some((org_id, anomaly_id)) = parse_key(&ev.key) else {
        log::warn!("[ANOMALY_CONFIG::watch] malformed key: {}", ev.key);
        return;
    };
    if matches!(event, Event::Delete(_)) {
        ANOMALY_CONFIGS.remove(org_id, anomaly_id);
        return;
    }
    // A put can arrive after the delete that followed it, so the primary decides.
    let read = super::get_summary_primary(org_id, anomaly_id).await;
    ANOMALY_CONFIGS.apply_put(org_id, anomaly_id, read);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config(org_id: &str, anomaly_id: &str) -> ConfigSummary {
        ConfigSummary {
            anomaly_id: anomaly_id.to_string(),
            org_id: org_id.to_string(),
            name: format!("Name {anomaly_id}"),
            folder_id: "folder-pk".to_string(),
            enabled: true,
        }
    }

    fn cache_of(configs: Vec<ConfigSummary>) -> ConfigCache {
        let cache = ConfigCache::default();
        cache.load(configs);
        cache
    }

    fn sorted(mut configs: Vec<ConfigSummary>) -> Vec<ConfigSummary> {
        configs.sort_by(|a, b| a.anomaly_id.cmp(&b.anomaly_id));
        configs
    }

    #[test]
    fn list_answers_one_org_only() {
        let cache = cache_of(vec![
            config("a", "c1"),
            config("a", "c2"),
            config("b", "c3"),
        ]);
        assert_eq!(
            sorted(cache.list("a")),
            [config("a", "c1"), config("a", "c2")]
        );
        assert_eq!(cache.list("b"), [config("b", "c3")]);
        assert!(cache.list("missing").is_empty());
    }

    #[test]
    fn load_replaces_what_was_written_before_it() {
        let cache = cache_of(vec![config("a", "gone"), config("b", "gone")]);
        cache.load(vec![config("a", "c1")]);
        assert_eq!(cache.list("a"), [config("a", "c1")]);
        assert!(!cache.orgs.contains_key("b"));
    }

    #[test]
    fn upsert_replaces_the_cached_fields() {
        let cache = cache_of(vec![config("a", "c1")]);
        let changed = ConfigSummary {
            name: "Renamed".to_string(),
            folder_id: "moved-pk".to_string(),
            enabled: false,
            ..config("a", "c1")
        };
        cache.upsert(changed.clone());
        assert_eq!(cache.list("a"), [changed]);
    }

    #[test]
    fn remove_drops_the_config_and_an_emptied_org() {
        let cache = cache_of(vec![
            config("a", "c1"),
            config("b", "c2"),
            config("b", "c3"),
        ]);
        cache.remove("a", "c1");
        cache.remove("b", "c2");
        cache.remove("b", "missing");
        cache.remove("missing", "c3");
        assert!(!cache.orgs.contains_key("a"));
        assert_eq!(cache.list("b"), [config("b", "c3")]);
    }

    #[test]
    fn a_put_event_applies_the_primary_row_its_absence_or_keeps_on_a_failed_read() {
        let cache = cache_of(vec![config("a", "c1"), config("a", "c2")]);
        let disabled = ConfigSummary {
            enabled: false,
            ..config("a", "c1")
        };
        cache.apply_put("a", "c1", Ok(Some(disabled.clone())));
        cache.apply_put("a", "c3", Ok(Some(config("a", "c3"))));
        cache.apply_put("a", "c2", Ok(None));
        let failed = Err(errors::Error::Message("primary down".to_string()));
        cache.apply_put("a", "c1", failed);
        assert_eq!(sorted(cache.list("a")), [disabled, config("a", "c3")]);
    }
}
