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

use std::{borrow::Cow, collections::HashMap, hash::BuildHasher};

use arrow_schema::{DataType, FieldRef, Schema};
use config::{
    TIMESTAMP_COL_NAME, get_config,
    meta::{
        db_monitoring::is_dbm_server_stream,
        promql::HASH_LABEL,
        stream::{StreamParams, StreamType},
    },
    utils::{
        flatten::{TOKEN_NUMBER, push_formatted_key},
        json::{
            self, JsonBytesExt, estimate_json_bytes, estimate_json_entry_bytes,
            is_size_excluded_column,
        },
        time::{
            parse_f64_to_timestamp_micros, parse_timestamp_micro_from_integer,
            parse_timestamp_micro_from_str,
        },
    },
};
use infra::{errors::Result, schema::unwrap_stream_settings};
use serde::de::IgnoredAny;
use serde_json::value::RawValue;

use crate::{
    db_monitoring::server_vantage::may_canonicalize_key,
    ingestion::columnar::{ColumnBuilder, ColumnKind, ColumnarBuckets},
};

/// The field `_bulk` sets from an action line's `_id`.
const BULK_ID_COL: &str = "_id";
const TOKEN_RAW_VALUE: &str = "$serde_json::private::RawValue";
// Keep the linear duplicate checks bounded on wide records.
const MAX_TRACKED_KEYS: usize = 128;
// Matches serde_json's default nesting limit (127 open containers max, 128th fails).
const MAX_JSON_DEPTH: u32 = 128;
// Cap top-level positional key cache slots and key byte length to bound per-request retention.
const MAX_FIELD_CACHE: usize = 64;
const MAX_CACHED_KEY_BYTES: usize = 128;

/// A record as the JSON path flattens it.
type Row = json::Map<String, json::Value>;

/// Builds log records straight into Arrow columns of the stream's current schema.
pub struct JsonColumnar {
    stream_name: String,
    buckets: ColumnarBuckets,
    col_index: hashbrown::HashMap<String, usize>,
    columns: Vec<ColumnMeta>,
    ts_col: usize,
    flatten_level: u32,
    time_range: (i64, i64),
    dbm_enabled: bool,
    input_bytes: usize,
    /// The action `_id` of each accepted `_bulk` record, for its response item.
    bulk_ids: Vec<Option<String>>,
    bulk_id_col: Option<usize>,
    alerts: Option<ColumnarAlerts>,
}

impl JsonColumnar {
    /// `None` unless the stream needs nothing a record's JSON form would carry downstream.
    pub async fn plan(
        org_id: &str,
        stream_name: &str,
        flatten_level: u32,
        time_range: (i64, i64),
    ) -> Option<Self> {
        #[cfg(feature = "enterprise")]
        if super::ingest::sdr_acts_on(org_id, stream_name).await {
            return None;
        }
        let schema = infra::schema::get_cache(org_id, stream_name, StreamType::Logs)
            .await
            .ok()?
            .schema()
            .clone();
        let settings = unwrap_stream_settings(&schema).unwrap_or_default();
        if settings.partition_keys.iter().any(|key| !key.disabled) {
            return None;
        }
        let mut columnar = Self::for_schema(
            stream_name,
            &schema,
            flatten_level,
            time_range,
            get_config().db_monitoring.enabled && is_dbm_server_stream(stream_name),
        )?;
        // A protected stream evaluates no realtime alerts, so cached ones do not apply.
        if !config::meta::self_reporting::protected_streams::is_read_protected_stream(stream_name) {
            let mut alerts = HashMap::new();
            crate::ingestion::get_stream_alerts(
                &[StreamParams::new(org_id, stream_name, StreamType::Logs)],
                &mut alerts,
            )
            .await;
            if let Some(alerts) = alerts.into_values().find(|alerts| !alerts.is_empty()) {
                let mut request = super::RequestAlerts::new(org_id, alerts);
                request.prepare_all().await;
                columnar.alerts = Some(ColumnarAlerts::new(request));
            }
        }
        Some(columnar)
    }

    pub fn stream_name(&self) -> &str {
        &self.stream_name
    }

    pub fn rows(&self) -> usize {
        self.buckets.rows()
    }

    pub fn flatten_level(&self) -> u32 {
        self.flatten_level
    }

    /// What `estimate_json_bytes` counts over the accepted records as the client sent them.
    pub fn input_bytes(&self) -> usize {
        self.input_bytes
    }

    /// The records the columns could not take, as JSON; `None` means the body needs the JSON path.
    pub fn parse(&mut self, body: &[u8]) -> Option<Vec<json::Value>> {
        let Ok(src) = std::str::from_utf8(body) else {
            return None;
        };
        let mut scanner = SliceScanner::new(src);
        scanner.skip_ws();
        let first = scanner.peek()?;
        let mut fallback = Vec::new();
        {
            let mut state = RecordState::new(self, first == b'[');
            let ok = match first {
                b'[' => state.parse_array(&mut scanner, &mut fallback),
                b'{' => state.parse_single_record(&mut scanner, &mut fallback),
                _ => return None,
            };
            if !ok {
                return None;
            }
            scanner.skip_ws();
            if !scanner.is_eof() {
                return None;
            }
        }
        if fallback.is_empty() {
            return Some(Vec::new());
        }
        if first == b'{' {
            return json::from_slice(body).ok().map(|record| vec![record]);
        }
        let raw: Vec<&RawValue> = json::from_slice(body).ok()?;
        fallback
            .into_iter()
            .map(|idx| json::from_str(raw[idx].get()).ok())
            .collect()
    }

    /// A rejected line sends the entire request through the row path, including earlier rows.
    pub async fn parse_multi(&mut self, body: &[u8]) -> bool {
        let Ok(body) = std::str::from_utf8(body) else {
            return false;
        };
        let mut state = RecordState::new(self, true);
        for line in body.lines().filter(|line| !line.trim().is_empty()) {
            let mut scanner = SliceScanner::new(line);
            scanner.skip_ws();
            let Some(input_bytes) = state.parse_record(&mut scanner) else {
                return false;
            };
            scanner.skip_ws();
            if !scanner.is_eof() || !state.finish(input_bytes) {
                return false;
            }
            tokio::task::coop::consume_budget().await;
        }
        true
    }

    /// Takes one `_bulk` data line under its action's `_id`; `false` leaves it to the JSON path.
    pub fn parse_bulk_line(&mut self, line: &[u8], doc_id: Option<&str>) -> bool {
        if doc_id.is_some() && self.bulk_id_col.is_none() {
            return false;
        }
        let Ok(src) = std::str::from_utf8(line) else {
            return false;
        };
        let mut scanner = SliceScanner::new(src);
        scanner.skip_ws();
        let mut state = RecordState::new(self, false);
        let accepted = match state.parse_record(&mut scanner) {
            Some(input_bytes) => {
                scanner.skip_ws();
                scanner.is_eof() && state.finish_bulk(input_bytes, doc_id)
            }
            None => false,
        };
        if accepted {
            self.bulk_ids.push(doc_id.map(str::to_string));
        }
        accepted
    }

    pub fn take_bulk_ids(&mut self) -> Vec<Option<String>> {
        std::mem::take(&mut self.bulk_ids)
    }

    /// The realtime alerts this request evaluated with what they matched; `None` without any.
    pub(super) fn take_alerts(&mut self) -> Option<ColumnarAlerts> {
        self.alerts.take()
    }

    pub fn into_entries(self, org_id: &str) -> Result<Vec<ingester::Entry>> {
        let schema = self.buckets.schema();
        let mut columns = self.buckets.filled_columns();
        columns.sort_by(|a, b| schema.field(*a).name().cmp(schema.field(*b).name()));
        self.buckets
            .into_entries(org_id, &self.stream_name, Some(columns))
    }

    pub(super) fn for_schema(
        stream_name: &str,
        schema: &Schema,
        flatten_level: u32,
        time_range: (i64, i64),
        dbm_enabled: bool,
    ) -> Option<Self> {
        let fields = schema.fields();
        // within the limit every record fits, so the per-request column check cannot fail here
        if fields.is_empty() || fields.len() > get_config().limit.req_cols_per_record_limit {
            return None;
        }
        let ts_col = fields
            .iter()
            .position(|f| f.name() == TIMESTAMP_COL_NAME && f.data_type() == &DataType::Int64)?;
        let col_index: hashbrown::HashMap<String, usize> = fields
            .iter()
            .enumerate()
            .map(|(idx, f)| (f.name().clone(), idx))
            .collect();
        let bulk_id_col = col_index.get(BULK_ID_COL).copied();
        Some(Self {
            stream_name: stream_name.to_string(),
            buckets: ColumnarBuckets::new(StreamType::Logs, schema),
            columns: fields.iter().map(ColumnMeta::new).collect(),
            col_index,
            ts_col,
            flatten_level,
            time_range,
            dbm_enabled,
            input_bytes: 0,
            bulk_ids: Vec::new(),
            bulk_id_col,
            alerts: None,
        })
    }

