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
    time::Duration,
};

use anyhow::{anyhow, bail};
pub use infra::table::enrichment_tables::FenceHold;
use infra::table::kv_store;
use tokio::sync::{Mutex as AsyncMutex, OwnedMutexGuard};

const LOCK_PREFIX: &str = "/enrichment_write/";
const GENERATION_PREFIX: &str = "enrichment_write_generation/";
/// Holders only bump after taking the lock, so a conflict means one raced past an expiry.
const GENERATION_TRIES: usize = 5;

/// Local-mode lock per table; an entry goes once its last holder or waiter drops it.
static LOCAL_LOCKS: LazyLock<Mutex<HashMap<String, Weak<AsyncMutex<()>>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Held while a table is written; release it, or the distributed lock waits for its expiry.
#[must_use = "the table write lock must be released"]
pub struct TableWriteLock {
    held: Held,
    fence: Option<Fence>,
}

impl TableWriteLock {
    pub async fn acquire(org_id: &str, table: &str) -> anyhow::Result<Self> {
        Self::acquire_waiting(org_id, table, None).await
    }

    /// [`Self::acquire`], failing once `wait` passes without the lock.
    pub async fn acquire_within(org_id: &str, table: &str, wait: Duration) -> anyhow::Result<Self> {
        Self::acquire_waiting(org_id, table, Some(wait)).await
    }

    /// The lock for `table` when other writers rewrite it from a read, else `None`.
    pub async fn acquire_if_guarded(org_id: &str, table: &str) -> anyhow::Result<Option<Self>> {
        if is_guarded(table) {
            Self::acquire(org_id, table).await.map(Some)
        } else {
            Ok(None)
        }
    }

    /// The token this holder's storage writes carry; `None` for a table no one rewrites.
    pub fn fence(&self) -> Option<&Fence> {
        self.fence.as_ref()
    }

    pub async fn release(self) {
        match self.held {
            Held::Local(guard) => drop(guard),
            Held::Distributed(locker) => {
                if let Err(e) = infra::dist_lock::unlock(&locker).await {
                    log::error!("[ENRICHMENT_TABLE] releasing a table write lock: {e}");
                }
            }
        }
    }

    async fn acquire_waiting(
        org_id: &str,
        table: &str,
        wait: Option<Duration>,
    ) -> anyhow::Result<Self> {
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
            let guard = match wait {
                Some(wait) => tokio::time::timeout(wait, lock.lock_owned())
                    .await
                    .map_err(|_| anyhow!("another writer held it for {}s", wait.as_secs()))?,
                None => lock.lock_owned().await,
            };
            Held::Local(guard)
        } else {
            let wait_secs = wait.map_or(0, |wait| wait.as_secs().max(1));
            Held::Distributed(infra::dist_lock::lock(&key, wait_secs).await?)
        };
        let lock = Self { held, fence: None };
        if !is_guarded(table) {
            return Ok(lock);
        }
        match Fence::claim(org_id, table, || lock.held.is_owned()).await {
            Ok(fence) => Ok(Self {
                fence: Some(fence),
                ..lock
            }),
            Err(e) => {
                lock.release().await;
                Err(e)
            }
        }
    }
}

enum Held {
    Local(OwnedMutexGuard<()>),
    Distributed(Option<infra::dist_lock::Locker>),
}

impl Held {
    /// Whether this holder still owns the lease; a local mutex cannot be lost while held.
    async fn is_owned(&self) -> bool {
        match self {
            Self::Local(_) | Self::Distributed(None) => true,
            Self::Distributed(Some(locker)) => locker.owned_revision().await.is_ok(),
        }
    }
}

/// A lock holder's generation of a table; a write carrying an older one is refused.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Fence {
    org_id: String,
    key: String,
    generation: u64,
}

impl Fence {
    /// [`Self::next`] for a lease holder, kept only when the lease outlived the bump.
    async fn claim<F, Fut>(org_id: &str, table: &str, owned: F) -> anyhow::Result<Self>
    where
        F: Fn() -> Fut,
        Fut: std::future::Future<Output = bool>,
    {
        if !owned().await {
            bail!("the write lock of enrichment table {table} expired before it was used");
        }
        let fence = Self::next(org_id, table).await?;
        // A lease still owned after the bump was owned during it, so no later holder bumped first.
        if !owned().await {
            bail!("the write lock of enrichment table {table} expired while it was claimed");
        }
        Ok(fence)
    }

