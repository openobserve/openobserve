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

use std::collections::{HashMap, HashSet};

use axum::{
    extract::{Path, Query},
    response::{IntoResponse, Response},
};
use db::authz::{remove_ownership, set_ownership};
use infra::table::scorers::Scorer;
use openobserve_api_common::extractors::Headers;
use openobserve_core::{
    auth::{UserEmail, UserReads, is_ofga_object_visible},
    llm_evaluations::{
        datasets,
        experiments::{
            self, Experiment, ExperimentError, ExperimentScorerRef, ExperimentTaskConfig,
            PinnedExperimentScorer, baseline,
            dispersion::{self, NormalizationSpans, RowDispersion},
            ingest::{self, IngestError},
            results::{self, ExperimentResultSlot, ExperimentSlotStatus},
            runner::{self, ExperimentRowEvidence, RowOutputsError},
            summary,
        },
        remote_tasks,
    },
};

use crate::{
    common::meta::{authz::Authz, http::HttpResponse as MetaHttpResponse},
    models::{
        experiment_comparison::{
            DEFAULT_COMPARISON_THRESHOLD, ExperimentComparisonQuery,
            ExperimentComparisonResponseBody,
        },
        experiments::{
            CloneExperimentRequestBody, CreateExperimentRequestBody, CreateExperimentResponseBody,
            ExperimentBaselineResponseBody, ExperimentDetailQuery, ExperimentDetailResponseBody,
            ExperimentDispersionSummaryBody, ExperimentListQuery, ExperimentPreviewQuery,
            ExperimentPreviewResponseBody, ExperimentResponseBody, ExperimentResultPaginationBody,
            ExperimentResultRowBody, ExperimentResultRowPageQuery,
            ExperimentResultRowPageResponseBody, ExperimentResultRowPaginationBody,
            ExperimentResultRowSortBody, ExperimentResultsResponseBody,
            ExperimentRowDetailResponseBody, ExperimentRowNavigationBody,
            ExperimentRowSnapshotBody, ExperimentScoreSummaryBody, ExperimentSlotPageQuery,
            ExperimentSlotPageResponseBody, ExperimentSummaryResponseBody,
            ExperimentViewResponseBody, ListExperimentsResponseBody,
            RetryExperimentSlotRequestBody, SubmitExperimentRecordsRequestBody,
            SubmitExperimentRecordsResponseBody,
        },
    },
    request::scorers::{MAX_SCORERS_PER_REQUEST, authorize_references},
};

/// The scorers an Experiment pins: named by a request, or kept from a stored Experiment.
enum ScorerSelection<'a> {
    Requested(&'a [ExperimentScorerRef]),
    Pinned(&'a Experiment),
}

impl ScorerSelection<'_> {
    fn ids(&self) -> Vec<&str> {
        match self {
            Self::Requested(refs) => refs.iter().map(|scorer| scorer.id.as_str()).collect(),
            Self::Pinned(experiment) => experiment
                .scorers
                .iter()
                .map(|scorer| scorer.id.as_str())
                .collect(),
        }
    }

    async fn definitions(&self, org_id: &str) -> Result<Vec<Scorer>, ExperimentError> {
        match self {
            Self::Requested(refs) => Ok(experiments::pin_scorers(org_id, refs).await?.1),
            Self::Pinned(experiment) => experiments::scorer_definitions(org_id, experiment).await,
        }
    }
}

/// What an Experiment's pinned `global_version` shows as. When the Dataset's
/// rows cannot be read the pin shows as itself, as it does for a deleted
/// Dataset; the response describes an action that already happened.
async fn pinned_write_version(org_id: &str, dataset_id: &str, pin: i64) -> i64 {
    datasets::pinned_write_version(org_id, dataset_id, pin)
        .await
        .unwrap_or_else(|error| {
            log::error!(
                "[Experiment] failed to resolve the write version of Dataset {dataset_id} at {pin}: {error}"
            );
            pin
        })
}

async fn experiment_body(
    org_id: &str,
    experiment: experiments::Experiment,
) -> ExperimentResponseBody {
    let shown =
        pinned_write_version(org_id, &experiment.dataset_id, experiment.dataset_version).await;
    ExperimentResponseBody::new(experiment, shown)
}

/// Scores come from search, so while it is blocked the list renders without them.
fn summary_wanted(requested: Option<bool>, org_id: &str) -> bool {
    requested.unwrap_or(false) && search_service::gate::check_org_search_allowed(org_id).is_ok()
}

fn experiment_error_response(error: ExperimentError) -> Response {
    match error {
        ExperimentError::Database(error) => {
            log::error!("[Experiment] database error: {error}");
            MetaHttpResponse::internal_error("Internal server error")
        }
        ExperimentError::Infra(error) => {
            log::error!("[Experiment] infrastructure error: {error}");
            MetaHttpResponse::internal_error("Internal server error")
        }
        ExperimentError::MalformedStoredDefinition(error)
        | ExperimentError::MalformedStoredResponse(error) => {
            log::error!("[Experiment] malformed stored definition: {error}");
            MetaHttpResponse::internal_error("Internal server error")
        }
        ExperimentError::NotFound => MetaHttpResponse::not_found("Experiment not found"),
        ExperimentError::Dataset(
            openobserve_core::llm_evaluations::datasets::DatasetError::NotFound,
        ) => MetaHttpResponse::not_found("Dataset not found"),
        ExperimentError::IdempotencyConflict
        | ExperimentError::InvalidLifecycleTransition { .. }
        | ExperimentError::BaselineNotEligible(_)
        | ExperimentError::ActiveSlotRetry
        | ExperimentError::ConcurrentLifecycleUpdate => MetaHttpResponse::conflict(error),
        // The plan is valid and permitted; it is only waiting to be
        // acknowledged, which is a precondition rather than a conflict.
        ExperimentError::CostConfirmationRequired { .. } => {
            MetaHttpResponse::precondition_failed(error)
        }
        error => MetaHttpResponse::bad_request(error.to_string()),
    }
}

fn ingest_error_response(error: IngestError) -> Response {
    match error {
        IngestError::Experiment(error) => experiment_error_response(error),
        IngestError::NotClientDriven | IngestError::BatchTooLarge => {
            MetaHttpResponse::bad_request(error.to_string())
        }
        IngestError::Sealed
        | IngestError::SealedWrite { .. }
        | IngestError::IncompleteRun { .. } => MetaHttpResponse::conflict(error),
        IngestError::Storage(error) => {
            log::error!("[Experiment] ingest storage error: {error}");
            MetaHttpResponse::internal_error("Internal server error")
        }
    }
}

fn experiment_is_visible(
    org_id: &str,
    experiment_id: &str,
    permitted_objects: Option<&[String]>,
) -> bool {
    is_ofga_object_visible(org_id, "experiment", experiment_id, permitted_objects)
}

fn validate_comparison_selection(
    baseline_id: &str,
    candidate_id: &str,
    threshold: f64,
) -> Result<(), &'static str> {
    if baseline_id == candidate_id {
        return Err("Select two different Experiments");
    }
    if !threshold.is_finite() || threshold < 0.0 {
        return Err("Comparison threshold must be a finite non-negative number");
    }
    Ok(())
}

fn validate_comparison_dataset(
    baseline_dataset_id: &str,
    candidate_dataset_id: &str,
) -> Result<(), &'static str> {
    if baseline_dataset_id != candidate_dataset_id {
        return Err("Experiments must use the same Dataset");
    }
    Ok(())
}

fn score_summary_bodies(
    summaries: Vec<results::ExperimentScoreSummary>,
    scorer_definitions: &[infra::table::scorers::Scorer],
    score_configs: &[infra::table::score_configs::ScoreConfig],
) -> Vec<ExperimentScoreSummaryBody> {
    summaries
        .into_iter()
        .map(|summary| {
            let scorer = scorer_definitions.iter().find(|scorer| {
                scorer.entity_id == summary.scorer_id && scorer.version == summary.scorer_version
            });
            let score_config_id = scorer.and_then(|scorer| scorer.produces_score_config_id.clone());
            let score_config_version =
                scorer.and_then(|scorer| scorer.produces_score_config_version);
            let score_config_name = score_config_id.as_deref().and_then(|entity_id| {
                score_configs
                    .iter()
                    .find(|config| config.entity_id == entity_id)
                    .map(|config| config.name.clone())
            });
            let name = score_config_name
                .clone()
                .or_else(|| scorer.map(|scorer| scorer.name.clone()))
                .unwrap_or_else(|| "Unknown dimension".to_string());
            let mut body = ExperimentScoreSummaryBody::from(summary);
            body.name = name;
            body.score_config_id = score_config_id;
            body.score_config_name = score_config_name;
            body.score_config_version = score_config_version;
            body
        })
        .collect()
}

fn experiment_summary_body(
    summary: summary::ExperimentSummary,
    score_configs: &[infra::table::score_configs::ScoreConfig],
) -> ExperimentSummaryResponseBody {
    let summary::ExperimentSummary {
        status,
        execution_progress,
        scoring_status,
        scoring_progress,
        task_outcomes,
        score_outcomes,
        score_summaries,
        client_score_summaries,
        aggregate_summary,
        scorer_definitions,
    } = summary;
    let score_summaries = match (score_summaries, scorer_definitions) {
        (Some(summaries), Some(definitions)) => {
            Some(score_summary_bodies(summaries, &definitions, score_configs))
        }
        _ => None,
    };
    ExperimentSummaryResponseBody {
        status: status.map(Into::into),
        scoring_status,
        execution_progress: execution_progress.map(Into::into),
        scoring_progress: scoring_progress.map(Into::into),
        task_outcomes: task_outcomes.map(Into::into),
        score_outcomes: score_outcomes.map(Into::into),
        score_summaries,
        client_score_summaries: client_score_summaries
            .map(|summaries| summaries.into_iter().map(Into::into).collect()),
        aggregate_summary: aggregate_summary.map(Into::into),
    }
}

