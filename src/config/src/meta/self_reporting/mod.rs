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

pub mod ai_chat;
pub mod error;
pub mod evaluator;
pub mod feature_usage;
pub mod health;
pub mod llm_experiments;
pub mod llm_scores;
pub mod protected_streams;
pub mod redaction;
pub mod usage;

use std::{
    collections::VecDeque,
    fmt,
    mem::size_of,
    sync::{
        Arc, LazyLock,
        atomic::{AtomicI64, AtomicU64, AtomicUsize, Ordering},
    },
};

use error::ErrorData;
use parking_lot::Mutex;
use prometheus::IntGauge;
use redaction::RedactionEvidence;
use tokio::{
    sync::{Notify, mpsc},
    time::Instant,
};
use usage::{TriggerData, UsageData};

use crate::{meta::alerts::auto_investigate::DecisionRow, metrics};

/// Destination label of rows dropped before any write was tried.
pub const BUFFER_DESTINATION: &str = "buffer";
/// Destination label of rows a worker still held when shutdown stopped waiting for it.
pub const IN_FLIGHT_DESTINATION: &str = "in_flight";

/// `queue_type` is "error" for the error buffer and "usage" for every other kind.
static DEPTH_GAUGES: LazyLock<[IntGauge; 2]> = LazyLock::new(|| {
    ["usage", "error"].map(|queue| metrics::SELF_REPORTING_QUEUE_DEPTH.with_label_values(&[queue]))
});

#[derive(Debug)]
pub enum ReportingMessage {
    Data(ReportingData),
}

#[derive(Debug)]
pub enum ReportingData {
    Usage(Box<UsageData>),
    Trigger(Box<TriggerData>),
    Error(Box<ErrorData>),
    Redaction(Box<RedactionEvidence>),
    AutoInvestigateDecision(Box<DecisionRow>),
}

impl ReportingData {
    pub fn kind(&self) -> RowKind {
        match self {
            ReportingData::Usage(_) => RowKind::Usage,
            ReportingData::Trigger(_) => RowKind::Trigger,
            ReportingData::Error(_) => RowKind::Error,
            ReportingData::Redaction(_) => RowKind::Redaction,
            ReportingData::AutoInvestigateDecision(_) => RowKind::AutoInvestigate,
        }
    }

    /// The row's struct size plus every string it owns; an estimate, so pushing never serializes.
    pub fn estimated_bytes(&self) -> usize {
        let strs = |s: &[&String]| s.iter().map(|s| s.len()).sum::<usize>();
        let opts = |s: &[&Option<String>]| {
            s.iter()
                .filter_map(|s| s.as_deref())
                .map(str::len)
                .sum::<usize>()
        };
        let vecs = |v: &[String]| {
            v.iter()
                .map(|s| size_of::<String>() + s.len())
                .sum::<usize>()
        };
        size_of::<ReportingData>()
            + match self {
                ReportingData::Usage(u) => {
                    let context = u.search_event_context.as_ref().map_or(0, |c| {
                        opts(&[
                            &c.alert_key,
                            &c.alert_name,
                            &c.derived_stream_key,
                            &c.report_key,
                            &c.dashboard_id,
                            &c.dashboard_name,
                            &c.dashboard_folder_id,
                            &c.dashboard_folder_name,
                            &c.public_dashboard_link_id,
                            &c.range_key,
                            &c.panel_id,
                        ])
                    });
                    let dashboard = u.dashboard_info.as_ref().map_or(0, |d| {
                        strs(&[
                            &d.run_id,
                            &d.panel_id,
                            &d.panel_name,
                            &d.tab_id,
                            &d.tab_name,
                        ])
                    });
                    size_of::<UsageData>()
                        + strs(&[
                            &u.event_time_hour,
                            &u.org_id,
                            &u.request_body,
                            &u.unit,
                            &u.user_email,
                            &u.stream_name,
                        ])
                        + opts(&[
                            &u.org_name,
                            &u.trace_id,
                            &u.function,
                            &u.work_group,
                            &u.node_name,
                            &u.region,
                        ])
                        + context
                        + dashboard
                }
                ReportingData::Trigger(t) => {
                    #[cfg(feature = "enterprise")]
                    let enterprise = opts(&[&t.severity, &t.siem_groups]);
                    #[cfg(not(feature = "enterprise"))]
                    let enterprise = 0;
                    size_of::<TriggerData>()
                        + strs(&[&t.org, &t.key])
                        + opts(&[
                            &t.error,
                            &t.success_response,
                            &t.source_node,
                            &t.scheduler_trace_id,
                            &t.rule_value,
                            &t.threshold_operator,
                            &t.group_label,
                            &t.synthetics_error_source,
                            &t.synthetics_location,
                            &t.downtime_id,
                            &t.acked_by,
                            &t.taken_over_from,
                            &t.trigger_source,
                            &t.triggered_by,
                            &t.attachment_type,
                        ])
                        + enterprise
                }
                ReportingData::Error(e) => size_of::<ErrorData>() + e.heap_bytes(),
                ReportingData::Redaction(r) => {
                    size_of::<RedactionEvidence>()
                        + strs(&[
                            &r.kind,
                            &r.node_name,
                            &r.org_id,
                            &r.stream_name,
                            &r.stream_type,
                            &r.apply_time,
                            &r.pattern_hash,
                        ])
                        + opts(&[&r.field, &r.policy, &r.fail_posture, &r.reason])
                        + vecs(&r.pattern_names)
                        + vecs(&r.pattern_rules)
                }
                ReportingData::AutoInvestigateDecision(d) => {
                    size_of::<DecisionRow>()
                        + strs(&[
                            &d.org_id,
                            &d.alert_id,
                            &d.group_key,
                            &d.destination,
                            &d.node,
                            &d.entity_type,
                            &d.decision_kind,
                        ])
                        + opts(&[&d.rca_run_id])
                }
            }
    }
}

