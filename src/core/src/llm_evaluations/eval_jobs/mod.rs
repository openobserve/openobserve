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

//! Online Eval Job service layer.
//!
//! Jobs are the user-facing scheduling primitive that ties a target stream to
//! a set of scorers. Span-scope jobs are reconciled to a hidden evaluation
//! pipeline ([`PipelineKind::Evaluation`]) for eligibility detection, while
//! trace/session jobs are detected by the Eval Scheduler.

use std::collections::BTreeMap;

use chrono::Utc;
use common::meta::authz::Authz;
use config::{ider, meta::stream::StreamType};
use db::authz::{remove_ownership, set_ownership};
use infra::table;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::auth::is_ofga_object_visible;

pub mod reconciler;
pub mod trigger;
pub use o2_enterprise::enterprise::llm_evaluations::eval_jobs::executor_runtime;

/// Errors that can occur when interacting with online eval jobs.
#[derive(Debug, thiserror::Error)]
pub enum EvalJobError {
    #[error("InfraError# Internal error")]
    InfraError(#[from] infra::errors::Error),

    #[error("Job not found")]
    NotFound,

    #[error("Invalid status '{0}'. Must be one of: draft, active, paused, archived")]
    InvalidStatus(String),

    #[error("Invalid status transition from '{from}' to '{to}'")]
    InvalidStatusTransition { from: String, to: String },

    #[error("Invalid eval job: {0}")]
    InvalidJob(String),

    #[error("ReconcilerError# {0}")]
    ReconcilerError(String),

    #[error("TaskPublishError# {0}")]
    TaskPublish(String),
}

/// Request body for manually evaluating an explicit target with a job's scorers.
#[derive(Clone, Debug, Deserialize, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ManualEvalJobRequestBody {
    pub target_id: String,
    /// Inclusive source telemetry window start, in microseconds.
    pub start_time: i64,
    /// Exclusive source telemetry window end, in microseconds.
    pub end_time: i64,
    #[serde(default)]
    pub span_id: Option<String>,
    #[serde(default)]
    pub trace_id: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    #[schema(value_type = Object)]
    pub variables: BTreeMap<String, serde_json::Value>,
    #[serde(default)]
    pub reason: Option<String>,
}

/// Response body for manual evaluation task creation.
#[derive(Clone, Debug, Deserialize, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ManualEvalJobResponseBody {
    pub job_id: String,
    #[schema(value_type = String)]
    pub target_scope: table::online_eval_jobs::TargetScope,
    pub target_id: String,
    pub tasks_created: usize,
}

fn merge_input_mapping(
    existing: Option<table::online_eval_jobs::JobInputMapping>,
    incoming: Option<table::online_eval_jobs::JobInputMapping>,
) -> Option<table::online_eval_jobs::JobInputMapping> {
    match (existing, incoming) {
        (Some(mut existing), Some(incoming)) => {
            existing.extend(incoming);
            Some(existing)
        }
        (_, incoming) => incoming,
    }
}

fn ensure_source_stream_exists(stream: &str, exists: bool) -> Result<(), EvalJobError> {
    if exists {
        Ok(())
    } else {
        Err(EvalJobError::InvalidJob(format!(
            "Trace stream '{stream}' not found"
        )))
    }
}

fn normalize_manual_target_id(target_id: &str) -> Result<String, EvalJobError> {
    let target_id = target_id.trim();
    if target_id.is_empty() {
        return Err(EvalJobError::InvalidJob(
            "targetId must not be empty".to_string(),
        ));
    }

    Ok(target_id.to_string())
}

fn validate_manual_query_window(start_time: i64, end_time: i64) -> Result<(), EvalJobError> {
    if start_time < 0 {
        return Err(EvalJobError::InvalidJob(
            "startTime must not be negative".to_string(),
        ));
    }
    if end_time <= start_time {
        return Err(EvalJobError::InvalidJob(
            "endTime must be greater than startTime".to_string(),
        ));
    }
    Ok(())
}

async fn validate_source_stream(
    org_id: &str,
    job: &table::online_eval_jobs::OnlineEvalJob,
) -> Result<(), EvalJobError> {
    let schema = infra::schema::get(org_id, &job.stream, StreamType::Traces).await?;
    ensure_source_stream_exists(&job.stream, !schema.fields().is_empty())
}

