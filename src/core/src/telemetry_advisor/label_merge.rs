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

use config::meta::{
    promql::{HASH_LABEL, METRICS_STRUCTURAL_LABELS, NAME_LABEL, is_metrics_hash_excluded_label},
    telemetry_advisor::{LabelImpact, LabelRefs, ObjectRef},
};
use serde::Serialize;
use serde_json::Value;

use super::read::{LabelMergeParams, ReadError};

/// The metric type the first stage can aggregate: a cumulative counter.
pub const AGGREGATABLE_TYPE: &str = "counter";
/// Series are counted over this recent window, so the cost follows minutes of rows, not an hour.
pub const ESTIMATE_MINUTES: i64 = 10;

/// Merging labels of one metric: series before and after, affected queries, and what was not seen.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct LabelMergeView {
    pub labels: Vec<String>,
    pub metric_type: String,
    pub window_days: i32,
    /// Days of the window whose query history was read for labels; `searches` covers only these.
    pub history_days: u32,
    /// Absent when the metric had no samples in the window or the count failed.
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
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
pub struct SearchImpact {
    pub total: u64,
    /// Searches that filter, group or match on a merged label.
    pub naming: u64,
    /// Searches that return or compare whole series, or combine them other than by `sum`.
    pub keeping_all_labels: u64,
}

