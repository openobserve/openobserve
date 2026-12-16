// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

use std::{
    borrow::Cow,
    sync::{
        Arc, LazyLock as Lazy,
        atomic::{AtomicI64, Ordering},
    },
};

use config::memory::{MemoryConsumer, memory_budget};
use dashmap::DashMap;
use datafusion::{
    common::{HashMap, TableReference},
    execution::cache::{
        Cache, CacheEntryInfo,
        cache_manager::{CachedFileMetadataEntry, meta_heap_bytes},
    },
};
use infra::cache::recency::{Recency, now_secs};
use object_store::path::Path;

pub static GLOBAL_CACHE: Lazy<Arc<FileMetadataCache>> =
    Lazy::new(|| Arc::new(FileMetadataCache::default()));

/// Global Parquet footer metadata cache normalized across per-query trace prefixes.
pub struct FileMetadataCache {
    entries: DashMap<String, MetaEntry>,
    evicting: parking_lot::Mutex<()>,
    current_memory: AtomicI64,
}

impl FileMetadataCache {
    pub fn new() -> Self {
        Self {
            entries: DashMap::new(),
            evicting: parking_lot::Mutex::new(()),
            current_memory: AtomicI64::new(0),
        }
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub fn memory_size(&self) -> usize {
        self.current_memory.load(Ordering::SeqCst).max(0) as usize
    }

    pub fn quota_bytes() -> usize {
        memory_budget().quota(MemoryConsumer::DataFusionFileMeta)
    }

    fn format_key(path: &Path) -> Cow<'_, str> {
        let raw = path.as_ref();
        if let Some((prefix, rest)) = raw.split_once("/$$/") {
            return preserve_store_prefix(prefix, rest);
        }
        if let Some(rest) = raw.strip_prefix("$$/") {
            return Cow::Borrowed(rest);
        }
        Cow::Borrowed(raw)
    }

    fn estimate_entry_size(key: &str, value: &CachedFileMetadataEntry) -> usize {
        // Key is charged twice because eviction clones keys into its sort buffer.
        (std::mem::size_of::<String>() + key.len()) * 2
            + std::mem::size_of::<MetaEntry>()
            + meta_heap_bytes(&value.meta)
            + value.file_metadata.memory_size()
            + 64
    }

    fn lookup(&self, key: &str, now: u32) -> Option<CachedFileMetadataEntry> {
        let entry = self.entries.get(key)?;
        entry.recency.touch(now);
        Some(entry.value.clone())
    }

    fn insert(
        &self,
        key: String,
        value: CachedFileMetadataEntry,
        now: u32,
        max_bytes: usize,
    ) -> Option<CachedFileMetadataEntry> {
        let size = Self::estimate_entry_size(&key, &value);
        if size > max_bytes {
            return self.entries.remove(&key).map(|(_, old)| {
                self.current_memory
                    .fetch_sub(old.size as i64, Ordering::SeqCst);
                old.value
            });
        }
        let entry = MetaEntry {
            value,
            size,
            recency: Recency::new(now),
        };
        let old = self.entries.insert(key, entry);
        let old_size = old.as_ref().map_or(0, |old| old.size);
        self.current_memory
            .fetch_add(size as i64 - old_size as i64, Ordering::SeqCst);

        if self.memory_size() > max_bytes {
            self.evict(max_bytes);
        }
        old.map(|old| old.value)
    }

    fn evict(&self, max_bytes: usize) {
        const MAX_STALLED_ROUNDS: usize = 3;
        loop {
            let Some(guard) = self.evicting.try_lock() else {
                return;
            };
            let mut stalled_rounds = 0usize;
            while self.memory_size() > max_bytes && !self.entries.is_empty() {
                let mut coldest = self
                    .entries
                    .iter()
                    .map(|entry| (entry.recency.rank(), entry.key().clone()))
                    .collect::<Vec<_>>();
                if coldest.is_empty() {
                    break;
                }
                coldest.sort_unstable();
                let batch = (coldest.len() / 20).max(1);
                let force = stalled_rounds >= MAX_STALLED_ROUNDS;
                let mut removed_any = false;
                for (i, (rank, key)) in coldest.into_iter().enumerate() {
                    if i % batch == 0 && self.memory_size() <= max_bytes {
                        break;
                    }
                    let removed = if force {
                        self.remove_entry(&key)
                    } else {
                        self.remove_unless_read(&key, rank)
                    };
                    if removed {
                        removed_any = true;
                    }
                }
                if removed_any {
                    stalled_rounds = 0;
                } else {
                    stalled_rounds += 1;
                    std::thread::yield_now();
                }
            }
            drop(guard);
            // Re-check after unlocking so concurrent inserts that skipped try_lock stay bounded.
            if self.memory_size() <= max_bytes || self.entries.is_empty() {
                return;
            }
        }
    }

