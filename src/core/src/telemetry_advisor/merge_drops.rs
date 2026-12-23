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

//! The Collector's own count of the points its `deltatocumulative` processors dropped.

use std::collections::HashMap;

use arrow_schema::Schema;
use config::{
    meta::stream::StreamType,
    utils::{sql::quote_identifier, time::day_micros},
};
use o2_enterprise::enterprise::telemetry_advisor::branch_components;

use super::{
    read::{ReadError, StreamSet, can_read},
    rules::{CountQuery, DropsView},
    service::readable,
};

/// Names each processor it counts, so it tells which Collector runs a rule.
const PROCESSOR_STREAM: &str = "otelcol_processor_incoming_items";
/// One counter for all `deltatocumulative` processors of a Collector; it names none of them.
const POINTS_STREAM: &str = "otelcol_deltatocumulative_datapoints";
const INSTANCE: &str = "service_instance_id";
const START: &str = "start_time";
const PROCESSOR: &str = "processor";
const ERROR: &str = "error";
/// Only a merge rule adds this processor; a field rule names its own `transform` the same way.
const MERGE_ONLY: &str = "cumulativetodelta/";
/// The searches read at most this many days; a counter still holds all since its Collector started.
const DROPS_DAYS: i64 = 7;

/// The searches that count a merge rule's dropped points, or why the caller gets none.
pub(super) async fn drops_view(
    org: &str,
    user: &str,
    rule_id: &str,
    changed_at: i64,
    now: i64,
) -> Result<DropsView, ReadError> {
    let streams = [PROCESSOR_STREAM, POINTS_STREAM];
    let wanted: StreamSet = streams
        .iter()
        .map(|stream| (StreamType::Metrics, stream.to_string()))
        .collect();
    let allowed = readable(org, user, wanted).await?;
    let refused: Vec<String> = streams
        .iter()
        .filter(|stream| !can_read(&allowed, StreamType::Metrics, stream))
        .map(|stream| stream.to_string())
        .collect();
    if !refused.is_empty() {
        return Ok(DropsView::NotReadable { streams: refused });
    }
    let mut schemas = HashMap::new();
    for stream in streams {
        let schema = infra::schema::get_cache(org, stream, StreamType::Metrics)
            .await
            .map_err(anyhow::Error::from)?;
        schemas.insert(stream, schema.schema().as_ref().clone());
    }
    Ok(drop_queries(
        rule_id,
        &schemas[PROCESSOR_STREAM],
        &schemas[POINTS_STREAM],
        changed_at,
        now,
    ))
}

fn drop_queries(
    rule_id: &str,
    processors: &Schema,
    points: &Schema,
    changed_at: i64,
    now: i64,
) -> DropsView {
    let has = |schema: &Schema, columns: &[&str]| {
        columns
            .iter()
            .all(|column| schema.field_with_name(column).is_ok())
    };
    let processor = branch_components(rule_id)
        .into_iter()
        .find(|component| component.starts_with(MERGE_ONLY));
    let (Some(processor), true) = (processor, has(processors, &[INSTANCE, START, PROCESSOR]))
    else {
        return DropsView::NotSent;
    };
    let any_merge = processor.strip_suffix(rule_id).unwrap_or(&processor);
    let query = |sql: String| CountQuery {
        sql,
        start_time: changed_at.max(now - day_micros(DROPS_DAYS)),
        end_time: now,
        filter: None,
    };
    DropsView::Query {
        processors: query(format!(
            "SELECT {INSTANCE} AS instance, {START} AS started, {PROCESSOR} AS processor, MAX(_timestamp) AS seen FROM {} WHERE {PROCESSOR} LIKE '{any_merge}%' GROUP BY {INSTANCE}, {START}, {PROCESSOR}",
            quote_identifier(PROCESSOR_STREAM)
        )),
        points: has(points, &[INSTANCE, START]).then(|| query(points_sql(has(points, &[ERROR])))),
        processor,
    }
}