    fn append(&mut self, timestamp: i64, leaves: &[(usize, Leaf<'_>, usize)], json_size: usize) {
        let bucket = self.buckets.bucket(timestamp);
        for (col, leaf, _) in leaves {
            let kind = self.columns[*col]
                .kind
                .expect("an accepted leaf has a column kind");
            leaf.append_to(bucket.column(*col, kind));
        }
        bucket
            .column(self.ts_col, ColumnKind::Int64)
            .append_i64(timestamp);
        bucket.finish_row(json_size);
    }
}

/// A stream's realtime alerts, evaluated against each record the columns accept.
pub(super) struct ColumnarAlerts {
    request: super::RequestAlerts,
    /// Per alert, each condition column with the flat-record keys it resolves through.
    columns: Vec<Vec<(String, Vec<String>)>>,
}

impl ColumnarAlerts {
    /// Takes a request whose alerts are prepared, so a match is filed without awaiting.
    pub(super) fn new(request: super::RequestAlerts) -> Self {
        let columns = request
            .alerts
            .iter()
            .map(|alert| {
                crate::alerts::realtime_condition_columns(&alert.query_condition)
                    .into_iter()
                    .filter(|column| !column.is_empty())
                    .map(|column| {
                        let keys = crate::alerts::flat_record_keys(&column);
                        (column, keys)
                    })
                    .collect()
            })
            .collect();
        Self { request, columns }
    }

    /// The request's alerts with what the columnar records matched, for the row path to finish.
    pub(super) fn into_request(self) -> super::RequestAlerts {
        self.request
    }
}

struct ColumnMeta {
    kind: Option<ColumnKind>,
    /// `"name":` plus separators, `None` for a column `estimate_json_bytes` leaves out.
    entry_bytes: Option<usize>,
    is_hash: bool,
    dbm_key: bool,
}

impl ColumnMeta {
    fn new(field: &FieldRef) -> Self {
        let name = field.name().as_str();
        Self {
            kind: ColumnKind::of(field.data_type()),
            entry_bytes: (!is_size_excluded_column(name))
                .then(|| estimate_json_entry_bytes(name, 0)),
            is_hash: name == HASH_LABEL,
            dbm_key: may_canonicalize_key(name),
        }
    }
}

enum Leaf<'de> {
    Str(Cow<'de, str>),
    Bool(bool),
    Num(Num<'de>),
}

impl Leaf<'_> {
    #[inline]
    fn inferred_kind(&self, is_hash: bool) -> Option<ColumnKind> {
        Some(match self {
            Self::Str(_) => ColumnKind::Utf8,
            Self::Bool(_) => ColumnKind::Boolean,
            Self::Num(_) if is_hash => ColumnKind::UInt64,
            Self::Num(Num::I64 { .. }) => ColumnKind::Int64,
            Self::Num(Num::U64 { val, .. }) => {
                if *val <= i64::MAX as u64 {
                    ColumnKind::Int64
                } else {
                    ColumnKind::UInt64
                }
            }
            Self::Num(Num::Float { .. }) => ColumnKind::Float64,
            // the JSON path writes such a number into a string column as ""
            Self::Num(Num::Other { .. }) => return None,
        })
    }

    #[inline]
    fn json_bytes(&self) -> usize {
        match self {
            // an unescaped input string holds no quote, backslash or control byte to escape
            Self::Str(Cow::Borrowed(s)) => s.len() + 2,
            Self::Str(Cow::Owned(s)) => s.json_bytes(),
            Self::Bool(b) => b.json_bytes(),
            Self::Num(n) => n.json_bytes(),
        }
    }

    /// Converts as `convert_json_to_record_batch` does; `ColumnKind::accepts` has vetted the
    /// pairing.
    #[inline]
    fn append_to(&self, builder: &mut ColumnBuilder) {
        match self {
            Self::Str(s) => builder.append_str(s),
            Self::Bool(v) => builder.append_bool(*v),
            Self::Num(n) => match builder.kind() {
                ColumnKind::Int64 => builder.append_i64(n.to_i64_lossy()),
                ColumnKind::UInt64 => builder.append_u64(n.to_u64_lossy()),
                _ => builder.append_f64(n.as_f64().unwrap_or(0.0)),
            },
        }
    }

    /// The value the JSON path holds for this leaf once the record is flattened.
    fn to_json(&self) -> json::Value {
        match self {
            Self::Str(s) => json::Value::String(s.to_string()),
            Self::Bool(b) => json::Value::Bool(*b),
            Self::Num(n) => n.to_json(),
        }
    }

    /// `parse_timestamp_micro_from_value` over the leaf, without building a `json::Value`.
    fn timestamp(&self) -> anyhow::Result<(i64, bool)> {
        match self {
            Self::Str(s) => parse_timestamp_micro_from_str(s),
            Self::Num(Num::I64 { val, .. }) => Ok(parse_timestamp_micro_from_integer(*val)),
            Self::Num(Num::U64 { val, .. }) => Ok(parse_timestamp_micro_from_integer(*val as i64)),
            Self::Num(Num::Float { val, .. }) => Ok((parse_f64_to_timestamp_micros(*val), false)),
            Self::Num(Num::Other { .. }) => Err(anyhow::anyhow!("Invalid time format [timestamp]")),
            Self::Bool(_) => Err(anyhow::anyhow!("Invalid time format [type]")),
        }
    }
}

/// A JSON number parsed once from the input slice without heap allocation.
enum Num<'de> {
    I64 {
        val: i64,
        raw: Option<&'de str>,
    },
    U64 {
        val: u64,
        raw: Option<&'de str>,
    },
    Float {
        val: f64,
        raw: &'de str,
    },
    /// Non-finite float or integer beyond `i64`/`u64`.
    Other {
        as_f64: Option<f64>,
        raw: &'de str,
    },
}

impl Num<'_> {
    #[inline]
    fn to_i64_lossy(&self) -> i64 {
        match self {
            Self::I64 { val, .. } => *val,
            Self::U64 { val, .. } => *val as i64,
            Self::Float { val, .. } => *val as i64,
            Self::Other { as_f64, .. } => as_f64.unwrap_or(0.0) as i64,
        }
    }

    #[inline]
    fn to_u64_lossy(&self) -> u64 {
        match self {
            Self::U64 { val, .. } => *val,
            Self::I64 { val, .. } => *val as u64,
            Self::Float { val, .. } => *val as u64,
            Self::Other { as_f64, .. } => as_f64.unwrap_or(0.0) as u64,
        }
    }

    #[inline]
    fn as_f64(&self) -> Option<f64> {
        match self {
            Self::I64 { val, .. } => Some(*val as f64),
            Self::U64 { val, .. } => Some(*val as f64),
            Self::Float { val, .. } => Some(*val),
            Self::Other { as_f64, .. } => *as_f64,
        }
    }

    #[inline]
    fn json_bytes(&self) -> usize {
        match self {
            Self::I64 { val, raw: None } => val.json_bytes(),
            Self::U64 { val, raw: None } => val.json_bytes(),
            Self::I64 { val, raw: Some(s) } => {
                if *val == 0 {
                    1
                } else {
                    s.len()
                }
            }
            Self::U64 { raw: Some(s), .. } => s.len(),
            Self::Float { val, .. } => val.json_bytes(),
            Self::Other { as_f64, .. } => as_f64.map_or(4, |f| f.json_bytes()),
        }
    }

    fn to_json(&self) -> json::Value {
        match self {
            Self::I64 { val, raw: None } => json::Value::from(*val),
            Self::U64 { val, raw: None } => json::Value::from(*val),
            Self::I64 { raw: Some(s), .. }
            | Self::U64 { raw: Some(s), .. }
            | Self::Float { raw: s, .. }
            | Self::Other { raw: s, .. } => {
                // `SliceScanner::scan_number` validated `s` as RFC 8259 JSON number grammar.
                json::from_str(s).expect("a columnar number is JSON")
            }
        }
    }

    #[cfg(test)]
    fn as_i64(&self) -> Option<i64> {
        match self {
            Self::I64 { val, .. } => Some(*val),
            Self::U64 { val, .. } => i64::try_from(*val).ok(),
            Self::Float { .. } | Self::Other { .. } => None,
        }
    }

    #[cfg(test)]
    fn as_u64(&self) -> Option<u64> {
        match self {
            Self::U64 { val, .. } => Some(*val),
            Self::I64 { val, .. } => u64::try_from(*val).ok(),
            Self::Float { .. } | Self::Other { .. } => None,
        }
    }

    #[cfg(test)]
    fn is_f64(&self) -> bool {
        matches!(self, Self::Float { .. })
    }
}

/// Per-record scratch, reused across a request's records.
struct RecordState<'c, 'de> {
    columnar: &'c mut JsonColumnar,
    path: String,
    /// Positional inline cache for top-level keys to skip `push_formatted_key` and hash lookup.
    field_cache: Vec<CachedTopField>,
    cache_fields: bool,
    /// Open containers enclosing the current record (`1` inside a top-level array).
    depth_offset: u32,
    /// Column, value, and the value's `estimate_json_bytes` size.
    leaves: Vec<(usize, Leaf<'de>, usize)>,
    timestamp: Option<Leaf<'de>>,
    null_cols: Vec<usize>,
    /// Path hashes of nulls under names the schema lacks; a hash collision only costs a fallback.
    null_names: Vec<u64>,
    null_names_dbm: bool,
    null_bytes: usize,
    /// Objects and empty arrays a key maps to, which a repeated key would replace wholesale.
    containers: Vec<(u64, Option<usize>)>,
    hasher: hashbrown::DefaultHashBuilder,
    /// `serial` marks a column that already holds a value in the current record.
    marks: Vec<u32>,
    null_marks: Vec<u32>,
    serial: u32,
    nested_top: bool,
    /// Whether the record has a top-level key spelled exactly `_timestamp`.
    raw_timestamp: bool,
    /// Whether a top-level key such as `@timestamp` or `_timestamp` flattens into `_timestamp`.
    top_timestamp: bool,
    fallback: bool,
    /// Realtime alerts read the record back, so its entries are kept in input order.
    track: bool,
    slots: Vec<Slot>,
    null_paths: Vec<String>,
}

impl<'c, 'de> RecordState<'c, 'de> {
    fn new(columnar: &'c mut JsonColumnar, cache_fields: bool) -> Self {
        let columns = columnar.columns.len();
        let track = columnar.alerts.is_some();
        Self {
            columnar,
            path: String::new(),
            field_cache: Vec::new(),
            cache_fields,
            depth_offset: 0,
            leaves: Vec::new(),
            timestamp: None,
            null_cols: Vec::new(),
            null_names: Vec::new(),
            null_names_dbm: false,
            null_bytes: 0,
            containers: Vec::new(),
            hasher: hashbrown::DefaultHashBuilder::default(),
            marks: vec![0; columns],
            null_marks: vec![0; columns],
            serial: 0,
            nested_top: false,
            raw_timestamp: false,
            top_timestamp: false,
            fallback: false,
            track,
            slots: Vec::new(),
            null_paths: Vec::new(),
        }
    }

    fn begin(&mut self) {
        if self.serial == u32::MAX {
            self.marks.fill(0);
            self.null_marks.fill(0);
            self.serial = 0;
        }
        self.serial += 1;
        self.path.clear();
        self.leaves.clear();
        self.timestamp = None;
        self.null_cols.clear();
        self.null_names.clear();
        self.null_names_dbm = false;
        self.null_bytes = 0;
        self.containers.clear();
        self.nested_top = false;
        self.raw_timestamp = false;
        self.top_timestamp = false;
        self.fallback = false;
        self.slots.clear();
        self.null_paths.clear();
    }

    /// Takes a flattened value at the current path, returning its `estimate_json_bytes` size.
    fn push_leaf(&mut self, leaf: Leaf<'de>) -> usize {
        if self.fallback {
            return 0;
        }
        let Some(&col) = self.columnar.col_index.get(self.path.as_str()) else {
            self.fallback = true;
            return 0;
        };
        self.push_leaf_col(col, leaf)
    }