/// What a self-reporting row is, as the `kind` metric label.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RowKind {
    Usage,
    Trigger,
    Error,
    Redaction,
    AutoInvestigate,
    Health,
}

impl RowKind {
    pub const ALL: [RowKind; 6] = [
        RowKind::Usage,
        RowKind::Trigger,
        RowKind::Error,
        RowKind::Redaction,
        RowKind::AutoInvestigate,
        RowKind::Health,
    ];
    pub const COUNT: usize = Self::ALL.len();

    pub fn as_str(self) -> &'static str {
        match self {
            RowKind::Usage => "usage",
            RowKind::Trigger => "trigger",
            RowKind::Error => "error",
            RowKind::Redaction => "redaction",
            RowKind::AutoInvestigate => "auto-investigate",
            RowKind::Health => "health",
        }
    }

    fn counted_in_health(self) -> bool {
        matches!(self, RowKind::Usage | RowKind::Trigger)
    }
}

/// Why a row was dropped, as the `reason` metric label.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DropReason {
    MemoryQuota,
    Shutdown,
    Ambiguous,
    Refused,
    /// A health row that could not be written; it is never retried.
    WriteFailed,
}

impl DropReason {
    pub fn as_str(self) -> &'static str {
        match self {
            DropReason::MemoryQuota => "memory_quota",
            DropReason::Shutdown => "shutdown",
            DropReason::Ambiguous => "ambiguous",
            DropReason::Refused => "refused",
            DropReason::WriteFailed => "write_failed",
        }
    }
}

/// Error type for enqueue operations with timeout
#[derive(Debug)]
pub enum EnqueueError {
    /// The buffer is past its memory quota, so the row was dropped.
    Timeout,
    /// The buffer is closed for shutdown, so the row was dropped.
    SendFailed(mpsc::error::SendError<ReportingMessage>),
}

impl fmt::Display for EnqueueError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            EnqueueError::Timeout => write!(f, "reporting buffer is full, row dropped"),
            EnqueueError::SendFailed(_) => write!(f, "reporting buffer is closed, row dropped"),
        }
    }
}

impl std::error::Error for EnqueueError {}

/// Why `push` refused a row; the row comes back and is already counted as dropped.
#[derive(Debug)]
pub enum PushError {
    Full(ReportingData),
    Closed(ReportingData),
}

