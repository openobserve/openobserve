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

use arrow_schema::Schema;
use config::{
    TIMESTAMP_COL_NAME, get_config,
    meta::{
        search::{Request, SearchEventType},
        service_identity::O2_SERVICE_VERSION,
    },
    utils::time::now_micros,
};
use hashbrown::HashMap;
use search_service::input::CacheMode;

use super::{
    query::{
        DURATION_CANDIDATE_SELECT, LlmTraceProjection, build_llm_trace_query, build_trace_query,
        trace_id_list_sql,
    },
    response::TraceResponseItem,
};
use crate::{common::utils::http::get_use_cache_from_request, traces::schema_compat};

const ROOT_SPAN: &str = "(reference_parent_span_id IS NULL OR reference_parent_span_id = '')";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TraceListMode {
    Complete,
    Streaming,
}

pub struct TraceListPlan {
    pub options: TraceListOptions,
    pub sort: TraceSort,
    pub columns: TraceColumns,
    pub llm_schema: Option<schema_compat::ValidatedLlmSchema>,
    pub mode: TraceListMode,
}

impl TraceListPlan {
    pub fn request(&self, stream_name: &str) -> Request {
        let search_type = match self.mode {
            TraceListMode::Complete => None,
            TraceListMode::Streaming => Some(SearchEventType::UI),
        };

        Request::new(
            self.sql(stream_name),
            self.options.range.0,
            self.options.range.1,
        )
        .with_from(self.options.from)
        .with_size(self.options.size)
        .with_timeout(self.options.timeout)
        .with_search_type(search_type)
    }

    /// Re-aggregates the selected traces over all their spans in `range`, without the filter.
    pub fn summary_request(
        &self,
        stream_name: &str,
        base_request: &Request,
        trace_ids: &[String],
        range: (i64, i64),
    ) -> Request {
        let mut request = base_request.clone();
        request.query.sql = format!(
            "{} WHERE trace_id IN ({}) GROUP BY trace_id",
            self.select_sql(stream_name, false, self.llm_projection()),
            trace_id_list_sql(trace_ids)
        );
        request.query.from = 0;
        request.query.size = trace_ids.len() as i64;
        request.query.start_time = range.0;
        request.query.end_time = range.1;
        request
    }

    pub fn is_filtered(&self) -> bool {
        !self.filter().is_empty()
    }

    // Heap rows of the streamed duration sort are per-partition aggregates.
    pub fn recompute_all(&self) -> bool {
        self.is_filtered() || (self.mode == TraceListMode::Streaming && self.sort.by_duration)
    }

    fn llm_projection(&self) -> LlmTraceProjection {
        if self.options.lightweight {
            LlmTraceProjection::Lightweight
        } else {
            LlmTraceProjection::Full
        }
    }

    fn sql(&self, stream_name: &str) -> String {
        let sql = self.select_sql(
            stream_name,
            self.sort.ranks_by_candidate(self.mode),
            self.llm_projection(),
        );
        let filter = self.filter();
        let order = self.sort.sql(self.mode);
        if filter.is_empty() {
            format!("{sql} GROUP BY trace_id ORDER BY {order}")
        } else {
            format!("{sql} WHERE {filter} GROUP BY trace_id ORDER BY {order}")
        }
    }

    // Only the streamed descending duration Q1 reads the candidate; Q2a and other sorts skip it.
    fn select_sql(
        &self,
        stream_name: &str,
        with_candidate: bool,
        projection: LlmTraceProjection,
    ) -> String {
        let mut extra_selects = self.columns.aggregate_selects();
        if with_candidate {
            extra_selects = format!("{DURATION_CANDIDATE_SELECT}, {extra_selects}");
        }
        match &self.llm_schema {
            Some(llm_schema) => {
                build_llm_trace_query(stream_name, llm_schema, &extra_selects, projection)
            }
            None => build_trace_query(stream_name, &extra_selects),
        }
    }

