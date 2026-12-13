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

//! Realtime alerts and realtime pipelines read a stream as a redacted search returns it.

#[cfg(feature = "enterprise")]
use std::{collections::HashSet, sync::Arc};

#[cfg(feature = "enterprise")]
use arrow::array::{Array, ArrayRef, AsArray, StringArray};
#[cfg(feature = "enterprise")]
use config::utils::flatten::{format_label_name_cow, visit_flat_keys_mut};
use config::{
    meta::stream::StreamType,
    utils::json::{Map, Value},
};
#[cfg(feature = "enterprise")]
use o2_enterprise::enterprise::re_patterns::{PATTERN_MANAGER, PatternManager};

use crate::pipeline::batch_execution::ExecutablePipeline;

/// What replaces a protected value no pattern of its own field can be trusted to cover.
#[cfg(feature = "enterprise")]
const WHOLE_VALUE_MARKER: &str = "[REDACTED]";

/// How records of one stream must be rewritten before they leave ingestion for anything else.
#[derive(Clone, Debug, PartialEq)]
pub enum OutputRedaction {
    Unprotected,
    /// The fields search-time patterns rewrite.
    Protected(Vec<String>),
    /// Protection cannot be determined or applied; the reason names the stream and field only.
    Unavailable(String),
}

impl OutputRedaction {
    /// Whether a raw value of `field` may not leave ingestion; unknown protection protects all.
    pub fn protects(&self, field: &str) -> bool {
        match self {
            Self::Unprotected => false,
            Self::Protected(fields) => fields.iter().any(|protected| protected == field),
            Self::Unavailable(_) => true,
        }
    }

    /// The receiver's event name read from a pipeline's raw input, unless this protects it.
    pub fn restored_event_name(&self, raw: Option<Value>) -> Option<Value> {
        raw.filter(|_| !self.protects(crate::db_monitoring::server_vantage::O2_EVENT_NAME))
    }
}

/// A realtime pipeline batch refused because its source's search-time redaction failed; a retry
/// may succeed, unlike a batch the pipeline itself rejected.
#[derive(Debug)]
pub struct RedactionUnavailable(pub String);

