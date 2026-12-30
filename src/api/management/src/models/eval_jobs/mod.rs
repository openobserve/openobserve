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

use config::meta::{
    eval_job_health::{EvalJobHealth, EvalJobState},
    pipeline::components::ScorerRef,
};
use infra::table::online_eval_jobs::{
    BudgetAction, BudgetPatch, EvalJobBudget, JobInputMapping, SamplingMode, SessionEvalConfig,
    SpanSelector, SpanSelectorBindings, TargetScope, TraceEvalConfig,
};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

// Only documents ScorerRef's hand-written serde: a bare id tracks the latest version.
#[derive(ToSchema)]
#[serde(untagged)]
#[allow(dead_code)]
pub enum ScorerRefForm {
    Latest(String),
    Pinned { id: String, version: Option<i32> },
}

/// A job's daily judge spend limit in a create or update request.
#[derive(Clone, Debug, Deserialize, Serialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EvalJobBudgetRequest {
    /// Judge spend allowed per UTC day, in USD; must be positive.
    pub daily_usd: f64,
    /// Omitted on create means `pause`; omitted on update keeps the stored action.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_reach: Option<BudgetAction>,
    /// Server-owned, as returned by a read; accepted so a read can be sent back, and ignored.
    #[serde(default, skip_serializing)]
    #[schema(value_type = Option<i64>)]
    pub paused_at: Option<serde::de::IgnoredAny>,
    /// Server-owned, as returned by a read; ignored.
    #[serde(default, skip_serializing)]
    #[schema(value_type = Option<f64>)]
    pub paused_spend_usd: Option<serde::de::IgnoredAny>,
    /// Server-owned, as returned by a read; ignored.
    #[serde(default, skip_serializing)]
    #[schema(value_type = Option<i64>)]
    pub lifted_until: Option<serde::de::IgnoredAny>,
}

impl EvalJobBudgetRequest {
    fn patch(&self) -> BudgetPatch {
        BudgetPatch::Set {
            daily_usd: self.daily_usd,
            on_reach: self.on_reach,
        }
    }

    /// A new job's budget: `pause` unless the request says otherwise, with no pause state.
    fn into_budget(self) -> EvalJobBudget {
        EvalJobBudget {
            daily_usd: self.daily_usd,
            on_reach: self.on_reach.unwrap_or_default(),
            paused_at: None,
            paused_spend_usd: None,
            lifted_until: None,
        }
    }
}

/// `null` → `Some(None)`; an absent field stays `None` through `#[serde(default)]`.
fn double_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    Deserialize::deserialize(deserializer).map(Some)
}

/// HTTP request body for creating or updating an Online Eval Job.
#[derive(Clone, Debug, Deserialize, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct EvalJobRequestBody {
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    pub stream: String,
    pub stream_type: String,
    #[serde(default)]
    #[schema(value_type = String)]
    pub target_scope: TargetScope,
    pub filter_condition: serde_json::Value,
    #[schema(value_type = Vec<ScorerRefForm>)]
    pub scorers: Vec<ScorerRef>,
    #[serde(default)]
    #[schema(value_type = Option<Object>)]
    pub input_mapping: Option<JobInputMapping>,
    #[serde(default)]
    #[schema(value_type = Vec<Object>)]
    pub span_selectors: Vec<SpanSelector>,
    #[serde(default)]
    #[schema(value_type = Object)]
    pub span_selector_bindings: SpanSelectorBindings,
    #[serde(default)]
    #[schema(value_type = Option<Object>)]
    pub trace_config: Option<TraceEvalConfig>,
    #[serde(default)]
    #[schema(value_type = Option<Object>)]
    pub session_config: Option<SessionEvalConfig>,
    /// Daily judge spend limit. On update, omitted keeps the stored one and `null` removes it.
    #[serde(
        default,
        deserialize_with = "double_option",
        skip_serializing_if = "Option::is_none"
    )]
    #[schema(value_type = Option<EvalJobBudgetRequest>, nullable)]
    pub budget: Option<Option<EvalJobBudgetRequest>>,
    #[schema(value_type = String)]
    pub sampling_mode: SamplingMode,
    pub sampling_value: serde_json::Value,
}

impl EvalJobRequestBody {
    /// What an update asks of the stored budget.
    pub fn budget_patch(&self) -> BudgetPatch {
        match &self.budget {
            None => BudgetPatch::Keep,
            Some(None) => BudgetPatch::Clear,
            Some(Some(budget)) => budget.patch(),
        }
    }
}