fn ensure_scorer_is_online_compatible(scorer: &table::scorers::Scorer) -> Result<(), EvalJobError> {
    use o2_enterprise::enterprise::llm_evaluations::scorers::{
        ScorerReferenceRequirement, reference_requirement,
    };

    if reference_requirement(scorer) == ScorerReferenceRequirement::ExpectedOutput {
        return Err(EvalJobError::InvalidJob(format!(
            "Scorer '{}' references expected_output and cannot be attached to an Online Eval Job; use an Experiment target instead",
            scorer.name
        )));
    }
    Ok(())
}

async fn validate_online_scorers(
    org_id: &str,
    scorer_refs: &[config::meta::pipeline::components::ScorerRef],
) -> Result<(), EvalJobError> {
    for scorer in scorer_definitions(org_id, scorer_refs).await? {
        ensure_scorer_is_online_compatible(&scorer)?;
    }
    Ok(())
}

/// The scorer versions a job's references resolve to, in reference order.
pub async fn scorer_definitions(
    org_id: &str,
    scorer_refs: &[config::meta::pipeline::components::ScorerRef],
) -> Result<Vec<table::scorers::Scorer>, EvalJobError> {
    let mut definitions = Vec::with_capacity(scorer_refs.len());
    for scorer_ref in scorer_refs {
        let scorer = match scorer_ref.version {
            Some(version) => {
                table::scorers::get_by_entity_id_and_version(org_id, &scorer_ref.id, version)
                    .await?
            }
            None => table::scorers::get_by_entity_id(org_id, &scorer_ref.id).await?,
        }
        .ok_or_else(|| {
            EvalJobError::InvalidJob(format!("Scorer '{}' was not found", scorer_ref.id))
        })?;
        definitions.push(scorer);
    }
    Ok(definitions)
}

#[tracing::instrument(skip(job))]
pub async fn create_job(
    org_id: &str,
    job: table::online_eval_jobs::OnlineEvalJob,
) -> Result<table::online_eval_jobs::OnlineEvalJob, EvalJobError> {
    let job = prepare_new_job(org_id, job).await?;
    insert_job(org_id, job).await
}

/// Runs every check [`create_job`] makes, so a caller can refuse the job before it is stored.
#[tracing::instrument(skip(job))]
pub async fn prepare_new_job(
    org_id: &str,
    mut job: table::online_eval_jobs::OnlineEvalJob,
) -> Result<table::online_eval_jobs::OnlineEvalJob, EvalJobError> {
    job.id = ider::generate();
    job.org_id = org_id.to_string();
    job.version = 1;

    // New jobs always start in draft state.
    job.status = "draft".to_string();

    // New jobs get pipeline_ids assigned only
    // they are activated, and only for span-scope jobs.
    job.pipeline_id = None;
    job.apply_target_scope_defaults();
    job.normalize_sampling()
        .map_err(|e| EvalJobError::InvalidJob(e.to_string()))?;
    job.validate()
        .map_err(|e| EvalJobError::InvalidJob(e.to_string()))?;
    job.validate_operator_values()
        .map_err(EvalJobError::InvalidJob)?;
    validate_online_scorers(org_id, &job.scorers).await?;
    validate_source_stream(org_id, &job).await?;
    Ok(job)
}

/// Stores a job [`prepare_new_job`] accepted.
#[tracing::instrument(skip(job))]
pub async fn insert_job(
    org_id: &str,
    mut job: table::online_eval_jobs::OnlineEvalJob,
) -> Result<table::online_eval_jobs::OnlineEvalJob, EvalJobError> {
    let now = Utc::now().timestamp_millis();
    job.created_at = now;
    job.updated_at = now;

    table::online_eval_jobs::add(&job).await?;
    set_ownership(org_id, "eval_jobs", Authz::new(&job.id)).await;
    publish_eval_job_put(&job).await;
    Ok(job)
}

#[tracing::instrument(skip(job))]
pub async fn update_job(
    org_id: &str,
    job_id: &str,
    job: table::online_eval_jobs::OnlineEvalJob,
    budget: table::online_eval_jobs::BudgetPatch,
) -> Result<table::online_eval_jobs::OnlineEvalJob, EvalJobError> {
    let job = prepare_job_update(org_id, job_id, job, budget).await?;
    store_job_update(job).await
}

