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

//! The service and the place a record's own dimensions single out, so correlation can name them.

#[cfg(any(feature = "enterprise", test))]
mod place;

use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    num::NonZeroUsize,
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};

use arrow_schema::DataType;
use config::{
    meta::{
        correlation::{FieldAlias, ServiceIdentityConfig},
        search,
        service_identity::{service_key, service_key_spellings},
        stream::StreamType,
    },
    utils::{
        json,
        sql::{quote_identifier, quote_sql_string},
    },
};
use lru::LruCache;
use search_service::{input::SearchInput, streaming::collect};

/// The identity config's implicit service dimension, the one notion shared with discovery.
pub const SERVICE_DIMENSION: &str = "service";
// The dry run resolved every sampled record from its last hour of spans.
const WINDOW_US: i64 = 3_600_000_000;
const TIMEOUT: Duration = Duration::from_secs(5);
const HIT_TTL: Duration = Duration::from_secs(600);
// Spans can land after the record's first log, so an empty answer is retried soon.
const MISS_TTL: Duration = Duration::from_secs(30);
// A failed search is retried later, not on every firing.
const FAIL_TTL: Duration = Duration::from_secs(60);
const CACHE_SIZE: NonZeroUsize = NonZeroUsize::new(4_096).unwrap();
const MAX_SERVICES: usize = 50;

static CACHE: LazyLock<Mutex<Lookups>> =
    LazyLock::new(|| Mutex::new(Lookups(LruCache::new(CACHE_SIZE))));

/// Org, record dimensions, candidate keys, streams read, a fixed window, the service, location
/// and evidence alias lists and the record's complete identity sets, so any regrouping misses.
type CacheKey = (
    String,
    Vec<(String, String)>,
    Vec<String>,
    Vec<String>,
    Option<(i64, i64)>,
    [Mapping; 3],
    Vec<Vec<String>>,
);
type Mapping = Vec<(String, Vec<String>)>;
/// A stream's scalar fields with the type each is compared by.
type Fields = Vec<(String, Kind)>;
/// What a lookup resolved, by semantic id.
type Answer = BTreeMap<String, String>;

/// How a record value is compared with a field.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Kind {
    Text,
    Integer,
    Float,
    Other,
}

impl Kind {
    /// `None` for a field no record value can equal, such as a list or a struct.
    fn of(kind: &DataType) -> Option<Self> {
        match kind {
            DataType::Utf8 | DataType::LargeUtf8 | DataType::Utf8View => Some(Self::Text),
            _ if kind.is_integer() => Some(Self::Integer),
            _ if kind.is_numeric() => Some(Self::Float),
            DataType::Boolean => Some(Self::Other),
            _ => None,
        }
    }
}

/// Where tier B looks: the candidates' trace streams and the correlation window.
pub struct Scope<'a> {
    pub org: &'a str,
    /// Only streams the caller may read; the cache keys on them as the caller's permission scope.
    pub streams: &'a [String],
    pub window: (i64, i64),
    /// The hour before now, whose lookups hold whatever the minute until their TTL.
    pub recent: bool,
}

/// Whose access the span vote reads under; alert evaluation has no user, so it reads every stream.
#[cfg(feature = "enterprise")]
#[derive(Clone, Copy, Debug)]
pub enum Reader<'a> {
    System,
    User(&'a str),
}

/// Which spans may vote for the record's service.
#[cfg(feature = "enterprise")]
#[derive(Clone, Copy, Debug)]
pub enum Spans {
    Skip,
    /// The hour before now.
    Recent,
    Window((i64, i64)),
}

/// Recent lookups with the time each was read and how long it holds.
struct Lookups(LruCache<CacheKey, (Instant, Duration, Option<Answer>)>);

impl Lookups {
    fn get(&mut self, key: &CacheKey, now: Instant) -> Option<Option<Answer>> {
        let (at, ttl, answer) = self.0.get(key)?;
        if now.duration_since(*at) < *ttl {
            return Some(answer.clone());
        }
        self.0.pop(key);
        None
    }

    /// A late empty answer never replaces a record that a concurrent lookup resolved.
    fn put(&mut self, key: CacheKey, now: Instant, ttl: Duration, answer: Option<Answer>) {
        let resolved = |(at, held_ttl, held): &(Instant, Duration, Option<Answer>)| {
            held.is_some() && now.duration_since(*at) < *held_ttl
        };
        if answer.is_none() && self.0.peek(&key).is_some_and(resolved) {
            return;
        }
        self.0.put(key, (now, ttl, answer));
    }
}

/// A record's semantic dimensions: where it runs (the sets' `distinguish_by`) and the rest.
#[derive(Debug, Default)]
struct Record {
    location: Vec<(String, String)>,
    evidence: Vec<(String, String)>,
    /// The identity sets the record carries entirely, as indices into `location`.
    sets: Vec<Vec<usize>>,
}

impl Record {
    /// Keys fold to their semantic group; the service and dimensions no group knows are left out.
    fn of(
        dims: &HashMap<String, String>,
        identity: &ServiceIdentityConfig,
        groups: &[FieldAlias],
    ) -> Self {
        let location: HashSet<&str> = identity
            .sets
            .iter()
            .flat_map(|set| set.distinguish_by.iter().map(String::as_str))
            .collect();
        let mut by_group = BTreeMap::new();
        let sorted: BTreeMap<&String, &String> = dims.iter().collect();
        for (key, value) in sorted {
            let value = value.trim();
            let Some(group) = group_of(key, groups) else {
                continue;
            };
            if value.is_empty() || group == SERVICE_DIMENSION {
                continue;
            }
            by_group
                .entry(group.to_string())
                .or_insert_with(|| value.to_string());
        }
        let mut record = Self::default();
        for (group, value) in by_group {
            if location.contains(group.as_str()) {
                record.location.push((group, value));
            } else {
                record.evidence.push((group, value));
            }
        }
        let position = |dim: &String| record.location.iter().position(|(g, _)| g == dim);
        record.sets = identity
            .sets
            .iter()
            .filter(|set| !set.distinguish_by.is_empty())
            .filter_map(|set| set.distinguish_by.iter().map(position).collect())
            .collect();
        record
    }

    /// The location dims a stream is held to, given which groups it has a field for: those of
    /// every complete set it carries, else all of them when no set is complete; `None` rejects it.
    fn constrained(&self, carries: impl Fn(&str) -> bool) -> Option<Vec<usize>> {
        let has = |dim: &usize| carries(&self.location[*dim].0);
        if self.sets.is_empty() {
            let all: Vec<usize> = (0..self.location.len()).collect();
            return all.iter().all(has).then_some(all);
        }
        // Sets are alternatives: a stream may lack another set's fields, never all of its own.
        let held: BTreeSet<usize> = self
            .sets
            .iter()
            .filter(|set| set.iter().all(has))
            .flatten()
            .copied()
            .collect();
        (!held.is_empty()).then(|| held.into_iter().collect())
    }

    fn cache_entries(&self) -> Vec<(String, String)> {
        self.location
            .iter()
            .chain(&self.evidence)
            .cloned()
            .collect()
    }

    /// Each complete set's location dim ids, in set and `distinguish_by` order.
    fn set_ids(&self) -> Vec<Vec<String>> {
        self.sets
            .iter()
            .map(|set| {
                set.iter()
                    .map(|dim| self.location[*dim].0.clone())
                    .collect()
            })
            .collect()
    }
}

/// The reads a lookup makes, so tests can stand in for the search engine.
trait StreamSource {
    /// Each of `streams` with its scalar fields.
    async fn schemas(
        &self,
        stream_type: StreamType,
        streams: &[String],
    ) -> anyhow::Result<Vec<(String, Fields)>>;
    async fn search(
        &self,
        stream_type: StreamType,
        stream: &str,
        sql: String,
        window: (i64, i64),
    ) -> anyhow::Result<Vec<json::Value>>;
}

