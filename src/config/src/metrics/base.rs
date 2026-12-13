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

use std::sync::LazyLock as Lazy;

use prometheus::{
    CounterVec, Histogram, HistogramOpts, HistogramVec, IntCounter, IntCounterVec, IntGauge,
    IntGaugeVec, Opts, Registry,
};

use super::{HELP_SUFFIX, NAMESPACE, create_const_labels};

// http latency
pub static HTTP_INCOMING_REQUESTS: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "http_incoming_requests",
            "HTTP incoming requests.".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &[
            "endpoint",
            "status",
            "organization",
            "stream_type",
            "search_type",
            "search_group",
        ],
    )
    .expect("Metric created")
});
pub static HTTP_RESPONSE_TIME: Lazy<HistogramVec> = Lazy::new(|| {
    HistogramVec::new(
        HistogramOpts::new(
            "http_response_time",
            "HTTP response time.".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &[
            "endpoint",
            "status",
            "organization",
            "stream_type",
            "search_type",
            "search_group",
        ],
    )
    .expect("Metric created")
});

// grpc latency
pub static GRPC_INCOMING_REQUESTS: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "grpc_incoming_requests",
            "gRPC incoming requests.".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &[
            "endpoint",
            "status",
            "organization",
            "stream_type",
            "search_type",
            "search_group",
        ],
    )
    .expect("Metric created")
});
pub static GRPC_RESPONSE_TIME: Lazy<HistogramVec> = Lazy::new(|| {
    HistogramVec::new(
        HistogramOpts::new(
            "grpc_response_time",
            "gRPC response time.".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &[
            "endpoint",
            "status",
            "organization",
            "stream_type",
            "search_type",
            "search_group",
        ],
    )
    .expect("Metric created")
});

// ingester stats
pub static INGEST_RECORDS: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "ingest_records",
            "Ingested records.".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "stream_type"],
    )
    .expect("Metric created")
});
pub static INGEST_BYTES: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new("ingest_bytes", "Ingested bytes.".to_owned() + HELP_SUFFIX)
            .namespace(NAMESPACE)
            .const_labels(create_const_labels()),
        &["organization", "stream_type"],
    )
    .expect("Metric created")
});
pub static INGEST_ERRORS: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "ingest_errors",
            "Errors while ingesting records".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "stream_type", "stream", "error_type"],
    )
    .expect("Metric created")
});
pub static INGEST_WAL_USED_BYTES: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "ingest_wal_used_bytes",
            "Ingestor WAL used bytes.".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "stream_type"],
    )
    .expect("Metric created")
});
pub static INGEST_PARQUET_FILES: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "ingest_parquet_files",
            "Number of parquet files in the ingester pending upload to object store.".to_owned()
                + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "stream_type"],
    )
    .expect("Metric created")
});
/// Checks waiting to be leased, per location and pool.
///
/// The other half of queue-lag visibility. A result record carries `scheduled_ts`
/// and `started_ts`, so the delay of work that RAN is already derivable — but a
/// check nobody leased produces no record at all, so the backlog it sits in is
/// invisible from the results side by construction. Without this, "the queue is
/// backed up" and "concurrency fixed it" are both unfalsifiable.
pub static SYNTHETICS_PENDING_JOBS: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "synthetics_pending_jobs",
            "Number of synthetics checks pending lease.".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["location", "pool"],
    )
    .expect("Metric created")
});

/// Age of the oldest check still waiting, in seconds, per location and pool.
///
/// Reported alongside the count because they fail differently: a large count that
/// drains every tick is throughput, while a small count whose oldest entry keeps
/// ageing is a location that has stopped being served at all — one agent down, or
/// no agent ever polling that pool. The count alone cannot tell those apart.
pub static SYNTHETICS_OLDEST_PENDING_AGE_SECONDS: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "synthetics_oldest_pending_age_seconds",
            "Age of the oldest synthetics check pending lease, in seconds.".to_owned()
                + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["location", "pool"],
    )
    .expect("Metric created")
});

/// Enabled checks no scheduler has claimed within several of their own
/// intervals, per org.
///
/// The queue gauges above only see work that was *created*; an orphaned check
/// never reaches the queue, so it is invisible from that side by construction.
pub static SYNTHETICS_ORPHANED_CHECKS: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "synthetics_orphaned_checks",
            "Number of enabled synthetics checks no scheduler has claimed.".to_owned()
                + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization"],
    )
    .expect("Metric created")
});

pub static ORG_CLEANUP_FAILED_STEPS: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "org_cleanup_failed_steps",
            "Org deletion steps that exhausted their attempts, per org.",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["org"],
    )
    .expect("Metric created")
});

/// Completed orphan-detection passes. A dead-man's switch, not a workload count.
///
/// The detector runs only on scheduler nodes and reads only its own region's
/// database, so it shares fate with the thing it watches: a region whose
/// scheduler never started has no detector either, and every check in it is
/// orphaned with nothing left to say so. No stream record can report that —
/// the absence of records is indistinguishable from "nothing was wrong".
///
/// A counter that stops advancing is the one signal that survives, because it
/// is scraped from outside the region. Alert on
/// `rate(zo_synthetics_orphan_scans_total[15m]) == 0`. That is why this is
/// incremented on EVERY completed pass, including passes that find zero
/// orphans: a detector that reports nothing and a detector that is gone must
/// not look the same.
pub static SYNTHETICS_ORPHAN_SCANS_TOTAL: Lazy<IntCounter> = Lazy::new(|| {
    IntCounter::with_opts(
        Opts::new(
            "synthetics_orphan_scans_total",
            "Completed synthetics orphan-detection passes.",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
    )
    .expect("Metric created")
});

/// Check rows this node read and could not parse, and therefore skipped.
///
/// Skipping is the right call — one unreadable row must not stop the scheduler
/// or the list API for everything else — but it has to be visible, or a check
/// silently stops running. Every skip also logs with the row's id; this counter
/// is the part an alert can watch.
///
/// Deliberately unlabelled. The one question worth alerting on is "is this node
/// dropping rows at all", the log line answers "which", and a per-org label
/// would put an attacker- or migration-controlled string into the cardinality
/// of a metric that should normally sit at zero.
///
/// Orphan detection covers only part of this: it runs on scheduler nodes only,
/// so a row skipped on the list path in a non-scheduler region has nothing else
/// to report it.
pub static SYNTHETICS_UNREADABLE_CHECKS_TOTAL: Lazy<IntCounter> = Lazy::new(|| {
    IntCounter::with_opts(
        Opts::new(
            "synthetics_unreadable_checks_total",
            "Synthetics check rows skipped because they could not be parsed.".to_owned()
                + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
    )
    .expect("Metric created")
});

// SPEC §9B.1 — synthetics step billing observability. These counters are a
// deliberate SECOND, independent copy of numbers whose source of truth is
// `SUM(size)` over the `usage` stream: `report_usage` is fire-and-forget, so
// stream-below-counter is the only way to see rows that were computed and lost.

/// Executed browser, executed protocol and defined steps handed to the usage
/// queue, per org, by event (SPEC §9B.1). Incremented by `size`, not by 1:
/// `size` IS the step count. One counter with an `event` label rather than
/// three, so §4.3's `executed / defined` ratio is one PromQL division over one
/// metric.
pub static SYNTHETICS_STEPS_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "synthetics_steps_total",
            "Synthetics steps emitted to the usage queue, by usage event.".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "event"],
    )
    .expect("Metric created")
});

/// Browser milliseconds handed to the usage queue, per org — SPEC §9B.1 row 5.
/// Its own metric, not another `event` label on [`SYNTHETICS_STEPS_TOTAL`]: the
/// unit is milliseconds, and mixing units in one counter's label values makes
/// the default sum-across-labels meaningless.
pub static SYNTHETICS_BROWSER_MS_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "synthetics_browser_ms_total",
            "Synthetics browser milliseconds emitted to the usage queue.".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization"],
    )
    .expect("Metric created")
});

/// SPEC §4.4.1 clamp firings — §9B.1 row 6, alerted on by **A2**.
///
/// A probe reported more executed steps than `steps_configured × combos ×
/// (retries + 1)` — billable work reported wrong, so it must not be silent.
/// Unlabelled: see [`SYNTHETICS_UNREADABLE_CHECKS_TOTAL`]; the `warn` at the
/// call site carries `job_id`, `synthetics_id` and `org_id`.
pub static SYNTHETICS_STEP_CLAMP_TOTAL: Lazy<IntCounter> = Lazy::new(|| {
    IntCounter::with_opts(
        Opts::new(
            "synthetics_step_clamp_total",
            "Synthetics acks whose reported step count exceeded the frozen ceiling.".to_owned()
                + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
    )
    .expect("Metric created")
});

/// SPEC §4.4.2 zero-fallback firings — §9B.1 row 7, alerted on by **A3**.
///
/// A probe reported `steps_executed = 0`, so the frozen definition was billed
/// instead of zero. Expected during probe rollout; afterwards it is §11 **F9**,
/// an inverted deploy order billing the fallback on every browser ack.
/// Unlabelled, like the clamp counter above.
pub static SYNTHETICS_STEP_ZERO_FALLBACK_TOTAL: Lazy<IntCounter> = Lazy::new(|| {
    IntCounter::with_opts(
        Opts::new(
            "synthetics_step_zero_fallback_total",
            "Synthetics acks that reported zero executed steps and fell back to the definition."
                .to_owned()
                + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
    )
    .expect("Metric created")
});

/// Free-step counters the metering pass could not write back.
///
/// The window is already posted to the provider and the offset already
/// advanced, so the draw cannot be retried: a persistent failure re-grants the
/// same free steps every window and bills nothing for them. Silent under-billing
/// otherwise — the error log at the call site carries the org.
pub static SYNTHETICS_GRANT_WRITEBACK_FAILURES_TOTAL: Lazy<IntCounter> = Lazy::new(|| {
    IntCounter::with_opts(
        Opts::new(
            "synthetics_grant_writeback_failures_total",
            "Settled synthetics windows whose free-step counters failed to persist.".to_owned()
                + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
    )
    .expect("Metric created")
});

/// Unlabelled on purpose: it should sit at zero, and a per-org label adds customer ids.
pub static SYNTHETICS_COMPOSITION_GUARD_FAILURES_TOTAL: Lazy<IntCounter> = Lazy::new(|| {
    IntCounter::with_opts(
        Opts::new(
            "synthetics_composition_guard_failures_total",
            "Subtest expansions at resolve that failed one of our own guards.".to_owned()
                + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
    )
    .expect("Metric created")
});

/// Service graph v4 edge resolutions by confidence tier; org only, never a stream label.
pub static O2_SERVICE_GRAPH_RESOLVED_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "o2_service_graph_resolved_total",
            "Service graph v4 edges resolved, by org and tier.".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["org", "tier"],
    )
    .expect("Metric created")
});

/// Registry keys refused by the daily new-version guard or too long for a column.
pub static SERVICE_VERSIONS_DROPPED_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "service_versions_dropped_total",
            "Service versions dropped before reaching the registry, by org and reason.".to_owned()
                + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["org", "reason"],
    )
    .expect("Metric created")
});

pub static O2_SERVICE_GRAPH_RETAINED_EDGES: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "o2_service_graph_retained_edges",
            "Service graph v4 edge series retained in memory on this node, by org.".to_owned()
                + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["org"],
    )
    .expect("Metric created")
});

pub static O2_SERVICE_GRAPH_RETAINED_NODES: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "o2_service_graph_retained_nodes",
            "Service graph v4 node series retained in memory on this node, by org.".to_owned()
                + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["org"],
    )
    .expect("Metric created")
});

pub static O2_SERVICE_GRAPH_EVICTED_EDGES_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "o2_service_graph_evicted_edges_total",
            "Service graph v4 series evicted, by org and reason (ttl, cap).".to_owned()
                + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["org", "reason"],
    )
    .expect("Metric created")
});

pub static O2_SERVICE_GRAPH_DROPPED_REQUESTS_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "o2_service_graph_dropped_requests_total",
            "Service graph v4 requests dropped without a series, by org and reason.".to_owned()
                + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["org", "reason"],
    )
    .expect("Metric created")
});

/// Usage rows self-reporting dropped for any reason, by `UsageEvent` (a closed set), never by org.
pub static USAGE_ENQUEUE_FAILURES_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "usage_enqueue_failures_total",
            "Usage rows self-reporting dropped, by usage event.".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["event"],
    )
    .expect("Metric created")
});

/// Audit rows dropped because the remote reporting retry buffer was full.
pub static AUDIT_REQUEUE_DROPPED_TOTAL: Lazy<IntCounter> = Lazy::new(|| {
    IntCounter::with_opts(
        Opts::new(
            "audit_requeue_dropped_total",
            "Audit rows dropped because the remote reporting retry buffer was full.".to_owned()
                + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
    )
    .expect("Metric created")
});

/// Change rows recorded with no actor in scope; each one is an entry point missing its scope.
pub static O2_AUDIT_UNSCOPED_TOTAL: Lazy<IntCounter> = Lazy::new(|| {
    IntCounter::with_opts(
        Opts::new(
            "o2_audit_unscoped_total",
            "Audit change rows recorded without an actor in scope.".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
    )
    .expect("Metric created")
});

/// Trial-quota pool movements dropped before reaching the database — SPEC
/// §9B.1 row 9, alerted on by **A5**, and the direct signal for §11 **F8**.
///
/// The flush channel is bounded at 10,000 and `try_send` drops on overflow. The
/// in-memory counter has already moved, so enforcement stays right until this
/// node restarts, when `init_from_db` reloads a total short by the dropped
/// amount and the org silently gets those units back — permanently, under
/// §6.1's ONE-TIME grant. Labelled by `trial_quota_usage.feature`, a fixed
/// code-defined set.
pub static TRIAL_QUOTA_FLUSH_DROPS_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "trial_quota_flush_drops_total",
            "Trial-quota pool movements dropped because the DB flush channel was full.".to_owned()
                + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["feature"],
    )
    .expect("Metric created")
});

/// Age of an org's `customer_billings.metering_offset`, in seconds — SPEC
/// §9B.1 row 10, alerted on by **A6**. A stuck org looks identical to a skipped
/// one in the logs; the age is the difference. Published for EVERY org holding
/// a billing row, including skipped ones, and reset each pass: a gauge that
/// stops being reported keeps its last value forever, so an unsubscribed org
/// would alert at its final age indefinitely.
pub static METERING_OFFSET_AGE_SECONDS: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "metering_offset_age_seconds",
            "Age of an organization's metering offset, in seconds.".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization"],
    )
    .expect("Metric created")
});