/// HTTP response body for a single Online Eval Job.
#[derive(Clone, Debug, Deserialize, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct EvalJobResponseBody {
    pub id: String,
    pub org_id: String,
    pub name: String,
    pub description: Option<String>,
    pub stream: String,
    pub stream_type: String,
    #[schema(value_type = String)]
    pub target_scope: TargetScope,
    pub filter_condition: serde_json::Value,
    #[schema(value_type = Vec<ScorerRefForm>)]
    pub scorers: Vec<ScorerRef>,
    #[schema(value_type = Option<Object>)]
    pub input_mapping: Option<JobInputMapping>,
    #[schema(value_type = Vec<Object>)]
    pub span_selectors: Vec<SpanSelector>,
    #[schema(value_type = Object)]
    pub span_selector_bindings: SpanSelectorBindings,
    #[schema(value_type = Option<Object>)]
    pub trace_config: Option<TraceEvalConfig>,
    #[schema(value_type = Option<Object>)]
    pub session_config: Option<SessionEvalConfig>,
    #[schema(nullable)]
    pub budget: Option<EvalJobBudget>,
    #[schema(value_type = String)]
    pub sampling_mode: SamplingMode,
    pub sampling_value: serde_json::Value,
    pub status: String,
    pub version: i32,
    pub pipeline_id: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    /// Measured health; absent for jobs that are not active or paused, or not yet measured.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub health: Option<EvalJobHealthBody>,
}

/// HTTP response body for listing Online Eval Jobs.
#[derive(Clone, Debug, Deserialize, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListEvalJobsResponseBody {
    pub list: Vec<EvalJobResponseBody>,
}

/// Query string params for listing eval jobs.
#[derive(Clone, Debug, Deserialize, Default, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListEvalJobsQuery {
    #[serde(default)]
    pub status: Option<String>,
}

/// HTTP response body for status-transition endpoints (activate/pause/resume/archive).
#[derive(Clone, Debug, Deserialize, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct EvalJobStatusActionResponseBody {
    pub id: String,
    pub status: String,
    pub pipeline_id: Option<String>,
    pub updated_at: i64,
}

/// Run state measured from `_evaluator` scorer spans and the job's scheduler row; never changes
/// the job's `status`.
#[derive(Clone, Debug, Deserialize, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct EvalJobHealthBody {
    /// `healthy`, `degraded`, `waiting_for_credentials`, `no_recent_runs`, `catching_up` or
    /// `scheduler_error`.
    #[schema(value_type = String)]
    pub state: EvalJobHealth,
    /// When `state` last changed, in microseconds.
    pub since: i64,
    /// When the job was last measured, in microseconds.
    pub evaluated_at: i64,
    /// Scorer runs in the last 15 minutes.
    pub recent_runs: u64,
    /// Failed scorer runs in the last 15 minutes.
    pub recent_errors: u64,
    /// Successful scorer runs in the last 24 hours.
    pub scores_24h: u64,
    /// Newest successful scorer run in the last 24 hours, in microseconds.
    pub last_success_at: Option<i64>,
    /// Newest failed scorer run in the last 24 hours.
    pub last_error: Option<EvalJobLastErrorBody>,
    /// Trace and session jobs: every target ready by this ingest time is decided, in microseconds.
    pub cursor_at: Option<i64>,
    /// Start of the latest ingest range the job skipped instead of scoring, in microseconds.
    pub skipped_from: Option<i64>,
    /// End of that skipped range, in microseconds.
    pub skipped_to: Option<i64>,
    /// Why the last scheduler run failed.
    pub scheduler_error: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct EvalJobLastErrorBody {
    /// e.g. `provider_auth`, `rate_limited`, `timeout`, `provider_5xx`, `parse_error`.
    pub kind: String,
    pub message: String,
    /// When the error happened, in microseconds.
    pub at: i64,
}

impl From<EvalJobState> for EvalJobHealthBody {
    fn from(value: EvalJobState) -> Self {
        Self {
            state: value.health,
            since: value.since,
            evaluated_at: value.evaluated_at,
            recent_runs: value.recent_runs,
            recent_errors: value.recent_errors,
            scores_24h: value.scores_24h,
            last_success_at: value.last_success_at,
            last_error: value.last_error.map(|error| EvalJobLastErrorBody {
                kind: error.kind,
                message: error.message,
                at: error.at,
            }),
            cursor_at: value.scheduler.cursor_at,
            skipped_from: value.scheduler.skipped_from,
            skipped_to: value.scheduler.skipped_to,
            scheduler_error: value.scheduler.scheduler_error,
        }
    }
}