    fn remove_entry(&self, key: &str) -> bool {
        let Some((_, entry)) = self.entries.remove(key) else {
            return false;
        };
        self.current_memory
            .fetch_sub(entry.size as i64, Ordering::SeqCst);
        true
    }

    fn remove_unless_read(&self, key: &str, rank: (u32, u64)) -> bool {
        let Some((_, entry)) = self
            .entries
            .remove_if(key, |_, entry| entry.recency.rank() == rank)
        else {
            return false;
        };
        self.current_memory
            .fetch_sub(entry.size as i64, Ordering::SeqCst);
        true
    }
}

impl Default for FileMetadataCache {
    fn default() -> Self {
        Self::new()
    }
}

impl Cache<Path, CachedFileMetadataEntry> for FileMetadataCache {
    fn get(&self, key: &Path) -> Option<CachedFileMetadataEntry> {
        let formatted = Self::format_key(key);
        self.lookup(formatted.as_ref(), now_secs())
    }

    fn put(&self, key: &Path, value: CachedFileMetadataEntry) -> Option<CachedFileMetadataEntry> {
        self.insert(
            Self::format_key(key).into_owned(),
            value,
            now_secs(),
            Self::quota_bytes(),
        )
    }

    fn remove(&self, key: &Path) -> Option<CachedFileMetadataEntry> {
        let formatted = Self::format_key(key);
        self.entries.remove(formatted.as_ref()).map(|(_, entry)| {
            self.current_memory
                .fetch_sub(entry.size as i64, Ordering::SeqCst);
            entry.value
        })
    }

    fn contains_key(&self, key: &Path) -> bool {
        let formatted = Self::format_key(key);
        self.entries.contains_key(formatted.as_ref())
    }

    fn len(&self) -> usize {
        self.entries.len()
    }

    fn clear(&self) {
        // Remove keys individually so concurrent inserts/evictions keep `current_memory` exact.
        let keys: Vec<String> = self.entries.iter().map(|e| e.key().clone()).collect();
        for key in keys {
            if let Some((_, entry)) = self.entries.remove(&key) {
                self.current_memory
                    .fetch_sub(entry.size as i64, Ordering::Relaxed);
            }
        }
    }

    fn name(&self) -> String {
        "FileMetadataCache".to_string()
    }

    fn cache_limit(&self) -> usize {
        Self::quota_bytes()
    }

    fn update_cache_limit(&self, _limit: usize) {
        // Process-wide cache whose budget is owned by `put()` via
        // `MemoryConsumer::DataFusionFileMeta`.
    }

    fn cache_ttl(&self) -> Option<std::time::Duration> {
        None
    }

    fn update_cache_ttl(&self, _ttl: Option<std::time::Duration>) {}

    fn drop_table_entries(&self, _table_ref: &TableReference) -> datafusion::error::Result<()> {
        Ok(())
    }

    fn list_entries(&self) -> HashMap<Path, CacheEntryInfo<CachedFileMetadataEntry>> {
        self.entries
            .iter()
            .map(|entry| {
                (
                    Path::from(entry.key().as_str()),
                    CacheEntryInfo {
                        value: entry.value.clone(),
                        size_bytes: entry.size,
                        hits: 0,
                        expires: None,
                    },
                )
            })
            .collect()
    }
}

struct MetaEntry {
    value: CachedFileMetadataEntry,
    size: usize,
    recency: Recency,
}

fn preserve_store_prefix<'a>(prefix: &str, rest: &'a str) -> Cow<'a, str> {
    if let Some((scheme, after)) = prefix.split_once("://") {
        if after.starts_with('/') {
            return Cow::Owned(format!("{scheme}:///{rest}"));
        }
        let authority = after.split('/').next().unwrap_or("");
        return Cow::Owned(format!("{scheme}://{authority}/{rest}"));
    }
    if let Some((scheme, after)) = prefix.split_once(":/")
        && !scheme.is_empty()
        && scheme
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'))
    {
        if matches!(scheme, "memory" | "wal" | "file") {
            return Cow::Owned(format!("{scheme}:/{rest}"));
        }
        if let Some((authority, _)) = after.split_once('/') {
            return Cow::Owned(format!("{scheme}:/{authority}/{rest}"));
        }
        return Cow::Owned(format!("{scheme}:/{rest}"));
    }
    Cow::Borrowed(rest)
}

