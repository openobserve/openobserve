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

//! Probe credentials span one org. Dispatcher credentials authorize one job attempt.

// Step billing. `ack` COMPUTES the usage events and RETURNS them on
// [`AckResponse`]; it never sends them — this crate has no edge to
// `usage_reporting`, so `report_usage(..)` happens in the `job_ack` handler in
// `openobserve-api-management`. NOT a `OnceCell` callback installed from
// `init()`: `init()` runs only on scheduler nodes while the ack is routed to API
// nodes, where the cell would be unset and the emit would meter nothing.
#[cfg(feature = "cloud")]
pub(crate) mod billing {
    use chrono::{Datelike, Timelike};
    use config::meta::{
        self_reporting::usage::{UsageData, UsageEvent},
        stream::StreamType,
    };
    use infra::table::{
        synthetics_jobs::LeasedRow,
        synthetics_locations::{self, KIND_PRIVATE},
    };

    use super::AckRequest;

    /// Where the execution physically ran — the *venue* axis, orthogonal to
    /// the `cloud`/`enterprise` *deployment* axis. A Cloud org running a
    /// private agent MUST NOT bill; neither gate substitutes for the other.
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub(crate) enum Venue {
        /// An o2-operated location. We paid AWS for the compute, so we bill it.
        Public,
        /// A private agent: the customer's own hardware.
        Private,
        /// The location registry could not answer — see [`resolve_venue`].
        Unresolved,
    }

    /// The two runtime switches, read once per ack and threaded in as data so
    /// both positions of both are testable without touching the environment.
    #[derive(Debug, Clone, Copy)]
    pub(crate) struct BillingFlags {
        /// `O2_SYNTHETICS_STEP_CLAMP_ENABLED`, default **true** — disables the
        /// clamp in an incident without a deploy. False bills the probe's raw
        /// count; the `warn` still fires, because with the clamp off the
        /// over-report is invisible in the numbers themselves.
        pub clamp_enabled: bool,
    }

    /// Everything the emit needs from one ack. Built by [`inputs_from`].
    /// `steps_configured` and `combos` are **frozen** onto the job row at
    /// enqueue, so a mid-flight journey edit cannot reprice work already
    /// dispatched; `retries` is read from the **live** check. Deliberate.
    pub(crate) struct BillingInputs<'a> {
        pub org_id: &'a str,
        pub job_id: &'a str,
        pub synthetics_id: &'a str,
        pub venue: Venue,
        /// `"queue"` means the job never ran.
        pub error_source: &'a str,
        /// Probe-reported, never trusted — clamped at the frozen ceiling.
        pub steps_executed: u32,
        /// Probe-reported. Never billed, so never clamped.
        pub steps_defined: u32,
        pub browser_ms: u64,
        /// FROZEN at enqueue. Per combo: the scheduler freezes
        /// `steps.len().max(1)` (`DueCheck::try_from`), not the fan-out product.
        pub steps_configured: i32,
        /// FROZEN at enqueue — the engine+device combinations this one job runs
        /// sequentially. `None` for a protocol check.
        pub combos: Option<u32>,
        /// LIVE, from the current check definition.
        pub retries: i32,
        /// The ack instant, in microseconds. One value for every row of the ack
        /// so they cannot straddle an hour boundary.
        pub now_us: i64,
        /// See the call site in [`super::ack`].
        pub region: Option<String>,
        /// A confirm job re-tests a failure; it is our cost of a correct answer, so never billed.
        pub confirm: bool,
    }

    /// What one ack bills, and which of the two guards fired.
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub(crate) struct BillableSteps {
        pub billable: u32,
        pub defined: u32,
        pub clamped: bool,
        pub zero_fallback: bool,
        /// What the clamp compared against — carried for the log line.
        pub ceiling: u32,
    }

    /// The fields every synthetics usage row shares, resolved once per ack.
    ///
    /// `ingest_usages` buckets rows by `GroupKey`; on a collision `size` and
    /// `num_records` **sum**, `response_time` is an **average**, and every other
    /// field — **`request_body` included** — keeps the FIRST row's value. `size`
    /// is the only channel a summable quantity may travel in.
    struct RowTemplate {
        timestamp: i64,
        year: i32,
        month: u32,
        day: u32,
        hour: u32,
        event_time_hour: String,
        org_id: String,
        synthetics_id: String,
        region: Option<String>,
    }

    impl BillingInputs<'_> {
        /// A browser check is exactly one whose job row froze a
        /// `browser_devices` list — written iff `check_type == Browser`, and
        /// unlike the LIVE `check_type` it cannot change under an in-flight job.
        fn is_browser(&self) -> bool {
            self.combos.is_some()
        }

        /// Steps ONE full pass of the frozen definition executes, across every
        /// combo: `configured × combos`. Both sources already floor
        /// `steps_configured` at 1, so the floor here never fires in practice —
        /// it is so a corrupt or negative value cannot produce a ZERO ceiling,
        /// which would clamp real executed work down to nothing.
        pub(crate) fn frozen_definition(&self) -> u32 {
            let configured = u32::try_from(self.steps_configured.max(1)).unwrap_or(u32::MAX);
            configured.saturating_mul(self.combos.unwrap_or(1).max(1))
        }
    }

    impl RowTemplate {
        fn new(i: &BillingInputs<'_>) -> Self {
            let now = chrono::DateTime::from_timestamp_micros(i.now_us)
                .unwrap_or_else(chrono::Utc::now)
                .naive_utc();
            Self {
                timestamp: i.now_us,
                year: now.year(),
                month: now.month(),
                day: now.day(),
                hour: now.hour(),
                event_time_hour: format!(
                    "{:04}{:02}{:02}{:02}",
                    now.year(),
                    now.month(),
                    now.day(),
                    now.hour()
                ),
                org_id: i.org_id.to_string(),
                synthetics_id: i.synthetics_id.to_string(),
                region: i.region.clone(),
            }
        }

        fn build(
            &self,
            event: UsageEvent,
            size: f64,
            unit: &str,
            stream_name: Option<&str>,
        ) -> UsageData {
            UsageData {
                _timestamp: self.timestamp,
                event,
                year: self.year,
                month: self.month,
                day: self.day,
                hour: self.hour,
                event_time_hour: self.event_time_hour.clone(),
                org_id: self.org_id.clone(),
                org_name: None,
                // Left EMPTY on purpose — see the type doc above.
                request_body: String::new(),
                // The one field that survives aggregation as a SUM.
                size,
                // Mirrors o2-enterprise's `MeteringEventName::unit()` for the
                // same event. Nothing bills on it, but a disagreement reads as a
                // bug to whoever finds it.
                unit: unit.to_string(),
                // A synthetic address would only shard `GroupKey`; nothing reads a per-probe split.
                user_email: String::new(),
                // MUST stay 0.0. `ingest_usages` AVERAGES this field, so it can
                // never carry a summable quantity (see the type doc).
                response_time: 0.0,
                stream_type: StreamType::Logs,
                // Sums to the acks in THIS row's `GroupKey` bucket, not the org's hour.
                num_records: 1,
                dropped_records: 0,
                stream_name: stream_name.unwrap_or_default().to_string(),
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
                region: self.region.clone(),
                dashboard_info: None,
                peak_memory_usage: None,
            }
        }
    }

    /// Reads the location registry (a whole-table cache, 30 s TTL) and classifies
    /// the venue.
    ///
    /// FAILS CLOSED: only a row positively resolved as public bills, and BOTH a
    /// lookup error and a missing row yield [`Venue::Unresolved`], which emits
    /// nothing. The cache refresh is a single query, so an `Err` means the
    /// database was unreachable — a FLEET-WIDE condition, and erring towards
    /// "bill it" would over-bill every org at once. Erring this way under-reports
    /// visibly and stays reconstructable from `synthetics_jobs`.
    pub(crate) async fn resolve_venue(location: &str) -> Venue {
        match synthetics_locations::get(location).await {
            Ok(Some(row)) if row.kind == KIND_PRIVATE => Venue::Private,
            Ok(Some(_)) => Venue::Public,
            Ok(None) => {
                tracing::warn!(
                    location = %location,
                    "[synthetics] billing: location is not in the registry — venue unknown, \
                     not billing this ack"
                );
                Venue::Unresolved
            }
            Err(e) => {
                tracing::error!(
                    location = %location,
                    "[synthetics] billing: location lookup failed, not billing this ack: {e}"
                );
                Venue::Unresolved
            }
        }
    }

    /// Number of engine+device combinations frozen onto the job row, or `None`
    /// for a protocol check. Written iff the check is a browser check, so its
    /// PRESENCE is the frozen check-type signal — the live `check_type` could
    /// have been edited since dispatch. An unreadable or empty list still means
    /// "browser", floored to one combo: a zero fan-out is a zero ceiling, and a
    /// zero ceiling bills real work as nothing.
    pub(crate) fn frozen_combos(browser_devices: Option<&str>) -> Option<u32> {
        let raw = browser_devices?;
        let n = serde_json::from_str::<Vec<serde_json::Value>>(raw)
            .ok()
            .and_then(|v| u32::try_from(v.len()).ok())
            .unwrap_or(1);
        Some(n.max(1))
    }

    /// Gathers one ack's billing inputs from the FROZEN job row and the probe's
    /// request. The frozen/live split is a property of this wiring:
    /// `steps_configured` and `combos` can only come from `row`, `retries` only
    /// from the caller's argument, which [`super::ack`] takes from the check.
    pub(crate) fn inputs_from<'a>(
        row: &'a LeasedRow,
        req: &'a AckRequest,
        live_retries: i32,
        venue: Venue,
        now_us: i64,
        region: Option<String>,
    ) -> BillingInputs<'a> {
        BillingInputs {
            org_id: &row.org_id,
            job_id: &row.id,
            synthetics_id: &row.synthetics_id,
            venue,
            error_source: &req.error_source,
            steps_executed: req.steps_executed,
            steps_defined: req.steps_defined,
            browser_ms: req.browser_ms,
            steps_configured: row.steps_configured,
            combos: frozen_combos(row.browser_devices.as_deref()),
            retries: live_retries,
            now_us,
            region,
            confirm: super::is_confirm_job(row),
        }
    }

    /// The clamp and the zero fallback, as pure arithmetic.
    ///
    /// `LeasedRow::steps_configured` is `i32`, so the conversion to `u32` is at
    /// the clamp site. Every operand is `u32` and every combining operation is
    /// `saturating_*`, so the ceiling lands in `1..=u32::MAX` rather than
    /// wrapping; `.max(0)` reads a negative `retries` as one attempt.
    pub(crate) fn resolve_billable(flags: BillingFlags, i: &BillingInputs<'_>) -> BillableSteps {
        let definition = i.frozen_definition();
        let attempts = u32::try_from(i.retries.max(0))
            .unwrap_or(u32::MAX)
            .saturating_add(1);
        let ceiling = definition.saturating_mul(attempts);

        // Prefer the probe's own number: it describes the journey that ACTUALLY
        // ran, so after a mid-flight edit it is the honest denominator. Falls
        // back to the frozen definition only for a probe too old to send one.
        // Never clamped — nothing bills on it.
        let defined = if i.steps_defined == 0 {
            definition
        } else {
            i.steps_defined
        };

        // Keys on the RAW reported value, not the clamped one: a 0 means "a
        // probe too old to send the field", and billing zero for real work is
        // worse than billing the definition.
        if i.steps_executed == 0 {
            let billable = if i.is_browser() {
                // Browser ⇒ the frozen definition, across every combo.
                definition
            } else {
                // Protocol ⇒ 1 (one request is one step). NOT `attempts`: a
                // probe old enough to omit `steps_executed` also defaults
                // `attempts` to 0, so that would bill a guess off a guess.
                1
            };
            return BillableSteps {
                billable,
                defined,
                clamped: false,
                zero_fallback: true,
                ceiling,
            };
        }

        let over_ceiling = i.steps_executed > ceiling;
        let billable = if flags.clamp_enabled {
            i.steps_executed.min(ceiling)
        } else {
            i.steps_executed
        };
        BillableSteps {
            billable,
            defined,
            clamped: over_ceiling,
            zero_fallback: false,
            ceiling,
        }
    }

    /// The guards, in spec order, and then the emit. Returns the rows `job_ack`
    /// hands to `report_usage` — EMPTY whenever this ack must not be billed. A
    /// stale or duplicate ack never reaches here; [`super::stale_lease_response`]
    /// answers it, and that carries no events.
    pub(crate) fn events_for_ack(flags: BillingFlags, i: BillingInputs<'_>) -> Vec<UsageData> {
        // d. Venue.
        match i.venue {
            Venue::Public => {}
            Venue::Private | Venue::Unresolved => return Vec::new(),
        }

        // e. Clamp + zero fallback.
        let steps = resolve_billable(flags, &i);

        // Queue, control plane and config errors never ran, and confirm jobs are ours: nothing
        // billed, no zero-fallback warning.
        if i.confirm
            || i.error_source == "queue"
            || i.error_source == crate::alerting::ERROR_SOURCE_CONTROL_PLANE
            || i.error_source == crate::alerting::ERROR_SOURCE_CONFIG
        {
            return Vec::new();
        }

        // MUST log every clamp at `warn` — it means a probe bug or a definition
        // mismatch (alert A2).
        if steps.clamped {
            // Counted here, BELOW every guard, not inside `resolve_billable`: an
            // ack we do not bill cannot have over-reported anything we care about.
            //
            // OUTSIDE the `clamp_enabled` branch below, deliberately. A2 asks
            // *"is a probe over-reporting"*, not *"did we clamp"*, and the
            // incident switch that stops the clamping is exactly the window in
            // which the over-report leaves the billed numbers.
            config::metrics::SYNTHETICS_STEP_CLAMP_TOTAL.inc();
            if flags.clamp_enabled {
                tracing::warn!(
                    job_id = %i.job_id,
                    synthetics_id = %i.synthetics_id,
                    org_id = %i.org_id,
                    reported = i.steps_executed,
                    ceiling = steps.ceiling,
                    billed = steps.billable,
                    "[synthetics] steps_executed exceeds ceiling — clamped"
                );
            } else {
                tracing::warn!(
                    job_id = %i.job_id,
                    synthetics_id = %i.synthetics_id,
                    org_id = %i.org_id,
                    reported = i.steps_executed,
                    ceiling = steps.ceiling,
                    billed = steps.billable,
                    "[synthetics] steps_executed exceeds ceiling but the clamp is DISABLED \
                     (O2_SYNTHETICS_STEP_CLAMP_ENABLED=false) — billing the reported count"
                );
            }
        }
        // Alert A3: this firing after the probe rollout has completed means the
        // deploy order was inverted.
        if steps.zero_fallback {
            // BELOW the `error_source = "queue"` guard above, and not inside
            // `resolve_billable`: a queue-errored ack always carries
            // `steps_executed = 0`, so the arithmetic says "fell back" for a job
            // no probe ever touched and A3 would page on scheduling lag.
            config::metrics::SYNTHETICS_STEP_ZERO_FALLBACK_TOTAL.inc();
            tracing::warn!(
                job_id = %i.job_id,
                synthetics_id = %i.synthetics_id,
                org_id = %i.org_id,
                browser = i.is_browser(),
                billed = steps.billable,
                "[synthetics] probe reported steps_executed = 0 — falling back to the frozen \
                 definition rather than billing zero"
            );
        }

        // g. The emit.
        let row = RowTemplate::new(&i);
        let mut events = Vec::with_capacity(3);

        // Separate events because the two carry different Stripe meters and rates.
        let step_event = if i.is_browser() {
            UsageEvent::SyntheticsBrowserSteps
        } else {
            UsageEvent::SyntheticsProtocolSteps
        };
        // STEP row only: `stream_name` is in `GroupKey`, so a per-check value shards the bucket.
        events.push(row.build(
            step_event,
            f64::from(steps.billable),
            "steps",
            Some(&row.synthetics_id),
        ));

        // ALWAYS, alongside every billable ack: half of the `executed/defined`
        // ratio, and unreconstructable once the definition is edited.
        events.push(row.build(
            UsageEvent::_SyntheticsStepsDefined,
            f64::from(steps.defined),
            "steps",
            None,
        ));

        // The v2 duration hedge. Skipped at zero: browser-only, and a 0 adds
        // nothing to `SUM(size)` while adding a permanent empty bucket to every
        // protocol org's every hour.
        if i.browser_ms > 0 {
            events.push(row.build(
                UsageEvent::_SyntheticsBrowserMs,
                i.browser_ms as f64,
                "ms",
                None,
            ));
        }

        events
    }
}

use std::{
    collections::{HashMap, HashSet},
    fmt,
    time::Duration,
};

use anyhow::Context;
use config::meta::{
    self_reporting::usage::UsageData,
    synthetics::{
        MAX_VARIABLES, SECRET_PRIVATE_LOCATION, Synthetic, SyntheticAuth, SyntheticType,
        SyntheticVariable, secret_ref_slots, validate_http_url_quietly, with_default_scheme,
    },
    synthetics_variables::substitute_placeholders,
};
use infra::{
    db::{get_orm_client_ro, get_orm_client_rw},
    table::{
        entity::synthetics_jobs as job_entity,
        org_ingestion_tokens, synthetics_checks,
        synthetics_jobs::{self, CompletionProof, complete_attempt},
        synthetics_locations,
        synthetics_probe_tokens::token_sha256,
        synthetics_runs,
    },
};
use sea_orm::{ColumnTrait, ConnectionTrait, EntityTrait, QueryFilter};
use serde::{Deserialize, Serialize};

use crate::{RESULTS_STREAM, STEP_RESULTS_STREAM};

const LEASE_REFS_KEY: &str = "lease_refs";
const LEASE_VALUES_KEY: &str = "lease_values";
const LEASE_ATTEMPT_KEY: &str = "lease_attempt";
const INGEST_WITHHELD_KEY: &str = "ingest_withheld_attempt";
const RESULT_STORED_KEY: &str = "result_stored_attempt";

const ERROR_WITHHELD: &str = "error text withheld: a secret the check uses changed during the run";

// ── Request / response types ──────────────────────────────────────────────────

#[derive(Debug, Deserialize)]
pub struct ResolveRequest {
    pub job_id: String,
    #[serde(default)]
    pub lease_token: Option<PresentedLease>,
}

#[derive(Clone, Deserialize)]
#[serde(transparent)]
pub struct PresentedLease(String);

impl PresentedLease {
    pub fn new(token: String) -> Self {
        Self(token)
    }

    pub fn sha256(&self) -> String {
        token_sha256(self.expose())
    }

    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for PresentedLease {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("PresentedLease(..)")
    }
}

pub struct LeasePrincipal {
    pub org: String,
    pub job_id: String,
    pub attempt: i32,
    pub lease_sha256: String,
}

impl fmt::Debug for LeasePrincipal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LeasePrincipal")
            .field("org", &self.org)
            .field("job_id", &self.job_id)
            .field("attempt", &self.attempt)
            .finish_non_exhaustive()
    }
}

/// A probe's o2syn_ token belongs to the path org, and to `location` when the token is bound to
/// one. A dispatcher lease grants one job attempt.
#[derive(Debug)]
pub enum JobCaller {
    Probe {
        org: String,
        location: Option<String>,
    },
    Lease(LeasePrincipal),
}

impl JobCaller {
    pub fn org(&self) -> &str {
        match self {
            Self::Probe { org, .. } => org,
            Self::Lease(principal) => &principal.org,
        }
    }

    fn check_job_id(&self, job_id: &str) -> Result<(), AttemptError> {
        if let Self::Lease(principal) = self
            && principal.job_id != job_id
        {
            return Err(AttemptError::OtherJob);
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AttemptError {
    NotFound,
    WrongOrg,
    OtherJob,
    Superseded,
    LeaseRequired,
    /// The check holds a secret ref and the probe's token is bound to no location.
    LocationRequired,
    KeyOutsideAttempt,
    Unavailable,
    BadRequest(String),
}

impl fmt::Display for AttemptError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::NotFound => "job not found",
            Self::WrongOrg => "forbidden: job does not belong to this org",
            Self::OtherJob => "lease is for another job",
            Self::Superseded => "lease_superseded",
            Self::LeaseRequired => "forbidden: lease_required",
            Self::LocationRequired => "forbidden: location_required",
            Self::KeyOutsideAttempt => "forbidden: artifact key is outside this attempt",
            Self::Unavailable => "job lookup failed",
            Self::BadRequest(message) => message,
        })
    }
}

impl std::error::Error for AttemptError {}

pub(crate) struct BoundAttempt {
    pub row: job_entity::Model,
    pub attempt: i32,
    pub lease_sha256: Option<String>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Tokenless {
    Allow,
    RefuseLeased,
}

/// How text a probe reports for `row`'s attempt is stored.
pub(crate) enum ResultRedaction {
    Clean,
    #[cfg_attr(not(feature = "enterprise"), allow(dead_code))]
    Redact(infra::redact::Redactor),
    /// A referenced secret changed since the lease or cannot be read: no report text is kept.
    Withhold,
}

/// The fields of a job row that redaction reads, from the row its caller already loaded.
pub(crate) struct AttemptRow<'a> {
    id: &'a str,
    org_id: &'a str,
    synthetics_id: &'a str,
    metadata: &'a str,
    attempt: i32,
    /// `None` when the caller's row does not carry the claim time.
    claimed_at: Option<Option<i64>>,
}

impl<'a> From<&'a job_entity::Model> for AttemptRow<'a> {
    fn from(row: &'a job_entity::Model) -> Self {
        Self {
            id: &row.id,
            org_id: &row.org_id,
            synthetics_id: &row.synthetics_id,
            metadata: &row.metadata,
            attempt: row.dispatch_attempts,
            claimed_at: Some(row.claimed_at),
        }
    }
}

impl<'a> From<&'a synthetics_jobs::LeasedRow> for AttemptRow<'a> {
    fn from(row: &'a synthetics_jobs::LeasedRow) -> Self {
        Self {
            id: &row.id,
            org_id: &row.org_id,
            synthetics_id: &row.synthetics_id,
            metadata: &row.metadata,
            attempt: row.dispatch_attempts,
            claimed_at: None,
        }
    }
}

/// The refs an attempt leased (`recorded`) and those its check holds now (`current`, `check`).
struct LeasedRefs {
    recorded: Option<String>,
    current: Option<String>,
    check: Option<Synthetic>,
    #[cfg_attr(not(feature = "enterprise"), allow(dead_code))]
    leased_at: i64,
    /// A keyed digest of the values the attempt was handed.
    #[cfg_attr(not(feature = "enterprise"), allow(dead_code))]
    values: Option<String>,
}

impl LeasedRefs {
    /// The check lost or swapped a leased ref mid-run, so the redactor cannot know the old value.
    fn changed(&self) -> bool {
        self.recorded.is_some() && self.recorded != self.current
    }
}

/// The refs of the check as leased: the digest of its ref slots and the value of each.
struct RefLease {
    digest: String,
    values: Vec<(String, String)>,
}

/// Viewport dimensions delivered to the probe so it doesn't need hardcoded device tables.
#[derive(Debug, Clone, Serialize, Deserialize, utoipa::ToSchema)]
#[schema(as = SyntheticsViewport)]
pub struct Viewport {
    pub width: u32,
    pub height: u32,
}

/// One engine+device combination with a pre-generated execution_id (from the scheduler).
#[derive(Debug, Serialize, Deserialize, utoipa::ToSchema)]
#[schema(as = SyntheticsBrowserDevice)]
pub struct BrowserDeviceEntry {
    pub execution_id: String,
    pub engine: String,
    pub device: String,
    pub viewport: Viewport,
}

