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

//! Synthetics dispatcher — leases pending checks and invokes probes via AWS Lambda.
//!
//! Runs every 2 seconds on scheduler nodes. For each pool it leases a batch
//! of pending checks and spawns an `invoke_probe` task per row.
//!
//! Region is derived from the job's `location` field (e.g. `aws-us-east-1` → `us-east-1`).
//! Lambda clients are cached per region to avoid recreating SDK clients on every tick.

use std::{
    sync::{Arc, LazyLock},
    time::Duration,
};

use aws_config::{BehaviorVersion, Region};
use aws_sdk_lambda::{
    Client as LambdaClient, error::ProvideErrorMetadata, operation::RequestId, primitives::Blob,
};
use dashmap::DashMap;
use infra::{
    db::get_orm_client_rw,
    table::{
        synthetics_jobs::{self, CompletionProof, complete_attempt},
        synthetics_locations,
        synthetics_locations::SyntheticsLocationRecord,
        synthetics_runs,
    },
};

const BROWSER_POOL: &str = "aws-browser";
const TICK: Duration = Duration::from_secs(2);

/// Jobs per pool per lease call (`ZO_SYNTHETICS_LEASE_BATCH_SIZE`), read per tick.
fn lease_batch_size() -> i64 {
    config::get_config().synthetics.lease_batch_size.max(1)
}

/// Most jobs leased across all pools in one tick (`ZO_SYNTHETICS_MAX_INFLIGHT_PER_TICK`).
fn max_inflight_per_tick() -> i64 {
    config::get_config().synthetics.max_inflight_per_tick.max(1)
}

/// Size of the next lease call: a full batch, trimmed so the tick never leases
/// past its cap. Zero means the tick is out of budget.
fn next_batch_limit(batch: i64, leased_this_tick: i64, cap: i64) -> i64 {
    batch.min(cap - leased_this_tick).max(0)
}
/// How long a leased job may run before the reaper requeues it
/// (`reaper::requeue_expired`).
///
/// Must satisfy `(retries + 1) x journey_budget_ms + retries x
/// wait_before_retry_secs <= lease`, and the AWS Lambda function timeout must
/// be >= it or runs are killed mid-journey. That timeout is infrastructure
/// config, outside every repository, so no test can assert it.
///
/// Read per lease, not held as a constant: `const LEASE_SECS = 900` used to
/// override `ZO_SYNTHETICS_JOB_LEASE_SECS` outright, so a deployment that
/// lowered the lease still handed out 900s ones. `limits()` is the same source
/// `lease_batch_for_org` floors against, republished on every config reload.
fn lease_secs() -> i64 {
    config::get_config().synthetics.job_lease_secs
}

/// Pools the dispatcher serves — the Lambda venue. Evaluated per tick so
/// config/registry changes take effect without restart:
///   - `aws-browser` when a browser Lambda fn is configured (browser is Lambda-only)
///   - public `net-*` pools from the location registry when a net Lambda fn is configured
///     (`ZO_SYNTHETICS_LAMBDA_NET`, empty on self-hosted) — the per-deployment venue choice for
///     protocol checks
///
/// Everything else (agent-served `net-*` pools, `private-*` pools) is never
/// leased here: persistent agents pull those via `/synthetics/jobs/lease`.
async fn dispatcher_pools() -> Vec<String> {
    let cfg = config::get_config();
    let mut pools = Vec::new();
    if !cfg.synthetics.lambda_browser.is_empty() {
        match synthetics_locations::find_by_pool(BROWSER_POOL).await {
            Ok(location) if served_publicly(location.as_ref()) => {
                pools.push(BROWSER_POOL.to_string())
            }
            Ok(_) => tracing::error!(
                "[synthetics dispatcher] pool {BROWSER_POOL} belongs to a private location; not leased"
            ),
            Err(e) => tracing::error!("[synthetics dispatcher] find_by_pool {BROWSER_POOL}: {e}"),
        }
    }
    if !cfg.synthetics.lambda_net.is_empty() {
        // Public rows only — list_visible("") matches no private org.
        if let Ok(locations) = synthetics_locations::list_visible("").await {
            pools.extend(
                locations
                    .into_iter()
                    .filter(|l| l.enabled && served_publicly(Some(l)) && l.pool.starts_with("net-"))
                    .map(|l| l.pool),
            );
        }
    }
    pools
}