#[cfg(test)]
mod tests {
    use std::any::Any;

    use chrono::{DateTime, Utc};
    use datafusion::execution::cache::cache_manager::FileMetadata;
    use object_store::ObjectMeta;

    use super::*;

    struct DummyMetadata {
        bytes: usize,
    }

    impl FileMetadata for DummyMetadata {
        fn as_any(&self) -> &dyn Any {
            self
        }

        fn memory_size(&self) -> usize {
            self.bytes
        }

        fn extra_info(&self) -> HashMap<String, String> {
            HashMap::new()
        }
    }

    fn ts(s: &str) -> DateTime<Utc> {
        DateTime::parse_from_rfc3339(s).unwrap().into()
    }

    fn entry(location: &str, size: u64, mem_bytes: usize) -> CachedFileMetadataEntry {
        CachedFileMetadataEntry::new(
            ObjectMeta {
                location: Path::from(location),
                last_modified: ts("2024-01-15T00:00:00+00:00"),
                size,
                e_tag: None,
                version: None,
            },
            Arc::new(DummyMetadata { bytes: mem_bytes }),
        )
    }

    #[test]
    fn test_cross_session_paths_hit_same_entry() {
        let cache = FileMetadataCache::new();
        let path_a = Path::from("/session_a/parquet/schema=hash1/$$/files/org/logs/foo.parquet");
        let path_b = Path::from("/session_b/parquet-ts/schema=hash2/$$/files/org/logs/foo.parquet");
        let val = entry(path_a.as_ref(), 4096, 512);

        assert!(cache.put(&path_a, val.clone()).is_none());
        assert_eq!(cache.len(), 1);
        assert!(cache.contains_key(&path_b));

        let hit = cache
            .get(&path_b)
            .expect("session_b must hit session_a entry");
        assert!(Arc::ptr_eq(&hit.file_metadata, &val.file_metadata));
        assert!(hit.is_valid_for(&ObjectMeta {
            location: path_b.clone(),
            last_modified: ts("2024-01-15T00:00:00+00:00"),
            size: 4096,
            e_tag: None,
            version: None,
        }));

        assert!(cache.remove(&path_b).is_some());
        assert!(cache.is_empty());
        assert_eq!(cache.memory_size(), 0);
    }

    #[test]
    fn test_multi_account_paths_do_not_collide() {
        let cache = FileMetadataCache::new();
        let acct1 = Path::from("/s1/parquet/schema=h/$$/acct1/::/files/foo.parquet");
        let acct2 = Path::from("/s2/parquet/schema=h/$$/acct2/::/files/foo.parquet");

        cache.put(&acct1, entry(acct1.as_ref(), 100, 128));
        cache.put(&acct2, entry(acct2.as_ref(), 200, 256));

        assert_eq!(cache.len(), 2);
        assert_eq!(cache.get(&acct1).unwrap().meta.size, 100);
        assert_eq!(cache.get(&acct2).unwrap().meta.size, 200);
    }

    #[test]
    fn test_evict_keeps_hot_entry_and_updates_memory() {
        let cache = FileMetadataCache::new();
        cache.insert(
            "hot.parquet".to_string(),
            entry("hot.parquet", 64, 1000),
            1,
            usize::MAX,
        );
        for i in 0..10u32 {
            let name = format!("cold_{i}.parquet");
            cache.insert(name.clone(), entry(&name, 64, 1000), 2 * i + 2, usize::MAX);
            assert!(cache.lookup("hot.parquet", 2 * i + 3).is_some());
        }
        let one_entry = cache.memory_size() / cache.len();
        cache.evict(one_entry * 4);

        assert!(cache.lookup("hot.parquet", 30).is_some());
        assert!(cache.len() <= 5);
        cache.clear();
        assert_eq!(cache.memory_size(), 0);
        assert!(cache.is_empty());
    }

