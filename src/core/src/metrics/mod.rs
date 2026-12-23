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

use std::collections::{HashMap, HashSet};

use config::{
    TIMESTAMP_COL_NAME,
    meta::{
        alerts::{alert, level::PAYLOAD_SAMPLE_ROWS},
        promql::{METRICS_HASH_EXCLUDED_LABELS, Metadata, VALUE_LABEL, is_stale_marker},
    },
    utils::{
        hash::{Sum64, gxhash},
        json::get_string_value,
    },
};
use datafusion::arrow::datatypes::Schema;

use crate::ingestion::TriggerAlertData;

mod columnar;
mod ingest;
pub mod json;
mod native_histogram;
pub mod otlp;
mod otlp_json_compat;
pub mod prom;
mod prom_decode;
pub mod usage;

/// Distinct label sets one realtime notification carries, matching the scheduled path's sample.
const TRIGGER_LABEL_LIMIT: usize = PAYLOAD_SAMPLE_ROWS as usize;

/// OTLP writes a per-sample `start_time`, which the shared hash-excluded set does not cover.
const TRIGGER_DEDUP_EXTRA_EXCLUDED_LABELS: &[&str] = &["start_time"];

/// A label as (name, value), whatever owns the strings.
pub trait LabelPair {
    fn name(&self) -> &str;
    fn value(&self) -> &str;
}

impl LabelPair for (String, String) {
    fn name(&self) -> &str {
        &self.0
    }
    fn value(&self) -> &str {
        &self.1
    }
}

impl LabelPair for (std::borrow::Cow<'_, str>, std::borrow::Cow<'_, str>) {
    fn name(&self) -> &str {
        &self.0
    }
    fn value(&self) -> &str {
        &self.1
    }
}

/// What the value policy makes of one sample.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum SanitizedValue {
    /// A sample written with this value.
    Value(f64),
    /// A Prometheus staleness marker, written as a NULL `value` while markers are enabled.
    Stale,
    /// A sample that writes no row.
    Drop,
}

impl SanitizedValue {
    /// The row's `value` cell: `Some(None)` is a stale marker's NULL, `None` writes no row.
    pub fn row_value(self) -> Option<Option<f64>> {
        // only a marker depends on the flag, so ordinary samples skip the config load
        let markers =
            matches!(self, Self::Stale) && config::get_config().prom.staleness_markers_enabled;
        self.row_value_with(markers)
    }

    fn row_value_with(self, stale_markers: bool) -> Option<Option<f64>> {
        match self {
            Self::Value(v) => Some(Some(v)),
            Self::Stale => stale_markers.then_some(None),
            Self::Drop => None,
        }
    }

    /// The value for a path that cannot carry a stale marker.
    pub fn value(self) -> Option<f64> {
        match self {
            Self::Value(v) => Some(v),
            Self::Stale | Self::Drop => None,
        }
    }
}

/// An alert's pending notification for the request being ingested.
struct TriggerSlot {
    idx: usize,
    /// Label sets already represented, so a series repeating across samples adds one row.
    labels: HashSet<u64>,
}

/// The value policy for every metric we ingest, on every path.
///
/// NaN means "no observation": the sample is not recorded. An absent series is how Prometheus
/// itself represents no data, and a NaN written through serde_json becomes `Value::Null` --
/// an all-null column is never inferred into the Arrow schema, so the stream it lands in can
/// never be read by PromQL while still costing full ingest, storage and replication.
/// The one exception is the staleness-marker NaN, which is [`SanitizedValue::Stale`].
/// Infinities clamp to the f64 bounds.
///
/// All three ingestion paths go through here: OTLP (`otlp.rs`), remote-write (`prom.rs`) and
/// JSON (`json.rs`). JSON has no NaN or infinity *literal*, but `1e400` is a valid JSON number
/// whose value is an infinity, so it is not exempt.
pub fn sanitize_metric_value(v: f64) -> SanitizedValue {
    if is_stale_marker(v) {
        return SanitizedValue::Stale;
    }
    if v.is_nan() {
        return SanitizedValue::Drop;
    }
    if v == f64::INFINITY {
        SanitizedValue::Value(f64::MAX)
    } else if v == f64::NEG_INFINITY {
        SanitizedValue::Value(f64::MIN)
    } else {
        SanitizedValue::Value(v)
    }
}

/// [`sanitize_metric_value`], as the JSON a record carries. `None` means the record must not
/// be written at all.
pub fn metric_value(v: f64) -> Option<config::utils::json::Value> {
    sanitize_metric_value(v)
        .value()
        .map(|v| config::utils::json::json!(v))
}