impl std::fmt::Display for RedactionUnavailable {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for RedactionUnavailable {}

/// The search-time protection of a stream; fails closed while the pattern manager is down.
#[cfg(feature = "enterprise")]
pub async fn output_redaction(org: &str, stype: StreamType, stream: &str) -> OutputRedaction {
    let manager = match o2_enterprise::enterprise::re_patterns::get_pattern_manager().await {
        Ok(manager) => manager,
        Err(e) => {
            return OutputRedaction::Unavailable(format!(
                "search-time redaction of stream {org}/{stype}/{stream} is unavailable: {e}"
            ));
        }
    };
    match manager.search_protection(org, stype, stream) {
        Ok(None) => OutputRedaction::Unprotected,
        Ok(Some(protection)) => OutputRedaction::Protected(protection.fields),
        Err(e) => OutputRedaction::Unavailable(e.to_string()),
    }
}

#[cfg(not(feature = "enterprise"))]
pub async fn output_redaction(_org: &str, _stype: StreamType, _stream: &str) -> OutputRedaction {
    OutputRedaction::Unprotected
}

/// The source's redaction for its realtime pipelines, read once per batch: the same snapshot
/// redacts the pipeline input and decides whether outputs may carry the raw `_original`.
pub async fn pipeline_source_redaction(
    org: &str,
    stype: StreamType,
    stream: &str,
    pipelines: &[ExecutablePipeline],
) -> OutputRedaction {
    if pipelines.is_empty() {
        return OutputRedaction::Unprotected;
    }
    output_redaction(org, stype, stream).await
}

/// The rows a realtime alert may evaluate; `Err` says why none of the stream's alerts may.
pub fn alert_rows(
    redaction: &OutputRedaction,
    org: &str,
    stype: StreamType,
    stream: &str,
    mut rows: Vec<Map<String, Value>>,
) -> Result<Vec<Map<String, Value>>, String> {
    match redaction {
        OutputRedaction::Unprotected => Ok(rows),
        OutputRedaction::Protected(fields) => {
            redact_flat_records(org, stype, stream, fields, rows.iter_mut())
                .map_err(|e| e.to_string())?;
            Ok(rows)
        }
        OutputRedaction::Unavailable(reason) => Err(reason.clone()),
    }
}

/// Rewrites a realtime pipeline's input of a protected stream; `flat` for already flat records.
#[cfg(feature = "enterprise")]
pub async fn redact_pipeline_input(
    org: &str,
    stype: StreamType,
    stream: &str,
    fields: &[String],
    records: &mut [Value],
    flat: bool,
) -> anyhow::Result<()> {
    // A non-object is never stored in the source; null is how a pipeline drops a record in place.
    for record in records.iter_mut().filter(|record| !record.is_object()) {
        *record = Value::Null;
    }
    if let Some(keep) = packed_all_columns(org, stype, stream, fields).await {
        mask_packed_values(records.iter_mut().filter_map(Value::as_object_mut), &keep);
    }
    if flat {
        let maps = records.iter_mut().filter_map(Value::as_object_mut);
        redact_flat_records(org, stype, stream, fields, maps)
    } else {
        redact_nested_records(org, stype, stream, fields, records)
    }
}

#[cfg(not(feature = "enterprise"))]
pub async fn redact_pipeline_input(
    _org: &str,
    _stype: StreamType,
    _stream: &str,
    _fields: &[String],
    _records: &mut [Value],
    _flat: bool,
) -> anyhow::Result<()> {
    Ok(())
}

/// Rewrites flattened records as the scan does; a value the scan makes NULL loses its key.
#[cfg(feature = "enterprise")]
pub fn redact_flat_records<'a>(
    org: &str,
    stype: StreamType,
    stream: &str,
    fields: &[String],
    records: impl IntoIterator<Item = &'a mut Map<String, Value>>,
) -> anyhow::Result<()> {
    let manager = pattern_manager()?;
    let mut records: Vec<&mut Map<String, Value>> = records.into_iter().collect();
    for record in records.iter_mut() {
        record.retain(|key, _| !is_reserved_column(&format_label_name_cow(key)));
    }
    for field in fields {
        let rows: Vec<usize> = (0..records.len())
            .filter(|&i| records[i].get(field).is_some_and(|value| !value.is_null()))
            .collect();
        let raw = rows
            .iter()
            .filter_map(|&i| records[i].get_mut(field).map(std::mem::take))
            .collect();
        let redacted = redact_protected_values(manager, org, stype, stream, field, raw)?;
        for (&i, value) in rows.iter().zip(redacted) {
            match value {
                Value::Null => records[i].remove(field),
                value => records[i].insert(field.clone(), value),
            };
        }
    }
    Ok(())
}

#[cfg(not(feature = "enterprise"))]
pub fn redact_flat_records<'a>(
    _org: &str,
    _stype: StreamType,
    _stream: &str,
    _fields: &[String],
    _records: impl IntoIterator<Item = &'a mut Map<String, Value>>,
) -> anyhow::Result<()> {
    Ok(())
}

/// Rewrites records not yet flattened, matching each value under the key `flatten` gives it.
#[cfg(feature = "enterprise")]
pub fn redact_nested_records(
    org: &str,
    stype: StreamType,
    stream: &str,
    fields: &[String],
    records: &mut [Value],
) -> anyhow::Result<()> {
    let manager = pattern_manager()?;
    let mut raw: Vec<Vec<Value>> = vec![Vec::new(); fields.len()];
    for record in records.iter_mut().filter_map(Value::as_object_mut) {
        visit_flat_keys_mut(record, &mut |key: &str, value: &mut Value| {
            if is_reserved_column(key) {
                *value = Value::Null;
                return false;
            }
            let Some(idx) = fields.iter().position(|field| field == key) else {
                return true;
            };
            // A non-null placeholder keeps the key, so the second walk meets it again.
            raw[idx].push(std::mem::replace(value, Value::Bool(false)));
            false
        });
    }
    let mut redacted = Vec::with_capacity(fields.len());
    for (field, values) in fields.iter().zip(raw) {
        let values = redact_protected_values(manager, org, stype, stream, field, values)?;
        redacted.push(values.into_iter());
    }
    for record in records.iter_mut().filter_map(Value::as_object_mut) {
        visit_flat_keys_mut(record, &mut |key: &str, value: &mut Value| {
            let Some(idx) = fields.iter().position(|field| field == key) else {
                return true;
            };
            *value = redacted[idx].next().unwrap_or(Value::Null);
            false
        });
    }
    Ok(())
}

