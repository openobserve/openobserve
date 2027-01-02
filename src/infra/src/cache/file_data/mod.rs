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

pub mod delete;
pub mod disk;
pub mod memory;

use std::{
    collections::{BTreeMap, VecDeque},
    ops::Range,
};

use bytes::Bytes;
use config::{
    meta::promql::index::{MIDX_TRAILER_LEN, MidxTrailer},
    utils::time::{HourFormat, get_ymdh_from_micros},
};
use hashbrown::HashSet;
use hashlink::lru_cache::LruCache;
use object_store::{GetOptions, GetResult};
use parquet::file::metadata::ParquetMetaDataReader;

const DOWNLOAD_RETRY_TIMES: usize = 3;
const INITIAL_CACHE_SIZE: usize = 128;
pub const TRACE_ID_FOR_CACHE_LATEST_FILE: &str = "cache_latest_file";

#[derive(Debug, Copy, Clone, PartialEq, Eq, Hash)]
pub enum CacheType {
    Disk,
    Memory,
    None,
}

enum CacheStrategy {
    Lru(LruCache<String, usize>),
    Fifo(VecDeque<(String, usize)>, HashSet<String>),
    TimeLru(
        BTreeMap<u64, usize>,
        Vec<LruCache<String, usize>>,
        HashSet<String>,
    ),
}

enum FileType {
    Parquet,
    Ttv,
    Vortex,
    Midx,
}

impl CacheStrategy {
    fn new(name: &str) -> Self {
        match name.to_lowercase().as_str() {
            "lru" => CacheStrategy::Lru(LruCache::new_unbounded()),
            "fifo" => CacheStrategy::Fifo(
                VecDeque::with_capacity(INITIAL_CACHE_SIZE),
                HashSet::with_capacity(INITIAL_CACHE_SIZE),
            ),
            "time_lru" => CacheStrategy::TimeLru(
                BTreeMap::new(),
                Vec::new(),
                HashSet::with_capacity(INITIAL_CACHE_SIZE),
            ),
            _ => CacheStrategy::Lru(LruCache::new_unbounded()),
        }
    }

    fn insert(&mut self, key: String, size: usize) {
        match self {
            CacheStrategy::Lru(cache) => {
                cache.insert(key, size);
            }
            CacheStrategy::Fifo(queue, set) => {
                set.insert(key.clone());
                queue.push_back((key, size));
            }
            CacheStrategy::TimeLru(map, cache, set) => {
                let time = get_file_time(&key).unwrap_or(0);
                set.insert(key.clone());
                let idx = map.entry(time).or_insert_with(|| {
                    cache.push(LruCache::new_unbounded());
                    cache.len() - 1
                });
                cache[*idx].insert(key, size);
            }
        }
    }

    fn remove(&mut self) -> Option<(String, usize)> {
        match self {
            CacheStrategy::Lru(cache) => cache.remove_lru(),
            CacheStrategy::Fifo(queue, set) => {
                if queue.is_empty() {
                    return None;
                }
                queue.pop_front().map(|(key, size)| {
                    set.remove(&key);
                    (key, size)
                })
            }
            CacheStrategy::TimeLru(map, cache, set) => {
                if map.is_empty() {
                    return None;
                }
                let mut idx = None;
                for val in map.values() {
                    if !cache[*val].is_empty() {
                        idx = Some(*val);
                        break;
                    }
                }
                let idx = idx?;
                let (key, size) = cache[idx].remove_lru()?;
                set.remove(&key);
                Some((key, size))
            }
        }
    }

    fn remove_key(&mut self, key: &str) -> Option<(String, usize)> {
        match self {
            CacheStrategy::Lru(cache) => cache.remove_entry(key),
            CacheStrategy::Fifo(queue, set) => {
                if queue.is_empty() {
                    return None;
                }
                let mut index = 0;
                while index < queue.len() {
                    if queue[index].0 == key {
                        let (k, v) = queue.remove(index).unwrap();
                        set.remove(&k);
                        return Some((k, v));
                    }
                    index += 1;
                }
                None
            }
            CacheStrategy::TimeLru(map, cache, set) => {
                if map.is_empty() {
                    return None;
                }
                let time = get_file_time(key).unwrap_or(0);
                let idx = map.get(&time).copied()?;
                let (key, size) = cache[idx].remove_entry(key)?;
                set.remove(&key);
                Some((key, size))
            }
        }
    }