pub fn get_prom_metadata_from_schema(schema: &Schema) -> Option<Metadata> {
    config::meta::promql::get_metadata_from_schema(schema)
}

/// `signature_without_labels` is just as [`signature`], but only for labels not
/// matching `names`.
// REFACTORME: make this a method of `Metric`
pub fn signature_without_labels(
    labels: &config::utils::json::Map<String, config::utils::json::Value>,
    exclude_names: &[&str],
) -> u64 {
    signature_of_pairs(
        labels
            .iter()
            .map(|(key, value)| (key.as_str(), value.as_str().unwrap_or(""))),
        exclude_names,
    )
}

/// `signature_without_labels` for a record whose labels are all strings, without the record map.
pub fn signature_of_label_pairs<L: LabelPair>(labels: &[L], exclude_names: &[&str]) -> u64 {
    signature_of_pairs(
        labels.iter().map(|label| (label.name(), label.value())),
        exclude_names,
    )
}

/// `signature_without_labels(record, &[VALUE_LABEL])` for a series, without the record map.
pub fn signature_of_series_labels<L: LabelPair>(labels: &[L]) -> u64 {
    let mut pairs: Vec<(&str, &str)> = Vec::with_capacity(labels.len() + 1);
    pairs.push((TIMESTAMP_COL_NAME, ""));
    for label in labels {
        let (key, value) = (label.name(), label.value());
        if key == VALUE_LABEL || key == TIMESTAMP_COL_NAME {
            continue;
        }
        pairs.push((key, value));
    }
    pairs.sort_by(|a, b| a.0.cmp(b.0));
    hash_label_pairs(&pairs)
}

/// The series hash over every pair whose name is not excluded, in name order.
fn signature_of_pairs<'a>(
    pairs: impl Iterator<Item = (&'a str, &'a str)>,
    exclude_names: &[&str],
) -> u64 {
    let mut pairs: Vec<(&str, &str)> = pairs
        .filter(|(key, _)| !exclude_names.contains(key))
        .collect();
    pairs.sort_by(|a, b| a.0.cmp(b.0));
    hash_label_pairs(&pairs)
}

/// The `key:value|key:value` string every series hash in this file is taken over.
fn hash_label_pairs(pairs: &[(&str, &str)]) -> u64 {
    let cap = pairs
        .iter()
        .map(|(key, value)| key.len() + value.len() + 2)
        .sum();
    let mut key = String::with_capacity(cap);
    for (idx, (name, value)) in pairs.iter().enumerate() {
        if idx > 0 {
            key.push('|');
        }
        key.push_str(name);
        key.push(':');
        key.push_str(value);
    }
    gxhash::new().sum64(&key)
}

/// Series identity for alert dedup, rendering every value so a numeric label still separates two
/// series.
fn series_signature(labels: &config::utils::json::Map<String, config::utils::json::Value>) -> u64 {
    let mut labels: Vec<(&str, String)> = labels
        .iter()
        .filter(|(key, _value)| {
            !METRICS_HASH_EXCLUDED_LABELS.contains(&key.as_str())
                && !TRIGGER_DEDUP_EXTRA_EXCLUDED_LABELS.contains(&key.as_str())
        })
        .map(|(key, value)| (key.as_str(), get_string_value(value)))
        .collect();
    labels.sort_by(|a, b| a.0.cmp(b.0));

    let pairs: Vec<(&str, &str)> = labels
        .iter()
        .map(|(key, value)| (*key, value.as_str()))
        .collect();
    hash_label_pairs(&pairs)
}

/// Whether this label set would add anything to `key`'s pending notification.
fn trigger_wants_labels(
    trigger_slots: &HashMap<String, TriggerSlot>,
    key: &str,
    labels: u64,
) -> bool {
    match trigger_slots.get(key) {
        Some(slot) => slot.labels.len() < TRIGGER_LABEL_LIMIT && !slot.labels.contains(&labels),
        None => true,
    }
}

/// Record an evaluation against `key`, one row per distinct label set.
fn merge_trigger_rows(
    triggers: &mut TriggerAlertData,
    trigger_slots: &mut HashMap<String, TriggerSlot>,
    key: &str,
    labels: u64,
    alert: &std::sync::Arc<alert::Alert>,
    rows: Vec<config::utils::json::Map<String, config::utils::json::Value>>,
) {
    match trigger_slots.get_mut(key) {
        Some(slot) => {
            if slot.labels.len() < TRIGGER_LABEL_LIMIT && slot.labels.insert(labels) {
                triggers[slot.idx].1.extend(rows);
            }
        }
        None => {
            trigger_slots.insert(
                key.to_string(),
                TriggerSlot {
                    idx: triggers.len(),
                    labels: HashSet::from([labels]),
                },
            );
            triggers.push((
                alert.clone(),
                rows,
                crate::ingestion::RealtimeMute::Unchecked,
            ));
        }
    }
}

