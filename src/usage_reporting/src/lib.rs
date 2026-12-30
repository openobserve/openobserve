// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.

pub mod redaction_evidence;

use std::{
    collections::HashMap,
    hash::{BuildHasher, RandomState},
    sync::{
        Arc, LazyLock as Lazy, Mutex, MutexGuard, OnceLock, PoisonError,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use chrono::{DateTime, Datelike, Timelike};
use config::{
    META_ORG_ID, SIZE_IN_MB,
    cluster::LOCAL_NODE,
    get_config,
    memory::{MemoryConsumer, memory_budget},
    meta::{
        alerts::auto_investigate::DecisionRow,
        self_reporting::{
            BUFFER_DESTINATION, ByteQuota, DrainedBatch, DropReason, EnqueueError, HeldBytes,
            PushError, ReportingBuffer, ReportingData, ReportingMessage, RowKind,
            count_dropped_usage,
            error::ErrorData,
            estimated_json_bytes,
            health::{BufferSnapshot, HEALTH_STREAM, HealthRow, HealthState},
            rows_by_kind,
            usage::{RequestStats, TriggerData, UsageData, UsageEvent, UsageType},
        },
        stream::StreamType,
    },
    metrics,
    utils::json,
};
use tokio::{
    sync::{Notify, mpsc},
    time::{self, Instant, MissedTickBehavior},
};

/// Leaves the WAL flush the rest of a 30 s termination grace period after the HTTP drain.
pub const SHUTDOWN_FLUSH_DEADLINE: Duration = Duration::from_secs(15);
const RETRY_FIRST: Duration = Duration::from_secs(1);
const RETRY_CAP: Duration = Duration::from_secs(60);
/// About ten minutes of backoff; a write still refused after that is counted, not kept.
const MAX_RETRIES: u32 = 15;

static BATCH_PUBLISHER: OnceLock<Arc<dyn BatchPublisher>> = OnceLock::new();
static QUOTA: Lazy<Arc<ByteQuota>> = Lazy::new(|| {
    Arc::new(ByteQuota::new(
        memory_budget().quota(MemoryConsumer::SelfReporting),
    ))
});
static USAGE_BUFFER: Lazy<Arc<ReportingBuffer>> = Lazy::new(new_buffer);
static ERROR_BUFFER: Lazy<Arc<ReportingBuffer>> = Lazy::new(new_buffer);
static REPORTERS: OnceLock<[Arc<Reporter>; 2]> = OnceLock::new();

#[async_trait]
pub trait BatchPublisher: Send + Sync + 'static {
    /// Writes the rows that are never retried and returns one write per destination for the rest.
    async fn plan(&self, worker_id: usize, batch: Vec<ReportingData>) -> Vec<PendingWrite>;

    async fn write(&self, write: &PendingWrite) -> WriteOutcome;
}

/// Where one copy of a batch goes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Destination {
    /// A stream in `_meta` or in an org, through local or internal gRPC ingest.
    Stream {
        org: String,
        stream: String,
    },
    Remote,
    /// The usage stream of the org that pays for a billing group member.
    SuperOrg {
        payer_org: String,
    },
}

impl Destination {
    pub fn label(&self) -> &'static str {
        match self {
            Destination::Stream { org, .. } if org == META_ORG_ID => "meta",
            Destination::Stream { .. } => "org",
            Destination::Remote => "remote",
            Destination::SuperOrg { .. } => "super_org",
        }
    }
}

/// What one write attempt means for its rows.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum WriteOutcome {
    Written,
    /// Certainly not written, so sending the same rows again cannot duplicate them.
    Retry(String),
    /// May have been written; a resend could duplicate rows, so they are counted instead.
    Ambiguous(String),
    /// Written, except `rows` the receiver refused.
    Refused {
        rows: usize,
        reason: String,
    },
}

/// Frozen rows for one destination; a retry resends exactly these rows.
#[derive(Debug)]
pub struct PendingWrite {
    pub kind: RowKind,
    pub destination: Destination,
    pub rows: Arc<Vec<json::Value>>,
    since: Instant,
    attempts: u32,
    due: Instant,
    held: Option<HeldBytes>,
}

impl PendingWrite {
    pub fn new(kind: RowKind, destination: Destination, rows: Arc<Vec<json::Value>>) -> Self {
        let now = Instant::now();
        Self {
            kind,
            destination,
            rows,
            since: now,
            attempts: 0,
            due: now,
            held: None,
        }
    }
}

/// The workers, retry list and health row of one buffer.
pub struct Reporter {
    buffer: Arc<ReportingBuffer>,
    publisher: Arc<dyn BatchPublisher>,
    interval: Duration,
    retry: Mutex<Vec<PendingWrite>>,
    in_flight: Mutex<HashMap<usize, Instant>>,
    live_workers: AtomicUsize,
    stop: Notify,
    workers_done: Notify,
}

impl Reporter {
    /// Spawns the workers on the current runtime; the buffer outlives that runtime.
    pub fn start(
        buffer: Arc<ReportingBuffer>,
        publisher: Arc<dyn BatchPublisher>,
        workers: usize,
        interval: Duration,
    ) -> Arc<Self> {
        let reporter = Arc::new(Self {
            buffer,
            publisher,
            interval,
            retry: Mutex::new(Vec::new()),
            in_flight: Mutex::new(HashMap::new()),
            live_workers: AtomicUsize::new(0),
            stop: Notify::new(),
            workers_done: Notify::new(),
        });
        for worker_id in 0..workers.max(1) {
            tokio::spawn(run_worker(WorkerGuard::new(reporter.clone()), worker_id));
        }
        reporter
    }