    #[test]
    fn test_distinct_store_schemes_and_authorities_do_not_collide() {
        let cache = FileMetadataCache::new();
        let mem_s1 = Path::from("memory:///s1/parquet/schema=h/$$/files/org/foo.parquet");
        let mem_s2 = Path::from("memory:///s2/parquet/schema=h/$$/files/org/foo.parquet");
        let wal_s1 = Path::from("wal:///s1/parquet/schema=h/$$/files/org/foo.parquet");
        let s3_a_s1 = Path::from("s3://bucket-a/s1/parquet/$$/files/org/foo.parquet");
        let s3_a_s2 = Path::from("s3://bucket-a/s2/parquet/$$/files/org/foo.parquet");
        let s3_b_s1 = Path::from("s3://bucket-b/s1/parquet/$$/files/org/foo.parquet");

        cache.put(&mem_s1, entry(mem_s1.as_ref(), 10, 64));
        cache.put(&wal_s1, entry(wal_s1.as_ref(), 20, 64));
        cache.put(&s3_a_s1, entry(s3_a_s1.as_ref(), 30, 64));
        cache.put(&s3_b_s1, entry(s3_b_s1.as_ref(), 40, 64));

        assert_eq!(cache.len(), 4);
        assert_eq!(cache.get(&mem_s2).unwrap().meta.size, 10);
        assert_eq!(cache.get(&wal_s1).unwrap().meta.size, 20);
        assert_eq!(cache.get(&s3_a_s2).unwrap().meta.size, 30);
        assert_eq!(cache.get(&s3_b_s1).unwrap().meta.size, 40);
    }

    #[test]
    fn test_evict_loop_handles_concurrent_inserts_over_quota() {
        let cache = Arc::new(FileMetadataCache::new());
        let max_bytes = 2500;
        let threads: Vec<_> = (0..4)
            .map(|t| {
                let cache = Arc::clone(&cache);
                std::thread::spawn(move || {
                    for i in 0..40u32 {
                        let key = format!("t{t}_{i}.parquet");
                        cache.insert(key.clone(), entry(&key, 64, 512), i + 1, max_bytes);
                    }
                })
            })
            .collect();
        for handle in threads {
            handle.join().unwrap();
        }
        assert!(
            cache.memory_size() <= max_bytes,
            "cache remained over quota: {} > {max_bytes}",
            cache.memory_size()
        );
    }

    #[test]
    fn test_oversized_entry_is_rejected_on_admission() {
        let cache = FileMetadataCache::new();
        let small = entry("small.parquet", 64, 128);
        let small_size = FileMetadataCache::estimate_entry_size("small.parquet", &small);
        let max_bytes = small_size + 64;

        assert!(
            cache
                .insert(
                    "huge.parquet".to_string(),
                    entry("huge.parquet", 64, max_bytes * 2),
                    1,
                    max_bytes,
                )
                .is_none()
        );
        assert!(cache.is_empty());
        assert_eq!(cache.memory_size(), 0);

        assert!(
            cache
                .insert("small.parquet".to_string(), small, 2, max_bytes)
                .is_none()
        );
        assert_eq!(cache.len(), 1);
        assert_eq!(cache.memory_size(), small_size);

        // Replacing an existing key with an oversized entry removes the stale value.
        let prev = cache.insert(
            "small.parquet".to_string(),
            entry("small.parquet", 64, max_bytes * 2),
            3,
            max_bytes,
        );
        assert!(prev.is_some());
        assert!(cache.is_empty());
        assert_eq!(cache.memory_size(), 0);
    }

    #[test]
    fn test_evict_re_snapshots_under_concurrent_replaces() {
        let cache = Arc::new(FileMetadataCache::new());
        let sample = entry("k0.parquet", 64, 512);
        let one_size = FileMetadataCache::estimate_entry_size("k0.parquet", &sample);
        let max_bytes = one_size * 2;
        let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));

        let replacer_cache = Arc::clone(&cache);
        let replacer_stop = Arc::clone(&stop);
        let replacer = std::thread::spawn(move || {
            let mut tick = 1u32;
            while !replacer_stop.load(Ordering::Relaxed) {
                for k in 0..4 {
                    let key = format!("k{k}.parquet");
                    replacer_cache.insert(key.clone(), entry(&key, 64, 512), tick, max_bytes);
                    let _ = replacer_cache.lookup(&key, tick.wrapping_add(1));
                    tick = tick.wrapping_add(2);
                }
            }
        });

        for i in 0..200u32 {
            let key = format!("k{}.parquet", i % 4);
            cache.insert(key.clone(), entry(&key, 64, 512), i + 10, max_bytes);
            cache.evict(max_bytes);
        }
        stop.store(true, Ordering::Relaxed);
        replacer.join().unwrap();

        assert!(
            cache.memory_size() <= max_bytes,
            "cache remained over quota after concurrent replaces: {} > {max_bytes}",
            cache.memory_size()
        );
    }
}