/// Runs every check [`update_job`] makes; `budget` is the request's, `job.budget` is ignored.
#[tracing::instrument(skip(job))]
pub async fn prepare_job_update(
    org_id: &str,
    job_id: &str,
    mut job: table::online_eval_jobs::OnlineEvalJob,
    budget: table::online_eval_jobs::BudgetPatch,
) -> Result<table::online_eval_jobs::OnlineEvalJob, EvalJobError> {
    let existing = table::online_eval_jobs::get_by_org(job_id, org_id)
        .await?
        .ok_or(EvalJobError::NotFound)?;

    job.input_mapping = merge_input_mapping(existing.input_mapping.clone(), job.input_mapping);
    job.budget = budget.apply(existing.budget.as_ref());
    // Only a budget pause records `paused_at`, so removing the budget resumes just that pause.
    let resumes = existing.status == "paused"
        && match &job.budget {
            Some(budget) => budget.allows_resume(),
            None => existing
                .budget
                .as_ref()
                .is_some_and(|b| b.paused_at.is_some()),
        };
    let status = if resumes {
        let now_us = config::utils::time::now_micros();
        job.budget = job
            .budget
            .map(|budget| budget.after_transition("active", None, now_us));
        "active"
    } else {
        existing.status.as_str()
    };

    job.apply_target_scope_defaults();
    job.normalize_sampling()
        .map_err(|e| EvalJobError::InvalidJob(e.to_string()))?;
    job.validate()
        .map_err(|e| EvalJobError::InvalidJob(e.to_string()))?;
    job.validate_operator_values()
        .map_err(EvalJobError::InvalidJob)?;
    validate_online_scorers(org_id, &job.scorers).await?;
    validate_source_stream(org_id, &job).await?;

    // Preserve identity & lifecycle fields from the existing row.
    job.status = status.to_string();
    job.id = existing.id;
    job.org_id = existing.org_id;
    job.pipeline_id = existing.pipeline_id.clone();
    job.created_at = existing.created_at;
    job.version = existing.version + 1;
    job.updated_at = Utc::now().timestamp_millis();
    if status == "active" {
        job.validate_for_activation()
            .map_err(|e| EvalJobError::InvalidJob(e.to_string()))?;
        trigger::validate_conditions(&job)
            .await
            .map_err(EvalJobError::InvalidJob)?;
    }
    Ok(job)
}

/// Stores an edit [`prepare_job_update`] accepted.
#[tracing::instrument(skip(job))]
pub async fn store_job_update(
    mut job: table::online_eval_jobs::OnlineEvalJob,
) -> Result<table::online_eval_jobs::OnlineEvalJob, EvalJobError> {
    // If the job is currently bound to a pipeline (active/paused),
    // re-reconcile so span pipelines pick up changes, or are torn down when
    // switching to trace/session scope.
    if matches!(job.status.as_str(), "active" | "paused") {
        job.pipeline_id = reconciler::reconcile(&job)
            .await
            .map_err(|e| EvalJobError::ReconcilerError(e.to_string()))?;
    }

    table::online_eval_jobs::update(&job).await?;

    publish_eval_job_put(&job).await;
    Ok(job)
}

#[tracing::instrument()]
pub async fn list_jobs(
    org_id: &str,
    status: Option<&str>,
    permitted_objects: Option<Vec<String>>,
) -> Result<Vec<table::online_eval_jobs::OnlineEvalJob>, EvalJobError> {
    let jobs = match status {
        Some(s) => {
            if !table::online_eval_jobs::VALID_STATUSES.contains(&s) {
                return Err(EvalJobError::InvalidStatus(s.to_string()));
            }
            table::online_eval_jobs::get_by_status(org_id, s).await?
        }
        None => table::online_eval_jobs::get_all_by_org(org_id).await?,
    };
    Ok(jobs
        .into_iter()
        .filter(|job| {
            is_ofga_object_visible(org_id, "eval_job", &job.id, permitted_objects.as_deref())
        })
        .collect())
}

#[tracing::instrument()]
pub async fn get_job(
    org_id: &str,
    job_id: &str,
) -> Result<table::online_eval_jobs::OnlineEvalJob, EvalJobError> {
    let job = table::online_eval_jobs::get_by_org(job_id, org_id)
        .await?
        .ok_or(EvalJobError::NotFound)?;
    Ok(job)
}