fn experiment_result_row_status(slots: &[ExperimentResultSlot]) -> ExperimentSlotStatus {
    for status in [
        ExperimentSlotStatus::TaskFailed,
        ExperimentSlotStatus::ScoreFailed,
        ExperimentSlotStatus::Running,
        ExperimentSlotStatus::Scoring,
        ExperimentSlotStatus::Pending,
        ExperimentSlotStatus::Completed,
        ExperimentSlotStatus::Skipped,
    ] {
        if slots.iter().any(|slot| slot.status == status) {
            return status;
        }
    }
    ExperimentSlotStatus::Pending
}

fn group_result_slots(slots: Vec<ExperimentResultSlot>) -> Vec<Vec<ExperimentResultSlot>> {
    let mut rows = Vec::<Vec<ExperimentResultSlot>>::new();
    for slot in slots {
        if rows
            .last()
            .and_then(|row| row.first())
            .is_none_or(|first| first.row_id != slot.row_id)
        {
            rows.push(Vec::new());
        }
        rows.last_mut()
            .expect("the current result row was initialized")
            .push(slot);
    }
    rows
}

fn experiment_result_rows(
    slots: Vec<ExperimentResultSlot>,
    scorers: &[PinnedExperimentScorer],
    dispersions: Vec<RowDispersion>,
    scorer_definitions: &[infra::table::scorers::Scorer],
    score_configs: &[infra::table::score_configs::ScoreConfig],
) -> Vec<ExperimentResultRowBody> {
    let mut dispersions = dispersions
        .into_iter()
        .map(|dispersion| (dispersion.row_id.clone(), dispersion))
        .collect::<HashMap<_, _>>();
    group_result_slots(slots)
        .into_iter()
        .enumerate()
        .filter_map(|(row_index, trials)| {
            let first = trials.first()?;
            let executions = trials
                .iter()
                .filter_map(|trial| trial.execution.clone())
                .collect::<Vec<_>>();
            let scores = trials
                .iter()
                .flat_map(|trial| {
                    trial
                        .scores
                        .iter()
                        .filter_map(|score| score.score.clone())
                        .chain(trial.client_scores.iter().cloned())
                })
                .collect::<Vec<_>>();
            let summary = results::row_result_summary(trials.len(), scorers, &executions, &scores);
            let aggregate = results::aggregate_summary(
                &executions,
                &summary.task_progress,
                &summary.scoring_progress,
            );
            let output = (trials.len() == 1)
                .then(|| {
                    first
                        .execution
                        .as_ref()
                        .and_then(|record| record.output.clone())
                })
                .flatten();
            Some(ExperimentResultRowBody {
                row_index,
                row_id: first.row_id.clone(),
                logical_id: first.logical_id.clone(),
                input: first.input.clone(),
                expected_output: first.expected_output.clone(),
                trial_count: trials.len(),
                status: experiment_result_row_status(&trials).into(),
                task_outcomes: summary.task_outcomes.into(),
                score_outcomes: summary.score_outcomes.into(),
                output,
                score_summaries: score_summary_bodies(
                    summary.score_summaries,
                    scorer_definitions,
                    score_configs,
                ),
                p50_latency_ms: aggregate.p50_latency_ms,
                error_message: aggregate
                    .failure_causes
                    .into_iter()
                    .next()
                    .map(|cause| cause.message),
                dispersion: dispersions.remove(&first.row_id).map(Into::into),
            })
        })
        .collect()
}

fn paginate_experiment_result_rows(
    mut rows: Vec<ExperimentResultRowBody>,
    page: usize,
    page_size: usize,
    sort: ExperimentResultRowSortBody,
    high_dispersion_only: bool,
) -> ExperimentResultRowPageResponseBody {
    if high_dispersion_only {
        rows.retain(|row| {
            row.dispersion
                .as_ref()
                .is_some_and(|dispersion| dispersion.high)
        });
    }
    if matches!(sort, ExperimentResultRowSortBody::DispersionDesc) {
        rows.sort_by(|left, right| {
            let left_value = left
                .dispersion
                .as_ref()
                .and_then(|dispersion| dispersion.max_normalized)
                .unwrap_or(-1.0);
            let right_value = right
                .dispersion
                .as_ref()
                .and_then(|dispersion| dispersion.max_normalized)
                .unwrap_or(-1.0);
            right_value
                .total_cmp(&left_value)
                .then_with(|| left.row_index.cmp(&right.row_index))
        });
    }
    let total_rows = rows.len();
    let start = page.saturating_sub(1).saturating_mul(page_size);
    let rows = rows.into_iter().skip(start).take(page_size).collect();
    ExperimentResultRowPageResponseBody {
        rows,
        pagination: ExperimentResultRowPaginationBody {
            page,
            page_size,
            total_rows,
            has_more: start.saturating_add(page_size) < total_rows,
        },
    }
}

/// Scoring Status of one Experiment, derived from the same evidence and the
/// same rules the results page uses.
async fn derive_scoring_status(
    org_id: &str,
    experiment: &openobserve_core::llm_evaluations::experiments::Experiment,
    results: &openobserve_core::llm_evaluations::experiments::runner::ExperimentResults,
) -> Result<openobserve_core::llm_evaluations::experiments::results::ScoringStatus, Response> {
    let applicability = experiments::scoring_applicability(org_id, experiment)
        .await
        .map_err(|error| {
            log::error!(
                "[Experiment] failed to resolve scoring applicability for {}: {error}",
                experiment.id
            );
            experiment_error_response(error)
        })?;
    let summary = results::result_summary(
        &applicability,
        &experiment.scorers,
        &results.executions,
        &results.scores,
    );
    Ok(results::scoring_status(
        &summary.scoring_progress,
        &summary.score_summaries,
    ))
}

/// `method` must be the OpenFGA permission the route already resolved to, not
/// the HTTP method. Lifecycle routes are POST but map to `PUT`, so passing the
/// HTTP verb here denies a caller the route middleware already let through.
async fn require_experiment_visibility(
    org_id: &str,
    experiment_id: &str,
    user_id: &str,
    method: &str,
) -> Result<(), Response> {
    let permitted_objects = openobserve_api_common::auth::validator::list_objects_for_user(
        org_id,
        user_id,
        method,
        "experiment",
    )
    .await
    .map_err(|error| openobserve_core::authz::unavailable::list_error_response(&error))?;
    if !experiment_is_visible(org_id, experiment_id, permitted_objects.as_deref()) {
        return Err(MetaHttpResponse::forbidden("Unauthorized Access"));
    }
    Ok(())
}

/// The objects an Experiment reads besides itself and its Remote Task, as `(resource, id)`.
fn referenced_objects<'a>(
    dataset_id: &'a str,
    scorer_ids: &[&'a str],
    task: &'a ExperimentTaskConfig,
) -> Vec<(&'static str, &'a str)> {
    let mut objects = vec![("datasets", dataset_id)];
    objects.extend(scorer_ids.iter().map(|id| ("scorers", *id)));
    if let Some((prompt_id, ..)) = task.prompt_ref() {
        objects.push(("prompts", prompt_id));
    }
    if let Some(provider_id) = task.provider_id() {
        objects.push(("providers", provider_id));
    }
    objects
}

async fn require_reference_access(
    org_id: &str,
    user_id: &str,
    dataset_id: &str,
    scorers: ScorerSelection<'_>,
    task: &ExperimentTaskConfig,
) -> Result<(), Response> {
    let scorer_ids = scorers.ids();
    if matches!(scorers, ScorerSelection::Requested(_))
        && scorer_ids.len() > MAX_SCORERS_PER_REQUEST
    {
        return Err(MetaHttpResponse::bad_request(format!(
            "At most {MAX_SCORERS_PER_REQUEST} scorers can be named in one request"
        )));
    }
    // Unresolvable is a denial, not a 404, so hidden Tasks cannot be probed.
    let remote_task = match task.remote_task() {
        Some((task_ref, _)) => Some(
            remote_tasks::resolve_task_ref(org_id, task_ref)
                .await
                .map_err(|_| MetaHttpResponse::forbidden("Unauthorized Access"))?,
        ),
        None => None,
    };
    let mut objects = referenced_objects(dataset_id, &scorer_ids, task);
    if let Some(remote_task) = &remote_task {
        objects.push(("remote_tasks", remote_task.entity_id.as_str()));
    }
    let definitions = async {
        scorers
            .definitions(org_id)
            .await
            .map_err(experiment_error_response)
    };
    authorize_references(&objects, &UserReads { org_id, user_id }, definitions).await
}

async fn require_pinned_reference_access(
    org_id: &str,
    user_id: &str,
    experiment: &Experiment,
) -> Result<(), Response> {
    require_reference_access(
        org_id,
        user_id,
        &experiment.dataset_id,
        ScorerSelection::Pinned(experiment),
        &experiment.task,
    )
    .await
}

async fn require_stored_reference_access(
    org_id: &str,
    experiment_id: &str,
    user_id: &str,
) -> Result<(), Response> {
    let experiment = experiments::get(org_id, experiment_id)
        .await
        .map_err(experiment_error_response)?;
    require_pinned_reference_access(org_id, user_id, &experiment).await
}

#[utoipa::path(
    post,
    path = "/{org_id}/experiments/preview",
    context_path = "/api",
    tag = "Experiments",
    operation_id = "PreviewExperiment",
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ExperimentPreviewQuery,
    ),
    request_body(content = inline(CreateExperimentRequestBody)),
    responses(
        (status = 200, body = inline(ExperimentPreviewResponseBody)),
        (status = 400, description = "Invalid Experiment definition", body = ()),
        (status = 403, description = "A referenced Dataset, Scorer, Prompt, Provider or Remote Task is not accessible", body = ()),
        (status = 404, description = "Dataset or scorer not found", body = ()),
    ),
    security(("Authorization" = [])),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})),
        ("x-o2-ratelimit" = json!({"module": "Experiments", "operation": "create"}))
    )
)]
pub async fn preview_experiment(
    Path(org_id): Path<String>,
    Query(query): Query<ExperimentPreviewQuery>,
    Headers(user): Headers<UserEmail>,
    axum::Json(body): axum::Json<CreateExperimentRequestBody>,
) -> Response {
    let input: experiments::CreateExperiment = body.into();
    if let Err(response) = require_reference_access(
        &org_id,
        &user.user_id,
        &input.dataset_id,
        ScorerSelection::Requested(&input.scorers),
        &input.task,
    )
    .await
    {
        return response;
    }
    match experiments::preview(&org_id, input, query.sample_size).await {
        Ok(preview) => MetaHttpResponse::json(ExperimentPreviewResponseBody::from(preview)),
        Err(error) => experiment_error_response(error),
    }
}