/// Lease tokens go only to a Lambda runner that declares `runner_contract=1`.
fn lambda_lease_issuer() -> Option<synthetics_jobs::LeaseIssuer> {
    (config::get_config().synthetics.lambda_runner_contract >= 1)
        .then_some(synthetics_jobs::LeaseIssuer::Dispatcher)
}

/// The dispatcher leases with no org filter, so a pool a private location claims, `aws-browser`
/// included (a custom pool name may take it), must never reach it.
fn served_publicly(location: Option<&SyntheticsLocationRecord>) -> bool {
    location.is_none_or(|l| l.org_id.is_none() || is_managed_pool(&l.pool))
}

/// A private row created before the `private-` rule may hold one of these names; it must
/// not stop the venue for every org, and the scheduler routes nothing to it.
pub(crate) fn is_managed_pool(pool: &str) -> bool {
    pool == BROWSER_POOL || pool.starts_with("net-")
}

/// Cache of Lambda clients keyed by AWS region string.
static LAMBDA_CLIENTS: LazyLock<DashMap<String, Arc<LambdaClient>>> = LazyLock::new(DashMap::new);

/// This dispatcher's lease identity. Random per process so two scheduler
/// nodes never claim to be each other, and stable within it so `mark_failure` can
/// prove it still owns the row it is completing — the ack now carries the holder
/// and the server checks it.
static INSTANCE_ID: LazyLock<String> = LazyLock::new(|| {
    format!(
        "dispatcher-{}",
        config::utils::rand::generate_random_string(8)
    )
});

static POOL_ROTATION: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

pub async fn run(stop: crate::StopToken) {
    let instance_id = INSTANCE_ID.as_str();
    tracing::info!(instance_id = %instance_id, "[synthetics dispatcher] started");

    // o2-enterprise#3165: a Lambda probe can only report to a callback endpoint
    // its own network reaches. Log-only; never blocks the dispatcher.
    {
        let cfg = config::get_config();
        if !cfg.synthetics.lambda_browser.is_empty() || !cfg.synthetics.lambda_net.is_empty() {
            crate::callback_endpoint::warn_if_lambda_callback_may_be_unreachable().await;
        }
    }

    loop {
        if stop.sleep(TICK).await {
            tracing::info!("[synthetics dispatcher] stopped");
            return;
        }

        let db = get_orm_client_rw().await;

        let now_us = config::utils::time::now_micros();

        // Round-robin across pools, one batch each per round. A pool whose batch
        // came back full may have more due, so it stays in for another round;
        // the per-tick cap bounds the total, and no pool gets a second batch
        // before every other active pool has had its turn.
        let batch = lease_batch_size();
        let cap = max_inflight_per_tick();
        let mut leased_this_tick: i64 = 0;
        let mut active = dispatcher_pools().await;
        // Rotate the starting pool every tick: with the cap reached, a fixed
        // order would let the first pools take the whole budget every tick.
        if !active.is_empty() {
            let start =
                POOL_ROTATION.fetch_add(1, std::sync::atomic::Ordering::Relaxed) % active.len();
            active.rotate_left(start);
        }
        while !active.is_empty() {
            let mut still_active = Vec::with_capacity(active.len());
            for pool in active {
                // Ownership lost mid-tick: lease nothing more.
                if stop.is_cancelled() {
                    return;
                }
                let limit = next_batch_limit(batch, leased_this_tick, cap);
                if limit == 0 {
                    break;
                }
                // Only public pools reach here (`dispatcher_pools`); they serve every org.
                let rows = match synthetics_jobs::lease_batch_for_org(
                    db,
                    None,
                    &pool,
                    instance_id,
                    limit,
                    now_us,
                    lease_secs(),
                    None, // public pools are already type-segmented (net-* vs aws-browser)
                    lambda_lease_issuer(),
                )
                .await
                {
                    Ok(r) => r,
                    Err(e) => {
                        tracing::error!(pool = %pool, "[synthetics dispatcher] lease_batch_for_org: {e}");
                        continue;
                    }
                };

                let full = rows.len() as i64 >= limit;
                leased_this_tick += rows.len() as i64;
                for lease in rows {
                    tokio::spawn(invoke_probe(lease, stop.clone()));
                }
                if full {
                    still_active.push(pool);
                }
            }
            if leased_this_tick >= cap {
                break;
            }
            active = still_active;
        }
    }
}