#[cfg(test)]
mod tests {
    use config::{
        TIMESTAMP_COL_NAME,
        meta::promql::{HASH_LABEL, METADATA_LABEL, VALUE_LABEL},
        utils::json,
    };

    use super::*;

    #[test]
    fn test_signature_of_series_labels_matches_record_hash() {
        let labels = vec![
            ("__name__".to_string(), "http_requests".to_string()),
            ("instance".to_string(), "host-1:9100".to_string()),
            ("region".to_string(), "us-east-1".to_string()),
        ];

        let mut record = json::Map::new();
        for (key, value) in &labels {
            record.insert(key.clone(), json::Value::String(value.clone()));
        }
        record.insert(VALUE_LABEL.to_string(), json::json!(12.5));
        record.insert(TIMESTAMP_COL_NAME.to_string(), json::json!(1_700_i64));

        assert_eq!(
            signature_of_series_labels(&labels),
            signature_without_labels(&record, &[VALUE_LABEL])
        );
    }

    #[test]
    fn test_signature_of_label_pairs_matches_record_hash() {
        let labels = vec![
            ("__name__".to_string(), "http_requests".to_string()),
            ("start_time".to_string(), "1700".to_string()),
            ("is_monotonic".to_string(), "true".to_string()),
            ("instance".to_string(), "host-1:9100".to_string()),
        ];

        let mut record = json::Map::new();
        for (key, value) in &labels {
            record.insert(key.clone(), json::Value::String(value.clone()));
        }
        record.insert(VALUE_LABEL.to_string(), json::json!(12.5));
        record.insert(TIMESTAMP_COL_NAME.to_string(), json::json!(1_700_u64));

        assert_eq!(
            signature_of_label_pairs(&labels, METRICS_HASH_EXCLUDED_LABELS),
            signature_without_labels(&record, METRICS_HASH_EXCLUDED_LABELS)
        );
    }

    #[test]
    fn test_signature_of_series_labels_ignores_sample_value() {
        let labels = vec![("__name__".to_string(), "http_requests".to_string())];

        let mut first = json::Map::new();
        first.insert("__name__".to_string(), json::json!("http_requests"));
        first.insert(VALUE_LABEL.to_string(), json::json!(1.0));
        first.insert(TIMESTAMP_COL_NAME.to_string(), json::json!(1_i64));
        let mut second = first.clone();
        second.insert(VALUE_LABEL.to_string(), json::json!(999.0));
        second.insert(TIMESTAMP_COL_NAME.to_string(), json::json!(2_i64));

        let expected = signature_of_series_labels(&labels);
        assert_eq!(expected, signature_without_labels(&first, &[VALUE_LABEL]));
        assert_eq!(expected, signature_without_labels(&second, &[VALUE_LABEL]));
    }

    #[test]
    fn test_signature_without_labels_same_labels_same_hash() {
        let mut m1 = json::Map::new();
        m1.insert("env".to_string(), json::Value::String("prod".to_string()));
        let mut m2 = json::Map::new();
        m2.insert("env".to_string(), json::Value::String("prod".to_string()));
        assert_eq!(
            signature_without_labels(&m1, &[]),
            signature_without_labels(&m2, &[])
        );
    }

    #[test]
    fn test_signature_without_labels_excludes_key() {
        let mut with_extra = json::Map::new();
        with_extra.insert("env".to_string(), json::Value::String("prod".to_string()));
        with_extra.insert("noise".to_string(), json::Value::String("x".to_string()));
        let mut without_extra = json::Map::new();
        without_extra.insert("env".to_string(), json::Value::String("prod".to_string()));
        assert_eq!(
            signature_without_labels(&with_extra, &["noise"]),
            signature_without_labels(&without_extra, &[])
        );
    }

    #[test]
    fn test_signature_without_labels_different_values_differ() {
        let mut m1 = json::Map::new();
        m1.insert("env".to_string(), json::Value::String("prod".to_string()));
        let mut m2 = json::Map::new();
        m2.insert(
            "env".to_string(),
            json::Value::String("staging".to_string()),
        );
        assert_ne!(
            signature_without_labels(&m1, &[]),
            signature_without_labels(&m2, &[])
        );
    }