    fn contains_key(&self, key: &str) -> bool {
        match self {
            CacheStrategy::Lru(cache) => cache.contains_key(key),
            CacheStrategy::Fifo(_, set) => set.contains(key),
            CacheStrategy::TimeLru(_, _, set) => set.contains(key),
        }
    }

    fn len(&self) -> usize {
        match self {
            CacheStrategy::Lru(cache) => cache.len(),
            CacheStrategy::Fifo(queue, _) => queue.len(),
            CacheStrategy::TimeLru(_, _, set) => set.len(),
        }
    }

    fn is_empty(&self) -> bool {
        match self {
            CacheStrategy::Lru(cache) => cache.is_empty(),
            CacheStrategy::Fifo(queue, _) => queue.is_empty(),
            CacheStrategy::TimeLru(map, ..) => map.is_empty(),
        }
    }
}

pub async fn init() -> Result<(), anyhow::Error> {
    disk::init().await?;
    memory::init().await?;
    Ok(())
}

pub async fn download(
    account: &str,
    file: &str,
    size: Option<usize>,
) -> Result<usize, anyhow::Error> {
    let cfg = config::get_config();
    if cfg.memory.file_cache.enabled {
        memory::download(account, file, size).await
    } else if cfg.disk_cache.enabled {
        disk::download(account, file, size).await
    } else {
        Ok(0)
    }
}

async fn validate_file(bytes: &[u8], ftype: FileType) -> Result<(), anyhow::Error> {
    match ftype {
        FileType::Parquet => {
            let b = Bytes::copy_from_slice(bytes);
            let mut reader = ParquetMetaDataReader::new();
            reader.try_parse(&b)?;
        }
        FileType::Ttv => {
            if bytes.len() < 12 {
                return Err(anyhow::anyhow!("invalid puffin file"));
            }
            let footer = &bytes[bytes.len() - 12..bytes.len()];
            if footer[8..12] != [0x50, 0x46, 0x41, 0x31] {
                return Err(anyhow::anyhow!("puffin footer magic mismatch"));
            }
            let payload_size = i32::from_le_bytes(footer[0..4].try_into().unwrap());
            if bytes.len() < 12 + payload_size as usize {
                return Err(anyhow::anyhow!("payload size mismatch"));
            }
        }
        FileType::Vortex => {
            const VORTEX_MAGIC: &[u8; 4] = b"VTXF";

            if bytes.len() < 12 {
                return Err(anyhow::anyhow!("invalid vortex file"));
            }
            if &bytes[..4] != VORTEX_MAGIC || &bytes[bytes.len() - 4..] != VORTEX_MAGIC {
                return Err(anyhow::anyhow!("vortex magic bytes mismatch"));
            }
        }
        FileType::Midx => {
            if bytes.len() < MIDX_TRAILER_LEN {
                return Err(anyhow::anyhow!("invalid metrics index file"));
            }
            MidxTrailer::read(&bytes[bytes.len() - MIDX_TRAILER_LEN..], bytes.len() as u64)?;
        }
    }
    Ok(())
}

