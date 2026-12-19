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

//! What the Advisor's pages read: the last run's rows, kept to the streams the caller can read.

use std::{
    cmp::Ordering,
    collections::{BTreeMap, HashMap, HashSet},
};

use config::meta::{
    stream::StreamType,
    telemetry_advisor::{
        ANALYSED_STREAM_TYPES, FieldStats, Finding, FindingKind, ObjectRef, RefRole, RowHead,
        SensitiveHits, StreamSample, StreamVolume, finding_key, is_product_owned_stream,
    },
};
use infra::table::entity::advisor_ignores::Model as Ignore;
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const DEFAULT_PAGE_SIZE: usize = 50;
pub const MAX_PAGE_SIZE: usize = 500;
const MAX_REASON_CHARS: usize = 1_000;

/// The readable `(type, name)` pairs, as `authz::list` answers them.
pub type StreamSet = HashSet<(StreamType, String)>;

/// `page` counts from 1.
#[derive(Clone, Debug, Default, Deserialize, utoipa::IntoParams)]
#[serde(default)]
pub struct PageParams {
    pub page: Option<usize>,
    pub page_size: Option<usize>,
}

/// A list's direction; without one, names sort ascending and figures descending.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum SortOrder {
    Asc,
    Desc,
}

#[derive(Clone, Debug, PartialEq, Serialize, utoipa::ToSchema)]
pub struct Page<T> {
    pub total: usize,
    pub page: usize,
    pub page_size: usize,
    pub items: Vec<T>,
}

/// The run summary a page shows, as the facts stream stores it.
#[derive(Clone, Debug, Default, PartialEq, Deserialize, Serialize, utoipa::ToSchema)]
pub struct LastRun {
    #[serde(alias = "_timestamp")]
    pub finished_at: i64,
    pub run_id: String,
    pub region: String,
    pub streams_total: u64,
    pub streams_failed: u64,
    pub duration_ms: i64,
    #[serde(default)]
    pub error: Option<String>,
    /// Streams of the scheduled draw done, failed and left after this run, when it sampled.
    #[serde(default)]
    pub draw_sampled: Option<u64>,
    #[serde(default)]
    pub draw_failed: Option<u64>,
    #[serde(default)]
    pub draw_left: Option<u64>,
    #[serde(default)]
    pub pattern_days: Option<u32>,
}

#[derive(Clone, Debug, PartialEq, Serialize, utoipa::ToSchema)]
pub struct IgnoreView {
    pub id: String,
    pub reason: Option<String>,
    pub created_by: String,
    pub created_at: i64,
}

impl From<&Ignore> for IgnoreView {
    fn from(ignore: &Ignore) -> Self {
        Self {
            id: ignore.id.clone(),
            reason: ignore.reason.clone(),
            created_by: ignore.created_by.clone(),
            created_at: ignore.created_at,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, utoipa::ToSchema)]
pub struct FindingView {
    pub stream_type: StreamType,
    pub stream_name: String,
    #[serde(flatten)]
    pub finding: Finding,
    /// Present when a user took the judgment off the list.
    pub ignore: Option<IgnoreView>,
}

/// Which judgments a list shows: the open ones by default.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum IgnoreState {
    #[default]
    Open,
    Ignored,
    All,
}

#[derive(Clone, Copy, Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum FindingGroup {
    IndexAdvice,
    StreamSummary,
}

impl FindingGroup {
    pub(super) fn kinds(self) -> &'static [FindingKind] {
        match self {
            Self::IndexAdvice => &[
                FindingKind::IndexAdd,
                FindingKind::IndexRemove,
                FindingKind::IndexAddFullText,
                FindingKind::QueryUseMatchAll,
                FindingKind::QueryUseStrMatch,
            ],
            Self::StreamSummary => &[
                FindingKind::UnusedStream,
                FindingKind::FieldCount,
                FindingKind::MixedSignals,
            ],
        }
    }
}

#[derive(Clone, Debug, Default, Deserialize, utoipa::IntoParams)]
#[serde(default)]
pub struct FindingParams {
    pub kind: Option<FindingKind>,
    #[param(inline)]
    pub group: Option<FindingGroup>,
    pub stream_type: Option<StreamType>,
    /// One stream's judgments, for its detail page.
    pub stream_name: Option<String>,
    #[param(inline)]
    pub state: IgnoreState,
    #[param(inline)]
    pub sort: FindingSort,
    #[param(inline)]
    pub order: Option<SortOrder>,
    pub page: Option<usize>,
    pub page_size: Option<usize>,
}

