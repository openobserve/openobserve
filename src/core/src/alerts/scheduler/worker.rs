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
use std::{collections::HashMap, sync::Arc};

use anyhow::Result;
use config::meta::telemetry_advisor::advisor_concurrency;
use tokio::{
    sync::{Mutex, OwnedSemaphorePermit, Semaphore, mpsc},
    time,
};

use super::handlers::handle_triggers;
use crate::db::scheduler::{Trigger, TriggerModule, pull as scheduler_pull};

/// A safety valve: recovery has no cut-off, and a second claim of a live run sends twice.
const ALERT_CLAIM_LIFETIME_SECS: i64 = 86_400;

#[derive(Debug, Clone)]
pub struct ScheduledJob {
    pub trace_id: String,
    pub trigger: Trigger,
    pub stop_keep_alive_tx: mpsc::Sender<()>,
    /// Held until the job is dropped, so the puller counts its worker as busy until then.
    pub idle_slot: Option<Arc<OwnedSemaphorePermit>>,
}

/// Configuration for the scheduler
#[derive(Clone)]
pub struct SchedulerConfig {
    pub alert_schedule_concurrency: i64,
    pub alert_schedule_timeout: i64,
    pub report_schedule_timeout: i64,
    pub poll_interval_secs: u64,
    pub keep_alive_interval_secs: u64,
}

impl SchedulerConfig {
    /// Four renewals per shorter lease, so a late renewal never lets `watch_timeout` hand a
    /// running job to another node.
    pub fn renewal_interval_secs(alert_timeout: i64, report_timeout: i64) -> u64 {
        std::cmp::max(10, std::cmp::min(alert_timeout, report_timeout) / 4) as u64
    }
}

/// Per-module pull/dispatch settings (A3/A4). Each module runs its own pull loop, cadence,
/// LIMIT budget, channel and worker pool, derived from a base [`SchedulerConfig`].
#[derive(Clone, Debug)]
pub struct ModuleSchedulerConfig {
    pub module: TriggerModule,
    /// LIMIT per pull, channel capacity, and worker-pool size for this module.
    pub concurrency: i64,
    /// Poll cadence for this module's puller, in seconds.
    pub poll_interval_secs: u64,
    /// How long a row this lane claims may be held before `watch_timeout` hands it to another
    /// node, in seconds. `None` keeps the shared `ZO_ALERT_SCHEDULE_TIMEOUT`.
    ///
    /// Only meaningful on a module-filtered lane: every row such a lane pulls belongs to its own
    /// module, so the lease applies to that module alone. The shared lane pulls a mix.
    pub lease_timeout_secs: Option<i64>,
}

/// Scheduler worker for processing triggers
#[derive(Clone)]
pub struct SchedulerWorker {
    pub id: usize,
    /// Module this worker's lane serves. `None` = shared/legacy pool (all modules).
    pub module: Option<TriggerModule>,
    pub config: SchedulerConfig,
    pub rx: Arc<Mutex<mpsc::Receiver<ScheduledJob>>>,
}

/// Scheduler job puller that fetches jobs from the database
#[derive(Clone)]
pub struct SchedulerJobPuller {
    pub tx: mpsc::Sender<ScheduledJob>,
    /// Module this puller claims. `None` = shared/legacy puller (all modules, global lock).
    pub module: Option<TriggerModule>,
    pub config: SchedulerConfig,
    /// One permit per idle worker: a claim starts its lease, so nothing is claimed to wait in
    /// line.
    idle_workers: Arc<Semaphore>,
}

/// One isolated pull-loop + worker-pool + channel. The scheduler runs a single lane
/// (`module = None`) in legacy mode, or one lane per module when per-module pullers are on.
struct SchedulerLane {
    workers: Vec<SchedulerWorker>,
    job_puller: SchedulerJobPuller,
}

/// Main scheduler that coordinates workers and the job puller
pub struct Scheduler {
    pub config: SchedulerConfig,
    /// Flattened union of every lane's workers (kept for introspection/tests).
    pub workers: Vec<SchedulerWorker>,
    lanes: Vec<SchedulerLane>,
}

impl SchedulerWorker {
    pub fn new(
        id: usize,
        module: Option<TriggerModule>,
        config: SchedulerConfig,
        rx: Arc<Mutex<mpsc::Receiver<ScheduledJob>>>,
    ) -> Self {
        Self {
            id,
            module,
            config,
            rx,
        }
    }

    pub async fn run(&self) -> Result<()> {
        loop {
            let cfg = config::get_config();
            if cfg.common.print_key_event {
                log::info!("[SCHEDULER][Worker-{}] Waiting for next job", self.id);
            }
            // Try to get next trigger with permit
            let job = {
                let mut rx = self.rx.lock().await;
                rx.recv().await
            };

            match job {
                Some(job) => {
                    let job_id = job.trigger.id;
                    let job_key = job.trigger.module_key.to_string();
                    if cfg.common.print_key_event {
                        log::info!(
                            "[SCHEDULER][Worker-{}] trace_id: {} Processing job[{}], trigger: {}",
                            self.id,
                            job.trace_id,
                            job_id,
                            job_key
                        );
                    }

                    // start a self print task to print the job id and job key every 10 seconds
                    // until the job is done
                    let watch_start = std::time::Instant::now();
                    let (watch_tx, mut watch_rx) = mpsc::channel::<()>(1);
                    if cfg.common.print_key_event {
                        let worker_id = self.id;
                        let job_id = job.trigger.id;
                        let trace_id = job.trace_id.clone();
                        let job_key = job_key.clone();
                        tokio::spawn(async move {
                            loop {
                                tokio::select! {
                                    _ = tokio::time::sleep(tokio::time::Duration::from_secs(10)) => {
                                        log::info!(
                                            "[SCHEDULER][Worker-{worker_id}] trace_id: {trace_id} Processing job[{job_id}], trigger: {job_key}, keep alive"
                                        );
                                    }
                                    _ = watch_rx.recv() => {
                                        break;
                                    }
                                }
                            }
                        });
                    }

                    // Process the trigger
                    let ret = self.handle_trigger(&job.trace_id, job.trigger).await;
                    // stop the watch task
                    drop(watch_tx);
                    if cfg.common.print_key_event {
                        log::info!(
                            "[SCHEDULER][Worker-{}] trace_id: {} Processing job[{job_id}], trigger: {job_key}, took: {} ms",
                            self.id,
                            job.trace_id,
                            watch_start.elapsed().as_millis() as f64
                        );
                    } else {
                        log::debug!(
                            "[SCHEDULER][Worker-{}] trace_id: {} Job[{}], trigger: {} done",
                            self.id,
                            job.trace_id,
                            job_id,
                            job_key
                        );
                    }

                    // Stop the keep alive for the job
                    if let Err(e) = job.stop_keep_alive_tx.send(()).await {
                        log::error!(
                            "[SCHEDULER][Worker-{}] trace_id: {} Error stopping keep alive for job[{}], trigger: {}, error: {}",
                            self.id,
                            job.trace_id,
                            job_id,
                            job_key,
                            e
                        );
                    }
                    if let Err(e) = ret {
                        log::error!(
                            "[SCHEDULER][Worker-{}] trace_id: {} Error handling job[{}], trigger: {}, error: {}",
                            self.id,
                            job.trace_id,
                            job_id,
                            job_key,
                            e
                        );
                    }
                }
                None => {
                    log::info!(
                        "[SCHEDULER][Worker-{}] Channel closed, no more work",
                        self.id
                    );
                    break;
                }
            }
        }
        log::info!("[SCHEDULER][Worker-{}] Exiting", self.id);
        Ok(())
    }

    /// Handles a given trigger
    pub async fn handle_trigger(&self, trace_id: &str, trigger: Trigger) -> Result<()> {
        let trace_id = trace_id.to_owned();
        // If there is any panic, it should not crash the scheduler worker
        let handler_job = tokio::spawn(async move {
            let trigger_key = trigger.module_key.to_string();
            if let Err(e) = handle_triggers(&trace_id, trigger).await {
                log::error!(
                    "[SCHEDULER] trace_id: {trace_id} Error handling trigger key {trigger_key}: {e}"
                );
            }
        });

        if let Err(e) = handler_job.await {
            return Err(anyhow::anyhow!("Error in handler: {}", e));
        }
        Ok(())
    }
}