#[utoipa::path(
    post,
    path = "/{org_id}/experiments",
    context_path = "/api",
    tag = "Experiments",
    operation_id = "CreateExperiment",
    params(("org_id" = String, Path, description = "Organization name")),
    request_body(content = inline(CreateExperimentRequestBody)),
    responses(
        (status = 200, body = inline(CreateExperimentResponseBody)),
        (status = 400, description = "Invalid Experiment definition", body = ()),
        (status = 403, description = "A referenced Dataset, Scorer, Prompt, Provider or Remote Task is not accessible", body = ()),
        (status = 409, description = "Idempotency conflict", body = ()),
        (status = 412, description = "Cost estimate is above the warning threshold and was not confirmed", body = ()),
    ),
    security(("Authorization" = [])),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false})),
        ("x-o2-ratelimit" = json!({"module": "Experiments", "operation": "create"}))
    )
)]
pub async fn create_experiment(
    Path(org_id): Path<String>,
    Headers(user): Headers<UserEmail>,
    axum::Json(body): axum::Json<CreateExperimentRequestBody>,
) -> Response {
    // Re-serialized rather than hashed from the raw bytes so two encodings of
    // the same request agree on their canonical hash.
    let canonical_request = match serde_json::to_value(&body) {
        Ok(value) => value,
        Err(error) => {
            log::error!("[Experiment] failed to canonicalize create request: {error}");
            return MetaHttpResponse::internal_error("Internal server error");
        }
    };
    let input: experiments::CreateExperiment = body.into();
    if let Err(response) = require_reference_access(
        &org_id,
        &user.user_id,
        &input.dataset_id,
        ScorerSelection::Requested(&input.scorers),
        &input.task,
    )
    .await
    {
        return response;
    }
    match experiments::create(&org_id, &user.user_id, input, &canonical_request).await {
        Ok(result) => {
            set_ownership(&org_id, "experiments", Authz::new(&result.experiment.id)).await;
            let shown = pinned_write_version(
                &org_id,
                &result.experiment.dataset_id,
                result.experiment.dataset_version,
            )
            .await;
            MetaHttpResponse::json(CreateExperimentResponseBody::new(result, shown))
        }
        Err(error) => experiment_error_response(error),
    }
}

#[utoipa::path(
    get,
    path = "/{org_id}/experiments",
    context_path = "/api",
    tag = "Experiments",
    operation_id = "ListExperiments",
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ExperimentListQuery,
    ),
    responses((status = 200, body = inline(ListExperimentsResponseBody))),
    security(("Authorization" = [])),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})),
        ("x-o2-ratelimit" = json!({"module": "Experiments", "operation": "list"}))
    )
)]
pub async fn list_experiments(
    Path(org_id): Path<String>,
    Query(query): Query<ExperimentListQuery>,
    Headers(user): Headers<UserEmail>,
) -> Response {
    let permitted_objects = match openobserve_api_common::auth::validator::list_objects_for_user(
        &org_id,
        &user.user_id,
        "GET",
        "experiment",
    )
    .await
    {
        Ok(list) => list,
        Err(error) => return openobserve_core::authz::unavailable::list_error_response(&error),
    };
    // One names-only Dataset query for the whole list — no per-experiment lookups or aggregates.
    let dataset_names = datasets::list_names(&org_id).await.unwrap_or_default();
    let dataset_id = query
        .dataset_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty());
    let prompt_id = query
        .prompt_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty());
    let content_hash = query
        .content_hash
        .as_deref()
        .map(str::trim)
        .filter(|hash| !hash.is_empty());
    let experiments = match experiments::list_filtered(
        &org_id,
        experiments::ExperimentListFilter {
            dataset_id,
            prompt_id,
            prompt_version: query.prompt_version,
            content_hash,
        },
    )
    .await
    {
        Ok(experiments) => experiments
            .into_iter()
            .filter(|experiment| {
                is_ofga_object_visible(
                    &org_id,
                    "experiment",
                    &experiment.id,
                    permitted_objects.as_deref(),
                )
            })
            .collect::<Vec<_>>(),
        Err(error) => return experiment_error_response(error),
    };
    let include_summary = summary_wanted(query.include_summary, &org_id);
    let mut summaries = if include_summary {
        summary::load(&experiments).await
    } else {
        HashMap::new()
    };
    let score_configs = if include_summary {
        infra::table::score_configs::get_all_by_org(&org_id)
            .await
            .unwrap_or_else(|error| {
                log::warn!("[ExperimentSummary] component=score_configs error={error}");
                Vec::new()
            })
    } else {
        Vec::new()
    };
    // One query for every pin in the list, not one per experiment.
    let pins: Vec<(String, i64)> = experiments
        .iter()
        .map(|experiment| (experiment.dataset_id.clone(), experiment.dataset_version))
        .collect();
    let shown_versions = datasets::pinned_write_versions(&org_id, &pins)
        .await
        .unwrap_or_else(|error| {
            log::error!("[Experiment] failed to resolve pinned Dataset write versions: {error}");
            HashMap::new()
        });
    MetaHttpResponse::json(ListExperimentsResponseBody {
        list: experiments
            .into_iter()
            .map(|experiment| {
                let id = experiment.id.clone();
                let dataset_name = dataset_names.get(&experiment.dataset_id).cloned();
                let pin = (experiment.dataset_id.clone(), experiment.dataset_version);
                let shown = shown_versions.get(&pin).copied().unwrap_or(pin.1);
                ExperimentViewResponseBody {
                    experiment: ExperimentResponseBody::new(experiment, shown)
                        .with_dataset_name(dataset_name),
                    summary: include_summary.then(|| {
                        experiment_summary_body(
                            summaries.remove(&id).unwrap_or_default(),
                            &score_configs,
                        )
                    }),
                }
            })
            .collect(),
    })
}

#[utoipa::path(
    get,
    path = "/{org_id}/experiments/{experiment_id}",
    context_path = "/api",
    tag = "Experiments",
    operation_id = "GetExperiment",
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("experiment_id" = String, Path, description = "Experiment ID"),
        ExperimentDetailQuery,
    ),
    responses(
        (status = 200, body = inline(ExperimentDetailResponseBody)),
        (status = 404, description = "Experiment not found", body = ()),
    ),
    security(("Authorization" = [])),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})),
        ("x-o2-ratelimit" = json!({"module": "Experiments", "operation": "get"}))
    )
)]
pub async fn get_experiment(
    Path((org_id, experiment_id)): Path<(String, String)>,
    Query(query): Query<ExperimentDetailQuery>,
) -> Response {
    let experiment = match experiments::get(&org_id, &experiment_id).await {
        Ok(experiment) => experiment,
        Err(error) => return experiment_error_response(error),
    };
    let preview = match experiments::preview_existing(&org_id, &experiment, query.sample_size).await
    {
        Ok(preview) => preview,
        Err(error) => return experiment_error_response(error),
    };
    if let Err(error) =
        openobserve_core::self_reporting::llm_scores_schema::ensure_llm_scores_stream_initialized(
            &org_id,
        )
        .await
    {
        log::error!("[Experiment] failed to initialize score stream for {experiment_id}: {error}");
        return MetaHttpResponse::internal_error("Failed to load Experiment results");
    }
    let result_page = query.result_page.unwrap_or(1);
    let result_page_size = query.result_page_size.unwrap_or(
        openobserve_core::llm_evaluations::experiments::runner::DEFAULT_RESULT_PAGE_SIZE,
    );
    if result_page == 0
        || result_page_size
            > openobserve_core::llm_evaluations::experiments::runner::MAX_RESULT_PAGE_SIZE
    {
        return MetaHttpResponse::bad_request("Invalid Experiment result pagination");
    }
    // Dispersion normalizes against each dimension's declared range, so the
    // pinned Score Configs are part of reading a result page honestly.
    let score_configs = match infra::table::score_configs::get_all_by_org(&org_id).await {
        Ok(configs) => configs,
        Err(error) => {
            log::error!("[Experiment] failed to load Score Configs for {experiment_id}: {error}");
            return MetaHttpResponse::internal_error("Failed to load Experiment results");
        }
    };
    let spans = NormalizationSpans::from_configs(&score_configs);
    let (results, summary_evidence) =
        match openobserve_core::llm_evaluations::experiments::runner::results_page(
            &experiment,
            result_page,
            result_page_size,
        )
        .await
        {
            Ok(results) => {
                let executions = results.executions;
                let scores = results.scores;
                let summary_executions = results
                    .summary_evidence
                    .executions
                    .as_deref()
                    .unwrap_or_default();
                let summary_scores = results
                    .summary_evidence
                    .scores
                    .as_deref()
                    .unwrap_or_default();
                let scorers = experiment.scorers.clone();
                let summary = results::result_summary(
                    &preview.applicability,
                    &scorers,
                    summary_executions,
                    summary_scores,
                );
                // Measured over the whole Experiment, then narrowed to this page:
                // a case's trials can straddle a page boundary, and half a case's
                // trials would understate how much it disagreed with itself.
                let dispersions = dispersion::row_dispersions(
                    &results.summary_rows,
                    summary_scores,
                    &scorers,
                    &spans,
                );
                let dispersion_summary = ExperimentDispersionSummaryBody {
                    high_dispersion_row_count: dispersion::high_dispersion_row_count(&dispersions),
                    threshold: dispersion::HIGH_DISPERSION_THRESHOLD,
                };
                let page_rows = results
                    .slots
                    .iter()
                    .map(|slot| slot.row_id.clone())
                    .collect::<HashSet<_>>();
                let row_dispersions = dispersions
                    .into_iter()
                    .filter(|row| page_rows.contains(&row.row_id))
                    .map(Into::into)
                    .collect();
                let slots = results::result_slots(results.slots, &executions, &scores, &scorers);
                let body = ExperimentResultsResponseBody {
                    executions: executions
                        .into_iter()
                        .filter_map(|record| serde_json::to_value(record).ok())
                        .collect(),
                    scores: scores
                        .into_iter()
                        .filter_map(|record| serde_json::to_value(record).ok())
                        .collect(),
                    slots: slots.into_iter().map(Into::into).collect(),
                    pagination: ExperimentResultPaginationBody {
                        page: results.page,
                        page_size: results.page_size,
                        total_slots: results.total_slots,
                        has_more: results.has_more,
                    },
                    skip_summary: summary.skip_summary.into(),
                    client_score_summaries: summary
                        .client_score_summaries
                        .into_iter()
                        .map(Into::into)
                        .collect(),
                    row_dispersions,
                    dispersion_summary,
                };
                (body, results.summary_evidence)
            }
            Err(error) => {
                log::error!("[Experiment] failed to load results for {experiment_id}: {error}");
                return MetaHttpResponse::internal_error("Failed to load Experiment results");
            }
        };
    let dataset_name = datasets::get(&org_id, &experiment.dataset_id)
        .await
        .ok()
        .map(|dataset| dataset.name);
    let mut summaries = summary::load_with_evidence(
        std::slice::from_ref(&experiment),
        HashMap::from([(experiment.id.clone(), summary_evidence)]),
    )
    .await;
    let summary = experiment_summary_body(
        summaries.remove(&experiment.id).unwrap_or_default(),
        &score_configs,
    );
    let shown =
        pinned_write_version(&org_id, &experiment.dataset_id, experiment.dataset_version).await;
    MetaHttpResponse::json(ExperimentDetailResponseBody {
        experiment: ExperimentViewResponseBody {
            experiment: ExperimentResponseBody::new(experiment, shown)
                .with_dataset_name(dataset_name),
            summary: Some(summary),
        },
        preview: preview.into(),
        results,
    })
}