    /// Takes a flattened value for a resolved column index, returning its `estimate_json_bytes`.
    #[inline]
    fn push_leaf_col(&mut self, col: usize, leaf: Leaf<'de>) -> usize {
        if self.fallback {
            return 0;
        }
        let bytes = leaf.json_bytes();
        if self.marks[col] == self.serial {
            self.fallback = true;
            return bytes;
        }
        self.marks[col] = self.serial;
        if col == self.columnar.ts_col {
            if self.track {
                self.slots.push(Slot::Timestamp);
            }
            self.timestamp = Some(leaf);
            return bytes;
        }
        let meta = &self.columnar.columns[col];
        let accepted = meta.kind.is_some_and(|col_kind| {
            leaf.inferred_kind(meta.is_hash)
                .is_some_and(|inferred| col_kind.accepts(inferred))
        });
        if accepted {
            if self.track {
                self.slots.push(Slot::Leaf(self.leaves.len()));
            }
            self.leaves.push((col, leaf, bytes));
        } else {
            self.fallback = true;
        }
        bytes
    }

    /// Takes a non-empty array or a too-deep object as the string flattening turns it into.
    #[cold]
    fn push_stringified(&mut self, value: json::Value) -> usize {
        let bytes = estimate_json_bytes(&value);
        self.push_leaf(Leaf::Str(Cow::Owned(value.to_string())));
        bytes
    }

    /// A null survives flattening only in a record without nested values, so it is settled last.
    fn push_null(&mut self) {
        if self.fallback {
            return;
        }
        match self.columnar.col_index.get(self.path.as_str()) {
            Some(&col) => self.push_null_col(col),
            None => self.push_null_unknown_path(),
        }
    }

    fn push_null_col(&mut self, col: usize) {
        if self.fallback {
            return;
        }
        if self.null_marks[col] == self.serial {
            self.fallback = true;
            return;
        }
        self.null_marks[col] = self.serial;
        self.null_cols.push(col);
        if self.track {
            self.slots.push(Slot::NullCol(col));
        }
        if col != self.columnar.ts_col
            && let Some(entry) = self.columnar.columns[col].entry_bytes
        {
            self.null_bytes += entry + 4;
        }
    }

    #[cold]
    fn push_null_unknown_path(&mut self) {
        if self.fallback {
            return;
        }
        let hash = self.hasher.hash_one(self.path.as_str());
        if self.null_names.len() == MAX_TRACKED_KEYS || self.null_names.contains(&hash) {
            self.fallback = true;
            return;
        }
        self.null_names.push(hash);
        self.null_names_dbm |= may_canonicalize_key(&self.path);
        if self.track {
            self.slots.push(Slot::NullPath(self.null_paths.len()));
            self.null_paths.push(self.path.clone());
        }
        if self.path != TIMESTAMP_COL_NAME && !is_size_excluded_column(&self.path) {
            self.null_bytes += estimate_json_entry_bytes(&self.path, 4);
        }
    }

    fn push_container(&mut self) {
        if self.containers.len() == MAX_TRACKED_KEYS {
            self.fallback = true;
            return;
        }
        let col = self.columnar.col_index.get(self.path.as_str()).copied();
        self.containers
            .push((self.hasher.hash_one(self.path.as_str()), col));
    }

    /// Whether a key repeats in a way the JSON map would resolve differently than the leaves did.
    fn has_repeated_key(&self) -> bool {
        // a null sharing a name with a value resolves by key position and value order in the map
        if self
            .null_cols
            .iter()
            .any(|col| self.marks[*col] == self.serial)
        {
            return true;
        }
        self.containers.iter().enumerate().any(|(i, (hash, col))| {
            col.is_some_and(|col| {
                self.marks[col] == self.serial || self.null_marks[col] == self.serial
            }) || self.containers[..i].iter().any(|(other, _)| other == hash)
                || self.null_names.contains(hash)
        })
    }

    /// Whether the DBM canonicalizer could rewrite this record once it is flattened.
    fn touches_dbm(&self, keeps_nulls: bool) -> bool {
        let columns = &self.columnar.columns;
        self.leaves.iter().any(|(col, ..)| columns[*col].dbm_key)
            || keeps_nulls
                && (self.null_names_dbm || self.null_cols.iter().any(|col| columns[*col].dbm_key))
    }

    /// Writes the record into the columns, or reports that it needs the JSON path.
    fn finish(&mut self, input_bytes: usize) -> bool {
        if self.fallback || self.has_repeated_key() {
            return false;
        }
        let keeps_nulls = !self.nested_top;
        if self.columnar.dbm_enabled && self.touches_dbm(keeps_nulls) {
            return false;
        }
        let (min_ts, max_ts) = self.columnar.time_range;
        let parsed = self.timestamp.as_ref().map(Leaf::timestamp);
        let Ok((timestamp, rewrite)) = super::resolve_timestamp(parsed, min_ts, max_ts) else {
            return false;
        };
        let mut json_size =
            2 + estimate_json_entry_bytes(TIMESTAMP_COL_NAME, timestamp.json_bytes());
        for (col, _, bytes) in &self.leaves {
            if let Some(entry) = self.columnar.columns[*col].entry_bytes {
                json_size += entry + bytes;
            }
        }
        if keeps_nulls {
            json_size += self.null_bytes;
        }
        // the entry rule counts a ',' after the last entry too
        json_size -= 1;
        self.columnar.append(timestamp, &self.leaves, json_size);
        self.columnar.input_bytes += input_bytes;
        if self.track {
            self.match_alerts(timestamp, rewrite, keeps_nulls);
        }
        true
    }

    /// Evaluates the accepted record against each alert still evaluating, keeping what matched.
    fn match_alerts(&mut self, timestamp: i64, rewrite: bool, keeps_nulls: bool) {
        let Some(mut alerts) = self.columnar.alerts.take() else {
            return;
        };
        // The JSON path keeps a valid `_timestamp` as sent and writes the resolved one otherwise.
        let ts_value = match (&self.timestamp, rewrite) {
            (Some(leaf), false) => leaf.to_json(),
            _ => json::Value::from(timestamp),
        };
        for idx in 0..alerts.columns.len() {
            if alerts.request.is_done(idx) {
                continue;
            }
            let view = self.alert_view(&alerts.columns[idx], keeps_nulls, &ts_value);
            if crate::alerts::realtime_matches(&alerts.request.alerts[idx].query_condition, &view) {
                let record = self.full_record(keeps_nulls, &ts_value);
                alerts.request.push_prepared(idx, record);
            }
        }
        self.columnar.alerts = Some(alerts);
    }

    /// The record as the JSON path flattens it, narrowed to the columns an alert reads. [pure]
    fn alert_view(
        &self,
        columns: &[(String, Vec<String>)],
        keeps_nulls: bool,
        ts_value: &json::Value,
    ) -> Row {
        let mut view = json::Map::with_capacity(columns.len());
        for (column, keys) in columns {
            if let Some(value) = keys
                .iter()
                .find_map(|key| self.flat_value(key, keeps_nulls, ts_value))
            {
                view.insert(column.clone(), value);
            }
        }
        view
    }

    /// The value the flattened JSON record holds under `key`, `None` when it has no such key.
    fn flat_value(
        &self,
        key: &str,
        keeps_nulls: bool,
        ts_value: &json::Value,
    ) -> Option<json::Value> {
        let Some(&col) = self.columnar.col_index.get(key) else {
            return (keeps_nulls && self.null_paths.iter().any(|path| path == key))
                .then_some(json::Value::Null);
        };
        if col == self.columnar.ts_col {
            return Some(ts_value.clone());
        }
        if self.marks[col] == self.serial {
            return self
                .leaves
                .iter()
                .find(|(leaf_col, ..)| *leaf_col == col)
                .map(|(_, leaf, _)| leaf.to_json());
        }
        (keeps_nulls && self.null_marks[col] == self.serial).then_some(json::Value::Null)
    }

    /// The whole record as the JSON path flattens it, entries in input order. [pure]
    fn full_record(&self, keeps_nulls: bool, ts_value: &json::Value) -> Row {
        let schema = self.columnar.buckets.schema();
        let name = |col: usize| schema.field(col).name().clone();
        let mut record = json::Map::with_capacity(self.slots.len() + 1);
        let mut has_timestamp = false;
        for slot in &self.slots {
            match slot {
                Slot::Leaf(idx) => {
                    let (col, leaf, _) = &self.leaves[*idx];
                    record.insert(name(*col), leaf.to_json());
                }
                Slot::Timestamp => {
                    has_timestamp = true;
                    record.insert(TIMESTAMP_COL_NAME.to_string(), ts_value.clone());
                }
                // a kept null `_timestamp` is rewritten where it stands
                Slot::NullCol(col) if keeps_nulls && *col == self.columnar.ts_col => {
                    has_timestamp = true;
                    record.insert(TIMESTAMP_COL_NAME.to_string(), ts_value.clone());
                }
                Slot::NullCol(col) if keeps_nulls => {
                    record.insert(name(*col), json::Value::Null);
                }
                Slot::NullPath(idx) if keeps_nulls => {
                    record.insert(self.null_paths[*idx].clone(), json::Value::Null);
                }
                Slot::NullCol(_) | Slot::NullPath(_) => {}
            }
        }
        // the JSON path appends a `_timestamp` the record did not carry
        if !has_timestamp {
            record.insert(TIMESTAMP_COL_NAME.to_string(), ts_value.clone());
        }
        record
    }