impl SchedulerJobPuller {
    pub fn new(
        tx: mpsc::Sender<ScheduledJob>,
        module: Option<TriggerModule>,
        config: SchedulerConfig,
    ) -> Self {
        let workers = std::cmp::max(1, config.alert_schedule_concurrency) as usize;
        let idle_workers = Arc::new(Semaphore::new(workers));
        Self {
            tx,
            module,
            config,
            idle_workers,
        }
    }

    /// Each poll claims at most as many jobs as the lane has idle workers.
    pub async fn run(&self) -> Result<()> {
        let interval = self.config.poll_interval_secs;
        let mut interval = time::interval(time::Duration::from_secs(interval));
        interval.tick().await; // The first tick

        // Label for logs: the module this puller serves, or "all" for the shared/legacy puller.
        let module_label = self
            .module
            .as_ref()
            .map(|m| m.to_string())
            .unwrap_or_else(|| "all".to_string());

        loop {
            let cfg = config::get_config();
            // Check how many workers are available
            let trace_id = config::ider::generate_trace_id();
            if cfg.common.print_key_event {
                log::info!(
                    "[SCHEDULER][JobPuller-{trace_id}][{module_label}] Pulling jobs (interval={}s, budget={})",
                    self.config.poll_interval_secs,
                    self.config.alert_schedule_concurrency
                );
            }

            // Pull only as many jobs as we have workers
            let triggers = match self.pull().await {
                Ok(triggers) => triggers,
                Err(e) => {
                    log::error!("[SCHEDULER][JobPuller-{trace_id}] Error pulling triggers: {e}");
                    continue;
                }
            };

            if cfg.common.print_key_event {
                log::info!(
                    "[SCHEDULER][JobPuller-{trace_id}] Pulled {} jobs from scheduler",
                    triggers.len()
                );
            }

            // Print counts for each module
            if !triggers.is_empty() {
                let mut grouped_triggers: std::collections::HashMap<TriggerModule, Vec<&Trigger>> =
                    HashMap::new();

                // Group triggers by module
                for trigger in &triggers {
                    grouped_triggers
                        .entry(trigger.module.clone())
                        .or_default()
                        .push(trigger);
                }

                // Print counts for each module
                for (module, module_triggers) in &grouped_triggers {
                    log::debug!(
                        "[SCHEDULER] [JobPuller-{trace_id}] Pulled {module:?}: {} jobs",
                        module_triggers.len()
                    );
                }
            }

            // keep alive the jobs before sending them to the workers
            // but need to release the thread after the job is sent to the worker
            let mut jobs = Vec::with_capacity(triggers.len());
            for trigger in triggers {
                let job_id = trigger.id;
                let job_key = trigger.module_key.clone();
                let claim = trigger.module.completes_by_claim().then(|| trigger.clone());
                let max_lifetime_secs = keep_alive_lifetime_secs(
                    &trigger.module,
                    self.config.alert_schedule_timeout,
                    self.config.report_schedule_timeout,
                );
                let (tx, mut rx) = mpsc::channel::<()>(1);
                let idle_slot = self.take_idle_slot();
                let scheduled_job = ScheduledJob {
                    trace_id: trace_id.clone(),
                    trigger,
                    stop_keep_alive_tx: tx,
                    idle_slot,
                };
                jobs.push(scheduled_job);

                let trace_id_keep_alive = trace_id.clone();
                let ttl = self.config.keep_alive_interval_secs;
                let alert_timeout = self.config.alert_schedule_timeout;
                let report_timeout = self.config.report_schedule_timeout;
                tokio::task::spawn(async move {
                    let start_time = tokio::time::Instant::now();
                    let max_lifetime = tokio::time::Duration::from_secs(max_lifetime_secs as u64);

                    loop {
                        tokio::select! {
                            _ = tokio::time::sleep(tokio::time::Duration::from_secs(ttl)) => {}
                            _ = rx.recv() => {
                                log::debug!(
                                    "[SCHEDULER][JobPuller-{trace_id_keep_alive}] keep_alive for job[{job_id}] trigger[{job_key}] done"
                                );
                                return;
                            }
                        }

                        // Check if we've exceeded the maximum lifetime
                        if start_time.elapsed() >= max_lifetime {
                            log::warn!(
                                "[SCHEDULER][JobPuller-{trace_id_keep_alive}] keep_alive for job[{job_id}] trigger[{job_key}] exceeded maximum lifetime of {max_lifetime_secs}s, stopping"
                            );
                            return;
                        }

                        if let Some(claim) = claim.as_ref() {
                            match infra::scheduler::keep_alive_claim(
                                claim,
                                alert_timeout,
                                report_timeout,
                            )
                            .await
                            {
                                Ok(true) => {}
                                Ok(false) => {
                                    log::warn!(
                                        "[SCHEDULER][JobPuller-{trace_id_keep_alive}] claim for job[{job_id}] trigger[{job_key}] is stale; stopping keep_alive"
                                    );
                                    return;
                                }
                                Err(e) => log::error!(
                                    "[SCHEDULER][JobPuller-{trace_id_keep_alive}] keep_alive for claimed job[{job_id}] trigger[{job_key}] failed: {e}"
                                ),
                            }
                        } else if let Err(e) =
                            infra::scheduler::keep_alive(&[job_id], alert_timeout, report_timeout)
                                .await
                        {
                            log::error!(
                                "[SCHEDULER][JobPuller-{trace_id_keep_alive}] keep_alive for job[{job_id}] trigger[{job_key}] failed: {e}"
                            );
                        }
                        log::debug!(
                            "[SCHEDULER][JobPuller-{trace_id_keep_alive}] keep_alive extended for job[{job_id}] trigger[{job_key}]"
                        );
                    }
                });
            }

            // Send all jobs to be processed
            for job in jobs {
                let mut retry_ttl = 1;
                loop {
                    match self.tx.try_send(job.clone()) {
                        Ok(()) => {
                            break;
                        }
                        Err(mpsc::error::TrySendError::Closed(_)) => {
                            log::error!(
                                "[SCHEDULER][JobPuller-{trace_id}] Channel closed, exiting job puller",
                            );
                            return Ok(());
                        }
                        Err(mpsc::error::TrySendError::Full(_)) => {
                            log::warn!(
                                "[SCHEDULER][JobPuller-{trace_id}] Error sending job[{}] trigger[{}] to channel, all the workers are busy, retrying...",
                                job.trigger.id,
                                job.trigger.module_key
                            );
                            tokio::time::sleep(tokio::time::Duration::from_secs(retry_ttl)).await;
                            retry_ttl = std::cmp::min(retry_ttl * 2, 60);
                        }
                    }
                }
            }

            interval.tick().await;

            if self.tx.is_closed() {
                break;
            }
        }
        log::info!("[SCHEDULER] Job puller exiting");
        Ok(())
    }

    pub async fn pull(&self) -> Result<Vec<Trigger>> {
        let limit = self.pull_limit();
        if limit == 0 {
            return Ok(vec![]);
        }
        match scheduler_pull(
            limit,
            self.config.alert_schedule_timeout,
            self.config.report_schedule_timeout,
            self.module.clone(),
        )
        .await
        {
            Ok(triggers) => Ok(triggers),
            Err(e) => {
                log::error!("[SCHEDULER] Error pulling triggers: {e}");
                Ok(vec![])
            }
        }
    }

    fn take_idle_slot(&self) -> Option<Arc<OwnedSemaphorePermit>> {
        self.idle_workers
            .clone()
            .try_acquire_owned()
            .ok()
            .map(Arc::new)
    }

    fn pull_limit(&self) -> i64 {
        self.idle_workers.available_permits() as i64
    }
}

impl SchedulerLane {
    /// Build one isolated lane (channel + worker pool + puller). `module = None` is the
    /// shared/legacy lane that pulls all modules under the global lock; `Some(m)` pulls only
    /// that module. `concurrency` sizes the channel, the worker pool and the pull LIMIT together.
    fn new(module: Option<TriggerModule>, concurrency: i64, config: SchedulerConfig) -> Self {
        let max_workers = std::cmp::max(1, concurrency) as usize;

        // Channel capacity matches the worker count so back-pressure (channel-full retry in the
        // puller) kicks in exactly when all of this module's workers are busy. The puller owns the
        // sole sender; the channel stays open for the process lifetime because the puller loops
        // forever, so the lane doesn't retain its own copy.
        let (tx, rx) = mpsc::channel(max_workers);
        let rx = Arc::new(Mutex::new(rx));

        let workers = (0..max_workers)
            .map(|id| SchedulerWorker::new(id, module.clone(), config.clone(), rx.clone()))
            .collect();

        let job_puller = SchedulerJobPuller::new(tx, module.clone(), config.clone());

        Self {
            workers,
            job_puller,
        }
    }
}

