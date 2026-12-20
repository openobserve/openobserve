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

use std::sync::Arc;

use parking_lot::Mutex;

use super::files::remove_query_local_files;

/// How a slice that runs the query keeps its window state.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WindowFile {
    /// A complete, settled window that later queries may read.
    Durable {
        /// A later slice of this search reads it, so it is kept even when it cannot be durable.
        read_later: bool,
    },
    /// Read only by later slices of the same search.
    QueryLocal,
    /// No later slice reads it, so it is not written.
    Skip,
}

impl WindowFile {
    /// The window kept when a remote node returned only part of its data.
    pub fn without_remote_data(self) -> Self {
        match self {
            Self::Durable { read_later: true } => Self::QueryLocal,
            Self::Durable { read_later: false } => Self::Skip,
            other => other,
        }
    }

    /// A later slice of this search reads the window.
    pub fn read_later(self) -> bool {
        match self {
            Self::Durable { read_later } => read_later,
            Self::QueryLocal => true,
            Self::Skip => false,
        }
    }
}

/// Where a streaming aggregation slice gets its window state.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SliceSource {
    /// A complete cache hit served by these window files.
    Cached(Vec<String>),
    /// The slice runs the query and keeps its window as given.
    Run(WindowFile),
}

/// One streaming aggregation search: its cache directory and the windows its slices produced.
/// The last holder to drop it deletes the query-local windows, even a slice still finishing.
#[derive(Debug)]
pub struct StreamingAggsState {
    pub id: String,
    /// The cache directory under the aggregations root, keyed by the query.
    pub cache_dir: String,
    /// Search-time redaction the cache key was built with; every slice must still match it.
    pub redaction_digest: Option<String>,
    /// The search refreshes the cache, so a window file that exists is written again.
    pub overwrite_cache: bool,
    files: Mutex<Files>,
}

impl StreamingAggsState {
    pub fn new(
        id: String,
        cache_dir: String,
        redaction_digest: Option<String>,
        overwrite_cache: bool,
    ) -> Self {
        Self {
            id,
            cache_dir,
            redaction_digest,
            overwrite_cache,
            files: Mutex::new(Files::default()),
        }
    }

    /// Every window file read or written by the slices so far.
    pub fn files(&self) -> Vec<String> {
        self.files.lock().all.clone()
    }

    /// Records a window file; a query-local one is deleted once the search ends.
    pub fn add_file(&self, file: &str, query_local: bool) {
        let mut files = self.files.lock();
        if files.all.iter().any(|existing| existing == file) {
            return;
        }
        files.all.push(file.to_string());
        if query_local {
            files.query_local.push(file.to_string());
        }
    }
}

impl Drop for StreamingAggsState {
    fn drop(&mut self) {
        let query_local = std::mem::take(&mut self.files.get_mut().query_local);
        if !query_local.is_empty() {
            remove_query_local_files(&query_local);
        }
    }
}

#[derive(Debug, Default)]
struct Files {
    all: Vec<String>,
    query_local: Vec<String>,
}

/// The streaming aggregation part of one slice's request.
#[derive(Debug, Clone)]
pub struct StreamingAggsSlice {
    pub state: Arc<StreamingAggsState>,
    pub range: [i64; 2],
    pub source: SliceSource,
    /// The caller drops this slice's output, so the slice reads no earlier window.
    pub slice_only: bool,
}

impl StreamingAggsSlice {
    pub fn is_complete_hit(&self) -> bool {
        matches!(self.source, SliceSource::Cached(_))
    }

    /// The slice kept when a site was left out before the query ran, so no remote reports it.
    pub fn without_remote_data(mut self) -> Self {
        if let SliceSource::Run(window) = self.source {
            self.source = SliceSource::Run(window.without_remote_data());
        }
        self
    }
}