/// Compare two Experiments over the honest intersection of their pinned rows.
#[utoipa::path(
    get,
    path = "/{org_id}/experiments/compare",
    context_path = "/api",
    tag = "Experiments",
    operation_id = "CompareExperiments",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ExperimentComparisonQuery,
    ),
    responses(
        (status = 200, description = "Baseline/candidate comparison", body = ExperimentComparisonResponseBody),
        (status = 400, description = "Invalid threshold, outcome dimensions, or cross-dataset comparison"),
        (status = 403, description = "One or both Experiments are not accessible"),
        (status = 404, description = "One or both Experiments were not found"),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})),
        ("x-o2-ratelimit" = json!({"module": "Experiments", "operation": "list"}))
    )
)]
pub async fn compare_experiments(
    Path(org_id): Path<String>,
    Query(query): Query<ExperimentComparisonQuery>,
    Headers(user): Headers<UserEmail>,
) -> Response {
    let threshold = query.threshold.unwrap_or(DEFAULT_COMPARISON_THRESHOLD);
    if let Err(message) =
        validate_comparison_selection(&query.baseline_id, &query.candidate_id, threshold)
    {
        return MetaHttpResponse::bad_request(message);
    }
    for experiment_id in [&query.baseline_id, &query.candidate_id] {
        if let Err(response) =
            require_experiment_visibility(&org_id, experiment_id, &user.user_id, "GET").await
        {
            return response;
        }
    }
    let baseline = match experiments::get(&org_id, &query.baseline_id).await {
        Ok(experiment) => experiment,
        Err(error) => return experiment_error_response(error),
    };
    let candidate = match experiments::get(&org_id, &query.candidate_id).await {
        Ok(experiment) => experiment,
        Err(error) => return experiment_error_response(error),
    };
    if let Err(message) = validate_comparison_dataset(&baseline.dataset_id, &candidate.dataset_id) {
        return MetaHttpResponse::bad_request(message);
    }
    if let Err(error) =
        openobserve_core::self_reporting::llm_scores_schema::ensure_llm_scores_stream_initialized(
            &org_id,
        )
        .await
    {
        log::error!("[Experiment] failed to initialize score stream for comparison: {error}");
        return MetaHttpResponse::internal_error("Failed to compare Experiments");
    }
    let baseline_slots = match experiments::slot_set_existing(&org_id, &baseline).await {
        Ok(slots) => slots,
        Err(error) => return experiment_error_response(error),
    };
    let candidate_slots = match experiments::slot_set_existing(&org_id, &candidate).await {
        Ok(slots) => slots,
        Err(error) => return experiment_error_response(error),
    };
    let baseline_results =
        match openobserve_core::llm_evaluations::experiments::runner::results(&baseline).await {
            Ok(results) => results,
            Err(error) => {
                log::error!("[Experiment] failed to load baseline comparison evidence: {error}");
                return MetaHttpResponse::internal_error("Failed to compare Experiments");
            }
        };
    let candidate_results =
        match openobserve_core::llm_evaluations::experiments::runner::results(&candidate).await {
            Ok(results) => results,
            Err(error) => {
                log::error!("[Experiment] failed to load candidate comparison evidence: {error}");
                return MetaHttpResponse::internal_error("Failed to compare Experiments");
            }
        };
    use openobserve_core::llm_evaluations::experiments::comparison::{
        CompareExperimentsInput, ComparisonEvidence, ComparisonPolicy, ComparisonScoringState,
        compare_experiments,
    };

    // A comparison read before scoring settles is legitimate, but it has to say
    // so: both sides' Scoring Status decide whether this answer is final (A3.6).
    let baseline_scoring = match derive_scoring_status(&org_id, &baseline, &baseline_results).await
    {
        Ok(status) => status,
        Err(response) => return response,
    };
    let candidate_scoring =
        match derive_scoring_status(&org_id, &candidate, &candidate_results).await {
            Ok(status) => status,
            Err(response) => return response,
        };
    // Comparison Policies orient every Score dimension. Without one a dimension
    // is descriptive and cannot mark a row improved or regressed.
    let score_configs = match infra::table::score_configs::get_all_by_org(&org_id).await {
        Ok(configs) => configs,
        Err(error) => {
            log::error!("[Experiment] failed to load Score Configs for comparison: {error}");
            return MetaHttpResponse::internal_error("Failed to compare Experiments");
        }
    };
    let policy = ComparisonPolicy::from_configs(&score_configs);
    let outcome_dimensions = query.selected_dimensions();
    let comparison = match compare_experiments(CompareExperimentsInput {
        baseline_id: baseline.id,
        candidate_id: candidate.id,
        dataset_id: baseline.dataset_id,
        threshold,
        outcome_dimensions: outcome_dimensions.as_ref(),
        policy: &policy,
        scoring: ComparisonScoringState {
            baseline: baseline_scoring,
            candidate: candidate_scoring,
        },
        baseline: ComparisonEvidence {
            slots: &baseline_slots,
            executions: &baseline_results.executions,
            scores: &baseline_results.scores,
        },
        candidate: ComparisonEvidence {
            slots: &candidate_slots,
            executions: &candidate_results.executions,
            scores: &candidate_results.scores,
        },
    }) {
        Ok(comparison) => comparison,
        Err(_) => {
            return MetaHttpResponse::bad_request(
                "Selected outcome dimensions are unavailable or have no comparison policy",
            );
        }
    };
    let response = ExperimentComparisonResponseBody::from(comparison)
        .with_trial_outputs(&baseline_results.executions, &candidate_results.executions);
    MetaHttpResponse::json(response)
}

/// Fills in the outputs of the rows on one page, after sorting and filtering chose them.
async fn load_row_outputs(
    experiment: &Experiment,
    evidence: &ExperimentRowEvidence,
    page: &mut ExperimentResultRowPageResponseBody,
) -> Result<(), RowOutputsError> {
    let row_ids = page
        .rows
        .iter()
        .map(|row| row.row_id.as_str())
        .collect::<Vec<_>>();
    // Older clients ask for up to 100 rows and must always get them.
    let max_bytes = (page.pagination.page_size > runner::MAX_RESULT_PAGE_SIZE)
        .then_some(runner::MAX_ROW_PAGE_OUTPUT_BYTES);
    let mut outputs = evidence.outputs(experiment, &row_ids, max_bytes).await?;
    for row in &mut page.rows {
        if let Some(output) = outputs.remove(&row.row_id) {
            row.output = Some(output);
        }
    }
    Ok(())
}

/// The page reads "Invalid Experiment row pagination" as a request for smaller pages.
fn row_outputs_error_response(experiment_id: &str, error: &RowOutputsError) -> Response {
    if matches!(error, RowOutputsError::TooLarge) {
        return MetaHttpResponse::bad_request(format!(
            "Invalid Experiment row pagination: {error}; request at most {} rows",
            runner::MAX_RESULT_PAGE_SIZE
        ));
    }
    log::error!("[Experiment] failed to load row outputs for {experiment_id}: {error}");
    MetaHttpResponse::internal_error("Failed to load Experiment rows")
}