impl PushError {
    pub fn data(&self) -> &ReportingData {
        match self {
            PushError::Full(data) | PushError::Closed(data) => data,
        }
    }

    fn into_data(self) -> ReportingData {
        match self {
            PushError::Full(data) | PushError::Closed(data) => data,
        }
    }
}

/// Bytes the reporting buffers and their retries hold, against one memory quota.
#[derive(Debug)]
pub struct ByteQuota {
    limit: usize,
    held: AtomicUsize,
}

impl ByteQuota {
    pub fn new(limit: usize) -> Self {
        Self {
            limit,
            held: AtomicUsize::new(0),
        }
    }

    /// Reserves `bytes` only if held stays within the limit.
    fn try_reserve(&self, bytes: usize) -> bool {
        let mut held = self.held.load(Ordering::Acquire);
        loop {
            if bytes > self.limit.saturating_sub(held) {
                return false;
            }
            match self.held.compare_exchange_weak(
                held,
                held + bytes,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => {
                    metrics::SELF_REPORTING_BUFFER_BYTES.add(bytes as i64);
                    return true;
                }
                Err(now) => held = now,
            }
        }
    }

    fn release(&self, bytes: usize) {
        self.held.fetch_sub(bytes, Ordering::AcqRel);
        metrics::SELF_REPORTING_BUFFER_BYTES.sub(bytes as i64);
    }
}

/// Drained rows keep their bytes reserved until their writes are final.
#[derive(Debug)]
pub struct HeldBytes {
    quota: Arc<ByteQuota>,
    bytes: usize,
}

impl HeldBytes {
    /// Moves `bytes` into a new reservation, reserving from the quota only what this one lacks.
    pub fn carve(&mut self, bytes: usize) -> Option<HeldBytes> {
        let own = bytes.min(self.bytes);
        if !self.quota.try_reserve(bytes - own) {
            return None;
        }
        self.bytes -= own;
        Some(HeldBytes {
            quota: self.quota.clone(),
            bytes,
        })
    }
}

impl Drop for HeldBytes {
    fn drop(&mut self) {
        self.quota.release(self.bytes);
    }
}

/// Row outcomes for the metrics, and the usage and trigger counts of the next health row.
#[derive(Debug, Default)]
pub struct ReportingStats {
    written: AtomicU64,
    dropped: AtomicU64,
    ambiguous: AtomicU64,
    refused: AtomicU64,
}

impl ReportingStats {
    pub fn written(&self, kind: RowKind, destination: &str, rows: u64) {
        count_rows(kind, destination, "written", "", rows);
        if kind.counted_in_health() {
            self.written.fetch_add(rows, Ordering::Relaxed);
        }
    }

    pub fn retried(&self, kind: RowKind, destination: &str, rows: u64) {
        count_rows(kind, destination, "retried", "", rows);
    }

    /// Usage rows are also counted by event, through [`count_dropped_usage`] at the caller.
    pub fn dropped(&self, kind: RowKind, destination: &str, reason: DropReason, rows: u64) {
        count_rows(kind, destination, "dropped", reason.as_str(), rows);
        if kind == RowKind::Trigger {
            metrics::SELF_REPORTING_DROPPED_TRIGGERS
                .with_label_values(&["usage"])
                .inc_by(rows);
        }
        if !kind.counted_in_health() {
            return;
        }
        let counter = match reason {
            DropReason::Ambiguous => &self.ambiguous,
            DropReason::Refused => &self.refused,
            DropReason::MemoryQuota | DropReason::Shutdown | DropReason::WriteFailed => {
                &self.dropped
            }
        };
        counter.fetch_add(rows, Ordering::Relaxed);
    }

    /// The counts since the last call, which starts the next interval.
    pub fn take(&self) -> health::IntervalCounts {
        health::IntervalCounts {
            written: self.written.swap(0, Ordering::Relaxed),
            dropped: self.dropped.swap(0, Ordering::Relaxed),
            ambiguous: self.ambiguous.swap(0, Ordering::Relaxed),
            refused: self.refused.swap(0, Ordering::Relaxed),
        }
    }