/// Returns (or lazily creates) a Lambda client for the given AWS region.
async fn lambda_client_for_region(region: &str) -> Arc<LambdaClient> {
    if let Some(client) = LAMBDA_CLIENTS.get(region) {
        return client.clone();
    }
    let aws_cfg = aws_config::defaults(BehaviorVersion::latest())
        .region(Region::new(region.to_owned()))
        .load()
        .await;
    let client = Arc::new(LambdaClient::new(&aws_cfg));
    LAMBDA_CLIENTS.insert(region.to_owned(), client.clone());
    client
}

/// Parses the AWS region from a location string.
/// `aws-us-east-1` → `us-east-1`, `aws-eu-west-1` → `eu-west-1`.
/// Returns None for non-AWS or malformed location strings.
fn aws_region_from_location(location: &str) -> Option<&str> {
    location.strip_prefix("aws-")
}

/// Maps pool name → configured Lambda function name.
fn lambda_fn_for_pool(pool: &str) -> Option<String> {
    let cfg = config::get_config();
    let name = match pool {
        "aws-browser" => cfg.synthetics.lambda_browser.clone(),
        // Public protocol pools (net-<location>) go to the net Lambda when one
        // is configured; empty name falls through to None (agent-served).
        p if p.starts_with("net-") => cfg.synthetics.lambda_net.clone(),
        _ => return None,
    };
    if name.is_empty() { None } else { Some(name) }
}

/// Reasons a dispatch was abandoned before the probe was ever invoked. These
/// land in the job's `result` so the run says why, instead of a bare "error"
/// whose only explanation is a WARN on whichever scheduler node leased the row.
pub(crate) const REASON_NO_PROBE_TOKEN: &str = "no probe token for this organisation";
pub(crate) const REASON_NO_REGION: &str = "cannot derive an AWS region from the job's location";
pub(crate) const REASON_NO_LAMBDA: &str = "no Lambda function configured for this pool";
pub(crate) const REASON_NO_INGEST_TOKEN: &str = "no enabled ingest token for this organisation";
pub(crate) const REASON_TOKEN_LOOKUP: &str = "token lookup failed";

/// Creates the org's default probe token. Returns the token, or None if it
/// could not be created and no concurrent creator won the race.
async fn mint_default_token(org_id: &str) -> Option<String> {
    match infra::table::synthetics_probe_tokens::create_for_org(org_id, "system:dispatcher").await {
        Ok(_record) => {
            tracing::info!(
                org_id = %org_id,
                "[synthetics dispatcher] org had no default probe token — minted one"
            );
            // The one token write on the dispatch path, and it has to replicate
            // for the same reason a UI-created one does: this token is handed
            // to a Lambda probe, and the probe calls back through whatever
            // endpoint it was given, which need not be this region. A token
            // minted here and nowhere else is the §8 401 with extra steps.
            //
            // Not a per-run publish: `find_default` above returned nothing,
            // which for any org created after the probe-token table shipped
            // never happens — this is the backfill path for older orgs, and it
            // fires at most once per org.
            #[cfg(feature = "enterprise")]
            if o2_enterprise::enterprise::common::config::get_config()
                .super_cluster
                .enabled
            {
                // Logged, not propagated: the local token is usable and the
                // caller's job can still dispatch. Failing the dispatch because
                // a broker was briefly unreachable would trade a cross-region
                // gap for a missed check run in this one.
                if let Err(e) =
                    o2_enterprise::enterprise::super_cluster::queue::synthetics_probe_token_create(
                        (&_record).into(),
                    )
                    .await
                {
                    tracing::error!(
                        org_id = %org_id,
                        "[synthetics dispatcher] replicating the minted probe token failed: {e}"
                    );
                }
            }
        }
        Err(e) => {
            // A unique-constraint violation means a peer dispatcher created it
            // between our lookup and this insert. That is success, not failure,
            // so fall through to the re-read either way and let it decide.
            tracing::warn!(
                org_id = %org_id,
                "[synthetics dispatcher] minting default probe token: {e}"
            );
        }
    }
    match infra::table::synthetics_probe_tokens::find_default(org_id).await {
        Ok(Some(t)) => Some(t.token),
        Ok(None) => {
            tracing::error!(
                org_id = %org_id,
                "[synthetics dispatcher] no default probe token after minting — skipping"
            );
            None
        }
        Err(e) => {
            tracing::error!(
                org_id = %org_id,
                "[synthetics dispatcher] probe token re-read after minting failed: {e}"
            );
            None
        }
    }
}