    #[test]
    fn test_hash_excluded_labels_contains_known_labels() {
        let labels = config::meta::promql::METRICS_HASH_EXCLUDED_LABELS;
        assert!(labels.contains(&"_timestamp"));
        assert!(labels.contains(&"_all"));
        assert!(labels.contains(&"trace_id"));
        assert!(labels.contains(&"span_id"));
        assert!(labels.contains(&"start_time"));
        assert!(labels.contains(&"flag"));
        assert!(!labels.contains(&"job"));
    }

    /// The policy itself. The remote-write path calls this one directly (it needs the f64
    /// back), so it is asserted on its own and not only through `metric_value`.
    #[test]
    fn test_sanitize_metric_value() {
        use SanitizedValue::*;
        assert_eq!(sanitize_metric_value(f64::NAN), Drop);
        assert_eq!(sanitize_metric_value(f64::INFINITY), Value(f64::MAX));
        assert_eq!(sanitize_metric_value(f64::NEG_INFINITY), Value(f64::MIN));
        assert_eq!(sanitize_metric_value(0.0), Value(0.0));
        assert_eq!(sanitize_metric_value(-1.5), Value(-1.5));
        assert_eq!(sanitize_metric_value(f64::MAX), Value(f64::MAX));
        assert_eq!(sanitize_metric_value(f64::MIN), Value(f64::MIN));
        assert_eq!(
            sanitize_metric_value(f64::MIN_POSITIVE),
            Value(f64::MIN_POSITIVE)
        );
    }

    #[test]
    fn test_sanitize_metric_value_keeps_only_the_stale_nan_as_a_marker() {
        let stale = f64::from_bits(config::meta::promql::STALE_NAN_BITS);
        assert_eq!(sanitize_metric_value(stale), SanitizedValue::Stale);
        // a quiet NaN with another payload is an ordinary NaN
        assert_eq!(
            sanitize_metric_value(f64::from_bits(0x7ff8_0000_0000_0002)),
            SanitizedValue::Drop
        );
    }

    #[test]
    fn test_row_value_writes_a_stale_marker_as_a_null_cell() {
        assert_eq!(SanitizedValue::Value(1.5).row_value(), Some(Some(1.5)));
        assert_eq!(SanitizedValue::Stale.row_value(), Some(None));
        assert_eq!(SanitizedValue::Drop.row_value(), None);
    }

    #[test]
    fn test_row_value_drops_a_stale_marker_with_markers_off() {
        assert_eq!(SanitizedValue::Stale.row_value_with(false), None);
        assert_eq!(
            SanitizedValue::Value(1.5).row_value_with(false),
            Some(Some(1.5))
        );
    }

    #[test]
    fn test_metric_value_drops_nan() {
        assert!(metric_value(f64::NAN).is_none());
        assert!(metric_value(f64::from_bits(config::meta::promql::STALE_NAN_BITS)).is_none());
    }

    #[test]
    fn test_metric_value_clamps_infinities() {
        assert_eq!(
            metric_value(f64::INFINITY).unwrap().as_f64().unwrap(),
            f64::MAX
        );
        assert_eq!(
            metric_value(f64::NEG_INFINITY).unwrap().as_f64().unwrap(),
            f64::MIN
        );
    }

    #[test]
    fn test_metric_value_passes_finite_values_through() {
        assert_eq!(metric_value(0.0).unwrap(), json::json!(0.0));
        assert_eq!(metric_value(-1.5).unwrap(), json::json!(-1.5));
        assert_eq!(metric_value(f64::MAX).unwrap().as_f64().unwrap(), f64::MAX);
    }

    fn schema_with_metadata(blob: &str) -> Schema {
        Schema::empty().with_metadata([(METADATA_LABEL.to_string(), blob.to_string())])
    }

    /// The historical shape: the OTLP writer built the family name with `Value::to_string()`,
    /// so 2,694 of 3,349 streams on a real cluster carry it JSON-quoted. The stored bytes are
    /// left alone; the read path declines to serve the quotes.
    #[test]
    fn test_get_prom_metadata_from_schema_unquotes_stored_family_name() {
        let schema = schema_with_metadata(
            r#"{"metric_type":"Histogram","metric_family_name":"\"foo\"","help":"h","unit":"s"}"#,
        );
        let metadata = get_prom_metadata_from_schema(&schema).unwrap();

        assert_eq!(metadata.metric_family_name, "foo");
        assert_eq!(metadata.help, "h");
    }

