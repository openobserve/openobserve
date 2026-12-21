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

//! What merging some labels of a metric would change: its series, and the queries that use them.

use std::collections::{BTreeSet, HashSet};

use config::meta::telemetry_advisor::{LabelImpact, LabelRefs, ObjectRef, PROTECTED_LABELS};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{read::ReadError, series::SeriesEstimate};

/// The metric type the first stage can aggregate: a cumulative counter.
pub const AGGREGATABLE_TYPE: &str = "counter";

#[derive(Clone, Debug, Default, Deserialize, utoipa::IntoParams)]
#[serde(default)]
pub struct LabelMergeParams {
    /// Labels to merge, comma-separated.
    pub labels: String,
}

/// Merging labels of one metric: series before and after, affected queries, and what was not seen.
#[derive(Clone, Debug, Default, PartialEq, Serialize, utoipa::ToSchema)]
pub struct LabelMergeView {
    pub labels: Vec<String>,
    pub metric_type: String,
    pub window_days: i32,
    /// Days of the window whose query history was read for labels; `searches` covers only these.
    pub history_days: u32,
    /// Absent when no file of the last 24 hours has an index.
    pub estimate: Option<SeriesEstimate>,
    pub searches: SearchImpact,
    pub objects: Vec<AffectedObject>,
    /// Affected saved objects the caller cannot open.
    pub hidden_objects: usize,
    /// Saved objects that read the metric and keep their result.
    pub unaffected_objects: usize,
    /// What the analysis could not see or decide.
    pub gaps: Vec<CoverageGap>,
}

/// Searches of the metric over the days whose history was read for labels.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct SearchImpact {
    pub total: u64,
    /// Searches that filter, group or match on a merged label.
    pub naming: u64,
    /// Searches that return or compare whole series, or combine them other than by `sum`.
    pub keeping_all_labels: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize, utoipa::ToSchema)]
pub struct AffectedObject {
    pub object_kind: String,
    pub object_id: String,
    pub object_name: String,
    pub folder_id: String,
    pub impact: LabelImpact,
}

/// Something the analysis could not see or decide.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum CoverageGap {
    /// No file of the last 24 hours has a `.midx` sidecar, so series were not counted.
    NoIndexedHour,
    /// Files of the counted hour without a sidecar; their series are not counted.
    FilesWithoutIndex {
        files: u64,
        rows: u64,
    },
    EstimateStopped {
        reason: String,
    },
    /// Days of query history read for labels, against the days the window should cover.
    HistoryDays {
        days: u32,
        expected_days: u32,
    },
    /// Searches of the metric whose text did not parse.
    UnparsedSearches {
        searches: u64,
    },
    /// Searches past the per-day read limit, of any stream.
    SearchesNotRead {
        searches: u64,
    },
    /// Saved objects whose queries did not parse, or a run older than label analysis read.
    ObjectsUnknown {
        objects: usize,
    },
    /// No finished run has scanned the saved objects yet.
    ObjectsNotScanned,
    /// The last run finished with errors, so some of its facts may be missing.
    RunErrors {
        error: String,
    },
    ObjectsNotChecked {
        kinds: Vec<String>,
    },
    /// The Prometheus series, labels and label values APIs write no usage record.
    LabelLookupsNotRecorded,
    /// Which collector attribute each label comes from is not confirmed.
    AttributeMappingUnconfirmed,
    /// Only cumulative counters are aggregated in this stage.
    NotACounter {
        metric_type: String,
    },
}

/// The counts behind the gaps that the view itself does not carry.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct GapFacts {
    pub estimate_error: Option<String>,
    pub label_days: u32,
    pub expected_days: u32,
    pub unparsed_searches: u64,
    pub searches_not_read: u64,
    pub unknown_objects: usize,
    pub objects_scanned: bool,
    pub run_error: Option<String>,
}