impl Scheduler {
    /// Build the scheduler from the base config, honoring `ZO_SCHEDULER_PER_MODULE_PULLERS`.
    ///
    /// With the flag on, every module gets its own lane. With it off the legacy shared lane
    /// handles the mix — plus whatever [`always_on_module_configs`] says cannot be shared. That
    /// second half is the point: the flag is off by default, so a lane that only exists behind it
    /// does not exist in any deployment nobody has tuned.
    pub fn new(config: SchedulerConfig) -> Self {
        let cfg = config::get_config();
        if cfg.limit.scheduler_per_module_pullers {
            Self::new_with_modules(config.clone(), resolve_module_configs(&cfg, &config))
        } else {
            Self::new_with_shared_and_modules(
                config.clone(),
                always_on_module_configs(&cfg, &config),
            )
        }
    }

    /// Only the lanes of a region whose global jobs another region runs; None when it has none.
    pub fn region_local(config: SchedulerConfig) -> Option<Self> {
        let lanes = region_local_module_configs(&config);
        (!lanes.is_empty()).then(|| Self::new_with_modules(config, lanes))
    }

    /// Build the scheduler from an explicit set of per-module configs. An empty `module_configs`
    /// yields the single shared (legacy) lane; otherwise one lane per module and no shared lane.
    /// Kept separate from [`Scheduler::new`] so both paths are unit-testable without env mutation.
    pub fn new_with_modules(
        config: SchedulerConfig,
        module_configs: Vec<ModuleSchedulerConfig>,
    ) -> Self {
        let with_shared_lane = module_configs.is_empty();
        Self::build(config, module_configs, with_shared_lane)
    }

    /// Build the shared (legacy) lane and a dedicated lane for each of `module_configs`.
    ///
    /// `pull` claims each row under a per-module lock, so a module both lanes pull runs once.
    pub fn new_with_shared_and_modules(
        config: SchedulerConfig,
        module_configs: Vec<ModuleSchedulerConfig>,
    ) -> Self {
        Self::build(config, module_configs, true)
    }

    fn build(
        config: SchedulerConfig,
        module_configs: Vec<ModuleSchedulerConfig>,
        with_shared_lane: bool,
    ) -> Self {
        let mut lanes: Vec<SchedulerLane> = Vec::with_capacity(module_configs.len() + 1);
        if with_shared_lane {
            lanes.push(SchedulerLane::new(
                None,
                config.alert_schedule_concurrency,
                config.clone(),
            ));
        }
        for mc in module_configs {
            // Per-module config: override the LIMIT/worker budget, the poll cadence, and — where
            // the module asked for one — the lease it takes on the rows it claims.
            let mut module_cfg = config.clone();
            module_cfg.alert_schedule_concurrency = mc.concurrency;
            module_cfg.poll_interval_secs = mc.poll_interval_secs;
            if let Some(secs) = mc.lease_timeout_secs {
                module_cfg.alert_schedule_timeout = secs;
                module_cfg.keep_alive_interval_secs = SchedulerConfig::renewal_interval_secs(
                    secs,
                    module_cfg.report_schedule_timeout,
                );
            }
            lanes.push(SchedulerLane::new(
                Some(mc.module),
                mc.concurrency,
                module_cfg,
            ));
        }

        // Flattened view of every lane's workers (introspection/tests).
        let workers = lanes
            .iter()
            .flat_map(|p| p.workers.iter().cloned())
            .collect();

        Self {
            config,
            workers,
            lanes,
        }
    }

    pub async fn run(&self) -> Result<()> {
        log::debug!("Starting scheduler with {} lane(s)", self.lanes.len());

        // Spawn all workers across every lane.
        let worker_handles: Vec<_> = self
            .lanes
            .iter()
            .flat_map(|p| p.workers.iter())
            .map(|worker| {
                let worker = worker.clone();
                tokio::spawn(async move {
                    if let Err(e) = worker.run().await {
                        log::error!("[SCHEDULER][Worker] Error in worker: {e}");
                    }
                })
            })
            .collect();

        // Spawn one puller per lane.
        let puller_handles: Vec<_> = self
            .lanes
            .iter()
            .map(|p| {
                let puller = p.job_puller.clone();
                tokio::spawn(async move {
                    if let Err(e) = puller.run().await {
                        log::error!("[SCHEDULER] Error in job puller: {e}");
                    }
                })
            })
            .collect();

        // Wait for all pullers to complete.
        if let Err(e) = futures::future::try_join_all(puller_handles).await {
            log::error!("[SCHEDULER] Error waiting for puller to complete: {e}");
        }

        // Reaching here means every lane's puller returned, which normally only happens on
        // channel close / error — the scheduler otherwise runs for the process lifetime. We
        // deliberately do NOT try to force-close the worker channels here: the senders live in
        // `self.lanes` (and in each puller clone) behind `&self`, so we can't drop the originals,
        // and dropping a clone is a no-op. We just wait for in-flight workers to drain. A real
        // shutdown path would own those senders and drop them to signal the workers.
        if let Err(e) = futures::future::try_join_all(worker_handles).await {
            log::error!("[SCHEDULER] Error waiting for workers to complete: {e}");
        }

        log::info!("[SCHEDULER] Shutdown complete");
        Ok(())
    }
}

/// The longest a puller keeps a claim alive; a calibration pass bounds itself and may need longer.
fn keep_alive_lifetime_secs(
    module: &TriggerModule,
    alert_timeout: i64,
    report_timeout: i64,
) -> i64 {
    match module {
        TriggerModule::AlertCalibration => super::calibration::claim_lifetime_secs(),
        TriggerModule::Alert => ALERT_CLAIM_LIFETIME_SECS,
        TriggerModule::AutoObserve => autoobserve_claim_lifetime_secs(alert_timeout),
        TriggerModule::TelemetryAdvisor => super::telemetry_advisor::claim_lifetime_secs(),
        TriggerModule::SourceSilence => super::source_silence::claim_lifetime_secs(),
        TriggerModule::ThreatIntelFeed => super::threat_intel_feed::claim_lifetime_secs(),
        TriggerModule::SecurityHunt => super::security_hunt::claim_lifetime_secs(),
        _ => std::cmp::max(alert_timeout, report_timeout) * 3,
    }
}

