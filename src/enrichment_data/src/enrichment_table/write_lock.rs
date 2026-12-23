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

//! One writer at a time per enrichment table, across nodes, for tables rewritten from a read.

use std::{
    collections::HashMap,
    sync::{Arc, LazyLock, Mutex, Weak},
};

use tokio::sync::{Mutex as AsyncMutex, OwnedMutexGuard, watch};

const LOCK_PREFIX: &str = "/enrichment_write/";

/// Local-mode lock per table; an entry goes once its last holder or waiter drops it.
static LOCAL_LOCKS: LazyLock<Mutex<HashMap<String, Weak<AsyncMutex<()>>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Held while a table is written; release it, or the distributed lock waits for its expiry.
#[must_use = "the table write lock must be released"]
pub struct TableWriteLock {
    held: Held,
}

impl TableWriteLock {
    pub async fn acquire(org_id: &str, table: &str) -> anyhow::Result<Self> {
        let key = format!("{LOCK_PREFIX}{org_id}/{table}");
        let held = if config::get_config().common.local_mode {
            let lock = {
                let mut locks = LOCAL_LOCKS.lock().unwrap_or_else(|p| p.into_inner());
                locks.retain(|_, lock| lock.strong_count() > 0);
                match locks.get(&key).and_then(Weak::upgrade) {
                    Some(lock) => lock,
                    None => {
                        let lock = Arc::new(AsyncMutex::new(()));
                        locks.insert(key, Arc::downgrade(&lock));
                        lock
                    }
                }
            };
            Held::Local(lock.lock_owned().await)
        } else {
            let locker = infra::dist_lock::lock(&key, 0).await?;
            let lost = locker.as_ref().map(infra::dist_lock::Locker::lost);
            Held::Distributed(locker, lost)
        };
        Ok(Self { held })
    }

    /// The lock for `table` when other writers rewrite it from a read, else `None`.
    pub async fn acquire_if_guarded(org_id: &str, table: &str) -> anyhow::Result<Option<Self>> {
        if is_guarded(table) {
            Self::acquire(org_id, table).await.map(Some)
        } else {
            Ok(None)
        }
    }

    /// False once the distributed lock expired or passed to another holder, asked of the lock
    /// store itself, since the keep-alive's lost signal can lag a takeover.
    pub async fn is_held(&self) -> bool {
        match &self.held {
            Held::Local(_) | Held::Distributed(None, _) => true,
            Held::Distributed(Some(locker), lost) => {
                lost.as_ref().is_none_or(|lost| !*lost.borrow())
                    && locker.owned_revision().await.is_ok()
            }
        }
    }

    pub async fn release(self) {
        match self.held {
            Held::Local(guard) => drop(guard),
            Held::Distributed(locker, _) => {
                if let Err(e) = infra::dist_lock::unlock(&locker).await {
                    log::error!("[ENRICHMENT_TABLE] releasing a table write lock: {e}");
                }
            }
        }
    }
}

enum Held {
    Local(OwnedMutexGuard<()>),
    Distributed(
        Option<infra::dist_lock::Locker>,
        Option<watch::Receiver<bool>>,
    ),
}

/// Threat-intel lists are rewritten in place from a full read, so every writer takes their lock.
pub fn is_guarded(_table: &str) -> bool {
    #[cfg(feature = "enterprise")]
    {
        o2_enterprise::enterprise::security::intel::is_intel_list(_table)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn test_a_released_lock_leaves_no_entry_behind() {
        let table = format!("ioc_gone_{}", config::ider::generate_trace_id());
        let lock = TableWriteLock::acquire("org", &table).await.unwrap();
        assert!(lock.is_held().await);
        lock.release().await;
        let again = TableWriteLock::acquire("org", "ioc_other").await.unwrap();
        let kept = LOCAL_LOCKS
            .lock()
            .unwrap()
            .keys()
            .any(|k| k.ends_with(&table));
        assert!(!kept);
        again.release().await;
    }

    #[tokio::test]
    async fn test_a_second_writer_waits_for_the_first() {
        let table = format!("ioc_wait_{}", config::ider::generate_trace_id());
        let first = TableWriteLock::acquire("org", &table).await.unwrap();
        let waiter = {
            let table = table.clone();
            tokio::spawn(async move { TableWriteLock::acquire("org", &table).await.unwrap() })
        };
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        assert!(!waiter.is_finished());
        first.release().await;
        waiter.await.unwrap().release().await;
    }
}