/// Records a failed dispatch as Error; `false` when the ack did not apply, so the caller must not
/// report it.
async fn mark_failure(
    row: &synthetics_jobs::LeasedRow,
    reason: Option<&str>,
    lease_sha256: Option<&str>,
) -> bool {
    let db = get_orm_client_rw().await;
    let now_us = config::utils::time::now_micros();
    // SyntheticStatus Error = DB int 4; job status Error = 6.
    //
    // Acks as this dispatcher, which is who leased the row moments ago. If the
    // row has since been reassigned, the ownership guard drops this ack — correct,
    // because the new holder is the one that will report on it.
    // The reason rides on the job's `result` so the failure explains itself.
    // Without it a dispatch that never reached the probe is indistinguishable
    // from one that ran and failed — both surface as a bare "error".
    // Always written: finalization reads `error_source` to count the job as Not measured.
    let result_json = Some(
        serde_json::json!({
            "error": reason.unwrap_or("dispatch failed"),
            "error_source": crate::alerting::ERROR_SOURCE_DISPATCH,
        })
        .to_string(),
    );
    let proof = lease_sha256.map_or(
        CompletionProof::Tokenless(row.dispatch_attempts),
        CompletionProof::Lease,
    );
    let acked = match complete_attempt(
        db,
        &row.id,
        6,
        result_json.as_deref(),
        now_us,
        Some(INSTANCE_ID.as_str()),
        proof,
    )
    .await
    {
        Ok(acked) => acked,
        Err(e) => {
            tracing::error!(synthetics_id = %row.synthetics_id, run_id = %row.run_id, job_id = %row.id, "[synthetics dispatcher] complete_attempt: {e}");
            return false;
        }
    };
    if acked.is_none() {
        tracing::warn!(
            synthetics_id = %row.synthetics_id,
            run_id = %row.run_id,
            job_id = %row.id,
            "[synthetics dispatcher] dispatch failure not recorded: job is no longer ours to complete"
        );
        return false;
    }
    match synthetics_runs::finalize_run(db, &row.run_id, 4, now_us).await {
        Ok(Some(done)) => {
            crate::job_api::after_run_finalized(&done).await;
            crate::job_api::alert_for_swept_run(&done).await;
        }
        Ok(None) => {}
        Err(e) => {
            tracing::error!(synthetics_id = %row.synthetics_id, run_id = %row.run_id, job_id = %row.id, "[synthetics dispatcher] finalize_run: {e}");
        }
    }
    true
}

/// POSTs one failure record per browser×device combo to the synthetics_results stream.
/// Falls back to a single record when no browser_devices are present (e.g. net probes).
/// Minimal subset of a browser_devices entry — only the fields stored in the DB JSON.
/// BrowserDeviceEntry from job_api also carries `viewport` which is not persisted,
/// so we use this local struct to avoid silent deserialization failures.
#[derive(serde::Deserialize)]
struct StoredBdEntry {
    execution_id: String,
    engine: String,
    device: String,
}

