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
    fs::{File, Metadata, metadata},
    io::{Read, Seek, Write},
    ops::Range,
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};

const SCAN_DIRS_PER_BLOCKING_CHUNK: usize = 4096;

struct ScanCancelGuard(Arc<AtomicBool>);

impl Drop for ScanCancelGuard {
    fn drop(&mut self) {
        self.0.store(true, Ordering::Relaxed);
    }
}

struct ScanState {
    pending_root: Option<PathBuf>,
    stack: Vec<std::fs::ReadDir>,
    files: Vec<String>,
    ext: String,
    batch_size: usize,
    cancelled: Arc<AtomicBool>,
}

impl ScanState {
    fn new(root: PathBuf, ext: String, batch_size: usize, cancelled: Arc<AtomicBool>) -> Self {
        Self {
            pending_root: Some(root),
            stack: Vec::new(),
            // Grow lazily so idle scans over empty directory trees allocate nothing.
            files: Vec::new(),
            ext,
            batch_size,
            cancelled,
        }
    }

    fn scan_chunk(&mut self, max_dirs: usize) -> Result<bool, std::io::Error> {
        if let Some(root) = self.pending_root.take() {
            let Some(root_dir) = open_scan_dir_sync(&root)? else {
                return Ok(true);
            };
            self.stack.push(root_dir);
        }
        let mut dirs_visited = 0usize;
        while let Some(dir) = self.stack.last_mut() {
            if self.cancelled.load(Ordering::Relaxed) {
                self.stack.clear();
                return Ok(true);
            }
            let entry = match dir.next() {
                Some(Ok(entry)) => entry,
                Some(Err(e)) => return Err(e),
                None => {
                    self.stack.pop();
                    dirs_visited += 1;
                    if dirs_visited >= max_dirs {
                        return Ok(false);
                    }
                    continue;
                }
            };
            let path = entry.path();
            if !is_scan_entry_file(&entry, &path) {
                if let Some(child) = open_scan_dir_sync(&path)? {
                    self.stack.push(child);
                }
                continue;
            }
            let path_ext = path
                .extension()
                .and_then(|s| s.to_str())
                .unwrap_or_default();
            if path_ext != self.ext {
                continue;
            }
            let Some(path_str) = path.to_str() else {
                continue;
            };
            self.files.push(path_str.to_string());
            if self.batch_size > 0 && self.files.len() >= self.batch_size {
                return Ok(false);
            }
        }
        Ok(true)
    }
}

#[inline(always)]
pub fn get_file_meta(path: impl AsRef<Path>) -> Result<Metadata, std::io::Error> {
    metadata(path)
}

#[inline(always)]
pub fn get_file_size(path: impl AsRef<Path>) -> Result<u64, std::io::Error> {
    metadata(path).map(|f| f.len())
}

#[inline(always)]
pub fn is_exists(file: &str) -> bool {
    std::fs::metadata(file).is_ok()
}

#[inline(always)]
pub fn get_file_contents(file: &str, range: Option<Range<u64>>) -> Result<Vec<u8>, std::io::Error> {
    let mut file = File::open(file)?;
    let data = if let Some(range) = range {
        if range.start > range.end {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "Invalid range: start > end",
            ));
        }
        let to_read = range.end - range.start;
        let mut buf = Vec::with_capacity(to_read as usize);
        file.seek(std::io::SeekFrom::Start(range.start))?;
        let read = file.take(to_read).read_to_end(&mut buf)?;
        if read != to_read as usize {
            return Err(std::io::Error::new(
                std::io::ErrorKind::UnexpectedEof,
                format!("Expected to read {to_read} bytes, but read {read} bytes"),
            ));
        }
        buf
    } else {
        let mut buf: Vec<u8> = Vec::new();
        file.read_to_end(&mut buf)?;
        buf
    };
    Ok(data)
}

#[inline(always)]
pub fn put_file_contents(file: &str, contents: &[u8]) -> Result<(), std::io::Error> {
    // Create a unique temporary file in the same directory to avoid concurrency issues
    let random_suffix = super::rand::generate_random_string(16);
    let temp_file = format!("{file}_{random_suffix}.tmp");

    // Write to temporary file first
    let mut file_handle = File::create(&temp_file)?;
    file_handle.write_all(contents)?;

    // Atomically rename the temp file to the target file
    // This ensures we either have the old file or the new file, never a partially written file
    std::fs::rename(temp_file, file)?;

    Ok(())
}

