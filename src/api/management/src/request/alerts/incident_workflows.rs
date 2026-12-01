// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

#[cfg(feature = "enterprise")]
use std::collections::HashMap;

#[cfg(feature = "enterprise")]
use axum::extract::FromRequest;
use axum::{
    Json,
    extract::{Path, Query, Request},
    http::StatusCode,
    response::Response,
};
use config::meta::alerts::incident_workflows::{
    PreviewResponse, TriggerSchema, WorkflowInput, WorkflowTemplate,
};
#[cfg(feature = "enterprise")]
use config::{
    ider,
    meta::{
        alerts::{
            incident_custom_fields::{FieldDef, StoredValue},
            incident_workflows::{
                Action, Condition, MAX_ACTIONS, MAX_WORKFLOWS, Trigger, templates,
            },
            notification_kind::NotificationKind,
        },
        oncall::MICROS_PER_DAY,
    },
};
#[cfg(feature = "enterprise")]
use infra::{
    db::{clock_micros, get_orm_client_rw},
    table::{
        alert_incidents,
        entity::incident_workflows::Model,
        incident_field_defs::{self, CatalogError},
        incident_types, incident_workflow_actions, incident_workflow_runs, incident_workflows,
        oncall_teams, status_pages,
    },
};
#[cfg(feature = "enterprise")]
use openobserve_api_common::auth::delegation::DelegatedCaller;
use openobserve_api_common::extractors::Headers;
#[cfg(feature = "enterprise")]
use openobserve_core::alerts::{
    incidents::{status_page, workflows::preview},
    notifications::notify::{self, NotifyError},
};
use openobserve_core::auth::UserEmail;
#[cfg(feature = "enterprise")]
use sea_orm::DatabaseConnection;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

#[cfg(feature = "enterprise")]
use super::{ack, incident_settings};
use crate::common::meta::http::HttpResponse as MetaHttpResponse;
#[cfg(feature = "enterprise")]
use crate::request::security;

#[derive(Serialize, ToSchema)]
#[schema(as = IncidentWorkflow)]
pub struct Workflow {
    id: String,
    #[serde(flatten)]
    workflow: WorkflowInput,
    created_by: String,
    updated_by: String,
    created_at: i64,
    updated_at: i64,
    runs_30d: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_run: Option<LastRun>,
    failures_24h: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_error: Option<String>,
}

#[derive(Serialize, ToSchema)]
#[schema(as = IncidentWorkflowLastRun)]
struct LastRun {
    state: String,
    at: i64,
    incident_id: String,
}

#[derive(Serialize, ToSchema)]
#[schema(as = IncidentWorkflowList)]
pub struct WorkflowList {
    workflows: Vec<Workflow>,
    limits: WorkflowLimits,
    templates: Vec<WorkflowTemplate>,
    triggers: Vec<TriggerSchema>,
}

#[derive(Serialize, ToSchema)]
#[schema(as = IncidentWorkflowLimits)]
struct WorkflowLimits {
    workflows: usize,
    actions: usize,
}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = IncidentWorkflowPreviewRequest)]
pub struct PreviewRequest {
    pub workflow: WorkflowInput,
}

#[derive(Deserialize)]
pub struct RunQuery {
    pub cursor: Option<String>,
}

#[derive(Serialize, ToSchema)]
#[schema(as = IncidentWorkflowRunPage)]
pub struct RunPage {
    runs: Vec<Run>,
    #[serde(skip_serializing_if = "Option::is_none")]
    next_cursor: Option<String>,
}

#[derive(Serialize, ToSchema)]
#[schema(as = IncidentWorkflowRun)]
struct Run {
    id: String,
    incident_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    title: Option<String>,
    activity_id: String,
    state: String,
    created_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    ended_at: Option<i64>,
    actions: Vec<RunAction>,
}

#[derive(Serialize, ToSchema)]
#[schema(as = IncidentWorkflowRunAction)]
struct RunAction {
    position: i16,
    action: String,
    state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    effect_ref: Option<String>,
}