    /// Writes one health row per interval, past the buffer, so a stuck queue cannot hide it.
    pub fn spawn_health(self: &Arc<Self>) {
        tokio::spawn(run_health(self.clone()));
    }

    /// Closes the buffer, waits for the workers, then writes what is left until `deadline`.
    pub async fn shutdown(&self, deadline: Instant) {
        self.buffer.close();
        let done = self.workers_done.notified();
        tokio::pin!(done);
        done.as_mut().enable();
        self.stop.notify_waiters();
        if self.live_workers.load(Ordering::Acquire) > 0 {
            let _ = time::timeout_at(deadline, done).await;
        }
        while Instant::now() < deadline
            && let Some(batch) = self.buffer.take_batch(true)
        {
            self.deliver(0, batch, Some(deadline)).await;
        }
        while let Some(due) = self.next_due()
            && due < deadline
            && Instant::now() < deadline
        {
            time::sleep_until(due).await;
            self.retry_due(None, Some(deadline)).await;
        }
        let buffered = self.buffer.drop_all(DropReason::Shutdown);
        let (retrying, cut_off) = self.drop_retries_and_in_flight();
        let left = buffered + retrying;
        if left + cut_off > 0 {
            log::error!(
                "[SELF-REPORTING] shutdown dropped {left} rows that were not written before the flush deadline, and {cut_off} rows still being written"
            );
        }
    }

    /// The health row since the last written one; a failed write is counted, never retried.
    pub async fn write_health(&self, state: HealthState, limit: Duration) {
        let snapshot = self.snapshot();
        metrics::SELF_REPORTING_OLDEST_PENDING_SECONDS.set(snapshot.oldest_pending_secs as i64);
        let stats = self.buffer.stats();
        let counts = stats.take();
        let row = HealthRow::new(
            node_identity(),
            self.interval.as_secs(),
            counts,
            snapshot,
            state,
        );
        let Ok(value) = json::to_value(&row) else {
            stats.restore(counts);
            return;
        };
        let write = PendingWrite::new(
            RowKind::Health,
            Destination::Stream {
                org: META_ORG_ID.to_string(),
                stream: HEALTH_STREAM.to_string(),
            },
            Arc::new(vec![value]),
        );
        let destination = write.destination.label();
        match time::timeout(limit, self.publisher.write(&write)).await {
            Ok(WriteOutcome::Written) => stats.written(RowKind::Health, destination, 1),
            outcome => {
                stats.restore(counts);
                stats.dropped(RowKind::Health, destination, DropReason::WriteFailed, 1);
                log::warn!("[SELF-REPORTING] health row not written: {outcome:?}");
            }
        }
    }

    /// One batch per call, so the worker loop checks due retries between batches.
    async fn drain(&self, worker_id: usize, partial: bool) {
        let Some(batch) = self.buffer.take_batch(partial) else {
            return;
        };
        if self.buffer.full_batch_waiting() {
            self.buffer.wake_one();
        }
        let _in_flight = InFlight::new(self, worker_id, batch.since);
        self.deliver(worker_id, batch, None).await;
    }

    /// The batch keeps its bytes until all its planned writes are done, less what retries carve.
    async fn deliver(&self, worker_id: usize, batch: DrainedBatch, deadline: Option<Instant>) {
        let DrainedBatch {
            rows,
            mut held,
            since,
        } = batch;
        let taken = rows_by_kind(rows.iter().map(|row| (row.kind(), -1)));
        let plan = self.publisher.plan(worker_id, rows);
        let planned = match deadline {
            None => Some(plan.await),
            Some(at) => time::timeout_at(at, plan).await.ok(),
        };
        let Some(writes) = planned else {
            if self.buffer.in_flight(taken) {
                for kind in RowKind::ALL.into_iter().filter(|k| taken[*k as usize] < 0) {
                    let rows = -taken[kind as usize] as u64;
                    let stats = self.buffer.stats();
                    stats.dropped(kind, BUFFER_DESTINATION, DropReason::Shutdown, rows);
                }
            }
            return;
        };
        let mut swap = rows_by_kind(writes.iter().map(|w| (w.kind, w.rows.len() as i64)));
        swap.iter_mut().zip(taken).for_each(|(n, t)| *n += t);
        if !self.buffer.in_flight(swap) {
            return;
        }
        for mut write in writes {
            // Shutdown counted the remaining writes as in flight, so none may be sent after it.
            if self.buffer.is_cut_off() {
                break;
            }
            write.since = since;
            if let Some(write) = self.attempt(write, deadline).await {
                self.keep_for_retry(write, &mut held);
            }
        }
    }