    /// Returns counts a health row could not carry, so the next row reports them.
    pub fn restore(&self, counts: health::IntervalCounts) {
        self.written.fetch_add(counts.written, Ordering::Relaxed);
        self.dropped.fetch_add(counts.dropped, Ordering::Relaxed);
        self.ambiguous
            .fetch_add(counts.ambiguous, Ordering::Relaxed);
        self.refused.fetch_add(counts.refused, Ordering::Relaxed);
    }
}

/// Rows taken from the buffer in one locked step.
#[derive(Debug)]
pub struct DrainedBatch {
    pub rows: Vec<ReportingData>,
    pub held: HeldBytes,
    /// When the oldest row of the batch was pushed.
    pub since: Instant,
}

/// Rows waiting for a worker. `push` never blocks; a row past the quota or after close is
/// dropped and counted.
#[derive(Debug)]
pub struct ReportingBuffer {
    state: Mutex<BufferState>,
    notify: Notify,
    quota: Arc<ByteQuota>,
    stats: ReportingStats,
    batch_size: usize,
    retry_rows: [AtomicI64; RowKind::COUNT],
}

impl ReportingBuffer {
    pub fn new(batch_size: usize, quota: Arc<ByteQuota>) -> Self {
        Self {
            state: Mutex::new(BufferState::default()),
            notify: Notify::new(),
            quota,
            stats: ReportingStats::default(),
            batch_size: batch_size.max(1),
            retry_rows: Default::default(),
        }
    }

    /// Appends the row and wakes a worker once a full batch is waiting or the quota is full.
    pub fn push(&self, data: ReportingData) -> Result<(), PushError> {
        let kind = data.kind();
        // A plan copies each row at most once, into its org's own stream, so the row pays for
        // that copy here and taking a batch never needs room.
        let bytes = 2 * data.estimated_bytes();
        let mut state = self.state.lock();
        let refused = if state.closed {
            Some((DropReason::Shutdown, PushError::Closed(data)))
        } else if !self.quota.try_reserve(bytes) {
            Some((DropReason::MemoryQuota, PushError::Full(data)))
        } else {
            state.rows.push_back(BufferedRow {
                data,
                bytes,
                since: Instant::now(),
            });
            None
        };
        if let Some((reason, error)) = refused {
            let wake = matches!(reason, DropReason::MemoryQuota) && !state.rows.is_empty();
            state.quota_full |= wake;
            drop(state);
            if wake {
                self.notify.notify_one();
            }
            self.count_drop(error.data(), reason);
            return Err(error);
        }
        state.per_kind[kind as usize] += 1;
        self.set_depth(&state, kind);
        let full = state.rows.len().is_multiple_of(self.batch_size);
        drop(state);
        if full {
            self.notify.notify_one();
        }
        Ok(())
    }

    /// Enqueue data; never waits, so the error only means the row was dropped.
    pub async fn enqueue(
        &self,
        reporting_data: ReportingData,
    ) -> Result<(), mpsc::error::SendError<ReportingMessage>> {
        self.push(reporting_data)
            .map_err(|e| mpsc::error::SendError(ReportingMessage::Data(e.into_data())))
    }

    /// Non-blocking enqueue: `Full` past the memory quota, `Closed` after shutdown began.
    pub fn try_enqueue(
        &self,
        reporting_data: ReportingData,
    ) -> Result<(), mpsc::error::TrySendError<ReportingMessage>> {
        self.push(reporting_data).map_err(|e| match e {
            PushError::Full(data) => mpsc::error::TrySendError::Full(ReportingMessage::Data(data)),
            PushError::Closed(data) => {
                mpsc::error::TrySendError::Closed(ReportingMessage::Data(data))
            }
        })
    }

    /// Kept for its callers; `push` never waits, so the timeout is never reached.
    pub async fn enqueue_with_timeout(
        &self,
        reporting_data: ReportingData,
        _timeout_duration: std::time::Duration,
    ) -> Result<(), EnqueueError> {
        self.push(reporting_data).map_err(|e| match e {
            PushError::Full(_) => EnqueueError::Timeout,
            PushError::Closed(data) => {
                EnqueueError::SendFailed(mpsc::error::SendError(ReportingMessage::Data(data)))
            }
        })
    }