    #[test]
    fn test_get_prom_metadata_from_schema_leaves_clean_family_name_alone() {
        let schema = schema_with_metadata(
            r#"{"metric_type":"Histogram","metric_family_name":"foo","help":"h","unit":"s"}"#,
        );

        assert_eq!(
            get_prom_metadata_from_schema(&schema)
                .unwrap()
                .metric_family_name,
            "foo"
        );
    }

    #[test]
    fn test_get_prom_metadata_from_schema_malformed_blob_is_none_not_panic() {
        assert!(get_prom_metadata_from_schema(&schema_with_metadata("not json")).is_none());
    }

    #[test]
    fn test_get_prom_metadata_from_schema_absent_metadata_is_none() {
        assert!(get_prom_metadata_from_schema(&Schema::empty()).is_none());
    }
    fn labelled_row(label: &str) -> json::Map<String, json::Value> {
        let mut row = json::Map::new();
        row.insert("label".to_string(), json::Value::String(label.to_string()));
        row
    }

    #[test]
    fn merge_trigger_rows_creates_a_slot_on_first_match() {
        let mut triggers: TriggerAlertData = Vec::new();
        let mut slots = HashMap::new();
        merge_trigger_rows(
            &mut triggers,
            &mut slots,
            "k",
            1,
            &std::sync::Arc::new(alert::Alert::default()),
            vec![labelled_row("east")],
        );
        assert_eq!(triggers.len(), 1);
        assert_eq!(triggers[0].1.len(), 1);
        assert_eq!(slots["k"].idx, 0);
    }

    #[test]
    fn merge_trigger_rows_adds_a_row_per_distinct_label_set() {
        // Every label set is its own series, and the reported bug loses all but the first.
        let mut triggers: TriggerAlertData = Vec::new();
        let mut slots = HashMap::new();
        let alert = std::sync::Arc::new(alert::Alert::default());
        for (labels, name) in [(1u64, "east"), (2, "west"), (3, "north")] {
            merge_trigger_rows(
                &mut triggers,
                &mut slots,
                "k",
                labels,
                &alert,
                vec![labelled_row(name)],
            );
        }
        assert_eq!(triggers.len(), 1, "still one notification per alert");
        let seen: Vec<_> = triggers[0]
            .1
            .iter()
            .map(|r| r["label"].as_str().unwrap())
            .collect();
        assert_eq!(seen, ["east", "west", "north"]);
    }

    #[test]
    fn merge_trigger_rows_ignores_a_repeated_label_set() {
        // One series repeats its labels per sample, which must not add a row each time.
        let mut triggers: TriggerAlertData = Vec::new();
        let mut slots = HashMap::new();
        let alert = std::sync::Arc::new(alert::Alert::default());
        for value in ["t1", "t2", "t3"] {
            merge_trigger_rows(
                &mut triggers,
                &mut slots,
                "k",
                7,
                &alert,
                vec![labelled_row(value)],
            );
        }
        assert_eq!(triggers[0].1.len(), 1);
        assert_eq!(triggers[0].1[0]["label"].as_str().unwrap(), "t1");
    }

    #[test]
    fn merge_trigger_rows_keeps_separate_alerts_apart() {
        let mut triggers: TriggerAlertData = Vec::new();
        let mut slots = HashMap::new();
        merge_trigger_rows(
            &mut triggers,
            &mut slots,
            "a",
            1,
            &std::sync::Arc::new(alert::Alert::default()),
            vec![labelled_row("x")],
        );
        merge_trigger_rows(
            &mut triggers,
            &mut slots,
            "b",
            1,
            &std::sync::Arc::new(alert::Alert::default()),
            vec![labelled_row("y")],
        );
        assert_eq!(triggers.len(), 2);
        assert_eq!(triggers[0].1.len(), 1);
        assert_eq!(triggers[1].1.len(), 1);
    }

    #[test]
    fn merge_trigger_rows_stops_at_the_label_limit() {
        let mut triggers: TriggerAlertData = Vec::new();
        let mut slots = HashMap::new();
        let alert = std::sync::Arc::new(alert::Alert::default());
        for i in 0..(TRIGGER_LABEL_LIMIT + 25) {
            merge_trigger_rows(
                &mut triggers,
                &mut slots,
                "k",
                i as u64,
                &alert,
                vec![labelled_row(&i.to_string())],
            );
        }
        assert_eq!(triggers[0].1.len(), TRIGGER_LABEL_LIMIT);
    }