#[derive(Deserialize)]
struct StoredBrowserDevice {
    execution_id: String,
    engine: String,
    device: String,
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
#[schema(as = SyntheticsJobResolveResponse)]
pub struct ResolveResponse {
    pub job_id: String,
    pub run_id: String,
    /// The synthetic definition (terminology rule: never "check" on the wire).
    pub synthetic: Synthetic,
    pub location: String,
    /// Human-readable location label (falls back to the id if the row is gone).
    pub location_label: String,
    pub scheduled_ts: i64,
    pub trigger_type: String,
    /// One entry per engine+device combination — browser checks only. Empty for protocol
    /// checks.
    pub browser_devices: Vec<BrowserDeviceEntry>,
    /// Decrypted credential env vars for this check, sent over TLS.
    /// Keys: `_AUTH_USERNAME`, `_AUTH_PASSWORD` (basic) or `_AUTH_TOKEN` (bearer).
    /// Auth is redacted from `check.auth` — probe reads credentials from here only.
    /// Empty when the synthetic has no auth configured.
    #[serde(skip_serializing_if = "HashMap::is_empty")]
    pub env_inject: HashMap<String, String>,
    /// Check-level metadata from the job row — flattened into stream records by the probe.
    /// Today carries `tags`; future fields added to `JobMetadata` flow automatically.
    pub metadata: serde_json::Value,
    /// Drop-dead time for stale catch-up work (mirrors the job row).
    pub valid_until: i64,
    /// "strict" (public pools) | "relaxed" (private locations — probing the
    /// customer's own network is the point; loopback/metadata still blocked).
    pub ssrf_policy: String,
    /// Result-stream destination + the org's `o2oi_` ingest token, looked up at
    /// resolve time (01 §7.1) so it is never at rest in the queue. Consumed by
    /// agent-mode probes; the Lambda path receives ingest creds in the invoke
    /// payload instead. None when the org has no enabled ingest token.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ingest: Option<IngestInfo>,
}

/// Ingest destination for probe result records.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[schema(as = SyntheticsIngestInfo)]
pub struct IngestInfo {
    pub base_url: String,
    pub org: String,
    /// One row per execution. Carries `last_attempt_steps` as a JSON blob.
    pub stream: String,
    /// One row per (execution, step) — the step-grain stream (B10).
    ///
    /// Sent explicitly rather than derived as `{stream}_steps` by convention.
    /// A convention is undocumented coupling: a reader of either side cannot see
    /// it, and renaming the results stream would silently redirect step writes.
    /// Both sides are ours and the feature is dev/introspection-only, so there is
    /// no version-skew argument for guessing.
    ///
    /// Written by the BROWSER probe only. Steps are a browser concept; protocol
    /// checks have no steps and the Go agent never writes here.
    pub step_stream: String,
    pub token: String,
}

#[derive(Debug, Deserialize)]
pub struct AckRequest {
    pub job_id: String,
    #[serde(default)]
    pub lease_token: Option<PresentedLease>,
    /// Older probes omit their agent id, so only check ownership when it is present.
    #[serde(default)]
    pub claimed_by: Option<String>,
    /// Check result status from the probe: "up" | "warning" | "down" | "error"
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub response_time_ms: f64,
    pub error: Option<String>,
    /// "scheduled" | "manual" — populated by the probe, defaults to "scheduled"
    #[serde(default = "default_trigger_type")]
    pub trigger_type: String,
    /// Why a warning is a warning: "flaky", "cert_expiring", "sftp_degraded".
    ///
    /// Authoritative when present — the probe knows, and `classify` believes it.
    /// `None` means the probe is too old to send one, in which case classification
    /// falls back to the `attempts` proxy below. That proxy is what reported an
    /// expiring certificate as "passed only after retries (flaky)", so it is a
    /// compatibility fallback, not the intended path.
    #[serde(default)]
    pub status_reason: Option<String>,
    /// Total attempts this execution took. 1 = passed or failed on the first try.
    ///
    /// Carried so the control plane can tell a FLAKY warning from a DEGRADED one
    /// without putting `status_reason` on this wire. The retry loop needs more
    /// than one attempt by definition, and A6 breaks the loop the moment a
    /// checker returns a degraded warning — so `attempts > 1` means it recovered
    /// by retrying, and `attempts <= 1` means a checker reported a reachable but
    /// degrading target. See `alerting::classify`.
    ///
    /// Defaults to 0, which classifies as degraded: a probe too old to report
    /// attempts must not have its warnings read as flaky.
    #[serde(default)]
    pub attempts: i32,
    /// Why this is an `error`, when it is one: `dispatch` | `probe` | `queue`.
    ///
    /// `queue` is the one that changes the decision — it means the job waited
    /// behind other jobs until it passed its own `valid_until` and was never
    /// executed. That is our scheduling lag, so it must not advance the failure
    /// streak and must not page the customer. See `alerting::classify`.
    #[serde(default)]
    pub error_source: String,
    /// Steps this execution actually EXECUTED, summed across every attempt and
    /// excluding skipped ones. **The billed quantity.**
    ///
    /// It arrives here and nowhere else: 43% of executions are missing from
    /// `synthetics_step_results`, so a count derived from the results stream
    /// would under-bill silently. Never trusted as sent — clamped at the frozen
    /// ceiling. `#[serde(default)]` is the rollback story: a rejected ack is a
    /// discarded check result, so a 0 means "an older probe" and the fallback
    /// bills the frozen count, not zero.
    #[serde(default)]
    pub steps_executed: u32,
    /// Steps the journey DEFINES for this execution. Reported, never billed.
    /// `executed / defined` under 1.0 means the journey failed partway, over 1.0
    /// means retries fired, and this half cannot be recovered afterwards — the
    /// definition it came from may already have been edited.
    #[serde(default)]
    pub steps_defined: u32,
    /// Browser wall-clock milliseconds for this execution. The duration hedge
    /// for a possible per-second v2, which only works if the history exists
    /// BEFORE the decision. Nothing bills on it.
    #[serde(default)]
    pub browser_ms: u64,
    /// Set only by the node settling a config error, so its row is written before the job
    /// completes and a failed write leaves the attempt to the repeated resolve.
    #[serde(skip)]
    pub node_writes_result: bool,
}

fn default_trigger_type() -> String {
    "scheduled".to_string()
}

/// Batch form of [`AckRequest`] — one HTTP call acking several jobs, each with
/// its full result ("batch of rich acks"). Cadence is the sender's choice: the
/// browser probe acks per execution (array of one), protocol agents accumulate
/// per lease cycle. Every element runs the same per-job bookkeeping/notification
/// path as a single ack.
#[derive(Debug, Deserialize)]
pub struct AckBatchRequest {
    pub acks: Vec<AckRequest>,
}

#[derive(Debug, Deserialize)]
pub struct ArtifactUrlsRequest {
    pub job_id: String,
    #[serde(default)]
    pub lease_token: Option<PresentedLease>,
    /// execution_id for the specific engine+device execution — used as the S3 key namespace.
    /// Required for browser checks; omitted for protocol checks (falls back to job_id).
    pub execution_id: Option<String>,
    #[serde(default)]
    pub screenshots: Vec<String>,
    #[serde(default)]
    pub trace: bool,
    /// The browser-side evidence bundle (console, page errors, network) as
    /// NDJSON. A third artifact kind riding the same broker as screenshots and
    /// the trace; probes that predate it simply never set it.
    #[serde(default)]
    pub evidence: bool,
    /// Which attempt of this execution these artifacts belong to (0 = first).
    /// Keeps a retry from overwriting the artifacts of the attempt before it.
    #[serde(default)]
    pub attempt: u32,
}

#[derive(Debug, Serialize)]
pub struct ArtifactUploadRef {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub step_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub upload_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub direct_upload_url: Option<String>,
    pub key: String,
}

#[derive(Debug, Serialize)]
pub struct ArtifactUrlsResponse {
    pub mode: String,
    pub screenshots: Vec<ArtifactUploadRef>,
    pub trace: Option<ArtifactUploadRef>,
    /// Absent when the probe did not ask for one, so a probe that predates
    /// evidence sees exactly the response it saw before.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub evidence: Option<ArtifactUploadRef>,
}

/// The job's scheduled date keeps every artifact under one prefix across midnight.
pub(crate) fn artifact_prefix(
    org_id: &str,
    synthetics_id: &str,
    scheduled_ts_us: i64,
    run_id: &str,
    leaf: &str,
    dispatch_attempt: i32,
) -> String {
    let date = chrono::DateTime::from_timestamp_micros(scheduled_ts_us)
        .unwrap_or_else(chrono::Utc::now)
        .format("%Y/%m/%d");
    let prefix = format!("synthetics/{org_id}/{synthetics_id}/{date}/{run_id}/{leaf}/");
    if dispatch_attempt > 0 {
        format!("{prefix}d{dispatch_attempt}/")
    } else {
        prefix
    }
}

fn artifact_key(prefix: &str, retry: u32, name: &str) -> String {
    if retry == 0 {
        format!("{prefix}{name}")
    } else {
        format!("{prefix}attempt-{retry}-{name}")
    }
}

fn upload_ttl(
    deadline: Option<i64>,
    now_us: i64,
    signing_time_us: i64,
) -> Result<Duration, AttemptError> {
    let max = Duration::from_secs(30 * 60);
    let Some(deadline) = deadline else {
        return Ok(max);
    };
    let remaining = deadline.saturating_sub(now_us);
    // The storage signers encode lifetimes in whole seconds.
    if remaining < 1_000_000 {
        return Err(AttemptError::Superseded);
    }
    let budget = remaining.saturating_sub(signing_time_us).max(1_000_000);
    Ok(max.min(Duration::from_secs(budget as u64 / 1_000_000)))
}

async fn presign_upload(key: &str, deadline: Option<i64>) -> anyhow::Result<reqwest::Url> {
    let mut signing_time_us = 0;
    for _ in 0..2 {
        let start = config::utils::time::now_micros();
        let ttl = upload_ttl(deadline, start, signing_time_us)?;
        let url = infra::storage::presign_url(key, reqwest::Method::PUT, ttl).await?;
        let finish = config::utils::time::now_micros();
        // The signer can fetch credentials before starting the TTL. Its return time bounds
        // issuance.
        if ttl <= upload_ttl(deadline, finish, 0)? {
            return Ok(url);
        }
        signing_time_us = finish.saturating_sub(start);
    }
    anyhow::bail!("could not sign an upload URL within its lease")
}

fn stored_devices(row: &job_entity::Model) -> Result<Vec<StoredBrowserDevice>, AttemptError> {
    match row.browser_devices.as_deref() {
        None | Some("") => Ok(Vec::new()),
        Some(json) => serde_json::from_str(json).map_err(|e| {
            log::error!("[synthetics] browser devices job_id={}: {e}", row.id);
            AttemptError::Unavailable
        }),
    }
}

fn artifact_leaf(
    row: &job_entity::Model,
    execution_id: Option<&str>,
) -> Result<String, AttemptError> {
    let devices = stored_devices(row)?;
    if devices.is_empty() && execution_id.is_none_or(|id| id == row.id) {
        return Ok(row.id.clone());
    }
    if let Some(id) = execution_id
        && devices.iter().any(|device| device.execution_id == id)
    {
        return Ok(id.to_owned());
    }
    Err(AttemptError::BadRequest(
        "invalid execution_id for job".into(),
    ))
}

pub async fn artifact_urls(
    req: ArtifactUrlsRequest,
    caller: &JobCaller,
) -> anyhow::Result<ArtifactUrlsResponse> {
    let conn = get_orm_client_rw().await;
    let bound = bind_attempt(
        conn,
        caller,
        req.lease_token.as_ref(),
        &req.job_id,
        config::utils::time::now_micros(),
        Tokenless::RefuseLeased,
    )
    .await?;
    let check = &bound.row;
    let leaf = artifact_leaf(check, req.execution_id.as_deref())?;
    let prefix = artifact_prefix(
        &check.org_id,
        &check.synthetics_id,
        check.scheduled_ts,
        &check.run_id,
        &leaf,
        bound.attempt,
    );
    // A lease that carries a value uploads through the node, which redacts before storing.
    let is_local = config::is_local_disk_storage() || uploads_through_node(check.into()).await?;
    let lease_deadline = if bound.lease_sha256.is_some() {
        Some(check.lease_expires_at.ok_or(AttemptError::Superseded)?)
    } else {
        None
    };

    let mut screenshots = Vec::with_capacity(req.screenshots.len());
    for step_id in &req.screenshots {
        let name = format!("screenshot-{step_id}.png");
        if name.contains(['/', '\\']) || name.contains("..") {
            return Err(AttemptError::BadRequest("invalid screenshot step_id".into()).into());
        }
        let key = artifact_key(&prefix, req.attempt, &name);
        if is_local {
            screenshots.push(ArtifactUploadRef {
                step_id: Some(step_id.clone()),
                upload_url: None,
                direct_upload_url: Some(format!(
                    "/api/{}/synthetics/jobs/upload?key={}",
                    check.org_id,
                    urlencoding::encode(&key)
                )),
                key,
            });
        } else {
            let url = presign_upload(&key, lease_deadline)
                .await
                .context("presign screenshot")?;
            screenshots.push(ArtifactUploadRef {
                step_id: Some(step_id.clone()),
                upload_url: Some(url.to_string()),
                direct_upload_url: None,
                key,
            });
        }
    }

    let trace = if req.trace {
        let key = artifact_key(&prefix, req.attempt, "trace.zip");
        // TODO: trace viewing requires design discussion for the end user UI (embedded viewer vs
        // external)
        if is_local {
            Some(ArtifactUploadRef {
                step_id: None,
                upload_url: None,
                direct_upload_url: Some(format!(
                    "/api/{}/synthetics/jobs/upload?key={}",
                    check.org_id,
                    urlencoding::encode(&key)
                )),
                key,
            })
        } else {
            let url = presign_upload(&key, lease_deadline)
                .await
                .context("presign trace")?;
            Some(ArtifactUploadRef {
                step_id: None,
                upload_url: Some(url.to_string()),
                direct_upload_url: None,
                key,
            })
        }
    } else {
        None
    };

    // Same shape as the trace above: NDJSON rather than a zip, and named so the
    // key is self-describing in object storage.
    let evidence = if req.evidence {
        let key = artifact_key(&prefix, req.attempt, "evidence.ndjson");
        if is_local {
            Some(ArtifactUploadRef {
                step_id: None,
                upload_url: None,
                direct_upload_url: Some(format!(
                    "/api/{}/synthetics/jobs/upload?key={}",
                    check.org_id,
                    urlencoding::encode(&key)
                )),
                key,
            })
        } else {
            let url = presign_upload(&key, lease_deadline)
                .await
                .context("presign evidence")?;
            Some(ArtifactUploadRef {
                step_id: None,
                upload_url: Some(url.to_string()),
                direct_upload_url: None,
                key,
            })
        }
    } else {
        None
    };

    Ok(ArtifactUrlsResponse {
        mode: if is_local {
            "direct".to_string()
        } else {
            "presigned".to_string()
        },
        screenshots,
        trace,
        evidence,
    })
}

/// The job row of the attempt the upload belongs to.
pub async fn authorize_upload(
    caller: &JobCaller,
    presented: Option<&PresentedLease>,
    key: &str,
) -> Result<job_entity::Model, AttemptError> {
    let conn = get_orm_client_rw().await;
    authorize_upload_in(
        conn,
        caller,
        presented,
        key,
        config::utils::time::now_micros(),
    )
    .await
}

pub(crate) async fn authorize_upload_in<C: ConnectionTrait>(
    conn: &C,
    caller: &JobCaller,
    presented: Option<&PresentedLease>,
    key: &str,
    now_us: i64,
) -> Result<job_entity::Model, AttemptError> {
    use job_entity::Column;

    let invalid_key = || AttemptError::BadRequest("invalid artifact key".into());
    let parts: Vec<_> = key.split('/').collect();
    let ["synthetics", org, sid, _, _, _, run, leaf, first, ..] = parts.as_slice() else {
        return Err(invalid_key());
    };
    if *org != caller.org()
        || first.is_empty()
        || key.contains("..")
        || key.contains("//")
        || key.contains('\\')
    {
        return Err(invalid_key());
    }

    let rows = job_entity::Entity::find()
        .filter(Column::OrgId.eq(*org))
        .filter(Column::SyntheticsId.eq(*sid))
        .filter(Column::RunId.eq(*run))
        .all(conn)
        .await
        .map_err(|e| {
            log::error!("[synthetics] artifact job lookup run_id={run}: {e}");
            AttemptError::Unavailable
        })?;
    for row in rows {
        if row.id != *leaf
            && !stored_devices(&row)?
                .iter()
                .any(|device| device.execution_id == *leaf)
        {
            continue;
        }
        let bound = bind_attempt(
            conn,
            caller,
            presented,
            &row.id,
            now_us,
            Tokenless::RefuseLeased,
        )
        .await?;
        if bound.lease_sha256.is_some() {
            let prefix =
                artifact_prefix(org, sid, bound.row.scheduled_ts, run, leaf, bound.attempt);
            if !key
                .strip_prefix(&prefix)
                .is_some_and(|name| !name.is_empty() && name != "." && !name.contains('/'))
            {
                return Err(AttemptError::KeyOutsideAttempt);
            }
        }
        return Ok(bound.row);
    }
    Err(AttemptError::NotFound)
}

/// What an upload for `row`'s attempt may store: the body as is for a check with no ref, else
/// its text redacted; `None` drops it (binary, or a secret changed since the lease).
pub async fn redact_upload(
    row: &job_entity::Model,
    body: Vec<u8>,
) -> anyhow::Result<Option<Vec<u8>>> {
    Ok(match result_redaction(row.into()).await? {
        ResultRedaction::Clean => Some(body),
        ResultRedaction::Redact(redactor) => std::str::from_utf8(&body)
            .ok()
            .map(|text| redactor.redact(text).into_bytes()),
        ResultRedaction::Withhold => None,
    })
}

/// For the attempt of `job`; a lease time that cannot be read withholds.
pub(crate) async fn result_redaction(job: AttemptRow<'_>) -> anyhow::Result<ResultRedaction> {
    let leased = leased_refs(&job).await?;
    if leased.changed() {
        return Ok(ResultRedaction::Withhold);
    }
    let Some(check) = leased.check else {
        return Ok(ResultRedaction::Clean);
    };
    #[cfg(feature = "enterprise")]
    {
        let leased_at = leased.leased_at;
        let redactor = o2_enterprise::enterprise::synthetics::secret_refs::upload_redactor(
            job.org_id,
            job.synthetics_id,
            &check,
            leased_at,
            leased.values.as_deref(),
        )
        .await;
        Ok(redactor.map_or(ResultRedaction::Withhold, ResultRedaction::Redact))
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (check, job);
        Ok(ResultRedaction::Withhold)
    }
}

/// Whether the node, not the runner, writes this attempt's result; a failed read says yes.
pub(crate) async fn node_writes_result(job: &synthetics_jobs::LeasedRow) -> bool {
    uploads_through_node(job.into()).await.unwrap_or_else(|e| {
        log::error!("[synthetics] ref lookup for job {}: {e}", job.id);
        true
    })
}

/// Stamps the attempt whose runner the dispatcher sent no ingest token, so resolve may lease it a
/// ref; any other dispatched runner already holds one.
pub async fn record_ingest_withheld<C: ConnectionTrait>(
    conn: &C,
    job: &synthetics_jobs::LeasedRow,
    lease_sha256: Option<&str>,
) -> anyhow::Result<()> {
    let mut metadata: serde_json::Value =
        serde_json::from_str(&job.metadata).unwrap_or(serde_json::json!({}));
    metadata[INGEST_WITHHELD_KEY] = serde_json::Value::from(job.dispatch_attempts);
    let update = job_entity::Entity::update_many()
        .col_expr(
            job_entity::Column::Metadata,
            sea_orm::sea_query::Expr::value(metadata.to_string()),
        )
        .filter(job_entity::Column::Id.eq(&job.id))
        .filter(job_entity::Column::Status.eq(1))
        .filter(job_entity::Column::DispatchAttempts.eq(job.dispatch_attempts));
    let update = match lease_sha256 {
        Some(hash) => update.filter(job_entity::Column::LeaseTokenSha256.eq(hash)),
        None => update.filter(job_entity::Column::LeaseTokenSha256.is_null()),
    };
    if update.exec(conn).await?.rows_affected == 0 {
        return Err(AttemptError::Superseded.into());
    }
    Ok(())
}

/// The probe's free text in an ack, as the node may store and send it.
fn redact_ack_text(req: &mut AckRequest, redaction: &ResultRedaction) {
    match redaction {
        ResultRedaction::Clean => {}
        ResultRedaction::Redact(redactor) => {
            req.error = req.error.as_deref().map(|e| redactor.redact(e));
            req.status_reason = req.status_reason.as_deref().map(|r| redactor.redact(r));
        }
        ResultRedaction::Withhold => {
            req.error = req.error.as_ref().map(|_| ERROR_WITHHELD.to_owned());
            req.status_reason = None;
        }
    }
}

/// The result row the node writes for a run whose lease carried a ref, from the redacted ack.
fn node_result_row(
    job: &synthetics_jobs::LeasedRow,
    req: &AckRequest,
    now_us: i64,
    environment: Option<&str>,
) -> serde_json::Value {
    let status = config::meta::synthetics::SyntheticStatus::from_probe_str(&req.status);
    let mut row = serde_json::json!({
        "_timestamp": now_us,
        "job_id": job.id,
        "run_id": job.run_id,
        "execution_id": job.id,
        "synthetics_id": job.synthetics_id,
        "synthetics_name": job.synthetics_name,
        "org_id": job.org_id,
        "location": job.location,
        "scheduled_ts": job.scheduled_ts,
        "status": status,
        "status_reason": req.status_reason,
        "error_source": req.error_source,
        "error": req.error,
        "response_time_ms": req.response_time_ms,
        "attempts": req.attempts,
        "trigger_type": req.trigger_type,
        "dispatch_attempt": job.dispatch_attempts
    });
    // Absent, never null, for an unscoped job, so a GROUP BY sees no fake environment.
    if let Some(environment) = environment {
        row["environment"] = serde_json::json!(environment);
    }
    serde_json::Value::Array(vec![row])
}

/// The only writer of a ref run's result, so a failed write is retried by a repeated ack.
async fn write_node_result(
    job: &synthetics_jobs::LeasedRow,
    req: &AckRequest,
    now_us: i64,
) -> anyhow::Result<()> {
    let token = org_ingestion_tokens::find_default_enabled(&job.org_id)
        .await
        .map_err(|e| anyhow::anyhow!("ingest token lookup for job {}: {e}", job.id))?
        .ok_or_else(|| anyhow::anyhow!("no enabled ingest token for job {}", job.id))?
        .token;
    let url = format!(
        "{}/api/{}/{RESULTS_STREAM}/_json",
        config::meta::synthetics::api_endpoint(),
        job.org_id
    );
    let environment = match job.env.as_deref() {
        Some(env_id) => Some(environment_display_name(&job.org_id, env_id).await),
        None => None,
    };
    let written = crate::scheduler::post_json(
        &reqwest::Client::new(),
        &url,
        &token,
        &node_result_row(job, req, now_us, environment.as_deref()),
        &job.synthetics_id,
    )
    .await;
    if written {
        Ok(())
    } else {
        Err(AttemptError::Unavailable.into())
    }
}

/// Stores the node's result row before the ack completes the job, so a failed write leaves the
/// attempt claimed and the probe's repeated ack retries all of it.
async fn store_node_result(
    conn: &sea_orm::DatabaseConnection,
    job: &synthetics_jobs::LeasedRow,
    req: &AckRequest,
    now_us: i64,
    proof: CompletionProof<'_>,
) -> anyhow::Result<bool> {
    let held = move |row: &job_entity::Model| {
        held_by_this_ack(
            row,
            job.dispatch_attempts,
            now_us,
            req.claimed_by.as_deref(),
            proof,
        )
    };
    store_result_once(conn, &job.id, held, move || {
        write_node_result(job, req, now_us)
    })
    .await
}

/// Runs `write` only while `held` accepts the job row and this attempt stored no row yet;
/// `Ok(false)` means the ack does not hold the job.
async fn store_result_once<W, F>(
    conn: &sea_orm::DatabaseConnection,
    job_id: &str,
    held: impl FnOnce(&job_entity::Model) -> bool,
    write: W,
) -> anyhow::Result<bool>
where
    W: FnOnce() -> F,
    F: std::future::Future<Output = anyhow::Result<()>>,
{
    let Some(row) = job_entity::Entity::find_by_id(job_id).one(conn).await? else {
        return Ok(false);
    };
    if !held(&row) {
        return Ok(false);
    }
    if result_stored(&row) {
        return Ok(true);
    }
    write().await?;
    mark_result_stored(conn, &row).await;
    Ok(true)
}

/// A requeue keeps the metadata, so only a marker for this attempt counts.
fn result_stored(row: &job_entity::Model) -> bool {
    serde_json::from_str::<serde_json::Value>(&row.metadata)
        .ok()
        .and_then(|metadata| metadata.get(RESULT_STORED_KEY)?.as_i64())
        == Some(i64::from(row.dispatch_attempts))
}

/// Best effort: a missed marker only lets a repeated ack write the row again.
async fn mark_result_stored(conn: &sea_orm::DatabaseConnection, row: &job_entity::Model) {
    let mut metadata: serde_json::Value =
        serde_json::from_str(&row.metadata).unwrap_or(serde_json::json!({}));
    if !metadata.is_object() {
        metadata = serde_json::json!({});
    }
    metadata[RESULT_STORED_KEY] = serde_json::Value::from(row.dispatch_attempts);
    // Matching the metadata read keeps a concurrent metadata write from being overwritten.
    let marked = job_entity::Entity::update_many()
        .col_expr(
            job_entity::Column::Metadata,
            sea_orm::sea_query::Expr::value(metadata.to_string()),
        )
        .filter(job_entity::Column::Id.eq(&row.id))
        .filter(job_entity::Column::Status.eq(1))
        .filter(job_entity::Column::DispatchAttempts.eq(row.dispatch_attempts))
        .filter(job_entity::Column::Metadata.eq(&row.metadata))
        .exec(conn)
        .await;
    match marked {
        Ok(done) if done.rows_affected > 0 => {}
        Ok(_) => log::warn!(
            "[synthetics] result of job {} attempt {} stored, row changed before the marker",
            row.id,
            row.dispatch_attempts
        ),
        Err(e) => log::warn!(
            "[synthetics] result of job {} attempt {} stored, marker failed: {e}",
            row.id,
            row.dispatch_attempts
        ),
    }
}

/// The row as this ack's attempt holds it: claimed, same attempt, lease and owner, lease unexpired.
fn held_by_this_ack(
    row: &job_entity::Model,
    attempt: i32,
    now_us: i64,
    claimed_by: Option<&str>,
    proof: CompletionProof<'_>,
) -> bool {
    let same_lease = match proof {
        CompletionProof::Lease(hash) => {
            row.lease_expires_at.is_some_and(|end| end > now_us)
                && row.lease_token_sha256.as_deref().is_some_and(|s| {
                    config::utils::str::constant_time_eq(s.as_bytes(), hash.as_bytes())
                })
        }
        CompletionProof::Tokenless(_) => row.lease_token_sha256.is_none(),
    };
    row.status == 1
        && row.dispatch_attempts == attempt
        && same_lease
        && claimed_by.is_none_or(|owner| row.claimed_by.as_deref() == Some(owner))
}

/// An attempt that leased a ref, or whose check holds one now, uploads through the node.
async fn uploads_through_node(job: AttemptRow<'_>) -> anyhow::Result<bool> {
    let leased = leased_refs(&job).await?;
    Ok(leased.recorded.is_some() || leased.check.is_some())
}

/// What `job` leased against the check as it reads now.
async fn leased_refs(job: &AttemptRow<'_>) -> anyhow::Result<LeasedRefs> {
    let recorded = recorded_lease(job.metadata, LEASE_REFS_KEY, job.attempt);
    let (check, current) = match stored_refs(job.org_id, job.synthetics_id).await? {
        Some((check, digest)) => (Some(check), Some(digest)),
        None => (None, None),
    };
    if recorded.is_none() && check.is_none() {
        return Ok(LeasedRefs {
            recorded,
            current,
            check,
            leased_at: 0,
            values: None,
        });
    }
    let claimed_at = match job.claimed_at {
        Some(claimed_at) => claimed_at,
        None => job_entity::Entity::find_by_id(job.id)
            .one(get_orm_client_rw().await)
            .await?
            .and_then(|row| row.claimed_at),
    };
    Ok(LeasedRefs {
        recorded,
        current,
        check,
        leased_at: claimed_at.unwrap_or_default(),
        values: recorded_lease(job.metadata, LEASE_VALUES_KEY, job.attempt),
    })
}

/// The stored check decrypted, with the digest of its ref slots; `None` when it holds no ref.
async fn stored_refs(
    org_id: &str,
    synthetics_id: &str,
) -> anyhow::Result<Option<(Synthetic, String)>> {
    let conn = get_orm_client_rw().await;
    let Some(mut check) = synthetics_checks::get_cached(conn, org_id, synthetics_id)
        .await
        .map_err(|e| anyhow::anyhow!(e.to_string()))?
    else {
        return Ok(None);
    };
    if !may_hold_refs(&check) {
        return Ok(None);
    }
    crate::service::decrypt_synthetic_secrets(org_id, &mut check).await?;
    Ok(lease_refs_digest(&check).map(|digest| (check, digest)))
}

/// Whether a check may hold a ref: one in plain text, or a sealed value, which may hide one until
/// it is decrypted.
fn may_hold_refs(check: &Synthetic) -> bool {
    let seen = |text: &str| {
        text.starts_with("AESenc:") || config::meta::secret_refs::mentions_secrets(text)
    };
    let in_auth = match &check.auth {
        Some(SyntheticAuth::Basic { username, password }) => seen(username) || seen(password),
        Some(SyntheticAuth::Bearer { token }) => seen(token),
        _ => false,
    };
    in_auth
        || !check.config_secrets.is_empty()
        || seen(&check.target)
        || check.variables.iter().any(|var| seen(&var.value))
        || check.cookies.iter().any(|cookie| seen(&cookie.value))
        || any_string(&check.config, &seen)
}

fn any_string(value: &serde_json::Value, found: &impl Fn(&str) -> bool) -> bool {
    match value {
        serde_json::Value::String(text) => found(text),
        serde_json::Value::Array(items) => items.iter().any(|item| any_string(item, found)),
        serde_json::Value::Object(map) => map.values().any(|item| any_string(item, found)),
        _ => false,
    }
}

/// A digest of the ref slots of a decrypted check; `None` when it holds no ref.
fn lease_refs_digest(check: &Synthetic) -> Option<String> {
    let slots = secret_ref_slots(check);
    if slots.is_empty() {
        return None;
    }
    let text: Vec<String> = slots
        .iter()
        .map(|slot| format!("{}\u{0}{}", slot.slot, slot.text))
        .collect();
    Some(token_sha256(&text.join("\u{1}")))
}

#[cfg(feature = "enterprise")]
fn leased_values_digest(values: &[(String, String)]) -> Option<String> {
    o2_enterprise::enterprise::synthetics::secret_refs::leased_values_digest(values)
}

#[cfg(not(feature = "enterprise"))]
fn leased_values_digest(_: &[(String, String)]) -> Option<String> {
    None
}

/// What `attempt` recorded under `key`; a requeue keeps the metadata, so an earlier attempt's
/// lease reads as none. A record without an attempt predates the key and counts as this one.
fn recorded_lease(metadata: &str, key: &str, attempt: i32) -> Option<String> {
    let metadata: serde_json::Value = serde_json::from_str(metadata).ok()?;
    if metadata
        .get(LEASE_ATTEMPT_KEY)
        .is_some_and(|v| v.as_i64() != Some(i64::from(attempt)))
    {
        return None;
    }
    metadata
        .get(key)
        .and_then(|v| v.as_str())
        .map(str::to_owned)
}

/// Records the refs this attempt leased, so its results are redacted against them, not against a
/// later edit of the check.
async fn record_lease_refs(
    conn: &sea_orm::DatabaseConnection,
    bound: &BoundAttempt,
    digest: &str,
    values: Option<&str>,
) -> anyhow::Result<()> {
    let mut metadata: serde_json::Value =
        serde_json::from_str(&bound.row.metadata).unwrap_or(serde_json::json!({}));
    metadata[LEASE_REFS_KEY] = serde_json::Value::String(digest.to_owned());
    metadata[LEASE_ATTEMPT_KEY] = serde_json::Value::from(bound.attempt);
    match values {
        Some(values) => metadata[LEASE_VALUES_KEY] = serde_json::Value::String(values.to_owned()),
        None => {
            if let Some(fields) = metadata.as_object_mut() {
                fields.remove(LEASE_VALUES_KEY);
            }
        }
    }
    let update = job_entity::Entity::update_many()
        .col_expr(
            job_entity::Column::Metadata,
            sea_orm::sea_query::Expr::value(metadata.to_string()),
        )
        .filter(job_entity::Column::Id.eq(&bound.row.id))
        .filter(job_entity::Column::Status.eq(1))
        .filter(job_entity::Column::DispatchAttempts.eq(bound.attempt));
    let update = match &bound.lease_sha256 {
        Some(hash) => update.filter(job_entity::Column::LeaseTokenSha256.eq(hash.as_str())),
        None => update.filter(job_entity::Column::LeaseTokenSha256.is_null()),
    };
    if update.exec(conn).await?.rows_affected == 0 {
        return Err(AttemptError::Superseded.into());
    }
    Ok(())
}

/// A leased resolve answers only while its attempt is still live under the presented lease.
async fn require_live_lease(
    conn: &sea_orm::DatabaseConnection,
    bound: &BoundAttempt,
    now_us: i64,
) -> anyhow::Result<()> {
    if bound.lease_sha256.is_none() {
        return Ok(());
    }
    let row = job_entity::Entity::find_by_id(&bound.row.id)
        .filter(job_entity::Column::OrgId.eq(&bound.row.org_id))
        .one(conn)
        .await?
        .ok_or(AttemptError::Superseded)?;
    if !attempt_still_live(&row, bound, now_us) {
        return Err(AttemptError::Superseded.into());
    }
    Ok(())
}

/// A dispatched runner got the ingest token in its payload unless the dispatcher stamped this
/// attempt; such a runner writes its own rows, so it must never get a ref's value.
fn runner_holds_ingest_token(row: &job_entity::Model) -> bool {
    let withheld = serde_json::from_str::<serde_json::Value>(&row.metadata)
        .ok()
        .and_then(|metadata| metadata.get(INGEST_WITHHELD_KEY)?.as_i64());
    row.lease_issuer.as_deref() == Some(synthetics_jobs::LeaseIssuer::Dispatcher.as_str())
        && withheld != Some(i64::from(row.dispatch_attempts))
}

fn attempt_still_live(row: &job_entity::Model, bound: &BoundAttempt, now_us: i64) -> bool {
    if row.dispatch_attempts != bound.attempt {
        return false;
    }
    let Some(hash) = &bound.lease_sha256 else {
        return true;
    };
    row.status == 1
        && row.lease_expires_at.is_some_and(|expiry| expiry > now_us)
        && row
            .lease_token_sha256
            .as_deref()
            .is_some_and(|s| config::utils::str::constant_time_eq(s.as_bytes(), hash.as_bytes()))
}

// ── Artifact download: presigned URLs for the UI ─────────────────────────────

/// How long presigned download URLs stay valid (seconds).
const PRESIGN_DOWNLOAD_EXPIRES_SECS: u64 = 180;

#[derive(Debug, Deserialize)]
pub struct PresignArtifactsRequest {
    /// Full object-store keys as stored in the stream records
    /// (`screenshot_key`, `trace_key`).
    pub keys: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct PresignedArtifact {
    pub key: String,
    pub url: String,
}

#[derive(Debug, Serialize)]
pub struct PresignArtifactsResponse {
    /// "presigned" — urls point directly at object storage (S3/MinIO/Azure).
    /// "proxy" — local disk mode; urls are relative API paths that stream bytes.
    pub mode: String,
    pub expires_in: u64,
    pub urls: Vec<PresignedArtifact>,
}

/// Batch-signs artifact URLs; every key must sit under `synthetics/{org_id}/{synthetics_id}/`
/// from the authenticated route, so a caller never signs another org's keys.
pub async fn presign_artifacts(
    org_id: &str,
    synthetics_id: &str,
    req: PresignArtifactsRequest,
) -> anyhow::Result<PresignArtifactsResponse> {
    let prefix = format!("synthetics/{org_id}/{synthetics_id}/");
    for key in &req.keys {
        if !key.starts_with(&prefix) || key.contains("..") {
            anyhow::bail!("invalid artifact key: {key}");
        }
    }

    if config::is_local_disk_storage() {
        let urls = req
            .keys
            .into_iter()
            .map(|key| PresignedArtifact {
                url: format!(
                    "/api/{org_id}/synthetics/{synthetics_id}/artifact?key={}",
                    urlencoding::encode(&key)
                ),
                key,
            })
            .collect();
        return Ok(PresignArtifactsResponse {
            mode: "proxy".to_string(),
            expires_in: PRESIGN_DOWNLOAD_EXPIRES_SECS,
            urls,
        });
    }

    let expires = std::time::Duration::from_secs(PRESIGN_DOWNLOAD_EXPIRES_SECS);
    let mut urls = Vec::with_capacity(req.keys.len());
    for key in req.keys {
        let url = infra::storage::presign_url(&key, reqwest::Method::GET, expires)
            .await
            .map_err(|e| anyhow::anyhow!("presign {key}: {e}"))?;
        urls.push(PresignedArtifact {
            key,
            url: url.to_string(),
        });
    }
    Ok(PresignArtifactsResponse {
        mode: "presigned".to_string(),
        expires_in: PRESIGN_DOWNLOAD_EXPIRES_SECS,
        urls,
    })
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
#[schema(as = SyntheticsJobAckResponse)]
pub struct AckResponse {
    pub run_complete: bool,
    /// Aggregate run status string when run_complete = true: "passed"|"warning"|"failed"|"error".
    /// None while the run still has pending jobs.
    pub run_status: Option<String>,
    /// Total number of jobs (locations) in this run — for notification context.
    pub job_count: i32,
    pub org_id: String,
    pub job_id: String,
    pub run_id: String,
    pub synthetics_id: String,
    pub synthetics_name: String,
    pub synthetic_type: String,
    pub target: String,
    pub destinations: Vec<String>,
    pub location: String,
    pub pool: String,
    pub trigger_type: String,
    /// Whether this run should notify, decided here because it needs the persisted
    /// failure streak (`alert_if_fails`, `cooldown_mins`) that only the ack path holds.
    pub alert: AlertDecision,
    /// Runs that had failed back to back when `alert` was resolved. 0 unless
    /// firing — a notification that says "failing" is more useful when it also
    /// says for how long.
    /// Why the run was a warning, echoed from the ack so the notification can say
    /// "the certificate is expiring" rather than a generic "degrading".
    pub status_reason: Option<String>,
    pub consecutive_failures: i32,
    /// Locations of this run's jobs that did not pass, worst first.
    ///
    /// Empty unless the run completed and something failed. Without it a
    /// notification for a six-location check could only say "the check is
    /// failing" — the reader had to open the UI to find out where.
    pub failing_locations: Vec<String>,
    /// Locations of this run's jobs that passed, alphabetical.
    ///
    /// Carried alongside the failing set because a recovery notification has no
    /// failing locations to name — that is what "recovered" means — so without
    /// this the message degraded to a bare count. Both sides also make a
    /// partial recovery expressible.
    pub passing_locations: Vec<String>,
    /// The usage rows this ack should meter. Returned as DATA rather than
    /// emitted here — see the `billing` module doc. EMPTY on every path that
    /// must not bill: a duplicate or late ack, a private venue, an
    /// `error_source = "queue"` ack, and any build without `cloud`.
    ///
    /// `#[serde(skip)]`, and it MUST stay that way: this struct is the HTTP body
    /// of a single ack, so serializing it would ship an org's billing rows to a
    /// probe agent. Pinned by a test.
    #[serde(skip)]
    pub usage_events: Vec<UsageData>,
    /// Environments of this run that did not pass, worst first, by name.
    pub failing_environments: Vec<String>,
    /// The downtime that muted this run; server-side only, since the ack body goes to a probe.
    #[serde(skip)]
    pub suppressed_by: Option<String>,
    /// "Failing in 1 of 2 locations (aws-us-east-1)" on a firing partial or down run.
    #[serde(skip)]
    pub coverage: Option<String>,
    /// The "Monitoring gap" or "Monitoring resumed" notice this run owes, sent apart from
    /// `alert`. `None` when muted.
    #[serde(skip)]
    pub gap_notice: Option<crate::alerting::GapNotice>,
    /// The check's template override; server-side only.
    #[serde(skip)]
    pub template: Option<String>,
}

/// An ack's answer; `applied` is false when the completion matched no row (stale or duplicate).
#[derive(Debug)]
pub struct AckOutcome {
    pub response: AckResponse,
    pub applied: bool,
    /// The ack's error text as the node may store and send it.
    pub error: Option<String>,
}

/// The notification a completed run should send, resolved against the check's
/// `alert_if_fails` / `cooldown_mins` settings and its persisted alert state.
#[derive(Debug, Clone, Copy, Default, Serialize, PartialEq, Eq, utoipa::ToSchema)]
#[schema(as = SyntheticsAlertDecision)]
pub enum AlertDecision {
    /// Say nothing: the run is still below the failure threshold, inside the
    /// cooldown window, or healthy and was never alerting.
    #[default]
    Silent,
    /// The check is failing and should be reported.
    Firing,
    /// The check passed after having alerted. Mandatory once a cooldown exists:
    /// with one, silence stops meaning "recovered".
    Recovered,
    /// The run recovered by retrying. Informational, not an incident.
    Flaky,
    /// The target is reachable but degrading — a certificate inside its warning
    /// window, or a failing SFTP probe on a host that authenticated.
    Degraded,
}

pub const REASON_CONFIG_STEPS_EXCEEDED: &str = "config_steps_exceeded";
pub const REASON_CONFIG_REFERENCE_MISSING: &str = "config_reference_missing";
/// A super-cluster parent references a child that has not replicated to this region yet.
pub const REASON_CONFIG_REFERENCE_PENDING: &str = "config_reference_pending";
pub const REASON_CONFIG_REFERENCE_INVALID: &str = "config_reference_invalid";
pub const REASON_CONFIG_VARIABLE_UNDEFINED: &str = "config_variable_undefined";
/// A shared secret row the check references exists but holds no value; retrying cannot fix it.
pub const REASON_CONFIG_SECRET_UNSET: &str = "config_secret_unset";
pub const REASON_CONFIG_VARIABLE_LIMIT: &str = "config_variable_limit";
/// The store refused a ref of the check for this run; the code says why, never the value.
pub const REASON_CONFIG_SECRET_REFUSED: &str = "config_secret_refused";

/// Expansion could not produce a runnable journey; `guard_failure` means a guard of ours failed.
#[derive(Debug, Clone)]
pub struct ConfigError {
    pub status_reason: &'static str,
    pub message: String,
    pub guard_failure: bool,
}

impl std::fmt::Display for ConfigError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.status_reason, self.message)
    }
}

