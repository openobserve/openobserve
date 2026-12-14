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

use crate::input::{SearchInput, Usage};

/// The one Search usage row of a search, summed over its partitions. It is written on drop, so
/// a search that fails or is cancelled still reports the partitions it finished.
pub(crate) struct SearchUsage {
    /// None when the input does not report its search type.
    row: Option<UsageRow>,
    start: Instant,
    started_at: i64,
    window: Option<(i64, i64)>,
    partitions: usize,
    records: i64,
    result_cache_ratio: usize,
    searched: Vec<Scanned>,
}

impl SearchUsage {
    pub(crate) fn new(input: &SearchInput) -> Self {
        let req = &input.req;
        let row = input.usage.should_report(req.search_type).then(|| {
            let query = &req.query;
            let stats = RequestStats {
                request_body: Some(query.sql.clone()),
                function: query.query_fn.clone().filter(|f| !f.is_empty()),
                user_email: input.user_id.clone(),
                search_type: req.search_type,
                search_event_context: req.search_event_context.clone(),
                trace_id: Some(input.trace_id.clone()),
                dashboard_info: match input.usage {
                    Usage::Always => input.dashboard_info.clone(),
                    Usage::ByType => None,
                },
                ..Default::default()
            };
            UsageRow {
                org_id: input.org_id.clone(),
                stream_type: input.stream_type,
                sql: query.sql.clone(),
                stats,
            }
        });

        Self {
            row,
            start: Instant::now(),
            started_at: now_micros(),
            window: None,
            partitions: 0,
            records: 0,
            result_cache_ratio: 0,
            searched: Vec::new(),
        }
    }

    /// Counts a partition over `range` that the cluster searched, as the search returned it.
    pub(crate) fn add_searched(&mut self, range: (i64, i64), res: &Response) {
        self.add(range, res);
        self.searched.push(Scanned {
            size: res.scan_size,
            files: res.scan_files,
            cached_ratio: res.cached_ratio,
            wait_in_queue: res.took_detail.wait_in_queue,
            work_group: res.work_group.clone(),
            peak_memory_usage: res.peak_memory_usage,
        });
    }

    /// Counts a partition over `range` that the row cache served, which scans nothing.
    pub(crate) fn add_cached(&mut self, range: (i64, i64), res: &Response) {
        self.add(range, res);
    }

    fn add(&mut self, (start, end): (i64, i64), res: &Response) {
        self.window = Some(match self.window {
            Some((min, max)) => (min.min(start), max.max(end)),
            None => (start, end),
        });
        self.partitions += 1;
        self.records += res.hits.len() as i64;
        self.result_cache_ratio += res.result_cache_ratio;
    }

    /// The row, or None when the input does not report or no partition finished.
    fn take_row(&mut self) -> Option<(UsageRow, i64)> {
        if self.partitions == 0 {
            return None;
        }
        let mut row = self.row.take()?;

        let stats = &mut row.stats;
        stats.records = self.records;
        stats.response_time = self.start.elapsed().as_secs_f64() * 1000.0;
        stats.min_ts = self.window.map(|w| w.0);
        stats.max_ts = self.window.map(|w| w.1);
        stats.result_cache_ratio = Some(self.result_cache_ratio / self.partitions);

        let searched = std::mem::take(&mut self.searched);
        if !searched.is_empty() {
            let size: usize = searched.iter().map(|s| s.size).sum();
            let files: usize = searched.iter().map(|s| s.files).sum();
            stats.size = size as f64;
            stats.scan_files = (files > 0).then_some(files as i64);
            stats.cached_ratio = Some(cached_ratio(&searched, size));
            stats.took_wait_in_queue = Some(searched.iter().map(|s| s.wait_in_queue).sum());
            stats.peak_memory_usage = searched
                .iter()
                .filter_map(|s| s.peak_memory_usage)
                .reduce(f64::max);
            stats.work_group = get_work_group(searched.into_iter().map(|s| s.work_group).collect());
        }
        Some((row, self.started_at))
    }
}

impl Drop for SearchUsage {
    fn drop(&mut self) {
        let Some((row, started_at)) = self.take_row() else {
            return;
        };

        let streams = match resolve_stream_names(&row.sql) {
            Ok(v) => v.join(","),
            Err(e) => {
                log::error!("ParseSQLError(report_usage: parse sql error: {e:?})");
                "".to_string()
            }
        };
        let num_fn = u16::from(row.stats.function.is_some());
        record_request_usage_stats(
            row.stats,
            &row.org_id,
            &streams,
            row.stream_type,
            UsageType::Search,
            num_fn,
            started_at,
        );
    }
}

/// The request half of the row, fixed when the search starts.
struct UsageRow {
    org_id: String,
    stream_type: StreamType,
    sql: String,
    stats: RequestStats,
}

/// What one searched partition read.
struct Scanned {
    size: usize,
    files: usize,
    cached_ratio: usize,
    wait_in_queue: usize,
    work_group: Option<String>,
    peak_memory_usage: Option<f64>,
}