/// List pinned Dataset cases with trial-level evidence reduced to row aggregates.
#[utoipa::path(
    get,
    path = "/{org_id}/experiments/{experiment_id}/rows",
    context_path = "/api",
    tag = "Experiments",
    operation_id = "ListExperimentResultRows",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("experiment_id" = String, Path, description = "Experiment ID"),
        ExperimentResultRowPageQuery,
    ),
    responses(
        (status = 200, description = "Pinned result rows", body = ExperimentResultRowPageResponseBody),
        (status = 400, description = "Invalid pagination"),
        (status = 403, description = "Experiment is not accessible"),
        (status = 404, description = "Experiment not found"),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})),
        ("x-o2-ratelimit" = json!({"module": "Experiments", "operation": "list"}))
    )
)]
pub async fn list_experiment_result_rows(
    Path((org_id, experiment_id)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
    Query(query): Query<ExperimentResultRowPageQuery>,
) -> Response {
    if let Err(response) =
        require_experiment_visibility(&org_id, &experiment_id, &user.user_id, "GET").await
    {
        return response;
    }
    let page = query.page.unwrap_or(1);
    let page_size = query.page_size.unwrap_or(
        openobserve_core::llm_evaluations::experiments::runner::DEFAULT_RESULT_PAGE_SIZE,
    );
    if page == 0
        || page_size == 0
        || page_size
            > openobserve_core::llm_evaluations::experiments::runner::MAX_RESULT_ROW_PAGE_SIZE
    {
        return MetaHttpResponse::bad_request("Invalid Experiment row pagination");
    }
    let experiment = match experiments::get(&org_id, &experiment_id).await {
        Ok(experiment) => experiment,
        Err(error) => return experiment_error_response(error),
    };
    if let Err(error) =
        openobserve_core::self_reporting::llm_scores_schema::ensure_llm_scores_stream_initialized(
            &org_id,
        )
        .await
    {
        log::error!("[Experiment] failed to initialize score stream for {experiment_id}: {error}");
        return MetaHttpResponse::internal_error("Failed to load Experiment rows");
    }
    let (slots, evidence, score_configs, scorer_definitions) = tokio::join!(
        experiments::slot_set_existing(&org_id, &experiment),
        openobserve_core::llm_evaluations::experiments::runner::row_evidence(&experiment),
        infra::table::score_configs::get_all_by_org(&org_id),
        experiments::scorer_definitions(&org_id, &experiment),
    );
    let slots = match slots {
        Ok(slots) => slots,
        Err(error) => return experiment_error_response(error),
    };
    let evidence = match evidence {
        Ok(evidence) => evidence,
        Err(error) => {
            log::error!("[Experiment] failed to load row evidence for {experiment_id}: {error}");
            return MetaHttpResponse::internal_error("Failed to load Experiment rows");
        }
    };
    let score_configs = match score_configs {
        Ok(configs) => configs,
        Err(error) => {
            log::error!("[Experiment] failed to load Score Configs for {experiment_id}: {error}");
            return MetaHttpResponse::internal_error("Failed to load Experiment rows");
        }
    };
    let scorer_definitions = match scorer_definitions {
        Ok(definitions) => definitions,
        Err(error) => {
            log::error!(
                "[Experiment] failed to load Scorer definitions for {experiment_id}: {error}"
            );
            return MetaHttpResponse::internal_error("Failed to load Experiment rows");
        }
    };
    let scorers = experiment.scorers.clone();
    let dispersions = dispersion::row_dispersions(
        &experiments::row_keys(&slots),
        &evidence.results.scores,
        &scorers,
        &NormalizationSpans::from_configs(&score_configs),
    );
    let result_slots = results::result_slots(
        slots,
        &evidence.results.executions,
        &evidence.results.scores,
        &scorers,
    );
    let rows = experiment_result_rows(
        result_slots,
        &scorers,
        dispersions,
        &scorer_definitions,
        &score_configs,
    );
    let mut response = paginate_experiment_result_rows(
        rows,
        page,
        page_size,
        query.sort.unwrap_or_default(),
        query.high_dispersion_only.unwrap_or(false),
    );
    if let Err(error) = load_row_outputs(&experiment, &evidence, &mut response).await {
        return row_outputs_error_response(&experiment_id, &error);
    }
    MetaHttpResponse::json(response)
}

/// Load one pinned dataset row and every trial's current execution and score evidence.
#[utoipa::path(
    get,
    path = "/{org_id}/experiments/{experiment_id}/rows/{row_id}",
    context_path = "/api",
    tag = "Experiments",
    operation_id = "GetExperimentRowDetail",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("experiment_id" = String, Path, description = "Experiment ID"),
        ("row_id" = String, Path, description = "Pinned dataset row ID"),
    ),
    responses(
        (status = 200, description = "Pinned row detail", body = ExperimentRowDetailResponseBody),
        (status = 403, description = "Experiment is not accessible"),
        (status = 404, description = "Experiment or pinned row not found"),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})),
        ("x-o2-ratelimit" = json!({"module": "Experiments", "operation": "get"}))
    )
)]
pub async fn get_experiment_row(
    Path((org_id, experiment_id, row_id)): Path<(String, String, String)>,
    Headers(user): Headers<UserEmail>,
) -> Response {
    if let Err(response) =
        require_experiment_visibility(&org_id, &experiment_id, &user.user_id, "GET").await
    {
        return response;
    }
    let experiment = match experiments::get(&org_id, &experiment_id).await {
        Ok(experiment) => experiment,
        Err(error) => return experiment_error_response(error),
    };
    if let Err(error) =
        openobserve_core::self_reporting::llm_scores_schema::ensure_llm_scores_stream_initialized(
            &org_id,
        )
        .await
    {
        log::error!(
            "[Experiment] failed to initialize score stream for row {row_id} in {experiment_id}: {error}"
        );
        return MetaHttpResponse::internal_error("Failed to load Experiment row");
    }
    let row = match openobserve_core::llm_evaluations::experiments::runner::row_result(
        &experiment,
        &row_id,
    )
    .await
    {
        Ok(Some(row)) => row,
        Ok(None) => return MetaHttpResponse::not_found("Experiment row not found"),
        Err(error) => {
            log::error!("[Experiment] failed to load row {row_id} for {experiment_id}: {error}");
            return MetaHttpResponse::internal_error("Failed to load Experiment row");
        }
    };
    let executions = row.executions;
    let scorers = experiment.scorers.clone();
    let row_summary =
        results::row_result_summary(row.slots.len(), &scorers, &executions, &row.scores);
    let score_summaries = row_summary.score_summaries;
    let client_score_summaries = row_summary.client_score_summaries;
    let score_configs = match infra::table::score_configs::get_all_by_org(&org_id).await {
        Ok(configs) => configs,
        Err(error) => {
            log::error!("[Experiment] failed to load Score Configs for row {row_id}: {error}");
            return MetaHttpResponse::internal_error("Failed to load Experiment row");
        }
    };
    let scorer_definitions = match experiments::scorer_definitions(&org_id, &experiment).await {
        Ok(definitions) => definitions,
        Err(error) => {
            log::error!("[Experiment] failed to load Scorer definitions for row {row_id}: {error}");
            return MetaHttpResponse::internal_error("Failed to load Experiment row");
        }
    };
    let dispersion = dispersion::row_dispersions(
        &experiments::row_keys(&row.slots),
        &row.scores,
        &scorers,
        &NormalizationSpans::from_configs(&score_configs),
    )
    .into_iter()
    .next();
    let outlier_trial_index = dispersion.as_ref().and_then(|row| row.outlier_trial_index);
    let dispersion = dispersion
        .map(|row| row.dimensions.into_iter().map(Into::into).collect())
        .unwrap_or_default();
    let first_slot = row
        .slots
        .first()
        .expect("a resolved Experiment row always contains at least one trial");
    let dataset_write_version =
        pinned_write_version(&org_id, &experiment.dataset_id, experiment.dataset_version).await;
    let response = ExperimentRowDetailResponseBody {
        experiment_id: experiment.id,
        snapshot: ExperimentRowSnapshotBody {
            dataset_id: experiment.dataset_id,
            dataset_version: experiment.dataset_version,
            dataset_write_version,
        },
        navigation: ExperimentRowNavigationBody {
            row_index: row.row_index,
            total_rows: row.total_rows,
            previous_row_id: row.previous_row_id,
            next_row_id: row.next_row_id,
        },
        row_id: first_slot.row_id.clone(),
        logical_id: first_slot.logical_id.clone(),
        input: first_slot.input.clone(),
        expected_output: first_slot.expected_output.clone(),
        trials: results::result_slots(row.slots, &executions, &row.scores, &scorers)
            .into_iter()
            .map(Into::into)
            .collect(),
        score_summaries: score_summary_bodies(score_summaries, &scorer_definitions, &score_configs),
        client_score_summaries: client_score_summaries.into_iter().map(Into::into).collect(),
        dispersion,
        outlier_trial_index,
    };
    MetaHttpResponse::json(response)
}

/// Cancel a running Experiment. Repeating the request after cancellation is a no-op.
#[utoipa::path(
    post,
    path = "/{org_id}/experiments/{experiment_id}/cancel",
    context_path = "/api",
    tag = "Experiments",
    operation_id = "CancelExperiment",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("experiment_id" = String, Path, description = "Experiment ID"),
    ),
    responses(
        (status = 200, description = "Experiment cancelled", body = ExperimentResponseBody),
        (status = 404, description = "Experiment not found"),
        (status = 409, description = "Invalid or concurrent lifecycle transition"),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false})),
        ("x-o2-ratelimit" = json!({"module": "Experiments", "operation": "create"}))
    )
)]
pub async fn cancel_experiment(Path((org_id, experiment_id)): Path<(String, String)>) -> Response {
    match experiments::cancel(&org_id, &experiment_id).await {
        Ok(experiment) => MetaHttpResponse::json(experiment_body(&org_id, experiment).await),
        Err(error) => experiment_error_response(error),
    }
}

