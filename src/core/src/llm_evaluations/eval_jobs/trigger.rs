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

//! The scheduler side of trace/session eval jobs: one region-local `EvalJob` row per job, its
//! runs, and the check that a job's conditions compile against its stream.

use anyhow::{Result, anyhow, bail};
use arrow_schema::Schema;
use async_trait::async_trait;
use chrono::Duration;
use config::{
    cluster::LOCAL_NODE,
    ider,
    meta::{
        feature::Feature,
        pipeline::components::ConditionParams,
        search::Request,
        self_reporting::usage::{RunOutcome as UsageOutcome, TriggerData, TriggerDataType},
        stream::StreamType,
        traces::session,
        triggers::{Trigger, TriggerModule, TriggerStatus},
    },
    metrics,
    utils::time::now_micros,
};
use infra::{
    errors::{DbError, Error as InfraError},
    table::online_eval_jobs::{self, OnlineEvalJob, TargetScope},
};
use o2_enterprise::enterprise::llm_evaluations::eval_jobs::{
    async_executor::publish_scheduler_task,
    cursor::{self, CompiledJob, EVAL_DETECTION_MAX_ROWS, EvalJobTriggerData, SkippedRange},
    tasks::{EvaluationTargetScope, EvaluationTaskMessage},
    trigger::{self as run, DetectionRows, EvalRunPort, JobConditions, RunClock, RunOutcome},
};
use search_service::{grpc_search::grpc_search, input::SearchInput};
use usage_reporting::publish_triggers_usage;

use crate::alerts::{ConditionGroupExt, ConditionListExt};

/// How long a row waits while this node may not run it.
const SKIPPED_RETRY_US: i64 = 10 * 60 * 1_000_000;

struct CorePort;

#[async_trait]
impl EvalRunPort for CorePort {
    async fn load_job(&self, org_id: &str, job_id: &str) -> Result<Option<OnlineEvalJob>> {
        Ok(online_eval_jobs::get_by_org(job_id, org_id).await?)
    }

    async fn compile(
        &self,
        job: &OnlineEvalJob,
        conditions: &JobConditions,
    ) -> Result<CompiledJob> {
        compile_job(job, conditions).await
    }

    async fn search(
        &self,
        org_id: &str,
        sql: String,
        start_us: i64,
        end_us: i64,
    ) -> Result<DetectionRows> {
        let request =
            Request::new(sql, start_us, end_us).with_size(EVAL_DETECTION_MAX_ROWS as i64 + 1);
        let input = SearchInput::internal(
            ider::generate_trace_id(),
            org_id,
            StreamType::Traces,
            request,
        );
        let response = grpc_search(input).await?.into_response()?;
        if response.is_partial || !response.function_error.is_empty() {
            bail!(
                "eval job detection search was partial: {}",
                response.function_error.join("; ")
            );
        }
        let mut rows = response.hits;
        let over_limit = rows.len() > EVAL_DETECTION_MAX_ROWS;
        rows.truncate(EVAL_DETECTION_MAX_ROWS);
        Ok(DetectionRows { rows, over_limit })
    }

    async fn freeze(&self, claim: &Trigger, data: &str) -> Result<bool> {
        Ok(infra::scheduler::write_claim_data(claim, data).await?)
    }

    async fn publish(&self, task: EvaluationTaskMessage, message_id: String) -> Result<()> {
        publish_scheduler_task(task, &message_id)
            .await
            .map_err(|e| anyhow!("failed to publish eval task: {e:?}"))
    }
}

/// One run of a claimed `EvalJob` row; the run settles its own row through the claim.
pub async fn handle_trigger(trace_id: &str, trigger: Trigger) -> Result<()> {
    let started_at = now_micros();
    let poll_us = poll_interval_us();
    if let Some(reason) = skip_reason().await {
        log::debug!(
            "[EvalJob] org={} job={} not run: {reason}",
            trigger.org,
            trigger.module_key
        );
        let row = Trigger {
            status: TriggerStatus::Waiting,
            next_run_at: started_at.saturating_add(SKIPPED_RETRY_US),
            ..trigger
        };
        infra::scheduler::complete_claim(row).await?;
        return Ok(());
    }
    let clock = RunClock {
        now_us: started_at,
        safe_end_us: cursor::safe_end_us(started_at),
        poll_us,
    };
    let outcome = run::run_claim(&CorePort, &trigger, clock).await;
    settle(trace_id, trigger, outcome, started_at, poll_us).await
}