/// One per `customer_billings` row this REGION holds with a non-empty
/// `customer_id` — the local half of SPEC §8.3's invariant, alerted on by
/// **A7**.
///
/// §8.3: exactly one such row per org ACROSS ALL REGIONS; violate it and both
/// regions run the federated query ⇒ 2× over-charge. `customer_billings` is not
/// super-cluster replicated and `list_customer_billings()` reads only the local
/// meta store, so no node can evaluate `COUNT(*) > 1` across regions. This gauge
/// publishes each region's own answer under the `cluster` const label, leaving
/// `count by (organization) (zo_metering_billing_rows) > 1` to the Prometheus
/// that scrapes every region. A region that stops publishing drops out of that
/// count silently — see [`METERING_CYCLES_TOTAL`].
pub static METERING_BILLING_ROWS: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "metering_billing_rows",
            "Billing rows with a customer id held by this region, per organization.".to_owned()
                + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization"],
    )
    .expect("Metric created")
});

/// Completed metering passes. A dead-man's switch, not a workload count:
/// incremented on every pass that read the billing rows, including passes that
/// meter nothing, because a region that stops reporting makes A6 and A7 quietly
/// correct-looking by removing their inputs.
pub static METERING_CYCLES_TOTAL: Lazy<IntCounter> = Lazy::new(|| {
    IntCounter::with_opts(
        Opts::new(
            "metering_cycles_total",
            "Completed metering passes over the billing rows.".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
    )
    .expect("Metric created")
});

pub static INGEST_PACK_FILES: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "ingest_pack_files",
            "Number of wal pack files in the ingester.".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &[],
    )
    .expect("Metric created")
});
pub static INGEST_PACK_SEGMENTS: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "ingest_pack_segments",
            "Number of wal pack segments in the ingester pending upload to object store."
                .to_owned()
                + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &[],
    )
    .expect("Metric created")
});
pub static INGEST_WAL_SEARCHING_FILES: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "ingest_wal_searching_files",
            "Number of wal files locked by in-flight searches on the ingester.".to_owned()
                + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &[],
    )
    .expect("Metric created")
});
pub static INGEST_WAL_PENDING_DELETE_FILES: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "ingest_wal_pending_delete_files",
            "Number of uploaded wal files on the ingester still awaiting local deletion."
                .to_owned()
                + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &[],
    )
    .expect("Metric created")
});
pub static INGEST_WAL_WRITE_BYTES: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "ingest_wal_write_bytes",
            "Ingestor WAL write bytes.".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "stream_type"],
    )
    .expect("Metric created")
});
pub static INGEST_WAL_READ_BYTES: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "ingest_wal_read_bytes",
            "Ingestor WAL read bytes.".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "stream_type"],
    )
    .expect("Metric created")
});
pub static INGEST_MEMTABLE_BYTES: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "ingest_memtable_bytes",
            "Ingestor in memory bytes.".to_owned(),
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &[],
    )
    .expect("Metric created")
});
pub static INGEST_MEMTABLE_ARROW_BYTES: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "ingest_memtable_arrow_bytes",
            "Ingestor arrow format in memory bytes.".to_owned(),
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &[],
    )
    .expect("Metric created")
});
pub static INGEST_MEMTABLE_FILES: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "ingest_memtable_files",
            "Ingestor in memory files.".to_owned(),
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &[],
    )
    .expect("Metric created")
});

pub static INGEST_MEMTABLE_LOCK_TIME: Lazy<HistogramVec> = Lazy::new(|| {
    HistogramVec::new(
        HistogramOpts::new("ingest_memtable_lock_time", "ingest memtable lock time")
            .namespace(NAMESPACE)
            .buckets(vec![
                0.2, 0.5, 1.0, 5.0, 10.0, 20.0, 50.0, 100.0, 200.0, 500.0, 1000.0, 2000.0,
            ])
            .const_labels(create_const_labels()),
        &["organization"],
    )
    .expect("Metric created")
});

pub static INGEST_WAL_LOCK_TIME: Lazy<HistogramVec> = Lazy::new(|| {
    HistogramVec::new(
        HistogramOpts::new("ingest_wal_lock_time", "ingest wal lock time")
            .namespace(NAMESPACE)
            .buckets(vec![
                0.2, 0.5, 1.0, 5.0, 10.0, 20.0, 50.0, 100.0, 200.0, 500.0, 1000.0, 2000.0,
            ])
            .const_labels(create_const_labels()),
        &["organization"],
    )
    .expect("Metric created")
});

// service discovery metrics (enterprise feature)
pub static SERVICE_STREAMS_SERVICES_DISCOVERED: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "service_streams_services_discovered_total",
            "Total number of services discovered",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "stream_type"],
    )
    .expect("Metric created")
});

pub static SERVICE_STREAMS_PROCESSING_TIME: Lazy<HistogramVec> = Lazy::new(|| {
    HistogramVec::new(
        HistogramOpts::new(
            "service_streams_processing_time_seconds",
            "Service discovery processing time in seconds",
        )
        .namespace(NAMESPACE)
        .buckets(vec![0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1.0, 2.0, 5.0])
        .const_labels(create_const_labels()),
        &["organization"],
    )
    .expect("Metric created")
});

pub static SERVICE_STREAMS_HIGH_CARDINALITY_BLOCKED: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "service_streams_high_cardinality_blocked_total",
            "Total number of high-cardinality dimensions blocked",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "dimension"],
    )
    .expect("Metric created")
});

// NOTE: SERVICE_STREAMS_DIMENSION_CARDINALITY was removed because using dimension_name
// as a label creates unbounded metric cardinality (500+ dimensions × 1000 orgs = OOM).
// Use SERVICE_STREAMS_CACHE_ENTRIES with cache_type="dimensions" for aggregate stats.

pub static SERVICE_STREAMS_HIGH_CARDINALITY_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "service_streams_high_cardinality_total",
            "Count of high cardinality dimension detections (aggregate per org)",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization"], // No dimension label - would cause unbounded cardinality
    )
    .expect("Metric created")
});

pub static SERVICE_STREAMS_RECORDS_DROPPED: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "service_streams_records_dropped",
            "Count of records dropped due to backpressure in service streams processing",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "stream_type"],
    )
    .expect("Metric created")
});

// querier memory cache stats
pub static QUERY_MEMORY_CACHE_LIMIT_BYTES: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "query_memory_cache_limit_bytes",
            "Querier memory cache limit bytes",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &[],
    )
    .expect("Metric created")
});
pub static QUERY_MEMORY_CACHE_USED_BYTES: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "query_memory_cache_used_bytes",
            "Querier memory cache used bytes.".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "stream_type"],
    )
    .expect("Metric created")
});
pub static QUERY_MEMORY_CACHE_FILES: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "query_memory_cache_files",
            "Querier memory cached files.".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "stream_type"],
    )
    .expect("Metric created")
});

// querier disk cache stats
pub static QUERY_DISK_CACHE_LIMIT_BYTES: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "query_disk_cache_limit_bytes",
            "Querier disk cache limit bytes",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &[],
    )
    .expect("Metric created")
});
pub static QUERY_DISK_CACHE_USED_BYTES: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "query_disk_cache_used_bytes",
            "Querier diskcache used bytes.".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "stream_type"],
    )
    .expect("Metric created")
});
pub static QUERY_DISK_CACHE_FILES: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "query_disk_cache_files",
            "Querier disk cached files.".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "stream_type"],
    )
    .expect("Metric created")
});

// querier disk result cache stats
pub static QUERY_DISK_RESULT_CACHE_USED_BYTES: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "query_disk_result_cache_used_bytes",
            "Querier disk result cache used bytes.".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "stream_type", "cache_type"],
    )
    .expect("Metric created")
});
pub static QUERY_DISK_METRICS_CACHE_USED_BYTES: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "query_disk_metrics_cache_used_bytes",
            "Querier disk metrics result cached bytes.".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization"],
    )
    .expect("Metric created")
});

// query cache ratio for parquet files
pub static QUERY_PARQUET_CACHE_RATIO: Lazy<HistogramVec> = Lazy::new(|| {
    HistogramVec::new(
        HistogramOpts::new(
            "query_parquet_cache_ratio",
            "Querier parquet cache ratio.".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .buckets(vec![
            0.01, 0.05, 0.10, 0.20, 0.30, 0.40, 0.50, 0.60, 0.70, 0.80, 0.90, 1.0,
        ])
        .const_labels(create_const_labels()),
        &["organization", "stream_type"],
    )
    .expect("Metric created")
});
pub static QUERY_PARQUET_CACHE_RATIO_NODE: Lazy<HistogramVec> = Lazy::new(|| {
    HistogramVec::new(
        HistogramOpts::new(
            "query_parquet_cache_ratio_node",
            "Querier parquet cache ratio for local node.".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .buckets(vec![
            0.01, 0.05, 0.10, 0.20, 0.30, 0.40, 0.50, 0.60, 0.70, 0.80, 0.90, 1.0,
        ])
        .const_labels(create_const_labels()),
        &["organization", "stream_type"],
    )
    .expect("Metric created")
});

// query parquet metadata cache stats
pub static QUERY_PARQUET_METADATA_CACHE_FILES: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "query_parquet_metadata_cache_files",
            "Querier parquet metadata cache files.".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &[],
    )
    .expect("Metric created")
});
pub static QUERY_PARQUET_METADATA_CACHE_USED_BYTES: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "query_parquet_metadata_cache_used_bytes",
            "Querier parquet metadata cache used bytes.".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &[],
    )
    .expect("Metric created")
});
pub static QUERY_PARQUET_METADATA_CACHE_HITS_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "query_parquet_metadata_cache_hits_total",
            "Querier parquet metadata cache hits.".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &[],
    )
    .expect("Metric created")
});
pub static QUERY_PARQUET_METADATA_CACHE_MISS_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "query_parquet_metadata_cache_miss_total",
            "Querier parquet metadata cache misses.".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &[],
    )
    .expect("Metric created")
});
pub static QUERY_PARQUET_METADATA_CACHE_REREAD_MISS_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "query_parquet_metadata_cache_reread_miss_total",
            "Querier parquet metadata cache misses on keys this cache evicted earlier.".to_owned()
                + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &[],
    )
    .expect("Metric created")
});
pub static QUERY_PARQUET_METADATA_CACHE_GC_COUNT: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "query_parquet_metadata_cache_gc_count",
            "Querier parquet metadata cache eviction runs.".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &[],
    )
    .expect("Metric created")
});
pub static QUERY_PARQUET_METADATA_CACHE_GC_TIME: Lazy<HistogramVec> = Lazy::new(|| {
    HistogramVec::new(
        HistogramOpts::new(
            "query_parquet_metadata_cache_gc_time",
            "Time (ms) spent per eviction run of the querier parquet metadata cache.".to_owned()
                + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .buckets(vec![
            0.2, 0.5, 1.0, 5.0, 10.0, 20.0, 50.0, 100.0, 200.0, 500.0, 1000.0, 2000.0,
        ])
        .const_labels(create_const_labels()),
        &[],
    )
    .expect("Metric created")
});

// bloom filter prune metrics
//
// Records the ratio of files surviving the search-side bloom prune step
// (kept_files / candidate_files). A low value indicates strong pruning;
// 1.0 means everything was kept (e.g. files without bloom_ver, or every
// bloom returned "maybe"). Only emitted when bloom prune actually runs.
pub static BLOOM_PRUNE_KEEP_RATIO: Lazy<HistogramVec> = Lazy::new(|| {
    HistogramVec::new(
        HistogramOpts::new(
            "bloom_prune_keep_ratio",
            "Search-side bloom prune kept-file ratio (kept / candidate).".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .buckets(vec![
            0.0, 0.001, 0.005, 0.01, 0.05, 0.10, 0.20, 0.30, 0.50, 0.75, 1.0,
        ])
        .const_labels(create_const_labels()),
        &["organization", "stream_type"],
    )
    .expect("Metric created")
});

pub static BLOOM_PRUNE_DURATION: Lazy<HistogramVec> = Lazy::new(|| {
    HistogramVec::new(
        HistogramOpts::new(
            "bloom_prune_duration_seconds",
            "Search-side bloom prune duration (seconds).".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .buckets(vec![
            0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0,
        ])
        .const_labels(create_const_labels()),
        &["organization", "stream_type"],
    )
    .expect("Metric created")
});

// compactor stats
pub static COMPACT_USED_TIME: Lazy<CounterVec> = Lazy::new(|| {
    CounterVec::new(
        Opts::new(
            "compact_used_time",
            "Compactor used time.".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "stream_type"],
    )
    .expect("Metric created")
});
pub static COMPACT_MERGED_FILES: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "compact_merged_files",
            "Compactor merged files.".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "stream_type"],
    )
    .expect("Metric created")
});
pub static COMPACT_MERGED_BYTES: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "compact_merged_bytes",
            "Compactor merged bytes.".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "stream_type"],
    )
    .expect("Metric created")
});
pub static COMPACT_PENDING_JOBS: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "compact_pending_jobs",
            "Compactor pending jobs count. Please include 'organization and 'stream type' labels for this metric.".to_owned(),
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "stream_type"],
    )
    .expect("Metric created")
});

// stream stats aggregation metrics
pub static STREAM_STATS_SCAN_DURATION: Lazy<HistogramVec> = Lazy::new(|| {
    HistogramVec::new(
        HistogramOpts::new(
            "stream_stats_scan_duration_seconds",
            "Stream stats aggregation task duration in seconds.".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels())
        .buckets(vec![0.01, 0.05, 0.1, 0.5, 1.0, 5.0, 10.0, 30.0, 60.0]),
        &["organization", "stream_type", "scan_type"],
    )
    .expect("Metric created")
});

pub static STREAM_STATS_SCAN_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "stream_stats_scan_total",
            "Total number of stream stats aggregation tasks executed.".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "stream_type", "scan_type"],
    )
    .expect("Metric created")
});

pub static STREAM_STATS_SCAN_ERRORS_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "stream_stats_scan_errors_total",
            "Total number of stream stats aggregation task failures.".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "stream_type", "scan_type"],
    )
    .expect("Metric created")
});

pub static STREAM_STATS_STREAMS_TOTAL: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "stream_stats_streams_total",
            "Total number of streams being tracked.".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &[],
    )
    .expect("Metric created")
});