    /// Returns the write when it must be retried.
    async fn attempt(
        &self,
        write: PendingWrite,
        deadline: Option<Instant>,
    ) -> Option<PendingWrite> {
        let (kind, destination) = (write.kind, write.destination.label());
        let rows = write.rows.len() as u64;
        let stats = self.buffer.stats();
        let start = std::time::Instant::now();
        // A write still under way at the deadline may have landed.
        let outcome = match deadline {
            None => self.publisher.write(&write).await,
            Some(at) => time::timeout_at(at, self.publisher.write(&write))
                .await
                .unwrap_or_else(|_| WriteOutcome::Ambiguous("cut off at shutdown".to_string())),
        };
        metrics::SELF_REPORTING_PUBLISH_SECONDS
            .with_label_values(&[destination])
            .observe(start.elapsed().as_secs_f64());
        match outcome {
            WriteOutcome::Retry(reason) => {
                log::warn!(
                    "[SELF-REPORTING] {rows} {} rows were not written to {destination}, will retry: {reason}",
                    kind.as_str()
                );
                return Some(write);
            }
            // Shutdown already counted these rows as in flight, so their outcome is not recorded.
            _ if !self.settle(&write) => {}
            WriteOutcome::Written => stats.written(kind, destination, rows),
            WriteOutcome::Ambiguous(reason) => {
                stats.dropped(kind, destination, DropReason::Ambiguous, rows);
                count_dropped_usage_rows(&write);
                log::error!(
                    "[SELF-REPORTING] {rows} {} rows may not have reached {destination} and are not resent: {reason}",
                    kind.as_str()
                );
            }
            WriteOutcome::Refused {
                rows: refused,
                reason,
            } => {
                let refused = (refused as u64).min(rows);
                stats.written(kind, destination, rows - refused);
                stats.dropped(kind, destination, DropReason::Refused, refused);
                if kind == RowKind::Usage {
                    count_dropped_usage("unknown", refused);
                }
                log::error!(
                    "[SELF-REPORTING] {destination} refused {refused} of {rows} {} rows: {reason}",
                    kind.as_str()
                );
            }
        }
        None
    }

    /// Shutdown passes no worker: its stopping health row is written after the retries end.
    async fn retry_due(&self, worker_id: Option<usize>, deadline: Option<Instant>) {
        let due = {
            let mut list = lock(&self.retry);
            let now = Instant::now();
            let (due, keep): (Vec<_>, Vec<_>) = std::mem::take(&mut *list)
                .into_iter()
                .partition(|w| w.due <= now);
            *list = keep;
            for write in &due {
                let rows = write.rows.len() as i64;
                self.buffer.retry_rows_changed(write.kind, -rows);
            }
            self.buffer.in_flight(rows_by_kind(
                due.iter().map(|w| (w.kind, w.rows.len() as i64)),
            ));
            due
        };
        let oldest = due.iter().map(|w| w.since).min();
        let _in_flight = worker_id
            .zip(oldest)
            .map(|(worker_id, since)| InFlight::new(self, worker_id, since));
        for write in due {
            if self.buffer.is_cut_off() {
                break;
            }
            if let Some(write) = self.attempt(write, deadline).await {
                self.schedule_retry(write);
            }
        }
    }

    /// The batch already paid for these rows, so the quota covers only what its bytes lack.
    fn keep_for_retry(&self, mut write: PendingWrite, batch: &mut HeldBytes) {
        let bytes = write.rows.iter().map(estimated_json_bytes).sum();
        if let Some(held) = batch.carve(bytes) {
            write.held = Some(held);
            self.schedule_retry(write);
            return;
        }
        self.drop_write(
            &write,
            DropReason::MemoryQuota,
            "no memory left to hold them for a retry",
        );
    }

    /// Leaves the in-flight count under the retry lock, so shutdown counts the rows exactly once.
    fn schedule_retry(&self, mut write: PendingWrite) {
        if write.attempts >= MAX_RETRIES {
            self.drop_write(
                &write,
                DropReason::Refused,
                "still refused after every retry",
            );
            return;
        }
        write.attempts += 1;
        write.due = Instant::now() + backoff(write.attempts);
        let mut list = lock(&self.retry);
        if self.settle(&write) {
            let rows = write.rows.len();
            let stats = self.buffer.stats();
            stats.retried(write.kind, write.destination.label(), rows as u64);
            self.buffer.retry_rows_changed(write.kind, rows as i64);
            list.push(write);
        }
    }

    /// Counts the write's rows as dropped, unless shutdown already counted them in flight.
    fn drop_write(&self, write: &PendingWrite, reason: DropReason, why: &str) {
        if !self.settle(write) {
            return;
        }
        let (kind, destination, rows) = (write.kind, write.destination.label(), write.rows.len());
        let stats = self.buffer.stats();
        stats.dropped(kind, destination, reason, rows as u64);
        count_dropped_usage_rows(write);
        log::error!(
            "[SELF-REPORTING] {rows} {} rows for {destination} dropped: {why}",
            kind.as_str()
        );
    }

    /// Takes the write's rows out of the in-flight count; `false` once shutdown counted them.
    fn settle(&self, write: &PendingWrite) -> bool {
        let rows = write.rows.len() as i64;
        self.buffer.in_flight(rows_by_kind([(write.kind, -rows)]))
    }

    fn next_due(&self) -> Option<Instant> {
        lock(&self.retry).iter().map(|w| w.due).min()
    }