#[inline(always)]
pub fn scan_files<P: AsRef<Path>>(
    root: P,
    ext: &str,
    limit: Option<usize>,
) -> Result<Vec<String>, std::io::Error> {
    let limit = limit.unwrap_or_default();
    let mut files = Vec::with_capacity(std::cmp::max(16, limit));
    let dir = std::fs::read_dir(root)?;
    for entry in dir {
        let path = entry?.path();
        if path.is_file() {
            let path_ext = path
                .extension()
                .and_then(|s| s.to_str())
                .unwrap_or_default();
            if path_ext == ext {
                files.push(path.to_str().unwrap().to_string());
                if limit > 0 && files.len() >= limit {
                    return Ok(files);
                }
            }
        } else {
            // Only recurse if we haven't hit the limit yet
            if limit == 0 || files.len() < limit {
                let remaining_limit = if limit > 0 { limit - files.len() } else { 0 };
                let ff = scan_files(path, ext, Some(remaining_limit))?;
                if !ff.is_empty() {
                    files.extend(ff);
                    if limit > 0 && files.len() >= limit {
                        return Ok(files);
                    }
                }
            }
        }
    }
    Ok(files)
}

pub async fn scan_files_with_channel(
    root: &Path,
    ext: &str,
    limit: Option<usize>,
    tx: tokio::sync::mpsc::Sender<Vec<String>>,
) -> Result<(), std::io::Error> {
    let cancelled = Arc::new(AtomicBool::new(false));
    let _cancel_guard = ScanCancelGuard(Arc::clone(&cancelled));
    let mut state = ScanState::new(
        root.to_path_buf(),
        ext.to_string(),
        limit.unwrap_or_default(),
        cancelled,
    );
    loop {
        // Release the blocking worker before awaiting channel send so single-worker pools cannot
        // deadlock.
        let (next_state, step) = tokio::task::spawn_blocking(move || {
            let step = state.scan_chunk(SCAN_DIRS_PER_BLOCKING_CHUNK);
            (state, step)
        })
        .await
        .map_err(|e| std::io::Error::other(e.to_string()))?;
        state = next_state;
        match step {
            Ok(done) => {
                if done || (state.batch_size > 0 && state.files.len() >= state.batch_size) {
                    flush_scan_files(&mut state.files, &tx).await?;
                }
                if done {
                    return Ok(());
                }
            }
            Err(e) => {
                let _ = flush_scan_files(&mut state.files, &tx).await;
                return Err(e);
            }
        }
    }
}

#[cfg(unix)]
pub fn set_permission<P: AsRef<std::path::Path>>(path: P, mode: u32) -> Result<(), std::io::Error> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::create_dir_all(path.as_ref())?;
    std::fs::set_permissions(path.as_ref(), std::fs::Permissions::from_mode(mode))
}

#[cfg(not(unix))]
pub fn set_permission<P: AsRef<std::path::Path>>(
    path: P,
    _mode: u32,
) -> Result<(), std::io::Error> {
    std::fs::create_dir_all(path.as_ref())
}

/// Returns the total size (in bytes) of all files under `dir`, recursively.
/// Returns 0 if the directory does not exist or cannot be read.
pub fn get_dir_size(dir: &str) -> usize {
    let mut total: usize = 0;
    let Ok(entries) = std::fs::read_dir(dir) else {
        return 0;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            total += get_dir_size(path.to_str().unwrap_or(""));
        } else if let Ok(meta) = entry.metadata() {
            total += meta.len() as usize;
        }
    }
    total
}

fn open_scan_dir_sync(path: &Path) -> Result<Option<std::fs::ReadDir>, std::io::Error> {
    match std::fs::read_dir(path) {
        Ok(dir) => Ok(Some(dir)),
        // Upload workers drop emptied directories while this scan is running.
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(std::io::Error::other(format!(
            "Error reading directory: {}, err: {e}",
            path.display(),
        ))),
    }
}

fn is_scan_entry_file(entry: &std::fs::DirEntry, path: &Path) -> bool {
    match entry.file_type() {
        Ok(ft) if ft.is_symlink() => std::fs::metadata(path).is_ok_and(|meta| meta.is_file()),
        Ok(ft) => ft.is_file(),
        Err(_) => false,
    }
}