/// The org's own streams, read in process across every region until the lookup's hold ends.
struct Live<'a>(&'a str, Instant);

impl<'a> Live<'a> {
    fn new(org: &'a str) -> Self {
        Self(org, Instant::now() + TIMEOUT)
    }

    /// A search the engine itself stops once the hold has given up, in whole seconds.
    fn request(
        &self,
        sql: String,
        (start_time, end_time): (i64, i64),
        now: Instant,
    ) -> search::Request {
        let left = self.1.saturating_duration_since(now);
        search::Request {
            query: search::Query {
                sql,
                start_time,
                end_time,
                size: MAX_SERVICES as i64 + 1,
                ..Default::default()
            },
            timeout: left.as_millis().div_ceil(1000).max(1) as i64,
            use_cache: false,
            regions: vec![],
            clusters: vec![],
            ..Default::default()
        }
    }
}

impl StreamSource for Live<'_> {
    async fn schemas(
        &self,
        stream_type: StreamType,
        streams: &[String],
    ) -> anyhow::Result<Vec<(String, Fields)>> {
        let mut out = Vec::new();
        for stream in streams {
            let schema = infra::schema::get(self.0, stream, stream_type).await?;
            let fields = schema
                .fields()
                .iter()
                .filter_map(|f| Some((f.name().clone(), Kind::of(f.data_type())?)))
                .collect();
            out.push((stream.clone(), fields));
        }
        Ok(out)
    }

    async fn search(
        &self,
        stream_type: StreamType,
        _stream: &str,
        sql: String,
        window: (i64, i64),
    ) -> anyhow::Result<Vec<json::Value>> {
        let request = self.request(sql, window, Instant::now());
        let mut pending = Pending {
            org: self.0,
            trace_id: config::ider::generate_trace_id(),
            answered: false,
        };
        let response = collect::search(SearchInput::internal(
            &pending.trace_id,
            self.0,
            stream_type,
            request,
        ))
        .await;
        pending.answered = true;
        let response = response?;
        anyhow::ensure!(!response.is_partial, "partial record search");
        Ok(response.hits)
    }
}

/// A search the engine runs in its own task; dropped before it answers, it is cancelled.
struct Pending<'a> {
    org: &'a str,
    trace_id: String,
    answered: bool,
}

impl Drop for Pending<'_> {
    fn drop(&mut self) {
        if self.answered {
            return;
        }
        let (org_id, trace_id) = (self.org.to_string(), std::mem::take(&mut self.trace_id));
        tokio::spawn(async move {
            #[cfg(feature = "enterprise")]
            let _ = crate::search::cancel_query(&org_id, &trace_id).await;
            #[cfg(not(feature = "enterprise"))]
            crate::search::abort_trace_family(&org_id, &trace_id).await;
        });
    }
}

/// Whether the record has a dimension besides its location and service for spans to vote on.
pub fn has_instance_dims(
    dims: &HashMap<String, String>,
    identity: &ServiceIdentityConfig,
    groups: &[FieldAlias],
) -> bool {
    !Record::of(dims, identity, groups).evidence.is_empty()
}

/// The request's correlation window capped to its last hour, else the hour before `now`.
pub fn window(start: Option<i64>, end: Option<i64>, now: i64) -> (i64, i64) {
    match (start, end) {
        (Some(start), Some(end)) if start < end => (start.max(end - WINDOW_US), end),
        _ => (now - WINDOW_US, now),
    }
}

/// The candidate whose spans in the `scope` streams the record's dimensions single out.
pub async fn service_for_record(
    scope: &Scope<'_>,
    dims: &HashMap<String, String>,
    identity: &ServiceIdentityConfig,
    groups: &[FieldAlias],
    candidates: &[String],
) -> Option<String> {
    let record = Record::of(dims, identity, groups);
    vote(
        &CACHE,
        &Live::new(scope.org),
        scope,
        &record,
        candidates,
        groups,
    )
    .await
}

/// `correlate` at `location` as the service the `record` names, else the one its spans single out;
/// a request's record is first held to the one place it runs at.
#[cfg(feature = "enterprise")]
pub async fn correlate_from_source(
    org_id: &str,
    reader: Reader<'_>,
    location: &HashMap<String, String>,
    record: &HashMap<String, String>,
    spans: Spans,
    identity: &ServiceIdentityConfig,
    groups: &[FieldAlias],
) -> anyhow::Result<Option<config::meta::service_streams::CorrelationResponse>> {
    let answer =
        correlate_with_places(org_id, reader, location, record, spans, identity, groups).await?;
    Ok(answer.map(|(response, _)| response))
}

/// [`correlate_from_source`] with the places its answer's `ambiguous_locations` list.
#[cfg(feature = "enterprise")]
pub async fn correlate_with_places(
    org_id: &str,
    reader: Reader<'_>,
    location: &HashMap<String, String>,
    record: &HashMap<String, String>,
    spans: Spans,
    identity: &ServiceIdentityConfig,
    groups: &[FieldAlias],
) -> anyhow::Result<
    Option<(
        config::meta::service_streams::CorrelationResponse,
        Vec<o2_enterprise::enterprise::service_streams::ServicePlace>,
    )>,
> {
    use o2_enterprise::enterprise::service_streams::{
        SourceIdentity,
        storage::{correlate_location, location_candidates, match_location, named_service_places},
    };
    let span_window = match spans {
        Spans::Skip => None,
        Spans::Recent => Some((window(None, None, config::utils::time::now_micros()), true)),
        Spans::Window(range) => Some((range, false)),
    };
    // Only service_optional orgs rank by the source, so only they read spans.
    let spans_vote = identity.service_optional && has_instance_dims(record, identity, groups);
    let mut source = SourceIdentity {
        candidate_services: Vec::new(),
        service: record
            .get(SERVICE_DIMENSION)
            .map(|value| value.trim())
            .filter(|value| !value.is_empty())
            .map(String::from),
        dims: record.clone(),
        firing: !matches!(spans, Spans::Window(_)),
    };
    let Some(mut found) = match_location(org_id, location, identity, groups, Some(&source)).await?
    else {
        return Ok(None);
    };
    // The rows and the source at the one place of `service` that holds the record's own values.
    let placed = |service: String, places, mut source: SourceIdentity| async move {
        // Alert keys must not change with what a search finds, so only a request's record is
        // placed.
        let Spans::Window(window) = spans else {
            return anyhow::Ok(None);
        };
        let mut dims = source.dims.clone();
        dims.insert(SERVICE_DIMENSION.to_string(), service);
        let place = place::place_for_record(org_id, reader, &dims, places, window, groups).await;
        let Some(place) = place else {
            return Ok(None);
        };
        let mut location = location.clone();
        location.extend(place.clone());
        source.dims.extend(place);
        let found = match_location(org_id, &location, identity, groups, Some(&source)).await?;
        Ok(found.map(|found| (found, source)))
    };
    let named = named_service_places(&found, groups).filter(|_| !source.firing);
    let is_named = named.is_some();
    if let Some((service, places)) = named
        && let Some(at_place) = placed(service, places, source.clone()).await?
    {
        (found, source) = at_place;
    }
    // A record is correlated as the service it names, so only one naming none (or a firing) votes.
    if !is_named && let Some(span_window) = span_window.filter(|_| spans_vote) {
        source.candidate_services = span_candidate(
            org_id,
            reader,
            location_candidates(&found),
            &source.dims,
            span_window,
            identity,
            groups,
        )
        .await
        .into_iter()
        .collect();
    }
    let Some((response, places)) =
        correlate_location(org_id, &found, identity, groups, Some(&source)).await
    else {
        return Ok(None);
    };
    if !is_named
        && let Some((found, mut source)) =
            placed(response.service_name.clone(), places.clone(), source).await?
    {
        // The place came from this service's own rows, so a neighbour found only there cannot win.
        source.candidate_services = vec![response.service_name.clone()];
        let key = service_key(&response.service_name);
        let answer = correlate_location(org_id, &found, identity, groups, Some(&source)).await;
        return Ok(answer
            .filter(|(placed, _)| service_key(&placed.service_name) == key)
            .or(Some((response, places))));
    }
    Ok(Some((response, places)))
}

