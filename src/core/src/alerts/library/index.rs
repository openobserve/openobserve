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

//! The published Alert Library, indexed once per node: the manifest, each alert file and the
//! needs derived from it, refreshed on the manifest ETag.

use std::{
    collections::HashMap,
    sync::{Arc, LazyLock},
    time::{Duration, Instant},
};

use futures::StreamExt;
use serde::Deserialize;
use serde_json::Value;
use tokio::sync::Mutex;

use super::needs::{self, Needs};

/// The manifest `format_version` major this server reads, as the web gallery does.
pub const SUPPORTED_MANIFEST_MAJOR: u64 = 1;
const FETCH_TIMEOUT: Duration = Duration::from_secs(15);
const CONCURRENT_FETCHES: usize = 16;
// A failed refresh is retried this soon rather than on every request.
const RETRY_AFTER: Duration = Duration::from_secs(60);

static LIBRARY: LazyLock<Library> = LazyLock::new(Library::default);

/// One manifest entry, as `generate_manifest.py` in the library repo emits it.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
pub struct ManifestEntry {
    pub id: String,
    pub name: String,
    pub pack: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub severity: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub stream: String,
    pub stream_type: String,
    #[serde(default)]
    pub query_type: String,
    #[serde(default)]
    pub alert_type: Option<String>,
    pub path: String,
    #[serde(default)]
    pub content_hash: String,
    #[serde(default)]
    pub docs_url: Option<String>,
}

#[derive(Debug, Deserialize)]
struct Manifest {
    format_version: String,
    #[serde(default)]
    alerts: Vec<ManifestEntry>,
    #[serde(default)]
    anomaly_alerts: Vec<ManifestEntry>,
}

#[derive(Clone, Debug)]
pub struct IndexedEntry {
    pub entry: ManifestEntry,
    pub anomaly: bool,
    pub needs: Needs,
    pub patterns: Vec<regex::Regex>,
    pub file: Value,
}

