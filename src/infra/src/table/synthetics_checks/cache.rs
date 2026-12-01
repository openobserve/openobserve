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

use std::sync::LazyLock;

use dashmap::DashMap;
use hashbrown::HashMap;

use super::CheckSummary;
use crate::errors;

/// Every check of every org, so an org's checks list without a database read.
static SYNTHETIC_CHECKS: LazyLock<CheckCache> = LazyLock::new(Default::default);

/// Checks by org, then by check id. Sharded by org, so orgs do not share one lock.
#[derive(Debug, Default)]
struct CheckCache {
    orgs: DashMap<String, HashMap<String, CheckSummary>>,
}

impl CheckCache {
    /// Replaces what a pre-subscription write left. A write landing after the clear committed
    /// after the subscription opened, so its own event re-reads or removes the entry.
    fn load(&self, checks: Vec<CheckSummary>) {
        self.orgs.clear();
        for check in checks {
            self.upsert(check);
        }
    }

    fn upsert(&self, check: CheckSummary) {
        self.orgs
            .entry(check.org_id.clone())
            .or_default()
            .insert(check.id.clone(), check);
    }

    /// Drops an org left with no checks, so a deleted org holds no memory.
    fn remove(&self, org_id: &str, id: &str) {
        self.orgs.remove_if_mut(org_id, |_, checks| {
            checks.remove(id);
            checks.is_empty()
        });
    }

    /// Patches only cached checks: one this node has not seen yet arrives with its own put event.
    fn set_folder(&self, org_id: &str, ids: &[String], folder_id: &str) {
        let Some(mut checks) = self.orgs.get_mut(org_id) else {
            return;
        };
        for id in ids {
            if let Some(check) = checks.get_mut(id) {
                check.folder_id = folder_id.to_string();
            }
        }
    }

    fn set_enabled(&self, org_id: &str, id: &str, enabled: bool) {
        if let Some(mut checks) = self.orgs.get_mut(org_id)
            && let Some(check) = checks.get_mut(id)
        {
            check.enabled = enabled;
        }
    }

    /// Applies what a put event's read of the primary found.
    fn apply_put(&self, org_id: &str, id: &str, read: Result<Option<CheckSummary>, errors::Error>) {
        match read {
            Ok(Some(check)) => self.upsert(check),
            Ok(None) => self.remove(org_id, id),
            // Kept: a real delete arrives as its own event, and the next put re-reads the row.
            Err(e) => log::warn!("[SYNTHETICS_CHECK::watch] {org_id}/{id} kept as cached: {e}"),
        }
    }

    fn list(&self, org_id: &str) -> Vec<CheckSummary> {
        self.orgs
            .get(org_id)
            .map(|checks| checks.values().cloned().collect())
            .unwrap_or_default()
    }
}

/// Loads every check from the primary; the caller subscribes first, so no write is lost.
pub async fn load() -> Result<(), errors::Error> {
    let checks = super::list_summaries_primary().await?;
    log::info!("[SYNTHETICS_CHECK] cached {} checks", checks.len());
    SYNTHETIC_CHECKS.load(checks);
    Ok(())
}

/// Every synthetic check of `org_id`, in no particular order, from memory.
pub fn list(org_id: &str) -> Vec<CheckSummary> {
    SYNTHETIC_CHECKS.list(org_id)
}

/// Applies one check event from the coordinator watcher.
pub async fn apply_event(org_id: &str, id: &str, deleted: bool) {
    if deleted {
        SYNTHETIC_CHECKS.remove(org_id, id);
        return;
    }
    // A put can arrive after the delete that followed it, so the primary decides.
    let read = super::get_summary_primary(org_id, id).await;
    SYNTHETIC_CHECKS.apply_put(org_id, id, read);
}

/// Records a check this node just committed, before its own event comes back.
pub(super) fn upsert(check: CheckSummary) {
    SYNTHETIC_CHECKS.upsert(check);
}

/// Forgets a check this node just deleted, before its own event comes back.
pub(super) fn remove(org_id: &str, id: &str) {
    SYNTHETIC_CHECKS.remove(org_id, id);
}