    /// `finish` after `_bulk`'s own step: check `_timestamp` as sent, set the action's `_id`.
    fn finish_bulk(&mut self, input_bytes: usize, doc_id: Option<&str>) -> bool {
        // the JSON path reads a record's own `_id` back into its response item
        if let Some(col) = self.columnar.bulk_id_col
            && (self.marks[col] == self.serial || self.null_marks[col] == self.serial)
        {
            return false;
        }
        // `_bulk` reads only a top-level key, and refuses a `_timestamp` that holds no value
        if self.fallback
            || (self.timestamp.is_some() && !self.top_timestamp)
            || (self.timestamp.is_none() && self.raw_timestamp)
        {
            return false;
        }
        // `{}` counts 2 bytes, yet once `_bulk` adds entries the object counts 1 plus theirs
        let mut input_bytes = if input_bytes == 2 { 1 } else { input_bytes };
        let (min_ts, max_ts) = self.columnar.time_range;
        let leaf = self.timestamp.take();
        let parsed = leaf.as_ref().map(Leaf::timestamp);
        let Ok((timestamp, _)) = super::bulk::resolve_bulk_timestamp(parsed, min_ts, max_ts) else {
            return false;
        };
        // `_bulk` rewrites its own `_timestamp` but adds one next to a key such as `@timestamp`
        input_bytes = match leaf {
            Some(leaf) if self.raw_timestamp => input_bytes - leaf.json_bytes(),
            _ => input_bytes + estimate_json_entry_bytes(TIMESTAMP_COL_NAME, 0),
        } + timestamp.json_bytes();
        self.timestamp = Some(Leaf::Num(Num::I64 {
            val: timestamp,
            raw: None,
        }));
        if let Some(id) = doc_id {
            // `parse_bulk_line` rejects a `Some(doc_id)` unless `bulk_id_col` is `Some`.
            let col = self
                .columnar
                .bulk_id_col
                .expect("checked in parse_bulk_line");
            let bytes = self.push_leaf_col(col, Leaf::Str(Cow::Owned(id.to_string())));
            input_bytes += estimate_json_entry_bytes(BULK_ID_COL, bytes);
        }
        self.finish(input_bytes)
    }

    fn parse_array(&mut self, scanner: &mut SliceScanner<'de>, fallback: &mut Vec<usize>) -> bool {
        // Caller verified `scanner.peek() == Some(b'[')`.
        scanner.pos += 1;
        scanner.skip_ws();
        if scanner.peek() == Some(b']') {
            scanner.pos += 1;
            return true;
        }
        self.depth_offset = 1;
        let mut idx = 0usize;
        let ok = loop {
            let Some(input_bytes) = self.parse_record(scanner) else {
                break false;
            };
            if !self.finish(input_bytes) {
                fallback.push(idx);
            }
            idx += 1;
            scanner.skip_ws();
            match scanner.peek() {
                Some(b',') => {
                    scanner.pos += 1;
                    scanner.skip_ws();
                }
                Some(b']') => {
                    scanner.pos += 1;
                    break true;
                }
                _ => break false,
            }
        };
        self.depth_offset = 0;
        ok
    }

    fn parse_single_record(
        &mut self,
        scanner: &mut SliceScanner<'de>,
        fallback: &mut Vec<usize>,
    ) -> bool {
        let Some(input_bytes) = self.parse_record(scanner) else {
            return false;
        };
        if !self.finish(input_bytes) {
            fallback.push(0);
        }
        true
    }

    fn parse_record(&mut self, scanner: &mut SliceScanner<'de>) -> Option<usize> {
        self.begin();
        if scanner.peek() == Some(b'{') {
            self.scan_object(scanner, 0)
        } else {
            self.fallback = true;
            scanner.skip_value(self.depth_offset).then_some(0)
        }
    }

    /// Flattens an object at `depth` from `scanner`, returning its `estimate_json_bytes` size.
    fn scan_object(&mut self, scanner: &mut SliceScanner<'de>, depth: u32) -> Option<usize> {
        let open_before = self.depth_offset + depth;
        if open_before + 1 >= MAX_JSON_DEPTH {
            return None;
        }
        let obj_start = scanner.pos;
        scanner.pos += 1;
        scanner.skip_ws();
        self.nested_top |= depth == 1;
        if scanner.peek() == Some(b'}') {
            scanner.pos += 1;
            if depth > 0 {
                self.push_container();
            }
            return Some(2);
        }
        if self.fallback {
            scanner.pos = obj_start;
            return scanner.skip_object(open_before).then_some(0);
        }
        if self.columnar.flatten_level > 0 && depth >= self.columnar.flatten_level {
            scanner.pos = obj_start;
            return self.scan_deep_object(scanner, open_before);
        }
        if depth > 0 {
            self.push_container();
        }
        let mut bytes = 2usize;
        let mut field_pos = 0usize;
        loop {
            let name = scanner.scan_str()?;
            scanner.skip_ws();
            if scanner.peek() != Some(b':') {
                return None;
            }
            scanner.pos += 1;
            scanner.skip_ws();
            if self.fallback || name == TOKEN_NUMBER || name == TOKEN_RAW_VALUE {
                self.fallback = true;
                return scanner.skip_object_tail(open_before).then_some(0);
            }
            let (value_bytes, entry_bytes) = if depth == 0 {
                self.scan_top_field(scanner, &name, field_pos)?
            } else {
                let value_bytes = self.scan_nested_field(scanner, &name, depth)?;
                let entry_bytes =
                    (!is_size_excluded_column(&name)).then(|| estimate_json_entry_bytes(&name, 0));
                (value_bytes, entry_bytes)
            };
            if let Some(entry_bytes) = entry_bytes {
                bytes += entry_bytes + value_bytes;
            }
            field_pos += 1;
            scanner.skip_ws();
            match scanner.peek()? {
                b',' => {
                    scanner.pos += 1;
                    scanner.skip_ws();
                }
                b'}' => {
                    scanner.pos += 1;
                    return Some(bytes - 1);
                }
                _ => return None,
            }
        }
    }

    fn scan_top_field(
        &mut self,
        scanner: &mut SliceScanner<'de>,
        name: &str,
        field_pos: usize,
    ) -> Option<(usize, Option<usize>)> {
        let next = scanner.peek()?;
        if !matches!(next, b'{' | b'[')
            && let Some(meta) = self
                .field_cache
                .get(field_pos)
                .filter(|c| c.meta.col != usize::MAX && c.raw_key.as_bytes() == name.as_bytes())
                .map(|c| c.meta)
        {
            self.record_top_timestamp(meta.timestamp);
            let value_bytes = match scanner.scan_scalar(next)? {
                ParsedScalar::Leaf(leaf) => self.push_leaf_col(meta.col, leaf),
                ParsedScalar::Null => {
                    self.push_null_col(meta.col);
                    4
                }
            };
            return Some((value_bytes, meta.input_entry_bytes));
        }

        self.path.clear();
        push_formatted_key(&mut self.path, name);
        let timestamp = if self.path == TIMESTAMP_COL_NAME {
            if name == TIMESTAMP_COL_NAME {
                TopTimestampKind::Raw
            } else {
                TopTimestampKind::Formatted
            }
        } else {
            TopTimestampKind::None
        };
        self.record_top_timestamp(timestamp);
        let entry_bytes =
            (!is_size_excluded_column(name)).then(|| estimate_json_entry_bytes(name, 0));
        let value_bytes = match next {
            b'{' => self.scan_object(scanner, 1)?,
            b'[' => self.scan_array_value(scanner, 1)?,
            _ => {
                if let Some(&col) = self.columnar.col_index.get(self.path.as_str()) {
                    self.update_field_cache(
                        field_pos,
                        name,
                        TopFieldMeta {
                            col,
                            timestamp,
                            input_entry_bytes: entry_bytes,
                        },
                    );
                    match scanner.scan_scalar(next)? {
                        ParsedScalar::Leaf(leaf) => self.push_leaf_col(col, leaf),
                        ParsedScalar::Null => {
                            self.push_null_col(col);
                            4
                        }
                    }
                } else {
                    match scanner.scan_scalar(next)? {
                        ParsedScalar::Leaf(_) => {
                            self.fallback = true;
                            0
                        }
                        ParsedScalar::Null => {
                            self.push_null_unknown_path();
                            4
                        }
                    }
                }
            }
        };
        self.path.clear();
        Some((value_bytes, entry_bytes))
    }

    fn record_top_timestamp(&mut self, kind: TopTimestampKind) {
        match kind {
            TopTimestampKind::None => {}
            TopTimestampKind::Formatted => self.top_timestamp = true,
            TopTimestampKind::Raw => {
                self.top_timestamp = true;
                self.raw_timestamp = true;
            }
        }
    }

    fn scan_nested_field(
        &mut self,
        scanner: &mut SliceScanner<'de>,
        name: &str,
        depth: u32,
    ) -> Option<usize> {
        let parent = self.path.len();
        self.path.push('_');
        push_formatted_key(&mut self.path, name);
        let next = scanner.peek()?;
        let value_bytes = match next {
            b'{' => self.scan_object(scanner, depth + 1)?,
            b'[' => self.scan_array_value(scanner, depth + 1)?,
            _ => match scanner.scan_scalar(next)? {
                ParsedScalar::Leaf(leaf) => self.push_leaf(leaf),
                ParsedScalar::Null => {
                    self.push_null();
                    4
                }
            },
        };
        self.path.truncate(parent);
        Some(value_bytes)
    }

    fn update_field_cache(&mut self, field_pos: usize, raw_key: &str, meta: TopFieldMeta) {
        if !self.cache_fields
            || field_pos >= MAX_FIELD_CACHE
            || raw_key.len() > MAX_CACHED_KEY_BYTES
        {
            return;
        }
        if field_pos >= self.field_cache.len() {
            self.field_cache
                .resize_with(field_pos + 1, || CachedTopField {
                    raw_key: String::new(),
                    meta: TopFieldMeta {
                        col: usize::MAX,
                        timestamp: TopTimestampKind::None,
                        input_entry_bytes: None,
                    },
                });
        }
        let slot = &mut self.field_cache[field_pos];
        slot.raw_key.clear();
        slot.raw_key.push_str(raw_key);
        slot.meta = meta;
    }

    #[cold]
    #[inline(never)]
    fn scan_deep_object(
        &mut self,
        scanner: &mut SliceScanner<'de>,
        open_before: u32,
    ) -> Option<usize> {
        let obj_start = scanner.pos;
        let value = scanner.parse_json_value(open_before)?;
        let raw = &scanner.src[obj_start..scanner.pos];
        if has_serde_private_token(raw, &value) {
            self.fallback = true;
            return Some(0);
        }
        Some(self.push_stringified(value))
    }