    /// Up to one batch, or `None` when fewer than a full batch wait, `partial` is false and no
    /// push has found the quota full since the last take.
    pub fn take_batch(&self, partial: bool) -> Option<DrainedBatch> {
        let mut state = self.state.lock();
        let waiting = state.rows.len();
        if waiting == 0 || (!partial && waiting < self.batch_size && !state.quota_full) {
            return None;
        }
        state.quota_full = false;
        let rows: Vec<BufferedRow> = state.rows.drain(..waiting.min(self.batch_size)).collect();
        let mut taken = [0i64; RowKind::COUNT];
        for row in &rows {
            taken[row.data.kind() as usize] += 1;
        }
        for kind in RowKind::ALL.into_iter().filter(|k| taken[*k as usize] > 0) {
            state.per_kind[kind as usize] -= taken[kind as usize];
            state.in_flight[kind as usize] += taken[kind as usize];
            self.set_depth(&state, kind);
        }
        drop(state);
        let since = rows.first().map_or_else(Instant::now, |row| row.since);
        let bytes = rows.iter().map(|row| row.bytes).sum();
        Some(DrainedBatch {
            rows: rows.into_iter().map(|row| row.data).collect(),
            held: HeldBytes {
                quota: self.quota.clone(),
                bytes,
            },
            since,
        })
    }

    pub fn full_batch_waiting(&self) -> bool {
        self.state.lock().rows.len() >= self.batch_size
    }

    pub fn wake_one(&self) {
        self.notify.notify_one();
    }

    pub async fn notified(&self) {
        self.notify.notified().await;
    }

    /// Every later push is dropped and counted under `shutdown`.
    pub fn close(&self) {
        self.state.lock().closed = true;
    }

    pub fn is_closed(&self) -> bool {
        self.state.lock().closed
    }

