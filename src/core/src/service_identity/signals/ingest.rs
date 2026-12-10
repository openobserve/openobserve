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

//! Rollup counts taken in the ingester's WAL-to-file merge, held per node, written to the
//! staging stream for the region's rollup owner.

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    sync::{
        Arc, LazyLock, Mutex,
        atomic::{AtomicBool, AtomicI64, AtomicU64, AtomicUsize, Ordering},
    },
};

use arrow::{
    array::{Array, Float64Array, Int64Array, RecordBatch, StringArray},
    compute::cast,
    datatypes::DataType,
};
use arrow_schema::Schema;
use config::{
    META_ORG_ID, TIMESTAMP_COL_NAME,
    cluster::LOCAL_NODE,
    memory::{MemoryConsumer, memory_budget},
    meta::{
        service_identity::{
            O2_SERVICE_ENV, O2_SERVICE_IMAGE, O2_SERVICE_VERSION, O2_SERVICE_WHERE,
            SERVICE_SIGNAL_PARTIALS_STREAM,
        },
        stream::StreamType,
    },
    utils::time::{SECOND_MICRO_SECS, now_micros},
};
use o2_enterprise::enterprise::service_identity::signals::{
    mappers::{self, WindowCtx},
    sql::{RUM_STREAM, normalise_page},
};
use search::merge::BatchObserver;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::merge::{
    Dropped, Drops, ErrorCounts, KIND_STAGE_DROPPED, Partials, PodCounts, RumCounts, Source,
    SpanCounts, StagedRow, StreamPartial, Taken, max_text, min_text, observe_hist, window_us,
};
use crate::traces::service_graph::v4::{
    MAX_BACKLOG_MICROS, resolution::write_snapshot_file, schedule::align_down,
};

/// Days the staging stream keeps: the owner reads back as far as its 24 h backlog plus lateness.
pub const STAGING_RETENTION_DAYS: i64 = 2;
const PARENT: &str = "reference_parent_span_id";
const K8S_NAMESPACE: &str = "service_k8s_namespace_name";
const K8S_POD: &str = "service_k8s_pod_name";
const K8S_CONTAINER: &str = "service_k8s_container_name";
// T3's COALESCE order and kinds (ENT `sql.rs` `K8S_WORKLOADS`); the SQL comparison test pins it.
const K8S_WORKLOADS: [(&str, &str); 6] = [
    ("service_k8s_deployment_name", "deployment"),
    ("service_k8s_statefulset_name", "statefulset"),
    ("service_k8s_daemonset_name", "daemonset"),
    ("service_k8s_cronjob_name", "cronjob"),
    ("service_k8s_job_name", "job"),
    ("service_k8s_replicaset_name", "replicaset"),
];
// K1's namespace, pod, container and image columns per stream (ENT `build_k1_sql`).
const K1_COLUMNS: [(&str, [&str; 4]); 2] = [
    (
        "kube_pod_container_info",
        ["namespace", "pod", "container", "image"],
    ),
    (
        "k8s_container_ready",
        [
            "k8s_namespace_name",
            "k8s_pod_name",
            "k8s_container_name",
            "container_image_tag",
        ],
    ),
];
// RUM durations are nanoseconds and the writer's vitals are seconds (ENT `series::VITALS`).
const NANOS: f64 = 1e9;
// Span durations are microseconds and the writer's latency is seconds.
const MICROS: f64 = 1e6;
// A staged row's payload bound, so one row never fills an ingest request.
const MAX_ROW_BYTES: usize = 256 * 1024;
// Taken records dated before they landed, or by an owner whose clock runs behind, are re-listed.
const TAKEN_OVERLAP_MICROS: i64 = 600 * SECOND_MICRO_SECS;

// Counts whose files are in the file list, waiting for the next staging flush.
static STAGED: LazyLock<Mutex<Partials>> = LazyLock::new(Default::default);
static ROOM: LazyLock<Arc<Room>> = LazyLock::new(|| Arc::new(Room::new(ingest_quota())));
// Rows written or failed, kept until a taken record names them and written again meanwhile.
static OUTBOX: LazyLock<Mutex<Vec<Held>>> = LazyLock::new(Default::default);
static BATCH_SEQ: AtomicU64 = AtomicU64::new(0);
// The node and its process start, so a restarted node never reuses a batch id.
static SENDER: LazyLock<String> = LazyLock::new(|| format!("{}-{}", LOCAL_NODE.uuid, now_micros()));
static FLUSHING: LazyLock<tokio::sync::Mutex<()>> = LazyLock::new(Default::default);
static LOADED: AtomicBool = AtomicBool::new(false);
// When this node last listed the taken records.
static CHECKED: AtomicI64 = AtomicI64::new(0);
static SENDER_CUTOVER: AtomicI64 = AtomicI64::new(0);
// When each pending segment first failed to count or decode, and whether its counts were
// discarded, until it leaves the WAL.
static COUNT_FAILURES: LazyLock<Mutex<HashMap<String, (i64, bool)>>> =
    LazyLock::new(Default::default);
static STAGED_BYTES: LazyLock<prometheus::IntCounter> = LazyLock::new(|| {
    prometheus::register_int_counter!(
        "o2_service_signals_staged_bytes_total",
        "Bytes of ingest-counted rollup partials this ingester wrote to the staging stream"
    )
    .expect("service signals staged bytes metric")
});
/// A staging row this node keeps until a written window took it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Held {
    pub row: StagedRow,
    /// When its last copy was answered; 0 while none was.
    pub written: i64,
}

/// One flush: its time, this node's ids, how long a row waits for its record, C once known, and
/// the bytes held rows may take; past them the oldest are dropped and counted.
pub struct Stage<'a> {
    pub now: i64,
    pub node: &'a str,
    pub sender: &'a str,
    pub wait: i64,
    pub cutover: Option<i64>,
    pub quota: usize,
}

/// What a node keeps on its disk between flushes, so a restart loses no committed count.
#[derive(Default, Serialize, Deserialize)]
struct Saved {
    staged: Partials,
    held: Vec<Held>,
}

/// One merge's counts, held until its file is in the file list.
#[derive(Clone)]
pub struct FileCounts(Arc<Mutex<Pending>>);

impl FileCounts {
    pub fn observer(&self) -> BatchObserver {
        let counts = self.clone();
        BatchObserver(Arc::new(move |batch| counts.observe(batch)))
    }

    pub fn observe(&self, batch: &RecordBatch) {
        let mut pending = self.0.lock().expect("service signals pending counts");
        let windows = count_batch(&pending.shape, batch, pending.interval);
        let batch = Partials {
            windows: windows
                .into_iter()
                .map(|(start, partial)| {
                    (
                        (
                            pending.org.clone(),
                            pending.source,
                            pending.stream.clone(),
                            start,
                        ),
                        partial,
                    )
                })
                .collect(),
        };
        let pending = &mut *pending;
        let (dropped, took) = pending.room.pend(&mut pending.partials, batch);
        pending.held += took;
        pending.dropped.add(dropped);
    }

    /// The columns counting reads, so a stored file can be decoded projected to them.
    pub fn columns(&self) -> Vec<String> {
        let pending = self.0.lock().expect("service signals pending counts");
        let mut columns = vec![TIMESTAMP_COL_NAME];
        match &pending.shape {
            Shape::Traces { .. } => {
                columns.extend([
                    "service_name",
                    O2_SERVICE_WHERE,
                    "span_kind",
                    "span_status",
                    PARENT,
                    O2_SERVICE_VERSION,
                    O2_SERVICE_IMAGE,
                    O2_SERVICE_ENV,
                    "operation_name",
                    "duration",
                    K8S_NAMESPACE,
                    K8S_POD,
                    K8S_CONTAINER,
                ]);
                columns.extend(K8S_WORKLOADS.map(|(column, _)| column));
            }
            Shape::Rum => columns.extend([
                "service",
                "env",
                "version",
                "type",
                "view_id",
                "session_id",
                "view_url",
                "error_id",
                "error_stack",
                "error_handling_stack",
                "error_type",
                "error_message",
                "error_handling",
                "view_largest_contentful_paint",
                "view_interaction_to_next_paint",
                "view_cumulative_layout_shift",
                "view_loading_time",
            ]),
            Shape::K1 { columns: k1, .. } => {
                columns.extend(k1);
                columns.extend(["image_id", "k8s_cluster"]);
            }
        }
        columns.into_iter().map(str::to_string).collect()
    }

    /// Drops a partly counted file's counts, counted, so its commit adds nothing.
    pub fn discard(&self) {
        let mut pending = self.0.lock().expect("service signals pending counts");
        let held = std::mem::take(&mut pending.held);
        pending.room.release(held);
        // At least one, so a file that failed before its first cell still shows as a drop.
        let over_budget = std::mem::take(&mut pending.partials).cells().max(1) as u64;
        let org = pending.org.clone();
        pending.dropped.note(
            &org,
            Drops {
                capped: 0,
                over_budget,
            },
        );
    }

    /// For a failed `segment` that cannot be uploaded: past `budget` µs its counts are discarded
    /// and counted, once until it leaves the WAL; `true` that one time.
    pub fn discard_once_past_budget(&self, segment: &str, budget: i64) -> bool {
        self.discard_once_past_budget_in(
            &mut COUNT_FAILURES
                .lock()
                .expect("service signals count failures"),
            (segment, now_micros(), budget),
            &STAGED,
        )
    }

    /// The merged file is in the file list, so its counts join the node's buffer.
    pub fn commit(self) {
        self.commit_into(&STAGED);
    }

    fn commit_into(self, staged: &Mutex<Partials>) {
        let (partials, dropped, held, room) = {
            let mut pending = self.0.lock().expect("service signals pending counts");
            (
                std::mem::take(&mut pending.partials),
                std::mem::take(&mut pending.dropped),
                std::mem::take(&mut pending.held),
                pending.room.clone(),
            )
        };
        dropped.count();
        let mut staged = staged.lock().expect("service signals staged counts");
        room.commit(&mut staged, partials, held).count();
    }

    fn discard_once_past_budget_in(
        &self,
        failures: &mut HashMap<String, (i64, bool)>,
        (segment, now, budget): (&str, i64, i64),
        staged: &Mutex<Partials>,
    ) -> bool {
        let Some((since, discarded)) = failures.get_mut(segment) else {
            return false;
        };
        if now - *since < budget || std::mem::replace(discarded, true) {
            return false;
        }
        self.discard();
        // The commit adds nothing; it only counts the drop.
        self.clone().commit_into(staged);
        true
    }
}