/// Make this Experiment the organization's Baseline for its Dataset.
#[utoipa::path(
    put,
    path = "/{org_id}/experiments/{experiment_id}/baseline",
    context_path = "/api",
    tag = "Experiments",
    operation_id = "SetExperimentBaseline",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("experiment_id" = String, Path, description = "Experiment ID"),
    ),
    responses(
        (status = 200, description = "Baseline moved to this Experiment", body = ExperimentBaselineResponseBody),
        (status = 403, description = "Experiment is not accessible"),
        (status = 404, description = "Experiment not found"),
        (status = 409, description = "Experiment is not eligible to be a Baseline"),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false})),
        ("x-o2-ratelimit" = json!({"module": "Experiments", "operation": "update"}))
    )
)]
pub async fn set_experiment_baseline(
    Path((org_id, experiment_id)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
) -> Response {
    if let Err(response) =
        require_experiment_visibility(&org_id, &experiment_id, &user.user_id, "PUT").await
    {
        return response;
    }
    match baseline::set_baseline(&org_id, &experiment_id, &user.user_id).await {
        Ok(change) => MetaHttpResponse::json(ExperimentBaselineResponseBody {
            experiment: experiment_body(&org_id, change.experiment).await,
            previous_baseline_id: change.previous_baseline_id,
        }),
        Err(error) => experiment_error_response(error),
    }
}

/// Give up the Baseline without choosing a replacement.
#[utoipa::path(
    delete,
    path = "/{org_id}/experiments/{experiment_id}/baseline",
    context_path = "/api",
    tag = "Experiments",
    operation_id = "ClearExperimentBaseline",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("experiment_id" = String, Path, description = "Experiment ID"),
    ),
    responses(
        (status = 200, description = "Experiment is no longer the Baseline", body = ExperimentResponseBody),
        (status = 403, description = "Experiment is not accessible"),
        (status = 404, description = "Experiment not found"),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false, "requires_confirmation": true})),
        ("x-o2-ratelimit" = json!({"module": "Experiments", "operation": "delete"}))
    )
)]
pub async fn clear_experiment_baseline(
    Path((org_id, experiment_id)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
) -> Response {
    if let Err(response) =
        require_experiment_visibility(&org_id, &experiment_id, &user.user_id, "PUT").await
    {
        return response;
    }
    match baseline::clear_baseline(&org_id, &experiment_id, &user.user_id).await {
        Ok(experiment) => MetaHttpResponse::json(experiment_body(&org_id, experiment).await),
        Err(error) => experiment_error_response(error),
    }
}

/// Delete an Experiment early and start its asynchronous cleanup.
#[utoipa::path(
    delete,
    path = "/{org_id}/experiments/{experiment_id}",
    context_path = "/api",
    tag = "Experiments",
    operation_id = "DeleteExperiment",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("experiment_id" = String, Path, description = "Experiment ID"),
    ),
    responses(
        (status = 200, description = "Experiment marked unavailable; cleanup started"),
        (status = 403, description = "Experiment is not accessible"),
        (status = 404, description = "Experiment not found"),
        (status = 409, description = "Experiment lifecycle changed concurrently"),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false, "requires_confirmation": true})),
        ("x-o2-ratelimit" = json!({"module": "Experiments", "operation": "delete"}))
    )
)]
pub async fn delete_experiment(
    Path((org_id, experiment_id)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
) -> Response {
    if let Err(response) =
        require_experiment_visibility(&org_id, &experiment_id, &user.user_id, "DELETE").await
    {
        return response;
    }
    match openobserve_core::llm_evaluations::experiments::runner::delete_experiment(
        &org_id,
        &experiment_id,
        &user.user_id,
    )
    .await
    {
        Ok(()) => {
            // The authorization object outlives the row it named, so it is
            // removed here rather than by the cleanup sweep.
            remove_ownership(&org_id, "experiments", Authz::new(&experiment_id)).await;
            MetaHttpResponse::ok("Experiment deleted")
        }
        Err(error) => experiment_error_response(error),
    }
}

/// Retry an Experiment that failed. Repeating a successful retry request is a no-op.
#[utoipa::path(
    post,
    path = "/{org_id}/experiments/{experiment_id}/retry",
    context_path = "/api",
    tag = "Experiments",
    operation_id = "RetryExperiment",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("experiment_id" = String, Path, description = "Experiment ID"),
    ),
    responses(
        (status = 200, description = "Failed Experiment returned to running", body = ExperimentResponseBody),
        (status = 403, description = "A referenced Dataset, Scorer, Prompt, Provider or Remote Task is not accessible"),
        (status = 404, description = "Experiment not found"),
        (status = 409, description = "Invalid or concurrent lifecycle transition"),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false})),
        ("x-o2-ratelimit" = json!({"module": "Experiments", "operation": "create"}))
    )
)]
pub async fn retry_experiment(
    Path((org_id, experiment_id)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
) -> Response {
    if let Err(response) =
        require_stored_reference_access(&org_id, &experiment_id, &user.user_id).await
    {
        return response;
    }
    match openobserve_core::llm_evaluations::experiments::runner::retry_failed_experiment(
        &org_id,
        &experiment_id,
    )
    .await
    {
        Ok(experiment) => MetaHttpResponse::json(experiment_body(&org_id, experiment).await),
        Err(error) => experiment_error_response(error),
    }
}

/// Retry one selected slot of a failed Experiment.
#[utoipa::path(
    post,
    path = "/{org_id}/experiments/{experiment_id}/rows/{row_id}/trials/{trial_index}/retry",
    context_path = "/api",
    tag = "Experiments",
    operation_id = "RetryExperimentSlot",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("experiment_id" = String, Path, description = "Experiment ID"),
        ("row_id" = String, Path, description = "Pinned dataset row ID"),
        ("trial_index" = u32, Path, description = "Zero-based trial index"),
    ),
    request_body(content = RetryExperimentSlotRequestBody, content_type = "application/json"),
    responses(
        (status = 202, description = "Selected slot retry queued"),
        (status = 400, description = "Invalid idempotency key"),
        (status = 403, description = "Experiment or one of its references is not accessible"),
        (status = 404, description = "Experiment, row, or trial not found"),
        (status = 409, description = "Experiment lifecycle, active slot retry, or idempotency conflict"),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false})),
        ("x-o2-ratelimit" = json!({"module": "Experiments", "operation": "create"}))
    )
)]
pub async fn retry_experiment_slot(
    Path((org_id, experiment_id, row_id, trial_index)): Path<(String, String, String, u32)>,
    Headers(user): Headers<UserEmail>,
    axum::Json(body): axum::Json<RetryExperimentSlotRequestBody>,
) -> Response {
    use openobserve_core::llm_evaluations::experiments::runner::ExperimentSlotRetryError;

    if let Err(response) =
        require_experiment_visibility(&org_id, &experiment_id, &user.user_id, "PUT").await
    {
        return response;
    }
    if let Err(response) =
        require_stored_reference_access(&org_id, &experiment_id, &user.user_id).await
    {
        return response;
    }

    match openobserve_core::llm_evaluations::experiments::runner::queue_slot_retry(
        &org_id,
        &experiment_id,
        &row_id,
        trial_index,
        &body.idempotency_key,
    )
    .await
    {
        Ok(record) => (axum::http::StatusCode::ACCEPTED, axum::Json(record)).into_response(),
        Err(ExperimentSlotRetryError::Experiment(error)) => experiment_error_response(error),
        Err(ExperimentSlotRetryError::InvalidIdempotencyKey) => {
            MetaHttpResponse::bad_request("Invalid slot retry idempotency key")
        }
        Err(ExperimentSlotRetryError::RowNotFound | ExperimentSlotRetryError::TrialNotFound) => {
            MetaHttpResponse::not_found("Experiment slot not found")
        }
        Err(
            error @ (ExperimentSlotRetryError::InvalidLifecycle(_)
            | ExperimentSlotRetryError::ActiveConflict
            | ExperimentSlotRetryError::IdempotencyConflict),
        ) => MetaHttpResponse::conflict(error),
        Err(ExperimentSlotRetryError::Runtime(error)) => {
            log::error!("[Experiment] failed to retry selected slot: {error}");
            MetaHttpResponse::internal_error("Failed to retry Experiment slot")
        }
    }
}