#[utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/incidents/workflows",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "ListIncidentWorkflows",
    security(("Authorization" = [])),
    params(("org_id" = String, Path)),
    responses(
        (status = 200, description = "Incident workflows, limits, templates and trigger schema", body = WorkflowList),
        (status = 403, description = "Organization admin and enterprise license required"),
        (status = 409, description = "Incidents v2 is off"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn list(
    Path(org): Path<String>,
    Headers(user): Headers<UserEmail>,
    request: Request,
) -> Result<Json<WorkflowList>, Response> {
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, user, request);
        Err(licensed_only())
    }
    #[cfg(feature = "enterprise")]
    {
        authorize(&org, &user.user_id, request).await?;
        let db = get_orm_client_rw().await;
        let rows = incident_workflows::list(db, &org)
            .await
            .map_err(store_error)?;
        let mut stats = load_stats(db, &org).await?;
        let workflows = rows
            .into_iter()
            .map(|row| {
                let stat = stats.remove(&row.id).unwrap_or_default();
                workflow_view(row, stat)
            })
            .collect::<Result<_, _>>()?;
        Ok(Json(WorkflowList {
            workflows,
            limits: WorkflowLimits {
                workflows: MAX_WORKFLOWS,
                actions: MAX_ACTIONS,
            },
            templates: Vec::from(templates()),
            triggers: Trigger::ALL.into_iter().map(Trigger::schema).collect(),
        }))
    }
}

#[utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/workflows",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "CreateIncidentWorkflow",
    security(("Authorization" = [])),
    params(("org_id" = String, Path)),
    request_body = WorkflowInput,
    responses(
        (status = 200, description = "Incident workflow created", body = Workflow),
        (status = 400, description = "Invalid workflow or creation limit reached"),
        (status = 403, description = "Organization admin and enterprise license required"),
        (status = 409, description = "Incidents v2 is off"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn create(
    Path(org): Path<String>,
    Headers(user): Headers<UserEmail>,
    request: Request,
) -> Result<Json<Workflow>, Response> {
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, user, request);
        Err(licensed_only())
    }
    #[cfg(feature = "enterprise")]
    {
        let request = authorize(&org, &user.user_id, request).await?;
        let input = body(request).await?;
        let db = get_orm_client_rw().await;
        validate_for_save(db, &org, &input).await?;
        let now = clock_micros(db).await.map_err(store_error)?;
        let mut row = Model {
            id: ider::uuid(),
            org_id: org,
            name: String::new(),
            enabled: false,
            trigger: String::new(),
            trigger_field_key: None,
            conditions: String::new(),
            actions: String::new(),
            created_by: user.user_id.clone(),
            updated_by: user.user_id,
            created_at: now,
            updated_at: now,
        };
        apply_input(&mut row, input)?;
        let saved = incident_workflows::create(db, row)
            .await
            .map_err(catalog_error)?;
        workflow_view(saved, Default::default()).map(Json)
    }
}