    /// Holds the retry lock across both counts, so no write moves between the list and in flight.
    fn drop_retries_and_in_flight(&self) -> (usize, usize) {
        let mut list = lock(&self.retry);
        let mut dropped = 0;
        for write in std::mem::take(&mut *list) {
            let rows = write.rows.len();
            self.buffer.retry_rows_changed(write.kind, -(rows as i64));
            self.buffer.stats().dropped(
                write.kind,
                write.destination.label(),
                DropReason::Shutdown,
                rows as u64,
            );
            count_dropped_usage_rows(&write);
            dropped += rows;
        }
        (dropped, self.buffer.drop_in_flight())
    }

    fn snapshot(&self) -> BufferSnapshot {
        let retry_since = lock(&self.retry).iter().map(|w| w.since).min();
        let in_flight_since = lock(&self.in_flight).values().min().copied();
        let oldest = [self.buffer.oldest(), retry_since, in_flight_since]
            .into_iter()
            .flatten()
            .min();
        BufferSnapshot {
            pending_rows: self.buffer.len() as u64,
            retry_rows: self.buffer.retry_rows(),
            oldest_pending_secs: oldest.map_or(0, |since| since.elapsed().as_secs()),
        }
    }
}

/// Counts a live worker; dropped with the worker's future, even when its runtime goes first.
struct WorkerGuard(Arc<Reporter>);

impl WorkerGuard {
    fn new(reporter: Arc<Reporter>) -> Self {
        reporter.live_workers.fetch_add(1, Ordering::AcqRel);
        Self(reporter)
    }
}

impl Drop for WorkerGuard {
    fn drop(&mut self) {
        if self.0.live_workers.fetch_sub(1, Ordering::AcqRel) == 1 {
            self.0.workers_done.notify_waiters();
        }
    }
}

/// Marks a batch a worker is writing, so the oldest pending age still sees it.
struct InFlight<'a> {
    reporter: &'a Reporter,
    worker_id: usize,
}

impl<'a> InFlight<'a> {
    fn new(reporter: &'a Reporter, worker_id: usize, since: Instant) -> Self {
        lock(&reporter.in_flight).insert(worker_id, since);
        Self {
            reporter,
            worker_id,
        }
    }
}

impl Drop for InFlight<'_> {
    fn drop(&mut self) {
        lock(&self.reporter.in_flight).remove(&self.worker_id);
    }
}

/// Registers the persistence adapter used after the reporting buffer forms a batch.
pub fn set_batch_publisher(
    publisher: Arc<dyn BatchPublisher>,
) -> Result<(), Arc<dyn BatchPublisher>> {
    BATCH_PUBLISHER.set(publisher)
}

/// Start the reporting workers on the current runtime.
///
/// Deliberately ungated. Trigger records — alert and
/// report execution history — are published unconditionally (see
/// [`publish_triggers_usage`]), so the workers have to run even on a
/// build that never reports usage. Usage and error records
/// keep their own gates at their own publish sites, so starting them does
/// not cause anything extra to be written.
pub async fn run() {
    let Some(publisher) = BATCH_PUBLISHER.get().cloned() else {
        log::error!("[SELF-REPORTING] batch publisher is not initialized");
        return;
    };
    let cfg = get_config();
    let workers = cfg.limit.usage_reporting_thread_num;
    let interval = publish_interval();
    let usage = Reporter::start(USAGE_BUFFER.clone(), publisher.clone(), workers, interval);
    usage.spawn_health();
    let error = Reporter::start(ERROR_BUFFER.clone(), publisher, workers, interval);
    if REPORTERS.set([usage, error]).is_err() {
        log::error!("[SELF-REPORTING] reporting workers were already started");
    }
}

/// Publish one trigger execution record.
///
/// **Unconditional, in every build.** A trigger record is not telemetry about
/// the customer — it is the execution history of a feature the customer
/// configured, and it is what answers "did my alert run, and why did it not
/// fire". Several product surfaces read it directly: alert history, pipeline
/// execution history (`api/pipelines`, which queries the `triggers` stream),
/// and the SLO alert-based SLI.
///
/// It used to be gated on the usage reporting flag, so switching off what reads
/// as billing telemetry silently disabled alert history as well. That coupling
/// was not discoverable from the flag's name.
/// Volume is bounded by alert count x evaluation frequency, not by request
/// rate, so there is no cost argument for gating it the way there is for
/// `UsageData`.
///
/// `_meta` always receives a copy; the originating org's own stream does unless the mode is remote.
pub fn publish_triggers_usage(trigger: TriggerData) {
    log::debug!(
        "[SELF-REPORTING] Publishing trigger usage: org={}, module={:?}, key={}, status={:?}",
        trigger.org,
        trigger.module,
        trigger.key,
        trigger.status
    );
    if let Err(e) = USAGE_BUFFER.push(ReportingData::Trigger(Box::new(trigger)))
        && let ReportingData::Trigger(trigger) = e.data()
    {
        let why = match &e {
            PushError::Full(_) => "the reporting buffer is full",
            PushError::Closed(_) => "the node is shutting down",
        };
        log::warn!(
            "[SELF-REPORTING] dropped trigger row for org={}, key={}: {why}",
            trigger.org,
            trigger.key
        );
    }
}

/// Logs one auto-investigate gate decision to `_meta`; unconditional, like trigger records.
pub fn publish_auto_investigate_decision(row: DecisionRow) {
    let (org, alert_id) = (row.org_id.clone(), row.alert_id.clone());
    if let Err(e) = try_enqueue(ReportingData::AutoInvestigateDecision(Box::new(row))) {
        log::warn!(
            "[SELF-REPORTING] dropped the auto-investigate decision for {org}/{alert_id}: {e}"
        );
    }
}