    pub fn len(&self) -> usize {
        self.state.lock().rows.len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub fn oldest(&self) -> Option<Instant> {
        self.state.lock().rows.front().map(|row| row.since)
    }

    pub fn stats(&self) -> &ReportingStats {
        &self.stats
    }

    /// Keeps the depth gauge whole: it counts rows on the retry list as well.
    pub fn retry_rows_changed(&self, kind: RowKind, delta: i64) {
        let state = self.state.lock();
        self.retry_rows[kind as usize].fetch_add(delta, Ordering::Relaxed);
        self.set_depth(&state, kind);
    }

    /// Reserves bytes for rows kept for a retry; `None` when the quota is full.
    pub fn hold(&self, bytes: usize) -> Option<HeldBytes> {
        self.quota.try_reserve(bytes).then(|| HeldBytes {
            quota: self.quota.clone(),
            bytes,
        })
    }

    pub fn is_cut_off(&self) -> bool {
        self.state.lock().cut_off
    }

    /// Moves rows in or out of the in-flight count; `false` once shutdown has counted them.
    pub fn in_flight(&self, delta: [i64; RowKind::COUNT]) -> bool {
        let mut state = self.state.lock();
        if state.cut_off {
            return false;
        }
        for (rows, delta) in state.in_flight.iter_mut().zip(delta) {
            *rows += delta;
        }
        true
    }

    /// Counts rows workers still hold as ambiguous; their own outcomes are not recorded after.
    pub fn drop_in_flight(&self) -> usize {
        let rows = {
            let mut state = self.state.lock();
            state.cut_off = true;
            std::mem::take(&mut state.in_flight)
        };
        let mut dropped = 0;
        for kind in RowKind::ALL {
            let Ok(n @ 1..) = u64::try_from(rows[kind as usize]) else {
                continue;
            };
            let stats = &self.stats;
            stats.dropped(kind, IN_FLIGHT_DESTINATION, DropReason::Ambiguous, n);
            if kind == RowKind::Usage {
                count_dropped_usage("unknown", n);
            }
            dropped += n as usize;
        }
        dropped
    }

    pub fn retry_rows(&self) -> u64 {
        self.retry_rows
            .iter()
            .map(|n| n.load(Ordering::Relaxed).max(0) as u64)
            .sum()
    }

    /// Drops and counts every buffered row; returns how many there were.
    pub fn drop_all(&self, reason: DropReason) -> usize {
        let mut dropped = 0;
        while let Some(batch) = self.take_batch(true) {
            dropped += batch.rows.len();
            for row in &batch.rows {
                self.count_drop(row, reason);
            }
            self.in_flight(rows_by_kind(batch.rows.iter().map(|r| (r.kind(), -1))));
        }
        dropped
    }

    fn count_drop(&self, data: &ReportingData, reason: DropReason) {
        self.stats
            .dropped(data.kind(), BUFFER_DESTINATION, reason, 1);
        if let ReportingData::Usage(usage) = data {
            count_dropped_usage(&usage.event.to_string(), 1);
        }
    }

    /// Takes the state guard so gauge writes are ordered with the counts they report.
    fn set_depth(&self, state: &BufferState, kind: RowKind) {
        let is_error = kind == RowKind::Error;
        let depth: i64 = RowKind::ALL
            .into_iter()
            .filter(|k| (*k == RowKind::Error) == is_error)
            .map(|k| {
                let retrying = self.retry_rows[k as usize].load(Ordering::Relaxed);
                (state.per_kind[k as usize] + retrying).max(0)
            })
            .sum();
        DEPTH_GAUGES[usize::from(is_error)].set(depth);
    }
}

#[derive(Debug, Default)]
struct BufferState {
    rows: VecDeque<BufferedRow>,
    closed: bool,
    per_kind: [i64; RowKind::COUNT],
    /// Rows taken by workers and not yet written, dropped or back on a retry list.
    in_flight: [i64; RowKind::COUNT],
    /// Set once shutdown has counted `in_flight`.
    cut_off: bool,
    /// A push found the quota full, so a worker takes the waiting rows without a full batch.
    quota_full: bool,
}

#[derive(Debug)]
struct BufferedRow {
    data: ReportingData,
    bytes: usize,
    since: Instant,
}

/// A rough size of a JSON value in memory, for rows held for a retry.
pub fn estimated_json_bytes(value: &serde_json::Value) -> usize {
    size_of::<serde_json::Value>()
        + match value {
            serde_json::Value::String(s) => s.len(),
            serde_json::Value::Array(items) => items.iter().map(estimated_json_bytes).sum(),
            serde_json::Value::Object(map) => map
                .iter()
                .map(|(k, v)| size_of::<String>() + k.len() + estimated_json_bytes(v))
                .sum(),
            _ => 0,
        }
}

/// Row counts per kind, as [`ReportingBuffer::in_flight`] takes them.
pub fn rows_by_kind(rows: impl IntoIterator<Item = (RowKind, i64)>) -> [i64; RowKind::COUNT] {
    let mut counts = [0; RowKind::COUNT];
    for (kind, n) in rows {
        counts[kind as usize] += n;
    }
    counts
}

/// Counts dropped usage rows by event, for the existing usage failure counter.
pub fn count_dropped_usage(event: &str, rows: u64) {
    metrics::USAGE_ENQUEUE_FAILURES_TOTAL
        .with_label_values(&[event])
        .inc_by(rows);
}

fn count_rows(kind: RowKind, destination: &str, outcome: &str, reason: &str, rows: u64) {
    metrics::SELF_REPORTING_ROWS_TOTAL
        .with_label_values(&[kind.as_str(), destination, outcome, reason])
        .inc_by(rows);
}

#[cfg(test)]
mod tests {
    use usage::{TriggerDataType, UsageEvent};

    use super::*;
    use crate::meta::{search::SearchEventContext, stream::StreamType};

    fn usage_row() -> ReportingData {
        ReportingData::Usage(Box::new(UsageData {
            _timestamp: 0,
            event: UsageEvent::SyntheticsBrowserSteps,
            year: 2026,
            month: 1,
            day: 1,
            hour: 0,
            event_time_hour: "2026010100".to_string(),
            org_id: "org".to_string(),
            org_name: None,
            request_body: String::new(),
            size: 1.0,
            unit: "MB".to_string(),
            user_email: String::new(),
            response_time: 0.0,
            stream_type: StreamType::Logs,
            num_records: 1,
            dropped_records: 0,
            stream_name: "s".to_string(),
            trace_id: None,
            cached_ratio: None,
            scan_files: None,
            compressed_size: None,
            min_ts: None,
            max_ts: None,
            search_type: None,
            search_event_context: None,
            took_wait_in_queue: None,
            result_cache_ratio: None,
            function: None,
            is_partial: false,
            work_group: None,
            node_name: None,
            dashboard_info: None,
            peak_memory_usage: None,
            region: None,
        }))
    }