impl FindingParams {
    pub fn paging(&self) -> PageParams {
        PageParams {
            page: self.page,
            page_size: self.page_size,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum FindingSort {
    Kind,
    Stream,
    #[default]
    Volume,
}

#[derive(Clone, Debug, PartialEq, Serialize, utoipa::ToSchema)]
pub struct StreamView {
    pub stream_type: StreamType,
    pub stream_name: String,
    #[serde(flatten)]
    pub volume: StreamVolume,
    pub open_findings: usize,
    /// Open judgments by kind, so a list can say what its count is made of.
    pub open_by_kind: BTreeMap<String, usize>,
    pub unused: bool,
}

#[derive(Clone, Debug, Default, Deserialize, utoipa::IntoParams)]
#[serde(default)]
pub struct StreamParams {
    pub stream_type: Option<StreamType>,
    /// Part of the stream name.
    pub q: Option<String>,
    pub unused: Option<bool>,
    #[param(inline)]
    pub sort: StreamSort,
    #[param(inline)]
    pub order: Option<SortOrder>,
    pub page: Option<usize>,
    pub page_size: Option<usize>,
}

impl StreamParams {
    pub fn paging(&self) -> PageParams {
        PageParams {
            page: self.page,
            page_size: self.page_size,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum StreamSort {
    Name,
    #[default]
    Volume,
    Rows,
    LastQueried,
    Queries,
    Objects,
    Open,
}

#[derive(Clone, Debug, PartialEq, Serialize, utoipa::ToSchema)]
pub struct DayQueries {
    pub day: i64,
    pub queries: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, utoipa::ToSchema)]
pub struct UsageView {
    pub window_days: i32,
    pub days: Vec<DayQueries>,
    /// Searches of the stream whose text could not be parsed into fields.
    pub unparsed_searches: u64,
    pub objects: Vec<ObjectRef>,
    /// Saved objects that read the stream but the caller cannot open.
    pub hidden_objects: usize,
    pub not_checked: Vec<String>,
}

/// A field's use over the window and, once the stream is sampled, what the sample measured.
#[derive(Clone, Debug, Default, PartialEq, Serialize, utoipa::ToSchema)]
pub struct FieldView {
    pub name: String,
    pub data_type: String,
    pub index_kinds: Vec<String>,
    pub filtered: u64,
    pub grouped: u64,
    pub selected: u64,
    /// Estimates from the sampled files; absent until sampled or when sizes are not available.
    pub compressed_bytes: Option<u64>,
    pub share: Option<f64>,
    /// Sampled rows where the field is null, missing or empty.
    pub empty_ratio: Option<f64>,
    pub avg_value_bytes: Option<f64>,
    pub distinct_in_sample: Option<u64>,
    /// The last run judged it unused or sensitive, and nobody ignored that.
    pub unused: bool,
    pub sensitive: bool,
    /// Patterns its sampled values matched often enough to count.
    pub patterns: Vec<SensitiveHits>,
}

/// The field table; the sample's figures come from the stream's latest sample, if any.
#[derive(Clone, Debug, PartialEq, Serialize, utoipa::ToSchema)]
pub struct FieldsView {
    pub sampled: bool,
    pub sample: Option<StreamSample>,
    pub window_days: i32,
    /// The run whose judgments set `unused` and `sensitive`; a newer sample waits for the next.
    pub judged_at: Option<i64>,
    pub fields: Page<FieldView>,
}

/// Fields with few values in the latest sample, the candidates for the value distribution.
#[derive(Clone, Debug, Default, PartialEq, Serialize, utoipa::ToSchema)]
pub struct ValueFieldsView {
    pub sampled: bool,
    pub sample: Option<StreamSample>,
    pub fields: Vec<FieldStats>,
}

/// An Analyse request that was accepted; the sample is written when it finishes.
#[derive(Clone, Debug, PartialEq, Serialize, utoipa::ToSchema)]
pub struct AnalyseView {
    pub status: String,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum FieldFlag {
    #[default]
    All,
    Unused,
    Sensitive,
}

/// Size first once sampled; until then, how often searches use the field.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum FieldSort {
    Size,
    Name,
    Queries,
    Type,
    Empty,
    AvgValue,
    Distinct,
    Filtered,
    Grouped,
    Selected,
}

#[derive(Clone, Debug, Default, Deserialize, utoipa::IntoParams)]
#[serde(default)]
pub struct FieldParams {
    /// Part of the field name.
    pub q: Option<String>,
    #[param(inline)]
    pub flag: FieldFlag,
    #[param(inline)]
    pub sort: Option<FieldSort>,
    #[param(inline)]
    pub order: Option<SortOrder>,
    pub page: Option<usize>,
    pub page_size: Option<usize>,
}

impl FieldParams {
    pub fn paging(&self) -> PageParams {
        PageParams {
            page: self.page,
            page_size: self.page_size,
        }
    }
}

/// One stream's latest sample, as its rows read back.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct LatestSample {
    pub sample: StreamSample,
    pub fields: HashMap<String, FieldStats>,
    pub hits: Vec<SensitiveHits>,
}

impl LatestSample {
    /// `None` when the rows hold no sample row, so a stream is never shown as sampled by mistake.
    pub fn from_rows(rows: &[Value]) -> Option<Self> {
        let mut latest = Self::default();
        let mut found = false;
        for row in rows {
            match row["kind"].as_str() {
                Some("stream_sample") => {
                    latest.sample = serde_json::from_value(row.clone()).ok()?;
                    found = true;
                }
                Some("field_stats") => {
                    if let Ok(stats) = serde_json::from_value::<FieldStats>(row.clone()) {
                        latest.fields.insert(stats.field.clone(), stats);
                    }
                }
                Some("sensitive_hits") => {
                    latest
                        .hits
                        .extend(serde_json::from_value::<SensitiveHits>(row.clone()));
                }
                _ => {}
            }
        }
        found.then_some(latest)
    }
}

/// The open `unused_field` and `sensitive_field` judgments of one stream.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct FieldFlags {
    pub unused: HashSet<String>,
    pub sensitive: HashSet<String>,
}

impl FieldFlags {
    pub fn from_findings(views: &[FindingView]) -> Self {
        let mut flags = Self::default();
        for view in views.iter().filter(|v| v.ignore.is_none()) {
            let field = view.finding.field.clone();
            match view.finding.kind {
                FindingKind::UnusedField => {
                    flags.unused.insert(field);
                }
                FindingKind::SensitiveField => {
                    flags.sensitive.insert(field);
                }
                _ => {}
            }
        }
        flags
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, utoipa::ToSchema)]
pub struct SummaryView {
    pub last_run: Option<LastRun>,
    pub window_days: i32,
    /// The query history read so far, in microseconds.
    pub history_from: Option<i64>,
    pub history_to: Option<i64>,
    pub open_by_kind: BTreeMap<String, usize>,
    /// Streams with a sample from the last 7 days, by stream type.
    pub streams_sampled: BTreeMap<String, u64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub struct IgnoreRequest {
    pub kind: FindingKind,
    pub stream_type: StreamType,
    pub stream_name: String,
    /// Empty or absent for a judgment about the whole stream.
    #[serde(default)]
    pub field: String,
    #[serde(default)]
    pub reason: Option<String>,
}

#[derive(Debug, thiserror::Error)]
pub enum ReadError {
    #[error("{0}")]
    Invalid(String),
    #[error("{0}")]
    NotFound(String),
    #[error("{0}")]
    Conflict(String),
    /// The caller lacks the permission of the feature the Advisor would write to.
    #[error("{0}")]
    Forbidden(String),
    #[cfg(feature = "enterprise")]
    #[error(transparent)]
    Authz(#[from] crate::authz::list::AuthzUnavailable),
    #[error(transparent)]
    Other(anyhow::Error),
}

impl From<anyhow::Error> for ReadError {
    fn from(error: anyhow::Error) -> Self {
        #[cfg(feature = "enterprise")]
        if let Some(outage) = crate::authz::unavailable::list_unavailable(&error) {
            return Self::Authz(crate::authz::unavailable::unavailable(
                crate::authz::unavailable::SITE_PERMISSION_CHECK,
                outage,
            ));
        }
        #[cfg(feature = "enterprise")]
        if let Some(outage) = error
            .downcast_ref::<infra::errors::Error>()
            .and_then(crate::authz::unavailable::search_unavailable)
        {
            return Self::Authz(crate::authz::unavailable::unavailable(
                crate::authz::unavailable::SITE_STREAM_CHECK,
                outage,
            ));
        }
        Self::Other(error)
    }
}

impl From<infra::errors::Error> for ReadError {
    fn from(error: infra::errors::Error) -> Self {
        #[cfg(feature = "enterprise")]
        if let Some(outage) = crate::authz::unavailable::search_unavailable(&error) {
            return Self::Authz(crate::authz::unavailable::unavailable(
                crate::authz::unavailable::SITE_STREAM_CHECK,
                outage,
            ));
        }
        Self::Other(error.into())
    }
}

pub fn validate_ignore(org: &str, request: &IgnoreRequest) -> Result<(), ReadError> {
    let invalid = |reason: &str| Err(ReadError::Invalid(reason.to_string()));
    if !ANALYSED_STREAM_TYPES.contains(&request.stream_type)
        || request.stream_name.is_empty()
        || is_product_owned_stream(org, &request.stream_name)
    {
        return invalid("the Advisor does not judge this stream");
    }
    if request.kind.names_field() == request.field.is_empty() {
        return invalid(
            "unused_stream, field_count and mixed_signals name no field; the other judgments name one",
        );
    }
    if request
        .reason
        .as_ref()
        .is_some_and(|r| r.chars().count() > MAX_REASON_CHARS)
    {
        return invalid("the reason is longer than 1000 characters");
    }
    Ok(())
}

pub fn paged<T>(items: Vec<T>, params: &PageParams) -> Page<T> {
    let page_size = params
        .page_size
        .unwrap_or(DEFAULT_PAGE_SIZE)
        .clamp(1, MAX_PAGE_SIZE);
    let page = params.page.unwrap_or(1).max(1);
    let total = items.len();
    let items = items
        .into_iter()
        .skip((page - 1).saturating_mul(page_size))
        .take(page_size)
        .collect();
    Page {
        total,
        page,
        page_size,
        items,
    }
}

/// `None` reads every stream.
pub fn can_read(readable: &Option<StreamSet>, stream_type: StreamType, name: &str) -> bool {
    readable
        .as_ref()
        .is_none_or(|set| set.contains(&(stream_type, name.to_string())))
}

/// Every judgment of the run on a readable stream, with its ignore, largest volume first.
pub fn finding_views(
    rows: &[Value],
    ignores: &[Ignore],
    readable: &Option<StreamSet>,
) -> Vec<FindingView> {
    let by_key: HashMap<String, &Ignore> = ignores
        .iter()
        .map(|ignore| (ignore_key(ignore), ignore))
        .collect();
    let mut views: Vec<FindingView> = rows
        .iter()
        .filter_map(|row| {
            let head: RowHead = serde_json::from_value(row.clone()).ok()?;
            let finding: Finding = serde_json::from_value(row.clone()).ok()?;
            can_read(readable, head.stream_type, &head.stream_name).then(|| FindingView {
                ignore: by_key
                    .get(&finding.finding_key)
                    .map(|i| IgnoreView::from(*i)),
                stream_type: head.stream_type,
                stream_name: head.stream_name,
                finding,
            })
        })
        .collect();
    views.sort_by(|a, b| {
        b.finding
            .est_bytes_per_day
            .total_cmp(&a.finding.est_bytes_per_day)
            .then_with(|| a.finding.finding_key.cmp(&b.finding.finding_key))
    });
    views
}

pub fn select_findings(views: Vec<FindingView>, params: &FindingParams) -> Vec<FindingView> {
    let mut views: Vec<FindingView> = views
        .into_iter()
        .filter(|view| params.kind.is_none_or(|kind| view.finding.kind == kind))
        .filter(|view| {
            params
                .group
                .is_none_or(|group| group.kinds().contains(&view.finding.kind))
        })
        .filter(|view| params.stream_type.is_none_or(|t| view.stream_type == t))
        .filter(|view| {
            params
                .stream_name
                .as_deref()
                .is_none_or(|name| view.stream_name == name)
        })
        .filter(|view| match params.state {
            IgnoreState::Open => view.ignore.is_none(),
            IgnoreState::Ignored => view.ignore.is_some(),
            IgnoreState::All => true,
        })
        .collect();
    let named = matches!(params.sort, FindingSort::Kind | FindingSort::Stream);
    views.sort_by(|a, b| {
        let first = match params.sort {
            FindingSort::Kind => a.finding.kind.as_str().cmp(b.finding.kind.as_str()),
            FindingSort::Stream => {
                (&a.stream_name, &a.finding.field).cmp(&(&b.stream_name, &b.finding.field))
            }
            FindingSort::Volume => a
                .finding
                .est_bytes_per_day
                .total_cmp(&b.finding.est_bytes_per_day),
        };
        directed(first, params.order, named)
            .then_with(|| a.finding.finding_key.cmp(&b.finding.finding_key))
    });
    views
}

/// Open judgments by kind, which is what an ignore takes out of the counts.
pub fn open_counts(views: &[FindingView]) -> BTreeMap<String, usize> {
    let mut counts = BTreeMap::new();
    for view in views.iter().filter(|view| view.ignore.is_none()) {
        *counts
            .entry(view.finding.kind.as_str().to_string())
            .or_default() += 1;
    }
    counts
}

pub fn stream_views(
    rows: &[Value],
    open: &[FindingView],
    readable: &Option<StreamSet>,
    params: &StreamParams,
) -> Vec<StreamView> {
    let mut findings: HashMap<(StreamType, &str), BTreeMap<String, usize>> = HashMap::new();
    for view in open {
        *findings
            .entry((view.stream_type, view.stream_name.as_str()))
            .or_default()
            .entry(view.finding.kind.as_str().to_string())
            .or_default() += 1;
    }
    let needle = params.q.as_deref().map(str::to_lowercase);
    let mut views: Vec<StreamView> = rows
        .iter()
        .filter_map(|row| {
            let head: RowHead = serde_json::from_value(row.clone()).ok()?;
            let volume: StreamVolume = serde_json::from_value(row.clone()).ok()?;
            let open_by_kind = findings
                .get(&(head.stream_type, head.stream_name.as_str()))
                .cloned()
                .unwrap_or_default();
            Some(StreamView {
                stream_type: head.stream_type,
                stream_name: head.stream_name,
                volume,
                open_findings: open_by_kind.values().sum(),
                unused: open_by_kind.contains_key(FindingKind::UnusedStream.as_str()),
                open_by_kind,
            })
        })
        .filter(|view| can_read(readable, view.stream_type, &view.stream_name))
        .filter(|view| params.stream_type.is_none_or(|t| view.stream_type == t))
        .filter(|view| params.unused.is_none_or(|unused| view.unused == unused))
        .filter(|view| {
            needle
                .as_deref()
                .is_none_or(|q| view.stream_name.to_lowercase().contains(q))
        })
        .collect();
    views.sort_by(|a, b| {
        let (x, y) = (&a.volume, &b.volume);
        let first = match params.sort {
            StreamSort::Name => a.stream_name.cmp(&b.stream_name),
            StreamSort::Volume => x.bytes_per_day.total_cmp(&y.bytes_per_day),
            StreamSort::Rows => x.rows_per_day.total_cmp(&y.rows_per_day),
            StreamSort::LastQueried => x.last_queried_at.cmp(&y.last_queried_at),
            StreamSort::Queries => x.query_count.cmp(&y.query_count),
            StreamSort::Objects => x.object_refs.cmp(&y.object_refs),
            StreamSort::Open => a.open_findings.cmp(&b.open_findings),
        };
        directed(first, params.order, params.sort == StreamSort::Name)
            .then_with(|| a.stream_name.cmp(&b.stream_name))
    });
    views
}

/// Names only the objects the caller can open; the others are counted.
pub fn visible_objects(
    rows: &[Value],
    listable: &HashSet<(&'static str, String)>,
) -> (Vec<ObjectRef>, usize) {
    let mut hidden = 0;
    let mut shown = Vec::new();
    for object in rows
        .iter()
        .filter_map(|row| serde_json::from_value::<ObjectRef>(row.clone()).ok())
    {
        let kind = object.object_kind.as_str();
        if listable
            .iter()
            .any(|(k, id)| *k == kind && *id == object.object_id)
        {
            shown.push(object);
        } else {
            hidden += 1;
        }
    }
    shown.sort_by(|a, b| (&a.object_kind, &a.object_name).cmp(&(&b.object_kind, &b.object_name)));
    (shown, hidden)
}

/// Sums per field the window's searches and adds the sample's figures; internal columns left out.
pub fn field_views(
    fields: &[(String, String)],
    index_kinds: &HashMap<String, Vec<String>>,
    refs: &[(String, RefRole, i64, u64)],
    sample: Option<&LatestSample>,
    flags: &FieldFlags,
    params: &FieldParams,
) -> Page<FieldView> {
    let mut by_field: HashMap<&str, [u64; 3]> = HashMap::new();
    for (field, role, _, queries) in refs {
        let slot = match role {
            RefRole::Filter => 0,
            RefRole::Group => 1,
            RefRole::Select => 2,
            _ => continue,
        };
        by_field.entry(field.as_str()).or_default()[slot] += queries;
    }
    let needle = params.q.as_deref().map(str::to_lowercase);
    let mut views: Vec<FieldView> = fields
        .iter()
        .filter(|(name, _)| name != "_timestamp")
        .filter(|(name, _)| {
            needle
                .as_deref()
                .is_none_or(|q| name.to_lowercase().contains(q))
        })
        .map(|(name, data_type)| {
            let [filtered, grouped, selected] =
                by_field.get(name.as_str()).copied().unwrap_or_default();
            let stats = sample.and_then(|s| s.fields.get(name));
            FieldView {
                name: name.clone(),
                data_type: data_type.clone(),
                index_kinds: index_kinds.get(name).cloned().unwrap_or_default(),
                filtered,
                grouped,
                selected,
                compressed_bytes: stats.and_then(|s| s.column_bytes),
                share: stats.and_then(|s| s.share),
                empty_ratio: stats.map(|s| s.null_ratio),
                avg_value_bytes: stats.map(|s| s.avg_value_bytes),
                distinct_in_sample: stats.map(|s| s.distinct_in_sample),
                unused: flags.unused.contains(name),
                sensitive: flags.sensitive.contains(name),
                patterns: sample
                    .map(|s| {
                        s.hits
                            .iter()
                            .filter(|h| h.field == *name && h.is_finding())
                            .cloned()
                            .collect()
                    })
                    .unwrap_or_default(),
            }
        })
        .filter(|view| match params.flag {
            FieldFlag::All => true,
            FieldFlag::Unused => view.unused,
            FieldFlag::Sensitive => view.sensitive,
        })
        .collect();
    let queries = |v: &FieldView| v.filtered + v.grouped + v.selected;
    let sort = params.sort.unwrap_or(if sample.is_some() {
        FieldSort::Size
    } else {
        FieldSort::Queries
    });
    let figure = |v: Option<f64>| v.unwrap_or(-1.0);
    views.sort_by(|a, b| {
        let first = match sort {
            FieldSort::Size => a.compressed_bytes.cmp(&b.compressed_bytes),
            FieldSort::Queries => queries(a).cmp(&queries(b)),
            FieldSort::Name => a.name.cmp(&b.name),
            FieldSort::Type => a.data_type.cmp(&b.data_type),
            FieldSort::Empty => figure(a.empty_ratio).total_cmp(&figure(b.empty_ratio)),
            FieldSort::AvgValue => figure(a.avg_value_bytes).total_cmp(&figure(b.avg_value_bytes)),
            FieldSort::Distinct => a.distinct_in_sample.cmp(&b.distinct_in_sample),
            FieldSort::Filtered => a.filtered.cmp(&b.filtered),
            FieldSort::Grouped => a.grouped.cmp(&b.grouped),
            FieldSort::Selected => a.selected.cmp(&b.selected),
        };
        let named = matches!(sort, FieldSort::Name | FieldSort::Type);
        directed(first, params.order, named).then_with(|| a.name.cmp(&b.name))
    });
    paged(views, &params.paging())
}

/// The fields with few values, by name.
pub fn value_fields(sample: &LatestSample) -> Vec<FieldStats> {
    let mut fields: Vec<FieldStats> = sample
        .fields
        .values()
        .filter(|f| f.low_cardinality)
        .cloned()
        .collect();
    fields.sort_by(|a, b| a.field.cmp(&b.field));
    fields
}

/// `match_all()` rows as filters on the stream's full-text fields as they are now; history rows
/// cannot name them, since a run may not have read the stream's settings.
pub fn expand_match_all(
    refs: Vec<(String, RefRole, i64, u64)>,
    full_text: &[String],
) -> Vec<(String, RefRole, i64, u64)> {
    refs.into_iter()
        .flat_map(|(field, role, day, queries)| match role {
            RefRole::MatchAll => full_text
                .iter()
                .map(|f| (f.clone(), RefRole::Filter, day, queries))
                .collect::<Vec<_>>(),
            _ => vec![(field, role, day, queries)],
        })
        .collect()
}

/// Searches per day, and those whose text did not parse.
pub fn day_queries(refs: &[(String, RefRole, i64, u64)]) -> (Vec<DayQueries>, u64) {
    let mut days: BTreeMap<i64, u64> = BTreeMap::new();
    let mut unparsed = 0;
    for (_, role, day, queries) in refs {
        match role {
            RefRole::Stream => *days.entry(*day).or_default() += queries,
            RefRole::Unparsed => unparsed += queries,
            _ => {}
        }
    }
    let days = days
        .into_iter()
        .map(|(day, queries)| DayQueries { day, queries })
        .collect();
    (days, unparsed)
}

fn ignore_key(ignore: &Ignore) -> String {
    match ignore.kind.parse::<FindingKind>() {
        Ok(kind) => finding_key(
            kind,
            StreamType::from(ignore.stream_type.as_str()),
            &ignore.stream_name,
            &ignore.field,
        ),
        Err(_) => String::new(),
    }
}

/// Applies the asked direction to an ascending comparison, or the column's natural one.
fn directed(ascending: Ordering, order: Option<SortOrder>, named: bool) -> Ordering {
    let asc = order.map_or(named, |o| o == SortOrder::Asc);
    if asc { ascending } else { ascending.reverse() }
}

#[cfg(test)]
mod tests {
    use config::meta::telemetry_advisor::{FactKind, stored_row};
    use serde_json::json;

    use super::*;

    #[cfg(feature = "enterprise")]
    #[test]
    fn an_authz_outage_is_the_authz_variant_not_other() {
        use crate::authz::unavailable::{AuthzUnavailable, UnavailableReason};

        let outage = AuthzUnavailable::from(UnavailableReason::Timeout);
        let error = ReadError::from(anyhow::Error::new(outage));
        assert!(matches!(error, ReadError::Authz(got) if got == outage));
        let other = ReadError::from(anyhow::anyhow!("scan failed"));
        assert!(matches!(other, ReadError::Other(_)));

        let search = infra::errors::Error::ErrorCode(infra::errors::ErrorCodes::AuthzUnavailable(
            "timeout".into(),
        ));
        assert!(matches!(ReadError::from(search), ReadError::Authz(got) if got == outage));
        let wrapped = anyhow::Error::new(infra::errors::Error::ErrorCode(
            infra::errors::ErrorCodes::AuthzUnavailable("timeout".into()),
        ));
        assert!(matches!(ReadError::from(wrapped), ReadError::Authz(got) if got == outage));
        let failed = infra::errors::Error::Message("scan failed".into());
        assert!(matches!(ReadError::from(failed), ReadError::Other(_)));
    }

    fn head(stream: &str) -> RowHead {
        RowHead {
            _timestamp: 1,
            run_id: "r".into(),
            region: "us".into(),
            stream_type: StreamType::Logs,
            stream_name: stream.into(),
        }
    }

    fn finding(kind: FindingKind, stream: &str, field: &str, bytes: f64) -> Value {
        let body = Finding {
            kind,
            finding_key: finding_key(kind, StreamType::Logs, stream, field),
            field: field.into(),
            est_bytes_per_day: bytes,
            est_rows_per_day: 1.0,
            window_days: 30,
            evidence: "e".into(),
            blind_spots: "b".into(),
            not_checked: "anomaly_detection".into(),
            unparsed_objects: 0,
            measured_at: 1,
            pattern_name: String::new(),
            pattern_id: String::new(),
            pattern_regex: String::new(),
            total_spans: None,
            genai_spans: None,
            non_genai_ratio: None,
        };
        stored_row(&head(stream), None, &body)
    }

    fn ignore(kind: &str, stream: &str, field: &str) -> Ignore {
        Ignore {
            id: format!("{stream}-{field}"),
            org: "acme".into(),
            kind: kind.into(),
            stream_type: "logs".into(),
            stream_name: stream.into(),
            field: field.into(),
            reason: None,
            created_by: "u".into(),
            created_at: 2,
        }
    }

    fn readable(names: &[&str]) -> Option<StreamSet> {
        Some(
            names
                .iter()
                .map(|n| (StreamType::Logs, n.to_string()))
                .collect(),
        )
    }

    #[test]
    fn findings_keep_readable_streams_carry_their_ignore_and_sort_by_volume() {
        let rows = [
            finding(FindingKind::UnusedStream, "app", "", 10.0),
            finding(FindingKind::IndexRemove, "app", "host", 10.0),
            finding(FindingKind::UnusedStream, "big", "", 99.0),
            finding(FindingKind::UnusedStream, "secret", "", 500.0),
        ];
        let ignores = [ignore("index_remove", "app", "host")];
        let views = finding_views(&rows, &ignores, &readable(&["app", "big"]));
        let keys: Vec<&str> = views
            .iter()
            .map(|v| v.finding.finding_key.as_str())
            .collect();
        assert_eq!(
            keys,
            vec![
                "unused_stream/logs/big/",
                "index_remove/logs/app/host",
                "unused_stream/logs/app/"
            ]
        );
        assert_eq!(
            views[1].ignore.as_ref().map(|i| i.id.as_str()),
            Some("app-host")
        );
        assert_eq!(finding_views(&rows, &ignores, &None).len(), 4);
        let open = select_findings(views.clone(), &FindingParams::default());
        assert_eq!(open.len(), 2);
        assert_eq!(
            open_counts(&views),
            BTreeMap::from([("unused_stream".to_string(), 2)])
        );
        let ignored = FindingParams {
            state: IgnoreState::Ignored,
            ..Default::default()
        };
        assert_eq!(select_findings(views.clone(), &ignored).len(), 1);
        let one_stream = FindingParams {
            stream_name: Some("app".to_string()),
            state: IgnoreState::All,
            ..Default::default()
        };
        let by_stream = FindingParams {
            sort: FindingSort::Stream,
            state: IgnoreState::All,
            ..Default::default()
        };
        let order: Vec<(String, String)> = select_findings(views.clone(), &by_stream)
            .into_iter()
            .map(|v| (v.stream_name, v.finding.field))
            .collect();
        let expected = [("app", ""), ("app", "host"), ("big", "")];
        assert_eq!(order, expected.map(|(s, f)| (s.to_string(), f.to_string())));
        let streams: HashSet<_> = select_findings(views, &one_stream)
            .into_iter()
            .map(|v| v.stream_name)
            .collect();
        assert_eq!(streams, HashSet::from(["app".to_string()]));
    }

    #[test]
    fn finding_groups_filter_before_paging_and_keep_banner_ignore_state() {
        let rows = (0..500)
            .map(|i| finding(FindingKind::IndexAddFullText, "app", &format!("f{i}"), 0.0))
            .chain([
                finding(FindingKind::QueryUseMatchAll, "app", "message", 0.0),
                finding(FindingKind::FieldCount, "app", "", 1.0),
                finding(FindingKind::MixedSignals, "app", "", 0.5),
                finding(FindingKind::SensitiveField, "app", "password", 2.0),
                finding(FindingKind::IndexRemove, "app", "old_field", 3.0),
                finding(FindingKind::IndexAdd, "other", "unrelated", 4.0),
            ])
            .collect::<Vec<_>>();
        let ignores = [
            ignore("index_remove", "app", "old_field"),
            ignore("field_count", "app", ""),
        ];
        let views = finding_views(&rows, &ignores, &None);
        let advice: FindingParams = serde_json::from_value(json!({
            "group": "index_advice",
            "stream_type": "logs",
            "stream_name": "app",
            "page": 2,
            "page_size": 500,
        }))
        .unwrap();
        let page = paged(select_findings(views.clone(), &advice), &advice.paging());
        assert_eq!(page.total, 501);
        assert_eq!(page.items.len(), 1);
        assert_eq!(page.items[0].finding.kind, FindingKind::QueryUseMatchAll);
        assert_eq!(page.items[0].finding.field, "message");

        let summary: FindingParams = serde_json::from_value(json!({
            "group": "stream_summary",
            "stream_type": "logs",
            "stream_name": "app",
            "state": "all",
            "page_size": 3,
        }))
        .unwrap();
        let page = paged(select_findings(views, &summary), &summary.paging());
        assert_eq!(page.total, 2);
        assert_eq!(page.items[0].finding.kind, FindingKind::FieldCount);
        assert!(page.items[0].ignore.is_some());
        assert_eq!(page.items[1].finding.kind, FindingKind::MixedSignals);
        assert!(page.items[1].ignore.is_none());
    }

    #[test]
    fn streams_are_filtered_by_permission_type_name_and_unused_then_paged() {
        let volume = |stream: &str, bytes: f64| {
            let body = StreamVolume {
                bytes_per_day: bytes,
                ..Default::default()
            };
            stored_row(&head(stream), Some(FactKind::StreamVolume), &body)
        };
        let rows = [
            volume("app", 5.0),
            volume("web", 9.0),
            volume("hidden", 50.0),
        ];
        let open = finding_views(
            &[finding(FindingKind::UnusedStream, "app", "", 1.0)],
            &[],
            &None,
        );
        let all = StreamParams::default();
        let views = stream_views(&rows, &open, &readable(&["app", "web"]), &all);
        let names: Vec<&str> = views.iter().map(|v| v.stream_name.as_str()).collect();
        assert_eq!(names, vec!["web", "app"]);
        assert!(views[1].unused && views[1].open_findings == 1);
        assert_eq!(
            views[1].open_by_kind,
            BTreeMap::from([("unused_stream".to_string(), 1)])
        );
        let unused = StreamParams {
            unused: Some(true),
            ..Default::default()
        };
        assert_eq!(stream_views(&rows, &open, &None, &unused).len(), 1);
        let search = StreamParams {
            q: Some("WE".into()),
            ..Default::default()
        };
        assert_eq!(
            stream_views(&rows, &open, &None, &search)[0].stream_name,
            "web"
        );
        let smallest = StreamParams {
            order: Some(SortOrder::Asc),
            ..Default::default()
        };
        assert_eq!(
            stream_views(&rows, &open, &None, &smallest)[0].stream_name,
            "app"
        );
        let by_name = StreamParams {
            sort: StreamSort::Name,
            ..Default::default()
        };
        assert_eq!(
            stream_views(&rows, &open, &None, &by_name)[0].stream_name,
            "app"
        );
        let page = paged(
            views,
            &PageParams {
                page: Some(2),
                page_size: Some(1),
            },
        );
        assert_eq!((page.total, page.items[0].stream_name.as_str()), (2, "app"));
    }

    #[test]
    fn objects_the_caller_cannot_open_are_counted_not_named() {
        let object = |kind: &str, id: &str| json!({"object_kind": kind, "object_id": id, "object_name": format!("n{id}"), "folder_id": "f", "fields": "", "parsed": true});
        let rows = [
            object("dashboard", "d1"),
            object("alert", "a1"),
            object("dashboard", "d2"),
        ];
        let listable = HashSet::from([("dashboard", "d1".to_string())]);
        let (shown, hidden) = visible_objects(&rows, &listable);
        assert_eq!(shown.len(), 1);
        assert_eq!(shown[0].object_id, "d1");
        assert_eq!(hidden, 2);
    }

    #[test]
    fn an_ignore_names_a_judged_stream_and_a_field_only_for_index_advice() {
        let request = |kind, stream: &str, field: &str| IgnoreRequest {
            kind,
            stream_type: StreamType::Logs,
            stream_name: stream.into(),
            field: field.into(),
            reason: None,
        };
        assert!(validate_ignore("acme", &request(FindingKind::IndexRemove, "app", "host")).is_ok());
        assert!(validate_ignore("acme", &request(FindingKind::UnusedStream, "app", "")).is_ok());
        assert!(validate_ignore("acme", &request(FindingKind::MixedSignals, "app", "")).is_ok());
        assert!(
            validate_ignore("acme", &request(FindingKind::SensitiveField, "app", "msg")).is_ok()
        );
        for bad in [
            request(FindingKind::IndexRemove, "app", ""),
            request(FindingKind::UnusedField, "app", ""),
            request(FindingKind::FieldCount, "app", "host"),
            request(FindingKind::MixedSignals, "app", "gen_ai_operation_name"),
            request(FindingKind::UnusedStream, "_o2_advisor_facts", ""),
            request(FindingKind::UnusedStream, "", ""),
            IgnoreRequest {
                stream_type: StreamType::EnrichmentTables,
                ..request(FindingKind::UnusedStream, "app", "")
            },
            IgnoreRequest {
                reason: Some("x".repeat(1_001)),
                ..request(FindingKind::UnusedStream, "app", "")
            },
        ] {
            assert!(
                matches!(validate_ignore("acme", &bad), Err(ReadError::Invalid(_))),
                "{bad:?}"
            );
        }
    }

    #[test]
    fn fields_sum_their_roles_over_the_window_and_say_nothing_of_size() {
        let fields = vec![
            ("_timestamp".to_string(), "Int64".to_string()),
            ("host".to_string(), "Utf8".to_string()),
            ("level".to_string(), "Utf8".to_string()),
        ];
        let kinds = HashMap::from([("host".to_string(), vec!["secondary index".to_string()])]);
        let refs = vec![
            ("level".to_string(), RefRole::Filter, 1, 4),
            ("level".to_string(), RefRole::Filter, 2, 3),
            ("host".to_string(), RefRole::Group, 1, 1),
            (String::new(), RefRole::Stream, 1, 9),
            (String::new(), RefRole::Unparsed, 2, 2),
        ];
        let page = field_views(
            &fields,
            &kinds,
            &refs,
            None,
            &FieldFlags::default(),
            &FieldParams::default(),
        );
        assert_eq!(page.total, 2);
        assert!(page.items.iter().all(|f| f.share.is_none()));
        assert_eq!(
            (page.items[0].name.as_str(), page.items[0].filtered),
            ("level", 7)
        );
        assert_eq!(page.items[1].index_kinds, vec!["secondary index"]);
        let (days, unparsed) = day_queries(&refs);
        assert_eq!(days, vec![DayQueries { day: 1, queries: 9 }]);
        assert_eq!(unparsed, 2);
    }

    #[test]
    fn a_match_all_row_counts_as_a_filter_on_each_full_text_field() {
        let refs = vec![
            (String::new(), RefRole::MatchAll, 1, 5),
            ("log".to_string(), RefRole::Filter, 1, 2),
            (String::new(), RefRole::Stream, 1, 5),
        ];
        let full_text = ["log".to_string(), "message".to_string()];
        let mut expanded = expand_match_all(refs, &full_text);
        expanded.sort();
        assert_eq!(
            expanded,
            vec![
                ("".to_string(), RefRole::Stream, 1, 5),
                ("log".to_string(), RefRole::Filter, 1, 2),
                ("log".to_string(), RefRole::Filter, 1, 5),
                ("message".to_string(), RefRole::Filter, 1, 5),
            ]
        );
        assert!(expand_match_all(vec![(String::new(), RefRole::MatchAll, 1, 5)], &[]).is_empty());
    }

    #[test]
    fn a_sampled_stream_shows_sizes_sorts_by_them_and_filters_by_flag() {
        let head = head("app");
        let sample = StreamSample {
            measured_at: 5,
            files_sampled: 28,
            rows_sampled: 28_000,
            sizes_available: true,
            ..Default::default()
        };
        let stats = |field: &str, bytes: u64, distinct: u64| FieldStats {
            field: field.into(),
            field_type: "Utf8".into(),
            column_bytes: Some(bytes),
            share: Some(bytes as f64 / 100.0),
            null_ratio: 0.1,
            avg_value_bytes: 9.0,
            distinct_in_sample: distinct,
            low_cardinality: distinct <= 50,
        };
        let hit = SensitiveHits {
            field: "msg".into(),
            pattern_name: "Email Address".into(),
            sampled: 100,
            hits: 40,
            ..Default::default()
        };
        let rows = vec![
            stored_row(&head, Some(FactKind::StreamSample), &sample),
            stored_row(&head, Some(FactKind::FieldStats), &stats("level", 5, 3)),
            stored_row(&head, Some(FactKind::FieldStats), &stats("msg", 60, 900)),
            stored_row(&head, Some(FactKind::SensitiveHits), &hit),
        ];
        let latest = LatestSample::from_rows(&rows).unwrap();
        assert_eq!(latest.sample, sample);
        assert!(LatestSample::from_rows(&rows[1..]).is_none());
        let fields = vec![
            ("level".to_string(), "Utf8".to_string()),
            ("msg".to_string(), "Utf8".to_string()),
            ("new".to_string(), "Utf8".to_string()),
        ];
        let refs = vec![("level".to_string(), RefRole::Filter, 1, 9)];
        let flags = FieldFlags {
            sensitive: HashSet::from(["msg".to_string()]),
            ..Default::default()
        };
        let all = FieldParams::default();
        let page = field_views(&fields, &HashMap::new(), &refs, Some(&latest), &flags, &all);
        let names: Vec<&str> = page.items.iter().map(|f| f.name.as_str()).collect();
        assert_eq!(names, vec!["msg", "level", "new"]);
        let msg = &page.items[0];
        assert_eq!(
            (msg.share, msg.distinct_in_sample, msg.sensitive),
            (Some(0.6), Some(900), true)
        );
        assert_eq!(msg.patterns.len(), 1);
        assert_eq!(page.items[2].compressed_bytes, None);
        let sensitive = FieldParams {
            flag: FieldFlag::Sensitive,
            ..Default::default()
        };
        assert_eq!(
            field_views(
                &fields,
                &HashMap::new(),
                &refs,
                Some(&latest),
                &flags,
                &sensitive
            )
            .total,
            1
        );
        let by_queries = FieldParams {
            sort: Some(FieldSort::Queries),
            ..Default::default()
        };
        assert_eq!(
            field_views(
                &fields,
                &HashMap::new(),
                &refs,
                Some(&latest),
                &flags,
                &by_queries
            )
            .items[0]
                .name,
            "level"
        );
        let names_desc = FieldParams {
            sort: Some(FieldSort::Name),
            order: Some(SortOrder::Desc),
            ..Default::default()
        };
        let names: Vec<String> = field_views(
            &fields,
            &HashMap::new(),
            &refs,
            Some(&latest),
            &flags,
            &names_desc,
        )
        .items
        .into_iter()
        .map(|f| f.name)
        .collect();
        assert_eq!(names, vec!["new", "msg", "level"]);
        let few: Vec<String> = value_fields(&latest).into_iter().map(|f| f.field).collect();
        assert_eq!(few, vec!["level"]);
    }
}
