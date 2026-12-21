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

use std::time::Instant;

use common::utils::http::get_work_group;
use config::{
    meta::{
        search::Response,
        self_reporting::usage::{RequestStats, UsageType},
        sql::resolve_stream_names,
        stream::StreamType,
    },
    utils::time::now_micros,
};
use usage_reporting::record_request_usage_stats;

use crate::input::SearchInput;

/// The one Search usage row of a search, summed over its partitions. It is written on drop, so
/// a search that fails or is cancelled still reports the partitions it finished.
pub(crate) struct SearchUsage {
    /// None when the input does not report its search type.
    stats: Option<RequestStats>,
    org_id: String,
    stream_type: StreamType,
    start: Instant,
    started_at: i64,
    partitions: usize,
    result_cache_ratio: usize,
    searched: usize,
    cached_ratio: usize,
    /// Each searched partition's cached ratio times the bytes it scanned.
    cached_ratio_by_size: u128,
    /// Set for streaming aggs, where each partition returns every row so far.
    streaming_aggs: bool,
}

impl SearchUsage {
    pub(crate) fn new(input: &SearchInput) -> Self {
        let req = &input.req;
        let stats = input
            .usage
            .should_report(req.search_type)
            .then(|| RequestStats {
                request_body: Some(req.query.sql.clone()),
                function: req.query.query_fn.clone().filter(|f| !f.is_empty()),
                user_email: input.user_id.clone(),
                search_type: req.search_type,
                search_event_context: req.search_event_context.clone(),
                trace_id: Some(input.trace_id.clone()),
                dashboard_info: input.dashboard_info.clone(),
                ..Default::default()
            });

        Self {
            stats,
            org_id: input.org_id.clone(),
            stream_type: input.stream_type,
            start: Instant::now(),
            started_at: now_micros(),
            partitions: 0,
            result_cache_ratio: 0,
            searched: 0,
            cached_ratio: 0,
            cached_ratio_by_size: 0,
            streaming_aggs: false,
        }
    }

    /// Counts each later partition's rows as the whole result so far, not on top of it.
    pub(crate) fn set_streaming_aggs(&mut self) {
        self.streaming_aggs = true;
    }

    /// Counts a partition over `range` that the cluster searched, as the search returned it.
    pub(crate) fn add_searched(&mut self, range: (i64, i64), res: &Response) {
        self.add_cached(range, res);
        self.searched += 1;
        self.cached_ratio += res.cached_ratio;
        self.cached_ratio_by_size += res.cached_ratio as u128 * res.scan_size as u128;

        let Some(stats) = &mut self.stats else {
            return;
        };
        stats.size += res.scan_size as f64;
        stats.scan_files = Some(stats.scan_files.unwrap_or(0) + res.scan_files as i64);
        stats.took_wait_in_queue =
            Some(stats.took_wait_in_queue.unwrap_or(0) + res.took_detail.wait_in_queue);
        stats.peak_memory_usage = match (stats.peak_memory_usage, res.peak_memory_usage) {
            (Some(a), Some(b)) => Some(a.max(b)),
            (a, b) => a.or(b),
        };
        stats.work_group = get_work_group(vec![stats.work_group.take(), res.work_group.clone()]);
    }

    /// Counts a partition over `range` that the row cache served; a searched one adds its scan
    /// cost on top.
    pub(crate) fn add_cached(&mut self, (start, end): (i64, i64), res: &Response) {
        self.partitions += 1;
        self.result_cache_ratio += res.result_cache_ratio;

        let Some(stats) = &mut self.stats else {
            return;
        };
        let rows = res.hits.len() as i64;
        stats.records = if self.streaming_aggs {
            rows
        } else {
            stats.records + rows
        };
        stats.min_ts = Some(stats.min_ts.map_or(start, |t| t.min(start)));
        stats.max_ts = Some(stats.max_ts.map_or(end, |t| t.max(end)));
    }