pub static STREAM_STATS_LAST_SCAN_TIMESTAMP: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "stream_stats_last_scan_timestamp",
            "Unix timestamp in microseconds of the last completed aggregation scan.".to_owned()
                + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &[],
    )
    .expect("Metric created")
});

// TODO deletion / archiving stats

// storage stats
pub static STORAGE_ORIGINAL_BYTES: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "storage_original_bytes",
            "Storage original bytes.".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "stream_type"],
    )
    .expect("Metric created")
});
pub static STORAGE_COMPRESSED_BYTES: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "storage_compressed_bytes",
            "Storage compressed bytes.".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "stream_type"],
    )
    .expect("Metric created")
});
pub static STORAGE_FILES: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new("storage_files", "Storage files.".to_owned() + HELP_SUFFIX)
            .namespace(NAMESPACE)
            .const_labels(create_const_labels()),
        &["organization", "stream_type"],
    )
    .expect("Metric created")
});
pub static STORAGE_RECORDS: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "storage_records",
            "Storage records.".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "stream_type"],
    )
    .expect("Metric created")
});
pub static STORAGE_WRITE_REQUESTS: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "storage_write_requests",
            "Storage write requests.".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "stream_type", "storage_type"],
    )
    .expect("Metric created")
});
pub static STORAGE_WRITE_BYTES: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "storage_write_bytes",
            "Storage write bytes.".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "stream_type", "storage_type"],
    )
    .expect("Metric created")
});
pub static STORAGE_READ_REQUESTS: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "storage_read_requests",
            "Storage read requests.".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "stream_type", "method_type", "storage_type"],
    )
    .expect("Metric created")
});
pub static STORAGE_READ_BYTES: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "storage_read_bytes",
            "Storage read bytes.".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "stream_type", "method_type", "storage_type"],
    )
    .expect("Metric created")
});
pub static STORAGE_TIME: Lazy<CounterVec> = Lazy::new(|| {
    CounterVec::new(
        Opts::new(
            "storage_time",
            "Storage response time.".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "stream_type", "method_type", "storage_type"],
    )
    .expect("Metric created")
});

// metadata stats
pub static META_STORAGE_BYTES: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new("meta_storage_bytes", "Metadata storage used bytes")
            .namespace(NAMESPACE)
            .const_labels(create_const_labels()),
        &[],
    )
    .expect("Metric created")
});
pub static META_STORAGE_KEYS: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new("meta_storage_keys", "Metadata storage item keys")
            .namespace(NAMESPACE)
            .const_labels(create_const_labels()),
        &[],
    )
    .expect("Metric created")
});
pub static META_NUM_NODES: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new("meta_num_nodes", "Metadata node nums")
            .namespace(NAMESPACE)
            .const_labels(create_const_labels()),
        &["node_role"],
    )
    .expect("Metric created")
});
pub static META_NUM_ORGANIZATIONS: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new("meta_num_organizations", "Metadata organization nums")
            .namespace(NAMESPACE)
            .const_labels(create_const_labels()),
        &[],
    )
    .expect("Metric created")
});
pub static META_NUM_STREAMS: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new("meta_num_streams", "Metadata stream nums")
            .namespace(NAMESPACE)
            .const_labels(create_const_labels()),
        &["organization", "stream_type"],
    )
    .expect("Metric created")
});
pub static META_NUM_USERS_TOTAL: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new("meta_num_users_total", "Metadata user total")
            .namespace(NAMESPACE)
            .const_labels(create_const_labels()),
        &[],
    )
    .expect("Metric created")
});
pub static META_NUM_USERS: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new("meta_num_users", "Metadata user nums")
            .namespace(NAMESPACE)
            .const_labels(create_const_labels()),
        &["organization"],
    )
    .expect("Metric created")
});
pub static META_NUM_FUNCTIONS: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "meta_num_functions",
            "Metadata function nums.".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "stream_type", "function_type"],
    )
    .expect("Metric created")
});
pub static META_NUM_ALERTS: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "meta_num_alerts",
            "Metadata alert nums.".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "stream_type"],
    )
    .expect("Metric created")
});

// One `event` label only: signature failures carry attacker-controlled request data,
// which must never become a label value.
pub static ALERT_CHART_EVENTS_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "alert_chart_events_total",
            "Alert notification chart pipeline events (renders, cache hits, rejected fetches)",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["event"],
    )
    .expect("Metric created")
});

/// `op` is the sidecar call; `outcome` is `failed_run` or `tolerated` (the fourth-run fallback).
pub static ANOMALY_SIDECAR_FAILURES_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "anomaly_sidecar_failures_total",
            "Anomaly detection sidecar read or delete failures, by operation and outcome",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["op", "outcome"],
    )
    .expect("Metric created")
});

pub static ALERT_RUNS_SUPPRESSED_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "alert_runs_suppressed_total",
            "Total number of runs whose notification a downtime suppressed",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["org", "module"],
    )
    .expect("Metric created")
});

pub static META_NUM_DASHBOARDS: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new("meta_num_dashboards", "Metadata dashboard nums")
            .namespace(NAMESPACE)
            .const_labels(create_const_labels()),
        &["organization"],
    )
    .expect("Metric created")
});

// metrics for query manager
pub static QUERY_RUNNING_NUMS: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new("query_running_nums", "Running query numbers")
            .namespace(NAMESPACE)
            .const_labels(create_const_labels()),
        &["organization"],
    )
    .expect("Metric created")
});
pub static QUERY_PENDING_NUMS: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new("query_pending_nums", "Pending query numbers")
            .namespace(NAMESPACE)
            .const_labels(create_const_labels()),
        &["organization"],
    )
    .expect("Metric created")
});
pub static QUERY_TIMEOUT_NUMS: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new("query_timeout_nums", "Timeout query numbers")
            .namespace(NAMESPACE)
            .const_labels(create_const_labels()),
        &["organization"],
    )
    .expect("Metric created")
});
pub static QUERY_CANCELED_NUMS: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new("query_canceled_nums", "Cancel query numbers")
            .namespace(NAMESPACE)
            .const_labels(create_const_labels()),
        &["organization"],
    )
    .expect("Metric created")
});

pub static TRACE_TIME_INDEX_OPERATIONS: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "trace_time_index_operations_total",
            "Trace time index operations by outcome",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "operation", "status"],
    )
    .expect("Metric created")
});

pub static TRACE_TIME_INDEX_QUERY_DURATION: Lazy<HistogramVec> = Lazy::new(|| {
    HistogramVec::new(
        HistogramOpts::new(
            "trace_time_index_query_duration_seconds",
            "Trace time index query duration in seconds by lookup-key kind",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "kind", "status"],
    )
    .expect("Metric created")
});

pub static TRACE_TIME_INDEX_QUERY_ROUNDS: Lazy<HistogramVec> = Lazy::new(|| {
    HistogramVec::new(
        HistogramOpts::new(
            "trace_time_index_query_rounds",
            "Trace time index query rounds by lookup-key kind and phase",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels())
        .buckets(vec![1.0, 2.0, 3.0, 5.0, 8.0, 13.0, 21.0, 34.0]),
        &["organization", "kind", "phase"],
    )
    .expect("Metric created")
});

// This corresponds to pgsql queries, not sqlite as that is local and can be ignored
pub static DB_QUERY_NUMS: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new("db_query_nums", "db query number")
            .namespace(NAMESPACE)
            .const_labels(create_const_labels()),
        &["operation", "table"],
    )
    .expect("Metric created")
});

pub static DB_QUERY_TIME: Lazy<HistogramVec> = Lazy::new(|| {
    HistogramVec::new(
        HistogramOpts::new("db_query_time", "db query time.".to_owned())
            .namespace(NAMESPACE)
            .const_labels(create_const_labels()),
        &["operation", "table"],
    )
    .expect("Metric created")
});

pub static FILE_LIST_ID_SELECT_COUNT: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "file_list_id_select_count",
            "total number of ids returned by file list query",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &[],
    )
    .expect("Metric created")
});

pub static FILE_LIST_CACHE_HIT_COUNT: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "file_list_cache_hit_count",
            "number of ids returned from file list cache",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &[],
    )
    .expect("Metric created")
});

// Node status metrics
pub static NODE_UP: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new("node_up", "Node is up")
            .namespace(NAMESPACE)
            .const_labels(create_const_labels()),
        &["version"],
    )
    .expect("Metric created")
});
pub static NODE_CPU_TOTAL: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new("node_cpu_total", "Total CPU usage")
            .namespace(NAMESPACE)
            .const_labels(create_const_labels()),
        &[],
    )
    .expect("Metric created")
});
pub static NODE_CPU_USAGE: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new("node_cpu_usage", "CPU usage")
            .namespace(NAMESPACE)
            .const_labels(create_const_labels()),
        &[],
    )
    .expect("Metric created")
});
pub static NODE_MEMORY_TOTAL: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new("node_memory_total", "Total memory usage")
            .namespace(NAMESPACE)
            .const_labels(create_const_labels()),
        &[],
    )
    .expect("Metric created")
});
pub static NODE_MEMORY_USAGE: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new("node_memory_usage", "Memory usage")
            .namespace(NAMESPACE)
            .const_labels(create_const_labels()),
        &[],
    )
    .expect("Metric created")
});
pub static MEMORY_CIRCUIT_BREAKER_TRIPPED: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "memory_circuit_breaker_tripped",
            "1 while the memory circuit breaker rejects requests, else 0",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &[],
    )
    .expect("Metric created")
});
pub static MEMORY_CIRCUIT_BREAKER_TRIPS: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "memory_circuit_breaker_trips_total",
            "Times the memory circuit breaker tripped",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &[],
    )
    .expect("Metric created")
});
pub static NODE_DISK_TOTAL: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new("node_disk_total", "Total disk space")
            .namespace(NAMESPACE)
            .const_labels(create_const_labels()),
        &[],
    )
    .expect("Metric created")
});
pub static NODE_DISK_USAGE: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new("node_disk_usage", "Disk usage")
            .namespace(NAMESPACE)
            .const_labels(create_const_labels()),
        &[],
    )
    .expect("Metric created")
});
pub static NODE_TCP_CONNECTIONS: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new("node_tcp_connections", "TCP connections")
            .namespace(NAMESPACE)
            .const_labels(create_const_labels()),
        &["state"],
    )
    .expect("Metric created")
});
pub static NODE_CONSISTENT_HASH: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new("node_consistent_hash", "Consistent hash")
            .namespace(NAMESPACE)
            .const_labels(create_const_labels()),
        &["type"],
    )
    .expect("Metric created")
});

// query disk cache metrics
pub static QUERY_DISK_CACHE_HIT_COUNT: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "query_disk_cache_hit_count",
            "query disk cache hit count".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "stream_type", "file_type"],
    )
    .expect("Metric created")
});
pub static QUERY_DISK_CACHE_MISS_COUNT: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "query_disk_cache_miss_count",
            "query disk cache miss count".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "stream_type", "file_type"],
    )
    .expect("Metric created")
});

// file downloader metrics
pub static FILE_DOWNLOADER_NORMAL_QUEUE_SIZE: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "file_downloader_normal_queue_size",
            "file downloader normal queue size",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &[],
    )
    .expect("Metric created")
});

pub static FILE_DOWNLOADER_PRIORITY_QUEUE_SIZE: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "file_downloader_priority_queue_size",
            "file downloader priority queue size",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &[],
    )
    .expect("Metric created")
});

// Metrics for pipeline wal writer
pub static PIPELINE_WAL_WRITER_DESTINATIONS: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "pipeline_wal_writer_destinations",
            "Total number of pipeline wal writer destinations",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &[],
    )
    .expect("Metric created")
});

pub static PIPELINE_WAL_WRITERS: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "pipeline_wal_writers",
            "Total number of wal writer across all pipelines",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &[],
    )
    .expect("Metric created")
});

pub static PIPELINE_WAL_FILES: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "pipeline_wal_files",
            "Total number of wal files across all pipelines",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &[],
    )
    .expect("Metric created")
});

pub static PIPELINE_WAL_INGESTION_BYTES: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "pipeline_wal_ingestion_bytes",
            "Bytes ingested per pipeline",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["pipeline_id"],
    )
    .expect("Metric created")
});

pub static PIPELINE_EXPORTED_BYTES: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "pipeline_http_exported_bytes",
            "Bytes exported per destination",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["destination"],
    )
    .expect("Metric created")
});

// Realtime pipeline batch execution time (milliseconds). Observed by ingesters per
// `process_batch` call so the realtime pipeline's share of ingestion latency is
// visible. Cardinality is bounded by number of pipelines.
pub static PIPELINE_EXEC_TIME_MS: Lazy<HistogramVec> = Lazy::new(|| {
    HistogramVec::new(
        HistogramOpts::new(
            "pipeline_exec_time_ms",
            "Realtime pipeline batch execution time in milliseconds".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .buckets(vec![
            0.1, 0.25, 0.5, 1.0, 5.0, 10.0, 25.0, 50.0, 100.0, 250.0, 500.0, 1000.0, 2500.0,
            5000.0, 10000.0, 30000.0,
        ])
        .const_labels(create_const_labels()),
        &["organization", "pipeline_id"],
    )
    .expect("Metric created")
});

// Realtime pipeline batch size (record count per `process_batch` call).
pub static PIPELINE_EXEC_BATCH_SIZE: Lazy<HistogramVec> = Lazy::new(|| {
    HistogramVec::new(
        HistogramOpts::new(
            "pipeline_exec_batch_size",
            "Realtime pipeline batch size (records per execution)".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .buckets(vec![
            1.0, 10.0, 50.0, 100.0, 500.0, 1000.0, 5000.0, 10000.0, 50000.0, 100000.0,
        ])
        .const_labels(create_const_labels()),
        &["organization", "pipeline_id"],
    )
    .expect("Metric created")
});

pub static QUERY_AGGREGATION_CACHE_ITEMS: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "query_aggregation_cache_items",
            "Total number of aggregation cache items",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &[],
    )
    .expect("Metric created")
});

// metrics for tantivy result cache
pub static TANTIVY_RESULT_CACHE_MEMORY_USAGE: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "tantivy_result_cache_memory_usage",
            "Total memory usage (bytes) of tantivy result cache",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &[],
    )
    .expect("Metric created")
});

pub static TANTIVY_RESULT_CACHE_GC_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "tantivy_result_cache_gc_total",
            "Total number of GC of tantivy result cache",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &[],
    )
    .expect("Metric created")
});

