// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

//! The opt-in `has_data` answer of `_correlate`: one bounded existence query per metric stream,
//! batched [`BATCH`] at a time, under the WHERE of the UI's no-data check (`runNoDataCheck`).

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    future::Future,
    sync::Mutex,
    time::Duration,
};

use config::{
    meta::{
        search::{Query as SearchQuery, Request as SearchRequest},
        service_streams::{CorrelationResponse, RelatedStreams, StreamInfo},
        stream::StreamType,
    },
    utils::{
        json,
        sql::{quote_identifier, quote_sql_string},
    },
};
use futures::StreamExt;
use openobserve_core::authz::unavailable::{AuthzUnavailable, search_unavailable};

use super::CorrelationRequest;

/// The whole check's budget; streams still unanswered when it runs out stay unknown.
pub(crate) const BUDGET: Duration = Duration::from_millis(2500);
const MAX_IN_FLIGHT: usize = 8;
// Each query has a fixed planning cost, but a union's planning grows faster than its branches past
// ~30; 20 per query was the fastest batch measured on real metric streams.
const BATCH: usize = 20;
// The column naming which batched stream a row came from.
const BRANCH: &str = "probe_branch";
// The default `record_services::window` gives the spans path when the request has no window.
const DEFAULT_WINDOW_US: i64 = 3_600_000_000;
// The UI's "every value" placeholder; a filter holding it does not narrow the stream.
const SELECT_ALL_VALUE: &str = "_o2_all_";

/// A stream to check: its index in the response, its name and its predicate.
type Job = (usize, String, Predicate);
/// A place the service runs at, with the streams its rows list there.
pub(crate) type PlaceStreams = (BTreeMap<String, String>, Vec<(StreamType, String)>);

/// The WHERE clause of one stream's check, and every field that clause reads.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Predicate {
    pub sql: Option<String>,
    pub fields: Vec<String>,
}

/// The reads the check makes, behind a trait so tests can count them.
#[async_trait::async_trait]
pub(crate) trait Probe: Sync {
    /// The metric stream's schema fields; `None` when the schema cannot be read.
    async fn fields(&self, stream: &str) -> Option<HashSet<String>>;
    /// Whether `sql` returns a row in `window`; `None` when the search failed or was partial.
    async fn exists(
        &self,
        trace_id: &str,
        stream: &str,
        sql: &str,
        window: (i64, i64),
    ) -> Option<bool>;
    /// Which `branches` of [`batch_sql`] return a row in `window`, by branch index; `None` when
    /// the search failed or was partial.
    async fn exists_any(
        &self,
        trace_id: &str,
        streams: &[String],
        sql: &str,
        window: (i64, i64),
    ) -> Option<HashSet<usize>>;
    /// Stops a search the budget gave up on; a dropped future leaves its spawned task running.
    fn cancel(&self, trace_id: &str);
    /// The permission-service outage a check hit; it fails the whole request, never one stream.
    fn outage(&self) -> Option<AuthzUnavailable>;
}

/// Reads schemas and runs searches as the caller.
pub(crate) struct LiveProbe<'a> {
    pub org_id: &'a str,
    pub user_id: &'a str,
    outage: Mutex<Option<AuthzUnavailable>>,
}

#[async_trait::async_trait]
impl Probe for LiveProbe<'_> {
    async fn fields(&self, stream: &str) -> Option<HashSet<String>> {
        let schema = infra::schema::get(self.org_id, stream, StreamType::Metrics)
            .await
            .ok()?;
        // An empty schema is a stream that does not exist, which a search would reject.
        if schema.fields().is_empty() {
            return None;
        }
        Some(schema.fields().iter().map(|f| f.name().clone()).collect())
    }

    async fn exists(
        &self,
        trace_id: &str,
        stream: &str,
        sql: &str,
        window: (i64, i64),
    ) -> Option<bool> {
        let (hits, partial) = self.hits(trace_id, &[stream], sql, window, 1).await?;
        // A partial answer may have skipped the files that hold the row.
        (!hits.is_empty() || !partial).then_some(!hits.is_empty())
    }

    async fn exists_any(
        &self,
        trace_id: &str,
        streams: &[String],
        sql: &str,
        window: (i64, i64),
    ) -> Option<HashSet<usize>> {
        let streams: Vec<&str> = streams.iter().map(String::as_str).collect();
        let (hits, partial) = self
            .hits(trace_id, &streams, sql, window, streams.len())
            .await?;
        // One branch's missing files would read as that stream's `false`.
        if partial {
            return None;
        }
        let branch = |hit: &json::Value| hit.get(BRANCH)?.as_u64();
        hits.iter()
            .map(|hit| branch(hit).map(|index| index as usize))
            .collect()
    }

    fn cancel(&self, trace_id: &str) {
        let (org_id, trace_id) = (self.org_id.to_string(), trace_id.to_string());
        tokio::spawn(async move {
            #[cfg(feature = "enterprise")]
            let _ = search_service::cancel_query(&org_id, &trace_id).await;
            #[cfg(not(feature = "enterprise"))]
            search_service::abort_trace_family(&org_id, &trace_id).await;
        });
    }

    fn outage(&self) -> Option<AuthzUnavailable> {
        self.outage.lock().ok().and_then(|outage| *outage)
    }
}