#[tracing::instrument()]
pub async fn delete_job(org_id: &str, job_id: &str) -> Result<(), EvalJobError> {
    let job = get_job(org_id, job_id).await?;

    // Best-effort reconciler: tear down the hidden eval pipeline (if any).
    reconciler::tear_down(&job)
        .await
        .map_err(|e| EvalJobError::ReconcilerError(e.to_string()))?;

    table::online_eval_jobs::delete(job_id).await?;
    // A leftover health row is never listed, so its cleanup must not fail the delete.
    if let Err(e) = table::eval_job_states::delete_by_job(job_id).await {
        log::warn!("[EvalJobHealth] failed to delete health state for job {job_id}: {e}");
    }
    remove_ownership(org_id, "eval_jobs", Authz::new(job_id)).await;
    publish_eval_job_delete(org_id, job_id).await;
    Ok(())
}

/// Transition a job's state. The reconciler is invoked after a successful DB
/// update to bring the underlying pipeline in line with the new state.
#[tracing::instrument()]
pub async fn transition_status(
    org_id: &str,
    job_id: &str,
    new_status: &str,
) -> Result<table::online_eval_jobs::OnlineEvalJob, EvalJobError> {
    let job = get_job(org_id, job_id).await?;
    transition(org_id, job, new_status, None).await
}

/// Returns `None` unchanged when a user paused or kept paused after the pass read its job list.
#[tracing::instrument()]
pub async fn transition_for_budget(
    org_id: &str,
    job_id: &str,
    pause_at_spend: Option<f64>,
) -> Result<Option<table::online_eval_jobs::OnlineEvalJob>, EvalJobError> {
    let job = get_job(org_id, job_id).await?;
    let (new_status, still_applies) = match pause_at_spend {
        Some(_) => ("paused", job.status == "active"),
        None => (
            "active",
            job.status == "paused"
                && job
                    .budget
                    .as_ref()
                    .is_some_and(|budget| budget.paused_at.is_some()),
        ),
    };
    if !still_applies {
        return Ok(None);
    }
    transition(org_id, job, new_status, pause_at_spend)
        .await
        .map(Some)
}

async fn transition(
    org_id: &str,
    job: table::online_eval_jobs::OnlineEvalJob,
    new_status: &str,
    budget_spend: Option<f64>,
) -> Result<table::online_eval_jobs::OnlineEvalJob, EvalJobError> {
    let job_id = job.id.clone();
    let target = check_transition(org_id, &job, new_status).await?;
    let pipeline_id = reconciler::reconcile(&target)
        .await
        .map_err(|e| EvalJobError::ReconcilerError(e.to_string()))?;
    let budget = job.budget.clone().map(|budget| {
        budget.after_transition(new_status, budget_spend, config::utils::time::now_micros())
    });

    // Persist the new status (and any pipeline_id allocated by reconcile).
    let now = Utc::now().timestamp_millis();
    table::online_eval_jobs::update_status(
        &job_id,
        new_status,
        pipeline_id.as_deref(),
        budget.as_ref(),
        now,
    )
    .await?;

    let mut updated = job;
    updated.status = new_status.to_string();
    updated.updated_at = now;
    updated.pipeline_id = pipeline_id;
    updated.budget = budget;
    publish_eval_job_put(&updated).await;
    Ok(updated)
}

/// The checks [`transition_status`] makes before reconciling; returns the job as it would become.
pub async fn check_transition(
    org_id: &str,
    job: &table::online_eval_jobs::OnlineEvalJob,
    new_status: &str,
) -> Result<table::online_eval_jobs::OnlineEvalJob, EvalJobError> {
    if !table::online_eval_jobs::is_valid_transition(&job.status, new_status) {
        return Err(EvalJobError::InvalidStatusTransition {
            from: job.status.clone(),
            to: new_status.to_string(),
        });
    }

    // Build the target job snapshot (status updated) and let the reconciler
    // produce/update/delete the eval pipeline before we persist the new
    // status. This way: if reconciliation fails, we don't end up with a job
    // claiming `active` while its pipeline isn't enabled.
    let mut target = job.clone();
    target.status = new_status.to_string();
    if new_status == "active" {
        target
            .validate_for_activation()
            .map_err(|e| EvalJobError::InvalidJob(e.to_string()))?;
        validate_source_stream(org_id, &target).await?;
        validate_online_scorers(org_id, &target.scorers).await?;
        trigger::validate_conditions(&target)
            .await
            .map_err(EvalJobError::InvalidJob)?;
    }
    Ok(target)
}