pub static TANTIVY_RESULT_CACHE_REQUESTS_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "tantivy_result_cache_requests_total",
            "Total number of search of tantivy result cache",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &[],
    )
    .expect("Metric created")
});

pub static TANTIVY_RESULT_CACHE_HITS_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "tantivy_result_cache_hits_total",
            "Total number of hit of tantivy result cache",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &[],
    )
    .expect("Metric created")
});

pub static TANTIVY_RESULT_CACHE_REREAD_MISS_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "tantivy_result_cache_reread_miss_total",
            "Total number of misses of tantivy result cache on keys it evicted earlier",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &[],
    )
    .expect("Metric created")
});

pub static QUERY_AGGREGATION_CACHE_BYTES: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "query_aggregation_cache_bytes",
            "Total number of aggregation cache bytes",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &[],
    )
    .expect("Metric created")
});

// metrics for generic bytes cache
pub static BYTES_CACHE_MEMORY_SIZE: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "bytes_cache_memory_size",
            "Total memory size (bytes) of a bytes cache",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["tag"],
    )
    .expect("Metric created")
});

pub static BYTES_CACHE_ENTRY_COUNT: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "bytes_cache_entry_count",
            "Number of entries in a bytes cache",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["tag"],
    )
    .expect("Metric created")
});

pub static BYTES_CACHE_GC_TIME: Lazy<HistogramVec> = Lazy::new(|| {
    HistogramVec::new(
        HistogramOpts::new(
            "bytes_cache_gc_time",
            "Time spent per GC run for a bytes cache",
        )
        .namespace(NAMESPACE)
        .buckets(vec![
            0.2, 0.5, 1.0, 5.0, 10.0, 20.0, 50.0, 100.0, 200.0, 500.0, 1000.0, 2000.0,
        ])
        .const_labels(create_const_labels()),
        &["tag"],
    )
    .expect("Metric created")
});

pub static BYTES_CACHE_GC_COUNT: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "bytes_cache_gc_count",
            "Total number of GC runs of a bytes cache",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["tag"],
    )
    .expect("Metric created")
});

pub static BYTES_CACHE_HITS_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "bytes_cache_hits_total",
            "Total number of hits of a bytes cache",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["tag"],
    )
    .expect("Metric created")
});

pub static BYTES_CACHE_MISS_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "bytes_cache_miss_total",
            "Total number of misses of a bytes cache",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["tag"],
    )
    .expect("Metric created")
});

pub static BYTES_CACHE_REREAD_MISS_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "bytes_cache_reread_miss_total",
            "Total number of misses of a bytes cache on keys it evicted earlier",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["tag"],
    )
    .expect("Metric created")
});

// Tokio runtime metrics - consolidated into fewer metrics with different labels
pub static TOKIO_RUNTIME_TASKS: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new("tokio_runtime_tasks", "Tokio runtime task statistics")
            .namespace(NAMESPACE)
            .const_labels(create_const_labels()),
        &["runtime", "metric_type"],
    )
    .expect("Metric created")
});

pub static TOKIO_RUNTIME_TASKS_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "tokio_runtime_tasks_total",
            "Total tokio runtime task counters",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["runtime", "metric_type"],
    )
    .expect("Metric created")
});

pub static TOKIO_RUNTIME_WORKER_METRICS: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "tokio_runtime_worker_metrics_total",
            "Tokio runtime worker metrics",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["runtime", "worker", "metric_type"],
    )
    .expect("Metric created")
});

pub static TOKIO_RUNTIME_WORKER_DURATION_SECONDS: Lazy<CounterVec> = Lazy::new(|| {
    CounterVec::new(
        Opts::new(
            "tokio_runtime_worker_duration_seconds_total",
            "Tokio runtime worker duration metrics in seconds",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["runtime", "worker"],
    )
    .expect("Metric created")
});

pub static TOKIO_RUNTIME_WORKER_POLL_TIME_SECONDS: Lazy<HistogramVec> = Lazy::new(|| {
    HistogramVec::new(
        HistogramOpts::new(
            "tokio_runtime_worker_poll_time_seconds",
            "Tokio runtime worker poll time distribution in seconds",
        )
        .namespace(NAMESPACE)
        .buckets(vec![
            0.000001, 0.000005, 0.00001, 0.00005, 0.0001, 0.0005, 0.001, 0.005, 0.01, 0.05, 0.1,
            0.5, 1.0,
        ])
        .const_labels(create_const_labels()),
        &["runtime", "worker"],
    )
    .expect("Metric created")
});

// self-reporting metrics
pub static SELF_REPORTING_DROPPED_TRIGGERS: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "self_reporting_dropped_triggers_total",
            "Total number of trigger rows self-reporting dropped",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["queue_type"], // "usage" or "error"
    )
    .expect("Metric created")
});

pub static SELF_REPORTING_TIMEOUT_ERRORS: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "self_reporting_timeout_errors_total",
            "Total number of error data publish timeouts",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["queue_type"], // "usage" or "error"
    )
    .expect("Metric created")
});

pub static SELF_REPORTING_QUEUE_DEPTH: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "self_reporting_queue_depth",
            "Self-reporting rows waiting in the buffer or the retry list",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["queue_type"], // "usage" or "error"
    )
    .expect("Metric created")
});

pub static SELF_REPORTING_ROWS_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "self_reporting_rows_total",
            "Self-reporting rows by destination and outcome: written, retried or dropped",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["kind", "destination", "outcome", "reason"],
    )
    .expect("Metric created")
});

pub static SELF_REPORTING_BUFFER_BYTES: Lazy<IntGauge> = Lazy::new(|| {
    IntGauge::with_opts(
        Opts::new(
            "self_reporting_buffer_bytes",
            "Bytes the self-reporting buffers and retry list hold against their memory quota",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
    )
    .expect("Metric created")
});

pub static SELF_REPORTING_OLDEST_PENDING_SECONDS: Lazy<IntGauge> = Lazy::new(|| {
    IntGauge::with_opts(
        Opts::new(
            "self_reporting_oldest_pending_seconds",
            "Age of the oldest self-reporting row not yet written to every destination",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
    )
    .expect("Metric created")
});

pub static SELF_REPORTING_PUBLISH_SECONDS: Lazy<HistogramVec> = Lazy::new(|| {
    HistogramVec::new(
        HistogramOpts::new(
            "self_reporting_publish_seconds",
            "Time of one self-reporting write attempt, by destination",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["destination"],
    )
    .expect("Metric created")
});

// SDR liveness only; the audit source is the _redaction_evidence stream, not these.
pub static SDR_REDACTED_REGIONS_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "sdr_redacted_regions_total",
            "Total field-content regions replaced by the redaction engine",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        // No stream, field or pattern label: each would be unbounded.
        &["organization", "stream_type", "policy"],
    )
    .expect("Metric created")
});

pub static SDR_EVIDENCE_DROPPED_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "sdr_evidence_dropped_total",
            "Redaction evidence rows dropped before persistence",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "reason"],
    )
    .expect("Metric created")
});

pub static SDR_STATE_MISMATCH_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "sdr_state_mismatch_total",
            "Scans refused because the scan node's search-time redaction state differs from the leader's",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "stream_type"],
    )
    .expect("Metric created")
});

// service streams cache stats
pub static SERVICE_STREAMS_CACHE_BYTES: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "service_streams_cache_bytes",
            "Service streams cache memory usage in bytes by organization",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "cache_type"], // cache_type: "services" or "dimensions"
    )
    .expect("Metric created")
});

pub static SERVICE_STREAMS_CACHE_ENTRIES: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "service_streams_cache_entries",
            "Number of entries in service streams cache by organization",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "cache_type"], // cache_type: "services" or "dimensions"
    )
    .expect("Metric created")
});

// Pattern learner metrics (for OOM debugging)
pub static SERVICE_STREAMS_PATTERN_LEARNER_ORGS: Lazy<IntGauge> = Lazy::new(|| {
    IntGauge::with_opts(
        Opts::new(
            "service_streams_pattern_learner_orgs",
            "Number of organizations with active pattern learners",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
    )
    .expect("Metric created")
});

pub static SERVICE_STREAMS_PATTERN_LEARNER_FIELDS: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "service_streams_pattern_learner_fields",
            "Number of fields tracked by pattern learner",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization"],
    )
    .expect("Metric created")
});

pub static SERVICE_STREAMS_PATTERN_LEARNER_VALUES: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "service_streams_pattern_learner_values",
            "Total unique values tracked by pattern learner",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization"],
    )
    .expect("Metric created")
});

pub static SERVICE_STREAMS_PATTERN_LEARNER_BYTES: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "service_streams_pattern_learner_bytes",
            "Estimated memory usage of pattern learner in bytes",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization"],
    )
    .expect("Metric created")
});

// Service queue metrics
pub static SERVICE_STREAMS_QUEUE_SIZE: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "service_streams_queue_size",
            "Number of services queued for batch processing",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization"],
    )
    .expect("Metric created")
});

pub static SERVICE_STREAMS_QUEUE_ORGS: Lazy<IntGauge> = Lazy::new(|| {
    IntGauge::with_opts(
        Opts::new(
            "service_streams_queue_orgs",
            "Number of organizations with queued services",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
    )
    .expect("Metric created")
});

pub static SERVICE_STREAMS_QUEUE_TOTAL: Lazy<IntGauge> = Lazy::new(|| {
    IntGauge::with_opts(
        Opts::new(
            "service_streams_queue_total",
            "Total number of services queued across all organizations",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
    )
    .expect("Metric created")
});

pub static SERVICE_STREAMS_QUEUE_DROPPED: Lazy<IntGauge> = Lazy::new(|| {
    IntGauge::with_opts(
        Opts::new(
            "service_streams_queue_dropped",
            "Total services dropped due to queue limits",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
    )
    .expect("Metric created")
});

// Cleanup metrics
pub static SERVICE_STREAMS_CLEANUP_RUNS: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "service_streams_cleanup_runs_total",
            "Number of cleanup runs by status",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["status"], // "success", "error"
    )
    .expect("Metric created")
});

pub static SERVICE_STREAMS_CLEANUP_REMOVED: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "service_streams_cleanup_removed_total",
            "Number of items removed during cleanup",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["cleanup_type"],
    )
    .expect("Metric created")
});

pub static SERVICE_STREAMS_CLEANUP_DURATION_SECONDS: Lazy<HistogramVec> = Lazy::new(|| {
    HistogramVec::new(
        HistogramOpts::new(
            "service_streams_cleanup_duration_seconds",
            "Duration of service streams cleanup per organization in seconds",
        )
        .namespace(NAMESPACE)
        .buckets(vec![0.01, 0.05, 0.1, 0.5, 1.0, 5.0, 10.0, 30.0])
        .const_labels(create_const_labels()),
        &["organization"],
    )
    .expect("Metric created")
});
pub static SERVICE_STREAMS_CLEANUP_ROWS_EVICTED: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "service_streams_cleanup_rows_evicted_total",
            "Total rows evicted during service streams cleanup",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization"],
    )
    .expect("Metric created")
});

pub static LICENSE_USAGE_LAST_REPORT_TIMESTAMP: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "license_usage_last_report_timestamp",
            "Unix timestamp in microseconds of the last successful usage report.".to_owned(),
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &[],
    )
    .expect("Metric created")
});
pub static LICENSE_USAGE_LAST_REPORTING_SUCCESS: Lazy<IntGauge> = Lazy::new(|| {
    IntGauge::with_opts(
        Opts::new(
            "license_usage_last_reporting_success",
            "indicates whether last attempt of reporting for usage was successful or not. value of 1 indicates success, 0 indicates failure",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        )
    .expect("Metric created")
});

// Memory budget metrics, one series per memory consumer
pub static MEMORY_BUDGET_LIMIT_BYTES: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "memory_budget_limit_bytes",
            "Bytes a memory consumer counts toward the node memory budget: one pool per query, or every merge pool on a compactor-only node; 0 when it is off on this node",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["consumer"],
    )
    .expect("Metric created")
});

pub static MEMORY_BUDGET_USED_BYTES: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "memory_budget_used_bytes",
            "Bytes a memory consumer holds now, all of its live pools together",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["consumer"],
    )
    .expect("Metric created")
});

// Queue backend metrics (in-memory queue)
pub static QUEUE_MEMORY_USED_BYTES: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "queue_memory_used_bytes",
            "Current aggregate accounted bytes across all queue topics",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["backend"],
    )
    .expect("Metric created")
});

pub static QUEUE_MEMORY_LIMIT_BYTES: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "queue_memory_limit_bytes",
            "Configured aggregate accounted byte limit for the queue backend",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["backend"],
    )
    .expect("Metric created")
});

pub static QUEUE_MESSAGES: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "queue_messages",
            "Current queue message counts by topic and state (pending, in_flight)",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["topic", "state"],
    )
    .expect("Metric created")
});

pub static QUEUE_PUBLISH_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "queue_publish_total",
            "Total queue publications by topic and result (accepted, rejected_full, rejected_too_large)",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["topic", "result"],
    )
    .expect("Metric created")
});

pub static QUEUE_REDELIVERY_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "queue_redelivery_total",
            "Total queue message redeliveries by topic and reason (dropped, timeout)",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["topic", "reason"],
    )
    .expect("Metric created")
});

pub static QUEUE_MESSAGE_EXPIRED_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "queue_message_expired_total",
            "Total queue messages expired by max_age, by topic and state (pending, in_flight)",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["topic", "state"],
    )
    .expect("Metric created")
});

pub static QUEUE_OLDEST_MESSAGE_AGE_SECONDS: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "queue_oldest_message_age_seconds",
            "Age in seconds of the oldest pending or in-flight queue message",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["topic"],
    )
    .expect("Metric created")
});

pub static EVAL_SCHEDULER_PENDING_TARGETS: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "eval_scheduler_pending_targets",
            "Current in-flight (pending) evaluation targets tracked by the eval scheduler, summed across the organization's streams",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization"],
    )
    .expect("Metric created")
});

pub static EVAL_SCHEDULER_PENDING_MEMORY_BYTES: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "eval_scheduler_pending_memory_bytes",
            "Accounted bytes of pending evaluation targets, and the configured limit (state=used, limit)",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["state"],
    )
    .expect("Metric created")
});

pub static EVAL_SCHEDULER_FORCED_READY_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "eval_scheduler_forced_ready_total",
            "Total pending evaluation targets force-evaluated early because the pending memory budget was exceeded",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization"],
    )
    .expect("Metric created")
});