    /// Moves the table to its next generation, which every earlier holder's writes then miss.
    pub(crate) async fn next(org_id: &str, table: &str) -> anyhow::Result<Self> {
        let key = format!("{GENERATION_PREFIX}{table}");
        for _ in 0..GENERATION_TRIES {
            let seen = kv_store::get_primary(org_id, &key)
                .await?
                .map(|row| row.value);
            let current = seen
                .as_deref()
                .and_then(|value| std::str::from_utf8(value).ok())
                .and_then(|value| value.parse::<u64>().ok())
                .unwrap_or(0);
            let generation = current + 1;
            let token = generation.to_string();
            if kv_store::compare_and_set(org_id, &key, seen.as_deref(), token.as_bytes()).await? {
                return Ok(Self {
                    org_id: org_id.to_string(),
                    key,
                    generation,
                });
            }
        }
        bail!("the write generation of enrichment table {table} kept changing")
    }

    pub fn generation(&self) -> u64 {
        self.generation
    }

    /// False once a later holder took the table's lock.
    pub async fn is_current(&self) -> anyhow::Result<bool> {
        let row = kv_store::get_primary(&self.org_id, &self.key).await?;
        Ok(row.is_some_and(|row| row.value == self.token()))
    }

    /// Keeps this generation current until the hold ends, or `None` when a later holder has it.
    pub async fn hold(&self) -> anyhow::Result<Option<FenceHold>> {
        Ok(FenceHold::begin(&self.org_id, &self.key, &self.token()).await?)
    }

    pub(crate) fn token(&self) -> Vec<u8> {
        self.generation.to_string().into_bytes()
    }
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
        crate::meta_store().await;
        let table = format!("ioc_gone_{}", config::ider::generate_trace_id());
        let lock = TableWriteLock::acquire("org", &table).await.unwrap();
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
        crate::meta_store().await;
        let table = format!("ioc_wait_{}", config::ider::generate_trace_id());
        let first = TableWriteLock::acquire("org", &table).await.unwrap();
        let waiter = {
            let table = table.clone();
            tokio::spawn(async move { TableWriteLock::acquire("org", &table).await.unwrap() })
        };
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!waiter.is_finished());
        first.release().await;
        waiter.await.unwrap().release().await;
    }

    #[tokio::test]
    async fn test_a_bounded_wait_gives_up_while_another_writer_holds_the_table() {
        crate::meta_store().await;
        let table = format!("ioc_busy_{}", config::ider::generate_trace_id());
        let first = TableWriteLock::acquire("org", &table).await.unwrap();
        let second = TableWriteLock::acquire_within("org", &table, Duration::from_millis(50)).await;
        assert!(second.is_err());
        first.release().await;
        TableWriteLock::acquire_within("org", &table, Duration::from_millis(50))
            .await
            .unwrap()
            .release()
            .await;
    }

    #[tokio::test]
    async fn test_a_holder_whose_lease_lapsed_gets_no_token() {
        crate::meta_store().await;
        let table = format!("ioc_lapsed_{}", config::ider::generate_trace_id());
        let current = Fence::next("org", &table).await.unwrap();
        let lapsed = Fence::claim("org", &table, || async { false }).await;
        assert!(lapsed.is_err(), "a lapsed lease must not mint a token");
        assert!(current.is_current().await.unwrap(), "nothing was bumped");
        let checks = std::sync::atomic::AtomicUsize::new(0);
        // The lease is owned at the first check and gone by the one after the bump.
        let late = Fence::claim("org", &table, || {
            let n = checks.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            async move { n == 0 }
        })
        .await;
        assert!(
            late.is_err(),
            "a lease lost during the bump must not keep its token"
        );
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_each_holder_gets_a_later_generation_and_fences_out_the_one_before() {
        crate::meta_store().await;
        let table = format!("ioc_gen_{}", config::ider::generate_trace_id());
        let first = TableWriteLock::acquire("org", &table).await.unwrap();
        let fence = first.fence().unwrap().clone();
        assert!(fence.is_current().await.unwrap());
        first.release().await;
        let second = TableWriteLock::acquire("org", &table).await.unwrap();
        let newer = second.fence().unwrap();
        assert_eq!(newer.generation(), fence.generation() + 1);
        assert!(!fence.is_current().await.unwrap());
        assert!(newer.is_current().await.unwrap());
        second.release().await;
        let plain = TableWriteLock::acquire("org", "geo_city").await.unwrap();
        assert!(plain.fence().is_none(), "only guarded tables carry a token");
        plain.release().await;
    }
}