/// Clone a sealed Experiment into a new pending definition with isolated
/// evidence, applying any pin the request overrides.
#[utoipa::path(
    post,
    path = "/{org_id}/experiments/{experiment_id}/clone",
    context_path = "/api",
    tag = "Experiments",
    operation_id = "CloneExperiment",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("experiment_id" = String, Path, description = "Sealed (completed or cancelled) source Experiment ID"),
    ),
    request_body(content = inline(CloneExperimentRequestBody), content_type = "application/json"),
    responses(
        (status = 200, description = "Pending clone created", body = ExperimentResponseBody),
        (status = 400, description = "Invalid Experiment definition after overrides", body = ()),
        (status = 403, description = "A referenced Dataset, Scorer, Prompt, Provider or Remote Task is not accessible", body = ()),
        (status = 404, description = "Experiment, Dataset or scorer not found"),
        (status = 409, description = "Only sealed Experiments can be cloned, or the idempotency key describes a different clone"),
        (status = 412, description = "Cost estimate is above the warning threshold and was not confirmed", body = ()),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false})),
        ("x-o2-ratelimit" = json!({"module": "Experiments", "operation": "create"}))
    )
)]
pub async fn clone_experiment(
    Path((org_id, experiment_id)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
    axum::Json(body): axum::Json<CloneExperimentRequestBody>,
) -> Response {
    // Overrides fall back to the source's pins, so check what the clone will actually reference.
    let source = match experiments::get(&org_id, &experiment_id).await {
        Ok(source) => source,
        Err(error) => return experiment_error_response(error),
    };
    let overrides: experiments::CloneExperimentOverrides = body.into();
    let scorers = match &overrides.scorers {
        Some(refs) => ScorerSelection::Requested(refs),
        None => ScorerSelection::Pinned(&source),
    };
    if let Err(response) = require_reference_access(
        &org_id,
        &user.user_id,
        overrides
            .dataset_id
            .as_deref()
            .unwrap_or(&source.dataset_id),
        scorers,
        overrides.task.as_ref().unwrap_or(&source.task),
    )
    .await
    {
        return response;
    }
    match experiments::clone_sealed(&org_id, &experiment_id, &user.user_id, overrides).await {
        Ok(experiment) => {
            set_ownership(&org_id, "experiments", Authz::new(&experiment.id)).await;
            MetaHttpResponse::json(experiment_body(&org_id, experiment).await)
        }
        Err(error) => experiment_error_response(error),
    }
}

/// ListExperimentSlots
#[utoipa::path(
    get,
    path = "/{org_id}/experiments/{experiment_id}/slots",
    context_path = "/api",
    tag = "Experiments",
    operation_id = "ListExperimentSlots",
    summary = "Page through the Experiment's immutable Slot set",
    description = "Returns the exact Slots the Experiment pinned at creation, in cohort order, \
                   with the Dataset input, expected output, and metadata each one carries. A \
                   client-driven run iterates this rather than re-deriving the set from the \
                   Dataset, where the snapshot filter could drift.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("experiment_id" = String, Path, description = "Experiment ID"),
        ExperimentSlotPageQuery,
    ),
    responses(
        (status = 200, body = inline(ExperimentSlotPageResponseBody)),
        (status = 400, description = "Invalid page size", body = ()),
        (status = 404, description = "Experiment not found", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Experiments", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn list_experiment_slots(
    Path((org_id, experiment_id)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
    Query(query): Query<ExperimentSlotPageQuery>,
) -> Response {
    if let Err(response) =
        require_experiment_visibility(&org_id, &experiment_id, &user.user_id, "GET").await
    {
        return response;
    }
    let experiment = match experiments::get(&org_id, &experiment_id).await {
        Ok(experiment) => experiment,
        Err(error) => return experiment_error_response(error),
    };
    match experiments::slot_page(
        &org_id,
        &experiment,
        query.from.unwrap_or(0),
        query.size.unwrap_or(experiments::DEFAULT_SLOT_PAGE_SIZE),
    )
    .await
    {
        Ok(page) => MetaHttpResponse::json(ExperimentSlotPageResponseBody::from(page)),
        Err(error) => experiment_error_response(error),
    }
}

/// SubmitExperimentRecords
#[utoipa::path(
    post,
    path = "/{org_id}/experiments/{experiment_id}/records",
    context_path = "/api",
    tag = "Experiments",
    operation_id = "SubmitExperimentRecords",
    security(("Authorization" = [])),
    summary = "Report client-executed Slot results and self-reported Scores",
    description = "Each record and Score is validated on its own and reported on its own, so a \
                   valid part succeeds when another part of the same batch fails. Every record \
                   must repeat the Experiment's taskFingerprint. Re-sending an already accepted \
                   part is harmless; after the Experiment is sealed only an exact duplicate is \
                   accepted, and anything new or changed conflicts.",
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("experiment_id" = String, Path, description = "Experiment ID"),
    ),
    request_body(content = inline(SubmitExperimentRecordsRequestBody)),
    responses(
        (status = 200, body = inline(SubmitExperimentRecordsResponseBody)),
        (status = 400, description = "Batch too large, or the Experiment does not run an SDK Task", body = ()),
        (status = 404, description = "Experiment not found", body = ()),
        (status = 409, description = "The Experiment is sealed and a submitted part is new or changed", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Experiments", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn submit_experiment_records(
    Path((org_id, experiment_id)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
    axum::Json(body): axum::Json<SubmitExperimentRecordsRequestBody>,
) -> Response {
    if let Err(response) =
        require_experiment_visibility(&org_id, &experiment_id, &user.user_id, "PUT").await
    {
        return response;
    }
    match ingest::submit_records(&org_id, &experiment_id, body.into()).await {
        Ok(result) => MetaHttpResponse::json(SubmitExperimentRecordsResponseBody::from(result)),
        Err(error) => ingest_error_response(error),
    }
}

/// FinalizeExperiment
#[utoipa::path(
    post,
    path = "/{org_id}/experiments/{experiment_id}/finalize",
    context_path = "/api",
    tag = "Experiments",
    operation_id = "FinalizeExperiment",
    security(("Authorization" = [])),
    summary = "Conclude a client-driven Experiment",
    description = "Sets the Experiment completed only when every Slot has a terminal execution \
                   record. Otherwise it returns 409 naming how many Slots are still missing.",
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("experiment_id" = String, Path, description = "Experiment ID"),
    ),
    responses(
        (status = 200, body = inline(ExperimentResponseBody)),
        (status = 404, description = "Experiment not found", body = ()),
        (status = 409, description = "Slots are still missing a terminal execution record", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Experiments", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn finalize_experiment(
    Path((org_id, experiment_id)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
) -> Response {
    if let Err(response) =
        require_experiment_visibility(&org_id, &experiment_id, &user.user_id, "PUT").await
    {
        return response;
    }
    match ingest::finalize(&org_id, &experiment_id).await {
        Ok(experiment) => MetaHttpResponse::json(experiment_body(&org_id, experiment).await),
        Err(error) => ingest_error_response(error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn result_slot(
        row_id: &str,
        trial_index: u32,
        status: ExperimentSlotStatus,
    ) -> ExperimentResultSlot {
        ExperimentResultSlot {
            row_id: row_id.to_string(),
            logical_id: format!("case-{row_id}"),
            trial_index,
            input: serde_json::json!("question"),
            expected_output: None,
            status,
            task_status:
                openobserve_core::llm_evaluations::experiments::results::ExperimentResultTaskStatus::Pending,
            execution: None,
            scores: Vec::new(),
            client_scores: Vec::new(),
        }
    }

    fn result_row(row_index: usize, max_normalized: f64, high: bool) -> ExperimentResultRowBody {
        let row_id = format!("row-{row_index}");
        ExperimentResultRowBody {
            row_index,
            row_id: row_id.clone(),
            logical_id: format!("case-{row_index}"),
            input: serde_json::json!("question"),
            expected_output: None,
            trial_count: 2,
            status: crate::models::experiments::ExperimentSlotStatusBody::Completed,
            task_outcomes: Default::default(),
            score_outcomes: Default::default(),
            output: None,
            score_summaries: Vec::new(),
            p50_latency_ms: None,
            error_message: None,
            dispersion: Some(crate::models::experiments::ExperimentRowDispersionBody {
                row_id,
                logical_id: format!("case-{row_index}"),
                dimensions: Vec::new(),
                max_normalized: Some(max_normalized),
                high,
                outlier_trial_index: None,
            }),
        }
    }

    #[test]
    fn result_rows_group_trials_and_surface_the_most_actionable_status() {
        let rows = group_result_slots(vec![
            result_slot("one", 0, ExperimentSlotStatus::Completed),
            result_slot("one", 1, ExperimentSlotStatus::TaskFailed),
            result_slot("two", 0, ExperimentSlotStatus::Pending),
        ]);

        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].len(), 2);
        assert!(matches!(
            experiment_result_row_status(&rows[0]),
            ExperimentSlotStatus::TaskFailed
        ));
    }

    /// Callers still paging by 100 must see the same rows, in the same order, as one large page.
    #[test]
    fn small_row_pages_join_into_the_large_page() {
        for total in [0, 1, 100, 101, 1_000] {
            let rows = || {
                (0..total)
                    .map(|index| result_row(index, (index * 37 % 100) as f64 / 100.0, false))
                    .collect::<Vec<_>>()
            };
            for sort in [
                ExperimentResultRowSortBody::Dataset,
                ExperimentResultRowSortBody::DispersionDesc,
            ] {
                let large = paginate_experiment_result_rows(rows(), 1, 1_000, sort, false);
                assert_eq!(large.pagination.total_rows, total);
                assert!(!large.pagination.has_more);

                let mut joined = Vec::new();
                for page in 1.. {
                    let small = paginate_experiment_result_rows(rows(), page, 100, sort, false);
                    assert_eq!(small.pagination.total_rows, total);
                    joined.extend(small.rows.into_iter().map(|row| row.row_index));
                    if !small.pagination.has_more {
                        break;
                    }
                }
                let large = large.rows.into_iter().map(|row| row.row_index);
                assert_eq!(large.collect::<Vec<_>>(), joined);
            }
        }
    }

    /// The experiment page falls back to smaller pages on this status and message.
    #[tokio::test]
    async fn an_oversized_row_page_asks_for_smaller_pages() {
        let refused = row_outputs_error_response("experiment-1", &RowOutputsError::TooLarge);
        assert_eq!(refused.status(), axum::http::StatusCode::BAD_REQUEST);
        let body = axum::body::to_bytes(refused.into_body(), usize::MAX)
            .await
            .unwrap();
        let body = String::from_utf8_lossy(&body);
        assert!(body.contains("Invalid Experiment row pagination"), "{body}");
        assert!(body.contains("at most 100 rows"), "{body}");
    }

    #[test]
    fn result_row_pagination_orders_and_filters_by_dispersion() {
        let rows = vec![result_row(0, 0.1, false), result_row(1, 0.8, true)];
        let sorted = paginate_experiment_result_rows(
            rows,
            1,
            100,
            ExperimentResultRowSortBody::DispersionDesc,
            false,
        );

        assert_eq!(sorted.rows[0].row_index, 1);
        assert_eq!(sorted.pagination.total_rows, 2);

        let filtered = paginate_experiment_result_rows(
            sorted.rows,
            1,
            100,
            ExperimentResultRowSortBody::Dataset,
            true,
        );
        assert_eq!(filtered.rows.len(), 1);
        assert_eq!(filtered.rows[0].row_index, 1);
    }

    #[test]
    fn score_summary_uses_the_pinned_score_config_name_before_scores_exist() {
        let summaries = vec![results::ExperimentScoreSummary {
            scorer_id: "scorer-entity".to_string(),
            scorer_version: 2,
            sample_count: 0,
            error_count: 0,
            pending_count: 1,
            no_reference_count: 0,
            no_trace_count: 0,
            skipped_count: 0,
            value: None,
        }];
        let scorer_definitions = vec![infra::table::scorers::Scorer {
            id: "scorer-row".to_string(),
            org_id: "acme".to_string(),
            entity_id: "scorer-entity".to_string(),
            name: "Internal scorer name".to_string(),
            version: 2,
            scorer_type: infra::table::scorers::ScorerType::LlmJudge,
            description: None,
            produces_score_config_id: Some("config-entity".to_string()),
            produces_score_config_version: Some(3),
            template: String::new(),
            output_schema: None,
            params: serde_json::json!({}),
            is_active: true,
            created_at: 0,
            updated_at: 0,
        }];
        let score_configs = vec![infra::table::score_configs::ScoreConfig {
            id: "config-row".to_string(),
            org_id: "acme".to_string(),
            entity_id: "config-entity".to_string(),
            name: "answer_relevance".to_string(),
            version: 3,
            data_type: infra::table::score_configs::ScoreConfigDataType::Numeric,
            description: None,
            numeric_range: None,
            categories: None,
            healthy_threshold: None,
            is_active: true,
            created_at: 0,
            updated_at: 0,
        }];

        let bodies = score_summary_bodies(summaries, &scorer_definitions, &score_configs);

        assert_eq!(bodies[0].name, "answer_relevance");
        assert_eq!(bodies[0].score_config_id.as_deref(), Some("config-entity"));
        assert_eq!(
            bodies[0].score_config_name.as_deref(),
            Some("answer_relevance")
        );
        assert_eq!(bodies[0].score_config_version, Some(3));
        assert_eq!(bodies[0].pending_count, 1);
    }

    #[test]
    fn row_and_retry_visibility_accept_exact_or_org_wildcard_and_reject_other_objects() {
        let exact = vec!["experiment:experiment-1".to_string()];
        let wildcard = vec!["experiment:_all_acme".to_string()];
        let forbidden = vec!["experiment:experiment-2".to_string()];

        assert!(experiment_is_visible("acme", "experiment-1", Some(&exact)));
        assert!(experiment_is_visible(
            "acme",
            "experiment-1",
            Some(&wildcard)
        ));
        assert!(!experiment_is_visible(
            "acme",
            "experiment-1",
            Some(&forbidden)
        ));
    }

    /// Dropping an object from this list would let an Experiment pin it unchecked.
    #[test]
    fn every_dataset_scorer_prompt_and_provider_an_experiment_reads_is_checked() {
        let prompt_ref = ExperimentTaskConfig::PromptRef {
            id: "prompt-1".to_string(),
            version: 2,
            provider_id: "provider-1".to_string(),
            params_overrides: None,
        };
        assert_eq!(
            referenced_objects("dataset-1", &["scorer-1", "scorer-2"], &prompt_ref),
            vec![
                ("datasets", "dataset-1"),
                ("scorers", "scorer-1"),
                ("scorers", "scorer-2"),
                ("prompts", "prompt-1"),
                ("providers", "provider-1"),
            ]
        );
        let inline = ExperimentTaskConfig::InlinePrompt {
            messages: vec![],
            provider_id: "provider-1".to_string(),
            model: None,
            params: None,
        };
        assert_eq!(
            referenced_objects("dataset-1", &[], &inline),
            vec![("datasets", "dataset-1"), ("providers", "provider-1")]
        );
        let remote = ExperimentTaskConfig::Remote {
            task_ref: "grader@3".to_string(),
            overrides: None,
        };
        assert_eq!(
            referenced_objects("dataset-1", &[], &remote),
            vec![("datasets", "dataset-1")]
        );
        let sdk = ExperimentTaskConfig::Sdk {
            task_fingerprint: "sha256:abc".to_string(),
            config: serde_json::json!({}),
        };
        assert_eq!(
            referenced_objects("dataset-1", &[], &sdk),
            vec![("datasets", "dataset-1")]
        );
    }

    fn judge_scorer(provider_id: &str) -> Scorer {
        let body: crate::models::scorers::ScorerRequestBody =
            serde_json::from_value(serde_json::json!({
                "name": "judge",
                "scorer": {"type": "llm_judge", "template": "t", "params": {"provider_id": provider_id}}
            }))
            .unwrap();
        body.into()
    }

    fn unknown_user() -> String {
        format!("{}@example.com", config::ider::ksuid())
    }

    fn inline_task() -> ExperimentTaskConfig {
        ExperimentTaskConfig::InlinePrompt {
            messages: vec![],
            provider_id: "provider-1".to_string(),
            model: None,
            params: None,
        }
    }

    struct DeniesResource(&'static str);

    impl openobserve_core::auth::ReadCheck for DeniesResource {
        async fn try_can_read(
            &self,
            resource: &str,
            _: &str,
        ) -> Result<bool, openobserve_core::authz::unavailable::AuthzUnavailable> {
            Ok(resource != self.0)
        }
    }

    #[tokio::test]
    async fn an_llm_judge_scorer_s_own_provider_must_be_readable() {
        let definitions = vec![judge_scorer("judge-provider")];
        let denied = authorize_references(
            &[("datasets", "dataset-1"), ("scorers", "scorer-1")],
            &DeniesResource("providers"),
            async { Ok(definitions.clone()) },
        )
        .await
        .unwrap_err();
        assert_eq!(denied.status().as_u16(), 403);

        assert!(
            authorize_references(
                &[("datasets", "dataset-1")],
                &DeniesResource("none"),
                async { Ok(definitions.clone()) },
            )
            .await
            .is_ok()
        );
    }

    #[tokio::test]
    async fn a_scorer_the_caller_cannot_read_is_never_loaded() {
        let loaded = std::cell::Cell::new(false);
        let denied = authorize_references(
            &[("scorers", "scorer-1")],
            &DeniesResource("scorers"),
            async {
                loaded.set(true);
                Ok(vec![judge_scorer("judge-provider")])
            },
        )
        .await
        .unwrap_err();
        assert_eq!(denied.status().as_u16(), 403);
        assert!(!loaded.get());
    }

    #[tokio::test]
    async fn naming_more_scorers_than_the_maximum_is_refused_before_any_check() {
        let refs: Vec<ExperimentScorerRef> = (0..=MAX_SCORERS_PER_REQUEST)
            .map(|i| ExperimentScorerRef {
                id: format!("scorer-{i}"),
                version: None,
            })
            .collect();
        let task = inline_task();
        let user = unknown_user();
        let too_many = require_reference_access(
            "org1",
            &user,
            "dataset-1",
            ScorerSelection::Requested(&refs),
            &task,
        )
        .await
        .unwrap_err();
        assert_eq!(too_many.status().as_u16(), 400);

        let at_limit = require_reference_access(
            "org1",
            &user,
            "dataset-1",
            ScorerSelection::Requested(&refs[..MAX_SCORERS_PER_REQUEST]),
            &task,
        )
        .await
        .unwrap_err();
        assert_eq!(at_limit.status().as_u16(), 403);
    }

    #[tokio::test]
    async fn a_retry_rechecks_the_stored_experiment_s_references() {
        let experiment = Experiment {
            id: "experiment-1".to_string(),
            org_id: "org1".to_string(),
            name: "e".to_string(),
            description: None,
            dataset_id: "dataset-1".to_string(),
            dataset_version: 1,
            dataset_filter: None,
            task: inline_task(),
            scorers: vec![PinnedExperimentScorer {
                id: "scorer-1".to_string(),
                version: 1,
            }],
            trial_count: 1,
            metadata: None,
            status: experiments::ExperimentStatus::Failed,
            status_reason: None,
            deadline_at: 0,
            completed_at: None,
            lifecycle_version: 0,
            retry_count: 0,
            scores_settled_at: None,
            idempotency_key: None,
            is_baseline: false,
            prompt_id: None,
            prompt_name: None,
            prompt_version: None,
            prompt_content_hash: None,
            created_by: "owner@example.com".to_string(),
            created_at: 0,
        };
        let denied = require_pinned_reference_access("org1", &unknown_user(), &experiment)
            .await
            .unwrap_err();
        assert_eq!(denied.status().as_u16(), 403);
    }

    #[test]
    fn comparison_selection_rejects_same_experiment_and_invalid_thresholds() {
        assert_eq!(
            validate_comparison_selection("same", "same", 0.0),
            Err("Select two different Experiments")
        );
        assert!(validate_comparison_selection("baseline", "candidate", 0.25).is_ok());
        assert!(validate_comparison_selection("baseline", "candidate", -0.01).is_err());
        assert!(validate_comparison_selection("baseline", "candidate", f64::NAN).is_err());
    }

    #[test]
    fn comparison_rejects_cross_dataset_pairs() {
        assert!(validate_comparison_dataset("dataset", "dataset").is_ok());
        assert_eq!(
            validate_comparison_dataset("dataset-a", "dataset-b"),
            Err("Experiments must use the same Dataset")
        );
    }

    #[test]
    fn ingest_errors_map_to_the_status_a_client_can_act_on() {
        // A batch too large or an Experiment that never ran an SDK Task is the
        // client's mistake to fix; an incomplete run is a conflict it can
        // resolve by reporting the missing Slots.
        assert_eq!(
            ingest_error_response(IngestError::BatchTooLarge)
                .status()
                .as_u16(),
            400
        );
        assert_eq!(
            ingest_error_response(IngestError::NotClientDriven)
                .status()
                .as_u16(),
            400
        );
        assert_eq!(
            ingest_error_response(IngestError::IncompleteRun { missing: 3 })
                .status()
                .as_u16(),
            409
        );
        assert_eq!(
            ingest_error_response(IngestError::Sealed).status().as_u16(),
            409
        );
        assert_eq!(
            ingest_error_response(IngestError::SealedWrite { parts: 2 })
                .status()
                .as_u16(),
            409
        );
        assert_eq!(
            ingest_error_response(IngestError::Experiment(ExperimentError::NotFound))
                .status()
                .as_u16(),
            404
        );
    }

    #[test]
    fn an_incomplete_run_reports_how_many_slots_are_missing() {
        assert!(
            IngestError::IncompleteRun { missing: 7 }
                .to_string()
                .contains('7')
        );
    }

    #[tokio::test]
    async fn summary_follows_the_request_while_search_is_open() {
        let _held = o2_enterprise::enterprise::license::TEST_STATICS_LOCK
            .lock()
            .await;
        assert!(summary_wanted(Some(true), "acme"));
        assert!(!summary_wanted(None, "acme"));
        assert!(!summary_wanted(Some(false), "acme"));
    }

    #[tokio::test]
    async fn summary_is_skipped_while_search_is_blocked() {
        use o2_enterprise::enterprise::license::close_search_gate_for_tests;

        let _gate = close_search_gate_for_tests().await;
        assert!(!summary_wanted(Some(true), "acme"));
        assert!(summary_wanted(Some(true), config::META_ORG_ID));
    }
}
