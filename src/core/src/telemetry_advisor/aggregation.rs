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

//! Whether a metric's labels can be merged at the collector, from what its senders wrote lately.

use arrow_schema::Schema;
use config::{
    meta::{
        promql::{HASH_LABEL, MetricType},
        telemetry_advisor_rules::MERGE_WINDOW_SECS,
    },
    utils::{sql::quote_identifier, time::now_micros},
};
use serde_json::Value;

use super::{label_merge::ESTIMATE_MINUTES, read::ReadError};

/// Written on every OTLP point and on no other metric, so it also tells how a metric arrives.
const TEMPORALITY_COLUMN: &str = "aggregation_temporality";
const MONOTONIC_COLUMN: &str = "is_monotonic";
const START_COLUMN: &str = "start_time";
const CUMULATIVE: &str = "AGGREGATION_TEMPORALITY_CUMULATIVE";
/// A series needs this many points before the time between them says how often it is sent.
const MIN_POINTS: i64 = 3;

/// The metric's last `ESTIMATE_MINUTES`, over all its series.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct SenderFacts {
    pub series: i64,
    /// Points that are not a cumulative OTLP counter's.
    pub other_points: i64,
    /// Series that change their start time on most points; the Collector takes each for a restart.
    pub restarting: i64,
    /// The slowest series' median time between points; absent when none had enough of them.
    pub interval_micros: Option<i64>,
}

/// Seconds between the points of the metric's slowest series, or why its labels cannot be merged.
pub async fn sender_interval(
    org: &str,
    stream: &str,
    schema: &Schema,
) -> Result<Result<i64, String>, ReadError> {
    if let Some(refused) = refused_type(schema) {
        return Ok(Err(refused));
    }
    if [TEMPORALITY_COLUMN, MONOTONIC_COLUMN, START_COLUMN]
        .iter()
        .any(|column| schema.field_with_name(column).is_err())
    {
        return Ok(Err(not_otlp()));
    }
    let now = now_micros();
    let start = now - ESTIMATE_MINUTES * 60_000_000;
    let rows = super::read_metric_rows(org, stream, sender_sql(stream), start, now).await?;
    Ok(interval_of(&read_facts(rows.first())))
}

/// One row over the metric's series: how many, points of another kind, and the slowest interval.
pub fn sender_sql(stream: &str) -> String {
    // A median, not an average: one pause or short first gap would skew the window for good.
    let (hash, stream) = (quote_identifier(HASH_LABEL), quote_identifier(stream));
    format!(
        "SELECT COUNT(*) AS series, SUM(other) AS other_points, SUM(CASE WHEN points >= {MIN_POINTS} AND starts * 2 > points THEN 1 ELSE 0 END) AS restarting, MAX(CASE WHEN points >= {MIN_POINTS} THEN gap END) AS interval_micros FROM (SELECT {hash}, COUNT(*) AS points, approx_distinct({START_COLUMN}) AS starts, CAST(approx_median(gap) AS BIGINT) AS gap, SUM(CASE WHEN {TEMPORALITY_COLUMN} = '{CUMULATIVE}' AND {MONOTONIC_COLUMN} = 'true' THEN 0 ELSE 1 END) AS other FROM (SELECT {hash}, {START_COLUMN}, {TEMPORALITY_COLUMN}, {MONOTONIC_COLUMN}, _timestamp - lag(_timestamp) OVER (PARTITION BY {hash} ORDER BY _timestamp) AS gap FROM {stream}) AS by_point GROUP BY {hash}) AS by_series"
    )
}

pub fn read_facts(row: Option<&Value>) -> SenderFacts {
    let number = |name: &str| row.and_then(|row| row.get(name)).and_then(Value::as_i64);
    SenderFacts {
        series: number("series").unwrap_or(0),
        other_points: number("other_points").unwrap_or(0),
        restarting: number("restarting").unwrap_or(0),
        interval_micros: number("interval_micros").filter(|micros| *micros > 0),
    }
}

/// The interval in whole seconds, or why the facts rule a merge out.
pub fn interval_of(facts: &SenderFacts) -> Result<i64, String> {
    if facts.series == 0 {
        return Err(format!(
            "The metric had no samples in the last {ESTIMATE_MINUTES} minutes, so its interval cannot be measured."
        ));
    }
    if facts.other_points > 0 {
        return Err(not_otlp());
    }
    if facts.restarting > 0 {
        return Err("Some series of this metric change their start time on most points. The Collector reads each change as a restart, so it would lose their increments.".to_string());
    }
    let micros = facts.interval_micros.ok_or_else(|| {
        format!(
            "No series had {MIN_POINTS} samples in the last {ESTIMATE_MINUTES} minutes, so the metric's interval cannot be measured."
        )
    })?;
    Ok(((micros + 500_000) / 1_000_000).max(1))
}

/// Twice the slowest interval, so a point that arrives up to one interval late is still merged.
pub fn window_for(interval_secs: i64) -> i64 {
    (interval_secs * 2).clamp(*MERGE_WINDOW_SECS.start(), *MERGE_WINDOW_SECS.end())
}

/// Why the type stored with the metric rules a merge out.
fn refused_type(schema: &Schema) -> Option<String> {
    let metric_type = crate::metrics::get_prom_metadata_from_schema(schema)
        .map_or(MetricType::Unknown, |metadata| metadata.metric_type);
    match metric_type {
        MetricType::Counter => None,
        MetricType::Unknown | MetricType::Empty => Some(
            "OpenObserve has no type recorded for this metric. Only cumulative counters can be merged."
                .to_string(),
        ),
        other => Some(format!(
            "Only cumulative counters can be merged; this metric's type is {other}."
        )),
    }
}

