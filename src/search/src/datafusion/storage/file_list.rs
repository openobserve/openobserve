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

use std::sync::LazyLock as Lazy;

use chrono::{TimeZone, Utc};
use config::meta::stream::{FileKey, FileSelection};
use hashbrown::HashMap;
use object_store::ObjectMeta;
use parking_lot::RwLock;

use super::{ACCOUNT_SEPARATOR, TRACE_ID_SEPARATOR};

type ScanSelectionMap = HashMap<String, FileSelection>;

static FILES: Lazy<RwLock<HashMap<String, Vec<ObjectMeta>>>> = Lazy::new(Default::default);
static SCAN_SELECTIONS: Lazy<RwLock<HashMap<String, ScanSelectionMap>>> =
    Lazy::new(Default::default);

pub fn get(trace_id: &str) -> Result<Vec<ObjectMeta>, anyhow::Error> {
    let data = match FILES.read().get(trace_id) {
        Some(data) => data.clone(),
        None => return Err(anyhow::anyhow!("trace_id not found: {}", trace_id)),
    };
    Ok(data)
}

/// Registers `files` under `key`, which must start with the trace id so `clear` removes it.
pub async fn set(key: &str, files: Vec<FileKey>) {
    let mut values = Vec::with_capacity(files.len());
    let mut scan_selections = HashMap::new();
    for file in files {
        let modified = Utc.timestamp_nanos(file.meta.max_ts * 1000);
        let file_name = if file.account.is_empty() {
            format!("/{}/{}/{}", key, TRACE_ID_SEPARATOR, file.key)
        } else {
            format!(
                "/{}/{}/{}/{}/{}",
                key, TRACE_ID_SEPARATOR, file.account, ACCOUNT_SEPARATOR, file.key
            )
        };
        values.push(ObjectMeta {
            location: file_name.into(),
            last_modified: modified,
            size: file.meta.compressed_size as u64,
            e_tag: None,
            version: None,
        });
        if let Some(selection) = file.selection {
            scan_selections.insert(file.key, selection);
        }
    }
    FILES.write().insert(key.to_string(), values);
    SCAN_SELECTIONS
        .write()
        .insert(key.to_string(), scan_selections);
}

pub fn clear(trace_id: &str) {
    // Remove all files for the given trace_id
    let r = FILES.read();
    let keys = r
        .keys()
        .filter(|x| x.starts_with(trace_id))
        .cloned()
        .collect::<Vec<_>>();
    drop(r);
    let mut w = FILES.write();
    for key in keys.iter() {
        w.remove(key);
    }
    w.shrink_to_fit();
    drop(w);

    // Remove all scan selections for the given trace_id
    // here we can reuse the keys, because they are the same
    let mut w = SCAN_SELECTIONS.write();
    for key in keys.iter() {
        w.remove(key);
    }
    w.shrink_to_fit();
    drop(w);
}

/// Look up the selection registered by [`set`] for an object location of the
/// form `{trace_key}/$$/[{account}/::/]{file.key}`.
pub fn get_scan_selection(file_key: &str) -> Option<FileSelection> {
    let (trace_id, filename) = file_key.split_once("/$$/")?;
    // `set` keys selections by the bare `file.key`; strip the account prefix
    // it inserts into the object location for multi-account storage
    let filename = filename
        .split_once("/::/")
        .map_or(filename, |(_, filename)| filename);
    let r = SCAN_SELECTIONS.read();
    let data = r.get(trace_id)?;
    data.get(filename).cloned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_get_nonexistent_trace_id_returns_error() {
        let result = get("nonexistent_trace_xyz_file_list_12345");
        assert!(result.is_err());
        assert!(
            result
                .unwrap_err()
                .to_string()
                .contains("trace_id not found")
        );
    }

    #[test]
    fn test_get_scan_selection_nonexistent_returns_none() {
        let result = get_scan_selection("nonexistent_trace_file_list/$$/filename.parquet");
        assert!(result.is_none());
    }

    #[test]
    fn test_get_scan_selection_no_separator_returns_none() {
        let result = get_scan_selection("no-separator-here");
        assert!(result.is_none());
    }

    /// The selection must be found through the object location `set` builds,
    /// both without and with a storage account prefix.
    #[tokio::test]
    async fn test_get_scan_selection_round_trip_with_account() {
        let trace_id = "trace_scan_selection_round_trip";
        let mut plain = FileKey::from_file_name("files/org/logs/s/2024/01/01/00/plain.parquet");
        plain.with_selection(FileSelection::RowRanges(std::sync::Arc::new(vec![
            1..2,
            4..5,
        ])));
        let mut multi = FileKey::from_file_name("files/org/logs/s/2024/01/01/00/multi.parquet");
        multi.account = "acct".to_string();
        multi.with_selection(FileSelection::RowRanges(std::sync::Arc::new(vec![
            2..3,
            6..7,
        ])));
        let key = format!("{trace_id}/schema=schema");
        set(&key, vec![plain, multi]).await;

        let locations: Vec<String> = get(&key)
            .unwrap()
            .into_iter()
            .map(|m| m.location.to_string())
            .collect();
        assert_eq!(locations.len(), 2);
        for location in &locations {
            let selection = get_scan_selection(location)
                .unwrap_or_else(|| panic!("no selection for {location}"));
            let expected = if location.contains("/acct/::/") {
                vec![2..3, 6..7]
            } else {
                assert!(!location.contains("::"));
                vec![1..2, 4..5]
            };
            assert_eq!(
                selection,
                FileSelection::RowRanges(std::sync::Arc::new(expected))
            );
        }
        clear(trace_id);
    }
}
