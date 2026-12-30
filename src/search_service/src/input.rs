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

use config::{
    meta::{
        dashboards::usage_report::DashboardInfo,
        search::{RawStreams, Request, SearchEventType},
        stream::StreamType,
    },
    utils::time::is_time_in_limits,
};
use infra::errors::{Error, ErrorCodes};

/// One search: who runs it, its request, and how the engine runs it.
pub struct SearchInput {
    pub req: Request,
    pub(crate) trace_id: String,
    pub(crate) org_id: String,
    /// None for a background search that runs as no user.
    pub(crate) user_id: Option<String>,
    pub(crate) stream_type: StreamType,
    pub(crate) range_limit: RangeLimit,
    /// The dashboard panel its usage rows name.
    pub(crate) dashboard_info: Option<DashboardInfo>,
    /// Streaming search only: the column to order by when the SQL has no ORDER BY.
    pub(crate) fallback_order_by_col: Option<String>,
    pub(crate) usage: Usage,
    /// Set by the engine entry the search goes through.
    pub(crate) mode: SearchMode,
    /// The streams it may read unredacted; resolved once where the user request arrives.
    pub(crate) raw_streams: Option<RawStreams>,
    pub(crate) cache: CacheMode,
}

impl SearchInput {
    /// A search of `req` as no user, cut to its streams' max query range; an empty trace id gets
    /// one generated.
    pub fn new(
        trace_id: impl Into<String>,
        org_id: impl Into<String>,
        stream_type: StreamType,
        req: Request,
    ) -> Self {
        Self {
            req,
            trace_id: crate::cluster::leader_trace_id(&trace_id.into()),
            org_id: org_id.into(),
            user_id: None,
            stream_type,
            range_limit: RangeLimit::Apply,
            dashboard_info: None,
            fallback_order_by_col: None,
            usage: Usage::Always,
            mode: SearchMode::Partitions,
            raw_streams: None,
            cache: CacheMode::Skip,
        }
    }

    /// A search a service runs for itself: the whole window, and usage only for the search types
    /// that no outer caller reports.
    pub fn internal(
        trace_id: impl Into<String>,
        org_id: impl Into<String>,
        stream_type: StreamType,
        req: Request,
    ) -> Self {
        Self {
            range_limit: RangeLimit::Skip,
            usage: Usage::ByType,
            ..Self::new(trace_id, org_id, stream_type, req)
        }
    }

    /// An empty id is no user, as it always was for callers holding a bare string.
    pub fn with_user_id(mut self, user_id: Option<&str>) -> Self {
        self.user_id = user_id.filter(|id| !id.is_empty()).map(str::to_string);
        self
    }

    pub fn with_range_limit(mut self, range_limit: RangeLimit) -> Self {
        self.range_limit = range_limit;
        self
    }

    pub fn with_dashboard_info(mut self, dashboard_info: Option<DashboardInfo>) -> Self {
        self.dashboard_info = dashboard_info;
        self
    }

    /// Skips resolving the raw streams, for a caller that already did or must redact all.
    pub fn with_raw_streams(mut self, raw_streams: RawStreams) -> Self {
        self.raw_streams = Some(raw_streams);
        self
    }

    pub fn with_cache(mut self, cache: CacheMode) -> Self {
        self.cache = cache;
        self
    }

    pub fn with_fallback_order_by_col(mut self, col: Option<String>) -> Self {
        self.fallback_order_by_col = col;
        self
    }
}

/// How the engine runs a search's window.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum SearchMode {
    /// Partition by partition, each page sent as soon as it is searched.
    Partitions,
    /// The whole window as one search: no partitions, paging or re-sorting.
    WholeWindow,
    /// Partitions folded into one result.
    FoldedPartitions,
}

/// How a search uses the aggregation and row caches.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub enum CacheMode {
    /// Reads cached results and writes what it searches.
    Use,
    /// Reads no cached result and writes no row cache; the aggregation cache still stores the
    /// partitions it computes.
    #[default]
    Skip,
    /// Drops what the cache holds for this search, then writes what it searches.
    Refresh,
}

