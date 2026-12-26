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
    sync::{Arc, LazyLock as Lazy},
    time::Duration,
};

use datafusion::{
    common::{HashMap, Result, TableReference},
    execution::cache::{
        Cache, CacheEntryInfo, cache_manager::CachedFileMetadataEntry, default_cache::DefaultCache,
    },
};
use object_store::path::Path;

use super::TRACE_ID_SEPARATOR;

pub static GLOBAL_CACHE: Lazy<Arc<FileMetadataCache>> =
    Lazy::new(|| Arc::new(FileMetadataCache::new(0)));

/// DataFusion's LRU footer cache, keyed so that all queries share the entry of a file.
/// Readers compare size and modified time with the entry, so a changed file is read again.
pub struct FileMetadataCache(DefaultCache<Path, CachedFileMetadataEntry>);

impl FileMetadataCache {
    pub fn new(memory_limit: usize) -> Self {
        Self(DefaultCache::new(memory_limit).with_name("FileMetadataCache"))
    }

    pub fn memory_size(&self) -> usize {
        self.0.memory_used()
    }
}

impl Cache<Path, CachedFileMetadataEntry> for FileMetadataCache {
    fn get(&self, key: &Path) -> Option<CachedFileMetadataEntry> {
        self.0.get(&file_key(key))
    }

    fn put(&self, key: &Path, value: CachedFileMetadataEntry) -> Option<CachedFileMetadataEntry> {
        self.0.put(&file_key(key), value)
    }

    fn remove(&self, key: &Path) -> Option<CachedFileMetadataEntry> {
        self.0.remove(&file_key(key))
    }

    fn contains_key(&self, key: &Path) -> bool {
        self.0.contains_key(&file_key(key))
    }

    fn len(&self) -> usize {
        self.0.len()
    }

    fn clear(&self) {
        self.0.clear()
    }

    fn name(&self) -> String {
        self.0.name()
    }

    fn cache_limit(&self) -> usize {
        self.0.cache_limit()
    }

    fn update_cache_limit(&self, limit: usize) {
        self.0.update_cache_limit(limit)
    }

    fn cache_ttl(&self) -> Option<Duration> {
        self.0.cache_ttl()
    }

    fn update_cache_ttl(&self, ttl: Option<Duration>) {
        self.0.update_cache_ttl(ttl)
    }

    fn drop_table_entries(&self, table_ref: &TableReference) -> Result<()> {
        self.0.drop_table_entries(table_ref)
    }

    fn list_entries(&self) -> HashMap<Path, CacheEntryInfo<CachedFileMetadataEntry>> {
        self.0.list_entries()
    }
}

/// The part before the separator holds the session id, which differs for every query.
fn file_key(path: &Path) -> Path {
    match path.as_ref().split_once(TRACE_ID_SEPARATOR) {
        Some((_, file)) => Path::from(file),
        None => path.clone(),
    }
}

#[cfg(test)]
mod tests {
    use arrow::array::{ArrayRef, Int64Array, RecordBatch};
    use chrono::{TimeDelta, Utc};
    use datafusion::datasource::physical_plan::parquet::metadata::DFParquetMetadata;
    use object_store::{ObjectMeta, ObjectStore, ObjectStoreExt, memory::InMemory};
    use parquet::{arrow::ArrowWriter, file::metadata::ParquetMetaData};

    use super::*;

    const FILE: &str = "files/org/logs/s/2026/01/01/00/1.parquet";

    fn location(session: &str) -> Path {
        Path::from(format!("/{session}/parquet/schema=1/$$/{FILE}"))
    }

    async fn write_file(store: &InMemory, location: Path, rows: i64) -> ObjectMeta {
        let ids: ArrayRef = Arc::new(Int64Array::from_iter_values(0..rows));
        let batch = RecordBatch::try_from_iter([("id", ids)]).unwrap();
        let mut writer = ArrowWriter::try_new(Vec::new(), batch.schema(), None).unwrap();
        writer.write(&batch).unwrap();
        let bytes = writer.into_inner().unwrap();
        store.put(&location, bytes.into()).await.unwrap();
        store.head(&location).await.unwrap()
    }

    /// Reads a footer through the cache with the check that a DataFusion scan does.
    async fn read_footer(
        cache: &Arc<FileMetadataCache>,
        store: &dyn ObjectStore,
        meta: &ObjectMeta,
    ) -> Arc<ParquetMetaData> {
        DFParquetMetadata::new(store, meta)
            .with_file_metadata_cache(Some(cache.clone()))
            .fetch_metadata()
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn test_two_sessions_share_an_entry() {
        let cache = Arc::new(FileMetadataCache::new(1 << 20));
        let store = InMemory::new();
        let first = write_file(&store, location("session1"), 10).await;
        let footer = read_footer(&cache, &store, &first).await;

        // The store has no object under this path, so only a cache hit can answer.
        let second = ObjectMeta {
            location: location("session2"),
            ..first
        };
        let shared = read_footer(&cache, &store, &second).await;
        assert!(Arc::ptr_eq(&footer, &shared));
        assert_eq!(cache.len(), 1);
        assert!(cache.memory_size() > 0);
    }

    #[tokio::test]
    async fn test_changed_file_is_not_served_from_the_cache() {
        let cache = Arc::new(FileMetadataCache::new(1 << 20));
        let store = InMemory::new();
        let now = Utc::now();
        let old = ObjectMeta {
            last_modified: now,
            ..write_file(&store, location("session1"), 10).await
        };
        let old_footer = read_footer(&cache, &store, &old).await;
        assert_eq!(old_footer.file_metadata().num_rows(), 10);

        let resized = ObjectMeta {
            last_modified: now,
            ..write_file(&store, location("session2"), 5000).await
        };
        assert_ne!(resized.size, old.size);
        let resized_footer = read_footer(&cache, &store, &resized).await;
        assert_eq!(resized_footer.file_metadata().num_rows(), 5000);

        let touched = ObjectMeta {
            last_modified: now + TimeDelta::seconds(1),
            ..resized
        };
        let touched_footer = read_footer(&cache, &store, &touched).await;
        assert!(!Arc::ptr_eq(&resized_footer, &touched_footer));
        assert_eq!(cache.len(), 1, "the new footer replaces the old one");
    }

    #[test]
    fn test_file_key_keeps_the_account() {
        let key = |path: &str| file_key(&Path::from(path)).to_string();
        assert_eq!(key("s1/$$/a/::/f.parquet"), "a/::/f.parquet");
        assert_ne!(key("s1/$$/a/::/f.parquet"), key("s1/$$/b/::/f.parquet"));
        assert_eq!(key("no/session.parquet"), "no/session.parquet");
    }
}