/// The location's service that the spans `reader` may read vote for; a failure gives none.
#[cfg(feature = "enterprise")]
async fn span_candidate(
    org_id: &str,
    reader: Reader<'_>,
    located: Vec<o2_enterprise::enterprise::service_streams::LocationCandidate>,
    record: &HashMap<String, String>,
    (window, recent): ((i64, i64), bool),
    identity: &ServiceIdentityConfig,
    groups: &[FieldAlias],
) -> Option<String> {
    // The span vote runs a search, so a refused search leaves correlate its other ranks.
    search_service::check_org_search_allowed(org_id).ok()?;
    let started = Instant::now();
    // One candidate needs no vote: correlate names it anyway.
    if located.len() < 2 {
        return None;
    }
    let names: Vec<String> = located.iter().map(|c| c.service.clone()).collect();
    let readable = match reader {
        Reader::System => None,
        Reader::User(user_id) => {
            let wanted = located.iter().flat_map(|c| c.trace_streams.iter().cloned());
            Some(readable_trace_streams(org_id, user_id, wanted.collect()).await)
        }
    };
    let streams = searchable_trace_streams(
        located.iter().map(|c| c.trace_streams.as_slice()),
        |stream| readable.as_ref().is_none_or(|r| r.contains(stream)),
    );
    // Spans the caller may not read must not name the service, even indirectly.
    if streams.is_empty() {
        return None;
    }
    let scope = Scope {
        org: org_id,
        streams: &streams,
        window,
        recent,
    };
    let found = service_for_record(&scope, record, identity, groups, &names).await;
    log::debug!(
        "[correlation] span vote org={org_id} candidates={} streams={} found={found:?} took={:?}",
        names.len(),
        streams.len(),
        started.elapsed()
    );
    found
}

/// The trace `streams` the user may read, by the per-stream check the search path applies.
#[cfg(feature = "enterprise")]
async fn readable_trace_streams(
    org_id: &str,
    user_id: &str,
    streams: Vec<String>,
) -> HashSet<String> {
    use config::meta::service_streams::{RelatedStreams, StreamInfo};
    let related = RelatedStreams {
        logs: vec![],
        traces: streams.into_iter().map(StreamInfo::new).collect(),
        metrics: vec![],
        profiles: vec![],
    };
    let checker = crate::authz::active_checker();
    crate::authz::legacy_readable_related_streams(checker.as_ref(), user_id, org_id, related)
        .await
        .traces
        .into_iter()
        .map(|info| info.stream_name)
        .collect()
}

/// Each distinct candidate trace stream `may_read` keeps, sorted so equal sets look up alike.
#[cfg(any(feature = "enterprise", test))]
fn searchable_trace_streams<'a>(
    candidate_streams: impl IntoIterator<Item = &'a [String]>,
    may_read: impl Fn(&str) -> bool,
) -> Vec<String> {
    candidate_streams
        .into_iter()
        .flatten()
        .filter(|stream| may_read(stream))
        .cloned()
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect()
}

/// [`lookup`], cached per fixed window, stream set and alias mapping.
async fn vote(
    cache: &Mutex<Lookups>,
    source: &impl StreamSource,
    scope: &Scope<'_>,
    record: &Record,
    candidates: &[String],
    groups: &[FieldAlias],
) -> Option<String> {
    if candidates.is_empty() || record.evidence.is_empty() {
        return None;
    }
    let mut streams = scope.streams.to_vec();
    if streams.is_empty() {
        return None;
    }
    streams.sort();
    let keys: BTreeSet<String> = candidates.iter().map(|name| service_key(name)).collect();
    let window = scope.window;
    let mapping = |ids: &mut dyn Iterator<Item = &str>| -> Mapping {
        ids.filter_map(|id| groups.iter().find(|g| g.id == id))
            .map(|g| (g.id.clone(), g.fields.clone()))
            .collect()
    };
    let mapping = [
        mapping(&mut std::iter::once(SERVICE_DIMENSION)),
        mapping(&mut record.location.iter().map(|(id, _)| id.as_str())),
        mapping(&mut record.evidence.iter().map(|(id, _)| id.as_str())),
    ];
    let key = (
        scope.org.to_string(),
        record.cache_entries(),
        keys.into_iter().collect(),
        streams.clone(),
        (!scope.recent).then_some(window),
        mapping,
        record.set_ids(),
    );
    let read = async {
        let (service, searches) =
            lookup(record, candidates, &streams, window, groups, source).await?;
        let answer = service.map(|name| Answer::from([(SERVICE_DIMENSION.to_string(), name)]));
        Ok((answer, searches))
    };
    // A firing's last hour already holds the spans that would name its service.
    held(cache, key, scope.recent, Some(FAIL_TTL), read)
        .await?
        .remove(SERVICE_DIMENSION)
}

/// `read` under the timeout, cached by `key`; a failure is logged, answers nothing and is kept for
/// `fail_ttl`, never when that is `None`.
async fn held(
    cache: &Mutex<Lookups>,
    key: CacheKey,
    hold_misses: bool,
    fail_ttl: Option<Duration>,
    read: impl Future<Output = anyhow::Result<(Option<Answer>, usize)>>,
) -> Option<Answer> {
    let started = Instant::now();
    if let Some(held) = cache
        .lock()
        .expect("record services cache")
        .get(&key, started)
    {
        return held;
    }
    let org = key.0.clone();
    let (answer, ttl) = match tokio::time::timeout(TIMEOUT, read).await {
        Ok(Ok((answer, searches))) => {
            log::debug!(
                "[correlation] record lookup org={org} searches={searches} answer={answer:?} \
                 took={:?}",
                started.elapsed()
            );
            let held = answer.is_some() || hold_misses;
            (answer, Some(if held { HIT_TTL } else { MISS_TTL }))
        }
        Ok(Err(e)) => {
            log::warn!("[correlation] record lookup failed org={org}: {e}");
            (None, fail_ttl)
        }
        Err(_) => {
            log::warn!("[correlation] record lookup timed out org={org} after {TIMEOUT:?}");
            (None, fail_ttl)
        }
    };
    if let Some(ttl) = ttl {
        cache
            .lock()
            .expect("record services cache")
            .put(key, Instant::now(), ttl, answer.clone());
    }
    answer
}