#[cfg(not(feature = "enterprise"))]
pub fn redact_nested_records(
    _org: &str,
    _stype: StreamType,
    _stream: &str,
    _fields: &[String],
    _records: &mut [Value],
) -> anyhow::Result<()> {
    Ok(())
}

/// Masks every value a search would read inside `_all`; only a top-level non-object value under
/// a kept column is certain to be stored outside it.
#[cfg(feature = "enterprise")]
pub fn mask_packed_values<'a>(
    records: impl IntoIterator<Item = &'a mut Map<String, Value>>,
    keep: &HashSet<String>,
) {
    for record in records {
        for (key, value) in record.iter_mut() {
            if value.is_object() || !keep.contains(&*format_label_name_cow(key)) {
                *value = Value::String(WHOLE_VALUE_MARKER.to_string());
            }
        }
    }
}

/// The columns a user-defined schema keeps out of `_all`, when a search-time rule protects `_all`.
#[cfg(feature = "enterprise")]
async fn packed_all_columns(
    org: &str,
    stype: StreamType,
    stream: &str,
    fields: &[String],
) -> Option<HashSet<String>> {
    let cfg = config::get_config();
    if !fields.iter().any(|field| *field == cfg.common.column_all) {
        return None;
    }
    let settings = infra::schema::get_settings(org, stream, stype).await?;
    (!settings.defined_schema_fields.is_empty())
        .then(|| super::uds_pack_fields(stype, &settings.defined_schema_fields))
}

#[cfg(feature = "enterprise")]
fn is_reserved_column(key: &str) -> bool {
    key == config::ORIGINAL_DATA_COL_NAME || key == config::ALL_VALUES_COL_NAME
}

#[cfg(feature = "enterprise")]
fn pattern_manager() -> anyhow::Result<&'static PatternManager> {
    PATTERN_MANAGER
        .get()
        .ok_or_else(|| anyhow::anyhow!("search-time redaction is unavailable"))
}

/// One field's protected values, redacted as text: a scalar keeps its type when nothing matched.
/// An object becomes the marker whole, since rules on its nested keys never see its text.
#[cfg(feature = "enterprise")]
fn redact_protected_values(
    manager: &PatternManager,
    org: &str,
    stype: StreamType,
    stream: &str,
    field: &str,
    raw: Vec<Value>,
) -> anyhow::Result<Vec<Value>> {
    let texts: Vec<Option<String>> = raw.iter().map(scan_text).collect();
    let scanned = texts.iter().flatten().cloned().collect();
    let mut redacted = redact_values(manager, org, stype, stream, field, scanned)?.into_iter();
    Ok(raw
        .into_iter()
        .zip(texts)
        .map(|(value, text)| {
            let Some(text) = text else {
                return Value::String(WHOLE_VALUE_MARKER.to_string());
            };
            match redacted.next().flatten() {
                None => Value::Null,
                Some(out) if out == text && !value.is_string() => value,
                Some(out) => Value::String(out),
            }
        })
        .collect())
}

/// The text a protected value is scanned as; `None` for an object.
#[cfg(feature = "enterprise")]
fn scan_text(value: &Value) -> Option<String> {
    match value {
        Value::String(text) => Some(text.clone()),
        Value::Object(_) => None,
        other => Some(other.to_string()),
    }
}