/// The checks [`manual_evaluate`] makes before it runs, so a caller can answer them first.
#[cfg(feature = "enterprise")]
pub async fn check_manual_evaluate(
    org_id: &str,
    job: &table::online_eval_jobs::OnlineEvalJob,
    body: &ManualEvalJobRequestBody,
) -> Result<(), EvalJobError> {
    check_manual_job(org_id, job).await?;
    normalize_manual_target_id(&body.target_id)?;
    validate_manual_query_window(body.start_time, body.end_time)
}

#[cfg(feature = "enterprise")]
#[tracing::instrument(skip(body))]
pub async fn manual_evaluate(
    org_id: &str,
    job_id: &str,
    body: ManualEvalJobRequestBody,
    author: Option<String>,
) -> Result<ManualEvalJobResponseBody, EvalJobError> {
    let job = get_job(org_id, job_id).await?;
    check_manual_job(org_id, &job).await?;

    let target_id = normalize_manual_target_id(&body.target_id)?;
    validate_manual_query_window(body.start_time, body.end_time)?;
    let target =
        o2_enterprise::enterprise::llm_evaluations::eval_jobs::manual::ManualEvaluationTarget {
            target_id: target_id.clone(),
            span_id: body
                .span_id
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty()),
            trace_id: body
                .trace_id
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty()),
            session_id: body
                .session_id
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty()),
            query_window:
                o2_enterprise::enterprise::llm_evaluations::eval_jobs::tasks::EvaluationQueryWindow {
                    start_us: body.start_time,
                    end_us: body.end_time,
                    // manual evaluations use the caller's window verbatim
                    ingest_cutoff_us: None,
                },
            reason: body
                .reason
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty()),
            author,
        };
    let tasks_created =
        o2_enterprise::enterprise::llm_evaluations::eval_jobs::manual::publish_manual_evaluation(
            &job, target,
        )
        .await
        .map_err(|e| {
            use o2_enterprise::enterprise::llm_evaluations::eval_jobs::manual::ManualEvaluationError;
            match e {
                ManualEvaluationError::InvalidTarget(msg) => EvalJobError::InvalidJob(msg),
                ManualEvaluationError::Publish(msg) => EvalJobError::TaskPublish(msg),
            }
        })?;

    Ok(ManualEvalJobResponseBody {
        job_id: job.id,
        target_scope: job.target_scope,
        target_id,
        tasks_created,
    })
}

#[cfg(not(feature = "enterprise"))]
pub async fn manual_evaluate(
    _org_id: &str,
    _job_id: &str,
    _body: ManualEvalJobRequestBody,
    _author: Option<String>,
) -> Result<ManualEvalJobResponseBody, EvalJobError> {
    Err(EvalJobError::InvalidJob(
        "Manual evaluation requires enterprise features".to_string(),
    ))
}

#[cfg(feature = "enterprise")]
async fn check_manual_job(
    org_id: &str,
    job: &table::online_eval_jobs::OnlineEvalJob,
) -> Result<(), EvalJobError> {
    if job.status == "archived" {
        return Err(EvalJobError::InvalidJob(
            "Archived eval jobs cannot be manually evaluated".to_string(),
        ));
    }
    job.validate()
        .map_err(|e| EvalJobError::InvalidJob(e.to_string()))?;
    validate_online_scorers(org_id, &job.scorers).await?;
    validate_source_stream(org_id, job).await
}

#[cfg(feature = "enterprise")]
async fn publish_eval_job_put(job: &table::online_eval_jobs::OnlineEvalJob) {
    if !o2_enterprise::enterprise::common::config::get_config()
        .super_cluster
        .enabled
    {
        return;
    }

    let key = format!("/eval/jobs/{}/{}", job.org_id, job.id);
    let message =
        o2_enterprise::enterprise::super_cluster::queue::EvalJobMessage::Put { job: job.clone() };
    match config::utils::json::to_vec(&message) {
        Ok(value) => {
            if let Err(e) =
                o2_enterprise::enterprise::super_cluster::queue::eval_job_put(&key, value.into())
                    .await
            {
                log::error!("[EvalJob] error publishing super cluster eval job put: {e}");
            }
        }
        Err(e) => log::error!("[EvalJob] error serializing eval job super cluster message: {e}"),
    }
}