/// Per record dimension, the candidates whose spans show it in any stream; see [`decisive`].
async fn lookup(
    record: &Record,
    candidates: &[String],
    streams: &[String],
    window: (i64, i64),
    groups: &[FieldAlias],
    source: &impl StreamSource,
) -> anyhow::Result<(Option<String>, usize)> {
    let keys: BTreeSet<String> = candidates.iter().map(|name| service_key(name)).collect();
    let schemas = source.schemas(StreamType::Traces, streams).await?;
    let searches: Vec<_> = schemas
        .iter()
        .filter_map(|(stream, fields)| {
            let (sql, counted) = stream_sql(record, &keys, groups, stream, fields)?;
            Some(async move {
                let hits = source.search(StreamType::Traces, stream, sql, window);
                anyhow::Ok((counted, hits.await?))
            })
        })
        .collect();
    let count = searches.len();
    let mut shown = vec![BTreeSet::new(); record.evidence.len()];
    let pages = futures::future::try_join_all(searches).await?;
    // A full page may hide a candidate that also shows a dimension, so nobody is named.
    if pages.iter().any(|(_, hits)| hits.len() > MAX_SERVICES) {
        return Ok((None, count));
    }
    for (counted, hits) in pages {
        for hit in hits {
            let Some(service) = hit.get("service").and_then(json::Value::as_str) else {
                continue;
            };
            for (column, dim) in counted.iter().enumerate() {
                let hits = hit.get(format!("d{column}")).and_then(json::Value::as_f64);
                if hits.is_some_and(|n| n > 0.0) {
                    shown[*dim].insert(service_key(service));
                }
            }
        }
    }
    let Some(winner) = decisive(shown, &keys) else {
        return Ok((None, count));
    };
    let service = candidates
        .iter()
        .find(|name| service_key(name) == winner)
        .cloned();
    Ok((service, count))
}

/// The candidate most single-candidate dimensions name, a tie going to the one most dimensions
/// show; shared dimensions only break ties, so noise can't outvote an id.
fn decisive(shown: Vec<BTreeSet<String>>, keys: &BTreeSet<String>) -> Option<String> {
    let matched: Vec<Vec<&String>> = shown
        .iter()
        .map(|m| m.intersection(keys).collect())
        .collect();
    let alone = matched.iter().filter_map(|m| match m.as_slice() {
        [only] => Some(*only),
        _ => None,
    });
    let tied = leaders(alone);
    let winner = match tied[..] {
        [] => return None,
        [only] => only,
        _ => {
            let shown = matched
                .iter()
                .flatten()
                .copied()
                .filter(|key| tied.contains(key));
            let [only] = leaders(shown)[..] else {
                return None;
            };
            only
        }
    };
    Some(winner.clone())
}

/// The keys `votes` holds most often.
fn leaders<'a>(votes: impl Iterator<Item = &'a String>) -> Vec<&'a String> {
    let mut count: BTreeMap<&String, usize> = BTreeMap::new();
    for key in votes {
        *count.entry(key).or_default() += 1;
    }
    let top = count.values().max().copied().unwrap_or_default();
    count
        .into_iter()
        .filter(|(_, n)| *n == top)
        .map(|(key, _)| key)
        .collect()
}

/// The semantic group `key` names: a group id, else the group listing it as a field.
fn group_of<'a>(key: &str, groups: &'a [FieldAlias]) -> Option<&'a str> {
    groups
        .iter()
        .find(|group| group.id == key)
        .or_else(|| {
            groups
                .iter()
                .find(|group| group.fields.iter().any(|f| f == key))
        })
        .map(|group| group.id.as_str())
}

/// One search counting, per candidate service, the spans matching each record dimension the
/// stream carries; `None` when it lacks the service, the record's location or every other one.
fn stream_sql(
    record: &Record,
    keys: &BTreeSet<String>,
    groups: &[FieldAlias],
    stream: &str,
    fields: &[(String, Kind)],
) -> Option<(String, Vec<usize>)> {
    let service = alias_value(groups, SERVICE_DIMENSION, fields)?;
    let alias = |group: &str| alias_value(groups, group, fields);
    // A span without the location value is kept, as discovery keeps a row missing that dimension.
    let mut filters = record
        .constrained(|group| alias(group).is_some())?
        .into_iter()
        .map(|dim| {
            let (group, value) = &record.location[dim];
            let field = alias(group)?;
            let value = quote_sql_string(value);
            Some(format!(
                "({field} = {value} OR {field} IS NULL OR {field} = '')"
            ))
        })
        .collect::<Option<Vec<_>>>()?;
    let (counted, conditions): (Vec<usize>, Vec<String>) = record
        .evidence
        .iter()
        .enumerate()
        .filter_map(|(dim, (group, value))| Some((dim, equals(groups, group, value, fields)?)))
        .unzip();
    if conditions.is_empty() {
        return None;
    }
    let names: BTreeSet<String> = keys
        .iter()
        .flat_map(|key| service_key_spellings(key))
        .collect();
    filters.push(format!(
        "LOWER(TRIM({service})) IN ({})",
        names
            .iter()
            .map(|name| quote_sql_string(name))
            .collect::<Vec<_>>()
            .join(", ")
    ));
    filters.push(format!("({})", conditions.join(" OR ")));
    let columns: Vec<String> = conditions
        .iter()
        .enumerate()
        .map(|(column, condition)| format!("COUNT(CASE WHEN {condition} THEN 1 END) AS d{column}"))
        .collect();
    let sql = format!(
        "SELECT {service} AS service, {} FROM {} WHERE {} GROUP BY {service} LIMIT {}",
        columns.join(", "),
        quote_identifier(stream),
        filters.join(" AND "),
        MAX_SERVICES + 1
    );
    Some((sql, counted))
}

/// `group` equals `value` in the first alias the row sets, compared by that alias's type.
fn equals(
    groups: &[FieldAlias],
    group: &str,
    value: &str,
    fields: &[(String, Kind)],
) -> Option<String> {
    let text = quote_sql_string(value);
    // `None` when the value can't be of the field's type, so it never matches that field.
    let compare = |name: &str, kind: Kind| {
        let field = quote_identifier(name);
        match kind {
            Kind::Text => Some(format!("{field} = {text}")),
            Kind::Integer => {
                let number = value.parse::<i64>().ok()?;
                Some(format!("CAST({field} AS BIGINT) = {number}"))
            }
            Kind::Float => {
                let number = value.parse::<f64>().ok().filter(|n| n.is_finite())?;
                Some(format!("CAST({field} AS DOUBLE) = {number:?}"))
            }
            Kind::Other => Some(format!("CAST({field} AS VARCHAR) = {text}")),
        }
    };
    match aliases(groups, group, fields).as_slice() {
        [] => None,
        [(name, kind)] => compare(name, *kind),
        many => {
            let arms: Vec<(&str, Option<String>)> = many
                .iter()
                .map(|(name, kind)| (*name, compare(name, *kind)))
                .collect();
            if arms.iter().all(|(_, arm)| arm.is_none()) {
                return None;
            }
            // A set alias the value can't match still takes precedence, so its arm is FALSE.
            let arms: Vec<String> = arms
                .into_iter()
                .map(|(name, arm)| {
                    let field = quote_identifier(name);
                    let arm = arm.unwrap_or_else(|| "FALSE".to_string());
                    format!("WHEN {field} IS NOT NULL THEN {arm}")
                })
                .collect();
            Some(format!("CASE {} END", arms.join(" ")))
        }
    }
}

/// The row's value of `group` as text: its first alias in the schema that the row sets.
fn alias_value(groups: &[FieldAlias], group: &str, fields: &[(String, Kind)]) -> Option<String> {
    let present = aliases(groups, group, fields)
        .into_iter()
        .map(|(name, kind)| {
            let field = quote_identifier(name);
            if kind == Kind::Text {
                field
            } else {
                format!("CAST({field} AS VARCHAR)")
            }
        })
        .collect();
    coalesce(present)
}

/// The schema's fields for `group` in alias order, with their types.
fn aliases<'a>(
    groups: &[FieldAlias],
    group: &str,
    fields: &'a [(String, Kind)],
) -> Vec<(&'a str, Kind)> {
    let Some(group) = groups.iter().find(|g| g.id == group) else {
        return Vec::new();
    };
    group
        .fields
        .iter()
        .filter_map(|name| fields.iter().find(|(field, _)| field == name))
        .map(|(name, kind)| (name.as_str(), *kind))
        .collect()
}