    /// The row and its timestamp, or None when the input does not report or no partition finished.
    fn take_row(&mut self) -> Option<(RequestStats, i64)> {
        if self.partitions == 0 {
            return None;
        }
        let mut stats = self.stats.take()?;

        stats.response_time = self.start.elapsed().as_secs_f64() * 1000.0;
        stats.result_cache_ratio = Some(self.result_cache_ratio / self.partitions);
        stats.scan_files = stats.scan_files.filter(|files| *files > 0);
        if let Some(mean) = self.cached_ratio.checked_div(self.searched) {
            let size = stats.size as u128;
            stats.cached_ratio = Some(match size {
                0 => mean,
                _ => (self.cached_ratio_by_size / size) as usize,
            });
        }
        Some((stats, self.started_at))
    }
}

impl Drop for SearchUsage {
    fn drop(&mut self) {
        let Some((stats, started_at)) = self.take_row() else {
            return;
        };

        let sql = stats.request_body.as_deref().unwrap_or_default();
        let streams = match resolve_stream_names(sql) {
            Ok(v) => v.join(","),
            Err(e) => {
                log::error!("ParseSQLError(report_usage: parse sql error: {e:?})");
                "".to_string()
            }
        };
        let num_fn = u16::from(stats.function.is_some());
        record_request_usage_stats(
            stats,
            &self.org_id,
            &streams,
            self.stream_type,
            UsageType::Search,
            num_fn,
            started_at,
        );
    }
}

#[cfg(test)]
mod tests {
    use config::meta::{
        dashboards::usage_report::DashboardInfo,
        search::{Request, Response, SearchEventContext, SearchEventType},
        self_reporting::usage::RequestStats,
        stream::StreamType,
    };
    use serde_json::{Value, json};

    use super::SearchUsage;
    use crate::input::SearchInput;

    fn dashboard() -> DashboardInfo {
        let name = |s: &str| s.to_string();
        DashboardInfo {
            run_id: name("run"),
            panel_id: name("panel"),
            panel_name: name("Panel"),
            tab_id: name("tab"),
            tab_name: name("Tab"),
        }
    }

    fn request(search_type: SearchEventType, query_fn: Option<&str>) -> Request {
        let mut req = Request::new("SELECT * FROM logs".to_string(), 100, 400);
        req.query.query_fn = query_fn.map(str::to_string);
        req.search_type = Some(search_type);
        req.search_event_context = Some(SearchEventContext {
            alert_key: Some("alert".to_string()),
            ..Default::default()
        });
        req
    }

    fn usage(query_fn: Option<&str>) -> SearchUsage {
        let req = request(SearchEventType::UI, query_fn);
        let input = SearchInput::new("trace", "org", StreamType::Logs, req)
            .with_user_id(Some("u@example.com"))
            .with_dashboard_info(Some(dashboard()));
        SearchUsage::new(&input)
    }

    fn partition(rows: usize, size: usize, cached_ratio: usize, work_group: &str) -> Response {
        let mut res = Response::new(0, 10);
        res.hits = (0..rows).map(|i| json!({ "i": i })).collect();
        res.scan_size = size;
        res.scan_files = size / 100;
        res.cached_ratio = cached_ratio;
        res.took_detail.wait_in_queue = 2;
        res.work_group = Some(work_group.to_string());
        res.peak_memory_usage = Some(size as f64);
        res
    }

    fn cached(rows: usize) -> Response {
        let mut res = partition(rows, 0, 0, "short");
        res.result_cache_ratio = 100;
        res
    }

    /// The row with its wall-clock response time zeroed, so it compares.
    fn row(usage: &mut SearchUsage) -> Option<Value> {
        let (mut stats, _) = usage.take_row()?;
        stats.response_time = 0.0;
        Some(serde_json::to_value(stats).unwrap())
    }