/// Makes the job's row match its status: an active job runs, a paused one is parked, any other
/// job (or a span job) has none. A resumed job restarts at the resume time.
pub async fn reconcile_row(job: &OnlineEvalJob) -> Result<(), InfraError> {
    let row = match infra::scheduler::get(&job.org_id, TriggerModule::EvalJob, &job.id).await {
        Ok(row) => Some(row),
        Err(InfraError::DbError(DbError::KeyNotExists(_))) => None,
        Err(e) => return Err(e),
    };
    let now = now_micros();
    let start = cursor::safe_end_us(now);
    let status = matches!(job.target_scope, TargetScope::Trace | TargetScope::Session)
        .then_some(job.status.as_str());
    match (status, row) {
        (Some("active"), None) => push_row(job, TriggerStatus::Waiting, start, now).await,
        (Some("paused"), None) => push_row(job, TriggerStatus::Completed, start, now).await,
        (Some("active"), Some(row)) if row.status == TriggerStatus::Completed => {
            resume_row(row, start, now).await
        }
        (Some("paused"), Some(row)) if row.status != TriggerStatus::Completed => {
            infra::scheduler::update_status(
                &job.org_id,
                TriggerModule::EvalJob,
                &job.id,
                TriggerStatus::Completed,
                0,
                None,
            )
            .await
        }
        (Some("active" | "paused"), Some(_)) | (_, None) => Ok(()),
        (_, Some(_)) => {
            infra::scheduler::delete(&job.org_id, TriggerModule::EvalJob, &job.id).await
        }
    }
}

/// Deletes the job's row, if it has one.
pub async fn delete_row(job: &OnlineEvalJob) -> Result<(), InfraError> {
    infra::scheduler::delete(&job.org_id, TriggerModule::EvalJob, &job.id).await
}

/// Gives every active or paused trace/session job its row; rows that exist are left alone.
pub async fn reconcile_rows_at_startup() {
    let jobs = match online_eval_jobs::get_running_or_paused().await {
        Ok(jobs) => jobs,
        Err(e) => {
            log::error!("[EvalJob] could not list jobs to reconcile scheduler rows: {e}");
            return;
        }
    };
    for job in jobs {
        if let Err(e) = reconcile_row(&job).await {
            log::error!(
                "[EvalJob] org={} job={} scheduler row not reconciled: {e}",
                job.org_id,
                job.id
            );
        }
    }
}

/// Activation check: a trace/session job's filter and end signal compile against its stream.
pub async fn validate_conditions(job: &OnlineEvalJob) -> Result<(), String> {
    if !matches!(job.target_scope, TargetScope::Trace | TargetScope::Session) {
        return Ok(());
    }
    let conditions = run::job_conditions(job).map_err(|e| format!("{e:#}"))?;
    compile_job(job, &conditions)
        .await
        .map(|_| ())
        .map_err(|e| format!("{e:#}"))
}

/// The SQL of a job's conditions against its stream's schema; an unknown column is an error.
pub async fn compile_job(job: &OnlineEvalJob, conditions: &JobConditions) -> Result<CompiledJob> {
    let schema = infra::schema::get(&job.org_id, &job.stream, StreamType::Traces).await?;
    if schema.fields().is_empty() {
        bail!("trace stream '{}' not found", job.stream);
    }
    let filter_sql = match &conditions.filter {
        Some(condition) => condition_sql(condition, &schema)
            .await
            .map_err(|e| anyhow!("the job filter does not compile: {e}"))?,
        None => None,
    };
    let end_signal_sql = match &conditions.end_signal {
        Some(condition) => condition_sql(condition, &schema)
            .await
            .map_err(|e| anyhow!("the job end signal does not compile: {e}"))?,
        None => None,
    };
    let session_columns = match conditions.scope {
        EvaluationTargetScope::Session => session::session_id_columns(&schema),
        EvaluationTargetScope::Trace | EvaluationTargetScope::Span => Vec::new(),
    };
    if conditions.scope == EvaluationTargetScope::Session && session_columns.is_empty() {
        bail!(
            "trace stream '{}' has no supported session identity column",
            job.stream
        );
    }
    Ok(CompiledJob {
        filter_sql,
        end_signal_sql,
        session_columns,
    })
}

/// `None` for a condition with no clauses, which matches every row.
async fn condition_sql(condition: &ConditionParams, schema: &Schema) -> Result<Option<String>> {
    let sql = match condition {
        ConditionParams::V1 { conditions } => ConditionListExt::to_sql(conditions, schema).await?,
        ConditionParams::V2 { conditions } => ConditionGroupExt::to_sql(conditions, schema).await?,
    };
    Ok((!sql.trim().is_empty()).then_some(sql))
}