    #[test]
    fn trigger_wants_labels_gates_on_seen_and_capacity() {
        let mut triggers: TriggerAlertData = Vec::new();
        let mut slots = HashMap::new();
        let alert = std::sync::Arc::new(alert::Alert::default());
        assert!(
            trigger_wants_labels(&slots, "k", 1),
            "an alert with nothing yet takes any label set"
        );
        merge_trigger_rows(
            &mut triggers,
            &mut slots,
            "k",
            1,
            &alert,
            vec![labelled_row("east")],
        );
        assert!(
            !trigger_wants_labels(&slots, "k", 1),
            "a label set already represented adds nothing"
        );
        assert!(trigger_wants_labels(&slots, "k", 2), "a new one still does");
        for i in 2..=(TRIGGER_LABEL_LIMIT as u64) {
            merge_trigger_rows(
                &mut triggers,
                &mut slots,
                "k",
                i,
                &alert,
                vec![labelled_row("x")],
            );
        }
        assert!(
            !trigger_wants_labels(&slots, "k", 9_999),
            "a full notification takes nothing new"
        );
    }
    fn labels(pairs: &[(&str, json::Value)]) -> json::Map<String, json::Value> {
        let mut m = json::Map::new();
        for (k, v) in pairs {
            m.insert((*k).to_string(), v.clone());
        }
        m
    }

    #[test]
    fn series_signature_separates_numeric_labels() {
        // `signature_without_labels` renders every non-string as "", so these two collide there.
        let a = labels(&[("code", json::json!(200))]);
        let b = labels(&[("code", json::json!(500))]);
        assert_ne!(series_signature(&a), series_signature(&b));
        assert_eq!(
            signature_without_labels(&a, &[]),
            signature_without_labels(&b, &[])
        );
    }

    #[test]
    fn series_signature_separates_boolean_labels() {
        let a = labels(&[("ok", json::json!(true))]);
        let b = labels(&[("ok", json::json!(false))]);
        assert_ne!(series_signature(&a), series_signature(&b));
    }

    #[test]
    fn series_signature_ignores_per_sample_columns() {
        let base = [("host", json::json!("a"))];
        let one = labels(&[
            base[0].clone(),
            (TIMESTAMP_COL_NAME, json::json!(1_000_i64)),
            ("start_time", json::json!("111")),
            (HASH_LABEL, json::json!(7_u64)),
            (VALUE_LABEL, json::json!(1.5)),
        ]);
        let two = labels(&[
            base[0].clone(),
            (TIMESTAMP_COL_NAME, json::json!(2_000_i64)),
            ("start_time", json::json!("222")),
            (HASH_LABEL, json::json!(9_u64)),
            (VALUE_LABEL, json::json!(9.9)),
        ]);
        assert_eq!(series_signature(&one), series_signature(&two));
    }

    #[test]
    fn series_signature_separates_distinct_series() {
        let a = labels(&[("host", json::json!("a")), ("region", json::json!("eu"))]);
        let b = labels(&[("host", json::json!("b")), ("region", json::json!("eu"))]);
        assert_ne!(series_signature(&a), series_signature(&b));
    }

    #[test]
    fn series_signature_is_stable_over_a_hashed_record() {
        let mut record = json::Map::new();
        record.insert("__name__".to_string(), json::json!("http_requests"));
        record.insert("region".to_string(), json::json!("us-east-1"));
        record.insert(VALUE_LABEL.to_string(), json::json!(1.0));
        let first = signature_without_labels(&record, METRICS_HASH_EXCLUDED_LABELS);
        record.insert(HASH_LABEL.to_string(), json::json!(first));
        assert_eq!(
            first,
            signature_without_labels(&record, METRICS_HASH_EXCLUDED_LABELS)
        );
    }

    #[test]
    fn a_dropped_label_gives_a_record_the_hash_of_the_series_it_became() {
        // A pipeline that drops a label makes these one series; a stale hash would split them.
        let mut rewritten = json::Map::new();
        rewritten.insert("__name__".to_string(), json::json!("http_requests"));
        rewritten.insert("env".to_string(), json::json!("prod"));
        rewritten.insert(HASH_LABEL.to_string(), json::json!(12345_u64));

        let mut never_had_the_label = json::Map::new();
        never_had_the_label.insert("__name__".to_string(), json::json!("http_requests"));
        never_had_the_label.insert("env".to_string(), json::json!("prod"));

        assert_eq!(
            signature_without_labels(&rewritten, METRICS_HASH_EXCLUDED_LABELS),
            signature_without_labels(&never_had_the_label, METRICS_HASH_EXCLUDED_LABELS),
            "the stale hash must not contribute to the recomputed signature"
        );
    }