impl std::error::Error for ConfigError {}

/// What the deferred child-placeholder guard needs after `env_inject` is complete.
#[derive(Debug)]
struct ComposedJourney {
    parent_steps: Vec<serde_json::Value>,
    children: HashMap<String, config::meta::synthetics_composition::ChildJourney>,
}

// ── Service functions (called by OSS handlers) ────────────────────────────────

pub(crate) async fn bind_attempt<C: ConnectionTrait>(
    conn: &C,
    caller: &JobCaller,
    presented: Option<&PresentedLease>,
    job_id: &str,
    now_us: i64,
    tokenless: Tokenless,
) -> Result<BoundAttempt, AttemptError> {
    caller.check_job_id(job_id)?;
    // Another org's job reads as absent, so a probe cannot tell it from a missing one.
    let row = job_entity::Entity::find_by_id(job_id)
        .filter(job_entity::Column::OrgId.eq(caller.org()))
        .one(conn)
        .await
        .map_err(|e| {
            log::error!("[synthetics] lease lookup job_id={job_id}: {e}");
            AttemptError::Unavailable
        })?
        .ok_or(AttemptError::NotFound)?;
    if row.org_id != caller.org() {
        return Err(AttemptError::WrongOrg);
    }
    // A token bound to a location sees another location's job as absent.
    if let JobCaller::Probe {
        location: Some(location),
        ..
    } = caller
        && *location != row.location
    {
        return Err(AttemptError::NotFound);
    }

    let lease_sha256 = match caller {
        JobCaller::Lease(principal) => Some(principal.lease_sha256.clone()),
        JobCaller::Probe { .. } => presented.map(PresentedLease::sha256),
    };
    let bound = BoundAttempt {
        attempt: row.dispatch_attempts,
        row,
        lease_sha256,
    };
    if let JobCaller::Lease(principal) = caller
        && principal.attempt != bound.attempt
    {
        return Err(AttemptError::Superseded);
    }
    let stored = bound.row.lease_token_sha256.as_deref();
    if let Some(hash) = &bound.lease_sha256 {
        if bound.row.status != 1
            || bound
                .row
                .lease_expires_at
                .is_none_or(|expiry| expiry <= now_us)
            || !stored.is_some_and(|s| {
                config::utils::str::constant_time_eq(s.as_bytes(), hash.as_bytes())
            })
        {
            return Err(AttemptError::Superseded);
        }
    } else if stored.is_some() && tokenless == Tokenless::RefuseLeased {
        return Err(AttemptError::LeaseRequired);
    }
    Ok(bound)
}

/// Authorization must precede decryption because the probe receives plaintext credentials in
/// `env_inject` over TLS.
pub async fn resolve(req: ResolveRequest, caller: &JobCaller) -> anyhow::Result<ResolveResponse> {
    resolve_at(req, caller, config::utils::time::now_micros()).await
}

pub(crate) async fn resolve_at(
    req: ResolveRequest,
    caller: &JobCaller,
    now: i64,
) -> anyhow::Result<ResolveResponse> {
    let conn = get_orm_client_rw().await;
    let started = std::time::Instant::now();

    let bound = bind_attempt(
        conn,
        caller,
        req.lease_token.as_ref(),
        &req.job_id,
        now,
        Tokenless::Allow,
    )
    .await
    .map_err(anyhow::Error::new)?;
    let check = synthetics_jobs::get_by_id(conn, &bound.row.id)
        .await
        .map_err(|e| anyhow::anyhow!(e.to_string()))?
        .ok_or(AttemptError::NotFound)?;

    // Definition only (config/secrets/type) — served from the definition cache.
    let mut synthetic = synthetics_checks::get_cached(conn, &check.org_id, &check.synthetics_id)
        .await
        .map_err(|e| anyhow::anyhow!(e.to_string()))?
        .ok_or_else(|| anyhow::anyhow!("check not found: {}", check.synthetics_id))?;

    // Decrypt credentials and variables; build env_inject for the probe.
    let has_encrypted_config = crate::service::has_encrypted_config(&mut synthetic);
    let env_id = check.env.clone();
    let has_shared_variables = crate::service::org_has_shared_variables(&check.org_id).await;
    let mut env_inject = HashMap::new();
    let dek = if needs_dek(&synthetic, has_encrypted_config, has_shared_variables) {
        Some(crate::service::synthetics_dek(&check.org_id).await?)
    } else {
        None
    };

    // Before the shared tier: a `{{NAME}}` in a header only exists once its slot is restored.
    if has_encrypted_config && let Some(dek) = dek.as_deref() {
        crate::service::rehydrate_config_secrets(&mut synthetic, dek)?;
    }
    // Before the shared tier too: a child's `{{NAME}}` is invisible until its steps are spliced in.
    let composed = expand_for_resolve(conn, &mut synthetic).await?;
    let location_lookup = synthetics_locations::get(&check.location).await;
    let location_record = location_lookup.as_ref().ok().cloned().flatten();
    let mut other_locations = Vec::new();
    if may_hold_refs(&synthetic) {
        for location in synthetic.locations.iter().filter(|l| **l != check.location) {
            other_locations.push(synthetics_locations::get(location).await);
        }
    }
    let private_location = lease_location(location_lookup, other_locations);
    // Each ref becomes its value for this lease only, re-sealed so the decrypting code below is
    // unchanged.
    let ids = (check.org_id.as_str(), check.synthetics_id.as_str());
    let has_lease = bound.lease_sha256.is_some();
    let leased = lease_refs(ids, caller, has_lease, &synthetic, private_location).await?;
    // A ref added after dispatch: the runner already holds the ingest token, so it gets no value.
    if leased.is_some() && runner_holds_ingest_token(&bound.row) {
        return Err(AttemptError::Superseded.into());
    }
    let holds_refs = leased.is_some();
    if let Some(leased) = leased {
        let values = record_leased(conn, &bound, leased).await?;
        put_leased_values(&mut synthetic, values, dek.as_deref())?;
    }

    if let Some(dek) = dek.as_deref() {
        if let Some(ref auth) = synthetic.auth {
            env_inject.extend(build_env_map(auth, dek)?);
        }

        let shared = if has_shared_variables {
            crate::service::resolve_shared_variables(
                &check.org_id,
                env_id.as_deref(),
                &synthetic,
                dek,
            )
            .await?
        } else {
            Vec::new()
        };
        env_inject.extend(merge_variable_tiers(
            shared,
            &synthetic.variables,
            dek,
            &check.synthetics_id,
        )?);

        // Decrypt top-level cookies and serialize as _AUTH_COOKIES JSON for the probe.
        // Probe calls context.addCookies(JSON.parse(envVars._AUTH_COOKIES)) regardless of auth
        // type.
        if !synthetic.cookies.is_empty() {
            let decrypted: Vec<serde_json::Value> = synthetic
                .cookies
                .iter()
                .map(|c| {
                    let value = if c.value.is_empty() {
                        Ok(String::new())
                    } else {
                        crate::service::decrypt_secret(dek, &c.value)
                    }?;
                    Ok(serde_json::json!({
                        "name":     c.name,
                        "value":    value,
                        "domain":   c.domain,
                        "path":     c.path,
                        "httpOnly": c.http_only,
                        "secure":   c.secure,
                    }))
                })
                .collect::<anyhow::Result<_>>()?;
            env_inject.insert(
                "_AUTH_COOKIES".into(),
                serde_json::to_string(&decrypted)
                    .map_err(|e| anyhow::anyhow!("cookies serialize failed: {e}"))?,
            );
        }
    }

    inject_journey_secrets(&synthetic, &mut env_inject);
    synthetic.target = resolved_target(
        &synthetic.check_type,
        &substitute_placeholders(&synthetic.target, &env_inject),
    )?;
    // Deferred to here: env_inject is the whole set of names the probe can substitute.
    if let Some(composed) = composed {
        let defined: HashSet<String> = env_inject.keys().cloned().collect();
        validate_child_placeholders(&composed.parent_steps, &composed.children, &defined)
            .map_err(anyhow::Error::new)?;
    }

    // Redact password/token from auth before sending — probe uses env_inject instead.
    synthetic.auth = synthetic.auth.map(redact_auth);
    // Redact cookie values — probe reads from env_inject._AUTH_COOKIES instead.
    for c in &mut synthetic.cookies {
        c.value = String::new();
    }
    // A shared variable or an unleased slot may still hold ref text; the probe never gets it.
    if !secret_ref_slots(&synthetic).is_empty()
        || env_inject
            .values()
            .any(|v| config::meta::secret_refs::mentions_secrets(v))
    {
        return Err(secret_refused(&check.synthetics_id, "ref_not_allowed"));
    }

    // Viewports come from env config so the probe needs no local device table.
    let raw_devices: Vec<StoredBrowserDevice> = check
        .browser_devices
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or_default();

    let browser_devices: Vec<BrowserDeviceEntry> = raw_devices
        .into_iter()
        .map(|bd| {
            let (width, height) =
                config::meta::synthetics::device_viewport(&bd.device).unwrap_or((1440, 900));
            BrowserDeviceEntry {
                execution_id: bd.execution_id,
                engine: bd.engine,
                device: bd.device,
                viewport: Viewport { width, height },
            }
        })
        .collect();

    // The probe writes this to the result row, the only marker a confirm job has there.
    let trigger_type = if is_confirm_job(&check) {
        synthetics_runs::TRIGGER_CONFIRM.to_string()
    } else {
        run_trigger_type(conn, &check.run_id).await
    };

    let mut metadata: serde_json::Value =
        serde_json::from_str(&check.metadata).unwrap_or(serde_json::json!({}));
    if let Some(env_id) = check.env.as_deref() {
        metadata["environment"] =
            serde_json::json!(environment_display_name(&check.org_id, env_id).await);
    }

    // Private locations run relaxed SSRF: probing the customer's own network is the point.
    let ssrf_policy = match &location_record {
        Some(l) if l.kind == synthetics_locations::KIND_PRIVATE => "relaxed".to_string(),
        _ => "strict".to_string(),
    };
    // Human label for the result record (id fallback keeps it non-empty).
    let location_label = location_record
        .map(|l| l.label)
        .unwrap_or_else(|| check.location.clone());

    // Ingest destination for agent-mode probes — looked up at resolve time so
    // the token is never at rest in the queue (01 §7.1).
    let ingest_token = if holds_refs {
        None
    } else {
        org_ingestion_tokens::find_default_enabled(&check.org_id)
            .await
            .ok()
            .flatten()
            .map(|t| t.token)
    };
    let ingest = ingest_info(&check.org_id, ingest_token, holds_refs);

    let elapsed = i64::try_from(started.elapsed().as_micros()).unwrap_or(i64::MAX);
    require_live_lease(conn, &bound, now.saturating_add(elapsed)).await?;
    Ok(ResolveResponse {
        job_id: req.job_id,
        run_id: check.run_id,
        synthetic,
        location: check.location,
        location_label,
        scheduled_ts: check.scheduled_ts,
        trigger_type,
        browser_devices,
        env_inject,
        metadata,
        valid_until: check.valid_until,
        ssrf_policy,
        ingest,
    })
}

fn needs_dek(
    synthetic: &Synthetic,
    has_encrypted_config: bool,
    has_shared_variables: bool,
) -> bool {
    synthetic.auth.is_some()
        || !synthetic.variables.is_empty()
        || !synthetic.cookies.is_empty()
        || has_encrypted_config
        || has_shared_variables
}

/// Where the probe writes its result rows. A lease that carries a ref value gets none: the node
/// writes that run's row from the redacted ack instead.
fn ingest_info(org: &str, token: Option<String>, holds_refs: bool) -> Option<IngestInfo> {
    token.filter(|_| !holds_refs).map(|token| IngestInfo {
        base_url: config::meta::synthetics::api_endpoint(),
        org: org.to_owned(),
        stream: RESULTS_STREAM.to_string(),
        step_stream: STEP_RESULTS_STREAM.to_string(),
        token,
    })
}

/// Records what `job` leased and hands back the values to put in the check.
async fn record_leased(
    conn: &sea_orm::DatabaseConnection,
    bound: &BoundAttempt,
    leased: RefLease,
) -> anyhow::Result<Vec<(String, String)>> {
    // The digest of the snapshot leased, not a re-read: one that lost a ref would skip redaction.
    let values = leased_values_digest(&leased.values);
    record_lease_refs(conn, bound, &leased.digest, values.as_deref()).await?;
    Ok(leased.values)
}

/// The check's refs for this lease, or `None` when it holds none. A probe whose token is bound to
/// no location never leases one.
async fn lease_refs(
    (org_id, synthetics_id): (&str, &str),
    caller: &JobCaller,
    has_lease: bool,
    synthetic: &Synthetic,
    private_location: Result<Option<String>, AttemptError>,
) -> anyhow::Result<Option<RefLease>> {
    if !may_hold_refs(synthetic) {
        return Ok(None);
    }
    let mut plain = synthetic.clone();
    crate::service::decrypt_synthetic_secrets(org_id, &mut plain).await?;
    let Some(digest) = lease_refs_digest(&plain) else {
        return Ok(None);
    };
    if let JobCaller::Probe { location: None, .. } = caller {
        return Err(AttemptError::LocationRequired.into());
    }
    if !has_lease {
        return Err(AttemptError::LeaseRequired.into());
    }
    // A private agent runs outside this cluster, so no secret value ever leaves for one.
    if private_location?.is_some() {
        return Err(secret_refused(synthetics_id, SECRET_PRIVATE_LOCATION));
    }
    #[cfg(feature = "enterprise")]
    {
        use o2_enterprise::enterprise::synthetics::secret_refs;
        let target = reqwest::Url::parse(&with_default_scheme(plain.target.trim()))
            .map_err(|_| secret_refused(synthetics_id, "ref_not_allowed"))?;
        let leased = secret_refs::lease(org_id, synthetics_id, &plain, &target)
            .await
            .map_err(|e| secret_refused(synthetics_id, e.as_str()))?;
        // The probe receives plaintext over TLS anyway; env_inject holds it the same way.
        Ok(Some(RefLease {
            digest,
            values: leased
                .values
                .into_iter()
                .map(|(slot, value)| (slot, value.to_string()))
                .collect(),
        }))
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = digest;
        Err(secret_refused(synthetics_id, "store_disabled"))
    }
}

/// The private location, of the job or any other of the check, a ref lease is refused for; a failed
/// lookup or a missing job location cannot prove the run is hosted, so it refuses.
fn lease_location(
    found: Result<Option<synthetics_locations::SyntheticsLocationRecord>, infra::errors::Error>,
    others: Vec<
        Result<Option<synthetics_locations::SyntheticsLocationRecord>, infra::errors::Error>,
    >,
) -> Result<Option<String>, AttemptError> {
    let failed = |e: infra::errors::Error| {
        log::error!("[synthetics] location lookup for a ref lease: {e}");
        AttemptError::Unavailable
    };
    let mut locations = vec![found.map_err(failed)?.ok_or(AttemptError::NotFound)?];
    for other in others {
        locations.extend(other.map_err(failed)?);
    }
    Ok(locations
        .into_iter()
        .find(|location| location.kind == synthetics_locations::KIND_PRIVATE)
        .map(|location| location.id))
}

/// Puts each leased value in its slot: sealed where the probe path decrypts, plain in `config`.
fn put_leased_values(
    synthetic: &mut Synthetic,
    values: Vec<(String, String)>,
    dek: Option<&[u8]>,
) -> anyhow::Result<()> {
    let seal = |value: &str| match dek {
        Some(dek) => crate::service::encrypt_secret(dek, value),
        None => Err(anyhow::anyhow!("a leased value needs the org key")),
    };
    for (slot, value) in values {
        if let Some(pointer) = slot.strip_prefix("config") {
            if let Some(place) = synthetic.config.pointer_mut(pointer) {
                *place = serde_json::Value::String(value);
            }
        } else if let Some(name) = slot.strip_prefix("variables.") {
            for var in synthetic.variables.iter_mut().filter(|v| v.name == name) {
                var.value = seal(&value)?;
            }
        } else if let Some(index) = slot.strip_prefix("cookies.") {
            let index = index.parse::<usize>().ok();
            if let Some(cookie) = index.and_then(|i| synthetic.cookies.get_mut(i)) {
                cookie.value = seal(&value)?;
            }
        } else {
            match (slot.as_str(), synthetic.auth.as_mut()) {
                ("auth.password", Some(SyntheticAuth::Basic { password, .. })) => {
                    *password = seal(&value)?;
                }
                ("auth.token", Some(SyntheticAuth::Bearer { token })) => *token = seal(&value)?,
                _ => {}
            }
        }
    }
    Ok(())
}

fn secret_refused(synthetics_id: &str, code: &str) -> anyhow::Error {
    anyhow::Error::new(ConfigError {
        status_reason: REASON_CONFIG_SECRET_REFUSED,
        message: format!("check {synthetics_id}: a secret ref was refused: {code}"),
        guard_failure: false,
    })
}

/// The two variable tiers merged into what the probe receives.
fn merge_variable_tiers(
    shared: Vec<(String, String)>,
    check_variables: &[SyntheticVariable],
    dek: &[u8],
    synthetics_id: &str,
) -> anyhow::Result<HashMap<String, String>> {
    let mut merged: HashMap<String, String> = shared.into_iter().collect();
    for var in check_variables {
        let value = if var.value.starts_with("AESenc:") {
            crate::service::decrypt_secret(dek, &var.value)?
        } else {
            var.value.clone()
        };
        merged.insert(var.name.clone(), value);
    }
    // A plain error here would 500, and a 500 makes the probe retry a job that can never resolve.
    if merged.len() > MAX_VARIABLES {
        return Err(anyhow::Error::new(ConfigError {
            status_reason: REASON_CONFIG_VARIABLE_LIMIT,
            message: format!(
                "check {synthetics_id} resolves {} variables, more than the {MAX_VARIABLES} allowed",
                merged.len()
            ),
            guard_failure: false,
        }));
    }
    Ok(merged)
}

/// The target the probe gets, normalised and re-checked: a variable can still supply `file://`.
fn resolved_target(check_type: &SyntheticType, substituted: &str) -> anyhow::Result<String> {
    match check_type {
        SyntheticType::Http | SyntheticType::Browser => {
            let target = with_default_scheme(substituted);
            validate_http_url_quietly("target", &target).map_err(|e| anyhow::anyhow!(e))?;
            Ok(target)
        }
        _ => Ok(substituted.to_string()),
    }
}

/// AES-decrypt credentials from `auth` and return as env var map.
fn build_env_map(auth: &SyntheticAuth, dek: &[u8]) -> anyhow::Result<HashMap<String, String>> {
    let mut map = HashMap::new();
    match auth {
        SyntheticAuth::Basic { username, password } => {
            map.insert("_AUTH_USERNAME".into(), username.clone());
            if !password.is_empty() {
                map.insert(
                    "_AUTH_PASSWORD".into(),
                    crate::service::decrypt_secret(dek, password)?,
                );
            }
        }
        SyntheticAuth::Bearer { token } => {
            if !token.is_empty() {
                map.insert(
                    "_AUTH_TOKEN".into(),
                    crate::service::decrypt_secret(dek, token)?,
                );
            }
        }
        SyntheticAuth::Secret { .. } => {}
    }
    Ok(map)
}

/// Keep auth type + non-secret fields (tells probe how to apply), clear secret values.
fn redact_auth(auth: SyntheticAuth) -> SyntheticAuth {
    match auth {
        SyntheticAuth::Basic { username, .. } => SyntheticAuth::Basic {
            username,
            password: String::new(),
        },
        SyntheticAuth::Bearer { .. } => SyntheticAuth::Bearer {
            token: String::new(),
        },
        other => other,
    }
}

// The probe fills {{NAME}} only from env_inject, so a journey with or without subtests needs its
// secrets there.
fn inject_journey_secrets(
    synthetic: &config::meta::synthetics::Synthetic,
    env_inject: &mut HashMap<String, String>,
) {
    if synthetic.check_type == SyntheticType::Browser {
        inject_browser_secrets(&synthetic.config, env_inject);
    }
}