pub async fn publish_error(error_data: ErrorData) {
    let cfg = get_config();
    #[cfg(not(feature = "enterprise"))]
    {
        if !cfg.common.usage_reporting_errors_enabled {
            log::debug!("[SELF-REPORTING] Skipping error publish - error reporting disabled");
            return;
        }
    }

    let timeout_duration = Duration::from_secs(cfg.common.error_publish_timeout_secs);
    let org = error_data.stream_params.org_id.clone();
    match enqueue_error_with_timeout(ReportingData::Error(Box::new(error_data)), timeout_duration)
        .await
    {
        Ok(()) => log::debug!("[SELF-REPORTING] queued error data for org={org}"),
        Err(e) => {
            metrics::SELF_REPORTING_TIMEOUT_ERRORS
                .with_label_values(&["error"])
                .inc();
            log::warn!("[SELF-REPORTING] dropped error data for org={org}: {e}");
        }
    }
}

/// Writes every buffered row before the node stops, ahead of the ingester's WAL flush.
///
/// Ungated: every node role buffers rows, and trigger records are always buffered.
pub async fn flush(deadline: Duration) {
    let deadline = Instant::now() + deadline;
    let Some([usage, error]) = REPORTERS.get() else {
        for buffer in [&*USAGE_BUFFER, &*ERROR_BUFFER] {
            buffer.close();
            let dropped = buffer.drop_all(DropReason::Shutdown);
            if dropped > 0 {
                log::error!(
                    "[SELF-REPORTING] shutdown dropped {dropped} rows: the workers never started"
                );
            }
        }
        return;
    };
    tokio::join!(usage.shutdown(deadline), error.shutdown(deadline));
    let left = deadline.saturating_duration_since(Instant::now());
    usage
        .write_health(HealthState::Stopping, left.max(Duration::from_secs(1)))
        .await;
}

pub async fn report_request_usage_stats(
    stats: RequestStats,
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
    usage_type: UsageType,
    num_functions: u16,
    timestamp: i64,
) {
    record_request_usage_stats(
        stats,
        org_id,
        stream_name,
        stream_type,
        usage_type,
        num_functions,
        timestamp,
    );
}

/// `report_request_usage_stats` for a caller that cannot await, such as a `Drop`.
pub fn record_request_usage_stats(
    stats: RequestStats,
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
    usage_type: UsageType,
    num_functions: u16,
    timestamp: i64,
) {
    let event: UsageEvent = usage_type.into();
    if matches!(event, UsageEvent::Ingestion) {
        metrics::INGEST_RECORDS
            .with_label_values(&[org_id, stream_type.as_str()])
            .inc_by(stats.records as u64);
        metrics::INGEST_BYTES
            .with_label_values(&[org_id, stream_type.as_str()])
            .inc_by((stats.size * SIZE_IN_MB) as u64);
    }

    #[cfg(not(feature = "enterprise"))]
    if !get_config().common.usage_reporting_enabled {
        return;
    }

    let now = DateTime::from_timestamp_micros(timestamp).unwrap();
    let request_body = stats.request_body.unwrap_or_else(|| usage_type.to_string());
    let user_email = stats.user_email.unwrap_or_default();
    let mut usages = Vec::with_capacity(if num_functions > 0 { 2 } else { 1 });

    if num_functions > 0 {
        usages.push(UsageData {
            _timestamp: timestamp,
            event: UsageEvent::Functions,
            day: now.day(),
            hour: now.hour(),
            month: now.month(),
            year: now.year(),
            event_time_hour: format!(
                "{:04}{:02}{:02}{:02}",
                now.year(),
                now.month(),
                now.day(),
                now.hour()
            ),
            org_id: org_id.to_owned(),
            org_name: None,
            request_body: request_body.clone(),
            function: None,
            size: stats.size,
            scan_files: stats.scan_files,
            unit: "MB".to_owned(),
            user_email: user_email.clone(),
            response_time: stats.response_time,
            num_records: stats.records * num_functions as i64,
            dropped_records: stats.dropped_records,
            stream_type,
            stream_name: stream_name.to_owned(),
            min_ts: None,
            max_ts: None,
            cached_ratio: None,
            compressed_size: None,
            search_type: stats.search_type,
            search_event_context: stats.search_event_context.clone(),
            trace_id: None,
            took_wait_in_queue: stats.took_wait_in_queue,
            result_cache_ratio: None,
            is_partial: stats.is_partial,
            work_group: None,
            node_name: stats.node_name.clone(),
            dashboard_info: stats.dashboard_info.clone(),
            peak_memory_usage: stats.peak_memory_usage,
            region: None,
        });
    }

    usages.push(UsageData {
        _timestamp: timestamp,
        event,
        day: now.day(),
        hour: now.hour(),
        month: now.month(),
        year: now.year(),
        event_time_hour: format!(
            "{:04}{:02}{:02}{:02}",
            now.year(),
            now.month(),
            now.day(),
            now.hour()
        ),
        org_id: org_id.to_owned(),
        org_name: None,
        request_body,
        size: if matches!(
            event,
            UsageEvent::NewIncident | UsageEvent::IncidentReAnalysis
        ) {
            stats.records as f64
        } else {
            stats.size
        },
        scan_files: stats.scan_files,
        unit: if matches!(
            event,
            UsageEvent::NewIncident | UsageEvent::IncidentReAnalysis
        ) {
            "Count".to_owned()
        } else {
            "MB".to_owned()
        },
        user_email,
        response_time: stats.response_time,
        function: stats.function,
        num_records: stats.records,
        dropped_records: stats.dropped_records,
        stream_type,
        stream_name: stream_name.to_owned(),
        min_ts: stats.min_ts,
        max_ts: stats.max_ts,
        cached_ratio: stats.cached_ratio,
        compressed_size: None,
        search_type: stats.search_type,
        search_event_context: stats.search_event_context,
        trace_id: stats.trace_id,
        took_wait_in_queue: stats.took_wait_in_queue,
        result_cache_ratio: stats.result_cache_ratio,
        is_partial: stats.is_partial,
        work_group: stats.work_group,
        node_name: stats.node_name,
        dashboard_info: stats.dashboard_info,
        peak_memory_usage: stats.peak_memory_usage,
        region: None,
    });

    report_usage(usages);
}