/// Approximate distinct series of the recent window, before and after the merge.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct SeriesEstimate {
    pub period_start: i64,
    pub period_end: i64,
    pub before: u64,
    pub after: u64,
    /// Approximate distinct values of each identity label, in name order.
    pub label_values: Vec<LabelValues>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct LabelValues {
    pub label: String,
    pub values: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct AffectedObject {
    pub object_kind: String,
    pub object_id: String,
    pub object_name: String,
    pub folder_id: String,
    pub impact: LabelImpact,
}

/// Something the analysis could not see or decide.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum CoverageGap {
    /// The metric had no samples in the recent window, so series were not counted.
    NoRecentData {
        minutes: i64,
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
    let identity = series_labels(schema.fields().iter().map(|field| field.name().as_str()));
    let merged = merge_labels(&params.labels, &identity)?;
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
    let estimate = estimate_series(org, stream, &identity, &merged, now).await;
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

/// The labels that tell a metric's series apart: the hashed ones but the name, the same on every
/// series.
pub fn series_labels<'a>(columns: impl Iterator<Item = &'a str>) -> Vec<String> {
    let mut labels: Vec<String> = columns
        .filter(|name| *name != NAME_LABEL && !is_metrics_hash_excluded_label(name))
        .map(String::from)
        .collect();
    labels.sort_unstable();
    labels
}

/// The labels the caller may merge: series labels of the metric, none of them structural.
pub fn merge_labels(requested: &str, labels: &[String]) -> Result<BTreeSet<String>, ReadError> {
    let mut chosen = BTreeSet::new();
    for name in requested
        .split(',')
        .map(str::trim)
        .filter(|n| !n.is_empty())
    {
        if METRICS_STRUCTURAL_LABELS.contains(&name) {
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
    if view.estimate.is_none() && facts.estimate_error.is_none() {
        gaps.push(CoverageGap::NoRecentData {
            minutes: ESTIMATE_MINUTES,
        });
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

/// One scan: distinct series hashes, distinct tuples of the labels that stay, and each label's
/// values.
pub fn estimate_sql(stream: &str, labels: &[String], merged: &BTreeSet<String>) -> String {
    // An absent label equals an empty one, as in PromQL; chr(31) cannot occur in a label value.
    let kept: Vec<String> = labels
        .iter()
        .filter(|label| !merged.contains(*label))
        .map(|label| format!("coalesce({}, '')", quoted(label)))
        .collect();
    let after = if kept.is_empty() {
        "''".to_string()
    } else {
        format!("concat({})", kept.join(", chr(31), "))
    };
    let mut columns = vec![
        format!("approx_distinct({}) AS series_before", quoted(HASH_LABEL)),
        format!("approx_distinct({after}) AS series_after"),
    ];
    for (at, label) in labels.iter().enumerate() {
        columns.push(format!("approx_distinct({}) AS values_{at}", quoted(label)));
    }
    format!("SELECT {} FROM {}", columns.join(", "), quoted(stream))
}

/// The estimate in the row `estimate_sql` returns; absent when the window had no samples.
pub fn read_estimate(
    row: &Value,
    labels: &[String],
    period_start: i64,
    period_end: i64,
) -> Option<SeriesEstimate> {
    let count = |name: &str| row.get(name).and_then(Value::as_u64).unwrap_or(0);
    let before = count("series_before");
    (before > 0).then(|| SeriesEstimate {
        period_start,
        period_end,
        before,
        after: count("series_after"),
        label_values: labels
            .iter()
            .enumerate()
            .map(|(at, label)| LabelValues {
                label: label.clone(),
                values: count(&format!("values_{at}")),
            })
            .collect(),
    })
}

/// Each day's latest label rows of one metric, and how many days were read for labels.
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

/// Counts the metric's series of the last `ESTIMATE_MINUTES` with one approximate scan.
async fn estimate_series(
    org: &str,
    stream: &str,
    labels: &[String],
    merged: &BTreeSet<String>,
    now: i64,
) -> anyhow::Result<Option<SeriesEstimate>> {
    let start = now - ESTIMATE_MINUTES * 60_000_000;
    let sql = estimate_sql(stream, labels, merged);
    let rows = super::read_metric_rows(org, stream, sql, start, now).await?;
    Ok(rows
        .first()
        .and_then(|row| read_estimate(row, labels, start, now)))
}

fn quoted(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

#[cfg(test)]
mod tests {
    use config::meta::telemetry_advisor::LabelUse;

    use super::*;

    fn names(list: &[&str]) -> BTreeSet<String> {
        list.iter().map(|name| name.to_string()).collect()
    }

    #[test]
    fn series_labels_are_the_columns_ingestion_hashes_but_the_name() {
        let excluded = config::meta::promql::METRICS_HASH_EXCLUDED_LABELS;
        let columns = ["service", "__name__", "le", "pod"];
        assert_eq!(
            series_labels(columns.iter().chain(excluded).copied()),
            labels(&["le", "pod", "service"])
        );
    }

    #[test]
    fn structural_and_unknown_labels_cannot_be_merged() {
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
            CoverageGap::NoRecentData {
                minutes: ESTIMATE_MINUTES,
            },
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

    fn labels(list: &[&str]) -> Vec<String> {
        list.iter().map(|name| name.to_string()).collect()
    }

    #[test]
    fn the_series_before_merging_are_the_distinct_series_hashes() {
        let sql = estimate_sql(
            "http_requests_total",
            &labels(&["pod", "service"]),
            &names(&["pod"]),
        );
        assert!(sql.starts_with(r#"SELECT approx_distinct("__hash__") AS series_before, "#));
        assert!(sql.ends_with(r#" FROM "http_requests_total""#));
    }

    #[test]
    fn the_series_after_merging_join_the_labels_that_stay_with_absent_as_empty() {
        let all = labels(&["namespace", "pod", "pod_uid", "service"]);
        let sql = estimate_sql("m", &all, &names(&["pod", "pod_uid"]));
        assert!(sql.contains(
            r#"approx_distinct(concat(coalesce("namespace", ''), chr(31), coalesce("service", ''))) AS series_after"#
        ));
        assert!(sql.contains(r#"approx_distinct("pod_uid") AS values_2"#));
    }

    #[test]
    fn merging_every_label_leaves_one_tuple_and_quotes_are_escaped() {
        let sql = estimate_sql(r#"a"b"#, &labels(&[r#"x"y"#]), &names(&[r#"x"y"#]));
        assert!(sql.contains("approx_distinct('') AS series_after"));
        assert!(sql.contains(r#"approx_distinct("x""y") AS values_0"#));
        assert!(sql.ends_with(r#"FROM "a""b""#));
    }

    #[test]
    fn a_window_without_samples_has_no_estimate_and_counts_map_back_to_labels() {
        let all = labels(&["pod", "service"]);
        let empty = serde_json::json!({"series_before": 0, "series_after": 0});
        assert_eq!(read_estimate(&empty, &all, 1, 2), None);
        let row = serde_json::json!({
            "series_before": 66, "series_after": 33, "values_0": 66, "values_1": 33
        });
        let estimate = read_estimate(&row, &all, 1, 2).unwrap();
        assert_eq!((estimate.before, estimate.after), (66, 33));
        assert_eq!(
            estimate.label_values,
            [
                LabelValues {
                    label: "pod".into(),
                    values: 66
                },
                LabelValues {
                    label: "service".into(),
                    values: 33
                },
            ]
        );
    }
}