impl<'a> LiveProbe<'a> {
    pub(crate) fn new(org_id: &'a str, user_id: &'a str) -> Self {
        Self {
            org_id,
            user_id,
            outage: Mutex::new(None),
        }
    }

    /// Keeps a search error that is a permission-service outage, so the request answers 503.
    fn note_outage(&self, err: &infra::errors::Error) {
        if let Some(outage) = search_unavailable(err)
            && let Ok(mut slot) = self.outage.lock()
        {
            *slot = Some(outage);
        }
    }

    /// The rows `sql` returns over `streams` in the window and whether the answer is partial.
    async fn hits(
        &self,
        trace_id: &str,
        streams: &[&str],
        sql: &str,
        (start_time, end_time): (i64, i64),
        size: usize,
    ) -> Option<(Vec<json::Value>, bool)> {
        for stream in streams {
            search_service::check_search_allowed(self.org_id, Some((stream, StreamType::Metrics)))
                .ok()?;
        }
        // Resolved here rather than by `search`, which would write an audit row per probe.
        let raw_streams = search_service::raw_streams::resolve(
            self.org_id,
            StreamType::Metrics,
            sql,
            Some(self.user_id),
        )
        .await
        .inspect_err(|e| self.note_outage(e))
        .ok()?;
        let req = SearchRequest {
            query: SearchQuery {
                sql: sql.to_string(),
                start_time,
                end_time,
                from: 0,
                size: size as i64,
                track_total_hits: false,
                ..Default::default()
            },
            regions: vec![],
            clusters: vec![],
            timeout: BUDGET.as_secs().max(1) as i64,
            use_cache: false,
            raw_streams: Some(raw_streams),
            ..Default::default()
        };
        let res = search_service::search(
            trace_id,
            self.org_id,
            StreamType::Metrics,
            Some(self.user_id.to_string()),
            &req,
        )
        .await
        .inspect_err(|e| self.note_outage(e))
        .ok()?;
        Some((res.hits, res.is_partial))
    }
}

/// Drops the streams and places the caller cannot read, then answers `has_data` on what is left,
/// so an unreadable stream is never queried; a permission-service outage fails the whole check.
pub(crate) async fn filter_then_annotate<F, Fut, E>(
    req: &CorrelationRequest,
    response: &mut CorrelationResponse,
    places: &[PlaceStreams],
    readable: F,
    probe: &dyn Probe,
    now: i64,
    budget: Duration,
) -> Result<(), E>
where
    F: FnOnce(RelatedStreams) -> Fut,
    Fut: Future<Output = Result<RelatedStreams, E>>,
    E: From<AuthzUnavailable>,
{
    let mut all = std::mem::replace(
        &mut response.related_streams,
        RelatedStreams {
            logs: vec![],
            traces: vec![],
            metrics: vec![],
            profiles: vec![],
        },
    );
    // Read in the same check; the filter keeps order, so the readable ones are the logs' tail.
    all.logs.extend(
        response
            .skipped_streams
            .iter()
            .map(|skipped| StreamInfo::new(skipped.stream_name.clone())),
    );
    let mut kept = readable(all).await?;
    let names: HashSet<String> = kept.logs.iter().map(|s| s.stream_name.clone()).collect();
    response
        .skipped_streams
        .retain(|skipped| names.contains(&skipped.stream_name));
    kept.logs.truncate(
        kept.logs
            .len()
            .saturating_sub(response.skipped_streams.len()),
    );
    response.related_streams = kept;
    keep_readable_places(response, places);
    if !req.check_data {
        return Ok(());
    }
    let window = window(req.start_time, req.end_time, now);
    let only = req.check_streams.as_deref();
    annotate(
        &mut response.related_streams.metrics,
        only,
        window,
        probe,
        budget,
    )
    .await;
    probe.outage().map_or(Ok(()), |outage| Err(outage.into()))
}

/// Keeps the first `cap` `check_streams`, the most one registry row lists of a type; the rest
/// stay unknown, like streams the budget did not reach.
pub(crate) fn keep_first_check_streams(req: &mut CorrelationRequest, cap: usize) {
    if let Some(names) = req.check_streams.as_mut() {
        names.truncate(cap);
    }
}