async fn download_from_storage(
    account: &str,
    file: &str,
    size: Option<usize>,
) -> Result<(usize, bytes::Bytes), anyhow::Error> {
    let mut data_len = 0;
    let mut data_bytes = bytes::Bytes::new();
    let mut retry_time = 1;
    let mut expected_blob_size = 0;
    for i in 0..DOWNLOAD_RETRY_TIMES {
        // get the initial headers
        let res = crate::storage::get(account, file).await?;
        // this is the size blob store has
        expected_blob_size = res.meta.size;
        if expected_blob_size == 0 {
            return Err(anyhow::anyhow!("file {} data size is zero", file));
        }

        // download the actual bytes
        let data = res.bytes().await?;
        data_len = data.len();
        data_bytes = data;

        // if the downloaded length is not equal to what the blog store
        // sent in headers, we might have a partial download, so we log
        // and retry
        if data_len as u64 != expected_blob_size {
            let msg = if i == DOWNLOAD_RETRY_TIMES - 1 {
                format!("after {DOWNLOAD_RETRY_TIMES} retries")
            } else {
                "will retry".to_string()
            };
            log::warn!(
                "download file {file} found size mismatch with blob store header, expected: {expected_blob_size}, actual: {data_len}, {msg}",
            );
            tokio::time::sleep(tokio::time::Duration::from_secs(retry_time)).await;
            retry_time *= 2;
            continue;
        } else {
            // size matches
            break;
        }
    }
    // if even after retries, the download size does not match, we skip it
    // no point in validating or setting the value
    if data_len as u64 != expected_blob_size {
        return Err(anyhow::anyhow!(
            "file {file} could not be downloaded completely: expected {expected_blob_size}, got {data_len} skipping"
        ));
    }

    // now the size we downloaded matches what blob store has or tried the max attempts, we check
    // if it matches with what we have in db or not. Also because the size matches blob store/we
    // have exceeded try attempts, there is no sense in retrying here, because that is the size
    // we are going to get every time.
    match size {
        None => Ok((data_len, data_bytes)),
        Some(size) => {
            if data_len == size {
                Ok((data_len, data_bytes))
            } else {
                // the entry in db does not match what there is actually in the blob store
                // so we check if the footer is valid. If it is, then the db entry is invalid
                // and we reset it. If footer is invalid, the store has a corrupted file
                // so we mark it as deleted, and return error.
                // Only data files have standalone file-list rows whose size can be corrected.
                let is_data_file = file.ends_with(".parquet") || file.ends_with(".vortex");
                let valid_parquet = file.ends_with(".parquet")
                    && validate_file(&data_bytes, FileType::Parquet).await.is_ok();
                let valid_vortex = file.ends_with(".vortex")
                    && validate_file(&data_bytes, FileType::Vortex).await.is_ok();
                let valid_ttv = file.ends_with(".ttv")
                    && validate_file(&data_bytes, FileType::Ttv).await.is_ok();
                let valid_midx = file.ends_with(".midx")
                    && validate_file(&data_bytes, FileType::Midx).await.is_ok();
                if valid_parquet || valid_vortex || valid_ttv || valid_midx {
                    log::warn!(
                        "download file {file} found size mismatch, remote : {expected_blob_size}, db: {size}, correcting db as valid file",
                    );
                    // only update for data files, not ttv files
                    if is_data_file {
                        crate::file_list::update_compressed_size(file, data_len as i64).await?;
                        crate::file_list::LOCAL_CACHE
                            .update_compressed_size(file, data_len as i64)
                            .await?;
                    }
                    Ok((data_len, data_bytes))
                } else {
                    log::warn!(
                        "download file {file} found corrupt file, remote: {expected_blob_size}, db: {size}, deleting entry from file_list "
                    );
                    // only update for data files, not ttv files
                    if is_data_file {
                        crate::file_list::remove(file).await?;
                        crate::file_list::LOCAL_CACHE.remove(file).await?;
                    }
                    Err(anyhow::anyhow!("file {file} is corrupted in blob store"))
                }
            }
        }
    }
}

/// set the data to the cache
///
/// store the data to the memory cache or disk cache
pub async fn set(key: &str, data: bytes::Bytes) -> Result<(), anyhow::Error> {
    let cfg = config::get_config();
    // set the data to the memory cache
    if cfg.memory.file_cache.enabled {
        memory::set(key, data).await
    } else if cfg.disk_cache.enabled {
        disk::set(key, data).await
    } else {
        Ok(())
    }
}

pub async fn get(
    account: &str,
    file: &str,
    range: Option<Range<u64>>,
) -> object_store::Result<bytes::Bytes> {
    let options = GetOptions {
        range: range.map(|r| r.into()),
        ..Default::default()
    };
    get_opts(account, file, options, true).await?.bytes().await
}

pub async fn get_opts(
    account: &str,
    file: &str,
    options: GetOptions,
    remote: bool,
) -> object_store::Result<GetResult> {
    let cfg = config::get_config();
    // get from memory cache
    if cfg.memory.file_cache.enabled
        && let Ok(ret) = memory::get_opts(file, options.clone()).await
    {
        return Ok(ret);
    }
    // get from disk cache
    if cfg.disk_cache.enabled
        && let Ok(ret) = disk::get_opts(file, options.clone()).await
    {
        return Ok(ret);
    }

    // get from storage
    if remote {
        return crate::storage::get_opts(account, file, options).await;
    }

    Err(object_store::Error::NotFound {
        path: file.to_string(),
        source: Box::new(std::io::Error::other(file)),
    })
}

