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
    pub is_multi_stream_search: bool,
    /// Streaming search only: the column to order by when the SQL has no ORDER BY.
    pub fallback_order_by_col: Option<String>,
    /// Streaming search only: fetches one row past the default limit when the SQL has no
    /// LIMIT, so the folded result can report whether the limit cut rows off.
    pub probe_truncation: bool,
    /// Cached search only: the dashboard panel its usage row names.
    pub dashboard_info: Option<DashboardInfo>,
    /// Cached search only: one partition of a streaming search, whose merged page owns the
    /// result cache.
    pub is_http2_streaming: bool,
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
            is_multi_stream_search: false,
            fallback_order_by_col: None,
            probe_truncation: false,
            dashboard_info: None,
            is_http2_streaming: false,
        }
    }
}

/// How a search applies the max query range of its streams.
#[derive(Clone, Debug, PartialEq)]
pub enum RangeLimit {
    /// Cuts the window to the newest max query range hours and reports the cut.
    Apply,
    /// Reads the whole window, as background jobs do.
    Skip,
    /// The caller already cut the window; the search reports this note.
    CutByCaller(String),
}

impl RangeLimit {
    /// The limit of a caller that cut the window itself; an empty `note` means it did not cut.
    pub fn cut_by_caller(note: String) -> Self {
        if note.is_empty() {
            Self::Skip
        } else {
            Self::CutByCaller(note)
        }
    }
}
