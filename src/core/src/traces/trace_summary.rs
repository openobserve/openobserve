// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

//! Ingest-time per-(trace, hour) mergeable rollup written to `_o2_trace_summary`.

use std::{
    borrow::Cow,
    collections::{BTreeSet, HashMap, HashSet},
    sync::{
        Arc, LazyLock, Mutex, OnceLock,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use arrow_schema::Schema;
use config::{
    get_config,
    memory::{MemoryConsumer, memory_budget},
    meta::{
        gen_ai::LLM_SPAN_MARKER_KEYS,
        model_pricing::COST_STATUS_COLUMN,
        stream::{StreamSettings, StreamType},
        traces::{
            GEN_AI_OPERATION_NAME_COLUMN, GENERATION_GEN_AI_OPERATIONS, TRACE_SUMMARY_STREAM,
        },
    },
    utils::{flatten::format_label_name_cow, json},
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tokio::sync::Notify;

use crate::{
    ingestion::feature_writer::{
        self, FeatureWriter, GrpcTransport, WriteError, WriterToken, WriterTokenError,
        WriterTransport,
    },
    traces::service_graph::v4::writer::max_request_bytes,
};

pub const HOUR_MICROS: i64 = 3_600_000_000;
pub const FIRST_INPUT_PREVIEW_MAX_CHARS: usize = 400;
/// Grace window so queries over closed hours never race an in-flight 2s coalescing flush.
pub const ROLLUP_FLUSH_SETTLE_US: i64 = 10_000_000;

const FLUSH_INTERVAL: Duration = Duration::from_secs(2);
const FLUSH_HIGH_WATER_NUM: usize = 3;
const FLUSH_HIGH_WATER_DEN: usize = 4;
const MAX_TRACKED_DROP_STREAMS: usize = 1024;
const INDEXED_LOOKUP_FIELDS: [&str; 4] = [
    "source_stream",
    "trace_id",
    "gen_ai_conversation_id",
    "llm_session_id",
];
const QUALIFYING_SESSION_COLUMNS: &[&str] = super::session::SESSION_ID_COLUMNS;
const MODEL_COLUMNS: [&str; 4] = [
    "gen_ai_response_model",
    "gen_ai_request_model",
    "llm_model_name",
    "gen_ai_model_name",
];
const LEGACY_LLM_MARKER_KEYS: [&str; 7] = [
    "llm_usage_tokens_input",
    "llm_usage_tokens_output",
    "llm_usage_tokens_total",
    "llm_usage_cost_total",
    "llm_model_name",
    "llm_input",
    "llm_output",
];

static QUALIFYING_EXACT_KEYS: LazyLock<HashSet<String>> = LazyLock::new(|| {
    let mut keys: HashSet<String> = QUALIFYING_SESSION_COLUMNS
        .iter()
        .chain(LEGACY_LLM_MARKER_KEYS.iter())
        .chain(LLM_SPAN_MARKER_KEYS.iter())
        .map(|k| (*k).to_string())
        .collect();
    for key in LLM_SPAN_MARKER_KEYS {
        if key.contains('.') {
            keys.insert(format_label_name_cow(key).into_owned());
        }
    }
    keys
});

static BUFFER: LazyLock<Arc<TraceSummaryBuffer>> = LazyLock::new(|| {
    Arc::new(TraceSummaryBuffer::new(
        memory_budget().quota(MemoryConsumer::TraceSummaryBuffer),
    ))
});
static FLUSHER_STARTED: OnceLock<()> = OnceLock::new();
static DRAINING: OnceLock<()> = OnceLock::new();
static TRACE_WRITES: tokio::sync::RwLock<()> = tokio::sync::RwLock::const_new(());

/// One mergeable partial hourly rollup row for `(source_stream, trace_id, hour_bucket_us)`.
/// Set-valued text columns hold JSON arrays parsed in Rust; SQL never reads them as JSON.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct TraceSummaryRow {
    #[serde(rename = "_timestamp")]
    pub timestamp: i64,
    pub hour_bucket_us: i64,
    pub source_stream: String,
    pub trace_id: String,
    pub gen_ai_conversation_id: String,
    pub session_id: String,
    pub dotted_conversation_id: String,
    pub llm_session_id: String,
    pub user_ids: String,
    pub llm_user_ids: String,
    pub user_id_min: String,
    pub llm_user_id_min: String,
    pub first_agent_ts_ns: i64,
    pub gen_ai_agent_name: String,
    pub first_input_ts_ns: i64,
    pub first_input_preview: String,
    pub first_msg_agent_name: String,
    pub gen_ai_agent_version: String,
    pub service_name: String,
    pub span_count: i64,
    pub llm_span_count: i64,
    pub error_count: i64,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub total_tokens: i64,
    pub llm_total_tokens: i64,
    pub cost: f64,
    pub cache_read_input_tokens: i64,
    pub cache_creation_input_tokens: i64,
    pub cost_cache_read_input: f64,
    pub cost_cache_creation_input: f64,
    pub cost_estimated_without_cache: f64,
    pub cost_cache_read_savings: f64,
    pub cost_net_cache_impact: f64,
    pub agent_input_tokens: i64,
    pub agent_output_tokens: i64,
    pub agent_total_tokens: i64,
    pub agent_cost: f64,
    pub agent_cache_read_input_tokens: i64,
    pub agent_cache_creation_input_tokens: i64,
    pub agent_cost_cache_read_input: f64,
    pub agent_cost_cache_creation_input: f64,
    pub agent_cost_estimated_without_cache: f64,
    pub agent_cost_cache_read_savings: f64,
    pub agent_cost_net_cache_impact: f64,
    pub unpriced_total_tokens: i64,
    pub unpriced_io_tokens: i64,
    pub unpriced_models: String,
    pub start_min_us: i64,
    pub end_max_us: i64,
    pub last_event_us: i64,
    pub models: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ttft_min_s: Option<f64>,
}

impl TraceSummaryRow {
    /// Commutatively merges another partial row for the same `(source_stream, trace_id, hour)`.
    pub fn merge_from(&mut self, other: Self) {
        self.merge_usage_totals(&other);
        self.timestamp = self.timestamp.min(other.timestamp);
        max_non_empty(
            &mut self.gen_ai_conversation_id,
            &other.gen_ai_conversation_id,
        );
        max_non_empty(&mut self.session_id, &other.session_id);
        max_non_empty(
            &mut self.dotted_conversation_id,
            &other.dotted_conversation_id,
        );
        max_non_empty(&mut self.llm_session_id, &other.llm_session_id);
        merge_json_set(&mut self.user_ids, &other.user_ids);
        merge_json_set(&mut self.llm_user_ids, &other.llm_user_ids);
        min_non_empty(&mut self.user_id_min, &other.user_id_min);
        min_non_empty(&mut self.llm_user_id_min, &other.llm_user_id_min);
        max_non_empty(&mut self.gen_ai_agent_version, &other.gen_ai_agent_version);
        max_non_empty(&mut self.service_name, &other.service_name);
        merge_json_set(&mut self.models, &other.models);
        self.span_count = self.span_count.saturating_add(other.span_count);
        self.llm_span_count = self.llm_span_count.saturating_add(other.llm_span_count);
        self.error_count = self.error_count.saturating_add(other.error_count);
        self.start_min_us = self.start_min_us.min(other.start_min_us);
        self.end_max_us = self.end_max_us.max(other.end_max_us);
        self.last_event_us = self.last_event_us.max(other.last_event_us);
        self.ttft_min_s = min_opt_f64(self.ttft_min_s, other.ttft_min_s);
        update_earliest_text(
            &mut self.first_agent_ts_ns,
            &mut self.gen_ai_agent_name,
            other.first_agent_ts_ns,
            other.gen_ai_agent_name,
        );
        self.merge_first_message(
            other.first_input_ts_ns,
            other.first_input_preview,
            other.first_msg_agent_name,
        );
    }

    /// The earliest message span wins even with an empty preview, matching raw `FIRST_VALUE`.
    fn merge_first_message(&mut self, ts_ns: i64, preview: String, agent: String) {
        if ts_ns <= 0 {
            return;
        }
        let replace = self.first_input_ts_ns <= 0
            || ts_ns < self.first_input_ts_ns
            || (ts_ns == self.first_input_ts_ns
                && (preview.as_str(), agent.as_str())
                    < (
                        self.first_input_preview.as_str(),
                        self.first_msg_agent_name.as_str(),
                    ));
        if replace {
            self.first_input_ts_ns = ts_ns;
            self.first_input_preview = preview;
            self.first_msg_agent_name = agent;
        }
    }

    fn merge_usage_totals(&mut self, other: &Self) {
        self.input_tokens = self.input_tokens.saturating_add(other.input_tokens);
        self.output_tokens = self.output_tokens.saturating_add(other.output_tokens);
        self.total_tokens = self.total_tokens.saturating_add(other.total_tokens);
        self.llm_total_tokens = self.llm_total_tokens.saturating_add(other.llm_total_tokens);
        self.cost += other.cost;
        self.cache_read_input_tokens = self
            .cache_read_input_tokens
            .saturating_add(other.cache_read_input_tokens);
        self.cache_creation_input_tokens = self
            .cache_creation_input_tokens
            .saturating_add(other.cache_creation_input_tokens);
        self.cost_cache_read_input += other.cost_cache_read_input;
        self.cost_cache_creation_input += other.cost_cache_creation_input;
        self.cost_estimated_without_cache += other.cost_estimated_without_cache;
        self.cost_cache_read_savings += other.cost_cache_read_savings;
        self.cost_net_cache_impact += other.cost_net_cache_impact;
        self.agent_input_tokens = self
            .agent_input_tokens
            .saturating_add(other.agent_input_tokens);
        self.agent_output_tokens = self
            .agent_output_tokens
            .saturating_add(other.agent_output_tokens);
        self.agent_total_tokens = self
            .agent_total_tokens
            .saturating_add(other.agent_total_tokens);
        self.agent_cost += other.agent_cost;
        self.agent_cache_read_input_tokens = self
            .agent_cache_read_input_tokens
            .saturating_add(other.agent_cache_read_input_tokens);
        self.agent_cache_creation_input_tokens = self
            .agent_cache_creation_input_tokens
            .saturating_add(other.agent_cache_creation_input_tokens);
        self.agent_cost_cache_read_input += other.agent_cost_cache_read_input;
        self.agent_cost_cache_creation_input += other.agent_cost_cache_creation_input;
        self.agent_cost_estimated_without_cache += other.agent_cost_estimated_without_cache;
        self.agent_cost_cache_read_savings += other.agent_cost_cache_read_savings;
        self.agent_cost_net_cache_impact += other.agent_cost_net_cache_impact;
        self.unpriced_total_tokens = self
            .unpriced_total_tokens
            .saturating_add(other.unpriced_total_tokens);
        self.unpriced_io_tokens = self
            .unpriced_io_tokens
            .saturating_add(other.unpriced_io_tokens);
        merge_json_set(&mut self.unpriced_models, &other.unpriced_models);
    }

    fn estimated_bytes(&self) -> usize {
        std::mem::size_of::<Self>()
            + self.source_stream.capacity()
            + self.trace_id.capacity()
            + self.gen_ai_conversation_id.capacity()
            + self.session_id.capacity()
            + self.dotted_conversation_id.capacity()
            + self.llm_session_id.capacity()
            + self.user_ids.capacity()
            + self.llm_user_ids.capacity()
            + self.user_id_min.capacity()
            + self.llm_user_id_min.capacity()
            + self.gen_ai_agent_name.capacity()
            + self.first_input_preview.capacity()
            + self.first_msg_agent_name.capacity()
            + self.gen_ai_agent_version.capacity()
            + self.service_name.capacity()
            + self.unpriced_models.capacity()
            + self.models.capacity()
    }

    fn drop_window(&self) -> (i64, i64) {
        (
            self.hour_bucket_us,
            self.hour_bucket_us.saturating_add(HOUR_MICROS - 1),
        )
    }
}

/// Failure modes when persisting `_o2_trace_summary` rows via the feature writer.
#[derive(Debug, thiserror::Error)]
pub enum TraceSummaryWriteError {
    #[error("trace summary writer token error: {0}")]
    Token(#[from] WriterTokenError),
    #[error("trace summary write error: {0}")]
    Write(#[from] WriteError),
    #[error("trace summary serialization error: {0}")]
    Serialize(String),
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct BufferKey {
    source_stream: String,
    trace_id: String,
    hour_bucket_us: i64,
}

impl BufferKey {
    fn estimated_bytes(&self) -> usize {
        std::mem::size_of::<Self>() + self.source_stream.capacity() + self.trace_id.capacity()
    }
}

#[derive(Clone, Copy, Debug)]
struct DropWindow {
    min_ts_us: i64,
    max_ts_us: i64,
}

impl DropWindow {
    fn widen(&mut self, lo: i64, hi: i64) {
        self.min_ts_us = self.min_ts_us.min(lo);
        self.max_ts_us = self.max_ts_us.max(hi);
    }

    fn overlaps(self, start_time: i64, end_time: i64) -> bool {
        self.min_ts_us < end_time && self.max_ts_us >= start_time
    }
}

#[derive(Default)]
struct DropTracker {
    by_stream: HashMap<(String, String), DropWindow>,
    overflow: Option<DropWindow>,
}

impl DropTracker {
    fn record(&mut self, org_id: &str, source_stream: &str, (lo, hi): (i64, i64)) {
        let key = (org_id.to_string(), source_stream.to_string());
        if let Some(window) = self.by_stream.get_mut(&key) {
            window.widen(lo, hi);
            return;
        }
        let window = DropWindow {
            min_ts_us: lo,
            max_ts_us: hi,
        };
        if self.by_stream.len() < MAX_TRACKED_DROP_STREAMS {
            self.by_stream.insert(key, window);
            return;
        }
        match &mut self.overflow {
            Some(existing) => existing.widen(lo, hi),
            None => self.overflow = Some(window),
        }
    }

    fn overlaps(&self, org_id: &str, source_stream: &str, start_time: i64, end_time: i64) -> bool {
        if self
            .overflow
            .is_some_and(|w| w.overlaps(start_time, end_time))
        {
            return true;
        }
        self.by_stream
            .get(&(org_id.to_string(), source_stream.to_string()))
            .is_some_and(|w| w.overlaps(start_time, end_time))
    }
}

#[derive(Default)]
struct BufferState {
    by_org: HashMap<String, HashMap<BufferKey, TraceSummaryRow>>,
    buffered_bytes: usize,
    inflight_bytes: usize,
    drops: DropTracker,
}

impl BufferState {
    fn total_bytes(&self) -> usize {
        self.buffered_bytes.saturating_add(self.inflight_bytes)
    }

    fn admit_row(&mut self, quota: usize, org_id: &str, row: TraceSummaryRow) -> bool {
        let key = BufferKey {
            source_stream: row.source_stream.clone(),
            trace_id: row.trace_id.clone(),
            hour_bucket_us: row.hour_bucket_us,
        };
        let (candidate, previous, key_bytes) =
            match self.by_org.get(org_id).and_then(|rows| rows.get(&key)) {
                Some(existing) => {
                    // Set unions can grow capacity beyond the incoming row's size.
                    let mut merged = existing.clone();
                    merged.merge_from(row);
                    (merged, existing.estimated_bytes(), 0)
                }
                None => (row, 0, key.estimated_bytes()),
            };
        let buffered = self
            .buffered_bytes
            .saturating_sub(previous)
            .saturating_add(candidate.estimated_bytes())
            .saturating_add(key_bytes);
        if buffered.saturating_add(self.inflight_bytes) > quota {
            self.drops
                .record(org_id, &candidate.source_stream, candidate.drop_window());
            return false;
        }
        self.by_org
            .entry(org_id.to_owned())
            .or_default()
            .insert(key, candidate);
        self.buffered_bytes = buffered;
        true
    }
}

struct InflightBytesGuard<'a> {
    buffer: &'a TraceSummaryBuffer,
    bytes: usize,
}

impl Drop for InflightBytesGuard<'_> {
    fn drop(&mut self) {
        if self.bytes == 0 {
            return;
        }
        let mut state = self.buffer.lock_state();
        state.inflight_bytes = state.inflight_bytes.saturating_sub(self.bytes);
        self.buffer
            .used_bytes
            .store(state.total_bytes(), Ordering::Release);
    }
}

struct TraceSummaryBuffer {
    quota: usize,
    used_bytes: AtomicUsize,
    state: Mutex<BufferState>,
    flush_notify: Notify,
    flush_lock: tokio::sync::Mutex<()>,
}

impl TraceSummaryBuffer {
    fn new(quota: usize) -> Self {
        Self {
            quota,
            used_bytes: AtomicUsize::new(0),
            state: Mutex::new(BufferState::default()),
            flush_notify: Notify::new(),
            flush_lock: tokio::sync::Mutex::new(()),
        }
    }

    fn lock_state(&self) -> std::sync::MutexGuard<'_, BufferState> {
        self.state.lock().unwrap_or_else(|err| err.into_inner())
    }

    fn used_bytes(&self) -> usize {
        self.used_bytes.load(Ordering::Acquire)
    }

    fn can_admit(&self) -> bool {
        self.quota > 0 && self.used_bytes() < self.quota
    }

    fn record_drop(&self, org_id: &str, source_stream: &str, window: (i64, i64)) {
        self.lock_state()
            .drops
            .record(org_id, source_stream, window);
    }

    fn has_drop_overlapping(
        &self,
        org_id: &str,
        source_stream: &str,
        start_time: i64,
        end_time: i64,
    ) -> bool {
        self.lock_state()
            .drops
            .overlaps(org_id, source_stream, start_time, end_time)
    }

    fn enqueue(&self, org_id: &str, rows: Vec<TraceSummaryRow>) -> usize {
        if rows.is_empty() {
            return 0;
        }
        let mut dropped = 0usize;
        let should_notify = {
            let mut guard = self.lock_state();
            let state = &mut *guard;
            for row in rows {
                if !state.admit_row(self.quota, org_id, row) {
                    dropped += 1;
                }
            }
            let total = state.total_bytes();
            self.used_bytes.store(total, Ordering::Release);
            dropped > 0
                || total.saturating_mul(FLUSH_HIGH_WATER_DEN)
                    >= self.quota.saturating_mul(FLUSH_HIGH_WATER_NUM)
        };
        if dropped > 0 {
            log::warn!(
                "[trace_summary] dropped {dropped} rollup rows for org={org_id}: buffer quota ({} B) full",
                self.quota
            );
        }
        if should_notify {
            self.flush_notify.notify_one();
        }
        dropped
    }

    fn take_pending(&self) -> (Vec<(String, Vec<TraceSummaryRow>)>, InflightBytesGuard<'_>) {
        let mut state = self.lock_state();
        let taken_bytes = state.buffered_bytes;
        state.buffered_bytes = 0;
        state.inflight_bytes = state.inflight_bytes.saturating_add(taken_bytes);
        let by_org = std::mem::take(&mut state.by_org);
        self.used_bytes
            .store(state.total_bytes(), Ordering::Release);
        drop(state);

        let batches = by_org
            .into_iter()
            .filter_map(|(org_id, map)| {
                let mut rows: Vec<TraceSummaryRow> = map.into_values().collect();
                if rows.is_empty() {
                    return None;
                }
                rows.sort_unstable_by(|a, b| {
                    a.timestamp
                        .cmp(&b.timestamp)
                        .then_with(|| a.source_stream.cmp(&b.source_stream))
                        .then_with(|| a.trace_id.cmp(&b.trace_id))
                });
                Some((org_id, rows))
            })
            .collect();
        (
            batches,
            InflightBytesGuard {
                buffer: self,
                bytes: taken_bytes,
            },
        )
    }

    /// Serialized by `flush_lock` so a shutdown drain waits for an in-flight periodic flush.
    async fn flush_once(&self, transport: &dyn WriterTransport) {
        let _flush = self.flush_lock.lock().await;
        let (batches, _guard) = self.take_pending();
        for (org_id, rows) in batches {
            let token = match feature_writer::token(FeatureWriter::TraceSummary, &org_id).await {
                Ok(token) => token,
                Err(err) => {
                    log::warn!(
                        "[trace_summary] failed to get writer token for org={org_id} ({} rows): {err}",
                        rows.len()
                    );
                    self.record_rows_dropped(&org_id, &rows);
                    continue;
                }
            };
            if let Err((failed_from, err)) =
                write_rows_streaming(transport, &token, &rows, max_request_bytes(), Some(self))
                    .await
            {
                log::warn!(
                    "[trace_summary] failed to write {} rollup rows for org={org_id}: {err}",
                    rows.len().saturating_sub(failed_from)
                );
                self.record_rows_dropped(&org_id, &rows[failed_from..]);
            }
        }
    }

    fn record_rows_dropped(&self, org_id: &str, rows: &[TraceSummaryRow]) {
        if rows.is_empty() {
            return;
        }
        let mut state = self.lock_state();
        for row in rows {
            state
                .drops
                .record(org_id, &row.source_stream, row.drop_window());
        }
    }
}

struct BucketAcc {
    row: TraceSummaryRow,
    user_ids: BTreeSet<String>,
    llm_user_ids: BTreeSet<String>,
    unpriced_models: BTreeSet<String>,
    models: BTreeSet<String>,
}

impl BucketAcc {
    fn new(
        ts_us: i64,
        hour_bucket_us: i64,
        source_stream: &str,
        trace_id: &str,
        start_us: i64,
    ) -> Self {
        Self {
            row: TraceSummaryRow {
                timestamp: ts_us,
                hour_bucket_us,
                source_stream: source_stream.to_string(),
                trace_id: trace_id.to_string(),
                start_min_us: start_us,
                ..Default::default()
            },
            user_ids: BTreeSet::new(),
            llm_user_ids: BTreeSet::new(),
            unpriced_models: BTreeSet::new(),
            models: BTreeSet::new(),
        }
    }

    fn absorb_span(&mut self, record: &Map<String, Value>, ts_us: i64, times: SpanTimes) {
        self.absorb_identity(record, times.start_ns);
        self.absorb_usage(record);
        self.absorb_unpriced(record);
        self.absorb_first_message(record, times.start_ns);
        if let Some(model) = extract_model(record)
            && !self.models.contains(model)
        {
            self.models.insert(model.to_string());
        }
        let row = &mut self.row;
        row.timestamp = row.timestamp.min(ts_us);
        row.span_count += 1;
        if is_llm_call_span(record) {
            row.llm_span_count += 1;
        }
        if raw_non_empty_str_field(record, "span_status") == Some("ERROR") {
            row.error_count += 1;
        }
        row.start_min_us = row.start_min_us.min(times.start_us);
        row.end_max_us = row.end_max_us.max(times.end_us);
        row.last_event_us = row.last_event_us.max(times.end_us);
        if let Some(ttft_s) = extract_ttft_seconds(record, times) {
            row.ttft_min_s = min_opt_f64(row.ttft_min_s, Some(ttft_s));
        }
    }

    fn absorb_identity(&mut self, record: &Map<String, Value>, start_ns: i64) {
        let row = &mut self.row;
        if let Some(v) = id_field(record, "gen_ai_conversation_id") {
            max_non_empty(&mut row.gen_ai_conversation_id, &v);
        }
        if let Some(v) = id_field(record, "session_id") {
            max_non_empty(&mut row.session_id, &v);
        }
        if let Some(v) = id_field(record, "gen_ai.conversation.id") {
            max_non_empty(&mut row.dotted_conversation_id, &v);
        }
        if let Some(v) = id_field(record, "llm_session_id") {
            max_non_empty(&mut row.llm_session_id, &v);
        }
        if let Some(uid) = id_field(record, "user_id") {
            min_non_empty(&mut row.user_id_min, &uid);
            if !self.user_ids.contains(uid.as_ref()) {
                self.user_ids.insert(uid.into_owned());
            }
        }
        if let Some(uid) = id_field(record, "llm_user_id") {
            min_non_empty(&mut row.llm_user_id_min, &uid);
            if !self.llm_user_ids.contains(uid.as_ref()) {
                self.llm_user_ids.insert(uid.into_owned());
            }
        }
        if let Some(agent) = raw_non_empty_str_field(record, "gen_ai_agent_name") {
            update_earliest_text(
                &mut row.first_agent_ts_ns,
                &mut row.gen_ai_agent_name,
                start_ns,
                agent.to_string(),
            );
        }
        if let Some(ver) = raw_non_empty_str_field(record, "gen_ai_agent_version") {
            max_non_empty(&mut row.gen_ai_agent_version, ver);
        }
        if let Some(svc) = raw_non_empty_str_field(record, "service_name") {
            max_non_empty(&mut row.service_name, svc);
        }
    }

    /// Parses messages only when this span can become the earliest message span of the bucket.
    fn absorb_first_message(&mut self, record: &Map<String, Value>, start_ns: i64) {
        if !has_non_empty_input_messages(record) {
            return;
        }
        let row = &mut self.row;
        if row.first_input_ts_ns > 0 && start_ns > row.first_input_ts_ns {
            return;
        }
        let preview = extract_input_preview(record).unwrap_or_default();
        let agent = raw_non_empty_str_field(record, "gen_ai_agent_name")
            .unwrap_or_default()
            .to_string();
        row.merge_first_message(start_ns, preview, agent);
    }

    fn absorb_usage(&mut self, record: &Map<String, Value>) {
        self.row.llm_total_tokens = self
            .row
            .llm_total_tokens
            .saturating_add(opt_i64(record, "llm_usage_tokens_total").unwrap_or(0));
        let kind = usage_kind(record);
        if kind == UsageKind::Ignore {
            return;
        }
        let usage = SpanUsage::from_record(record);
        let row = &mut self.row;
        let (tokens, costs) = match kind {
            UsageKind::Generation => (
                [
                    &mut row.input_tokens,
                    &mut row.output_tokens,
                    &mut row.total_tokens,
                    &mut row.cache_read_input_tokens,
                    &mut row.cache_creation_input_tokens,
                ],
                [
                    &mut row.cost,
                    &mut row.cost_cache_read_input,
                    &mut row.cost_cache_creation_input,
                    &mut row.cost_estimated_without_cache,
                    &mut row.cost_cache_read_savings,
                    &mut row.cost_net_cache_impact,
                ],
            ),
            UsageKind::InvokeAgent | UsageKind::Ignore => (
                [
                    &mut row.agent_input_tokens,
                    &mut row.agent_output_tokens,
                    &mut row.agent_total_tokens,
                    &mut row.agent_cache_read_input_tokens,
                    &mut row.agent_cache_creation_input_tokens,
                ],
                [
                    &mut row.agent_cost,
                    &mut row.agent_cost_cache_read_input,
                    &mut row.agent_cost_cache_creation_input,
                    &mut row.agent_cost_estimated_without_cache,
                    &mut row.agent_cost_cache_read_savings,
                    &mut row.agent_cost_net_cache_impact,
                ],
            ),
        };
        for (slot, value) in tokens.into_iter().zip(usage.tokens) {
            *slot = slot.saturating_add(value);
        }
        for (slot, value) in costs.into_iter().zip(usage.costs) {
            *slot += value;
        }
    }

    fn absorb_unpriced(&mut self, record: &Map<String, Value>) {
        if raw_non_empty_str_field(record, COST_STATUS_COLUMN) != Some("unpriced") {
            return;
        }
        let total = opt_i64(record, "gen_ai_usage_total_tokens").unwrap_or(0);
        let io = opt_i64(record, "gen_ai_usage_input_tokens")
            .unwrap_or(0)
            .saturating_add(opt_i64(record, "gen_ai_usage_output_tokens").unwrap_or(0));
        let row = &mut self.row;
        row.unpriced_total_tokens = row.unpriced_total_tokens.saturating_add(total);
        row.unpriced_io_tokens = row.unpriced_io_tokens.saturating_add(io);
        if let Some(model) = raw_non_empty_str_field(record, "gen_ai_response_model")
            && !self.unpriced_models.contains(model)
        {
            self.unpriced_models.insert(model.to_string());
        }
    }

    fn finish(self) -> TraceSummaryRow {
        let mut row = self.row;
        row.user_ids = json_set(&self.user_ids);
        row.llm_user_ids = json_set(&self.llm_user_ids);
        row.unpriced_models = json_set(&self.unpriced_models);
        row.models = json_set(&self.models);
        row
    }
}

/// Per-span usage in `[input, output, total, cache_read, cache_creation]` and cost order.
struct SpanUsage {
    tokens: [i64; 5],
    costs: [f64; 6],
}

impl SpanUsage {
    /// Total tokens come only from the total column; raw SQL never derives them from input+output.
    fn from_record(record: &Map<String, Value>) -> Self {
        let token = |primary: &str, legacy: &str| {
            opt_i64(record, primary)
                .or_else(|| opt_i64(record, legacy))
                .unwrap_or(0)
        };
        let cost = |key: &str| opt_finite_f64(record, key).unwrap_or(0.0);
        Self {
            tokens: [
                token("gen_ai_usage_input_tokens", "llm_usage_tokens_input"),
                token("gen_ai_usage_output_tokens", "llm_usage_tokens_output"),
                opt_i64(record, "gen_ai_usage_total_tokens").unwrap_or(0),
                opt_i64(record, "gen_ai_usage_cache_read_input_tokens").unwrap_or(0),
                opt_i64(record, "gen_ai_usage_cache_creation_input_tokens").unwrap_or(0),
            ],
            costs: [
                opt_finite_f64(record, "gen_ai_usage_cost")
                    .or_else(|| opt_finite_f64(record, "llm_usage_cost_total"))
                    .unwrap_or(0.0),
                cost("gen_ai_usage_cost_cache_read_input"),
                cost("gen_ai_usage_cost_cache_creation_input"),
                cost("gen_ai_usage_cost_estimated_without_cache"),
                cost("gen_ai_usage_cost_cache_read_savings"),
                cost("gen_ai_usage_cost_net_cache_impact"),
            ],
        }
    }
}

/// Missing ends must sort with raw COALESCE(max(end_time), 0).
#[derive(Clone, Copy, Debug)]
struct SpanTimes {
    start_ns: i64,
    start_us: i64,
    end_us: i64,
    duration_us: i64,
}

impl SpanTimes {
    fn from_record(fallback_ts_us: i64, record: &Map<String, Value>) -> Self {
        // FIRST_VALUE orders by the original span start, including sub-microsecond differences.
        let start_ns = opt_i64(record, "start_time")
            .filter(|&v| v > 0)
            .unwrap_or_else(|| fallback_ts_us.saturating_mul(1_000));
        let start_us = start_ns.div_euclid(1_000);
        let end_us = positive_ns_as_us(record, "end_time").unwrap_or(0);
        let duration_us = record
            .get("duration")
            .filter(|v| !v.is_null())
            .map(json::get_int_value)
            .filter(|&v| v > 0)
            .unwrap_or_else(|| end_us.saturating_sub(start_us).max(0));
        Self {
            start_ns,
            start_us,
            end_us,
            duration_us,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum UsageKind {
    Generation,
    InvokeAgent,
    Ignore,
}

/// Floors a microsecond timestamp to the start of its UTC hour bucket.
pub fn hour_start_us(ts_us: i64) -> i64 {
    ts_us - ts_us.rem_euclid(HOUR_MICROS)
}

/// Batch-level fast path so pure APM trace schemas skip all per-span rollup work in O(|fields|).
pub fn schema_has_qualifying_field(schema: &Schema) -> bool {
    schema
        .fields()
        .iter()
        .any(|field| is_qualifying_key(field.name()))
}

pub fn can_admit() -> bool {
    BUFFER.can_admit()
}

pub fn buffer_used_bytes() -> usize {
    BUFFER.used_bytes()
}

/// Records the exact hour range of a batch rejected before aggregation.
pub fn record_batch_drop(org_id: &str, source_stream: &str, spans: &[(i64, Map<String, Value>)]) {
    let Some(window) = batch_drop_window(spans) else {
        return;
    };
    BUFFER.record_drop(org_id, source_stream, window);
}

pub fn has_drop_overlapping(
    org_id: &str,
    source_stream: &str,
    start_time: i64,
    end_time: i64,
) -> bool {
    BUFFER.has_drop_overlapping(org_id, source_stream, start_time, end_time)
}

/// Seeds lookup indexes and never lowers retention below the longest-retained source stream.
pub fn seed_stream_settings(settings: &mut StreamSettings, target_retention_days: i64) -> bool {
    let before = settings.clone();
    for field in INDEXED_LOOKUP_FIELDS {
        if !settings.bloom_filter_fields.iter().any(|f| f == field) {
            settings.bloom_filter_fields.push(field.to_string());
        }
        if !settings.index_fields.iter().any(|f| f == field) {
            settings.index_fields.push(field.to_string());
        }
    }
    settings.enable_distinct_fields = false;
    settings.data_retention = settings.data_retention.max(target_retention_days);
    *settings != before
}

/// Aggregates qualifying LLM/session traces into one mergeable row per `(stream, trace, hour)`.
/// With `include_unmarked_error_deltas`, unmarked ERROR spans of other-batch traces are kept.
pub fn aggregate_trace_summary_rows(
    source_stream: &str,
    spans: &[(i64, Map<String, Value>)],
    include_unmarked_error_deltas: bool,
) -> Vec<TraceSummaryRow> {
    let mut qualifying_traces: HashSet<&str> = HashSet::new();
    let mut error_only_traces: HashSet<&str> = HashSet::new();
    for (_, record) in spans {
        let Some(trace_id) = raw_non_empty_str_field(record, "trace_id") else {
            continue;
        };
        if qualifying_traces.contains(trace_id) {
            continue;
        }
        if is_qualifying_span(record) {
            qualifying_traces.insert(trace_id);
        } else if include_unmarked_error_deltas && is_error_span(record) {
            error_only_traces.insert(trace_id);
        }
    }
    if qualifying_traces.is_empty() && error_only_traces.is_empty() {
        return Vec::new();
    }

    let mut buckets: HashMap<(&str, i64), BucketAcc> = HashMap::new();
    for (ts_us, record) in spans {
        let Some(trace_id) = raw_non_empty_str_field(record, "trace_id") else {
            continue;
        };
        let keep = qualifying_traces.contains(trace_id)
            || (error_only_traces.contains(trace_id) && is_error_span(record));
        if !keep {
            continue;
        }
        let times = SpanTimes::from_record(*ts_us, record);
        let hour_bucket = hour_start_us(*ts_us);
        buckets
            .entry((trace_id, hour_bucket))
            .or_insert_with(|| {
                BucketAcc::new(*ts_us, hour_bucket, source_stream, trace_id, times.start_us)
            })
            .absorb_span(record, *ts_us, times);
    }

    let mut rows: Vec<TraceSummaryRow> = buckets.into_values().map(BucketAcc::finish).collect();
    rows.sort_unstable_by(|a, b| {
        a.timestamp
            .cmp(&b.timestamp)
            .then_with(|| a.trace_id.cmp(&b.trace_id))
    });
    rows
}

/// Enqueues rollup rows into the node's coalescing buffer; never blocks or fails trace ingest.
pub fn enqueue(org_id: &str, rows: Vec<TraceSummaryRow>) {
    if rows.is_empty() {
        return;
    }
    ensure_flusher_started();
    BUFFER.enqueue(org_id, rows);
}

pub(super) async fn admit_trace_write()
-> std::io::Result<Option<tokio::sync::RwLockReadGuard<'static, ()>>> {
    if !get_config().common.trace_summary_enabled {
        return Ok(None);
    }
    let guard = TRACE_WRITES.read().await;
    if DRAINING.get().is_some() {
        return Err(std::io::Error::other(infra::errors::Error::ResourceError(
            "Trace ingestion is shutting down".to_string(),
        )));
    }
    Ok(Some(guard))
}

/// Shutdown must close trace intake while the gRPC log writer can still accept summaries.
pub async fn flush_all() {
    if !get_config().common.trace_summary_enabled || DRAINING.set(()).is_err() {
        return;
    }
    let drain = async {
        drop(TRACE_WRITES.write().await);
        while BUFFER.used_bytes() > 0 {
            BUFFER.flush_once(&GrpcTransport).await;
        }
    };
    if tokio::time::timeout(Duration::from_secs(5), drain)
        .await
        .is_err()
    {
        log::warn!("[trace_summary] shutdown drain timed out after 5s");
    }
}

/// Writes rollup rows via `FeatureWriter::TraceSummary` using the org's ingestion token.
pub async fn write_rows(
    transport: &dyn WriterTransport,
    org_id: &str,
    rows: &[TraceSummaryRow],
) -> Result<(), TraceSummaryWriteError> {
    if rows.is_empty() {
        return Ok(());
    }
    let token = feature_writer::token(FeatureWriter::TraceSummary, org_id).await?;
    write_rows_with_token(transport, &token, rows).await
}

/// Sends directly serialized rollup chunks with a caller-supplied org writer token.
pub async fn write_rows_with_token(
    transport: &dyn WriterTransport,
    token: &WriterToken,
    rows: &[TraceSummaryRow],
) -> Result<(), TraceSummaryWriteError> {
    write_rows_streaming(transport, token, rows, max_request_bytes(), None)
        .await
        .map_err(|(_, err)| err)
}

fn ensure_flusher_started() {
    if FLUSHER_STARTED.get().is_some() {
        return;
    }
    if let Ok(handle) = tokio::runtime::Handle::try_current()
        && FLUSHER_STARTED.set(()).is_ok()
    {
        let buffer = Arc::clone(&BUFFER);
        handle.spawn(async move {
            loop {
                tokio::select! {
                    _ = tokio::time::sleep(FLUSH_INTERVAL) => {}
                    _ = buffer.flush_notify.notified() => {}
                }
                buffer.flush_once(&GrpcTransport).await;
            }
        });
    }
}

/// Builds and sends one gRPC-sized chunk at a time so only one serialized chunk is ever held.
async fn write_rows_streaming(
    transport: &dyn WriterTransport,
    token: &WriterToken,
    rows: &[TraceSummaryRow],
    limit: usize,
    buffer: Option<&TraceSummaryBuffer>,
) -> Result<(), (usize, TraceSummaryWriteError)> {
    let mut oversized_error = None;
    let mut current: Vec<u8> = Vec::new();
    let mut chunk_start = 0usize;
    for (idx, row) in rows.iter().enumerate() {
        let encoded = serde_json::to_vec(row).map_err(|e| {
            (
                chunk_start,
                TraceSummaryWriteError::Serialize(e.to_string()),
            )
        })?;
        if !current.is_empty() && current.len() + encoded.len() + 2 > limit {
            current.push(b']');
            send_chunk(
                transport,
                token,
                std::mem::take(&mut current),
                buffer,
                &rows[chunk_start..idx],
            )
            .await
            .map_err(|err| (chunk_start, err))?;
            chunk_start = idx;
        }
        current.push(if current.is_empty() { b'[' } else { b',' });
        current.extend_from_slice(&encoded);
        if current.len() + 1 > limit {
            current.push(b']');
            let single = &rows[idx..=idx];
            if let Err(err) = send_chunk(
                transport,
                token,
                std::mem::take(&mut current),
                buffer,
                single,
            )
            .await
            {
                if let Some(buffer) = buffer {
                    log::warn!(
                        "[trace_summary] oversized row failed for org={}: {err}",
                        token.org()
                    );
                    buffer.record_rows_dropped(token.org(), single);
                } else {
                    oversized_error.get_or_insert((idx, err));
                }
            }
            chunk_start = idx + 1;
        }
    }
    if !current.is_empty() {
        current.push(b']');
        send_chunk(transport, token, current, buffer, &rows[chunk_start..])
            .await
            .map_err(|err| (chunk_start, err))?;
    }
    oversized_error.map_or(Ok(()), Err)
}

async fn send_chunk(
    transport: &dyn WriterTransport,
    token: &WriterToken,
    data: Vec<u8>,
    buffer: Option<&TraceSummaryBuffer>,
    rows: &[TraceSummaryRow],
) -> Result<(), TraceSummaryWriteError> {
    feature_writer::write(transport, token, TRACE_SUMMARY_STREAM, data).await?;
    if buffer.is_some() {
        seed_stream_settings_if_needed(token.org(), rows).await;
    }
    Ok(())
}

async fn seed_stream_settings_if_needed(org_id: &str, rows: &[TraceSummaryRow]) {
    let sources: BTreeSet<&str> = rows.iter().map(|r| r.source_stream.as_str()).collect();
    let mut target_retention = 0i64;
    for source in sources {
        let retention = infra::schema::get_settings(org_id, source, StreamType::Traces)
            .await
            .map_or(0, |s| s.data_retention);
        match db::organization::stream_retention_days(org_id, StreamType::Traces, source, retention)
            .await
        {
            Ok(days) => target_retention = target_retention.max(days),
            Err(err) => log::warn!(
                "[trace_summary] failed to resolve retention for org={org_id} source={source}: {err}"
            ),
        }
    }
    if let Err(err) = infra::schema::mutate_settings(
        org_id,
        TRACE_SUMMARY_STREAM,
        StreamType::Logs,
        move |settings| seed_stream_settings(settings, target_retention),
    )
    .await
    {
        log::warn!("[trace_summary] failed to seed settings for org={org_id}: {err}");
    }
}

fn batch_drop_window(spans: &[(i64, Map<String, Value>)]) -> Option<(i64, i64)> {
    let (lo, hi) = spans
        .iter()
        .fold((i64::MAX, i64::MIN), |(lo, hi), (ts, _)| {
            (lo.min(*ts), hi.max(*ts))
        });
    (lo <= hi).then(|| {
        (
            hour_start_us(lo),
            hour_start_us(hi).saturating_add(HOUR_MICROS - 1),
        )
    })
}

fn is_qualifying_key(key: &str) -> bool {
    key.starts_with("gen_ai_") || key.starts_with("gen_ai.") || QUALIFYING_EXACT_KEYS.contains(key)
}

fn is_qualifying_span(record: &Map<String, Value>) -> bool {
    for (key, value) in record {
        if value.is_null() {
            continue;
        }
        if QUALIFYING_SESSION_COLUMNS.contains(&key.as_str()) {
            if value.is_number() || value.as_str().is_some_and(|s| !s.is_empty()) {
                return true;
            }
            continue;
        }
        if is_qualifying_key(key) {
            return true;
        }
    }
    false
}

fn is_error_span(record: &Map<String, Value>) -> bool {
    raw_non_empty_str_field(record, "span_status") == Some("ERROR")
}

fn id_field<'a>(record: &'a Map<String, Value>, key: &str) -> Option<Cow<'a, str>> {
    match record.get(key)? {
        Value::String(s) if !s.is_empty() => Some(Cow::Borrowed(s)),
        Value::Number(n) => Some(Cow::Owned(n.to_string())),
        _ => None,
    }
}

fn raw_non_empty_str_field<'a>(record: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    record
        .get(key)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
}

fn extract_model(record: &Map<String, Value>) -> Option<&str> {
    MODEL_COLUMNS
        .iter()
        .find_map(|column| raw_non_empty_str_field(record, column))
}

fn has_non_empty_input_messages(record: &Map<String, Value>) -> bool {
    ["gen_ai_input_messages", "llm_input"]
        .iter()
        .filter_map(|key| record.get(*key))
        .any(|val| match val {
            Value::Null => false,
            Value::String(s) => !s.is_empty(),
            _ => true,
        })
}

fn is_llm_call_span(record: &Map<String, Value>) -> bool {
    if let Some(op) = raw_non_empty_str_field(record, GEN_AI_OPERATION_NAME_COLUMN) {
        return GENERATION_GEN_AI_OPERATIONS.contains(&op);
    }
    record.contains_key("gen_ai_usage_input_tokens")
        || record.contains_key("gen_ai_response_model")
        || record.contains_key("gen_ai_request_model")
        || record.contains_key("llm_usage_tokens_input")
        || record.contains_key("llm_model_name")
}

fn usage_kind(record: &Map<String, Value>) -> UsageKind {
    let Some(op) = record
        .get(GEN_AI_OPERATION_NAME_COLUMN)
        .and_then(Value::as_str)
    else {
        return UsageKind::Generation;
    };
    if GENERATION_GEN_AI_OPERATIONS.contains(&op) {
        UsageKind::Generation
    } else if op == "invoke_agent" {
        UsageKind::InvokeAgent
    } else {
        UsageKind::Ignore
    }
}

fn positive_ns_as_us(record: &Map<String, Value>, key: &str) -> Option<i64> {
    record
        .get(key)
        .filter(|v| !v.is_null())
        .map(json::get_int_value)
        .filter(|&v| v > 0)
        .map(|ns| ns.div_euclid(1_000))
}

fn opt_i64(record: &Map<String, Value>, key: &str) -> Option<i64> {
    record
        .get(key)
        .filter(|v| !v.is_null())
        .map(json::get_int_value)
}

fn opt_finite_f64(record: &Map<String, Value>, key: &str) -> Option<f64> {
    let value = record
        .get(key)
        .filter(|v| !v.is_null())
        .map(json::get_float_value)?;
    value.is_finite().then_some(value)
}

fn extract_ttft_seconds(record: &Map<String, Value>, times: SpanTimes) -> Option<f64> {
    if times.duration_us <= 0 {
        return None;
    }
    if let Some(val) = record.get("gen_ai_response_time_to_first_chunk") {
        let ttft_s = json::get_float_value(val);
        // Rejects epoch-seconds values written by pre-fix ingest alongside invalid deltas.
        if ttft_s.is_finite() && ttft_s > 0.0 && ttft_s * 1_000_000.0 <= times.duration_us as f64 {
            return Some(ttft_s);
        }
    }
    let completion_us = record
        .get("gen_ai_completion_start_time")
        .filter(|v| !v.is_null())
        .map(json::get_int_value)?;
    let delta_us = completion_us.checked_sub(times.start_us)?;
    let in_span = completion_us <= times.end_us && delta_us > 0 && delta_us <= times.duration_us;
    in_span.then_some(delta_us as f64 / 1_000_000.0)
}

fn max_non_empty(target: &mut String, candidate: &str) {
    if !candidate.is_empty() && (target.is_empty() || candidate > target.as_str()) {
        target.clear();
        target.push_str(candidate);
    }
}

fn min_non_empty(target: &mut String, candidate: &str) {
    if !candidate.is_empty() && (target.is_empty() || candidate < target.as_str()) {
        target.clear();
        target.push_str(candidate);
    }
}

fn json_set(set: &BTreeSet<String>) -> String {
    serde_json::to_string(set).expect("sets of strings are JSON serializable")
}

fn parse_json_set(text: &str) -> BTreeSet<String> {
    if text.is_empty() {
        return BTreeSet::new();
    }
    serde_json::from_str(text).unwrap_or_default()
}

fn merge_json_set(target: &mut String, other: &str) {
    if other.is_empty() || target == other {
        return;
    }
    if target.is_empty() {
        target.push_str(other);
        return;
    }
    let mut set = parse_json_set(target);
    set.extend(parse_json_set(other));
    *target = json_set(&set);
}

fn min_opt_f64(left: Option<f64>, right: Option<f64>) -> Option<f64> {
    match (left, right) {
        (Some(a), Some(b)) => Some(a.min(b)),
        (Some(a), None) => Some(a),
        (None, Some(b)) => Some(b),
        (None, None) => None,
    }
}

/// Tie-breaking on `(timestamp, text)` keeps earliest selection commutative across batches.
fn update_earliest_text(cur_ts: &mut i64, cur_text: &mut String, new_ts: i64, new_text: String) {
    if new_text.is_empty() {
        return;
    }
    let replace =
        cur_text.is_empty() || new_ts < *cur_ts || (new_ts == *cur_ts && new_text < *cur_text);
    if replace {
        *cur_ts = new_ts;
        *cur_text = new_text;
    }
}

fn extract_input_preview(record: &Map<String, Value>) -> Option<String> {
    let raw = record
        .get("gen_ai_input_messages")
        .filter(|v| !v.is_null())
        .or_else(|| record.get("llm_input"))?;
    super::session::extract_first_user_message(raw, FIRST_INPUT_PREVIEW_MAX_CHARS)
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use arrow_schema::{DataType, Field};
    use serde_json::json;

    use super::*;
    use crate::ingestion::feature_writer::tests::{RecordingTransport, UncachedTransport};

    type DstSpanRecord = (i64, Map<String, Value>);

    #[derive(Clone)]
    struct Rng(u64);

    impl Rng {
        fn new(seed: u64) -> Self {
            Self(seed)
        }

        fn next_u64(&mut self) -> u64 {
            let mut x = self.0;
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            self.0 = x;
            x
        }

        fn usize(&mut self, bound: usize) -> usize {
            (self.next_u64() as usize) % bound
        }

        fn i64_range(&mut self, lo: i64, hi: i64) -> i64 {
            lo + (self.next_u64() % ((hi - lo) as u64)) as i64
        }

        fn shuffle<T>(&mut self, items: &mut [T]) {
            for i in (1..items.len()).rev() {
                let j = self.usize(i + 1);
                items.swap(i, j);
            }
        }
    }

    #[derive(Debug, Default, PartialEq)]
    struct MergedTrace {
        session_id: String,
        user_ids: String,
        agent_name: String,
        span_count: i64,
        llm_span_count: i64,
        error_count: i64,
        input_tokens: i64,
        output_tokens: i64,
        total_tokens: i64,
        cost: f64,
        cache_read_input_tokens: i64,
        cost_net_cache_impact: f64,
        unpriced_total_tokens: i64,
        unpriced_models: String,
        start_min_us: i64,
        end_max_us: i64,
        first_input_ts_ns: i64,
        first_input_preview: String,
        models: String,
        ttft_min_s: Option<f64>,
    }

    fn pick_llm_or_agent_i64(llm: i64, agent: i64) -> i64 {
        if llm != 0 { llm } else { agent }
    }

    fn pick_llm_or_agent_f64(llm: f64, agent: f64) -> f64 {
        if llm != 0.0 { llm } else { agent }
    }

    fn merge_rollup_rows_by_trace(rows: &[TraceSummaryRow]) -> BTreeMap<String, MergedTrace> {
        let mut by_trace: BTreeMap<String, TraceSummaryRow> = BTreeMap::new();
        for row in rows {
            match by_trace.get_mut(&row.trace_id) {
                Some(merged) => merged.merge_from(row.clone()),
                None => {
                    by_trace.insert(row.trace_id.clone(), row.clone());
                }
            }
        }
        by_trace
            .into_iter()
            .filter(|(_, m)| !m.gen_ai_conversation_id.is_empty())
            .map(|(trace_id, m)| {
                let agent_name = if m.first_msg_agent_name.is_empty() {
                    m.gen_ai_agent_name.clone()
                } else {
                    m.first_msg_agent_name.clone()
                };
                let merged = MergedTrace {
                    session_id: m.gen_ai_conversation_id,
                    user_ids: m.user_ids,
                    agent_name,
                    span_count: m.span_count,
                    llm_span_count: m.llm_span_count,
                    error_count: m.error_count,
                    input_tokens: pick_llm_or_agent_i64(m.input_tokens, m.agent_input_tokens),
                    output_tokens: pick_llm_or_agent_i64(m.output_tokens, m.agent_output_tokens),
                    total_tokens: pick_llm_or_agent_i64(m.total_tokens, m.agent_total_tokens),
                    cost: pick_llm_or_agent_f64(m.cost, m.agent_cost),
                    cache_read_input_tokens: pick_llm_or_agent_i64(
                        m.cache_read_input_tokens,
                        m.agent_cache_read_input_tokens,
                    ),
                    cost_net_cache_impact: pick_llm_or_agent_f64(
                        m.cost_net_cache_impact,
                        m.agent_cost_net_cache_impact,
                    ),
                    unpriced_total_tokens: m.unpriced_total_tokens,
                    unpriced_models: m.unpriced_models,
                    start_min_us: m.start_min_us,
                    end_max_us: m.end_max_us,
                    first_input_ts_ns: m.first_input_ts_ns,
                    first_input_preview: m.first_input_preview,
                    models: m.models,
                    ttft_min_s: m.ttft_min_s,
                };
                (trace_id, merged)
            })
            .collect()
    }

    #[derive(Default)]
    struct TruthAcc {
        session_id: String,
        user_ids: BTreeSet<String>,
        first_msg: Option<(i64, String, String)>,
        first_agent: Option<(i64, String)>,
        span_count: i64,
        llm_span_count: i64,
        error_count: i64,
        llm: [f64; 6],
        agent: [f64; 6],
        unpriced_total_tokens: i64,
        unpriced_models: BTreeSet<String>,
        start_min_us: i64,
        end_max_us: i64,
        models: BTreeSet<String>,
        ttft_min_s: Option<f64>,
    }

    impl TruthAcc {
        fn absorb(&mut self, rec: &Map<String, Value>) {
            let s_us = rec["start_time"].as_i64().unwrap() / 1_000;
            let e_us = rec["end_time"].as_i64().unwrap() / 1_000;
            let dur_us = rec["duration"].as_i64().unwrap();
            self.span_count += 1;
            self.start_min_us = if self.span_count == 1 {
                s_us
            } else {
                self.start_min_us.min(s_us)
            };
            self.end_max_us = self.end_max_us.max(e_us);
            let str_of = |key: &str| rec.get(key).and_then(Value::as_str).unwrap_or_default();
            if !str_of("gen_ai_conversation_id").is_empty() {
                self.session_id = self
                    .session_id
                    .clone()
                    .max(str_of("gen_ai_conversation_id").into());
            }
            if !str_of("user_id").is_empty() {
                self.user_ids.insert(str_of("user_id").to_string());
            }
            let agent = str_of("gen_ai_agent_name").to_string();
            if !agent.is_empty()
                && self
                    .first_agent
                    .as_ref()
                    .is_none_or(|cur| (s_us, agent.clone()) < *cur)
            {
                self.first_agent = Some((s_us, agent.clone()));
            }
            if let Some(Value::String(raw)) = rec.get("gen_ai_input_messages") {
                let content: Vec<Value> = serde_json::from_str(raw).unwrap();
                let preview: String = content[0]["content"]
                    .as_str()
                    .unwrap()
                    .trim()
                    .chars()
                    .take(FIRST_INPUT_PREVIEW_MAX_CHARS)
                    .collect();
                let cand = (rec["start_time"].as_i64().unwrap(), preview, agent);
                if self.first_msg.as_ref().is_none_or(|cur| cand < *cur) {
                    self.first_msg = Some(cand);
                }
            }
            if str_of("span_status") == "ERROR" {
                self.error_count += 1;
            }
            let num = |key: &str| rec.get(key).and_then(Value::as_f64).unwrap_or(0.0);
            let usage = [
                num("gen_ai_usage_input_tokens"),
                num("gen_ai_usage_output_tokens"),
                num("gen_ai_usage_total_tokens"),
                num("gen_ai_usage_cost"),
                num("gen_ai_usage_cache_read_input_tokens"),
                num("gen_ai_usage_cost_net_cache_impact"),
            ];
            let op = str_of("gen_ai_operation_name");
            let target = match op {
                "chat" => {
                    self.llm_span_count += 1;
                    Some(&mut self.llm)
                }
                "invoke_agent" => Some(&mut self.agent),
                _ => None,
            };
            if let Some(target) = target {
                for (slot, value) in target.iter_mut().zip(usage) {
                    *slot += value;
                }
            }
            if str_of(COST_STATUS_COLUMN) == "unpriced" {
                self.unpriced_total_tokens += usage[2] as i64;
                self.unpriced_models
                    .insert(str_of("gen_ai_response_model").to_string());
            }
            if !str_of("gen_ai_response_model").is_empty() {
                self.models
                    .insert(str_of("gen_ai_response_model").to_string());
            }
            let ttft = num("gen_ai_response_time_to_first_chunk");
            if ttft > 0.0 && ttft * 1_000_000.0 <= dur_us as f64 {
                self.ttft_min_s = Some(self.ttft_min_s.map_or(ttft, |cur| cur.min(ttft)));
            }
        }

        fn finish(self) -> MergedTrace {
            let (first_input_ts_ns, first_input_preview, first_msg_agent) =
                self.first_msg.clone().unwrap_or_default();
            let agent_name = if first_msg_agent.is_empty() {
                self.first_agent.map(|(_, a)| a).unwrap_or_default()
            } else {
                first_msg_agent
            };
            let pick = |i: usize| pick_llm_or_agent_f64(self.llm[i], self.agent[i]);
            MergedTrace {
                session_id: self.session_id,
                user_ids: json_set(&self.user_ids),
                agent_name,
                span_count: self.span_count,
                llm_span_count: self.llm_span_count,
                error_count: self.error_count,
                input_tokens: pick(0) as i64,
                output_tokens: pick(1) as i64,
                total_tokens: pick(2) as i64,
                cost: pick(3),
                cache_read_input_tokens: pick(4) as i64,
                cost_net_cache_impact: pick(5),
                unpriced_total_tokens: self.unpriced_total_tokens,
                unpriced_models: json_set(&self.unpriced_models),
                start_min_us: self.start_min_us,
                end_max_us: self.end_max_us,
                first_input_ts_ns,
                first_input_preview,
                models: json_set(&self.models),
                ttft_min_s: self.ttft_min_s,
            }
        }
    }

    fn raw_ground_truth(spans: &[DstSpanRecord]) -> BTreeMap<String, MergedTrace> {
        let mut by_trace: BTreeMap<String, TruthAcc> = BTreeMap::new();
        for (_, rec) in spans {
            if let Some(tid) = rec.get("trace_id").and_then(Value::as_str) {
                by_trace.entry(tid.to_string()).or_default().absorb(rec);
            }
        }
        by_trace
            .into_iter()
            .filter(|(_, acc)| !acc.session_id.is_empty())
            .map(|(tid, acc)| (tid, acc.finish()))
            .collect()
    }

    fn generate_dst_spans(rng: &mut Rng, trace_count: usize) -> (Vec<DstSpanRecord>, usize) {
        let base_hour = 1_700_000_000_000_000i64 - (1_700_000_000_000_000i64 % HOUR_MICROS);
        let agents_pool = ["planner", "coder", "reviewer", "support-bot"];
        let mut all_spans = Vec::new();
        let mut apm_count = 0usize;

        for idx in 0..trace_count {
            let trace_id = format!("trace-{idx:04}");
            if idx % 7 == 0 {
                apm_count += 1;
                for s in 0..(1 + rng.usize(4)) {
                    let start = base_hour + rng.i64_range(0, 3 * HOUR_MICROS);
                    all_spans.push(make_apm_span(&trace_id, start + s as i64 * 100, 20_000));
                }
                continue;
            }
            let session_id = format!("sess-{:03}", idx % 90);
            let user_id = format!("user-{:02}", idx % 25);
            let second_user = format!("user-{:02}", (idx + 7) % 25);
            let agent = agents_pool[rng.usize(agents_pool.len())];
            let trace_start = base_hour + rng.i64_range(HOUR_MICROS - 60_000_000, 2 * HOUR_MICROS);
            let agent_only = idx % 11 == 0;
            let span_total = 2 + rng.usize(6);

            for s in 0..span_total {
                let cross_hour = s > 0 && rng.usize(4) == 0;
                let start_us = trace_start
                    + s as i64 * 7_000
                    + rng.i64_range(0, 5_000)
                    + if cross_hour { HOUR_MICROS } else { 0 };
                let dur_us = rng.i64_range(50_000, 4_000_000);
                let mut rec = make_apm_span(&trace_id, start_us, dur_us).1;
                if idx % 5 == 0 && s + 1 == span_total {
                    rec.insert("span_status".into(), json!("ERROR"));
                    all_spans.push((start_us, rec));
                    continue;
                }
                rec.insert("service_name".into(), json!("ai-gateway"));
                rec.insert("gen_ai_conversation_id".into(), json!(session_id));
                rec.insert(
                    "user_id".into(),
                    json!(if s % 3 == 2 { &second_user } else { &user_id }),
                );
                if !(idx % 13 == 0 && s == 1) {
                    rec.insert("gen_ai_agent_name".into(), json!(agent));
                }
                if rng.usize(5) == 0 {
                    rec.insert("span_status".into(), json!("ERROR"));
                }
                populate_dst_span_kind(rng, &mut rec, idx, s, agent_only, dur_us);
                all_spans.push((start_us, rec));
            }
        }
        (all_spans, apm_count)
    }

    fn populate_dst_span_kind(
        rng: &mut Rng,
        rec: &mut Map<String, Value>,
        idx: usize,
        s: usize,
        agent_only: bool,
        dur_us: i64,
    ) {
        const MODELS_POOL: [&str; 4] = ["model-a", "model-b", "model-c", "model-d"];
        if s == 0 {
            rec.insert("gen_ai_operation_name".into(), json!("invoke_agent"));
            let agent_in = rng.i64_range(50, 500);
            let agent_out = rng.i64_range(20, 300);
            rec.insert("gen_ai_usage_input_tokens".into(), json!(agent_in));
            rec.insert("gen_ai_usage_output_tokens".into(), json!(agent_out));
            rec.insert(
                "gen_ai_usage_total_tokens".into(),
                json!(agent_in + agent_out),
            );
            rec.insert(
                "gen_ai_usage_cost".into(),
                json!((agent_in + agent_out) as f64 * 0.00001),
            );
            rec.insert(
                "gen_ai_usage_cache_read_input_tokens".into(),
                json!(agent_in / 4),
            );
            rec.insert("gen_ai_usage_cost_net_cache_impact".into(), json!(-0.0002));
            return;
        }
        if !agent_only && s % 2 == 1 {
            rec.insert("gen_ai_operation_name".into(), json!("chat"));
            let inp = rng.i64_range(10, 2000);
            let outp = rng.i64_range(5, 1000);
            rec.insert("gen_ai_usage_input_tokens".into(), json!(inp));
            rec.insert("gen_ai_usage_output_tokens".into(), json!(outp));
            if rng.usize(6) != 0 {
                rec.insert("gen_ai_usage_total_tokens".into(), json!(inp + outp));
            }
            rec.insert(
                "gen_ai_usage_cost".into(),
                json!((inp as f64 * 0.000003) + (outp as f64 * 0.000015)),
            );
            rec.insert(
                "gen_ai_usage_cache_read_input_tokens".into(),
                json!(inp / 5),
            );
            rec.insert("gen_ai_usage_cost_net_cache_impact".into(), json!(-0.0002));
            let model = MODELS_POOL[rng.usize(MODELS_POOL.len())];
            rec.insert("gen_ai_response_model".into(), json!(model));
            if rng.usize(9) == 0 {
                rec.insert(COST_STATUS_COLUMN.into(), json!("unpriced"));
            }
            let prompt = format!("ask-{idx}-{s}-🚀-{}", "x".repeat(rng.usize(450)));
            rec.insert(
                "gen_ai_input_messages".into(),
                json!(
                    serde_json::to_string(&json!([{"role": "user", "content": prompt}])).unwrap()
                ),
            );
            if rng.usize(3) == 0 {
                let valid_ttft = (dur_us as f64 / 1_000_000.0) * 0.25;
                rec.insert(
                    "gen_ai_response_time_to_first_chunk".into(),
                    json!(valid_ttft),
                );
            } else if rng.usize(4) == 0 {
                rec.insert(
                    "gen_ai_response_time_to_first_chunk".into(),
                    json!(1_700_000_000.0),
                );
            }
            return;
        }
        rec.insert("gen_ai_operation_name".into(), json!("execute_tool"));
        rec.insert("gen_ai_tool_name".into(), json!("search_docs"));
    }

    fn assert_merged_equals(tid: &str, actual: &MergedTrace, expected: &MergedTrace) {
        let close = |a: f64, b: f64| (a - b).abs() < 1e-9;
        assert!(close(actual.cost, expected.cost), "{tid} cost");
        assert!(
            close(actual.cost_net_cache_impact, expected.cost_net_cache_impact),
            "{tid} net cache impact"
        );
        let strip = |m: &MergedTrace| MergedTrace {
            cost: 0.0,
            cost_net_cache_impact: 0.0,
            ..MergedTrace {
                session_id: m.session_id.clone(),
                user_ids: m.user_ids.clone(),
                agent_name: m.agent_name.clone(),
                unpriced_models: m.unpriced_models.clone(),
                first_input_preview: m.first_input_preview.clone(),
                models: m.models.clone(),
                ..*m
            }
        };
        assert_eq!(strip(actual), strip(expected), "{tid}");
    }

    fn make_apm_span(trace_id: &str, start_us: i64, dur_us: i64) -> DstSpanRecord {
        let mut m = Map::new();
        m.insert("trace_id".into(), json!(trace_id));
        m.insert("service_name".into(), json!("checkout-api"));
        m.insert("operation_name".into(), json!("GET /items"));
        m.insert("span_status".into(), json!("OK"));
        m.insert("start_time".into(), json!(start_us * 1_000));
        m.insert("end_time".into(), json!((start_us + dur_us) * 1_000));
        m.insert("duration".into(), json!(dur_us));
        (start_us, m)
    }

    fn llm_span(trace_id: &str, ts_us: i64, conv: &str) -> Map<String, Value> {
        let mut span = make_apm_span(trace_id, ts_us, 100_000).1;
        span.insert("gen_ai_operation_name".into(), json!("chat"));
        span.insert("gen_ai_conversation_id".into(), json!(conv));
        span
    }

    #[test]
    fn schema_fast_path_skips_pure_apm_schemas_and_accepts_llm_or_session_schemas() {
        let apm = Schema::new(vec![
            Field::new("_timestamp", DataType::Int64, false),
            Field::new("trace_id", DataType::Utf8, false),
            Field::new("service_name", DataType::Utf8, true),
            Field::new("span_status", DataType::Utf8, true),
        ]);
        assert!(!schema_has_qualifying_field(&apm));

        for col in [
            "gen_ai_operation_name",
            "gen_ai_conversation_id",
            "session_id",
            "llm_model_name",
            "llm_session_id",
        ] {
            let schema = Schema::new(vec![
                Field::new("trace_id", DataType::Utf8, false),
                Field::new(col, DataType::Utf8, true),
            ]);
            assert!(schema_has_qualifying_field(&schema), "{col}");
        }
    }

    #[test]
    fn pure_apm_traces_produce_zero_rollup_rows_in_mixed_stream() {
        let base = 1_700_000_000_000_000i64;
        let mut spans: Vec<DstSpanRecord> = (0..90)
            .map(|i| make_apm_span(&format!("apm-{i}"), base + i * 1_000, 50_000))
            .collect();

        let mut llm = llm_span("llm-1", base + 5_000, "sess-1");
        llm.insert("gen_ai_usage_input_tokens".into(), json!(120));
        llm.insert("gen_ai_usage_output_tokens".into(), json!(45));
        llm.insert("gen_ai_usage_cost".into(), json!(0.0042));
        llm.insert("gen_ai_response_model".into(), json!("model-a"));
        spans.push((base + 5_000, llm));

        let rows = aggregate_trace_summary_rows("mixed_traces", &spans, false);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].trace_id, "llm-1");
        assert_eq!(rows[0].source_stream, "mixed_traces");
        assert_eq!(rows[0].gen_ai_conversation_id, "sess-1");
        assert_eq!(rows[0].timestamp, base + 5_000);
        assert_eq!(rows[0].hour_bucket_us, hour_start_us(base + 5_000));
        assert_eq!(rows[0].span_count, 1);
        assert_eq!(rows[0].llm_span_count, 1);
        assert_eq!(rows[0].input_tokens, 120);
        // A missing total column stays 0, matching the raw sessions SQL.
        assert_eq!(rows[0].total_tokens, 0);
        assert_eq!(rows[0].user_ids, "[]");
        assert_eq!(rows[0].models, r#"["model-a"]"#);
    }

    #[test]
    fn late_span_keeps_span_timestamp_explicit_hour_bucket_and_zero_missing_end() {
        let h0 = 1_700_002_800_000_000i64 - (1_700_002_800_000_000i64 % HOUR_MICROS);
        let late_ts = h0 + 50 * 60 * 1_000_000;
        let mut span = llm_span("t-late", late_ts, "s-late");
        span.remove("end_time");

        let rows = aggregate_trace_summary_rows("default", &[(late_ts, span)], true);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].timestamp, late_ts);
        assert_eq!(rows[0].hour_bucket_us, h0);
        assert_eq!(rows[0].end_max_us, 0);
        assert_eq!(rows[0].last_event_us, 0);
    }

    #[test]
    fn numeric_session_and_user_ids_are_qualified_and_stored_as_strings() {
        let (ts, mut span) = make_apm_span("numeric", 1_700_000_000_000_000, 50_000);
        span.insert("session_id".into(), json!(42));
        span.insert("gen_ai_conversation_id".into(), json!(123));
        span.insert("llm_session_id".into(), json!(456));
        span.insert("user_id".into(), json!(789));
        span.insert("llm_user_id".into(), json!(987));
        let rows = aggregate_trace_summary_rows("default", &[(ts, span)], false);
        assert_eq!(rows.len(), 1);
        let row = &rows[0];
        assert_eq!(row.session_id, "42");
        assert_eq!(row.gen_ai_conversation_id, "123");
        assert_eq!(row.llm_session_id, "456");
        assert_eq!(row.user_ids, r#"["789"]"#);
        assert_eq!(row.user_id_min, "789");
        assert_eq!(row.llm_user_ids, r#"["987"]"#);
    }

    #[test]
    fn session_columns_users_and_first_message_follow_raw_semantics() {
        let base = 1_700_000_400_000_000i64;
        let mut s1 = llm_span("t-prio", base + 1_000, " exact-conv ");
        s1.insert("session_id".into(), json!("generic-sess"));
        s1.insert("llm_session_id".into(), json!("legacy-sess"));
        s1.insert("user_id".into(), json!("zeta,with comma"));
        s1.insert(
            "gen_ai_input_messages".into(),
            json!(r#"[{"role":"system","content":"only system"}]"#),
        );
        // Completion timestamp exceeds duration_us, so the TTFT fallback must reject it.
        s1.insert(
            "gen_ai_completion_start_time".into(),
            json!(base + 1_000 + 2_000_000),
        );

        let mut s2 = llm_span("t-prio", base + 5_000, " exact-conv ");
        s2.insert("user_id".into(), json!("alpha"));
        s2.insert("gen_ai_agent_name".into(), json!("zzz-subagent"));
        s2.insert(
            "gen_ai_input_messages".into(),
            json!(
                r#"[{"type":"tool_result","content":"tool"},{"role":"user","content":"later ask"}]"#
            ),
        );

        let mut s3 = make_apm_span("t-prio", base + 9_000, 100_000).1;
        s3.insert("gen_ai_agent_name".into(), json!("alpha-agent"));
        s3.insert("gen_ai_conversation_id".into(), json!(" exact-conv "));

        let rows = aggregate_trace_summary_rows(
            "default",
            &[(base + 9_000, s3), (base + 5_000, s2), (base + 1_000, s1)],
            true,
        );
        assert_eq!(rows.len(), 1);
        let row = &rows[0];
        assert_eq!(row.gen_ai_conversation_id, " exact-conv ");
        assert_eq!(row.session_id, "generic-sess");
        assert_eq!(row.llm_session_id, "legacy-sess");
        assert_eq!(row.user_ids, r#"["alpha","zeta,with comma"]"#);
        assert_eq!(row.user_id_min, "alpha");
        // The earliest message span is system-only: raw shows no preview and no message agent.
        assert_eq!(row.first_input_ts_ns, (base + 1_000) * 1_000);
        assert_eq!(row.first_input_preview, "");
        assert_eq!(row.first_msg_agent_name, "");
        assert_eq!(row.gen_ai_agent_name, "zzz-subagent");
        assert_eq!(row.ttft_min_s, None);
    }

    #[test]
    fn unstructured_input_preview_matches_raw_any_value_rendering() {
        let base = 1_700_000_400_000_000i64;
        let mut span = llm_span("t-any", base, "s-any");
        span.insert(
            "gen_ai_input_messages".into(),
            json!(r#"{"prompt":"hello"}"#),
        );
        let rows = aggregate_trace_summary_rows("default", &[(base, span)], true);
        assert_eq!(rows[0].first_input_preview, r#"{"prompt":"hello"}"#);
    }

    #[test]
    fn cross_batch_unmarked_error_child_merges_with_parent_session_trace() {
        let base = 1_700_000_400_000_000i64;
        let mut child_err = make_apm_span("t-cross", base + 2_000, 100_000).1;
        child_err.insert("span_status".into(), json!("ERROR"));

        let mut parent = make_apm_span("t-cross", base, 500_000).1;
        parent.insert("gen_ai_operation_name".into(), json!("invoke_agent"));
        parent.insert("gen_ai_conversation_id".into(), json!("sess-cross"));

        let batch1 = aggregate_trace_summary_rows("llm", &[(base + 2_000, child_err)], true);
        let batch2 = aggregate_trace_summary_rows("llm", &[(base, parent)], true);
        assert_eq!(batch1.len(), 1);
        assert_eq!(batch1[0].gen_ai_conversation_id, "");
        assert_eq!(batch1[0].error_count, 1);

        let mut combined = batch1;
        combined.extend(batch2);
        let merged = merge_rollup_rows_by_trace(&combined);
        assert_eq!(merged["t-cross"].session_id, "sess-cross");
        assert_eq!(merged["t-cross"].error_count, 1);
        assert_eq!(merged["t-cross"].span_count, 2);
    }

    #[test]
    fn utf8_preview_truncation_and_ttft_validation_are_safe() {
        let base = 1_700_000_400_000_000i64;
        let long_prompt = format!("café 🚀 {}", "é".repeat(500));

        let mut buggy_ttft = make_apm_span("t-utf8", base, 2_000_000).1;
        buggy_ttft.insert("gen_ai_operation_name".into(), json!("chat"));
        buggy_ttft.insert("gen_ai_conversation_id".into(), json!("s-utf8"));
        buggy_ttft.insert(
            "gen_ai_response_time_to_first_chunk".into(),
            json!(1_700_000_400.5),
        );
        buggy_ttft.insert(
            "gen_ai_input_messages".into(),
            json!(
                serde_json::to_string(&json!([
                    {"role": "system", "content": "hidden"},
                    {"role": "user", "content": long_prompt}
                ]))
                .unwrap()
            ),
        );

        let mut valid_ttft = make_apm_span("t-utf8", base + 100_000, 1_500_000).1;
        valid_ttft.insert("gen_ai_operation_name".into(), json!("chat"));
        valid_ttft.insert("gen_ai_response_time_to_first_chunk".into(), json!(0.42));

        let rows = aggregate_trace_summary_rows(
            "llm",
            &[(base, buggy_ttft), (base + 100_000, valid_ttft)],
            true,
        );
        assert_eq!(rows.len(), 1);
        assert_eq!(
            rows[0].first_input_preview.chars().count(),
            FIRST_INPUT_PREVIEW_MAX_CHARS
        );
        assert!(rows[0].first_input_preview.starts_with("café 🚀 "));
        assert_eq!(rows[0].first_input_ts_ns, base * 1_000);
        assert_eq!(rows[0].ttft_min_s, Some(0.42));
    }

    #[test]
    fn coalescing_buffer_charges_merge_growth_enforces_quota_and_tracks_hour_drops() {
        let base = 1_700_000_400_000_000i64;
        let mut s1 = llm_span("t-buf", base, "s-buf");
        s1.insert("gen_ai_usage_input_tokens".into(), json!(30));
        let mut s2 = llm_span("t-buf", base + 5_000, "s-buf");
        s2.insert("gen_ai_usage_input_tokens".into(), json!(70));

        let r1 = aggregate_trace_summary_rows("llm", &[(base, s1)], true);
        let r2 = aggregate_trace_summary_rows("llm", &[(base + 5_000, s2)], true);
        let first_bytes = r1[0].estimated_bytes() + std::mem::size_of::<BufferKey>() + 64;
        let mut large = r2.clone();
        large[0].service_name = "x".repeat(first_bytes * 2);
        let merge_bytes = r2[0].estimated_bytes();

        // A merge that would outgrow the quota is rejected rather than silently overcommitted.
        let tight = TraceSummaryBuffer::new(first_bytes);
        assert_eq!(tight.enqueue("org-a", r1.clone()), 0);
        let charged = tight.used_bytes();
        assert_eq!(tight.enqueue("org-a", large), 1);
        assert_eq!(tight.used_bytes(), charged);
        assert_eq!(tight.enqueue("org-a", r2.clone()), 0);
        let (pending, _guard) = tight.take_pending();
        assert_eq!(pending[0].1[0].input_tokens, 100);
        assert_eq!(pending[0].1[0].service_name, "checkout-api");
        let hour = hour_start_us(base);
        assert!(tight.has_drop_overlapping("org-a", "llm", hour, hour + HOUR_MICROS));
        assert!(!tight.has_drop_overlapping(
            "org-a",
            "llm",
            hour + HOUR_MICROS,
            hour + 2 * HOUR_MICROS
        ));
        assert!(!tight.has_drop_overlapping("org-a", "other_stream", hour, hour + HOUR_MICROS));

        let buf = TraceSummaryBuffer::new(first_bytes + merge_bytes);
        assert!(buf.can_admit());
        assert_eq!(buf.enqueue("org-a", r1), 0);
        let before = buf.used_bytes();
        let mut growth = r2;
        growth[0].user_ids = format!("[\"{}\"]", "u".repeat(256));
        assert_eq!(buf.enqueue("org-a", growth), 0);
        assert!(buf.used_bytes() > before);
        assert!(buf.used_bytes() <= buf.quota);

        let (batches, guard) = buf.take_pending();
        assert_eq!(batches.len(), 1);
        assert_eq!(batches[0].1.len(), 1);
        assert_eq!(batches[0].1[0].input_tokens, 100);
        assert_eq!(batches[0].1[0].span_count, 2);
        // In-flight bytes remain accounted until the guard drops.
        assert!(buf.used_bytes() > 0);
        drop(guard);
        assert_eq!(buf.used_bytes(), 0);
    }

    #[test]
    fn batch_drop_window_covers_exact_batch_hours() {
        let h0 = 1_700_002_800_000_000i64 - (1_700_002_800_000_000i64 % HOUR_MICROS);
        let spans = vec![
            make_apm_span("a", h0 + 10, 1),
            make_apm_span("b", h0 + 2 * HOUR_MICROS + 5, 1),
        ];
        assert_eq!(
            batch_drop_window(&spans),
            Some((h0, h0 + 3 * HOUR_MICROS - 1))
        );
        assert_eq!(batch_drop_window(&[]), None);

        let mut tracker = DropTracker::default();
        tracker.record("org", "s", batch_drop_window(&spans).unwrap());
        assert!(tracker.overlaps("org", "s", h0 + HOUR_MICROS, h0 + 2 * HOUR_MICROS));
        assert!(!tracker.overlaps("org", "s", h0 + 3 * HOUR_MICROS, h0 + 4 * HOUR_MICROS));
        assert!(!tracker.overlaps("org", "s", h0 - HOUR_MICROS, h0));
    }

    #[tokio::test]
    async fn flush_lock_serializes_drains() {
        let buf = TraceSummaryBuffer::new(1024 * 1024);
        let held = buf.flush_lock.lock().await;
        let flush = buf.flush_once(&UncachedTransport);
        tokio::pin!(flush);
        assert!(futures::poll!(&mut flush).is_pending());
        drop(held);
        flush.await;
    }

    #[test]
    fn seed_stream_settings_is_idempotent_indexes_lookups_and_never_lowers_retention() {
        let mut settings = StreamSettings::default();
        assert!(settings.enable_distinct_fields);
        assert!(seed_stream_settings(&mut settings, 30));
        assert!(!settings.enable_distinct_fields);
        assert_eq!(settings.data_retention, 30);
        for field in INDEXED_LOOKUP_FIELDS {
            assert!(settings.bloom_filter_fields.iter().any(|f| f == field));
            assert!(settings.index_fields.iter().any(|f| f == field));
        }
        assert!(!seed_stream_settings(&mut settings, 30));
        assert!(seed_stream_settings(&mut settings, 90));
        assert_eq!(settings.data_retention, 90);
        assert!(!seed_stream_settings(&mut settings, 7));
        assert_eq!(settings.data_retention, 90);
    }

    #[tokio::test]
    async fn streaming_flush_stops_at_first_failed_chunk() {
        let token = WriterToken::for_tests(FeatureWriter::TraceSummary, "demo-org", "o2oi_ts");
        let rows = vec![TraceSummaryRow::default(); 3];
        let limit = serde_json::to_vec(&rows[..1]).unwrap().len();
        let transport = RecordingTransport::answering(200);
        write_rows_streaming(&transport, &token, &rows, limit, None)
            .await
            .unwrap();
        assert_eq!(transport.credentials().len(), 3);
        let failing = RecordingTransport::answering(500);
        let (start, _) = write_rows_streaming(&failing, &token, &rows, limit, None)
            .await
            .unwrap_err();
        assert_eq!(start, 0);
        assert_eq!(failing.credentials().len(), 1);
    }

    #[tokio::test]
    async fn oversized_failure_still_attempts_the_next_chunk() {
        let token = WriterToken::for_tests(FeatureWriter::TraceSummary, "demo-org", "o2oi_ts");
        let mut rows = vec![TraceSummaryRow::default(); 2];
        let limit = serde_json::to_vec(&rows[1..]).unwrap().len();
        rows[0].trace_id = "oversized".into();
        let transport = RecordingTransport::answering(413);
        let buffer = TraceSummaryBuffer::new(1024 * 1024);
        let (start, _) = write_rows_streaming(&transport, &token, &rows, limit, Some(&buffer))
            .await
            .unwrap_err();
        assert_eq!(start, 1);
        assert!(buffer.has_drop_overlapping("demo-org", "", 0, HOUR_MICROS));
        let sent = transport.credentials();
        assert_eq!(sent.len(), 2);
        assert_eq!(
            sent[0].2.data.as_ref().unwrap().data,
            serde_json::to_vec(&rows[..1]).unwrap()
        );
        assert_eq!(
            sent[1].2.data.as_ref().unwrap().data,
            serde_json::to_vec(&rows[1..]).unwrap()
        );
    }

    #[tokio::test]
    async fn writer_uses_feature_writer_token_streams_chunks_and_surfaces_failures() {
        let base = 1_700_000_000_000_000i64;
        let mut span = llm_span("t-write", base, "sess-w");
        span.insert("gen_ai_usage_input_tokens".into(), json!(10));
        let rows = aggregate_trace_summary_rows("default", &[(base, span)], true);
        let token = WriterToken::for_tests(FeatureWriter::TraceSummary, "demo-org", "o2oi_ts");

        let ok_transport = RecordingTransport::answering(200);
        write_rows_with_token(&ok_transport, &token, &rows)
            .await
            .unwrap();
        let sent = ok_transport.credentials();
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0].0, "trace_summary@system.local:o2oi_ts");
        assert_eq!(sent[0].1, "demo-org");
        assert_eq!(sent[0].2.stream_name, TRACE_SUMMARY_STREAM);
        assert_eq!(
            sent[0].2.ingestion_type,
            Some(proto::cluster_rpc::IngestionType::Usage as i32)
        );
        let body: Vec<TraceSummaryRow> =
            serde_json::from_slice(&sent[0].2.data.as_ref().unwrap().data).unwrap();
        assert_eq!(body, rows);

        let err = write_rows_with_token(&UncachedTransport, &token, &rows)
            .await
            .unwrap_err();
        assert!(matches!(
            err,
            TraceSummaryWriteError::Write(WriteError::NotReady(FeatureWriter::TraceSummary))
        ));

        for code in [207, 429, 500] {
            let failing = RecordingTransport::answering(code);
            let err = write_rows_with_token(&failing, &token, &rows)
                .await
                .unwrap_err();
            assert!(
                matches!(err, TraceSummaryWriteError::Write(WriteError::Failed(_))),
                "status {code}: {err:?}"
            );
        }
    }

    #[test]
    fn rollup_convergence_dst_matches_raw_ground_truth_across_splits_hours_and_regions() {
        let mut rng = Rng::new(42);
        let (all_spans, expected_apm_count) = generate_dst_spans(&mut rng, 600);
        assert!(expected_apm_count > 50);

        let truth = raw_ground_truth(&all_spans);
        assert_eq!(truth.len(), 600 - expected_apm_count);

        let mut shuffled = all_spans;
        rng.shuffle(&mut shuffled);
        let region_buffers = [
            TraceSummaryBuffer::new(128 * 1024 * 1024),
            TraceSummaryBuffer::new(128 * 1024 * 1024),
            TraceSummaryBuffer::new(128 * 1024 * 1024),
        ];
        let mut cursor = 0usize;
        let mut batch_idx = 0usize;
        while cursor < shuffled.len() {
            let step = (1 + rng.usize(23)).min(shuffled.len() - cursor);
            let batch = &shuffled[cursor..cursor + step];
            let emitted = aggregate_trace_summary_rows("default", batch, true);
            assert_eq!(region_buffers[batch_idx % 3].enqueue("org", emitted), 0);
            cursor += step;
            batch_idx += 1;
        }

        let mut combined: Vec<TraceSummaryRow> = Vec::new();
        for buf in &region_buffers {
            let (batches, _guard) = buf.take_pending();
            for (_, rows) in batches {
                combined.extend(rows);
            }
        }
        let merged_forward = merge_rollup_rows_by_trace(&combined);
        combined.reverse();
        let merged_reversed = merge_rollup_rows_by_trace(&combined);

        assert_eq!(merged_forward.len(), truth.len());
        assert_eq!(merged_reversed.len(), truth.len());
        for (tid, expected) in &truth {
            assert_merged_equals(tid, &merged_forward[tid], expected);
            assert_merged_equals(tid, &merged_reversed[tid], expected);
        }
    }
}
