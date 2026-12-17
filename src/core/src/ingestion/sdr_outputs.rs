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

//! Realtime alerts read a stream as a redacted search returns it.

use std::borrow::Cow;
#[cfg(feature = "enterprise")]
use std::sync::Arc;

#[cfg(feature = "enterprise")]
use arrow::array::{Array, ArrayRef, AsArray, StringArray};
#[cfg(feature = "enterprise")]
use config::utils::flatten::format_label_name_cow;
use config::{
    meta::stream::StreamType,
    utils::json::{Map, Value},
};
#[cfg(feature = "enterprise")]
use o2_enterprise::enterprise::re_patterns::{PATTERN_MANAGER, PatternManager};

/// How often a stream whose alert rows cannot be redacted logs it.
const UNREDACTABLE_LOG_MICROS: i64 = 60_000_000;

/// What replaces a protected value no pattern of its own field can be trusted to cover.
#[cfg(feature = "enterprise")]
const WHOLE_VALUE_MARKER: &str = "[REDACTED]";

/// How records of one stream must be rewritten before a realtime alert evaluates them.
#[derive(Clone, Debug, PartialEq)]
pub enum OutputRedaction {
    Unprotected,
    /// The fields search-time patterns rewrite.
    Protected(Vec<String>),
    /// Protection cannot be determined or applied; the reason names the stream and field only.
    Unavailable(String),
}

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

/// The row a realtime alert evaluates: `record` itself on an unprotected stream, else its copy
/// as a redacted search returns it; `None`, logged, when the redaction cannot be applied.
pub fn alert_row<'a>(
    redaction: &OutputRedaction,
    org: &str,
    stype: StreamType,
    stream: &str,
    record: &'a Map<String, Value>,
) -> Option<Cow<'a, Map<String, Value>>> {
    let reason = match redaction {
        OutputRedaction::Unprotected => return Some(Cow::Borrowed(record)),
        OutputRedaction::Protected(fields) => {
            let mut row = record.clone();
            match redact_flat_records(org, stype, stream, fields, [&mut row]) {
                Ok(()) => return Some(Cow::Owned(row)),
                Err(e) => e.to_string(),
            }
        }
        OutputRedaction::Unavailable(reason) => reason.clone(),
    };
    let now = chrono::Utc::now().timestamp_micros();
    let key = format!("sdr-unredactable/{org}/{stype}/{stream}");
    if super::claim_realtime_floor(&key, now, UNREDACTABLE_LOG_MICROS).is_some() {
        log::error!("[SDR] realtime alerts of {org}/{stype}/{stream} evaluated nothing: {reason}");
    }
    None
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
    async fn alerts_of_an_unredactable_stream_evaluate_nothing() {
        break_test_stream(ORG, StreamType::Logs, "broken").await;
        let redaction = output_redaction(ORG, StreamType::Logs, "broken").await;
        let OutputRedaction::Unavailable(reason) = &redaction else {
            panic!("{redaction:?}");
        };
        assert!(
            reason.contains("broken") && reason.contains("email"),
            "{reason}"
        );
        let record = flat(json!({"email": "a@corp.com"}), 0);
        assert!(alert_row(&redaction, ORG, StreamType::Logs, "broken", &record).is_none());
        let plain = output_redaction(ORG, StreamType::Logs, "plain").await;
        let row = alert_row(&plain, ORG, StreamType::Logs, "plain", &record).unwrap();
        assert!(matches!(row, Cow::Borrowed(_)));
    }
}