async fn report_to_stream(
    row: &synthetics_jobs::LeasedRow,
    ingest_token: &str,
    api_endpoint: &str,
    error_msg: &str,
) {
    let now_us = config::utils::time::now_micros();
    let meta: infra::table::synthetics_jobs::JobMetadata =
        serde_json::from_str(&row.metadata).unwrap_or_default();
    let tags = serde_json::json!(meta.tags);

    // Parse browser_devices so each combo gets its own stream record with engine/device set.
    let bds: Vec<StoredBdEntry> = row
        .browser_devices
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or_default();

    let mut records: Vec<serde_json::Value> = if bds.is_empty() {
        vec![serde_json::json!({
            "_timestamp": now_us,
            "job_id": row.id,
            "run_id": row.run_id,
            // Protocol checks have no engine/device fan-out: execution_id ==
            // job_id (same fallback as job_api resolve). Without it the UI
            // can't open the run-detail drawer for this row.
            "execution_id": row.id,
            "scheduled_ts": row.scheduled_ts,
            "trigger_type": "schedule",
            "type": meta.synthetic_type,
            "synthetics_id": row.synthetics_id,
            "synthetics_name": row.synthetics_name,
            "tags": tags,
            "org_id": row.org_id,
            "location": row.location,
            "status": "error",
            // A7: `error` covers two structurally different records — the probe
            // never ran (control plane wrote this), or the probe ran and
            // crashed (probe wrote it). They used to be told apart only by
            // sniffing which fields happened to be present.
            "error_source": "dispatch",
            "error": error_msg,
            "response_time_ms": 0,
            "dispatch_attempt": row.dispatch_attempts
        })]
    } else {
        bds.iter()
            .map(|bd| {
                serde_json::json!({
                    "_timestamp": now_us,
                    "job_id": row.id,
                    "run_id": row.run_id,
                    "scheduled_ts": row.scheduled_ts,
                    "trigger_type": "schedule",
                    "type": meta.synthetic_type,
                    "execution_id": bd.execution_id,
                    "engine": bd.engine,
                    "device": bd.device,
                    "synthetics_id": row.synthetics_id,
                    "synthetics_name": row.synthetics_name,
                    "tags": tags,
                    "org_id": row.org_id,
                    "location": row.location,
                    "status": "error",
                    "error_source": "dispatch",
                    "error": error_msg,
                    "response_time_ms": 0,
                    "dispatch_attempt": row.dispatch_attempts
                })
            })
            .collect()
    };

    // Absent — never null — for unscoped jobs, so GROUP BYs see no fake env.
    if let Some(env_id) = row.env.as_deref() {
        let env_name = crate::job_api::environment_display_name(&row.org_id, env_id).await;
        for record in &mut records {
            record["environment"] = serde_json::json!(env_name);
        }
    }

    let payload = serde_json::Value::Array(records);
    let url = format!(
        "{}/api/{}/synthetics_results/_json",
        api_endpoint, row.org_id
    );
    let client = reqwest::Client::new();
    if let Err(e) = client
        .post(&url)
        .basic_auth("ingest", Some(ingest_token))
        .json(&payload)
        .send()
        .await
    {
        tracing::error!(
            synthetics_id = %row.synthetics_id,
            run_id = %row.run_id,
            job_id = %row.id,
            "[synthetics dispatcher] stream write failed: {e}"
        );
    }
}