fn not_otlp() -> String {
    "Some of this metric's samples are not cumulative counters sent over OTLP, and the Collector can merge only those.".to_string()
}

#[cfg(test)]
mod tests {
    use std::{collections::HashMap, sync::Arc};

    use arrow::{
        array::{ArrayRef, Int64Array, StringArray, UInt64Array},
        record_batch::RecordBatch,
    };
    use config::meta::promql::METADATA_LABEL;
    use datafusion::{datasource::MemTable, prelude::SessionContext};
    use serde_json::json;

    use super::*;

    /// The interval `sender_sql` measures for series whose points are at these seconds.
    async fn measured(series: &[Vec<i64>]) -> Option<i64> {
        let points: Vec<(u64, i64)> = (0u64..)
            .zip(series)
            .flat_map(|(hash, seconds)| seconds.iter().map(move |at| (hash, at * 1_000_000)))
            .collect();
        let text = |value: &str| Arc::new(StringArray::from(vec![value; points.len()])) as ArrayRef;
        let hashes = UInt64Array::from_iter_values(points.iter().map(|point| point.0));
        let times = Int64Array::from_iter_values(points.iter().map(|point| point.1));
        let batch = RecordBatch::try_from_iter([
            (HASH_LABEL, Arc::new(hashes) as ArrayRef),
            ("_timestamp", Arc::new(times) as ArrayRef),
            (START_COLUMN, text("1")),
            (TEMPORALITY_COLUMN, text(CUMULATIVE)),
            (MONOTONIC_COLUMN, text("true")),
        ])
        .unwrap();
        let ctx = SessionContext::new();
        let table = MemTable::try_new(batch.schema(), vec![vec![batch]]).unwrap();
        ctx.register_table("m", Arc::new(table)).unwrap();
        let rows = ctx.sql(&sender_sql("m")).await.unwrap();
        let rows = rows.collect().await.unwrap();
        let interval = rows[0].column_by_name("interval_micros").unwrap();
        let interval = interval.as_any().downcast_ref::<Int64Array>().unwrap();
        interval.iter().next().unwrap()
    }

    #[tokio::test]
    async fn a_pause_or_a_short_first_gap_does_not_change_the_interval() {
        let every = |step: usize| (0..600).step_by(step).collect::<Vec<i64>>();
        let paused = every(10)
            .into_iter()
            .filter(|at| !(200..380).contains(at))
            .collect();
        let short_first = vec![0, 3, 13, 23, 33];
        for (series, seconds) in [
            (vec![every(10)], 10),
            (vec![every(10), paused], 10),
            (vec![short_first], 10),
            (vec![every(10), every(30)], 30),
            (vec![every(10), vec![0, 100]], 10),
        ] {
            assert_eq!(measured(&series).await, Some(seconds * 1_000_000));
        }
        assert_eq!(measured(&[vec![0, 10]]).await, None);
    }

    #[test]
    fn only_a_metric_stored_as_a_counter_can_be_merged() {
        let typed = |metric_type: &str| {
            let metadata = format!(
                r#"{{"metric_type":"{metric_type}","metric_family_name":"m","help":"","unit":""}}"#
            );
            Schema::empty().with_metadata(HashMap::from([(METADATA_LABEL.to_string(), metadata)]))
        };
        assert_eq!(refused_type(&typed("Counter")), None);
        for untyped in [Schema::empty(), typed("Unknown"), typed("")] {
            let refused = refused_type(&untyped).unwrap();
            assert!(refused.contains("no type recorded"), "{refused}");
        }
        assert!(refused_type(&typed("Gauge")).unwrap().contains("is gauge"));
    }

    #[test]
    fn the_interval_is_the_slowest_series_in_whole_seconds() {
        let facts = read_facts(Some(
            &json!({"series": 4, "other_points": 0, "restarting": 0, "interval_micros": 14_996_000}),
        ));
        assert_eq!(interval_of(&facts), Ok(15));
        let fast = SenderFacts {
            interval_micros: Some(100_000),
            ..facts
        };
        assert_eq!(interval_of(&fast), Ok(1));
    }

    #[test]
    fn a_merge_is_refused_without_samples_enough_points_or_only_cumulative_ones() {
        let good = SenderFacts {
            series: 2,
            other_points: 0,
            restarting: 0,
            interval_micros: Some(15_000_000),
        };
        assert!(interval_of(&good).is_ok());
        assert!(
            interval_of(&read_facts(None))
                .unwrap_err()
                .contains("no samples")
        );
        for facts in [
            SenderFacts {
                other_points: 1,
                ..good
            },
            SenderFacts {
                restarting: 1,
                ..good
            },
            SenderFacts {
                interval_micros: None,
                ..good
            },
        ] {
            assert!(interval_of(&facts).is_err(), "{facts:?}");
        }
        let single_points = json!({"series": 1, "other_points": 0, "interval_micros": null});
        assert_eq!(read_facts(Some(&single_points)).interval_micros, None);
    }

    #[test]
    fn the_window_is_twice_the_interval_within_bounds() {
        assert_eq!(window_for(1), 10);
        assert_eq!(window_for(15), 30);
        assert_eq!(window_for(300), 600);
        assert_eq!(window_for(5000), 3600);
    }

    #[test]
    fn the_sender_sql_quotes_the_stream_and_reads_each_series_once() {
        let sql = sender_sql("a\"b");
        assert!(
            sql.contains("FROM \"a\"\"b\") AS by_point GROUP BY \"__hash__\""),
            "{sql}"
        );
        assert!(sql.contains("points >= 3"), "{sql}");
    }
}