// Browser secrets substitute {{NAME}} like variables, so their decrypted values join env_inject.
fn inject_browser_secrets(config: &serde_json::Value, env_inject: &mut HashMap<String, String>) {
    let Some(secrets) = config.get("secrets").and_then(|s| s.as_array()) else {
        return;
    };
    for secret in secrets {
        if let (Some(name), Some(value)) = (
            secret.get("name").and_then(|v| v.as_str()),
            secret.get("value").and_then(|v| v.as_str()),
        ) {
            env_inject.insert(name.to_string(), value.to_string());
        }
    }
}

fn expand_journey(
    parent_steps: &[serde_json::Value],
    children: &HashMap<String, config::meta::synthetics_composition::ChildJourney>,
    parent_updated_at: i64,
    super_cluster: bool,
) -> Result<Vec<serde_json::Value>, ConfigError> {
    use config::meta::{
        synthetics::is_composition_action,
        synthetics_composition::{ExpansionError, expand_steps},
    };
    // Keyed on the action: a `subtest` step with no id yields no ref and would reach the probe.
    let mut has_reference = false;
    for step in parent_steps {
        if !step
            .get("action")
            .and_then(|a| a.as_str())
            .is_some_and(is_composition_action)
        {
            continue;
        }
        has_reference = true;
        let names_a_child = step
            .pointer("/subtest/id")
            .and_then(serde_json::Value::as_str)
            .is_some_and(|id| !id.trim().is_empty());
        if !names_a_child {
            return Err(ConfigError {
                status_reason: REASON_CONFIG_REFERENCE_INVALID,
                message: format!(
                    "step '{}' is a subtest reference that names no check",
                    step.get("id")
                        .and_then(serde_json::Value::as_str)
                        .unwrap_or_default()
                ),
                guard_failure: true,
            });
        }
    }
    if !has_reference {
        return Ok(parent_steps.to_vec());
    }
    let expanded = expand_steps(parent_steps, children).map_err(|e| match e {
        ExpansionError::MissingChild(_)
            if super_cluster && within_replication_grace(parent_updated_at) =>
        {
            ConfigError {
                status_reason: REASON_CONFIG_REFERENCE_PENDING,
                message: e.to_string(),
                guard_failure: false,
            }
        }
        ExpansionError::MissingChild(_) => ConfigError {
            status_reason: REASON_CONFIG_REFERENCE_MISSING,
            message: e.to_string(),
            guard_failure: true,
        },
        _ => ConfigError {
            status_reason: REASON_CONFIG_REFERENCE_INVALID,
            message: e.to_string(),
            guard_failure: true,
        },
    })?;
    let max_steps = config::get_config().synthetics.browser_max_steps;
    if expanded.len() > max_steps {
        return Err(ConfigError {
            status_reason: REASON_CONFIG_STEPS_EXCEEDED,
            message: format!(
                "this test now needs {} steps after expanding its subtests; the limit is {max_steps}",
                expanded.len(),
            ),
            guard_failure: false,
        });
    }
    Ok(expanded)
}

/// Saving a child never re-validates its parents, so the parent-save guard is not enough.
fn validate_child_placeholders(
    parent_steps: &[serde_json::Value],
    children: &HashMap<String, config::meta::synthetics_composition::ChildJourney>,
    defined: &HashSet<String>,
) -> Result<(), ConfigError> {
    use config::meta::synthetics_composition::{placeholders_in, subtest_refs};
    // Keyed on the child map, not the expanded array: the message needs the child's identity, and
    // the parent's own steps are never validated here.
    for child_id in subtest_refs(parent_steps) {
        let Some(child) = children.get(&child_id) else {
            continue;
        };
        if let Some(var) =
            crate::service::composition::undefined_among(&placeholders_in(&child.steps), defined)
                .first()
        {
            return Err(ConfigError {
                status_reason: REASON_CONFIG_VARIABLE_UNDEFINED,
                message: format!(
                    "'{}' uses {{{{{var}}}}}, which this test does not define",
                    child.name
                ),
                guard_failure: false,
            });
        }
    }
    Ok(())
}

fn within_replication_grace(parent_updated_at: i64) -> bool {
    let grace_secs = config::get_config()
        .synthetics
        .subtests_replication_grace_secs;
    let grace_us = i64::try_from(grace_secs)
        .unwrap_or(i64::MAX)
        .saturating_mul(1_000_000);
    config::utils::time::now_micros().saturating_sub(parent_updated_at) < grace_us
}

/// Splices every referenced child's stored steps into the parent's config, or says why it cannot.
async fn expand_for_resolve<C: sea_orm::ConnectionTrait>(
    conn: &C,
    synthetic: &mut config::meta::synthetics::Synthetic,
) -> anyhow::Result<Option<ComposedJourney>> {
    use config::meta::{
        synthetics::{BrowserConfig, is_composition_action},
        synthetics_composition::{ChildJourney, subtest_refs},
    };
    if synthetic.check_type != SyntheticType::Browser {
        return Ok(None);
    }
    let steps = synthetic
        .config
        .get("steps")
        .and_then(|s| s.as_array())
        .cloned()
        .unwrap_or_default();
    // Keyed on the action so that a reference naming no child still reaches the boundary check.
    if !steps.iter().any(|s| {
        s.get("action")
            .and_then(|a| a.as_str())
            .is_some_and(is_composition_action)
    }) {
        return Ok(None);
    }
    let refs = subtest_refs(&steps);
    let mut children = HashMap::new();
    for child_id in refs.iter().collect::<std::collections::HashSet<_>>() {
        if let Some(child) = synthetics_checks::get_cached(conn, &synthetic.org_id, child_id)
            .await
            .map_err(|e| anyhow::anyhow!(e.to_string()))?
            && child.check_type == SyntheticType::Browser
        {
            // Not `unwrap_or_default`: a 0-step child would silently drop the reference.
            let cfg: BrowserConfig = serde_json::from_value(child.config).map_err(|e| {
                config::metrics::SYNTHETICS_COMPOSITION_GUARD_FAILURES_TOTAL.inc();
                anyhow::Error::new(ConfigError {
                    status_reason: REASON_CONFIG_REFERENCE_INVALID,
                    message: format!(
                        "referenced check '{}' has an unreadable journey: {e}",
                        child.id
                    ),
                    guard_failure: true,
                })
            })?;
            children.insert(
                child.id.clone(),
                ChildJourney {
                    id: child.id,
                    name: child.name,
                    steps: cfg.steps,
                },
            );
        }
    }
    #[cfg(feature = "enterprise")]
    let super_cluster = o2_enterprise::enterprise::common::config::get_config()
        .super_cluster
        .enabled;
    #[cfg(not(feature = "enterprise"))]
    let super_cluster = false;
    let expanded =
        expand_journey(&steps, &children, synthetic.updated_at, super_cluster).map_err(|e| {
            if e.guard_failure {
                config::metrics::SYNTHETICS_COMPOSITION_GUARD_FAILURES_TOTAL.inc();
            }
            anyhow::Error::new(e)
        })?;
    synthetic.config["steps"] = serde_json::Value::Array(expanded);
    Ok(Some(ComposedJourney {
        parent_steps: steps,
        children,
    }))
}

/// An ack whose attempt no longer holds the job: it stores nothing and completes nothing.
fn stale_ack(req: AckRequest, check: synthetics_jobs::LeasedRow) -> AckOutcome {
    tracing::warn!(
        job_id = %req.job_id,
        synthetics_id = %check.synthetics_id,
        claimed_by = req.claimed_by.as_deref().unwrap_or("<not sent>"),
        "[synthetics] stale_lease: ack dropped, job is no longer claimed by this agent"
    );
    AckOutcome {
        response: stale_lease_response(req.job_id, req.trigger_type, check),
        applied: false,
        error: req.error,
    }
}

/// The 200 an ack that did not apply gets: a duplicate, or a late one from a
/// holder the reaper already evicted. Nothing here may touch run accounting a
/// second time, and nothing here may bill. `usage_events` stays empty, and that
/// is the whole of exactly-once on the billing side: this is the only way out of
/// `ack` that skips the emit, and it cannot construct a response carrying one.
fn stale_lease_response(
    job_id: String,
    trigger_type: String,
    check: synthetics_jobs::LeasedRow,
) -> AckResponse {
    AckResponse {
        run_complete: false,
        run_status: None,
        job_count: 0,
        org_id: check.org_id,
        job_id,
        run_id: check.run_id,
        synthetics_id: check.synthetics_id,
        synthetics_name: check.synthetics_name,
        synthetic_type: String::new(),
        target: String::new(),
        destinations: Vec::new(),
        location: check.location,
        pool: check.pool,
        trigger_type,
        alert: AlertDecision::Silent,
        status_reason: None,
        consecutive_failures: 0,
        failing_locations: Vec::new(),
        passing_locations: Vec::new(),
        failing_environments: Vec::new(),
        usage_events: Vec::new(),
        suppressed_by: None,
        template: None,
        coverage: None,
        gap_notice: None,
    }
}

/// Whether a leased job is a confirm job, which re-tests another job's failure.
pub(crate) fn is_confirm_job(row: &synthetics_jobs::LeasedRow) -> bool {
    serde_json::from_str::<synthetics_jobs::JobMetadata>(&row.metadata)
        .is_ok_and(|m| m.confirm_of.is_some())
}

/// Whether a failed ack earns a confirm job: a target-side failure of a scheduled job that is not
/// itself a confirm job, on a check that confirms failures.
pub(crate) fn wants_confirm_job(
    status_db: i32,
    error_source: &str,
    status_reason: Option<&str>,
    probe_trigger_type: &str,
    run_trigger_type: &str,
    confirm_failures: bool,
    is_confirm: bool,
) -> bool {
    status_db == config::meta::synthetics::SyntheticStatus::Failed.to_db()
        && confirm_failures
        && !is_confirm
        && probe_trigger_type != "manual"
        && (run_trigger_type == synthetics_runs::TRIGGER_SCHEDULE
            || run_trigger_type == synthetics_runs::TRIGGER_GAP_RETRY)
        && error_source != crate::alerting::ERROR_SOURCE_CONFIG
        && !synthetics_runs::is_not_measured_source(error_source, status_reason)
}

/// Sends the notification for a run that finalized outside an ack; the server registers it, as
/// notification delivery lives above this crate.
pub type RunNotifier = fn(AckResponse) -> crate::alerting::BoxFuture<'static, ()>;

static RUN_NOTIFIER: std::sync::OnceLock<RunNotifier> = std::sync::OnceLock::new();

pub fn register_run_notifier(f: RunNotifier) {
    let _ = RUN_NOTIFIER.set(f);
}

/// The alert inputs of a run that held a confirm job: `(status, status_reason, error_source)`
/// from the merged vote, so neither the worst raw job nor the last ack decides the alert.
pub(crate) fn merged_alert_input(
    class: config::meta::synthetics::RunClass,
    confirmed_flaky: bool,
) -> (&'static str, Option<&'static str>, &'static str) {
    use config::meta::synthetics::RunClass as C;
    match class {
        C::Up if confirmed_flaky => ("warning", Some(crate::alerting::REASON_FLAKY), ""),
        C::Up => ("passed", None, ""),
        C::Partial | C::Down => ("failed", None, ""),
        C::NotMeasured => ("error", None, crate::alerting::ERROR_SOURCE_CONTROL_PLANE),
        C::Misconfigured => ("error", None, crate::alerting::ERROR_SOURCE_CONFIG),
        C::Unknown => ("error", None, ""),
    }
}

/// An up run with a warning and no confirm job keeps its flaky or degraded reason only on the ack,
/// so the merged vote would read it as passed and close an open incident. Any other up run, such
/// as one with a Not measured location, goes on: it can close a gap or an incident.
fn swept_run_keeps_its_warning(
    had_confirm: bool,
    run_class: config::meta::synthetics::RunClass,
    run_result: i32,
) -> bool {
    !had_confirm
        && run_class == config::meta::synthetics::RunClass::Up
        && run_result == config::meta::synthetics::SyntheticStatus::Warning.to_db()
}

/// Decides and sends the alert of a run that finalized outside an ack: a dead letter, a failed
/// dispatch or the stuck-run sweep. No ack runs the alert for it, and a Not measured run must
/// still count toward its gap notice.
pub(crate) async fn alert_for_swept_run(done: &synthetics_runs::RunFinalized) {
    if swept_run_keeps_its_warning(done.had_confirm, done.run_class, done.run_result) {
        return;
    }
    let conn = get_orm_client_rw().await;
    let Ok(Some(synthetic)) =
        synthetics_checks::get_cached(conn, &done.org_id, &done.synthetics_id).await
    else {
        return;
    };
    let (status, status_reason, error_source) =
        merged_alert_input(done.run_class, done.confirmed_flaky);
    let now_us = config::utils::time::now_micros();
    let resolved = resolve_alert(
        conn,
        RunOutcome {
            status: Some(status),
            attempts: 1,
            status_reason,
            error_source,
        },
        done,
        &synthetic,
        now_us,
    )
    .await;
    let alert = if resolved.suppressed_by.is_some() {
        AlertDecision::Silent
    } else {
        resolved.decision
    };
    if matches!(alert, AlertDecision::Silent) && resolved.gap_notice.is_none() {
        return;
    }
    let Some(notify) = RUN_NOTIFIER.get() else {
        return;
    };
    let outcomes = synthetics_jobs::run_location_outcomes(conn, &done.run_id)
        .await
        .unwrap_or_default();
    let failing_environments = environment_names(&done.org_id, &done.run_id).await;
    let synthetic_type = serde_json::to_value(&synthetic.check_type)
        .ok()
        .and_then(|v| v.as_str().map(str::to_owned))
        .unwrap_or_default();
    notify(AckResponse {
        run_complete: true,
        run_status: Some(status.to_string()),
        job_count: done.job_count,
        org_id: done.org_id.clone(),
        job_id: String::new(),
        run_id: done.run_id.clone(),
        synthetics_id: done.synthetics_id.clone(),
        synthetics_name: synthetic.name,
        synthetic_type,
        target: synthetic.target,
        destinations: synthetic.destinations,
        location: String::new(),
        pool: String::new(),
        trigger_type: "scheduled".to_string(),
        alert,
        status_reason: status_reason.map(str::to_owned),
        consecutive_failures: resolved.consecutive_failures,
        failing_locations: outcomes.failing,
        passing_locations: outcomes.passing,
        usage_events: Vec::new(),
        failing_environments,
        suppressed_by: None,
        coverage: resolved.coverage,
        gap_notice: resolved.gap_notice,
        template: synthetic.template,
    })
    .await;
}

/// Sends the "Monitoring gap" notice of every gap that passed the 15-minute rule without a run
/// to send it, for example on an hourly check, and retries a gap or resumed notice whose send
/// failed. The reaper calls it on each sweep. A notice is marked only after delivery
/// (`core::synthetics::notify_gap`).
pub(crate) async fn send_due_gap_notices(now_us: i64) {
    use crate::alerting::{
        GAP_NOTICE_AFTER_US, GAP_RESUMED_GIVE_UP_US, GAP_RESUMED_RETRY_AFTER_US, GapNotice,
    };

    if RUN_NOTIFIER.get().is_none() {
        return;
    }
    let conn = get_orm_client_rw().await;
    match synthetics_checks::list_due_gap_notices(conn, now_us - GAP_NOTICE_AFTER_US).await {
        Ok(due) => {
            for (org_id, synthetics_id, since) in due {
                send_gap_notice(&org_id, &synthetics_id, GapNotice::Opened { since }).await;
            }
        }
        Err(e) => tracing::error!("[synthetics reaper] list_due_gap_notices: {e}"),
    }
    match synthetics_checks::list_due_resumed_notices(conn, now_us - GAP_RESUMED_RETRY_AFTER_US)
        .await
    {
        Ok(due) => {
            for (org_id, synthetics_id, since, until) in due {
                if now_us - until >= GAP_RESUMED_GIVE_UP_US {
                    tracing::warn!(
                        %synthetics_id,
                        "[synthetics reaper] gave up on a resumed notice"
                    );
                    if let Err(e) =
                        synthetics_checks::clear_resumed_gap(conn, &synthetics_id, since).await
                    {
                        tracing::error!("[synthetics reaper] clear_resumed_gap: {e}");
                    }
                    continue;
                }
                send_gap_notice(&org_id, &synthetics_id, GapNotice::Resumed { since, until }).await;
            }
        }
        Err(e) => tracing::error!("[synthetics reaper] list_due_resumed_notices: {e}"),
    }
}

/// Sends one gap notice outside a run, unless the check has no destination or is muted.
async fn send_gap_notice(org_id: &str, synthetics_id: &str, notice: crate::alerting::GapNotice) {
    let Some(notify) = RUN_NOTIFIER.get() else {
        return;
    };
    let conn = get_orm_client_rw().await;
    let Ok(Some(synthetic)) = synthetics_checks::get_cached(conn, org_id, synthetics_id).await
    else {
        return;
    };
    if synthetic.destinations.is_empty()
        || crate::alerting::muted_by(org_id, &synthetic.id, &synthetic.folder_id, &synthetic.tags)
            .await
            .is_some()
    {
        return;
    }
    notify(AckResponse {
        run_complete: true,
        run_status: None,
        job_count: 0,
        org_id: org_id.to_string(),
        job_id: String::new(),
        run_id: String::new(),
        synthetics_id: synthetics_id.to_string(),
        synthetics_name: synthetic.name,
        synthetic_type: String::new(),
        target: synthetic.target,
        destinations: synthetic.destinations,
        location: String::new(),
        pool: String::new(),
        trigger_type: "scheduled".to_string(),
        alert: AlertDecision::Silent,
        status_reason: None,
        consecutive_failures: 0,
        failing_locations: Vec::new(),
        passing_locations: Vec::new(),
        usage_events: Vec::new(),
        failing_environments: Vec::new(),
        suppressed_by: None,
        coverage: None,
        gap_notice: Some(notice),
        template: None,
    })
    .await;
}

/// Delay before the one extra run that fills a Not measured gap.
const GAP_RETRY_DELAY_US: i64 = 60_000_000;

/// Everything a finalized run owes: the replicated check row, and the one extra run after a Not
/// measured gap.
pub(crate) async fn after_run_finalized(done: &synthetics_runs::RunFinalized) {
    let run_id = done.run_id.as_str();
    publish_check_status(done).await;
    if !done.gap_retry {
        return;
    }
    let conn = get_orm_client_rw().await;
    let now_us = config::utils::time::now_micros();
    match synthetics_runs::add_gap_retry_run(conn, run_id, now_us, GAP_RETRY_DELAY_US).await {
        Ok(Some(new_run)) => tracing::info!(
            synthetics_id = %done.synthetics_id,
            run_id = %run_id,
            new_run_id = %new_run,
            "[synthetics] Not measured run: one extra run scheduled"
        ),
        Ok(None) => {}
        Err(e) => tracing::warn!(
            synthetics_id = %done.synthetics_id,
            run_id = %run_id,
            "[synthetics] gap retry run: {e}"
        ),
    }
}

async fn run_trigger_type<C: sea_orm::ConnectionTrait>(conn: &C, run_id: &str) -> String {
    synthetics_runs::get_run(conn, run_id)
        .await
        .ok()
        .flatten()
        .map(|r| r.trigger_type)
        .unwrap_or_else(|| "schedule".to_string())
}

/// Replicates a changed check row to the other regions; a no-op unless the row changed.
///
/// Only the region that ran the check writes the row. Logged, never returned: the run is
/// already recorded, and a stale badge in another region is fixed by the next change.
pub(crate) async fn publish_check_status(done: &synthetics_runs::RunFinalized) {
    let Some(_streaks) = done.check_update else {
        return;
    };
    #[cfg(feature = "enterprise")]
    if o2_enterprise::enterprise::common::config::get_config()
        .super_cluster
        .enabled
        && let Err(e) =
            o2_enterprise::enterprise::super_cluster::queue::synthetics_check_last_status(
                &done.org_id,
                &done.synthetics_id,
                _streaks.last_check_status,
                _streaks.down_runs,
                _streaks.up_runs,
                _streaks.run_ts,
                _streaks.run_class,
                _streaks.run_class_at,
                _streaks.tested_at,
                _streaks.recovered_at,
                true,
            )
            .await
    {
        tracing::warn!(
            synthetics_id = %done.synthetics_id,
            "[synthetics] super-cluster last_check_status publish: {e}"
        );
    }
}

/// Acknowledges completion of a job.
///
/// Marks the job complete, increments the run counter, and returns context for
/// notifications. Returns `run_complete = true` when all jobs in the run have
/// acked.
pub async fn ack(req: AckRequest, caller: &JobCaller) -> anyhow::Result<AckResponse> {
    ack_attempt(req, caller)
        .await
        .map(|outcome| outcome.response)
}

/// Like [`ack`], and says whether the completion changed a row: settlement publishes only then.
pub async fn ack_attempt(mut req: AckRequest, caller: &JobCaller) -> anyhow::Result<AckOutcome> {
    caller.check_job_id(&req.job_id)?;
    let conn = get_orm_client_rw().await;

    // Fetch the leased row first for context (location, check_id, org_id).
    let check = synthetics_jobs::get_by_id(conn, &req.job_id)
        .await
        .map_err(|e| anyhow::anyhow!(e.to_string()))?
        .ok_or(AttemptError::NotFound)?;

    // Tenant boundary — same as resolve.
    if check.org_id != caller.org() {
        return Err(AttemptError::WrongOrg.into());
    }
    let redaction = result_redaction((&check).into()).await.unwrap_or_else(|e| {
        log::error!("[synthetics] ack redaction for job {}: {e}", check.id);
        ResultRedaction::Withhold
    });
    redact_ack_text(&mut req, &redaction);

    // Convert probe status string to SyntheticStatus DB integer.
    let synthetic_status = config::meta::synthetics::SyntheticStatus::from_probe_str(&req.status);
    let status_db = synthetic_status.to_db();

    // Map SyntheticStatus DB int → synthetics_jobs status int.
    // Jobs use: 3=Passed, 4=Failed, 5=Warning, 6=Error.
    let job_status = match status_db {
        1 => 3, // Passed
        2 => 5, // Warning
        3 => 4, // Failed
        4 => 6, // Error
        _ => 4,
    };

    let now_us = config::utils::time::now_micros();

    // An error records where it came from, so finalization can tell "not measured" from a
    // config error.
    let result_json = (job_status == 6).then(|| {
        serde_json::json!({
            "error_source": req.error_source,
            "status_reason": req.status_reason,
        })
        .to_string()
    });

    let node_writes = req.node_writes_result || !matches!(redaction, ResultRedaction::Clean);
    let presented_hash;
    let proof = match caller {
        JobCaller::Lease(principal) => CompletionProof::Lease(&principal.lease_sha256),
        JobCaller::Probe { .. } => {
            presented_hash = req.lease_token.as_ref().map(PresentedLease::sha256);
            presented_hash.as_deref().map_or(
                CompletionProof::Tokenless(check.dispatch_attempts),
                CompletionProof::Lease,
            )
        }
    };
    if node_writes && !store_node_result(conn, &check, &req, now_us, proof).await? {
        return Ok(stale_ack(req, check));
    }
    let acked = complete_attempt(
        conn,
        &req.job_id,
        job_status,
        result_json.as_deref(),
        now_us,
        req.claimed_by.as_deref(),
        proof,
    )
    .await
    .map_err(|e| anyhow::anyhow!(e.to_string()))?;

    if acked.is_none() {
        // Dropped, not errored: the probe did its work and is entitled to a 200.
        // What must not happen is touching run accounting a second time —
        // `jobs_done` would overshoot `job_count`, the run would be declared
        // complete on a partial set, and `resolve_alert` would advance the failure
        // streak twice for one failure.
        return Ok(stale_ack(req, check));
    }

    // A failure waits for one confirm job from the same location before it counts. The confirm
    // job joins the run before this job is counted, so the run cannot complete without it.
    if status_db == config::meta::synthetics::SyntheticStatus::Failed.to_db() {
        let confirm_failures =
            synthetics_checks::get_cached(conn, &check.org_id, &check.synthetics_id)
                .await
                .ok()
                .flatten()
                .is_some_and(|c| c.confirms_failures());
        let run_trigger = run_trigger_type(conn, &check.run_id).await;
        if wants_confirm_job(
            status_db,
            &req.error_source,
            req.status_reason.as_deref(),
            &req.trigger_type,
            &run_trigger,
            confirm_failures,
            is_confirm_job(&check),
        ) {
            match synthetics_runs::add_confirm_job(conn, &req.job_id, now_us).await {
                Ok(Some(confirm_id)) => tracing::info!(
                    synthetics_id = %check.synthetics_id,
                    run_id = %check.run_id,
                    job_id = %req.job_id,
                    confirm_job_id = %confirm_id,
                    "[synthetics] failure: confirm job enqueued"
                ),
                Ok(None) => {}
                // The failure still counts without its confirm job.
                Err(e) => tracing::warn!(
                    run_id = %check.run_id,
                    job_id = %req.job_id,
                    "[synthetics] add_confirm_job: {e}"
                ),
            }
        }
    }

    // Some only for the ack that completed the run; the check row is already written by then.
    let run_completion = synthetics_runs::finalize_run(conn, &check.run_id, status_db, now_us)
        .await
        .map_err(|e| anyhow::anyhow!(e.to_string()))?;
    let run_complete = run_completion.is_some();
    let merged = run_completion
        .as_ref()
        .filter(|d| d.had_confirm)
        .map(|d| merged_alert_input(d.run_class, d.confirmed_flaky));
    let (run_status, job_count) = match &run_completion {
        Some(done) if merged.is_some() => (merged.map(|m| m.0.to_string()), done.job_count),
        Some(done) => {
            let status =
                match config::meta::synthetics::SyntheticStatus::from_db(done.run_result) {
                    config::meta::synthetics::SyntheticStatus::Passed => "passed",
                    config::meta::synthetics::SyntheticStatus::Warning => "warning",
                    config::meta::synthetics::SyntheticStatus::Failed => "failed",
                    _ => "error",
                }
                .to_string();
            (Some(status), done.job_count)
        }
        None => (None, 1),
    };
    if let Some(done) = &run_completion {
        after_run_finalized(done).await;
    }

    // Fetch synthetic for type, target, and destinations — all definition
    // fields, so the cached read is correct here. Alert state is read
    // separately via resolve_alert/get_alert_state, which go to the DB.
    let synthetic = synthetics_checks::get_cached(conn, &check.org_id, &check.synthetics_id)
        .await
        .map_err(|e| anyhow::anyhow!(e.to_string()))?
        .ok_or_else(|| anyhow::anyhow!("check not found: {}", check.synthetics_id))?;

    let synthetic_type = serde_json::to_value(&synthetic.check_type)
        .ok()
        .and_then(|v| v.as_str().map(str::to_owned))
        .unwrap_or_default();

    // Step billing. Computed here, emitted by the `job_ack` handler (see the
    // `billing` module doc). Placed after the live check is in hand because the
    // ceiling reads `retries` from it, and after the duplicate-ack early return
    // because a duplicate must bill nothing.
    #[cfg(feature = "cloud")]
    let usage_events = {
        let ent = o2_enterprise::enterprise::common::config::get_config();
        let flags = billing::BillingFlags {
            clamp_enabled: ent.cloud.synthetics_step_clamp_enabled,
        };
        let venue = billing::resolve_venue(&check.location).await;
        // The region whose node WROTE the row. Only a super cluster has one, so
        // a single-region deployment leaves it `None` rather than stamping the
        // `"default"` placeholder. It is NOT the probe's execution region — that
        // is `check.location`, and one column with two meanings makes the first
        // query joining them wrong.
        //
        // Bound locally on purpose: `lib.rs::nothing_on_the_run_path_publishes`
        // counts dotted `enabled` accesses on this config section against the
        // number of super-cluster PUBLISHES, and this is a read.
        let sc = &ent.super_cluster;
        let region = (sc.enabled && !sc.region.is_empty()).then(|| sc.region.clone());
        let inputs = billing::inputs_from(&check, &req, synthetic.retries, venue, now_us, region);
        billing::events_for_ack(flags, inputs)
    };
    // A self-hosted Enterprise build has `enterprise` and NOT `cloud`; gating on
    // `enterprise` would write usage rows onto every customer's own cluster.
    #[cfg(not(feature = "cloud"))]
    let usage_events = Vec::new();

    // Decide the notification, once per RUN. Per-job would alert once per
    // location for the same outage, and would advance the failure streak by the
    // fan-out factor rather than by one.
    let resolved = if let Some(done) = &run_completion {
        // A run that held a confirm job answers with its merged vote, so neither its worst raw
        // job nor the last ack's error source decides the alert.
        resolve_alert(
            conn,
            RunOutcome {
                status: run_status.as_deref(),
                attempts: req.attempts,
                status_reason: merged.map_or(req.status_reason.as_deref(), |m| m.1),
                error_source: merged.map_or(req.error_source.as_str(), |m| m.2),
            },
            done,
            &synthetic,
            now_us,
        )
        .await
    } else {
        AlertResolution::default()
    };
    let AlertResolution {
        decision: alert,
        consecutive_failures,
        suppressed_by,
        coverage,
        gap_notice,
    } = resolved;

    // Which locations broke and which came back. Only worth a query when the run
    // finished and we are going to say something about it. Both sides are needed:
    // a recovery has nothing failing to name, and a partial recovery needs both.
    let outcomes = if run_complete && !matches!(alert, AlertDecision::Silent) {
        synthetics_jobs::run_location_outcomes(conn, &check.run_id)
            .await
            .unwrap_or_else(|e| {
                tracing::warn!(run_id = %check.run_id, "[synthetics] run_location_outcomes: {e}");
                Default::default()
            })
    } else {
        Default::default()
    };
    let (failing_locations, passing_locations) = (outcomes.failing, outcomes.passing);

    let failing_environments = if run_complete && !matches!(alert, AlertDecision::Silent) {
        environment_names(&check.org_id, &check.run_id).await
    } else {
        Vec::new()
    };

    Ok(AckOutcome {
        response: AckResponse {
            run_complete,
            run_status,
            job_count,
            org_id: check.org_id,
            job_id: req.job_id,
            run_id: check.run_id,
            synthetics_id: check.synthetics_id,
            synthetics_name: synthetic.name,
            synthetic_type,
            target: synthetic.target,
            destinations: synthetic.destinations,
            location: check.location,
            pool: check.pool,
            trigger_type: req.trigger_type,
            alert,
            // Echoed straight back so the notification can name the condition.
            status_reason: merged.map_or(req.status_reason.clone(), |m| m.1.map(str::to_owned)),
            consecutive_failures,
            failing_locations,
            passing_locations,
            usage_events,
            failing_environments,
            suppressed_by,
            coverage,
            gap_notice,
            template: synthetic.template.clone(),
        },
        applied: true,
        error: req.error,
    })
}