/// Buffers usage rows; never blocks, and a row past the memory quota is dropped and counted.
pub fn report_usage(usages: Vec<UsageData>) {
    #[cfg(not(feature = "enterprise"))]
    if !get_config().common.usage_reporting_enabled {
        return;
    }
    for usage in usages {
        let _ = USAGE_BUFFER.push(ReportingData::Usage(Box::new(usage)));
    }
}

pub async fn enqueue(data: ReportingData) -> Result<(), String> {
    buffer_for(&data)
        .enqueue(data)
        .await
        .map_err(|error| error.to_string())
}

pub fn try_enqueue(data: ReportingData) -> Result<(), mpsc::error::TrySendError<ReportingMessage>> {
    buffer_for(&data).try_enqueue(data)
}

pub async fn enqueue_error_with_timeout(
    data: ReportingData,
    timeout: std::time::Duration,
) -> Result<(), EnqueueError> {
    ERROR_BUFFER.enqueue_with_timeout(data, timeout).await
}

#[inline]
pub fn http_report_metrics(
    start: std::time::Instant,
    org_id: &str,
    stream_type: StreamType,
    code: &str,
    uri: &str,
    search_type: &str,
    search_group: &str,
) {
    let uri = format!("/api/org/{uri}");
    let labels = [
        uri.as_str(),
        code,
        org_id,
        stream_type.as_str(),
        search_type,
        search_group,
    ];
    metrics::HTTP_RESPONSE_TIME
        .with_label_values(&labels)
        .observe(start.elapsed().as_secs_f64());
    metrics::HTTP_INCOMING_REQUESTS
        .with_label_values(&labels)
        .inc();
}

fn new_buffer() -> Arc<ReportingBuffer> {
    Arc::new(ReportingBuffer::new(
        get_config().common.usage_batch_size,
        QUOTA.clone(),
    ))
}

fn buffer_for(data: &ReportingData) -> &'static ReportingBuffer {
    match data {
        ReportingData::Error(_) => &ERROR_BUFFER,
        _ => &USAGE_BUFFER,
    }
}

fn publish_interval() -> Duration {
    let cfg = get_config();
    #[cfg(feature = "enterprise")]
    let secs = config::enterprise_usage_publish_interval(&cfg);
    #[cfg(not(feature = "enterprise"))]
    let secs = cfg.common.usage_publish_interval;
    Duration::from_secs(secs.max(1) as u64)
}

async fn run_worker(guard: WorkerGuard, worker_id: usize) {
    let reporter = guard.0.clone();
    let mut tick = time::interval_at(Instant::now() + reporter.interval, reporter.interval);
    tick.set_missed_tick_behavior(MissedTickBehavior::Delay);
    loop {
        reporter.retry_due(Some(worker_id), None).await;
        let stop = reporter.stop.notified();
        tokio::pin!(stop);
        stop.as_mut().enable();
        if reporter.buffer.is_closed() {
            break;
        }
        let next_retry = reporter
            .next_due()
            .unwrap_or_else(|| Instant::now() + reporter.interval);
        let partial = tokio::select! {
            _ = &mut stop => break,
            _ = reporter.buffer.notified() => false,
            _ = tick.tick() => true,
            _ = time::sleep_until(next_retry) => false,
        };
        reporter.drain(worker_id, partial).await;
    }
}

async fn run_health(reporter: Arc<Reporter>) {
    let mut tick = time::interval_at(Instant::now() + reporter.interval, reporter.interval);
    tick.set_missed_tick_behavior(MissedTickBehavior::Delay);
    loop {
        let stop = reporter.stop.notified();
        tokio::pin!(stop);
        stop.as_mut().enable();
        if reporter.buffer.is_closed() {
            break;
        }
        tokio::select! {
            _ = &mut stop => break,
            _ = tick.tick() => {}
        }
        reporter
            .write_health(HealthState::Running, reporter.interval)
            .await;
    }
}