    #[cold]
    #[inline(never)]
    fn scan_array_value(&mut self, scanner: &mut SliceScanner<'de>, depth: u32) -> Option<usize> {
        let open_before = self.depth_offset + depth;
        if open_before + 1 >= MAX_JSON_DEPTH {
            return None;
        }
        if self.fallback {
            return scanner.skip_array(open_before).then_some(0);
        }
        let arr_start = scanner.pos;
        scanner.pos += 1;
        scanner.skip_ws();
        if scanner.peek() == Some(b']') {
            scanner.pos += 1;
            self.nested_top |= depth == 1;
            self.push_container();
            return Some(2);
        }
        scanner.pos = arr_start;
        let value = scanner.parse_json_value(open_before)?;
        let raw = &scanner.src[arr_start..scanner.pos];
        if has_serde_private_token(raw, &value) {
            self.fallback = true;
            return Some(0);
        }
        self.nested_top |= depth == 1;
        Some(self.push_stringified(value))
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum TopTimestampKind {
    None,
    Formatted,
    Raw,
}

#[derive(Clone, Copy)]
struct TopFieldMeta {
    col: usize,
    timestamp: TopTimestampKind,
    input_entry_bytes: Option<usize>,
}

/// Cached resolution for one top-level key slot across consecutive structured log records.
struct CachedTopField {
    raw_key: String,
    meta: TopFieldMeta,
}

/// Where one flattened entry of a record sits among the parsed values.
enum Slot {
    Leaf(usize),
    Timestamp,
    NullCol(usize),
    NullPath(usize),
}

/// A scalar JSON token decoded from the input slice without intermediate allocations.
enum ParsedScalar<'de> {
    Leaf(Leaf<'de>),
    Null,
}

/// Zero-copy RFC 8259 scanner over a UTF-8 JSON buffer, delegating escapes/containers to serde.
struct SliceScanner<'de> {
    src: &'de str,
    bytes: &'de [u8],
    pos: usize,
}

impl<'de> SliceScanner<'de> {
    #[inline]
    fn new(src: &'de str) -> Self {
        Self {
            src,
            bytes: src.as_bytes(),
            pos: 0,
        }
    }

    #[inline]
    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    #[inline]
    fn is_eof(&self) -> bool {
        self.pos == self.bytes.len()
    }

    #[inline]
    fn skip_ws(&mut self) {
        while let Some(&b) = self.bytes.get(self.pos) {
            if matches!(b, b' ' | b'\t' | b'\n' | b'\r') {
                self.pos += 1;
            } else {
                break;
            }
        }
    }

    #[inline]
    fn expect_bytes(&mut self, expected: &[u8]) -> Option<()> {
        if self.bytes.get(self.pos..)?.starts_with(expected) {
            self.pos += expected.len();
            Some(())
        } else {
            None
        }
    }

    #[inline]
    fn scan_scalar(&mut self, first: u8) -> Option<ParsedScalar<'de>> {
        match first {
            b'"' => self.scan_str().map(|s| ParsedScalar::Leaf(Leaf::Str(s))),
            b'-' | b'0'..=b'9' => self.scan_number().map(|n| ParsedScalar::Leaf(Leaf::Num(n))),
            b't' => self
                .expect_bytes(b"true")
                .map(|()| ParsedScalar::Leaf(Leaf::Bool(true))),
            b'f' => self
                .expect_bytes(b"false")
                .map(|()| ParsedScalar::Leaf(Leaf::Bool(false))),
            b'n' => self.expect_bytes(b"null").map(|()| ParsedScalar::Null),
            _ => None,
        }
    }

    #[inline]
    fn scan_str(&mut self) -> Option<Cow<'de, str>> {
        if self.peek() != Some(b'"') {
            return None;
        }
        let quote_pos = self.pos;
        self.pos += 1;
        let start = self.pos;
        while let Some(&b) = self.bytes.get(self.pos) {
            if b == b'"' {
                let s = &self.src[start..self.pos];
                self.pos += 1;
                return Some(Cow::Borrowed(s));
            }
            if b == b'\\' {
                return self.scan_escaped_str(quote_pos);
            }
            if b < 0x20 {
                return None;
            }
            self.pos += 1;
        }
        None
    }

    /// Scans a JSON number, validating RFC 8259 grammar and parsing integers in one pass.
    #[inline]
    fn scan_number(&mut self) -> Option<Num<'de>> {
        let start = self.pos;
        let bytes = self.bytes;
        let neg = bytes.get(self.pos) == Some(&b'-');
        if neg {
            self.pos += 1;
        }
        let mut acc: u64 = 0;
        let mut overflow = false;
        match bytes.get(self.pos).copied() {
            Some(b'0') => {
                self.pos += 1;
                if bytes.get(self.pos).is_some_and(u8::is_ascii_digit) {
                    return None;
                }
            }
            Some(b @ b'1'..=b'9') => {
                acc = (b - b'0') as u64;
                self.pos += 1;
                while let Some(&d) = bytes.get(self.pos) {
                    if !d.is_ascii_digit() {
                        break;
                    }
                    let digit = (d - b'0') as u64;
                    match acc.checked_mul(10).and_then(|v| v.checked_add(digit)) {
                        Some(v) => acc = v,
                        None => overflow = true,
                    }
                    self.pos += 1;
                }
            }
            _ => return None,
        }
        let mut is_float = false;
        if bytes.get(self.pos) == Some(&b'.') {
            is_float = true;
            self.pos += 1;
            let frac_start = self.pos;
            while bytes.get(self.pos).is_some_and(u8::is_ascii_digit) {
                self.pos += 1;
            }
            if self.pos == frac_start {
                return None;
            }
        }
        if matches!(bytes.get(self.pos), Some(b'e' | b'E')) {
            is_float = true;
            self.pos += 1;
            if matches!(bytes.get(self.pos), Some(b'+' | b'-')) {
                self.pos += 1;
            }
            let exp_start = self.pos;
            while bytes.get(self.pos).is_some_and(u8::is_ascii_digit) {
                self.pos += 1;
            }
            if self.pos == exp_start {
                return None;
            }
        }
        let raw = &self.src[start..self.pos];
        if is_float {
            return Some(match raw.parse::<f64>().ok().filter(|f| f.is_finite()) {
                Some(val) => Num::Float { val, raw },
                None => Num::Other { as_f64: None, raw },
            });
        }
        if !overflow {
            if neg {
                if acc == (i64::MAX as u64) + 1 {
                    return Some(Num::I64 {
                        val: i64::MIN,
                        raw: Some(raw),
                    });
                }
                if acc <= i64::MAX as u64 {
                    return Some(Num::I64 {
                        val: -(acc as i64),
                        raw: Some(raw),
                    });
                }
            } else if acc <= i64::MAX as u64 {
                return Some(Num::I64 {
                    val: acc as i64,
                    raw: Some(raw),
                });
            } else {
                return Some(Num::U64 {
                    val: acc,
                    raw: Some(raw),
                });
            }
        }
        Some(Num::Other {
            as_f64: raw.parse::<f64>().ok().filter(|f| f.is_finite()),
            raw,
        })
    }

    #[cold]
    #[inline(never)]
    fn scan_escaped_str(&mut self, quote_pos: usize) -> Option<Cow<'de, str>> {
        let mut stream =
            serde_json::Deserializer::from_str(&self.src[quote_pos..]).into_iter::<String>();
        let value = stream.next()?.ok()?;
        self.pos = quote_pos + stream.byte_offset();
        Some(Cow::Owned(value))
    }

    #[cold]
    #[inline(never)]
    fn parse_json_value(&mut self, open_before: u32) -> Option<json::Value> {
        let max_containers = (MAX_JSON_DEPTH - 1).checked_sub(open_before)?;
        if max_containers == 0 {
            return None;
        }
        let mut stream =
            serde_json::Deserializer::from_str(&self.src[self.pos..]).into_iter::<json::Value>();
        let value = stream.next()?.ok()?;
        if exceeds_container_depth(&value, max_containers) {
            return None;
        }
        self.pos += stream.byte_offset();
        Some(value)
    }

    #[cold]
    #[inline(never)]
    fn skip_str(&mut self) -> bool {
        if self.peek() != Some(b'"') {
            return false;
        }
        let quote_pos = self.pos;
        self.pos += 1;
        while let Some(&b) = self.bytes.get(self.pos) {
            if b == b'"' {
                self.pos += 1;
                return true;
            }
            if b == b'\\' {
                return self.skip_escaped_str(quote_pos);
            }
            if b < 0x20 {
                return false;
            }
            self.pos += 1;
        }
        false
    }

    #[cold]
    #[inline(never)]
    fn skip_escaped_str(&mut self, quote_pos: usize) -> bool {
        let mut stream =
            serde_json::Deserializer::from_str(&self.src[quote_pos..]).into_iter::<IgnoredAny>();
        let Some(Ok(_)) = stream.next() else {
            return false;
        };
        self.pos = quote_pos + stream.byte_offset();
        true
    }

    #[cold]
    #[inline(never)]
    fn skip_value(&mut self, open_before: u32) -> bool {
        self.skip_ws();
        match self.peek() {
            Some(b'"') => self.skip_str(),
            Some(b't') => self.expect_bytes(b"true").is_some(),
            Some(b'f') => self.expect_bytes(b"false").is_some(),
            Some(b'n') => self.expect_bytes(b"null").is_some(),
            Some(b'-' | b'0'..=b'9') => self.scan_number().is_some(),
            Some(b'{') => self.skip_object(open_before),
            Some(b'[') => self.skip_array(open_before),
            _ => false,
        }
    }

    #[cold]
    #[inline(never)]
    fn skip_object(&mut self, open_before: u32) -> bool {
        if open_before + 1 >= MAX_JSON_DEPTH || self.peek() != Some(b'{') {
            return false;
        }
        self.pos += 1;
        self.skip_ws();
        if self.peek() == Some(b'}') {
            self.pos += 1;
            return true;
        }
        loop {
            if !self.skip_str() {
                return false;
            }
            self.skip_ws();
            if self.peek() != Some(b':') {
                return false;
            }
            self.pos += 1;
            if !self.skip_value(open_before + 1) {
                return false;
            }
            self.skip_ws();
            match self.peek() {
                Some(b',') => {
                    self.pos += 1;
                    self.skip_ws();
                }
                Some(b'}') => {
                    self.pos += 1;
                    return true;
                }
                _ => return false,
            }
        }
    }

    /// Skips the current entry's value and all remaining entries through the closing `}`.
    #[cold]
    #[inline(never)]
    fn skip_object_tail(&mut self, open_before: u32) -> bool {
        if !self.skip_value(open_before + 1) {
            return false;
        }
        loop {
            self.skip_ws();
            match self.peek() {
                Some(b',') => {
                    self.pos += 1;
                    self.skip_ws();
                    if !self.skip_str() {
                        return false;
                    }
                    self.skip_ws();
                    if self.peek() != Some(b':') {
                        return false;
                    }
                    self.pos += 1;
                    if !self.skip_value(open_before + 1) {
                        return false;
                    }
                }
                Some(b'}') => {
                    self.pos += 1;
                    return true;
                }
                _ => return false,
            }
        }
    }

    #[cold]
    #[inline(never)]
    fn skip_array(&mut self, open_before: u32) -> bool {
        if open_before + 1 >= MAX_JSON_DEPTH || self.peek() != Some(b'[') {
            return false;
        }
        self.pos += 1;
        self.skip_ws();
        if self.peek() == Some(b']') {
            self.pos += 1;
            return true;
        }
        loop {
            if !self.skip_value(open_before + 1) {
                return false;
            }
            self.skip_ws();
            match self.peek() {
                Some(b',') => {
                    self.pos += 1;
                    self.skip_ws();
                }
                Some(b']') => {
                    self.pos += 1;
                    return true;
                }
                _ => return false,
            }
        }
    }
}