impl IndexedEntry {
    pub fn new(entry: ManifestEntry, anomaly: bool, file: Value) -> Self {
        let needs = needs::derive(&file, config::TIMESTAMP_COL_NAME);
        let patterns = needs
            .name_patterns
            .iter()
            .filter_map(|p| regex::Regex::new(&format!("^(?:{p})$")).ok())
            .collect();
        Self {
            entry,
            anomaly,
            needs,
            patterns,
            file,
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct LibraryIndex {
    pub version: String,
    pub entries: Vec<IndexedEntry>,
}

#[derive(Clone, Debug)]
pub enum IndexState {
    Ready(Arc<LibraryIndex>),
    Unavailable,
    UnsupportedFormat,
}

/// The cache is only locked to read or swap it; `refreshing` is held across the downloads.
#[derive(Default)]
struct Library {
    cache: Mutex<Cache>,
    refreshing: Mutex<()>,
}

#[derive(Default)]
struct Cache {
    index: Option<Arc<LibraryIndex>>,
    etag: Option<String>,
    unsupported: bool,
    checked_at: Option<Instant>,
    next_check: Duration,
    files: HashMap<String, Value>,
    // Some entry's file failed to download; the next refresh refetches the manifest.
    incomplete: bool,
}

enum Fetched {
    NotModified,
    Manifest { body: Manifest, etag: String },
}

impl Cache {
    fn is_due(&self) -> bool {
        self.checked_at
            .is_none_or(|at| at.elapsed() >= self.next_check)
    }

    fn state(&self) -> IndexState {
        match (&self.index, self.unsupported) {
            (_, true) => IndexState::UnsupportedFormat,
            (Some(index), false) => IndexState::Ready(index.clone()),
            (None, false) => IndexState::Unavailable,
        }
    }
}

/// The current index. Only a node that never tried to load one waits for the download; later
/// refreshes run in the background, so a slow or unreachable library never holds a request.
pub async fn current() -> IndexState {
    current_of(&LIBRARY, library_base()).await
}

async fn current_of(library: &'static Library, base: String) -> IndexState {
    let (due, tried) = {
        let cache = library.cache.lock().await;
        (cache.is_due(), cache.checked_at.is_some())
    };
    if !tried {
        let _running = library.refreshing.lock().await;
        refresh(library, &base).await;
    } else if due && let Ok(running) = library.refreshing.try_lock() {
        tokio::spawn(async move {
            let _running = running;
            refresh(library, &base).await;
        });
    }
    library.cache.lock().await.state()
}

/// Reloads the index when it is due; the caller holds `refreshing`.
async fn refresh(library: &Library, base: &str) {
    let (etag, mut files) = {
        let cache = library.cache.lock().await;
        if !cache.is_due() {
            return;
        }
        let etag = cache.etag.clone().filter(|_| !cache.incomplete);
        (etag, cache.files.clone())
    };
    let interval = Duration::from_secs(
        config::get_config()
            .common
            .alert_library_sync_interval_secs
            .max(60),
    );
    let loaded = load(base, etag.as_deref(), &mut files).await;
    let mut cache = library.cache.lock().await;
    cache.checked_at = Some(Instant::now());
    cache.next_check = interval;
    match loaded {
        Ok(None) => {}
        Ok(Some(loaded)) => {
            cache.unsupported = loaded.index.is_none();
            if let Some((index, complete)) = loaded.index {
                cache.index = Some(Arc::new(index));
                cache.incomplete = !complete;
                cache.files = files;
            }
            cache.etag = Some(loaded.etag);
        }
        Err(e) => {
            // A stale index keeps answering; only a node that never loaded one is unavailable.
            log::warn!("[ALERT LIBRARY] manifest fetch from {base} failed: {e}");
            cache.next_check = RETRY_AFTER;
        }
    }
}

struct Loaded {
    etag: String,
    /// The index and whether every file downloaded; none for a manifest this server cannot read.
    index: Option<(LibraryIndex, bool)>,
}

/// Downloads the manifest and its new files; none when the manifest did not change.
async fn load(
    base: &str,
    etag: Option<&str>,
    files: &mut HashMap<String, Value>,
) -> anyhow::Result<Option<Loaded>> {
    let client = reqwest::Client::builder().timeout(FETCH_TIMEOUT).build()?;
    let (body, etag) = match fetch_manifest(&client, base, etag).await? {
        Fetched::NotModified => return Ok(None),
        Fetched::Manifest { body, etag } => (body, etag),
    };
    let index = if is_supported(&body.format_version) {
        Some(build(&client, base, body, etag.clone(), files).await)
    } else {
        None
    };
    Ok(Some(Loaded { etag, index }))
}

fn library_base() -> String {
    let base = config::get_config().common.alert_library_url.clone();
    if base.ends_with('/') {
        base
    } else {
        format!("{base}/")
    }
}

/// True when this server can read a manifest of `format_version`.
pub fn is_supported(format_version: &str) -> bool {
    format_version
        .split('.')
        .next()
        .and_then(|major| major.parse::<u64>().ok())
        == Some(SUPPORTED_MANIFEST_MAJOR)
}

async fn fetch_manifest(
    client: &reqwest::Client,
    base: &str,
    etag: Option<&str>,
) -> anyhow::Result<Fetched> {
    let mut request = client.get(format!("{base}manifest.json"));
    if let Some(etag) = etag {
        request = request.header(reqwest::header::IF_NONE_MATCH, etag);
    }
    let response = request.send().await?;
    if response.status() == reqwest::StatusCode::NOT_MODIFIED {
        return Ok(Fetched::NotModified);
    }
    let response = response.error_for_status()?;
    let header_etag = response
        .headers()
        .get(reqwest::header::ETAG)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let bytes = response.bytes().await?;
    let etag = header_etag
        .unwrap_or_else(|| format!("{:x}", md5::compute(&bytes)))
        .to_string();
    Ok(Fetched::Manifest {
        body: serde_json::from_slice(&bytes)?,
        etag,
    })
}

/// Indexes every entry, fetching only the files whose `content_hash` is new.
async fn build(
    client: &reqwest::Client,
    base: &str,
    manifest: Manifest,
    etag: String,
    files: &mut HashMap<String, Value>,
) -> (LibraryIndex, bool) {
    let entries: Vec<(ManifestEntry, bool)> = manifest
        .alerts
        .into_iter()
        .map(|e| (e, false))
        .chain(manifest.anomaly_alerts.into_iter().map(|e| (e, true)))
        .collect();
    // Owned futures: a stream closure borrowing the client fails the handler's Send bound.
    let jobs: Vec<_> = entries
        .iter()
        .map(|(e, _)| (file_key(e), format!("{base}{}", e.path)))
        .filter(|(key, _)| !files.contains_key(key))
        .map(|(key, url)| {
            let client = client.clone();
            async move { (key, fetch_file(&client, &url).await) }
        })
        .collect();
    let fetched: Vec<(String, Option<Value>)> = futures::stream::iter(jobs)
        .buffer_unordered(CONCURRENT_FETCHES)
        .collect()
        .await;
    for (key, file) in fetched {
        if let Some(file) = file {
            files.insert(key, file);
        }
    }
    let keys: std::collections::HashSet<String> =
        entries.iter().map(|(e, _)| file_key(e)).collect();
    files.retain(|k, _| keys.contains(k));
    let total = entries.len();
    let entries: Vec<_> = entries
        .into_iter()
        .filter_map(|(entry, anomaly)| {
            let file = files.get(&file_key(&entry))?.clone();
            Some(IndexedEntry::new(entry, anomaly, file))
        })
        .collect();
    let complete = entries.len() == total;
    let index = LibraryIndex {
        version: etag.trim_matches('"').to_string(),
        entries,
    };
    (index, complete)
}

fn file_key(entry: &ManifestEntry) -> String {
    format!("{}@{}", entry.path, entry.content_hash)
}

async fn fetch_file(client: &reqwest::Client, url: &str) -> Option<Value> {
    let response = client.get(url).send().await.ok()?;
    response.error_for_status().ok()?.json().await.ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_supported_major_is_read() {
        let cases = [("1.1.0", true), ("1", true), ("2.0.0", false), ("x", false)];
        for (version, supported) in cases {
            assert_eq!(is_supported(version), supported, "{version}");
        }
    }

    #[tokio::test]
    async fn a_hanging_library_never_holds_a_request_once_tried() {
        // Accepts connections and never answers, as an unreachable bucket behind a proxy does.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}/", listener.local_addr().unwrap());
        let tried = |index: Option<Arc<LibraryIndex>>| -> &'static Library {
            Box::leak(Box::new(Library {
                cache: Mutex::new(Cache {
                    index,
                    checked_at: Some(Instant::now()),
                    ..Default::default()
                }),
                ..Default::default()
            }))
        };
        let loaded = tried(Some(Arc::new(LibraryIndex::default())));
        let empty = tried(None);
        for _ in 0..2 {
            let answers = async {
                (
                    current_of(loaded, base.clone()).await,
                    current_of(empty, base.clone()).await,
                )
            };
            let (stale, none) = tokio::time::timeout(Duration::from_secs(2), answers)
                .await
                .expect("a due refresh runs behind the answer");
            assert!(matches!(stale, IndexState::Ready(_)));
            assert!(matches!(none, IndexState::Unavailable));
        }
        assert!(loaded.refreshing.try_lock().is_err(), "one refresh runs");
    }

    #[tokio::test]
    async fn the_first_load_is_waited_for_and_a_failed_one_retries_later() {
        let library: &'static Library = Box::leak(Box::default());
        let base = "http://127.0.0.1:1/".to_string();
        assert!(matches!(
            current_of(library, base).await,
            IndexState::Unavailable
        ));
        let cache = library.cache.lock().await;
        assert!(cache.checked_at.is_some());
        assert_eq!(cache.next_check, RETRY_AFTER);
    }

    #[tokio::test]
    async fn a_build_with_a_failed_file_is_incomplete() {
        let entry = ManifestEntry {
            id: "a".into(),
            path: "a.json".into(),
            ..Default::default()
        };
        let manifest = Manifest {
            format_version: "1.0.0".into(),
            alerts: vec![entry],
            anomaly_alerts: vec![],
        };
        let client = reqwest::Client::new();
        let mut files = HashMap::new();
        let (index, complete) = build(
            &client,
            "http://127.0.0.1:1/",
            manifest,
            "e".into(),
            &mut files,
        )
        .await;
        assert!(index.entries.is_empty());
        assert!(!complete);
    }
}