/// Sets `has_data` on the `only` streams, else all, only from a query that finished; errors and
/// timeouts leave it `None`.
pub(crate) async fn annotate(
    metrics: &mut [StreamInfo],
    only: Option<&[String]>,
    window: (i64, i64),
    probe: &dyn Probe,
    budget: Duration,
) {
    let only: Option<HashSet<&str>> = only.map(|only| only.iter().map(String::as_str).collect());
    let jobs: Vec<Job> = metrics
        .iter()
        .enumerate()
        // An alert's stream is always checked: the caller lists only the streams it picked.
        .filter(|(_, s)| {
            !s.alerts.is_empty()
                || (only.as_ref()).is_none_or(|only| only.contains(s.stream_name.as_str()))
        })
        .filter_map(|(i, s)| Some((i, s.stream_name.clone(), metric_predicate(s)?)))
        .collect();
    let in_flight = Mutex::new(HashSet::new());
    let in_flight = &in_flight;
    let answered = Mutex::new(Vec::new());
    let answered = &answered;
    let batches: Vec<Vec<Job>> = jobs.chunks(BATCH).map(<[Job]>::to_vec).collect();
    let mut checks = futures::stream::iter(batches)
        .map(|batch| check_batch(probe, batch, window, in_flight, answered))
        .buffer_unordered(MAX_IN_FLIGHT);
    let deadline = tokio::time::Instant::now() + budget;
    while let Ok(Some(())) = tokio::time::timeout_at(deadline, checks.next()).await {}
    drop(checks);
    let answered = answered.lock().map(|a| a.clone()).unwrap_or_default();
    for (index, answer) in answered {
        if let Some(stream) = metrics.get_mut(index) {
            stream.has_data = Some(answer);
        }
    }
    let abandoned: Vec<String> = in_flight
        .lock()
        .map(|s| s.iter().cloned().collect())
        .unwrap_or_default();
    for trace_id in abandoned {
        probe.cancel(&trace_id);
    }
}

/// The request's window, or the last hour when it has none.
pub(crate) fn window(start: Option<i64>, end: Option<i64>, now: i64) -> (i64, i64) {
    match (start, end) {
        (Some(start), Some(end)) if start < end => (start, end),
        _ => (now - DEFAULT_WINDOW_US, now),
    }
}

/// `metricWhereConditions` with no user edits: the server's filters and nothing else; `None` when
/// the UI's pick is order-dependent.
pub(crate) fn metric_predicate(stream: &StreamInfo) -> Option<Predicate> {
    let mut filters: Vec<(&String, &String)> = stream
        .filters
        .iter()
        .filter(|(_, value)| value.as_str() != SELECT_ALL_VALUE)
        .collect();
    filters.sort();
    let mut conditions = Vec::with_capacity(filters.len());
    let mut fields = Vec::new();
    for (field, value) in filters {
        let group = alias_fields(field, &stream.filter_aliases)?;
        let spellings = group
            .iter()
            .find_map(|f| stream.filter_spellings.get(f.as_str()));
        let matches: Vec<String> = group
            .iter()
            .map(|f| sql_condition(f, value, spellings.map(Vec::as_slice)))
            .collect();
        conditions.push(if matches.len() > 1 {
            format!("({})", matches.join(" OR "))
        } else {
            matches.into_iter().next()?
        });
        for f in group {
            if !fields.contains(&f) {
                fields.push(f);
            }
        }
    }
    Some(Predicate {
        sql: (!conditions.is_empty()).then(|| conditions.join(" AND ")),
        fields,
    })
}

/// One existence query per stream, each row tagged with its stream's index in `queries`.
pub(crate) fn batch_sql(queries: &[(&str, &Predicate)]) -> String {
    queries
        .iter()
        .enumerate()
        .map(|(index, (stream, predicate))| {
            let sql = existence_sql(stream, predicate);
            let tagged = sql.replacen("SELECT ", &format!("SELECT {index} AS {BRANCH}, "), 1);
            format!("({tagged})")
        })
        .collect::<Vec<_>>()
        .join(" UNION ALL ")
}

/// Mirrors `metricExistenceSql`: one row under the predicate.
pub(crate) fn existence_sql(stream: &str, predicate: &Predicate) -> String {
    match &predicate.sql {
        Some(clause) => format!(
            "SELECT _timestamp FROM {} WHERE {clause} LIMIT 1",
            quote_identifier(stream)
        ),
        None => format!(
            "SELECT _timestamp FROM {} LIMIT 1",
            quote_identifier(stream)
        ),
    }
}

