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

//! The periodic alert calibration job: one scheduler row per org config.

use chrono::Duration;
use config::{
    cluster::LOCAL_NODE,
    get_config,
    meta::{
        self_reporting::usage::{RunOutcome, TriggerData, TriggerDataType},
        triggers::{Trigger, TriggerModule, TriggerStatus},
    },
    utils::{
        json,
        time::{now_micros, second_micros},
    },
};
use infra::{
    db::get_orm_client_ro,
    errors::{DbError, Error as InfraError},
    scheduler::get_scheduler_max_retries,
    table::{
        alert_calibration::{self, DEFAULT_FREQUENCY_MINUTES},
        entity::alert_calibration_configs::Model as CalibrationConfig,
    },
};
use serde::{Deserialize, Serialize};
use usage_reporting::publish_triggers_usage;

use super::site_guard::SITE_WAIT_RECHECK_SECS;

const CONFIG_RETRY_SECS: i64 = 60;
const MAX_CONFIG_RETRY_SECS: i64 = 86_400;
const WRITE_ALLOWANCE_SECS: i64 = 60;

type ConfigRead = Result<Option<CalibrationConfig>, InfraError>;
/// What a due pass's analysis left behind, or why it failed.
type Analysis = Result<Analysed, String>;

/// What a calibration row carries from one pass to the next.
#[derive(Default, Deserialize, Serialize)]
struct JobData {
    config_misses: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    last_run: Option<LastRun>,
}

/// How the latest attempted pass ended; a failed pass writes no digest, so only the row can say
/// why.
#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
pub struct LastRun {
    pub status: RunOutcome,
    pub error: Option<String>,
    pub finished_at: i64,
    /// The digest stream gained its version-2 columns too recently, so a later run writes.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub deferred: bool,
}

