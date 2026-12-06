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

use config::meta::{dashboards::usage_report::DashboardInfo, search::Request, stream::StreamType};

/// One search: who runs it, its request, and the request properties its caller read.
pub struct SearchInput {
    pub trace_id: String,
    pub org_id: String,
    /// Empty for a background search that runs as no user.
    pub user_id: String,
    pub stream_type: StreamType,
    pub req: Request,
    pub range_limit: RangeLimit,
    /// The dashboard panel its usage rows name.
    pub dashboard_info: Option<DashboardInfo>,
    /// Streaming search only: the column to order by when the SQL has no ORDER BY.
    pub fallback_order_by_col: Option<String>,
    /// Set by the engine entry the search goes through.
    pub mode: SearchMode,
}

impl SearchInput {
    /// A search of `req` that applies the streams' max query range and nothing else.
    pub fn new(
        trace_id: &str,
        org_id: &str,
        user_id: &str,
        stream_type: StreamType,
        req: Request,
    ) -> Self {
        Self {
            trace_id: trace_id.to_string(),
            org_id: org_id.to_string(),
            user_id: user_id.to_string(),
            stream_type,
            req,
            range_limit: RangeLimit::Apply,
            dashboard_info: None,
            fallback_order_by_col: None,
            mode: SearchMode::Partitions,
        }
    }
}

/// How the engine runs a search's window.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum SearchMode {
    /// Partition by partition, each page sent as soon as it is searched.
    Partitions,
    /// The whole window as one search: no partitions, paging or re-sorting.
    WholeWindow,
    /// Partitions folded into one result; with no SQL LIMIT it fetches one row past the default
    /// limit, so the result can report that the limit cut rows off.
    FoldedPartitions,
}

/// How a search applies the max query range of its streams.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum RangeLimit {
    /// Cuts the window to the newest max query range hours and reports the cut.
    Apply,
    /// Reads the whole window, as background jobs and callers that cut it themselves do.
    Skip,
}