impl CacheMode {
    /// The mode the `use_cache` and `clear_cache` request flags ask for; a clear wins.
    pub fn from_flags(use_cache: bool, clear_cache: bool) -> Self {
        match (use_cache, clear_cache) {
            (_, true) => Self::Refresh,
            (true, false) => Self::Use,
            (false, false) => Self::Skip,
        }
    }
}

/// Which searches write a usage row.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Usage {
    Always,
    /// Only the search types that no outer caller reports.
    ByType,
}

impl Usage {
    pub(crate) fn should_report(self, search_type: Option<SearchEventType>) -> bool {
        match self {
            Self::Always => true,
            Self::ByType => search_type.is_some_and(|t| {
                !matches!(
                    t,
                    SearchEventType::UI
                        | SearchEventType::Dashboards
                        | SearchEventType::Values
                        | SearchEventType::Other
                        | SearchEventType::Alerts
                        | SearchEventType::DerivedStream
                        | SearchEventType::PublicDashboard
                )
            }),
        }
    }
}

/// How a search applies the max query range of its streams.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum RangeLimit {
    /// Cuts the window to the newest max query range hours and reports the cut.
    Apply,
    /// Reads the whole window, as background jobs and callers that cut it themselves do.
    Skip,
}

/// Refuses a window whose arithmetic could overflow anywhere in the search. [pure]
pub(crate) fn check_window((start_time, end_time): (i64, i64)) -> Result<(), Error> {
    if is_time_in_limits(start_time) && is_time_in_limits(end_time) {
        return Ok(());
    }
    Err(Error::ErrorCode(ErrorCodes::InvalidParams(
        "start_time or end_time is out of range".to_string(),
    )))
}

#[cfg(test)]
mod tests {
    use config::meta::{search::Request, stream::StreamType};

    use super::{RangeLimit, SearchInput, Usage};

    #[test]
    fn a_search_cuts_its_range_and_runs_as_no_user_unless_told() {
        let input = SearchInput::new("t", "org", StreamType::Logs, Request::default());
        assert_eq!(input.range_limit, RangeLimit::Apply);
        assert_eq!(input.user_id, None);

        let input = input
            .with_user_id(Some("u"))
            .with_range_limit(RangeLimit::Skip);
        assert_eq!(input.user_id.as_deref(), Some("u"));
        assert_eq!(input.range_limit, RangeLimit::Skip);
        assert_eq!(input.with_user_id(Some("")).user_id, None);
    }

    #[test]
    fn an_internal_search_reads_the_whole_window_and_reports_usage_by_type() {
        let input = SearchInput::internal("t", "org", StreamType::Logs, Request::default());
        assert_eq!(input.range_limit, RangeLimit::Skip);
        assert_eq!(input.usage, Usage::ByType);
        assert_eq!(input.user_id, None);
    }

    #[test]
    fn usage_by_type_skips_types_an_outer_caller_reports() {
        use config::meta::search::SearchEventType as T;
        assert!(Usage::ByType.should_report(Some(T::SearchJob)));
        assert!(Usage::ByType.should_report(Some(T::RUM)));
        assert!(!Usage::ByType.should_report(Some(T::UI)));
        assert!(!Usage::ByType.should_report(Some(T::Alerts)));
        assert!(!Usage::ByType.should_report(None));
        assert!(Usage::Always.should_report(Some(T::Alerts)));
        assert!(Usage::Always.should_report(None));
    }

    #[test]
    fn an_empty_trace_id_is_replaced() {
        let input = SearchInput::new("", "org", StreamType::Logs, Request::default());
        assert!(!input.trace_id.is_empty());
        let input = SearchInput::new("t", "org", StreamType::Logs, Request::default());
        assert_eq!(input.trace_id, "t");
    }
}