pub(crate) async fn environment_display_name(org_id: &str, env_id: &str) -> String {
    let conn = get_orm_client_rw().await;
    match infra::table::synthetics_environments::get_by_id(conn, org_id, env_id).await {
        Ok(Some(env)) => env.name,
        _ => env_id.to_string(),
    }
}

/// Failing environment IDs for a run, mapped to the names a reader recognises.
async fn environment_names(org_id: &str, run_id: &str) -> Vec<String> {
    let conn = get_orm_client_rw().await;
    let ids = match synthetics_jobs::failing_environments(conn, run_id).await {
        Ok(ids) if !ids.is_empty() => ids,
        Ok(_) => return Vec::new(),
        Err(e) => {
            tracing::warn!(run_id = %run_id, "[synthetics] failing_environments: {e}");
            return Vec::new();
        }
    };
    let known = match infra::table::synthetics_environments::list(conn, org_id).await {
        Ok(rows) => rows,
        Err(e) => {
            tracing::warn!(org_id = %org_id, "[synthetics] environment lookup: {e}");
            return ids;
        }
    };
    ids.into_iter()
        .map(|id| {
            known
                .iter()
                .find(|e| e.id == id)
                .map_or(id, |e| e.name.clone())
        })
        .collect()
}

/// The trigger type that `resolve` would have sent for this job, so a config-error ack matches it.
pub async fn job_trigger_type(job_id: &str) -> String {
    let conn = get_orm_client_ro().await;
    match synthetics_jobs::get_by_id(conn, job_id).await {
        Ok(Some(job)) => run_trigger_type(conn, &job.run_id).await,
        _ => "schedule".to_string(),
    }
}

/// Resolves the alert decision for a completed run and persists the new state.
///
/// A failure to read or write the state is never allowed to fail the ack: the
/// probe has already done its work and the result is already ingested. It
/// degrades to `Silent` and says so in the log, rather than making a
/// notification bookkeeping error look like a probe error.
/// What a completed run reported, as far as alerting is concerned.
///
/// Grouped rather than passed as four loose arguments because they are one fact
/// about one run — they are always read together, and `classify` takes all four.
/// Splitting them across a long parameter list is also how a caller ends up
/// transposing two `&str`s the compiler cannot tell apart.
struct RunOutcome<'a> {
    status: Option<&'a str>,
    attempts: i32,
    /// `flaky`, `cert_expiring`, `sftp_degraded`. `None` from a probe too old to
    /// report one, which falls back to the `attempts` proxy.
    status_reason: Option<&'a str>,
    error_source: &'a str,
}

/// What `resolve_alert` decided for one finalized run.
#[derive(Debug, Default)]
struct AlertResolution {
    decision: AlertDecision,
    consecutive_failures: i32,
    suppressed_by: Option<String>,
    /// Set only when `decision` is `Firing` on a partial or down run.
    coverage: Option<String>,
    /// `None` when muted.
    gap_notice: Option<crate::alerting::GapNotice>,
}

/// The gap follows the stored class where there is one: a run is Not measured only when no
/// location tested the site. A Misconfigured run did not test it either, so it neither grows nor
/// closes the gap: "Monitoring resumed" needs a run that tested the site.
fn gap_step(
    next: infra::table::synthetics_checks::AlertState,
    run_class: config::meta::synthetics::RunClass,
    not_measured: bool,
    now_us: i64,
) -> (
    Option<crate::alerting::GapNotice>,
    infra::table::synthetics_checks::AlertState,
) {
    if run_class == config::meta::synthetics::RunClass::Misconfigured {
        return (None, next);
    }
    crate::alerting::decide_gap(next, not_measured, now_us)
}

async fn resolve_alert<C: sea_orm::ConnectionTrait>(
    conn: &C,
    outcome: RunOutcome<'_>,
    done: &synthetics_runs::RunFinalized,
    check: &config::meta::synthetics::Synthetic,
    now_us: i64,
) -> AlertResolution {
    let synthetics_id = done.synthetics_id.as_str();
    // See `alerting::classify`. Four outcomes, not two: an outage accumulates and
    // drives the streak, a degradation does not (a certificate is not "more
    // expired" on the twentieth check), and `error` is an outage rather than a
    // reason for silence. The stored run class then corrects what one ack cannot
    // know, and applies the check's "any location" rule.
    let class = crate::alerting::class_for_run(
        done.run_class,
        check.alerts_on_partial(),
        crate::alerting::classify(
            outcome.status,
            outcome.attempts,
            outcome.error_source,
            outcome.status_reason,
        ),
    );

    let prior = match infra::table::synthetics_checks::get_alert_state(conn, synthetics_id).await {
        Ok(Some(state)) => state,
        Ok(None) => return AlertResolution::default(), // deleted mid-run
        Err(e) => {
            tracing::warn!(%synthetics_id, "[synthetics] get_alert_state: {e}");
            return AlertResolution::default();
        }
    };

    // A check with no destination cannot notify, so it must not accumulate alert
    // state. Advancing it anyway produced a check sitting at `alerting = true`
    // having never sent anything — and two follow-on faults:
    //
    //   1. Add a destination later, let the check recover, and the FIRST thing the user receives is
    //      "RECOVERED" for an incident they were never told about. Suppressing exactly that is why
    //      `alerting` exists.
    //   2. `last_alert_at` was stamped without a send, so the first real failure after adding a
    //      destination lands inside a cooldown it never earned and is silenced.
    //
    // Stale state is cleared rather than merely left alone: a destination can be
    // removed mid-incident, and `alerting = true` must not outlive the ability
    // to act on it.
    if check.destinations.is_empty() {
        if prior != infra::table::synthetics_checks::AlertState::default()
            && let Err(e) = infra::table::synthetics_checks::update_alert_state_if(
                conn,
                synthetics_id,
                prior,
                infra::table::synthetics_checks::AlertState::default(),
            )
            .await
        {
            tracing::warn!(%synthetics_id, "[synthetics] clear_alert_state: {e}");
        }
        return AlertResolution::default();
    }

    let (outcome, next) = crate::alerting::decide(
        prior,
        class,
        check.alert_if_fails,
        check.cooldown_mins,
        now_us,
    );
    let (gap_notice, next) = gap_step(
        next,
        done.run_class,
        class == crate::alerting::RunClass::NotMeasured,
        now_us,
    );
    let suppressed_by = if outcome == crate::alerting::AlertOutcome::Silent && gap_notice.is_none()
    {
        None
    } else {
        crate::alerting::muted_by(&check.org_id, &check.id, &check.folder_id, &check.tags).await
    };
    let next = if suppressed_by.is_some() {
        crate::alerting::suppressed_state(prior, next)
    } else {
        next
    };

    // Compare-and-swap on the state we decided against. `resolve_alert` is a
    // read-modify-write with no transaction, and two runs of the same check can
    // complete close together — a run outlasts its interval precisely when the
    // target is slow, which is when it is failing. Losing the race means our
    // decision was made against a stale read, so we discard it rather than
    // overwrite the winner: the streak would otherwise undercount and the
    // notification would double.
    if next != prior {
        match infra::table::synthetics_checks::update_alert_state_if(
            conn,
            synthetics_id,
            prior,
            next,
        )
        .await
        {
            // Only the run whose write won reports, so a replayed or raced ack reports nothing.
            Ok(true) => crate::alerting::report_state_changes(
                &check.org_id,
                &check.id,
                &prior,
                &next,
                gap_notice.filter(|_| suppressed_by.is_none()),
                now_us,
            ),
            Ok(false) => {
                tracing::info!(
                    %synthetics_id,
                    "[synthetics] alert state changed under us; another run decided this one"
                );
                return AlertResolution {
                    consecutive_failures: next.consecutive_failures,
                    ..Default::default()
                };
            }
            Err(e) => tracing::warn!(%synthetics_id, "[synthetics] update_alert_state: {e}"),
        }
    }

    let decision = match outcome {
        crate::alerting::AlertOutcome::Silent => AlertDecision::Silent,
        crate::alerting::AlertOutcome::Firing => AlertDecision::Firing,
        crate::alerting::AlertOutcome::Flaky => AlertDecision::Flaky,
        crate::alerting::AlertOutcome::Degraded => AlertDecision::Degraded,
        crate::alerting::AlertOutcome::Recovered => AlertDecision::Recovered,
    };
    let coverage = (decision == AlertDecision::Firing)
        .then(|| {
            crate::alerting::coverage_line(done.run_class, &done.failed_locations, done.voters)
        })
        .flatten();
    AlertResolution {
        decision,
        consecutive_failures: next.consecutive_failures,
        gap_notice: gap_notice.filter(|_| suppressed_by.is_none()),
        suppressed_by,
        coverage,
    }
}

#[cfg(test)]
mod tests {
    use crate::alerting::RunClass as A;

    mod ack_redaction {
        use infra::redact::Redactor;

        use super::*;

        const VALUE: &str = "probe-val-8812";

        fn ack(error: &str) -> AckRequest {
            serde_json::from_value(serde_json::json!({
                "job_id": "job",
                "status": "down",
                "error": error,
                "status_reason": format!("reason {VALUE}"),
            }))
            .unwrap()
        }

        fn job() -> synthetics_jobs::LeasedRow {
            synthetics_jobs::LeasedRow {
                id: "job".into(),
                synthetics_id: "check".into(),
                synthetics_name: "check".into(),
                org_id: "org".into(),
                location: "loc".into(),
                env: None,
                pool: "pool".into(),
                scheduled_ts: 1,
                valid_until: 2,
                dispatch_attempts: 1,
                run_id: "run".into(),
                browser_devices: None,
                steps_configured: 1,
                metadata: "{}".into(),
            }
        }

        #[test]
        fn a_probe_cannot_ask_the_node_to_write_its_result_row() {
            let req: AckRequest = serde_json::from_value(serde_json::json!({
                "job_id": "job",
                "node_writes_result": true,
            }))
            .unwrap();
            assert!(!req.node_writes_result);
        }

        #[test]
        fn a_lease_that_carries_a_ref_gets_no_ingest_token() {
            assert!(ingest_info("org", Some("o2oi_tok".into()), true).is_none());
            let plain = ingest_info("org", Some("o2oi_tok".into()), false).unwrap();
            assert_eq!(plain.token, "o2oi_tok");
            assert!(ingest_info("org", None, false).is_none());
        }

        #[test]
        fn an_ack_error_keeps_no_value_of_a_leased_ref() {
            let redactor = Redactor::for_attempt([VALUE]);
            let mut req = ack(&format!("401 from api: bad key {VALUE}"));
            redact_ack_text(&mut req, &ResultRedaction::Redact(redactor));
            let error = req.error.clone().unwrap();
            assert!(!error.contains(VALUE), "{error}");
            assert!(error.starts_with("401 from api"), "{error}");
            assert!(!req.status_reason.clone().unwrap().contains(VALUE));
            let row = node_result_row(&job(), &req, 1, None).to_string();
            assert!(!row.contains(VALUE), "{row}");
            assert!(row.contains("401 from api"), "{row}");

            let mut changed = ack(&format!("bad key {VALUE}"));
            redact_ack_text(&mut changed, &ResultRedaction::Withhold);
            assert_eq!(changed.error.as_deref(), Some(ERROR_WITHHELD));
            assert_eq!(changed.status_reason, None);

            let mut clean = ack("timeout");
            redact_ack_text(&mut clean, &ResultRedaction::Clean);
            assert_eq!(clean.error.as_deref(), Some("timeout"));
        }

        #[test]
        fn a_node_result_row_carries_the_runners_status_and_environment() {
            let row = node_result_row(&job(), &ack("timeout"), 1, Some("staging"));
            assert_eq!(row[0]["status"], "failed");
            assert_eq!(row[0]["environment"], "staging");
            let unscoped = node_result_row(&job(), &ack("timeout"), 1, None);
            assert!(unscoped[0].get("environment").is_none());
        }
    }

    #[cfg(feature = "enterprise")]
    mod lease_wiring {
        use infra::table::entity::synthetics_jobs::ActiveModel;
        use o2_enterprise::enterprise::secret_store::test_utils::{
            as_admin, licensed, local_secret, meta_store,
        };
        use sea_orm::{ActiveModelTrait, Set};

        use super::*;

        const VALUE: &str = "wired-val-4471";

        async fn location(org: &str, kind: &str) -> String {
            let id = config::ider::ksuid();
            synthetics_locations::add(&synthetics_locations::SyntheticsLocationRecord {
                id: id.clone(),
                org_id: Some(org.into()),
                kind: kind.into(),
                provider: "agent".into(),
                region: "dc1".into(),
                label: "dc1".into(),
                pool: config::ider::ksuid(),
                enabled: true,
                created_at: 1,
                updated_at: 1,
            })
            .await
            .unwrap();
            id
        }

        async fn leased_job(org: &str, check: &Synthetic, location: &str, lease: &str) -> String {
            let now = config::utils::time::now_micros();
            let id = config::ider::ksuid();
            let run_id = config::ider::ksuid();
            synthetics_runs::insert_run(
                get_orm_client_rw().await,
                synthetics_runs::InsertRunParams {
                    id: &run_id,
                    synthetics_id: &check.id,
                    org_id: org,
                    scheduled_ts: now,
                    trigger_type: "manual",
                    job_count: 1,
                    created_at: now,
                },
            )
            .await
            .unwrap();
            ActiveModel {
                id: Set(id.clone()),
                synthetics_id: Set(check.id.clone()),
                synthetics_name: Set(check.name.clone()),
                org_id: Set(org.into()),
                location: Set(location.into()),
                pool: Set("pool".into()),
                scheduled_ts: Set(now),
                valid_until: Set(now + 600_000_000),
                status: Set(1),
                claimed_at: Set(Some(now)),
                lease_expires_at: Set(Some(now + 600_000_000)),
                dispatch_attempts: Set(1),
                run_id: Set(run_id),
                steps_configured: Set(1),
                metadata: Set("{}".into()),
                lease_token_sha256: Set(Some(PresentedLease::new(lease.into()).sha256())),
                ..Default::default()
            }
            .insert(get_orm_client_rw().await)
            .await
            .unwrap();
            id
        }

        #[tokio::test]
        async fn a_leased_ref_reaches_only_its_probe_and_never_a_stored_result() {
            if !meta_store().await {
                return;
            }
            licensed(as_admin(leased_ref_case())).await;
        }

        /// An HTTP check whose header holds a ref, saved the way the API saves one.
        async fn saved_check(org: &str, public: &str) -> Synthetic {
            let folder = config::meta::folder::Folder {
                folder_id: "default".into(),
                name: "default".into(),
                description: "default".into(),
                icon: None,
            };
            let (folder_id, ..) = infra::table::folders::get_or_create(
                org,
                folder,
                config::meta::folder::FolderType::Synthetics,
            )
            .await
            .unwrap();
            let check = Synthetic {
                id: config::ider::ksuid(),
                name: "wired".into(),
                folder_id: folder_id.to_string(),
                check_type: SyntheticType::Http,
                target: "https://api.example.com/health".into(),
                locations: vec![public.to_owned()],
                config: serde_json::json!({
                    "method": "GET",
                    "follow_redirects": false,
                    "headers": [{"name": "X-Key", "value": "Bearer {{secrets.K}}"}],
                }),
                ..Default::default()
            };
            // Before the insert, as a save does: text already stored unrecorded stays literal.
            o2_enterprise::enterprise::synthetics::secret_refs::validate(
                get_orm_client_rw().await,
                org,
                "owner@example.com",
                &check.id,
                &check,
            )
            .await
            .unwrap();
            synthetics_checks::create(get_orm_client_rw().await, org, check, true)
                .await
                .unwrap()
        }

        async fn leased_ref_case() {
            let org = format!("lw_{}", config::ider::ksuid().to_lowercase());
            let public = location(&org, synthetics_locations::KIND_PUBLIC).await;
            local_secret(&org, "K", VALUE).await;
            let check = saved_check(&org, &public).await;
            let lease = format!("o2lease_{}", config::ider::ksuid());
            let private = location(&org, synthetics_locations::KIND_PRIVATE).await;
            let private_job = leased_job(&org, &check, &private, &lease).await;
            let agent = JobCaller::Probe {
                org: org.clone(),
                location: Some(private),
            };
            let request = |job_id: &str| ResolveRequest {
                job_id: job_id.to_string(),
                lease_token: Some(PresentedLease::new(lease.clone())),
            };
            let refused = resolve(request(&private_job), &agent).await.unwrap_err();
            let refused = refused
                .downcast_ref::<ConfigError>()
                .expect("a config error");
            assert!(
                refused.message.ends_with("secret_private_location"),
                "{}",
                refused.message
            );

            let job_id = leased_job(&org, &check, &public, &lease).await;
            let caller = JobCaller::Lease(LeasePrincipal {
                org: org.clone(),
                job_id: job_id.clone(),
                attempt: 1,
                lease_sha256: PresentedLease::new(lease.clone()).sha256(),
            });
            let resolved = resolve(request(&job_id), &caller).await.unwrap();
            assert_eq!(
                resolved.synthetic.config["headers"][0]["value"],
                format!("Bearer {VALUE}")
            );
            assert!(
                resolved.ingest.is_none(),
                "the probe writes no result row itself"
            );

            let row = job_entity::Entity::find_by_id(&job_id)
                .one(get_orm_client_rw().await)
                .await
                .unwrap()
                .unwrap();
            let har = format!("{{\"X-Key\":\"Bearer {VALUE}\"}}").into_bytes();
            let stored = redact_upload(&row, har)
                .await
                .unwrap()
                .expect("text is kept");
            let stored = String::from_utf8(stored).unwrap();
            assert!(!stored.contains(VALUE), "{stored}");
            assert!(stored.contains("X-Key"), "{stored}");

            let mut req: AckRequest = serde_json::from_value(serde_json::json!({
                "job_id": job_id,
                "status": "down",
                "error": format!("401 for Bearer {VALUE}"),
            }))
            .unwrap();
            let redaction = result_redaction((&row).into()).await.unwrap();
            redact_ack_text(&mut req, &redaction);
            let error = req.error.unwrap();
            assert!(!error.contains(VALUE), "{error}");

            // The owner drops the ref mid-run: the leased value must still never be stored.
            let mut edited = check.clone();
            edited.config["headers"][0]["value"] = "plain".into();
            synthetics_checks::update(get_orm_client_rw().await, &org, &check.id, edited)
                .await
                .unwrap();
            let har = format!("{{\"X-Key\":\"Bearer {VALUE}\"}}").into_bytes();
            assert!(redact_upload(&row, har).await.unwrap().is_none());

            // No ingest token: the node cannot record the result, so the ack must fail and retry.
            let leased = synthetics_jobs::get_by_id(get_orm_client_rw().await, &job_id)
                .await
                .unwrap()
                .unwrap();
            let req: AckRequest =
                serde_json::from_value(serde_json::json!({"job_id": job_id, "status": "down"}))
                    .unwrap();
            assert!(write_node_result(&leased, &req, 1).await.is_err());
        }

        #[tokio::test]
        async fn a_ref_removed_between_lease_and_record_withholds_the_result() {
            if !meta_store().await {
                return;
            }
            licensed(as_admin(removed_ref_case())).await;
        }

        async fn removed_ref_case() {
            let org = format!("lr_{}", config::ider::ksuid().to_lowercase());
            let public = location(&org, synthetics_locations::KIND_PUBLIC).await;
            local_secret(&org, "K", VALUE).await;
            let check = saved_check(&org, &public).await;
            let lease = format!("o2lease_{}", config::ider::ksuid());
            let job_id = leased_job(&org, &check, &public, &lease).await;
            let caller = JobCaller::Lease(LeasePrincipal {
                org: org.clone(),
                job_id: job_id.clone(),
                attempt: 1,
                lease_sha256: PresentedLease::new(lease.clone()).sha256(),
            });
            let conn = get_orm_client_rw().await;
            let snapshot = synthetics_checks::get_cached(conn, &org, &check.id)
                .await
                .unwrap()
                .unwrap();
            let leased = lease_refs((&org, &check.id), &caller, true, &snapshot, Ok(None))
                .await
                .unwrap()
                .expect("the snapshot holds a ref");
            assert!(leased.values.iter().any(|(_, value)| value.contains(VALUE)));

            let mut edited = check.clone();
            edited.config["headers"][0]["value"] = "plain".into();
            synthetics_checks::update(conn, &org, &check.id, edited)
                .await
                .unwrap();
            let row = || async {
                job_entity::Entity::find_by_id(&job_id)
                    .one(conn)
                    .await
                    .unwrap()
                    .unwrap()
            };
            let bound = BoundAttempt {
                row: row().await,
                attempt: 1,
                lease_sha256: Some(PresentedLease::new(lease.clone()).sha256()),
            };
            record_leased(conn, &bound, leased).await.unwrap();

            let row = row().await;
            let redaction = result_redaction((&row).into()).await.unwrap();
            assert!(matches!(redaction, ResultRedaction::Withhold));
            let har = format!("{{\"X-Key\":\"Bearer {VALUE}\"}}").into_bytes();
            assert!(redact_upload(&row, har).await.unwrap().is_none());
        }

        #[tokio::test]
        async fn a_failed_result_row_leaves_the_job_claimed_for_the_repeated_ack() {
            if !meta_store().await {
                return;
            }
            licensed(as_admin(unwritten_row_case())).await;
        }

        async fn unwritten_row_case() {
            let org = format!("lu_{}", config::ider::ksuid().to_lowercase());
            let public = location(&org, synthetics_locations::KIND_PUBLIC).await;
            local_secret(&org, "K", VALUE).await;
            let check = saved_check(&org, &public).await;
            let lease = format!("o2lease_{}", config::ider::ksuid());
            let job_id = leased_job(&org, &check, &public, &lease).await;
            let caller = JobCaller::Lease(LeasePrincipal {
                org: org.clone(),
                job_id: job_id.clone(),
                attempt: 1,
                lease_sha256: PresentedLease::new(lease.clone()).sha256(),
            });
            let resolve_req = ResolveRequest {
                job_id: job_id.clone(),
                lease_token: Some(PresentedLease::new(lease.clone())),
            };
            resolve(resolve_req, &caller).await.unwrap();
            let ack_req = || -> AckRequest {
                serde_json::from_value(serde_json::json!({"job_id": job_id, "status": "down"}))
                    .unwrap()
            };
            let conn = get_orm_client_rw().await;
            let run_id = synthetics_jobs::get_by_id(conn, &job_id)
                .await
                .unwrap()
                .unwrap()
                .run_id;
            let jobs_done = || async {
                synthetics_runs::get_run(conn, &run_id)
                    .await
                    .unwrap()
                    .unwrap()
                    .jobs_done
            };

            // The org has no ingest token, so the node cannot store the row.
            for _ in 0..2 {
                assert!(ack_attempt(ack_req(), &caller).await.is_err());
                let row = job_entity::Entity::find_by_id(&job_id)
                    .one(conn)
                    .await
                    .unwrap()
                    .unwrap();
                assert_eq!(row.status, 1, "the repeated ack still authenticates");
                assert_eq!(jobs_done().await, 0);
            }
        }

        #[tokio::test]
        async fn the_stored_result_marker_holds_on_the_meta_store() {
            if !meta_store().await {
                return;
            }
            licensed(as_admin(stored_marker_case())).await;
        }

        async fn stored_marker_case() {
            let org = format!("lm_{}", config::ider::ksuid().to_lowercase());
            let public = location(&org, synthetics_locations::KIND_PUBLIC).await;
            local_secret(&org, "K", VALUE).await;
            let check = saved_check(&org, &public).await;
            let lease = format!("o2lease_{}", config::ider::ksuid());
            let job_id = leased_job(&org, &check, &public, &lease).await;
            let db = get_orm_client_rw().await;
            super::attempt_binding::repeated_ack_case(db, &job_id).await;
            super::attempt_binding::failed_write_case(db, &job_id).await;
            super::attempt_binding::other_keys_case(db, &job_id).await;
        }
    }

    mod attempt_binding {
        use infra::table::entity::synthetics_jobs::{ActiveModel, Entity};
        use sea_orm::{
            ActiveModelTrait, ConnectOptions, ConnectionTrait, Database, DatabaseConnection,
            Schema, Set,
        };

        use super::*;

        const NOW: i64 = 200;
        const BROWSER_DEVICES: &str =
            r#"[{"execution_id":"E","engine":"chromium","device":"desktop"}]"#;

        pub(super) async fn repeated_ack_case(db: &DatabaseConnection, id: &str) {
            use std::sync::atomic::{AtomicUsize, Ordering};

            reset_job(db, id).await;
            let current = token_sha256("current");
            let proof = CompletionProof::Lease(&current);
            let stored = &AtomicUsize::new(0);
            let write = move || async move {
                stored.fetch_add(1, Ordering::SeqCst);
                anyhow::Ok(())
            };

            for _ in 0..2 {
                let held = |row: &job_entity::Model| held_by_this_ack(row, 2, NOW, None, proof);
                assert!(store_result_once(db, id, held, write).await.unwrap());
            }
            assert_eq!(stored.load(Ordering::SeqCst), 1);
            let row = Entity::find_by_id(id).one(db).await.unwrap().unwrap();
            assert!(result_stored(&row));

            Entity::update_many()
                .col_expr(
                    job_entity::Column::DispatchAttempts,
                    sea_orm::sea_query::Expr::value(3),
                )
                .filter(job_entity::Column::Id.eq(id))
                .exec(db)
                .await
                .unwrap();
            let held = |row: &job_entity::Model| held_by_this_ack(row, 3, NOW, None, proof);
            assert!(store_result_once(db, id, held, write).await.unwrap());
            assert_eq!(
                stored.load(Ordering::SeqCst),
                2,
                "a requeued attempt stores its own row"
            );
        }

        pub(super) async fn failed_write_case(db: &DatabaseConnection, id: &str) {
            reset_job(db, id).await;
            let current = token_sha256("current");
            let proof = CompletionProof::Lease(&current);
            let held = |row: &job_entity::Model| held_by_this_ack(row, 2, NOW, None, proof);
            let failed = || async { Err(anyhow::anyhow!("ingest down")) };
            assert!(store_result_once(db, id, held, failed).await.is_err());
            let row = Entity::find_by_id(id).one(db).await.unwrap().unwrap();
            assert!(!result_stored(&row));
            assert_eq!(row.metadata, "{}");
        }