/// Groups by the columns: a stream with a column named as an alias would group by that column.
fn points_sql(has_error: bool) -> String {
    // The Collector sends `error` only once a point was dropped.
    let (error, group) = if has_error {
        (format!("COALESCE({ERROR}, '')"), format!(", {ERROR}"))
    } else {
        ("''".to_string(), String::new())
    };
    // The highest value, not an increase: the first drop creates its series at 1.
    format!(
        "SELECT {INSTANCE} AS instance, {START} AS started, {error} AS error, MAX(value) AS points, MAX(_timestamp) AS seen FROM {} GROUP BY {INSTANCE}, {START}{group}",
        quote_identifier(POINTS_STREAM)
    )
}

#[cfg(test)]
mod tests {
    use arrow_schema::{DataType, Field};
    use config::meta::telemetry_advisor_rules::{RuleKind, processor_id};

    use super::*;

    const NOW: i64 = 1_797_928_428_000_000;

    fn schema(columns: &[&str]) -> Schema {
        let fields: Vec<Field> = columns
            .iter()
            .map(|c| Field::new(*c, DataType::Utf8, true))
            .collect();
        Schema::new(fields)
    }

    fn queries(points: &[&str], changed_at: i64) -> (CountQuery, Option<CountQuery>, String) {
        let processors = schema(&[INSTANCE, START, PROCESSOR]);
        match drop_queries("r1", &processors, &schema(points), changed_at, NOW) {
            DropsView::Query {
                processors,
                points,
                processor,
            } => (processors, points, processor),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn the_rules_collector_is_found_by_the_processor_its_config_defines() {
        let (processors, _, processor) = queries(&[INSTANCE, START, ERROR], NOW - 1);
        assert_eq!(processor, "cumulativetodelta/o2_advisor_r1");
        assert!(
            processors
                .sql
                .contains("processor LIKE 'cumulativetodelta/o2_advisor_%'"),
            "{}",
            processors.sql
        );
    }

    #[test]
    fn a_field_rule_on_the_collector_is_not_counted_as_a_merge() {
        for kind in [RuleKind::Field, RuleKind::Rows, RuleKind::Aggregation] {
            let own = processor_id(kind, "r1");
            assert!(!own.starts_with(MERGE_ONLY), "{own}");
        }
    }

    #[test]
    fn a_stream_without_an_error_yet_is_still_counted() {
        let (_, points, _) = queries(&[INSTANCE, START], NOW - 1);
        let sql = points.unwrap().sql;
        assert!(sql.contains("'' AS error"), "{sql}");
        assert!(
            sql.ends_with("GROUP BY service_instance_id, start_time"),
            "{sql}"
        );
        let (_, points, _) = queries(&[INSTANCE, START, ERROR], NOW - 1);
        let sql = points.unwrap().sql;
        assert!(sql.contains("COALESCE(error, '') AS error"), "{sql}");
        assert!(
            sql.ends_with("GROUP BY service_instance_id, start_time, error"),
            "{sql}"
        );
    }

    #[test]
    fn missing_telemetry_is_not_sent_rather_than_a_count() {
        for processors in [Schema::empty(), schema(&[INSTANCE, PROCESSOR])] {
            let points = schema(&[INSTANCE, START]);
            assert_eq!(
                drop_queries("r1", &processors, &points, 0, NOW),
                DropsView::NotSent
            );
        }
    }

    #[test]
    fn a_collector_that_reports_but_counted_no_point_yet_is_still_looked_for() {
        assert_eq!(queries(&[], NOW - 1).1, None);
    }

    #[test]
    fn the_searches_start_at_the_change_and_read_at_most_seven_days() {
        let (processors, points, _) = queries(&[INSTANCE, START], NOW - day_micros(1));
        let points = points.unwrap();
        assert_eq!(points.start_time, NOW - day_micros(1));
        assert_eq!(processors.start_time, points.start_time);
        let (_, points, _) = queries(&[INSTANCE, START], NOW - day_micros(60));
        let points = points.unwrap();
        assert_eq!(
            (points.start_time, points.end_time),
            (NOW - day_micros(7), NOW)
        );
    }
}