struct Pending {
    org: String,
    source: Source,
    stream: String,
    shape: Shape,
    interval: i64,
    partials: Partials,
    dropped: Dropped,
    room: Arc<Room>,
    /// Bytes its counts took from the room.
    held: usize,
}

impl Drop for Pending {
    // A merge whose file never reached the file list gives its room back.
    fn drop(&mut self) {
        self.room.release(self.held);
    }
}

/// The ingest quota, one byte count shared by the committed counts, every merge's pending counts
/// and the outbox's held rows.
struct Room {
    quota: usize,
    /// What the committed counts held when they last changed.
    staged: AtomicUsize,
    /// What the outbox held when it last changed.
    outbox: AtomicUsize,
    pending: Mutex<usize>,
}

impl Room {
    fn new(quota: usize) -> Self {
        Self {
            quota,
            staged: AtomicUsize::new(0),
            outbox: AtomicUsize::new(0),
            pending: Mutex::new(0),
        }
    }

    /// Merges `batch` into one merge's counts within the room the rest leave; returns the drops
    /// and the bytes taken.
    fn pend(&self, partials: &mut Partials, batch: Partials) -> (Dropped, usize) {
        let mut pending = self.pending.lock().expect("service signals pending bytes");
        let held = self.counts_and_outbox().saturating_add(*pending);
        let room = self.quota.saturating_sub(held);
        let mut budget = room;
        let dropped = partials.absorb_within(batch, &mut budget);
        let took = room - budget;
        *pending += took;
        (dropped, took)
    }

    /// Moves one merge's counts, which took `held` bytes, into `staged` within the room the other
    /// merges leave.
    fn commit(&self, staged: &mut Partials, partials: Partials, held: usize) -> Dropped {
        let mut pending = self.pending.lock().expect("service signals pending bytes");
        *pending = pending.saturating_sub(held);
        let outbox = self.outbox.load(Ordering::Relaxed);
        let dropped = staged.absorb(
            partials,
            self.quota.saturating_sub(pending.saturating_add(outbox)),
        );
        self.note(staged);
        dropped
    }

    fn release(&self, held: usize) {
        let mut pending = self.pending.lock().expect("service signals pending bytes");
        *pending = pending.saturating_sub(held);
    }

    fn note(&self, staged: &Partials) {
        self.staged.store(staged.bytes(), Ordering::Relaxed);
    }

    fn note_outbox(&self, held: usize) {
        self.outbox.store(held, Ordering::Relaxed);
    }

    /// The bytes the outbox may hold: what the committed and pending counts leave.
    fn outbox_room(&self) -> usize {
        let pending = *self.pending.lock().expect("service signals pending bytes");
        let staged = self.staged.load(Ordering::Relaxed);
        self.quota.saturating_sub(staged.saturating_add(pending))
    }

    fn counts_and_outbox(&self) -> usize {
        self.staged.load(Ordering::Relaxed) + self.outbox.load(Ordering::Relaxed)
    }

    fn bytes(&self) -> usize {
        let pending = *self.pending.lock().expect("service signals pending bytes");
        self.counts_and_outbox() + pending
    }
}

/// What one stream's files are counted for, from its schema when the merge starts.
enum Shape {
    Traces {
        has_parent: bool,
        pods: Option<PodShape>,
    },
    Rum,
    K1 {
        columns: [&'static str; 4],
        image_id: bool,
        cluster: bool,
    },
}

/// T3's present workload and container columns.
struct PodShape {
    workloads: Vec<(&'static str, &'static str)>,
    container: bool,
}

/// `window, service, where_key, version, image, operation` of a batch's span group.
type SpanSlot<'a> = (
    i64,
    &'a str,
    &'a str,
    &'a str,
    Option<&'a str>,
    Option<&'a str>,
);
/// `window, service, where_key, version, namespace, pod, workload, container`.
type PodSlot<'a> = (
    i64,
    &'a str,
    &'a str,
    &'a str,
    Option<&'a str>,
    &'a str,
    Option<&'a str>,
    Option<&'a str>,
);
/// `window, service, env, version, error_type, error_message, error_handling`.
type ErrorSlot<'a> = (
    i64,
    &'a str,
    Option<&'a str>,
    Option<&'a str>,
    Option<&'a str>,
    Option<&'a str>,
    Option<&'a str>,
);

/// `window, service, env, version` of a batch's R1 group.
type RumSlot<'a> = (i64, &'a str, Option<&'a str>, Option<&'a str>);
/// R1's slot, then the normalised page.
type PageSlot<'a> = (i64, &'a str, Option<&'a str>, Option<&'a str>, String);

/// One batch's columns, read as text or numbers whatever type the file stored them in.
struct Rows<'a> {
    batch: &'a RecordBatch,
    ts: &'a Int64Array,
    interval: i64,
}

impl Rows<'_> {
    fn text(&self, name: &str) -> Option<StringArray> {
        let col = cast(self.batch.column_by_name(name)?, &DataType::Utf8).ok()?;
        col.as_any().downcast_ref::<StringArray>().cloned()
    }

    fn number(&self, name: &str) -> Option<Float64Array> {
        let col = cast(self.batch.column_by_name(name)?, &DataType::Float64).ok()?;
        col.as_any().downcast_ref::<Float64Array>().cloned()
    }

    fn ts_at(&self, row: usize) -> Option<i64> {
        self.ts.is_valid(row).then(|| self.ts.value(row))
    }
}

/// T3's columns of one batch.
struct PodCols {
    namespace: Option<StringArray>,
    pod: Option<StringArray>,
    container: Option<StringArray>,
    workloads: Vec<(Option<StringArray>, &'static str)>,
}

impl PodCols {
    fn of(rows: &Rows, shape: &PodShape) -> Self {
        Self {
            namespace: rows.text(K8S_NAMESPACE),
            pod: rows.text(K8S_POD),
            container: shape.container.then(|| rows.text(K8S_CONTAINER)).flatten(),
            workloads: shape
                .workloads
                .iter()
                .map(|(column, kind)| (rows.text(column), *kind))
                .collect(),
        }
    }