        pub(super) async fn other_keys_case(db: &DatabaseConnection, id: &str) {
            reset_job(db, id).await;
            Entity::update_many()
                .col_expr(
                    job_entity::Column::Metadata,
                    sea_orm::sea_query::Expr::value(r#"{"lease_attempt":2}"#),
                )
                .filter(job_entity::Column::Id.eq(id))
                .exec(db)
                .await
                .unwrap();
            let row = Entity::find_by_id(id).one(db).await.unwrap().unwrap();
            mark_result_stored(db, &row).await;
            let marked = Entity::find_by_id(id).one(db).await.unwrap().unwrap();
            let metadata: serde_json::Value = serde_json::from_str(&marked.metadata).unwrap();
            assert_eq!(metadata[LEASE_ATTEMPT_KEY], 2);
            assert_eq!(metadata[RESULT_STORED_KEY], 2);

            Entity::update_many()
                .col_expr(
                    job_entity::Column::Metadata,
                    sea_orm::sea_query::Expr::value(r#"{"other":1}"#),
                )
                .filter(job_entity::Column::Id.eq(id))
                .exec(db)
                .await
                .unwrap();
            mark_result_stored(db, &row).await;
            let kept = Entity::find_by_id(id).one(db).await.unwrap().unwrap();
            assert_eq!(
                kept.metadata, r#"{"other":1}"#,
                "a stale read never overwrites"
            );
        }

        #[test]
        fn attempt_authorization_never_reads_a_replica() {
            let source = include_str!("job_api.rs");
            for signature in [
                "\npub async fn artifact_urls(",
                "\npub async fn resolve(",
                "\npub(crate) async fn bind_attempt<",
                "\npub async fn authorize_upload(",
            ] {
                let (_, function) = source.split_once(signature).expect(signature);
                let (body, _) = function.split_once("\n}").expect(signature);
                assert!(!body.contains("get_orm_client_ro"), "{signature}");
            }
        }

        async fn jobs_db() -> DatabaseConnection {
            let mut options = ConnectOptions::new("sqlite::memory:");
            options.max_connections(1);
            let db = Database::connect(options).await.unwrap();
            let backend = db.get_database_backend();
            let schema = Schema::new(backend);
            for table in [
                schema.create_table_from_entity(Entity),
                schema.create_table_from_entity(infra::table::entity::synthetics_checks::Entity),
            ] {
                db.execute(backend.build(&table)).await.unwrap();
            }
            db
        }

        async fn insert_job(db: &DatabaseConnection, hash: Option<String>) -> ActiveModel {
            ActiveModel {
                id: Set("job".into()),
                synthetics_id: Set("check".into()),
                synthetics_name: Set("check".into()),
                org_id: Set("org".into()),
                location: Set("test".into()),
                pool: Set("pool".into()),
                scheduled_ts: Set(NOW - 1),
                valid_until: Set(NOW + 100),
                status: Set(1),
                lease_expires_at: Set(Some(NOW + 1)),
                dispatch_attempts: Set(2),
                run_id: Set("run".into()),
                steps_configured: Set(1),
                metadata: Set("{}".into()),
                lease_token_sha256: Set(hash),
                ..Default::default()
            }
            .insert(db)
            .await
            .unwrap()
            .into()
        }

        fn principal(token: &PresentedLease) -> LeasePrincipal {
            LeasePrincipal {
                org: "org".into(),
                job_id: "job".into(),
                attempt: 2,
                lease_sha256: token.sha256(),
            }
        }

        #[test]
        fn upload_expiration_accounts_for_time_spent_signing() {
            let end = Some(5_000_000);
            let first = upload_ttl(end, 0, 0).unwrap();
            assert_eq!(first, Duration::from_secs(5));
            assert!(first > upload_ttl(end, 2_000_000, 0).unwrap());
            let retry = upload_ttl(end, 2_000_000, 2_000_000).unwrap();
            assert_eq!(retry, upload_ttl(end, 4_000_000, 0).unwrap());
            assert_eq!(upload_ttl(end, 4_000_001, 0), Err(AttemptError::Superseded));
            assert_eq!(upload_ttl(end, 5_000_000, 0), Err(AttemptError::Superseded));
            for deadline in [None, Some(3_600_000_000)] {
                assert_eq!(
                    upload_ttl(deadline, 0, 0).unwrap(),
                    Duration::from_secs(1_800)
                );
            }
        }

        #[test]
        fn artifacts_share_the_jobs_scheduled_date_across_midnight() {
            let scheduled = 1_704_067_199_999_999;
            let key = |name| {
                let prefix = artifact_prefix("org", "check", scheduled, "run", "job", 0);
                artifact_key(&prefix, 0, name)
            };
            let prefix = "synthetics/org/check/2023/12/31/run/job/";
            assert_eq!(key("before.png"), format!("{prefix}before.png"));
            assert_eq!(key("after.png"), format!("{prefix}after.png"));
        }

        #[tokio::test]
        async fn artifact_leaves_belong_to_the_job_and_retries_keep_their_names() {
            let db = jobs_db().await;
            let mut job = insert_job(&db, None).await;
            job.browser_devices = Set(Some(BROWSER_DEVICES.into()));
            let mut row = job.update(&db).await.unwrap();
            let leaf = artifact_leaf(&row, Some("E")).unwrap();
            let prefix = artifact_prefix(
                &row.org_id,
                &row.synthetics_id,
                row.scheduled_ts,
                &row.run_id,
                &leaf,
                row.dispatch_attempts,
            );
            assert_eq!(prefix, "synthetics/org/check/1970/01/01/run/E/d2/");
            assert_eq!(
                artifact_key(&prefix, 3, "trace.zip"),
                format!("{prefix}attempt-3-trace.zip")
            );
            for execution in [None, Some("J")] {
                assert!(matches!(
                    artifact_leaf(&row, execution),
                    Err(AttemptError::BadRequest(_))
                ));
            }
            for devices in [None, Some("[]".to_owned())] {
                row.browser_devices = devices;
                assert_eq!(artifact_leaf(&row, None).unwrap(), "job");
                assert_eq!(artifact_leaf(&row, Some("job")).unwrap(), "job");
                assert!(matches!(
                    artifact_leaf(&row, Some("E")),
                    Err(AttemptError::BadRequest(_))
                ));
            }
        }

        #[tokio::test]
        async fn completion_matches_only_the_live_dispatcher_attempt_once() {
            let db = jobs_db().await;
            let previous = token_sha256("previous");
            let current = token_sha256("current");
            let mut job = insert_job(&db, Some(current.clone())).await;
            job.claimed_by = Set(Some("dispatcher-node".into()));
            job.lease_issuer = Set(Some("dispatcher".into()));
            job.update(&db).await.unwrap();

            let complete =
                |now, owner, proof| complete_attempt(&db, "job", 3, Some("{}"), now, owner, proof);
            let owner = Some("dispatcher-node");
            for (now, claimed_by, proof) in [
                (NOW, owner, CompletionProof::Lease(&previous)),
                (NOW, owner, CompletionProof::Tokenless(2)),
                (NOW + 1, owner, CompletionProof::Lease(&current)),
                (NOW, Some("other-node"), CompletionProof::Lease(&current)),
            ] {
                assert_eq!(complete(now, claimed_by, proof).await.unwrap(), None);
            }
            assert_eq!(
                complete(NOW, owner, CompletionProof::Lease(&current))
                    .await
                    .unwrap()
                    .as_deref(),
                Some("run")
            );
            assert_eq!(
                complete(NOW, owner, CompletionProof::Lease(&current))
                    .await
                    .unwrap(),
                None
            );
            let row = Entity::find_by_id("job").one(&db).await.unwrap().unwrap();
            assert_eq!(row.status, 3);
            assert_eq!(row.result.as_deref(), Some("{}"));
            assert_eq!(row.completed_at, Some(NOW));
            assert_eq!(row.lease_token_sha256, Some(current));
        }

        #[tokio::test]
        async fn only_the_live_attempt_of_this_ack_may_store_its_row() {
            let db = jobs_db().await;
            let current = token_sha256("current");
            let previous = token_sha256("previous");
            insert_job(&db, Some(current.clone())).await;
            let row = Entity::find_by_id("job").one(&db).await.unwrap().unwrap();
            let proof = CompletionProof::Lease(&current);
            assert!(held_by_this_ack(&row, 2, NOW, None, proof));
            for (attempt, now, owner, other) in [
                (1, NOW, None, proof),
                (2, NOW + 1, None, proof),
                (2, NOW, Some("other-node"), proof),
                (2, NOW, None, CompletionProof::Lease(&previous)),
                (2, NOW, None, CompletionProof::Tokenless(2)),
            ] {
                assert!(!held_by_this_ack(&row, attempt, now, owner, other));
            }
            complete_attempt(&db, "job", 4, None, NOW, None, proof)
                .await
                .unwrap()
                .expect("the ack applies");
            let done = Entity::find_by_id("job").one(&db).await.unwrap().unwrap();
            assert!(!held_by_this_ack(&done, 2, NOW, None, proof));
        }

        #[tokio::test]
        async fn a_failed_row_write_keeps_the_job_leased_for_the_repeated_ack() {
            use std::sync::atomic::{AtomicUsize, Ordering};

            let db = &jobs_db().await;
            let current = token_sha256("current");
            insert_job(db, Some(current.clone())).await;
            let proof = CompletionProof::Lease(&current);
            let held = |row: &job_entity::Model| held_by_this_ack(row, 2, NOW, None, proof);
            let stored = &AtomicUsize::new(0);
            let write = move |ok: bool| async move {
                if !ok {
                    anyhow::bail!("ingest down");
                }
                stored.fetch_add(1, Ordering::SeqCst);
                Ok(())
            };

            let failed = store_result_once(db, "job", held, move || write(false)).await;
            assert!(failed.is_err());
            let row = Entity::find_by_id("job").one(db).await.unwrap().unwrap();
            assert_eq!(row.status, 1);
            assert_eq!(row.lease_token_sha256.as_deref(), Some(current.as_str()));
            assert_eq!(row.completed_at, None);

            assert!(
                store_result_once(db, "job", held, move || write(true))
                    .await
                    .unwrap()
            );
            assert_eq!(stored.load(Ordering::SeqCst), 1);
            complete_attempt(db, "job", 4, None, NOW, None, proof)
                .await
                .unwrap()
                .expect("the repeated ack completes the job");
        }

        #[tokio::test]
        async fn a_repeated_ack_of_a_stored_attempt_writes_no_second_row() {
            let db = &jobs_db().await;
            insert_job(db, None).await;
            repeated_ack_case(db, "job").await;
        }

        #[tokio::test]
        async fn a_failed_row_write_leaves_no_stored_marker() {
            let db = &jobs_db().await;
            insert_job(db, None).await;
            failed_write_case(db, "job").await;
        }

        #[tokio::test]
        async fn the_stored_marker_keeps_the_other_metadata_keys() {
            let db = &jobs_db().await;
            insert_job(db, None).await;
            other_keys_case(db, "job").await;
        }

        /// Puts job `id` back in the leased state `insert_job` gives, so a marker case runs on
        /// SQLite and on the PostgreSQL meta store alike.
        async fn reset_job(db: &DatabaseConnection, id: &str) {
            use sea_orm::sea_query::Expr;
            Entity::update_many()
                .col_expr(job_entity::Column::Status, Expr::value(1))
                .col_expr(job_entity::Column::DispatchAttempts, Expr::value(2))
                .col_expr(job_entity::Column::LeaseExpiresAt, Expr::value(NOW + 1))
                .col_expr(
                    job_entity::Column::LeaseTokenSha256,
                    Expr::value(token_sha256("current")),
                )
                .col_expr(job_entity::Column::Metadata, Expr::value("{}"))
                .filter(job_entity::Column::Id.eq(id))
                .exec(db)
                .await
                .unwrap();
        }

        #[tokio::test]
        async fn an_ack_that_does_not_hold_the_job_writes_and_completes_nothing() {
            let db = &jobs_db().await;
            let current = token_sha256("current");
            let previous = token_sha256("previous");
            insert_job(db, Some(current.clone())).await;
            for (attempt, now, proof) in [
                (1, NOW, CompletionProof::Lease(&current)),
                (2, NOW + 1, CompletionProof::Lease(&current)),
                (2, NOW, CompletionProof::Lease(&previous)),
                (2, NOW, CompletionProof::Tokenless(2)),
            ] {
                let held =
                    |row: &job_entity::Model| held_by_this_ack(row, attempt, now, None, proof);
                let write = || async { Err(anyhow::anyhow!("a stale ack must not write")) };
                assert!(!store_result_once(db, "job", held, write).await.unwrap());
            }
            let held = |row: &job_entity::Model| {
                held_by_this_ack(
                    row,
                    2,
                    NOW,
                    Some("other-node"),
                    CompletionProof::Lease(&current),
                )
            };
            let write = || async { Err(anyhow::anyhow!("a stale ack must not write")) };
            assert!(!store_result_once(db, "job", held, write).await.unwrap());
            let missing =
                store_result_once(db, "gone", |_| true, || async { anyhow::Ok(()) }).await;
            assert!(!missing.unwrap());
            let row = Entity::find_by_id("job").one(db).await.unwrap().unwrap();
            assert_eq!(row.status, 1);
            assert_eq!(row.completed_at, None);
        }

        #[tokio::test]
        async fn a_lease_record_lands_only_on_the_live_attempt_and_lease() {
            let db = jobs_db().await;
            let current = PresentedLease::new("current".into());
            insert_job(&db, Some(current.sha256())).await;
            let row = Entity::find_by_id("job").one(&db).await.unwrap().unwrap();
            let bound = |attempt, hash: &str| BoundAttempt {
                row: row.clone(),
                attempt,
                lease_sha256: Some(hash.to_owned()),
            };
            for stale in [bound(1, &current.sha256()), bound(2, &token_sha256("old"))] {
                let err = record_lease_refs(&db, &stale, "d", Some("v"))
                    .await
                    .unwrap_err();
                assert_eq!(
                    err.downcast_ref::<AttemptError>(),
                    Some(&AttemptError::Superseded)
                );
            }
            let read = || async { Entity::find_by_id("job").one(&db).await.unwrap().unwrap() };
            assert_eq!(read().await.metadata, "{}");

            record_lease_refs(&db, &bound(2, &current.sha256()), "d", Some("v"))
                .await
                .unwrap();
            let metadata = read().await.metadata;
            assert_eq!(
                recorded_lease(&metadata, LEASE_REFS_KEY, 2).as_deref(),
                Some("d")
            );
            assert_eq!(
                recorded_lease(&metadata, LEASE_VALUES_KEY, 2).as_deref(),
                Some("v")
            );
            assert_eq!(recorded_lease(&metadata, LEASE_REFS_KEY, 3), None);

            record_lease_refs(&db, &bound(2, &current.sha256()), "e", None)
                .await
                .unwrap();
            let metadata = read().await.metadata;
            assert_eq!(
                recorded_lease(&metadata, LEASE_REFS_KEY, 2).as_deref(),
                Some("e")
            );
            assert_eq!(recorded_lease(&metadata, LEASE_VALUES_KEY, 2), None);
        }

        #[test]
        fn a_lease_record_from_before_the_attempt_key_counts_for_any_attempt() {
            let legacy = r#"{"lease_refs":"d","lease_values":"v"}"#;
            assert_eq!(
                recorded_lease(legacy, LEASE_REFS_KEY, 3).as_deref(),
                Some("d")
            );
            assert_eq!(
                recorded_lease(legacy, LEASE_VALUES_KEY, 1).as_deref(),
                Some("v")
            );
            let stamped = r#"{"lease_refs":"d","lease_attempt":2}"#;
            assert_eq!(recorded_lease(stamped, LEASE_REFS_KEY, 3), None);
            assert_eq!(recorded_lease("{}", LEASE_REFS_KEY, 3), None);
        }

        #[tokio::test]
        async fn only_a_dispatched_runner_stamped_without_the_ingest_token_may_lease_a_ref() {
            let db = jobs_db().await;
            let current = token_sha256("current");
            let mut job = insert_job(&db, Some(current.clone())).await;
            job.lease_issuer = Set(Some(
                synthetics_jobs::LeaseIssuer::Dispatcher.as_str().into(),
            ));
            job.update(&db).await.unwrap();
            let read = || async { Entity::find_by_id("job").one(&db).await.unwrap().unwrap() };
            assert!(runner_holds_ingest_token(&read().await));

            let leased = synthetics_jobs::get_by_id(&db, "job")
                .await
                .unwrap()
                .unwrap();
            let stale = record_ingest_withheld(&db, &leased, Some(&token_sha256("old"))).await;
            assert!(stale.is_err(), "another lease's stamp lands nowhere");
            record_ingest_withheld(&db, &leased, Some(&current))
                .await
                .unwrap();
            let mut row = read().await;
            assert!(!runner_holds_ingest_token(&row));
            row.dispatch_attempts += 1;
            assert!(
                runner_holds_ingest_token(&row),
                "a stamp covers one attempt"
            );
            row.lease_issuer = Some(synthetics_jobs::LeaseIssuer::Agent.as_str().into());
            assert!(
                !runner_holds_ingest_token(&row),
                "an agent gets its ingest token only from resolve"
            );
        }

        #[tokio::test]
        async fn tokenless_completion_accepts_a_legacy_claim() {
            let db = jobs_db().await;
            insert_job(&db, None).await;
            let run = complete_attempt(
                &db,
                "job",
                4,
                None,
                NOW,
                None,
                CompletionProof::Tokenless(2),
            )
            .await
            .unwrap();
            assert_eq!(run.as_deref(), Some("run"));
        }

        #[tokio::test]
        async fn leased_upload_matches_only_its_execution_attempt_and_filename() {
            let db = jobs_db().await;
            let token = PresentedLease::new("current".into());
            let mut job = insert_job(&db, Some(token.sha256())).await;
            job.browser_devices = Set(Some(BROWSER_DEVICES.into()));
            job.update(&db).await.unwrap();
            let lease = JobCaller::Lease(principal(&token));
            let probe = JobCaller::Probe {
                org: "org".into(),
                location: None,
            };
            let key = "synthetics/org/check/1970/01/01/run/E/d2/file";
            for (caller, presented) in [(&lease, None), (&probe, Some(&token))] {
                assert_eq!(
                    authorize_upload_in(&db, caller, presented, key, NOW)
                        .await
                        .map(|row| row.id),
                    Ok("job".to_owned())
                );
            }
            for wrong in [
                key.replace("/d2/", "/d1/"),
                key.replace("/d2/", "/"),
                key.replace("/01/01/", "/01/02/"),
                key.trim_end_matches("file").to_owned(),
                key.replace("file", "nested/file"),
            ] {
                assert_eq!(
                    authorize_upload_in(&db, &lease, None, &wrong, NOW).await,
                    Err(AttemptError::KeyOutsideAttempt)
                );
            }
            for missing in [
                key.replace("/E/", "/J/"),
                key.replace("/run/", "/elsewhere/"),
            ] {
                assert_eq!(
                    authorize_upload_in(&db, &lease, None, &missing, NOW).await,
                    Err(AttemptError::NotFound)
                );
            }
            for malformed in [
                key.replace("file", "../file"),
                key.replace("file", "a//file"),
                key.replace("file", "a\\file"),
                key.replace("/org/", "/other/"),
            ] {
                assert!(matches!(
                    authorize_upload_in(&db, &probe, Some(&token), &malformed, NOW).await,
                    Err(AttemptError::BadRequest(_))
                ));
            }
        }

        #[tokio::test]
        async fn tokenless_upload_requires_a_legacy_claim_even_after_completion() {
            let db = jobs_db().await;
            let mut job = insert_job(&db, Some(token_sha256("current"))).await;
            let probe = JobCaller::Probe {
                org: "org".into(),
                location: None,
            };
            let key = "synthetics/org/check/1970/01/01/run/job/file";
            let upload = || authorize_upload_in(&db, &probe, None, key, NOW);
            assert_eq!(upload().await.err(), Some(AttemptError::LeaseRequired));
            job.status = Set(3);
            let mut job: ActiveModel = job.update(&db).await.unwrap().into();
            assert_eq!(upload().await.err(), Some(AttemptError::LeaseRequired));
            job.lease_token_sha256 = Set(None);
            job.update(&db).await.unwrap();
            assert!(upload().await.is_ok());
        }

        #[test]
        fn debug_redacts_lease_credentials() {
            let token = PresentedLease::new("private-lease-token".into());
            assert_eq!(format!("{token:?}"), "PresentedLease(..)");
            let debug = format!("{:?}", principal(&token));
            assert!(!debug.contains(token.expose()));
            assert!(!debug.contains(&token.sha256()));
        }

        #[tokio::test]
        async fn dispatcher_is_bound_to_one_live_attempt() {
            let db = jobs_db().await;
            let token = PresentedLease::new("dispatcher-token".into());
            let mut row = insert_job(&db, Some(token.sha256())).await;
            let caller = JobCaller::Lease(principal(&token));
            let bind = |job, now| bind_attempt(&db, &caller, None, job, now, Tokenless::Allow);
            let bound = bind("job", NOW).await.unwrap();
            assert_eq!(bound.row.id, "job");
            assert_eq!(bound.attempt, 2);
            assert_eq!(bound.lease_sha256, Some(token.sha256()));
            assert_eq!(
                bind("missing", NOW).await.err(),
                Some(AttemptError::OtherJob)
            );
            assert_eq!(
                bind("job", NOW + 1).await.err(),
                Some(AttemptError::Superseded)
            );

            row.dispatch_attempts = Set(3);
            row.lease_token_sha256 = Set(Some(PresentedLease::new("new-token".into()).sha256()));
            row.update(&db).await.unwrap();
            assert_eq!(bind("job", NOW).await.err(), Some(AttemptError::Superseded));
        }

        #[tokio::test]
        async fn probe_proof_and_tokenless_policy_follow_the_stored_lease() {
            let db = jobs_db().await;
            let token = PresentedLease::new("agent-token".into());
            let mut row = insert_job(&db, Some(token.sha256())).await;
            let probe = JobCaller::Probe {
                org: "org".into(),
                location: None,
            };
            let bind = |proof, policy| bind_attempt(&db, &probe, proof, "job", NOW, policy);
            let valid = bind(Some(&token), Tokenless::RefuseLeased).await.unwrap();
            assert_eq!(valid.attempt, 2);
            assert_eq!(valid.lease_sha256, Some(token.sha256()));
            let wrong = PresentedLease::new("wrong-token".into());
            assert_eq!(
                bind(Some(&wrong), Tokenless::Allow).await.err(),
                Some(AttemptError::Superseded)
            );
            let tokenless = bind(None, Tokenless::Allow).await.unwrap();
            assert_eq!(tokenless.attempt, 2);
            assert_eq!(tokenless.lease_sha256, None);
            assert_eq!(
                bind(None, Tokenless::RefuseLeased).await.err(),
                Some(AttemptError::LeaseRequired)
            );

            row.lease_token_sha256 = Set(None);
            row.update(&db).await.unwrap();
            assert_eq!(
                bind(None, Tokenless::RefuseLeased)
                    .await
                    .unwrap()
                    .lease_sha256,
                None
            );
        }

        #[tokio::test]
        async fn probe_must_own_an_existing_job() {
            let db = jobs_db().await;
            insert_job(&db, None).await;
            let caller = JobCaller::Probe {
                org: "other".into(),
                location: None,
            };
            let bind = |job| bind_attempt(&db, &caller, None, job, NOW, Tokenless::Allow);
            assert_eq!(bind("job").await.err(), Some(AttemptError::NotFound));
            assert_eq!(bind("missing").await.err(), Some(AttemptError::NotFound));
        }

        #[tokio::test]
        async fn a_token_bound_to_another_location_cannot_bind_the_job() {
            let db = jobs_db().await;
            insert_job(&db, None).await;
            let probe = |location: &str| JobCaller::Probe {
                org: "org".into(),
                location: Some(location.into()),
            };
            let other = probe("elsewhere");
            let own = probe("test");
            let bind = |caller| bind_attempt(&db, caller, None, "job", NOW, Tokenless::Allow);
            assert_eq!(bind(&other).await.err(), Some(AttemptError::NotFound));
            assert!(bind(&own).await.is_ok());
        }
    }

    use config::meta::synthetics::{SyntheticCookie, SyntheticVariable};

    use super::*;
    use crate::service::{decrypt_secret, encrypt_secret};

    /// The minimum an ack has ever had to carry. Everything else on
    /// `AckRequest` is `#[serde(default)]`, which is what makes rollback safe.
    fn old_probe_ack() -> serde_json::Value {
        serde_json::json!({
            "job_id": "2MNfNTxePfZ1pnY5gKVLkwsVRXv",
            "status": "up",
            "response_time_ms": 812.5,
            "attempts": 1
        })
    }

    /// **The rollback guarantee.** The probes gain these fields in two other
    /// repos on their own cadence, and an ack this server rejects is a check
    /// result thrown away. Absence must parse, and must parse to zero.
    #[test]
    fn an_old_probe_acks_without_the_billing_fields_and_is_still_accepted() {
        let req: AckRequest = serde_json::from_value(old_probe_ack())
            .expect("an ack from a probe built before these fields must still deserialize");

        assert_eq!(req.steps_executed, 0);
        assert_eq!(req.steps_defined, 0);
        assert_eq!(req.browser_ms, 0);
        // And the rest of the ack is untouched by the widening.
        assert_eq!(req.job_id, "2MNfNTxePfZ1pnY5gKVLkwsVRXv");
        assert_eq!(req.status, "up");
        assert_eq!(req.attempts, 1);
    }

    /// All three present, carried through unchanged. Executed above defined is
    /// the retry case — normal, and must not be sanitised on the way in.
    #[test]
    fn an_ack_carrying_all_three_billing_fields_deserializes_them() {
        let mut body = old_probe_ack();
        body["attempts"] = serde_json::json!(2);
        body["steps_executed"] = serde_json::json!(18);
        body["steps_defined"] = serde_json::json!(14);
        body["browser_ms"] = serde_json::json!(42_137_u64);

        let req: AckRequest = serde_json::from_value(body).unwrap();

        assert_eq!(req.steps_executed, 18);
        assert_eq!(req.steps_defined, 14);
        assert_eq!(req.browser_ms, 42_137);
    }

    /// The probe side of the wire. Field NAMES are the coupling: this struct and
    /// `AckRequest` are compiled from different repos, never checked together.
    #[derive(Serialize)]
    struct ProbeAck {
        job_id: String,
        status: String,
        attempts: i32,
        steps_executed: u32,
        steps_defined: u32,
        browser_ms: u64,
    }

    /// **The rename guard.** `#[serde(default)]` makes a mis-named field silent:
    /// it yields 0, indistinguishable from an old probe, so a rename on either
    /// side would zero the bill with no error anywhere. The keys are asserted as
    /// literal strings first — a `ProbeAck` renamed in step would round-trip and
    /// prove nothing — and only then round-tripped.
    #[test]
    fn the_billing_field_names_on_the_wire_are_pinned() {
        let sent = ProbeAck {
            job_id: "2MNfNTxePfZ1pnY5gKVLkwsVRXv".to_string(),
            status: "up".to_string(),
            attempts: 2,
            steps_executed: 18,
            steps_defined: 14,
            browser_ms: 42_137,
        };
        let wire = serde_json::to_value(&sent).unwrap();

        assert_eq!(
            wire["steps_executed"].as_u64(),
            Some(18),
            "wire name: steps_executed"
        );
        assert_eq!(
            wire["steps_defined"].as_u64(),
            Some(14),
            "wire name: steps_defined"
        );
        assert_eq!(
            wire["browser_ms"].as_u64(),
            Some(42_137),
            "wire name: browser_ms"
        );

        let back: AckRequest = serde_json::from_value(wire).unwrap();
        assert_eq!(back.steps_executed, sent.steps_executed);
        assert_eq!(back.steps_defined, sent.steps_defined);
        assert_eq!(back.browser_ms, sent.browser_ms);
    }

    /// The failure the pin above exists to catch: camelCase does not fail — the
    /// ack is accepted and bills nothing, like a probe that executed no steps.
    #[test]
    fn a_misnamed_billing_field_silently_bills_zero() {
        let mut body = old_probe_ack();
        body["stepsExecuted"] = serde_json::json!(18);
        body["stepsDefined"] = serde_json::json!(14);
        body["browserMs"] = serde_json::json!(42_137_u64);

        let req: AckRequest = serde_json::from_value(body).unwrap();

        assert_eq!(req.steps_executed, 0);
        assert_eq!(req.steps_defined, 0);
        assert_eq!(req.browser_ms, 0);
    }

    // Step billing. Every guard is a pure function, so these need no database.
    #[test]
    fn a_misconfigured_run_neither_closes_nor_grows_a_gap() {
        use config::meta::synthetics::RunClass as C;
        let open = infra::table::synthetics_checks::AlertState {
            gap_since: 100,
            gap_runs: 3,
            gap_notified_at: 200,
            ..Default::default()
        };
        assert_eq!(gap_step(open, C::Misconfigured, false, 300), (None, open));
        let (resumed, closed) = gap_step(open, C::Up, false, 300);
        assert!(matches!(
            resumed,
            Some(crate::alerting::GapNotice::Resumed { .. })
        ));
        assert_eq!(closed.gap_since, 100, "only a delivery closes the gap");
        assert_eq!(closed.gap_resumed_at, 300);
    }

    #[test]
    fn a_swept_up_run_with_a_not_measured_location_still_resolves_its_alert() {
        use config::meta::synthetics::{RunClass as C, SyntheticStatus as S};
        assert!(!swept_run_keeps_its_warning(false, C::Up, S::Error.to_db()));
        assert!(!swept_run_keeps_its_warning(
            false,
            C::Up,
            S::Passed.to_db()
        ));
        assert!(swept_run_keeps_its_warning(
            false,
            C::Up,
            S::Warning.to_db()
        ));
        assert!(!swept_run_keeps_its_warning(
            true,
            C::Up,
            S::Warning.to_db()
        ));
    }

    #[test]
    fn a_confirm_run_alerts_on_its_merged_vote() {
        use config::meta::synthetics::RunClass as C;

        let classify = |class, flaky| {
            let (status, reason, source) = super::merged_alert_input(class, flaky);
            crate::alerting::classify(Some(status), 1, source, reason)
        };
        assert_eq!(classify(C::Up, true), A::Flaky);
        assert_eq!(classify(C::Up, false), A::Healthy);
        // A not measured location beside a confirmed pass must not page the owner.
        assert_eq!(classify(C::Up, false), A::Healthy);
        assert_eq!(classify(C::Down, false), A::Failing);
        assert_eq!(classify(C::Partial, false), A::Failing);
        assert_eq!(classify(C::NotMeasured, false), A::NotMeasured);
        assert_eq!(classify(C::Misconfigured, false), A::Failing);
    }

    #[test]
    fn only_a_scheduled_target_failure_gets_a_confirm_job() {
        let want = |status, source: &str, reason, probe, run, on, confirm| {
            super::wants_confirm_job(status, source, reason, probe, run, on, confirm)
        };
        assert!(want(3, "", None, "scheduled", "schedule", true, false));
        assert!(want(
            3,
            "probe",
            None,
            "scheduled",
            "gap_retry",
            true,
            false
        ));
        assert!(
            !want(1, "", None, "scheduled", "schedule", true, false),
            "a pass"
        );
        assert!(
            !want(4, "", None, "scheduled", "schedule", true, false),
            "an error"
        );
        assert!(
            !want(3, "", None, "manual", "schedule", true, false),
            "a manual run"
        );
        assert!(
            !want(3, "", None, "scheduled", "schedule", false, false),
            "setting off"
        );
        assert!(
            !want(3, "", None, "scheduled", "schedule", true, true),
            "a confirm job"
        );
        assert!(!want(
            3,
            "config",
            None,
            "scheduled",
            "schedule",
            true,
            false
        ));
        assert!(!want(
            3,
            "control_plane",
            None,
            "scheduled",
            "schedule",
            true,
            false
        ));
    }

    #[cfg(feature = "cloud")]
    mod billing {
        use config::meta::{
            self_reporting::usage::{UsageData, UsageEvent},
            stream::StreamType,
        };
        use infra::table::synthetics_jobs::LeasedRow;

        use crate::job_api::{
            AckRequest, AlertDecision,
            billing::{
                BillingFlags, BillingInputs, Venue, events_for_ack, frozen_combos, inputs_from,
                resolve_billable,
            },
            stale_lease_response,
        };

        /// 2026-08-25T13:47:11Z, so the derived hour fields are checkable literals.
        const NOW_US: i64 = 1_787_665_631_000_000;

        /// As deployed once the operator flips the switch: emit live, clamp on.
        const LIVE: BillingFlags = BillingFlags {
            clamp_enabled: true,
        };

        /// A clean browser ack on a public location. `steps_configured` is per
        /// combo; `combos` is the fan-out inside this one job.
        fn browser(
            configured: i32,
            combos: u32,
            retries: i32,
            executed: u32,
        ) -> BillingInputs<'static> {
            BillingInputs {
                org_id: "acme",
                job_id: "2MNfNTxePfZ1pnY5gKVLkwsVRXv",
                synthetics_id: "chk_1",
                venue: Venue::Public,
                error_source: "",
                steps_executed: executed,
                steps_defined: 0,
                browser_ms: 0,
                steps_configured: configured,
                combos: Some(combos),
                retries,
                now_us: NOW_US,
                region: None,
                confirm: false,
            }
        }

        /// A protocol ack: no `browser_devices` column, one step per attempt.
        fn protocol(retries: i32, executed: u32) -> BillingInputs<'static> {
            BillingInputs {
                combos: None,
                steps_configured: 1,
                retries,
                steps_executed: executed,
                ..browser(1, 1, retries, executed)
            }
        }

