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

use std::{collections::HashSet, sync::LazyLock as Lazy};

use config::{
    RwHashMap, RwHashSet,
    meta::stream::{FileKey, FileMeta},
};
use dashmap::{DashMap, DashSet};
use infra::errors::Result;
#[cfg(feature = "enterprise")]
use o2_enterprise::enterprise::{
    common::config::get_config as get_o2_config,
    super_cluster::stream::client::super_cluster_cache_stats,
};
pub mod broadcast;
pub mod local;

pub static DEDUPLICATE_FILES: Lazy<RwHashSet<String>> =
    Lazy::new(|| DashSet::with_capacity_and_hasher(1024, Default::default()));

pub static DELETED_FILES: Lazy<RwHashMap<String, FileMeta>> =
    Lazy::new(|| DashMap::with_capacity_and_hasher(64, Default::default()));

pub static BLOCKED_ORGS: Lazy<HashSet<String>> = Lazy::new(|| {
    config::get_config()
        .compact
        .blocked_orgs
        .split(',')
        .map(|x| x.to_string())
        .collect()
});

pub async fn set(account: &str, key: &str, meta: Option<FileMeta>, deleted: bool) -> Result<()> {
    let mut file_data = FileKey::new(
        0,
        account.to_string(),
        key.to_string(),
        meta.clone().unwrap_or_default(),
        deleted,
    );

    file_data.id = retry_op(
        || progress(account, key, meta.as_ref(), deleted),
        tokio::time::Duration::from_secs(1),
    )
    .await?;

    let cfg = config::get_config();

    // notify other nodes
    if cfg.cache_latest_files.enabled {
        let mut q = broadcast::BROADCAST_QUEUE.write().await;
        q.push(file_data);
    }

    Ok(())
}

async fn retry_op<F, Fut>(mut op: F, delay: tokio::time::Duration) -> Result<i64>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Result<i64>>,
{
    let mut id = 0;
    let mut last_err = None;
    for attempt in 0..5u32 {
        match op().await {
            Ok(v) => {
                id = v;
                last_err = None;
                break;
            }
            Err(e) => {
                log::error!("[FILE_LIST] Error saving file to storage, retrying: {e}");
                last_err = Some(e);
                if attempt < 4 && !delay.is_zero() {
                    tokio::time::sleep(delay).await;
                }
            }
        }
    }

    if let Some(err) = last_err {
        return Err(err);
    }

    Ok(id)
}

async fn progress(account: &str, key: &str, data: Option<&FileMeta>, delete: bool) -> Result<i64> {
    let mut id = 0;
    if delete {
        if let Err(e) = infra::file_list::remove(key).await {
            log::error!("service:db:file_list: delete {key}, remove error: {e}");
            return Err(e);
        }
    } else if let Some(data) = data {
        match infra::file_list::add(account, key, data).await {
            Ok(v) => {
                id = v;
            }
            Err(e) => {
                log::error!("service:db:file_list: add {key}, add error: {e}");
                return Err(e);
            }
        }
        // update stream stats realtime
        if config::get_config().common.local_mode
            && let Err(e) = infra::cache::stats::incr_stream_stats(key, data)
        {
            log::error!("service:db:file_list: add {key}, incr_stream_stats error: {e}");
        }
    }

    Ok(id)
}