/// Records a folder move this node just committed.
pub(super) fn set_folder(org_id: &str, ids: &[String], folder_id: &str) {
    SYNTHETIC_CHECKS.set_folder(org_id, ids, folder_id);
}

/// Records an enable or pause this node just committed.
pub(super) fn set_enabled(org_id: &str, id: &str, enabled: bool) {
    SYNTHETIC_CHECKS.set_enabled(org_id, id, enabled);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn check(org_id: &str, id: &str) -> CheckSummary {
        CheckSummary {
            id: id.to_string(),
            org_id: org_id.to_string(),
            name: format!("Name {id}"),
            folder_id: "folder-pk".to_string(),
            enabled: true,
        }
    }

    fn cache_of(checks: Vec<CheckSummary>) -> CheckCache {
        let cache = CheckCache::default();
        cache.load(checks);
        cache
    }

    fn sorted(mut checks: Vec<CheckSummary>) -> Vec<CheckSummary> {
        checks.sort_by(|a, b| a.id.cmp(&b.id));
        checks
    }

    #[test]
    fn list_answers_one_org_only() {
        let cache = cache_of(vec![check("a", "c1"), check("a", "c2"), check("b", "c3")]);
        assert_eq!(
            sorted(cache.list("a")),
            [check("a", "c1"), check("a", "c2")]
        );
        assert_eq!(cache.list("b"), [check("b", "c3")]);
        assert!(cache.list("missing").is_empty());
    }

    #[test]
    fn upsert_replaces_the_cached_fields() {
        let cache = cache_of(vec![check("a", "c1")]);
        let changed = CheckSummary {
            name: "Renamed".to_string(),
            folder_id: "moved-pk".to_string(),
            enabled: false,
            ..check("a", "c1")
        };
        cache.upsert(changed.clone());
        assert_eq!(cache.list("a"), [changed]);
    }

    #[test]
    fn remove_drops_the_check_and_an_emptied_org() {
        let cache = cache_of(vec![check("a", "c1"), check("b", "c2"), check("b", "c3")]);
        cache.remove("a", "c1");
        cache.remove("b", "c2");
        cache.remove("b", "missing");
        cache.remove("missing", "c3");
        assert!(!cache.orgs.contains_key("a"));
        assert_eq!(cache.list("b"), [check("b", "c3")]);
    }

    #[test]
    fn patches_touch_only_cached_checks_of_the_named_org() {
        let cache = cache_of(vec![check("a", "c1"), check("a", "c2"), check("b", "c1")]);
        let ids = ["c1".to_string(), "missing".to_string()];
        cache.set_folder("a", &ids, "moved-pk");
        cache.set_enabled("a", "c2", false);
        cache.set_enabled("a", "missing", false);
        cache.set_folder("missing", &ids, "moved-pk");
        let moved = CheckSummary {
            folder_id: "moved-pk".to_string(),
            ..check("a", "c1")
        };
        let paused = CheckSummary {
            enabled: false,
            ..check("a", "c2")
        };
        assert_eq!(sorted(cache.list("a")), [moved, paused]);
        assert_eq!(cache.list("b"), [check("b", "c1")]);
        assert!(!cache.orgs.contains_key("missing"));
    }

    #[test]
    fn a_load_replaces_entries_written_before_it() {
        let cache = cache_of(vec![check("a", "stale"), check("b", "gone")]);
        cache.load(vec![check("a", "c1")]);
        assert_eq!(cache.list("a"), [check("a", "c1")]);
        assert!(!cache.orgs.contains_key("b"));
    }

    #[test]
    fn a_put_event_applies_the_primary_row_its_absence_or_keeps_on_a_failed_read() {
        let cache = cache_of(vec![check("a", "c1"), check("a", "c2")]);
        let paused = CheckSummary {
            enabled: false,
            ..check("a", "c1")
        };
        cache.apply_put("a", "c1", Ok(Some(paused.clone())));
        cache.apply_put("a", "c3", Ok(Some(check("a", "c3"))));
        cache.apply_put("a", "c2", Ok(None));
        let failed = Err(errors::Error::Message("primary down".to_string()));
        cache.apply_put("a", "c1", failed);
        assert_eq!(sorted(cache.list("a")), [paused, check("a", "c3")]);
    }
}