/// Keeps the `ambiguous_locations` of the `places` holding a stream the response still lists, and
/// none when fewer than two are left.
fn keep_readable_places(response: &mut CorrelationResponse, places: &[PlaceStreams]) {
    let related = &response.related_streams;
    let readable: HashSet<(StreamType, &str)> = [
        (StreamType::Logs, &related.logs),
        (StreamType::Traces, &related.traces),
        (StreamType::Metrics, &related.metrics),
    ]
    .into_iter()
    .flat_map(|(kind, streams)| streams.iter().map(move |s| (kind, s.stream_name.as_str())))
    .chain((response.skipped_streams.iter()).map(|s| (StreamType::Logs, s.stream_name.as_str())))
    .collect();
    let shown: Vec<&BTreeMap<String, String>> = places
        .iter()
        .filter(|(_, streams)| {
            (streams.iter()).any(|(kind, name)| readable.contains(&(*kind, name.as_str())))
        })
        .map(|(location, _)| location)
        .collect();
    response
        .ambiguous_locations
        .retain(|location| shown.contains(&location));
    if response.ambiguous_locations.len() < 2 {
        response.ambiguous_locations.clear();
    }
}

/// Adds the batch's answers by stream index to `answered`: one query for the streams whose schema
/// holds every field they filter on, else one per stream when that query fails or is partial.
async fn check_batch(
    probe: &dyn Probe,
    batch: Vec<Job>,
    window: (i64, i64),
    in_flight: &Mutex<HashSet<String>>,
    answered: &Mutex<Vec<(usize, bool)>>,
) {
    // Each answer is kept as it comes, so the budget drops only the probes still running.
    let publish = |index: usize, answer: Option<bool>| {
        if let (Some(answer), Ok(mut all)) = (answer, answered.lock()) {
            all.push((index, answer));
        }
    };
    let mut ready = Vec::new();
    for (index, name, predicate) in batch {
        // A field missing from the schema fails the UI's own probe, which then reads as unknown.
        let schema = probe.fields(&name).await;
        if schema.is_some_and(|schema| predicate.fields.iter().all(|f| schema.contains(f))) {
            ready.push((index, name, predicate));
        }
    }
    if ready.len() > 1 {
        let streams: Vec<String> = ready.iter().map(|(_, name, _)| name.clone()).collect();
        let queries: Vec<(&str, &Predicate)> = ready
            .iter()
            .map(|(_, name, predicate)| (name.as_str(), predicate))
            .collect();
        let sql = batch_sql(&queries);
        let trace_id = config::ider::generate_trace_id();
        let search = probe.exists_any(&trace_id, &streams, &sql, window);
        let found = traced(in_flight, &trace_id, search).await;
        if let Some(found) = found {
            for (branch, job) in ready.iter().enumerate() {
                publish(job.0, Some(found.contains(&branch)));
            }
            return;
        }
    }
    for (index, name, predicate) in ready {
        let sql = existence_sql(&name, &predicate);
        let trace_id = config::ider::generate_trace_id();
        let search = probe.exists(&trace_id, &name, &sql, window);
        publish(index, traced(in_flight, &trace_id, search).await);
    }
}

/// Awaits `search`, keeping its `trace_id` in `in_flight` so the budget can cancel it.
async fn traced<T>(
    in_flight: &Mutex<HashSet<String>>,
    trace_id: &str,
    search: impl Future<Output = T>,
) -> T {
    if let Ok(mut set) = in_flight.lock() {
        set.insert(trace_id.to_string());
    }
    let answer = search.await;
    if let Ok(mut set) = in_flight.lock() {
        set.remove(trace_id);
    }
    answer
}

/// Mirrors `filterAliasFields`: the field, then its group's key and others; `None` when the
/// field sits in two groups, since the UI then picks by the response's key order.
fn alias_fields(field: &str, aliases: &HashMap<String, Vec<String>>) -> Option<Vec<String>> {
    let mut groups = aliases
        .iter()
        .filter(|(key, others)| key.as_str() == field || others.iter().any(|o| o == field));
    let Some((key, others)) = groups.next() else {
        return Some(vec![field.to_string()]);
    };
    if groups.next().is_some() {
        return None;
    }
    let mut out = vec![field.to_string()];
    for f in std::iter::once(key).chain(others) {
        if !out.contains(f) {
            out.push(f.clone());
        }
    }
    Some(out)
}

/// Mirrors `buildSqlCondition`.
fn sql_condition(field: &str, value: &str, spellings: Option<&[String]>) -> String {
    let normalized = value.trim().to_lowercase();
    match spellings {
        Some(spellings) if spellings.contains(&normalized) => format!(
            "lower(trim({})) IN ({})",
            quote_identifier(field),
            spellings
                .iter()
                .map(|s| quote_sql_string(s))
                .collect::<Vec<_>>()
                .join(", ")
        ),
        _ => format!("{} = {}", quote_identifier(field), quote_sql_string(value)),
    }
}

#[cfg(test)]
mod tests {
    use config::meta::service_streams::SkippedStream;

    use super::*;