pub static EVAL_SCHEDULER_EVICTED_EVIDENCE_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "eval_scheduler_evicted_evidence_total",
            "Evaluation evidence dropped by pending-memory budget enforcement (kind=orphan: unbound session evidence whose session evaluation may be lost until a restart replays it; kind=binding: trace-to-session bindings). Sustained increases mean the budget does not match the workload",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "kind"],
    )
    .expect("Metric created")
});

pub static EVAL_SCHEDULER_WATERMARK_LAG_SECONDS: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "eval_scheduler_watermark_lag_seconds",
            "Lag in seconds between the eval scheduler scan cursor and the committed (persisted) watermark, worst case across the organization's streams",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization"],
    )
    .expect("Metric created")
});

// AI chat persistence (server-side chat history; see core::ai_chat)
pub static AI_CHAT_TURNS_ACTIVE: Lazy<IntGauge> = Lazy::new(|| {
    IntGauge::with_opts(
        Opts::new(
            "ai_chat_turns_active",
            "Persisted AI chat turns currently running as background tasks",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
    )
    .expect("Metric created")
});
pub static AI_CHAT_TURN_RESULT_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "ai_chat_turn_result_total",
            "Persisted AI chat turns by outcome (result=persisted|persistence_failed|cancelled|deleted|error|busy|turn_limit|timeout|interrupted)",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "result"],
    )
    .expect("Metric created")
});
pub static AI_CHAT_PERSIST_BATCHES_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "ai_chat_persist_batches_total",
            "Durable-event batches written for AI chats (status=ok|retry|failed|fenced|deleted)",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "status"],
    )
    .expect("Metric created")
});
pub static AI_CHAT_PERSIST_EVENTS_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "ai_chat_persist_events_total",
            "Durable events committed to the protected chat-events stream",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization"],
    )
    .expect("Metric created")
});
pub static AI_CHAT_PERSIST_BATCH_LATENCY_SECONDS: Lazy<HistogramVec> = Lazy::new(|| {
    HistogramVec::new(
        HistogramOpts::new(
            "ai_chat_persist_batch_latency_seconds",
            "Time to durably write one batch of AI chat events, including the watermark update",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization"],
    )
    .expect("Metric created")
});
pub static AI_CHAT_UI_DISCONNECTS_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "ai_chat_ui_disconnects_total",
            "Browsers that went away while a persisted turn kept running (reason=closed|lagged)",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "reason"],
    )
    .expect("Metric created")
});
pub static AI_CHAT_SEQUENCE_GAPS_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "ai_chat_sequence_gaps_total",
            "Turns whose durable events did not continue the committed prefix (persistence refused, not patched)",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization"],
    )
    .expect("Metric created")
});
pub static AI_CHAT_RESTORES_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "ai_chat_restores_total",
            "o2-ai replicas rebuilt from the chat-events stream before a turn (result=ok|failed)",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "result"],
    )
    .expect("Metric created")
});
pub static AI_CHAT_RESTORE_SECONDS: Lazy<HistogramVec> = Lazy::new(|| {
    HistogramVec::new(
        HistogramOpts::new(
            "ai_chat_restore_seconds",
            "Time to read a chat's committed history and replay it into an o2-ai replica",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization"],
    )
    .expect("Metric created")
});
pub static AI_CHAT_READ_INTEGRITY_ERRORS_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "ai_chat_read_integrity_errors_total",
            "Committed chat history that could not be read back intact (reason=gap|divergence|hash|decode)",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "reason"],
    )
    .expect("Metric created")
});
pub static AI_CHAT_TURN_LEASE_CONFLICTS_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "ai_chat_turn_lease_conflicts_total",
            "Chat turns refused with 409 session_busy because another turn held the session",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization"],
    )
    .expect("Metric created")
});
pub static AI_CHAT_PERSIST_LAG_MILLISECONDS: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "ai_chat_persist_lag_milliseconds",
            "Time from writing an AI chat event batch to committing its watermark, last batch per org",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization"],
    )
    .expect("Metric created")
});
pub static AI_CHAT_PERSIST_PENDING_EVENTS: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "ai_chat_persist_pending_events",
            "Durable AI chat events received from o2-ai but not yet committed, per org",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization"],
    )
    .expect("Metric created")
});
pub static AI_CHAT_OWNER_WAIT_SECONDS: Lazy<HistogramVec> = Lazy::new(|| {
    HistogramVec::new(
        HistogramOpts::new(
            "ai_chat_owner_wait_seconds",
            "Time a persisted turn waited for an unreachable o2-ai session owner",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization"],
    )
    .expect("Metric created")
});
pub static AI_CHAT_OWNER_WAIT_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "ai_chat_owner_wait_total",
            "Owner waits of persisted turns by outcome (outcome=recovered|taken_over|gave_up|cancelled)",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "outcome"],
    )
    .expect("Metric created")
});
pub static AI_CHAT_RESTORE_EVENTS: Lazy<HistogramVec> = Lazy::new(|| {
    HistogramVec::new(
        HistogramOpts::new(
            "ai_chat_restore_events",
            "Durable events replayed into an o2-ai replica by one restore",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels())
        .buckets(vec![
            10.0, 50.0, 100.0, 500.0, 1000.0, 5000.0, 10000.0, 50000.0,
        ]),
        &["organization"],
    )
    .expect("Metric created")
});
pub static AI_CHAT_RESTORE_BYTES: Lazy<HistogramVec> = Lazy::new(|| {
    HistogramVec::new(
        HistogramOpts::new(
            "ai_chat_restore_bytes",
            "Payload bytes replayed into an o2-ai replica by one restore",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels())
        .buckets(prometheus::exponential_buckets(16384.0, 4.0, 8).expect("valid buckets")),
        &["organization"],
    )
    .expect("Metric created")
});
pub static AI_CHAT_REPLICA_PURGES_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "ai_chat_replica_purges_total",
            "Deferred removals of deleted chats' o2-ai copies by the retention sweep (result=ok|failed)",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["result"],
    )
    .expect("Metric created")
});
pub static AI_CHAT_SHARE_OPS_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "ai_chat_share_ops_total",
            "AI chat share operations (op=create|update|revoke|fork)",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["op"],
    )
    .expect("Metric created")
});
pub static AI_CHAT_SHARE_READS_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "ai_chat_share_reads_total",
            "Shared AI chats served (visibility=org|public)",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["visibility"],
    )
    .expect("Metric created")
});
// RCA runs (incident analysis; see core::alerts::rca_turn)
pub static RCA_RUNS_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "rca_runs_total",
            "Ended RCA runs by trigger, end state and error code (empty when none)",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "trigger", "state", "error_code"],
    )
    .expect("Metric created")
});
pub static RCA_RUN_DURATION_SECONDS: Lazy<HistogramVec> = Lazy::new(|| {
    HistogramVec::new(
        HistogramOpts::new(
            "rca_run_duration_seconds",
            "Wall time of an ended RCA run by end state",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels())
        .buckets(vec![
            10.0, 30.0, 60.0, 120.0, 300.0, 600.0, 1200.0, 1800.0, 3600.0,
        ]),
        &["organization", "state"],
    )
    .expect("Metric created")
});
pub static RCA_RUN_STEPS: Lazy<HistogramVec> = Lazy::new(|| {
    HistogramVec::new(
        HistogramOpts::new(
            "rca_run_steps",
            "Narrated steps recorded by an ended RCA run",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels())
        .buckets(vec![1.0, 2.0, 3.0, 5.0, 7.0, 10.0, 15.0, 20.0, 30.0]),
        &["organization"],
    )
    .expect("Metric created")
});
pub static RCA_RUN_TOOL_CALLS: Lazy<HistogramVec> = Lazy::new(|| {
    HistogramVec::new(
        HistogramOpts::new("rca_run_tool_calls", "Tool calls made by an ended RCA run")
            .namespace(NAMESPACE)
            .const_labels(create_const_labels())
            .buckets(vec![1.0, 5.0, 10.0, 20.0, 40.0, 80.0, 150.0, 300.0]),
        &["organization"],
    )
    .expect("Metric created")
});
pub static RCA_RUN_CONTINUATIONS_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "rca_run_continuations_total",
            "Continuation turns started for RCA runs that ended without a report",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization"],
    )
    .expect("Metric created")
});
pub static RCA_RUNS_WITHOUT_REPORT_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "rca_runs_without_report_total",
            "RCA runs whose turns ended without a submitted report",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization"],
    )
    .expect("Metric created")
});
// RCA verdicts; counted by the finalizer's winning end write.
pub static RCA_OUTCOME_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "rca_outcome_total",
            "Outcomes that code derived for completed RCA runs",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "outcome", "trigger"],
    )
    .expect("Metric created")
});
pub static RCA_OUTCOME_CLAIM_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "rca_outcome_claim_total",
            "Outcomes the agent claimed against the outcomes code derived for completed RCA runs",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "claimed", "derived"],
    )
    .expect("Metric created")
});
pub static RCA_HYPOTHESIS_LEFT_TESTING_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "rca_hypothesis_left_testing_total",
            "Hypotheses still testing when their RCA run ended, rewritten to untested",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization"],
    )
    .expect("Metric created")
});
pub static RCA_LEDGER_TRUNCATED_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "rca_ledger_truncated_total",
            "Evidence ledger items and strings cut at their limits, by field",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "field"],
    )
    .expect("Metric created")
});
pub static RCA_LEDGER_INVALID_CALL_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "rca_ledger_invalid_call_total",
            "Evidence ledger calls dropped as invalid, by tool",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "tool"],
    )
    .expect("Metric created")
});
pub static RCA_TIMELINE_UNVERIFIED_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "rca_timeline_unverified_total",
            "Submitted timeline entries shown as unverified",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization"],
    )
    .expect("Metric created")
});
pub static RCA_VERDICT_REVISED_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "rca_verdict_revised_total",
            "RCA runs whose leading hypothesis changed during the run",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization"],
    )
    .expect("Metric created")
});
pub static RCA_CONFIDENCE_GRADE_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "rca_confidence_grade_total",
            "Confidence bands the agent claimed against the bands code graded",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "claimed", "graded"],
    )
    .expect("Metric created")
});
pub static RCA_UNVERIFIED_CITATIONS_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "rca_unverified_citations_total",
            "Evidence citations that matched no successful tool call, by reason",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "reason"],
    )
    .expect("Metric created")
});
// RCA steering and questions (see core::alerts::rca_steering)
pub static RCA_STEERING_MESSAGES_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "rca_steering_messages_total",
            "Steering rows of ended RCA runs, by kind and final status",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "kind", "final_status"],
    )
    .expect("Metric created")
});
pub static RCA_STEERING_READ_LATENCY_SECONDS: Lazy<HistogramVec> = Lazy::new(|| {
    HistogramVec::new(
        HistogramOpts::new(
            "rca_steering_read_latency_seconds",
            "Time from a steering message's delivery to the agent reading it",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels())
        .buckets(vec![1.0, 2.0, 5.0, 10.0, 30.0, 60.0, 120.0, 300.0, 600.0]),
        &["organization"],
    )
    .expect("Metric created")
});
pub static RCA_STEERING_NOT_READ_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "rca_steering_not_read_total",
            "Steering messages the agent never read, by reason",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "status_reason"],
    )
    .expect("Metric created")
});
pub static RCA_STEERING_ACKS_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "rca_steering_acks_total",
            "Read steering messages by the agent's action: applied, declined or unacknowledged",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "action"],
    )
    .expect("Metric created")
});
pub static RCA_QUESTIONS_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "rca_questions_total",
            "Questions RCA runs asked responders, by result: answered or deadline",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "result"],
    )
    .expect("Metric created")
});
pub static RCA_ANSWER_WAIT_SECONDS: Lazy<HistogramVec> = Lazy::new(|| {
    HistogramVec::new(
        HistogramOpts::new(
            "rca_answer_wait_seconds",
            "Time an RCA run waited for an answer to its question",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels())
        .buckets(vec![
            30.0, 60.0, 120.0, 300.0, 600.0, 900.0, 1800.0, 3600.0, 7200.0,
        ]),
        &["organization"],
    )
    .expect("Metric created")
});
// RCA resume
pub static RCA_RESUME_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "rca_resume_total",
            "Requests to resume an RCA run, by result: started or refused",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "result"],
    )
    .expect("Metric created")
});
// RCA live stream (see core::alerts::rca_live)
pub static RCA_LIVE_STREAMS: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new("rca_live_streams", "Open RCA live streams on this node")
            .namespace(NAMESPACE)
            .const_labels(create_const_labels()),
        &["organization"],
    )
    .expect("Metric created")
});
// AI chat live sync (see core::ai_chat::live)
pub static AI_LIVE_STREAMS: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "ai_live_streams",
            "Open AI chat live-sync streams on this node",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization"],
    )
    .expect("Metric created")
});
pub static AI_LIVE_DEGRADED: Lazy<IntGauge> = Lazy::new(|| {
    IntGauge::with_opts(
        Opts::new(
            "ai_live_degraded",
            "1 while this node's AI chat live-sync fan-out is degraded",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
    )
    .expect("Metric created")
});
pub static AI_LIVE_EVENTS_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "ai_live_events_total",
            "AI chat live-sync events, by result: sent, dropped or overflow",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["result"],
    )
    .expect("Metric created")
});
pub static AI_LIVE_FANOUT_SECONDS: Lazy<Histogram> = Lazy::new(|| {
    Histogram::with_opts(
        HistogramOpts::new(
            "ai_live_fanout_seconds",
            "Seconds from an AI chat live-sync publish to its stream write",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels())
        .buckets(vec![
            0.001, 0.005, 0.01, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0,
        ]),
    )
    .expect("Metric created")
});
pub static AI_LIVE_STREAM_CLOSES_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "ai_live_stream_closes_total",
            "AI chat live-sync streams closed or refused, by reason",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["reason"],
    )
    .expect("Metric created")
});
pub static AI_LIVE_REREADS_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "ai_live_rereads_total",
            "AI chat live-sync version re-reads, by trigger and whether a version moved",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["trigger", "moved"],
    )
    .expect("Metric created")
});
pub static AI_LIVE_CANARY_PROBES_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "ai_live_canary_probes_total",
            "AI chat live-sync NATS canary probes, by probe and result",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["probe", "result"],
    )
    .expect("Metric created")
});
pub static AI_CHATS_LIST_REQUESTS_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "ai_chats_list_requests_total",
            "Active AI chat list reads, by result and whether they fell back to the primary",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["result", "primary"],
    )
    .expect("Metric created")
});
pub static AI_LIVE_FALLBACK_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "ai_live_fallback_total",
            "AI chat list polls a client made in live-sync fallback, by reason",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["reason"],
    )
    .expect("Metric created")
});
// AutoObserve's own health, set by the enterprise engine: the path that works when Slack does not.
pub static AUTOOBSERVE_FEED_FAILING: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "autoobserve_feed_failing",
            "1 while the org's AutoObserve Slack feed fails to post, else 0",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization"],
    )
    .expect("Metric created")
});
pub static AUTOOBSERVE_HEARTBEAT_AGE_SECONDS: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "autoobserve_heartbeat_age_seconds",
            "Seconds since the region's AutoObserve engine last finished a good pass",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["region"],
    )
    .expect("Metric created")
});
// Deliberate: spec §14.1 says `org_id` and four `result` values; `organization` is the house label.
pub static HEC_AUTH_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "hec_auth_total",
            "Splunk HEC collector authentication attempts by outcome (success, unknown, disabled, malformed, org_blocked, store_unavailable)".to_owned()
                + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["result", "organization"],
    )
    .expect("Metric created")
});