/// Exponential from 1 s to the 60 s cap, less up to a quarter of jitter so nodes spread out.
fn backoff(attempts: u32) -> Duration {
    let base = RETRY_FIRST
        .saturating_mul(1 << attempts.saturating_sub(1).min(6))
        .min(RETRY_CAP);
    let spread = base.as_millis() as u64 / 4 + 1;
    let jitter = RandomState::new().hash_one(attempts) % spread;
    base - Duration::from_millis(jitter)
}

fn count_dropped_usage_rows(write: &PendingWrite) {
    if write.kind != RowKind::Usage {
        return;
    }
    for row in write.rows.iter() {
        let event = row.get("event").and_then(json::Value::as_str);
        count_dropped_usage(event.unwrap_or("unknown"), 1);
    }
}

fn node_identity() -> (String, String) {
    let roles: Vec<String> = LOCAL_NODE.role.iter().map(ToString::to_string).collect();
    (LOCAL_NODE.name.clone(), roles.join(","))
}

/// Nothing panics while these locks are held, so a poisoned lock still holds valid data.
fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

#[cfg(test)]
mod tests {
    use config::meta::self_reporting::usage::TriggerDataType;
    use tokio::sync::{Barrier, watch};

    use super::*;

    #[derive(Clone, Copy, Debug)]
    enum Mode {
        Ok,
        /// Every write waits until this many writes are in flight at once.
        Together(usize),
        Stall,
        Ambiguous,
        /// The first write asks for a retry; every write takes 10 ms.
        SlowRetryFirst,
        /// Plans two writes per batch; the first asks for a retry, every later write stalls.
        RetryThenStall,
        /// The first write asks for a retry, and the retry stalls.
        RetryStalls,
        /// Like `Ambiguous`, and the first health write fails.
        AmbiguousHealthFailsFirst,
        /// Every write asks for a retry.
        AlwaysRetry,
    }

    /// Plans one write per batch and records what reached each destination.
    struct Stub {
        mode: Mode,
        together: Barrier,
        calls: AtomicUsize,
        written: watch::Sender<usize>,
        health: Mutex<Vec<HealthRow>>,
    }

    impl Stub {
        fn new(mode: Mode) -> Arc<Self> {
            let parties = match mode {
                Mode::Together(n) => n,
                _ => 1,
            };
            Arc::new(Self {
                mode,
                together: Barrier::new(parties),
                calls: AtomicUsize::new(0),
                written: watch::Sender::new(0),
                health: Mutex::new(Vec::new()),
            })
        }

        async fn wait_written(&self, rows: usize) {
            let mut seen = self.written.subscribe();
            let _ = seen.wait_for(|n| *n >= rows).await;
        }

        fn written(&self) -> usize {
            *self.written.borrow()
        }

        fn healthy(&self) -> Vec<bool> {
            lock(&self.health).iter().map(|row| row.healthy).collect()
        }
    }

    #[async_trait]
    impl BatchPublisher for Stub {
        async fn plan(&self, _worker_id: usize, batch: Vec<ReportingData>) -> Vec<PendingWrite> {
            let rows: Vec<json::Value> = batch
                .iter()
                .map(|_| json::json!({"event": "Ingestion"}))
                .collect();
            let meta = Destination::Stream {
                org: META_ORG_ID.to_string(),
                stream: "usage".to_string(),
            };
            let rows = Arc::new(rows);
            let mut writes = vec![PendingWrite::new(RowKind::Usage, meta, rows.clone())];
            if matches!(self.mode, Mode::RetryThenStall) {
                let org = Destination::Stream {
                    org: "default".to_string(),
                    stream: "usage".to_string(),
                };
                writes.push(PendingWrite::new(RowKind::Usage, org, rows));
            }
            writes
        }

        async fn write(&self, write: &PendingWrite) -> WriteOutcome {
            if write.kind == RowKind::Health {
                if matches!(self.mode, Mode::AmbiguousHealthFailsFirst)
                    && self.calls.fetch_add(1, Ordering::Relaxed) == 0
                {
                    return WriteOutcome::Retry("unavailable".to_string());
                }
                let row = json::from_value(write.rows[0].clone()).unwrap();
                lock(&self.health).push(row);
                return WriteOutcome::Written;
            }
            match self.mode {
                Mode::Ok => {}
                Mode::Together(_) => {
                    self.together.wait().await;
                }
                Mode::Stall => std::future::pending::<()>().await,
                Mode::Ambiguous | Mode::AmbiguousHealthFailsFirst => {
                    return WriteOutcome::Ambiguous("reset".to_string());
                }
                Mode::RetryThenStall | Mode::RetryStalls => {
                    if self.calls.fetch_add(1, Ordering::Relaxed) == 0 {
                        return WriteOutcome::Retry("unavailable".to_string());
                    }
                    std::future::pending::<()>().await;
                }
                Mode::AlwaysRetry => {
                    self.calls.fetch_add(1, Ordering::Relaxed);
                    return WriteOutcome::Retry("unavailable".to_string());
                }
                Mode::SlowRetryFirst => {
                    if self.calls.fetch_add(1, Ordering::Relaxed) == 0 {
                        return WriteOutcome::Retry("unavailable".to_string());
                    }
                    time::sleep(Duration::from_millis(10)).await;
                }
            }
            self.written.send_modify(|n| *n += write.rows.len());
            WriteOutcome::Written
        }
    }

