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

//! The periodic Telemetry Advisor run: one scheduler row per enabled org, keyed by the org.

use chrono::Duration;
use config::{
    cluster::LOCAL_NODE,
    meta::{
        self_reporting::usage::{RunOutcome, TriggerData, TriggerDataType},
        telemetry_advisor::RUN_BUDGET_SECS,
        triggers::{Trigger, TriggerStatus},
    },
    utils::time::{now_micros, second_micros},
};
use infra::{
    db::get_orm_client_ro,
    errors::Error as InfraError,
    scheduler::get_scheduler_max_retries,
    table::{
        advisor_configs::{self, DEFAULT_FREQUENCY_MINUTES},
        entity::advisor_configs::Model as AdvisorConfig,
    },
};
use usage_reporting::publish_triggers_usage;

const CONFIG_RETRY_SECS: i64 = 60;
const MAX_CONFIG_RETRY_SECS: i64 = 86_400;
const WRITE_ALLOWANCE_SECS: i64 = 60;

type ConfigRead = Result<Option<AdvisorConfig>, InfraError>;

/// What a run decided before any stage ran.
#[derive(Debug, PartialEq)]
enum Pass<'a> {
    /// The deployment switch is off or the licence lacks the feature, so the config is not read.
    SwitchedOff,
    /// Another region holds the scheduler claim; the election is advisory, so both may run this.
    ElsewhereRegion(String),
    /// The config is gone or unreadable; a delete may be in flight, so look again later.
    ConfigMiss {
        read_error: Option<String>,
    },
    /// Every earlier claim of this run outlived its lease, so the run is given up.
    Abandoned(&'a AdvisorConfig),
    Disabled(&'a AdvisorConfig),
    Due(&'a AdvisorConfig),
}

impl<'a> Pass<'a> {
    fn decide(
        read: Option<&'a ConfigRead>,
        elsewhere: Option<String>,
        retries: i32,
        max_retries: i32,
    ) -> Self {
        match (read, elsewhere) {
            (None, _) => Self::SwitchedOff,
            (_, Some(region)) => Self::ElsewhereRegion(region),
            (Some(Err(e)), None) => Self::ConfigMiss {
                read_error: Some(e.to_string()),
            },
            (Some(Ok(None)), None) => Self::ConfigMiss { read_error: None },
            (Some(Ok(Some(config))), None) if retries >= max_retries => Self::Abandoned(config),
            (Some(Ok(Some(config))), None) if !config.enabled => Self::Disabled(config),
            (Some(Ok(Some(config))), None) => Self::Due(config),
        }
    }

    /// `run` is a due run's result: its error, if it failed.
    fn settle(
        &self,
        misses: &mut u32,
        retries: i32,
        now: i64,
        run: Option<Result<(), String>>,
    ) -> Outcome {
        let (config, status, error) = match self {
            Self::SwitchedOff => {
                return Outcome::skipped(
                    now,
                    MAX_CONFIG_RETRY_SECS,
                    "telemetry advisor is disabled or unlicensed for this deployment".to_string(),
                );
            }
            Self::ElsewhereRegion(region) => {
                return Outcome::skipped(
                    now,
                    MAX_CONFIG_RETRY_SECS,
                    format!("region {region} holds the scheduler claim"),
                );
            }
            Self::ConfigMiss { read_error } => {
                *misses = misses.saturating_add(1);
                let wait_secs = config_retry_secs(*misses);
                let what = match read_error {
                    Some(e) => format!("unreadable ({e})"),
                    None => "not found".to_string(),
                };
                let reason =
                    format!("config {what} on {misses} passes in a row; retrying in {wait_secs}s");
                return Outcome::skipped(now, wait_secs, reason);
            }
            Self::Abandoned(config) => (
                config,
                RunOutcome::Error,
                Some(format!(
                    "{retries} earlier attempts outlived their lease without finishing this run"
                )),
            ),
            // Re-armed rather than deleted: a delete here could race an enable that kept this row.
            Self::Disabled(config) => (
                config,
                RunOutcome::Skipped,
                Some("the org's telemetry advisor config is disabled".to_string()),
            ),
            Self::Due(config) => match run.unwrap_or_else(|| Err("no run happened".into())) {
                Ok(()) => (config, RunOutcome::Succeeded, None),
                Err(e) => (config, RunOutcome::Error, Some(e)),
            },
        };
        *misses = 0;
        Outcome {
            status,
            error,
            next_run_at: next_by_cadence(now, config),
        }
    }
}

/// What a run reports and where it leaves the row.
#[derive(Debug, PartialEq)]
struct Outcome {
    status: RunOutcome,
    error: Option<String>,
    next_run_at: i64,
}

impl Outcome {
    fn skipped(now: i64, wait_secs: i64, reason: String) -> Self {
        Self {
            status: RunOutcome::Skipped,
            error: Some(reason),
            next_run_at: now.saturating_add(second_micros(wait_secs)),
        }
    }
}

pub(super) async fn handle_triggers(
    trace_id: &str,
    mut trigger: Trigger,
) -> Result<(), anyhow::Error> {
    let started_at = now_micros();
    let read = read_config(&trigger).await;
    let elsewhere = match read {
        Some(_) => claim_held_elsewhere().await,
        None => None,
    };
    let pass = Pass::decide(
        read.as_ref(),
        elsewhere,
        trigger.retries,
        get_scheduler_max_retries(),
    );
    let run = match &pass {
        Pass::Due(settings) => {
            let time_left = time_left(trigger.start_time, started_at, RUN_BUDGET_SECS);
            Some(
                run(&trigger, settings, started_at, time_left)
                    .await
                    .map_err(|e| {
                        log::error!(
                            "[telemetry_advisor] run failed for org={}: {e}",
                            trigger.org
                        );
                        e.to_string()
                    }),
            )
        }
        _ => None,
    };
    let mut misses = config_misses(&trigger.data);
    let finished_at = now_micros();
    let outcome = pass.settle(&mut misses, trigger.retries, finished_at, run);
    let row = trigger_data(&trigger, &outcome, started_at, finished_at, trace_id);
    trigger.status = TriggerStatus::Waiting;
    trigger.retries = 0;
    trigger.next_run_at = outcome.next_run_at;
    trigger.data = misses_data(misses);
    // Local and fenced: a broadcast completion would let a region without the config take over.
    if !infra::scheduler::complete_claim(trigger).await? {
        log::warn!(
            "[telemetry_advisor] lost the claim for org={}; a later claim owns this run",
            row.org
        );
        return Ok(());
    }
    publish_triggers_usage(row);
    Ok(())
}

/// How long the scheduler keeps a run's claim alive: its budget plus room to write.
pub(super) fn claim_lifetime_secs() -> i64 {
    RUN_BUDGET_SECS + WRITE_ALLOWANCE_SECS
}

async fn read_config(trigger: &Trigger) -> Option<ConfigRead> {
    if !deployment_enabled() {
        return None;
    }
    let read = advisor_configs::get(get_orm_client_ro().await, &trigger.org).await;
    if let Err(e) = &read {
        log::error!(
            "[telemetry_advisor] could not read the config for org={}: {e}",
            trigger.org
        );
    }
    Some(read)
}

#[cfg(feature = "enterprise")]
fn deployment_enabled() -> bool {
    use o2_enterprise::enterprise::telemetry_advisor::{is_enabled, is_licensed};
    is_enabled() && is_licensed()
}

#[cfg(not(feature = "enterprise"))]
fn deployment_enabled() -> bool {
    false
}

/// An unreadable claim runs the job: a lane runs only where startup won the election.
#[cfg(feature = "enterprise")]
async fn claim_held_elsewhere() -> Option<String> {
    o2_enterprise::enterprise::super_cluster::kv::scheduler::claim_held_elsewhere()
        .await
        .unwrap_or_else(|e| {
            log::warn!("[telemetry_advisor] could not read the scheduler claim: {e}");
            None
        })
}

#[cfg(not(feature = "enterprise"))]
async fn claim_held_elsewhere() -> Option<String> {
    None
}

/// The run summary is the run's last row, so it is written even when a stage failed.
#[cfg(feature = "enterprise")]
async fn run(
    trigger: &Trigger,
    settings: &AdvisorConfig,
    started_at: i64,
    time_left: std::time::Duration,
) -> Result<(), anyhow::Error> {
    use config::meta::telemetry_advisor::{FactKind, RunSummary};
    use o2_enterprise::enterprise::telemetry_advisor::{Interval, RunContext, run_stages};

    use crate::{
        ingestion::feature_writer::{self, FeatureWriter, GrpcTransport},
        telemetry_advisor::{port::CoreAdvisorPort, seed_retention, write_run_summary},
    };

    // Looked up before the stages, so a token made now reaches the ingesters' caches first.
    let token = feature_writer::token(FeatureWriter::TelemetryAdvisor, &trigger.org).await?;
    let deadline = tokio::time::Instant::now() + time_left;
    let context = RunContext {
        run_id: config::ider::uuid(),
        region: config::get_cluster_name(),
        window_days: settings.window_days,
        history: settings
            .history_from
            .zip(settings.history_to)
            .map(|(from, to)| Interval { from, to }),
    };
    let port = CoreAdvisorPort::new(token.clone());
    let stages = run_stages(&trigger.org, &context, deadline, &port);
    let stages = tokio::time::timeout(time_left, stages)
        .await
        .map_err(|_| anyhow::anyhow!("the run went past its {}s budget", RUN_BUDGET_SECS))
        .and_then(|report| report);
    // Only the claim's holder writes, or a run that was claimed again lands its summary twice.
    let cfg = config::get_config();
    let held = infra::scheduler::keep_alive_claim(
        trigger,
        cfg.limit.alert_schedule_timeout,
        cfg.limit.report_schedule_timeout,
    )
    .await?;
    if !held {
        anyhow::bail!("lost the claim before writing the run summary");
    }
    let (streams_total, streams_failed, error) = match &stages {
        Ok(report) => (
            report.streams_total,
            report.streams_failed,
            report.error.clone(),
        ),
        Err(e) => (0, 0, Some(e.to_string())),
    };
    let draw = stages.as_ref().ok().and_then(|report| report.draw.as_ref());
    let summary = RunSummary {
        _timestamp: now_micros(),
        run_id: context.run_id,
        region: config::get_cluster_name(),
        kind: FactKind::RunSummary,
        streams_total,
        streams_failed,
        duration_ms: (now_micros() - started_at) / 1_000,
        error,
        draw_sampled: draw.map(|d| d.draw_sampled),
        draw_failed: draw.map(|d| d.draw_failed),
        draw_left: draw.map(|d| d.draw_left),
        pattern_days: stages.as_ref().ok().and_then(|report| report.pattern_days),
    };
    write_run_summary(&GrpcTransport, &token, &summary).await?;
    seed_retention(&trigger.org).await;
    stages.map(|_| ())
}

#[cfg(not(feature = "enterprise"))]
async fn run(
    _trigger: &Trigger,
    _settings: &AdvisorConfig,
    _started_at: i64,
    _time_left: std::time::Duration,
) -> Result<(), anyhow::Error> {
    anyhow::bail!("telemetry advisor is an enterprise feature")
}

/// Counted from the claim, since time spent queued for a worker uses up the same keep-alive.
fn time_left(claimed_at: Option<i64>, now: i64, budget_secs: i64) -> std::time::Duration {
    let deadline = claimed_at
        .unwrap_or(now)
        .saturating_add(second_micros(budget_secs));
    std::time::Duration::from_micros(u64::try_from(deadline.saturating_sub(now)).unwrap_or(0))
}

/// Doubling from a minute to a day, so a deleted config stops costing a pull a minute.
fn config_retry_secs(misses: u32) -> i64 {
    let doublings = misses.saturating_sub(1).min(16);
    (CONFIG_RETRY_SECS << doublings).min(MAX_CONFIG_RETRY_SECS)
}

/// Measured from the end of the run, so a run that overruns its cadence is not re-run at once.
fn next_by_cadence(now: i64, config: &AdvisorConfig) -> i64 {
    let minutes = if config.frequency_minutes > 0 {
        config.frequency_minutes
    } else {
        DEFAULT_FREQUENCY_MINUTES
    };
    now.saturating_add(second_micros(i64::from(minutes) * 60))
}

/// The row's data holds only the miss count; anything unreadable starts the backoff over.
fn config_misses(data: &str) -> u32 {
    data.trim().parse().unwrap_or(0)
}

fn misses_data(misses: u32) -> String {
    if misses == 0 {
        String::new()
    } else {
        misses.to_string()
    }
}

fn trigger_data(
    trigger: &Trigger,
    outcome: &Outcome,
    started_at: i64,
    finished_at: i64,
    trace_id: &str,
) -> TriggerData {
    TriggerData {
        _timestamp: finished_at,
        org: trigger.org.clone(),
        module: TriggerDataType::TelemetryAdvisor,
        key: format!("telemetry_advisor/{}", trigger.module_key),
        next_run_at: outcome.next_run_at,
        is_realtime: trigger.is_realtime,
        is_silenced: trigger.is_silenced,
        status: outcome.status.clone(),
        start_time: started_at,
        end_time: finished_at,
        retries: trigger.retries,
        error: outcome.error.clone(),
        delay_in_secs: Some(Duration::microseconds(started_at - trigger.next_run_at).num_seconds()),
        evaluation_took_in_secs: Some((finished_at - started_at) as f64 / 1_000_000.0),
        source_node: Some(LOCAL_NODE.name.clone()),
        scheduler_trace_id: Some(trace_id.to_string()),
        time_in_queue_ms: Some(
            Duration::microseconds(started_at - trigger.start_time.unwrap_or_default())
                .num_milliseconds(),
        ),
        ..Default::default()
    }
}

#[cfg(test)]
mod tests {
    use infra::errors::DbError;

    use super::*;

    const NOW: i64 = 1_700_000_000_000_000;
    const MINUTE: i64 = 60 * 1_000_000;

    fn config(enabled: bool, frequency_minutes: i32) -> AdvisorConfig {
        AdvisorConfig {
            org: "default".to_string(),
            enabled,
            frequency_minutes,
            window_days: 30,
            history_from: None,
            history_to: None,
            created_at: NOW,
            updated_at: NOW,
        }
    }

    #[test]
    fn a_run_is_decided_by_the_switch_the_region_the_config_and_the_retry_budget() {
        assert_eq!(Pass::decide(None, None, 0, 3), Pass::SwitchedOff);
        let enabled = Ok(Some(config(true, 360)));
        assert_eq!(
            Pass::decide(Some(&enabled), Some("eu".into()), 0, 3),
            Pass::ElsewhereRegion("eu".into())
        );
        let unreadable = Err(InfraError::DbError(DbError::SeaORMError("down".into())));
        assert!(matches!(
            Pass::decide(Some(&unreadable), None, 0, 3),
            Pass::ConfigMiss {
                read_error: Some(_)
            }
        ));
        assert_eq!(
            Pass::decide(Some(&Ok(None)), None, 0, 3),
            Pass::ConfigMiss { read_error: None }
        );
        assert!(matches!(
            Pass::decide(Some(&enabled), None, 3, 3),
            Pass::Abandoned(_)
        ));
        assert!(matches!(
            Pass::decide(Some(&enabled), None, 2, 3),
            Pass::Due(_)
        ));
        let disabled = Ok(Some(config(false, 360)));
        assert!(matches!(
            Pass::decide(Some(&disabled), None, 0, 3),
            Pass::Disabled(_)
        ));
    }

    #[test]
    fn a_switched_off_deployment_or_another_region_looks_again_in_a_day() {
        let mut misses = 2;
        for pass in [Pass::SwitchedOff, Pass::ElsewhereRegion("eu".into())] {
            let outcome = pass.settle(&mut misses, 0, NOW, None);
            assert_eq!(outcome.status, RunOutcome::Skipped);
            assert_eq!(outcome.next_run_at, NOW + 1440 * MINUTE);
        }
        assert_eq!(misses, 2);
    }

    #[test]
    fn a_missing_config_backs_off_from_a_minute_to_a_day() {
        let mut misses = 0;
        let waits: Vec<i64> = (0..12)
            .map(|_| {
                let outcome =
                    Pass::ConfigMiss { read_error: None }.settle(&mut misses, 0, NOW, None);
                (outcome.next_run_at - NOW) / 1_000_000
            })
            .collect();
        assert_eq!(&waits[..4], [60, 120, 240, 480]);
        assert_eq!(waits[11], MAX_CONFIG_RETRY_SECS);
        assert_eq!(config_misses(&misses_data(misses)), 12);
    }

    #[test]
    fn a_due_run_reports_its_result_and_re_arms_on_its_cadence() {
        let mut misses = 5;
        let enabled = config(true, 360);
        let done = Pass::Due(&enabled).settle(&mut misses, 0, NOW, Some(Ok(())));
        assert_eq!(misses, 0);
        assert_eq!(
            (done.status, done.next_run_at),
            (RunOutcome::Succeeded, NOW + 360 * MINUTE)
        );
        let failed = Pass::Due(&enabled).settle(&mut misses, 0, NOW, Some(Err("down".into())));
        assert_eq!(
            (failed.status, failed.error),
            (RunOutcome::Error, Some("down".to_string()))
        );
    }

    #[test]
    fn a_disabled_or_abandoned_run_keeps_its_row_on_cadence() {
        let disabled = config(false, 720);
        let skipped = Pass::Disabled(&disabled).settle(&mut 0, 0, NOW, None);
        assert_eq!(
            (skipped.status, skipped.next_run_at),
            (RunOutcome::Skipped, NOW + 720 * MINUTE)
        );
        let enabled = config(true, 0);
        let abandoned = Pass::Abandoned(&enabled).settle(&mut 0, 3, NOW, None);
        assert_eq!(abandoned.status, RunOutcome::Error);
        assert_eq!(abandoned.next_run_at, NOW + 1440 * MINUTE);
    }

    #[test]
    fn the_run_budget_runs_from_the_claim() {
        let left = |claimed_at| time_left(claimed_at, NOW, 1800).as_secs();
        assert_eq!(left(Some(NOW - 10 * MINUTE)), 1200);
        assert_eq!(left(Some(NOW - 40 * MINUTE)), 0);
        assert_eq!(left(None), 1800);
        assert_eq!(
            claim_lifetime_secs(),
            RUN_BUDGET_SECS + WRITE_ALLOWANCE_SECS
        );
    }

    #[test]
    fn unreadable_row_data_starts_the_backoff_over() {
        for data in ["", "x", "{}", "-1"] {
            assert_eq!(config_misses(data), 0, "{data}");
        }
        assert_eq!(misses_data(0), "");
    }

    #[tokio::test]
    async fn an_oss_build_never_reads_the_config() {
        if !deployment_enabled() {
            assert!(read_config(&Trigger::default()).await.is_none());
        }
    }
}