        fn size_for(events: &[UsageData], event: UsageEvent) -> Option<f64> {
            let mut matching = events.iter().filter(|e| e.event == event);
            let first = matching.next()?.size;
            assert!(
                matching.next().is_none(),
                "{event} must appear at most once per ack"
            );
            Some(first)
        }

        /// Whichever billable step event the ack emitted — the check type picks it.
        fn billed(events: &[UsageData]) -> Option<f64> {
            size_for(events, UsageEvent::SyntheticsBrowserSteps)
                .or_else(|| size_for(events, UsageEvent::SyntheticsProtocolSteps))
        }

        /// The step rows, and only those — the rows the metering split buckets.
        fn step_events(events: &[UsageData]) -> Vec<&UsageData> {
            events
                .iter()
                .filter(|e| {
                    matches!(
                        e.event,
                        UsageEvent::SyntheticsBrowserSteps | UsageEvent::SyntheticsProtocolSteps
                    )
                })
                .collect()
        }

        fn defined(events: &[UsageData]) -> Option<f64> {
            size_for(events, UsageEvent::_SyntheticsStepsDefined)
        }

        #[test]
        fn t1_protocol_check_one_attempt_bills_one_step() {
            let events = events_for_ack(LIVE, protocol(0, 1));
            assert_eq!(billed(&events), Some(1.0));
        }

        #[test]
        fn t2_browser_fourteen_steps_one_combo_no_retry() {
            let events = events_for_ack(LIVE, browser(14, 1, 0, 14));
            assert_eq!(billed(&events), Some(14.0));
            assert_eq!(defined(&events), Some(14.0));
        }

        /// 14 steps × 2 combos × 3 locations = 84. Combos are sequential INSIDE
        /// one job, so one ack carries all of a location's combos: 28; locations
        /// are separate jobs, so the 84 is a sum over three acks.
        ///
        /// ⚠ This is the case that decides whether the clamp ceiling includes the
        /// combo factor. A ceiling of `configured × (retries + 1)` is 14 here: it
        /// would clamp 28 down to 14 and under-bill by the fan-out factor. The
        /// ceiling must use `configured × combos`, the same product as "defined".
        #[test]
        fn t3_browser_fourteen_steps_two_combos_three_locations_sums_to_84() {
            let per_location = events_for_ack(LIVE, browser(14, 2, 0, 28));
            assert_eq!(
                billed(&per_location),
                Some(28.0),
                "one location, two combos"
            );
            assert_eq!(defined(&per_location), Some(28.0));

            let total: f64 = (0..3)
                .map(|_| billed(&events_for_ack(LIVE, browser(14, 2, 0, 28))).unwrap())
                .sum();
            assert_eq!(total, 84.0, "3 locations × 2 combos × 14 steps");
        }

        #[test]
        fn e21_twelve_combos_bill_twelve_times_the_steps_in_one_ack() {
            let events = events_for_ack(LIVE, browser(14, 12, 0, 168));
            assert_eq!(billed(&events), Some(168.0));
        }

        #[test]
        fn t9_protocol_three_attempts_bills_three_steps() {
            // `attempts = 3` is `retries = 2`.
            let events = events_for_ack(LIVE, protocol(2, 3));
            assert_eq!(billed(&events), Some(3.0));
        }

        #[test]
        fn e1_e2_e3_partial_and_retried_runs_bill_what_executed() {
            // Fails at step 4 of 14, no retry.
            let events = events_for_ack(LIVE, browser(14, 1, 0, 4));
            assert_eq!(billed(&events), Some(4.0));
            assert_eq!(defined(&events), Some(14.0), "defined is still the journey");

            // Fails at 4, retry completes 14: 18 cumulative, ceiling 28.
            let events = events_for_ack(LIVE, browser(14, 1, 1, 18));
            assert_eq!(billed(&events), Some(18.0));

            // Fails at step 1: the one step that ran.
            let events = events_for_ack(LIVE, browser(14, 1, 0, 1));
            assert_eq!(billed(&events), Some(1.0));
        }

        #[test]
        fn t10_a_report_above_the_ceiling_is_clamped() {
            // ceiling = 14 × 1 × (0 + 1) = 14
            let events = events_for_ack(LIVE, browser(14, 1, 0, 9_999));
            assert_eq!(billed(&events), Some(14.0));
        }

        /// Exactly at the ceiling is not clamped; one above is. An off-by-one
        /// here silently over- or under-bills every retried run.
        #[test]
        fn t10_the_clamp_boundary_is_inclusive_of_the_ceiling() {
            // ceiling = 14 × 2 combos × (1 retry + 1) = 56
            assert_eq!(
                billed(&events_for_ack(LIVE, browser(14, 2, 1, 56))),
                Some(56.0)
            );
            assert_eq!(
                billed(&events_for_ack(LIVE, browser(14, 2, 1, 57))),
                Some(56.0)
            );
        }

        #[test]
        fn the_clamp_can_be_disabled_at_runtime() {
            let flags = BillingFlags {
                clamp_enabled: false,
            };
            assert_eq!(
                billed(&events_for_ack(flags, browser(14, 1, 0, 9_999))),
                Some(9_999.0)
            );
            // And it changes nothing when nothing was over the ceiling.
            assert_eq!(
                billed(&events_for_ack(flags, browser(14, 1, 0, 14))),
                Some(14.0)
            );
        }

        #[test]
        fn t11_zero_from_an_old_browser_probe_falls_back_to_the_frozen_definition() {
            assert_eq!(
                billed(&events_for_ack(LIVE, browser(14, 1, 0, 0))),
                Some(14.0)
            );
            assert_eq!(
                billed(&events_for_ack(LIVE, browser(14, 2, 0, 0))),
                Some(28.0),
                "the fallback is the whole definition, combos included"
            );
        }

        #[test]
        fn t12_zero_from_an_old_protocol_probe_falls_back_to_one() {
            assert_eq!(billed(&events_for_ack(LIVE, protocol(0, 0))), Some(1.0));
            assert_eq!(
                billed(&events_for_ack(LIVE, protocol(2, 0))),
                Some(1.0),
                "retries must not inflate a fallback"
            );
        }

        #[test]
        fn f9_no_billable_ack_ever_bills_zero_steps() {
            for configured in [1, 5, 14, 50] {
                for combos in [1_u32, 2, 12] {
                    for retries in [0, 1, 3] {
                        for executed in [0_u32, 1, 14, 1_000_000] {
                            let events = events_for_ack(
                                LIVE,
                                browser(configured, combos, retries, executed),
                            );
                            let size = billed(&events).expect("a public ack must bill");
                            assert!(
                                size >= 1.0,
                                "configured={configured} combos={combos} retries={retries} \
                                 executed={executed} billed {size}"
                            );
                        }
                    }
                }
            }
        }

        /// The journey was edited 14 → 8 in flight. The ceiling uses the FROZEN
        /// count; `retries` comes from the LIVE check. That asymmetry is a
        /// property of the WIRING, so this goes through `inputs_from`.
        #[test]
        fn t13_the_ceiling_uses_the_frozen_count_not_the_live_one() {
            // Enqueued when the journey defined 14 steps; edited to 8 since.
            let mut row = leased_row();
            row.steps_configured = 14;
            row.browser_devices = Some(one_combo());
            let req = probe_ack(14, 0);

            // A ceiling from the edited definition would clamp this to 8.
            let events = events_for_ack(
                LIVE,
                inputs_from(&row, &req, 0, Venue::Public, NOW_US, None),
            );
            assert_eq!(billed(&events), Some(14.0));
        }

        /// The other half: `retries` moves the ceiling and comes from the caller.
        #[test]
        fn the_live_retry_count_moves_the_ceiling_and_the_frozen_row_does_not_carry_it() {
            let mut row = leased_row();
            row.steps_configured = 8;
            row.browser_devices = Some(one_combo());
            let req = probe_ack(16, 0);

            // retries = 1 ⇒ ceiling 8 × (1 + 1) = 16.
            let events = events_for_ack(
                LIVE,
                inputs_from(&row, &req, 1, Venue::Public, NOW_US, None),
            );
            assert_eq!(billed(&events), Some(16.0));

            // retries = 0 ⇒ ceiling 8, and the same ack clamps.
            let events = events_for_ack(
                LIVE,
                inputs_from(&row, &req, 0, Venue::Public, NOW_US, None),
            );
            assert_eq!(billed(&events), Some(8.0));
        }

        /// `inputs_from` reads each value from exactly one place: the frozen row,
        /// the probe's request, or the caller. Mixing them up is what the
        /// frozen/live asymmetry prevents, and no arithmetic test can see it.
        #[test]
        fn inputs_from_takes_the_frozen_values_from_the_row_and_the_reported_ones_from_the_request()
        {
            let mut row = leased_row();
            row.org_id = "acme".to_string();
            row.id = "job_7".to_string();
            row.synthetics_id = "chk_7".to_string();
            row.steps_configured = 14;
            row.browser_devices = Some(two_combos());

            let mut req = probe_ack(18, 14);
            req.browser_ms = 42_137;
            req.error_source = "probe".to_string();

            let i = inputs_from(&row, &req, 3, Venue::Public, NOW_US, Some("eu-1".into()));

            // From the FROZEN row.
            assert_eq!(i.steps_configured, 14);
            assert_eq!(i.combos, Some(2));
            assert_eq!(i.org_id, "acme");
            assert_eq!(i.job_id, "job_7");
            assert_eq!(i.synthetics_id, "chk_7");
            // From the probe's REQUEST.
            assert_eq!(i.steps_executed, 18);
            assert_eq!(i.steps_defined, 14);
            assert_eq!(i.browser_ms, 42_137);
            assert_eq!(i.error_source, "probe");
            // From the CALLER — the live check.
            assert_eq!(i.retries, 3);
            assert_eq!(i.venue, Venue::Public);
            assert_eq!(i.now_us, NOW_US);
            assert_eq!(i.region.as_deref(), Some("eu-1"));
        }

        #[test]
        fn inputs_from_reads_a_protocol_job_as_having_no_combos() {
            let mut row = leased_row();
            row.browser_devices = None;
            row.steps_configured = 1;
            let req = probe_ack(0, 0);

            let events = events_for_ack(
                LIVE,
                inputs_from(&row, &req, 0, Venue::Public, NOW_US, None),
            );
            assert_eq!(billed(&events), Some(1.0));
        }

        /// Exactly-once: `ack_complete` returned `None`, so no usage events.
        #[test]
        fn t14_a_duplicate_ack_emits_nothing() {
            let resp = stale_lease_response(
                "2MNfNTxePfZ1pnY5gKVLkwsVRXv".to_string(),
                "scheduled".to_string(),
                leased_row(),
            );
            assert!(resp.usage_events.is_empty());
            // …and it still touches no run accounting.
            assert!(!resp.run_complete);
            assert_eq!(resp.job_count, 0);
            assert_eq!(resp.alert, AlertDecision::Silent);
        }

        #[test]
        fn t15_a_late_ack_from_an_evicted_holder_emits_nothing() {
            let resp = stale_lease_response(
                "2MNfNTxePfZ1pnY5gKVLkwsVRXv".to_string(),
                "scheduled".to_string(),
                leased_row(),
            );
            assert!(resp.usage_events.is_empty());
        }

        /// The job waited behind other jobs past its own `valid_until` and was
        /// never executed. Our scheduling lag, not the customer's work.
        #[test]
        fn t16_a_queue_error_emits_nothing() {
            let events = events_for_ack(
                LIVE,
                BillingInputs {
                    error_source: "queue",
                    ..browser(14, 1, 0, 0)
                },
            );
            assert!(events.is_empty());

            // Even if a probe somehow reported real steps alongside it.
            let events = events_for_ack(
                LIVE,
                BillingInputs {
                    error_source: "queue",
                    ..browser(14, 1, 0, 14)
                },
            );
            assert!(events.is_empty());
        }

        #[test]
        fn a_config_errored_ack_bills_nothing_and_does_not_take_the_zero_fallback() {
            let mut i = browser(16, 1, 0, 0);
            i.error_source = crate::alerting::ERROR_SOURCE_CONFIG;
            assert!(events_for_ack(LIVE, i).is_empty());
        }

        #[test]
        fn a_control_plane_errored_ack_bills_nothing() {
            let mut i = browser(14, 1, 0, 14);
            i.error_source = crate::alerting::ERROR_SOURCE_CONTROL_PLANE;
            assert!(events_for_ack(LIVE, i).is_empty());
        }

        #[test]
        fn t17_a_private_venue_emits_nothing() {
            let events = events_for_ack(
                LIVE,
                BillingInputs {
                    venue: Venue::Private,
                    ..browser(14, 1, 0, 14)
                },
            );
            assert!(events.is_empty());
        }

        /// The failure direction: a venue we could not resolve — registry read
        /// failed, or no row — bills nothing. Only a positively-public row bills.
        #[test]
        fn an_unresolved_venue_emits_nothing() {
            let events = events_for_ack(
                LIVE,
                BillingInputs {
                    venue: Venue::Unresolved,
                    ..browser(14, 1, 0, 14)
                },
            );
            assert!(events.is_empty());
        }

        #[test]
        fn a_confirm_job_is_not_billed() {
            let events = events_for_ack(
                LIVE,
                BillingInputs {
                    confirm: true,
                    ..browser(14, 1, 0, 14)
                },
            );
            assert!(events.is_empty());
            let mut row = leased_row();
            row.metadata = r#"{"confirm_of":"job-1"}"#.to_string();
            assert!(super::super::is_confirm_job(&row));
            assert!(!super::super::is_confirm_job(&leased_row()));
        }

        /// A Lambda invoke failure DOES bill — the invocation cost us money.
        /// Only `"queue"` is exempt; `"dispatch"` and `"probe"` are not.
        #[test]
        fn t18_a_lambda_invoke_failure_still_bills() {
            for source in ["dispatch", "probe"] {
                let events = events_for_ack(
                    LIVE,
                    BillingInputs {
                        error_source: source,
                        ..browser(14, 1, 0, 3)
                    },
                );
                assert_eq!(
                    billed(&events),
                    Some(3.0),
                    "error_source={source} must still bill"
                );
            }
        }

        #[test]
        fn t19_every_billable_ack_carries_steps_defined() {
            for (configured, combos, retries, executed) in [
                (14, 1, 0, 14),
                (14, 2, 1, 3),
                (1, 1, 0, 0),
                (50, 12, 3, 99_999),
            ] {
                let events = events_for_ack(LIVE, browser(configured, combos, retries, executed));
                assert!(billed(&events).is_some());
                assert!(
                    defined(&events).is_some(),
                    "no _SyntheticsStepsDefined for ({configured}, {combos}, {retries}, {executed})"
                );
            }
        }

        /// Reports what the PROBE says the journey defined, falling back to the
        /// frozen definition only for a probe too old to say. Never clamped.
        #[test]
        fn steps_defined_prefers_the_probe_and_is_never_clamped() {
            let events = events_for_ack(
                LIVE,
                BillingInputs {
                    steps_defined: 8,
                    ..browser(14, 1, 0, 8)
                },
            );
            assert_eq!(defined(&events), Some(8.0), "the probe's own number");

            // Absurdly large, and still not clamped: it is not billed.
            let events = events_for_ack(
                LIVE,
                BillingInputs {
                    steps_defined: 4_000,
                    ..browser(14, 1, 0, 14)
                },
            );
            assert_eq!(defined(&events), Some(4_000.0));
            assert_eq!(billed(&events), Some(14.0), "…while the BILLED count is");
        }

        #[test]
        fn t21_an_ack_emits_the_step_row_the_defined_row_and_the_duration_row() {
            let events = events_for_ack(
                LIVE,
                BillingInputs {
                    browser_ms: 42_137,
                    ..browser(14, 1, 0, 14)
                },
            );
            let names: Vec<String> = events.iter().map(|e| e.event.to_string()).collect();
            assert_eq!(
                names,
                vec![
                    "SyntheticsBrowserSteps".to_string(),
                    "_SyntheticsStepsDefined".to_string(),
                    "_SyntheticsBrowserMs".to_string(),
                ]
            );
        }

        /// The metering split keys on `stream_name`, so the one step row must carry the check id.
        #[test]
        fn ack_emits_one_neutral_step_event_with_the_check_id() {
            for (i, expected) in [
                (browser(14, 1, 0, 14), UsageEvent::SyntheticsBrowserSteps),
                (protocol(0, 1), UsageEvent::SyntheticsProtocolSteps),
            ] {
                let synthetics_id = i.synthetics_id.to_string();

                let events = events_for_ack(LIVE, i);
                let steps = step_events(&events);

                assert_eq!(steps.len(), 1, "exactly one step event per ack");
                assert_eq!(steps[0].event, expected, "the event follows is_browser");
                assert_eq!(steps[0].stream_name, synthetics_id);
            }
        }

        #[test]
        fn browser_ms_is_emitted_only_when_there_is_a_duration() {
            let events = events_for_ack(
                LIVE,
                BillingInputs {
                    browser_ms: 42_137,
                    ..browser(14, 1, 0, 14)
                },
            );
            assert_eq!(
                size_for(&events, UsageEvent::_SyntheticsBrowserMs),
                Some(42_137.0)
            );

            let events = events_for_ack(LIVE, protocol(0, 1));
            assert_eq!(size_for(&events, UsageEvent::_SyntheticsBrowserMs), None);
        }

        /// `ingest_usages` sums only `size` and `num_records`; `response_time` is
        /// AVERAGED and `request_body` keeps the FIRST row of the bucket. So a
        /// per-run count must travel in `size` and nowhere else.
        #[test]
        fn t20_no_per_run_count_travels_outside_size() {
            let events = events_for_ack(
                LIVE,
                BillingInputs {
                    browser_ms: 42_137,
                    steps_defined: 14,
                    // retries = 1 ⇒ ceiling 28, so the 18 is not clamped here.
                    ..browser(14, 1, 1, 18)
                },
            );
            assert_eq!(events.len(), 3);
            for e in &events {
                assert_eq!(e.request_body, "", "request_body keeps only the FIRST row");
                assert_eq!(
                    e.response_time, 0.0,
                    "response_time is averaged, not summed"
                );
                assert_eq!(e.num_records, 1, "sums to the acks in this row's bucket");
            }
            // And every number that must survive summation is in `size`.
            assert_eq!(billed(&events), Some(18.0));
            assert_eq!(defined(&events), Some(14.0));
            assert_eq!(
                size_for(&events, UsageEvent::_SyntheticsBrowserMs),
                Some(42_137.0)
            );
        }

        #[test]
        fn the_usage_row_is_shaped_for_the_metering_pipeline() {
            let events = events_for_ack(
                LIVE,
                BillingInputs {
                    browser_ms: 5,
                    region: Some("us-west-2".to_string()),
                    ..browser(14, 1, 0, 14)
                },
            );
            for e in &events {
                assert_eq!(e.org_id, "acme", "the metering loop groups by org_id");
                assert_eq!(e._timestamp, NOW_US);
                assert_eq!(e.year, 2026);
                assert_eq!(e.month, 8);
                assert_eq!(e.day, 25);
                assert_eq!(e.hour, 13);
                assert_eq!(e.event_time_hour, "2026082513");
                assert_eq!(e.stream_type, StreamType::Logs);
                assert_eq!(e.user_email, "", "a probe acked, not a user");
                assert_eq!(e.dropped_records, 0);
                assert!(!e.is_partial);
                assert_eq!(e.region.as_deref(), Some("us-west-2"));
                assert!(e.trace_id.is_none());
                assert!(e.search_type.is_none());
                assert!(e.dashboard_info.is_none());
                let expected = match e.event {
                    UsageEvent::SyntheticsBrowserSteps | UsageEvent::SyntheticsProtocolSteps => {
                        "chk_1"
                    }
                    // Blank so these keep collapsing per org: `stream_name` is in `GroupKey`.
                    _ => "",
                };
                assert_eq!(
                    e.stream_name, expected,
                    "{} carries the wrong stream_name",
                    e.event
                );
            }
            // `unit` mirrors `MeteringEventName::unit()` — never "MB".
            for e in &events {
                let expected = match e.event {
                    UsageEvent::_SyntheticsBrowserMs => "ms",
                    _ => "steps",
                };
                assert_eq!(e.unit, expected, "{} carries the wrong unit", e.event);
                assert_ne!(e.unit, "MB");
            }
        }

        /// All four rows of one ack share a `GroupKey` hour, so an ack that lands
        /// either side of an hour boundary cannot split itself across two.
        #[test]
        fn all_rows_of_one_ack_share_one_timestamp() {
            let events = events_for_ack(
                LIVE,
                BillingInputs {
                    browser_ms: 5,
                    ..browser(14, 1, 0, 14)
                },
            );
            let first = &events[0];
            for e in &events {
                assert_eq!(e._timestamp, first._timestamp);
                assert_eq!(e.event_time_hour, first.event_time_hour);
                assert_eq!(
                    (e.year, e.month, e.day, e.hour),
                    (first.year, first.month, first.day, first.hour)
                );
            }
        }

        /// No input can overflow, panic, or produce a negative or zero ceiling —
        /// the cast is at the clamp site and every combining op saturates.
        #[test]
        fn the_clamp_arithmetic_cannot_overflow_or_go_negative() {
            let extremes = [
                // (steps_configured, combos, retries, executed)
                (i32::MAX, u32::MAX, i32::MAX, u32::MAX),
                (i32::MAX, 1, 0, u32::MAX),
                (1, u32::MAX, i32::MAX, 1),
                // Impossible at the source (NOT NULL, floored at 1) — asserted so
                // a corrupt row can only floor UP, never to a zero ceiling.
                (0, 1, 0, 14),
                (-1, 1, 0, 14),
                (i32::MIN, 1, i32::MIN, 14),
            ];
            for (configured, combos, retries, executed) in extremes {
                let events = events_for_ack(LIVE, browser(configured, combos, retries, executed));
                let size = billed(&events).expect("a public ack must bill");
                assert!(
                    size >= 1.0 && size.is_finite(),
                    "({configured}, {combos}, {retries}, {executed}) billed {size}"
                );
            }
        }

        #[test]
        fn frozen_combos_reads_the_fan_out_off_the_job_row() {
            assert_eq!(frozen_combos(None), None, "protocol: no column");
            assert_eq!(
                frozen_combos(Some(
                    r#"[{"execution_id":"a","engine":"chromium","device":"desktop"}]"#
                )),
                Some(1)
            );
            assert_eq!(
                frozen_combos(Some(
                    r#"[{"execution_id":"a","engine":"chromium","device":"desktop"},
                        {"execution_id":"b","engine":"webkit","device":"mobile"}]"#
                )),
                Some(2)
            );
            // Present but unreadable or empty is still "browser", floored to 1.
            assert_eq!(frozen_combos(Some("[]")), Some(1));
            assert_eq!(frozen_combos(Some("not json")), Some(1));
        }

        /// A protocol job's `browser_devices` is NULL, so the zero-fallback takes
        /// the protocol branch even when the frozen `steps_configured` is not 1.
        #[test]
        fn the_absent_browser_devices_column_is_what_makes_a_check_protocol() {
            let events = events_for_ack(
                LIVE,
                BillingInputs {
                    combos: None,
                    steps_configured: 14,
                    ..browser(14, 1, 0, 0)
                },
            );
            assert_eq!(billed(&events), Some(1.0), "protocol falls back to 1");
        }

        /// The usage rows ride back as DATA and must never reach the probe:
        /// dropping the `#[serde(skip)]` would ship an org's billing rows to it.
        #[test]
        fn the_usage_events_never_serialize_onto_the_probes_response() {
            let mut resp = stale_lease_response(
                "2MNfNTxePfZ1pnY5gKVLkwsVRXv".to_string(),
                "scheduled".to_string(),
                leased_row(),
            );
            resp.usage_events = events_for_ack(LIVE, browser(14, 1, 0, 14));
            assert!(!resp.usage_events.is_empty(), "precondition");

            let wire = serde_json::to_value(&resp).unwrap();
            let obj = wire.as_object().unwrap();
            assert!(!obj.contains_key("usage_events"));
            let text = wire.to_string();
            for leaked in [
                "usage_events",
                "SyntheticsBrowserSteps",
                "_SyntheticsStepsDefined",
            ] {
                assert!(!text.contains(leaked), "`{leaked}` leaked to the probe");
            }
        }

        #[test]
        fn an_ack_request_feeds_the_guards_directly() {
            let req: AckRequest = serde_json::from_value(serde_json::json!({
                "job_id": "2MNfNTxePfZ1pnY5gKVLkwsVRXv",
                "status": "down",
                "attempts": 2,
                "steps_executed": 18,
                "steps_defined": 14,
                "browser_ms": 42_137_u64,
            }))
            .unwrap();

            let events = events_for_ack(
                LIVE,
                BillingInputs {
                    steps_executed: req.steps_executed,
                    steps_defined: req.steps_defined,
                    browser_ms: req.browser_ms,
                    error_source: &req.error_source,
                    retries: req.attempts - 1,
                    ..browser(14, 1, 1, 0)
                },
            );
            assert_eq!(billed(&events), Some(18.0));
            assert_eq!(defined(&events), Some(14.0));
            assert_eq!(
                size_for(&events, UsageEvent::_SyntheticsBrowserMs),
                Some(42_137.0)
            );
        }