    fn filter(&self) -> String {
        match self.mode {
            TraceListMode::Complete => self.options.filter.clone(),
            TraceListMode::Streaming => self
                .options
                .filter
                .replace("--", "")
                .replace(';', "")
                .trim()
                .to_string(),
        }
    }
}

pub struct TraceListOptions {
    pub filter: String,
    pub from: i64,
    pub size: i64,
    pub range: (i64, i64),
    timeout: i64,
    pub cache: CacheMode,
    pub range_error: String,
    pub lightweight: bool,
}

impl TraceListOptions {
    pub fn parse(query: &HashMap<String, String>, mode: TraceListMode) -> Result<Self, String> {
        let filter = query.get("filter").cloned().unwrap_or_default();
        // Streaming rejects a bad filter before any other 400; complete checks it last in prepare.
        if mode == TraceListMode::Streaming {
            validate_filter(&filter)?;
        }
        let start = query
            .get("start_time")
            .map_or(0, |v| v.parse::<i64>().unwrap_or(0));
        if start == 0 {
            return Err("start_time is empty".to_string());
        }
        let end = query
            .get("end_time")
            .map_or(0, |v| v.parse::<i64>().unwrap_or(0));
        if end == 0 {
            return Err("end_time is empty".to_string());
        }
        let size = query
            .get("size")
            .and_then(|v| v.parse::<i64>().ok())
            .filter(|size| *size > 0)
            .unwrap_or_else(|| get_config().limit.query_default_limit);
        let mut options = Self {
            filter,
            from: query
                .get("from")
                .map_or(0, |v| v.parse::<i64>().unwrap_or(0)),
            size,
            range: (start, end),
            timeout: query
                .get("timeout")
                .map_or(0, |v| v.parse::<i64>().unwrap_or(0)),
            cache: CacheMode::from_flags(get_use_cache_from_request(query), false),
            range_error: String::new(),
            lightweight: query
                .get("lightweight")
                .is_some_and(|v| v.eq_ignore_ascii_case("true") || v == "1"),
        };
        let trace_time = query
            .get("trace_id")
            .cloned()
            .or_else(|| {
                options
                    .filter
                    .split("trace_id=")
                    .nth(1)
                    .and_then(|value| value.split('&').next())
                    .and_then(|value| value.split(' ').next())
                    .map(|value| value.replace(['\'', '"'], ""))
                    .filter(|value| !value.is_empty())
            })
            .and_then(|id| config::ider::get_start_time_from_trace_id(&id))
            .unwrap_or(0);
        options.apply_trace_time(trace_time, mode, now_micros());
        Ok(options)
    }

    pub fn restrict_range(&mut self, max_hours: i64) {
        if let Some(clamped) =
            config::utils::query_range::clamp_start_time(self.range.0, self.range.1, max_hours)
        {
            self.range.0 = clamped;
            self.range_error = format!(
                "Query duration is modified due to query range restriction of {max_hours} hours"
            );
        }
    }