/// Invokes the browser probe Lambda for a leased check row.
async fn invoke_probe(lease: synthetics_jobs::Lease, stop: crate::StopToken) {
    let synthetics_jobs::Lease { row, lease_token } = lease;
    let lease_sha256 = lease_token.as_ref().map(|token| token.sha256());
    // Leased just before ownership moved: do not start the probe here. The
    // lease expires and the new owner's reaper re-queues the row.
    if stop.is_cancelled() {
        tracing::info!(job_id = %row.id, "[synthetics dispatcher] ownership lost — not invoking");
        return;
    }
    // Derive AWS region from the job's location field.
    let region = match aws_region_from_location(&row.location) {
        Some(r) => r.to_owned(),
        None => {
            tracing::warn!(
                job_id = %row.id,
                location = %row.location,
                "[synthetics dispatcher] cannot derive AWS region from location — skipping"
            );
            let _ = mark_failure(&row, Some(REASON_NO_REGION), lease_sha256.as_deref()).await;
            return;
        }
    };

    let fn_name = match lambda_fn_for_pool(&row.pool) {
        Some(name) => name,
        None => {
            tracing::warn!(
                job_id = %row.id,
                pool = %row.pool,
                "[synthetics dispatcher] no Lambda function configured for pool — skipping"
            );
            let _ = mark_failure(&row, Some(REASON_NO_LAMBDA), lease_sha256.as_deref()).await;
            return;
        }
    };

    // Step 2: a runner with a lease authenticates with it alone, so no probe token travels.
    let probe_token = match lease_token {
        Some(_) => None,
        None => match default_probe_token(&row).await {
            Ok(token) => Some(token),
            Err(reason) => {
                let _ = mark_failure(&row, Some(reason), lease_sha256.as_deref()).await;
                return;
            }
        },
    };

    // o2oi_ token from org_ingestion_tokens — probe uses for ingest
    let ingest_token = match infra::table::org_ingestion_tokens::find_default_enabled(&row.org_id)
        .await
    {
        Ok(found) => match found {
            Some(t) => t.token,
            None => {
                tracing::warn!(
                    job_id = %row.id,
                    org_id = %row.org_id,
                    "[synthetics dispatcher] no enabled o2oi_ ingest token for org — skipping"
                );
                let _ =
                    mark_failure(&row, Some(REASON_NO_INGEST_TOKEN), lease_sha256.as_deref()).await;
                return;
            }
        },
        Err(e) => {
            tracing::error!(
                job_id = %row.id,
                org_id = %row.org_id,
                "[synthetics dispatcher] ingest token lookup failed: {e}"
            );
            let _ = mark_failure(&row, Some(REASON_TOKEN_LOOKUP), lease_sha256.as_deref()).await;
            return;
        }
    };

    let holds_refs = crate::job_api::node_writes_result(&row).await;
    if holds_refs {
        let db = get_orm_client_rw().await;
        let stamped =
            crate::job_api::record_ingest_withheld(db, &row, lease_sha256.as_deref()).await;
        if let Err(e) = stamped {
            // Unstamped, resolve refuses this attempt its refs and the lease expires to a requeue.
            tracing::error!(job_id = %row.id, "[synthetics dispatcher] ingest-withheld stamp: {e}");
        }
    }
    let payload = lambda_payload(
        &row,
        probe_token.as_deref(),
        &ingest_token,
        holds_refs,
        lease_token.as_ref().map(|token| token.expose()),
    );

    let payload_bytes = match serde_json::to_vec(&payload) {
        Ok(b) => b,
        Err(e) => {
            let error_msg = format!("payload serialize: {e}");
            tracing::error!(job_id = %row.id, "[synthetics dispatcher] {error_msg}");
            let _ = mark_failure(&row, Some(&error_msg), lease_sha256.as_deref()).await;
            return;
        }
    };

    let lambda = lambda_client_for_region(&region).await;

    log::info!(
        "[synthetics dispatcher] attempting Lambda invoke: job_id={} fn={} region={}",
        row.id,
        fn_name,
        region
    );

    match lambda
        .invoke()
        .function_name(&fn_name)
        .payload(Blob::new(payload_bytes))
        .send()
        .await
    {
        Ok(resp) => {
            // A Lambda that panics, throws, or hits its function timeout still
            // returns HTTP 200 — the failure is reported in `FunctionError`, not in
            // the status code. Reading only `status_code` meant every one of those
            // logged as "Lambda invoked" and the job was left to time out its lease
            // ~15 minutes later under a generic "probe did not respond", with the
            // actual stack trace discarded.
            if let Some(kind) = resp.function_error() {
                let error_msg = function_error_text(&fn_name, &region, kind, resp.request_id());
                tracing::error!(
                    job_id = %row.id,
                    synthetics_id = %row.synthetics_id,
                    "[synthetics dispatcher] {error_msg}"
                );
                handle_dispatch_failure(&row, &ingest_token, &error_msg, lease_sha256.as_deref())
                    .await;
                return;
            }
            tracing::info!(
                job_id = %row.id,
                synthetics_id = %row.synthetics_id,
                synthetics_name = %row.synthetics_name,
                org_id = %row.org_id,
                pool = %row.pool,
                region = %region,
                fn_name = %fn_name,
                status_code = resp.status_code(),
                "[synthetics dispatcher] Lambda invoked"
            );
        }
        Err(e) => {
            let error_msg = invoke_error_text(&fn_name, &region, e.code(), e.request_id());
            tracing::error!(job_id = %row.id, "[synthetics dispatcher] {error_msg}");
            handle_dispatch_failure(&row, &ingest_token, &error_msg, lease_sha256.as_deref()).await;
        }
    }
}

/// The org's default o2syn_ token for a runner without a lease; `Err` is the failure reason.
async fn default_probe_token(row: &synthetics_jobs::LeasedRow) -> Result<String, &'static str> {
    // Minted when absent: only org creation sets `is_default` and no API can, so an org
    // that missed it would never dispatch. A scheduled job implies the same entitlement.
    match infra::table::synthetics_probe_tokens::find_default(&row.org_id).await {
        Ok(Some(t)) => Ok(t.token),
        Ok(None) => mint_default_token(&row.org_id)
            .await
            .ok_or(REASON_NO_PROBE_TOKEN),
        Err(e) => {
            tracing::error!(
                job_id = %row.id,
                org_id = %row.org_id,
                "[synthetics dispatcher] probe token lookup failed: {e}"
            );
            Err(REASON_TOKEN_LOOKUP)
        }
    }
}

