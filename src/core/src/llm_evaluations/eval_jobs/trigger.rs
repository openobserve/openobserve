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
    cursor::{
        self, CompiledJob, Detection, EVAL_DETECTION_MAX_ROWS, EvalJobTriggerData, SkippedRange,
    },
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

    async fn search(&self, org_id: &str, detection: &Detection<'_>) -> Result<DetectionRows> {
        let (start_us, end_us) = detection.event_range();
        let request = Request::new(detection.sql(), start_us, end_us)
            .with_size(EVAL_DETECTION_MAX_ROWS as i64 + 1);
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
    let poll_us = run::poll_interval_us();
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

/// Makes the job's row match its status: active runs, paused is parked, anything else has none.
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
    for listed in jobs {
        // A pause or resume after the list was read must not be undone by its stale status.
        let job = match online_eval_jobs::get_by_org(&listed.id, &listed.org_id).await {
            Ok(Some(job)) => job,
            Ok(None) => continue,
            Err(e) => {
                log::error!(
                    "[EvalJob] org={} job={} could not reload job to reconcile its row: {e}",
                    listed.org_id,
                    listed.id
                );
                continue;
            }
        };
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
async fn compile_job(job: &OnlineEvalJob, conditions: &JobConditions) -> Result<CompiledJob> {
    let schema = infra::schema::get(&job.org_id, &job.stream, StreamType::Traces).await?;
    if schema.fields().is_empty() {
        bail!("trace stream '{}' not found", job.stream);
    }
    compile_conditions(&job.stream, &schema, conditions).await
}

async fn compile_conditions(
    stream: &str,
    schema: &Schema,
    conditions: &JobConditions,
) -> Result<CompiledJob> {
    let filter_sql = match &conditions.filter {
        Some(condition) => condition_sql(condition, schema)
            .await
            .map_err(|e| anyhow!("the job filter does not compile: {e}"))?,
        None => None,
    };
    let end_signal_sql = match &conditions.end_signal {
        Some(condition) => condition_sql(condition, schema)
            .await
            .map_err(|e| anyhow!("the job end signal does not compile: {e}"))?,
        None => None,
    };
    let session_columns = match conditions.scope {
        EvaluationTargetScope::Session => session::session_id_columns(schema),
        EvaluationTargetScope::Trace | EvaluationTargetScope::Span => Vec::new(),
    };
    if conditions.scope == EvaluationTargetScope::Session && session_columns.is_empty() {
        bail!("trace stream '{stream}' has no supported session identity column");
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
                report_skip(Some(trace_id), &row, range);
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
            let error = format!("{e:#}");
            log::error!("[EvalJob] org={org} job={job_id} row could not be run: {error}");
            let data = with_run_error(&trigger.data, error).unwrap_or_else(|| trigger.data.clone());
            let row = Trigger {
                status: TriggerStatus::Waiting,
                retries: trigger.retries.saturating_add(1),
                next_run_at: started_at
                    .saturating_add(cursor::retry_backoff_us(trigger.retries, poll_us)),
                data,
                ..trigger
            };
            infra::scheduler::complete_claim(row).await?;
        }
    }
    Ok(())
}

/// Readable row data with the run's error, so health shows it; unreadable data is kept as is.
fn with_run_error(data: &str, error: String) -> Option<String> {
    let mut data = EvalJobTriggerData::parse(data).ok()?;
    data.last_error = Some(error);
    data.to_json().ok()
}

/// A skipped range shows in the log, the skip counter, and a usage record spanning the range.
fn report_skip(trace_id: Option<&str>, row: &Trigger, range: &SkippedRange) {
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
    publish_triggers_usage(TriggerData {
        _timestamp: now_micros(),
        org: row.org.clone(),
        module: TriggerDataType::EvalJob,
        key: format!("eval_job/{}", row.module_key),
        next_run_at: row.next_run_at,
        is_realtime: row.is_realtime,
        is_silenced: row.is_silenced,
        status: UsageOutcome::Skipped,
        start_time: range.from_us,
        end_time: range.to_us,
        retries: row.retries,
        error: Some(format!(
            "skipped {seconds}s of ingest after a pause or a run too far behind"
        )),
        source_node: Some(LOCAL_NODE.name.clone()),
        scheduler_trace_id: trace_id.map(str::to_string),
        ..Default::default()
    });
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
    let (resumed, skipped) = match EvalJobTriggerData::parse(&row.data) {
        Ok(data) => {
            let resumed = data.resumed(start_us, now, now);
            let skipped = resumed
                .skipped
                .clone()
                .filter(|_| resumed.skipped != data.skipped);
            (resumed, skipped)
        }
        Err(e) => {
            log::warn!(
                "[EvalJob] org={} job={} parked row unreadable, restarting at the resume time: {e}",
                row.org,
                row.module_key
            );
            (EvalJobTriggerData::starting(start_us, now), None)
        }
    };
    let row = Trigger {
        status: TriggerStatus::Waiting,
        retries: 0,
        next_run_at: now,
        data: resumed.to_json()?,
        ..row
    };
    infra::scheduler::update_trigger(row.clone(), false).await?;
    if let Some(range) = &skipped {
        report_skip(None, &row, range);
    }
    Ok(())
}

/// Why this node does not run eval rows now, if it does not.
async fn skip_reason() -> Option<String> {
    if !o2_enterprise::enterprise::license::check_features(&[Feature::AiObservability]) {
        return Some("ai_observability is not licensed".to_string());
    }
    match o2_enterprise::enterprise::super_cluster::kv::scheduler::claim_held_elsewhere().await {
        Ok(region) => region.map(|region| format!("region {region} holds the scheduler claim")),
        Err(e) => {
            log::warn!("[EvalJob] could not read the scheduler claim: {e}");
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use std::{collections::BTreeMap, sync::Arc};

    use arrow::{
        array::{Array, ArrayRef, Int64Array, StringArray},
        record_batch::RecordBatch,
    };
    use arrow_schema::{DataType, Field};
    use config::meta::pipeline::components::ScorerRef;
    use datafusion::{datasource::MemTable, prelude::SessionContext};
    use infra::table::online_eval_jobs::{SamplingMode, TraceEvalConfig};
    use o2_enterprise::enterprise::llm_evaluations::eval_jobs::{
        cursor::Settled, scheduler::selector_filter_matches_row,
    };
    use search::datafusion::udf::fulltext::str_match::{STR_MATCH_IGNORE_CASE_UDF, STR_MATCH_UDF};
    use serde_json::{Value, json};

    use super::*;

    const HOUR: i64 = 60 * 60 * 1_000_000;

    /// Tests that claim `EvalJob` rows would otherwise claim each other's.
    static SCHEDULER: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    fn job(id: &str, org: &str, scope: TargetScope, status: &str) -> OnlineEvalJob {
        let mut job = OnlineEvalJob {
            id: id.to_string(),
            org_id: org.to_string(),
            name: id.to_string(),
            description: None,
            stream: "spans".to_string(),
            stream_type: "traces".to_string(),
            target_scope: scope,
            filter_condition: json!({"type": "all"}),
            scorers: vec![ScorerRef {
                id: "s1".to_string(),
                version: None,
            }],
            input_mapping: None,
            span_selectors: Vec::new(),
            span_selector_bindings: BTreeMap::new(),
            trace_config: Some(TraceEvalConfig::default()),
            session_config: None,
            budget: None,
            sampling_mode: SamplingMode::All,
            sampling_value: json!({}),
            status: status.to_string(),
            version: 1,
            pipeline_id: None,
            created_at: 0,
            updated_at: 0,
        };
        job.apply_target_scope_defaults();
        job
    }

    fn filtered(filter: Value, scope: TargetScope) -> JobConditions {
        let mut job = job("j", "o", scope, "active");
        job.filter_condition = filter;
        run::job_conditions(&job).unwrap()
    }

    fn schema(columns: &[(&str, DataType)]) -> Schema {
        Schema::new(
            columns
                .iter()
                .map(|(name, kind)| Field::new(*name, kind.clone(), true))
                .collect::<Vec<_>>(),
        )
    }

    fn leaf(column: &str, operator: &str, value: Value, case_insensitive: bool) -> Value {
        json!({
            "filterType": "group",
            "logicalOperator": "AND",
            "conditions": [{
                "filterType": "condition",
                "column": column,
                "operator": operator,
                "value": value,
                "case_insensitive": case_insensitive,
                "logicalOperator": "AND"
            }]
        })
    }

    async fn row(org: &str, key: &str) -> Option<Trigger> {
        match infra::scheduler::get(org, TriggerModule::EvalJob, key).await {
            Ok(row) => Some(row),
            Err(InfraError::DbError(DbError::KeyNotExists(_))) => None,
            Err(e) => panic!("{e}"),
        }
    }

    fn data(row: &Trigger) -> EvalJobTriggerData {
        EvalJobTriggerData::parse(&row.data).unwrap()
    }

    /// Claims every due `EvalJob` row, as the lane would, by key.
    async fn claim_due() -> BTreeMap<String, Trigger> {
        infra::scheduler::pull(100, 60, 60, Some(TriggerModule::EvalJob))
            .await
            .unwrap()
            .into_iter()
            .map(|row| (row.module_key.clone(), row))
            .collect()
    }

    #[tokio::test]
    async fn conditions_compile_against_the_stream_or_fail_loudly() {
        let spans = schema(&[
            ("agent", DataType::Utf8),
            ("kind", DataType::Utf8),
            ("session_id", DataType::Utf8),
        ]);
        let mut trace = filtered(leaf("agent", "=", json!("a"), false), TargetScope::Trace);
        trace.end_signal =
            filtered(leaf("kind", "=", json!("end"), false), TargetScope::Trace).filter;
        let compiled = compile_conditions("spans", &spans, &trace).await.unwrap();
        assert!(compiled.filter_sql.unwrap().contains("\"agent\""));
        assert!(compiled.end_signal_sql.unwrap().contains("\"kind\""));
        assert!(compiled.session_columns.is_empty());

        let missing = filtered(leaf("nope", "=", json!("a"), false), TargetScope::Trace);
        let error = compile_conditions("spans", &spans, &missing)
            .await
            .unwrap_err();
        assert!(
            format!("{error:#}").contains("the job filter does not compile"),
            "{error:#}"
        );

        let session = filtered(json!({"type": "all"}), TargetScope::Session);
        let compiled = compile_conditions("spans", &spans, &session).await.unwrap();
        assert_eq!(compiled.session_columns, ["session_id"]);
        let no_session = schema(&[("agent", DataType::Utf8)]);
        let error = compile_conditions("spans", &no_session, &session)
            .await
            .unwrap_err();
        assert!(
            error
                .to_string()
                .contains("no supported session identity column")
        );
    }

    /// D8: a job filter selects in SQL exactly the rows the in-memory evaluator matched before.
    #[tokio::test]
    async fn filter_sql_agrees_with_the_in_memory_evaluator() {
        let names = [
            Some("LLM call"),
            Some("tool"),
            Some("llm CALL"),
            Some(""),
            None,
        ];
        let tokens = [Some(512), Some(10), None, Some(100), Some(0)];
        let columns = [("name", DataType::Utf8), ("tokens", DataType::Int64)];
        let arrow_schema = Arc::new(schema(&columns));
        let batch = RecordBatch::try_new(
            arrow_schema.clone(),
            vec![
                Arc::new(StringArray::from(names.to_vec())) as ArrayRef,
                Arc::new(Int64Array::from(tokens.to_vec())),
            ],
        )
        .unwrap();
        let ctx = SessionContext::new();
        ctx.register_udf(STR_MATCH_UDF.clone());
        ctx.register_udf(STR_MATCH_IGNORE_CASE_UDF.clone());
        let table = MemTable::try_new(arrow_schema.clone(), vec![vec![batch]]).unwrap();
        ctx.register_table("spans", Arc::new(table)).unwrap();
        let rows = names
            .iter()
            .zip(tokens)
            .map(|(name, tokens)| {
                let mut row = serde_json::Map::new();
                if let Some(name) = name {
                    row.insert("name".to_string(), json!(name));
                }
                if let Some(tokens) = tokens {
                    row.insert("tokens".to_string(), json!(tokens));
                }
                Value::Object(row)
            })
            .collect::<Vec<_>>();
        let cases = [
            ("name", "=", json!("LLM call"), false),
            ("name", "=", json!("llm call"), true),
            ("name", "!=", json!("tool"), false),
            ("name", "contains", json!("CALL"), false),
            ("name", "contains", json!("call"), true),
            ("name", "not_contains", json!("call"), false),
            ("name", "in", json!(["LLM call", "tool"]), false),
            ("name", "in", json!(["llm call"]), true),
            ("name", "not_in", json!(["tool"]), false),
            ("name", "starts_with", json!("LLM"), false),
            ("name", "starts_with", json!("llm"), true),
            ("name", "ends_with", json!("call"), false),
            ("name", "re_match", json!("^LLM\\s"), false),
            ("name", "re_not_match", json!("^tool"), false),
            ("name", "is_null", Value::Null, false),
            ("name", "is_not_null", Value::Null, false),
            ("name", "is_empty", Value::Null, false),
            ("name", "is_not_empty", Value::Null, false),
            ("name", "!=", json!("LLM CALL"), true),
            ("name", "not_contains", json!("CALL"), true),
            ("name", "not_in", json!(["TOOL"]), true),
            ("name", "ends_with", json!("CALL"), true),
            ("name", "re_match", json!("^llm"), true),
            ("name", "re_not_match", json!("^TOOL"), true),
            ("tokens", ">", json!(100), false),
            ("tokens", ">=", json!(100), false),
            ("tokens", "<", json!(100), false),
            ("tokens", "<=", json!(10), false),
            ("tokens", "=", json!(512), false),
            ("tokens", "!=", json!(512), false),
        ];
        for (column, operator, value, ci) in cases {
            let filter = leaf(column, operator, value, ci);
            let conditions = filtered(filter.clone(), TargetScope::Trace);
            let sql = compile_conditions("spans", &arrow_schema, &conditions)
                .await
                .unwrap()
                .filter_sql
                .unwrap();
            let batches = ctx
                .sql(&format!(
                    "SELECT CASE WHEN ({sql}) THEN 1 ELSE 0 END AS hit FROM spans"
                ))
                .await
                .unwrap()
                .collect()
                .await
                .unwrap();
            let in_sql = batches
                .iter()
                .flat_map(|batch| {
                    let hits = batch
                        .column(0)
                        .as_any()
                        .downcast_ref::<Int64Array>()
                        .unwrap()
                        .clone();
                    (0..hits.len()).map(move |i| hits.value(i) == 1)
                })
                .collect::<Vec<_>>();
            let in_memory = rows
                .iter()
                .map(|row| selector_filter_matches_row(&filter, row).unwrap())
                .collect::<Vec<_>>();
            assert_eq!(in_sql, in_memory, "{column} {operator} ci={ci}: {sql}");
        }
    }

    #[tokio::test]
    async fn a_jobs_row_follows_its_status_and_a_resume_reports_the_paused_range() {
        let _serial = SCHEDULER.lock().await;
        infra::scheduler::init().await.unwrap();
        let org = "eval_row_lifecycle";
        let mut active = job("lifecycle-1", org, TargetScope::Trace, "active");
        delete_row(&active).await.unwrap();
        let before = now_micros();
        reconcile_row(&active).await.unwrap();
        let after = now_micros();
        let created = row(org, &active.id).await.unwrap();
        assert_eq!(created.status, TriggerStatus::Waiting);
        let started = data(&created);
        assert!((before..=after).contains(&started.floor_us));
        assert_eq!(started.cursor_us, cursor::safe_end_us(started.floor_us));

        let mut paused = active.clone();
        paused.status = "paused".to_string();
        reconcile_row(&paused).await.unwrap();
        let parked = row(org, &active.id).await.unwrap();
        assert_eq!(parked.status, TriggerStatus::Completed);

        let two_hours_back =
            EvalJobTriggerData::starting(started.cursor_us - 2 * HOUR, started.floor_us - 2 * HOUR);
        infra::scheduler::update_trigger(
            Trigger {
                data: two_hours_back.to_json().unwrap(),
                ..parked
            },
            false,
        )
        .await
        .unwrap();
        let counter = metrics::EVAL_JOB_SKIPPED_SECONDS_TOTAL.with_label_values(&[org]);
        let skipped_before = counter.get();
        let before = now_micros();
        reconcile_row(&active).await.unwrap();
        let after = now_micros();
        let resumed = row(org, &active.id).await.unwrap();
        assert_eq!(resumed.status, TriggerStatus::Waiting);
        let resumed_data = data(&resumed);
        assert!((before..=after).contains(&resumed_data.floor_us));
        assert_eq!(
            resumed_data.cursor_us,
            cursor::safe_end_us(resumed_data.floor_us)
        );
        let skipped = resumed_data.skipped.unwrap();
        assert_eq!(skipped.from_us, two_hours_back.cursor_us);
        assert_eq!(skipped.to_us, resumed_data.floor_us);
        assert!(
            counter.get() - skipped_before >= 7_200,
            "the resume is counted as skipped"
        );

        active.status = "archived".to_string();
        reconcile_row(&active).await.unwrap();
        assert!(row(org, &active.id).await.is_none());

        let span_job = job("lifecycle-span", org, TargetScope::Span, "active");
        reconcile_row(&span_job).await.unwrap();
        assert!(row(org, &span_job.id).await.is_none());
    }

    #[tokio::test]
    async fn a_settled_claim_writes_its_row_and_other_outcomes_park_delete_or_back_off() {
        let _serial = SCHEDULER.lock().await;
        infra::scheduler::init().await.unwrap();
        let org = "eval_row_settle";
        for key in ["settle-ok", "settle-paused", "settle-gone", "settle-err"] {
            let job = job(key, org, TargetScope::Trace, "active");
            delete_row(&job).await.unwrap();
            reconcile_row(&job).await.unwrap();
        }
        let now = now_micros();
        let poll = 45 * 1_000_000;
        let mut claimed = claim_due().await;

        let ok = claimed.remove("settle-ok").unwrap();
        let next = EvalJobTriggerData::starting(now, now);
        let range = SkippedRange {
            from_us: now - HOUR,
            to_us: now,
            at_us: now,
        };
        let counter = metrics::EVAL_JOB_SKIPPED_SECONDS_TOTAL.with_label_values(&[org]);
        let skipped_before = counter.get();
        let outcome = RunOutcome::Settled {
            settled: Settled {
                data: next.clone(),
                next_run_at: now + poll,
                retries: 0,
            },
            published: 1,
            skipped: Some(range),
            error: None,
        };
        settle("t", ok, Ok(outcome), now, poll).await.unwrap();
        let ok = row(org, "settle-ok").await.unwrap();
        assert_eq!(data(&ok), next);
        assert_eq!(ok.status, TriggerStatus::Waiting);
        assert_eq!((ok.next_run_at, ok.retries), (now + poll, 0));
        assert_eq!(
            counter.get() - skipped_before,
            3_600,
            "the run's skip is counted"
        );

        let paused = claimed.remove("settle-paused").unwrap();
        settle("t", paused, Ok(RunOutcome::Inactive), now, poll)
            .await
            .unwrap();
        let paused = row(org, "settle-paused").await.unwrap();
        assert_eq!(paused.status, TriggerStatus::Completed);

        let gone = claimed.remove("settle-gone").unwrap();
        settle("t", gone, Ok(RunOutcome::Orphaned), now, poll)
            .await
            .unwrap();
        assert!(row(org, "settle-gone").await.is_none());

        let failed = claimed.remove("settle-err").unwrap();
        let before = data(&failed);
        settle("t", failed, Err(anyhow!("job lookup failed")), now, poll)
            .await
            .unwrap();
        let failed = row(org, "settle-err").await.unwrap();
        assert_eq!(failed.status, TriggerStatus::Waiting);
        assert_eq!(failed.retries, 1);
        assert!(failed.next_run_at > now);
        assert_eq!(
            data(&failed),
            EvalJobTriggerData {
                last_error: Some("job lookup failed".to_string()),
                ..before
            },
            "a failed run shows in health and keeps the cursor"
        );
        assert_eq!(with_run_error("{not json", "e".to_string()), None);
        for key in ["settle-ok", "settle-paused", "settle-err"] {
            infra::scheduler::delete(org, TriggerModule::EvalJob, key)
                .await
                .unwrap();
        }
    }
}