/// One scanner per field and batch, through the function the scan itself uses.
#[cfg(feature = "enterprise")]
fn redact_values(
    manager: &PatternManager,
    org: &str,
    stype: StreamType,
    stream: &str,
    field: &str,
    values: Vec<String>,
) -> anyhow::Result<Vec<Option<String>>> {
    if values.is_empty() {
        return Ok(Vec::new());
    }
    let array: ArrayRef = Arc::new(StringArray::from(values));
    let out = manager.redact_search_values(org, stype, stream, field, &array)?;
    let out = out
        .as_string_opt::<i32>()
        .ok_or_else(|| anyhow::anyhow!("redaction of field {field} returned no strings"))?;
    Ok((0..out.len())
        .map(|i| (!out.is_null(i)).then(|| out.value(i).to_string()))
        .collect())
}

/// Lets tests run realtime pipelines with no meta store behind the pattern manager.
#[cfg(test)]
pub(crate) async fn init_test_pattern_manager() {
    #[cfg(feature = "enterprise")]
    test_pattern_manager().await;
}

/// Protects `stream` with the fixture associations the redaction tests share.
#[cfg(all(test, feature = "enterprise"))]
pub(crate) async fn protect_test_stream(org: &str, stype: StreamType, stream: &str) {
    use config::meta::stream::PatternAssociation;

    let manager = test_pattern_manager().await;
    let assoc = |field: &str, id: &str, policy: &str, apply_at: &str| PatternAssociation {
        field: field.to_string(),
        pattern_id: id.to_string(),
        policy: policy.to_string(),
        apply_at: apply_at.to_string(),
        ..Default::default()
    };
    manager
        .update_associations(
            org,
            stype,
            stream,
            vec![],
            vec![
                assoc("email", "sdr_out_email", "Redact", "AtSearch"),
                assoc("card", "sdr_out_card", "Hash", "Both"),
                assoc("ip", "sdr_out_ip", "Redact", "AtIngestion"),
                assoc("note", "sdr_out_email", "Detect", "AtSearch"),
                assoc("pin", "sdr_out_pin", "Redact", "AtSearch"),
                assoc("secret", "sdr_out_secret", "DropField", "AtSearch"),
            ],
        )
        .unwrap();
}

/// A live realtime alert on `stream` that fires when `column <operator> value`.
#[cfg(all(test, feature = "enterprise"))]
pub(crate) fn test_realtime_alert(
    stype: StreamType,
    stream: &str,
    column: &str,
    operator: config::meta::alerts::Operator,
    value: &str,
) -> std::sync::Arc<config::meta::alerts::alert::Alert> {
    use config::meta::alerts::{
        AlertConditionParams, Condition, ConditionList, QueryCondition, alert::Alert,
    };

    let condition = Condition {
        column: column.to_string(),
        operator,
        value: Value::String(value.to_string()),
        ignore_case: false,
        case_insensitive: None,
    };
    let mut alert = Alert::default();
    alert.name = format!("{stream}_{column}_{value}");
    alert.stream_type = stype;
    alert.stream_name = stream.to_string();
    alert.is_real_time = true;
    alert.enabled = true;
    alert.query_condition = QueryCondition {
        conditions: Some(AlertConditionParams::V1(ConditionList::EndCondition(
            condition,
        ))),
        ..Default::default()
    };
    std::sync::Arc::new(alert)
}

/// Gives `stream` a search-time association whose pattern never compiled.
#[cfg(all(test, feature = "enterprise"))]
pub(crate) async fn break_test_stream(org: &str, stype: StreamType, stream: &str) {
    let manager = test_pattern_manager().await;
    let _ = manager.update_associations(
        org,
        stype,
        stream,
        vec![],
        vec![config::meta::stream::PatternAssociation {
            field: "email".to_string(),
            pattern_id: "sdr_out_broken".to_string(),
            policy: "Redact".to_string(),
            apply_at: "AtSearch".to_string(),
            ..Default::default()
        }],
    );
}