async fn settle(
    trace_id: &str,
    trigger: Trigger,
    outcome: Result<RunOutcome>,
    started_at: i64,
    poll_us: i64,
) -> Result<()> {
    let (org, job_id) = (trigger.org.clone(), trigger.module_key.clone());
    match outcome {
        Ok(RunOutcome::Settled {
            settled,
            published,
            skipped,
            error,
        }) => {
            let row = Trigger {
                status: TriggerStatus::Waiting,
                retries: settled.retries,
                next_run_at: settled.next_run_at,
                data: settled.data.to_json()?,
                ..trigger.clone()
            };
            if !infra::scheduler::complete_claim(row.clone()).await? {
                log::warn!(
                    "[EvalJob] org={org} job={job_id} lost its claim; a later claim owns this run"
                );
                return Ok(());
            }
            if let Some(range) = &skipped {
                report_skip(trace_id, &row, range, started_at);
            }
            if let Some(e) = &error {
                log::warn!("[EvalJob] org={org} job={job_id} run failed: {e}");
            }
            let status = if error.is_some() {
                UsageOutcome::Error
            } else {
                UsageOutcome::Succeeded
            };
            let mut usage = usage_row(trace_id, &row, status, started_at);
            usage.error = error;
            usage.success_response = Some(format!("published {published} scorer tasks"));
            publish_triggers_usage(usage);
        }
        Ok(RunOutcome::Orphaned) => {
            infra::scheduler::delete(&org, TriggerModule::EvalJob, &job_id).await?;
        }
        Ok(RunOutcome::Inactive) => {
            let row = Trigger {
                status: TriggerStatus::Completed,
                ..trigger
            };
            infra::scheduler::complete_claim(row).await?;
        }
        Ok(RunOutcome::LostClaim) => {
            log::warn!("[EvalJob] org={org} job={job_id} lost its claim before publishing");
        }
        Err(e) => {
            log::error!("[EvalJob] org={org} job={job_id} row could not be run: {e:#}");
            let row = Trigger {
                status: TriggerStatus::Waiting,
                retries: trigger.retries.saturating_add(1),
                next_run_at: started_at
                    .saturating_add(cursor::retry_backoff_us(trigger.retries, poll_us)),
                ..trigger
            };
            infra::scheduler::complete_claim(row).await?;
        }
    }
    Ok(())
}

fn report_skip(trace_id: &str, row: &Trigger, range: &SkippedRange, started_at: i64) {
    let seconds = range.len_us() / 1_000_000;
    log::warn!(
        "[EvalJob] org={} job={} skipped ingest range [{}, {}) ({seconds}s) instead of scoring it",
        row.org,
        row.module_key,
        range.from_us,
        range.to_us
    );
    metrics::EVAL_JOB_SKIPPED_SECONDS_TOTAL
        .with_label_values(&[row.org.as_str()])
        .inc_by(u64::try_from(seconds).unwrap_or(0));
    let mut usage = usage_row(trace_id, row, UsageOutcome::Skipped, started_at);
    usage.error = Some(format!(
        "skipped ingest range [{}, {}) ({seconds}s) after a pause or a late run",
        range.from_us, range.to_us
    ));
    publish_triggers_usage(usage);
}

fn usage_row(trace_id: &str, row: &Trigger, status: UsageOutcome, started_at: i64) -> TriggerData {
    let finished_at = now_micros();
    TriggerData {
        _timestamp: finished_at,
        org: row.org.clone(),
        module: TriggerDataType::EvalJob,
        key: format!("eval_job/{}", row.module_key),
        next_run_at: row.next_run_at,
        is_realtime: row.is_realtime,
        is_silenced: row.is_silenced,
        status,
        start_time: started_at,
        end_time: finished_at,
        retries: row.retries,
        delay_in_secs: row
            .start_time
            .map(|claimed| Duration::microseconds(started_at - claimed).num_seconds()),
        evaluation_took_in_secs: Some((finished_at - started_at) as f64 / 1_000_000.0),
        source_node: Some(LOCAL_NODE.name.clone()),
        scheduler_trace_id: Some(trace_id.to_string()),
        ..Default::default()
    }
}

async fn push_row(
    job: &OnlineEvalJob,
    status: TriggerStatus,
    start_us: i64,
    now: i64,
) -> Result<(), InfraError> {
    let data = EvalJobTriggerData::starting(start_us, now).to_json()?;
    infra::scheduler::push(Trigger {
        org: job.org_id.clone(),
        module: TriggerModule::EvalJob,
        module_key: job.id.clone(),
        next_run_at: now,
        status,
        data,
        ..Default::default()
    })
    .await
}

async fn resume_row(row: Trigger, start_us: i64, now: i64) -> Result<(), InfraError> {
    let resumed = match EvalJobTriggerData::parse(&row.data) {
        Ok(data) => data.resumed(start_us, now, now),
        Err(e) => {
            log::warn!(
                "[EvalJob] org={} job={} parked row unreadable, restarting at the resume time: {e}",
                row.org,
                row.module_key
            );
            EvalJobTriggerData::starting(start_us, now)
        }
    };
    let data = resumed.to_json()?;
    infra::scheduler::update_trigger(
        Trigger {
            status: TriggerStatus::Waiting,
            retries: 0,
            next_run_at: now,
            data,
            ..row
        },
        false,
    )
    .await
}

/// Why this node does not run eval rows now, if it does not.
async fn skip_reason() -> Option<String> {
    if !o2_enterprise::enterprise::license::check_features(&[Feature::AiObservability]) {
        return Some("ai_observability is not licensed".to_string());
    }
    match run::claim_held_elsewhere().await {
        Ok(region) => region.map(|region| format!("region {region} holds the scheduler claim")),
        Err(e) => {
            log::warn!("[EvalJob] could not read the scheduler claim: {e}");
            None
        }
    }
}

fn poll_interval_us() -> i64 {
    let secs = o2_enterprise::enterprise::common::config::get_config()
        .llm_eval_config
        .scheduler_poll_interval_secs
        .max(1);
    i64::try_from(secs).unwrap_or(i64::MAX / 1_000_000) * 1_000_000
}
