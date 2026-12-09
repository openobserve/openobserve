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

use std::collections::{BTreeMap, HashMap, HashSet};

use config::meta::{
    stream::StreamType,
    telemetry_advisor::{
        ANALYSED_STREAM_TYPES, Finding, FindingKind, ObjectRef, RefRole, RowHead, StreamVolume,
        finding_key, is_product_owned_stream,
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

#[derive(Clone, Debug, Default, Deserialize, utoipa::IntoParams)]
#[serde(default)]
pub struct FindingParams {
    pub kind: Option<FindingKind>,
    pub stream_type: Option<StreamType>,
    #[param(inline)]
    pub state: IgnoreState,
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

#[derive(Clone, Debug, PartialEq, Serialize, utoipa::ToSchema)]
pub struct StreamView {
    pub stream_type: StreamType,
    pub stream_name: String,
    #[serde(flatten)]
    pub volume: StreamVolume,
    pub open_findings: usize,
    pub unused: bool,
}

#[derive(Clone, Debug, Default, Deserialize, utoipa::IntoParams)]
#[serde(default)]
pub struct StreamParams {
    pub stream_type: Option<StreamType>,
    /// Part of the stream name.
    pub q: Option<String>,
    pub unused: Option<bool>,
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

#[derive(Clone, Debug, PartialEq, Serialize, utoipa::ToSchema)]
pub struct FieldView {
    pub name: String,
    pub data_type: String,
    pub index_kinds: Vec<String>,
    pub filtered: u64,
    pub grouped: u64,
    pub selected: u64,
}

/// No sample is taken yet, so a field has its use but no size.
#[derive(Clone, Debug, PartialEq, Serialize, utoipa::ToSchema)]
pub struct FieldsView {
    pub sampled: bool,
    pub window_days: i32,
    pub fields: Page<FieldView>,
}

#[derive(Clone, Debug, Default, Deserialize, utoipa::IntoParams)]
#[serde(default)]
pub struct FieldParams {
    /// Part of the field name.
    pub q: Option<String>,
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

#[derive(Clone, Debug, Default, PartialEq, Serialize, utoipa::ToSchema)]
pub struct SummaryView {
    pub last_run: Option<LastRun>,
    pub window_days: i32,
    /// The query history read so far, in microseconds.
    pub history_from: Option<i64>,
    pub history_to: Option<i64>,
    pub open_by_kind: BTreeMap<String, usize>,
    /// Sampling comes later, so no stream is sampled yet.
    pub streams_sampled: u64,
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
    #[cfg(feature = "enterprise")]
    #[error(transparent)]
    Authz(#[from] crate::authz::list::AuthzUnavailable),
    #[error(transparent)]
    Other(#[from] anyhow::Error),
}

impl From<infra::errors::Error> for ReadError {
    fn from(error: infra::errors::Error) -> Self {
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
    let wants_field = request.kind == FindingKind::IndexRemove;
    if wants_field == request.field.is_empty() {
        return invalid("index_remove names a field; the other judgments name none");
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
    views
        .into_iter()
        .filter(|view| params.kind.is_none_or(|kind| view.finding.kind == kind))
        .filter(|view| params.stream_type.is_none_or(|t| view.stream_type == t))
        .filter(|view| match params.state {
            IgnoreState::Open => view.ignore.is_none(),
            IgnoreState::Ignored => view.ignore.is_some(),
            IgnoreState::All => true,
        })
        .collect()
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
    let mut findings: HashMap<(StreamType, &str), (usize, bool)> = HashMap::new();
    for view in open {
        let entry = findings
            .entry((view.stream_type, view.stream_name.as_str()))
            .or_default();
        entry.0 += 1;
        entry.1 |= view.finding.kind == FindingKind::UnusedStream;
    }
    let needle = params.q.as_deref().map(str::to_lowercase);
    let mut views: Vec<StreamView> = rows
        .iter()
        .filter_map(|row| {
            let head: RowHead = serde_json::from_value(row.clone()).ok()?;
            let volume: StreamVolume = serde_json::from_value(row.clone()).ok()?;
            let (open_findings, unused) = findings
                .get(&(head.stream_type, head.stream_name.as_str()))
                .copied()
                .unwrap_or_default();
            Some(StreamView {
                stream_type: head.stream_type,
                stream_name: head.stream_name,
                volume,
                open_findings,
                unused,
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
        b.volume
            .bytes_per_day
            .total_cmp(&a.volume.bytes_per_day)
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

/// Sums per field the window's searches, the internal columns left out.
pub fn field_views(
    fields: &[(String, String)],
    index_kinds: &HashMap<String, Vec<String>>,
    refs: &[(String, RefRole, i64, u64)],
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
            FieldView {
                name: name.clone(),
                data_type: data_type.clone(),
                index_kinds: index_kinds.get(name).cloned().unwrap_or_default(),
                filtered,
                grouped,
                selected,
            }
        })
        .collect();
    views.sort_by(|a, b| {
        (b.filtered + b.grouped + b.selected)
            .cmp(&(a.filtered + a.grouped + a.selected))
            .then_with(|| a.name.cmp(&b.name))
    });
    paged(views, &params.paging())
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

#[cfg(test)]
mod tests {
    use config::meta::telemetry_advisor::{FactKind, stored_row};
    use serde_json::json;

    use super::*;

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
        assert_eq!(select_findings(views, &ignored).len(), 1);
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
        for bad in [
            request(FindingKind::IndexRemove, "app", ""),
            request(FindingKind::FieldCount, "app", "host"),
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
        let page = field_views(&fields, &kinds, &refs, &FieldParams::default());
        assert_eq!(page.total, 2);
        assert_eq!(
            (page.items[0].name.as_str(), page.items[0].filtered),
            ("level", 7)
        );
        assert_eq!(page.items[1].index_kinds, vec!["secondary index"]);
        let (days, unparsed) = day_queries(&refs);
        assert_eq!(days, vec![DayQueries { day: 1, queries: 9 }]);
        assert_eq!(unparsed, 2);
    }
}