pub async fn exist(file: &str) -> bool {
    memory::exist(file).await || disk::exist(file).await
}

pub async fn get_size(account: &str, file: &str) -> object_store::Result<usize> {
    get_size_opts(account, file, true).await
}

pub async fn get_size_opts(account: &str, file: &str, remote: bool) -> object_store::Result<usize> {
    let cfg = config::get_config();
    // get from memory cache
    if cfg.memory.file_cache.enabled
        && let Some(v) = memory::get_size(file).await
    {
        return Ok(v);
    }
    // get from disk cache
    if cfg.disk_cache.enabled
        && let Some(v) = disk::get_size(file).await
    {
        return Ok(v);
    }

    // get from storage
    if remote {
        let meta = crate::storage::head(account, file).await?;
        return Ok(meta.size as usize);
    }

    Err(object_store::Error::NotFound {
        path: file.to_string(),
        source: Box::new(std::io::Error::new(std::io::ErrorKind::NotFound, file)),
    })
}

/// `remote = false` prevents a storage fallback after both file caches miss.
pub async fn get_ranges_opts(
    account: &str,
    file: &str,
    ranges: &[Range<u64>],
    remote: bool,
) -> object_store::Result<Vec<Bytes>> {
    let cfg = config::get_config();
    crate::storage::get_ranges_opt(ranges, |fetched_ranges| async move {
        if cfg.memory.file_cache.enabled
            && let Some(v) = memory::get_ranges(file, &fetched_ranges).await
        {
            return Ok(v);
        }
        if cfg.disk_cache.enabled
            && let Ok(v) = disk::get_ranges(file, &fetched_ranges).await
        {
            return Ok(v);
        }
        if remote {
            return crate::storage::get_ranges(account, file, &fetched_ranges).await;
        }
        Err(object_store::Error::NotFound {
            path: file.to_string(),
            source: Box::new(std::io::Error::other(file)),
        })
    })
    .await
}