// Deliberate: `organization`, not spec §14.1's `org_id`, as for HEC_AUTH_TOTAL.
pub static HEC_REQUESTS_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "hec_requests_total",
            "Splunk HEC collector requests by response status".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["status", "organization"],
    )
    .expect("Metric created")
});

pub static DATADOG_DROPPED_REQUESTS_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "datadog_dropped_requests_total",
            "Datadog Agent requests to an unsupported route, answered 202 and dropped".to_owned()
                + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization"],
    )
    .expect("Metric created")
});

/// Count of records dropped by an ingestion policy on the write path, which still answers success.
///
/// Not labelled by stream: streams are auto-created from client-supplied names, and this fires on
/// a path a client controls, so a per-stream label is unbounded cardinality. The warn log carries
/// the name.
pub static INGEST_RECORDS_DROPPED: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "ingest_records_dropped_total",
            "Records discarded by an ingestion policy rather than stored".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "stream_type", "reason"],
    )
    .expect("Metric created")
});

// public dashboards (design 8.5)
pub static PUBLIC_DASHBOARD_READS_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "public_dashboard_reads_total",
            "Public dashboard data reads by outcome.".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "outcome"],
    )
    .expect("Metric created")
});
pub static PUBLIC_DASHBOARD_BUILDS_TOTAL: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "public_dashboard_builds_total",
            "Public dashboard builds by outcome.".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "outcome"],
    )
    .expect("Metric created")
});
pub static PUBLIC_DASHBOARD_BUILD_SECONDS: Lazy<HistogramVec> = Lazy::new(|| {
    HistogramVec::new(
        HistogramOpts::new(
            "public_dashboard_build_seconds",
            "Public dashboard build time.".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .buckets(vec![0.5, 1.0, 2.0, 5.0, 10.0, 30.0, 60.0, 120.0, 300.0])
        .const_labels(create_const_labels()),
        &["organization"],
    )
    .expect("Metric created")
});
pub static PUBLIC_DASHBOARD_RESULT_BYTES: Lazy<HistogramVec> = Lazy::new(|| {
    HistogramVec::new(
        HistogramOpts::new(
            "public_dashboard_result_bytes",
            "Size of public dashboard result files.".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .buckets(prometheus::exponential_buckets(1024.0, 4.0, 10).expect("buckets"))
        .const_labels(create_const_labels()),
        &["organization"],
    )
    .expect("Metric created")
});
pub static PUBLIC_DASHBOARD_MEM_CACHE_HITS_TOTAL: Lazy<IntCounter> = Lazy::new(|| {
    IntCounter::with_opts(
        Opts::new(
            "public_dashboard_mem_cache_hits_total",
            "Public dashboard bodies served from the memory cache.",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
    )
    .expect("Metric created")
});
pub static PUBLIC_DASHBOARD_MEM_CACHE_MISSES_TOTAL: Lazy<IntCounter> = Lazy::new(|| {
    IntCounter::with_opts(
        Opts::new(
            "public_dashboard_mem_cache_misses_total",
            "Public dashboard bodies decompressed from disk.",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
    )
    .expect("Metric created")
});
pub static PUBLIC_DASHBOARD_FILE_CACHE_BYTES: Lazy<IntGauge> = Lazy::new(|| {
    IntGauge::with_opts(
        Opts::new(
            "public_dashboard_file_cache_bytes",
            "Bytes of public dashboard result files in the disk result cache.",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
    )
    .expect("Metric created")
});
pub static PUBLIC_DASHBOARD_INFLIGHT_BUILDS: Lazy<IntGauge> = Lazy::new(|| {
    IntGauge::with_opts(
        Opts::new(
            "public_dashboard_inflight_builds",
            "Public dashboard builds running on this querier.",
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
    )
    .expect("Metric created")
});
pub static PUBLIC_DASHBOARD_LINKS: Lazy<IntGaugeVec> = Lazy::new(|| {
    IntGaugeVec::new(
        Opts::new(
            "public_dashboard_links",
            "Public dashboard links by status.".to_owned() + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["organization", "status"],
    )
    .expect("Metric created")
});

/// HTTP trigger snapshots this region failed to apply; each failure is left for redelivery.
pub static WORKFLOW_HOOK_SNAPSHOT_APPLY_FAILURES: Lazy<IntCounterVec> = Lazy::new(|| {
    IntCounterVec::new(
        Opts::new(
            "workflow_hook_snapshot_apply_failures_total",
            "Workflow HTTP trigger snapshots that failed to apply and will be redelivered"
                .to_owned()
                + HELP_SUFFIX,
        )
        .namespace(NAMESPACE)
        .const_labels(create_const_labels()),
        &["origin_cluster"],
    )
    .expect("Metric created")
});

pub(crate) fn register(registry: &Registry) {
    // http latency
    registry
        .register(Box::new(HTTP_INCOMING_REQUESTS.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(HTTP_RESPONSE_TIME.clone()))
        .expect("Metric registered");

    // grpc latency
    registry
        .register(Box::new(GRPC_INCOMING_REQUESTS.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(GRPC_RESPONSE_TIME.clone()))
        .expect("Metric registered");

    // splunk hec collector
    registry
        .register(Box::new(HEC_AUTH_TOTAL.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(HEC_REQUESTS_TOTAL.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(DATADOG_DROPPED_REQUESTS_TOTAL.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(INGEST_RECORDS_DROPPED.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(WORKFLOW_HOOK_SNAPSHOT_APPLY_FAILURES.clone()))
        .expect("Metric registered");

    // ingester stats
    registry
        .register(Box::new(INGEST_RECORDS.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(INGEST_BYTES.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(INGEST_ERRORS.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(INGEST_WAL_USED_BYTES.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(INGEST_PARQUET_FILES.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(SYNTHETICS_PENDING_JOBS.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(SYNTHETICS_OLDEST_PENDING_AGE_SECONDS.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(SYNTHETICS_ORPHANED_CHECKS.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(ORG_CLEANUP_FAILED_STEPS.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(SYNTHETICS_ORPHAN_SCANS_TOTAL.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(SYNTHETICS_UNREADABLE_CHECKS_TOTAL.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(SYNTHETICS_STEPS_TOTAL.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(SYNTHETICS_BROWSER_MS_TOTAL.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(SYNTHETICS_STEP_CLAMP_TOTAL.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(SYNTHETICS_STEP_ZERO_FALLBACK_TOTAL.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(SYNTHETICS_GRANT_WRITEBACK_FAILURES_TOTAL.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(O2_SERVICE_GRAPH_RESOLVED_TOTAL.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(SERVICE_VERSIONS_DROPPED_TOTAL.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(O2_SERVICE_GRAPH_RETAINED_EDGES.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(O2_SERVICE_GRAPH_RETAINED_NODES.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(O2_SERVICE_GRAPH_EVICTED_EDGES_TOTAL.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(O2_SERVICE_GRAPH_DROPPED_REQUESTS_TOTAL.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(
            SYNTHETICS_COMPOSITION_GUARD_FAILURES_TOTAL.clone(),
        ))
        .expect("Metric registered");
    registry
        .register(Box::new(USAGE_ENQUEUE_FAILURES_TOTAL.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(AUDIT_REQUEUE_DROPPED_TOTAL.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(O2_AUDIT_UNSCOPED_TOTAL.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(TRIAL_QUOTA_FLUSH_DROPS_TOTAL.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(METERING_OFFSET_AGE_SECONDS.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(METERING_BILLING_ROWS.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(METERING_CYCLES_TOTAL.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(INGEST_PACK_FILES.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(INGEST_WAL_SEARCHING_FILES.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(INGEST_WAL_PENDING_DELETE_FILES.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(INGEST_PACK_SEGMENTS.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(INGEST_WAL_WRITE_BYTES.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(INGEST_WAL_READ_BYTES.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(INGEST_MEMTABLE_BYTES.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(INGEST_MEMTABLE_ARROW_BYTES.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(INGEST_MEMTABLE_FILES.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(INGEST_MEMTABLE_LOCK_TIME.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(INGEST_WAL_LOCK_TIME.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(SERVICE_STREAMS_SERVICES_DISCOVERED.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(SERVICE_STREAMS_PROCESSING_TIME.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(SERVICE_STREAMS_HIGH_CARDINALITY_BLOCKED.clone()))
        .expect("Metric registered");
    // SERVICE_STREAMS_DIMENSION_CARDINALITY removed - unbounded labels cause OOM
    registry
        .register(Box::new(SERVICE_STREAMS_HIGH_CARDINALITY_TOTAL.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(SERVICE_STREAMS_RECORDS_DROPPED.clone()))
        .expect("Metric registered");

    // querier stats
    registry
        .register(Box::new(QUERY_MEMORY_CACHE_LIMIT_BYTES.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(QUERY_MEMORY_CACHE_USED_BYTES.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(QUERY_MEMORY_CACHE_FILES.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(QUERY_DISK_CACHE_LIMIT_BYTES.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(QUERY_DISK_CACHE_USED_BYTES.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(QUERY_DISK_CACHE_FILES.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(QUERY_DISK_RESULT_CACHE_USED_BYTES.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(QUERY_DISK_METRICS_CACHE_USED_BYTES.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(QUERY_PARQUET_CACHE_RATIO.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(QUERY_PARQUET_CACHE_RATIO_NODE.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(QUERY_PARQUET_METADATA_CACHE_FILES.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(QUERY_PARQUET_METADATA_CACHE_USED_BYTES.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(QUERY_PARQUET_METADATA_CACHE_HITS_TOTAL.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(QUERY_PARQUET_METADATA_CACHE_MISS_TOTAL.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(
            QUERY_PARQUET_METADATA_CACHE_REREAD_MISS_TOTAL.clone(),
        ))
        .expect("Metric registered");
    registry
        .register(Box::new(QUERY_PARQUET_METADATA_CACHE_GC_COUNT.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(QUERY_PARQUET_METADATA_CACHE_GC_TIME.clone()))
        .expect("Metric registered");

    // query manager
    registry
        .register(Box::new(QUERY_RUNNING_NUMS.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(QUERY_PENDING_NUMS.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(QUERY_TIMEOUT_NUMS.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(QUERY_CANCELED_NUMS.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(TRACE_TIME_INDEX_OPERATIONS.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(TRACE_TIME_INDEX_QUERY_DURATION.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(TRACE_TIME_INDEX_QUERY_ROUNDS.clone()))
        .expect("Metric registered");
    // compactor stats
    registry
        .register(Box::new(COMPACT_USED_TIME.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(COMPACT_MERGED_FILES.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(COMPACT_MERGED_BYTES.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(COMPACT_PENDING_JOBS.clone()))
        .expect("Metric registered");

    // bloom filter prune metrics
    registry
        .register(Box::new(BLOOM_PRUNE_KEEP_RATIO.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(BLOOM_PRUNE_DURATION.clone()))
        .expect("Metric registered");

    // stream stats aggregation metrics
    registry
        .register(Box::new(STREAM_STATS_SCAN_DURATION.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(STREAM_STATS_SCAN_TOTAL.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(STREAM_STATS_SCAN_ERRORS_TOTAL.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(STREAM_STATS_STREAMS_TOTAL.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(STREAM_STATS_LAST_SCAN_TIMESTAMP.clone()))
        .expect("Metric registered");

    // storage stats
    registry
        .register(Box::new(STORAGE_ORIGINAL_BYTES.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(STORAGE_COMPRESSED_BYTES.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(STORAGE_FILES.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(STORAGE_RECORDS.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(STORAGE_WRITE_BYTES.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(STORAGE_READ_BYTES.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(STORAGE_TIME.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(STORAGE_READ_REQUESTS.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(STORAGE_WRITE_REQUESTS.clone()))
        .expect("Metric registered");
    // metadata stats
    registry
        .register(Box::new(META_STORAGE_BYTES.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(META_STORAGE_KEYS.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(META_NUM_NODES.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(META_NUM_ORGANIZATIONS.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(META_NUM_STREAMS.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(META_NUM_USERS_TOTAL.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(META_NUM_USERS.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(META_NUM_FUNCTIONS.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(META_NUM_ALERTS.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(META_NUM_DASHBOARDS.clone()))
        .expect("Metric registered");

    // alert notification chart metrics
    registry
        .register(Box::new(ALERT_CHART_EVENTS_TOTAL.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(ANOMALY_SIDECAR_FAILURES_TOTAL.clone()))
        .expect("Metric registered");

    registry
        .register(Box::new(ALERT_RUNS_SUPPRESSED_TOTAL.clone()))
        .expect("Metric registered");

    // db stats
    registry
        .register(Box::new(DB_QUERY_NUMS.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(DB_QUERY_TIME.clone()))
        .expect("Metric registered");

    // file list specific metrics
    registry
        .register(Box::new(FILE_LIST_ID_SELECT_COUNT.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(FILE_LIST_CACHE_HIT_COUNT.clone()))
        .expect("Metric registered");

    // node status metrics
    registry
        .register(Box::new(NODE_UP.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(NODE_CPU_TOTAL.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(NODE_CPU_USAGE.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(NODE_MEMORY_TOTAL.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(NODE_MEMORY_USAGE.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(MEMORY_CIRCUIT_BREAKER_TRIPPED.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(MEMORY_CIRCUIT_BREAKER_TRIPS.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(NODE_DISK_TOTAL.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(NODE_DISK_USAGE.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(NODE_TCP_CONNECTIONS.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(NODE_CONSISTENT_HASH.clone()))
        .expect("Metric registered");

    // query disk cache metrics
    registry
        .register(Box::new(QUERY_DISK_CACHE_HIT_COUNT.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(QUERY_DISK_CACHE_MISS_COUNT.clone()))
        .expect("Metric registered");
    // file downloader metrics
    registry
        .register(Box::new(FILE_DOWNLOADER_NORMAL_QUEUE_SIZE.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(FILE_DOWNLOADER_PRIORITY_QUEUE_SIZE.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(PIPELINE_WAL_WRITER_DESTINATIONS.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(PIPELINE_WAL_WRITERS.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(PIPELINE_WAL_FILES.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(PIPELINE_WAL_INGESTION_BYTES.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(PIPELINE_EXPORTED_BYTES.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(PIPELINE_EXEC_TIME_MS.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(PIPELINE_EXEC_BATCH_SIZE.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(QUERY_AGGREGATION_CACHE_ITEMS.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(QUERY_AGGREGATION_CACHE_BYTES.clone()))
        .expect("Metric registered");

    // metrics for tantivy result cache
    registry
        .register(Box::new(TANTIVY_RESULT_CACHE_MEMORY_USAGE.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(TANTIVY_RESULT_CACHE_GC_TOTAL.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(TANTIVY_RESULT_CACHE_REQUESTS_TOTAL.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(TANTIVY_RESULT_CACHE_HITS_TOTAL.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(TANTIVY_RESULT_CACHE_REREAD_MISS_TOTAL.clone()))
        .expect("Metric registered");

    // metrics for generic bytes cache
    registry
        .register(Box::new(BYTES_CACHE_MEMORY_SIZE.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(BYTES_CACHE_ENTRY_COUNT.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(BYTES_CACHE_GC_TIME.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(BYTES_CACHE_GC_COUNT.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(BYTES_CACHE_HITS_TOTAL.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(BYTES_CACHE_MISS_TOTAL.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(BYTES_CACHE_REREAD_MISS_TOTAL.clone()))
        .expect("Metric registered");

    // tokio runtime metrics
    registry
        .register(Box::new(TOKIO_RUNTIME_TASKS.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(TOKIO_RUNTIME_TASKS_TOTAL.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(TOKIO_RUNTIME_WORKER_METRICS.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(TOKIO_RUNTIME_WORKER_DURATION_SECONDS.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(TOKIO_RUNTIME_WORKER_POLL_TIME_SECONDS.clone()))
        .expect("Metric registered");

    // self-reporting metrics
    registry
        .register(Box::new(SELF_REPORTING_DROPPED_TRIGGERS.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(SELF_REPORTING_TIMEOUT_ERRORS.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(SELF_REPORTING_QUEUE_DEPTH.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(SELF_REPORTING_ROWS_TOTAL.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(SELF_REPORTING_BUFFER_BYTES.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(SELF_REPORTING_OLDEST_PENDING_SECONDS.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(SELF_REPORTING_PUBLISH_SECONDS.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(SDR_REDACTED_REGIONS_TOTAL.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(SDR_EVIDENCE_DROPPED_TOTAL.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(SDR_STATE_MISMATCH_TOTAL.clone()))
        .expect("Metric registered");

    // service streams cache
    registry
        .register(Box::new(SERVICE_STREAMS_CACHE_BYTES.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(SERVICE_STREAMS_CACHE_ENTRIES.clone()))
        .expect("Metric registered");

    // service streams pattern learner (OOM debugging)
    registry
        .register(Box::new(SERVICE_STREAMS_PATTERN_LEARNER_ORGS.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(SERVICE_STREAMS_PATTERN_LEARNER_FIELDS.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(SERVICE_STREAMS_PATTERN_LEARNER_VALUES.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(SERVICE_STREAMS_PATTERN_LEARNER_BYTES.clone()))
        .expect("Metric registered");

    // service streams queue
    registry
        .register(Box::new(SERVICE_STREAMS_QUEUE_SIZE.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(SERVICE_STREAMS_QUEUE_ORGS.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(SERVICE_STREAMS_QUEUE_TOTAL.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(SERVICE_STREAMS_QUEUE_DROPPED.clone()))
        .expect("Metric registered");

    // service streams cleanup
    registry
        .register(Box::new(SERVICE_STREAMS_CLEANUP_RUNS.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(SERVICE_STREAMS_CLEANUP_REMOVED.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(SERVICE_STREAMS_CLEANUP_DURATION_SECONDS.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(SERVICE_STREAMS_CLEANUP_ROWS_EVICTED.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(LICENSE_USAGE_LAST_REPORT_TIMESTAMP.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(LICENSE_USAGE_LAST_REPORTING_SUCCESS.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(MEMORY_BUDGET_LIMIT_BYTES.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(MEMORY_BUDGET_USED_BYTES.clone()))
        .expect("Metric registered");
    // queue backend metrics
    registry
        .register(Box::new(QUEUE_MEMORY_USED_BYTES.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(QUEUE_MEMORY_LIMIT_BYTES.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(QUEUE_MESSAGES.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(QUEUE_PUBLISH_TOTAL.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(QUEUE_REDELIVERY_TOTAL.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(QUEUE_MESSAGE_EXPIRED_TOTAL.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(QUEUE_OLDEST_MESSAGE_AGE_SECONDS.clone()))
        .expect("Metric registered");
    // eval scheduler pending-target metrics
    registry
        .register(Box::new(EVAL_SCHEDULER_PENDING_TARGETS.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(EVAL_SCHEDULER_PENDING_MEMORY_BYTES.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(EVAL_SCHEDULER_FORCED_READY_TOTAL.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(EVAL_SCHEDULER_EVICTED_EVIDENCE_TOTAL.clone()))
        .expect("Metric registered");
    registry
        .register(Box::new(EVAL_SCHEDULER_WATERMARK_LAG_SECONDS.clone()))
        .expect("Metric registered");

    // AI chat persistence
    for metric in [
        Box::new(AI_CHAT_TURN_RESULT_TOTAL.clone()) as Box<dyn prometheus::core::Collector>,
        Box::new(AI_CHAT_PERSIST_BATCHES_TOTAL.clone()),
        Box::new(AI_CHAT_PERSIST_EVENTS_TOTAL.clone()),
        Box::new(AI_CHAT_UI_DISCONNECTS_TOTAL.clone()),
        Box::new(AI_CHAT_SEQUENCE_GAPS_TOTAL.clone()),
        Box::new(AI_CHAT_TURN_LEASE_CONFLICTS_TOTAL.clone()),
        Box::new(AI_CHAT_TURNS_ACTIVE.clone()),
        Box::new(AI_CHAT_PERSIST_BATCH_LATENCY_SECONDS.clone()),
        Box::new(AI_CHAT_RESTORES_TOTAL.clone()),
        Box::new(AI_CHAT_RESTORE_SECONDS.clone()),
        Box::new(AI_CHAT_READ_INTEGRITY_ERRORS_TOTAL.clone()),
        Box::new(AI_CHAT_SHARE_OPS_TOTAL.clone()),
        Box::new(AI_CHAT_SHARE_READS_TOTAL.clone()),
        Box::new(AI_CHAT_PERSIST_LAG_MILLISECONDS.clone()),
        Box::new(AI_CHAT_PERSIST_PENDING_EVENTS.clone()),
        Box::new(AI_CHAT_OWNER_WAIT_SECONDS.clone()),
        Box::new(AI_CHAT_OWNER_WAIT_TOTAL.clone()),
        Box::new(AI_CHAT_RESTORE_EVENTS.clone()),
        Box::new(AI_CHAT_RESTORE_BYTES.clone()),
        Box::new(AI_CHAT_REPLICA_PURGES_TOTAL.clone()),
        Box::new(RCA_RUNS_TOTAL.clone()),
        Box::new(RCA_RUN_DURATION_SECONDS.clone()),
        Box::new(RCA_RUN_STEPS.clone()),
        Box::new(RCA_RUN_TOOL_CALLS.clone()),
        Box::new(RCA_RUN_CONTINUATIONS_TOTAL.clone()),
        Box::new(RCA_RUNS_WITHOUT_REPORT_TOTAL.clone()),
        Box::new(RCA_OUTCOME_TOTAL.clone()),
        Box::new(RCA_OUTCOME_CLAIM_TOTAL.clone()),
        Box::new(RCA_HYPOTHESIS_LEFT_TESTING_TOTAL.clone()),
        Box::new(RCA_LEDGER_TRUNCATED_TOTAL.clone()),
        Box::new(RCA_LEDGER_INVALID_CALL_TOTAL.clone()),
        Box::new(RCA_TIMELINE_UNVERIFIED_TOTAL.clone()),
        Box::new(RCA_VERDICT_REVISED_TOTAL.clone()),
        Box::new(RCA_CONFIDENCE_GRADE_TOTAL.clone()),
        Box::new(RCA_UNVERIFIED_CITATIONS_TOTAL.clone()),
        Box::new(RCA_STEERING_MESSAGES_TOTAL.clone()),
        Box::new(RCA_STEERING_READ_LATENCY_SECONDS.clone()),
        Box::new(RCA_STEERING_NOT_READ_TOTAL.clone()),
        Box::new(RCA_STEERING_ACKS_TOTAL.clone()),
        Box::new(RCA_QUESTIONS_TOTAL.clone()),
        Box::new(RCA_ANSWER_WAIT_SECONDS.clone()),
        Box::new(RCA_RESUME_TOTAL.clone()),
        Box::new(RCA_LIVE_STREAMS.clone()),
        Box::new(AI_LIVE_STREAMS.clone()),
        Box::new(AI_LIVE_DEGRADED.clone()),
        Box::new(AI_LIVE_EVENTS_TOTAL.clone()),
        Box::new(AI_LIVE_FANOUT_SECONDS.clone()),
        Box::new(AI_LIVE_STREAM_CLOSES_TOTAL.clone()),
        Box::new(AI_LIVE_REREADS_TOTAL.clone()),
        Box::new(AI_LIVE_CANARY_PROBES_TOTAL.clone()),
        Box::new(AI_CHATS_LIST_REQUESTS_TOTAL.clone()),
        Box::new(AI_LIVE_FALLBACK_TOTAL.clone()),
        Box::new(AUTOOBSERVE_FEED_FAILING.clone()),
        Box::new(AUTOOBSERVE_HEARTBEAT_AGE_SECONDS.clone()),
        Box::new(PUBLIC_DASHBOARD_READS_TOTAL.clone()),
        Box::new(PUBLIC_DASHBOARD_BUILDS_TOTAL.clone()),
        Box::new(PUBLIC_DASHBOARD_BUILD_SECONDS.clone()),
        Box::new(PUBLIC_DASHBOARD_RESULT_BYTES.clone()),
        Box::new(PUBLIC_DASHBOARD_MEM_CACHE_HITS_TOTAL.clone()),
        Box::new(PUBLIC_DASHBOARD_MEM_CACHE_MISSES_TOTAL.clone()),
        Box::new(PUBLIC_DASHBOARD_FILE_CACHE_BYTES.clone()),
        Box::new(PUBLIC_DASHBOARD_INFLIGHT_BUILDS.clone()),
        Box::new(PUBLIC_DASHBOARD_LINKS.clone()),
    ] {
        registry.register(metric).expect("Metric registered");
    }
}

#[cfg(test)]
mod tests {

    use super::*;

    #[test]
    fn test_statics_synthetics_step_billing() {
        let _ = SYNTHETICS_STEPS_TOTAL.clone();
        let _ = SYNTHETICS_BROWSER_MS_TOTAL.clone();
        let _ = SYNTHETICS_STEP_CLAMP_TOTAL.clone();
        let _ = SYNTHETICS_STEP_ZERO_FALLBACK_TOTAL.clone();
        let _ = SYNTHETICS_COMPOSITION_GUARD_FAILURES_TOTAL.clone();
        let _ = USAGE_ENQUEUE_FAILURES_TOTAL.clone();
        let _ = AUDIT_REQUEUE_DROPPED_TOTAL.clone();
        let _ = O2_AUDIT_UNSCOPED_TOTAL.clone();
        let _ = TRIAL_QUOTA_FLUSH_DROPS_TOTAL.clone();
        let _ = METERING_OFFSET_AGE_SECONDS.clone();
        let _ = METERING_BILLING_ROWS.clone();
        let _ = METERING_CYCLES_TOTAL.clone();
    }

    #[test]
    fn test_statics_http() {
        let _ = HTTP_INCOMING_REQUESTS.clone();
        let _ = HTTP_RESPONSE_TIME.clone();
        let _ = GRPC_INCOMING_REQUESTS.clone();
        let _ = GRPC_RESPONSE_TIME.clone();
    }

    #[test]
    fn workflow_hook_snapshot_apply_failures_is_registered_under_its_name() {
        let registry = Registry::new();
        register(&registry);
        WORKFLOW_HOOK_SNAPSHOT_APPLY_FAILURES
            .with_label_values(&["r1"])
            .inc();
        let names: Vec<String> = registry
            .gather()
            .iter()
            .map(|family| family.name().to_string())
            .collect();
        assert!(
            names.contains(&format!(
                "{NAMESPACE}_workflow_hook_snapshot_apply_failures_total"
            )),
            "{names:?}"
        );
    }

    #[test]
    fn test_statics_hec() {
        let _ = HEC_AUTH_TOTAL.clone();
        let _ = HEC_REQUESTS_TOTAL.clone();
        let _ = DATADOG_DROPPED_REQUESTS_TOTAL.clone();
    }

    #[test]
    fn test_statics_ingest() {
        let _ = INGEST_RECORDS.clone();
        let _ = INGEST_BYTES.clone();
        let _ = INGEST_ERRORS.clone();
        let _ = INGEST_WAL_USED_BYTES.clone();
        let _ = INGEST_PARQUET_FILES.clone();
        let _ = SYNTHETICS_PENDING_JOBS.clone();
        let _ = SYNTHETICS_OLDEST_PENDING_AGE_SECONDS.clone();
        let _ = SYNTHETICS_ORPHANED_CHECKS.clone();
        let _ = ORG_CLEANUP_FAILED_STEPS.clone();
        let _ = SYNTHETICS_ORPHAN_SCANS_TOTAL.clone();
        let _ = SYNTHETICS_UNREADABLE_CHECKS_TOTAL.clone();
        let _ = O2_SERVICE_GRAPH_RESOLVED_TOTAL.clone();
        let _ = SERVICE_VERSIONS_DROPPED_TOTAL.clone();
        let _ = O2_SERVICE_GRAPH_RETAINED_EDGES.clone();
        let _ = O2_SERVICE_GRAPH_RETAINED_NODES.clone();
        let _ = O2_SERVICE_GRAPH_EVICTED_EDGES_TOTAL.clone();
        let _ = O2_SERVICE_GRAPH_DROPPED_REQUESTS_TOTAL.clone();
        let _ = INGEST_PACK_FILES.clone();
        let _ = INGEST_PACK_SEGMENTS.clone();
        let _ = INGEST_WAL_SEARCHING_FILES.clone();
        let _ = INGEST_WAL_PENDING_DELETE_FILES.clone();
        let _ = INGEST_WAL_WRITE_BYTES.clone();
        let _ = INGEST_WAL_READ_BYTES.clone();
        let _ = INGEST_MEMTABLE_BYTES.clone();
        let _ = INGEST_MEMTABLE_ARROW_BYTES.clone();
        let _ = INGEST_MEMTABLE_FILES.clone();
        let _ = INGEST_MEMTABLE_LOCK_TIME.clone();
        let _ = INGEST_WAL_LOCK_TIME.clone();
    }

    #[test]
    fn test_statics_service_streams() {
        let _ = SERVICE_STREAMS_SERVICES_DISCOVERED.clone();
        let _ = SERVICE_STREAMS_PROCESSING_TIME.clone();
        let _ = SERVICE_STREAMS_HIGH_CARDINALITY_BLOCKED.clone();
        let _ = SERVICE_STREAMS_HIGH_CARDINALITY_TOTAL.clone();
        let _ = SERVICE_STREAMS_RECORDS_DROPPED.clone();
        let _ = SERVICE_STREAMS_CACHE_BYTES.clone();
        let _ = SERVICE_STREAMS_CACHE_ENTRIES.clone();
        let _ = SERVICE_STREAMS_PATTERN_LEARNER_ORGS.clone();
        let _ = SERVICE_STREAMS_PATTERN_LEARNER_FIELDS.clone();
        let _ = SERVICE_STREAMS_PATTERN_LEARNER_VALUES.clone();
        let _ = SERVICE_STREAMS_PATTERN_LEARNER_BYTES.clone();
        let _ = SERVICE_STREAMS_QUEUE_SIZE.clone();
        let _ = SERVICE_STREAMS_QUEUE_ORGS.clone();
        let _ = SERVICE_STREAMS_QUEUE_TOTAL.clone();
        let _ = SERVICE_STREAMS_QUEUE_DROPPED.clone();
        let _ = SERVICE_STREAMS_CLEANUP_RUNS.clone();
        let _ = SERVICE_STREAMS_CLEANUP_REMOVED.clone();
        let _ = SERVICE_STREAMS_CLEANUP_DURATION_SECONDS.clone();
        let _ = SERVICE_STREAMS_CLEANUP_ROWS_EVICTED.clone();
    }

    #[test]
    fn test_statics_query_cache() {
        let _ = QUERY_MEMORY_CACHE_LIMIT_BYTES.clone();
        let _ = QUERY_MEMORY_CACHE_USED_BYTES.clone();
        let _ = QUERY_MEMORY_CACHE_FILES.clone();
        let _ = QUERY_DISK_CACHE_LIMIT_BYTES.clone();
        let _ = QUERY_DISK_CACHE_USED_BYTES.clone();
        let _ = QUERY_DISK_CACHE_FILES.clone();
        let _ = QUERY_DISK_RESULT_CACHE_USED_BYTES.clone();
        let _ = QUERY_DISK_METRICS_CACHE_USED_BYTES.clone();
        let _ = QUERY_PARQUET_CACHE_RATIO.clone();
        let _ = QUERY_PARQUET_CACHE_RATIO_NODE.clone();
        let _ = QUERY_PARQUET_METADATA_CACHE_FILES.clone();
        let _ = QUERY_PARQUET_METADATA_CACHE_USED_BYTES.clone();
        let _ = QUERY_PARQUET_METADATA_CACHE_HITS_TOTAL.clone();
        let _ = QUERY_PARQUET_METADATA_CACHE_MISS_TOTAL.clone();
        let _ = QUERY_PARQUET_METADATA_CACHE_REREAD_MISS_TOTAL.clone();
        let _ = QUERY_PARQUET_METADATA_CACHE_GC_COUNT.clone();
        let _ = QUERY_PARQUET_METADATA_CACHE_GC_TIME.clone();
        let _ = QUERY_DISK_CACHE_HIT_COUNT.clone();
        let _ = QUERY_DISK_CACHE_MISS_COUNT.clone();
        let _ = QUERY_AGGREGATION_CACHE_ITEMS.clone();
        let _ = QUERY_AGGREGATION_CACHE_BYTES.clone();
    }

    #[test]
    fn test_statics_compact_and_stream_stats() {
        let _ = COMPACT_USED_TIME.clone();
        let _ = COMPACT_MERGED_FILES.clone();
        let _ = COMPACT_MERGED_BYTES.clone();
        let _ = COMPACT_PENDING_JOBS.clone();
        let _ = STREAM_STATS_SCAN_DURATION.clone();
        let _ = STREAM_STATS_SCAN_TOTAL.clone();
        let _ = STREAM_STATS_SCAN_ERRORS_TOTAL.clone();
        let _ = STREAM_STATS_STREAMS_TOTAL.clone();
        let _ = STREAM_STATS_LAST_SCAN_TIMESTAMP.clone();
    }

    #[test]
    fn test_statics_storage() {
        let _ = STORAGE_ORIGINAL_BYTES.clone();
        let _ = STORAGE_COMPRESSED_BYTES.clone();
        let _ = STORAGE_FILES.clone();
        let _ = STORAGE_RECORDS.clone();
        let _ = STORAGE_WRITE_REQUESTS.clone();
        let _ = STORAGE_WRITE_BYTES.clone();
        let _ = STORAGE_READ_REQUESTS.clone();
        let _ = STORAGE_READ_BYTES.clone();
        let _ = STORAGE_TIME.clone();
    }

    #[test]
    fn test_statics_meta() {
        let _ = META_STORAGE_BYTES.clone();
        let _ = META_STORAGE_KEYS.clone();
        let _ = META_NUM_NODES.clone();
        let _ = META_NUM_ORGANIZATIONS.clone();
        let _ = META_NUM_STREAMS.clone();
        let _ = META_NUM_USERS_TOTAL.clone();
        let _ = META_NUM_USERS.clone();
        let _ = META_NUM_FUNCTIONS.clone();
        let _ = META_NUM_ALERTS.clone();
        let _ = META_NUM_DASHBOARDS.clone();
    }

    #[test]
    fn test_statics_alert_chart_and_suppression() {
        let _ = ALERT_CHART_EVENTS_TOTAL.clone();
        let _ = ALERT_RUNS_SUPPRESSED_TOTAL.clone();
        ANOMALY_SIDECAR_FAILURES_TOTAL
            .with_label_values(&["anchor_read", "failed_run"])
            .inc();
    }

    #[test]
    fn test_statics_query_manager_and_db() {
        let _ = QUERY_RUNNING_NUMS.clone();
        let _ = QUERY_PENDING_NUMS.clone();
        let _ = QUERY_TIMEOUT_NUMS.clone();
        let _ = QUERY_CANCELED_NUMS.clone();
        let _ = DB_QUERY_NUMS.clone();
        let _ = DB_QUERY_TIME.clone();
        let _ = FILE_LIST_ID_SELECT_COUNT.clone();
        let _ = FILE_LIST_CACHE_HIT_COUNT.clone();
    }

    #[test]
    fn test_statics_node() {
        let _ = NODE_UP.clone();
        let _ = NODE_CPU_TOTAL.clone();
        let _ = NODE_CPU_USAGE.clone();
        let _ = NODE_MEMORY_TOTAL.clone();
        let _ = NODE_MEMORY_USAGE.clone();
        let _ = MEMORY_CIRCUIT_BREAKER_TRIPPED.clone();
        let _ = MEMORY_CIRCUIT_BREAKER_TRIPS.clone();
        let _ = NODE_DISK_TOTAL.clone();
        let _ = NODE_DISK_USAGE.clone();
        let _ = NODE_TCP_CONNECTIONS.clone();
        let _ = NODE_CONSISTENT_HASH.clone();
    }

    #[test]
    fn test_statics_file_downloader_and_pipeline() {
        let _ = FILE_DOWNLOADER_NORMAL_QUEUE_SIZE.clone();
        let _ = FILE_DOWNLOADER_PRIORITY_QUEUE_SIZE.clone();
        let _ = PIPELINE_WAL_WRITER_DESTINATIONS.clone();
        let _ = PIPELINE_WAL_WRITERS.clone();
        let _ = PIPELINE_WAL_FILES.clone();
        let _ = PIPELINE_WAL_INGESTION_BYTES.clone();
        let _ = PIPELINE_EXPORTED_BYTES.clone();
        let _ = PIPELINE_EXEC_TIME_MS.clone();
        let _ = PIPELINE_EXEC_BATCH_SIZE.clone();
    }

    #[test]
    fn test_statics_tantivy_and_tokio() {
        let _ = TANTIVY_RESULT_CACHE_MEMORY_USAGE.clone();
        let _ = TANTIVY_RESULT_CACHE_GC_TOTAL.clone();
        let _ = TANTIVY_RESULT_CACHE_REQUESTS_TOTAL.clone();
        let _ = TANTIVY_RESULT_CACHE_HITS_TOTAL.clone();
        let _ = TANTIVY_RESULT_CACHE_REREAD_MISS_TOTAL.clone();
        let _ = BYTES_CACHE_MEMORY_SIZE.clone();
        let _ = BYTES_CACHE_ENTRY_COUNT.clone();
        let _ = BYTES_CACHE_GC_TIME.clone();
        let _ = BYTES_CACHE_GC_COUNT.clone();
        let _ = BYTES_CACHE_HITS_TOTAL.clone();
        let _ = BYTES_CACHE_MISS_TOTAL.clone();
        let _ = BYTES_CACHE_REREAD_MISS_TOTAL.clone();
        let _ = TOKIO_RUNTIME_TASKS.clone();
        let _ = TOKIO_RUNTIME_TASKS_TOTAL.clone();
        let _ = TOKIO_RUNTIME_WORKER_METRICS.clone();
        let _ = TOKIO_RUNTIME_WORKER_DURATION_SECONDS.clone();
        let _ = TOKIO_RUNTIME_WORKER_POLL_TIME_SECONDS.clone();
    }

    #[test]
    fn sdr_metric_labels_stay_low_cardinality() {
        // A stream, field or pattern label here is an unbounded-cardinality OOM.
        SDR_REDACTED_REGIONS_TOTAL
            .with_label_values(&["org", "logs", "Redact"])
            .inc();
        SDR_EVIDENCE_DROPPED_TOTAL
            .with_label_values(&["org", "queue_full"])
            .inc();
        SDR_STATE_MISMATCH_TOTAL
            .with_label_values(&["org", "logs"])
            .inc();
        let registry = Registry::new();
        registry
            .register(Box::new(SDR_REDACTED_REGIONS_TOTAL.clone()))
            .unwrap();
        registry
            .register(Box::new(SDR_EVIDENCE_DROPPED_TOTAL.clone()))
            .unwrap();
        registry
            .register(Box::new(SDR_STATE_MISMATCH_TOTAL.clone()))
            .unwrap();

        let const_labels = create_const_labels();
        for family in registry.gather() {
            let labels: Vec<String> = family.get_metric()[0]
                .get_label()
                .iter()
                .map(|label| label.name().to_string())
                .filter(|name| !const_labels.contains_key(name))
                .collect();
            let expected: Vec<String> = if family.name().ends_with("sdr_redacted_regions_total") {
                ["organization", "policy", "stream_type"]
                    .iter()
                    .map(|s| s.to_string())
                    .collect()
            } else if family.name().ends_with("sdr_state_mismatch_total") {
                ["organization", "stream_type"]
                    .iter()
                    .map(|s| s.to_string())
                    .collect()
            } else {
                ["organization", "reason"]
                    .iter()
                    .map(|s| s.to_string())
                    .collect()
            };
            assert_eq!(labels, expected, "{}", family.name());
        }
    }

    #[test]
    fn public_dashboard_metrics_are_the_nine_of_the_design() {
        let registry = Registry::new();
        register(&registry);
        PUBLIC_DASHBOARD_READS_TOTAL
            .with_label_values(&["o", "fresh"])
            .inc();
        PUBLIC_DASHBOARD_BUILDS_TOTAL
            .with_label_values(&["o", "complete"])
            .inc();
        PUBLIC_DASHBOARD_BUILD_SECONDS
            .with_label_values(&["o"])
            .observe(1.0);
        PUBLIC_DASHBOARD_RESULT_BYTES
            .with_label_values(&["o"])
            .observe(10.0);
        PUBLIC_DASHBOARD_LINKS
            .with_label_values(&["o", "live"])
            .set(1);
        let names: std::collections::BTreeSet<String> = registry
            .gather()
            .into_iter()
            .map(|m| m.name().to_string())
            .filter(|n| n.starts_with("zo_public_dashboard_"))
            .collect();
        assert_eq!(
            names.into_iter().collect::<Vec<_>>(),
            [
                "zo_public_dashboard_build_seconds",
                "zo_public_dashboard_builds_total",
                "zo_public_dashboard_file_cache_bytes",
                "zo_public_dashboard_inflight_builds",
                "zo_public_dashboard_links",
                "zo_public_dashboard_mem_cache_hits_total",
                "zo_public_dashboard_mem_cache_misses_total",
                "zo_public_dashboard_reads_total",
                "zo_public_dashboard_result_bytes",
            ]
        );
    }

    #[test]
    fn test_org_cleanup_failed_steps_help_names_only_its_org_label() {
        use prometheus::core::Collector;
        let desc = ORG_CLEANUP_FAILED_STEPS.desc();
        assert_eq!(desc[0].variable_labels, ["org"]);
        let help = &desc[0].help;
        for absent in ["'organization", "'stream type'", "'stream'"] {
            assert!(
                !help.contains(absent),
                "help names a label it lacks: {help}"
            );
        }
    }
}