#[cfg(all(test, feature = "enterprise"))]
async fn test_pattern_manager() -> &'static PatternManager {
    use infra::table::re_pattern::PatternEntry;

    let manager = PATTERN_MANAGER
        .get_or_init(|| async { PatternManager::empty() })
        .await;
    for (id, pattern) in [
        ("sdr_out_email", r"[a-z]+@corp\.com"),
        ("sdr_out_card", r"\d{4}-\d{4}"),
        ("sdr_out_ip", r"\d+\.\d+\.\d+\.\d+"),
        ("sdr_out_secret", r"SECRET\d+"),
        ("sdr_out_pin", r"\d{4}"),
        ("sdr_out_broken", r"(unclosed"),
    ] {
        manager.insert_pattern(PatternEntry {
            id: id.to_string(),
            org: String::new(),
            name: id.to_string(),
            description: String::new(),
            created_by: String::new(),
            created_at: 0,
            updated_at: 0,
            pattern: pattern.to_string(),
        });
    }
    manager
}

#[cfg(all(test, feature = "enterprise"))]
mod tests {
    use config::utils::{flatten::flatten_with_level, json::json};

    use super::*;

    const ORG: &str = "sdr_outputs";

    fn scan(stream: &str, field: &str, values: &[&str]) -> Vec<Option<String>> {
        let array: ArrayRef = Arc::new(StringArray::from(values.to_vec()));
        let out = pattern_manager()
            .unwrap()
            .redact_search_values(ORG, StreamType::Logs, stream, field, &array)
            .unwrap();
        let out = out.as_string::<i32>();
        (0..out.len())
            .map(|i| (!out.is_null(i)).then(|| out.value(i).to_string()))
            .collect()
    }

    async fn fields(stream: &str) -> Vec<String> {
        match output_redaction(ORG, StreamType::Logs, stream).await {
            OutputRedaction::Protected(fields) => fields,
            other => panic!("{stream} is {other:?}"),
        }
    }

    fn flat(value: Value, level: u32) -> Map<String, Value> {
        match flatten_with_level(value, level).unwrap() {
            Value::Object(map) => map,
            other => panic!("{other}"),
        }
    }

    #[tokio::test]
    async fn flat_records_match_what_the_scan_returns() {
        protect_test_stream(ORG, StreamType::Logs, "flat").await;
        let fields = fields("flat").await;
        assert_eq!(fields, ["card", "email", "pin", "secret"]);
        let raw = json!({
            "email": "login alice@corp.com",
            "card": "paid 4111-2222",
            "ip": "10.0.0.1",
            "note": "bob@corp.com",
            "secret": "SECRET42",
            "_original": "{\"email\":\"alice@corp.com\"}",
            "_all_values": "alice@corp.com",
        });
        let mut records = vec![flat(raw, 0)];
        redact_flat_records(ORG, StreamType::Logs, "flat", &fields, records.iter_mut()).unwrap();
        let record = &records[0];

        for (field, value) in [
            ("email", "login alice@corp.com"),
            ("card", "paid 4111-2222"),
        ] {
            let expected = scan("flat", field, &[value]).remove(0);
            assert_eq!(
                record.get(field).and_then(Value::as_str),
                expected.as_deref()
            );
        }
        assert_eq!(record["email"], "login [REDACTED]");
        assert_eq!(record["ip"], "10.0.0.1");
        assert_eq!(record["note"], "bob@corp.com");
        assert!(!record.contains_key("secret"));
        assert!(!record.contains_key("_original"));
        assert!(!record.contains_key("_all_values"));
    }