#[utoipa::path(
    put,
    path = "/v2/{org_id}/alerts/incidents/workflows/{id}",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "UpdateIncidentWorkflow",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("id" = String, Path)),
    request_body = WorkflowInput,
    responses(
        (status = 200, description = "Incident workflow updated", body = Workflow),
        (status = 400, description = "Invalid workflow"),
        (status = 403, description = "Organization admin and enterprise license required"),
        (status = 404, description = "Incident workflow not found"),
        (status = 409, description = "Incidents v2 is off"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn update(
    Path((org, id)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
    request: Request,
) -> Result<Json<Workflow>, Response> {
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, id, user, request);
        Err(licensed_only())
    }
    #[cfg(feature = "enterprise")]
    {
        let request = authorize(&org, &user.user_id, request).await?;
        let input = body(request).await?;
        let db = get_orm_client_rw().await;
        let mut row = find_workflow(db, &org, &id).await?;
        validate_for_save(db, &org, &input).await?;
        row.updated_at = clock_micros(db).await.map_err(store_error)?;
        row.updated_by = user.user_id;
        apply_input(&mut row, input)?;
        let saved = incident_workflows::update(db, row)
            .await
            .map_err(store_error)?
            .ok_or_else(not_found)?;
        workflow_with_stats(db, saved).await
    }
}

#[utoipa::path(
    delete,
    path = "/v2/{org_id}/alerts/incidents/workflows/{id}",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "DeleteIncidentWorkflow",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("id" = String, Path)),
    responses(
        (status = 204, description = "Incident workflow deleted"),
        (status = 403, description = "Organization admin and enterprise license required"),
        (status = 404, description = "Incident workflow not found"),
        (status = 409, description = "Incidents v2 is off"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "delete"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn delete(
    Path((org, id)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
    request: Request,
) -> Result<StatusCode, Response> {
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, id, user, request);
        Err(licensed_only())
    }
    #[cfg(feature = "enterprise")]
    {
        authorize(&org, &user.user_id, request).await?;
        if incident_workflows::delete(get_orm_client_rw().await, &org, &id)
            .await
            .map_err(store_error)?
        {
            Ok(StatusCode::NO_CONTENT)
        } else {
            Err(not_found())
        }
    }
}

#[utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/workflows/{id}/enable",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "EnableIncidentWorkflow",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("id" = String, Path)),
    responses(
        (status = 200, description = "Incident workflow enabled", body = Workflow),
        (status = 403, description = "Organization admin and enterprise license required"),
        (status = 404, description = "Incident workflow not found"),
        (status = 409, description = "Incidents v2 is off"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn enable(
    Path((org, id)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
    request: Request,
) -> Result<Json<Workflow>, Response> {
    set_enabled(&org, &id, &user.user_id, true, request).await
}

#[utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/workflows/{id}/disable",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "DisableIncidentWorkflow",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("id" = String, Path)),
    responses(
        (status = 200, description = "Incident workflow disabled", body = Workflow),
        (status = 403, description = "Organization admin and enterprise license required"),
        (status = 404, description = "Incident workflow not found"),
        (status = 409, description = "Incidents v2 is off"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn disable(
    Path((org, id)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
    request: Request,
) -> Result<Json<Workflow>, Response> {
    set_enabled(&org, &id, &user.user_id, false, request).await
}

#[utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/workflows/preview",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "PreviewIncidentWorkflow",
    security(("Authorization" = [])),
    params(("org_id" = String, Path)),
    request_body = PreviewRequest,
    responses(
        (status = 200, description = "Matching incidents", body = PreviewResponse),
        (status = 400, description = "Invalid workflow"),
        (status = 403, description = "Organization admin and enterprise license required"),
        (status = 409, description = "Incidents v2 is off"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn preview(
    Path(org): Path<String>,
    Headers(user): Headers<UserEmail>,
    request: Request,
) -> Result<Json<PreviewResponse>, Response> {
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, user, request);
        Err(licensed_only())
    }
    #[cfg(feature = "enterprise")]
    {
        let request = authorize(&org, &user.user_id, request).await?;
        let PreviewRequest { workflow } = body(request).await?;
        workflow.validate().map_err(MetaHttpResponse::bad_request)?;
        let can_read_cases = can_read_cases(&org, &user.user_id).await;
        preview::preview(&org, &workflow, can_read_cases)
            .await
            .map_err(store_error)
            .map(Json)
    }
}

#[utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/incidents/workflows/{id}/runs",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "ListIncidentWorkflowRuns",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("id" = String, Path), ("cursor" = Option<String>, Query)),
    responses(
        (status = 200, description = "Incident workflow runs", body = RunPage),
        (status = 403, description = "Organization admin and enterprise license required"),
        (status = 404, description = "Incident workflow not found"),
        (status = 409, description = "Incidents v2 is off"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn runs(
    Path((org, id)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
    Query(query): Query<RunQuery>,
    request: Request,
) -> Result<Json<RunPage>, Response> {
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, id, user, query, request);
        Err(licensed_only())
    }
    #[cfg(feature = "enterprise")]
    {
        authorize(&org, &user.user_id, request).await?;
        let can_read_cases = can_read_cases(&org, &user.user_id).await;
        let db = get_orm_client_rw().await;
        find_workflow(db, &org, &id).await?;
        runs_page(db, &org, &id, query.cursor.as_deref(), can_read_cases)
            .await
            .map(Json)
    }
}

#[cfg(not(feature = "enterprise"))]
fn licensed_only() -> Response {
    MetaHttpResponse::forbidden("Incident workflows require an enterprise license")
}

#[cfg(feature = "enterprise")]
async fn authorize(org: &str, actor: &str, request: Request) -> Result<Request, Response> {
    let delegated = request.extensions().get::<DelegatedCaller>();
    if delegated.is_some() || ack::is_ai_principal(org, actor, delegated, request.headers()) {
        return Err(MetaHttpResponse::forbidden(
            "Only a person can access incident workflows",
        ));
    }
    incident_settings::authorize(org, actor).await?;
    Ok(request)
}

#[cfg(feature = "enterprise")]
async fn body<T: serde::de::DeserializeOwned>(request: Request) -> Result<T, Response> {
    Json::<T>::from_request(request, &())
        .await
        .map(|Json(value)| value)
        .map_err(|error| {
            let mut status = error.status();
            if status == StatusCode::UNPROCESSABLE_ENTITY {
                status = StatusCode::BAD_REQUEST;
            }
            MetaHttpResponse::error_with_header(status, error.body_text())
        })
}

#[cfg(feature = "enterprise")]
async fn can_read_cases(org: &str, actor: &str) -> bool {
    security::guard_siem_case(org, actor, "GET", true)
        .await
        .is_ok()
}

async fn set_enabled(
    org: &str,
    id: &str,
    actor: &str,
    enabled: bool,
    request: Request,
) -> Result<Json<Workflow>, Response> {
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, id, actor, enabled, request);
        Err(licensed_only())
    }
    #[cfg(feature = "enterprise")]
    {
        authorize(org, actor, request).await?;
        let db = get_orm_client_rw().await;
        let now = clock_micros(db).await.map_err(store_error)?;
        let row = incident_workflows::set_enabled(db, org, id, enabled, actor, now)
            .await
            .map_err(store_error)?
            .ok_or_else(not_found)?;
        workflow_with_stats(db, row).await
    }
}

#[cfg(feature = "enterprise")]
async fn find_workflow(db: &DatabaseConnection, org: &str, id: &str) -> Result<Model, Response> {
    incident_workflows::get(db, org, id)
        .await
        .map_err(store_error)?
        .ok_or_else(not_found)
}

#[cfg(feature = "enterprise")]
fn apply_input(row: &mut Model, workflow: WorkflowInput) -> Result<(), Response> {
    row.name = workflow.name;
    row.enabled = workflow.enabled;
    row.trigger = workflow.trigger.as_str().to_owned();
    row.trigger_field_key = workflow.trigger_field_key;
    row.conditions = serde_json::to_string(&workflow.conditions).map_err(store_error)?;
    row.actions = serde_json::to_string(&workflow.actions).map_err(store_error)?;
    Ok(())
}

#[cfg(feature = "enterprise")]
fn workflow_view(row: Model, stats: incident_workflow_runs::Stats) -> Result<Workflow, Response> {
    let workflow = incident_workflows::input(&row).map_err(store_error)?;
    Ok(Workflow {
        id: row.id,
        workflow,
        created_by: row.created_by,
        updated_by: row.updated_by,
        created_at: row.created_at,
        updated_at: row.updated_at,
        runs_30d: stats.runs_30d,
        last_run: stats.last_run.map(|run| LastRun {
            state: run.state,
            at: run.ended_at.unwrap_or(run.created_at),
            incident_id: run.incident_id,
        }),
        failures_24h: stats.failures_24h,
        last_error: stats.last_error,
    })
}

#[cfg(feature = "enterprise")]
async fn load_stats(
    db: &DatabaseConnection,
    org: &str,
) -> Result<HashMap<String, incident_workflow_runs::Stats>, Response> {
    let now = clock_micros(db).await.map_err(store_error)?;
    incident_workflow_runs::stats(db, org, now - 30 * MICROS_PER_DAY, now - MICROS_PER_DAY)
        .await
        .map_err(store_error)
}

#[cfg(feature = "enterprise")]
async fn workflow_with_stats(
    db: &DatabaseConnection,
    row: Model,
) -> Result<Json<Workflow>, Response> {
    let stat = load_stats(db, &row.org_id)
        .await?
        .remove(&row.id)
        .unwrap_or_default();
    workflow_view(row, stat).map(Json)
}

#[cfg(feature = "enterprise")]
async fn runs_page(
    db: &DatabaseConnection,
    org: &str,
    id: &str,
    cursor: Option<&str>,
    can_read_cases: bool,
) -> Result<RunPage, Response> {
    let (rows, next_cursor) = incident_workflow_runs::runs_page(db, org, id, cursor)
        .await
        .map_err(store_error)?;
    if rows.is_empty() {
        return Ok(RunPage {
            runs: Vec::new(),
            next_cursor,
        });
    }
    let ids: Vec<_> = rows.iter().map(|row| row.incident_id.as_str()).collect();
    let titles: HashMap<_, _> = alert_incidents::get_many_with(db, org, &ids)
        .await
        .map_err(store_error)?
        .into_iter()
        .filter(|row| !row.security_case || can_read_cases)
        .filter_map(|row| Some((row.id, row.title?)))
        .collect();
    let run_ids: Vec<_> = rows.iter().map(|row| row.id.as_str()).collect();
    let mut actions = actions_for_runs(db, &run_ids).await?;
    let runs = rows
        .into_iter()
        .map(|row| Run {
            actions: actions.remove(&row.id).unwrap_or_default(),
            id: row.id,
            title: titles.get(&row.incident_id).cloned(),
            incident_id: row.incident_id,
            activity_id: row.activity_id,
            state: row.state,
            created_at: row.created_at,
            ended_at: row.ended_at,
        })
        .collect();
    Ok(RunPage { runs, next_cursor })
}

#[cfg(feature = "enterprise")]
async fn actions_for_runs(
    db: &DatabaseConnection,
    ids: &[&str],
) -> Result<HashMap<String, Vec<RunAction>>, Response> {
    let mut actions = HashMap::<_, Vec<_>>::new();
    for action in incident_workflow_actions::actions_for_runs(db, ids)
        .await
        .map_err(store_error)?
    {
        let state = if action.skipped {
            "skipped".to_owned()
        } else {
            action.state
        };
        actions.entry(action.run_id).or_default().push(RunAction {
            position: action.position,
            action: action.action,
            state,
            error: action.error,
            effect_ref: action.effect_ref,
        });
    }
    Ok(actions)
}

#[cfg(feature = "enterprise")]
async fn validate_for_save(
    db: &DatabaseConnection,
    org: &str,
    workflow: &WorkflowInput,
) -> Result<(), Response> {
    workflow.validate().map_err(MetaHttpResponse::bad_request)?;
    let fields = incident_field_defs::list(db, org)
        .await
        .map_err(store_error)?;
    if let Some(key) = &workflow.trigger_field_key {
        find_field(&fields, key)?;
    }
    for condition in &workflow.conditions {
        match condition {
            Condition::Field { key, .. } => {
                find_field(&fields, key)?;
            }
            Condition::Type { values } => {
                for id in values {
                    validate_type(db, org, id).await?;
                }
            }
            Condition::OwnerTeam { values } => {
                for id in values {
                    validate_team(org, id).await?;
                }
            }
            Condition::Severity { .. }
            | Condition::Service { .. }
            | Condition::OpenedBy { .. }
            | Condition::Verdict { .. } => {}
        }
    }
    for action in &workflow.actions {
        validate_action(db, org, &fields, action).await?;
    }
    Ok(())
}

#[cfg(feature = "enterprise")]
async fn validate_action(
    db: &DatabaseConnection,
    org: &str,
    fields: &[FieldDef],
    action: &Action,
) -> Result<(), Response> {
    match action {
        Action::Notify { destination, .. } => {
            notify::resolve(org, destination, &[], NotificationKind::Incident)
                .await
                .map_err(|error| match error {
                    NotifyError::DestinationNotFound(_)
                    | NotifyError::NotAlertDestination(_)
                    | NotifyError::TemplateNotFound { .. } => MetaHttpResponse::bad_request(error),
                    error => store_error(error),
                })?;
        }
        Action::PageTeam { team_id } => validate_team(org, team_id).await?,
        Action::SetField { key, value } => {
            let field = find_field(fields, key)?;
            StoredValue::parse(field, value).map_err(MetaHttpResponse::bad_request)?;
        }
        Action::SetType { type_id } => validate_type(db, org, type_id).await?,
        Action::PublishStatusPage => {
            let settings = status_page::load_settings(org).await.map_err(store_error)?;
            if let Some(page) = settings.page_id
                && status_pages::get_page_by_id_with(db, org, &page)
                    .await
                    .map_err(store_error)?
                    .is_none()
            {
                return Err(MetaHttpResponse::bad_request(
                    "Configured incident status page was not found",
                ));
            }
        }
        Action::CreateChatChannel | Action::AddResponder { .. } => {}
    }
    Ok(())
}

#[cfg(feature = "enterprise")]
fn find_field<'a>(fields: &'a [FieldDef], key: &str) -> Result<&'a FieldDef, Response> {
    fields
        .iter()
        .find(|field| field.key == key && field.archived_at.is_none())
        .ok_or_else(|| MetaHttpResponse::bad_request(format!("Unknown incident field {key}")))
}

#[cfg(feature = "enterprise")]
async fn validate_team(org: &str, id: &str) -> Result<(), Response> {
    oncall_teams::get(org, id)
        .await
        .map_err(store_error)?
        .map(|_| ())
        .ok_or_else(|| MetaHttpResponse::bad_request(format!("Unknown on-call team {id}")))
}

#[cfg(feature = "enterprise")]
async fn validate_type(db: &DatabaseConnection, org: &str, id: &str) -> Result<(), Response> {
    incident_types::get(db, org, id)
        .await
        .map_err(store_error)?
        .filter(|kind| kind.archived_at.is_none())
        .map(|_| ())
        .ok_or_else(|| MetaHttpResponse::bad_request(format!("Unknown incident type {id}")))
}

#[cfg(feature = "enterprise")]
fn not_found() -> Response {
    MetaHttpResponse::not_found("Incident workflow not found")
}

#[cfg(feature = "enterprise")]
fn catalog_error(error: CatalogError) -> Response {
    match error {
        CatalogError::Invalid(message) => MetaHttpResponse::bad_request(message),
        CatalogError::NotFound => not_found(),
        CatalogError::Db(error) => store_error(error),
    }
}

#[cfg(feature = "enterprise")]
fn store_error(error: impl std::fmt::Display) -> Response {
    log::error!("[incidents] Workflow request failed: {error}");
    MetaHttpResponse::internal_error("Could not access incident workflows")
}

#[cfg(all(test, feature = "enterprise"))]
mod tests {
    use axum::{body::Body, http::header::CONTENT_TYPE};
    use serde_json::json;

    use super::*;

    #[tokio::test]
    async fn forbidden_and_unknown_actions_return_bad_request() {
        for kind in [
            "ack",
            "resolve",
            "lead",
            "merge",
            "mute",
            "take_ownership",
            "unknown",
        ] {
            let request = Request::builder()
                .header(CONTENT_TYPE, "application/json")
                .body(Body::from(
                    json!({
                        "name": "test",
                        "enabled": true,
                        "trigger": "incident_opened",
                        "conditions": [],
                        "actions": [{ "kind": kind }]
                    })
                    .to_string(),
                ))
                .unwrap();
            assert_eq!(
                body::<WorkflowInput>(request).await.unwrap_err().status(),
                StatusCode::BAD_REQUEST,
                "{kind}"
            );
        }
    }

    #[tokio::test]
    async fn autoresolve_verdict_rejects_unknown_values_and_resolve_with_bad_request() {
        let mut workflow = json!({
            "name": "test",
            "enabled": true,
            "trigger": "autoresolve_verdict",
            "conditions": [{"kind": "verdict", "values": ["held", "not_recovering"]}],
            "actions": [{"kind": "create_chat_channel"}]
        });
        let request = |workflow: &serde_json::Value| {
            Request::builder()
                .header(CONTENT_TYPE, "application/json")
                .body(Body::from(workflow.to_string()))
                .unwrap()
        };
        let input = body::<WorkflowInput>(request(&workflow)).await.unwrap();
        assert_eq!(input.trigger, Trigger::AutoResolveVerdict);
        input.validate().unwrap();

        workflow["conditions"][0]["values"] = json!(["worked"]);
        assert_eq!(
            body::<WorkflowInput>(request(&workflow))
                .await
                .unwrap_err()
                .status(),
            StatusCode::BAD_REQUEST,
        );
        workflow["conditions"] = json!([]);
        workflow["actions"] = json!([{"kind": "resolve"}]);
        for trigger in Trigger::ALL {
            workflow["trigger"] = json!(trigger);
            assert_eq!(
                body::<WorkflowInput>(request(&workflow))
                    .await
                    .unwrap_err()
                    .status(),
                StatusCode::BAD_REQUEST,
            );
        }
    }
}