/// Exactly one runner credential travels: the lease token in step 2, else the org probe token.
/// A check that holds a ref gets no ingest token: the node writes its result from the ack.
fn lambda_payload(
    row: &synthetics_jobs::LeasedRow,
    probe_token: Option<&str>,
    ingest_token: &str,
    holds_refs: bool,
    lease_token: Option<&str>,
) -> serde_json::Value {
    let mut payload = serde_json::json!({
        "job_id":            &row.id,
        "org_id":            &row.org_id,   // scopes the org-pathed Job API calls
        "synthetics_name":   row.synthetics_name,
        "dispatch_attempt":  row.dispatch_attempts,
        "job_api_endpoint":  config::meta::synthetics::api_endpoint(),
    });
    // o2oi_ — for /{org}/synthetics_results/_json
    if !holds_refs {
        payload["ingest_token"] = ingest_token.into();
    }
    match (lease_token, probe_token) {
        (Some(token), _) => payload["lease_token"] = token.into(),
        // o2syn_ — for /resolve + /ack
        (None, Some(token)) => payload["job_api_token"] = token.into(),
        (None, None) => {}
    }
    payload
}

/// The function's payload can echo a resolved secret, so only its metadata is kept.
fn function_error_text(
    fn_name: &str,
    region: &str,
    kind: &str,
    request_id: Option<&str>,
) -> String {
    format!(
        "Lambda function error (fn={fn_name} region={region} kind={kind} request_id={})",
        request_id.unwrap_or("-")
    )
}

/// An SDK error can carry request or response text, so only its code and request id are kept.
fn invoke_error_text(
    fn_name: &str,
    region: &str,
    code: Option<&str>,
    request_id: Option<&str>,
) -> String {
    format!(
        "Lambda invoke failed (fn={fn_name} region={region} code={} request_id={})",
        code.unwrap_or("transport"),
        request_id.unwrap_or("-")
    )
}

/// Shared tail for a dispatch that did not produce a usable run, whether the
/// invoke was rejected outright or the function itself failed.
///
/// Spends the job's `dispatch_attempts` budget rather than treating one failure as
/// terminal, so a job gets the same number of tries however it fails — this path
/// and the reaper's lease-timeout path share the counter.
async fn handle_dispatch_failure(
    row: &synthetics_jobs::LeasedRow,
    ingest_token: &str,
    error_msg: &str,
    lease_sha256: Option<&str>,
) {
    let db = get_orm_client_rw().await;
    let outcome = synthetics_jobs::fail_dispatch(
        db,
        &row.id,
        row.dispatch_attempts,
        crate::MAX_DISPATCH_ATTEMPTS,
        lease_sha256,
    )
    .await
    .unwrap_or(synthetics_jobs::DispatchFailureOutcome::DeadLettered);

    match outcome {
        synthetics_jobs::DispatchFailureOutcome::Requeued => {
            // Transient — stay silent on the results stream here, same as the
            // reaper does on a timeout-retry. Only report once the budget is
            // exhausted (DeadLettered below).
            tracing::warn!(
                job_id = %row.id,
                dispatch_attempt = row.dispatch_attempts,
                "[synthetics dispatcher] dispatch failed, requeued for another attempt"
            );
        }
        synthetics_jobs::DispatchFailureOutcome::AlreadySettled => {
            // The probe reported before we judged the dispatch failed — a function
            // that acks and then panics is exactly this. Its result stands; writing
            // a dispatch error over it would replace a real measurement with an
            // infrastructure complaint, and re-running the check would bill a
            // second execution for one scheduled slot.
            tracing::warn!(
                job_id = %row.id,
                synthetics_id = %row.synthetics_id,
                "[synthetics dispatcher] dispatch failed after the probe already reported — \
                 keeping the probe's result: {error_msg}"
            );
        }
        synthetics_jobs::DispatchFailureOutcome::DeadLettered => {
            // Only report what we actually recorded. `mark_failure` returns false
            // when the job was completed or reassigned between the budget check and
            // the ack, and a results-stream record cannot be taken back — so writing
            // one anyway would put a dispatch error next to the probe's real result
            // for the same job.
            if mark_failure(row, Some(error_msg), lease_sha256).await {
                report_to_stream(
                    row,
                    ingest_token,
                    &config::meta::synthetics::api_endpoint(),
                    error_msg,
                )
                .await;
            }
            // Lambda dispatch failures are an OO infrastructure issue — not the
            // customer's website being down. Do NOT send to customer alert
            // destinations.
        }
    }
}

#[cfg(test)]
mod lease_batch_tests {
    use super::{
        SyntheticsLocationRecord, function_error_text, invoke_error_text, lambda_payload,
        next_batch_limit, served_publicly, synthetics_jobs,
    };

    fn location(org_id: Option<&str>) -> SyntheticsLocationRecord {
        location_on(org_id, "private-org1-dc1")
    }