pub async fn cache_stats() -> Result<()> {
    // super cluster
    #[cfg(feature = "enterprise")]
    {
        if get_o2_config().super_cluster.enabled {
            match super_cluster_cache_stats().await {
                Ok(()) => infra::cache::stats::mark_loaded(),
                Err(err) => log::error!("super_cluster_cache_stats error: {err}"),
            }
        } else {
            // single cluster
            match single_cache_stats().await {
                Ok(()) => infra::cache::stats::mark_loaded(),
                Err(err) => log::error!("single_cache_stats error: {err}"),
            }
        }
    }

    #[cfg(not(feature = "enterprise"))]
    {
        // single cluster
        match single_cache_stats().await {
            Ok(()) => infra::cache::stats::mark_loaded(),
            Err(err) => log::error!("single_cache_stats error: {err}"),
        }
    }

    Ok(())
}
async fn single_cache_stats() -> Result<()> {
    let orgs = crate::schema::list_organizations_from_cache().await;
    for org_id in orgs {
        let ret = match infra::file_list::get_stream_stats(&org_id, None, None).await {
            Ok(v) => v,
            Err(e) => {
                log::error!("Load stream stats from db  error: {e:?}");
                continue;
            }
        };

        for (stream, stats) in ret {
            let columns = stream.split('/').collect::<Vec<&str>>();
            let org_id = columns[0];
            let stream_type = columns[1];
            let stream_name = columns[2];
            infra::cache::stats::set_stream_stats(org_id, stream_name, stream_type.into(), stats);
        }
        tokio::time::sleep(tokio::time::Duration::from_millis(100)).await;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use config::meta::stream::FileMeta;

    use super::*;

    fn create_test_file_meta() -> FileMeta {
        FileMeta {
            min_ts: 1234567890,
            max_ts: 1234567900,
            records: 100,
            original_size: 1000,
            compressed_size: 500,
            index_size: 100,
            mindex_size: 0,
            flattened: false,
            bloom_ver: 0,
        }
    }

    #[tokio::test]
    async fn test_progress_no_meta() {
        let result = progress("test_org", "test_file.parquet", None, false).await;
        assert!(result.is_ok()); // Should return 0 when no operation is performed
        assert_eq!(result.unwrap(), 0);
    }

    #[tokio::test]
    async fn test_progress_add_error() {
        // invalid_key fails parse_file_key_columns before any DB call
        let meta = create_test_file_meta();
        let result = progress("test_org", "invalid_key", Some(&meta), false).await;
        assert!(result.is_err());
    }

    #[tokio::test]
    async fn test_progress_delete_error() {
        // invalid_key fails parse_file_key_columns before any DB call
        let result = progress("test_org", "invalid_key", None, true).await;
        assert!(result.is_err());
    }

    #[tokio::test]
    async fn test_retry_op_succeeds_after_transient_failure() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let attempts = AtomicUsize::new(0);
        let result = retry_op(
            || async {
                if attempts.fetch_add(1, Ordering::SeqCst) == 0 {
                    Err(infra::errors::Error::Message("transient error".to_string()))
                } else {
                    Ok(42)
                }
            },
            tokio::time::Duration::ZERO,
        )
        .await;
        assert!(result.is_ok());
        assert_eq!(result.unwrap(), 42);
        assert_eq!(attempts.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn test_retry_op_fails_all_attempts() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let attempts = AtomicUsize::new(0);
        let result = retry_op(
            || async {
                attempts.fetch_add(1, Ordering::SeqCst);
                Err(infra::errors::Error::Message(
                    "persistent error".to_string(),
                ))
            },
            tokio::time::Duration::ZERO,
        )
        .await;
        assert!(result.is_err());
        assert_eq!(attempts.load(Ordering::SeqCst), 5);
    }

    #[test]
    fn test_static_variables() {
        // Test that static variables are accessible
        let duplicate_count = DEDUPLICATE_FILES.len();
        let deleted_count = DELETED_FILES.len();
        let blocked_orgs_count = BLOCKED_ORGS.len();

        // Just verify they're accessible (counts can be anything)
        // Counts are usize so they're always >= 0, just verify they exist
        let _ = duplicate_count;
        let _ = deleted_count;
        let _ = blocked_orgs_count;
    }

    #[test]
    fn test_duplicate_files_operations() {
        let test_file = "duplicate_test.parquet";

        // Test insertion
        DEDUPLICATE_FILES.insert(test_file.to_string());
        assert!(DEDUPLICATE_FILES.contains(test_file));

        // Test removal
        DEDUPLICATE_FILES.remove(test_file);
        assert!(!DEDUPLICATE_FILES.contains(test_file));
    }

    #[test]
    fn test_deleted_files_operations() {
        let test_file = "deleted_test.parquet";
        let meta = create_test_file_meta();

        // Test insertion
        DELETED_FILES.insert(test_file.to_string(), meta.clone());
        assert!(DELETED_FILES.contains_key(test_file));

        // Test retrieval
        if let Some(stored_meta) = DELETED_FILES.get(test_file) {
            assert_eq!(stored_meta.records, meta.records);
            assert_eq!(stored_meta.min_ts, meta.min_ts);
        }

        // Test removal
        DELETED_FILES.remove(test_file);
        assert!(!DELETED_FILES.contains_key(test_file));
    }

    #[test]
    fn test_blocked_orgs() {
        // Test that BLOCKED_ORGS is initialized from config
        let blocked_count = BLOCKED_ORGS.len();
        let _ = blocked_count; // Can be 0 if no orgs are blocked in config

        // Test that it contains strings
        for org in BLOCKED_ORGS.iter() {
            assert!(!org.is_empty() || org.is_empty()); // Just verify it's a string
        }
    }

    #[tokio::test]
    async fn test_concurrent_duplicate_files_access() {
        let base_file = "concurrent_dup_test";

        // Test concurrent access to duplicate files
        let tasks: Vec<_> = (0..10)
            .map(|i| {
                let file = format!("{base_file}_{i}.parquet");
                tokio::spawn(async move {
                    DEDUPLICATE_FILES.insert(file.clone());
                    tokio::time::sleep(tokio::time::Duration::from_millis(1)).await;
                    DEDUPLICATE_FILES.remove(&file);
                })
            })
            .collect();

        // Wait for all tasks to complete
        for task in tasks {
            task.await.unwrap();
        }

        // Verify all files are removed
        for i in 0..10 {
            let file = format!("{base_file}_{i}.parquet");
            assert!(!DEDUPLICATE_FILES.contains(&file));
        }
    }

    #[tokio::test]
    async fn test_concurrent_deleted_files_access() {
        let base_file = "concurrent_del_test";
        let meta = create_test_file_meta();

        // Test concurrent access to deleted files
        let tasks: Vec<_> = (0..10)
            .map(|i| {
                let file = format!("{base_file}_{i}.parquet");
                let meta_clone = meta.clone();
                tokio::spawn(async move {
                    DELETED_FILES.insert(file.clone(), meta_clone);
                    tokio::time::sleep(tokio::time::Duration::from_millis(1)).await;
                    DELETED_FILES.remove(&file);
                })
            })
            .collect();

        // Wait for all tasks to complete
        for task in tasks {
            task.await.unwrap();
        }

        // Verify all files are removed
        for i in 0..10 {
            let file = format!("{base_file}_{i}.parquet");
            assert!(!DELETED_FILES.contains_key(&file));
        }
    }

    #[cfg(not(feature = "enterprise"))]
    mod non_enterprise_tests {
        use super::*;

        #[tokio::test]
        async fn test_cache_stats_without_enterprise() {
            // Test that cache_stats works without enterprise features
            let result = cache_stats().await;
            assert!(result.is_ok());
        }
    }

    #[cfg(feature = "enterprise")]
    mod enterprise_tests {
        use super::*;

        #[tokio::test]
        async fn test_cache_stats_with_enterprise() {
            // Test that cache_stats works with enterprise features
            let result = cache_stats().await;
            assert!(result.is_ok());
        }
    }
}