    /// The first present workload name and its kind, as T3's COALESCE and CASE pick them.
    fn workload_at(&self, row: usize) -> (Option<&str>, Option<&str>) {
        self.workloads
            .iter()
            .find_map(|(col, kind)| text_at(col, row).map(|name| (Some(name), Some(*kind))))
            .unwrap_or((None, None))
    }
}

/// Counts for a merge of `stream`'s files: trace streams, `_rumdata` and the two K1 streams.
pub fn for_merge(
    org: &str,
    stream_type: StreamType,
    stream: &str,
    schema: &Schema,
) -> Option<FileCounts> {
    if !config::get_config().service_versions.enabled {
        return None;
    }
    file_counts(org, stream_type, stream, schema, ROOM.clone())
}

/// Records when this ingester started counting, retrying until stored: C waits for every marker.
pub async fn mark_started() {
    let at = now_micros();
    let mut wait = 1;
    while let Err(error) = db::service_signals::put_stage_since(&LOCAL_NODE.uuid, at).await {
        log::error!(
            "[ServiceSignals] could not record when this ingester counts from, retrying in {wait}s: {error}"
        );
        tokio::time::sleep(std::time::Duration::from_secs(wait)).await;
        wait = (wait * 2).min(60);
    }
}

/// Records that `segment` failed to count or decode; returns how long it has failed, in µs.
pub fn count_failed(segment: &str) -> i64 {
    count_failed_in(
        &mut COUNT_FAILURES
            .lock()
            .expect("service signals count failures"),
        segment,
        now_micros(),
    )
}

/// Whether `segment` failed to count and waits for another try.
pub fn counting_waits(segment: &str) -> bool {
    COUNT_FAILURES
        .lock()
        .expect("service signals count failures")
        .contains_key(segment)
}

/// The segments left the WAL; only that forgets a failure, so a waiting segment stays alone.
pub fn forget_count_failures(segments: impl Iterator<Item = String>) {
    forget_in(
        &mut COUNT_FAILURES
            .lock()
            .expect("service signals count failures"),
        segments,
    );
}

/// Writes the node's committed counts to the staging stream and queues their RUM versions; each
/// row is kept, and written again, until a taken record names it.
pub async fn flush() {
    let _one = FLUSHING.lock().await;
    load_once().await;
    let now = now_micros();
    let fresh = {
        let mut staged = STAGED.lock().expect("service signals staged counts");
        let fresh = staged.take_due(now);
        ROOM.note(&staged);
        fresh
    };
    queue_rum_versions(&fresh).await;
    let taken = taken_since(now).await;
    let stage = Stage {
        now,
        node: &LOCAL_NODE.uuid,
        sender: &SENDER,
        wait: confirm_wait(),
        cutover: sender_cutover().await,
        quota: ROOM.outbox_room(),
    };
    let due = stage_rows(&OUTBOX, fresh, &stage, &taken);
    ROOM.note_outbox(outbox_bytes());
    // Saved before the write, so a restart resends these rows under the same batch ids.
    save_now().await;
    let bytes = write_due(&OUTBOX, due, now, write_rows).await;
    save_now().await;
    if bytes > 0 {
        STAGED_BYTES.inc_by(bytes as u64);
        log::debug!("[ServiceSignals] staged {bytes} bytes of ingest counts");
    }
}

/// Saves the node's unwritten counts and held rows at shutdown, after any flush in flight.
pub async fn save() {
    let _one = FLUSHING.lock().await;
    let staged = !STAGED
        .lock()
        .expect("service signals staged counts")
        .windows
        .is_empty();
    if staged || LOADED.load(Ordering::Relaxed) {
        // Loaded first, so a saved file no flush has read yet is kept, not overwritten.
        load_once().await;
        save_now().await;
    }
}

/// Drops held rows a taken record names, rows before C and rows past the backlog; adds `fresh`
/// as new rows and returns every row due to be written now.
pub fn stage_rows(
    outbox: &Mutex<Vec<Held>>,
    mut fresh: Partials,
    stage: &Stage<'_>,
    taken: &[Taken],
) -> Vec<StagedRow> {
    let cutoff = stage.now - MAX_BACKLOG_MICROS;
    let mut aged = fresh.drop_before(cutoff);
    let mut held = outbox.lock().expect("service signals outbox");
    held.retain(|kept| {
        let row = &kept.row;
        if taken
            .iter()
            .any(|record| record.end_of(&row.batch_id).is_some())
        {
            return false;
        }
        match stage.cutover {
            // SQL counts the windows before C.
            Some(cutover) if row.window_start < cutover => false,
            Some(_) if row.window_start < cutoff => {
                *aged.entry(row.org.clone()).or_default() += row_cells(row);
                false
            }
            Some(_) => true,
            // Without C a written row matters only if C lands on its window, which is soon.
            None => {
                row.window_start >= cutoff
                    && (kept.written == 0 || stage.now - kept.written < stage.wait)
            }
        }
    });
    held.extend(
        staged_rows(fresh, stage.now, stage.node, stage.sender)
            .into_iter()
            .map(|row| Held { row, written: 0 }),
    );
    held.sort_by_key(|kept| kept.row.first_sent);
    hold_within(&mut held, stage.quota, &mut aged);
    for (org, n) in aged {
        super::writer::count_dropped(&org, KIND_STAGE_DROPPED, n);
    }
    held.iter()
        .filter(|kept| {
            kept.written == 0 || stage.cutover.is_some() && stage.now - kept.written >= stage.wait
        })
        .map(|kept| kept.row.clone())
        .collect()
}

/// Writes `due` per org; a written row waits for its taken record, a failed one is due again.
/// Returns the bytes written.
pub async fn write_due<W, WF>(
    outbox: &Mutex<Vec<Held>>,
    due: Vec<StagedRow>,
    now: i64,
    write: W,
) -> usize
where
    W: Fn(String, Vec<StagedRow>) -> WF,
    WF: std::future::Future<Output = anyhow::Result<usize>>,
{
    let mut by_org: BTreeMap<String, Vec<StagedRow>> = BTreeMap::new();
    for row in due {
        by_org.entry(row.org.clone()).or_default().push(row);
    }
    let (mut bytes, mut answered) = (0, HashSet::new());
    for (org, rows) in by_org {
        match write(org.clone(), rows.clone()).await {
            Ok(written) => {
                bytes += written;
                answered.extend(rows.into_iter().map(|row| row.batch_id));
            }
            Err(error) => log::warn!(
                "[ServiceSignals] org={org} staging write failed, {} rows wait: {error}",
                rows.len()
            ),
        }
    }
    for kept in outbox.lock().expect("service signals outbox").iter_mut() {
        if answered.contains(&kept.row.batch_id) {
            kept.written = now;
        }
    }
    bytes
}

/// Bytes the node's ingest quota holds: unstaged counts, pending merges and held staging rows.
pub fn used_bytes() -> usize {
    ROOM.bytes()
}

/// How long a written row waits for its taken record before it is written again: the last
/// window that reads its stamp closes two windows plus the delay later, and commits a tick on.
pub fn confirm_wait() -> i64 {
    let interval = o2_enterprise::enterprise::common::config::get_config()
        .service_signals
        .interval_secs as i64
        * SECOND_MICRO_SECS;
    2 * window_us() + super::merge::staging_delay() + 2 * interval
}

fn held_bytes(kept: &Held) -> usize {
    let row = &kept.row;
    std::mem::size_of::<Held>()
        + row.org.capacity()
        + row.node.capacity()
        + row.batch_id.capacity()
        + row.source_stream.capacity()
        + row.payload.capacity()
}

fn outbox_size(held: &[Held], capacity: usize) -> usize {
    let spare = capacity.saturating_sub(held.len()) * std::mem::size_of::<Held>();
    held.iter().map(held_bytes).sum::<usize>() + spare
}

/// Drops the oldest of `held`, sorted oldest first, until the rest fit `quota`; counts them in
/// `aged`.
fn hold_within(held: &mut Vec<Held>, quota: usize, aged: &mut BTreeMap<String, u64>) {
    let mut total: usize = held.iter().map(held_bytes).sum();
    let mut oldest = 0;
    while total > quota && oldest < held.len() {
        total -= held_bytes(&held[oldest]);
        *aged.entry(held[oldest].row.org.clone()).or_default() += row_cells(&held[oldest].row);
        oldest += 1;
    }
    held.drain(..oldest);
    // Rows and their spare room are both counted, so a drained burst gives its room back.
    held.shrink_to_fit();
}

fn ingest_quota() -> usize {
    memory_budget().quota(MemoryConsumer::ServiceVersionsIngest)
}

fn outbox_bytes() -> usize {
    let held = OUTBOX.lock().expect("service signals outbox");
    outbox_size(&held, held.capacity())
}

fn row_cells(row: &StagedRow) -> u64 {
    serde_json::from_str::<StreamPartial>(&row.payload).map_or(1, |p| p.cells() as u64)
}

/// The taken records committed since this node last looked, with an overlap for records dated
/// before they landed; none on a failed read, so rows wait and are written again.
async fn taken_since(now: i64) -> Vec<Taken> {
    let from = CHECKED.load(Ordering::Relaxed) - TAKEN_OVERLAP_MICROS;
    match db::service_signals::list_taken(Some(from)).await {
        Ok(records) => {
            CHECKED.store(now, Ordering::Relaxed);
            records
                .iter()
                .filter_map(|record| serde_json::from_slice(record).ok())
                .collect()
        }
        Err(error) => {
            log::warn!("[ServiceSignals] taken records unread, held rows wait: {error}");
            Vec::new()
        }
    }
}

/// C as this node last read it; it never moves once set.
async fn sender_cutover() -> Option<i64> {
    let known = SENDER_CUTOVER.load(Ordering::Relaxed);
    if known > 0 {
        return Some(known);
    }
    match db::service_signals::get_cutover().await {
        Ok(Some(at)) => {
            SENDER_CUTOVER.store(at, Ordering::Relaxed);
            Some(at)
        }
        Ok(None) => None,
        Err(error) => {
            log::warn!("[ServiceSignals] cutover unread: {error}");
            None
        }
    }
}

fn saved_path() -> std::path::PathBuf {
    std::path::Path::new(&config::get_config().common.data_cache_dir)
        .join("service_signals_stage")
        .join("held.json.zst")
}

/// Takes back what the previous process saved, once per process.
async fn load_once() {
    if LOADED.swap(true, Ordering::Relaxed) {
        return;
    }
    let path = saved_path();
    let read = tokio::task::spawn_blocking(move || -> anyhow::Result<Option<Saved>> {
        match std::fs::read(&path) {
            Ok(bytes) => Ok(Some(serde_json::from_slice(&zstd::decode_all(
                bytes.as_slice(),
            )?)?)),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error.into()),
        }
    })
    .await;
    match read {
        Ok(Ok(Some(saved))) => {
            log::info!(
                "[ServiceSignals] took back {} held staging rows and {} cells",
                saved.held.len(),
                saved.staged.cells()
            );
            take_back(saved, (&STAGED, &ROOM), &OUTBOX);
        }
        Ok(Ok(None)) => {}
        Ok(Err(error)) => log::warn!("[ServiceSignals] saved staging rows unreadable: {error}"),
        Err(error) => log::warn!("[ServiceSignals] saved staging rows not read: {error}"),
    }
}

/// Puts what the previous process saved back into the buffers, the counts first, under one quota.
fn take_back(saved: Saved, (staged, room): (&Mutex<Partials>, &Room), outbox: &Mutex<Vec<Held>>) {
    let mut partials = staged.lock().expect("service signals staged counts");
    room.commit(&mut partials, saved.staged, 0).count();
    drop(partials);
    let mut held = outbox.lock().expect("service signals outbox");
    held.extend(saved.held);
    held.sort_by_key(|kept| kept.row.first_sent);
    let mut aged = BTreeMap::new();
    hold_within(&mut held, room.outbox_room(), &mut aged);
    room.note_outbox(outbox_size(&held, held.capacity()));
    for (org, n) in aged {
        super::writer::count_dropped(&org, KIND_STAGE_DROPPED, n);
    }
}

async fn save_now() {
    let saved = Saved {
        staged: STAGED
            .lock()
            .expect("service signals staged counts")
            .clone(),
        held: OUTBOX.lock().expect("service signals outbox").clone(),
    };
    let path = saved_path();
    let written = tokio::task::spawn_blocking(move || -> anyhow::Result<()> {
        let json = serde_json::to_vec(&saved)?;
        write_snapshot_file(&path, &zstd::encode_all(json.as_slice(), 3)?)?;
        Ok(())
    })
    .await;
    match written {
        Ok(Ok(())) => {}
        Ok(Err(error)) => log::warn!("[ServiceSignals] staging rows not saved: {error}"),
        Err(error) => log::warn!("[ServiceSignals] staging save failed: {error}"),
    }
}

/// Cuts committed counts into staging rows of at most [`MAX_ROW_BYTES`] payload each.
fn staged_rows(partials: Partials, now: i64, node: &str, sender: &str) -> Vec<StagedRow> {
    let mut rows = Vec::new();
    let mut dropped = Dropped::default();
    for ((org, source, stream, window_start), partial) in partials.windows {
        for payload in payloads(partial, &org, &mut dropped) {
            let seq = BATCH_SEQ.fetch_add(1, Ordering::Relaxed);
            rows.push(StagedRow {
                stamp: 0,
                org: org.clone(),
                window_start,
                node: node.to_string(),
                batch_id: format!("{sender}-{seq}"),
                first_sent: now,
                source,
                source_stream: stream.clone(),
                payload,
            });
        }
    }
    dropped.count();
    rows
}

/// A partial serialized whole, or in pieces by key; only a key that alone passes the bound is
/// dropped, counted.
fn payloads(partial: StreamPartial, org: &str, dropped: &mut Dropped) -> Vec<String> {
    let encode = |partial: &StreamPartial| serde_json::to_string(partial).unwrap_or_default();
    let whole = encode(&partial);
    if whole.len() <= MAX_ROW_BYTES {
        return vec![whole];
    }
    let (mut out, mut current, mut size) = (Vec::new(), StreamPartial::default(), 0);
    for cell in partial.into_cells() {
        let len = encode(&cell).len();
        if len > MAX_ROW_BYTES {
            let drops = Drops {
                capped: 0,
                over_budget: 1,
            };
            dropped.note(org, drops);
            continue;
        }
        // A piece's cells cost no more together than apart, so a piece stays in the bound.
        if size + len > MAX_ROW_BYTES && current.cells() > 0 {
            out.push(encode(&std::mem::take(&mut current)));
            size = 0;
        }
        size += len;
        let mut unbounded = usize::MAX;
        current.absorb(cell, &mut unbounded);
    }
    if current.cells() > 0 {
        out.push(encode(&current));
    }
    out
}

