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

use config::meta::{
    search::{Request, Response},
    self_reporting::usage::{RequestStats, UsageType},
};
use usage_reporting::report_request_usage_stats;

use crate::input::{SearchInput, Usage};

/// How a partition got its rows, which decides the cost fields of its usage row.
#[derive(Clone, Copy, Debug)]
pub(crate) enum Served {
    /// Searched, taking `response_time` milliseconds.
    Searched { response_time: f64 },
    /// Read from the row cache, which scans nothing.
    Cached,
}

/// Writes the Search usage row of one partition, when its input reports this search type.
pub(crate) async fn report_partition(
    input: &SearchInput,
    trace_id: &str,
    req: &Request,
    res: &Response,
    served: Served,
    streams: impl FnOnce() -> String,
    started_at: i64,
) {
    let Some(stats) = partition_stats(input, trace_id, req, res, served) else {
        return;
    };

    let num_fn = u16::from(stats.function.is_some());
    report_request_usage_stats(
        stats,
        &input.org_id,
        &streams(),
        input.stream_type,
        UsageType::Search,
        num_fn,
        started_at,
    )
    .await;
}

fn partition_stats(
    input: &SearchInput,
    trace_id: &str,
    req: &Request,
    res: &Response,
    served: Served,
) -> Option<RequestStats> {
    if !input.usage.reports(req.search_type) {
        return None;
    }

    let query = &req.query;
    let mut stats = RequestStats {
        records: res.hits.len() as i64,
        response_time: res.took as f64,
        request_body: Some(query.sql.clone()),
        function: query.query_fn.clone().filter(|f| !f.is_empty()),
        user_email: input.user_id.clone(),
        min_ts: Some(query.start_time),
        max_ts: Some(query.end_time),
        search_type: req.search_type,
        search_event_context: req.search_event_context.clone(),
        trace_id: Some(trace_id.to_string()),
        result_cache_ratio: Some(res.result_cache_ratio),
        dashboard_info: match input.usage {
            Usage::Always => input.dashboard_info.clone(),
            Usage::ByType => None,
        },
        ..Default::default()
    };

    if let Served::Searched { response_time } = served {
        stats.response_time = response_time;
        stats.size = res.scan_size as f64;
        stats.scan_files = (res.scan_files > 0).then_some(res.scan_files as i64);
        stats.cached_ratio = Some(res.cached_ratio);
        stats.took_wait_in_queue = Some(res.took_detail.wait_in_queue);
        stats.work_group = res.work_group.clone();
        stats.peak_memory_usage = res.peak_memory_usage;
    }
    Some(stats)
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

    use super::{Served, partition_stats};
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

    fn request(search_type: SearchEventType, query_fn: Option<&str>) -> Request {
        let mut req = Request::new("SELECT * FROM logs".to_string(), 100, 200);
        req.query.query_fn = query_fn.map(str::to_string);
        req.search_type = Some(search_type);
        req.search_event_context = Some(SearchEventContext {
            alert_key: Some("alert".to_string()),
            ..Default::default()
        });
        req
    }

    fn response() -> Response {
        let mut res = Response::new(0, 10);
        res.hits = vec![json!({"a": 1}), json!({"a": 2})];
        res.took = 7;
        res.took_detail.wait_in_queue = 3;
        res.cached_ratio = 40;
        res.scan_files = 5;
        res.scan_size = 1024;
        res.result_cache_ratio = 25;
        res.work_group = Some("short".to_string());
        res.peak_memory_usage = Some(64.0);
        res
    }

    fn input(req: &Request) -> SearchInput {
        SearchInput::new("t", "org", StreamType::Logs, req.clone())
            .with_user_id(Some("u@example.com"))
            .with_dashboard_info(Some(dashboard()))
    }

    fn row(stats: Option<RequestStats>) -> Value {
        serde_json::to_value(stats.expect("a usage row")).unwrap()
    }

    #[test]
    fn a_searched_partition_writes_every_cost_field() {
        let req = request(SearchEventType::UI, Some("Zm4="));
        let served = Served::Searched {
            response_time: 12.5,
        };

        let stats = partition_stats(&input(&req), "trace", &req, &response(), served);

        let expected = RequestStats {
            records: 2,
            response_time: 12.5,
            size: 1024.0,
            scan_files: Some(5),
            request_body: Some("SELECT * FROM logs".to_string()),
            function: Some("Zm4=".to_string()),
            user_email: Some("u@example.com".to_string()),
            min_ts: Some(100),
            max_ts: Some(200),
            cached_ratio: Some(40),
            search_type: Some(SearchEventType::UI),
            search_event_context: req.search_event_context.clone(),
            trace_id: Some("trace".to_string()),
            took_wait_in_queue: Some(3),
            work_group: Some("short".to_string()),
            result_cache_ratio: Some(25),
            dashboard_info: Some(dashboard()),
            peak_memory_usage: Some(64.0),
            ..Default::default()
        };
        assert_eq!(row(stats), serde_json::to_value(expected).unwrap());
    }

    #[test]
    fn a_cached_partition_writes_no_scan_cost() {
        let req = request(SearchEventType::UI, Some("Zm4="));

        let stats = partition_stats(&input(&req), "trace", &req, &response(), Served::Cached);

        let expected = RequestStats {
            records: 2,
            response_time: 7.0,
            request_body: Some("SELECT * FROM logs".to_string()),
            function: Some("Zm4=".to_string()),
            user_email: Some("u@example.com".to_string()),
            min_ts: Some(100),
            max_ts: Some(200),
            search_type: Some(SearchEventType::UI),
            search_event_context: req.search_event_context.clone(),
            trace_id: Some("trace".to_string()),
            result_cache_ratio: Some(25),
            dashboard_info: Some(dashboard()),
            ..Default::default()
        };
        assert_eq!(row(stats), serde_json::to_value(expected).unwrap());
    }

    #[test]
    fn an_empty_function_is_no_function() {
        let req = request(SearchEventType::UI, Some(""));
        let served = Served::Searched { response_time: 1.0 };

        let stats = partition_stats(&input(&req), "trace", &req, &response(), served);

        assert_eq!(stats.expect("a usage row").function, None);
    }

    #[test]
    fn an_internal_search_reports_only_its_own_types_and_names_no_dashboard() {
        let req = request(SearchEventType::UI, None);
        let internal = SearchInput::internal("t", "org", StreamType::Logs, req.clone())
            .with_dashboard_info(Some(dashboard()));
        let served = Served::Searched { response_time: 1.0 };
        assert!(partition_stats(&internal, "trace", &req, &response(), served).is_none());

        let req = request(SearchEventType::SearchJob, None);
        let stats = partition_stats(&internal, "trace", &req, &response(), served);
        assert_eq!(stats.expect("a usage row").dashboard_info, None);
    }
}