async fn flush_scan_files(
    files: &mut Vec<String>,
    tx: &tokio::sync::mpsc::Sender<Vec<String>>,
) -> Result<(), std::io::Error> {
    if !files.is_empty() {
        tx.send(std::mem::take(files))
            .await
            .map_err(|e| std::io::Error::other(e.to_string()))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::fs;

    use tempfile::TempDir;

    use super::*;

    #[test]
    fn test_scan_files() {
        let content = b"Some Text";
        let file_name = "sample.parquet";
        let dir_name = "./scan_dir/";
        std::fs::create_dir(dir_name).unwrap();

        let file_name = dir_name.to_string() + file_name;
        put_file_contents(&file_name, content).unwrap();
        assert_eq!(get_file_contents(&file_name, None).unwrap(), content);
        assert!(get_file_meta(&file_name).unwrap().is_file());
        assert!(
            !scan_files("./scan_dir/", "parquet", None)
                .unwrap()
                .is_empty()
        );

        std::fs::remove_file(&file_name).unwrap();
        std::fs::remove_dir(dir_name).unwrap();
    }

    #[test]
    fn test_get_file_contents_with_range() {
        let content = b"Hello World";
        let file_name = "range_test.txt";

        put_file_contents(file_name, content).unwrap();

        // Test valid range
        assert_eq!(get_file_contents(file_name, Some(0..5)).unwrap(), b"Hello");

        // Test invalid range should error
        assert!(get_file_contents(file_name, Some(3..5)).is_ok());

        // Test out of bounds should error
        assert!(get_file_contents(file_name, Some(0..100)).is_err());

        std::fs::remove_file(file_name).unwrap();
    }

    // Additional comprehensive tests for better coverage
    #[test]
    fn test_file_metadata_functions() {
        let temp_dir = TempDir::new().unwrap();
        let file_path = temp_dir.path().join("test_file.txt");
        let content = b"Test content for metadata";

        // Create test file
        fs::write(&file_path, content).unwrap();

        // Test get_file_meta
        let metadata = get_file_meta(&file_path).unwrap();
        assert!(metadata.is_file());
        assert_eq!(metadata.len(), content.len() as u64);

        // Test get_file_size
        let size = get_file_size(&file_path).unwrap();
        assert_eq!(size, content.len() as u64);

        // Test is_exists
        assert!(is_exists(file_path.to_str().unwrap()));

        // Test non-existent file
        let non_existent = temp_dir.path().join("non_existent.txt");
        assert!(!is_exists(non_existent.to_str().unwrap()));
        assert!(get_file_meta(&non_existent).is_err());
        assert!(get_file_size(&non_existent).is_err());
    }

    #[test]
    fn test_put_file_contents_atomic_write() {
        let temp_dir = TempDir::new().unwrap();
        let file_path = temp_dir.path().join("atomic_test.txt");
        let content = b"Atomic write test content";

        // Test atomic write
        put_file_contents(file_path.to_str().unwrap(), content).unwrap();

        // Verify content was written correctly
        let read_content = fs::read(&file_path).unwrap();
        assert_eq!(&read_content, content);

        // Test overwriting existing file
        let new_content = b"New content after overwrite";
        put_file_contents(file_path.to_str().unwrap(), new_content).unwrap();

        let read_content = fs::read(&file_path).unwrap();
        assert_eq!(&read_content, new_content);
    }

    #[test]
    fn test_scan_files_with_limit() {
        let temp_dir = TempDir::new().unwrap();

        // Create multiple test files
        for i in 0..3 {
            let file_path = temp_dir.path().join(format!("test_{}.txt", i));
            fs::write(file_path, format!("Content {}", i)).unwrap();
        }

        // Test scanning without limit
        let all_files = scan_files(temp_dir.path(), "txt", None).unwrap();
        assert_eq!(all_files.len(), 3);

        // Test scanning with limit
        let limited_files = scan_files(temp_dir.path(), "txt", Some(2)).unwrap();
        assert_eq!(limited_files.len(), 2);

        // Test scanning with zero limit - this should return all files since limit 0 means no limit
        let zero_files = scan_files(temp_dir.path(), "txt", Some(0)).unwrap();
        assert_eq!(zero_files.len(), 3);
    }

    #[test]
    fn test_scan_files_recursive() {
        let temp_dir = TempDir::new().unwrap();

        // Create nested directory structure
        let sub_dir = temp_dir.path().join("subdir");
        fs::create_dir(&sub_dir).unwrap();

        // Create files in root and subdir
        let root_file = temp_dir.path().join("root.txt");
        let sub_file = sub_dir.join("sub.txt");

        fs::write(root_file, "root content").unwrap();
        fs::write(sub_file, "sub content").unwrap();

        // Test recursive scanning
        let all_files = scan_files(temp_dir.path(), "txt", None).unwrap();
        assert_eq!(all_files.len(), 2);

        // Verify both files are found
        let file_names: Vec<_> = all_files
            .iter()
            .map(|f| {
                std::path::Path::new(f)
                    .file_name()
                    .unwrap()
                    .to_str()
                    .unwrap()
            })
            .collect();
        assert!(file_names.contains(&"root.txt"));
        assert!(file_names.contains(&"sub.txt"));
    }

    #[test]
    fn test_scan_files_extension_filtering() {
        let temp_dir = TempDir::new().unwrap();

        // Create files with different extensions
        let txt_file = temp_dir.path().join("test.txt");
        let json_file = temp_dir.path().join("test.json");
        let parquet_file = temp_dir.path().join("test.parquet");

        fs::write(txt_file, "txt content").unwrap();
        fs::write(json_file, "json content").unwrap();
        fs::write(parquet_file, "parquet content").unwrap();

        // Test filtering by txt extension
        let txt_files = scan_files(temp_dir.path(), "txt", None).unwrap();
        assert_eq!(txt_files.len(), 1);
        assert!(txt_files[0].ends_with("test.txt"));

        // Test filtering by json extension
        let json_files = scan_files(temp_dir.path(), "json", None).unwrap();
        assert_eq!(json_files.len(), 1);
        assert!(json_files[0].ends_with("test.json"));

        // Test filtering by non-existent extension
        let non_existent_files = scan_files(temp_dir.path(), "xyz", None).unwrap();
        assert_eq!(non_existent_files.len(), 0);
    }

    #[test]
    fn test_get_file_contents_edge_cases() {
        let temp_dir = TempDir::new().unwrap();
        let file_path = temp_dir.path().join("edge_case.txt");
        let content = b"Edge case content for testing";

        fs::write(&file_path, content).unwrap();

        // Test reading entire file
        let full_content = get_file_contents(file_path.to_str().unwrap(), None).unwrap();
        assert_eq!(full_content, content);

        // Test reading with exact range
        let range_content =
            get_file_contents(file_path.to_str().unwrap(), Some(0..content.len() as u64)).unwrap();
        assert_eq!(range_content, content);

        // Test reading with partial range (5..10 gives "case " with space)
        let partial_content = get_file_contents(file_path.to_str().unwrap(), Some(5..10)).unwrap();
        assert_eq!(partial_content, b"case ");

        // Test reading with zero-length range
        let zero_content = get_file_contents(file_path.to_str().unwrap(), Some(5..5)).unwrap();
        assert_eq!(zero_content, b"");

        // Test reading with range starting at end
        let end_content = get_file_contents(
            file_path.to_str().unwrap(),
            Some(content.len() as u64..content.len() as u64),
        )
        .unwrap();
        assert_eq!(end_content, b"");
    }

    #[tokio::test]
    async fn test_scan_files_with_channel_missing_dir_is_empty() {
        let temp_dir = TempDir::new().unwrap();
        let (tx, mut rx) = tokio::sync::mpsc::channel(1);
        scan_files_with_channel(&temp_dir.path().join("gone"), "parquet", None, tx)
            .await
            .unwrap();
        assert!(rx.recv().await.is_none());
    }

    #[tokio::test]
    async fn test_scan_files_with_channel_nested_empty_and_chunked_batches() {
        let temp_dir = TempDir::new().unwrap();
        let empty_nested = temp_dir.path().join("org1/logs/empty/2026/01/01/00");
        let dir_a = temp_dir.path().join("org1/logs/stream_a/2026/01/01/01");
        let dir_b = temp_dir.path().join("org1/logs/stream_b/2026/01/01/02");
        fs::create_dir_all(&empty_nested).unwrap();
        fs::create_dir_all(&dir_a).unwrap();
        fs::create_dir_all(&dir_b).unwrap();

        for i in 0..3 {
            fs::write(dir_a.join(format!("a_{i}.parquet")), b"p").unwrap();
        }
        fs::write(dir_a.join("ignored.json"), b"j").unwrap();
        for i in 0..2 {
            fs::write(dir_b.join(format!("b_{i}.parquet")), b"p").unwrap();
        }

        let (tx, mut rx) = tokio::sync::mpsc::channel(1);
        let root = temp_dir.path().to_path_buf();
        let producer =
            tokio::spawn(
                async move { scan_files_with_channel(&root, "parquet", Some(2), tx).await },
            );

        let mut batches = Vec::new();
        while let Some(batch) = rx.recv().await {
            batches.push(batch);
        }
        producer.await.unwrap().unwrap();

        let sizes: Vec<usize> = batches.iter().map(Vec::len).collect();
        assert_eq!(sizes, vec![2, 2, 1]);
        let mut found: Vec<String> = batches
            .into_iter()
            .flatten()
            .map(|p| {
                Path::new(&p)
                    .file_name()
                    .unwrap()
                    .to_str()
                    .unwrap()
                    .to_string()
            })
            .collect();
        found.sort();
        assert_eq!(
            found,
            vec![
                "a_0.parquet",
                "a_1.parquet",
                "a_2.parquet",
                "b_0.parquet",
                "b_1.parquet",
            ]
        );
    }

    #[tokio::test]
    async fn test_scan_files_with_channel_empty_nested_dirs_sends_nothing() {
        let temp_dir = TempDir::new().unwrap();
        fs::create_dir_all(temp_dir.path().join("a/b/c")).unwrap();
        fs::create_dir_all(temp_dir.path().join("d/e")).unwrap();

        let (tx, mut rx) = tokio::sync::mpsc::channel(1);
        scan_files_with_channel(temp_dir.path(), "parquet", Some(10_000), tx)
            .await
            .unwrap();
        assert!(rx.recv().await.is_none());
    }

    #[test]
    fn test_scan_files_with_channel_no_deadlock_with_single_blocking_worker() {
        let temp_dir = TempDir::new().unwrap();
        for i in 0..4 {
            fs::write(temp_dir.path().join(format!("f_{i}.parquet")), b"p").unwrap();
        }

        let rt = tokio::runtime::Builder::new_current_thread()
            .max_blocking_threads(1)
            .enable_all()
            .build()
            .unwrap();

        rt.block_on(async {
            let (tx, mut rx) = tokio::sync::mpsc::channel(1);
            let root = temp_dir.path().to_path_buf();
            let producer = tokio::spawn(async move {
                scan_files_with_channel(&root, "parquet", Some(1), tx).await
            });

            let mut count = 0usize;
            while let Some(batch) =
                tokio::time::timeout(std::time::Duration::from_secs(5), rx.recv())
                    .await
                    .expect("scan_files_with_channel deadlocked")
            {
                assert_eq!(batch.len(), 1);
                tokio::fs::metadata(&batch[0]).await.unwrap();
                count += batch.len();
            }
            producer.await.unwrap().unwrap();
            assert_eq!(count, 4);
        });
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn test_scan_files_with_channel_flushes_valid_files_before_read_dir_error() {
        use std::os::unix::fs::PermissionsExt;

        let temp_dir = TempDir::new().unwrap();
        let dir_a = temp_dir.path().join("dir_a");
        let dir_b = temp_dir.path().join("dir_b");
        fs::create_dir(&dir_a).unwrap();
        fs::create_dir(&dir_b).unwrap();
        for dir in [&dir_a, &dir_b] {
            for i in 0..7 {
                fs::write(dir.join(format!("good_{i}.parquet")), b"p").unwrap();
            }
        }

        let (tx, mut rx) = tokio::sync::mpsc::channel(1);
        let root = temp_dir.path().to_path_buf();
        let producer =
            tokio::spawn(
                async move { scan_files_with_channel(&root, "parquet", Some(2), tx).await },
            );

        // Channel cap 1 + 7 files keeps producer inside first_dir before reading second_dir.
        let first_batch = rx.recv().await.expect("first batch");
        let first_dir = Path::new(&first_batch[0]).parent().unwrap().to_path_buf();
        let second_dir = if first_dir == dir_a { dir_b } else { dir_a };

        fs::set_permissions(&second_dir, fs::Permissions::from_mode(0o000)).unwrap();
        // Root bypasses mode 000; swap in a Unix socket so read_dir still fails with ENOTDIR.
        let _sock = fs::read_dir(&second_dir).ok().map(|_| {
            fs::remove_dir_all(&second_dir).unwrap();
            std::os::unix::net::UnixListener::bind(&second_dir).unwrap()
        });

        let mut found = first_batch;
        while let Some(batch) = rx.recv().await {
            found.extend(batch);
        }
        let res = producer.await.unwrap();
        let _ = fs::set_permissions(&second_dir, fs::Permissions::from_mode(0o755));

        assert!(res.is_err());
        found.sort();
        let mut expected: Vec<String> = (0..7)
            .map(|i| {
                first_dir
                    .join(format!("good_{i}.parquet"))
                    .to_str()
                    .unwrap()
                    .to_string()
            })
            .collect();
        expected.sort();
        assert_eq!(found, expected);
    }

    #[test]
    fn test_scan_state_resumes_across_multiple_chunks() {
        let temp_dir = TempDir::new().unwrap();
        let mut expected = Vec::new();
        for i in 0..6 {
            let sub = temp_dir.path().join(format!("dir_{i}"));
            fs::create_dir(&sub).unwrap();
            let file = sub.join(format!("part_{i}.parquet"));
            fs::write(&file, b"p").unwrap();
            expected.push(file.to_str().unwrap().to_string());
        }
        let cancelled = Arc::new(AtomicBool::new(false));
        let mut state = ScanState::new(
            temp_dir.path().to_path_buf(),
            "parquet".to_string(),
            0,
            cancelled,
        );
        let mut chunks = 0usize;
        loop {
            chunks += 1;
            if state.scan_chunk(2).unwrap() {
                break;
            }
        }
        assert!(chunks >= 3);
        state.files.sort();
        expected.sort();
        assert_eq!(state.files, expected);
    }

    #[test]
    fn test_scan_state_stops_when_cancelled() {
        let temp_dir = TempDir::new().unwrap();
        for i in 0..4 {
            fs::write(temp_dir.path().join(format!("f_{i}.parquet")), b"p").unwrap();
        }
        let cancelled = Arc::new(AtomicBool::new(false));
        let guard = ScanCancelGuard(Arc::clone(&cancelled));
        let mut state = ScanState::new(
            temp_dir.path().to_path_buf(),
            "parquet".to_string(),
            1,
            cancelled,
        );
        assert!(!state.scan_chunk(4096).unwrap());
        drop(guard);
        assert!(state.scan_chunk(4096).unwrap());
        assert!(state.stack.is_empty());
    }

    #[test]
    fn test_file_operations_error_handling() {
        // Test reading non-existent file
        let result = get_file_contents("non_existent_file.txt", None);
        assert!(result.is_err());

        // Test reading file with invalid range
        let temp_dir = TempDir::new().unwrap();
        let file_path = temp_dir.path().join("test.txt");
        fs::write(&file_path, b"test").unwrap();

        // Test range extending beyond file size
        let result = get_file_contents(file_path.to_str().unwrap(), Some(0..100));
        assert!(result.is_err());

        // Test range where start > end (this should not cause overflow)
        let start = 5;
        let end = 3;
        let result = get_file_contents(file_path.to_str().unwrap(), Some(start..end));
        assert!(result.is_err());
    }

    #[test]
    fn test_scan_files_empty_directory() {
        let temp_dir = TempDir::new().unwrap();

        // Test scanning empty directory
        let files = scan_files(temp_dir.path(), "txt", None).unwrap();
        assert_eq!(files.len(), 0);

        // Test scanning with limit on empty directory
        let files = scan_files(temp_dir.path(), "txt", Some(10)).unwrap();
        assert_eq!(files.len(), 0);
    }

    #[test]
    fn test_scan_files_symlink_handling() {
        let temp_dir = TempDir::new().unwrap();

        // Create a regular file
        let target_file = temp_dir.path().join("target.txt");
        fs::write(&target_file, "target content").unwrap();

        // Create a symlink (this test will be skipped on Windows)
        #[cfg(unix)]
        {
            use std::os::unix::fs;
            let symlink_file = temp_dir.path().join("symlink.txt");
            fs::symlink(&target_file, &symlink_file).unwrap();

            // Test that symlinks are followed
            let files = scan_files(temp_dir.path(), "txt", None).unwrap();
            assert_eq!(files.len(), 2); // Both target and symlink

            // Verify symlink is included
            let has_symlink = files.iter().any(|f| f.ends_with("symlink.txt"));
            assert!(has_symlink);
        }
    }
}