    fn location_on(org_id: Option<&str>, pool: &str) -> SyntheticsLocationRecord {
        SyntheticsLocationRecord {
            id: "loc".into(),
            org_id: org_id.map(str::to_string),
            kind: "private".into(),
            provider: "agent".into(),
            region: "dc1".into(),
            label: "dc1".into(),
            pool: pool.into(),
            enabled: true,
            created_at: 1,
            updated_at: 1,
        }
    }

    #[test]
    fn a_pool_claimed_by_a_private_location_is_never_leased_org_wide() {
        assert!(served_publicly(None));
        assert!(served_publicly(Some(&location(None))));
        assert!(!served_publicly(Some(&location(Some("org1")))));
        assert!(!served_publicly(Some(&location_on(
            Some("org1"),
            "corp-dc1"
        ))));
    }

    /// On upgrade, a private row made before the `private-` rule cannot block a managed venue.
    #[test]
    fn a_legacy_private_row_on_a_managed_pool_does_not_block_it() {
        for pool in [super::BROWSER_POOL, "net-aws-us-east-1"] {
            assert!(
                served_publicly(Some(&location_on(Some("org1"), pool))),
                "{pool}"
            );
        }
    }

    #[test]
    fn batch_limit_is_trimmed_to_the_tick_cap() {
        assert_eq!(next_batch_limit(10, 0, 100), 10);
        assert_eq!(next_batch_limit(10, 95, 100), 5);
        assert_eq!(next_batch_limit(10, 100, 100), 0);
        assert_eq!(next_batch_limit(10, 120, 100), 0);
    }

    #[test]
    fn lambda_failures_keep_only_metadata() {
        assert_eq!(
            function_error_text("fn", "us-east-1", "Unhandled", Some("req-1")),
            "Lambda function error (fn=fn region=us-east-1 kind=Unhandled request_id=req-1)"
        );
        assert_eq!(
            invoke_error_text("fn", "us-east-1", None, None),
            "Lambda invoke failed (fn=fn region=us-east-1 code=transport request_id=-)"
        );
        let source = include_str!("dispatcher.rs");
        let (body, _) = source.split_once("#[cfg(test)]").unwrap();
        assert!(!body.contains(".payload()"));
        assert!(!body.contains("{e:#?}"));
    }

    #[test]
    fn a_step_two_payload_carries_the_lease_and_no_probe_token() {
        let row = synthetics_jobs::LeasedRow {
            id: "job".into(),
            synthetics_id: "check".into(),
            synthetics_name: "name".into(),
            org_id: "org".into(),
            location: "aws-us-east-1".into(),
            env: None,
            pool: "aws-browser".into(),
            scheduled_ts: 1,
            valid_until: 2,
            dispatch_attempts: 1,
            run_id: "run".into(),
            browser_devices: None,
            steps_configured: 1,
            metadata: "{}".into(),
        };
        let step2 = lambda_payload(&row, None, "o2oi_x", false, Some("o2lease_job.s"));
        assert_eq!(step2["lease_token"], "o2lease_job.s");
        assert_eq!(step2["ingest_token"], "o2oi_x");
        assert!(step2.get("job_api_token").is_none());
        assert!(!step2.to_string().contains("o2syn_"));

        let step1 = lambda_payload(&row, Some("o2syn_t"), "o2oi_x", false, None);
        assert_eq!(step1["job_api_token"], "o2syn_t");
        assert!(step1.get("lease_token").is_none());
    }

    #[test]
    fn a_check_that_holds_a_ref_gets_no_ingest_token_in_its_payload() {
        let row = synthetics_jobs::LeasedRow {
            id: "job".into(),
            synthetics_id: "check".into(),
            synthetics_name: "name".into(),
            org_id: "org".into(),
            location: "aws-us-east-1".into(),
            env: None,
            pool: "aws-browser".into(),
            scheduled_ts: 1,
            valid_until: 2,
            dispatch_attempts: 1,
            run_id: "run".into(),
            browser_devices: None,
            steps_configured: 1,
            metadata: "{}".into(),
        };
        let payload = lambda_payload(&row, None, "o2oi_x", true, Some("o2lease_job.s"));
        assert!(payload.get("ingest_token").is_none());
        assert!(!payload.to_string().contains("o2oi_"));
        let plain = lambda_payload(&row, None, "o2oi_x", false, Some("o2lease_job.s"));
        assert_eq!(plain["ingest_token"], "o2oi_x");
    }
}