    fn buffer(batch_size: usize) -> Arc<ReportingBuffer> {
        Arc::new(ReportingBuffer::new(
            batch_size,
            Arc::new(ByteQuota::new(usize::MAX / 2)),
        ))
    }

    fn trigger_row() -> ReportingData {
        ReportingData::Trigger(Box::new(TriggerData {
            org: "default".to_string(),
            module: TriggerDataType::Alert,
            key: "alert".to_string(),
            ..Default::default()
        }))
    }

    #[tokio::test(start_paused = true)]
    async fn workers_publish_in_parallel() {
        let stub = Stub::new(Mode::Together(2));
        let buffer = buffer(2);
        let _reporter = Reporter::start(buffer.clone(), stub.clone(), 2, Duration::from_secs(60));
        for _ in 0..4 {
            buffer.push(trigger_row()).unwrap();
        }
        // Each write waits for the other one, so publishing one batch at a time never finishes.
        time::timeout(Duration::from_secs(1), stub.wait_written(4))
            .await
            .expect("two batches were never written at the same time");
    }

    #[test]
    fn flush_after_worker_runtime_dropped_delivers_every_row() {
        let paused = || {
            tokio::runtime::Builder::new_current_thread()
                .enable_time()
                .start_paused(true)
                .build()
                .unwrap()
        };
        let stub = Stub::new(Mode::Ok);
        let row_bytes = trigger_row().estimated_bytes();
        let buffer = Arc::new(ReportingBuffer::new(
            100,
            Arc::new(ByteQuota::new(12 * row_bytes)),
        ));
        let workers = paused();
        let reporter = workers.block_on(async {
            Reporter::start(buffer.clone(), stub.clone(), 2, Duration::from_secs(60))
        });
        for _ in 0..5 {
            buffer.push(trigger_row()).unwrap();
        }
        // Retries hold the rest of the quota; taking needs no room, so shutdown drains every row.
        let _retries: Vec<_> = std::iter::from_fn(|| buffer.hold(row_bytes)).collect();
        drop(workers);

        paused().block_on(async {
            reporter
                .shutdown(Instant::now() + SHUTDOWN_FLUSH_DEADLINE)
                .await
        });
        assert_eq!(stub.written(), 5);
        assert!(buffer.is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn due_retry_runs_while_the_buffer_stays_busy() {
        let stub = Stub::new(Mode::SlowRetryFirst);
        let buffer = buffer(1);
        let reporter = Reporter::start(buffer.clone(), stub.clone(), 1, Duration::from_secs(60));
        for _ in 0..1000 {
            buffer.push(trigger_row()).unwrap();
        }
        // Draining 1000 rows takes 10 s; the retry is due after at most 1 s.
        time::sleep(Duration::from_secs(2)).await;
        assert!(!buffer.is_empty());
        assert!(
            reporter.next_due().is_none(),
            "the due retry waited for the buffer to empty"
        );
    }

    #[tokio::test(start_paused = true)]
    async fn a_write_still_refused_after_every_retry_is_counted() {
        let stub = Stub::new(Mode::AlwaysRetry);
        let buffer = buffer(1);
        let reporter = Reporter::start(buffer.clone(), stub.clone(), 1, Duration::from_secs(60));
        buffer.push(trigger_row()).unwrap();
        time::sleep(Duration::from_secs(3600)).await;
        assert_eq!(stub.calls.load(Ordering::Relaxed), MAX_RETRIES as usize + 1);
        assert_eq!(buffer.stats().take().refused, 1);
        assert!(reporter.next_due().is_none());
    }

    #[tokio::test(start_paused = true)]
    async fn shutdown_counts_rows_a_stuck_worker_holds() {
        // The stuck write may have landed; buffered rows and a waiting retry certainly did not.
        for (mode, expected) in [(Mode::Stall, (1, 2)), (Mode::RetryThenStall, (1, 3))] {
            let stub = Stub::new(mode);
            let buffer = buffer(1);
            let reporter =
                Reporter::start(buffer.clone(), stub.clone(), 1, Duration::from_secs(60));
            for _ in 0..3 {
                buffer.push(trigger_row()).unwrap();
            }
            time::sleep(Duration::from_secs(1)).await;
            reporter
                .shutdown(Instant::now() + Duration::from_secs(1))
                .await;
            let counts = buffer.stats().take();
            assert_eq!((counts.ambiguous, counts.dropped), expected);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn health_row_unhealthy_within_one_interval() {
        let interval = Duration::from_secs(60);
        // Health flags of the rows written at 60, 120 and 180 s after one row is pushed.
        for (mode, expected) in [
            (Mode::Ok, &[true, true, true][..]),
            (Mode::Stall, &[true, true, false]),
            (Mode::RetryStalls, &[true, true, false]),
            (Mode::Ambiguous, &[false, true, true]),
            (Mode::AmbiguousHealthFailsFirst, &[false, true]),
        ] {
            let stub = Stub::new(mode);
            let buffer = buffer(1);
            let reporter = Reporter::start(buffer.clone(), stub.clone(), 1, interval);
            reporter.spawn_health();
            buffer.push(trigger_row()).unwrap();
            time::sleep(3 * interval + Duration::from_secs(1)).await;
            assert_eq!(stub.healthy(), expected, "{mode:?}");
            reporter.shutdown(Instant::now()).await;
        }
    }
}