impl TryFrom<EvalJobRequestBody> for infra::table::online_eval_jobs::OnlineEvalJob {
    type Error = &'static str;

    fn try_from(value: EvalJobRequestBody) -> Result<Self, Self::Error> {
        let name = value.name.trim().to_string();
        if name.is_empty() {
            return Err("Job name cannot be empty");
        }

        let stream = value.stream.trim().to_string();
        if stream.is_empty() {
            return Err("Stream name cannot be empty");
        }

        if value.scorers.is_empty() {
            return Err("At least one scorer is required");
        }

        let mut job = Self {
            id: String::new(),
            org_id: String::new(),
            name,
            description: value.description,
            stream,
            stream_type: value.stream_type,
            target_scope: value.target_scope,
            filter_condition: value.filter_condition,
            scorers: value.scorers,
            input_mapping: value.input_mapping,
            span_selectors: value.span_selectors,
            span_selector_bindings: value.span_selector_bindings,
            trace_config: value.trace_config,
            session_config: value.session_config,
            budget: value
                .budget
                .flatten()
                .map(EvalJobBudgetRequest::into_budget),
            sampling_mode: value.sampling_mode,
            sampling_value: value.sampling_value,
            status: "draft".to_string(),
            version: 0,
            pipeline_id: None,
            created_at: 0,
            updated_at: 0,
        };
        job.apply_target_scope_defaults();
        job.normalize_sampling()?;
        job.validate()?;
        Ok(job)
    }
}

impl From<infra::table::online_eval_jobs::OnlineEvalJob> for EvalJobResponseBody {
    fn from(value: infra::table::online_eval_jobs::OnlineEvalJob) -> Self {
        let sampling_value = match value.sampling_rate() {
            Ok(rate) if value.sampling_mode == SamplingMode::Rate => serde_json::json!(rate),
            Ok(_) if value.sampling_mode == SamplingMode::All => serde_json::Value::Null,
            _ => value.sampling_value.clone(),
        };
        Self {
            id: value.id,
            org_id: value.org_id,
            name: value.name,
            description: value.description,
            stream: value.stream,
            stream_type: value.stream_type,
            target_scope: value.target_scope,
            filter_condition: value.filter_condition,
            scorers: value.scorers,
            input_mapping: value.input_mapping,
            span_selectors: value.span_selectors,
            span_selector_bindings: value.span_selector_bindings,
            trace_config: value.trace_config,
            session_config: value.session_config,
            budget: value.budget,
            sampling_mode: value.sampling_mode,
            sampling_value,
            status: value.status,
            version: value.version,
            pipeline_id: value.pipeline_id,
            created_at: value.created_at,
            updated_at: value.updated_at,
            health: None,
        }
    }
}

impl From<Vec<infra::table::online_eval_jobs::OnlineEvalJob>> for ListEvalJobsResponseBody {
    fn from(value: Vec<infra::table::online_eval_jobs::OnlineEvalJob>) -> Self {
        Self {
            list: value.into_iter().map(EvalJobResponseBody::from).collect(),
        }
    }
}

impl From<infra::table::online_eval_jobs::OnlineEvalJob> for EvalJobStatusActionResponseBody {
    fn from(value: infra::table::online_eval_jobs::OnlineEvalJob) -> Self {
        Self {
            id: value.id,
            status: value.status,
            pipeline_id: value.pipeline_id,
            updated_at: value.updated_at,
        }
    }
}

#[cfg(test)]
mod tests {
    #[cfg(feature = "enterprise")]
    use openobserve_core::llm_evaluations::eval_jobs::ManualEvalJobRequestBody;

    use super::*;

    fn sample_job() -> infra::table::online_eval_jobs::OnlineEvalJob {
        infra::table::online_eval_jobs::OnlineEvalJob {
            id: "job-1".to_string(),
            org_id: "org1".to_string(),
            name: "nightly-eval".to_string(),
            description: Some("Nightly faithfulness eval".to_string()),
            stream: "default".to_string(),
            stream_type: "traces".to_string(),
            target_scope: TargetScope::Span,
            filter_condition: serde_json::json!({"op": "and", "conditions": []}),
            scorers: vec![
                ScorerRef {
                    id: "scorer-entity-1".to_string(),
                    version: None,
                },
                ScorerRef {
                    id: "scorer-entity-2".to_string(),
                    version: None,
                },
            ],
            input_mapping: None,
            span_selectors: Vec::new(),
            span_selector_bindings: Default::default(),
            trace_config: None,
            session_config: None,
            budget: None,
            sampling_mode: SamplingMode::Rate,
            sampling_value: serde_json::json!(0.1),
            status: "active".to_string(),
            version: 3,
            pipeline_id: Some("pipe-9".to_string()),
            created_at: 1000,
            updated_at: 2000,
        }
    }