    /// The expected row: the request fields of `usage(Some("Zm4="))` plus `cost`.
    fn expected(cost: RequestStats) -> Option<Value> {
        let stats = RequestStats {
            request_body: Some("SELECT * FROM logs".to_string()),
            function: Some("Zm4=".to_string()),
            user_email: Some("u@example.com".to_string()),
            search_type: Some(SearchEventType::UI),
            search_event_context: request(SearchEventType::UI, None).search_event_context,
            trace_id: Some("trace".to_string()),
            dashboard_info: Some(dashboard()),
            ..cost
        };
        Some(serde_json::to_value(stats).unwrap())
    }

    #[test]
    fn a_search_writes_one_row_summed_over_its_partitions() {
        let mut usage = usage(Some("Zm4="));
        usage.add_searched((300, 400), &partition(2, 300, 100, "short"));
        usage.add_searched((200, 300), &partition(3, 100, 0, "long"));

        let cost = RequestStats {
            records: 5,
            size: 400.0,
            scan_files: Some(4),
            min_ts: Some(200),
            max_ts: Some(400),
            cached_ratio: Some(75),
            took_wait_in_queue: Some(4),
            work_group: Some("long".to_string()),
            result_cache_ratio: Some(0),
            peak_memory_usage: Some(300.0),
            ..Default::default()
        };
        assert_eq!(row(&mut usage), expected(cost));
    }

    #[test]
    fn a_cached_partition_adds_rows_but_no_scan_cost() {
        let mut usage = usage(Some("Zm4="));
        usage.add_cached((100, 200), &cached(4));
        usage.add_searched((200, 300), &partition(1, 500, 20, "short"));

        let cost = RequestStats {
            records: 5,
            size: 500.0,
            scan_files: Some(5),
            min_ts: Some(100),
            max_ts: Some(300),
            cached_ratio: Some(20),
            took_wait_in_queue: Some(2),
            work_group: Some("short".to_string()),
            result_cache_ratio: Some(50),
            peak_memory_usage: Some(500.0),
            ..Default::default()
        };
        assert_eq!(row(&mut usage), expected(cost));
    }

    #[test]
    fn a_search_served_only_by_the_cache_bills_no_scan() {
        let mut usage = usage(Some("Zm4="));
        usage.add_cached((100, 400), &cached(3));

        let cost = RequestStats {
            records: 3,
            min_ts: Some(100),
            max_ts: Some(400),
            result_cache_ratio: Some(100),
            ..Default::default()
        };
        assert_eq!(row(&mut usage), expected(cost));
    }

    #[test]
    fn a_row_is_written_once_and_only_after_a_partition_finished() {
        let mut usage = usage(None);
        assert_eq!(row(&mut usage), None);

        usage.add_searched((100, 400), &partition(1, 10, 0, "short"));
        assert!(row(&mut usage).is_some());
        assert_eq!(row(&mut usage), None);
    }

    #[test]
    fn a_streaming_aggs_search_counts_the_rows_of_its_last_partition() {
        let mut usage = usage(None);
        usage.set_streaming_aggs();
        usage.add_searched((100, 200), &partition(2, 10, 0, "short"));
        usage.add_searched((200, 300), &partition(3, 10, 0, "short"));

        assert_eq!(usage.take_row().expect("a usage row").0.records, 3);
    }

    #[test]
    fn an_empty_function_is_no_function() {
        let mut usage = usage(Some(""));
        usage.add_searched((100, 400), &partition(1, 10, 0, "short"));

        assert_eq!(usage.take_row().expect("a usage row").0.function, None);
    }

    #[test]
    fn an_internal_search_reports_only_its_own_types() {
        let internal_row = |search_type| {
            let req = request(search_type, None);
            let input = SearchInput::internal("trace", "org", StreamType::Logs, req);
            let mut usage = SearchUsage::new(&input);
            usage.add_searched((100, 400), &partition(1, 10, 0, "short"));
            usage.take_row().map(|(stats, _)| stats)
        };

        assert!(internal_row(SearchEventType::UI).is_none());
        assert!(internal_row(SearchEventType::SearchJob).is_some());
    }
}