/// Resolve the per-module pull budgets/cadences from config (A4). A per-module concurrency or
/// interval of `0` inherits the shared default — alert concurrency
/// (`ZO_ALERT_SCHEDULE_CONCURRENCY`) and the alert pull frequency (`ZO_ALERT_SCHEDULE_INTERVAL`)
/// respectively. Each non-alert module has its own concurrency AND cadence env var so its puller
/// can poll at its own rate; the alert lane simply reuses those two base vars (no duplicates).
/// Every `TriggerModule` variant gets a lane, AutoObserve only where the engine is on.
fn resolve_module_configs(
    cfg: &config::Config,
    base: &SchedulerConfig,
) -> Vec<ModuleSchedulerConfig> {
    let default_concurrency = base.alert_schedule_concurrency;
    let default_interval = base.poll_interval_secs;
    let pick_concurrency = |v: i64| if v > 0 { v } else { default_concurrency };
    let pick_interval = |v: i64| if v > 0 { v as u64 } else { default_interval };

    let mut configs = vec![
        ModuleSchedulerConfig {
            module: TriggerModule::Alert,
            // Alert is the base module: its budget and cadence ARE the shared defaults
            // (ZO_ALERT_SCHEDULE_CONCURRENCY / ZO_ALERT_SCHEDULE_INTERVAL), so no dedicated vars.
            concurrency: default_concurrency,
            poll_interval_secs: default_interval,
            lease_timeout_secs: None,
        },
        ModuleSchedulerConfig {
            module: TriggerModule::CompositeAlert,
            // Composite evaluation reuses the ordinary alert scheduler budget and
            // cadence (§9.4); it has no dedicated concurrency/interval vars.
            concurrency: default_concurrency,
            poll_interval_secs: default_interval,
            lease_timeout_secs: None,
        },
        ModuleSchedulerConfig {
            module: TriggerModule::FleetRollout,
            concurrency: default_concurrency,
            poll_interval_secs: default_interval,
            lease_timeout_secs: None,
        },
        ModuleSchedulerConfig {
            module: TriggerModule::Report,
            concurrency: pick_concurrency(cfg.limit.scheduler_report_concurrency),
            poll_interval_secs: pick_interval(cfg.limit.scheduler_report_interval),
            lease_timeout_secs: None,
        },
        ModuleSchedulerConfig {
            module: TriggerModule::DerivedStream,
            concurrency: pick_concurrency(cfg.limit.scheduler_derived_stream_concurrency),
            poll_interval_secs: pick_interval(cfg.limit.scheduler_derived_stream_interval),
            lease_timeout_secs: None,
        },
        ModuleSchedulerConfig {
            module: TriggerModule::Backfill,
            // Backfill is bulk/background: smallest budget (default 1), own (typically slower)
            // cadence.
            concurrency: std::cmp::max(1, cfg.limit.scheduler_backfill_concurrency),
            poll_interval_secs: pick_interval(cfg.limit.scheduler_backfill_interval),
            lease_timeout_secs: None,
        },
        ModuleSchedulerConfig {
            module: TriggerModule::AnomalyDetection,
            concurrency: pick_concurrency(cfg.limit.scheduler_anomaly_concurrency),
            poll_interval_secs: pick_interval(cfg.limit.scheduler_anomaly_interval),
            lease_timeout_secs: None,
        },
        ModuleSchedulerConfig {
            module: TriggerModule::Slo,
            concurrency: pick_concurrency(cfg.limit.scheduler_slo_concurrency),
            poll_interval_secs: pick_interval(cfg.limit.scheduler_slo_interval),
            lease_timeout_secs: None,
        },
        ModuleSchedulerConfig {
            // Its own lane on purpose: a bulk historical scan sharing a
            // budget with incremental SLI passes would starve them (§6b.9).
            module: TriggerModule::SloBackfill,
            concurrency: std::cmp::max(1, cfg.limit.scheduler_slo_backfill_concurrency),
            poll_interval_secs: pick_interval(cfg.limit.scheduler_slo_backfill_interval),
            lease_timeout_secs: None,
        },
        oncall_module_config(cfg, base),
        slack_sync_module_config(cfg, base),
        ModuleSchedulerConfig {
            module: TriggerModule::AlertCalibration,
            concurrency: std::cmp::max(1, cfg.limit.cpu_num as i64),
            poll_interval_secs: pick_interval(cfg.limit.scheduler_alert_calibration_interval),
            lease_timeout_secs: None,
        },
    ];
    // A node with the engine off must never claim the region's row.
    if autoobserve_lane_wanted() {
        configs.push(autoobserve_module_config(base));
    }
    if telemetry_advisor_lane_wanted() {
        configs.push(telemetry_advisor_module_config(base));
    }
    if eval_job_lane_wanted() {
        configs.push(eval_job_module_config(base));
    }
    if source_silence_lane_wanted() {
        configs.push(source_silence_module_config(base));
    }
    if security_hunt_lane_wanted() {
        configs.push(security_hunt_module_config(base));
    }
    if super::threat_intel_feed::lane_wanted() {
        configs.push(threat_intel_feed_module_config(base));
    }
    configs
}

/// The lanes that exist even when `ZO_SCHEDULER_PER_MODULE_PULLERS` is off.
///
/// Every other module degrades to "late" when it shares a lane, which is a nuisance a flag is the
/// right way out of. On-call escalation degrades to "nobody was woken up": a rung that says five
/// minutes has to fire in five minutes, and a paging timer behind a thousand queued alert
/// evaluations does not. So this one is not behind the flag — a deployment nobody has tuned is
/// precisely where the promise still has to hold.
///
/// Only AutoObserve joins, because the shared lane never pulls its row; others chose that lane.
fn always_on_module_configs(
    cfg: &config::Config,
    base: &SchedulerConfig,
) -> Vec<ModuleSchedulerConfig> {
    let mut lanes = Vec::new();
    // No escalation rows exist while the feature is off.
    if oncall_lane_wanted() {
        lanes.push(oncall_module_config(cfg, base));
        lanes.push(slack_sync_module_config(cfg, base));
    }
    if autoobserve_lane_wanted() {
        lanes.push(autoobserve_module_config(base));
    }
    if telemetry_advisor_lane_wanted() {
        lanes.push(telemetry_advisor_module_config(base));
    }
    if eval_job_lane_wanted() {
        lanes.push(eval_job_module_config(base));
    }
    if source_silence_lane_wanted() {
        lanes.push(source_silence_module_config(base));
    }
    if security_hunt_lane_wanted() {
        lanes.push(security_hunt_module_config(base));
    }
    if super::threat_intel_feed::lane_wanted() {
        lanes.push(threat_intel_feed_module_config(base));
    }
    lanes
}

/// Each region has its own AutoObserve row, so a region the job election passed over still runs it.
fn region_local_module_configs(base: &SchedulerConfig) -> Vec<ModuleSchedulerConfig> {
    if autoobserve_lane_wanted() {
        vec![autoobserve_module_config(base)]
    } else {
        Vec::new()
    }
}

/// The AutoObserve lane: its region has one engine row, so one worker is all it can use.
fn autoobserve_module_config(base: &SchedulerConfig) -> ModuleSchedulerConfig {
    ModuleSchedulerConfig {
        module: TriggerModule::AutoObserve,
        concurrency: 1,
        poll_interval_secs: first_positive(&[
            autoobserve_lane_interval_secs(),
            base.poll_interval_secs as i64,
        ]) as u64,
        lease_timeout_secs: None,
    }
}

/// Fixed by CPU count, not the alert setting: many org runs at once only queue on each other.
fn telemetry_advisor_module_config(base: &SchedulerConfig) -> ModuleSchedulerConfig {
    let cpu_num = config::get_config().limit.cpu_num;
    ModuleSchedulerConfig {
        module: TriggerModule::TelemetryAdvisor,
        concurrency: advisor_concurrency(cpu_num) as i64,
        poll_interval_secs: base.poll_interval_secs,
        lease_timeout_secs: None,
    }
}

/// Eval runs mostly wait on searches, so the lane gets a worker per CPU.
fn eval_job_module_config(base: &SchedulerConfig) -> ModuleSchedulerConfig {
    ModuleSchedulerConfig {
        module: TriggerModule::EvalJob,
        concurrency: std::cmp::max(1, config::get_config().limit.cpu_num as i64),
        poll_interval_secs: base.poll_interval_secs,
        lease_timeout_secs: None,
    }
}

/// A check is a stats read per source, so a quarter of the CPUs serves every org in time.
fn source_silence_module_config(base: &SchedulerConfig) -> ModuleSchedulerConfig {
    ModuleSchedulerConfig {
        module: TriggerModule::SourceSilence,
        concurrency: std::cmp::max(1, config::get_config().limit.cpu_num as i64 / 4),
        poll_interval_secs: base.poll_interval_secs,
        lease_timeout_secs: None,
    }
}

/// Each run is a handful of searches as the hunt owner, so a quarter of the CPUs is plenty.
fn security_hunt_module_config(base: &SchedulerConfig) -> ModuleSchedulerConfig {
    ModuleSchedulerConfig {
        module: TriggerModule::SecurityHunt,
        concurrency: std::cmp::max(1, config::get_config().limit.cpu_num as i64 / 4),
        poll_interval_secs: base.poll_interval_secs,
        lease_timeout_secs: None,
    }
}

/// Two workers: a sync mostly waits on its source, and feeds of one org must not crowd others.
fn threat_intel_feed_module_config(base: &SchedulerConfig) -> ModuleSchedulerConfig {
    ModuleSchedulerConfig {
        module: TriggerModule::ThreatIntelFeed,
        concurrency: 2,
        poll_interval_secs: base.poll_interval_secs,
        lease_timeout_secs: None,
    }
}

/// Whether this build, so configured, can produce escalation triggers at all.
#[cfg(feature = "enterprise")]
fn oncall_lane_wanted() -> bool {
    o2_enterprise::enterprise::common::config::get_config()
        .oncall
        .enabled
}

#[cfg(not(feature = "enterprise"))]
fn oncall_lane_wanted() -> bool {
    false
}