/// Writes one org's rows with its service signals writer token, as the job writes its streams.
async fn write_rows(org: String, rows: Vec<StagedRow>) -> anyhow::Result<usize> {
    let records = rows
        .iter()
        .map(serde_json::to_value)
        .collect::<Result<Vec<_>, _>>()?;
    super::writer::write_logs(
        &org,
        SERVICE_SIGNAL_PARTIALS_STREAM,
        &records,
        STAGING_RETENTION_DAYS,
    )
    .await
}

/// Registers the RUM versions of committed counts, first and last seen, through the registry
/// queue; the merge is a min/max, so a version counted twice registers the same.
async fn queue_rum_versions(partials: &Partials) {
    for ((org, source, stream, start), partial) in &partials.windows {
        if *source != Source::Rum || partial.rum.is_empty() {
            continue;
        }
        let identity = db::service_identity::get_cached_overrides(org).await;
        let ctx = WindowCtx {
            org_id: org.clone(),
            source_stream: stream.clone(),
            window_start: *start,
            window_secs: window_us() / SECOND_MICRO_SECS,
            written_at: now_micros(),
            cluster: config::get_cluster_name(),
        };
        let hits: Vec<Value> = partial
            .rum
            .iter()
            .map(|((service, env, version), counts)| {
                json!({
                    "service": service,
                    "env": env,
                    "version": version,
                    "min_ts": counts.min_ts,
                    "max_ts": counts.max_ts,
                })
            })
            .collect();
        let observations = super::processor::bounded_observations(
            org,
            mappers::r1_observations(&ctx, &hits, &identity),
        );
        if !observations.is_empty() {
            db::service_versions::queue_observations(org, observations);
        }
    }
}

fn count_failed_in(failures: &mut HashMap<String, (i64, bool)>, segment: &str, now: i64) -> i64 {
    now - failures
        .entry(segment.to_string())
        .or_insert((now, false))
        .0
}

fn forget_in(failures: &mut HashMap<String, (i64, bool)>, segments: impl Iterator<Item = String>) {
    if failures.is_empty() {
        return;
    }
    for segment in segments {
        failures.remove(&segment);
    }
}

fn file_counts(
    org: &str,
    stream_type: StreamType,
    stream: &str,
    schema: &Schema,
    room: Arc<Room>,
) -> Option<FileCounts> {
    if org == META_ORG_ID || !infra::schema::is_service_source_stream(stream_type, stream) {
        return None;
    }
    let (source, shape) = shape_of(stream_type, stream, schema)?;
    Some(FileCounts(Arc::new(Mutex::new(Pending {
        org: org.to_string(),
        source,
        stream: stream.to_string(),
        shape,
        interval: window_us(),
        partials: Partials::default(),
        dropped: Dropped::default(),
        room,
        held: 0,
    }))))
}

fn shape_of(stream_type: StreamType, stream: &str, schema: &Schema) -> Option<(Source, Shape)> {
    let has = |column: &str| schema.field_with_name(column).is_ok();
    match stream_type {
        StreamType::Traces => Some((
            Source::Traces,
            Shape::Traces {
                has_parent: has(PARENT),
                pods: (has(K8S_NAMESPACE) && has(K8S_POD)).then(|| PodShape {
                    workloads: K8S_WORKLOADS
                        .into_iter()
                        .filter(|(column, _)| has(column))
                        .collect(),
                    container: has(K8S_CONTAINER),
                }),
            },
        )),
        StreamType::Logs if stream == RUM_STREAM => Some((Source::Rum, Shape::Rum)),
        StreamType::Metrics => {
            let (_, columns) = K1_COLUMNS.into_iter().find(|(name, _)| *name == stream)?;
            columns.iter().all(|column| has(column)).then_some((
                Source::K1,
                Shape::K1 {
                    columns,
                    image_id: has("image_id"),
                    cluster: has("k8s_cluster"),
                },
            ))
        }
        _ => None,
    }
}

fn count_batch(shape: &Shape, batch: &RecordBatch, interval: i64) -> BTreeMap<i64, StreamPartial> {
    let Some(ts) = batch
        .column_by_name(TIMESTAMP_COL_NAME)
        .and_then(|col| cast(col, &DataType::Int64).ok())
        .and_then(|col| col.as_any().downcast_ref::<Int64Array>().cloned())
    else {
        return BTreeMap::new();
    };
    let rows = Rows {
        batch,
        ts: &ts,
        interval,
    };
    match shape {
        Shape::Traces { has_parent, pods } => count_spans(&rows, *has_parent, pods.as_ref()),
        Shape::Rum => count_rum(&rows),
        Shape::K1 {
            columns,
            image_id,
            cluster,
        } => count_k1(&rows, columns, *image_id, *cluster),
    }
}

/// T1/T2 (request spans per operation, the rest per scope) and T3 of one batch.
fn count_spans(
    rows: &Rows,
    has_parent: bool,
    pods: Option<&PodShape>,
) -> BTreeMap<i64, StreamPartial> {
    let mut out: BTreeMap<i64, StreamPartial> = BTreeMap::new();
    let (service, where_key) = (rows.text("service_name"), rows.text(O2_SERVICE_WHERE));
    if service.is_none() || where_key.is_none() {
        return out;
    }
    let [kind, status, parent, version, image, env, operation] = [
        "span_kind",
        "span_status",
        PARENT,
        O2_SERVICE_VERSION,
        O2_SERVICE_IMAGE,
        O2_SERVICE_ENV,
        "operation_name",
    ]
    .map(|name| rows.text(name));
    let duration = rows.number("duration");
    let pod_cols = pods.map(|shape| PodCols::of(rows, shape));
    let mut spans: HashMap<SpanSlot, SpanCounts> = HashMap::new();
    let mut pod_counts: HashMap<PodSlot, PodCounts> = HashMap::new();
    for row in 0..rows.batch.num_rows() {
        let (Some(service), Some(where_key), Some(ts)) = (
            text_at(&service, row).filter(|s| !s.trim().is_empty()),
            text_at(&where_key, row).filter(|w| !w.trim().is_empty()),
            rows.ts_at(row),
        ) else {
            continue;
        };
        let window = align_down(ts, rows.interval);
        let version = text_at(&version, row).unwrap_or_default();
        let env = text_at(&env, row);
        let request = matches!(text_at(&kind, row), Some("2" | "5"))
            || (has_parent && text_at(&parent, row).is_none_or(str::is_empty));
        let slot = (
            window,
            service,
            where_key,
            version,
            text_at(&image, row).filter(|image| !image.is_empty()),
            request.then(|| text_at(&operation, row).unwrap_or_default()),
        );
        let counts = spans.entry(slot).or_insert_with(|| SpanCounts::new(ts));
        counts.min_ts = counts.min_ts.min(ts);
        counts.max_ts = counts.max_ts.max(ts);
        max_text(&mut counts.env, env);
        if request {
            counts.requests += 1;
            counts.errors += u64::from(text_at(&status, row) == Some("ERROR"));
            if let Some(micros) = number_at(&duration, row) {
                observe_hist(&mut counts.latency, micros / MICROS);
            }
        }
        if let Some(cols) = &pod_cols
            && let Some(pod) = text_at(&cols.pod, row).filter(|p| !p.trim().is_empty())
        {
            let (workload, kind) = cols.workload_at(row);
            let slot = (
                window,
                service,
                where_key,
                version,
                text_at(&cols.namespace, row),
                pod,
                workload,
                text_at(&cols.container, row),
            );
            let counts = pod_counts.entry(slot).or_insert_with(|| PodCounts::new(ts));
            counts.spans += 1;
            counts.min_ts = counts.min_ts.min(ts);
            counts.max_ts = counts.max_ts.max(ts);
            max_text(&mut counts.env, env);
            max_text(&mut counts.kind, kind);
        }
    }
    for ((window, service, where_key, version, image, operation), counts) in spans {
        out.entry(window).or_default().spans.insert(
            (
                service.to_string(),
                where_key.to_string(),
                version.to_string(),
                image.map(str::to_string),
                operation.map(str::to_string),
            ),
            counts,
        );
    }
    for ((window, service, where_key, version, namespace, pod, workload, container), counts) in
        pod_counts
    {
        out.entry(window).or_default().pods.insert(
            (
                service.to_string(),
                where_key.to_string(),
                version.to_string(),
                namespace.map(str::to_string),
                pod.to_string(),
                workload.map(str::to_string),
                container.map(str::to_string),
            ),
            counts,
        );
    }
    out
}