    fn apply_trace_time(&mut self, timestamp: i64, mode: TraceListMode, now: i64) {
        if timestamp <= 0 {
            return;
        }
        match mode {
            // Re-ingested spans can sit far from the trace_id's time; narrowing then finds nothing.
            TraceListMode::Complete if timestamp >= self.range.0 && timestamp <= self.range.1 => {
                self.range = (
                    timestamp - 60 * 1_000_000,
                    now.min(timestamp + 3600 * 1_000_000),
                );
            }
            TraceListMode::Streaming => {
                self.range = (timestamp - 60 * 1_000_000, timestamp + 3600 * 1_000_000);
            }
            TraceListMode::Complete => {}
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub struct TraceSort {
    pub by_duration: bool,
    pub ascending: bool,
}

impl TraceSort {
    pub fn parse(query: &HashMap<String, String>) -> Result<Self, String> {
        let field = query
            .get("sort_by")
            .map_or("start_time", String::as_str)
            .to_lowercase();
        let by_duration = match field.as_str() {
            "duration" => true,
            "start_time" | "_timestamp" => false,
            _ => {
                return Err(
                    "Invalid sort_by field, only support duration and start_time".to_string(),
                );
            }
        };
        let ascending = query
            .get("sort_order")
            .map_or("desc", String::as_str)
            .to_lowercase()
            == "asc";
        Ok(Self {
            by_duration,
            ascending,
        })
    }

    pub fn sql(self, mode: TraceListMode) -> String {
        if self.ranks_by_candidate(mode) {
            // Same tiebreaker as the merge, so every page's per-partition LIMIT cuts ties alike.
            return "zo_sql_candidate DESC, trace_id ASC".to_string();
        }
        let field = if self.by_duration {
            "zo_sql_duration"
        } else {
            "zo_sql_timestamp"
        };
        let order = if self.ascending { "ASC" } else { "DESC" };
        // trace_id is unique after GROUP BY, so every page's LIMIT cuts equal keys the same way.
        format!("{field} {order}, trace_id ASC")
    }

    // A crossing trace reaches the candidate (longest span or local range) in one partition.
    pub fn ranks_by_candidate(self, mode: TraceListMode) -> bool {
        mode == TraceListMode::Streaming && self.by_duration && !self.ascending
    }

    pub fn sort(self, hits: &mut [TraceResponseItem]) {
        let key = |hit: &TraceResponseItem| {
            if self.by_duration {
                hit.duration
            } else {
                hit.start_time
            }
        };
        hits.sort_by(|a, b| {
            let order = if self.ascending {
                key(a).cmp(&key(b))
            } else {
                key(b).cmp(&key(a))
            };
            order.then_with(|| a.trace_id.cmp(&b.trace_id))
        });
    }
}

#[derive(Default)]
pub struct TraceColumns {
    has_ref_parent_id: bool,
    pub has_inferred_service: bool,
    has_service_version: bool,
}

impl TraceColumns {
    pub fn from_schema(schema: Option<&Schema>) -> Self {
        Self {
            has_ref_parent_id: schema
                .is_some_and(|s| s.field_with_name("reference_parent_span_id").is_ok()),
            has_inferred_service: schema.is_some_and(|s| {
                s.field_with_name(openobserve_core::traces::inferred::INFER_SERVICE_NAME)
                    .is_ok()
            }),
            has_service_version: schema
                .is_some_and(|s| s.field_with_name(O2_SERVICE_VERSION).is_ok()),
        }
    }

    pub fn service_key(&self) -> &'static str {
        if self.has_inferred_service {
            "COALESCE(infer_service_name, service_name)"
        } else {
            "service_name"
        }
    }

    fn aggregate_selects(&self) -> String {
        let service_key = self.service_key();
        let (root_service, root_operation) = if self.has_ref_parent_id {
            (
                "max(CASE WHEN reference_parent_span_id IS NULL OR reference_parent_span_id = '' THEN service_name END)",
                "max(CASE WHEN reference_parent_span_id IS NULL OR reference_parent_span_id = '' THEN operation_name END)",
            )
        } else {
            ("null", "null")
        };
        // count(DISTINCT) on strings keeps a hash set per trace and OOMs a long duration sort;
        // approx_distinct keeps a few hashes per trace.
        format!(
            "count(*) AS span_count, \
             sum(CASE WHEN span_status = 'ERROR' THEN 1 ELSE 0 END) AS error_count, \
             max(duration) AS max_duration, \
             approx_distinct({service_key}) AS service_count, \
             {root_service} AS root_service_name, \
             {root_operation} AS root_operation_name, \
             first_value(service_name ORDER BY {TIMESTAMP_COL_NAME} ASC, end_time DESC) AS first_service_name, \
             first_value(operation_name ORDER BY {TIMESTAMP_COL_NAME} ASC, end_time DESC) AS first_operation_name{}",
            self.version_selects()
        )
    }

    // A stream without the stamped column selects nothing extra, so the query never fails on it.
    fn version_selects(&self) -> String {
        if !self.has_service_version {
            return String::new();
        }
        let root = if self.has_ref_parent_id {
            format!(
                ", first_value(CASE WHEN {ROOT_SPAN} THEN {O2_SERVICE_VERSION} END ORDER BY CASE WHEN {ROOT_SPAN} THEN 0 ELSE 1 END ASC, service_name DESC, {O2_SERVICE_VERSION} DESC NULLS LAST) AS root_service_version"
            )
        } else {
            String::new()
        };
        format!(
            "{root}, first_value({O2_SERVICE_VERSION} ORDER BY {TIMESTAMP_COL_NAME} ASC, end_time DESC) AS first_service_version"
        )
    }
}

pub fn validate_filter(filter: &str) -> Result<(), String> {
    config::utils::sql::validate_optional_where_fragment(filter)
        .map_err(|error| format!("invalid filter: {error}"))
}

#[cfg(test)]
mod tests {
    use arrow_schema::{DataType, Field};
    use datafusion::{
        arrow::{
            array::{ArrayRef, Int64Array, StringArray},
            record_batch::RecordBatch,
            util::display::array_value_to_string,
        },
        datasource::MemTable,
        prelude::SessionContext,
    };

    use super::*;

    fn query() -> HashMap<String, String> {
        HashMap::from_iter([
            ("start_time".to_string(), "100000000".to_string()),
            ("end_time".to_string(), "200000000".to_string()),
        ])
    }

    #[test]
    fn parsing_preserves_defaults_and_unclamped_offset() {
        let limit = get_config().limit.query_default_limit;
        for mode in [TraceListMode::Complete, TraceListMode::Streaming] {
            let mut query = query();
            let defaults = TraceListOptions::parse(&query, mode).unwrap();
            assert_eq!(
                (defaults.from, defaults.size, defaults.timeout),
                (0, limit, 0)
            );
            query.insert("from".to_string(), "-2".to_string());
            query.insert("size".to_string(), "-1".to_string());
            let options = TraceListOptions::parse(&query, mode).unwrap();
            assert_eq!((options.from, options.size), (-2, limit));
        }
    }

    #[test]
    fn sizes_below_one_resolve_to_the_query_default_limit() {
        let limit = get_config().limit.query_default_limit;
        for (size, expected) in [
            (None, limit),
            (Some("0"), limit),
            (Some("-1"), limit),
            (Some("-5"), limit),
            (Some("invalid"), limit),
            (Some("1"), 1),
            (Some("2"), 2),
            (Some("2000"), 2000),
        ] {
            let mut query = query();
            if let Some(size) = size {
                query.insert("size".to_string(), size.to_string());
            }
            for mode in [TraceListMode::Complete, TraceListMode::Streaming] {
                let options = TraceListOptions::parse(&query, mode).unwrap();
                assert_eq!(options.size, expected, "{size:?} {mode:?}");
            }
        }
    }

    #[test]
    fn trace_time_keeps_distinct_window_rules() {
        let mut complete = TraceListOptions::parse(&query(), TraceListMode::Complete).unwrap();
        let mut streaming = TraceListOptions::parse(&query(), TraceListMode::Streaming).unwrap();
        complete.apply_trace_time(50_000_000, TraceListMode::Complete, 300_000_000);
        streaming.apply_trace_time(50_000_000, TraceListMode::Streaming, 300_000_000);
        assert_eq!(complete.range, (100_000_000, 200_000_000));
        assert_eq!(streaming.range, (-10_000_000, 3_650_000_000));

        complete.apply_trace_time(150_000_000, TraceListMode::Complete, 300_000_000);
        streaming.apply_trace_time(150_000_000, TraceListMode::Streaming, 300_000_000);
        assert_eq!(complete.range, (90_000_000, 300_000_000));
        assert_eq!(streaming.range, (90_000_000, 3_750_000_000));
    }

    #[test]
    fn range_restriction_keeps_the_end_and_reports_the_limit() {
        let mut options = TraceListOptions::parse(&query(), TraceListMode::Complete).unwrap();
        options.range = (1, 8_000_000_000);
        options.restrict_range(1);
        assert_eq!(options.range, (4_400_000_000, 8_000_000_000));
        assert_eq!(
            options.range_error,
            "Query duration is modified due to query range restriction of 1 hours"
        );
    }

    #[test]
    fn sql_preserves_filter_scope_and_schema_expressions() {
        let schema = Schema::new(vec![
            Field::new("reference_parent_span_id", DataType::Utf8, true),
            Field::new("infer_service_name", DataType::Utf8, true),
        ]);
        for mode in [TraceListMode::Complete, TraceListMode::Streaming] {
            let mut query = query();
            query.insert(
                "filter".to_string(),
                "service_name = 'api' OR span_status = 'ERROR'".to_string(),
            );
            query.insert("sort_by".to_string(), "DURATION".to_string());
            query.insert("sort_order".to_string(), "ASC".to_string());
            let plan = TraceListPlan {
                options: TraceListOptions::parse(&query, mode).unwrap(),
                sort: TraceSort::parse(&query).unwrap(),
                columns: TraceColumns::from_schema(Some(&schema)),
                llm_schema: None,
                mode,
            };
            let sql = plan.sql("trace\" stream");
            assert!(sql.contains(
                "approx_distinct(COALESCE(infer_service_name, service_name)) AS service_count"
            ));
            assert!(
                sql.contains("reference_parent_span_id IS NULL OR reference_parent_span_id = ''")
            );
            assert!(sql.ends_with("FROM \"trace\"\" stream\" WHERE service_name = 'api' OR span_status = 'ERROR' GROUP BY trace_id ORDER BY zo_sql_duration ASC, trace_id ASC"));
        }
    }

    #[test]
    fn request_sql_names_the_path_stream_and_every_filter_stream() {
        let subquery = "(SELECT count(*) FROM \"poc_b\" WHERE operation_name = 'x') > 0";
        for (filter, expected) in [("", vec!["poc_a"]), (subquery, vec!["poc_a", "poc_b"])] {
            for sort_order in ["asc", "desc"] {
                let mut query = query();
                query.insert("filter".to_string(), filter.to_string());
                query.insert("sort_by".to_string(), "duration".to_string());
                query.insert("sort_order".to_string(), sort_order.to_string());
                for mode in [TraceListMode::Complete, TraceListMode::Streaming] {
                    for llm_schema in [
                        None,
                        Some(schema_compat::ValidatedLlmSchema::fallback(true)),
                        Some(schema_compat::ValidatedLlmSchema::fallback(false)),
                    ] {
                        let plan = TraceListPlan {
                            options: TraceListOptions::parse(&query, mode).unwrap(),
                            sort: TraceSort::parse(&query).unwrap(),
                            columns: TraceColumns::default(),
                            llm_schema,
                            mode,
                        };
                        let sql = plan.request("poc_a").query.sql;
                        let tables = openobserve_core::authz::resolve_sql_tables(&sql)
                            .unwrap_or_else(|e| panic!("{e}: {sql}"));
                        let mut names: Vec<_> = tables.iter().map(|t| t.table()).collect();
                        names.sort();
                        names.dedup();
                        assert_eq!(names, expected, "{sql}");
                    }
                }
            }
        }
    }

    #[test]
    fn summary_request_drops_the_filter_and_keys_on_the_selected_traces() {
        let ids = ["t1".to_string(), "t2".to_string()];
        for mode in [TraceListMode::Complete, TraceListMode::Streaming] {
            let mut query = query();
            query.insert("timeout".to_string(), "17".to_string());
            query.insert("from".to_string(), "10".to_string());
            query.insert("size".to_string(), "25".to_string());
            let unfiltered = TraceListPlan {
                options: TraceListOptions::parse(&query, mode).unwrap(),
                sort: TraceSort::parse(&query).unwrap(),
                columns: TraceColumns::default(),
                llm_schema: None,
                mode,
            };
            assert!(!unfiltered.is_filtered());
            query.insert("filter".to_string(), "service_name = 'api'".to_string());
            let filtered = TraceListPlan {
                options: TraceListOptions::parse(&query, mode).unwrap(),
                ..unfiltered
            };
            assert!(filtered.is_filtered());
            let base = filtered.request("traces");
            let request = filtered.summary_request("traces", &base, &ids, (1, 2));
            assert!(!request.query.sql.contains("service_name = 'api'"));
            assert!(request.query.sql.contains("count(*) AS span_count"));
            assert!(
                request
                    .query
                    .sql
                    .ends_with("FROM \"traces\" WHERE trace_id IN ('t1','t2') GROUP BY trace_id")
            );
            assert_eq!((request.query.from, request.query.size), (0, 2));
            assert_eq!((request.query.start_time, request.query.end_time), (1, 2));
            assert_eq!(request.timeout, 17);
            assert_eq!(request.search_type, base.search_type);
        }
    }

    #[test]
    fn only_the_streamed_descending_duration_sort_ranks_by_the_candidate() {
        for (sort_order, expected) in [
            (
                "desc",
                [
                    "zo_sql_duration DESC, trace_id ASC",
                    "zo_sql_candidate DESC, trace_id ASC",
                ],
            ),
            (
                "asc",
                [
                    "zo_sql_duration ASC, trace_id ASC",
                    "zo_sql_duration ASC, trace_id ASC",
                ],
            ),
        ] {
            let mut query = query();
            query.insert("sort_by".to_string(), "duration".to_string());
            query.insert("sort_order".to_string(), sort_order.to_string());
            let llm_schemas = [
                None,
                Some(schema_compat::ValidatedLlmSchema::fallback(true)),
                Some(schema_compat::ValidatedLlmSchema::fallback(false)),
            ];
            let modes = [TraceListMode::Complete, TraceListMode::Streaming];
            for ((mode, expected), llm_schema) in modes
                .into_iter()
                .zip(expected)
                .flat_map(|mode| llm_schemas.clone().map(|llm| (mode, llm)))
            {
                let plan = TraceListPlan {
                    options: TraceListOptions::parse(&query, mode).unwrap(),
                    sort: TraceSort::parse(&query).unwrap(),
                    columns: TraceColumns::default(),
                    llm_schema,
                    mode,
                };
                let sql = plan.sql("traces");
                assert!(
                    sql.ends_with(&format!("GROUP BY trace_id ORDER BY {expected}")),
                    "{sql}"
                );
                assert_eq!(
                    sql.contains(DURATION_CANDIDATE_SELECT),
                    expected.starts_with("zo_sql_candidate"),
                    "{sql}"
                );
                let summary =
                    plan.summary_request("traces", &Request::default(), &["a".to_string()], (1, 2));
                assert!(
                    !summary.query.sql.contains("zo_sql_candidate"),
                    "{}",
                    summary.query.sql
                );
            }
        }
        let mut query = query();
        query.insert("sort_by".to_string(), "start_time".to_string());
        let sort = TraceSort::parse(&query).unwrap();
        assert!(!sort.ranks_by_candidate(TraceListMode::Streaming));
        assert_eq!(
            sort.sql(TraceListMode::Streaming),
            "zo_sql_timestamp DESC, trace_id ASC"
        );
    }

    #[test]
    fn only_filtered_pages_and_the_streamed_duration_sort_recompute_every_trace() {
        for (sort_by, filter, expected) in [
            ("start_time", "", [false, false]),
            ("duration", "", [false, true]),
            ("start_time", "service_name = 'api'", [true, true]),
        ] {
            let mut query = query();
            query.insert("sort_by".to_string(), sort_by.to_string());
            if !filter.is_empty() {
                query.insert("filter".to_string(), filter.to_string());
            }
            for (mode, expected) in [TraceListMode::Complete, TraceListMode::Streaming]
                .into_iter()
                .zip(expected)
            {
                let plan = TraceListPlan {
                    options: TraceListOptions::parse(&query, mode).unwrap(),
                    sort: TraceSort::parse(&query).unwrap(),
                    columns: TraceColumns::default(),
                    llm_schema: None,
                    mode,
                };
                assert_eq!(
                    plan.recompute_all(),
                    expected,
                    "{sort_by} {filter:?} {mode:?}"
                );
            }
        }
    }

    #[test]
    fn streaming_filter_normalization_remains_separate() {
        let mut query = query();
        query.insert(
            "filter".to_string(),
            "operation_name = 'a;b--c'".to_string(),
        );
        for (mode, expected) in [
            (TraceListMode::Complete, "operation_name = 'a;b--c'"),
            (TraceListMode::Streaming, "operation_name = 'abc'"),
        ] {
            let plan = TraceListPlan {
                options: TraceListOptions::parse(&query, mode).unwrap(),
                sort: TraceSort::parse(&query).unwrap(),
                columns: TraceColumns::default(),
                llm_schema: None,
                mode,
            };
            assert!(plan.sql("traces").contains(expected));
        }
    }

    #[test]
    fn service_version_is_selected_only_when_the_stream_has_it() {
        let stamped = Schema::new(vec![
            Field::new("reference_parent_span_id", DataType::Utf8, true),
            Field::new(O2_SERVICE_VERSION, DataType::Utf8, true),
        ]);
        let plan = |schema: Option<&Schema>| TraceListPlan {
            options: TraceListOptions::parse(&query(), TraceListMode::Complete).unwrap(),
            sort: TraceSort::parse(&query()).unwrap(),
            columns: TraceColumns::from_schema(schema),
            llm_schema: None,
            mode: TraceListMode::Complete,
        };
        let sql = plan(Some(&stamped)).sql("traces");
        assert!(sql.contains("THEN o2_service_version END ORDER BY"));
        assert!(sql.contains("AS root_service_version"));
        assert!(sql.contains("first_value(o2_service_version ORDER BY"));
        let bare = Schema::new(vec![Field::new(
            "reference_parent_span_id",
            DataType::Utf8,
            true,
        )]);
        for schema in [Some(&bare), None] {
            assert!(!plan(schema).sql("traces").contains(O2_SERVICE_VERSION));
        }
    }

    #[tokio::test]
    async fn root_version_comes_from_the_span_that_names_the_root_service() {
        use std::sync::Arc;

        let text = |name: &str| Field::new(name, DataType::Utf8, true);
        let number = |name: &str| Field::new(name, DataType::Int64, true);
        let schema = Arc::new(Schema::new(vec![
            text("trace_id"),
            text("service_name"),
            text("operation_name"),
            text("reference_parent_span_id"),
            text(O2_SERVICE_VERSION),
            text("span_status"),
            number(TIMESTAMP_COL_NAME),
            number("end_time"),
            number("duration"),
        ]));
        let strings =
            |values: [Option<&str>; 3]| Arc::new(StringArray::from(values.to_vec())) as ArrayRef;
        let numbers = |values: [i64; 3]| Arc::new(Int64Array::from(values.to_vec())) as ArrayRef;
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![
                strings([Some("t1"); 3]),
                strings([Some("Api"), Some("Worker"), Some("Db")]),
                strings([Some("GET"), Some("run"), Some("query")]),
                strings([None, Some(""), Some("p1")]),
                strings([Some("v9"), Some("v1"), Some("v5")]),
                strings([Some("OK"); 3]),
                numbers([1, 2, 3]),
                numbers([4, 5, 6]),
                numbers([7, 8, 9]),
            ],
        )
        .unwrap();
        let ctx = SessionContext::new();
        let table = MemTable::try_new(schema.clone(), vec![vec![batch]]).unwrap();
        ctx.register_table("traces", Arc::new(table)).unwrap();
        let columns = TraceColumns::from_schema(Some(schema.as_ref()));
        let sql = format!(
            "SELECT {} FROM traces GROUP BY trace_id",
            columns.aggregate_selects()
        );
        let batches = ctx.sql(&sql).await.unwrap().collect().await.unwrap();
        let pick = |name: &str| {
            array_value_to_string(batches[0].column_by_name(name).unwrap(), 0).unwrap()
        };
        assert_eq!(
            (pick("root_service_name"), pick("root_service_version")),
            ("Worker".to_string(), "v1".to_string())
        );
        assert_eq!(pick("service_count"), "3");
    }

    #[test]
    fn lightweight_option_defaults_false_and_skips_heavy_llm_projections() {
        let mut llm = schema_compat::ValidatedLlmSchema::fallback(true);
        llm.has_input_messages = true;
        llm.has_total_tokens = true;
        llm.has_cost_status = true;

        for (raw, expected) in [
            (None, false),
            (Some("false"), false),
            (Some("0"), false),
            (Some("invalid"), false),
            (Some("true"), true),
            (Some("TRUE"), true),
            (Some("1"), true),
        ] {
            let mut q = query();
            if let Some(value) = raw {
                q.insert("lightweight".to_string(), value.to_string());
            }
            for mode in [TraceListMode::Complete, TraceListMode::Streaming] {
                let options = TraceListOptions::parse(&q, mode).unwrap();
                assert_eq!(options.lightweight, expected, "{raw:?} {mode:?}");
                let plan = TraceListPlan {
                    options,
                    sort: TraceSort::parse(&q).unwrap(),
                    columns: TraceColumns::default(),
                    llm_schema: Some(llm.clone()),
                    mode,
                };
                let sql = plan.sql("llm_traces");
                let summary = plan.summary_request(
                    "llm_traces",
                    &Request::default(),
                    &["t1".to_string()],
                    (100, 200),
                );
                for query_sql in [&sql, &summary.query.sql] {
                    assert_eq!(
                        query_sql.contains("FIRST_VALUE(gen_ai_input_messages"),
                        !expected,
                        "{raw:?} {mode:?}: {query_sql}"
                    );
                    assert_eq!(
                        query_sql.contains("array_agg("),
                        !expected,
                        "{raw:?} {mode:?}: {query_sql}"
                    );
                    assert!(query_sql.contains("count(*) AS span_count"));
                    assert!(query_sql.contains("gen_ai_usage_details_input"));
                }
            }
        }
    }

    #[test]
    fn recompute_all_keeps_full_q1_unless_lightweight_is_requested() {
        let mut llm = schema_compat::ValidatedLlmSchema::fallback(true);
        llm.has_input_messages = true;
        llm.has_cost_status = true;

        for (mode, filter, sort_by) in [
            (
                TraceListMode::Complete,
                "service_name = 'api'",
                "start_time",
            ),
            (
                TraceListMode::Streaming,
                "service_name = 'api'",
                "start_time",
            ),
            (TraceListMode::Streaming, "", "duration"),
        ] {
            for lightweight in [false, true] {
                let mut q = query();
                if !filter.is_empty() {
                    q.insert("filter".to_string(), filter.to_string());
                }
                q.insert("sort_by".to_string(), sort_by.to_string());
                if lightweight {
                    q.insert("lightweight".to_string(), "true".to_string());
                }
                let plan = TraceListPlan {
                    options: TraceListOptions::parse(&q, mode).unwrap(),
                    sort: TraceSort::parse(&q).unwrap(),
                    columns: TraceColumns::default(),
                    llm_schema: Some(llm.clone()),
                    mode,
                };
                assert!(plan.recompute_all(), "{mode:?} {filter} {sort_by}");

                let q1_sql = plan.sql("llm_traces");
                let q2_sql = plan
                    .summary_request(
                        "llm_traces",
                        &Request::default(),
                        &["t1".to_string()],
                        (1, 2),
                    )
                    .query
                    .sql;
                for sql in [&q1_sql, &q2_sql] {
                    assert_eq!(
                        sql.contains("FIRST_VALUE(gen_ai_input_messages"),
                        !lightweight,
                        "{sql}"
                    );
                    assert_eq!(
                        sql.contains("array_agg(DISTINCT gen_ai_response_model)"),
                        !lightweight,
                        "{sql}"
                    );
                }
            }
        }
    }
}