    #[tokio::test]
    async fn nested_walk_equals_flatten_then_redact() {
        protect_test_stream(ORG, StreamType::Logs, "nested").await;
        let fields = fields("nested").await;
        let shapes = [
            json!({"email": "a@corp.com", "msg": "hi"}),
            json!({"user": {"email": "a@corp.com"}, "email": "x b@corp.com"}),
            json!({"a.b": "c@corp.com", "email": "d@corp.com"}),
            json!({"email": ["a@corp.com", "b@corp.com"], "level": "error"}),
            json!({"User-Email": "e@corp.com", "Email": "f@corp.com"}),
            json!({"ünïcode": "g@corp.com", "Card": "1234-5678"}),
            json!({"email": 42, "card": true}),
            json!({"msg": "h@corp.com", "level": "info"}),
            json!({"secret": "SECRET1", "email": "nothing to hide"}),
        ];
        for shape in shapes {
            for level in [0, 1, 3] {
                let mut nested = vec![shape.clone()];
                redact_nested_records(ORG, StreamType::Logs, "nested", &fields, &mut nested)
                    .unwrap();
                let mut expected = vec![flat(shape.clone(), level)];
                redact_flat_records(
                    ORG,
                    StreamType::Logs,
                    "nested",
                    &fields,
                    expected.iter_mut(),
                )
                .unwrap();
                let actual = flat(nested.remove(0), level);
                assert_eq!(actual, expected[0], "{shape} at level {level}");
            }
        }

        // Below the flatten level the value is stored inside its parent's text, which a search
        // of `user_email` never redacts, so the walk redacts more there and never less.
        test_pattern_manager()
            .await
            .update_associations(
                ORG,
                StreamType::Logs,
                "nested_deep",
                vec![],
                vec![config::meta::stream::PatternAssociation {
                    field: "user_email".to_string(),
                    pattern_id: "sdr_out_email".to_string(),
                    policy: "Redact".to_string(),
                    apply_at: "AtSearch".to_string(),
                    ..Default::default()
                }],
            )
            .unwrap();
        let deep_fields = self::fields("nested_deep").await;
        let shape = json!({"user": {"email": "a@corp.com", "name": "a"}, "msg": "hi"});
        for level in [0, 1, 3] {
            let mut nested = vec![shape.clone()];
            redact_nested_records(
                ORG,
                StreamType::Logs,
                "nested_deep",
                &deep_fields,
                &mut nested,
            )
            .unwrap();
            let actual = flat(nested.remove(0), level);
            let text = Value::Object(actual.clone()).to_string();
            assert!(!text.contains("a@corp.com"), "{text} at level {level}");
            assert!(text.contains("[REDACTED]"), "{text} at level {level}");
            assert_eq!(actual["msg"], "hi");
        }
    }

    #[tokio::test]
    async fn nested_walk_replaces_a_protected_object_whole() {
        protect_test_stream(ORG, StreamType::Logs, "object").await;
        let fields = fields("object").await;
        let raw = json!({"email": {"to": "a@corp.com", "cc": {"pin": 1234}}, "_original": "raw"});
        for level in [0, 1, 3] {
            let mut records = vec![raw.clone()];
            redact_nested_records(ORG, StreamType::Logs, "object", &fields, &mut records).unwrap();
            let record = flat(records.remove(0), level);
            assert_eq!(record.len(), 1, "{record:?} at level {level}");
            assert_eq!(record["email"], WHOLE_VALUE_MARKER);
        }
    }

    #[tokio::test]
    async fn protected_scalars_are_redacted_as_their_text() {
        protect_test_stream(ORG, StreamType::Logs, "scalars").await;
        let fields = fields("scalars").await;
        let mut rows = vec![
            flat(json!({"pin": 1234, "email": true, "level": 3}), 0),
            flat(json!({"pin": 12}), 0),
        ];
        redact_flat_records(ORG, StreamType::Logs, "scalars", &fields, rows.iter_mut()).unwrap();
        assert_eq!(rows[0]["pin"], "[REDACTED]");
        assert_eq!(rows[0]["email"], true);
        assert_eq!(rows[0]["level"], 3);
        assert_eq!(rows[1]["pin"], 12);

        let mut nested = vec![json!({"pin": 1234, "card": {"pin": 5678}})];
        redact_nested_records(ORG, StreamType::Logs, "scalars", &fields, &mut nested).unwrap();
        assert_eq!(nested[0]["pin"], "[REDACTED]");
        assert_eq!(nested[0]["card"], WHOLE_VALUE_MARKER);
    }