    /// One ingest of a new metric over `path`, the way its HTTP handler calls the service.
    #[cfg(all(feature = "enterprise", not(feature = "cloud")))]
    async fn ingest_metric(path: &str, org_id: &str, name: &str) {
        use prost::Message;
        use proto::prometheus_rpc;

        let user = ingestion_common::IngestUser::from_user_email("a@a.com");
        match path {
            "json" => {
                let body = json::json!([{"__name__": name, "__type__": "gauge", "value": 1}]);
                let resp = super::json::ingest(org_id, None, body.to_string().into(), user).await;
                assert_eq!(resp.unwrap().code, 200, "{path}");
            }
            "otlp" => {
                let now = config::utils::time::now_micros() * 1000;
                let point = json::json!({"timeUnixNano": now.to_string(), "asDouble": 1.0});
                let metric = json::json!({"name": name, "gauge": {"dataPoints": [point]}});
                let body =
                    json::json!({"resourceMetrics": [{"scopeMetrics": [{"metrics": [metric]}]}]});
                let resp = super::otlp::otlp_json(org_id, body.to_string().into(), user).await;
                assert!(resp.status().is_success(), "{path}: {}", resp.status());
            }
            _ => {
                let request = prometheus_rpc::WriteRequest {
                    timeseries: vec![],
                    metadata: vec![prometheus_rpc::MetricMetadata {
                        r#type: prometheus_rpc::metric_metadata::MetricType::Gauge as i32,
                        metric_family_name: name.to_string(),
                        ..Default::default()
                    }],
                };
                let body = snap::raw::Encoder::new()
                    .compress_vec(&request.encode_to_vec())
                    .unwrap();
                let written = super::prom::remote_write(org_id, body.into(), user).await;
                assert!(written.is_ok(), "{path}: {:?}", written.err());
            }
        }
    }

    // cloud builds reject the unknown test org at the trial check
    #[cfg(all(feature = "enterprise", not(feature = "cloud")))]
    #[tokio::test]
    async fn a_metrics_stream_created_by_ingestion_is_recorded_once() {
        infra::db::create_table().await.unwrap();
        let org_id = "test_org_id";
        let run = config::utils::time::now_micros();
        let capture = audit::capture_changes();
        for path in ["json", "otlp", "prom_metadata_first"] {
            let name = format!("created_once_{path}_{run}");
            let created = (
                "job:ingestion".to_string(),
                Some(config::meta::audit::ChangeAction::Create),
                Some(format!("metrics/{name}")),
            );
            for want in [vec![created], vec![]] {
                ingest_metric(path, org_id, &name).await;
                let got: Vec<_> = capture
                    .take()
                    .into_iter()
                    .map(|row| (row.user_email, row.v2.action, row.v2.object_id))
                    .filter(|(_, _, object)| object.as_deref() == Some(&format!("metrics/{name}")))
                    .collect();
                assert_eq!(got, want, "{path}");
            }
        }
    }

    /// Ingests one sample per `user` value over `path`, with a nested label only OTLP can carry.
    #[cfg(all(feature = "enterprise", not(feature = "cloud")))]
    async fn ingest_users(path: &str, org_id: &str, name: &str, users: &[&str]) {
        use prost::Message;
        use proto::prometheus_rpc;

        let user = ingestion_common::IngestUser::from_user_email("a@a.com");
        let now = config::utils::time::now_micros();
        match path {
            "json" => {
                let records: Vec<_> = users
                    .iter()
                    .map(|u| json::json!({"__name__": name, "user": u, "value": 1}))
                    .collect();
                let body = json::to_string(&records).unwrap();
                let resp = super::json::ingest(org_id, None, body.into(), user).await;
                assert_eq!(resp.unwrap().code, 200, "{path}");
            }
            "otlp" => {
                let points: Vec<_> = users
                    .iter()
                    .map(|u| {
                        let nested = json::json!({"kvlistValue": {"values": [
                            {"key": "id", "value": {"stringValue": u}},
                        ]}});
                        json::json!({
                            "timeUnixNano": (now * 1000).to_string(),
                            "asDouble": 1.0,
                            "attributes": [
                                {"key": "user", "value": {"stringValue": u}},
                                {"key": "nested", "value": nested},
                            ],
                        })
                    })
                    .collect();
                let metric = json::json!({"name": name, "gauge": {"dataPoints": points}});
                let body =
                    json::json!({"resourceMetrics": [{"scopeMetrics": [{"metrics": [metric]}]}]});
                let resp = super::otlp::otlp_json(org_id, body.to_string().into(), user).await;
                assert!(resp.status().is_success(), "{path}: {}", resp.status());
            }
            _ => {
                let label = |name: &str, value: &str| prometheus_rpc::Label {
                    name: name.to_string(),
                    value: value.to_string(),
                };
                let request = prometheus_rpc::WriteRequest {
                    timeseries: users
                        .iter()
                        .map(|u| prometheus_rpc::TimeSeries {
                            labels: vec![label("__name__", name), label("user", u)],
                            samples: vec![prometheus_rpc::Sample {
                                value: 1.0,
                                timestamp: now / 1000,
                            }],
                            ..Default::default()
                        })
                        .collect(),
                    metadata: vec![],
                };
                let body = snap::raw::Encoder::new()
                    .compress_vec(&request.encode_to_vec())
                    .unwrap();
                let written = super::prom::remote_write(org_id, body.into(), user).await;
                assert!(written.is_ok(), "{path}: {:?}", written.err());
            }
        }
    }