        /// The ack carries only counters, so a run that opened row 0 acks like one that did not.
        #[test]
        fn a_run_with_a_start_load_acks_the_same_counters_and_bills_the_same() {
            fn inputs<'a>(row: &'a LeasedRow, req: &'a AckRequest) -> BillingInputs<'a> {
                inputs_from(row, req, 0, Venue::Public, NOW_US, None)
            }
            // A `[click, assert]` journey: row 0 opened first, its load time on the clock.
            let mut opened = probe_ack(2, 2);
            opened.browser_ms = 9_150;
            // The same journey with a navigate first step: no row 0, so less wall time.
            let mut plain = probe_ack(2, 2);
            plain.browser_ms = 8_400;

            let row = LeasedRow {
                steps_configured: 2,
                browser_devices: Some(one_combo()),
                ..leased_row()
            };
            let with_row0 = resolve_billable(LIVE, &inputs(&row, &opened));
            assert_eq!(with_row0, resolve_billable(LIVE, &inputs(&row, &plain)));
            assert_eq!(
                with_row0.billable, 2,
                "the start load is never a billed step"
            );
            assert!(!with_row0.clamped);

            let opened_events = events_for_ack(LIVE, inputs(&row, &opened));
            let plain_events = events_for_ack(LIVE, inputs(&row, &plain));
            assert_eq!(billed(&opened_events), Some(2.0));
            assert_eq!(billed(&plain_events), Some(2.0));
            assert_eq!(defined(&opened_events), Some(2.0));
            assert_eq!(defined(&plain_events), Some(2.0));
            // The wall clock is the one thing a start load changes; it passes through untouched.
            assert_eq!(
                size_for(&opened_events, UsageEvent::_SyntheticsBrowserMs),
                Some(9_150.0)
            );
            assert_eq!(
                size_for(&plain_events, UsageEvent::_SyntheticsBrowserMs),
                Some(8_400.0)
            );
        }

        /// A zero definition is a zero clamp ceiling, which bills real work as nothing.
        #[test]
        fn the_frozen_definition_is_never_zero() {
            let definition = |configured: i32, combos: Option<u32>| {
                BillingInputs {
                    steps_configured: configured,
                    combos,
                    ..browser(configured, 1, 0, 0)
                }
                .frozen_definition()
            };
            assert_eq!(definition(14, Some(2)), 28);
            assert_eq!(definition(0, Some(2)), 2, "configured floors to 1");
            assert_eq!(definition(-7, None), 1, "a negative floors to 1");
            assert_eq!(definition(14, Some(0)), 14, "combos floor to 1");
            assert_eq!(definition(1, None), 1, "a protocol check");
        }

        #[test]
        fn the_frozen_definition_ignores_the_retry_multiplier() {
            let no_retry = BillingInputs {
                retries: 0,
                ..browser(14, 2, 0, 28)
            };
            let three_attempts = BillingInputs {
                retries: 2,
                ..browser(14, 2, 2, 28)
            };
            assert_eq!(no_retry.frozen_definition(), 28);
            assert_eq!(
                three_attempts.frozen_definition(),
                28,
                "the definition must not scale with retries — the clamp ceiling does, \
                 and they are different numbers",
            );
        }

        fn one_combo() -> String {
            r#"[{"execution_id":"a","engine":"chromium","device":"desktop"}]"#.to_string()
        }

        fn two_combos() -> String {
            r#"[{"execution_id":"a","engine":"chromium","device":"desktop"},
                {"execution_id":"b","engine":"webkit","device":"mobile"}]"#
                .to_string()
        }

        fn probe_ack(steps_executed: u32, steps_defined: u32) -> AckRequest {
            let mut req: AckRequest = serde_json::from_value(serde_json::json!({
                "job_id": "2MNfNTxePfZ1pnY5gKVLkwsVRXv",
                "status": "up",
                "attempts": 1,
            }))
            .unwrap();
            req.steps_executed = steps_executed;
            req.steps_defined = steps_defined;
            req
        }

        // The two guard counters, pinned as SOURCE rather than as deltas: both are
        // process-global `IntCounter`s that dozens of tests above move on other
        // threads, so an exact-delta test would pass alone and fail in the suite.
        // The needles are split so this test's own source does not match them.

        /// The runtime half: the counters really are wired to the globals the
        /// alerts query. Monotone, because other tests share them.
        #[test]
        fn the_guard_counters_really_move() {
            let clamp_before = config::metrics::SYNTHETICS_STEP_CLAMP_TOTAL.get();
            // 14 configured x 1 combo x (0 retries + 1) = ceiling 14; 20 reported.
            events_for_ack(LIVE, browser(14, 1, 0, 20));
            assert!(
                config::metrics::SYNTHETICS_STEP_CLAMP_TOTAL.get() > clamp_before,
                "a clamped ack did not move zo_synthetics_step_clamp_total",
            );

            let fallback_before = config::metrics::SYNTHETICS_STEP_ZERO_FALLBACK_TOTAL.get();
            events_for_ack(LIVE, browser(14, 1, 0, 0));
            assert!(
                config::metrics::SYNTHETICS_STEP_ZERO_FALLBACK_TOTAL.get() > fallback_before,
                "a zero-reporting ack did not move zo_synthetics_step_zero_fallback_total",
            );
        }

        fn leased_row() -> LeasedRow {
            LeasedRow {
                id: "2MNfNTxePfZ1pnY5gKVLkwsVRXv".to_string(),
                synthetics_id: "chk_1".to_string(),
                synthetics_name: "checkout journey".to_string(),
                org_id: "acme".to_string(),
                location: "us-east-1".to_string(),
                env: None,
                pool: "aws-browser".to_string(),
                scheduled_ts: NOW_US,
                valid_until: NOW_US + 60_000_000,
                dispatch_attempts: 1,
                run_id: "run_1".to_string(),
                browser_devices: Some("[]".to_string()),
                steps_configured: 14,
                metadata: "{}".to_string(),
            }
        }
    }

    fn dek() -> Vec<u8> {
        vec![7u8; 64]
    }

    fn variable(name: &str, value: &str) -> SyntheticVariable {
        SyntheticVariable {
            name: name.to_string(),
            value: encrypt_secret(&dek(), value).unwrap(),
            secure: false,
            example: String::new(),
        }
    }

    #[tokio::test]
    async fn a_token_bound_to_no_location_never_leases_a_check_holding_a_ref() {
        let mut check = Synthetic {
            check_type: SyntheticType::Http,
            target: "https://api.example.com".into(),
            config: serde_json::json!({"headers": [{"name": "X", "value": "{{secrets.K}}"}]}),
            ..Default::default()
        };
        let probe = |location: Option<&str>| JobCaller::Probe {
            org: "org".into(),
            location: location.map(str::to_owned),
        };
        let legacy = lease_refs(("org", "c"), &probe(None), true, &check, Ok(None))
            .await
            .err()
            .expect("refused");
        assert_eq!(
            legacy.downcast_ref::<AttemptError>(),
            Some(&AttemptError::LocationRequired)
        );
        // A private location: refused as a config error, never sent as ref text.
        let bound = lease_refs(
            ("org", "c"),
            &probe(Some("loc")),
            true,
            &check,
            Ok(Some("loc".into())),
        )
        .await
        .err()
        .expect("refused");
        let refused = bound.downcast_ref::<ConfigError>().expect("a config error");
        assert_eq!(refused.status_reason, REASON_CONFIG_SECRET_REFUSED);
        assert!(
            refused.message.ends_with(SECRET_PRIVATE_LOCATION),
            "{}",
            refused.message
        );
        check.config = serde_json::json!({"headers": [{"name": "X", "value": "plain"}]});
        assert!(
            lease_refs(("org", "c"), &probe(None), false, &check, Ok(None))
                .await
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn a_leased_cookie_value_lands_only_in_its_own_cookie() {
        let cookie = |domain: &str| SyntheticCookie {
            name: "sid".into(),
            value: encrypt_secret(&dek(), "literal").unwrap(),
            domain: domain.into(),
            ..Default::default()
        };
        let mut check = Synthetic {
            cookies: vec![cookie("a.example.com"), cookie("b.example.com")],
            ..Default::default()
        };
        let values = vec![("cookies.1".to_string(), "leased".to_string())];
        put_leased_values(&mut check, values, Some(&dek())).unwrap();
        let open = |i: usize| decrypt_secret(&dek(), &check.cookies[i].value).unwrap();
        assert_eq!(open(0), "literal");
        assert_eq!(open(1), "leased");
    }

    #[tokio::test]
    async fn a_ref_resolves_only_under_a_live_lease_and_a_known_location() {
        let check = Synthetic {
            check_type: SyntheticType::Http,
            target: "https://api.example.com".into(),
            config: serde_json::json!({"headers": [{"name": "X", "value": "{{secrets.K}}"}]}),
            ..Default::default()
        };
        let probe = JobCaller::Probe {
            org: "org".into(),
            location: Some("loc".into()),
        };
        let no_lease = lease_refs(("org", "c"), &probe, false, &check, Ok(None))
            .await
            .err()
            .expect("refused");
        assert_eq!(
            no_lease.downcast_ref::<AttemptError>(),
            Some(&AttemptError::LeaseRequired)
        );
        let failed = lease_location(
            Err(infra::errors::Error::Message("db down".into())),
            Vec::new(),
        );
        let lookup = lease_refs(("org", "c"), &probe, true, &check, failed)
            .await
            .err()
            .expect("refused");
        assert_eq!(
            lookup.downcast_ref::<AttemptError>(),
            Some(&AttemptError::Unavailable)
        );
        assert_eq!(
            lease_location(Ok(None), Vec::new()),
            Err(AttemptError::NotFound)
        );
    }

    #[test]
    fn a_ref_lease_is_refused_when_any_location_of_the_check_is_private() {
        let location = |id: &str, kind: &str| synthetics_locations::SyntheticsLocationRecord {
            id: id.into(),
            org_id: Some("org".into()),
            kind: kind.into(),
            provider: "agent".into(),
            region: "dc1".into(),
            label: id.into(),
            pool: id.into(),
            enabled: true,
            created_at: 1,
            updated_at: 1,
        };
        let public = || Ok(Some(location("pub", synthetics_locations::KIND_PUBLIC)));
        assert_eq!(lease_location(public(), vec![public(), Ok(None)]), Ok(None));
        let private = Ok(Some(location("dc", synthetics_locations::KIND_PRIVATE)));
        assert_eq!(
            lease_location(public(), vec![Ok(None), private]),
            Ok(Some("dc".into()))
        );
        let down = Err(infra::errors::Error::Message("db down".into()));
        assert_eq!(
            lease_location(public(), vec![down]),
            Err(AttemptError::Unavailable)
        );
    }

    #[test]
    fn only_a_check_that_may_hold_a_ref_pays_for_the_ref_lookup() {
        let mut check = Synthetic {
            check_type: SyntheticType::Http,
            target: "https://api.example.com".into(),
            config: serde_json::json!({"headers": [{"name": "X", "value": "plain"}]}),
            ..Default::default()
        };
        assert!(!may_hold_refs(&check));
        check.config["headers"][0]["value"] = "{{ Secrets.k".into();
        assert!(may_hold_refs(&check));
        check.config["headers"][0]["value"] = "plain".into();
        check.variables = vec![variable("A", "{{secrets.K}}")];
        assert!(may_hold_refs(&check), "a sealed value may hide a ref");
    }

    #[test]
    fn a_sealed_value_or_extracted_config_secret_may_hold_a_ref() {
        let plain = Synthetic {
            check_type: SyntheticType::Http,
            target: "https://api.example.com".into(),
            ..Default::default()
        };
        assert!(!may_hold_refs(&plain));
        let sealed = Synthetic {
            variables: vec![variable("A", "AESenc:opaque")],
            ..plain.clone()
        };
        assert!(may_hold_refs(&sealed));
        let mut extracted = plain;
        extracted
            .config_secrets
            .insert("/auth/secret".into(), "opaque".into());
        assert!(may_hold_refs(&extracted));
    }

    #[test]
    fn a_check_with_only_shared_variables_still_needs_the_dek() {
        let synthetic = Synthetic::default();
        assert!(!needs_dek(&synthetic, false, false));
        assert!(needs_dek(&synthetic, false, true));
    }

    #[test]
    fn the_original_four_inputs_still_decide_on_their_own() {
        let with_variables = Synthetic {
            variables: vec![variable("A", "1")],
            ..Default::default()
        };
        assert!(needs_dek(&with_variables, false, false));

        let with_cookies = Synthetic {
            cookies: vec![SyntheticCookie::default()],
            ..Default::default()
        };
        assert!(needs_dek(&with_cookies, false, false));

        assert!(needs_dek(&Synthetic::default(), true, false));
    }

    #[test]
    fn a_check_tier_name_overrides_a_shared_one_and_the_rest_inherit() {
        let shared = vec![
            ("BASE_URL".to_string(), "https://shared".to_string()),
            ("API_TOKEN".to_string(), "shared-token".to_string()),
        ];
        let merged = merge_variable_tiers(
            shared,
            &[variable("BASE_URL", "https://check")],
            &dek(),
            "check-1",
        )
        .unwrap();

        assert_eq!(merged.get("BASE_URL").unwrap(), "https://check");
        assert_eq!(merged.get("API_TOKEN").unwrap(), "shared-token");
    }

    #[test]
    fn the_shared_tier_resolves_on_its_own_when_the_check_has_none() {
        let shared = vec![("PASSWORD".to_string(), "hunter2".to_string())];
        let merged = merge_variable_tiers(shared, &[], &dek(), "check-1").unwrap();

        assert_eq!(merged.get("PASSWORD").unwrap(), "hunter2");
    }

    #[test]
    fn the_cap_counts_the_resolved_set_not_either_tier() {
        let shared: Vec<(String, String)> = (0..MAX_VARIABLES)
            .map(|i| (format!("SHARED_{i}"), "x".to_string()))
            .collect();
        assert!(merge_variable_tiers(shared.clone(), &[], &dek(), "check-1").is_ok());
        // One inline variable that does not collide pushes the merged set over.
        let err =
            merge_variable_tiers(shared, &[variable("EXTRA", "1")], &dek(), "check-1").unwrap_err();
        // A plain error would 500, and the probe would retry a job that can never resolve.
        let cfg = err
            .downcast_ref::<ConfigError>()
            .expect("the cap must settle the job, not 500");
        assert_eq!(cfg.status_reason, REASON_CONFIG_VARIABLE_LIMIT);
        assert!(!cfg.guard_failure);
    }

    #[test]
    fn an_overriding_name_does_not_count_twice_toward_the_cap() {
        let shared: Vec<(String, String)> = (0..MAX_VARIABLES)
            .map(|i| (format!("SHARED_{i}"), "x".to_string()))
            .collect();
        let merged = merge_variable_tiers(
            shared,
            &[variable("SHARED_0", "override")],
            &dek(),
            "check-1",
        )
        .unwrap();
        assert_eq!(merged.len(), MAX_VARIABLES);
        assert_eq!(merged.get("SHARED_0").unwrap(), "override");
    }

    #[test]
    fn a_resolved_target_must_still_be_an_http_url() {
        assert!(resolved_target(&SyntheticType::Http, "file:///etc/passwd").is_err());
        assert!(resolved_target(&SyntheticType::Browser, "javascript:alert(1)").is_err());
        assert_eq!(
            resolved_target(&SyntheticType::Http, "https://shop.test/login").unwrap(),
            "https://shop.test/login"
        );
        assert_eq!(
            resolved_target(&SyntheticType::Tcp, "db.internal:5432").unwrap(),
            "db.internal:5432"
        );
    }

    #[test]
    fn a_resolved_target_without_a_scheme_gets_https_as_at_save_time() {
        assert_eq!(
            resolved_target(&SyntheticType::Http, "shop.test/login").unwrap(),
            "https://shop.test/login"
        );
    }

    #[test]
    fn a_bad_resolved_target_never_echoes_the_substituted_secret() {
        let err = resolved_target(&SyntheticType::Http, "ftp://x/?key=hunter2")
            .unwrap_err()
            .to_string();
        assert!(err.starts_with("target: "), "{err}");
        assert!(!err.contains("hunter2"), "{err}");
    }

    #[test]
    fn a_secret_referenced_only_from_a_header_is_visible_once_rehydrated() {
        let mut synthetic = Synthetic {
            check_type: SyntheticType::Http,
            target: "https://shop.test".to_string(),
            config: serde_json::json!({
                "method": "GET",
                "headers": [{ "key": "Authorization", "value": "" }]
            }),
            ..Default::default()
        };
        synthetic.config_secrets.insert(
            "/headers/0/value".to_string(),
            encrypt_secret(&dek(), "Bearer {{API_TOKEN}}").unwrap(),
        );
        let referenced = |s: &Synthetic| {
            config::meta::synthetics_variables::placeholder_names(
                &crate::service::check_placeholder_text(s),
            )
        };
        assert!(!referenced(&synthetic).contains("API_TOKEN"));

        crate::service::rehydrate_config_secrets(&mut synthetic, &dek()).unwrap();

        assert!(referenced(&synthetic).contains("API_TOKEN"));
        assert!(synthetic.config_secrets.is_empty());
    }

    mod expansion {
        use std::collections::{HashMap, HashSet};

        use config::meta::synthetics_composition::ChildJourney;
        use serde_json::json;

        use super::super::*;

        fn nav(id: &str) -> serde_json::Value {
            json!({ "id": id, "action": "navigate", "url": "https://x" })
        }

        fn child(id: &str, steps: usize) -> ChildJourney {
            ChildJourney {
                id: id.into(),
                name: id.into(),
                steps: (0..steps).map(|i| nav(&format!("c{i}"))).collect(),
            }
        }

        fn parent(refs: &[&str], own: usize) -> Vec<serde_json::Value> {
            let mut v: Vec<_> = (0..own).map(|i| nav(&format!("s{i}"))).collect();
            for (i, r) in refs.iter().enumerate() {
                v.push(
                    json!({ "id": format!("r{i}"), "action": "subtest", "subtest": { "id": r } }),
                );
            }
            v
        }

        #[test]
        fn a_plain_journey_passes_through_untouched() {
            let steps = parent(&[], 3);
            assert_eq!(
                expand_journey(&steps, &HashMap::new(), 0, false).unwrap(),
                steps
            );
        }

        #[test]
        fn over_the_cap_is_a_customer_fixable_config_error() {
            let children = HashMap::from([("big".to_string(), child("big", 40))]);
            // `own` excludes the appended reference: 11 + 40 = 51 executed, one over the cap.
            let err = expand_journey(&parent(&["big"], 11), &children, 0, false).unwrap_err();
            assert_eq!(err.status_reason, REASON_CONFIG_STEPS_EXCEEDED);
            assert!(!err.guard_failure);
            assert!(err.message.contains("51"), "{}", err.message);
        }

        #[test]
        fn a_malformed_reference_never_reaches_a_browser() {
            // No `subtest.id`, so it yields no ref — the early return must still catch it.
            let steps = vec![nav("s0"), json!({ "id": "r0", "action": "subtest" })];
            let err = expand_journey(&steps, &HashMap::new(), 0, false).unwrap_err();
            assert_eq!(err.status_reason, REASON_CONFIG_REFERENCE_INVALID);
            assert!(err.guard_failure);
        }

        #[test]
        fn a_missing_child_is_our_guard_failure() {
            let err = expand_journey(&parent(&["gone"], 1), &HashMap::new(), 0, false).unwrap_err();
            assert_eq!(err.status_reason, REASON_CONFIG_REFERENCE_MISSING);
            assert!(err.guard_failure);
        }

        #[test]
        fn a_fresh_super_cluster_parent_waits_for_its_child_to_replicate() {
            let now = config::utils::time::now_micros();
            let err =
                expand_journey(&parent(&["gone"], 1), &HashMap::new(), now, true).unwrap_err();
            assert_eq!(err.status_reason, REASON_CONFIG_REFERENCE_PENDING);
            assert!(!err.guard_failure);
        }

        #[test]
        fn a_super_cluster_parent_past_the_grace_period_reports_the_child_missing() {
            let grace_us = i64::try_from(
                config::get_config()
                    .synthetics
                    .subtests_replication_grace_secs,
            )
            .unwrap()
                * 1_000_000;
            let stale = config::utils::time::now_micros() - grace_us - 1_000_000;
            let err =
                expand_journey(&parent(&["gone"], 1), &HashMap::new(), stale, true).unwrap_err();
            assert_eq!(err.status_reason, REASON_CONFIG_REFERENCE_MISSING);
            assert!(err.guard_failure);
        }

        #[test]
        fn a_fresh_parent_without_super_cluster_reports_the_child_missing() {
            let now = config::utils::time::now_micros();
            let err =
                expand_journey(&parent(&["gone"], 1), &HashMap::new(), now, false).unwrap_err();
            assert_eq!(err.status_reason, REASON_CONFIG_REFERENCE_MISSING);
        }

        fn defined(name: &str) -> HashSet<String> {
            HashSet::from([name.to_string()])
        }

        #[test]
        fn a_variable_is_matched_by_name_never_by_value() {
            // A name/value swap in what feeds `defined` compiles and fails every composed check.
            let mut c = child("login", 1);
            c.steps[0]["url"] = json!("https://x/{{TOKEN}}");
            let children = HashMap::from([("login".to_string(), c)]);
            let steps = parent(&["login"], 1);
            validate_child_placeholders(&steps, &children, &defined("TOKEN")).unwrap();
            assert!(validate_child_placeholders(&steps, &children, &defined("sekret")).is_err());
        }

        // A {{NAME}} defined only as a browser secret passes the guard and reaches env_inject.
        #[test]
        fn a_parent_secret_defines_a_child_placeholder_and_feeds_env_inject() {
            let synthetic = config::meta::synthetics::Synthetic {
                config: json!({
                    "steps": [ { "id": "r0", "action": "subtest", "subtest": { "id": "login" } } ],
                    "secrets": [ { "name": "PASSWORD", "value": "hunter2" } ]
                }),
                ..Default::default()
            };
            let mut c = child("login", 1);
            c.steps[0]["url"] = json!("https://x/{{PASSWORD}}");
            let children = HashMap::from([("login".to_string(), c)]);

            let mut env_inject = HashMap::new();
            inject_browser_secrets(&synthetic.config, &mut env_inject);
            assert_eq!(
                env_inject.get("PASSWORD").map(String::as_str),
                Some("hunter2")
            );
            let steps = parent(&["login"], 1);
            let names: HashSet<String> = env_inject.keys().cloned().collect();
            validate_child_placeholders(&steps, &children, &names).unwrap();

            let mut expanded_config = synthetic.config.clone();
            expanded_config["steps"] = json!(expand_journey(&steps, &children, 0, false).unwrap());
            let mut env_inject = HashMap::new();
            inject_browser_secrets(&expanded_config, &mut env_inject);
            assert_eq!(
                env_inject.get("PASSWORD").map(String::as_str),
                Some("hunter2")
            );
        }

        /// The shared tier reads placeholders off `config`, so expansion must already have run.
        #[test]
        fn an_expanded_journey_exposes_a_child_placeholder_to_the_shared_tier() {
            let mut c = child("login", 1);
            c.steps[0]["url"] = json!("https://x/{{REGION}}");
            let children = HashMap::from([("login".to_string(), c)]);
            let steps = parent(&["login"], 1);
            let mut synthetic = config::meta::synthetics::Synthetic {
                check_type: SyntheticType::Browser,
                config: json!({ "steps": steps }),
                ..Default::default()
            };
            assert!(!crate::service::check_placeholder_text(&synthetic).contains("REGION"));
            synthetic.config["steps"] = json!(expand_journey(&steps, &children, 0, false).unwrap());
            assert!(crate::service::check_placeholder_text(&synthetic).contains("REGION"));
        }

        /// A shared row resolves into env_inject, which is the whole of what the guard accepts.
        #[test]
        fn a_shared_variable_in_env_inject_defines_a_child_placeholder() {
            let mut c = child("login", 1);
            c.steps[0]["url"] = json!("https://x/{{REGION}}");
            let children = HashMap::from([("login".to_string(), c)]);
            let env_inject = HashMap::from([("REGION".to_string(), "eu-west".to_string())]);
            let names: HashSet<String> = env_inject.keys().cloned().collect();
            validate_child_placeholders(&parent(&["login"], 1), &children, &names).unwrap();
        }

        #[test]
        fn the_first_referenced_child_is_the_one_named() {
            let mut a = child("a", 1);
            a.steps[0]["url"] = json!("https://x/{{AAA}}");
            let mut b = child("b", 1);
            b.steps[0]["url"] = json!("https://x/{{BBB}}");
            let children = HashMap::from([("a".to_string(), a), ("b".to_string(), b)]);
            let err =
                validate_child_placeholders(&parent(&["a", "b"], 1), &children, &HashSet::new())
                    .unwrap_err();
            assert!(err.message.contains("AAA"), "{}", err.message);
        }

        #[test]
        fn a_child_placeholder_the_parent_does_not_define_is_a_config_error() {
            let mut c = child("login", 1);
            c.steps[0]["url"] = json!("https://x/{{TOKEN}}");
            let children = HashMap::from([("login".to_string(), c)]);
            let err =
                validate_child_placeholders(&parent(&["login"], 1), &children, &HashSet::new())
                    .unwrap_err();
            assert_eq!(err.status_reason, REASON_CONFIG_VARIABLE_UNDEFINED);
            // Customer-fixable, so it must not be counted as one of our guards failing.
            assert!(!err.guard_failure);
            assert!(err.message.contains("TOKEN"), "{}", err.message);
        }

        #[test]
        fn a_child_placeholder_the_parent_defines_expands_normally() {
            let mut c = child("login", 1);
            c.steps[0]["url"] = json!("https://x/{{TOKEN}}");
            let children = HashMap::from([("login".to_string(), c)]);
            let steps = parent(&["login"], 1);
            validate_child_placeholders(&steps, &children, &defined("TOKEN")).unwrap();
            let out = expand_journey(&steps, &children, 0, false).unwrap();
            assert_eq!(out.len(), 2);
        }

        fn holding(id: &str, child: &str) -> ChildJourney {
            ChildJourney {
                id: id.into(),
                name: id.into(),
                steps: parent(&[child], 1),
            }
        }

        #[test]
        fn a_two_node_cycle_ends_as_an_invalid_reference() {
            let children = HashMap::from([
                ("a".to_string(), holding("a", "b")),
                ("b".to_string(), holding("b", "a")),
            ]);
            let err = expand_journey(&parent(&["b"], 1), &children, 0, false).unwrap_err();
            assert_eq!(err.status_reason, REASON_CONFIG_REFERENCE_INVALID);
        }

        #[test]
        fn a_self_cycle_ends_as_an_invalid_reference() {
            let children = HashMap::from([("a".to_string(), holding("a", "a"))]);
            let err = expand_journey(&parent(&["a"], 1), &children, 0, false).unwrap_err();
            assert_eq!(err.status_reason, REASON_CONFIG_REFERENCE_INVALID);
        }

        #[test]
        fn a_child_holding_a_reference_is_our_guard_failure() {
            let mut nested = child("nested", 2);
            nested
                .steps
                .push(json!({ "id": "z", "action": "subtest", "subtest": { "id": "other" } }));
            let children = HashMap::from([("nested".to_string(), nested)]);
            let err = expand_journey(&parent(&["nested"], 1), &children, 0, false).unwrap_err();
            assert_eq!(err.status_reason, REASON_CONFIG_REFERENCE_INVALID);
            assert!(err.guard_failure);
        }

        async fn empty_db() -> sea_orm::DatabaseConnection {
            sea_orm::Database::connect("sqlite::memory:").await.unwrap()
        }

        fn browser_synthetic(steps: serde_json::Value) -> config::meta::synthetics::Synthetic {
            config::meta::synthetics::Synthetic {
                check_type: SyntheticType::Browser,
                config: json!({
                    "steps": steps,
                    "secrets": [ { "name": "PASSWORD", "value": "hunter2" } ]
                }),
                ..Default::default()
            }
        }

        #[tokio::test]
        async fn a_plain_journey_resolves_unchanged() {
            let mut synthetic = browser_synthetic(json!(parent(&[], 2)));
            let before = synthetic.config.clone();
            expand_for_resolve(&empty_db().await, &mut synthetic)
                .await
                .unwrap();
            assert_eq!(synthetic.config, before);
        }

        #[test]
        fn a_plain_journey_gets_its_secrets_in_env_inject() {
            let mut synthetic = browser_synthetic(json!(parent(&[], 2)));
            synthetic.config["secrets"] = json!([{ "name": "PASSWORD", "value": "s3cret" }]);
            let mut env_inject = HashMap::new();
            inject_journey_secrets(&synthetic, &mut env_inject);
            assert_eq!(
                env_inject.get("PASSWORD").map(String::as_str),
                Some("s3cret")
            );
        }

        #[tokio::test]
        async fn a_reference_naming_no_child_reaches_the_boundary_check() {
            let mut synthetic =
                browser_synthetic(json!([nav("s0"), { "id": "r0", "action": "subtest" }]));
            let err = expand_for_resolve(&empty_db().await, &mut synthetic)
                .await
                .unwrap_err();
            let err = err.downcast_ref::<ConfigError>().expect("a ConfigError");
            assert_eq!(err.status_reason, REASON_CONFIG_REFERENCE_INVALID);
            assert!(err.message.contains("names no check"), "{}", err.message);
        }
    }
}