    fn trigger_row() -> ReportingData {
        ReportingData::Trigger(Box::new(TriggerData {
            org: "org".to_string(),
            module: TriggerDataType::Alert,
            key: "k".to_string(),
            ..Default::default()
        }))
    }

    #[test]
    fn push_never_blocks_and_counts_quota_drops() {
        type Case = (fn() -> ReportingData, fn() -> u64);

        let usage_failures = || {
            metrics::USAGE_ENQUEUE_FAILURES_TOTAL
                .with_label_values(&[UsageEvent::SyntheticsBrowserSteps.to_string().as_str()])
                .get()
        };
        let trigger_drops = || {
            metrics::SELF_REPORTING_DROPPED_TRIGGERS
                .with_label_values(&["usage"])
                .get()
        };
        let cases: [Case; 2] = [(usage_row, usage_failures), (trigger_row, trigger_drops)];
        for (row, legacy_counter) in cases {
            let bytes = row().estimated_bytes();
            // Each row holds its own and its copy's bytes, so equal rows stop at half the quota.
            let quota = Arc::new(ByteQuota::new(4 * bytes));
            let buffer = ReportingBuffer::new(10, quota.clone());
            let before = legacy_counter();
            assert!(buffer.push(row()).is_ok() && buffer.push(row()).is_ok());
            assert!(matches!(buffer.push(row()), Err(PushError::Full(_))));
            assert_eq!(buffer.len(), 2);
            assert_eq!(legacy_counter() - before, 1, "{:?}", row().kind());
            assert_eq!(buffer.stats().take().dropped, 1);

            // The refused push lets a worker take the partial batch; its rows keep their bytes.
            let batch = buffer.take_batch(false).unwrap();
            assert_eq!(quota.held.load(Ordering::Acquire), quota.limit);
            assert!(buffer.push(row()).is_err());
            drop(batch);
            assert!(buffer.push(row()).is_ok());

            buffer.close();
            assert!(matches!(buffer.push(row()), Err(PushError::Closed(_))));
            assert_eq!(buffer.stats().take().dropped, 2);
        }

        // A row is charged every string it owns, so one large row cannot pass a small quota.
        let large = || "x".repeat(8192);
        let error = || {
            ReportingData::Error(Box::new(ErrorData {
                _timestamp: 0,
                stream_params: Default::default(),
                error_source: error::ErrorSource::OrgStorage(error::OrgStorageError {
                    org_id: "org".to_string(),
                    error: large(),
                }),
            }))
        };
        let trigger = ReportingData::Trigger(Box::new(TriggerData {
            group_label: Some(large()),
            ..Default::default()
        }));
        let mut usage = usage_row();
        if let ReportingData::Usage(u) = &mut usage {
            u.search_event_context = Some(SearchEventContext {
                dashboard_name: Some(large()),
                ..Default::default()
            });
        }
        for row in [error(), trigger, usage] {
            let (kind, buffer) = (
                row.kind(),
                ReportingBuffer::new(10, Arc::new(ByteQuota::new(4096))),
            );
            assert!(
                matches!(buffer.push(row), Err(PushError::Full(_))),
                "{kind:?}"
            );
        }

        // A large front row never keeps the smaller rows behind it from being taken.
        let quota = 2 * (error().estimated_bytes() + 3 * trigger_row().estimated_bytes());
        let buffer = ReportingBuffer::new(10, Arc::new(ByteQuota::new(quota)));
        buffer.push(error()).unwrap();
        (0..3).for_each(|_| buffer.push(trigger_row()).unwrap());
        assert_eq!(buffer.take_batch(true).unwrap().rows.len(), 4);
    }
}