fn has_serde_private_token(raw: &str, value: &json::Value) -> bool {
    if raw.contains(TOKEN_NUMBER) || raw.contains(TOKEN_RAW_VALUE) {
        return true;
    }
    if !raw.contains('\\') {
        return false;
    }
    raw.contains("serde_json::private::RawValue")
        || raw.contains("serde_json::private::Number")
        || json_contains_key(value, TOKEN_RAW_VALUE)
}

fn json_contains_key(value: &json::Value, key: &str) -> bool {
    match value {
        json::Value::Object(map) => {
            map.contains_key(key) || map.values().any(|v| json_contains_key(v, key))
        }
        json::Value::Array(arr) => arr.iter().any(|v| json_contains_key(v, key)),
        _ => false,
    }
}

fn exceeds_container_depth(value: &json::Value, remaining: u32) -> bool {
    match value {
        json::Value::Array(arr) => {
            remaining == 0
                || arr
                    .iter()
                    .any(|v| exceeds_container_depth(v, remaining - 1))
        }
        json::Value::Object(map) => {
            remaining == 0
                || map
                    .values()
                    .any(|v| exceeds_container_depth(v, remaining - 1))
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use arrow::record_batch::RecordBatch;
    use arrow_schema::Field;
    use config::utils::{record_batch_ext::convert_json_to_record_batch, time::now_micros};

    use super::*;

    const TS: i64 = 1_757_980_800_000_000;
    const RANGE: (i64, i64) = (TS - 3_600_000_000, TS + 3_600_000_000);

    fn schema(fields: &[(&str, DataType)]) -> Schema {
        let mut fields: Vec<Field> = fields
            .iter()
            .map(|(name, data_type)| Field::new(*name, data_type.clone(), true))
            .collect();
        fields.push(Field::new(TIMESTAMP_COL_NAME, DataType::Int64, false));
        Schema::new(fields)
    }

    /// What the JSON path writes for `body`: one batch, its json size, and the input size.
    fn json_path(schema: &Schema, body: &str, flatten_level: u32) -> (RecordBatch, usize, usize) {
        let records: Vec<json::Value> =
            json::from_str(body).unwrap_or_else(|_| vec![json::from_str(body).unwrap()]);
        json_records_path(schema, records, flatten_level, RANGE)
    }

    /// What the JSON path writes for `_bulk`'s data `line` once `_bulk` has prepared it.
    fn bulk_json_path(
        schema: &Schema,
        line: &str,
        doc_id: Option<&str>,
        range: (i64, i64),
    ) -> (RecordBatch, usize, usize) {
        let json::Value::Object(mut record) = json::from_str(line).unwrap() else {
            panic!("{line} is not an object");
        };
        crate::logs::bulk::prepare_bulk_record(&mut record, doc_id, range.0, range.1)
            .unwrap_or_else(|e| panic!("_bulk rejects {line}: {e}"));
        json_records_path(schema, vec![json::Value::Object(record)], 3, range)
    }

    fn json_records_path(
        schema: &Schema,
        records: Vec<json::Value>,
        flatten_level: u32,
        range: (i64, i64),
    ) -> (RecordBatch, usize, usize) {
        let (mut rows, mut json_size, mut input_bytes) = (Vec::new(), 0, 0);
        let mut seen = std::collections::HashSet::new();
        for record in records {
            input_bytes += estimate_json_bytes(&record);
            let (value, _) = crate::logs::ingest::prepare_record(
                record.clone(),
                flatten_level,
                range.0,
                range.1,
            )
            .unwrap_or_else(|_| panic!("the JSON path rejects {record}"));
            json_size += estimate_json_bytes(&value);
            for (key, v) in value.as_object().unwrap() {
                if crate::ingestion::inferred_column_type(key, v).is_some() {
                    seen.insert(key.clone());
                }
            }
            rows.push(Arc::new(value));
        }
        let mut fields: Vec<FieldRef> = schema
            .fields()
            .iter()
            .filter(|f| seen.contains(f.name()))
            .cloned()
            .collect();
        fields.sort_by(|a, b| a.name().cmp(b.name()));
        let batch = convert_json_to_record_batch(&Arc::new(Schema::new(fields)), &rows).unwrap();
        (batch, json_size, input_bytes)
    }

    fn columnar_path(
        schema: &Schema,
        body: &str,
        flatten_level: u32,
    ) -> (Vec<json::Value>, JsonColumnar) {
        let mut columnar =
            JsonColumnar::for_schema("logs", schema, flatten_level, RANGE, true).unwrap();
        let unaccepted = columnar.parse(body.as_bytes()).unwrap();
        (unaccepted, columnar)
    }

    fn assert_same_as_json_path(schema: &Schema, body: &str, flatten_level: u32) {
        let (expected, json_size, input_bytes) = json_path(schema, body, flatten_level);
        let (unaccepted, columnar) = columnar_path(schema, body, flatten_level);
        assert!(unaccepted.is_empty(), "{body} fell back: {unaccepted:?}");
        assert_eq!(columnar.input_bytes(), input_bytes, "input bytes of {body}");
        let entries = columnar.into_entries("org").unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].data_size, json_size, "json size of {body}");
        assert_eq!(entries[0].batch.as_ref().unwrap(), &expected, "{body}");
    }

    fn assert_falls_back(schema: &Schema, body: &str) {
        let (unaccepted, columnar) = columnar_path(schema, body, 3);
        assert_eq!(columnar.rows(), 0, "{body}");
        assert_eq!(unaccepted.len(), 1, "{body}");
        assert_eq!(unaccepted[0], json::from_str::<json::Value>(body).unwrap());
    }

    fn logs_schema() -> Schema {
        schema(&[
            ("level", DataType::Utf8),
            ("message", DataType::Utf8),
            ("status", DataType::Int64),
            ("bytes", DataType::UInt64),
            ("ratio", DataType::Float64),
            ("ok", DataType::Boolean),
            ("big", DataType::LargeUtf8),
            ("k8s_pod_name", DataType::Utf8),
            ("k8s_labels_app", DataType::Utf8),
            ("k8s_labels", DataType::Utf8),
            ("tags", DataType::Utf8),
            ("naïve", DataType::Utf8),
            ("_original", DataType::Utf8),
            ("absent", DataType::Utf8),
        ])
    }

    #[tokio::test]
    async fn multi_matches_json_rows_and_accounting() {
        let schema = schema(&[("message", DataType::Utf8), ("count", DataType::Int64)]);
        let first = format!(r#"{{"_timestamp":{TS},"message":"alpha","count":3}}"#);
        let second = format!(r#"{{"_timestamp":{TS},"message":"beta"}}"#);
        let (expected, stored_bytes, input_bytes) =
            json_path(&schema, &format!("[{first},{second}]"), 3);
        let mut columnar = JsonColumnar::for_schema("logs", &schema, 3, RANGE, false).unwrap();
        let body = format!("\r\n{first}\r\n \t\r\n\u{2003}\n{second}");
        assert!(columnar.parse_multi(body.as_bytes()).await);
        assert_eq!(columnar.rows(), 2);
        assert_eq!(columnar.input_bytes(), input_bytes);
        let entries = columnar.into_entries("org").unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].data_size, stored_bytes);
        assert_eq!(entries[0].batch.as_ref().unwrap(), &expected);
    }

    #[tokio::test]
    async fn multi_declines_requests_when_a_later_record_needs_json() {
        let schema = schema(&[("message", DataType::Utf8)]);
        let first = format!(r#"{{"_timestamp":{TS},"message":"first"}}"#);
        for line in [
            br#"{"unknown":5}"#.as_slice(),
            br#"{"message":"a","message":"b"}"#,
            br#"{"message":2}"#,
            br#"{"$serde_json::private::RawValue":null}"#,
            br#"{"object":{"$serde_json::private::RawValue":null}}"#,
            br#"{} trailing"#,
            b"[{}]",
            b"{",
            b"\xff",
        ] {
            let mut columnar = JsonColumnar::for_schema("logs", &schema, 3, RANGE, false).unwrap();
            let body = [first.as_bytes(), b"\n", line].concat();
            assert!(!columnar.parse_multi(&body).await, "{line:?}");
        }
    }

    #[tokio::test]
    async fn multi_declines_records_with_too_many_tracked_keys() {
        let schema = schema(&[("message", DataType::Utf8)]);
        for value in ["null", "{}"] {
            let fields = (0..=MAX_TRACKED_KEYS)
                .map(|i| format!("\"k{i}\":{value}"))
                .collect::<Vec<_>>()
                .join(",");
            let line = format!("{{{fields}}}");
            let mut columnar = JsonColumnar::for_schema("logs", &schema, 3, RANGE, false).unwrap();
            assert!(!columnar.parse_multi(line.as_bytes()).await);
        }
    }

    #[tokio::test]
    async fn multi_declines_an_object_with_a_nonleading_number_token() {
        let schema = schema(&[
            ("obj", DataType::Float64),
            ("obj__serde_json__private__number", DataType::Utf8),
        ]);
        let body = format!(
            r#"{{"_timestamp":{TS},"obj":{{"k":null,"$serde_json::private::Number":"7"}}}}"#
        );
        let mut columnar = JsonColumnar::for_schema("logs", &schema, 3, RANGE, false).unwrap();
        assert!(!columnar.parse_multi(body.as_bytes()).await);
    }

    #[test]
    fn test_columnar_path_matches_the_json_path() {
        let schema = logs_schema();
        let bodies = [
            format!(r#"[{{"_timestamp":{TS},"level":"info","message":"a \"quoted\" \\ line"}}]"#),
            format!(r#"{{"_timestamp":{TS},"Level":"warn","status":-3,"bytes":42}}"#),
            format!(
                r#"[{{"_timestamp":{TS},"k8s":{{"pod.name":"p-1","labels":{{"app":"api"}}}},"status":200}},
                   {{"_timestamp":"{TS}","ratio":0.25,"ok":true,"message":null,"absent":null}}]"#
            ),
            format!(r#"[{{"_timestamp":{TS},"ratio":7,"bytes":18446744073709551615,"big":"x"}}]"#),
            format!(r#"[{{"_timestamp":{TS},"tags":["a",1,{{"b":null}}],"empty":[],"obj":{{}}}}]"#),
            format!(r#"[{{"_timestamp":{TS},"message":null,"obj":{{}},"level":"debug"}}]"#),
            format!(r#"[{{"_timestamp":{TS},"NAÏVE":"u","_original":"skip me","ok":false}}]"#),
            format!(r#"[{{"_timestamp":{},"ratio":1e3}}]"#, TS / 1_000_000),
        ];
        for body in &bodies {
            assert_same_as_json_path(&schema, body, 3);
        }
        // at level 2 the labels object is kept whole as a string
        let body = format!(
            r#"[{{"_timestamp":{TS},"k8s":{{"labels":{{"app":"api","v":[1,2]}},"pod_name":"p"}}}}]"#
        );
        assert_same_as_json_path(&schema, &body, 2);
    }

    #[test]
    fn test_columnar_path_hands_back_what_the_json_path_must_decide() {
        let schema = logs_schema();
        let bodies = [
            // a column the schema does not have yet
            format!(r#"{{"_timestamp":{TS},"new_field":"x"}}"#),
            // a value the column would have to be cast or evolved for
            format!(r#"{{"_timestamp":{TS},"status":"200"}}"#),
            format!(r#"{{"_timestamp":{TS},"status":1.5}}"#),
            // keys the flattened map resolves by position and replacement
            format!(r#"{{"_timestamp":{TS},"level":"a","Level":"b"}}"#),
            format!(r#"{{"_timestamp":{TS},"level":"a","level":null,"obj":{{}}}}"#),
            format!(r#"{{"_timestamp":{TS},"k8s":{{"labels":{{"app":"a"}}}},"k8s":{{}}}}"#),
            format!(r#"{{"_timestamp":{TS},"tags":"a","tags":[]}}"#),
            // a DBM record the canonicalizer rewrites
            format!(r#"{{"_timestamp":{TS},"o2_recipe":"pg_blocking_chain"}}"#),
            // a timestamp the window or the parser rejects
            format!(r#"{{"_timestamp":{},"level":"a"}}"#, TS - 7_200_000_000),
            r#"{"_timestamp":true,"level":"a"}"#.to_string(),
            // a record that is not an object
            "[1]".to_string(),
        ];
        for body in &bodies {
            let body = if body.starts_with('[') {
                body.clone()
            } else {
                format!("[{body}]")
            };
            let (unaccepted, columnar) = columnar_path(&schema, &body, 3);
            assert_eq!(columnar.rows(), 0, "{body}");
            let expected: Vec<json::Value> = json::from_str(&body).unwrap();
            assert_eq!(unaccepted, expected, "{body}");
        }
        assert_falls_back(
            &schema,
            &format!(r#"{{"_timestamp":{TS},"o2_dbm_kind":"x"}}"#),
        );
    }

    #[test]
    fn test_columnar_path_keeps_accepted_records_beside_unaccepted_ones() {
        let schema = logs_schema();
        let body = format!(
            r#"[{{"_timestamp":{TS},"level":"a"}},{{"_timestamp":{TS},"nope":1}},{{"_timestamp":{TS},"level":"b"}}]"#
        );
        let (unaccepted, columnar) = columnar_path(&schema, &body, 3);
        assert_eq!(columnar.rows(), 2);
        assert_eq!(unaccepted, vec![json::json!({"_timestamp": TS, "nope": 1})]);
    }

    #[test]
    fn test_columnar_path_declines_a_malformed_body() {
        let schema = logs_schema();
        for body in ["", "[", "[{}", "{} x", "\"text\""] {
            let mut columnar = JsonColumnar::for_schema("logs", &schema, 3, RANGE, true).unwrap();
            assert!(columnar.parse(body.as_bytes()).is_none(), "{body}");
        }
    }

    #[test]
    fn test_columnar_buckets_follow_the_partition_hour() {
        let schema = logs_schema();
        let hour = 3_600_000_000;
        let body = format!(
            r#"[{{"_timestamp":{TS},"level":"a"}},{{"_timestamp":{},"message":"b"}}]"#,
            TS - hour
        );
        let (_, columnar) = columnar_path(&schema, &body, 3);
        let entries = columnar.into_entries("org").unwrap();
        assert_eq!(entries.len(), 2);
        for entry in &entries {
            let batch = entry.batch.as_ref().unwrap();
            assert_eq!(batch.num_rows(), 1);
            // both columns are in the request's batch schema, null where a bucket lacks them
            assert_eq!(batch.num_columns(), 3);
        }
    }

    fn bulk_schema() -> Schema {
        let mut fields = logs_schema().fields().to_vec();
        fields.push(Arc::new(Field::new(BULK_ID_COL, DataType::Utf8, true)));
        Schema::new(fields)
    }

    /// A window around now, for records `_bulk` stamps with the current time.
    fn now_range() -> (i64, i64) {
        let now = now_micros();
        (now - 3_600_000_000, now + 3_600_000_000)
    }

    fn without_timestamp(batch: &RecordBatch) -> RecordBatch {
        let mut batch = batch.clone();
        batch.remove_column(batch.schema().index_of(TIMESTAMP_COL_NAME).unwrap());
        batch
    }

    fn assert_bulk_same_as_json_path(
        schema: &Schema,
        line: &str,
        doc_id: Option<&str>,
        range: (i64, i64),
    ) {
        let (expected, json_size, input_bytes) = bulk_json_path(schema, line, doc_id, range);
        let mut columnar = JsonColumnar::for_schema("logs", schema, 3, range, true).unwrap();
        assert!(
            columnar.parse_bulk_line(line.as_bytes(), doc_id),
            "{line} fell back"
        );
        assert_eq!(columnar.input_bytes(), input_bytes, "input bytes of {line}");
        assert_eq!(columnar.take_bulk_ids(), vec![doc_id.map(str::to_string)]);
        let entries = columnar.into_entries("org").unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].data_size, json_size, "json size of {line}");
        let batch = entries[0].batch.as_ref().unwrap();
        if range == RANGE {
            assert_eq!(batch, &expected, "{line}");
        } else {
            // both paths stamp the current time, a few microseconds apart
            assert_eq!(
                without_timestamp(batch),
                without_timestamp(&expected),
                "{line}"
            );
        }
    }

    #[test]
    fn test_bulk_line_matches_the_bulk_json_path() {
        let schema = bulk_schema();
        let lines = [
            format!(r#"{{"_timestamp":{TS},"level":"info","k8s":{{"pod.name":"p-1"}}}}"#),
            format!(r#"{{"_timestamp":"{TS}","Level":"warn","status":-3,"message":null}}"#),
            format!(
                r#"{{"_timestamp":{},"ratio":0.5,"tags":["a",1]}}"#,
                TS / 1_000_000
            ),
            format!(r#"{{"_timestamp":{TS},"_original":"skip me","ok":true}}"#),
            // `_bulk` reads a top-level key that flattens into `_timestamp`
            format!(r#"{{"@timestamp":{TS},"level":"info"}}"#),
            r#"{"level":"info","@timestamp":"2025-09-16T00:00:00Z"}"#.to_string(),
            format!(r#"{{"_Timestamp":"{TS}","level":"a"}}"#),
        ];
        for line in &lines {
            for doc_id in [None, Some("doc-1"), Some(r#"a "quoted" \ id"#)] {
                assert_bulk_same_as_json_path(&schema, line, doc_id, RANGE);
            }
        }
        // `_bulk` stamps a record that has no `_timestamp`
        for line in [
            r#"{"level":"info","bytes":7}"#,
            "{}",
            r#"{"_original":"x"}"#,
            r#"{"@timestamp":null,"level":"info"}"#,
        ] {
            for doc_id in [None, Some("doc-2")] {
                assert_bulk_same_as_json_path(&schema, line, doc_id, now_range());
            }
        }
    }

    #[test]
    fn test_bulk_line_hands_back_what_bulk_must_decide() {
        let schema = bulk_schema();
        let lines = [
            // the record's own `_id` would name its response item
            format!(r#"{{"_timestamp":{TS},"_id":"own"}}"#),
            format!(r#"{{"_timestamp":{TS},"_id":null,"level":"a"}}"#),
            // `_bulk` reads no nested key, and leaves a value that is not a time to the JSON path
            format!(r#"{{"":{{"timestamp":{TS}}},"level":"a"}}"#),
            format!(r#"{{"@timestamp":[{TS}],"level":"a"}}"#),
            r#"{"@timestamp":true,"level":"a"}"#.to_string(),
            format!(r#"{{"@timestamp":{TS},"_timestamp":{TS},"level":"a"}}"#),
            // `_bulk` rejects what it cannot parse
            r#"{"@timestamp":"garbage","level":"a"}"#.to_string(),
            format!(r#"{{"@timestamp":{},"level":"a"}}"#, TS - 7_200_000_000),
            r#"{"_timestamp":null,"level":"a"}"#.to_string(),
            r#"{"_timestamp":{},"level":"a"}"#.to_string(),
            r#"{"_timestamp":true,"level":"a"}"#.to_string(),
            r#"{"_timestamp":0,"level":"a"}"#.to_string(),
            format!(r#"{{"_timestamp":{},"level":"a"}}"#, TS - 7_200_000_000),
            format!(r#"{{"_timestamp":{},"level":"a"}}"#, TS + 7_200_000_000),
            // what `_json` hands back too
            format!(r#"{{"_timestamp":{TS},"new_field":"x"}}"#),
            format!(r#"{{"_timestamp":{TS},"status":"200"}}"#),
            "[1]".to_string(),
            r#""text""#.to_string(),
            format!(r#"{{"_timestamp":{TS}}} x"#),
            format!(r#"{{"_timestamp":{TS},"level":"#),
        ];
        for line in &lines {
            for doc_id in [None, Some("doc-1")] {
                let mut columnar =
                    JsonColumnar::for_schema("logs", &schema, 3, RANGE, true).unwrap();
                assert!(!columnar.parse_bulk_line(line.as_bytes(), doc_id), "{line}");
                assert_eq!(columnar.rows(), 0, "{line}");
                assert!(columnar.take_bulk_ids().is_empty(), "{line}");
                assert_eq!(columnar.input_bytes(), 0, "{line}");
            }
        }
        // invalid UTF-8 is left to the JSON path, which repairs it
        let mut columnar = JsonColumnar::for_schema("logs", &schema, 3, RANGE, true).unwrap();
        let line = [br#"{"_timestamp":1,"level":""#.as_slice(), b"\xff\"}"].concat();
        assert!(!columnar.parse_bulk_line(&line, None));
        // an action `_id` needs a string `_id` column to land in
        let mut columnar =
            JsonColumnar::for_schema("logs", &logs_schema(), 3, RANGE, true).unwrap();
        let line = format!(r#"{{"_timestamp":{TS},"level":"a"}}"#);
        assert!(!columnar.parse_bulk_line(line.as_bytes(), Some("doc-1")));
        assert!(columnar.parse_bulk_line(line.as_bytes(), None));
    }

    #[test]
    fn test_bulk_lines_keep_their_action_ids_in_order() {
        let schema = bulk_schema();
        let mut columnar = JsonColumnar::for_schema("logs", &schema, 3, RANGE, true).unwrap();
        let ok = format!(r#"{{"_timestamp":{TS},"level":"a"}}"#);
        let new_field = format!(r#"{{"_timestamp":{TS},"nope":1}}"#);
        assert!(columnar.parse_bulk_line(ok.as_bytes(), Some("1")));
        assert!(!columnar.parse_bulk_line(new_field.as_bytes(), Some("2")));
        assert!(columnar.parse_bulk_line(ok.as_bytes(), None));
        assert!(columnar.parse_bulk_line(ok.as_bytes(), Some("3")));
        assert_eq!(columnar.rows(), 3);
        assert_eq!(
            columnar.take_bulk_ids(),
            vec![Some("1".to_string()), None, Some("3".to_string())]
        );
    }

    #[test]
    fn test_num_answers_as_serde_json_number() {
        for text in [
            "0",
            "-0",
            "7",
            "-7",
            "-9223372036854775808",
            "9223372036854775807",
            "9223372036854775808",
            "18446744073709551615",
            "18446744073709551616",
            "-9223372036854775809",
            "1.5",
            "-2.5e-3",
            "1E400",
            "12e2",
        ] {
            let expected: json::Number = text.parse().unwrap();
            let mut scanner = SliceScanner::new(text);
            let num = scanner.scan_number().unwrap();
            assert!(scanner.is_eof(), "{text}");
            assert_eq!(num.as_i64(), expected.as_i64(), "{text}");
            assert_eq!(num.as_u64(), expected.as_u64(), "{text}");
            assert_eq!(num.as_f64(), expected.as_f64(), "{text}");
            assert_eq!(num.is_f64(), expected.is_f64(), "{text}");
            assert_eq!(
                num.json_bytes(),
                estimate_json_bytes(&json::Value::Number(expected)),
                "{text}"
            );
        }
    }

    #[test]
    fn test_scan_number_grammar() {
        for ok in ["0", "-0", "12", "1.25", "-1e5", "3E+2", "0.0e-1"] {
            let mut scanner = SliceScanner::new(ok);
            assert!(scanner.scan_number().is_some() && scanner.is_eof(), "{ok}");
        }
        for bad in ["", "-", "01", "-01", "1.", ".5", "1e", "1e+", "abc", "1 "] {
            let mut scanner = SliceScanner::new(bad);
            let whole = scanner.scan_number().is_some() && scanner.is_eof();
            assert!(!whole, "{bad}");
        }
    }

    #[test]
    fn test_columnar_scanner_edge_cases_match_json_path() {
        let schema = logs_schema();
        // Table-driven coverage: numbers, reordered keys, dotted keys, nested objects, arrays,
        // nulls.
        let cases = [
            // Consistent key order exercises the positional field cache across rows.
            format!(
                r#"[{{"_timestamp":{TS},"level":"info","status":200,"bytes":1024,"ratio":0.5,"ok":true}},
                   {{"_timestamp":{TS},"level":"warn","status":-9223372036854775808,"bytes":9223372036854775808,"ratio":-2.5e-3,"ok":false}},
                   {{"_timestamp":{TS},"level":"error","status":9223372036854775807,"bytes":18446744073709551615,"ratio":12e2,"ok":true}}]"#
            ),
            // Reordered keys force positional cache misses and re-learning mid-batch.
            format!(
                r#"[{{"_timestamp":{TS},"level":"a","status":1,"ratio":1.25}},
                   {{"ratio":2.5,"status":2,"level":"b","_timestamp":{TS}}},
                   {{"ratio":3.75,"status":3,"level":"c","_timestamp":{TS}}},
                   {{"level":"d","_timestamp":{TS},"status":0,"ratio":-0.0}}]"#
            ),
            // Dotted top-level keys cached by raw wire bytes, mixed with nested objects and
            // arrays.
            format!(
                r#"[{{"_timestamp":{TS},"k8s.pod.name":"p-1","k8s.labels.app":"api","tags":["x",1]}},
                   {{"_timestamp":{TS},"k8s.pod.name":"p-2","k8s.labels.app":"web","tags":[]}},
                   {{"_timestamp":{TS},"k8s":{{"pod.name":"p-3","labels":{{"app":"worker"}}}},"message":"line\n\t\"esc\""}}]"#
            ),
            // Nulls on known columns, unknown columns, and type widening (int -> uint/float, utf8
            // -> largeutf8).
            format!(
                r#"[{{"_timestamp":{TS},"bytes":7,"ratio":42,"big":"hello","message":null,"unknown_null":null}},
                   {{"_timestamp":{TS},"bytes":18446744073709551615,"ratio":18446744073709551615,"big":"world","status":null}}]"#
            ),
            // Scientific / float timestamps and negative zero.
            format!(
                r#"[{{"_timestamp":{}.5,"status":-0,"ratio":1.50}}]"#,
                TS / 1_000_000
            ),
        ];
        for body in &cases {
            assert_same_as_json_path(&schema, body, 3);
        }

        // Overflow numbers (`i64`/`u64` out of range, `1E400`) and mixed incompatible types fall
        // back cleanly.
        for fallback_body in [
            format!(r#"[{{"_timestamp":{TS},"bytes":18446744073709551616}}]"#),
            format!(r#"[{{"_timestamp":{TS},"status":-9223372036854775809}}]"#),
            format!(r#"[{{"_timestamp":{TS},"ratio":1E400}}]"#),
            format!(r#"[{{"_timestamp":{TS},"status":9223372036854775808}}]"#),
            format!(r#"[{{"_timestamp":{TS},"ok":"true"}}]"#),
            format!(
                r#"[{{"_timestamp":{TS},"tags":[{{"\u0024serde_json::private::RawValue":"1"}}]}}]"#
            ),
            format!(
                r#"[{{"_timestamp":{TS},"k8s":{{"a":{{"b":{{"\u0024serde_json::private::RawValue":"1"}}}}}}}}]"#
            ),
        ] {
            let (unaccepted, columnar) = columnar_path(&schema, &fallback_body, 3);
            assert_eq!(columnar.rows(), 0, "{fallback_body}");
            let expected: Vec<json::Value> = json::from_str(&fallback_body).unwrap();
            assert_eq!(unaccepted, expected, "{fallback_body}");
        }
    }

    #[test]
    fn test_columnar_scanner_enforces_total_container_depth_limit() {
        let schema = logs_schema();
        // Outer `[` + record `{` + 125 nested `[` = 127 containers (exact serde_json max).
        let ok_body = format!(
            r#"[{{"_timestamp":{TS},"tags":{}1{}}}]"#,
            "[".repeat(125),
            "]".repeat(125)
        );
        assert!(json::from_str::<json::Value>(&ok_body).is_ok());
        assert_same_as_json_path(&schema, &ok_body, 3);

        // Outer `[` + record `{` + 126 nested `[` = 128 containers (serde_json limit exceeded).
        let over_body = format!(
            r#"[{{"_timestamp":{TS},"tags":{}1{}}}]"#,
            "[".repeat(126),
            "]".repeat(126)
        );
        assert!(json::from_str::<json::Value>(&over_body).is_err());
        let mut columnar = JsonColumnar::for_schema("logs", &schema, 3, RANGE, true).unwrap();
        assert!(columnar.parse(over_body.as_bytes()).is_none());

        // Single object without outer `[`: `{` + 126 nested `[` = 127 ok, 127 nested `[` = 128 err.
        let single_ok = format!(
            r#"{{"_timestamp":{TS},"tags":{}1{}}}"#,
            "[".repeat(126),
            "]".repeat(126)
        );
        assert!(json::from_str::<json::Value>(&single_ok).is_ok());
        assert_same_as_json_path(&schema, &single_ok, 3);
        let single_over = format!(
            r#"{{"_timestamp":{TS},"tags":{}1{}}}"#,
            "[".repeat(127),
            "]".repeat(127)
        );
        assert!(json::from_str::<json::Value>(&single_over).is_err());
        let mut columnar = JsonColumnar::for_schema("logs", &schema, 3, RANGE, true).unwrap();
        assert!(columnar.parse(single_over.as_bytes()).is_none());

        // Deep object fallback at flatten_level=2 honors the exact same 128 limit.
        let deep_obj = format!("[{}{}1{}]", r#"{"a":"#.repeat(127), "", "}".repeat(127));
        assert!(json::from_str::<json::Value>(&deep_obj).is_err());
        let mut columnar_obj = JsonColumnar::for_schema("logs", &schema, 2, RANGE, true).unwrap();
        assert!(columnar_obj.parse(deep_obj.as_bytes()).is_none());
    }

    #[test]
    fn test_field_cache_skips_oversized_keys() {
        let long_key = "k".repeat(MAX_CACHED_KEY_BYTES + 1);
        let schema = schema(&[
            (long_key.as_str(), DataType::Utf8),
            ("level", DataType::Utf8),
        ]);
        let mut columnar = JsonColumnar::for_schema("logs", &schema, 3, RANGE, false).unwrap();
        let body = format!(
            r#"[{{"_timestamp":{TS},"{long_key}":"v1","level":"info"}},{{"_timestamp":{TS},"{long_key}":"v2","level":"warn"}}]"#
        );
        let mut scanner = SliceScanner::new(&body);
        let mut state = RecordState::new(&mut columnar, true);
        let mut fallback = Vec::new();
        assert!(state.parse_array(&mut scanner, &mut fallback));
        assert!(fallback.is_empty());
        assert!(
            state
                .field_cache
                .iter()
                .all(|c| c.raw_key.len() <= MAX_CACHED_KEY_BYTES)
        );
        assert_eq!(columnar.rows(), 2);
    }
}