/// R1, R2 and R3 of one `_rumdata` batch.
fn count_rum(rows: &Rows) -> BTreeMap<i64, StreamPartial> {
    let mut out: BTreeMap<i64, StreamPartial> = BTreeMap::new();
    let Some(service) = rows.text("service") else {
        return out;
    };
    let [
        env,
        version,
        kind,
        view_id,
        session,
        url,
        error_id,
        stack,
        handling_stack,
    ] = [
        "env",
        "version",
        "type",
        "view_id",
        "session_id",
        "view_url",
        "error_id",
        "error_stack",
        "error_handling_stack",
    ]
    .map(|name| rows.text(name));
    let groups = ["error_type", "error_message", "error_handling"].map(|name| rows.text(name));
    let [lcp, inp, cls, loading] = [
        "view_largest_contentful_paint",
        "view_interaction_to_next_paint",
        "view_cumulative_layout_shift",
        "view_loading_time",
    ]
    .map(|name| rows.number(name));
    let service = Some(service);
    let mut rum: HashMap<RumSlot, RumCounts> = HashMap::new();
    let mut errors: HashMap<ErrorSlot, ErrorCounts> = HashMap::new();
    let mut pages: HashMap<PageSlot, RumCounts> = HashMap::new();
    for row in 0..rows.batch.num_rows() {
        let (Some(name), Some(ts)) = (
            text_at(&service, row).filter(|s| !s.trim().is_empty()),
            rows.ts_at(row),
        ) else {
            continue;
        };
        let window = align_down(ts, rows.interval);
        let (env, version) = (text_at(&env, row), text_at(&version, row));
        let event = text_at(&kind, row);
        let (is_view, is_error) = (event == Some("view"), event == Some("error"));
        let view = text_at(&view_id, row);
        // `_rumdata` writes 0 for a view without paint or interaction; only CLS has a real 0.
        let positive = |col: &Option<Float64Array>| number_at(col, row).filter(|v| *v > 0.0);
        let vitals = if is_view {
            [
                positive(&lcp).map(|v| v / NANOS),
                positive(&inp).map(|v| v / NANOS),
                number_at(&cls, row),
            ]
        } else {
            [None; 3]
        };
        let r1 = rum
            .entry((window, name, env, version))
            .or_insert_with(|| RumCounts::new(ts));
        observe_rum(r1, ts, is_view, is_error, view, vitals);
        if let Some(session) = text_at(&session, row) {
            r1.sessions.add(session.as_bytes());
        }
        if is_view && let Some(value) = positive(&loading) {
            observe_hist(&mut r1.loading, value / NANOS);
        }
        let page = normalise_page(text_at(&url, row).unwrap_or_default());
        let r3 = pages
            .entry((window, name, env, version, page))
            .or_insert_with(|| RumCounts::new(ts));
        observe_rum(r3, ts, is_view, is_error, view, vitals);
        if is_error {
            let [error_type, message, handling] = [0, 1, 2].map(|i| text_at(&groups[i], row));
            let slot = (window, name, env, version, error_type, message, handling);
            let r2 = errors.entry(slot).or_insert_with(|| ErrorCounts::new(ts));
            r2.count += 1;
            r2.min_ts = r2.min_ts.min(ts);
            r2.max_ts = r2.max_ts.max(ts);
            let sample = format!(
                "{ts}|{}|{}",
                text_at(&error_id, row).unwrap_or_default(),
                text_at(&url, row).unwrap_or_default()
            );
            max_text(&mut r2.sample, Some(&sample));
            min_text(
                &mut r2.stack,
                text_at(&stack, row).or(text_at(&handling_stack, row)),
            );
        }
    }
    let owned = |v: Option<&str>| v.map(str::to_string);
    for ((window, service, env, version), counts) in rum {
        out.entry(window)
            .or_default()
            .rum
            .insert((service.to_string(), owned(env), owned(version)), counts);
    }
    for ((window, service, env, version, page), counts) in pages {
        out.entry(window).or_default().pages.insert(
            (service.to_string(), owned(env), owned(version), page),
            counts,
        );
    }
    for ((window, service, env, version, error_type, message, handling), counts) in errors {
        out.entry(window).or_default().errors.insert(
            (
                service.to_string(),
                owned(env),
                owned(version),
                owned(error_type),
                owned(message),
                owned(handling),
            ),
            counts,
        );
    }
    out
}

/// K1's distinct (namespace, pod, container, image, image_id, k8s_cluster) of one batch.
fn count_k1(
    rows: &Rows,
    columns: &[&str; 4],
    image_id: bool,
    cluster: bool,
) -> BTreeMap<i64, StreamPartial> {
    let [namespace, pod, container, image] = columns.map(|name| rows.text(name));
    let digest = image_id.then(|| rows.text("image_id")).flatten();
    let k8s_cluster = cluster.then(|| rows.text("k8s_cluster")).flatten();
    let mut seen: HashSet<(i64, [Option<&str>; 6])> = HashSet::new();
    for row in 0..rows.batch.num_rows() {
        let Some(ts) = rows.ts_at(row) else {
            continue;
        };
        seen.insert((
            align_down(ts, rows.interval),
            [&namespace, &pod, &container, &image, &digest, &k8s_cluster]
                .map(|col| text_at(col, row)),
        ));
    }
    let mut out: BTreeMap<i64, StreamPartial> = BTreeMap::new();
    for (window, values) in seen {
        let [namespace, pod, container, image, digest, cluster] =
            values.map(|v| v.map(str::to_string));
        out.entry(window)
            .or_default()
            .k1
            .insert((namespace, pod, container, image, digest, cluster));
    }
    out
}

fn observe_rum(
    counts: &mut RumCounts,
    ts: i64,
    is_view: bool,
    is_error: bool,
    view: Option<&str>,
    [lcp, inp, cls]: [Option<f64>; 3],
) {
    counts.min_ts = counts.min_ts.min(ts);
    counts.max_ts = counts.max_ts.max(ts);
    counts.errors += u64::from(is_error);
    if let Some(view) = view {
        if is_view {
            counts.views.add(view.as_bytes());
        } else if is_error {
            counts.error_views.add(view.as_bytes());
        }
    }
    for (hist, value) in [
        (&mut counts.lcp, lcp),
        (&mut counts.inp, inp),
        (&mut counts.cls, cls),
    ] {
        if let Some(value) = value {
            observe_hist(hist, value);
        }
    }
}

fn text_at(col: &Option<StringArray>, row: usize) -> Option<&str> {
    col.as_ref()
        .filter(|col| col.is_valid(row))
        .map(|col| col.value(row))
}