/// The on-call escalation lane's budget, cadence and lease.
///
/// Two config vocabularies name the same numbers and both are documented, so both are honoured
/// with a stated precedence rather than one silently losing: the generic scheduler var
/// (`ZO_SCHEDULER_ONCALL_*`) wins when set, because that is how every other module's lane is
/// tuned; otherwise the feature's own `O2_ONCALL_ESCALATION_*`, which the on-call docs point at;
/// otherwise the shared scheduler defaults.
fn oncall_module_config(cfg: &config::Config, base: &SchedulerConfig) -> ModuleSchedulerConfig {
    ModuleSchedulerConfig {
        // Its own lane so a paging timer is never queued behind an alert
        // evaluation backlog: the whole point of an escalation delay is
        // that it fires when it says it will.
        module: TriggerModule::OncallEscalation,
        concurrency: first_positive(&[
            cfg.limit.scheduler_oncall_concurrency,
            oncall_escalation_concurrency(),
            base.alert_schedule_concurrency,
        ]),
        poll_interval_secs: first_positive(&[
            cfg.limit.scheduler_oncall_interval,
            base.poll_interval_secs as i64,
        ]) as u64,
        // A lease is only overridable on a module-filtered lane, and this is one. An escalation
        // tick is a handful of DB reads and N sends, so it does not need the alert lane's budget;
        // shortening it is how a node that died mid-dispatch gets its rung retried sooner.
        lease_timeout_secs: match oncall_escalation_timeout_secs() {
            secs if secs > 0 => Some(secs),
            _ => None,
        },
    }
}

/// SY-8, D43: the Slack sync lane, its own, at the escalation lane's budget and cadence but
/// with the standard lease, so keep-alive renews a pass that waits on Slack before it lapses.
fn slack_sync_module_config(cfg: &config::Config, base: &SchedulerConfig) -> ModuleSchedulerConfig {
    ModuleSchedulerConfig {
        module: TriggerModule::OncallSlackSync,
        lease_timeout_secs: None,
        ..oncall_module_config(cfg, base)
    }
}

/// First value greater than zero, treating zero as "inherit the next one down". The last entry is
/// the floor and is assumed already sane; `SchedulerLane::new` clamps to at least one worker
/// regardless.
fn first_positive(candidates: &[i64]) -> i64 {
    candidates
        .iter()
        .copied()
        .find(|v| *v > 0)
        .unwrap_or_else(|| candidates.last().copied().unwrap_or(1))
}

#[cfg(feature = "enterprise")]
fn oncall_escalation_concurrency() -> i64 {
    o2_enterprise::enterprise::common::config::get_config()
        .oncall
        .escalation_concurrency
}

#[cfg(not(feature = "enterprise"))]
fn oncall_escalation_concurrency() -> i64 {
    0
}

#[cfg(feature = "enterprise")]
fn oncall_escalation_timeout_secs() -> i64 {
    o2_enterprise::enterprise::common::config::get_config()
        .oncall
        .escalation_timeout_secs
}

#[cfg(not(feature = "enterprise"))]
fn oncall_escalation_timeout_secs() -> i64 {
    0
}

#[cfg(feature = "enterprise")]
fn autoobserve_lane_wanted() -> bool {
    o2_enterprise::enterprise::autoobserve::is_enabled()
}

#[cfg(not(feature = "enterprise"))]
fn autoobserve_lane_wanted() -> bool {
    false
}

/// Security ships with every enterprise build; each org's job decides whether it is on.
fn source_silence_lane_wanted() -> bool {
    cfg!(feature = "enterprise")
}

/// Hunts are saved only on enterprise builds, so only they have rows to pull.
fn security_hunt_lane_wanted() -> bool {
    cfg!(feature = "enterprise")
}

#[cfg(feature = "enterprise")]
fn telemetry_advisor_lane_wanted() -> bool {
    o2_enterprise::enterprise::telemetry_advisor::is_enabled()
}

#[cfg(not(feature = "enterprise"))]
fn telemetry_advisor_lane_wanted() -> bool {
    false
}

#[cfg(feature = "enterprise")]
fn eval_job_lane_wanted() -> bool {
    o2_enterprise::enterprise::common::config::get_config()
        .llm_eval_config
        .enabled
}

#[cfg(not(feature = "enterprise"))]
fn eval_job_lane_wanted() -> bool {
    false
}

#[cfg(feature = "enterprise")]
fn autoobserve_lane_interval_secs() -> i64 {
    o2_enterprise::enterprise::common::config::get_config()
        .autoobserve
        .lane_interval_secs
}

#[cfg(not(feature = "enterprise"))]
fn autoobserve_lane_interval_secs() -> i64 {
    0
}

#[cfg(feature = "enterprise")]
fn autoobserve_claim_lifetime_secs(_alert_timeout: i64) -> i64 {
    o2_enterprise::enterprise::autoobserve::job::claim_lifetime_secs()
}