    #[test]
    fn test_eval_job_request_body_conversion_defaults() {
        let body = EvalJobRequestBody {
            name: "nightly".to_string(),
            description: None,
            stream: "default".to_string(),
            stream_type: "traces".to_string(),
            target_scope: TargetScope::Span,
            filter_condition: serde_json::json!({}),
            scorers: vec![ScorerRef {
                id: "s1".to_string(),
                version: None,
            }],
            input_mapping: None,
            span_selectors: Vec::new(),
            span_selector_bindings: Default::default(),
            trace_config: None,
            session_config: None,
            budget: None,
            sampling_mode: SamplingMode::All,
            sampling_value: serde_json::json!(null),
        };
        let job = infra::table::online_eval_jobs::OnlineEvalJob::try_from(body).unwrap();
        assert!(job.id.is_empty());
        assert!(job.org_id.is_empty());
        assert_eq!(job.name, "nightly");
        assert_eq!(job.status, "draft");
        assert_eq!(job.version, 0);
        assert!(job.pipeline_id.is_none());
        assert_eq!(job.created_at, 0);
        assert_eq!(job.updated_at, 0);
        assert_eq!(job.scorers.len(), 1);
    }

    #[test]
    fn test_eval_job_request_body_rejects_internal_source_stream() {
        let body = EvalJobRequestBody {
            name: "recursive".to_string(),
            description: None,
            stream: "_evaluator".to_string(),
            stream_type: "traces".to_string(),
            target_scope: TargetScope::Span,
            filter_condition: serde_json::json!({}),
            scorers: vec![ScorerRef {
                id: "s1".to_string(),
                version: Some(1),
            }],
            input_mapping: None,
            span_selectors: Vec::new(),
            span_selector_bindings: Default::default(),
            trace_config: None,
            session_config: None,
            budget: None,
            sampling_mode: SamplingMode::All,
            sampling_value: serde_json::Value::Null,
        };

        let error = infra::table::online_eval_jobs::OnlineEvalJob::try_from(body).unwrap_err();
        assert_eq!(
            error,
            "Internal streams cannot be used as online eval sources"
        );
    }

    #[test]
    fn test_eval_job_response_body_from_entity_preserves_all_fields() {
        let job = sample_job();
        let resp = EvalJobResponseBody::from(job);
        assert_eq!(resp.id, "job-1");
        assert_eq!(resp.org_id, "org1");
        assert_eq!(resp.name, "nightly-eval");
        assert_eq!(resp.stream, "default");
        assert_eq!(resp.stream_type, "traces");
        assert_eq!(resp.target_scope, TargetScope::Span);
        assert_eq!(resp.scorers.len(), 2);
        assert_eq!(resp.sampling_mode, SamplingMode::Rate);
        assert_eq!(resp.status, "active");
        assert_eq!(resp.version, 3);
        assert_eq!(resp.pipeline_id.as_deref(), Some("pipe-9"));
        assert_eq!(resp.created_at, 1000);
        assert_eq!(resp.updated_at, 2000);
    }

    #[test]
    fn test_eval_job_response_normalizes_legacy_sampling_value() {
        let mut job = sample_job();
        job.sampling_value = serde_json::json!({"rate": 0.2});

        let resp = EvalJobResponseBody::from(job);

        assert_eq!(resp.sampling_value, serde_json::json!(0.2));
    }

    #[test]
    fn test_list_eval_jobs_response_body_from_vec() {
        let jobs = vec![sample_job(), sample_job()];
        let list = ListEvalJobsResponseBody::from(jobs);
        assert_eq!(list.list.len(), 2);
        assert_eq!(list.list[0].name, "nightly-eval");
    }

    #[test]
    fn test_eval_job_status_action_response_body_from_entity() {
        let job = sample_job();
        let action = EvalJobStatusActionResponseBody::from(job);
        assert_eq!(action.id, "job-1");
        assert_eq!(action.status, "active");
        assert_eq!(action.pipeline_id.as_deref(), Some("pipe-9"));
        assert_eq!(action.updated_at, 2000);
    }