/// What a pass decided before any analysis.
#[derive(Debug, PartialEq)]
enum Pass<'a> {
    /// The deployment switch is off, so the config is not even read.
    SwitchedOff,
    /// The config is gone or unreadable; a delete may be in flight, so look again later.
    ConfigMiss {
        read_error: Option<String>,
    },
    /// Every earlier claim of this pass outlived its lease, so the window is given up.
    Abandoned(&'a CalibrationConfig),
    Disabled(&'a CalibrationConfig),
    Due(&'a CalibrationConfig),
}

impl<'a> Pass<'a> {
    /// `read` is `None` when the deployment switch is off and the config was never read.
    fn decide(read: Option<&'a ConfigRead>, retries: i32, max_retries: i32) -> Self {
        match read {
            None => Self::SwitchedOff,
            Some(Err(e)) => Self::ConfigMiss {
                read_error: Some(e.to_string()),
            },
            Some(Ok(None)) => Self::ConfigMiss { read_error: None },
            Some(Ok(Some(config))) if retries >= max_retries => Self::Abandoned(config),
            Some(Ok(Some(config))) if !config.enabled => Self::Disabled(config),
            Some(Ok(Some(config))) => Self::Due(config),
        }
    }

    /// `analysis` is a due pass's result.
    fn settle(
        &self,
        data: &mut JobData,
        retries: i32,
        now: i64,
        analysis: Option<Analysis>,
    ) -> Outcome {
        let mut deferred = false;
        let (config, status, error, window) = match self {
            // A switched-off deployment costs each org one wake a day, not one per cadence.
            Self::SwitchedOff => {
                return Outcome::skipped(
                    now,
                    MAX_CONFIG_RETRY_SECS,
                    "alert calibration is disabled for this deployment".to_string(),
                );
            }
            Self::ConfigMiss { read_error } => {
                data.config_misses = data.config_misses.saturating_add(1);
                let wait_secs = config_retry_secs(data.config_misses);
                let what = match read_error {
                    Some(e) => format!("unreadable ({e})"),
                    None => "not found".to_string(),
                };
                let reason = format!(
                    "config {what} on {} passes in a row; retrying in {wait_secs}s",
                    data.config_misses
                );
                return Outcome::skipped(now, wait_secs, reason);
            }
            Self::Abandoned(config) => (
                config,
                RunOutcome::Error,
                Some(format!(
                    "{retries} earlier attempts outlived their lease without finishing this pass"
                )),
                None,
            ),
            Self::Disabled(config) => (
                config,
                RunOutcome::Skipped,
                Some("the org's alert calibration config is disabled".to_string()),
                None,
            ),
            Self::Due(config) => match analysis.unwrap_or_else(|| Err("no analysis ran".into())) {
                Ok(Analysed::Written(window)) => {
                    (config, RunOutcome::Succeeded, None, Some(window))
                }
                // Nothing was written, so the run is a skip whose reason the page names.
                Ok(Analysed::Deferred(window)) => {
                    deferred = true;
                    (config, RunOutcome::Skipped, None, Some(window))
                }
                // Rechecked soon with the row's retries and miss count as they were.
                Ok(Analysed::WaitingForSites(reason)) => {
                    data.last_run = Some(LastRun {
                        status: RunOutcome::Skipped,
                        error: Some(reason.clone()),
                        finished_at: now,
                        deferred: false,
                    });
                    return Outcome {
                        keeps_retries: true,
                        ..Outcome::skipped(now, SITE_WAIT_RECHECK_SECS, reason)
                    };
                }
                Err(e) => (config, RunOutcome::Error, Some(e), None),
            },
        };
        data.config_misses = 0;
        if !matches!(self, Self::Disabled(_)) {
            data.last_run = Some(LastRun {
                status: status.clone(),
                error: error.clone(),
                finished_at: now,
                deferred,
            });
        }
        Outcome {
            status,
            error,
            next_run_at: next_by_cadence(now, config),
            window,
            keeps_retries: false,
        }
    }
}

/// What a pass reports and where it leaves the row.
#[derive(Debug, PartialEq)]
struct Outcome {
    status: RunOutcome,
    error: Option<String>,
    next_run_at: i64,
    /// The window actually analysed, which a clamp may have shortened.
    window: Option<(i64, i64)>,
    /// A wait for a site is not an attempt, so the row's retries are not reset.
    keeps_retries: bool,
}

impl Outcome {
    fn skipped(now: i64, wait_secs: i64, reason: String) -> Self {
        Self {
            status: RunOutcome::Skipped,
            error: Some(reason),
            next_run_at: now.saturating_add(second_micros(wait_secs)),
            window: None,
            keeps_retries: false,
        }
    }
}

/// What the analysis of a due pass did with its window.
#[cfg_attr(not(feature = "enterprise"), allow(dead_code))]
#[derive(Debug, PartialEq)]
enum Analysed {
    Written((i64, i64)),
    /// The digest waits for a later run.
    Deferred((i64, i64)),
    /// An expected site was not reporting after the searches, so no digest was written.
    WaitingForSites(String),
}

pub(super) async fn handle_triggers(
    trace_id: &str,
    mut trigger: Trigger,
) -> Result<(), anyhow::Error> {
    let started_at = now_micros();
    let read = read_config(&trigger).await;
    let max_retries = get_scheduler_max_retries();
    let pass = Pass::decide(read.as_ref(), trigger.retries, max_retries);
    let analysis = match &pass {
        Pass::Due(config) => {
            let time_left = time_left(trigger.start_time, started_at, analysis_budget_secs());
            Some(analyse(&trigger, config, time_left).await.map_err(|e| {
                log::error!(
                    "[alert_calibration] pass failed for config {} org={}: {e}",
                    trigger.module_key,
                    trigger.org
                );
                e.to_string()
            }))
        }
        _ => None,
    };
    let mut data: JobData = json::from_str(&trigger.data).unwrap_or_default();
    let finished_at = now_micros();
    let outcome = pass.settle(&mut data, trigger.retries, finished_at, analysis);
    let row = trigger_data(&trigger, &outcome, started_at, finished_at, trace_id);
    trigger.status = TriggerStatus::Waiting;
    if !outcome.keeps_retries {
        trigger.retries = 0;
    }
    trigger.next_run_at = outcome.next_run_at;
    trigger.data = json::to_string(&data)?;
    // Local and fenced: a broadcast completion would let a region without the config take over.
    if !infra::scheduler::complete_claim(trigger).await? {
        log::warn!(
            "[alert_calibration] lost the claim on {} for org={}; a later claim owns this pass",
            row.key,
            row.org
        );
        return Ok(());
    }
    publish_triggers_usage(row);
    Ok(())
}

/// How long the scheduler keeps a pass's claim alive: its analysis budget plus room to write.
pub(super) fn claim_lifetime_secs() -> i64 {
    analysis_budget_secs() + WRITE_ALLOWANCE_SECS
}

/// How the latest attempted pass of the org's config `key` ended, if one has.
pub async fn last_run(org: &str, key: &str) -> Result<Option<LastRun>, anyhow::Error> {
    let trigger = match infra::scheduler::get(org, TriggerModule::AlertCalibration, key).await {
        Ok(trigger) => trigger,
        Err(InfraError::DbError(DbError::KeyNotExists(_))) => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    Ok(json::from_str::<JobData>(&trigger.data)
        .unwrap_or_default()
        .last_run)
}

async fn read_config(trigger: &Trigger) -> Option<ConfigRead> {
    if !deployment_enabled() {
        return None;
    }
    let conn = get_orm_client_ro().await;
    let read = alert_calibration::get_by_id(conn, &trigger.org, &trigger.module_key).await;
    if let Err(e) = &read {
        log::error!(
            "[alert_calibration] could not read config {} for org={}: {e}",
            trigger.module_key,
            trigger.org
        );
    }
    Some(read)
}

#[cfg(feature = "enterprise")]
fn deployment_enabled() -> bool {
    o2_enterprise::enterprise::alert_calibration_service::is_enabled()
}

#[cfg(not(feature = "enterprise"))]
fn deployment_enabled() -> bool {
    false
}

/// The digest is the pass's only output, so a failed write fails the pass.
#[cfg(feature = "enterprise")]
async fn analyse(
    trigger: &Trigger,
    config: &CalibrationConfig,
    time_left: std::time::Duration,
) -> Result<Analysed, anyhow::Error> {
    use o2_enterprise::enterprise::alert_calibration_service::run_pass;

    use crate::{
        alerts::alert_calibration::{
            SearchAdapter,
            sink::{DigestWrite, write_digest_records},
        },
        ingestion::feature_writer::{self, FeatureWriter},
    };

    // Looked up before the analysis, so a token made now reaches the ingesters' caches first.
    let token = feature_writer::token(FeatureWriter::AlertCalibration, &trigger.org).await?;
    let pass = tokio::time::timeout(
        time_left,
        run_pass(
            &SearchAdapter,
            &trigger.org,
            &trigger.module_key,
            trigger.next_run_at,
            config.window_minutes,
            tokio::time::Instant::now() + time_left,
        ),
    )
    .await
    .map_err(|_| {
        anyhow::anyhow!(
            "the analysis ran past its {}s budget",
            analysis_budget_secs()
        )
    })??;
    let cfg = get_config();
    // Only the claim's holder writes, or a pass that was claimed again lands its digest twice.
    let held = infra::scheduler::keep_alive_claim(
        trigger,
        cfg.limit.alert_schedule_timeout,
        cfg.limit.report_schedule_timeout,
    )
    .await?;
    if !held {
        anyhow::bail!("lost the claim before writing the digest");
    }
    // The searches may have run without a site that went silent; that window is not analysed again.
    if let Some(reason) = super::site_guard::site_wait() {
        return Ok(Analysed::WaitingForSites(reason));
    }
    let written = write_digest_records(&trigger.org, &token, pass.records).await?;
    let window = (pass.window.start_micros, pass.window.end_micros);
    // Best-effort: the next pass retries, and a deleted alert's dismissal hides nothing meanwhile.
    if let Err(e) = crate::alerts::alert_calibration::dismissals::sweep(&trigger.org).await {
        log::warn!(
            "[alert_calibration] sweeping deleted alerts' dismissals for org={} failed: {e}",
            trigger.org
        );
    }
    Ok(if written == DigestWrite::Deferred {
        Analysed::Deferred(window)
    } else {
        Analysed::Written(window)
    })
}

#[cfg(not(feature = "enterprise"))]
async fn analyse(
    _trigger: &Trigger,
    _config: &CalibrationConfig,
    _time_left: std::time::Duration,
) -> Result<Analysed, anyhow::Error> {
    anyhow::bail!("alert calibration is an enterprise feature")
}

fn analysis_budget_secs() -> i64 {
    budget_secs(get_config().limit.query_timeout)
}

/// Three searches in a row plus the error-class phase, each capped by the query timeout (D:L257).
fn budget_secs(query_timeout_secs: u64) -> i64 {
    4 * query_timeout_secs as i64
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

/// Measured from the end of the pass, so a pass that overruns its cadence is not re-run at once.
fn next_by_cadence(now: i64, config: &CalibrationConfig) -> i64 {
    let minutes = if config.frequency_minutes > 0 {
        config.frequency_minutes
    } else {
        DEFAULT_FREQUENCY_MINUTES
    };
    now.saturating_add(second_micros(i64::from(minutes) * 60))
}

fn trigger_data(
    trigger: &Trigger,
    outcome: &Outcome,
    started_at: i64,
    finished_at: i64,
    trace_id: &str,
) -> TriggerData {
    let (start_time, end_time) = outcome
        .window
        .unwrap_or((trigger.next_run_at, trigger.next_run_at));
    TriggerData {
        _timestamp: finished_at,
        org: trigger.org.clone(),
        module: TriggerDataType::AlertCalibration,
        key: format!("alert_calibration/{}", trigger.module_key),
        next_run_at: outcome.next_run_at,
        is_realtime: trigger.is_realtime,
        is_silenced: trigger.is_silenced,
        status: outcome.status.clone(),
        start_time,
        end_time,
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
    use super::*;

    const NOW: i64 = 1_700_000_000_000_000;
    const MINUTE: i64 = 60 * 1_000_000;

    fn config(enabled: bool, frequency_minutes: i32) -> CalibrationConfig {
        CalibrationConfig {
            id: "cfg1".to_string(),
            org: "default".to_string(),
            enabled,
            frequency_minutes,
            window_minutes: 43_200,
            created_at: NOW,
            updated_at: NOW,
        }
    }

    #[test]
    fn a_pass_is_decided_by_both_switches_the_config_read_and_the_retry_budget() {
        assert_eq!(Pass::decide(None, 0, 3), Pass::SwitchedOff);
        let unreadable = Err(InfraError::DbError(DbError::SeaORMError(
            "down".to_string(),
        )));
        assert!(matches!(
            Pass::decide(Some(&unreadable), 0, 3),
            Pass::ConfigMiss {
                read_error: Some(_)
            }
        ));
        assert_eq!(
            Pass::decide(Some(&Ok(None)), 0, 3),
            Pass::ConfigMiss { read_error: None }
        );
        let enabled = Ok(Some(config(true, 30)));
        assert!(matches!(
            Pass::decide(Some(&enabled), 3, 3),
            Pass::Abandoned(_)
        ));
        assert!(matches!(Pass::decide(Some(&enabled), 2, 3), Pass::Due(_)));
        let disabled = Ok(Some(config(false, 30)));
        assert!(matches!(
            Pass::decide(Some(&disabled), 0, 3),
            Pass::Disabled(_)
        ));
    }

    #[test]
    fn a_switched_off_deployment_looks_again_in_a_day_and_keeps_the_backoff() {
        let mut data = JobData {
            config_misses: 3,
            ..Default::default()
        };
        let outcome = Pass::SwitchedOff.settle(&mut data, 0, NOW, None);
        assert_eq!(outcome.status, RunOutcome::Skipped);
        assert_eq!(outcome.next_run_at, NOW + 1440 * MINUTE);
        assert_eq!(data.config_misses, 3);
    }

    #[tokio::test]
    async fn a_switched_off_deployment_never_reads_the_config() {
        // Enterprise switches calibration on by default, so the test has to turn it off.
        #[cfg(feature = "enterprise")]
        let _restore = {
            struct RestoreKnob(Option<std::ffi::OsString>);
            impl Drop for RestoreKnob {
                fn drop(&mut self) {
                    match self.0.take() {
                        Some(previous) => unsafe {
                            std::env::set_var("O2_ALERT_CALIBRATION_ENABLED", previous)
                        },
                        None => unsafe { std::env::remove_var("O2_ALERT_CALIBRATION_ENABLED") },
                    }
                    // Panicking in a drop that runs during unwinding aborts the test binary.
                    let _ = o2_enterprise::enterprise::common::config::refresh_config();
                }
            }
            let restore = RestoreKnob(std::env::var_os("O2_ALERT_CALIBRATION_ENABLED"));
            unsafe { std::env::set_var("O2_ALERT_CALIBRATION_ENABLED", "false") };
            o2_enterprise::enterprise::common::config::refresh_config().unwrap();
            restore
        };
        assert!(!deployment_enabled());
        assert!(read_config(&Trigger::default()).await.is_none());
    }

    #[test]
    fn a_missing_config_backs_off_from_a_minute_to_a_day() {
        let mut data = JobData::default();
        let waits: Vec<i64> = (0..12)
            .map(|_| {
                let outcome = Pass::ConfigMiss { read_error: None }.settle(&mut data, 0, NOW, None);
                assert_eq!(outcome.status, RunOutcome::Skipped);
                (outcome.next_run_at - NOW) / 1_000_000
            })
            .collect();
        assert_eq!(&waits[..4], [60, 120, 240, 480]);
        assert_eq!(waits[11], MAX_CONFIG_RETRY_SECS);
        assert_eq!(data.config_misses, 12);
    }

    #[test]
    fn a_due_pass_reports_its_analysis_and_re_arms_on_its_cadence() {
        let mut data = JobData {
            config_misses: 5,
            ..Default::default()
        };
        let enabled = config(true, 30);
        let done = Pass::Due(&enabled).settle(
            &mut data,
            0,
            NOW,
            Some(Ok(Analysed::Written((NOW - MINUTE, NOW)))),
        );
        assert_eq!(data.config_misses, 0);
        assert_eq!(
            (done.status, done.next_run_at, done.window),
            (
                RunOutcome::Succeeded,
                NOW + 30 * MINUTE,
                Some((NOW - MINUTE, NOW))
            )
        );
        let failed =
            Pass::Due(&enabled).settle(&mut data, 0, NOW, Some(Err("querier down".into())));
        assert_eq!(
            (failed.status, failed.error, failed.window),
            (RunOutcome::Error, Some("querier down".to_string()), None)
        );
    }

    #[test]
    fn the_row_keeps_the_latest_attempted_pass_and_not_a_disabled_one() {
        let mut data = JobData::default();
        Pass::Due(&config(true, 30)).settle(&mut data, 0, NOW, Some(Err("querier down".into())));
        Pass::Disabled(&config(false, 30)).settle(&mut data, 0, NOW + MINUTE, None);
        assert_eq!(
            data.last_run,
            Some(LastRun {
                status: RunOutcome::Error,
                error: Some("querier down".to_string()),
                finished_at: NOW,
                deferred: false,
            })
        );
    }

    // Nothing is written on a deferred pass, so the row must not read as a plain success.
    #[test]
    fn a_deferred_pass_is_recorded_as_a_deferred_skip() {
        let mut data = JobData::default();
        let enabled = config(true, 30);
        let window = (NOW - MINUTE, NOW);
        let deferred =
            Pass::Due(&enabled).settle(&mut data, 0, NOW, Some(Ok(Analysed::Deferred(window))));
        assert_eq!(
            (deferred.status, deferred.error, deferred.window),
            (RunOutcome::Skipped, None, Some(window))
        );
        assert_eq!(
            data.last_run,
            Some(LastRun {
                status: RunOutcome::Skipped,
                error: None,
                finished_at: NOW,
                deferred: true,
            })
        );
        assert_eq!(json::to_value(&data.last_run).unwrap()["deferred"], true);
        Pass::Due(&enabled).settle(
            &mut data,
            0,
            NOW + MINUTE,
            Some(Ok(Analysed::Written(window))),
        );
        let written = json::to_value(&data.last_run).unwrap();
        assert_eq!(written["status"], "succeeded");
        assert!(written.get("deferred").is_none());
        let reason = "waiting for site eu-west/scb: not reporting".to_string();
        let waiting = Analysed::WaitingForSites(reason.clone());
        data.config_misses = 4;
        let waited = Pass::Due(&enabled).settle(&mut data, 2, NOW, Some(Ok(waiting)));
        assert_eq!(
            (waited.status, waited.window, waited.next_run_at),
            (RunOutcome::Skipped, None, NOW + MINUTE)
        );
        assert!(waited.keeps_retries);
        assert_eq!(data.config_misses, 4);
        let last_run = data.last_run.unwrap();
        assert_eq!(
            (last_run.status, last_run.error, last_run.deferred),
            (RunOutcome::Skipped, Some(reason), false)
        );
    }

    #[test]
    fn a_non_positive_cadence_falls_back_to_daily() {
        for frequency in [0, -1, i32::MIN] {
            let broken = config(false, frequency);
            let outcome = Pass::Disabled(&broken).settle(&mut JobData::default(), 0, NOW, None);
            assert_eq!(outcome.next_run_at, NOW + 1440 * MINUTE, "{frequency}");
        }
    }

    #[test]
    fn an_abandoned_pass_is_an_error_re_armed_on_its_cadence() {
        let enabled = config(true, 60);
        let outcome = Pass::Abandoned(&enabled).settle(&mut JobData::default(), 3, NOW, None);
        assert_eq!(outcome.status, RunOutcome::Error);
        assert_eq!(outcome.next_run_at, NOW + 60 * MINUTE);
        assert!(outcome.error.unwrap().starts_with("3 earlier attempts"));
    }

    #[test]
    fn the_pass_budget_holds_one_enrichment_query_timeout() {
        assert_eq!(budget_secs(30), 120);
        let budget = budget_secs(get_config().limit.query_timeout);
        assert_eq!(analysis_budget_secs(), budget);
        assert_eq!(claim_lifetime_secs(), budget + WRITE_ALLOWANCE_SECS);
    }

    #[test]
    fn the_analysis_budget_runs_from_the_claim() {
        let left = |claimed_at| time_left(claimed_at, NOW, 1800).as_secs();
        assert_eq!(left(Some(NOW - 10 * MINUTE)), 1200);
        assert_eq!(left(Some(NOW - 40 * MINUTE)), 0);
        assert_eq!(left(None), 1800);
    }

    #[test]
    fn the_published_row_spans_the_analysed_window_and_is_timed_from_the_claim() {
        let trigger = Trigger {
            org: "default".to_string(),
            module_key: "cfg1".to_string(),
            next_run_at: NOW - MINUTE,
            start_time: Some(NOW - 2 * MINUTE),
            retries: 1,
            ..Default::default()
        };
        let outcome = Outcome {
            status: RunOutcome::Succeeded,
            error: None,
            next_run_at: NOW + MINUTE,
            window: Some((NOW - 60 * MINUTE, NOW - MINUTE)),
            keeps_retries: false,
        };
        let row = trigger_data(&trigger, &outcome, NOW, NOW + 1_000_000, "t");
        assert_eq!(
            (row.start_time, row.end_time),
            (NOW - 60 * MINUTE, NOW - MINUTE)
        );
        assert_eq!(
            (row.delay_in_secs, row.time_in_queue_ms, row.retries),
            (Some(60), Some(120_000), 1)
        );
    }

    #[tokio::test]
    async fn a_revoked_writer_token_fails_the_pass_with_the_revoked_line() {
        use crate::ingestion::feature_writer::{self, FeatureWriter, tests::meta_store};
        meta_store().await;
        let org = format!("demo-org-pass-{}", now_micros());
        feature_writer::token(FeatureWriter::AlertCalibration, &org)
            .await
            .unwrap();
        crate::ingestion_tokens::set_enabled_token(&org, "_o2_alert_calibration", false)
            .await
            .unwrap();
        let lookup = feature_writer::token(FeatureWriter::AlertCalibration, &org)
            .await
            .map_err(|e| e.to_string());
        let error = lookup.expect_err("a disabled token was handed to the pass");
        let config = config(true, 60);
        let pass = Pass::Due(&config);
        let mut data = JobData::default();
        let outcome = pass.settle(&mut data, 0, 1_000_000, Some(Err(error)));
        assert_eq!(outcome.status, RunOutcome::Error);
        assert_eq!(
            outcome.error.as_deref(),
            Some(FeatureWriter::AlertCalibration.revoked_message().as_str())
        );
    }
}