#[cfg(not(feature = "enterprise"))]
fn autoobserve_claim_lifetime_secs(alert_timeout: i64) -> i64 {
    alert_timeout
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_config() -> SchedulerConfig {
        SchedulerConfig {
            alert_schedule_concurrency: 3,
            alert_schedule_timeout: 60,
            report_schedule_timeout: 120,
            poll_interval_secs: 10,
            keep_alive_interval_secs: 30,
        }
    }

    #[test]
    fn test_scheduler_new_creates_correct_worker_count() {
        let cfg = make_config();
        let scheduler = Scheduler::new(cfg.clone());
        assert_eq!(
            shared_lane_workers(&scheduler),
            cfg.alert_schedule_concurrency as usize
        );
    }

    #[test]
    fn test_scheduler_new_single_worker() {
        let cfg = SchedulerConfig {
            alert_schedule_concurrency: 1,
            ..make_config()
        };
        let scheduler = Scheduler::new(cfg);
        assert_eq!(shared_lane_workers(&scheduler), 1);
    }

    // On-call adds its own lanes when enabled, so only the shared lane is sized by the base config.
    fn shared_lane_workers(scheduler: &Scheduler) -> usize {
        scheduler
            .workers
            .iter()
            .filter(|worker| worker.module.is_none())
            .count()
    }

    #[test]
    fn test_scheduler_worker_new_stores_id() {
        let (tx, rx) = mpsc::channel(1);
        let rx = Arc::new(Mutex::new(rx));
        drop(tx);
        let worker = SchedulerWorker::new(7, None, make_config(), rx);
        assert_eq!(worker.id, 7);
        assert_eq!(worker.module, None);
    }

    #[test]
    fn test_scheduler_job_puller_new() {
        let (tx, _rx) = mpsc::channel(1);
        let puller = SchedulerJobPuller::new(tx, Some(TriggerModule::Alert), make_config());
        assert_eq!(puller.config.poll_interval_secs, 10);
        assert_eq!(puller.config.alert_schedule_concurrency, 3);
        assert_eq!(puller.module, Some(TriggerModule::Alert));
    }

    #[test]
    fn test_scheduler_new_with_modules_empty_is_legacy_single_lane() {
        // Empty module list => one shared lane with `alert_schedule_concurrency` workers,
        // all module = None (legacy behavior).
        let cfg = make_config();
        let scheduler = Scheduler::new_with_modules(cfg.clone(), vec![]);
        assert_eq!(scheduler.lanes.len(), 1);
        assert_eq!(
            scheduler.workers.len(),
            cfg.alert_schedule_concurrency as usize
        );
        assert!(scheduler.workers.iter().all(|w| w.module.is_none()));
    }

    #[test]
    fn test_scheduler_new_with_modules_builds_one_lane_per_module() {
        let cfg = make_config();
        let module_configs = vec![
            ModuleSchedulerConfig {
                module: TriggerModule::Alert,
                concurrency: 4,
                poll_interval_secs: 10,
                lease_timeout_secs: None,
            },
            ModuleSchedulerConfig {
                module: TriggerModule::Backfill,
                concurrency: 1,
                poll_interval_secs: 30,
                lease_timeout_secs: None,
            },
        ];
        let scheduler = Scheduler::new_with_modules(cfg, module_configs);
        // One lane per module config, workers == sum of per-module concurrencies.
        assert_eq!(scheduler.lanes.len(), 2);
        assert_eq!(scheduler.workers.len(), 4 + 1);
        // Each worker is tagged with its module.
        let alert_workers = scheduler
            .workers
            .iter()
            .filter(|w| w.module == Some(TriggerModule::Alert))
            .count();
        let backfill_workers = scheduler
            .workers
            .iter()
            .filter(|w| w.module == Some(TriggerModule::Backfill))
            .count();
        assert_eq!(alert_workers, 4);
        assert_eq!(backfill_workers, 1);
    }

    #[test]
    fn test_scheduler_new_with_modules_concurrency_floor() {
        // A zero/negative module concurrency must still yield at least one worker.
        let cfg = make_config();
        let module_configs = vec![ModuleSchedulerConfig {
            module: TriggerModule::Report,
            concurrency: 0,
            poll_interval_secs: 10,
            lease_timeout_secs: None,
        }];
        let scheduler = Scheduler::new_with_modules(cfg, module_configs);
        assert_eq!(scheduler.lanes.len(), 1);
        assert_eq!(scheduler.workers.len(), 1);
    }

    fn find_module(
        configs: &[ModuleSchedulerConfig],
        module: TriggerModule,
    ) -> ModuleSchedulerConfig {
        configs
            .iter()
            .find(|c| c.module == module)
            .cloned()
            .unwrap_or_else(|| panic!("module {module:?} missing from resolved configs"))
    }

    #[test]
    fn claim_fenced_modules_keep_alive_only_their_own_claim() {
        assert!(TriggerModule::FleetRollout.completes_by_claim());
        // D43: the sync pass ends its row by its own fenced finish.
        assert!(TriggerModule::OncallSlackSync.completes_by_claim());
        assert!(TriggerModule::CompositeAlert.completes_by_claim());
        assert!(!TriggerModule::Alert.completes_by_claim());
    }

    #[test]
    fn test_keep_alive_outlasts_a_whole_alert_run() {
        assert_eq!(
            keep_alive_lifetime_secs(&TriggerModule::Alert, 300, 300),
            86_400
        );
        assert_eq!(
            keep_alive_lifetime_secs(&TriggerModule::Report, 300, 300),
            900
        );
    }

    #[test]
    fn test_resolve_module_configs_covers_every_module_once() {
        // Every TriggerModule variant must get exactly one lane config, else its rows would
        // never be pulled once per-module pullers are enabled.
        let cfg = config::Config::default();
        let configs = resolve_module_configs(&cfg, &make_config());
        let mut all = vec![
            TriggerModule::Alert,
            TriggerModule::CompositeAlert,
            TriggerModule::Report,
            TriggerModule::DerivedStream,
            TriggerModule::Backfill,
            TriggerModule::AnomalyDetection,
            TriggerModule::Slo,
            TriggerModule::SloBackfill,
            TriggerModule::OncallEscalation,
            TriggerModule::AlertCalibration,
            TriggerModule::FleetRollout,
            TriggerModule::OncallSlackSync,
            TriggerModule::AutoObserve,
            TriggerModule::TelemetryAdvisor,
            TriggerModule::EvalJob,
            TriggerModule::SourceSilence,
            TriggerModule::SecurityHunt,
            TriggerModule::ThreatIntelFeed,
        ];
        all.retain(|m| *m != TriggerModule::AutoObserve || autoobserve_lane_wanted());
        all.retain(|m| *m != TriggerModule::TelemetryAdvisor || telemetry_advisor_lane_wanted());
        all.retain(|m| *m != TriggerModule::SourceSilence || source_silence_lane_wanted());
        all.retain(|m| *m != TriggerModule::SecurityHunt || security_hunt_lane_wanted());
        let feeds_wanted = super::super::threat_intel_feed::lane_wanted();
        all.retain(|m| *m != TriggerModule::ThreatIntelFeed || feeds_wanted);
        all.retain(|m| *m != TriggerModule::EvalJob || eval_job_lane_wanted());
        assert_eq!(configs.len(), all.len());
        let modules: std::collections::HashSet<_> =
            configs.iter().map(|c| c.module.clone()).collect();
        assert_eq!(
            modules.len(),
            all.len(),
            "duplicate module in resolved configs"
        );
        for m in all {
            assert!(modules.contains(&m), "missing module {m:?}");
        }
    }

    #[test]
    fn retired_query_recommendations_has_no_scheduler_lane() {
        let base = make_config();
        let cfg = config::Config::default();
        assert!(
            resolve_module_configs(&cfg, &base)
                .into_iter()
                .chain(always_on_module_configs(&cfg, &base))
                .all(|lane| lane.module != TriggerModule::QueryRecommendations)
        );
    }

    #[test]
    fn test_resolve_module_configs_zero_inherits_base_defaults() {
        // With all per-module vars at 0, every module inherits the base (alert) concurrency and
        // the alert pull frequency (interval) — except backfill, whose concurrency floors to 1.
        let base = make_config(); // concurrency 3, interval 10
        let cfg = config::Config::default();
        let configs = resolve_module_configs(&cfg, &base);

        // On-call is excluded: it inherits the base only after its own
        // `O2_ONCALL_ESCALATION_CONCURRENCY` has had its say, which
        // `test_oncall_lane_prefers_the_scheduler_var_then_the_feature_var` covers.
        for m in [
            TriggerModule::Alert,
            TriggerModule::CompositeAlert,
            TriggerModule::Report,
            TriggerModule::DerivedStream,
            TriggerModule::AnomalyDetection,
            TriggerModule::Slo,
        ] {
            let c = find_module(&configs, m.clone());
            assert_eq!(c.concurrency, 3, "{m:?} should inherit base concurrency");
            assert_eq!(
                c.poll_interval_secs, 10,
                "{m:?} should inherit the alert pull frequency"
            );
        }

        let backfill = find_module(&configs, TriggerModule::Backfill);
        assert_eq!(backfill.concurrency, 1, "backfill floors to 1");
        assert_eq!(
            backfill.poll_interval_secs, 10,
            "backfill inherits the alert pull frequency"
        );

        // SLO backfill floors to 1 for the same reason the alert backfill
        // does: a bulk historical scan must never crowd out the incremental
        // passes that alerts read from.
        let slo_backfill = find_module(&configs, TriggerModule::SloBackfill);
        assert_eq!(slo_backfill.concurrency, 1, "slo backfill floors to 1");
        assert_eq!(slo_backfill.poll_interval_secs, 10);
    }

    #[test]
    fn test_resolve_module_configs_concurrency_overrides_take_effect() {
        let base = make_config(); // alert concurrency 3
        let mut cfg = config::Config::default();
        cfg.limit.scheduler_report_concurrency = 7;
        cfg.limit.scheduler_derived_stream_concurrency = 8;
        cfg.limit.scheduler_anomaly_concurrency = 4;
        cfg.limit.scheduler_backfill_concurrency = 3;
        cfg.limit.scheduler_slo_concurrency = 5;
        cfg.limit.scheduler_slo_backfill_concurrency = 2;
        let configs = resolve_module_configs(&cfg, &base);

        // Alert has no dedicated var: it reuses the base (ZO_ALERT_SCHEDULE_CONCURRENCY).
        assert_eq!(find_module(&configs, TriggerModule::Alert).concurrency, 3);
        assert_eq!(find_module(&configs, TriggerModule::Report).concurrency, 7);
        assert_eq!(
            find_module(&configs, TriggerModule::DerivedStream).concurrency,
            8
        );
        assert_eq!(
            find_module(&configs, TriggerModule::AnomalyDetection).concurrency,
            4
        );
        assert_eq!(
            find_module(&configs, TriggerModule::Backfill).concurrency,
            3
        );
        assert_eq!(find_module(&configs, TriggerModule::Slo).concurrency, 5);
        assert_eq!(
            find_module(&configs, TriggerModule::SloBackfill).concurrency,
            2
        );
    }

    #[test]
    fn test_alert_calibration_lane_is_sized_by_the_cpu_count() {
        let base = make_config(); // alert concurrency 3
        let mut cfg = config::Config::default();
        cfg.limit.cpu_num = 6;
        let configs = resolve_module_configs(&cfg, &base);
        assert_eq!(
            find_module(&configs, TriggerModule::AlertCalibration).concurrency,
            6
        );

        cfg.limit.cpu_num = 0;
        let configs = resolve_module_configs(&cfg, &base);
        assert_eq!(
            find_module(&configs, TriggerModule::AlertCalibration).concurrency,
            1,
            "a lane with no workers would never pull"
        );
    }

    #[test]
    fn test_resolve_module_configs_interval_overrides_are_per_module() {
        // Each module has its own cadence env var; a non-zero value wins, 0 inherits the alert
        // pull frequency. Set a distinct interval per module and verify no cross-talk.
        let base = make_config(); // interval 10
        let mut cfg = config::Config::default();
        cfg.limit.scheduler_report_interval = 15;
        cfg.limit.scheduler_derived_stream_interval = 120;
        cfg.limit.scheduler_backfill_interval = 60;
        cfg.limit.scheduler_anomaly_interval = 30;
        cfg.limit.scheduler_slo_interval = 45;
        cfg.limit.scheduler_slo_backfill_interval = 300;
        // query_reco left at 0 → inherits the alert pull frequency (10)
        let configs = resolve_module_configs(&cfg, &base);

        // Alert has no dedicated var: it reuses the base (ZO_ALERT_SCHEDULE_INTERVAL).
        assert_eq!(
            find_module(&configs, TriggerModule::Alert).poll_interval_secs,
            10
        );
        assert_eq!(
            find_module(&configs, TriggerModule::Report).poll_interval_secs,
            15
        );
        assert_eq!(
            find_module(&configs, TriggerModule::DerivedStream).poll_interval_secs,
            120
        );
        assert_eq!(
            find_module(&configs, TriggerModule::Backfill).poll_interval_secs,
            60
        );
        assert_eq!(
            find_module(&configs, TriggerModule::AnomalyDetection).poll_interval_secs,
            30
        );
        assert_eq!(
            find_module(&configs, TriggerModule::Slo).poll_interval_secs,
            45
        );
        assert_eq!(
            find_module(&configs, TriggerModule::SloBackfill).poll_interval_secs,
            300
        );
    }

    // -----------------------------------------------------------------------
    // On-call lane (F-23): a paging timer must not share the alert lane in a
    // deployment nobody has tuned.
    // -----------------------------------------------------------------------

    /// The shared lane keeps every module, and the named modules get one more lane each — the
    /// shape a stock deployment now runs: legacy behaviour for everything, plus a lane whose rows
    /// can be claimed while the shared lane is busy.
    #[test]
    fn test_shared_and_modules_builds_both_kinds_of_lane() {
        let cfg = make_config();
        let scheduler = Scheduler::new_with_shared_and_modules(
            cfg.clone(),
            vec![ModuleSchedulerConfig {
                module: TriggerModule::OncallEscalation,
                concurrency: 2,
                poll_interval_secs: 5,
                lease_timeout_secs: Some(45),
            }],
        );
        assert_eq!(scheduler.lanes.len(), 2);
        assert_eq!(
            scheduler
                .workers
                .iter()
                .filter(|w| w.module.is_none())
                .count(),
            cfg.alert_schedule_concurrency as usize,
            "the shared lane must keep its full worker pool"
        );
        assert_eq!(
            scheduler
                .workers
                .iter()
                .filter(|w| w.module == Some(TriggerModule::OncallEscalation))
                .count(),
            2
        );
    }

    /// A lane-level lease override has to reach the puller, since that is what `pull` binds as
    /// the row's `end_time`. Setting it on the struct and dropping it on the floor would look
    /// exactly like honouring it.
    #[test]
    fn test_lease_timeout_override_reaches_the_lane() {
        let cfg = make_config(); // alert_schedule_timeout 60
        let scheduler = Scheduler::new_with_modules(
            cfg,
            vec![
                ModuleSchedulerConfig {
                    module: TriggerModule::OncallEscalation,
                    concurrency: 1,
                    poll_interval_secs: 5,
                    lease_timeout_secs: Some(45),
                },
                ModuleSchedulerConfig {
                    module: TriggerModule::Alert,
                    concurrency: 1,
                    poll_interval_secs: 10,
                    lease_timeout_secs: None,
                },
            ],
        );
        let oncall = scheduler
            .lanes
            .iter()
            .find(|l| l.job_puller.module == Some(TriggerModule::OncallEscalation))
            .expect("on-call lane");
        assert_eq!(oncall.job_puller.config.alert_schedule_timeout, 45);

        let alert = scheduler
            .lanes
            .iter()
            .find(|l| l.job_puller.module == Some(TriggerModule::Alert))
            .expect("alert lane");
        assert_eq!(
            alert.job_puller.config.alert_schedule_timeout, 60,
            "a lane that asked for no override keeps ZO_ALERT_SCHEDULE_TIMEOUT"
        );
    }

    #[test]
    fn test_every_lane_lease_survives_a_missed_renewal() {
        let cfg = config::get_config();
        let base = super::super::scheduler_config();
        let mut modules = resolve_module_configs(&cfg, &base);
        // OSS builds leave the on-call lease unset; 60 s is the enterprise default.
        modules.retain(|m| m.module != TriggerModule::OncallEscalation);
        modules.push(ModuleSchedulerConfig {
            module: TriggerModule::OncallEscalation,
            concurrency: 1,
            poll_interval_secs: 5,
            lease_timeout_secs: Some(60),
        });
        let scheduler = Scheduler::new_with_shared_and_modules(base, modules);
        for lane in &scheduler.lanes {
            let c = &lane.job_puller.config;
            let interval = c.keep_alive_interval_secs as i64;
            for lease in [c.alert_schedule_timeout, c.report_schedule_timeout] {
                assert!(
                    lease >= 2 * interval,
                    "lane {:?}: lease {lease}s, renewal every {interval}s",
                    lane.job_puller.module
                );
            }
        }
    }

    /// `ZO_SCHEDULER_ONCALL_CONCURRENCY` is the generic per-module knob and wins when set;
    /// `O2_ONCALL_ESCALATION_CONCURRENCY` is the feature's own and is the fallback. Both are
    /// documented, so neither may be silently ignored.
    #[test]
    fn test_oncall_lane_prefers_the_scheduler_var_then_the_feature_var() {
        let base = make_config(); // alert concurrency 3
        let mut cfg = config::Config::default();
        cfg.limit.scheduler_oncall_concurrency = 9;
        assert_eq!(
            oncall_module_config(&cfg, &base).concurrency,
            9,
            "an explicitly set scheduler var wins"
        );

        cfg.limit.scheduler_oncall_concurrency = 0;
        let inherited = oncall_module_config(&cfg, &base).concurrency;
        let feature_default = oncall_escalation_concurrency();
        if feature_default > 0 {
            assert_eq!(
                inherited, feature_default,
                "with the scheduler var unset, the feature's own knob decides"
            );
        } else {
            assert_eq!(
                inherited, base.alert_schedule_concurrency,
                "with neither set, the shared scheduler default decides"
            );
        }
    }

    /// The timeout knob has no `ZO_SCHEDULER_*` twin, so it either reaches the lane or it does
    /// nothing at all — which is the state this fix found it in.
    #[test]
    fn test_oncall_lease_timeout_tracks_the_feature_knob() {
        let cfg = config::Config::default();
        let resolved = oncall_module_config(&cfg, &make_config()).lease_timeout_secs;
        let declared = oncall_escalation_timeout_secs();
        if declared > 0 {
            assert_eq!(resolved, Some(declared));
        } else {
            assert_eq!(
                resolved, None,
                "no declared timeout means the shared one is left alone"
            );
        }
    }

    /// An OSS build has no escalation engine, so the extra lane would poll for rows that cannot
    /// exist. The enterprise arm is covered by the toggle's own default being off.
    #[test]
    fn test_always_on_lane_is_empty_when_oncall_cannot_page() {
        let cfg = config::Config::default();
        let base = make_config();
        if !oncall_lane_wanted() {
            let lanes = always_on_module_configs(&cfg, &base);
            assert!(
                lanes
                    .iter()
                    .all(|l| l.module != TriggerModule::OncallEscalation)
            );
        } else {
            let modules: Vec<_> = always_on_module_configs(&cfg, &base)
                .into_iter()
                .map(|l| l.module)
                .collect();
            let mut expected = vec![
                TriggerModule::OncallEscalation,
                TriggerModule::OncallSlackSync,
            ];
            if autoobserve_lane_wanted() {
                expected.push(TriggerModule::AutoObserve);
            }
            if telemetry_advisor_lane_wanted() {
                expected.push(TriggerModule::TelemetryAdvisor);
            }
            if eval_job_lane_wanted() {
                expected.push(TriggerModule::EvalJob);
            }
            if source_silence_lane_wanted() {
                expected.push(TriggerModule::SourceSilence);
            }
            if security_hunt_lane_wanted() {
                expected.push(TriggerModule::SecurityHunt);
            }
            if super::super::threat_intel_feed::lane_wanted() {
                expected.push(TriggerModule::ThreatIntelFeed);
            }
            assert_eq!(
                modules, expected,
                "on-call gets its lanes, AutoObserve its own"
            );
        }
    }

    /// SY-8, D43: the Slack sync lane has the escalation lane's budget and cadence in both puller
    /// modes, but the standard lease (no escalation timeout), so keep-alive renews it in time.
    #[test]
    fn test_slack_sync_lane_takes_the_oncall_cadence_and_the_standard_lease() {
        let base = make_config();
        for oncall_interval in [7, 0] {
            let mut cfg = config::Config::default();
            cfg.limit.scheduler_oncall_interval = oncall_interval;
            let escalation = oncall_module_config(&cfg, &base);
            let sync = slack_sync_module_config(&cfg, &base);
            assert_eq!(sync.module, TriggerModule::OncallSlackSync);
            assert_eq!(
                (
                    sync.concurrency,
                    sync.poll_interval_secs,
                    sync.lease_timeout_secs
                ),
                (escalation.concurrency, escalation.poll_interval_secs, None),
                "ZO_SCHEDULER_ONCALL_INTERVAL={oncall_interval}"
            );
            let per_module = resolve_module_configs(&cfg, &base);
            assert_eq!(
                per_module
                    .iter()
                    .filter(|c| c.module == TriggerModule::OncallSlackSync)
                    .count(),
                1,
                "per-module pullers"
            );
            if oncall_lane_wanted() {
                assert!(
                    always_on_module_configs(&cfg, &base)
                        .iter()
                        .any(|c| c.module == TriggerModule::OncallSlackSync),
                    "always-on lanes"
                );
            }
        }
    }

    #[test]
    fn test_autoobserve_lane_is_one_worker_on_its_own_puller() {
        let lane = autoobserve_module_config(&make_config());
        assert_eq!(lane.module, TriggerModule::AutoObserve);
        assert_eq!(lane.concurrency, 1);
        assert_eq!(lane.poll_interval_secs, 10);
        let lanes = always_on_module_configs(&config::Config::default(), &make_config());
        assert_eq!(
            lanes.iter().any(|l| l.module == TriggerModule::AutoObserve),
            autoobserve_lane_wanted()
        );
        assert!(TriggerModule::AutoObserve.completes_by_claim());
    }

    #[test]
    fn test_a_node_with_the_engine_off_has_no_lane_for_its_row() {
        let cfg = config::Config::default();
        let base = make_config();
        let has_lane = |lanes: Vec<ModuleSchedulerConfig>| {
            lanes.iter().any(|l| l.module == TriggerModule::AutoObserve)
        };
        let wanted = autoobserve_lane_wanted();
        assert_eq!(has_lane(resolve_module_configs(&cfg, &base)), wanted);
        assert_eq!(has_lane(always_on_module_configs(&cfg, &base)), wanted);
        assert!(TriggerModule::AutoObserve.hidden_from_older_pullers());
    }

    #[test]
    fn test_a_region_outside_the_job_election_runs_only_its_autoobserve_lane() {
        let wanted = autoobserve_lane_wanted();
        let modules: Vec<TriggerModule> = region_local_module_configs(&make_config())
            .into_iter()
            .map(|l| l.module)
            .collect();
        let own = if wanted {
            vec![TriggerModule::AutoObserve]
        } else {
            vec![]
        };
        assert_eq!(modules, own);
        let lanes = Scheduler::region_local(make_config()).map(|s| s.lanes.len());
        assert_eq!(lanes, wanted.then_some(1), "no shared lane");
    }

    #[test]
    fn test_the_threat_intel_feed_lane_runs_in_the_elected_region_on_two_workers() {
        let lane = threat_intel_feed_module_config(&make_config());
        assert_eq!(
            (lane.module.clone(), lane.concurrency),
            (TriggerModule::ThreatIntelFeed, 2)
        );
        let wanted = super::super::threat_intel_feed::lane_wanted();
        let has_lane = |lanes: Vec<ModuleSchedulerConfig>| {
            lanes
                .iter()
                .any(|l| l.module == TriggerModule::ThreatIntelFeed)
        };
        let cfg = config::Config::default();
        assert_eq!(
            has_lane(always_on_module_configs(&cfg, &make_config())),
            wanted
        );
        assert_eq!(
            has_lane(resolve_module_configs(&cfg, &make_config())),
            wanted
        );
        assert!(!has_lane(region_local_module_configs(&make_config())));
        assert_eq!(
            keep_alive_lifetime_secs(&TriggerModule::ThreatIntelFeed, 300, 300),
            super::super::threat_intel_feed::claim_lifetime_secs()
        );
    }

    #[test]
    fn test_the_advisor_lane_is_its_own_and_never_region_local() {
        let lane = telemetry_advisor_module_config(&make_config());
        assert_eq!(
            (lane.module.clone(), lane.concurrency),
            (
                TriggerModule::TelemetryAdvisor,
                advisor_concurrency(config::get_config().limit.cpu_num) as i64
            )
        );
        assert!(TriggerModule::TelemetryAdvisor.hidden_from_older_pullers());
        let wanted = telemetry_advisor_lane_wanted();
        let has_lane = |lanes: Vec<ModuleSchedulerConfig>| {
            lanes
                .iter()
                .any(|l| l.module == TriggerModule::TelemetryAdvisor)
        };
        let cfg = config::Config::default();
        assert_eq!(
            has_lane(always_on_module_configs(&cfg, &make_config())),
            wanted
        );
        assert_eq!(
            has_lane(resolve_module_configs(&cfg, &make_config())),
            wanted
        );
        assert!(!has_lane(region_local_module_configs(&make_config())));
    }

    #[test]
    fn test_the_source_silence_lane_is_its_own_and_never_region_local() {
        let lane = source_silence_module_config(&make_config());
        assert_eq!(lane.module, TriggerModule::SourceSilence);
        assert!(lane.concurrency >= 1);
        let wanted = source_silence_lane_wanted();
        let has_lane = |lanes: Vec<ModuleSchedulerConfig>| {
            lanes
                .iter()
                .any(|l| l.module == TriggerModule::SourceSilence)
        };
        let cfg = config::Config::default();
        assert_eq!(
            has_lane(always_on_module_configs(&cfg, &make_config())),
            wanted
        );
        assert_eq!(
            has_lane(resolve_module_configs(&cfg, &make_config())),
            wanted
        );
        assert!(!has_lane(region_local_module_configs(&make_config())));
    }

    #[test]
    fn test_the_security_hunt_lane_is_its_own_and_runs_only_in_the_elected_region() {
        let lane = security_hunt_module_config(&make_config());
        assert_eq!(lane.module, TriggerModule::SecurityHunt);
        assert!(lane.concurrency >= 1);
        let wanted = security_hunt_lane_wanted();
        let has_lane = |lanes: Vec<ModuleSchedulerConfig>| {
            lanes
                .iter()
                .any(|l| l.module == TriggerModule::SecurityHunt)
        };
        let cfg = config::Config::default();
        assert_eq!(
            has_lane(always_on_module_configs(&cfg, &make_config())),
            wanted
        );
        assert_eq!(
            has_lane(resolve_module_configs(&cfg, &make_config())),
            wanted
        );
        assert!(
            !has_lane(region_local_module_configs(&make_config())),
            "a region outside the job election runs only AutoObserve's region-local lane"
        );
        assert_eq!(
            keep_alive_lifetime_secs(&TriggerModule::SecurityHunt, 1, 1),
            super::super::security_hunt::claim_lifetime_secs()
        );
    }

    #[test]
    fn test_a_puller_claims_only_into_idle_workers() {
        let (tx, _rx) = mpsc::channel(1);
        for module in [None, Some(TriggerModule::Alert)] {
            let puller = SchedulerJobPuller::new(tx.clone(), module, make_config());
            let running: Vec<_> = (0..3).map(|_| puller.take_idle_slot()).collect();
            assert!(running.iter().all(Option::is_some));
            assert_eq!(puller.pull_limit(), 0);
            assert!(puller.take_idle_slot().is_none());
            drop(running);
            assert_eq!(puller.pull_limit(), 3);
        }
    }

    #[test]
    fn test_first_positive_walks_down_to_the_floor() {
        assert_eq!(first_positive(&[5, 7, 3]), 5);
        assert_eq!(first_positive(&[0, 7, 3]), 7);
        assert_eq!(first_positive(&[0, 0, 3]), 3);
        // A negative reads as "unset", not as a budget.
        assert_eq!(first_positive(&[-1, 0, 3]), 3);
        // Everything unset falls back to the last candidate even when it is not positive; the
        // lane clamps to one worker, so this cannot produce a lane with none.
        assert_eq!(first_positive(&[0, 0, 0]), 0);
    }
}