    type Groups<'a> = &'a [(&'a str, &'a [&'a str])];

    #[derive(Default)]
    struct FakeProbe {
        fields: HashMap<String, HashSet<String>>,
        answers: HashMap<String, Option<bool>>,
        slow: HashSet<String>,
        queried: Mutex<Vec<String>>,
        cancelled: Mutex<Vec<String>>,
        outage: Option<AuthzUnavailable>,
    }

    impl FakeProbe {
        fn with(mut self, stream: &str, fields: &[&str], answer: Option<bool>) -> Self {
            self.fields.insert(
                stream.to_string(),
                fields.iter().map(|f| f.to_string()).collect(),
            );
            self.answers.insert(stream.to_string(), answer);
            self
        }

        fn queried(&self) -> Vec<String> {
            let mut q = self.queried.lock().unwrap().clone();
            q.sort();
            q
        }
    }

    #[async_trait::async_trait]
    impl Probe for FakeProbe {
        async fn fields(&self, stream: &str) -> Option<HashSet<String>> {
            self.fields.get(stream).cloned()
        }

        async fn exists(
            &self,
            _trace_id: &str,
            stream: &str,
            sql: &str,
            _: (i64, i64),
        ) -> Option<bool> {
            self.queried.lock().unwrap().push(format!("{stream}|{sql}"));
            if self.slow.contains(stream) {
                tokio::time::sleep(Duration::from_secs(60)).await;
            }
            self.answers.get(stream).copied().flatten()
        }

        async fn exists_any(
            &self,
            _trace_id: &str,
            streams: &[String],
            sql: &str,
            _: (i64, i64),
        ) -> Option<HashSet<usize>> {
            self.queried.lock().unwrap().push(format!("batch|{sql}"));
            // One failing branch fails the whole query, as a union does.
            let answers: Option<Vec<bool>> = streams
                .iter()
                .map(|s| self.answers.get(s).copied().flatten())
                .collect();
            Some(
                answers?
                    .into_iter()
                    .enumerate()
                    .filter(|(_, a)| *a)
                    .map(|(i, _)| i)
                    .collect(),
            )
        }

        fn cancel(&self, trace_id: &str) {
            self.cancelled.lock().unwrap().push(trace_id.to_string());
        }

        fn outage(&self) -> Option<AuthzUnavailable> {
            self.outage
        }
    }

    fn map(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    fn metric(name: &str, filters: &[(&str, &str)]) -> StreamInfo {
        StreamInfo::with_type_and_filters(name.to_string(), StreamType::Metrics, map(filters))
    }

    fn response(metrics: Vec<StreamInfo>) -> CorrelationResponse {
        CorrelationResponse::new(
            "svc".to_string(),
            HashMap::new(),
            HashMap::new(),
            RelatedStreams {
                logs: vec![],
                traces: vec![],
                metrics,
                profiles: vec![],
            },
        )
    }

    fn where_of(stream: &StreamInfo) -> Option<String> {
        metric_predicate(stream).unwrap().sql
    }

    fn request(check_data: bool) -> CorrelationRequest {
        serde_json::from_value(serde_json::json!({
            "source_stream": "src",
            "source_type": "logs",
            "available_dimensions": {},
            "check_data": check_data,
        }))
        .unwrap()
    }

    async fn keep_all(streams: RelatedStreams) -> Result<RelatedStreams, AuthzUnavailable> {
        Ok(streams)
    }

    // useMetricsCorrelationDashboard.spec.ts:54 "should create panels with correct query structure"
    #[test]
    fn ui_spec_panel_query_structure() {
        let s = metric("cpu_usage", &[("service", "api"), ("k8s-cluster", "prod")]);
        assert_eq!(
            where_of(&s).as_deref(),
            Some(r#""k8s-cluster" = 'prod' AND "service" = 'api'"#)
        );
    }

    // useMetricsCorrelationDashboard.spec.ts:83 "filters metrics ... on every spelling of the
    // service key"
    #[test]
    fn ui_spec_every_spelling_of_the_service_key() {
        let mut s = metric("checkout_metric", &[("service_name", "checkout")]);
        s.filter_spellings.insert(
            "service_name".into(),
            vec!["checkout".into(), "checkout.service".into()],
        );
        assert_eq!(
            where_of(&s).as_deref(),
            Some(r#"lower(trim("service_name")) IN ('checkout', 'checkout.service')"#)
        );
    }

    // useMetricsCorrelationDashboard.spec.ts:106 "should handle special characters in filter
    // values"
    #[test]
    fn ui_spec_special_characters_in_values() {
        let s = metric("test_metric", &[("description", "it's a test")]);
        assert_eq!(
            where_of(&s).as_deref(),
            Some(r#""description" = 'it''s a test'"#)
        );
    }

    // telemetryCorrelation.spec.ts:326 and :336, `buildSqlCondition` spellings in and out
    #[test]
    fn ui_spec_build_sql_condition_spellings() {
        let spellings = ["checkout".to_string(), "checkout.service".to_string()];
        let both = r#"lower(trim("service_name")) IN ('checkout', 'checkout.service')"#;
        assert_eq!(
            sql_condition("service_name", "checkout", Some(&spellings)),
            both
        );
        assert_eq!(
            sql_condition("service_name", "Checkout.Service ", Some(&spellings)),
            both
        );
        assert_eq!(
            sql_condition("service_name", "cart", Some(&["checkout".to_string()])),
            r#""service_name" = 'cart'"#
        );
    }

    // telemetryCorrelation.spec.ts:322 and :342, escaping and identifier quoting
    #[test]
    fn ui_spec_build_sql_condition_quoting() {
        assert_eq!(sql_condition("svc", "a'b", None), r#""svc" = 'a''b'"#);
        assert_eq!(
            sql_condition("k8s-pod.name", "web-1", None),
            r#""k8s-pod.name" = 'web-1'"#
        );
        assert_eq!(sql_condition(r#"we"ird"#, "x", None), r#""we""ird" = 'x'"#);
    }

    // telemetryCorrelation.spec.ts:346-375, the four `buildStreamFilterCondition` cases
    #[test]
    fn ui_spec_build_stream_filter_condition() {
        let cases: [(&str, Groups, Groups, &str, &str); 4] = [
            ("no alias", &[], &[], "namespace", r#""namespace" = 'kube'"#),
            (
                "each alias the stream holds",
                &[("namespace", &["k8s_namespace_name"])],
                &[],
                "namespace",
                r#"("namespace" = 'kube' OR "k8s_namespace_name" = 'kube')"#,
            ),
            (
                "an edit landed on an alias",
                &[("namespace", &["k8s_namespace_name"])],
                &[],
                "k8s_namespace_name",
                r#"("k8s_namespace_name" = 'kube' OR "namespace" = 'kube')"#,
            ),
            (
                "each alias under the filter's spellings",
                &[("service_name", &["service"])],
                &[("service_name", &["kube", "kube.service"])],
                "service_name",
                concat!(
                    r#"(lower(trim("service_name")) IN ('kube', 'kube.service') OR "#,
                    r#"lower(trim("service")) IN ('kube', 'kube.service'))"#
                ),
            ),
        ];
        let owned = |pairs: Groups| -> HashMap<String, Vec<String>> {
            pairs
                .iter()
                .map(|(k, v)| (k.to_string(), v.iter().map(|s| s.to_string()).collect()))
                .collect()
        };
        for (case, aliases, spellings, field, sql) in cases {
            let mut s = metric("m", &[(field, "kube")]);
            s.filter_aliases = owned(aliases);
            s.filter_spellings = owned(spellings);
            assert_eq!(where_of(&s).as_deref(), Some(sql), "{case}");
        }
    }

    // metricWhereConditions (useMetricsCorrelationDashboard.ts:88) skips only the wildcard
    #[test]
    fn ui_where_keeps_empty_values_and_skips_wildcards() {
        let s = metric("m", &[("a", ""), ("b", SELECT_ALL_VALUE), ("c", "x")]);
        assert_eq!(where_of(&s).as_deref(), Some(r#""a" = '' AND "c" = 'x'"#));
        let all = metric("m", &[("b", SELECT_ALL_VALUE)]);
        let p = metric_predicate(&all).unwrap();
        // metricDataCheck.spec.ts:27, the existence SQL with and without a WHERE
        assert_eq!(
            existence_sql("cpu", &p),
            r#"SELECT _timestamp FROM "cpu" LIMIT 1"#
        );
    }

    #[test]
    fn predicate_unknown_when_field_sits_in_two_alias_groups() {
        let mut s = metric("m", &[("ns", "prod")]);
        s.filter_aliases
            .insert("namespace".into(), vec!["ns".into()]);
        s.filter_aliases.insert("other".into(), vec!["ns".into()]);
        assert_eq!(metric_predicate(&s), None);
    }

    #[test]
    fn existence_sql_quotes_the_stream() {
        let p = metric_predicate(&metric("x", &[])).unwrap();
        assert_eq!(
            existence_sql(r#"a"b"#, &p),
            r#"SELECT _timestamp FROM "a""b" LIMIT 1"#
        );
    }

    #[test]
    fn window_defaults_to_last_hour() {
        assert_eq!(window(Some(10), Some(20), 99), (10, 20));
        assert_eq!(
            window(None, None, DEFAULT_WINDOW_US + 5),
            (5, DEFAULT_WINDOW_US + 5)
        );
        assert_eq!(
            window(Some(20), Some(10), DEFAULT_WINDOW_US),
            (0, DEFAULT_WINDOW_US)
        );
    }

    #[tokio::test]
    async fn check_data_false_runs_no_query_and_sets_no_field() {
        let probe = FakeProbe::default().with("cpu", &["service"], Some(true));
        let mut r = response(vec![metric("cpu", &[("service", "api")])]);
        filter_then_annotate(&request(false), &mut r, &[], keep_all, &probe, 0, BUDGET)
            .await
            .unwrap();
        assert!(probe.queried().is_empty());
        assert_eq!(r.related_streams.metrics[0].has_data, None);
        assert!(!serde_json::to_string(&r).unwrap().contains("has_data"));
    }

    #[tokio::test]
    async fn sets_true_false_and_leaves_errors_unknown() {
        let single = |stream: &str| {
            format!(r#"{stream}|SELECT _timestamp FROM "{stream}" WHERE "service" = 'api' LIMIT 1"#)
        };
        let batch = |streams: &[&str]| {
            let branches: Vec<String> = streams
                .iter()
                .enumerate()
                .map(|(i, stream)| {
                    format!(
                        "({})",
                        single(stream).replacen(
                            &format!("{stream}|SELECT "),
                            &format!("SELECT {i} AS probe_branch, "),
                            1,
                        )
                    )
                })
                .collect();
            format!("batch|{}", branches.join(" UNION ALL "))
        };
        // (case, the erroring stream's answer, the queries run): batched or not, answers agree.
        for (case, broken, want_queries) in [
            (
                "one query answers the streams asked for",
                Some(false),
                vec![batch(&["full", "empty"])],
            ),
            (
                "an erroring stream sends the batch back to one query per stream",
                None,
                vec![
                    batch(&["full", "empty", "broken"]),
                    single("broken"),
                    single("empty"),
                    single("full"),
                ],
            ),
        ] {
            let probe = FakeProbe::default()
                .with("full", &["service"], Some(true))
                .with("empty", &["service"], Some(false))
                .with("broken", &["service"], broken)
                .with("missing_field", &["service"], Some(false));
            let mut r = response(vec![
                metric("full", &[("service", "api")]),
                metric("empty", &[("service", "api")]),
                metric("broken", &[("service", "api")]),
                metric("no_schema", &[("service", "api")]),
                metric("missing_field", &[("pod", "p1")]),
            ]);
            r.related_streams.logs = vec![StreamInfo::new("logs1".into())];
            // The answer's dimensions are context: only a stream's own filters narrow it.
            r.matched_dimensions = map(&[("service", SELECT_ALL_VALUE), ("pod", "p1")]);
            r.additional_dimensions = map(&[("service", "api")]);
            let mut req = request(true);
            if broken.is_some() {
                req.check_streams = Some(vec!["full".into(), "empty".into(), "logs1".into()]);
            }
            filter_then_annotate(&req, &mut r, &[], keep_all, &probe, 0, BUDGET)
                .await
                .unwrap();
            let got: Vec<_> = r
                .related_streams
                .metrics
                .iter()
                .map(|s| s.has_data)
                .collect();
            assert_eq!(
                got,
                vec![Some(true), Some(false), None, None, None],
                "{case}"
            );
            assert_eq!(
                r.related_streams.logs[0].has_data, None,
                "only metrics are checked"
            );
            assert_eq!(probe.queried(), want_queries, "{case}");
        }
    }

    #[tokio::test]
    async fn unreadable_streams_are_dropped_before_any_query() {
        let probe = FakeProbe::default()
            .with("readable", &["service"], Some(true))
            .with("secret", &["service"], Some(true));
        let mut r = response(vec![
            metric("readable", &[("service", "api")]),
            metric("secret", &[("service", "api")]),
        ]);
        r.related_streams.logs = vec![StreamInfo::new("app_logs".into())];
        r.skipped_streams = ["secret_logs", "app_logs", "cart_logs"]
            .map(|stream| SkippedStream {
                stream_name: stream.into(),
                service_name: "cart".into(),
            })
            .to_vec();
        let at = |cluster: &str| BTreeMap::from([("k8s-cluster".to_string(), cluster.to_string())]);
        r.ambiguous_locations = vec![at("c1"), at("c2"), at("c3")];
        let places = [
            ("c1", vec![(StreamType::Metrics, "readable")]),
            (
                "c2",
                vec![
                    (StreamType::Metrics, "secret"),
                    (StreamType::Logs, "secret_logs"),
                ],
            ),
            (
                "c3",
                vec![
                    (StreamType::Metrics, "secret"),
                    (StreamType::Logs, "app_logs"),
                ],
            ),
        ]
        .map(|(cluster, streams)| {
            let streams = streams.into_iter().map(|(kind, s)| (kind, s.to_string()));
            (at(cluster), streams.collect())
        });
        let probe_ref = &probe;
        let readable = |mut streams: RelatedStreams| async move {
            assert!(probe_ref.queried().is_empty(), "the read filter runs first");
            streams.metrics.retain(|s| s.stream_name != "secret");
            streams.logs.retain(|s| s.stream_name != "secret_logs");
            Ok::<_, AuthzUnavailable>(streams)
        };
        filter_then_annotate(&request(true), &mut r, &places, readable, &probe, 0, BUDGET)
            .await
            .unwrap();
        let queried = probe.queried();
        assert_eq!(queried.len(), 1);
        assert!(queried[0].starts_with("readable|"));
        assert_eq!(r.related_streams.metrics.len(), 1);
        assert_eq!(r.related_streams.logs, [StreamInfo::new("app_logs".into())]);
        let skipped: Vec<&str> = r
            .skipped_streams
            .iter()
            .map(|s| s.stream_name.as_str())
            .collect();
        assert_eq!(skipped, ["app_logs", "cart_logs"]);
        // A place none of whose streams the caller may read is not named.
        assert_eq!(r.ambiguous_locations, [at("c1"), at("c3")]);
        keep_readable_places(&mut r, &places[..2]);
        assert!(
            r.ambiguous_locations.is_empty(),
            "one place is not a choice"
        );
    }

    #[tokio::test]
    async fn an_authz_outage_answers_503_for_the_whole_request() {
        use openobserve_core::authz::unavailable::{UnavailableReason, authz_unavailable_response};

        let mut probe = FakeProbe::default().with("cpu", &["service"], None);
        probe.outage = Some(UnavailableReason::Timeout.into());
        let mut r = response(vec![metric("cpu", &[("service", "api")])]);
        let err = filter_then_annotate(&request(true), &mut r, &[], keep_all, &probe, 0, BUDGET)
            .await
            .unwrap_err();
        assert_eq!(err, UnavailableReason::Timeout.into());
        let resp = authz_unavailable_response(err);
        assert_eq!(resp.status(), axum::http::StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(resp.headers()["retry-after"], "3");
        assert_eq!(resp.headers()["x-o2-authz"], "unavailable");
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(body["error_code"], "authz_unavailable");
    }

    #[test]
    fn the_live_probe_keeps_only_a_search_authz_outage() {
        use infra::errors::{Error, ErrorCodes};

        let probe = LiveProbe::new("org", "alice@x");
        probe.note_outage(&Error::ErrorCode(ErrorCodes::ServiceUnavailable(
            "full".into(),
        )));
        assert_eq!(probe.outage(), None, "an overloaded node is not an outage");
        probe.note_outage(&Error::ErrorCode(ErrorCodes::AuthzUnavailable(
            "server:502".into(),
        )));
        assert_eq!(
            probe.outage(),
            Some(openobserve_core::authz::unavailable::UnavailableReason::Server(502).into())
        );
    }

    #[tokio::test]
    async fn only_the_first_cap_check_streams_are_checked_the_rest_stay_unknown() {
        let names = ["m0", "m1", "m2"];
        let probe = (names.iter()).fold(FakeProbe::default(), |p, s| {
            p.with(s, &["service"], Some(true))
        });
        let mut r = response(names.map(|s| metric(s, &[("service", "api")])).to_vec());
        let mut req = request(true);
        req.check_streams = Some(vec!["m2".into(), "m0".into(), "m1".into()]);
        keep_first_check_streams(&mut req, 2);
        filter_then_annotate(&req, &mut r, &[], keep_all, &probe, 0, BUDGET)
            .await
            .unwrap();
        let got: Vec<_> = r
            .related_streams
            .metrics
            .iter()
            .map(|s| s.has_data)
            .collect();
        assert_eq!(got, [Some(true), None, Some(true)], "the first names sent");
    }

    #[tokio::test]
    async fn budget_keeps_finished_answers_and_cancels_the_rest() {
        let fast = (0..BATCH).map(|i| (format!("fast{i}"), Some(false)));
        let streams = |pairs: &[(&str, Option<bool>)]| -> Vec<(String, Option<bool>)> {
            pairs.iter().map(|(s, a)| (s.to_string(), *a)).collect()
        };
        // (case, streams in order with their answer, what each ends with); `slow` never answers.
        let cases = [
            (
                "a full batch answers and the slow one alone in the next batch is cut off",
                fast.chain(streams(&[("slow", Some(true))])).collect(),
                [vec![Some(false); BATCH], vec![None]].concat(),
            ),
            (
                "a failed batch keeps the single answers that finished before the cutoff",
                streams(&[
                    ("early", Some(true)),
                    ("broken", None),
                    ("slow", Some(true)),
                ]),
                vec![Some(true), None, None],
            ),
        ];
        for (case, streams, want) in cases {
            let mut probe = FakeProbe::default();
            for (name, answer) in &streams {
                probe = probe.with(name, &["service"], *answer);
            }
            probe.slow.insert("slow".into());
            let mut metrics: Vec<StreamInfo> = streams
                .iter()
                .map(|(name, _)| metric(name, &[("service", "api")]))
                .collect();
            let budget = Duration::from_millis(100);
            annotate(&mut metrics, None, (0, 1), &probe, budget).await;
            let got: Vec<Option<bool>> = metrics.iter().map(|m| m.has_data).collect();
            assert_eq!(got, want, "{case}");
            assert_eq!(probe.cancelled.lock().unwrap().len(), 1, "{case}");
        }
    }
}