/// Merging `params.labels` of one metric, for a caller who can read it.
#[cfg(feature = "enterprise")]
pub async fn label_merge(
    org: &str,
    user: &str,
    stream: &str,
    params: &LabelMergeParams,
) -> Result<LabelMergeView, ReadError> {
    use config::{
        meta::{stream::StreamType, telemetry_advisor::FACTS_STREAM},
        utils::time::{day_micros, now_micros},
    };

    use super::service::{
        last_run, require_readable, run_rows, stream_filter, stream_refs, window_days, window_start,
    };

    require_readable(org, user, StreamType::Metrics, stream).await?;
    let schema = infra::schema::get_cache(org, stream, StreamType::Metrics)
        .await
        .map_err(anyhow::Error::from)?;
    let schema = schema.schema();
    let mut identity = metrics_index::block::identity_label_columns(schema)
        .map_err(|_| ReadError::Invalid("this stream has no series labels".to_string()))?;
    let merged = merge_labels(&params.labels, &identity)?;
    // The metric name is the same on every series of a stream, so it changes no count.
    identity.retain(|name| name != config::meta::promql::NAME_LABEL);
    identity.sort_unstable();
    let window_days = window_days(org).await?;
    let now = now_micros();
    let since = window_start(window_days, now);
    let (label_rows, label_days) = label_day_rows(org, stream, since, now).await?;
    let unparsed_searches = stream_refs(org, StreamType::Metrics, stream, since, now)
        .await?
        .iter()
        .filter(|(_, role, ..)| *role == config::meta::telemetry_advisor::RefRole::Unparsed)
        .map(|(.., queries)| queries)
        .sum();
    let mut view = LabelMergeView {
        labels: merged.iter().cloned().collect(),
        metric_type: crate::metrics::get_prom_metadata_from_schema(schema)
            .map_or_else(|| "unknown".to_string(), |m| m.metric_type.to_string()),
        window_days,
        history_days: label_days,
        searches: search_impact(&label_rows, &merged),
        ..Default::default()
    };
    let mut unknown_objects = 0;
    let run = last_run(org).await?;
    if let Some(run) = &run {
        let filter = format!(
            " AND kind = 'object_refs'{}",
            stream_filter(StreamType::Metrics, stream)
        );
        let rows = run_rows(org, run, FACTS_STREAM, &filter).await?;
        let listable = crate::metrics::usage::listable_objects(org, user).await?;
        (
            view.objects,
            view.hidden_objects,
            view.unaffected_objects,
            unknown_objects,
        ) = object_impact(&rows, &listable, &merged);
    }
    let stats = infra::cache::stats::get_stream_stats(org, stream, StreamType::Metrics);
    let age_days = (stats.doc_time_min > 0)
        .then(|| (now - stats.doc_time_min + day_micros(1) - 1) / day_micros(1))
        .map_or(window_days, |days| {
            i32::try_from(days).unwrap_or(i32::MAX).min(window_days)
        });
    let estimate = super::series::estimate_series(org, stream, identity, merged, now).await;
    let estimate_error = estimate.as_ref().err().map(|e| e.to_string());
    view.estimate = estimate.ok().flatten();
    let facts = GapFacts {
        estimate_error,
        label_days,
        expected_days: u32::try_from(age_days.max(1)).unwrap_or(1),
        unparsed_searches,
        searches_not_read: searches_not_read(org, since, now).await?,
        unknown_objects,
        objects_scanned: run.is_some(),
        run_error: run.and_then(|run| run.error),
    };
    view.gaps = coverage_gaps(&view, &facts);
    Ok(view)
}

/// The labels the caller may merge: identity labels of the metric, none of them protected.
pub fn merge_labels(requested: &str, labels: &[String]) -> Result<BTreeSet<String>, ReadError> {
    let mut chosen = BTreeSet::new();
    for name in requested
        .split(',')
        .map(str::trim)
        .filter(|n| !n.is_empty())
    {
        if PROTECTED_LABELS.contains(&name) {
            return Err(ReadError::Invalid(format!("{name} cannot be merged")));
        }
        if !labels.iter().any(|label| label == name) {
            return Err(ReadError::Invalid(format!(
                "{name} is not a label of this metric"
            )));
        }
        chosen.insert(name.to_string());
    }
    if chosen.is_empty() {
        return Err(ReadError::Invalid("choose at least one label".to_string()));
    }
    Ok(chosen)
}

/// Sums the day rows of one metric by why merging `labels` changes each search.
pub fn search_impact(rows: &[LabelRefs], labels: &BTreeSet<String>) -> SearchImpact {
    let mut impact = SearchImpact::default();
    for row in rows {
        impact.total += row.queries;
        match row.label_use().impact(labels) {
            Some(LabelImpact::Names { .. }) => impact.naming += row.queries,
            Some(LabelImpact::KeepsAllLabels) => impact.keeping_all_labels += row.queries,
            None => {}
        }
    }
    impact
}