/// The partitions' cached ratios weighted by the bytes each scanned; a plain mean when none did.
fn cached_ratio(searched: &[Scanned], size: usize) -> usize {
    if size == 0 {
        return searched.iter().map(|s| s.cached_ratio).sum::<usize>() / searched.len();
    }
    let weighted: u128 = searched
        .iter()
        .map(|s| s.cached_ratio as u128 * s.size as u128)
        .sum();
    (weighted / size as u128) as usize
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
        DashboardInfo {
            run_id: "run".to_string(),
            panel_id: "panel".to_string(),
            panel_name: "Panel".to_string(),
            tab_id: "tab".to_string(),
            tab_name: "Tab".to_string(),
        }
    }

    fn input(search_type: SearchEventType, query_fn: Option<&str>) -> SearchInput {
        let mut req = Request::new("SELECT * FROM logs".to_string(), 100, 400);
        req.query.query_fn = query_fn.map(str::to_string);
        req.search_type = Some(search_type);
        req.search_event_context = Some(SearchEventContext {
            alert_key: Some("alert".to_string()),
            ..Default::default()
        });
        SearchInput::new("trace", "org", StreamType::Logs, req)
            .with_user_id(Some("u@example.com"))
            .with_dashboard_info(Some(dashboard()))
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

    /// The row with its wall-clock response time zeroed, so it compares.
    fn row(usage: &mut SearchUsage) -> Option<Value> {
        let (mut row, _) = usage.take_row()?;
        row.stats.response_time = 0.0;
        Some(serde_json::to_value(row.stats).unwrap())
    }

    fn request_fields(input: &SearchInput) -> RequestStats {
        RequestStats {
            request_body: Some("SELECT * FROM logs".to_string()),
            function: Some("Zm4=".to_string()),
            user_email: Some("u@example.com".to_string()),
            search_type: Some(SearchEventType::UI),
            search_event_context: input.req.search_event_context.clone(),
            trace_id: Some("trace".to_string()),
            dashboard_info: Some(dashboard()),
            ..Default::default()
        }
    }

    #[test]
    fn a_search_writes_one_row_summed_over_its_partitions() {
        let input = input(SearchEventType::UI, Some("Zm4="));
        let mut usage = SearchUsage::new(&input);

        usage.add_searched((300, 400), &partition(2, 300, 100, "short"));
        usage.add_searched((200, 300), &partition(3, 100, 0, "long"));

        let expected = RequestStats {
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
            ..request_fields(&input)
        };
        assert_eq!(
            row(&mut usage),
            Some(serde_json::to_value(expected).unwrap())
        );
    }

    #[test]
    fn a_cached_partition_adds_rows_but_no_scan_cost() {
        let input = input(SearchEventType::UI, Some("Zm4="));
        let mut usage = SearchUsage::new(&input);

        let mut cached = partition(4, 0, 0, "short");
        cached.result_cache_ratio = 100;
        usage.add_cached((100, 200), &cached);
        usage.add_searched((200, 300), &partition(1, 500, 20, "short"));

        let expected = RequestStats {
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
            ..request_fields(&input)
        };
        assert_eq!(
            row(&mut usage),
            Some(serde_json::to_value(expected).unwrap())
        );
    }

    #[test]
    fn a_search_served_only_by_the_cache_bills_no_scan() {
        let input = input(SearchEventType::UI, Some("Zm4="));
        let mut usage = SearchUsage::new(&input);

        let mut cached = partition(3, 0, 0, "short");
        cached.result_cache_ratio = 100;
        usage.add_cached((100, 400), &cached);

        let expected = RequestStats {
            records: 3,
            min_ts: Some(100),
            max_ts: Some(400),
            result_cache_ratio: Some(100),
            ..request_fields(&input)
        };
        assert_eq!(
            row(&mut usage),
            Some(serde_json::to_value(expected).unwrap())
        );
    }

    #[test]
    fn a_search_that_finished_no_partition_writes_nothing() {
        let input = input(SearchEventType::UI, None);

        assert_eq!(row(&mut SearchUsage::new(&input)), None);
    }

    #[test]
    fn a_row_is_written_once() {
        let input = input(SearchEventType::UI, None);
        let mut usage = SearchUsage::new(&input);
        usage.add_searched((100, 400), &partition(1, 10, 0, "short"));

        assert!(row(&mut usage).is_some());
        assert_eq!(row(&mut usage), None);
    }

    #[test]
    fn an_empty_function_is_no_function() {
        let input = input(SearchEventType::UI, Some(""));
        let mut usage = SearchUsage::new(&input);
        usage.add_searched((100, 400), &partition(1, 10, 0, "short"));

        let (row, _) = usage.take_row().expect("a usage row");
        assert_eq!(row.stats.function, None);
    }

    #[test]
    fn an_internal_search_reports_only_its_own_types_and_names_no_dashboard() {
        let internal = |search_type| {
            let req = input(search_type, None).req;
            SearchInput::internal("trace", "org", StreamType::Logs, req)
                .with_dashboard_info(Some(dashboard()))
        };

        let ui = internal(SearchEventType::UI);
        let mut usage = SearchUsage::new(&ui);
        usage.add_searched((100, 400), &partition(1, 10, 0, "short"));
        assert!(usage.take_row().is_none());

        let job = internal(SearchEventType::SearchJob);
        let mut usage = SearchUsage::new(&job);
        usage.add_searched((100, 400), &partition(1, 10, 0, "short"));
        let (row, _) = usage.take_row().expect("a usage row");
        assert_eq!(row.stats.dashboard_info, None);
    }
}