fn number_at(col: &Option<Float64Array>, row: usize) -> Option<f64> {
    col.as_ref()
        .filter(|col| col.is_valid(row))
        .map(|col| col.value(row))
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;

    use arrow::{
        array::{ArrayRef, UInt32Array},
        compute::take_record_batch,
    };
    use arrow_schema::Field;
    use datafusion::{datasource::MemTable, logical_expr::AggregateUDF, prelude::SessionContext};
    use o2_enterprise::enterprise::{
        search::datafusion::udaf::ddsketch::{DDSketchAgg, DDSketchMergeAgg},
        service_identity::signals::{
            mappers::{self, K1Observation, PodRow, SignalRow, WindowCtx},
            series::{self, Delta, WindowGroup},
            sql,
        },
    };
    use serde_json::Value;

    use super::{super::merge, *};

    const W: i64 = 1_799_999_700_000_000;
    const OPERATIONS: usize = 25;
    // 2.5% from the 1, 2 and 4 ms bounds: SQL buckets a DDSketch (1% accuracy), ingest the value.
    const DURATIONS: [i64; 8] = [1_025, 1_950, 4_100, 975, 2_050, 12_345, 250_000, 0];

    enum Col {
        Text(Vec<Option<String>>),
        Int(Vec<Option<i64>>),
        Float(Vec<Option<f64>>),
    }

    #[derive(Debug, Default, PartialEq)]
    struct Rows {
        signals: Vec<SignalRow>,
        pods: Vec<PodRow>,
        k1: Vec<K1Observation>,
    }

    fn text(values: &[Option<&str>]) -> Col {
        Col::Text(values.iter().map(|v| v.map(str::to_string)).collect())
    }

    fn batch(columns: Vec<(&str, Col)>) -> RecordBatch {
        let (fields, arrays): (Vec<Field>, Vec<ArrayRef>) = columns
            .into_iter()
            .map(|(name, col)| match col {
                Col::Text(v) => (
                    Field::new(name, DataType::Utf8, true),
                    Arc::new(StringArray::from(v)) as ArrayRef,
                ),
                Col::Int(v) => (
                    Field::new(name, DataType::Int64, true),
                    Arc::new(Int64Array::from(v)) as ArrayRef,
                ),
                Col::Float(v) => (
                    Field::new(name, DataType::Float64, true),
                    Arc::new(Float64Array::from(v)) as ArrayRef,
                ),
            })
            .unzip();
        RecordBatch::try_new(Arc::new(Schema::new(fields)), arrays).unwrap()
    }

    /// Spans of 25 operations over two versions, pods of two workload kinds, roots and errors.
    fn spans(parent: bool, operation: bool) -> RecordBatch {
        let mut rows: Vec<[Option<String>; 12]> = Vec::new();
        let mut durations = Vec::new();
        for op in 0..OPERATIONS {
            for i in 0..((op * 7) % 11 + 1) {
                let n = rows.len();
                let kind = ["2", "5", "1", "3"][n % 4];
                let parent_id = match n % 3 {
                    0 => None,
                    1 => Some(""),
                    _ => Some("p1"),
                };
                let pod = n % 3;
                rows.push([
                    (n % 13 != 12).then(|| ["checkout", "cart"][op % 2].to_string()),
                    Some(format!("op{op:02}")),
                    Some(kind.to_string()),
                    Some(if n % 5 == 0 { "ERROR" } else { "OK" }.to_string()),
                    parent_id.map(str::to_string),
                    (n % 17 != 16).then(|| "k8s:c1/ns1".to_string()),
                    Some(["1.0", "2.0"][i % 2].to_string()),
                    // One env per scope: T1 keeps the first T2 row's env, in hit order.
                    (op % 2 == 0).then(|| "prod".to_string()),
                    Some(["img-a", ""][n % 2].to_string()),
                    Some(format!("pod-{pod}")),
                    (pod < 2).then(|| "checkout".to_string()),
                    (pod == 2).then(|| "cart-db".to_string()),
                ]);
                durations.push(Some(DURATIONS[n % DURATIONS.len()]));
            }
        }
        let column = |i: usize| Col::Text(rows.iter().map(|row| row[i].clone()).collect());
        let mut columns = vec![
            (
                TIMESTAMP_COL_NAME,
                Col::Int(
                    (0..rows.len())
                        .map(|n| Some(W + n as i64 * 1_000))
                        .collect(),
                ),
            ),
            ("service_name", column(0)),
            ("span_kind", column(2)),
            ("span_status", column(3)),
            ("duration", Col::Int(durations)),
            (O2_SERVICE_WHERE, column(5)),
            (O2_SERVICE_VERSION, column(6)),
            (O2_SERVICE_ENV, column(7)),
            (O2_SERVICE_IMAGE, column(8)),
            (K8S_NAMESPACE, text(&vec![Some("ns1"); rows.len()])),
            (K8S_POD, column(9)),
            (K8S_CONTAINER, text(&vec![Some("app"); rows.len()])),
            ("service_k8s_deployment_name", column(10)),
            ("service_k8s_statefulset_name", column(11)),
        ];
        if operation {
            columns.push(("operation_name", column(1)));
        }
        if parent {
            columns.push((PARENT, column(4)));
        }
        batch(columns)
    }

    /// Views, errors and actions of two versions; views and sessions span both nodes.
    fn rum(n: usize, views: usize, sessions: usize) -> RecordBatch {
        let urls = [
            Some("https://shop.example/cart/123?x=1"),
            Some("https://shop.example/item/0b6c1c5e-2a3d-4e5f-8a9b-0c1d2e3f4a5b/7#frag"),
            Some("/checkout/"),
            None,
        ];
        let kinds: Vec<&str> = (0..n)
            .map(|i| ["view", "error", "action", "view", "error", "resource"][i % 6])
            .collect();
        let pick = |f: &dyn Fn(usize) -> Option<String>| Col::Text((0..n).map(f).collect());
        let number = |f: &dyn Fn(usize) -> Option<f64>| Col::Float((0..n).map(f).collect());
        let error =
            |i: usize, values: [&str; 2]| (kinds[i] == "error").then(|| values[i % 2].to_string());
        batch(vec![
            (
                TIMESTAMP_COL_NAME,
                Col::Int((0..n).map(|i| Some(W + i as i64 * 7_000)).collect()),
            ),
            (
                "service",
                pick(&|i| (i != n - 1).then(|| "web".to_string())),
            ),
            ("env", pick(&|i| (i % 3 != 0).then(|| "prod".to_string()))),
            (
                "version",
                pick(&|i| Some(["1.0.0", "2.0.0"][i * 2 / n].to_string())),
            ),
            ("type", pick(&|i| Some(kinds[i].to_string()))),
            ("view_id", pick(&|i| Some(format!("v{}", i % views)))),
            ("session_id", pick(&|i| Some(format!("s{}", i % sessions)))),
            ("view_url", pick(&|i| urls[i % 4].map(str::to_string))),
            ("error_type", pick(&|i| error(i, ["TypeError", "Network"]))),
            (
                "error_message",
                pick(&|i| error(i, ["x is undefined", "timeout"])),
            ),
            (
                "error_handling",
                pick(&|i| error(i, ["unhandled", "handled"])),
            ),
            (
                "error_id",
                pick(&|i| error(i, ["e1", "e2"]).map(|e| format!("{e}-{i}"))),
            ),
            (
                "error_stack",
                pick(&|i| (i % 4 == 1).then(|| "Error: x\n    at f (a.js:1:2)".to_string())),
            ),
            (
                "error_handling_stack",
                pick(&|i| error(i, ["b@b.js:3", "c@c.js:4"])),
            ),
            (
                "view_largest_contentful_paint",
                number(&|i| Some([0.0, 1.5e9, 2.2e9][i % 3])),
            ),
            (
                "view_interaction_to_next_paint",
                number(&|i| Some([2e8, 0.0][i % 2])),
            ),
            (
                "view_cumulative_layout_shift",
                number(&|i| (i % 5 != 4).then(|| [0.0, 0.12][i % 2])),
            ),
            ("view_loading_time", number(&|i| Some([0.0, 3e9][i % 2]))),
        ])
    }

    fn k1(stream: &str) -> RecordBatch {
        let rows = 4;
        let ts = Col::Int((0..rows).map(|i| Some(W + i as i64 * 15_000_000)).collect());
        let pods = text(&[Some("pod-0"), Some("pod-1"), Some("pod-0"), Some("pod-2")]);
        match stream {
            "kube_pod_container_info" => batch(vec![
                (TIMESTAMP_COL_NAME, ts),
                ("namespace", text(&[Some("ns1"); 4])),
                ("pod", pods),
                ("container", text(&[Some("app"); 4])),
                (
                    "image",
                    text(&[
                        Some("registry.example/checkout:1.0"),
                        Some("registry.example/checkout:2.0"),
                        Some("registry.example/checkout:1.0"),
                        None,
                    ]),
                ),
                (
                    "image_id",
                    text(&[
                        Some("registry.example/checkout@sha256:aaaa"),
                        None,
                        Some("registry.example/checkout@sha256:aaaa"),
                        None,
                    ]),
                ),
                ("k8s_cluster", text(&[Some("c1"); 4])),
            ]),
            _ => batch(vec![
                (TIMESTAMP_COL_NAME, ts),
                ("k8s_namespace_name", text(&[Some("ns1"); 4])),
                ("k8s_pod_name", pods),
                ("k8s_container_name", text(&[Some("app"); 4])),
                (
                    "container_image_tag",
                    text(&[Some("2.0"), Some("2.0"), Some("2.0"), Some("2.1")]),
                ),
            ]),
        }
    }

    fn window_ctx(stream: &str) -> WindowCtx {
        WindowCtx {
            org_id: "o".to_string(),
            source_stream: stream.to_string(),
            window_start: W,
            window_secs: 300,
            written_at: W,
            cluster: "c".to_string(),
        }
    }

    /// The processor's mapping of window hits, the same for both paths.
    fn mapped(stream: &str, source: Source, folded: bool, [a, b, c]: [Vec<Value>; 3]) -> Rows {
        let (ctx, org) = (window_ctx(stream), Default::default());
        let mut rows = Rows::default();
        match source {
            Source::Traces if folded => {
                let t2 = mappers::map_t2(&ctx, &a, &org);
                rows.signals.extend(mappers::fold_t1(&t2));
                rows.signals.extend(
                    t2.into_iter()
                        .filter(|row| row.operation.as_deref() != Some(sql::OTHER_OPERATION)),
                );
                rows.pods = mappers::map_t3(&ctx, &b);
            }
            Source::Traces => {
                rows.signals = mappers::map_t1(&ctx, &a, &org);
                rows.pods = mappers::map_t3(&ctx, &b);
            }
            Source::Rum => {
                rows.signals.extend(mappers::map_r1(&ctx, &a, &org));
                rows.signals.extend(mappers::map_r2(&ctx, &b, &org));
                rows.signals.extend(mappers::map_r3(&ctx, &c, &org));
            }
            Source::K1 => rows.k1 = mappers::map_k1(&ctx, &a),
        }
        rows
    }

    async fn run(ctx: &SessionContext, sql: Option<String>) -> Vec<Value> {
        let Some(sql) = sql else {
            return Vec::new();
        };
        let batches = ctx.sql(&sql).await.unwrap().collect().await.unwrap();
        config::utils::arrow::record_batches_to_json_rows(&batches.iter().collect::<Vec<_>>())
            .unwrap()
            .into_iter()
            .map(Value::Object)
            .collect()
    }

    /// Path (i): today's window SQL over the batch, through the mappers.
    async fn by_sql(stream: &str, source: Source, data: &RecordBatch) -> Rows {
        let ctx = SessionContext::new();
        ctx.register_udaf(AggregateUDF::from(DDSketchAgg::new()));
        ctx.register_udaf(AggregateUDF::from(DDSketchMergeAgg::new()));
        let table = MemTable::try_new(data.schema(), vec![vec![data.clone()]]).unwrap();
        ctx.register_table(stream, Arc::new(table)).unwrap();
        let cols: HashSet<String> = data
            .schema()
            .fields()
            .iter()
            .map(|f| f.name().clone())
            .collect();
        let (start, end) = (W, W + 300 * SECOND_MICRO_SECS);
        match source {
            Source::Traces => {
                let folded = sql::build_t2_folded_sql(stream, start, end, &cols, sql::T2_TOP_N);
                let is_folded = folded.is_some();
                let spans = match folded {
                    Some(_) => run(&ctx, folded).await,
                    None => run(&ctx, sql::build_t1_sql(stream, start, end, &cols)).await,
                };
                let pods = run(&ctx, sql::build_t3_sql(stream, start, end, &cols)).await;
                mapped(stream, source, is_folded, [spans, pods, vec![]])
            }
            Source::Rum => {
                let r1 = run(&ctx, sql::build_r1_sql(stream, start, end, &cols)).await;
                let r2 = run(
                    &ctx,
                    sql::build_r2_sql(stream, start, end, &cols, sql::R2_TOP_N),
                )
                .await;
                let r3 = run(
                    &ctx,
                    sql::build_r3_sql(stream, start, end, &cols, sql::R3_TOP_N),
                )
                .await;
                mapped(stream, source, false, [r1, r2, r3])
            }
            Source::K1 => {
                let hits = run(&ctx, sql::build_k1_sql(stream, start, end, &cols)).await;
                mapped(stream, source, false, [hits, vec![], vec![]])
            }
        }
    }

    /// Path (ii): each node counts its rows in two merges and stages them; the owner reads the
    /// rows back as the stream returns them and merges.
    fn by_staging(stream: &str, kind: StreamType, data: &RecordBatch, nodes: usize) -> Rows {
        let mut stored = Vec::new();
        let operation = data
            .column_by_name("operation_name")
            .map(|col| col.as_any().downcast_ref::<StringArray>().unwrap().clone());
        for node in 0..nodes {
            // Whole operations go to one node, so each node's own top 20 differs from the global
            // one.
            let rows: Vec<u32> = (0..data.num_rows())
                .filter(|row| {
                    let key = operation
                        .as_ref()
                        .map_or(*row, |ops| ops.value(*row)[2..].parse().unwrap());
                    key % nodes == node
                })
                .map(|row| row as u32)
                .collect();
            let staged = Mutex::new(Partials::default());
            for part in rows.chunks(rows.len().div_ceil(2).max(1)) {
                let counts = file_counts("o", kind, stream, &data.schema(), unbounded()).unwrap();
                let indices = UInt32Array::from(part.to_vec());
                let mut part = take_record_batch(data, &indices).unwrap();
                // One node reads as pack.rs decodes a single segment, projected to `columns()`.
                if nodes == 1 {
                    let schema = part.schema();
                    let read: Vec<usize> = counts
                        .columns()
                        .iter()
                        .filter_map(|column| schema.index_of(column).ok())
                        .collect();
                    part = part.project(&read).unwrap();
                }
                counts.observe(&part);
                counts.commit_into(&staged);
            }
            let flushed = W + 60 * SECOND_MICRO_SECS;
            let node = format!("node-{node}");
            for row in staged_rows(staged.into_inner().unwrap(), flushed, &node, &node) {
                stored.push((landed(&row, flushed), flushed));
            }
        }
        let (interval, delay) = (window_us(), merge::staging_delay());
        let window = owner_read(&stored, W, W, W + interval + delay, |_| true);
        let (source, _) = shape_of(kind, stream, &data.schema()).unwrap();
        let partial =
            |key: &(Source, String)| window.partials.get(key).cloned().unwrap_or_default();
        match source {
            Source::Traces => {
                let folded = data.schema().field_with_name("operation_name").is_ok();
                let hits = merge::trace_hits(&partial(&(source, stream.to_string())), folded);
                mapped(stream, source, folded, [hits.spans, hits.pods, vec![]])
            }
            Source::Rum => {
                let hits = merge::rum_hits(&partial(&(source, stream.to_string())));
                mapped(stream, source, false, [hits.r1, hits.r2, hits.r3])
            }
            Source::K1 => mapped(
                stream,
                source,
                false,
                [
                    merge::k1_hits(&partial(&(source, stream.to_string()))),
                    vec![],
                    vec![],
                ],
            ),
        }
    }

    /// A row as the staging stream holds it: sent without a stamp, stamped by the server at `at`.
    fn landed(row: &StagedRow, at: i64) -> StagedRow {
        let wire = serde_json::to_value(row).unwrap();
        assert!(
            wire.get("_timestamp").is_none(),
            "the node never stamps a row"
        );
        StagedRow {
            stamp: at,
            ..serde_json::from_value(wire).unwrap()
        }
    }

    /// The owner's read at `at` of one window over `stored`, rows with the time each became
    /// searchable, taking the batch ids `take` accepts.
    fn owner_read(
        stored: &[(StagedRow, i64)],
        start: i64,
        cutover: i64,
        at: i64,
        take: impl Fn(&str) -> bool,
    ) -> merge::StagedWindow {
        let (interval, delay) = (window_us(), merge::staging_delay());
        let (from, to) = merge::read_range(start, interval, delay);
        let read = stored
            .iter()
            .filter(|(row, searchable)| {
                *searchable <= at && (from..to).contains(&row.stamp) && row.window_start <= start
            })
            .map(|(row, _)| row.clone())
            .collect();
        merge::merge_rows(read, start, cutover, take)
    }

    /// What the writer and detection read: the series groups, row identity and bounds, pods, K1.
    fn written(
        mut rows: Rows,
    ) -> (
        Vec<WindowGroup>,
        BTreeSet<String>,
        Vec<PodRow>,
        Vec<K1Observation>,
    ) {
        let mut groups = series::window_groups(rows.signals.iter(), &rows.pods);
        for (_, delta) in groups.iter_mut().flat_map(|group| group.cells.iter_mut()) {
            if let Delta::Hist(hist) = delta {
                hist.sum = (hist.sum * 1e6).round() / 1e6;
            }
        }
        let identity = rows
            .signals
            .iter()
            .map(|row| {
                format!(
                    "{}|{}|{}|{}|{}|{:?}|{:?}|{:?}|{:?}|{}|{}|{:?}|{:?}|{:?}",
                    row.signal,
                    row.service,
                    row.where_key,
                    row.env,
                    row.version,
                    row.image,
                    row.operation,
                    row.page,
                    row.error_fingerprint,
                    row.min_ts,
                    row.max_ts,
                    row.sample_ts,
                    row.sample_error_id,
                    row.sample_stack_top,
                )
            })
            .collect();
        rows.pods
            .sort_by(|a, b| format!("{a:?}").cmp(&format!("{b:?}")));
        rows.k1
            .sort_by(|a, b| format!("{a:?}").cmp(&format!("{b:?}")));
        (groups, identity, rows.pods, rows.k1)
    }

    #[tokio::test]
    async fn ingest_merge_equals_window_sql() {
        let cases = [
            (
                "spans with parents",
                "default",
                StreamType::Traces,
                spans(true, true),
            ),
            (
                "spans without the parent column",
                "default",
                StreamType::Traces,
                spans(false, true),
            ),
            (
                "spans without operations (T1)",
                "default",
                StreamType::Traces,
                spans(true, false),
            ),
            ("rum", RUM_STREAM, StreamType::Logs, rum(24, 5, 3)),
            (
                "rum past the sparse HLL range",
                RUM_STREAM,
                StreamType::Logs,
                rum(9_600, 9_600, 4_800),
            ),
            (
                "kube_pod_container_info",
                "kube_pod_container_info",
                StreamType::Metrics,
                k1("kube_pod_container_info"),
            ),
            (
                "k8s_container_ready",
                "k8s_container_ready",
                StreamType::Metrics,
                k1("k8s_container_ready"),
            ),
        ];
        for (case, stream, kind, data) in cases {
            let (source, _) = shape_of(kind, stream, &data.schema()).unwrap();
            let mut sql_rows = by_sql(stream, source, &data).await;
            let sql_distinct = distinct(&mut sql_rows);
            let expected = written(sql_rows);
            assert!(
                !expected.0.is_empty() || !expected.3.is_empty(),
                "{case}: nothing to compare"
            );
            let dense = sql_distinct
                .values()
                .flatten()
                .any(|v| v.is_some_and(|v| v > 512));
            assert_eq!(
                dense,
                case.ends_with("HLL range"),
                "{case}: dense HLL range"
            );
            for nodes in [1, 2] {
                let mut rows = by_staging(stream, kind, &data, nodes);
                let pushed = distinct(&mut rows);
                assert_eq!(written(rows), expected, "{case} on {nodes} node(s)");
                assert_eq!(
                    pushed.len(),
                    sql_distinct.len(),
                    "{case} on {nodes} node(s)"
                );
                for ((key, got), (_, want)) in pushed.iter().zip(&sql_distinct) {
                    for (got, want) in got.iter().zip(want) {
                        let (got, want) = (got.unwrap_or(0) as f64, want.unwrap_or(0) as f64);
                        // Small counts are exact on both sides; larger ones are both estimates.
                        let slack = if want > 100.0 { 0.03 * want } else { 0.0 };
                        assert!(
                            (got - want).abs() <= slack,
                            "{case} {nodes} {key}: {got} vs {want}"
                        );
                    }
                }
            }
        }
    }

    /// Takes the HLL estimates out of the rows, by row identity, so the rest compares exactly.
    fn distinct(rows: &mut Rows) -> BTreeMap<String, [Option<u64>; 3]> {
        rows.signals
            .iter_mut()
            .map(|row| {
                let key = format!(
                    "{}|{}|{}|{}|{}|{:?}|{:?}",
                    row.signal,
                    row.service,
                    row.where_key,
                    row.env,
                    row.version,
                    row.page,
                    row.error_fingerprint
                );
                (
                    key,
                    [
                        row.views.take(),
                        row.error_views.take(),
                        row.sessions.take(),
                    ],
                )
            })
            .collect()
    }

    fn unbounded() -> Arc<Room> {
        Arc::new(Room::new(usize::MAX))
    }

    #[test]
    fn counts_join_only_after_file_list_commit() {
        let data = spans(true, true);
        let counts = |org: &str, room: &Arc<Room>| {
            file_counts(
                org,
                StreamType::Traces,
                "default",
                &data.schema(),
                room.clone(),
            )
            .unwrap()
        };
        let (staged, room) = (Mutex::new(Partials::default()), unbounded());
        let failed = counts("o", &room);
        failed.observe(&data);
        assert!(staged.lock().unwrap().is_empty() && room.bytes() > 0);
        // The file list write failed: the mover drops these counts and their room, and merges the
        // files again.
        drop(failed);
        assert_eq!(room.bytes(), 0);
        let retried = counts("o", &room);
        retried.observe(&data);
        retried.commit_into(&staged);
        let once = Mutex::new(Partials::default());
        let alone = counts("o", &unbounded());
        alone.observe(&data);
        alone.commit_into(&once);
        let (whole, cells) = {
            let once = once.lock().unwrap();
            (once.bytes(), once.cells() as u64)
        };
        assert_eq!(room.bytes(), whole);
        assert_eq!(staged.into_inner().unwrap(), once.into_inner().unwrap());
        // Pending and committed counts share the node's quota: past it they are dropped and
        // counted, and what stays fits.
        let org = "over-quota-org";
        let before = super::super::writer::dropped(org, KIND_STAGE_DROPPED);
        let (tight, room) = (
            Mutex::new(Partials::default()),
            Arc::new(Room::new(whole / 2)),
        );
        let over = counts(org, &room);
        over.observe(&data);
        let held = room.bytes();
        let beside = counts(org, &room);
        beside.observe(&data);
        assert!(held > 0 && room.bytes() <= whole / 2);
        drop(beside);
        assert_eq!(room.bytes(), held);
        over.commit_into(&tight);
        let kept = tight.into_inner().unwrap();
        let dropped = super::super::writer::dropped(org, KIND_STAGE_DROPPED) - before;
        assert!(kept.bytes() <= whole / 2 && dropped > 0);
        assert_eq!(kept.cells() as u64 + dropped, cells);
        assert_eq!(room.bytes(), kept.bytes());
        // A merge into an existing entry that would grow past the quota is refused, not charged
        // later.
        let mut grown = Partials::default();
        grown.absorb(requests(org, 1), usize::MAX);
        let mut budget = 0;
        let mut latency = requests(org, 1);
        for partial in latency.windows.values_mut() {
            for counts in partial.spans.values_mut() {
                observe_hist(&mut counts.latency, 1_000.0);
            }
        }
        let plain = grown.bytes();
        // A new window whose every cell is refused gives its charge back, so repeated refusals
        // leave the room to the other merges.
        let room = Room::new(plain);
        let mut refusing = Partials::default();
        for _ in 0..3 {
            let (refused, took) = room.pend(&mut refusing, latency.clone());
            assert_eq!((refused.total(), took), (1, 0));
        }
        assert!(refusing.is_empty() && room.bytes() == 0);
        let (refused, took) = room.pend(&mut Partials::default(), requests(org, 1));
        assert_eq!((refused.total(), took), (0, plain));
        let refused = grown.absorb_within(latency, &mut budget);
        assert_eq!((refused.total(), grown.bytes()), (1, plain));
        // A failing segment is timed from its first failure; only leaving the WAL forgets it.
        let (t0, budget) = (W, 600 * SECOND_MICRO_SECS);
        let mut failures = HashMap::from([("pending@0".to_string(), (t0 - 3 * budget, false))]);
        let failing: Vec<i64> = [t0, t0 + budget]
            .into_iter()
            .map(|now| count_failed_in(&mut failures, "pack@0", now))
            .collect();
        assert_eq!(failing, [0, budget]);
        assert!(
            failures.contains_key("pending@0"),
            "a pending segment is never pruned"
        );
        forget_in(&mut failures, ["pack@0".to_string()].into_iter());
        assert_eq!(failures.keys().collect::<Vec<_>>(), ["pending@0"]);
        let org = "count-failed-org";
        let before = super::super::writer::dropped(org, KIND_STAGE_DROPPED);
        let uncounted = Mutex::new(Partials::default());
        let partly = counts(org, &unbounded());
        partly.observe(&data);
        let cells = partly.0.lock().unwrap().partials.cells() as u64;
        partly.discard();
        partly.commit_into(&uncounted);
        assert!(uncounted.into_inner().unwrap().is_empty());
        assert_eq!(
            super::super::writer::dropped(org, KIND_STAGE_DROPPED) - before,
            cells
        );
        // A segment with no upload path drops its counts once, and only past its budget.
        let before = super::super::writer::dropped(org, KIND_STAGE_DROPPED);
        let stuck = counts(org, &unbounded());
        let nothing = Mutex::new(Partials::default());
        count_failed_in(&mut failures, "hash@0", t0);
        let discarded: Vec<bool> = [t0 + budget - 1, t0 + budget, t0 + 3 * budget]
            .into_iter()
            .map(|now| {
                stuck.discard_once_past_budget_in(&mut failures, ("hash@0", now, budget), &nothing)
            })
            .collect();
        assert_eq!(discarded, [false, true, false]);
        assert_eq!(
            super::super::writer::dropped(org, KIND_STAGE_DROPPED) - before,
            1
        );
        assert!(nothing.into_inner().unwrap().is_empty());
        assert!(failures.contains_key("hash@0"), "it stays isolated");
    }

    /// What one staging write does with its rows.
    #[derive(Clone, Copy, Debug)]
    enum Write {
        Lands,
        /// The rows land but the answer is lost, so the node writes them again.
        LandsAnswerLost,
        /// The answer is lost and the rows land only at this time.
        LandsAnswerLostAt(i64),
        /// Answered at once, but stamped now and searchable only at this time.
        LandsSearchableAt(i64),
        Fails,
    }

    fn requests(org: &str, n: u64) -> Partials {
        let mut counts = SpanCounts::new(W + 1);
        counts.requests = n;
        let key = (
            "svc".to_string(),
            "k8s:c/ns".to_string(),
            "1".to_string(),
            None,
            None,
        );
        let partial = StreamPartial {
            spans: BTreeMap::from([(key, counts)]),
            ..Default::default()
        };
        Partials {
            windows: BTreeMap::from([(
                (org.to_string(), Source::Traces, "default".to_string(), W),
                partial,
            )]),
        }
    }

    #[tokio::test]
    async fn staging_rows_dedupe_on_batch_id_across_retries() {
        let interval = window_us();
        let delay = merge::staging_delay();
        let minute = 60 * SECOND_MICRO_SECS;
        // Window W is written at `written`; every window reading a stamp of W is written by
        // `after_reads`.
        let written = W + interval + delay;
        let after_reads = W + 3 * interval + delay;
        let aged = W + MAX_BACKLOG_MICROS + 2 * interval;
        // case, each write's outcome until a time (then it lands), then requests rolled up and
        // drops
        let cases = [
            ("written once", vec![], (5, 0)),
            (
                "answer lost, written again within the window",
                vec![(W + minute, Write::LandsAnswerLost)],
                (5, 0),
            ),
            (
                "first copy stalls past its window's read, then the resend",
                vec![(W + minute, Write::LandsAnswerLostAt(written + minute))],
                (5, 0),
            ),
            (
                "first copy lands after its resend",
                vec![(W + minute, Write::LandsAnswerLostAt(after_reads))],
                (5, 0),
            ),
            (
                "answered, searchable only after its window's read, taken by the next",
                vec![(W + minute, Write::LandsSearchableAt(written + minute))],
                (5, 0),
            ),
            (
                "answered, searchable between its window's write and that write's retry",
                vec![(W + minute, Write::LandsSearchableAt(written + minute / 4))],
                (5, 0),
            ),
            (
                "answered, searchable only after every read of its stamp, written again",
                vec![(W + minute, Write::LandsSearchableAt(after_reads + minute))],
                (5, 0),
            ),
            (
                "refused twice, then late",
                vec![(W + 2 * minute, Write::Fails)],
                (5, 0),
            ),
            (
                "refused past the backlog age",
                vec![(aged, Write::Fails)],
                (0, 1),
            ),
        ];
        // The last case holds rows past the node's memory quota, so the oldest are dropped.
        let cases = cases
            .into_iter()
            .map(|(case, writes, expected)| (case, writes, usize::MAX, expected))
            .chain([("held past the node's quota", vec![], 1, (0, 1))]);
        for (case, writes, quota, expected) in cases {
            let org = format!("dedupe {case}");
            let before = super::super::writer::dropped(&org, KIND_STAGE_DROPPED);
            let (outbox, stored) = (Mutex::new(Vec::new()), Mutex::new(Vec::new()));
            let (mut staged, mut taken, mut records) =
                (requests(&org, 5), Taken::default(), vec![]);
            let mut total = 0;
            for now in (W - 2 * minute..aged + interval).step_by(minute as usize) {
                let outcome = writes
                    .iter()
                    .find(|(until, _)| now < *until)
                    .map_or(Write::Lands, |(_, write)| *write);
                let stage = Stage {
                    now,
                    node: "node-a",
                    sender: "node-a-1",
                    wait: confirm_wait(),
                    cutover: Some(W),
                    quota,
                };
                let due = stage_rows(&outbox, staged.take_due(now), &stage, &records);
                let stored = &stored;
                write_due(&outbox, due, now, |_, rows| async move {
                    // Stamped as the server takes the rows, searchable once they are held.
                    let (stamp, searchable) = match outcome {
                        Write::Lands | Write::LandsAnswerLost => (Some(now), now),
                        Write::LandsAnswerLostAt(at) => (Some(at), at),
                        Write::LandsSearchableAt(at) => (Some(now), at),
                        Write::Fails => (None, 0),
                    };
                    if let Some(stamp) = stamp {
                        let copies = rows.iter().map(|row| (landed(row, stamp), searchable));
                        stored.lock().unwrap().extend(copies);
                    }
                    match outcome {
                        Write::Lands | Write::LandsSearchableAt(_) => Ok(1),
                        _ => Err(anyhow::anyhow!("no answer")),
                    }
                })
                .await;
                // The owner writes each window from C at its end plus the delay.
                let start = now - interval - delay;
                if start < W || (start - W) % interval != 0 {
                    continue;
                }
                let end = start + interval;
                let stored = stored.lock().unwrap().clone();
                let window = owner_read(&stored, start, W, now, |id| !taken.took_before(id, end));
                // A retry after a failed later step takes only what the series applied.
                let applied: HashSet<String> = window.ids.iter().cloned().collect();
                let again = owner_read(&stored, start, W, now + minute / 2, |id| {
                    applied.contains(id)
                });
                let taken_rows = |window: &merge::StagedWindow| {
                    format!("{:?} {:?} {:?}", window.partials, window.events, window.ids)
                };
                assert_eq!(taken_rows(&window), taken_rows(&again), "{case}");
                total += window
                    .partials
                    .values()
                    .flat_map(|partial| partial.spans.values())
                    .map(|counts| counts.requests)
                    .sum::<u64>();
                let mut record = Taken::default();
                for id in &again.ids {
                    taken.take(id, end);
                    record.take(id, end);
                }
                records
                    .push(serde_json::from_slice(&serde_json::to_vec(&record).unwrap()).unwrap());
            }
            let drops = super::super::writer::dropped(&org, KIND_STAGE_DROPPED) - before;
            assert_eq!((total, drops), expected, "{case}");
            assert!(outbox.into_inner().unwrap().is_empty(), "{case}");
        }
        // A burst then its eviction leaves the outbox holding no room its quota does not count.
        let outbox = Mutex::new(Vec::new());
        let stage = |quota| Stage {
            now: W,
            node: "node-a",
            sender: "node-a-1",
            wait: confirm_wait(),
            cutover: Some(W),
            quota,
        };
        let mut burst = Partials::default();
        for n in 0..1_000 {
            burst.absorb(requests(&format!("burst {n}"), 1), usize::MAX);
        }
        stage_rows(&outbox, burst.clone(), &stage(usize::MAX), &[]);
        let saved = outbox.lock().unwrap().clone();
        let held = saved.len();
        let quota = outbox_size(&saved, held) / 100;
        stage_rows(&outbox, Partials::default(), &stage(quota), &[]);
        let kept = outbox.into_inner().unwrap();
        assert!(!kept.is_empty() && kept.len() < held / 50);
        assert!(outbox_size(&kept, kept.capacity()) <= quota);
        // A restart takes the saved rows back under the same quota, and the rows they hold leave
        // the merges' counts only the rest of it.
        let (restored, room) = (Mutex::new(Vec::new()), Room::new(quota));
        let saved = Saved {
            staged: Partials::default(),
            held: saved,
        };
        take_back(saved, (&Mutex::new(Partials::default()), &room), &restored);
        let restored = restored.into_inner().unwrap();
        let held = outbox_size(&restored, restored.capacity());
        assert_eq!(restored.len(), kept.len());
        assert!(held <= quota && room.bytes() == held);
        let (dropped, took) = room.pend(&mut Partials::default(), burst);
        assert!(dropped.total() > 0 && took <= quota - held);
    }

    #[tokio::test]
    async fn shutdown_before_the_first_flush_saves_and_keeps_the_unread_file() {
        let path = saved_path();
        let earlier = Saved {
            staged: requests("saved earlier", 3),
            held: vec![],
        };
        let json = serde_json::to_vec(&earlier).unwrap();
        write_snapshot_file(&path, &zstd::encode_all(json.as_slice(), 3).unwrap()).unwrap();
        let dropped = || super::super::writer::dropped("saved earlier", KIND_STAGE_DROPPED);
        let before = dropped();
        STAGED
            .lock()
            .unwrap()
            .absorb(requests("committed", 5), usize::MAX);
        save().await;
        let bytes = std::fs::read(&path).unwrap();
        std::fs::remove_file(&path).unwrap();
        let saved: Saved =
            serde_json::from_slice(&zstd::decode_all(bytes.as_slice()).unwrap()).unwrap();
        let orgs: BTreeSet<&str> = saved
            .staged
            .windows
            .keys()
            .map(|key| key.0.as_str())
            .collect();
        assert!(orgs.contains("committed"));
        // A test node has no ingest quota, so the file's counts are taken back as drops.
        assert!(orgs.contains("saved earlier") || dropped() > before);
    }
}