/// The affected objects the caller can open, then the hidden, unaffected and unknown counts.
pub fn object_impact(
    rows: &[Value],
    listable: &HashSet<(&'static str, String)>,
    labels: &BTreeSet<String>,
) -> (Vec<AffectedObject>, usize, usize, usize) {
    let (mut shown, mut hidden, mut unaffected, mut unknown) = (Vec::new(), 0, 0, 0);
    for object in rows
        .iter()
        .filter_map(|row| serde_json::from_value::<ObjectRef>(row.clone()).ok())
    {
        let label_use = object.label_use().filter(|_| object.parsed);
        let Some(label_use) = label_use else {
            unknown += 1;
            continue;
        };
        let Some(impact) = label_use.impact(labels) else {
            unaffected += 1;
            continue;
        };
        let kind = object.object_kind.as_str();
        if !listable
            .iter()
            .any(|(k, id)| *k == kind && *id == object.object_id)
        {
            hidden += 1;
            continue;
        }
        shown.push(AffectedObject {
            object_kind: object.object_kind,
            object_id: object.object_id,
            object_name: object.object_name,
            folder_id: object.folder_id,
            impact,
        });
    }
    shown.sort_by(|a, b| (&a.object_kind, &a.object_name).cmp(&(&b.object_kind, &b.object_name)));
    (shown, hidden, unaffected, unknown)
}

/// The gaps of one analysis; this stage always lacks the attribute mapping and label lookups.
pub fn coverage_gaps(view: &LabelMergeView, facts: &GapFacts) -> Vec<CoverageGap> {
    let mut gaps = Vec::new();
    match &view.estimate {
        None if facts.estimate_error.is_none() => gaps.push(CoverageGap::NoIndexedHour),
        None => {}
        Some(estimate) if estimate.coverage.other_files > 0 => {
            gaps.push(CoverageGap::FilesWithoutIndex {
                files: estimate.coverage.other_files,
                rows: estimate.coverage.other_rows,
            })
        }
        Some(_) => {}
    }
    if let Some(reason) = &facts.estimate_error {
        gaps.push(CoverageGap::EstimateStopped {
            reason: reason.clone(),
        });
    }
    if facts.label_days < facts.expected_days {
        gaps.push(CoverageGap::HistoryDays {
            days: facts.label_days,
            expected_days: facts.expected_days,
        });
    }
    if facts.unparsed_searches > 0 {
        gaps.push(CoverageGap::UnparsedSearches {
            searches: facts.unparsed_searches,
        });
    }
    if facts.searches_not_read > 0 {
        gaps.push(CoverageGap::SearchesNotRead {
            searches: facts.searches_not_read,
        });
    }
    if !facts.objects_scanned {
        gaps.push(CoverageGap::ObjectsNotScanned);
    }
    if let Some(error) = &facts.run_error {
        gaps.push(CoverageGap::RunErrors {
            error: error.clone(),
        });
    }
    if facts.unknown_objects > 0 {
        gaps.push(CoverageGap::ObjectsUnknown {
            objects: facts.unknown_objects,
        });
    }
    gaps.push(CoverageGap::ObjectsNotChecked {
        kinds: config::meta::telemetry_advisor::NOT_CHECKED_OBJECT_KINDS
            .iter()
            .map(|kind| kind.to_string())
            .collect(),
    });
    gaps.push(CoverageGap::LabelLookupsNotRecorded);
    gaps.push(CoverageGap::AttributeMappingUnconfirmed);
    if view.metric_type != AGGREGATABLE_TYPE {
        gaps.push(CoverageGap::NotACounter {
            metric_type: view.metric_type.clone(),
        });
    }
    gaps
}

/// Each day's latest label rows of one metric, and how many days were read for labels.
#[cfg(feature = "enterprise")]
async fn label_day_rows(
    org: &str,
    stream: &str,
    since: i64,
    now: i64,
) -> Result<(Vec<LabelRefs>, u32), ReadError> {
    use config::meta::{stream::StreamType, telemetry_advisor::FACTS_STREAM};

    use super::{read_rows, service::stream_filter};

    const COLUMNS: [&str; 6] = [
        "kind",
        "day",
        "fields",
        "all_labels",
        "all_labels_except",
        "queries",
    ];
    // A day's marker row has no searches; real rows always count at least one.
    let markers = format!(
        "SELECT day, MAX(_timestamp) AS ts FROM \"{FACTS_STREAM}\" WHERE kind = 'label_refs' AND queries = 0 AND day >= {since} GROUP BY day"
    );
    let latest = read_rows(org, FACTS_STREAM, markers, &COLUMNS, since, now + 1).await?;
    let picks: Vec<String> = latest
        .iter()
        .filter_map(|row| {
            Some(format!(
                "(day = {} AND _timestamp = {})",
                row["day"].as_i64()?,
                row["ts"].as_i64()?
            ))
        })
        .collect();
    let days = u32::try_from(picks.len()).unwrap_or(u32::MAX);
    if picks.is_empty() {
        return Ok((Vec::new(), 0));
    }
    let sql = format!(
        "SELECT fields, all_labels, all_labels_except, day, SUM(queries) AS queries FROM \"{FACTS_STREAM}\" WHERE kind = 'label_refs'{} AND day >= {since} AND ({}) GROUP BY fields, all_labels, all_labels_except, day",
        stream_filter(StreamType::Metrics, stream),
        picks.join(" OR ")
    );
    let rows = read_rows(org, FACTS_STREAM, sql, &COLUMNS, since, now + 1).await?;
    let rows = rows
        .into_iter()
        .filter_map(|row| serde_json::from_value(row).ok())
        .collect();
    Ok((rows, days))
}

/// Searches of the window past the per-day read limit, from each day's latest history rows.
#[cfg(feature = "enterprise")]
async fn searches_not_read(org: &str, since: i64, now: i64) -> Result<u64, ReadError> {
    use config::meta::telemetry_advisor::FACTS_STREAM;

    use super::read_rows;

    const COLUMNS: [&str; 4] = ["kind", "day", "role", "queries"];
    let scope = format!("FROM \"{FACTS_STREAM}\" WHERE kind = 'field_refs' AND day >= {since}");
    let latest = format!("SELECT day, MAX(_timestamp) AS ts {scope} GROUP BY day");
    let latest = read_rows(org, FACTS_STREAM, latest, &COLUMNS, since, now + 1).await?;
    let picks: Vec<String> = latest
        .iter()
        .filter_map(|row| {
            Some(format!(
                "(day = {} AND _timestamp = {})",
                row["day"].as_i64()?,
                row["ts"].as_i64()?
            ))
        })
        .collect();
    if picks.is_empty() {
        return Ok(0);
    }
    let sql = format!(
        "SELECT SUM(queries) AS queries {scope} AND role = 'not_read' AND ({})",
        picks.join(" OR ")
    );
    let rows = read_rows(org, FACTS_STREAM, sql, &COLUMNS, since, now + 1).await?;
    Ok(rows
        .first()
        .and_then(|row| row["queries"].as_u64())
        .unwrap_or(0))
}

#[cfg(test)]
mod tests {
    use config::meta::telemetry_advisor::LabelUse;

    use super::*;
    use crate::telemetry_advisor::series::PeriodCoverage;

    fn names(list: &[&str]) -> BTreeSet<String> {
        list.iter().map(|name| name.to_string()).collect()
    }

    #[test]
    fn protected_and_unknown_labels_cannot_be_merged() {
        let labels: Vec<String> = ["le", "pod", "pod_uid", "service"].map(String::from).into();
        assert_eq!(
            merge_labels(" pod, pod_uid ,", &labels).unwrap(),
            names(&["pod", "pod_uid"])
        );
        for refused in ["le", "pod,quantile", "__name__", "zone", " , "] {
            assert!(merge_labels(refused, &labels).is_err(), "{refused}");
        }
    }

    fn day_row(label_use: LabelUse, queries: u64) -> LabelRefs {
        LabelRefs {
            fields: label_use.stored_fields(),
            all_labels: label_use.all_but.is_some(),
            all_labels_except: label_use.stored_except(),
            day: 0,
            queries,
        }
    }

    #[test]
    fn searches_are_counted_by_why_merging_changes_them() {
        let rows = [
            day_row(
                LabelUse {
                    named: names(&["service"]),
                    all_but: None,
                },
                10,
            ),
            day_row(
                LabelUse {
                    named: names(&["pod"]),
                    all_but: None,
                },
                3,
            ),
            day_row(
                LabelUse {
                    named: names(&[]),
                    all_but: Some(names(&[])),
                },
                2,
            ),
            day_row(
                LabelUse {
                    named: names(&[]),
                    all_but: Some(names(&["pod", "pod_uid"])),
                },
                4,
            ),
        ];
        assert_eq!(
            search_impact(&rows, &names(&["pod", "pod_uid"])),
            SearchImpact {
                total: 19,
                naming: 3,
                keeping_all_labels: 2,
            }
        );
        assert_eq!(
            search_impact(&rows, &names(&["pod_uid"])),
            SearchImpact {
                total: 19,
                naming: 0,
                keeping_all_labels: 2,
            }
        );
    }

    fn object_row(id: &str, fields: &str, parsed: bool, all: Option<(bool, &str)>) -> Value {
        serde_json::to_value(ObjectRef {
            object_kind: "dashboard".into(),
            object_id: id.into(),
            object_name: id.into(),
            folder_id: "default".into(),
            fields: fields.into(),
            parsed,
            stream_only: false,
            all_labels: all.map(|(all, _)| all),
            all_labels_except: all.map(|(_, except)| except.to_string()),
        })
        .unwrap()
    }

    #[test]
    fn objects_are_listed_when_affected_counted_when_hidden_and_unknown_when_unread() {
        let rows = [
            object_row("by_pod", "pod", true, Some((false, ""))),
            object_row("by_service", "service", true, Some((false, ""))),
            object_row("bare", "", true, Some((true, ""))),
            object_row("hidden", "pod", true, Some((false, ""))),
            object_row("old", "service", true, None),
            object_row("broken", "", false, None),
        ];
        let listable: HashSet<(&'static str, String)> = ["by_pod", "by_service", "bare", "old"]
            .into_iter()
            .map(|id| ("dashboard", id.to_string()))
            .collect();
        let (shown, hidden, unaffected, unknown) =
            object_impact(&rows, &listable, &names(&["pod"]));
        let ids: Vec<(&str, &LabelImpact)> = shown
            .iter()
            .map(|o| (o.object_id.as_str(), &o.impact))
            .collect();
        assert_eq!(
            ids,
            vec![
                ("bare", &LabelImpact::KeepsAllLabels),
                (
                    "by_pod",
                    &LabelImpact::Names {
                        labels: vec!["pod".into()]
                    }
                ),
            ]
        );
        assert_eq!((hidden, unaffected, unknown), (1, 1, 2));
    }

    #[test]
    fn every_first_stage_analysis_lists_the_unconfirmed_mapping_and_unrecorded_lookups() {
        let counter = LabelMergeView {
            metric_type: AGGREGATABLE_TYPE.into(),
            estimate: Some(SeriesEstimate {
                period_start: 0,
                period_end: 1,
                before: 4,
                after: 2,
                coverage: PeriodCoverage::default(),
                ..Default::default()
            }),
            ..Default::default()
        };
        let facts = GapFacts {
            label_days: 30,
            expected_days: 30,
            objects_scanned: true,
            ..Default::default()
        };
        let gaps = coverage_gaps(&counter, &facts);
        assert!(!gaps.contains(&CoverageGap::ObjectsNotScanned));
        assert!(gaps.contains(&CoverageGap::LabelLookupsNotRecorded));
        assert!(gaps.contains(&CoverageGap::AttributeMappingUnconfirmed));
        assert!(
            !gaps
                .iter()
                .any(|g| matches!(g, CoverageGap::NotACounter { .. }))
        );
        let gauge = LabelMergeView {
            metric_type: "gauge".into(),
            ..Default::default()
        };
        let partial = GapFacts {
            label_days: 3,
            expected_days: 30,
            unparsed_searches: 2,
            unknown_objects: 1,
            ..Default::default()
        };
        let gaps = coverage_gaps(&gauge, &partial);
        for gap in [
            CoverageGap::NoIndexedHour,
            CoverageGap::HistoryDays {
                days: 3,
                expected_days: 30,
            },
            CoverageGap::UnparsedSearches { searches: 2 },
            CoverageGap::ObjectsUnknown { objects: 1 },
            CoverageGap::ObjectsNotScanned,
            CoverageGap::NotACounter {
                metric_type: "gauge".into(),
            },
        ] {
            assert!(gaps.contains(&gap), "{gap:?}");
        }
    }
}