    #[tokio::test]
    async fn reserved_columns_are_removed_under_every_spelling() {
        protect_test_stream(ORG, StreamType::Logs, "reserved").await;
        let fields = fields("reserved").await;
        let expected = flat(json!({"level": "info"}), 0);

        let mut nested = vec![json!({
            "_Original": "raw",
            "_all.values": "a@corp.com",
            "_all": {"values": "b@corp.com"},
            "level": "info",
        })];
        redact_nested_records(ORG, StreamType::Logs, "reserved", &fields, &mut nested).unwrap();
        assert_eq!(flat(nested.remove(0), 0), expected);

        let mut rows = vec![
            json!({"_ORIGINAL": "raw", "_All-Values": "a@corp.com", "level": "info"})
                .as_object()
                .unwrap()
                .clone(),
        ];
        redact_flat_records(ORG, StreamType::Logs, "reserved", &fields, rows.iter_mut()).unwrap();
        assert_eq!(rows[0], expected);
    }

    #[tokio::test]
    async fn non_object_pipeline_input_is_dropped_alone() {
        protect_test_stream(ORG, StreamType::Logs, "arrays").await;
        let fields = fields("arrays").await;
        let mut records = vec![
            json!({"email": "a@corp.com"}),
            json!(["b@corp.com"]),
            json!("c@corp.com"),
        ];
        redact_pipeline_input(
            ORG,
            StreamType::Logs,
            "arrays",
            &fields,
            &mut records,
            false,
        )
        .await
        .unwrap();
        assert_eq!(
            records,
            vec![json!({"email": "[REDACTED]"}), Value::Null, Value::Null]
        );
    }

    #[test]
    fn values_a_search_packs_into_all_are_masked() {
        let keep = HashSet::from(["level".to_string(), "user".to_string()]);
        let mut rows = vec![
            json!({"Level": "info", "msg": "a@corp.com", "user": {"email": "b@corp.com"}})
                .as_object()
                .unwrap()
                .clone(),
        ];
        mask_packed_values(rows.iter_mut(), &keep);
        assert_eq!(rows[0]["Level"], "info");
        assert_eq!(rows[0]["msg"], WHOLE_VALUE_MARKER);
        assert_eq!(rows[0]["user"], WHOLE_VALUE_MARKER);
    }

    #[tokio::test]
    async fn unprotected_stream_is_untouched() {
        protect_test_stream(ORG, StreamType::Logs, "protected_neighbour").await;
        let redaction = output_redaction(ORG, StreamType::Logs, "plain").await;
        assert_eq!(redaction, OutputRedaction::Unprotected);
        let rows = vec![flat(json!({"email": "a@corp.com", "_original": "raw"}), 0)];
        let out = alert_rows(&redaction, ORG, StreamType::Logs, "plain", rows.clone()).unwrap();
        assert_eq!(out, rows);
    }

    #[tokio::test]
    async fn uncompiled_search_pattern_is_unavailable() {
        break_test_stream(ORG, StreamType::Logs, "broken").await;
        let redaction = output_redaction(ORG, StreamType::Logs, "broken").await;
        let OutputRedaction::Unavailable(reason) = &redaction else {
            panic!("{redaction:?}");
        };
        assert!(
            reason.contains("broken") && reason.contains("email"),
            "{reason}"
        );
        let rows = vec![flat(json!({"email": "a@corp.com"}), 0)];
        assert!(alert_rows(&redaction, ORG, StreamType::Logs, "broken", rows).is_err());
    }

    #[test]
    fn protected_event_name_is_not_restored_from_the_raw_input() {
        use crate::db_monitoring::server_vantage::O2_EVENT_NAME;

        let raw = || Some(json!("db.server.query_sample"));
        let unprotected = OutputRedaction::Unprotected.restored_event_name(raw());
        assert_eq!(unprotected, raw());

        let other = OutputRedaction::Protected(vec!["email".to_string()]);
        assert_eq!(other.restored_event_name(raw()), raw());
        let protected = OutputRedaction::Protected(vec![O2_EVENT_NAME.to_string()]);
        assert_eq!(protected.restored_event_name(raw()), None);
        let unknown = OutputRedaction::Unavailable("down".to_string());
        assert_eq!(unknown.restored_event_name(raw()), None);
    }
}