    #[test]
    fn test_manual_eval_job_request_camel_case_deserialization() {
        let json = r#"{
            "targetId": "trace-1",
            "startTime": 1000,
            "endTime": 2000,
            "traceId": "trace-1",
            "sessionId": "session-1",
            "variables": { "input": "hello" },
            "reason": "operator retry"
        }"#;

        let body: ManualEvalJobRequestBody = serde_json::from_str(json).unwrap();

        assert_eq!(body.target_id, "trace-1");
        assert_eq!(body.start_time, 1000);
        assert_eq!(body.end_time, 2000);
        assert_eq!(body.trace_id.as_deref(), Some("trace-1"));
        assert_eq!(body.session_id.as_deref(), Some("session-1"));
        assert_eq!(body.variables["input"], serde_json::json!("hello"));
        assert_eq!(body.reason.as_deref(), Some("operator retry"));
    }

    #[test]
    fn test_eval_job_request_body_camel_case_deserialization() {
        let json = r#"{
            "name": "j",
            "stream": "default",
            "streamType": "traces",
            "filterCondition": {},
            "scorers": ["a"],
            "samplingMode": "rate",
            "samplingValue": 0.05
        }"#;
        let body: EvalJobRequestBody = serde_json::from_str(json).unwrap();
        assert_eq!(body.stream_type, "traces");
        assert_eq!(body.sampling_mode, SamplingMode::Rate);
        assert!(body.input_mapping.is_none());
        assert!(body.description.is_none());
        assert_eq!(body.target_scope, TargetScope::Span);
    }

    #[test]
    fn test_eval_job_request_body_budget_ignores_client_pause_state() {
        let json = r#"{
            "name": "j",
            "stream": "default",
            "streamType": "traces",
            "filterCondition": {},
            "scorers": ["a"],
            "budget": {"dailyUsd": 5, "onReach": "pause", "pausedAt": 1, "pausedSpendUsd": 6, "liftedUntil": 2},
            "samplingMode": "rate",
            "samplingValue": 0.1
        }"#;
        let body: EvalJobRequestBody = serde_json::from_str(json).unwrap();
        let job = infra::table::online_eval_jobs::OnlineEvalJob::try_from(body).unwrap();
        let budget = job.budget.clone().unwrap();
        assert_eq!(budget.daily_usd, 5.0);
        assert_eq!(
            (
                budget.paused_at,
                budget.paused_spend_usd,
                budget.lifted_until
            ),
            (None, None, None)
        );

        let response = serde_json::to_value(EvalJobResponseBody::from(job)).unwrap();
        assert_eq!(
            response["budget"],
            serde_json::json!({"dailyUsd": 5.0, "onReach": "pause"})
        );
    }

    #[test]
    fn test_eval_job_request_body_budget_patch() {
        let body = |budget: &str| {
            serde_json::from_str::<EvalJobRequestBody>(&format!(
                r#"{{"name": "j", "stream": "default", "streamType": "traces",
                    "filterCondition": {{}}, "scorers": ["a"], "samplingMode": "rate",
                    "samplingValue": 0.1 {budget}}}"#
            ))
        };
        let patch = |budget: &str| body(budget).unwrap().budget_patch();

        assert_eq!(patch(""), BudgetPatch::Keep);
        assert_eq!(patch(r#", "budget": null"#), BudgetPatch::Clear);
        assert_eq!(
            patch(r#", "budget": {"dailyUsd": 7}"#),
            BudgetPatch::Set {
                daily_usd: 7.0,
                on_reach: None
            }
        );
        assert_eq!(
            patch(r#", "budget": {"dailyUsd": 7, "onReach": "keep_running"}"#),
            BudgetPatch::Set {
                daily_usd: 7.0,
                on_reach: Some(BudgetAction::KeepRunning)
            }
        );
        // Unknown keys are refused, a snake_case action included, not dropped.
        assert!(body(r#", "budget": {"dailyUsd": 5, "qaUnknown": 1}"#).is_err());
        assert!(body(r#", "budget": {"dailyUsd": 5, "on_reach": "keep_running"}"#).is_err());

        // A new job without a budget has none; one without an action pauses.
        let job = |budget: &str| {
            infra::table::online_eval_jobs::OnlineEvalJob::try_from(body(budget).unwrap()).unwrap()
        };
        assert!(job(r#", "budget": null"#).budget.is_none());
        assert_eq!(
            job(r#", "budget": {"dailyUsd": 5}"#)
                .budget
                .unwrap()
                .on_reach,
            BudgetAction::Pause
        );
    }

    #[test]
    fn test_eval_job_request_body_accepts_scalar_sampling_rate() {
        let json = r#"{
            "name": "j",
            "stream": "default",
            "streamType": "traces",
            "filterCondition": {},
            "scorers": ["a"],
            "samplingMode": "rate",
            "samplingValue": 0.05
        }"#;

        let body: EvalJobRequestBody = serde_json::from_str(json).unwrap();
        let job = infra::table::online_eval_jobs::OnlineEvalJob::try_from(body).unwrap();

        assert!((job.sampling_rate().unwrap() - 0.05).abs() < f64::EPSILON);
        assert_eq!(job.sampling_value, serde_json::json!(0.05));
    }

    #[test]
    fn test_eval_job_request_body_rejects_invalid_sampling() {
        for (mode, value) in [("rate", "1.5"), ("rate", "null"), ("count", "100")] {
            let json = format!(
                r#"{{
                    "name": "j",
                    "stream": "default",
                    "streamType": "logs",
                    "filterCondition": {{}},
                    "scorers": ["a"],
                    "samplingMode": "{mode}",
                    "samplingValue": {value}
                }}"#
            );

            let body: EvalJobRequestBody = serde_json::from_str(&json).unwrap();
            assert!(infra::table::online_eval_jobs::OnlineEvalJob::try_from(body).is_err());
        }
    }

    #[test]
    fn test_eval_job_request_body_preserves_multiple_input_mappings() {
        let json = r#"{
            "name": "j",
            "stream": "default",
            "streamType": "traces",
            "filterCondition": {},
            "scorers": ["scorer-1", "scorer-2"],
            "inputMapping": {
                "scorer-1": {
                    "input": "{{gen_ai_input_messages}}",
                    "output": "{{gen_ai_output_messages}}",
                    "context": "{{gen_ai_system_instructions}}"
                },
                "scorer-2": {
                    "input": "{{gen_ai_input_messages}}",
                    "output": "{{gen_ai_output_messages}}",
                    "expected": "{{gen_ai_system_instructions}}",
                    "trace_id": "{{trace_id}}"
                }
            },
            "samplingMode": "all",
            "samplingValue": null
        }"#;

        let body: EvalJobRequestBody = serde_json::from_str(json).unwrap();
        let job = infra::table::online_eval_jobs::OnlineEvalJob::try_from(body).unwrap();
        let mapping = job.input_mapping.unwrap();

        assert_eq!(mapping.len(), 2);
        assert_eq!(
            mapping["scorer-1"]["context"],
            "{{gen_ai_system_instructions}}"
        );
        assert_eq!(mapping["scorer-2"]["trace_id"], "{{trace_id}}");
    }

    #[test]
    fn test_eval_job_request_body_rejects_non_string_input_mapping_values() {
        let json = r#"{
            "name": "j",
            "stream": "default",
            "streamType": "logs",
            "filterCondition": {},
            "scorers": ["scorer-1"],
            "inputMapping": {
                "scorer-1": {
                    "input": 42
                }
            },
            "samplingMode": "all",
            "samplingValue": null
        }"#;

        assert!(serde_json::from_str::<EvalJobRequestBody>(json).is_err());
    }

    #[test]
    fn test_eval_job_request_body_trace_scope_defaults_config() {
        let json = r#"{
            "name": "j",
            "stream": "traces",
            "streamType": "traces",
            "targetScope": "trace",
            "filterCondition": {},
            "scorers": ["scorer-1"],
            "samplingMode": "all",
            "samplingValue": null
        }"#;

        let body: EvalJobRequestBody = serde_json::from_str(json).unwrap();
        let job = infra::table::online_eval_jobs::OnlineEvalJob::try_from(body).unwrap();

        assert_eq!(job.target_scope, TargetScope::Trace);
        assert_eq!(
            job.trace_config.unwrap().idle_window_secs,
            infra::table::online_eval_jobs::DEFAULT_TRACE_IDLE_WINDOW_SECS
        );
        assert!(job.session_config.is_none());
    }

    #[test]
    fn test_eval_job_request_body_session_scope_defaults_idle_window() {
        let json = r#"{
            "name": "j",
            "stream": "traces",
            "streamType": "traces",
            "targetScope": "session",
            "filterCondition": {},
            "scorers": ["scorer-1"],
            "samplingMode": "all",
            "samplingValue": null
        }"#;

        let body: EvalJobRequestBody = serde_json::from_str(json).unwrap();
        let job = infra::table::online_eval_jobs::OnlineEvalJob::try_from(body).unwrap();

        assert_eq!(job.target_scope, TargetScope::Session);
        assert_eq!(
            job.session_config.unwrap().idle_window_secs,
            infra::table::online_eval_jobs::DEFAULT_SESSION_IDLE_WINDOW_SECS
        );
        assert!(job.trace_config.is_none());
    }

    #[test]
    fn test_eval_job_request_body_accepts_named_span_selector_bindings() {
        let json = r#"{
            "name": "trace-selector",
            "stream": "traces",
            "streamType": "traces",
            "targetScope": "trace",
            "filterCondition": {"type": "all"},
            "scorers": ["scorer-1"],
            "spanSelectors": [{
                "id": "selector-1",
                "name": "tool-spans",
                "filterCondition": {"type": "all"},
                "fieldMode": "custom",
                "fields": ["span_id", "gen_ai_tool_name"],
                "maximumSpans": 4
            }],
            "spanSelectorBindings": {
                "scorer-1": "selector-1"
            },
            "samplingMode": "all",
            "samplingValue": null
        }"#;

        let body: EvalJobRequestBody = serde_json::from_str(json).unwrap();
        let job = infra::table::online_eval_jobs::OnlineEvalJob::try_from(body).unwrap();

        assert!(job.validate_for_activation().is_ok());
        assert_eq!(job.span_selectors.len(), 1);
        assert_eq!(job.span_selectors[0].name, "tool-spans");
        assert_eq!(job.span_selectors[0].maximum_spans, 4);
        assert_eq!(
            job.span_selector_bindings
                .get("scorer-1")
                .map(String::as_str),
            Some("selector-1")
        );
    }

    #[test]
    fn test_eval_job_request_body_trace_end_signal_round_trip() {
        let signal = serde_json::json!({
            "version": 2,
            "conditions": {
                "filterType": "group",
                "logicalOperator": "AND",
                "conditions": [{
                    "filterType": "condition",
                    "column": "status",
                    "operator": "=",
                    "value": "complete",
                    "values": [],
                    "logicalOperator": "AND"
                }]
            }
        });
        let json = serde_json::json!({
            "name": "trace-end-signal",
            "stream": "traces",
            "streamType": "traces",
            "targetScope": "trace",
            "traceConfig": {
                "idleWindowSecs": 120,
                "maxAgeSecs": 1800,
                "endSignal": signal
            },
            "filterCondition": {},
            "scorers": ["scorer-1"],
            "samplingMode": "all",
            "samplingValue": null
        });

        let body: EvalJobRequestBody = serde_json::from_value(json).unwrap();
        let job = infra::table::online_eval_jobs::OnlineEvalJob::try_from(body).unwrap();
        assert_eq!(
            job.trace_config.as_ref().unwrap().end_signal.as_ref(),
            Some(&signal)
        );
        assert!(job.session_config.is_none());

        let response = EvalJobResponseBody::from(job);
        let response_json = serde_json::to_value(response).unwrap();
        assert_eq!(response_json["traceConfig"]["endSignal"], signal);
        assert!(response_json["sessionConfig"].is_null());
    }

    #[test]
    fn test_eval_job_request_body_session_end_signal_uses_session_config_only() {
        let json = r#"{
            "name": "session-end-signal",
            "stream": "traces",
            "streamType": "traces",
            "targetScope": "session",
            "sessionConfig": {
                "idleWindowSecs": 60,
                "maxAgeSecs": 3600,
                "endSignal": {
                    "version": 2,
                    "conditions": {
                        "filterType": "group",
                        "logicalOperator": "AND",
                        "conditions": [{
                            "filterType": "condition",
                            "column": "session.status",
                            "operator": "=",
                            "value": "complete",
                            "logicalOperator": "AND"
                        }]
                    }
                }
            },
            "filterCondition": {},
            "scorers": ["scorer-1"],
            "samplingMode": "all",
            "samplingValue": null
        }"#;

        let body: EvalJobRequestBody = serde_json::from_str(json).unwrap();
        let job = infra::table::online_eval_jobs::OnlineEvalJob::try_from(body).unwrap();

        assert!(job.trace_config.is_none());
        assert!(job.session_config.as_ref().unwrap().end_signal.is_some());
    }

    #[test]
    fn test_eval_job_request_body_rejects_invalid_end_signal() {
        let json = r#"{
            "name": "invalid-end-signal",
            "stream": "traces",
            "streamType": "traces",
            "targetScope": "trace",
            "traceConfig": {
                "idleWindowSecs": 120,
                "maxAgeSecs": 1800,
                "endSignal": { "column": "status", "operator": "=" }
            },
            "filterCondition": {},
            "scorers": ["scorer-1"],
            "samplingMode": "all",
            "samplingValue": null
        }"#;

        let body: EvalJobRequestBody = serde_json::from_str(json).unwrap();
        let err = infra::table::online_eval_jobs::OnlineEvalJob::try_from(body).unwrap_err();

        assert_eq!(err, "End signal must be a valid condition");
    }

    #[test]
    fn test_eval_job_request_body_rejects_invalid_completion_window() {
        let json = r#"{
            "name": "j",
            "stream": "traces",
            "streamType": "traces",
            "targetScope": "session",
            "sessionConfig": { "idleWindowSecs": 60, "maxAgeSecs": 30 },
            "filterCondition": {},
            "scorers": ["scorer-1"],
            "samplingMode": "all",
            "samplingValue": null
        }"#;

        let body: EvalJobRequestBody = serde_json::from_str(json).unwrap();
        let err = infra::table::online_eval_jobs::OnlineEvalJob::try_from(body).unwrap_err();

        assert_eq!(err, "Completion idle window cannot exceed max age");
    }

    #[test]
    fn test_eval_job_request_body_rejects_a_non_positive_idle_window() {
        let json = r#"{
            "name": "j",
            "stream": "traces",
            "streamType": "traces",
            "targetScope": "trace",
            "traceConfig": { "idleWindowSecs": 0, "maxAgeSecs": 1800 },
            "filterCondition": {},
            "scorers": ["scorer-1"],
            "samplingMode": "all",
            "samplingValue": null
        }"#;

        let body: EvalJobRequestBody = serde_json::from_str(json).unwrap();
        let err = infra::table::online_eval_jobs::OnlineEvalJob::try_from(body).unwrap_err();

        assert_eq!(err, "Completion idle window must be at least 1 second");
    }

    #[test]
    fn test_eval_job_request_body_rejects_invalid_target_scope() {
        let json = r#"{
            "name": "j",
            "stream": "traces",
            "streamType": "traces",
            "targetScope": "bogus",
            "filterCondition": {},
            "scorers": ["scorer-1"],
            "samplingMode": "all",
            "samplingValue": null
        }"#;

        let body: EvalJobRequestBody = serde_json::from_str(json).unwrap();
        let err = infra::table::online_eval_jobs::OnlineEvalJob::try_from(body).unwrap_err();

        assert_eq!(err, "Invalid target scope");
    }

    #[test]
    fn test_job_health_serializes_in_the_shape_the_ui_reads() {
        use config::meta::eval_job_health::{EvalJobLastError, EvalJobSchedulerFacts};

        let mut body = EvalJobResponseBody::from(sample_job());
        let unmeasured = serde_json::to_value(&body).unwrap();
        assert!(unmeasured.get("health").is_none());

        body.health = Some(
            EvalJobState {
                job_id: "job-1".to_string(),
                org_id: "org1".to_string(),
                health: EvalJobHealth::CatchingUp,
                since: 10,
                evaluated_at: 20,
                recent_runs: 3,
                recent_errors: 2,
                scores_24h: 1,
                last_success_at: Some(5),
                last_error: Some(EvalJobLastError {
                    kind: "provider_auth".to_string(),
                    message: "401".to_string(),
                    at: 15,
                }),
                scheduler: EvalJobSchedulerFacts {
                    cursor_at: Some(8),
                    skipped_from: Some(1),
                    skipped_to: Some(2),
                    scheduler_error: None,
                },
            }
            .into(),
        );
        assert_eq!(
            serde_json::to_value(&body).unwrap()["health"],
            serde_json::json!({
                "state": "catching_up",
                "since": 10,
                "evaluatedAt": 20,
                "recentRuns": 3,
                "recentErrors": 2,
                "scores24h": 1,
                "lastSuccessAt": 5,
                "lastError": {"kind": "provider_auth", "message": "401", "at": 15},
                "cursorAt": 8,
                "skippedFrom": 1,
                "skippedTo": 2,
                "schedulerError": null,
            })
        );
    }
}