    /// The rows of a metrics stream still in the memtable.
    #[cfg(all(feature = "enterprise", not(feature = "cloud")))]
    async fn stored_rows(org_id: &str, name: &str) -> Vec<json::Map<String, json::Value>> {
        let (_, batches) = ingester::read_from_memtable(
            org_id,
            config::meta::stream::StreamType::Metrics.as_str(),
            name,
            None,
            &[],
        )
        .await
        .unwrap();
        batches
            .into_iter()
            .flat_map(|(_, entries)| entries)
            .flat_map(|entry| {
                config::utils::arrow::record_batches_to_json_rows(&[&entry.data]).unwrap()
            })
            .collect()
    }

    #[cfg(all(feature = "enterprise", not(feature = "cloud")))]
    #[tokio::test]
    async fn a_pattern_on_a_metrics_stream_never_changes_what_ingestion_stores() {
        use config::meta::stream::{PatternAssociation, StreamType};
        use o2_enterprise::enterprise::re_patterns::{PATTERN_MANAGER, PatternManager};

        infra::db::create_table().await.unwrap();
        let org_id = "test_org_id";
        let run = config::utils::time::now_micros();
        if PATTERN_MANAGER.get().is_none() {
            let _ = PATTERN_MANAGER.set(PatternManager::empty());
        }
        let manager = PATTERN_MANAGER.get().unwrap();
        manager.insert_pattern(infra::table::re_pattern::PatternEntry {
            id: "metrics_secret".to_string(),
            org: org_id.to_string(),
            name: "metrics_secret".to_string(),
            description: String::new(),
            created_by: String::new(),
            created_at: 0,
            updated_at: 0,
            pattern: r"SECRETVAL\d+".to_string(),
        });
        for path in ["json", "otlp", "prom"] {
            let name = format!("raw_labels_{path}_{run}");
            let association = PatternAssociation {
                field: "user".to_string(),
                pattern_id: "metrics_secret".to_string(),
                policy: "Redact".to_string(),
                apply_at: "Both".to_string(),
                ..Default::default()
            };
            manager
                .update_associations(
                    org_id,
                    StreamType::Metrics,
                    &name,
                    vec![],
                    vec![association],
                )
                .unwrap();

            // the second write finds the schema in place, which is when a stream goes columnar
            for _ in 0..2 {
                ingest_users(path, org_id, &name, &["SECRETVAL1", "SECRETVAL2"]).await;
            }

            let mut users: Vec<_> = stored_rows(org_id, &name)
                .await
                .iter()
                .map(|row| row["user"].as_str().unwrap().to_string())
                .collect();
            users.sort();
            assert_eq!(
                users,
                ["SECRETVAL1", "SECRETVAL1", "SECRETVAL2", "SECRETVAL2"],
                "{path}"
            );
        }
    }

    #[cfg(all(feature = "enterprise", not(feature = "cloud")))]
    #[tokio::test]
    async fn an_otlp_series_hash_covers_the_labels_as_stored() {
        infra::db::create_table().await.unwrap();
        let org_id = "test_org_id";
        let name = format!("stored_hash_{}", config::utils::time::now_micros());
        ingest_users("otlp", org_id, &name, &["a", "b"]).await;

        let rows = stored_rows(org_id, &name).await;
        assert_eq!(rows.len(), 2);
        for row in rows {
            assert!(row.contains_key("nested_id"), "{row:?}");
            assert_eq!(
                row[HASH_LABEL],
                json::json!(signature_without_labels(&row, METRICS_HASH_EXCLUDED_LABELS))
            );
        }
    }
}