/// get the file time from the file name
///
/// metrics_cache:
/// metrics_results/default/2025/04/08/06/
/// v2_17caf18281f2a17c76a803a9cd59a207_1744091424000000_1744091426789749_1744089728661252.pb
/// log_cache:
/// results/default/logs/default/16042959487540176184_30_zo_sql_key/
/// 1744081170000000_1744081170000000_0_0.json
/// parquet_cache:
/// files/default/logs/disk/2025/04/08/06/7315292721030106704.parquet
/// aggregation cache:
/// aggregations/default/logs/default/16042959487540176184/1744081170000000_1744081170000000.arrow
fn get_file_time(file: &str) -> Option<u64> {
    let parts = file.split('/').collect::<Vec<_>>();
    if parts.len() < 6 {
        return None;
    }
    let date = match parts[0] {
        "metrics_results" => {
            format!("{}{}{}{}", parts[2], parts[3], parts[4], parts[5])
        }
        "results" => {
            let (_, _, _, meta) = disk::parse_result_cache_key(file)?;
            get_ymdh_from_micros(meta.start_time, HourFormat::Real).replace("/", "")
        }
        "files" => {
            if parts.len() < 8 {
                return None;
            }
            format!("{}{}{}{}", parts[4], parts[5], parts[6], parts[7])
        }
        "aggregations" => {
            let (_, _, _, meta) = disk::parse_aggregation_cache_key(file)?;
            get_ymdh_from_micros(meta.start_time, HourFormat::Real).replace("/", "")
        }
        _ => {
            return None;
        }
    };
    date.parse::<u64>().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn validate_midx_checks_current_trailer() {
        let mut bytes = b"sample-block{\"header\":1}".to_vec();
        bytes.extend_from_slice(
            &MidxTrailer {
                label_len: 2,
                directory_len: 4,
                header_len: 13,
            }
            .encode(),
        );

        assert!(validate_file(&bytes, FileType::Midx).await.is_ok());
        assert!(
            validate_file(&bytes[..bytes.len() - 3], FileType::Midx)
                .await
                .is_err()
        );
        let mut oversized = bytes.clone();
        let len = oversized.len();
        oversized[len - 16..len - 12].copy_from_slice(&u32::MAX.to_le_bytes());
        assert!(validate_file(&oversized, FileType::Midx).await.is_err());
        let mut previous = bytes.clone();
        previous[len - 8..].copy_from_slice(b"O2MIDX02");
        assert!(validate_file(&previous, FileType::Midx).await.is_err());
        assert!(
            validate_file(b"not a MIDX file", FileType::Midx)
                .await
                .is_err()
        );
    }

    #[test]
    fn test_file_data_lru_cache_miss() {
        let mut cache = CacheStrategy::new("lru");
        let key1 = "files/default/logs/b/2025/04/08/06/1.parquet";
        let key2 = "files/default/logs/b/2025/04/08/06/2.parquet";
        cache.insert(key1.to_string(), 1);
        cache.insert(key2.to_string(), 2);
        cache.contains_key(key1);
        cache.remove(); // contains_key() does not mark the key1 as used -> removed
        assert!(!cache.contains_key(key1));
        assert!(cache.contains_key(key2));
    }

    #[test]
    fn test_file_data_fifo_cache_miss() {
        let mut cache = CacheStrategy::new("fifo");
        let key1 = "files/default/logs/b/2025/04/08/06/1.parquet";
        let key2 = "files/default/logs/b/2025/04/08/06/2.parquet";
        cache.insert(key1.to_string(), 1);
        cache.insert(key2.to_string(), 2);
        cache.contains_key(key1);
        cache.remove();
        assert!(!cache.contains_key(key1));
        assert!(cache.contains_key(key2));
    }

    #[test]
    fn test_file_data_time_lru_cache_miss() {
        let mut cache = CacheStrategy::new("time_lru");
        let key_small = "files/default/logs/b/2025/04/08/01/1.parquet";
        let key_big = "files/default/logs/b/2099/04/08/02/2.parquet";
        let key_other = "files/default/logs/b/2025/04/08/03/2.parquet";
        cache.insert(key_small.to_string(), 1);
        cache.insert(key_big.to_string(), 2);
        cache.insert(key_other.to_string(), 3);
        cache.contains_key(key_small);
        cache.remove();
        cache.remove();
        assert!(!cache.contains_key(key_small));
        assert!(!cache.contains_key(key_other));
        assert!(cache.contains_key(key_big));
    }

    #[test]
    fn test_file_data_get_file_time() {
        let file = "metrics_results/default/2025/04/08/06/v2_17caf18281f2a17c76a803a9cd59a207_1744091424000000_1744091426789749_1744089728661252.pb";
        let time = get_file_time(file);
        assert_eq!(time, Some(2025040806));

        let file = "results/default/logs/default/16042959487540176184_30_zo_sql_key/1744081170000000_1744081170000000_0_0.json";
        let time = get_file_time(file);
        assert_eq!(time, Some(2025040802));

        let file = "files/default/logs/disk/2022/10/03/10/7315292721030106704.parquet";
        let time = get_file_time(file);
        assert_eq!(time, Some(2022100310));

        let file = "aggregations/default/logs/default/16042959487540176184/1744081170000000_1744081170000000.arrow";
        let time = get_file_time(file);
        assert_eq!(time, Some(2025040802));
    }

    #[test]
    fn test_cache_type_equality_and_copy() {
        let a = CacheType::Disk;
        let b = a;
        assert_eq!(a, b);
        assert_ne!(CacheType::Disk, CacheType::Memory);
        assert_ne!(CacheType::Memory, CacheType::None);
        assert_ne!(CacheType::Disk, CacheType::None);
    }

    #[test]
    fn test_cache_strategy_unknown_defaults_to_lru() {
        let mut lru = CacheStrategy::new("lru");
        let mut unknown = CacheStrategy::new("something_unknown");
        let key = "files/default/logs/b/2025/04/08/06/1.parquet";
        lru.insert(key.to_string(), 10);
        unknown.insert(key.to_string(), 10);
        assert!(lru.contains_key(key));
        assert!(unknown.contains_key(key));
        assert_eq!(lru.len(), unknown.len());
    }

    #[test]
    fn test_cache_strategy_is_empty_and_len() {
        let mut cache = CacheStrategy::new("fifo");
        assert!(cache.is_empty());
        assert_eq!(cache.len(), 0);
        cache.insert(
            "files/default/logs/b/2025/04/08/06/x.parquet".to_string(),
            1,
        );
        assert!(!cache.is_empty());
        assert_eq!(cache.len(), 1);
    }

    #[test]
    fn test_cache_strategy_lru_is_empty_and_len() {
        let mut cache = CacheStrategy::new("lru");
        assert!(cache.is_empty());
        assert_eq!(cache.len(), 0);
        cache.insert(
            "files/default/logs/b/2025/04/08/06/x.parquet".to_string(),
            5,
        );
        assert!(!cache.is_empty());
        assert_eq!(cache.len(), 1);
    }

    #[test]
    fn test_cache_strategy_remove_key_lru() {
        let mut cache = CacheStrategy::new("lru");
        let key = "files/default/logs/b/2025/04/08/06/k.parquet";
        cache.insert(key.to_string(), 42);
        assert!(cache.contains_key(key));
        let removed = cache.remove_key(key);
        assert!(removed.is_some());
        assert_eq!(removed.unwrap().1, 42);
        assert!(!cache.contains_key(key));
    }

    #[test]
    fn test_cache_strategy_remove_key_fifo_empty() {
        let mut cache = CacheStrategy::new("fifo");
        let removed = cache.remove_key("nonexistent");
        assert!(removed.is_none());
    }

    #[test]
    fn test_cache_strategy_remove_key_fifo_missing_key() {
        let mut cache = CacheStrategy::new("fifo");
        cache.insert(
            "files/default/logs/b/2025/04/08/06/a.parquet".to_string(),
            1,
        );
        let removed = cache.remove_key("files/default/logs/b/2025/04/08/06/b.parquet");
        assert!(removed.is_none());
        assert_eq!(cache.len(), 1);
    }

    #[test]
    fn test_cache_strategy_remove_on_empty_returns_none() {
        let mut lru = CacheStrategy::new("lru");
        assert!(lru.remove().is_none());
        let mut fifo = CacheStrategy::new("fifo");
        assert!(fifo.remove().is_none());
        let mut time_lru = CacheStrategy::new("time_lru");
        assert!(time_lru.remove().is_none());
    }

    #[test]
    fn test_get_file_time_unknown_prefix_returns_none() {
        let file = "unknown/default/logs/b/2025/04/08/06/1.parquet";
        assert_eq!(get_file_time(file), None);
    }

    #[test]
    fn test_get_file_time_too_short_path_returns_none() {
        let file = "files/a/b/c";
        assert_eq!(get_file_time(file), None);
    }

    /// Reruns itself in a child process: `disk::init` empties the tmp dir and starts the scan.
    #[tokio::test]
    async fn starting_the_disk_cache_measures_the_cache_dir_for_the_default_limit() {
        let name = "cache::file_data::tests::starting_the_disk_cache_measures_the_cache_dir_for_the_default_limit";
        if std::env::var_os("O2_DISK_CACHE_START_CHILD").is_none() {
            let dir = tempfile::tempdir().unwrap();
            let mut command = std::process::Command::new(std::env::current_exe().unwrap());
            for (name, _) in std::env::vars().filter(|(name, _)| name.starts_with("ZO_")) {
                command.env_remove(name);
            }
            let output = command
                .args(["--exact", name, "--nocapture"])
                .current_dir(dir.path())
                .env("O2_DISK_CACHE_START_CHILD", "1")
                .env("ZO_DATA_DIR", dir.path())
                .output()
                .unwrap();
            let stdout = String::from_utf8_lossy(&output.stdout);
            assert!(
                output.status.success() && stdout.contains("1 passed; 0 failed"),
                "{stdout}\n{}",
                String::from_utf8_lossy(&output.stderr)
            );
            return;
        }
        let before = config::get_config();
        let cached = 64 * 1024 * 1024;
        // sparse: the walk counts these bytes while the disk gives none up
        std::fs::File::create(format!("{}cached", before.common.data_cache_dir))
            .unwrap()
            .set_len(cached as u64)
            .unwrap();
        disk::init().await.unwrap();
        let (buckets_max_size, ..) = disk::stats(disk::FileType::Data).await;
        let default = ((before.limit.disk_free + cached) / 2).min(500 * 1024 * 1024 * 1024);
        let buckets = before.disk_cache.bucket_num;
        assert_eq!(buckets_max_size, default / buckets * buckets);
    }
}