/// The first of `values` that the row sets.
fn coalesce(values: Vec<String>) -> Option<String> {
    match values.as_slice() {
        [] => None,
        [one] => Some(one.clone()),
        many => Some(format!("COALESCE({})", many.join(", "))),
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use arrow::{
        array::{ArrayRef, Int64Array, RecordBatch, StringArray},
        compute::cast,
    };
    use arrow_schema::{Field, Schema};
    use config::meta::correlation::IdentitySet;
    use datafusion::prelude::SessionContext;

    use super::{
        place::{Place, resolve_place},
        *,
    };

    /// Fields the fake streams hold as numbers rather than text.
    const NUMBERS: [(&str, DataType); 2] = [
        ("rack_no", DataType::Int64),
        ("load_avg", DataType::Float64),
    ];

    /// A trace stream as (name, fields, rows); `None` leaves a field unset in that row.
    type Stream = (String, Vec<&'static str>, Vec<Vec<Option<String>>>);

    /// Trace searches run by DataFusion over in-memory streams.
    struct Fake {
        streams: Vec<Stream>,
        fail: bool,
        /// Answers each search's rows in reverse, as an engine may.
        reversed: bool,
        searched: Mutex<Vec<String>>,
        windows: Mutex<Vec<(i64, i64)>>,
    }

    impl Fake {
        fn new(fail: bool) -> Self {
            Self {
                streams: streams(),
                fail,
                reversed: false,
                searched: Mutex::default(),
                windows: Mutex::default(),
            }
        }
    }

    impl StreamSource for Fake {
        async fn schemas(
            &self,
            _: StreamType,
            streams: &[String],
        ) -> anyhow::Result<Vec<(String, Fields)>> {
            Ok(self
                .streams
                .iter()
                .filter(|(s, ..)| streams.contains(s))
                .map(|(s, f, _)| {
                    let fields = f
                        .iter()
                        .map(|f| (f.to_string(), Kind::of(&kind(f)).unwrap()));
                    (s.clone(), fields.collect())
                })
                .collect())
        }

        async fn search(
            &self,
            _: StreamType,
            stream: &str,
            sql: String,
            window: (i64, i64),
        ) -> anyhow::Result<Vec<json::Value>> {
            self.searched.lock().unwrap().push(stream.into());
            self.windows.lock().unwrap().push(window);
            anyhow::ensure!(!self.fail, "search down");
            let (_, fields, rows) = self.streams.iter().find(|(s, ..)| s == stream).unwrap();
            let schema = Schema::new(
                fields
                    .iter()
                    .map(|f| Field::new(*f, kind(f), true))
                    .collect::<Vec<_>>(),
            );
            let columns: Vec<ArrayRef> = (0..fields.len())
                .map(|i| {
                    let text = StringArray::from_iter(rows.iter().map(|r| r[i].clone()));
                    cast(&text, &kind(fields[i])).unwrap()
                })
                .collect();
            let ctx = SessionContext::new();
            ctx.register_batch(stream, RecordBatch::try_new(Arc::new(schema), columns)?)?;
            let mut hits = Vec::new();
            for batch in ctx.sql(&sql).await?.collect().await? {
                for row in 0..batch.num_rows() {
                    let mut hit = json::Map::new();
                    for (i, field) in batch.schema().fields().iter().enumerate() {
                        let value = if *field.data_type() == DataType::Int64 {
                            let n = batch.column(i).as_any().downcast_ref::<Int64Array>();
                            n.unwrap().value(row).into()
                        } else {
                            let text = cast(batch.column(i), &DataType::Utf8)?;
                            let text = text.as_any().downcast_ref::<StringArray>().unwrap();
                            text.value(row).into()
                        };
                        hit.insert(field.name().clone(), value);
                    }
                    hits.push(json::Value::Object(hit));
                }
            }
            if self.reversed {
                hits.reverse();
            }
            Ok(hits)
        }
    }

    fn kind(field: &str) -> DataType {
        let number = NUMBERS.iter().find(|(n, _)| *n == field);
        number.map_or(DataType::Utf8, |(_, kind)| kind.clone())
    }

    fn group(id: &str, fields: &[&str]) -> FieldAlias {
        serde_json::from_value(serde_json::json!({"id": id, "display": id, "fields": fields}))
            .unwrap()
    }

    fn identity() -> ServiceIdentityConfig {
        ServiceIdentityConfig {
            sets: vec![IdentitySet {
                id: "k8s".into(),
                label: "Kubernetes".into(),
                distinguish_by: vec!["k8s-cluster".into(), "k8s-namespace".into()],
            }],
            tracked_alias_ids: vec![],
            service_optional: true,
        }
    }

    fn groups() -> Vec<FieldAlias> {
        vec![
            group(SERVICE_DIMENSION, &["service_name"]),
            group("k8s-cluster", &["k8s_cluster", "service_k8s_cluster_name"]),
            group("k8s-namespace", &["service_k8s_namespace_name"]),
            group("k8s-pod-name", &["k8s_pod_name", "service_k8s_pod_name"]),
            // Org-made dimensions, unknown to any code.
            group("rack", &["rack_id", "rack_no"]),
            group("shelf", &["shelf_id"]),
            group("bin", &["bin_id"]),
            group("http-status", &["http_status"]),
            group("load", &["load_avg"]),
        ]
    }

    fn streams() -> Vec<Stream> {
        let fields = vec![
            "service_name",
            "k8s_cluster",
            "service_k8s_cluster_name",
            "service_k8s_namespace_name",
            "service_k8s_pod_name",
            "rack_id",
            "rack_no",
            "http_status",
        ];
        // (service, cluster, pod, rack id, rack no, status); the cluster sits in its later alias.
        let row = |service: &str, cluster: Option<&str>, pod, rack, rack_no, status| {
            [
                Some(service),
                None,
                cluster,
                cluster.map(|_| "obs"),
                pod,
                rack,
                rack_no,
                Some(status),
            ]
            .map(|v| v.map(String::from))
            .to_vec()
        };
        // More services than one page holds; only the first carries the second dimension.
        let crowd = (0..=MAX_SERVICES)
            .map(|i| {
                let bin = (i == 0).then(|| "y".to_string());
                vec![Some(format!("s{i:02}")), Some("x".to_string()), bin]
            })
            .collect();
        vec![
            (
                "traces".into(),
                fields,
                vec![
                    row(
                        "o2-querier",
                        Some("c1"),
                        Some("q-0"),
                        Some("r1"),
                        None,
                        "200",
                    ),
                    row("o2-router", Some("c1"), Some("r-0"), None, None, "500"),
                    row("openobserve", Some("c1"), Some("o-0"), None, None, "500"),
                    row("o2-ingester", None, Some("i-0"), None, None, "200"),
                    row("beta-querier", Some("c2"), Some("q-0"), None, None, "200"),
                    row("ingest", None, None, Some("r12"), None, "200"),
                    row("export", None, None, None, Some("13"), "200"),
                ],
            ),
            (
                // No cluster field: its same-named pod may run in another cluster.
                "edge".into(),
                vec!["service_name", "service_k8s_pod_name"],
                vec![vec![Some("o2-router".into()), Some("q-0".into())]],
            ),
            (
                "usage".into(),
                vec![
                    "k8s_cluster",
                    "service_k8s_namespace_name",
                    "k8s_pod_name",
                    "rack_id",
                    "http_status",
                ],
                [
                    ["c1", "obs", "db-0", "r9", "200"],
                    ["C2", "obs", "db-0", "r2", "200"],
                    ["C2", "obs", "web-7f", "r2", "200"],
                    ["c2", "obs", "web-7f", "r2", "200"],
                    ["c1", "shop", "web-7f", "r1", "200"],
                    ["c3", "obs", "other-0", "r1", "200"],
                    ["c1.service", "obs", "unit-0", "r1", "200"],
                ]
                .map(|row| row.map(|value| Some(value.to_string())).to_vec())
                .to_vec(),
            ),
            (
                // More spellings of one place than a page holds.
                "crowded".into(),
                vec!["k8s_cluster", "service_k8s_namespace_name", "rack_id"],
                (0..=MAX_SERVICES)
                    .map(|i| {
                        let cluster = format!("{}c1", " ".repeat(i));
                        vec![Some(cluster), Some("obs".into()), Some("r5".into())]
                    })
                    .collect(),
            ),
            (
                "pods".into(),
                vec!["k8s_cluster", "k8s_pod_name"],
                vec![
                    vec![Some("C2".into()), Some("db-0".into())],
                    vec![Some("C2".into()), Some("solo-0".into())],
                ],
            ),
            (
                "seats".into(),
                vec!["k8s_cluster", "k8s_pod_name"],
                vec![vec![Some("c1".into()), Some("other-0".into())]],
            ),
            (
                "crowd".into(),
                vec!["service_name", "shelf_id", "bin_id"],
                crowd,
            ),
            (
                // Only one crowd member shares the first dimension here.
                "shelves".into(),
                vec!["service_name", "shelf_id"],
                vec![vec![Some("s01".into()), Some("x".into())]],
            ),
            (
                "gauges".into(),
                vec!["service_name", "load_avg"],
                vec![
                    vec![Some("export".into()), Some("13".into())],
                    vec![Some("ingest".into()), Some("12.5".into())],
                ],
            ),
        ]
    }

    fn dims(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    fn listed() -> Vec<String> {
        ["traces", "edge", "crowd", "shelves", "gauges"]
            .map(String::from)
            .to_vec()
    }

    #[tokio::test]
    async fn the_candidate_every_decisive_record_dimension_names_wins() {
        // (case, record dims, candidates, search fails, want, streams searched)
        type Row = (
            &'static str,
            Vec<(&'static str, &'static str)>,
            Vec<String>,
            bool,
            Option<&'static str>,
            Vec<&'static str>,
        );
        let location = [("k8s-cluster", "c1"), ("k8s-namespace", "obs")];
        let with = |more: &[(&'static str, &'static str)]| [&location[..], more].concat();
        let names = |names: &[&str]| names.iter().map(|n| n.to_string()).collect::<Vec<_>>();
        let o2 = names(&["O2-Querier ", "o2-router", "openobserve", "o2-ingester"]);
        let crowd: Vec<String> = (0..=MAX_SERVICES).map(|i| format!("s{i:02}")).collect();
        let rows: Vec<Row> = vec![
            (
                "the pod's vote names its service, a cluster-less stream is skipped",
                with(&[("k8s_pod_name", "q-0")]),
                o2.clone(),
                false,
                Some("O2-Querier "),
                vec!["traces"],
            ),
            (
                "a noise dimension other services show does not cancel the instance votes",
                with(&[
                    ("k8s-pod-name", "q-0"),
                    ("rack", "r1"),
                    ("http-status", "500"),
                ]),
                o2.clone(),
                false,
                Some("O2-Querier "),
                vec!["traces"],
            ),
            (
                "a span without the location values still counts",
                with(&[("k8s-pod-name", "i-0")]),
                o2.clone(),
                false,
                Some("o2-ingester"),
                vec!["traces"],
            ),
            (
                "a dimension two candidates show names nobody",
                with(&[("http-status", "500")]),
                o2.clone(),
                false,
                None,
                vec!["traces"],
            ),
            (
                "a custom dimension resolves with no code for it",
                vec![("rack", "r12"), ("unmapped", "x")],
                names(&["ingest", "export"]),
                false,
                Some("ingest"),
                vec!["traces"],
            ),
            (
                "a numeric field votes as text",
                vec![("rack", "13")],
                names(&["ingest", "export"]),
                false,
                Some("export"),
                vec!["traces"],
            ),
            (
                "a float field votes by its number",
                vec![("load", "13")],
                names(&["ingest", "export"]),
                false,
                Some("export"),
                vec!["gauges"],
            ),
            (
                "a stream with more services than one page voids every stream's votes",
                vec![("shelf", "x"), ("bin", "y")],
                crowd,
                false,
                None,
                vec!["crowd", "shelves"],
            ),
            (
                "no instance dimension reads no span",
                with(&[("service", "openobserve")]),
                o2.clone(),
                false,
                None,
                vec![],
            ),
            (
                "a search error names nobody and is held, not searched on every call",
                with(&[("k8s-pod-name", "q-0")]),
                o2,
                true,
                None,
                vec!["traces"],
            ),
        ];
        let listed = listed();
        for (name, pairs, candidates, fail, want, want_searched) in rows {
            let fake = Fake::new(fail);
            let dims = dims(&pairs);
            let cache = Mutex::new(Lookups(LruCache::new(CACHE_SIZE)));
            let scope = Scope {
                org: "org",
                streams: &listed,
                window: (0, WINDOW_US),
                recent: false,
            };
            assert_eq!(
                has_instance_dims(&dims, &identity(), &groups()),
                !want_searched.is_empty(),
                "{name}"
            );
            let record = Record::of(&dims, &identity(), &groups());
            let got = vote(&cache, &fake, &scope, &record, &candidates, &groups()).await;
            assert_eq!(got.as_deref(), want, "{name}");
            let searched = fake.searched.into_inner().unwrap();
            assert_eq!(searched, want_searched, "{name}");
            if fail {
                let again = Fake::new(false);
                let held = vote(&cache, &again, &scope, &record, &candidates, &groups()).await;
                assert_eq!(held, None, "{name}");
                assert!(again.searched.into_inner().unwrap().is_empty(), "{name}");
            }
        }
    }

    /// A service seen in several clusters, whose record names none of them.
    #[tokio::test]
    async fn the_one_place_that_holds_the_records_values_is_its_place() {
        /// How the searches end: an answer, an error, or a page too full to show every place.
        #[derive(Clone, Copy, PartialEq)]
        enum Search {
            Answers,
            Fails,
            FullPage,
        }
        let shared = ["usage"].as_slice();
        // (case, record dims, streams of c1 and of c2, how the search ends, want, streams searched)
        type Row = (
            &'static str,
            Vec<(&'static str, &'static str)>,
            [&'static [&'static str]; 2],
            Search,
            Option<&'static str>,
            Vec<&'static str>,
        );
        let rows: Vec<Row> = vec![
            (
                "one place holds the value, answered as the stream spells it",
                vec![("k8s_pod_name", "web-7f"), ("http-status", "200")],
                [shared, shared],
                Search::Answers,
                Some("C2"),
                vec!["usage"],
            ),
            (
                "a custom dimension places it with no code for it",
                vec![("rack", "r9")],
                [shared, shared],
                Search::Answers,
                Some("c1"),
                vec!["usage"],
            ),
            (
                "the same value in both places",
                vec![("k8s-pod-name", "db-0")],
                [shared, shared],
                Search::Answers,
                None,
                vec!["usage"],
            ),
            (
                "dimensions that name different places",
                vec![("k8s-pod-name", "web-7f"), ("rack", "r9")],
                [shared, shared],
                Search::Answers,
                None,
                vec!["usage"],
            ),
            (
                "the value runs only outside the candidate places",
                vec![("k8s-pod-name", "other-0")],
                [shared, shared],
                Search::Answers,
                None,
                vec!["usage"],
            ),
            (
                "a cluster whose name only adds a unit suffix is another place",
                vec![("k8s-pod-name", "unit-0")],
                [shared, shared],
                Search::Answers,
                None,
                vec!["usage"],
            ),
            (
                "one value of the record is missing where another singles the place out",
                vec![("rack", "r9"), ("k8s-pod-name", "gone-0")],
                [shared, shared],
                Search::Answers,
                Some("c1"),
                vec!["usage"],
            ),
            (
                "more of the record's values are missing there than single it out",
                vec![
                    ("rack", "r9"),
                    ("k8s-pod-name", "gone-0"),
                    ("http-status", "500"),
                ],
                [shared, shared],
                Search::Answers,
                None,
                vec!["usage"],
            ),
            (
                "no field besides the service and the place's own",
                vec![("service", "web"), ("k8s-namespace", "obs")],
                [shared, shared],
                Search::Answers,
                None,
                vec![],
            ),
            (
                "a dimension the other place's streams lack cannot rule it out",
                vec![("k8s-pod-name", "db-0"), ("rack", "r9")],
                [shared, &["pods"]],
                Search::Answers,
                None,
                vec!["pods", "usage"],
            ),
            (
                "a third stream with the same fields holds the value in the other place",
                vec![("k8s-pod-name", "db-0")],
                [&["pods", "seats", "usage"], &["pods", "seats", "usage"]],
                Search::Answers,
                None,
                vec!["pods", "seats", "usage"],
            ),
            (
                "the value shows in a stream the other place never reports in",
                vec![("k8s-pod-name", "solo-0")],
                [shared, &["pods"]],
                Search::Answers,
                None,
                vec!["pods", "usage"],
            ),
            (
                "a stream the other place reports no such dimension in rules nothing out",
                vec![("k8s-pod-name", "solo-0")],
                [&["pods", "usage"], &["pods"]],
                Search::Answers,
                None,
                vec!["pods", "usage"],
            ),
            (
                "a neighbour's values in the other place rule nothing out",
                vec![("k8s-pod-name", "r-0"), ("service", "o2-router")],
                [&["traces"], &["traces"]],
                Search::Answers,
                None,
                vec!["traces"],
            ),
            (
                "the service's own values in the other place rule it out",
                vec![("k8s-pod-name", "r-0"), ("service", "beta-querier")],
                [&["traces"], &["traces"]],
                Search::Answers,
                Some("c1"),
                vec!["traces"],
            ),
            (
                "a place no stream can rule out",
                vec![("k8s-pod-name", "web-7f")],
                [shared, &["edge"]],
                Search::Answers,
                None,
                vec![],
            ),
            (
                "a search error places nothing",
                vec![("k8s-pod-name", "web-7f")],
                [shared, shared],
                Search::Fails,
                None,
                vec!["usage"],
            ),
            (
                "a page too full to show every place places nothing",
                vec![("rack", "r5")],
                [&["crowded"], &["crowded"]],
                Search::FullPage,
                None,
                vec!["crowded"],
            ),
        ];
        let place = |cluster: &str, streams: &[&str]| Place {
            dims: [("k8s-cluster", cluster), ("k8s-namespace", "obs")]
                .map(|(id, value)| (id.to_string(), value.to_string()))
                .into(),
            streams: streams
                .iter()
                .map(|s| (StreamType::Metrics, s.to_string()))
                .collect(),
        };
        for (name, pairs, [first, second], search, want, want_searched) in rows {
            let places = [place("c1", first), place("c2", second)];
            let dims = dims(&pairs);
            let window = (0, WINDOW_US);
            let fail = search == Search::Fails;
            // Only an answer is kept; a failed or partial search runs again on the next request.
            let again = match search {
                Search::Answers => vec![],
                Search::Fails | Search::FullPage => want_searched.clone(),
            };
            // The engine returns rows in any order, and the answer must not follow it.
            for reversed in [false, true] {
                let cache = Mutex::new(Lookups(LruCache::new(CACHE_SIZE)));
                for searched in [want_searched.clone(), again.clone()] {
                    let fake = Fake {
                        reversed,
                        ..Fake::new(fail)
                    };
                    let got =
                        resolve_place(&cache, &fake, "org", &dims, &places, window, &groups())
                            .await;
                    let cluster = got.as_ref().map(|place| place["k8s-cluster"].as_str());
                    assert_eq!(cluster, want, "{name}, reversed {reversed}");
                    let read = fake.searched.into_inner().unwrap();
                    assert_eq!(read, searched, "{name}, reversed {reversed}");
                }
            }
            // A record that names its cluster leaves one place, so there is nothing to search.
            let cache = Mutex::new(Lookups(LruCache::new(CACHE_SIZE)));
            let fake = Fake::new(fail);
            let one = &places[..1];
            let got = resolve_place(&cache, &fake, "org", &dims, one, window, &groups()).await;
            assert_eq!(got, None, "{name}");
            assert!(fake.searched.into_inner().unwrap().is_empty(), "{name}");
        }
        // c1 is known by its cluster alone, so its pod in another namespace still counts.
        let mut places = [place("c1", shared), place("c2", shared)];
        places[0].dims.remove("k8s-namespace");
        let cache = Mutex::new(Lookups(LruCache::new(CACHE_SIZE)));
        let (fake, dims) = (Fake::new(false), dims(&[("k8s-pod-name", "web-7f")]));
        let window = (0, WINDOW_US);
        let got = resolve_place(&cache, &fake, "org", &dims, &places, window, &groups()).await;
        assert_eq!(got, None, "places known by different dimensions");
        // Moving a stream to the other place is another lookup, though the same streams are read.
        for lists in [
            [&["pods", "usage"][..], shared],
            [shared, &["pods", "usage"]],
        ] {
            let fake = Fake::new(false);
            let places = [place("c1", lists[0]), place("c2", lists[1])];
            resolve_place(&cache, &fake, "org", &dims, &places, window, &groups()).await;
            assert!(!fake.searched.into_inner().unwrap().is_empty(), "{lists:?}");
        }
        // The key holds a digest of the place listing, so a long listing keeps it as small.
        let many: Vec<String> = (0..200).map(|i| format!("metric_{i}")).collect();
        let mut sizes = Vec::new();
        for extra in [&many[..0], &many[..]] {
            let cache = Mutex::new(Lookups(LruCache::new(CACHE_SIZE)));
            let mut places = [place("c1", shared), place("c2", shared)];
            let extra = extra.iter().map(|s| (StreamType::Metrics, s.clone()));
            places[1].streams.extend(extra);
            let fake = Fake::new(false);
            resolve_place(&cache, &fake, "org", &dims, &places, window, &groups()).await;
            let held = cache.lock().unwrap();
            sizes.extend(held.0.iter().map(|(key, _)| format!("{key:?}").len()));
        }
        assert_eq!(sizes.len(), 2, "both lookups are kept");
        assert_eq!(sizes[0], sizes[1], "the key does not grow with the listing");
    }

    /// A record whose pod places its service in one of two clusters is correlated there, as the
    /// service it names or, naming none, as the one its location picked.
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn a_record_is_correlated_at_the_place_its_values_prove() {
        use o2_enterprise::enterprise::service_streams::{
            ServiceMetadata, ServiceStreams, StreamInfo, cache::update_services_cache,
        };
        let stream = |kind, name: &str| StreamInfo::with_type(name.to_string(), kind);
        let row = |service: &str, place: &[(&str, &str)]| ServiceMetadata {
            service_name: service.into(),
            streams: match service {
                "web" => ServiceStreams {
                    metrics: [stream(StreamType::Metrics, "usage")].into(),
                    ..Default::default()
                },
                "node-agent" => ServiceStreams {
                    logs: [stream(StreamType::Logs, "agent_logs")].into(),
                    ..Default::default()
                },
                _ => ServiceStreams {
                    traces: [stream(StreamType::Traces, "traces")].into(),
                    ..Default::default()
                },
            },
            last_seen: 0,
            disambiguation: dims(place),
            set_id: "k8s".into(),
            all_dimensions: dims(&[("service", service)]),
            field_name_mapping: dims(&[("service", "service_name")]),
        };
        let at = |cluster| [("k8s-cluster", cluster), ("k8s-namespace", "obs")];
        // (case, request location, the other services' rows)
        let cases = [
            (
                "the service the record names",
                vec![("service", "web"), ("k8s-namespace", "obs")],
                vec![row("o2-querier", &at("c1")), row("beta-querier", &at("c2"))],
            ),
            (
                "naming none, the service its location picked, though a neighbour shares the cluster",
                vec![("k8s-namespace", "obs")],
                vec![row("node-agent", &[("k8s-cluster", "c2")])],
            ),
        ];
        let (identity, groups, window) = (identity(), groups(), (0, WINDOW_US));
        for (i, (name, location, others)) in cases.into_iter().enumerate() {
            let org = format!("record_placed_{i}");
            let rows = others
                .into_iter()
                .chain([row("web", &at("c1")), row("web", &at("c2"))])
                .map(|row| (row.get_key().to_cache_key(), row))
                .collect();
            update_services_cache(&org, &rows).await;
            let location = dims(&location);
            let mut record = location.clone();
            record.extend(dims(&[("k8s-pod-name", "web-7f"), ("rack", "r1")]));

            // The lookup the request makes for web, read from the fake streams into the shared
            // cache.
            let mut placed = record.clone();
            placed.insert(SERVICE_DIMENSION.into(), "web".into());
            let fake = Fake::new(false);
            let places = ["c1", "c2"].map(|cluster| Place {
                dims: dims(&at(cluster)).into_iter().collect(),
                streams: [(StreamType::Metrics, "usage".to_string())].into(),
            });
            let place = resolve_place(&CACHE, &fake, &org, &placed, &places, window, &groups).await;
            assert!(place.is_some(), "{name}: the pod runs in one cluster");
            let spans = Spans::Window(window);
            let found = correlate_from_source(
                &org,
                Reader::System,
                &location,
                &record,
                spans,
                &identity,
                &groups,
            )
            .await
            .unwrap()
            .expect("the service has rows");
            assert_eq!(found.service_name, "web", "{name}");
            assert_eq!(found.matched_dimensions["k8s-cluster"], "C2", "{name}");
            assert!(found.ambiguous_locations.is_empty(), "{name}");
        }
    }

    #[test]
    fn the_window_is_the_requests_last_hour_else_the_hour_before_now() {
        let hour = WINDOW_US;
        for (start, end, want) in [
            (Some(10), Some(20), (10, 20)),
            (Some(0), Some(3 * hour), (2 * hour, 3 * hour)),
            (Some(20), Some(10), (5 * hour - hour, 5 * hour)),
            (None, Some(20), (4 * hour, 5 * hour)),
        ] {
            assert_eq!(window(start, end, 5 * hour), want, "{start:?}..{end:?}");
        }
    }

    #[test]
    fn a_search_ends_when_the_lookups_hold_does() {
        let t0 = Instant::now();
        let live = Live("org", t0 + TIMEOUT);
        // (milliseconds left of the hold, the search's own timeout in whole seconds)
        for (left, want) in [(5_000, 5), (1_200, 2), (0, 1)] {
            let now = t0 + TIMEOUT - Duration::from_millis(left);
            let request = live.request(String::new(), (0, 1), now);
            assert_eq!(request.timeout, want, "{left} ms left");
        }
    }

    #[tokio::test]
    async fn a_lookup_is_reused_for_its_window_or_any_recent_minute_and_its_stream_list() {
        let mut cache = Lookups(LruCache::new(CACHE_SIZE));
        let key: CacheKey = (
            "org".into(),
            vec![("rack".into(), "r12".into())],
            vec!["ingest".into()],
            vec!["traces".into()],
            Some((0, 1)),
            Default::default(),
            vec![],
        );
        let t0 = Instant::now();
        let at = |secs| t0 + Duration::from_secs(secs);
        cache.put(key.clone(), t0, MISS_TTL, None);
        assert_eq!(cache.get(&key, at(10)), Some(None), "a fresh miss is held");
        assert_eq!(
            cache.get(&key, at(31)),
            None,
            "spans that land later are read"
        );
        let ingest = Answer::from([(SERVICE_DIMENSION.to_string(), "ingest".to_string())]);
        cache.put(key.clone(), at(31), HIT_TTL, Some(ingest.clone()));
        cache.put(key.clone(), at(32), FAIL_TTL, None);
        assert_eq!(
            cache.get(&key, at(33)),
            Some(Some(ingest)),
            "a late empty lookup keeps the resolved record"
        );
        assert_eq!(cache.get(&key, at(32 + 600)), None);

        let cache = Mutex::new(Lookups(LruCache::new(CACHE_SIZE)));
        let record = Record::of(&dims(&[("rack", "r12")]), &identity(), &groups());
        let candidates = ["ingest".to_string(), "export".to_string()];
        let all = listed();
        // A caller who may not read `edge` passes a shorter list.
        let fewer = ["traces", "crowd"].map(String::from).to_vec();
        let span = 300_000_000;
        let minute = 60_000_000;
        // (case, window, recent, streams passed, window searched)
        for (case, window, recent, streams, want) in [
            (
                "a first open reads spans",
                (0, span),
                false,
                &fewer,
                Some((0, span)),
            ),
            (
                "a reopen of the same window is cached",
                (0, span),
                false,
                &fewer,
                None,
            ),
            (
                "another window reads again",
                (3 * span, 4 * span),
                false,
                &fewer,
                Some((3 * span, 4 * span)),
            ),
            (
                "a caller who may read more streams reads again",
                (0, span),
                false,
                &all,
                Some((0, span)),
            ),
            (
                "the shorter list keeps its own entry",
                (0, span),
                false,
                &fewer,
                None,
            ),
            (
                "a firing reads the hour before now",
                (0, WINDOW_US),
                true,
                &fewer,
                Some((0, WINDOW_US)),
            ),
            (
                "the same record firing a minute later is cached",
                (minute, WINDOW_US + minute),
                true,
                &fewer,
                None,
            ),
        ] {
            let fake = Fake::new(false);
            let scope = Scope {
                org: "org",
                streams,
                window,
                recent,
            };
            let got = vote(&cache, &fake, &scope, &record, &candidates, &groups()).await;
            assert_eq!(got.as_deref(), Some("ingest"), "{case}");
            let searched = fake.windows.into_inner().unwrap().first().copied();
            assert_eq!(searched, want, "{case}");
        }
    }

    #[test]
    fn only_trace_streams_the_caller_may_read_reach_the_span_lookup() {
        let shop = vec!["shop".to_string(), "shared".to_string()];
        let billing = vec!["billing_secret".to_string(), "shared".to_string()];
        let candidates = [shop.as_slice(), billing.as_slice()];
        assert_eq!(
            searchable_trace_streams(candidates, |stream| stream != "billing_secret"),
            vec!["shared".to_string(), "shop".to_string()],
            "an unreadable stream is dropped before the lookup"
        );
        assert!(
            searchable_trace_streams(candidates, |_| false).is_empty(),
            "a caller who may read none gives the lookup no streams"
        );
    }
}