#[cfg(not(feature = "enterprise"))]
async fn publish_eval_job_put(_job: &table::online_eval_jobs::OnlineEvalJob) {}

#[cfg(feature = "enterprise")]
async fn publish_eval_job_delete(org_id: &str, job_id: &str) {
    if !o2_enterprise::enterprise::common::config::get_config()
        .super_cluster
        .enabled
    {
        return;
    }

    let key = format!("/eval/jobs/{}/{}", org_id, job_id);
    if let Err(e) = o2_enterprise::enterprise::super_cluster::queue::eval_job_delete(&key).await {
        log::error!("[EvalJob] error publishing super cluster eval job delete: {e}");
    }
}

#[cfg(not(feature = "enterprise"))]
async fn publish_eval_job_delete(_org_id: &str, _job_id: &str) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_merge_input_mapping_adds_new_scorer_mapping() {
        let existing = serde_json::from_value(serde_json::json!({
            "scorer-1": {
                "input": "{{gen_ai_input_messages}}",
                "output": "{{gen_ai_output_messages}}",
                "context": "{{gen_ai_system_instructions}}"
            }
        }))
        .unwrap();
        let incoming = serde_json::from_value(serde_json::json!({
            "scorer-2": {
                "input": "{{gen_ai_input_messages}}",
                "output": "{{gen_ai_output_messages}}",
                "expected": "{{gen_ai_system_instructions}}",
                "trace_id": "{{trace_id}}"
            }
        }))
        .unwrap();

        let merged = merge_input_mapping(Some(existing), Some(incoming)).unwrap();

        assert_eq!(merged.len(), 2);
        assert_eq!(
            merged["scorer-1"]["context"],
            "{{gen_ai_system_instructions}}"
        );
        assert_eq!(merged["scorer-2"]["trace_id"], "{{trace_id}}");
    }

    #[test]
    fn test_merge_input_mapping_incoming_overrides_existing_scorer_mapping() {
        let existing = serde_json::from_value(serde_json::json!({
            "scorer-1": { "input": "{{old_input}}" }
        }))
        .unwrap();
        let incoming = serde_json::from_value(serde_json::json!({
            "scorer-1": { "input": "{{new_input}}" }
        }))
        .unwrap();

        let merged = merge_input_mapping(Some(existing), Some(incoming)).unwrap();

        assert_eq!(merged["scorer-1"]["input"], "{{new_input}}");
    }

    #[test]
    fn missing_trace_stream_is_rejected() {
        let error = ensure_source_stream_exists("missing-traces", false).unwrap_err();

        assert_eq!(
            error.to_string(),
            "Invalid eval job: Trace stream 'missing-traces' not found"
        );
        assert!(ensure_source_stream_exists("traces", true).is_ok());
    }

    #[test]
    fn manual_target_id_is_trimmed_and_must_not_be_empty() {
        assert_eq!(
            normalize_manual_target_id("  trace-1  ").unwrap(),
            "trace-1"
        );

        let error = normalize_manual_target_id(" \n\t ").unwrap_err();
        assert_eq!(
            error.to_string(),
            "Invalid eval job: targetId must not be empty"
        );
    }

    #[test]
    fn manual_query_window_must_be_non_negative_and_ordered() {
        assert!(validate_manual_query_window(1_000, 2_000).is_ok());
        assert_eq!(
            validate_manual_query_window(-1, 2_000)
                .unwrap_err()
                .to_string(),
            "Invalid eval job: startTime must not be negative"
        );
        assert_eq!(
            validate_manual_query_window(2_000, 2_000)
                .unwrap_err()
                .to_string(),
            "Invalid eval job: endTime must be greater than startTime"
        );
    }

    #[test]
    fn reference_based_scorers_are_rejected_for_online_jobs() {
        let scorer = table::scorers::Scorer {
            id: "version-1".to_string(),
            entity_id: "scorer-1".to_string(),
            org_id: "org-1".to_string(),
            name: "reference judge".to_string(),
            version: 1,
            scorer_type: table::scorers::ScorerType::LlmJudge,
            description: None,
            produces_score_config_id: None,
            produces_score_config_version: None,
            template: "Compare {{ output }} with {{ expected_output }}".to_string(),
            output_schema: None,
            params: serde_json::json!({}),
            is_active: true,
            created_at: 1,
            updated_at: 1,
        };

        let error = ensure_scorer_is_online_compatible(&scorer).unwrap_err();
        assert!(
            error
                .to_string()
                .contains("use an Experiment target instead")
        );
    }

    /// The job's filter must compile against its own stream, on an edit of an active job too.
    #[tokio::test]
    async fn a_filter_naming_a_missing_column_is_refused_on_edit_and_activation() {
        use arrow_schema::{DataType, Field, Schema};
        use config::meta::pipeline::components::ScorerRef;
        use infra::table::{
            online_eval_jobs::{self as jobs, OnlineEvalJob, SamplingMode, TargetScope},
            scorers::{self, Scorer, ScorerType},
        };

        static ONCE: tokio::sync::OnceCell<()> = tokio::sync::OnceCell::const_new();
        if std::env::var("ZO_META_STORE").is_err() {
            eprintln!("skipped: needs the meta store CI configures through ZO_META_STORE");
            return;
        }
        ONCE.get_or_init(|| async {
            infra::db_init().await.expect("meta store");
            infra::table::migrate().await.expect("migrations");
        })
        .await;
        let org = "eval_filter_checks";
        let stream = Schema::new(vec![
            Field::new(config::TIMESTAMP_COL_NAME, DataType::Int64, false),
            Field::new("agent", DataType::Utf8, true),
        ]);
        infra::schema::merge(org, "spans", StreamType::Traces, &stream, None)
            .await
            .unwrap();
        if scorers::get_by_entity_id(org, "filter-check")
            .await
            .unwrap()
            .is_none()
        {
            scorers::add(&Scorer {
                id: ider::generate(),
                org_id: org.to_string(),
                entity_id: "filter-check".to_string(),
                name: "filter check".to_string(),
                version: 1,
                scorer_type: ScorerType::Code,
                description: None,
                produces_score_config_id: None,
                produces_score_config_version: None,
                template: "function score() { return 1; }".to_string(),
                output_schema: None,
                params: serde_json::json!({}),
                is_active: true,
                created_at: 1,
                updated_at: 1,
            })
            .await
            .unwrap();
        }
        let filter = |column: &str| {
            serde_json::json!({
                "filterType": "group", "logicalOperator": "AND",
                "conditions": [{"filterType": "condition", "column": column, "operator": "=",
                                "value": "a", "logicalOperator": "AND"}]
            })
        };
        let mut job = OnlineEvalJob {
            id: "filter-check-job".to_string(),
            org_id: org.to_string(),
            name: "filter check".to_string(),
            description: None,
            stream: "spans".to_string(),
            stream_type: "traces".to_string(),
            target_scope: TargetScope::Trace,
            filter_condition: filter("agent"),
            scorers: vec![ScorerRef {
                id: "filter-check".to_string(),
                version: None,
            }],
            input_mapping: None,
            span_selectors: Vec::new(),
            span_selector_bindings: BTreeMap::new(),
            trace_config: None,
            session_config: None,
            budget: None,
            sampling_mode: SamplingMode::All,
            sampling_value: serde_json::json!({}),
            status: "active".to_string(),
            version: 1,
            pipeline_id: None,
            created_at: 1,
            updated_at: 1,
        };
        job.apply_target_scope_defaults();
        jobs::delete(&job.id).await.unwrap();
        jobs::add(&job).await.unwrap();

        // A request body carries no org; the edit is checked against the stored job's.
        let edit = |column: &str| OnlineEvalJob {
            org_id: String::new(),
            filter_condition: filter(column),
            ..job.clone()
        };
        let keep = table::online_eval_jobs::BudgetPatch::Keep;
        prepare_job_update(org, &job.id, edit("agent"), keep)
            .await
            .unwrap();
        let refused = prepare_job_update(org, &job.id, edit("tier"), keep)
            .await
            .unwrap_err();
        assert!(
            matches!(&refused, EvalJobError::InvalidJob(m) if m.contains("does not compile")),
            "{refused}"
        );

        let draft = OnlineEvalJob {
            status: "draft".to_string(),
            filter_condition: filter("tier"),
            ..job.clone()
        };
        let refused = check_transition(org, &draft, "active").await.unwrap_err();
        assert!(
            matches!(&refused, EvalJobError::InvalidJob(m) if m.contains("Column tier not found")),
            "{refused}"
        );
        jobs::delete(&job.id).await.unwrap();
    }
}
