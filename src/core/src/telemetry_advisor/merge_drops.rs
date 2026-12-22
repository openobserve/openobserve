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
    let has = |schema: &Schema, column: &str| schema.field_with_name(column).is_ok();
    let processor = branch_components(rule_id)
        .into_iter()
        .find(|component| component.starts_with("transform/"));
    let (Some(processor), true) = (
        processor,
        [INSTANCE, START, PROCESSOR]
            .iter()
            .all(|column| has(processors, column))
            && [INSTANCE, START].iter().all(|column| has(points, column)),
    ) else {
        return DropsView::NotSent;
    };
    let any_merge = processor.strip_suffix(rule_id).unwrap_or(&processor);
    // The Collector sends `error` only once a point was dropped.
    let error = if has(points, ERROR) {
        format!("COALESCE({ERROR}, '')")
    } else {
        "''".to_string()
    };
    let query = |sql: String| CountQuery {
        sql,
        start_time: changed_at.max(now - day_micros(DROPS_DAYS)),
        end_time: now,
        filter: None,
    };
    DropsView::Query {
        processors: query(format!(
            "SELECT {INSTANCE} AS instance, {START} AS started, {PROCESSOR} AS processor FROM {} WHERE {PROCESSOR} LIKE '{any_merge}%' GROUP BY {INSTANCE}, {START}, {PROCESSOR}",
            quote_identifier(PROCESSOR_STREAM)
        )),
        // The highest value, not an increase: the first drop creates its series at 1.
        points: query(format!(
            "SELECT {INSTANCE} AS instance, {START} AS started, {error} AS error, MAX(value) AS points, MAX(_timestamp) AS seen FROM {} GROUP BY instance, started, error",
            quote_identifier(POINTS_STREAM)
        )),
        processor,
    }
}

#[cfg(test)]
mod tests {
    use arrow_schema::{DataType, Field};

    use super::*;

    const NOW: i64 = 1_797_928_428_000_000;

    fn schema(columns: &[&str]) -> Schema {
        let fields: Vec<Field> = columns
            .iter()
            .map(|c| Field::new(*c, DataType::Utf8, true))
            .collect();
        Schema::new(fields)
    }

    fn queries(points: &[&str], changed_at: i64) -> (CountQuery, CountQuery, String) {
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
        assert_eq!(processor, "transform/o2_advisor_r1");
        assert!(
            processors
                .sql
                .contains("processor LIKE 'transform/o2_advisor_%'"),
            "{}",
            processors.sql
        );
    }

    #[test]
    fn a_stream_without_an_error_yet_is_still_counted() {
        let (_, points, _) = queries(&[INSTANCE, START], NOW - 1);
        assert!(points.sql.contains("'' AS error"), "{}", points.sql);
        let (_, points, _) = queries(&[INSTANCE, START, ERROR], NOW - 1);
        assert!(
            points.sql.contains("COALESCE(error, '') AS error"),
            "{}",
            points.sql
        );
    }

    #[test]
    fn missing_telemetry_is_not_sent_rather_than_a_count() {
        let all = schema(&[INSTANCE, START, PROCESSOR]);
        for (processors, points) in [
            (Schema::empty(), Schema::empty()),
            (all.clone(), Schema::empty()),
            (Schema::empty(), schema(&[INSTANCE, START])),
            (all, schema(&[INSTANCE])),
        ] {
            assert_eq!(
                drop_queries("r1", &processors, &points, 0, NOW),
                DropsView::NotSent
            );
        }
    }

    #[test]
    fn the_searches_start_at_the_change_and_read_at_most_seven_days() {
        let (processors, points, _) = queries(&[INSTANCE, START], NOW - day_micros(1));
        assert_eq!(points.start_time, NOW - day_micros(1));
        assert_eq!(processors.start_time, points.start_time);
        let (_, points, _) = queries(&[INSTANCE, START], NOW - day_micros(60));
        assert_eq!(
            (points.start_time, points.end_time),
            (NOW - day_micros(7), NOW)
        );
    }
}
