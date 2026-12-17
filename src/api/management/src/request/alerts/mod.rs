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

use std::{collections::HashMap as StdHashMap, str::FromStr};

use axum::{
    Json,
    extract::{OriginalUri, Path, Query},
    http::{
        HeaderMap, HeaderValue, StatusCode,
        header::{ETAG, IF_MATCH},
    },
    response::{IntoResponse, Response},
};
use axum_extra::extract::Query as ExtraQuery;
use config::meta::{
    alerts::{
        alert::{Alert as MetaAlert, AlertTypeFilter},
        state::AlertState,
    },
    audit::{AuditChange, ChangeAction, ObjectType},
    triggers::{ScheduledTriggerData, Trigger, TriggerModule},
};
use db::scheduler;
use hashbrown::HashMap;
use infra::db::{get_orm_client_ro, get_orm_client_rw};
use openobserve_api_common::{extractors::Headers, request::bulk_change};
use openobserve_core::{
    alerts::{
        ConditionListExt,
        alert::{self, AlertError},
        build_sql,
    },
    auth::UserEmail,
};
use svix_ksuid::Ksuid;
#[cfg(feature = "enterprise")]
use {
    openobserve_core::auth::{try_check_folder_write_permissions, try_check_permissions},
    openobserve_core::authz::unavailable::{
        AuthzUnavailable, SITE_PERMISSION_CHECK, require_permission, unavailable_response,
    },
    openobserve_core::authz::{StreamPermissionResourceType, check_stream_permissions},
    openobserve_core::background_access::{alert_sources, anomaly_config_sources, guard_write},
};

#[cfg(feature = "enterprise")]
use crate::models::alerts::requests::UpdateAnomalyAlertFields;
#[cfg(feature = "enterprise")]
use crate::models::alerts::responses::anomaly_list_items;
#[cfg(feature = "enterprise")]
use crate::request::security;
use crate::{
    common::meta::http::HttpResponse as MetaHttpResponse,
    models::alerts::{
        requests::{
            AlertBulkEnableRequest, CloneAlertRequestBody, CreateAlertRequestBody,
            EnableAlertQuery, GenerateSqlRequestBody, ListAlertsQuery, MoveAlertsRequestBody,
            UpdateAlertRequestBody, ValidateCompositeRequestBody,
        },
        responses::{
            AlertBulkEnableResponse, AlertGroupLabel, AlertGroupResponseItem,
            AlertGroupTransitionItem, BulkDeleteAlertResponse, CompositeTimelineLane,
            CompositeTimelineResponse, CompositeTimelineTransition, EnableAlertResponseBody,
            GenerateSqlMetadata, GenerateSqlResponseBody, GetAlertResponseBody,
            ListAlertGroupTransitionsResponseBody, ListAlertGroupsResponseBody,
            ListAlertsResponseBody, ListAlertsResponseBodyItem,
        },
    },
    request::{
        BulkDeleteRequest,
        dashboards::{get_folder, is_overwrite},
    },
};

pub mod ack;
pub mod auto_investigate;
pub mod chart_render;
pub mod deduplication;
pub mod destinations;
pub mod evaluate;
pub mod external_events;
pub mod history;
#[cfg(feature = "enterprise")]
pub mod history_summary;
pub mod incident_integrations;
pub mod incidents;
pub mod leases;
pub mod library;
pub mod mute;
pub mod rca_runs_org;
#[cfg(feature = "cloud")]
pub mod slack_oauth;
pub mod suppression;
pub mod templates;

/// Save warning for an alert that keeps a workflow the license does not grant.
const WORKFLOWS_LOCKED_WARNING: &str =
    "This alert's workflow will not run: Workflows is not included in your license.";

/// Save warning for an alert that keeps an on-call team the license does not grant.
const ONCALL_LOCKED_WARNING: &str =
    "This alert will not page its on-call team: On-Call is not included in your license.";

/// Stripped on export: re-importing this state would claim a model the destination never trained.
#[cfg(feature = "enterprise")]
const ANOMALY_EXPORT_STRIPPED_KEYS: &[&str] = &[
    "is_trained",
    "training_started_at",
    "training_completed_at",
    "last_processed_timestamp",
    "current_model_version",
    "status",
    "last_error",
    "retries",
    "last_failed_at",
    "last_alert_fired_at",
    "last_recovery_notified_at",
];

/// The caller's visible object set: `None` means no filtering, else (org-wide grant, objects).
pub(crate) type AlertVisibility = Option<(bool, hashbrown::HashSet<String>)>;

#[derive(serde::Serialize, utoipa::ToSchema)]
#[serde(untagged)]
#[allow(dead_code)]
enum CloneAlertVariants {
    Scheduled(Box<MetaAlert>),
    Composite(ClonedCompositeAlert),
    #[cfg(feature = "enterprise")]
    Anomaly(ClonedAnomalyConfig),
}

config::any_of_schema!(CloneAlertAnswer, CloneAlertVariants);

#[derive(serde::Serialize, utoipa::ToSchema)]
#[allow(dead_code)]
struct ClonedCompositeAlert {
    id: String,
    name: String,
    alert_type: String,
}

#[cfg(feature = "enterprise")]
#[derive(serde::Serialize, utoipa::ToSchema)]
#[allow(dead_code)]
struct ClonedAnomalyConfig {
    anomaly_id: String,
    org_id: String,
    name: String,
    stream_name: String,
    stream_type: String,
    folder_id: String,
    status: String,
    enabled: bool,
    alert_enabled: bool,
}

/// Reject an `oncall_team` that names no on-call team in this organization.
///
/// A mistyped or cross-org team id is not a loud failure later: routing takes
/// `alerts.oncall_team` as its highest-precedence tier, finds no such team, and
/// the page reaches nobody. Save is the one moment when somebody is looking, so
/// the id is checked here rather than at 3am.
///
/// `None` — absent, `null` or an empty string — clears the binding and is always
/// allowed.
async fn validate_oncall_team(org_id: &str, team_id: Option<&str>) -> Result<(), Response> {
    let Some(team_id) = team_id else {
        return Ok(());
    };
    // `get` filters on org_id, so a real team belonging to another tenant reads
    // as "not found" — which is exactly the answer this alert deserves.
    match infra::table::oncall_teams::get(org_id, team_id).await {
        Ok(Some(_)) => Ok(()),
        Ok(None) => Err(MetaHttpResponse::bad_request(format!(
            "oncall_team `{team_id}` is not an on-call team in this organization"
        ))),
        Err(e) => {
            log::error!("[alerts] validating oncall_team: {e}");
            Err(MetaHttpResponse::internal_error(e.to_string()))
        }
    }
}

/// Operator-off is not locked: it hides the feature, and nothing was taken from this license.
fn workflows_locked() -> bool {
    #[cfg(feature = "enterprise")]
    {
        o2_enterprise::enterprise::common::config::get_config()
            .common
            .workflows_enabled
            && !o2_enterprise::enterprise::license::check_features(&[
                config::meta::feature::Feature::Workflows,
            ])
    }
    #[cfg(not(feature = "enterprise"))]
    false
}

fn oncall_locked() -> bool {
    #[cfg(feature = "enterprise")]
    {
        o2_enterprise::enterprise::oncall::is_unlicensed()
    }
    #[cfg(not(feature = "enterprise"))]
    false
}

fn locked_target_warnings(
    has_workflows: bool,
    has_oncall_team: bool,
    workflows_locked: bool,
    oncall_locked: bool,
) -> Vec<String> {
    [
        (has_workflows && workflows_locked).then_some(WORKFLOWS_LOCKED_WARNING),
        (has_oncall_team && oncall_locked).then_some(ONCALL_LOCKED_WARNING),
    ]
    .into_iter()
    .flatten()
    .map(str::to_string)
    .collect()
}

/// Warnings, not refusals, for a save that succeeded; an explicit team gets no routing advice.
async fn save_warnings(
    _org_id: &str,
    alert: &MetaAlert,
    workflows_locked: bool,
    oncall_locked: bool,
) -> Vec<String> {
    let has_oncall_team = alert
        .oncall_team
        .as_deref()
        .is_some_and(|t| !t.trim().is_empty());
    let mut warnings = locked_target_warnings(
        !alert.workflows.is_empty(),
        has_oncall_team,
        workflows_locked,
        oncall_locked,
    );
    warnings.extend(openobserve_core::alerts::suppression::save_warnings(alert));
    #[cfg(feature = "enterprise")]
    {
        if has_oncall_team {
            return warnings;
        }
        let rules = match o2_enterprise::enterprise::oncall::routing::list_rules(_org_id).await {
            Ok(rules) => rules,
            Err(e) => {
                // Never fails the save: the alert is already stored, and an
                // advisory that cannot be computed is not an error the caller
                // can act on.
                log::error!("[alerts] reading ownership rules for save-time warnings: {e}");
                return warnings;
            }
        };
        let semantic_groups = db::system_settings::get_semantic_field_groups(_org_id).await;
        warnings.extend(o2_enterprise::enterprise::oncall::routing::paging_warnings(
            &semantic_groups,
            &alert.query_condition,
            &rules,
        ));
    }
    warnings
}

/// Which of these targets need a name from us; a blank team id is no team.
fn locked_target_ids<'a>(
    workflows: &'a [String],
    oncall_team: Option<&'a str>,
    workflows_unusable: bool,
    oncall_locked: bool,
) -> (&'a [String], Option<&'a str>) {
    (
        if workflows_unusable { workflows } else { &[] },
        oncall_team.filter(|team| oncall_locked && !team.trim().is_empty()),
    )
}

/// A target with no readable name stays out, so the form shows its fallback label.
fn known_target_names(
    read: Vec<(String, Option<String>)>,
) -> std::collections::HashMap<String, String> {
    read.into_iter()
        .filter_map(|(id, name)| Some((id, name?)))
        .collect()
}

/// Operator-off counts too: the form skips its workflow fetch then, yet shows the chip by name.
fn workflows_unusable() -> bool {
    #[cfg(feature = "enterprise")]
    {
        workflows_locked()
            || !o2_enterprise::enterprise::common::config::get_config()
                .common
                .workflows_enabled
    }
    #[cfg(not(feature = "enterprise"))]
    false
}

#[cfg(feature = "enterprise")]
async fn workflow_name(org_id: &str, id: &str) -> Option<String> {
    openobserve_core::workflows::get_workflow_by_id(org_id, id)
        .await
        .inspect_err(|e| log::warn!("[alerts] reading workflow {id} for its name: {e}"))
        .ok()
        .flatten()
        .map(|workflow| workflow.name)
}

#[cfg(not(feature = "enterprise"))]
async fn workflow_name(_org_id: &str, _id: &str) -> Option<String> {
    None
}

/// The names the edit form cannot fetch itself, because a locked target's own routes refuse it.
async fn locked_target_names(
    org_id: &str,
    workflows: &[String],
    oncall_team: Option<&str>,
) -> std::collections::HashMap<String, String> {
    let (workflows, oncall_team) = locked_target_ids(
        workflows,
        oncall_team,
        workflows_unusable(),
        oncall_locked(),
    );
    let mut read = Vec::with_capacity(workflows.len() + 1);
    for id in workflows {
        read.push((id.clone(), workflow_name(org_id, id).await));
    }
    if let Some(id) = oncall_team {
        let name = infra::table::oncall_teams::get(org_id, id)
            .await
            .inspect_err(|e| log::warn!("[alerts] reading on-call team {id} for its name: {e}"))
            .ok()
            .flatten()
            .map(|team| team.name);
        read.push((id.to_string(), name));
    }
    known_target_names(read)
}

/// Reject a `runbook_url` that is not a link.
///
/// Refused at save, when somebody is looking, rather than stored and left to
/// fail at read. A runbook is read at exactly one moment — the middle of a page
/// — and "the link does nothing" is then indistinguishable from "there is no
/// runbook".
///
/// `None` clears the link and is always allowed.
fn validate_runbook_url(url: Option<&str>) -> Result<(), Response> {
    let Some(url) = url else {
        return Ok(());
    };
    config::meta::alerts::alert::normalize_runbook_url(url)
        .map(|_| ())
        .map_err(MetaHttpResponse::bad_request)
}

/// Removes the runtime/training keys from an anomaly config's export payload, in place.
#[cfg(feature = "enterprise")]
fn strip_anomaly_runtime_state(obj: &mut serde_json::Map<String, serde_json::Value>) {
    for &key in ANOMALY_EXPORT_STRIPPED_KEYS {
        obj.remove(key);
    }
}

/// CreateAlert
#[utoipa::path(
    post,
    path = "/v2/{org_id}/alerts",
    context_path = "/api",
    tag = "Alerts",
    operation_id = "CreateAlert",
    summary = "Create new alert",
    description = "Creates a new alert with specified conditions, triggers, and notifications. Users can define custom queries, thresholds, and notification destinations to monitor their data and receive timely alerts when conditions are met.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("folder" = Option<String>, Query, description = "Folder ID for the alert. Authoritative: it overrides any folder_id in the body. The default folder is used when absent."),
      ),
    request_body(content = inline(CreateAlertRequestBody), description = "Alert data", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = MetaHttpResponse),
        (status = 400, description = "Error",   content_type = "application/json", body = ()),
        (status = 403, description = "Forbidden", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false, "description": "Create a new alert rule with flexible query options. Set the top-level folder argument to the destination alert folder ID. IMPORTANT: Keep a name the user gave exactly as written (it may not contain spaces, /, :, #, ?, &, % or quotes); use snake_case only for a name you pick yourself. Destinations must name existing destinations and may be empty. QueryCondition supports 3 query types: (1) Custom - uses conditions, aggregation, vrl_function, search_event_type, multi_time_range; (2) SQL - uses sql, vrl_function, search_event_type; (3) PromQL - uses promql, promql_condition, multi_time_range", "category": "alerts"}))
    )
)]
pub async fn create_alert(
    Path(org_id): Path<String>,
    OriginalUri(uri): OriginalUri,
    Headers(user_email): Headers<UserEmail>,
    Json(req_body): Json<CreateAlertRequestBody>,
) -> Response {
    let query_str = uri.query().unwrap_or("");
    let folder_id = get_folder(query_str);

    // The body folder is ignored in favour of the gated `?folder=`. Rejecting a
    // disagreement rather than silently creating elsewhere: a client that sets
    // only the body field would otherwise land in the default folder unnoticed.
    if let Some(body_folder) = req_body.folder_id.as_deref().filter(|f| !f.is_empty())
        && body_folder != folder_id
    {
        return MetaHttpResponse::bad_request(format!(
            "folder_id in the body ({body_folder}) disagrees with the folder query parameter ({folder_id}); send the folder as ?folder= only"
        ));
    }

    if req_body.lease.is_some()
        && matches!(
            req_body.alert_type,
            Some(AlertTypeFilter::AnomalyDetection | AlertTypeFilter::Composite)
        )
    {
        return MetaHttpResponse::bad_request(
            "Only a scheduled or real-time alert can be created as a temporary alert",
        );
    }
    let lease = req_body.lease.clone();

    // Anomaly detection path: delegate to anomaly config creation (enterprise only).
    #[cfg(feature = "enterprise")]
    if req_body.alert_type == Some(AlertTypeFilter::AnomalyDetection) {
        return create_anomaly_alert(&org_id, user_email.user_id, req_body, &folder_id).await;
    }
    if req_body.alert_type == Some(AlertTypeFilter::Composite) {
        return create_composite_alert(&org_id, &folder_id, user_email.user_id, req_body).await;
    }
    let overwrite = is_overwrite(query_str);
    let mut alert: MetaAlert = req_body.into();
    #[cfg(feature = "enterprise")]
    if let Err(resp) = security::guard_siem(
        &org_id,
        &user_email.user_id,
        "POST",
        security::marks_siem(alert.context_attributes.as_ref()),
    )
    .await
    {
        return resp;
    }
    #[cfg(feature = "enterprise")]
    if let Err(resp) = security::validate_detection(&org_id, Some(&folder_id), &alert).await {
        return resp;
    }
    // An import or `?overwrite=true` naming a stored detection's id must not rewrite its query.
    #[cfg(feature = "enterprise")]
    if let Some(alert_id) = alert.id
        && let Err(resp) =
            security::guard_detection_definition(&org_id, &user_email.user_id, alert_id, &alert)
                .await
    {
        return resp;
    }
    if let Err(resp) = validate_oncall_team(&org_id, alert.oncall_team.as_deref()).await {
        return resp;
    }
    if let Err(resp) = validate_runbook_url(alert.runbook_url.as_deref()) {
        return resp;
    }
    if alert.owner.clone().filter(|o| !o.is_empty()).is_none() {
        alert.owner = Some(user_email.user_id.clone());
    }
    #[cfg(feature = "enterprise")]
    if let Err(resp) =
        guard_alert_create(&org_id, &user_email.user_id, &folder_id, &alert, overwrite).await
    {
        return resp;
    }
    alert.last_edited_by = Some(user_email.user_id.clone());

    let client = get_orm_client_rw().await;
    let created = match &lease {
        Some(spec) => openobserve_core::alerts::leases::create_leased(
            &org_id,
            &folder_id,
            alert,
            overwrite,
            spec,
            &user_email.user_id,
        )
        .await
        .map(|(alert, _)| alert)
        .map_err(leases::error_response),
        None => alert::create(client, &org_id, &folder_id, alert, overwrite)
            .await
            .map_err(Into::into),
    };
    match created {
        Ok(v) => {
            let warnings = save_warnings(&org_id, &v, workflows_locked(), oncall_locked()).await;
            let id = v.id.map(|id| id.to_string()).unwrap_or_default();
            AuditChange::created(ObjectType::Alert, &id).attach(MetaHttpResponse::json(
                MetaHttpResponse::message(StatusCode::OK, "Alert saved")
                    .with_id(id)
                    .with_name(v.name)
                    .with_warnings(warnings),
            ))
        }
        Err(resp) => resp,
    }
}

async fn create_composite_alert(
    org_id: &str,
    folder_id: &str,
    user_id: String,
    req: CreateAlertRequestBody,
) -> Response {
    if let Some(field) = req.composite_unsupported_field() {
        return composite_field_error(
            StatusCode::BAD_REQUEST,
            "composite_unsupported_field",
            field,
            "field is not supported for composite alerts",
        );
    }
    let Some(condition) = req.composite_condition.clone() else {
        return composite_machine_error(
            StatusCode::BAD_REQUEST,
            "composite_condition_required",
            "composite_condition is required",
        );
    };
    #[cfg(feature = "enterprise")]
    match composite_unauthorized_children(org_id, &user_id, &condition.expression).await {
        Ok(Some(children)) => return composite_access_error(children),
        Ok(None) => {}
        Err(err) => return unavailable_response(SITE_PERMISSION_CHECK, err),
    }
    #[cfg(feature = "enterprise")]
    if let Err(resp) = security::guard_siem(
        org_id,
        &user_id,
        "POST",
        security::marks_siem(req.alert.context_attributes.as_ref()),
    )
    .await
    {
        return resp;
    }
    let input = composite_input(None, org_id, folder_id, user_id, req.alert, condition);
    match openobserve_core::alerts::composite::create_composite(input).await {
        Ok(definition) => {
            let warnings = composite_save_warnings(&definition, workflows_locked());
            let change = AuditChange::created(ObjectType::CompositeAlert, &definition.id);
            change.attach(composite_created_response(
                definition.id,
                definition.name,
                warnings,
            ))
        }
        Err(error) => composite_error_response(error),
    }
}

async fn update_composite_alert(
    org_id: &str,
    id: &str,
    user_id: String,
    req: UpdateAlertRequestBody,
) -> Response {
    if let Some(field) = req.composite_unsupported_field() {
        return composite_field_error(
            StatusCode::BAD_REQUEST,
            "composite_unsupported_field",
            field,
            "field is not supported for composite alerts",
        );
    }
    let Some(condition) = req.composite_condition.clone() else {
        return composite_machine_error(
            StatusCode::BAD_REQUEST,
            "composite_condition_required",
            "composite_condition is required",
        );
    };
    #[cfg(feature = "enterprise")]
    match composite_unauthorized_children(org_id, &user_id, &condition.expression).await {
        Ok(Some(children)) => return composite_access_error(children),
        Ok(None) => {}
        Err(err) => return unavailable_response(SITE_PERMISSION_CHECK, err),
    }
    // A failed read must not pass for "no stored composite": the checks below read the stored row.
    let current = match openobserve_core::alerts::composite::get_composite(org_id, id).await {
        Ok(current) => current,
        Err(error) => return composite_error_response(error),
    };
    #[cfg(feature = "enterprise")]
    if let Some(current) = &current
        && let Err(res) = composite_subject_guard(&current.definition, &user_id, "PUT").await
    {
        return res;
    }
    #[cfg(feature = "enterprise")]
    if let Err(resp) = security::guard_siem(
        org_id,
        &user_id,
        "POST",
        security::marks_siem(req.alert.context_attributes.as_ref())
            || current
                .as_ref()
                .is_some_and(|current| security::composite_marks_siem(&current.definition)),
    )
    .await
    {
        return resp;
    }
    #[cfg(feature = "enterprise")]
    let stored_owner = current
        .as_ref()
        .map(|current| current.definition.owner.clone());
    #[cfg(feature = "enterprise")]
    let named_owner = req.alert.owner.clone();
    let folder_id = current
        .map(|current| current.definition.folder_id)
        .unwrap_or_else(|| "default".to_string());
    #[cfg_attr(not(feature = "enterprise"), allow(unused_mut))]
    let mut input = composite_input(
        Some(id.to_string()),
        org_id,
        &folder_id,
        user_id,
        req.alert,
        condition,
    );
    #[cfg(feature = "enterprise")]
    if let Some(stored) = stored_owner {
        input.owner = updated_owner(named_owner, stored);
    }
    match openobserve_core::alerts::composite::update_composite(id, input).await {
        Ok(definition) => composite_change(id).attach(composite_updated_response(
            composite_save_warnings(&definition, workflows_locked()),
        )),
        Err(error) => composite_error_response(error),
    }
}

/// Composites have no on-call team of their own, so a locked workflow is their one warning.
fn composite_save_warnings(
    definition: &infra::table::entity::alert_composites::Model,
    workflows_locked: bool,
) -> Vec<String> {
    let alert = openobserve_core::alerts::composite::notification_alert(definition);
    locked_target_warnings(!alert.workflows.is_empty(), false, workflows_locked, false)
}

fn composite_created_response(id: String, name: String, warnings: Vec<String>) -> Response {
    MetaHttpResponse::json(
        MetaHttpResponse::message(StatusCode::OK, "Alert saved")
            .with_id(id)
            .with_name(name)
            .with_warnings(warnings),
    )
}

/// Composites share the alert routes, whose authorization names them as alerts.
fn composite_change(id: &str) -> AuditChange {
    AuditChange {
        object_type: Some(ObjectType::CompositeAlert),
        object_id: Some(id.to_string()),
        ..Default::default()
    }
}

fn composite_updated_response(warnings: Vec<String>) -> Response {
    MetaHttpResponse::json(
        MetaHttpResponse::message(StatusCode::OK, "Alert Updated").with_warnings(warnings),
    )
}

/// Only a named owner moves ownership; an omitted or empty one keeps `stored`.
#[cfg(feature = "enterprise")]
fn updated_owner(named: Option<String>, stored: Option<String>) -> Option<String> {
    named.filter(|owner| !owner.is_empty()).or(stored)
}

/// The save's own checks answer first, so a bad body is never reported as a refused read.
#[cfg(feature = "enterprise")]
async fn guard_alert_create(
    org_id: &str,
    user_id: &str,
    folder_id: &str,
    alert: &MetaAlert,
    overwrite: bool,
) -> Result<(), Response> {
    if !openobserve_core::background_access::rbac_enforced().await {
        return Ok(());
    }
    let prepared = alert::validate_save(org_id, Some(folder_id), alert, true, overwrite)
        .await
        .map_err(Response::from)?;
    guard_write(org_id, user_id, &alert_sources(org_id, &prepared)).await?;
    guard_suppression(org_id, user_id, &prepared).await
}

/// The referenced alerts and folders of a rule the save accepted must be readable by the saver.
#[cfg(feature = "enterprise")]
async fn guard_suppression(org_id: &str, user_id: &str, alert: &MetaAlert) -> Result<(), Response> {
    match alert.suppression.as_ref().map(|stored| stored.parsed()) {
        Some(Ok(rule)) => {
            suppression::guard_references(org_id, user_id, rule, alert.stream_type).await
        }
        _ => Ok(()),
    }
}

#[cfg(feature = "enterprise")]
async fn composite_unauthorized_children(
    org_id: &str,
    user_id: &str,
    expression: &str,
) -> Result<Option<Vec<String>>, AuthzUnavailable> {
    use config::meta::alerts::composite::{collect_references, parse_expr};
    let Ok(parsed) = parse_expr(expression) else {
        return Ok(None);
    };
    let Ok(references) = collect_references(&parsed) else {
        return Ok(None);
    };
    let ids: Vec<&str> = references.iter().map(String::as_str).collect();
    let hidden_siem = security::hidden_siem_among(org_id, user_id, &ids).await?;
    let mut unauthorized = Vec::new();
    for id in references {
        if hidden_siem.contains(&id)
            || !try_check_permissions(
                &id, org_id, user_id, "alerts", "GET", None, false, true, false,
            )
            .await?
        {
            unauthorized.push(id);
        }
    }
    Ok((!unauthorized.is_empty()).then_some(unauthorized))
}

/// Authorize the composite itself (not just its children): 403 when the caller may not access
/// it, 503 when OpenFGA cannot answer. Mirrors `move_composite`'s subject check.
#[cfg(feature = "enterprise")]
async fn composite_subject_guard(
    definition: &infra::table::entity::alert_composites::Model,
    user_id: &str,
    method: &str,
) -> Result<(), Response> {
    let answer = composite_subject_check(definition, user_id, method).await;
    require_permission(answer, "Unauthorized Access")
}

#[cfg(feature = "enterprise")]
async fn composite_subject_check(
    definition: &infra::table::entity::alert_composites::Model,
    user_id: &str,
    method: &str,
) -> Result<bool, AuthzUnavailable> {
    try_check_permissions(
        &definition.id,
        &definition.org,
        user_id,
        "alerts",
        method,
        Some(&definition.folder_id),
        false,
        true,
        false,
    )
    .await
}

fn composite_input(
    id: Option<String>,
    org_id: &str,
    folder_id: &str,
    user_id: String,
    alert: crate::models::alerts::Alert,
    condition: crate::models::alerts::requests::CompositeCondition,
) -> openobserve_core::alerts::composite::CompositeCreate {
    openobserve_core::alerts::composite::CompositeCreate {
        id,
        org: org_id.to_string(),
        folder_id: folder_id.to_string(),
        name: alert.name,
        description: Some(alert.description).filter(|value| !value.is_empty()),
        expression: condition.expression,
        warning_counts_as_firing: condition.warning_counts_as_firing,
        stale_child_policy: condition.stale_child_policy.storage_id(),
        destinations: alert.destinations,
        template: alert.template.filter(|s| !s.is_empty()),
        context_attributes: alert
            .context_attributes
            .map(|value| serde_json::json!(value)),
        enabled: alert.enabled,
        silence_seconds: alert.trigger_condition.silence_minutes * 60,
        creates_incident: alert.creates_incident,
        workflows: alert.workflows,
        priority: alert.priority.map(|value| value.to_i32()),
        tags: alert.tags,
        owner: alert.owner.or_else(|| Some(user_id.clone())),
        last_edited_by: Some(user_id),
        pending_period_sec: alert.pending_period_sec,
        incident_title_template: alert
            .incident_title_template
            .filter(|t| !t.trim().is_empty()),
    }
}

async fn composite_detail_response(
    composite: infra::table::alert_composites::CompositeWithChildren,
    _user_id: Option<&str>,
) -> Response {
    let definition = composite.definition;
    #[cfg(feature = "enterprise")]
    if let Some(user_id) = _user_id
        && let Err(res) = composite_subject_guard(&definition, user_id, "GET").await
    {
        return res;
    }
    #[cfg(feature = "enterprise")]
    if let Some(user_id) = _user_id
        && let Err(resp) = security::guard_siem_composite(&definition, user_id, "GET").await
    {
        return resp;
    }
    let locked_names = locked_target_names(
        &definition.org,
        &openobserve_core::alerts::composite::notification_alert(&definition).workflows,
        None,
    )
    .await;
    let scheduler_job_present = infra::scheduler::get(
        &definition.org,
        TriggerModule::CompositeAlert,
        &definition.id,
    )
    .await
    .is_ok();
    let db = get_orm_client_ro().await;

    // Evaluate exactly as the scheduler would (system context, no child query).
    // Inaccessible children are masked below; a failed evaluation degrades to
    // nulls rather than failing the whole read.
    let evaluation = openobserve_core::alerts::composite::evaluate_definition(
        db,
        &definition,
        &composite.children,
    )
    .await
    .ok();
    let evaluated_by_id = evaluation
        .as_ref()
        .map(|evaluation| {
            evaluation
                .children
                .iter()
                .map(|child| (child.alert_id.clone(), child.clone()))
                .collect::<std::collections::HashMap<_, _>>()
        })
        .unwrap_or_default();
    let composite_state = infra::table::alert_states::get(
        &definition.id,
        config::meta::alerts::state::ROLLUP_GROUP_KEY,
    )
    .await
    .ok()
    .flatten();

    // Resolve every child in a fixed pair of queries (`resolve_many`) instead of
    // one `resolve_by_id` per child on the hot detail read path.
    let child_ids: Vec<String> = composite
        .children
        .iter()
        .map(|child| child.child_alert_id.clone())
        .collect();
    let resolutions = infra::table::alert_composites::resolve_many(db, &definition.org, &child_ids)
        .await
        .unwrap_or_default();

    #[cfg(feature = "enterprise")]
    let hidden_siem = match _user_id {
        Some(user_id) => {
            let ids: Vec<&str> = child_ids.iter().map(String::as_str).collect();
            match security::hidden_siem_among(&definition.org, user_id, &ids).await {
                Ok(hidden) => hidden,
                Err(err) => return unavailable_response(SITE_PERMISSION_CHECK, err),
            }
        }
        None => Default::default(),
    };
    let mut children = Vec::with_capacity(composite.children.len());
    for child in composite.children {
        #[cfg(feature = "enterprise")]
        let child_authorized = match _user_id {
            Some(user_id) if !hidden_siem.contains(&child.child_alert_id) => {
                match try_check_permissions(
                    &child.child_alert_id,
                    &definition.org,
                    user_id,
                    "alerts",
                    "GET",
                    None,
                    false,
                    true,
                    false,
                )
                .await
                {
                    Ok(allowed) => allowed,
                    Err(err) => return unavailable_response(SITE_PERMISSION_CHECK, err),
                }
            }
            Some(_) => false,
            None => false,
        };
        #[cfg(not(feature = "enterprise"))]
        let child_authorized = true;
        if !child_authorized {
            // Redact the KSUID: an inaccessible child must not leak its stable
            // alert_id to a caller who cannot read it.
            children.push(serde_json::json!({
                "alert_id": null,
                "accessible": false,
            }));
            continue;
        }
        let (name, alert_type, folder_id, enabled) = match resolutions.get(&child.child_alert_id) {
            Some(infra::table::alert_composites::Resolution::Alert(alert)) => (
                Some(alert.name.clone()),
                Some(if alert.slo_id.is_some() {
                    "slo"
                } else {
                    "scheduled"
                }),
                Some(alert.folder_id.clone()),
                Some(alert.enabled),
            ),
            Some(infra::table::alert_composites::Resolution::Composite(composite)) => (
                Some(composite.name.clone()),
                Some("composite"),
                Some(composite.folder_id.clone()),
                Some(composite.enabled),
            ),
            _ => (None, None, None, None),
        };
        let evaluated = evaluated_by_id.get(&child.child_alert_id);
        children.push(serde_json::json!({
            "alert_id": child.child_alert_id,
            "accessible": name.is_some(),
            "name": name,
            "alert_type": alert_type,
            "folder_id": folder_id,
            "enabled": enabled,
            "level": evaluated.and_then(|child| child.level).map(|level| level.to_string()),
            "level_at": evaluated.and_then(|child| child.level_at),
            "effective_cadence_seconds": null,
            "stale_deadline": evaluated.map(|child| child.stale_deadline),
            "stale": evaluated.map(|child| child.stale).unwrap_or(true),
            "truth": evaluated.map(|child| child.truth).unwrap_or(false),
        }));
    }
    let evaluation_json = evaluation.map(|evaluation| {
        serde_json::json!({
            "result": evaluation.result,
            "level": evaluation.level.to_string(),
            "evaluated_at": composite_state.and_then(|state| state.level_at),
        })
    });
    let mut detail = serde_json::json!({
        "id": definition.id,
        "alert_type": "composite",
        "folderId": definition.folder_id,
        "name": definition.name,
        "description": definition.description,
        "enabled": definition.enabled,
        "destinations": definition.destinations,
        "template": definition.template,
        "context_attributes": definition.context_attributes,
        "trigger_condition": { "silence": definition.silence_seconds / 60 },
        "creates_incident": definition.creates_incident,
        "workflows": definition.workflows,
        "priority": definition.priority,
        "tags": definition.tags,
        "scheduler_job_present": scheduler_job_present,
        "composite_condition": {
            "expression": definition.expression,
            "warning_counts_as_firing": definition.warning_counts_as_firing,
            "stale_child_policy": stale_policy_name(definition.stale_child_policy),
        },
        "children": children,
        "evaluation": evaluation_json,
        "pending_period_sec": definition.pending_period_sec,
        "incident_title_template": definition.incident_title_template,
    });
    if !locked_names.is_empty() {
        detail["locked_target_names"] = serde_json::json!(locked_names);
    }
    MetaHttpResponse::json(detail)
}

fn composite_list_item(
    definition: infra::table::entity::alert_composites::Model,
    folder_name: &str,
    trigger_data: &mut HashMap<String, Trigger>,
) -> Option<ListAlertsResponseBodyItem> {
    let alert_id = Ksuid::from_str(&definition.id).ok()?;
    let tags = definition
        .tags
        .and_then(|tags| serde_json::from_value(tags).ok())
        .unwrap_or_default();

    let (last_triggered_at, last_satisfied_at) =
        if let Some(trigger) = trigger_data.remove(&alert_id.to_string()) {
            (
                trigger.end_time,
                serde_json::from_str::<ScheduledTriggerData>(&trigger.data)
                    .ok()
                    .and_then(|trigger_data| trigger_data.last_satisfied_at),
            )
        } else {
            (None, None)
        };

    Some(ListAlertsResponseBodyItem {
        alert_id,
        folder_id: definition.folder_id.clone(),
        folder_name: folder_name.to_string(),
        name: definition.name,
        owner: definition.owner,
        description: definition.description,
        alert_type: "composite".to_string(),
        // Composites watch their children's outcomes, not a stream.
        stream_name: None,
        stream_type: None,
        condition: None,
        trigger_condition: None,
        enabled: definition.enabled,
        last_triggered_at,
        last_satisfied_at,
        is_real_time: false,
        last_trained_at: None,
        status: None,
        last_error: None,
        last_outcome: None,
        last_outcome_at: None,
        last_outcome_since: None,
        level: None,
        level_since: None,
        priority: definition.priority.map(|value| value as u8),
        oncall_team: None,
        tags,
        destinations: Vec::new(),
        template: None,
        groups_observed: None,
        groups_firing: None,
        groups_observed_is_lower_bound: None,
        groups_firing_is_lower_bound: None,
        child_count: None,
        referenced_by_composite_count: None,
        expression_summary: None,
        active_downtime: None,
        firing_started_at: None,
        ack: None,
        leases: vec![],
        incident: None,
        has_suppression: false,
        suppression_summary: None,
        downtime_dimensions: Default::default(),
        context_attributes: None,
    })
}

fn stale_policy_name(value: i16) -> &'static str {
    match value {
        1 => "treat_as_false",
        2 => "treat_as_true",
        _ => "use_last_state",
    }
}

fn composite_error_response(
    error: openobserve_core::alerts::composite::CompositeServiceError,
) -> Response {
    use openobserve_core::alerts::composite::CompositeServiceError;
    match error {
        CompositeServiceError::ClientSuppliedId => composite_machine_error(
            StatusCode::BAD_REQUEST,
            "composite_unsupported_field",
            error,
        ),
        CompositeServiceError::InvalidExpression(_) => composite_machine_error(
            StatusCode::BAD_REQUEST,
            "composite_invalid_expression",
            error,
        ),
        CompositeServiceError::ChildNotAccessible(children) => composite_access_error(children),
        CompositeServiceError::ChildNotEligible(_) => {
            composite_machine_error(StatusCode::BAD_REQUEST, "child_not_eligible", error)
        }
        CompositeServiceError::ChildIsComposite(_) => {
            composite_machine_error(StatusCode::BAD_REQUEST, "child_is_composite", error)
        }
        CompositeServiceError::NotFound => {
            composite_machine_error(StatusCode::NOT_FOUND, "composite_not_found", error)
        }
        CompositeServiceError::FolderNotFound => {
            composite_machine_error(StatusCode::NOT_FOUND, "composite_folder_not_found", error)
        }
        CompositeServiceError::ChildReferenced(_) => {
            composite_machine_error(StatusCode::CONFLICT, "child_referenced", error)
        }
        CompositeServiceError::Lock(_) => composite_machine_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "composite_graph_lock_unavailable",
            error,
        ),
        CompositeServiceError::WritesDisabled => composite_machine_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "composite_writes_disabled",
            error,
        ),
        CompositeServiceError::PermissionDenied => {
            composite_machine_error(StatusCode::FORBIDDEN, "permission_denied", error)
        }
        CompositeServiceError::AuthzUnavailable(e) => {
            openobserve_core::authz::unavailable::unavailable_response(
                openobserve_core::authz::unavailable::SITE_PERMISSION_CHECK,
                e,
            )
        }
        CompositeServiceError::Database(_) | CompositeServiceError::Scheduler(_) => {
            composite_machine_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "composite_internal_error",
                error,
            )
        }
        CompositeServiceError::NegativePendingPeriod => {
            composite_machine_error(StatusCode::BAD_REQUEST, "negative_pending_period", error)
        }
        CompositeServiceError::JiraDestinationNotSupported(_) => composite_machine_error(
            StatusCode::BAD_REQUEST,
            "jira_destination_not_supported",
            error,
        ),
        CompositeServiceError::NotificationTarget(error) => error.into(),
    }
}

fn composite_machine_error(status: StatusCode, code: &str, message: impl ToString) -> Response {
    (
        status,
        Json(serde_json::json!({
            "code": code,
            "message": message.to_string(),
        })),
    )
        .into_response()
}

fn composite_access_error(children: Vec<String>) -> Response {
    (
        StatusCode::FORBIDDEN,
        Json(serde_json::json!({
            "code": "child_not_accessible",
            "message": "one or more child alerts are not accessible",
            "children": children.into_iter().map(|alert_id| serde_json::json!({
                "alert_id": alert_id,
                "accessible": false,
            })).collect::<Vec<_>>(),
        })),
    )
        .into_response()
}

fn composite_field_error(
    status: StatusCode,
    code: &str,
    field: &str,
    message: impl ToString,
) -> Response {
    (
        status,
        Json(serde_json::json!({
            "code": code,
            "message": message.to_string(),
            "field": field,
        })),
    )
        .into_response()
}

#[utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/composites/validate",
    context_path = "/api",
    tag = "Alerts",
    operation_id = "ValidateCompositeAlert",
    summary = "Validate a composite alert condition",
    description = "Parses and validates a composite alert's boolean expression over child alert IDs and returns the canonical form, resolved children, and an advisory result without persisting anything.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    request_body(content = inline(ValidateCompositeRequestBody), content_type = "application/json"),
    responses((status = 200, body = crate::models::alerts::responses::CompositeValidationResponse)),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})),
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "create"}))
    )
)]
pub async fn validate_composite_alert(
    Path(org_id): Path<String>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    Json(request): Json<ValidateCompositeRequestBody>,
) -> Response {
    use config::meta::alerts::composite::{collect_references, parse_expr};
    let parsed = match parse_expr(&request.composite_condition.expression) {
        Ok(parsed) => parsed,
        Err(error) => {
            return composite_machine_error(
                StatusCode::BAD_REQUEST,
                "composite_invalid_expression",
                error,
            );
        }
    };
    let references = match collect_references(&parsed) {
        Ok(references) => references,
        Err(error) => {
            return composite_machine_error(
                StatusCode::BAD_REQUEST,
                "composite_invalid_expression",
                error,
            );
        }
    };
    #[cfg(feature = "enterprise")]
    let mut inaccessible = Vec::new();
    #[cfg(not(feature = "enterprise"))]
    let mut inaccessible = Vec::new();
    #[cfg(feature = "enterprise")]
    let hidden_siem = {
        let ids: Vec<&str> = references.iter().map(String::as_str).collect();
        match security::hidden_siem_among(&org_id, &user_email.user_id, &ids).await {
            Ok(hidden) => hidden,
            Err(err) => return unavailable_response(SITE_PERMISSION_CHECK, err),
        }
    };
    #[cfg(feature = "enterprise")]
    for id in &references {
        if hidden_siem.contains(id) {
            inaccessible.push(id.clone());
            continue;
        }
        match try_check_permissions(
            id,
            &org_id,
            &user_email.user_id,
            "alerts",
            "GET",
            None,
            false,
            true,
            false,
        )
        .await
        {
            Ok(true) => {}
            Ok(false) => inaccessible.push(id.clone()),
            Err(err) => return unavailable_response(SITE_PERMISSION_CHECK, err),
        }
    }
    let db = get_orm_client_ro().await;
    // Resolve every reference in one batched query instead of per-ID round trips.
    let resolutions = infra::table::alert_composites::resolve_many(db, &org_id, &references)
        .await
        .unwrap_or_default();
    let mut children = Vec::with_capacity(references.len());
    for id in references {
        if inaccessible.contains(&id) {
            continue;
        }
        match resolutions.get(&id) {
            Some(infra::table::alert_composites::Resolution::Alert(alert))
                if !alert.is_real_time =>
            {
                children.push(serde_json::json!({
                    "alert_id": id,
                    "accessible": true,
                    "name": alert.name.clone(),
                    "alert_type": if alert.slo_id.is_some() { "slo" } else { "scheduled" },
                    "folder_id": alert.folder_id.clone(),
                    "enabled": alert.enabled,
                }));
            }
            Some(infra::table::alert_composites::Resolution::Alert(_)) => {
                // A realtime alert is ineligible as a composite child: report it
                // as a 400 `child_not_eligible` rather than masking it as 403
                // `child_not_accessible`.
                return composite_machine_error(
                    StatusCode::BAD_REQUEST,
                    "child_not_eligible",
                    format!("child alert {id} is not eligible for composite evaluation"),
                );
            }
            Some(infra::table::alert_composites::Resolution::Composite(_)) => {
                return composite_error_response(
                    openobserve_core::alerts::composite::CompositeServiceError::ChildIsComposite(
                        id,
                    ),
                );
            }
            _ => inaccessible.push(id),
        }
    }
    if !inaccessible.is_empty() {
        return composite_access_error(inaccessible);
    }
    let canonical_expression = match openobserve_core::alerts::composite::validate_composite_graph(
        &org_id,
        request.composite_id.as_deref(),
        &request.composite_condition.expression,
    )
    .await
    {
        Ok(expression) => expression,
        Err(error) => return composite_error_response(error),
    };

    // Current truth/result for the advisory preview. Degrades to nulls rather
    // than failing the whole validation when a child cannot be evaluated.
    let evaluation = openobserve_core::alerts::composite::evaluate_expression(
        db,
        &org_id,
        &request.composite_condition.expression,
        request.composite_condition.warning_counts_as_firing,
        request.composite_condition.stale_child_policy.storage_id(),
    )
    .await
    .ok();
    let evaluated_by_id = evaluation
        .as_ref()
        .map(|evaluation| {
            evaluation
                .children
                .iter()
                .map(|child| (child.alert_id.clone(), child.clone()))
                .collect::<std::collections::HashMap<_, _>>()
        })
        .unwrap_or_default();

    let mut warnings = Vec::new();
    for child in &mut children {
        let id = child["alert_id"].as_str().unwrap_or_default().to_string();
        let evaluated = evaluated_by_id.get(&id);
        child["level"] = evaluated
            .and_then(|child| child.level)
            .map(|level| serde_json::json!(level.to_string()))
            .unwrap_or(serde_json::Value::Null);
        child["level_at"] = evaluated
            .and_then(|child| child.level_at)
            .map(|level_at| serde_json::json!(level_at))
            .unwrap_or(serde_json::Value::Null);
        child["stale_deadline"] = evaluated
            .map(|child| serde_json::json!(child.stale_deadline))
            .unwrap_or(serde_json::Value::Null);
        child["stale"] = serde_json::json!(evaluated.map(|child| child.stale).unwrap_or(true));
        child["truth"] = serde_json::json!(evaluated.map(|child| child.truth).unwrap_or(false));

        if child["enabled"].as_bool() == Some(false) {
            warnings.push(serde_json::json!({"code": "child_disabled", "alert_id": id}));
        }
        if evaluated.and_then(|child| child.level_at).is_none() {
            warnings.push(serde_json::json!({"code": "child_never_evaluated", "alert_id": id}));
        }
    }

    let (result, result_level) = match evaluation.as_ref() {
        Some(evaluation) => (Some(evaluation.result), Some(evaluation.level.to_string())),
        None => (None, None),
    };

    MetaHttpResponse::json(serde_json::json!({
        "valid": true,
        "canonical_expression": canonical_expression,
        "children": children,
        "result": result,
        "result_level": result_level,
        "warnings": warnings,
    }))
}

#[utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/{alert_id}/composite-references",
    context_path = "/api",
    tag = "Alerts",
    operation_id = "GetCompositeReferences",
    summary = "List composite alerts referencing an alert",
    description = "Returns the composite alerts that reference the given alert as a child, plus the count of references hidden from the caller by permissions.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("alert_id" = String, Path, description = "Alert or composite alert ID"),
    ),
    responses((status = 200, body = crate::models::alerts::responses::CompositeReferencesResponse)),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})),
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "list"}))
    )
)]
pub async fn get_composite_references(
    Path((org_id, alert_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    let db = get_orm_client_ro().await;
    let subject = openobserve_core::alerts::composite::get_composite(&org_id, &alert_id)
        .await
        .ok()
        .flatten();
    #[cfg(feature = "enterprise")]
    if let Some(_composite) = &subject
        && let Err(res) =
            composite_subject_guard(&_composite.definition, &user_email.user_id, "GET").await
    {
        return res;
    }
    #[cfg(feature = "enterprise")]
    if let Some(composite) = &subject
        && let Err(resp) =
            security::guard_siem_composite(&composite.definition, &user_email.user_id, "GET").await
    {
        return resp;
    }
    #[cfg(feature = "enterprise")]
    if subject.is_none() {
        // The subject is a regular alert (or missing): authorize it too, so a
        // caller who cannot read it doesn't learn which composites reference it.
        if let Ok(infra::table::alert_composites::Resolution::Alert(alert)) =
            infra::table::alert_composites::resolve_by_id(db, &org_id, &alert_id).await
        {
            let answer = try_check_permissions(
                &alert_id,
                &org_id,
                &user_email.user_id,
                "alerts",
                "GET",
                Some(&alert.folder_id),
                false,
                true,
                false,
            )
            .await;
            if let Err(res) = require_permission(answer, "Unauthorized Access") {
                return res;
            }
        }
        if let Err(resp) =
            security::guard_siem_ids(&org_id, &user_email.user_id, "GET", [alert_id.as_str()]).await
        {
            return resp;
        }
    }
    let kind = if subject.is_some() {
        infra::table::alert_composites::ChildKind::Composite
    } else {
        infra::table::alert_composites::ChildKind::Alert
    };
    match infra::table::alert_composites::list_parents(db, &org_id, kind, &alert_id).await {
        Ok(parents) => {
            let mut references = Vec::new();
            #[cfg(feature = "enterprise")]
            let mut hidden_reference_count = 0;
            #[cfg(not(feature = "enterprise"))]
            let hidden_reference_count = 0;
            #[cfg(feature = "enterprise")]
            let hidden_siem = {
                let ids: Vec<&str> = parents.iter().map(|parent| parent.id.as_str()).collect();
                match security::hidden_siem_among(&org_id, &user_email.user_id, &ids).await {
                    Ok(hidden) => hidden,
                    Err(err) => return unavailable_response(SITE_PERMISSION_CHECK, err),
                }
            };
            for parent in parents {
                #[cfg(feature = "enterprise")]
                let readable = !hidden_siem.contains(&parent.id)
                    && match try_check_permissions(
                        &parent.id,
                        &org_id,
                        &user_email.user_id,
                        "alerts",
                        "GET",
                        Some(&parent.folder_id),
                        false,
                        true,
                        false,
                    )
                    .await
                    {
                        Ok(allowed) => allowed,
                        Err(err) => return unavailable_response(SITE_PERMISSION_CHECK, err),
                    };
                #[cfg(feature = "enterprise")]
                if !readable {
                    hidden_reference_count += 1;
                    continue;
                }
                references.push(serde_json::json!({
                    "alert_id": parent.id,
                    "name": parent.name,
                    "folder_id": parent.folder_id,
                }));
            }
            MetaHttpResponse::json(serde_json::json!({
                "references": references,
                "hidden_reference_count": hidden_reference_count,
            }))
        }
        Err(error) => MetaHttpResponse::internal_error(error),
    }
}

/// Max transitions returned per lane. Bounds the timeline payload; the lane
/// renderer buckets to a fixed segment count regardless.
const COMPOSITE_TIMELINE_LIMIT: u64 = 1000;
/// Default timeline window when the caller omits `from`: the last 4 hours.
const COMPOSITE_TIMELINE_DEFAULT_WINDOW_MICROS: i64 = 14_400_000_000;

#[utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/{alert_id}/composite-timeline",
    context_path = "/api",
    tag = "Alerts",
    operation_id = "GetCompositeTimeline",
    summary = "Per-child status history for a composite alert",
    description = "Returns one status lane per child (plus the composite's own result) over a time window, read from each alert's durable level transitions. Children are ordered by display order (A/B/C).",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("alert_id" = String, Path, description = "Composite alert ID"),
        ("from" = Option<i64>, Query, description = "Window start (micros). Defaults to 4h before `to`."),
        ("to" = Option<i64>, Query, description = "Window end (micros). Defaults to now."),
      ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = inline(CompositeTimelineResponse)),
        (status = 404, description = "NotFound", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true, "description": "Composite alert per-child status timeline", "category": "alerts"}))
    )
)]
pub async fn get_composite_timeline(
    Path((org_id, alert_id)): Path<(String, String)>,
    Query(query): Query<HashMap<String, String>>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    let db = get_orm_client_ro().await;
    let Some(composite) = openobserve_core::alerts::composite::get_composite(&org_id, &alert_id)
        .await
        .ok()
        .flatten()
    else {
        return MetaHttpResponse::not_found(format!("composite alert not found: {alert_id}"));
    };
    #[cfg(feature = "enterprise")]
    if let Err(res) =
        composite_subject_guard(&composite.definition, &user_email.user_id, "GET").await
    {
        return res;
    }
    #[cfg(feature = "enterprise")]
    if let Err(resp) =
        security::guard_siem_composite(&composite.definition, &user_email.user_id, "GET").await
    {
        return resp;
    }

    let to = query
        .get("to")
        .and_then(|value| value.parse::<i64>().ok())
        .unwrap_or_else(|| chrono::Utc::now().timestamp_micros());
    let from = query
        .get("from")
        .and_then(|value| value.parse::<i64>().ok())
        .unwrap_or_else(|| to - COMPOSITE_TIMELINE_DEFAULT_WINDOW_MICROS);
    if from >= to {
        return MetaHttpResponse::bad_request("from must be earlier than to");
    }

    let rollup = config::meta::alerts::state::ROLLUP_GROUP_KEY;
    let child_ids: Vec<String> = composite
        .children
        .iter()
        .map(|child| child.child_alert_id.clone())
        .collect();
    let current = infra::table::alert_states::get_rollups(&child_ids)
        .await
        .unwrap_or_default()
        .into_iter()
        .map(|state| (state.alert_id.clone(), state))
        .collect::<HashMap<_, _>>();

    // Resolve child identities and fetch their transitions in one round trip
    // each, instead of one `resolve_by_id` + `list_transitions_between` per child.
    let resolutions = infra::table::alert_composites::resolve_many(db, &org_id, &child_ids)
        .await
        .unwrap_or_default();
    let mut transitions_by_alert = infra::table::alert_states::list_transitions_between_many(
        &child_ids,
        Some(rollup),
        from,
        to,
        COMPOSITE_TIMELINE_LIMIT,
    )
    .await
    .unwrap_or_default();

    #[cfg(feature = "enterprise")]
    let reads_security =
        match security::try_security_allowed(&org_id, &user_email.user_id, "GET").await {
            Ok(reads) => reads,
            Err(err) => return unavailable_response(SITE_PERMISSION_CHECK, err),
        };
    let mut children = Vec::with_capacity(composite.children.len());
    for (slot, child) in composite.children.into_iter().enumerate() {
        let id = child.child_alert_id;
        // A SIEM child's labels and transitions are Security data, so it is a hidden lane.
        #[cfg(feature = "enterprise")]
        let authorized = (reads_security || !security::is_siem_alert(&org_id, &id).await)
            && match try_check_permissions(
                &id,
                &org_id,
                &user_email.user_id,
                "alerts",
                "GET",
                None,
                false,
                true,
                false,
            )
            .await
            {
                Ok(allowed) => allowed,
                Err(err) => return unavailable_response(SITE_PERMISSION_CHECK, err),
            };
        #[cfg(not(feature = "enterprise"))]
        let authorized = true;
        let name = if !authorized {
            None
        } else {
            match resolutions.get(&id) {
                Some(infra::table::alert_composites::Resolution::Alert(alert)) => {
                    Some(alert.name.clone())
                }
                Some(infra::table::alert_composites::Resolution::Composite(composite)) => {
                    Some(composite.name.clone())
                }
                _ => None,
            }
        };
        let state = if name.is_some() {
            current.get(&id)
        } else {
            None
        };
        let transitions = if name.is_some() {
            transitions_by_alert.remove(&id).unwrap_or_default()
        } else {
            Vec::new()
        };
        children.push(CompositeTimelineLane {
            alert_id: name.is_some().then_some(id),
            slot: Some(slot),
            name: name.clone(),
            accessible: name.is_some(),
            current_level: state
                .and_then(|state| state.level)
                .map(|level| level.to_string()),
            level_since: state.and_then(|state| state.level_since),
            transitions: transitions
                .into_iter()
                .map(|t| CompositeTimelineTransition {
                    from_level: t.from_level.map(|level| level.to_string()),
                    to_level: t.to_level.map(|level| level.to_string()),
                    at: t.at,
                })
                .collect(),
        });
    }

    let composite_state = infra::table::alert_states::get(&alert_id, rollup)
        .await
        .ok()
        .flatten();
    let result = CompositeTimelineLane {
        alert_id: Some(alert_id.clone()),
        slot: None,
        name: Some(composite.definition.name),
        accessible: true,
        current_level: composite_state
            .as_ref()
            .and_then(|state| state.level)
            .map(|level| level.to_string()),
        level_since: composite_state.as_ref().and_then(|state| state.level_since),
        transitions: infra::table::alert_states::list_transitions_between(
            &alert_id,
            Some(rollup),
            from,
            to,
            COMPOSITE_TIMELINE_LIMIT,
        )
        .await
        .unwrap_or_default()
        .into_iter()
        .map(|t| CompositeTimelineTransition {
            from_level: t.from_level.map(|level| level.to_string()),
            to_level: t.to_level.map(|level| level.to_string()),
            at: t.at,
        })
        .collect(),
    };

    MetaHttpResponse::json(CompositeTimelineResponse {
        from,
        to,
        children,
        result,
    })
}

#[cfg(feature = "enterprise")]
async fn create_anomaly_alert(
    org_id: &str,
    user_id: String,
    req_body: CreateAlertRequestBody,
    query_folder_id: &str,
) -> Response {
    use openobserve_core::anomaly_detection::CreateAnomalyConfigRequest;

    if let Some(resp) = crate::request::anomaly_detection::disabled_response() {
        return resp;
    }
    let Some(anomaly_fields) = req_body.anomaly_fields() else {
        return MetaHttpResponse::bad_request(
            "detection_function is required when alert_type is anomaly_detection",
        );
    };

    let owner = if req_body.alert.owner.as_deref().unwrap_or("").is_empty() {
        Some(user_id.clone())
    } else {
        req_body.alert.owner
    };

    let req = CreateAnomalyConfigRequest {
        name: req_body.alert.name,
        description: Some(req_body.alert.description).filter(|d| !d.is_empty()),
        stream_name: req_body.alert.stream_name,
        stream_type: config::meta::stream::StreamType::from(req_body.alert.stream_type).to_string(),
        query_mode: anomaly_fields.query_mode,
        filters: anomaly_fields.filters,
        custom_sql: anomaly_fields.custom_sql,
        // detection_function is already in combined form "avg(field)" from anomaly_fields()
        detection_function: anomaly_fields.detection_function,
        detection_function_field: None,
        histogram_interval: anomaly_fields.histogram_interval,
        schedule_interval: anomaly_fields.schedule_interval,
        detection_window_seconds: anomaly_fields.detection_window_seconds,
        training_window_days: anomaly_fields.training_window_days,
        retrain_interval_days: anomaly_fields.retrain_interval_days,
        percentile: anomaly_fields.percentile,
        alert_budget_per_day: anomaly_fields.alert_budget_per_day,
        level_half_width_seconds: anomaly_fields.level_half_width_seconds,
        rcf_num_trees: anomaly_fields.rcf_num_trees,
        rcf_tree_size: anomaly_fields.rcf_tree_size,
        rcf_shingle_size: anomaly_fields.rcf_shingle_size,
        band_width: anomaly_fields.band_width,
        alert_direction: anomaly_fields.alert_direction,
        alert_window_buckets: anomaly_fields.alert_window_buckets,
        alert_window_fire_pct: anomaly_fields.alert_window_fire_pct,
        alert_window_recover_pct: anomaly_fields.alert_window_recover_pct,
        alert_enabled: anomaly_fields.alert_enabled,
        template: anomaly_fields.template,
        alert_destinations: req_body.alert.destinations,
        enabled: Some(req_body.alert.enabled),
        // The route's permission gate resolves `?folder=`, so the write must use the same value — a
        // body folder_id would create the config in an unauthorized folder.
        folder_id: Some(query_folder_id.to_string()).filter(|f| !f.is_empty()),
        owner,
        // Feature 2: anomaly configs take the same triage metadata as
        // alerts, threaded from the shared request body.
        priority: req_body.alert.priority,
        tags: req_body.alert.tags,
    };
    if let Err(resp) = guard_anomaly_create(org_id, &user_id, &req).await {
        return resp;
    }

    match openobserve_core::anomaly_detection::create_config(org_id, req).await {
        Ok(v) => {
            let id = v["anomaly_id"].as_str().filter(|id| !id.is_empty());
            let change = id.map(|id| AuditChange::created(ObjectType::AnomalyDetection, id));
            let response = MetaHttpResponse::json(v);
            match change {
                Some(change) => change.attach(response),
                None => response,
            }
        }
        Err(e) => anomaly_save_error(e),
    }
}

/// The create's own checks answer first, so a bad body is never reported as a refused read.
#[cfg(feature = "enterprise")]
async fn guard_anomaly_create(
    org_id: &str,
    user_id: &str,
    req: &openobserve_core::anomaly_detection::CreateAnomalyConfigRequest,
) -> Result<(), Response> {
    if !openobserve_core::background_access::rbac_enforced().await {
        return Ok(());
    }
    openobserve_core::anomaly_detection::check_create_config(org_id, req)
        .await
        .map_err(anomaly_save_error)?;
    let sources = openobserve_core::background_access::anomaly_sources(
        org_id,
        &req.stream_type,
        &req.stream_name,
        req.custom_sql.as_deref(),
    );
    guard_write(org_id, user_id, &sources).await
}

/// The update's own checks answer first, so a bad body is never reported as a refused read.
#[cfg(feature = "enterprise")]
async fn guard_anomaly_update(
    org_id: &str,
    anomaly_id: &str,
    user_id: &str,
    req: &openobserve_core::anomaly_detection::UpdateAnomalyConfigRequest,
) -> Result<(), Response> {
    if !openobserve_core::background_access::rbac_enforced().await {
        return Ok(());
    }
    openobserve_core::anomaly_detection::check_update_config(org_id, anomaly_id, req)
        .await
        .map_err(anomaly_save_error)?;
    let sources = openobserve_core::background_access::anomaly_update_sources(
        org_id,
        anomaly_id,
        req.custom_sql.as_deref(),
    );
    openobserve_core::background_access::guard_loaded(org_id, user_id, sources).await
}

#[cfg(feature = "enterprise")]
fn anomaly_save_error(e: anyhow::Error) -> Response {
    // A bad tag is user input: the same 400 the alert save path gives.
    if e.downcast_ref::<config::meta::alerts::tags::TagError>()
        .is_some()
    {
        return MetaHttpResponse::bad_request(e.to_string());
    }
    // A rejected config shape is the caller's to fix, not a server fault.
    if e.to_string().contains("validation error") {
        return MetaHttpResponse::bad_request(e.to_string());
    }
    MetaHttpResponse::internal_error(e.to_string())
}

/// Split a rendered `k=v,k=v` label string back into pairs.
///
/// Rendering is lossy where a value contains the separators, which is exactly
/// why `group_key` — not this — is the identity. Splitting on the first `=`
/// keeps `path=/a=b` intact, the common case; anything genuinely ambiguous
/// still displays, it just may split oddly.
fn parse_group_labels(rendered: Option<&str>) -> Vec<AlertGroupLabel> {
    rendered
        .unwrap_or("")
        .split(',')
        .filter(|s| !s.is_empty())
        .filter_map(|pair| {
            pair.split_once('=').map(|(name, value)| AlertGroupLabel {
                name: name.to_string(),
                value: value.to_string(),
            })
        })
        .collect()
}

/// ListAlertGroups
#[utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/{alert_id}/groups",
    context_path = "/api",
    tag = "Alerts",
    operation_id = "ListAlertGroups",
    summary = "List a multi-alert's tracked groups",
    description = "Returns the per-group state rows of a multi-alert, most severe first, with the pre-cap group counts needed to render 'N of M groups firing'. Empty for alerts that have not opted in to per-group evaluation.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("alert_id" = String, Path, description = "Alert ID"),
      ),
    responses(
        (status = 200, description = "Success",  content_type = "application/json", body = inline(ListAlertGroupsResponseBody)),
        (status = 404, description = "NotFound", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false, "description": "List the per-group states of a multi-alert", "category": "alerts"}))
    )
)]
pub async fn list_alert_groups(
    Path((org_id, alert_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    let Ok(ksuid) = Ksuid::from_str(&alert_id) else {
        return MetaHttpResponse::not_found(format!("invalid alert id {alert_id}"));
    };
    let client = get_orm_client_ro().await;
    // Resolve through the alert itself so this endpoint inherits the same
    // org scoping and not-found behaviour as every other alert read — a raw
    // state-table query would happily serve another org's group labels, which
    // carry host and service names.
    let (folder_id, alert) = match alert::get_by_id(client, &org_id, ksuid).await {
        Ok((folder, alert)) => (folder.folder_id, alert),
        Err(e) => return e.into(),
    };
    #[cfg(feature = "enterprise")]
    if let Err(resp) = security::guard_siem(
        &org_id,
        &user_email.user_id,
        "GET",
        security::marks_siem(alert.context_attributes.as_ref()),
    )
    .await
    {
        return resp;
    }

    let mut groups = match infra::table::alert_states::list_groups(&alert_id).await {
        Ok(g) => g,
        Err(e) => return MetaHttpResponse::internal_error(e.to_string()),
    };
    // Most severe first (§5.4), then by key so equal levels keep a stable
    // order across polls instead of shuffling on every refresh.
    groups.sort_by(|a, b| {
        let rank = |s: &config::meta::alerts::state::AlertState| {
            s.level.map(|l| l.severity_rank()).unwrap_or(0)
        };
        rank(b)
            .cmp(&rank(a))
            .then_with(|| a.group_key.cmp(&b.group_key))
    });

    let rollup = infra::table::alert_states::get_rollups(std::slice::from_ref(&alert_id))
        .await
        .ok()
        .and_then(|mut r| r.pop());
    let groups_observed = rollup
        .as_ref()
        .and_then(|r| r.groups_observed)
        .and_then(|n| i32::try_from(n).ok());
    let group_cap = config::get_config().limit.alert_max_groups;
    let acked = group_acks(&org_id, &alert_id, &groups).await;
    let mutes_shown = openobserve_core::alerts::downtimes::enabled();
    let now = config::utils::time::now_micros();

    let list: Vec<AlertGroupResponseItem> = groups
        .into_iter()
        .map(|g| AlertGroupResponseItem {
            ack: acked.get(&g.group_key).cloned(),
            downtime: mutes_shown
                .then(|| {
                    openobserve_core::alerts::downtimes::active_for_alert_group(
                        &org_id,
                        &alert_id,
                        &folder_id,
                        &StdHashMap::new(),
                        &alert.tags,
                        &g.group_key,
                        now,
                    )
                })
                .flatten(),
            labels: parse_group_labels(g.group_labels.as_deref()),
            group_key: g.group_key,
            group_labels: g.group_labels,
            level: g.level.map(|l| l.to_string()),
            level_since: g.level_since,
            last_outcome: g.last_outcome.map(|o| o.to_string()),
            last_outcome_at: g.last_outcome_at,
            last_seen: g.last_seen,
            silenced_until: g.silenced_until,
            last_notified_level: g.last_notified_level.map(|l| l.to_string()),
            firing_started_at: g.firing_started_at,
        })
        .collect();

    // Compare the PRE-cap observed total against the cap, not the length of
    // `list`: the retained rows are post-cap, so they would report "cap of
    // cap" and an overflowing alert would look identical to one that fit.
    let capped =
        group_cap > 0 && groups_observed.is_some_and(|observed| observed as usize > group_cap);

    MetaHttpResponse::json(ListAlertGroupsResponseBody {
        list,
        groups_observed,
        groups_firing: rollup
            .as_ref()
            .and_then(|r| r.groups_firing)
            .and_then(|n| i32::try_from(n).ok()),
        groups_observed_is_lower_bound: rollup
            .as_ref()
            .and_then(|r| r.groups_observed_is_lower_bound),
        groups_firing_is_lower_bound: rollup.as_ref().and_then(|r| r.groups_firing_is_lower_bound),
        capped,
        group_cap,
    })
}

/// ListAlertGroupTransitions
#[utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/{alert_id}/groups/transitions",
    context_path = "/api",
    tag = "Alerts",
    operation_id = "ListAlertGroupTransitions",
    summary = "Per-group state history for a multi-alert",
    description = "Returns level/outcome transitions for a multi-alert, newest first, optionally scoped to one group (M-8). Reads the durable transitions table rather than the triggers stream, so history survives group reaping.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("alert_id" = String, Path, description = "Alert ID"),
        ("group_key" = Option<String>, Query, description = "Restrict to one group. Omit for every group."),
        ("limit" = Option<u64>, Query, description = "Max rows (default 100, max 1000)"),
      ),
    responses(
        (status = 200, description = "Success",  content_type = "application/json", body = inline(ListAlertGroupTransitionsResponseBody)),
        (status = 404, description = "NotFound", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false, "description": "Per-group alert state history", "category": "alerts"}))
    )
)]
pub async fn list_alert_group_transitions(
    Path((org_id, alert_id)): Path<(String, String)>,
    Query(query): Query<HashMap<String, String>>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    let Ok(ksuid) = Ksuid::from_str(&alert_id) else {
        return MetaHttpResponse::not_found(format!("invalid alert id {alert_id}"));
    };
    let client = get_orm_client_ro().await;
    let _alert = match alert::get_by_id(client, &org_id, ksuid).await {
        Ok((_, alert)) => alert,
        Err(e) => return e.into(),
    };
    #[cfg(feature = "enterprise")]
    if let Err(resp) = security::guard_siem(
        &org_id,
        &user_email.user_id,
        "GET",
        security::marks_siem(_alert.context_attributes.as_ref()),
    )
    .await
    {
        return resp;
    }

    // `None` means every group, which is NOT `Some("")` — that is the rollup
    // row's own key. An empty query value therefore has to mean "unset".
    let group_key = query
        .get("group_key")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty());
    let limit = query
        .get("limit")
        .and_then(|l| l.parse::<u64>().ok())
        .unwrap_or(100)
        .clamp(1, 1000);

    match infra::table::alert_states::list_transitions_filtered(&alert_id, group_key, limit).await {
        Ok(transitions) => MetaHttpResponse::json(ListAlertGroupTransitionsResponseBody {
            list: transitions
                .into_iter()
                .map(|t| AlertGroupTransitionItem {
                    group_key: t.group_key,
                    group_labels: t.group_labels,
                    from_level: t.from_level.map(|l| l.to_string()),
                    to_level: t.to_level.map(|l| l.to_string()),
                    from_outcome: t.from_outcome.map(|o| o.to_string()),
                    to_outcome: t.to_outcome.to_string(),
                    at: t.at,
                    value: t.value,
                    rule_value: t.rule_value,
                })
                .collect(),
        }),
        Err(e) => MetaHttpResponse::internal_error(e.to_string()),
    }
}

/// GetAlert
#[utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/{alert_id}",
    context_path = "/api",
    tag = "Alerts",
    operation_id = "GetAlert",
    summary = "Get alert details",
    description = "Retrieves detailed information about a specific alert including its configuration, conditions, triggers, notification settings, and current status. Useful for viewing and understanding existing alert setups. Composite alerts return a composite-shaped body (alert_type=\"composite\", composite_condition, children, evaluation) rather than GetAlertResponseBody.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("alert_id" = String, Path, description = "Alert ID"),
        ("folder" = Option<String>, Query, description = "Folder ID (Required if RBAC enabled)"),
      ),
    responses(
        (status = 200, description = "Success",  content_type = "application/json", body = inline(GetAlertResponseBody)),
        (status = 404, description = "NotFound", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true, "description": "Get alert details by ID", "category": "alerts"}))
    )
)]
pub async fn get_alert(
    Path((org_id, alert_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    let detail_user_id = Some(user_email.user_id.as_str());
    #[cfg(not(feature = "enterprise"))]
    let detail_user_id = None;
    let alert_id_str = alert_id.clone();
    let alert_id = match Ksuid::from_str(&alert_id) {
        Ok(id) => id,
        Err(_) => {
            return MetaHttpResponse::not_found(format!("invalid alert id {alert_id}"));
        }
    };
    let client = get_orm_client_rw().await;
    // The cache can lag a save, so the body and its version come from the same row.
    match alert::get_for_edit(client, &org_id, alert_id).await {
        Ok((folder, alert, version)) => {
            #[cfg(feature = "enterprise")]
            if let Err(resp) = security::guard_siem(
                &org_id,
                &user_email.user_id,
                "GET",
                security::marks_siem(alert.context_attributes.as_ref()),
            )
            .await
            {
                return resp;
            }
            let key = alert.get_unique_key();
            let scheduled_job = scheduler::get(&org_id, TriggerModule::Alert, &key)
                .await
                .ok();
            let locked_names =
                locked_target_names(&org_id, &alert.workflows, alert.oncall_team.as_deref()).await;
            let mut resp_body: GetAlertResponseBody = (alert, scheduled_job).into();
            resp_body.locked_target_names = locked_names;
            resp_body.folder_id = Some(folder.folder_id);
            resp_body.folder_name = Some(folder.name);
            resp_body.version = Some(version);
            MetaHttpResponse::json(resp_body)
        }
        Err(AlertError::AlertNotFound) => {
            if let Ok(Some(composite)) =
                openobserve_core::alerts::composite::get_composite(&org_id, &alert_id_str).await
            {
                return composite_detail_response(composite, detail_user_id).await;
            }
            #[cfg(not(feature = "enterprise"))]
            {
                MetaHttpResponse::not_found(format!("alert {alert_id_str} not found"))
            }
            #[cfg(feature = "enterprise")]
            {
                // Fall back to anomaly detection config lookup.
                match openobserve_core::anomaly_detection::get_config(&org_id, &alert_id_str).await
                {
                    Ok(Some(mut v)) => {
                        // Tag with alert_type so the caller can discriminate.
                        if let Some(obj) = v.as_object_mut() {
                            obj.insert(
                                "alert_type".to_string(),
                                serde_json::Value::String("anomaly_detection".to_string()),
                            );
                        }
                        MetaHttpResponse::json(v)
                    }
                    Ok(None) => {
                        MetaHttpResponse::not_found(format!("alert {alert_id_str} not found"))
                    }
                    Err(e) => MetaHttpResponse::internal_error(e.to_string()),
                }
            }
        }
        Err(e) => e.into(),
    }
}

/// ExportAlert
#[utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/{alert_id}/export",
    context_path = "/api",
    tag = "Alerts",
    operation_id = "ExportAlert",
    summary = "Export alert configuration",
    description = "Exports the complete configuration of a specific alert in a format suitable for backup, sharing, or importing into other environments. Includes all alert settings, conditions, and notification configurations.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("alert_id" = String, Path, description = "Alert ID"),
        ("folder" = Option<String>, Query, description = "Folder ID (Required if RBAC enabled)"),
      ),
    responses(
        (status = 200, description = "Success",  content_type = "application/json", body = inline(GetAlertResponseBody)),
        (status = 404, description = "NotFound", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true, "description": "Export alert as JSON", "category": "alerts"}))
    )
)]
pub async fn export_alert(
    Path((org_id, alert_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    let alert_id_str = alert_id.clone();
    let alert_id = match Ksuid::from_str(&alert_id) {
        Ok(id) => id,
        Err(_) => {
            return MetaHttpResponse::not_found(format!("invalid alert id {alert_id}"));
        }
    };
    let client = get_orm_client_rw().await;
    match alert::get_by_id(client, &org_id, alert_id).await {
        Ok((_, alert)) => {
            #[cfg(feature = "enterprise")]
            if let Err(resp) = security::guard_siem(
                &org_id,
                &user_email.user_id,
                "GET",
                security::marks_siem(alert.context_attributes.as_ref()),
            )
            .await
            {
                return resp;
            }
            let key = alert.get_unique_key();
            let scheduled_job = scheduler::get(&org_id, TriggerModule::Alert, &key)
                .await
                .ok();
            let resp_body: GetAlertResponseBody = (alert, scheduled_job).into();
            MetaHttpResponse::json(resp_body)
        }
        Err(AlertError::AlertNotFound) => {
            #[cfg(not(feature = "enterprise"))]
            {
                MetaHttpResponse::not_found("alert not found")
            }
            #[cfg(feature = "enterprise")]
            {
                // Fall back to anomaly detection config export
                match openobserve_core::anomaly_detection::get_config(&org_id, &alert_id_str).await
                {
                    Ok(Some(mut v)) => {
                        // Inject alert_type so consumers know what kind this is
                        if let Some(obj) = v.as_object_mut() {
                            obj.insert(
                                "alert_type".to_string(),
                                serde_json::Value::String("anomaly_detection".to_string()),
                            );
                            strip_anomaly_runtime_state(obj);
                        }
                        MetaHttpResponse::json(v)
                    }
                    Ok(None) => MetaHttpResponse::not_found("alert not found"),
                    Err(e) => {
                        let msg = e.to_string().to_lowercase();
                        if msg.contains("not found") {
                            MetaHttpResponse::not_found(e.to_string())
                        } else {
                            MetaHttpResponse::internal_error(e.to_string())
                        }
                    }
                }
            }
        }
        Err(e) => e.into(),
    }
}

/// CloneAlert
#[utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/{alert_id}/clone",
    context_path = "/api",
    tag = "Alerts",
    operation_id = "CloneAlert",
    summary = "Clone an alert or anomaly detection config",
    description = "Creates a copy of an existing alert or anomaly detection config. For anomaly configs, the clone starts untrained with counters reset. Provide an optional name and folder_id in the request body; a folder_id requires write access to that destination folder.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("alert_id" = String, Path, description = "Source alert or anomaly config ID"),
        ("folder" = Option<String>, Query, description = "Folder ID (Required if RBAC enabled)"),
    ),
    request_body(content = inline(CloneAlertRequestBody), description = "Clone options", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = CloneAlertAnswer),
        (status = 403, description = "Forbidden", content_type = "application/json", body = ()),
        (status = 404, description = "NotFound", content_type = "application/json", body = ()),
        (status = 500, description = "Failure", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false}))
    )
)]
pub async fn clone_alert(
    Path((org_id, alert_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    Json(req_body): Json<CloneAlertRequestBody>,
) -> Response {
    let alert_id_str = alert_id.clone();
    let alert_id = match Ksuid::from_str(&alert_id) {
        Ok(id) => id,
        Err(_) => {
            return MetaHttpResponse::not_found(format!("invalid alert id {alert_id}"));
        }
    };
    let client = get_orm_client_rw().await;

    // Check if this is a regular alert first
    match alert::get_by_id(client, &org_id, alert_id).await {
        Ok((folder, mut src_alert)) => {
            // A clone copies the whole definition, so reading the source must be
            // authorized too — the destination check alone would let a caller
            // lift an alert out of a folder they cannot read.
            #[cfg(feature = "enterprise")]
            {
                let answer = try_check_permissions(
                    &alert_id_str,
                    &org_id,
                    &user_email.user_id,
                    "alerts",
                    "GET",
                    Some(&folder.folder_id),
                    false,
                    true,
                    false,
                )
                .await;
                if let Err(res) = require_permission(answer, "Unauthorized Access") {
                    return res;
                }
            }
            #[cfg(feature = "enterprise")]
            if let Err(resp) = security::guard_siem(
                &org_id,
                &user_email.user_id,
                "POST",
                security::marks_siem(src_alert.context_attributes.as_ref()),
            )
            .await
            {
                return resp;
            }
            // Clone the alert: copy fields, generate new name
            let new_name = req_body
                .name
                .unwrap_or_else(|| format!("{}_copy", src_alert.name));
            // Resolve the effective destination BEFORE authorizing it: an absent
            // folder_id falls back to the source folder, which `?folder=` need
            // not have covered.
            let dst_folder = req_body
                .folder_id
                .filter(|f| !f.is_empty())
                .unwrap_or_else(|| folder.folder_id.clone());
            #[cfg(feature = "enterprise")]
            if let Err(res) = require_permission(
                try_check_folder_write_permissions(
                    &org_id,
                    &user_email.user_id,
                    "alert_folders",
                    &dst_folder,
                )
                .await,
                "Unauthorized Access",
            ) {
                return res;
            }
            src_alert.name = new_name;
            // Clear the ID so a new one is assigned on insert
            src_alert.id = None;
            #[cfg(feature = "enterprise")]
            if let Err(resp) =
                guard_alert_create(&org_id, &user_email.user_id, &dst_folder, &src_alert, false)
                    .await
            {
                return resp;
            }
            match alert::create(client, &org_id, &dst_folder, src_alert, false).await {
                Ok(saved) => {
                    let id = saved.id.map(|id| id.to_string()).unwrap_or_default();
                    AuditChange::created(ObjectType::Alert, id)
                        .attach(MetaHttpResponse::json(saved))
                }
                Err(e) => e.into(),
            }
        }
        Err(AlertError::AlertNotFound) => {
            if let Some(_composite) =
                openobserve_core::alerts::composite::get_composite(&org_id, &alert_id_str)
                    .await
                    .ok()
                    .flatten()
            {
                // Resolved here so the folder authorized below is the one written.
                let dst_folder = req_body
                    .folder_id
                    .clone()
                    .filter(|f| !f.is_empty())
                    .unwrap_or_else(|| _composite.definition.folder_id.clone());
                #[cfg(feature = "enterprise")]
                {
                    // The composite itself, not only the alerts it references.
                    let answer = try_check_permissions(
                        &alert_id_str,
                        &org_id,
                        &user_email.user_id,
                        "alerts",
                        "GET",
                        Some(&_composite.definition.folder_id),
                        false,
                        true,
                        false,
                    )
                    .await;
                    if let Err(res) = require_permission(answer, "Unauthorized Access") {
                        return res;
                    }
                    if let Err(res) =
                        composite_subject_guard(&_composite.definition, &user_email.user_id, "GET")
                            .await
                    {
                        return res;
                    }
                    if let Err(resp) = security::guard_siem_composite(
                        &_composite.definition,
                        &user_email.user_id,
                        "POST",
                    )
                    .await
                    {
                        return resp;
                    }
                    if let Err(res) = require_permission(
                        try_check_folder_write_permissions(
                            &org_id,
                            &user_email.user_id,
                            "alert_folders",
                            &dst_folder,
                        )
                        .await,
                        "Unauthorized Access",
                    ) {
                        return res;
                    }
                }
                return match openobserve_core::alerts::composite::clone_composite(
                    &org_id,
                    &alert_id_str,
                    req_body.name,
                    Some(dst_folder),
                    "api".to_string(),
                )
                .await
                {
                    Ok(saved) => MetaHttpResponse::json(serde_json::json!({
                        "id": saved.id,
                        "name": saved.name,
                        "alert_type": "composite",
                    })),
                    Err(error) => composite_error_response(error),
                };
            }
            #[cfg(not(feature = "enterprise"))]
            {
                MetaHttpResponse::not_found(format!("alert {alert_id_str} not found"))
            }
            #[cfg(feature = "enterprise")]
            {
                if let Some(resp) = crate::request::anomaly_detection::disabled_response() {
                    return resp;
                }
                // Source read, then the folder the clone lands in, both resolved here.
                let src_cfg =
                    match openobserve_core::anomaly_detection::get_config(&org_id, &alert_id_str)
                        .await
                    {
                        Ok(Some(cfg)) => cfg,
                        Ok(None) => {
                            return MetaHttpResponse::not_found(format!(
                                "alert {alert_id_str} not found"
                            ));
                        }
                        Err(e) => return MetaHttpResponse::internal_error(e.to_string()),
                    };
                let Some(src_folder) = src_cfg
                    .get("folder_id")
                    .and_then(|f| f.as_str())
                    .map(str::to_string)
                else {
                    return MetaHttpResponse::forbidden("Unauthorized Access");
                };
                let answer = try_check_permissions(
                    &alert_id_str,
                    &org_id,
                    &user_email.user_id,
                    "alerts",
                    "GET",
                    Some(&src_folder),
                    false,
                    true,
                    false,
                )
                .await;
                if let Err(res) = require_permission(answer, "Unauthorized Access") {
                    return res;
                }
                let dst_folder = req_body
                    .folder_id
                    .clone()
                    .filter(|f| !f.is_empty())
                    .unwrap_or(src_folder);
                if let Err(res) = require_permission(
                    try_check_folder_write_permissions(
                        &org_id,
                        &user_email.user_id,
                        "alert_folders",
                        &dst_folder,
                    )
                    .await,
                    "Unauthorized Access",
                ) {
                    return res;
                }
                if let Err(resp) = guard_write(
                    &org_id,
                    &user_email.user_id,
                    &anomaly_config_sources(&org_id, &src_cfg),
                )
                .await
                {
                    return resp;
                }
                // Fall back to anomaly detection config clone
                match openobserve_core::anomaly_detection::clone_config(
                    &org_id,
                    &alert_id_str,
                    req_body.name,
                    Some(dst_folder),
                )
                .await
                {
                    Ok(v) => MetaHttpResponse::json(v),
                    Err(e) => {
                        let msg = e.to_string().to_lowercase();
                        if msg.contains("not found") {
                            MetaHttpResponse::not_found(e.to_string())
                        } else {
                            MetaHttpResponse::internal_error(e.to_string())
                        }
                    }
                }
            }
        }
        Err(e) => e.into(),
    }
}

/// UpdateAlert
#[utoipa::path(
    put,
    path = "/v2/{org_id}/alerts/{alert_id}",
    context_path = "/api",
    tag = "Alerts",
    operation_id = "UpdateAlert",
    summary = "Update alert configuration",
    description = "Updates an existing alert's configuration including conditions, queries, thresholds, notification destinations, and scheduling. Allows users to modify alert behavior and settings as monitoring requirements change. Send the `version` from GetAlert as `If-Match` to save only if nobody changed the alert since: a stale version returns 409 with error_detail \"alert_edit_conflict\", and a conditional save returns the new version as `ETag`. Without `If-Match` the save is unconditional. Composite and anomaly detection alerts have no version and ignore `If-Match`.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("alert_id" = String, Path, description = "Alert ID"),
        ("folder" = Option<String>, Query, description = "Folder ID (Required if RBAC enabled)"),
        ("If-Match" = Option<String>, Header, description = "The alert's `version` from GetAlert; the save fails with 409 once another save landed"),
      ),
    request_body(content = inline(UpdateAlertRequestBody), description = "Alert data", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = MetaHttpResponse),
        (status = 400, description = "Error",   content_type = "application/json", body = ()),
        (status = 403, description = "Forbidden", content_type = "application/json", body = ()),
        (status = 409, description = "The alert changed since the If-Match version was read", content_type = "application/json", body = MetaHttpResponse),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false, "description": "Update an existing alert", "category": "alerts"}))
    )
)]
pub async fn update_alert(
    Path((org_id, alert_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    headers: HeaderMap,
    Json(req_body): Json<UpdateAlertRequestBody>,
) -> Response {
    let alert_id_str = alert_id.clone();
    let alert_id = match Ksuid::from_str(&alert_id) {
        Ok(id) => id,
        Err(_) => {
            return MetaHttpResponse::not_found(format!("invalid alert id {alert_id}"));
        }
    };
    let expected_us = match if_match_version(&headers) {
        Ok(expected_us) => expected_us,
        Err(resp) => return resp,
    };

    // Explicit anomaly detection path (enterprise only).
    #[cfg(feature = "enterprise")]
    if req_body.alert_type == Some(AlertTypeFilter::AnomalyDetection) {
        let alert = req_body.alert.clone();
        let anomaly_fields = req_body.anomaly_fields();
        return build_and_run_anomaly_update(
            &org_id,
            &alert_id_str,
            user_email.user_id,
            anomaly_fields,
            alert,
        )
        .await;
    }
    if req_body.alert_type == Some(AlertTypeFilter::Composite) {
        return update_composite_alert(&org_id, &alert_id_str, user_email.user_id, req_body).await;
    }

    // Save anomaly fields before req_body is consumed, in case we need the fallback.
    #[cfg(feature = "enterprise")]
    let anomaly_config = req_body.anomaly_fields();
    #[cfg(feature = "enterprise")]
    let alert_fields_for_fallback = req_body.alert.clone();

    let mut alert: MetaAlert = req_body.into();
    #[cfg(feature = "enterprise")]
    if let Err(resp) = security::guard_siem(
        &org_id,
        &user_email.user_id,
        "POST",
        security::marks_siem(alert.context_attributes.as_ref())
            || security::is_siem_alert(&org_id, &alert_id_str).await,
    )
    .await
    {
        return resp;
    }
    if let Err(resp) = validate_oncall_team(&org_id, alert.oncall_team.as_deref()).await {
        return resp;
    }
    if let Err(resp) = validate_runbook_url(alert.runbook_url.as_deref()) {
        return resp;
    }
    alert.last_edited_by = Some(user_email.user_id.clone());
    alert.id = Some(alert_id);
    #[cfg(feature = "enterprise")]
    if let Err(resp) = security::validate_detection(&org_id, None, &alert).await {
        return resp;
    }
    #[cfg(feature = "enterprise")]
    if let Err(resp) =
        security::guard_detection_definition(&org_id, &user_email.user_id, alert_id, &alert).await
    {
        return resp;
    }
    // the save's own checks answer first, so a bad body is never reported as a refused read
    #[cfg(feature = "enterprise")]
    if openobserve_core::background_access::rbac_enforced().await {
        match alert::validate_save(&org_id, None, &alert, false, false).await {
            Ok(prepared) => {
                let sources = alert_sources(&org_id, &prepared);
                if let Err(resp) = guard_write(&org_id, &user_email.user_id, &sources).await {
                    return resp;
                }
                if let Err(resp) = guard_suppression(&org_id, &user_email.user_id, &prepared).await
                {
                    return resp;
                }
            }
            // not an alert: the anomaly fallback guards its own stored config
            Err(AlertError::AlertNotFound) => {
                return build_and_run_anomaly_update(
                    &org_id,
                    &alert_id_str,
                    user_email.user_id,
                    anomaly_config,
                    alert_fields_for_fallback,
                )
                .await;
            }
            Err(e) => return e.into(),
        }
    }

    let client = get_orm_client_rw().await;
    let saved = match expected_us {
        Some(us) => alert::update_if_unchanged(client, &org_id, alert, us)
            .await
            .map(|(v, version)| (v, Some(version))),
        None => alert::update(client, &org_id, None, alert)
            .await
            .map(|v| (v, None)),
    };
    match saved {
        Ok((v, version)) => with_etag(
            MetaHttpResponse::json(
                MetaHttpResponse::message(StatusCode::OK, "Alert Updated").with_warnings(
                    save_warnings(&org_id, &v, workflows_locked(), oncall_locked()).await,
                ),
            ),
            version,
        ),
        Err(AlertError::AlertNotFound) => {
            #[cfg(not(feature = "enterprise"))]
            {
                MetaHttpResponse::not_found(format!("alert {alert_id_str} not found"))
            }
            #[cfg(feature = "enterprise")]
            {
                // ID not in alerts table — try anomaly config.
                build_and_run_anomaly_update(
                    &org_id,
                    &alert_id_str,
                    user_email.user_id,
                    anomaly_config,
                    alert_fields_for_fallback,
                )
                .await
            }
        }
        Err(e) => e.into(),
    }
}

#[cfg(feature = "enterprise")]
async fn build_and_run_anomaly_update(
    org_id: &str,
    anomaly_id: &str,
    user_id: String,
    fields: UpdateAnomalyAlertFields,
    alert: crate::models::alerts::Alert,
) -> Response {
    use openobserve_core::anomaly_detection::UpdateAnomalyConfigRequest;

    if let Some(resp) = crate::request::anomaly_detection::disabled_response() {
        return resp;
    }
    // Neither an alert nor an anomaly config of this org: the same 404 the OSS path gives,
    // not the 500 a later "Config not found" would map to (o2-enterprise#3566).
    match openobserve_core::anomaly_detection::get_config(org_id, anomaly_id).await {
        Ok(Some(_)) => {}
        Ok(None) => return MetaHttpResponse::not_found(format!("alert {anomaly_id} not found")),
        Err(e) => return MetaHttpResponse::internal_error(e.to_string()),
    }
    // A folder_id on the update is a move, and the route gate only covers `?folder=`.
    if let Some(folder) = fields.folder_id.as_deref().filter(|f| !f.is_empty())
        && let Err(res) = require_permission(
            try_check_folder_write_permissions(org_id, &user_id, "alert_folders", folder).await,
            "Unauthorized Access",
        )
    {
        return res;
    }

    // only a named owner moves ownership; an omitted or empty one keeps the stored owner
    let owner = fields
        .owner
        .or_else(|| alert.owner.clone())
        .filter(|owner| !owner.is_empty());
    let name = fields
        .name
        .or_else(|| Some(alert.name).filter(|n| !n.is_empty()));
    let description = fields
        .description
        .or_else(|| Some(alert.description).filter(|d| !d.is_empty()));

    let req = UpdateAnomalyConfigRequest {
        name,
        description,
        query_mode: fields.query_mode,
        filters: fields.filters,
        custom_sql: fields.custom_sql,
        detection_function: fields.detection_function,
        detection_function_field: None, /* already combined into detection_function by
                                         * anomaly_fields() */
        histogram_interval: fields.histogram_interval,
        schedule_interval: fields.schedule_interval,
        detection_window_seconds: fields.detection_window_seconds,
        training_window_days: fields.training_window_days,
        percentile: fields.percentile,
        alert_budget_per_day: fields.alert_budget_per_day,
        level_half_width_seconds: fields.level_half_width_seconds.map(Some),
        band_width: fields.band_width,
        alert_direction: fields.alert_direction,
        alert_window_buckets: fields.alert_window_buckets,
        alert_window_fire_pct: fields.alert_window_fire_pct,
        alert_window_recover_pct: fields.alert_window_recover_pct,
        retrain_interval_days: fields.retrain_interval_days,
        alert_enabled: fields.alert_enabled,
        template: fields.template,
        alert_destinations: Some(alert.destinations),
        enabled: fields.enabled,
        folder_id: fields.folder_id,
        owner,
        // The v2 PUT carries the FULL alert body, so this is replace
        // semantics: wrapping in `Some` means an omitted priority clears it,
        // matching how tags behave one line down.
        priority: Some(alert.priority),
        // `Some(vec![])` clears; the shared body always supplies a Vec,
        // so an edit that removes every tag does clear them.
        tags: Some(alert.tags),
    };
    if let Err(resp) = guard_anomaly_update(org_id, anomaly_id, &user_id, &req).await {
        return resp;
    }

    match openobserve_core::anomaly_detection::update_config(org_id, anomaly_id, req).await {
        Ok(v) => MetaHttpResponse::json(v),
        Err(e) => anomaly_save_error(e),
    }
}

/// The version an `If-Match` names; `*` and no header mean an unconditional save.
fn if_match_version(headers: &HeaderMap) -> Result<Option<i64>, Response> {
    let Some(value) = headers.get(IF_MATCH) else {
        return Ok(None);
    };
    let tag = value.to_str().unwrap_or_default().trim();
    if tag == "*" {
        return Ok(None);
    }
    let tag = tag.strip_prefix("W/").unwrap_or(tag);
    let tag = tag
        .strip_prefix('"')
        .and_then(|t| t.strip_suffix('"'))
        .unwrap_or(tag);
    tag.parse::<i64>().map(Some).map_err(|_| {
        MetaHttpResponse::bad_request("If-Match must be the alert's version from GetAlert")
    })
}

fn with_etag(mut resp: Response, version: Option<i64>) -> Response {
    if let Some(value) = version.and_then(|v| HeaderValue::from_str(&format!("\"{v}\"")).ok()) {
        resp.headers_mut().insert(ETAG, value);
    }
    resp
}

/// DeleteAlert
#[utoipa::path(
    delete,
    path = "/v2/{org_id}/alerts/{alert_id}",
    context_path = "/api",
    tag = "Alerts",
    operation_id = "DeleteAlert",
    summary = "Delete alert",
    description = "Permanently removes an alert and all its configurations including conditions, triggers, and notification settings. This action cannot be undone and will stop all monitoring and notifications for the deleted alert. Also deletes composite alerts; returns 409 when the alert is referenced by one or more composite alerts.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("alert_id" = String, Path, description = "Alert ID"),
        ("folder" = Option<String>, Query, description = "Folder ID (Required if RBAC enabled)"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = MetaHttpResponse),
        (status = 409, description = "Referenced by composite alerts", content_type = "application/json", body = Object),
        (status = 500, description = "Failure",  content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "delete"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false, "description": "Delete an alert by ID", "category": "alerts", "requires_confirmation": true}))
    )
)]
pub async fn delete_alert(
    Path((org_id, alert_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    let alert_id_str = alert_id.clone();
    let alert_id = match Ksuid::from_str(&alert_id) {
        Ok(id) => id,
        Err(_) => {
            return MetaHttpResponse::not_found(format!("invalid alert id {alert_id}"));
        }
    };
    #[cfg(feature = "enterprise")]
    if let Err(resp) = security::guard_siem_ids(
        &org_id,
        &user_email.user_id,
        "DELETE",
        [alert_id_str.as_str()],
    )
    .await
    {
        return resp;
    }
    let client = get_orm_client_rw().await;

    // Check whether this ID belongs to a regular alert before attempting delete.
    // delete_by_id silently returns Ok(()) when the record is not found (required
    // for super-cluster sync idempotency), so we must check existence explicitly.
    let is_regular_alert = alert::get_by_id(client, &org_id, alert_id).await.is_ok();

    if is_regular_alert {
        return match alert::delete_by_id_user(client, &org_id, alert_id).await {
            Ok(_) => MetaHttpResponse::ok("Alert deleted"),
            Err(AlertError::AlertReferencedByComposites { parents }) => {
                reference_conflict_response(
                    &org_id,
                    &user_email.user_id,
                    parents
                        .into_iter()
                        .map(|parent| (parent.alert_id, parent.name, parent.folder_id))
                        .collect(),
                )
                .await
            }
            Err(e) => e.into(),
        };
    }

    if let Some(_composite) =
        openobserve_core::alerts::composite::get_composite(&org_id, &alert_id_str)
            .await
            .ok()
            .flatten()
    {
        #[cfg(feature = "enterprise")]
        if let Err(res) =
            composite_subject_guard(&_composite.definition, &user_email.user_id, "DELETE").await
        {
            return res;
        }
        return match openobserve_core::alerts::composite::delete_composite(&org_id, &alert_id_str)
            .await
        {
            Ok(()) => composite_change(&alert_id_str).attach(MetaHttpResponse::ok("Alert deleted")),
            Err(openobserve_core::alerts::composite::CompositeServiceError::ChildReferenced(
                parents,
            )) => {
                reference_conflict_response(
                    &org_id,
                    &user_email.user_id,
                    parents
                        .into_iter()
                        .map(|parent| (parent.id, parent.name, parent.folder_id))
                        .collect(),
                )
                .await
            }
            Err(error) => composite_error_response(error),
        };
    }

    // Not a regular alert — try anomaly detection config (enterprise only).
    #[cfg(feature = "enterprise")]
    {
        match openobserve_core::anomaly_detection::delete_config(&org_id, &alert_id_str).await {
            Ok(_) => MetaHttpResponse::ok("Alert deleted"),
            Err(e) => {
                let msg = e.to_string().to_lowercase();
                if msg.contains("not found") {
                    MetaHttpResponse::not_found(e.to_string())
                } else {
                    MetaHttpResponse::internal_error(e.to_string())
                }
            }
        }
    }

    #[cfg(not(feature = "enterprise"))]
    MetaHttpResponse::not_found(format!("alert {alert_id_str} not found"))
}

async fn readable_parent_snapshot(
    org_id: &str,
    user_id: &str,
    parents: Vec<(String, String, String)>,
) -> Result<(Vec<serde_json::Value>, usize), openobserve_core::authz::unavailable::AuthzUnavailable>
{
    #[cfg(not(feature = "enterprise"))]
    let _ = (org_id, user_id);
    let mut references = Vec::new();
    #[cfg(feature = "enterprise")]
    let mut hidden = 0;
    #[cfg(not(feature = "enterprise"))]
    let hidden = 0;
    #[cfg(feature = "enterprise")]
    let hidden_siem = {
        let ids: Vec<&str> = parents.iter().map(|(id, ..)| id.as_str()).collect();
        security::hidden_siem_among(org_id, user_id, &ids).await?
    };
    for (alert_id, name, folder_id) in parents {
        #[cfg(feature = "enterprise")]
        if hidden_siem.contains(&alert_id)
            || !try_check_permissions(
                &alert_id,
                org_id,
                user_id,
                "alerts",
                "GET",
                Some(&folder_id),
                false,
                true,
                false,
            )
            .await?
        {
            hidden += 1;
            continue;
        }
        references.push(serde_json::json!({
            "alert_id": alert_id,
            "name": name,
            "folder_id": folder_id,
        }));
    }
    Ok((references, hidden))
}

async fn reference_conflict_response(
    org_id: &str,
    user_id: &str,
    parents: Vec<(String, String, String)>,
) -> Response {
    let (references, hidden_reference_count) =
        match readable_parent_snapshot(org_id, user_id, parents).await {
            Ok(snapshot) => snapshot,
            Err(err) => {
                return openobserve_core::authz::unavailable::unavailable_response(
                    openobserve_core::authz::unavailable::SITE_PERMISSION_CHECK,
                    err,
                );
            }
        };
    (
        StatusCode::CONFLICT,
        Json(serde_json::json!({
            "code": "child_referenced",
            "message": "this alert is referenced by one or more composite alerts",
            "references": references,
            "hidden_reference_count": hidden_reference_count,
        })),
    )
        .into_response()
}

async fn bulk_delete_conflict(
    org_id: &str,
    user_id: &str,
    id: &str,
    parents: Vec<(String, String, String)>,
) -> Result<serde_json::Value, openobserve_core::authz::unavailable::AuthzUnavailable> {
    let (references, hidden_reference_count) =
        readable_parent_snapshot(org_id, user_id, parents).await?;
    Ok(serde_json::json!({
        "alert_id": id,
        "code": "child_referenced",
        "references": references,
        "hidden_reference_count": hidden_reference_count,
    }))
}

/// 503 that still lists the alerts already deleted, so the caller can drop them.
fn bulk_delete_unavailable(
    err: openobserve_core::authz::unavailable::AuthzUnavailable,
    successful: Vec<String>,
) -> Response {
    use openobserve_core::authz::unavailable::{
        SITE_PERMISSION_CHECK, authz_unavailable_response_with, unavailable,
    };
    let mut extra = serde_json::Map::new();
    extra.insert("successful".to_string(), successful.into());
    authz_unavailable_response_with(unavailable(SITE_PERMISSION_CHECK, err), extra)
}

/// Checks every id, and a composite's own folder, before any delete: a deny (403) or an
/// outage (503) must leave the whole batch untouched.
#[cfg(feature = "enterprise")]
async fn authorize_bulk_delete<R, RF, C, CF>(
    ids: &[String],
    query_folder: &str,
    own_folder: R,
    check: C,
) -> Result<(), Response>
where
    R: Fn(String) -> RF,
    RF: Future<Output = Option<String>>,
    C: Fn(String, String) -> CF,
    CF: Future<Output = Result<bool, AuthzUnavailable>>,
{
    for id in ids {
        let mut folders = vec![query_folder.to_string()];
        folders.extend(own_folder(id.clone()).await);
        for folder in folders {
            require_permission(check(id.clone(), folder).await, "Unauthorized Access")?;
        }
    }
    Ok(())
}

/// The source refusal for each of `ids` in request order; an outage on any id is a 503.
#[cfg(feature = "enterprise")]
async fn bulk_enable_refusals<D, DF>(
    ids: &[String],
    refusal: D,
) -> Result<Vec<Option<String>>, Response>
where
    D: Fn(String) -> DF,
    DF: Future<Output = Result<Option<String>, AuthzUnavailable>>,
{
    let mut by_id: StdHashMap<&str, Option<String>> = StdHashMap::new();
    let mut refusals = Vec::with_capacity(ids.len());
    for id in ids {
        if !by_id.contains_key(id.as_str()) {
            let answer = refusal(id.clone())
                .await
                .map_err(|err| unavailable_response(SITE_PERMISSION_CHECK, err))?;
            by_id.insert(id, answer);
        }
        refusals.push(by_id[id.as_str()].clone());
    }
    Ok(refusals)
}

/// DeleteAlertBulk
#[utoipa::path(
    delete,
    path = "/v2/{org_id}/alerts/bulk",
    context_path = "/api",
    tag = "Alerts",
    operation_id = "DeleteAlertBulk",
    summary = "Delete multiple alerts",
    description = "Permanently removes multiple alerts and all their configurations including conditions, triggers, and notification settings. This action cannot be undone and will stop all monitoring and notifications for the deleted alerts.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization id"),
    ),
    request_body(content = BulkDeleteRequest, description = "Alert ids", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = BulkDeleteAlertResponse),
        (status = 500, description = "Failure",  content_type = "application/json", body = ()),
        (status = 503, description = "Permission service unavailable; `successful` lists the alerts deleted before the outage", body = inline(openobserve_core::authz::unavailable::AuthzUnavailableBody),
            headers(("Retry-After" = u32, description = "3 seconds"), ("X-O2-Authz" = String, description = "unavailable"))),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "delete"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn delete_alert_bulk(
    Path(org_id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
    Headers(user_email): Headers<UserEmail>,
    Json(req): Json<BulkDeleteRequest>,
) -> Response {
    use openobserve_core::alerts::composite::{CompositeServiceError, delete_composite};
    let _user_id = user_email.user_id;
    let _folder_id = common::utils::http::get_folder(&query);

    // The delete loop unwraps each id, so a bad one is refused before anything is deleted.
    for id in &req.ids {
        if Ksuid::from_str(id).is_err() {
            return MetaHttpResponse::bad_request(format!("invalid alert id {id}"));
        };
    }

    #[cfg(feature = "enterprise")]
    {
        let own_folder = |id: String| {
            let org_id = org_id.clone();
            async move {
                let alert_id = Ksuid::from_str(&id).ok()?;
                let client = get_orm_client_rw().await;
                if alert::get_by_id(client, &org_id, alert_id).await.is_ok() {
                    return None;
                }
                openobserve_core::alerts::composite::get_composite(&org_id, &id)
                    .await
                    .ok()
                    .flatten()
                    .map(|composite| composite.definition.folder_id)
            }
        };
        let check = |id: String, folder: String| {
            let (org_id, user_id) = (org_id.clone(), _user_id.clone());
            async move {
                try_check_permissions(
                    &id,
                    &org_id,
                    &user_id,
                    "alerts",
                    "DELETE",
                    Some(&folder),
                    false,
                    true,
                    false,
                )
                .await
            }
        };
        if let Err(res) = authorize_bulk_delete(&req.ids, &_folder_id, own_folder, check).await {
            return res;
        }
    }
    #[cfg(feature = "enterprise")]
    if let Err(resp) = security::guard_siem_ids(
        &org_id,
        &_user_id,
        "DELETE",
        req.ids.iter().map(String::as_str),
    )
    .await
    {
        return resp;
    }

    let mut successful = Vec::with_capacity(req.ids.len());
    let mut unsuccessful = Vec::with_capacity(req.ids.len());
    let mut err = None;
    let mut conflicts = Vec::new();
    let mut deleted = Vec::with_capacity(req.ids.len());

    let client = get_orm_client_rw().await;
    for id in req.ids {
        // already checked this is valid, so ok to unwrap
        let alert_id = Ksuid::from_str(&id).unwrap();
        let mut parents = None;
        let is_regular_alert = alert::get_by_id(client, &org_id, alert_id).await.is_ok();
        let mut kind = if is_regular_alert {
            ObjectType::Alert
        } else {
            ObjectType::AnomalyDetection
        };
        let result = if is_regular_alert {
            match alert::delete_by_id_user(client, &org_id, alert_id).await {
                Ok(()) => Ok(()),
                Err(AlertError::AlertReferencedByComposites {
                    parents: referenced,
                }) => {
                    parents = Some(
                        referenced
                            .into_iter()
                            .map(|parent| (parent.alert_id, parent.name, parent.folder_id))
                            .collect::<Vec<_>>(),
                    );
                    Err("child_referenced".to_string())
                }
                Err(error) => Err(error.to_string()),
            }
        } else if let Some(_composite) =
            openobserve_core::alerts::composite::get_composite(&org_id, &id)
                .await
                .ok()
                .flatten()
        {
            kind = ObjectType::CompositeAlert;
            // Rechecked because a failed lookup in the up-front pass skips this folder check.
            #[cfg(feature = "enterprise")]
            let allowed =
                composite_subject_check(&_composite.definition, &_user_id, "DELETE").await;
            #[cfg(not(feature = "enterprise"))]
            let allowed: Result<
                bool,
                openobserve_core::authz::unavailable::AuthzUnavailable,
            > = Ok(true);
            match allowed {
                Err(unavailable) => {
                    let res = bulk_delete_unavailable(unavailable, successful);
                    return bulk_change(&org_id, ChangeAction::Delete, deleted).attach(res);
                }
                Ok(false) => Err("Unauthorized Access".to_string()),
                Ok(true) => match delete_composite(&org_id, &id).await {
                    Ok(()) => Ok(()),
                    Err(CompositeServiceError::ChildReferenced(referenced)) => {
                        parents = Some(
                            referenced
                                .into_iter()
                                .map(|parent| (parent.id, parent.name, parent.folder_id))
                                .collect::<Vec<_>>(),
                        );
                        Err("child_referenced".to_string())
                    }
                    Err(error) => Err(error.to_string()),
                },
            }
        } else {
            // Not a regular alert — fall back to anomaly config delete (enterprise only).
            #[cfg(not(feature = "enterprise"))]
            {
                Err(format!("alert {id} not found"))
            }
            #[cfg(feature = "enterprise")]
            openobserve_core::anomaly_detection::delete_config(&org_id, &id)
                .await
                .map_err(|e: anyhow::Error| e.to_string())
        };
        if let Some(parents) = parents {
            match bulk_delete_conflict(&org_id, &_user_id, &id, parents).await {
                Ok(conflict) => conflicts.push(conflict),
                Err(unavailable) => {
                    let res = bulk_delete_unavailable(unavailable, successful);
                    return bulk_change(&org_id, ChangeAction::Delete, deleted).attach(res);
                }
            }
        }
        match result {
            Ok(_) => {
                deleted.push((kind, id.clone()));
                successful.push(id);
            }
            Err(e) => {
                log::error!("error deleting alert {org_id}/{id} : {e}");
                unsuccessful.push(id);
                err = Some(e);
            }
        }
    }

    let change = bulk_change(&org_id, ChangeAction::Delete, deleted);
    change.attach(MetaHttpResponse::json(serde_json::json!({
        "successful": successful,
        "unsuccessful": unsuccessful,
        "err": err,
        "conflicts": conflicts,
    })))
}

/// Query parameters for the tag facet endpoint (PT-8b).
#[derive(Debug, serde::Deserialize, utoipa::IntoParams)]
#[into_params(style = Form, parameter_in = Query)]
#[serde(rename_all = "snake_case")]
pub struct ListAlertTagsQuery {
    /// Optional case-insensitive prefix filter for autocomplete.
    pub prefix: Option<String>,
    /// Maximum tags to return. Defaults to 100, capped at 1000.
    pub limit: Option<usize>,
    /// Restrict to one folder, matching the list endpoint's scope.
    pub folder: Option<String>,
}

/// One tag and how many visible alerts carry it.
#[derive(Debug, serde::Serialize, utoipa::ToSchema)]
pub struct AlertTagCount {
    pub tag: String,
    pub count: u64,
}

/// ListAlertTags
///
/// Distinct alert tags for autocomplete and facets (PT-8b).
///
/// **Authorization is load-bearing, not incidental (D23):** tag values leak
/// service, environment, team and customer names, so this returns only tags
/// carried by alerts the caller may actually list. It reuses the list
/// endpoint's permission path rather than scanning the org-wide cache.
#[utoipa::path(
    get,
    path = "/{org_id}/alerts/tags",
    context_path = "/api/v2",
    tag = "Alerts",
    operation_id = "ListAlertTags",
    summary = "List distinct alert tags",
    description = "Returns distinct tags across the alerts the caller can see, with occurrence counts, for autocomplete and filter facets.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name"), ListAlertTagsQuery),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Vec<AlertTagCount>),
        (status = 403, description = "Forbidden", content_type = "application/json"),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})),
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "list"}))
    )
)]
pub async fn list_alert_tags(
    Path(org_id): Path<String>,
    Query(query): Query<ListAlertTagsQuery>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(not(feature = "enterprise"))]
    let user_id = None;
    #[cfg(feature = "enterprise")]
    let user_id = Some(user_email.user_id.as_str());

    // Bounded (PT-8b): 1,000 alerts x 64 tags is 64,000 values, so "return
    // everything" is not an option the response size can afford.
    const DEFAULT_LIMIT: usize = 100;
    const MAX_LIMIT: usize = 1000;
    let limit = query.limit.unwrap_or(DEFAULT_LIMIT).clamp(1, MAX_LIMIT);

    // Resolve the caller's VISIBLE alerts through the same permission path the
    // list endpoint uses — this is what keeps the facet from leaking tags off
    // alerts the caller cannot see.
    let mut params = config::meta::alerts::alert::ListAlertsParams::new(&org_id);
    if let Some(folder) = query.folder.clone() {
        params = params.in_folder(&folder);
    }
    #[cfg(feature = "enterprise")]
    {
        let hidden = match security::hidden_siem_alert_ids(&org_id, &user_email.user_id).await {
            Ok(hidden) => hidden,
            Err(err) => return unavailable_response(SITE_PERMISSION_CHECK, err),
        };
        params = params.without_alert_ids(hidden.into_iter().collect());
    }
    let client = get_orm_client_ro().await;
    let visible_ids: Vec<String> = match alert::list_v2(client, user_id, params).await {
        Ok(list) => list
            .into_iter()
            .filter_map(|(_, a)| a.id.map(|id| id.to_string()))
            .collect(),
        Err(e) => return e.into(),
    };

    let counts = db::alerts::alert::tag_counts_for_alerts(&org_id, &visible_ids).await;

    // Resolve composite visibility in bulk (one query), mirroring the
    // regular-alert `visible_ids` path, rather than a per-composite
    // `check_permissions` call.
    #[cfg(feature = "enterprise")]
    let visibility = match permitted_alert_visibility(&org_id, user_email.user_id.as_str()).await {
        Ok(visibility) => visibility,
        Err(e) => return e.into(),
    };

    let mut composite_counts = std::collections::BTreeMap::<String, u64>::new();
    if let Ok(composites) = infra::table::alert_composites::list_by_org(client, &org_id).await {
        #[cfg(feature = "enterprise")]
        let composites =
            match security::visible_composites(&org_id, &user_email.user_id, composites).await {
                Ok(composites) => composites,
                Err(err) => return unavailable_response(SITE_PERMISSION_CHECK, err),
            };
        for composite in composites.into_iter().filter(|composite| {
            query
                .folder
                .as_ref()
                .is_none_or(|folder| &composite.folder_id == folder)
        }) {
            #[cfg(feature = "enterprise")]
            if !visible_alert(
                &visibility,
                &composite.id,
                &composite.folder_id,
                &composite.name,
            ) {
                continue;
            }
            let tags: Vec<String> = composite
                .tags
                .and_then(|tags| serde_json::from_value(tags).ok())
                .unwrap_or_default();
            for tag in tags {
                *composite_counts.entry(tag).or_default() += 1;
            }
        }
    }
    // Index the alert tag counts by tag so the composite merge is O(1) per tag
    // instead of a linear scan over every existing tag.
    let mut count_map: std::collections::HashMap<String, u64> = counts.iter().cloned().collect();
    for (tag, count) in composite_counts {
        *count_map.entry(tag).or_default() += count;
    }
    let mut counts: Vec<(String, u64)> = count_map.into_iter().collect();

    if let Some(prefix) = query.prefix.as_deref() {
        let prefix = prefix.trim().to_lowercase();
        if !prefix.is_empty() {
            counts.retain(|(tag, _)| tag.starts_with(&prefix));
        }
    }

    // Deterministic order: most-used first, then lexicographic so the tail is
    // stable rather than hash-ordered.
    counts.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    counts.truncate(limit);

    let body: Vec<AlertTagCount> = counts
        .into_iter()
        .map(|(tag, count)| AlertTagCount { tag, count })
        .collect();
    MetaHttpResponse::json(body)
}

/// ListAlerts
#[utoipa::path(
    get,
    path = "/v2/{org_id}/alerts",
    context_path = "/api",
    tag = "Alerts",
    operation_id = "ListAlerts",
    summary = "List organization alerts",
    description = "Retrieves a list of all alerts in the organization with filtering and pagination options. Shows alert summaries including names, status, folder organization, and basic configuration details for monitoring and management purposes.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ListAlertsQuery,
      ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = inline(ListAlertsResponseBody)),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "list"})),
        ("x-o2-mcp" = json!({
            "enabled": true,
            "readOnlyHint": true,
            "description": "List all alerts",
            "category": "alerts",
            "summary_fields": ["alert_id", "name", "stream_name", "stream_type", "enabled", "is_real_time", "folder_id", "folder_name"]
        }))
    )
)]
pub async fn list_alerts(
    Path(org_id): Path<String>,
    // `axum_extra`'s Query (serde_html_form) rather than axum's
    // (serde_urlencoded): only the former deserializes REPEATED keys into a
    // `Vec`, which PT-3 requires for `?priority=1&priority=2`. axum's Query
    // errors with "invalid type: string, expected a sequence".
    ExtraQuery(query): ExtraQuery<ListAlertsQuery>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(not(feature = "enterprise"))]
    let user_id = None;
    #[cfg(feature = "enterprise")]
    let user_id = Some(user_email.user_id.as_str());

    // Resolve the caller's visible object set once per request; it gates both
    // the composite merge below and the `referenced_by_composite_count`
    // enrichment, so we don't run per-row or duplicate permission lookups.
    let visibility = match user_id {
        Some(user_id) => match permitted_alert_visibility(&org_id, user_id).await {
            Ok(visibility) => visibility,
            Err(e) => return e.into(),
        },
        None => None,
    };

    let folder_slug = query.folder.clone();
    let name_substring = query.alert_name_substring.clone();
    let enabled_filter = query.enabled;
    let page_size_and_idx = query.page_size.map(|s| (s, query.page_idx.unwrap_or(0)));
    // The route check is skipped for a cross-folder read, so the handler is the only folder gate.
    #[cfg(feature = "enterprise")]
    let listable_folders = if folder_slug.is_none() {
        match alert::listable_alert_folders(&org_id, &user_email.user_id).await {
            // No listable folder is no access to alerts, which the skipped route check refused.
            Ok(Some(folders)) if folders.is_empty() => {
                return MetaHttpResponse::forbidden("Unauthorized Access");
            }
            Ok(folders) => folders,
            Err(e) => return e.into(),
        }
    } else {
        None
    };
    #[cfg(not(feature = "enterprise"))]
    let listable_folders: Option<Vec<String>> = None;

    // Resolve the tag filter to an alert-ID set BEFORE building the query
    // (PT-8): the tags column is JSON, and the filter must enter the SQL as an
    // ID predicate so pagination and sorting stay correct rather than
    // post-filtering an already-fetched page.
    let requested_tags = query.requested_tags();

    // Opt-in (dependency view only): destinations/template ride the response only
    // when asked for. Captured before `query` is moved into `params` below.
    let include_dependencies = query.include_dependencies.unwrap_or(false);

    #[cfg(not(feature = "enterprise"))]
    let mut params = query.into(&org_id);
    #[cfg(feature = "enterprise")]
    let mut params = query.into(&org_id);
    if let Some(folders) = &listable_folders {
        params = params.within_folders(folders.clone());
    }

    if !requested_tags.is_empty() {
        // `Some(empty)` is meaningful: no alert carries these tags, so the
        // result must be empty. Leaving it `None` would match everything.
        params = params.with_tag_alert_ids(
            db::alerts::alert::resolve_alert_ids_by_tags(&org_id, &requested_tags).await,
        );
    }
    #[cfg(feature = "enterprise")]
    {
        let hidden = match security::hidden_siem_alert_ids(&org_id, &user_email.user_id).await {
            Ok(hidden) => hidden,
            Err(err) => return unavailable_response(SITE_PERMISSION_CHECK, err),
        };
        params = params.without_alert_ids(hidden.into_iter().collect());
    }

    let alert_type = params.alert_type;
    // Anomaly configs are merged in AFTER the SQL query, so the priority/tag
    // filters in the query never touch them — they must be applied in Rust to
    // the merged rows instead (see below). Captured before `params` is moved.
    // (enterprise-only consumers; OSS builds merge no anomaly configs)
    #[cfg_attr(not(feature = "enterprise"), allow(unused_variables))]
    let priority_filter = params.priority.clone();
    #[cfg_attr(not(feature = "enterprise"), allow(unused_variables))]
    let tag_filter = requested_tags.clone();
    // Anomaly rows bypass the SQL ORDER BY too, so a merged list must be
    // re-sorted in memory.
    #[cfg_attr(not(feature = "enterprise"), allow(unused_variables))]
    let requested_sort = (params.sort_by, params.sort_desc);

    // Composite definitions are fetched once here — used both to decide whether
    // the `All` filter must merge (and so drop SQL pagination) and to build the
    // merged rows below.
    let db = get_orm_client_ro().await;
    let composite_definitions = if matches!(
        alert_type,
        AlertTypeFilter::All | AlertTypeFilter::Composite
    ) {
        infra::table::alert_composites::list_by_org(db, &org_id)
            .await
            .unwrap_or_default()
    } else {
        Vec::new()
    };
    #[cfg(feature = "enterprise")]
    let composite_definitions =
        match security::visible_composites(&org_id, &user_email.user_id, composite_definitions)
            .await
        {
            Ok(composites) => composites,
            Err(err) => return unavailable_response(SITE_PERMISSION_CHECK, err),
        };

    // Only force a full fetch when an extra kind is actually being merged in.
    // A single-kind list keeps SQL LIMIT/OFFSET so we don't fetch and sort
    // every row in memory. `All` merges composites (and, in enterprise, anomaly
    // configs) only when they exist.
    let merges_extra = match alert_type {
        AlertTypeFilter::Composite | AlertTypeFilter::AnomalyDetection => true,
        AlertTypeFilter::All => {
            !composite_definitions.is_empty() || {
                #[cfg(feature = "enterprise")]
                {
                    openobserve_core::anomaly_detection::list_configs(&org_id, None, None)
                        .await
                        .map(|configs| !configs.is_empty())
                        .unwrap_or(false)
                }
                #[cfg(not(feature = "enterprise"))]
                {
                    false
                }
            }
        }
        _ => false,
    };
    if merges_extra {
        // Bound the regular-alert fetch to the prefix that could fall inside the
        // requested page rather than fetching every row. Composites/anomalies
        // only push regular alerts down the merged order, so the regular rows in
        // any page are a subset of the first `(page_idx + 1) * page_size` regular
        // rows. Unpaginated requests (no page_size) still fetch everything.
        params.page_size_and_idx = page_size_and_idx
            .map(|(page_size, page_idx)| (page_idx.saturating_add(1).saturating_mul(page_size), 0));
    }

    // Fetch regular (scheduled / realtime) alerts unless the filter is anomaly-only.
    let mut list: Vec<ListAlertsResponseBodyItem> = if !matches!(
        alert_type,
        AlertTypeFilter::AnomalyDetection | AlertTypeFilter::Composite
    ) {
        let client = get_orm_client_ro().await;
        let mut scheduled_jobs: HashMap<String, Trigger> =
            scheduler::list_by_org(&org_id, Some(TriggerModule::Alert))
                .await
                .unwrap_or_default()
                .into_iter()
                .map(|t| (t.module_key.clone(), t))
                .collect();

        let folders_and_alerts = match alert::list_v2(client, user_id, params).await {
            Ok(v) => v,
            Err(e) => return e.into(),
        };

        folders_and_alerts
            .into_iter()
            // Apply is_real_time filter when a specific type is requested.
            .filter(|(_, a)| match alert_type {
                AlertTypeFilter::Scheduled => {
                    !a.is_real_time && a.query_condition.slo_condition.is_none()
                }
                AlertTypeFilter::Realtime => {
                    a.is_real_time && a.query_condition.slo_condition.is_none()
                }
                AlertTypeFilter::Slo => a.query_condition.slo_condition.is_some(),
                _ => true,
            })
            .map(|(folder, alert)| {
                let key = alert.get_unique_key();
                (folder, alert, scheduled_jobs.remove(&key))
            })
            .filter_map(|item| ListAlertsResponseBodyItem::try_from(item).ok())
            .collect()
    } else {
        vec![]
    };
    // Merge composite rows. Folder display names are resolved once (like the
    // regular-alert folder join) rather than one lookup per row.
    if matches!(
        alert_type,
        AlertTypeFilter::All | AlertTypeFilter::Composite
    ) && !composite_definitions.is_empty()
    {
        let folder_names: HashMap<String, String> =
            infra::table::folders::list_folders(&org_id, config::meta::folder::FolderType::Alerts)
                .await
                .map(|folders| {
                    folders
                        .into_iter()
                        .map(|folder| (folder.folder_id, folder.name))
                        .collect()
                })
                .unwrap_or_default();
        let mut trigger_data = scheduler::list_by_org(&org_id, Some(TriggerModule::CompositeAlert))
            .await
            .unwrap_or_default()
            .into_iter()
            .map(|t| (t.module_key.clone(), t))
            .collect();
        for definition in composite_definitions {
            if !folder_slug
                .as_ref()
                .is_none_or(|folder| &definition.folder_id == folder)
                || !name_substring.as_ref().is_none_or(|name| {
                    definition
                        .name
                        .to_lowercase()
                        .contains(&name.to_lowercase())
                })
                || !enabled_filter.is_none_or(|enabled| definition.enabled == enabled)
            {
                continue;
            }
            if !in_listable_folder(&listable_folders, &definition.folder_id)
                || !visible_alert(
                    &visibility,
                    &definition.id,
                    &definition.folder_id,
                    &definition.name,
                )
            {
                continue;
            }
            let folder_name = folder_names
                .get(&definition.folder_id)
                .cloned()
                .unwrap_or_else(|| definition.folder_id.clone());
            let Some(item) = composite_list_item(definition, &folder_name, &mut trigger_data)
            else {
                continue;
            };
            let priority_matches = match &priority_filter {
                None => true,
                Some(wanted) => item.priority.is_some_and(|priority| {
                    wanted.iter().any(|value| value.to_i32() as u8 == priority)
                }),
            };
            if priority_matches
                && config::meta::alerts::tags::matches_all_tags(&item.tags, &tag_filter)
            {
                list.push(item);
            }
        }
    }

    // Fetch anomaly detection configs and merge when the filter includes them (enterprise only).
    #[cfg(feature = "enterprise")]
    if matches!(
        alert_type,
        AlertTypeFilter::All | AlertTypeFilter::AnomalyDetection
    ) && let Ok(configs) = openobserve_core::anomaly_detection::list_configs(
        &org_id,
        folder_slug.as_deref(),
        name_substring.as_deref(),
    )
    .await
    {
        // Apply the Feature-2 filters here, because these rows bypassed the
        // SQL WHERE clause entirely. Without this a priority or tag filter
        // would return every anomaly config alongside the matching alerts.
        let before = list.len();
        list.extend(
            anomaly_list_items(&org_id, &configs)
                .await
                .into_iter()
                .filter(|item| in_listable_folder(&listable_folders, &item.folder_id))
                .filter(|item| anomaly_row_visible(&visibility, item))
                .filter(|item| enabled_filter.is_none_or(|enabled| item.enabled == enabled))
                .filter(|item| match &priority_filter {
                    None => true,
                    // An empty set means "asked for priorities, none valid" —
                    // matches nothing, same as the SQL side.
                    Some(wanted) => item
                        .priority
                        .is_some_and(|p| wanted.iter().any(|w| w.to_i32() as u8 == p)),
                })
                .filter(|item| {
                    config::meta::alerts::tags::matches_all_tags(&item.tags, &tag_filter)
                }),
        );
        // Without this the appended rows pin to the tail whatever order was
        // requested, and the pagination below cuts the combined list in the
        // wrong places. Only when something merged — an untouched list keeps
        // the database's own collation.
        if list.len() > before {
            sort_merged_alert_list(&mut list, requested_sort.0, requested_sort.1);
        }
    }

    sort_merged_alert_list(&mut list, requested_sort.0, requested_sort.1);

    // Apply pagination to the combined list. Single-kind lists were already
    // paginated by the SQL query, so only re-paginate when extra kinds were
    // merged in after it.
    let list = if merges_extra {
        if let Some((page_size, page_idx)) = page_size_and_idx {
            // Use saturating_mul to prevent u64 overflow before casting to usize.
            let start = page_idx.saturating_mul(page_size) as usize;
            list.into_iter()
                .skip(start)
                .take(page_size as usize)
                .collect()
        } else {
            list
        }
    } else {
        list
    };

    // Enrich with durable run state (Part IV of alerts.md). One batched query
    // over the page that is actually being returned — not per alert.
    let mut list = list;
    let status_unavailable = enrich_with_run_state(&org_id, &mut list).await;
    if let Err(err) = enrich_with_composite_metadata(&org_id, user_id, &visibility, &mut list).await
    {
        return openobserve_core::authz::unavailable::unavailable_response(
            openobserve_core::authz::unavailable::SITE_PERMISSION_CHECK,
            err,
        );
    }
    crate::models::alerts::responses::fill_active_downtimes(&org_id, &mut list).await;
    crate::models::alerts::responses::fill_active_leases(&org_id, &mut list).await;
    crate::models::alerts::responses::fill_suppression_summaries(&mut list).await;

    // Feature-scoped fields: keep destinations/template off the default list path
    // (bytes + module-scoped names) unless the dependency view explicitly opted in.
    if !include_dependencies {
        for item in &mut list {
            item.destinations = Vec::new();
            item.template = None;
        }
    }

    MetaHttpResponse::json(ListAlertsResponseBody {
        list,
        status_unavailable,
    })
}

fn in_listable_folder(listable_folders: &Option<Vec<String>>, folder_id: &str) -> bool {
    listable_folders
        .as_ref()
        .is_none_or(|folders| folders.iter().any(|folder| folder == folder_id))
}

// The anomaly merge has no permission filter of its own, unlike the SQL path.
#[cfg(any(feature = "enterprise", test))]
fn anomaly_row_visible(visibility: &AlertVisibility, item: &ListAlertsResponseBodyItem) -> bool {
    item.alert_type != "anomaly_detection"
        || visible_alert(
            visibility,
            &item.alert_id.to_string(),
            &item.folder_id,
            &item.name,
        )
}

/// Resolve the caller's visible alert/composite object set in one bulk query,
/// mirroring `alert::list_v2`'s `permitted_alerts` path. `None` means "no
/// filtering" (root user, OpenFGA disabled, or list-only-off), which is also the
/// only result in OSS builds.
pub(crate) async fn permitted_alert_visibility(
    org_id: &str,
    user_id: &str,
) -> Result<AlertVisibility, AlertError> {
    let Some(permitted) = alert::permitted_alerts(org_id, Some(user_id), None).await? else {
        return Ok(None);
    };
    let is_all_permitted = permitted
        .iter()
        .any(|object| object == &format!("alert:_all_{org_id}"));
    Ok(Some((is_all_permitted, permitted.into_iter().collect())))
}

/// Render a stored `{id}` expression with child IDs replaced by names; `None`
/// when any operand is missing from `names`.
fn name_resolved_expression(
    expression: &str,
    names: &hashbrown::HashMap<String, String>,
) -> Option<String> {
    let mut out = String::with_capacity(expression.len());
    let mut rest = expression;
    while let Some(open) = rest.find('{') {
        let close = rest[open..].find('}')? + open;
        out.push_str(&rest[..open]);
        out.push_str(names.get(&rest[open + 1..close])?);
        rest = &rest[close + 1..];
    }
    out.push_str(rest);

    // Match the operator wording the detail page already renders, so the two
    // views read the same for the same composite.
    // `!` takes a TRAILING space only, exactly as the front-end helper does:
    // a leading one turns `(!x)` into `( NOT x)`, which the detail page never
    // renders, and the two views must read identically for one composite.
    let spaced = out
        .replace("&&", " AND ")
        .replace("||", " OR ")
        .replace('!', "NOT ");
    Some(spaced.split_whitespace().collect::<Vec<_>>().join(" "))
}

pub(crate) fn visible_alert(
    visibility: &AlertVisibility,
    id: &str,
    folder_id: &str,
    name: &str,
) -> bool {
    match visibility {
        None => true,
        Some((is_all_permitted, permitted)) => {
            *is_all_permitted
                || permitted.contains(&format!("alert:{}", name))
                || permitted.contains(&format!("afolder:{}", folder_id))
                || permitted.contains(&format!("alert:{}/{}", folder_id, id))
                || permitted.contains(&format!("alert:{}", id))
        }
    }
}

async fn enrich_with_composite_metadata(
    org_id: &str,
    _user_id: Option<&str>,
    visibility: &AlertVisibility,
    list: &mut [ListAlertsResponseBodyItem],
) -> Result<(), openobserve_core::authz::unavailable::AuthzUnavailable> {
    let db = get_orm_client_ro().await;

    // Split the page by kind and resolve everything in bulk: one child-count
    // query for composites and two reverse-reference queries, instead of a
    // per-row `get_by_id` + `list_parents`.
    let mut composite_ids = Vec::new();
    let mut alert_ids = Vec::new();
    for item in list.iter() {
        if !matches!(item.alert_type.as_str(), "scheduled" | "slo" | "composite") {
            continue;
        }
        let id = item.alert_id.to_string();
        if item.alert_type == "composite" {
            composite_ids.push(id);
        } else {
            alert_ids.push(id);
        }
    }

    let child_counts = infra::table::alert_composites::children_count_for_many(db, &composite_ids)
        .await
        .unwrap_or_default();
    let parents_for_composites = infra::table::alert_composites::list_parents_for_many(
        db,
        org_id,
        infra::table::alert_composites::ChildKind::Composite,
        &composite_ids,
    )
    .await
    .unwrap_or_default();
    let parents_for_alerts = infra::table::alert_composites::list_parents_for_many(
        db,
        org_id,
        infra::table::alert_composites::ChildKind::Alert,
        &alert_ids,
    )
    .await
    .unwrap_or_default();

    // Two more bulk resolutions for the expression summary: the composites'
    // own definitions (for the stored `{id}` expression), then every operand
    // those expressions mention, for the names. Operands come from the
    // expression itself rather than a children query, so this needs no
    // per-composite round trip.
    let mut composite_expressions: hashbrown::HashMap<String, String> = hashbrown::HashMap::new();
    let mut operand_ids: Vec<String> = Vec::new();
    if !composite_ids.is_empty() {
        let definitions = infra::table::alert_composites::resolve_many(db, org_id, &composite_ids)
            .await
            .unwrap_or_default();
        for (id, resolution) in definitions {
            if let infra::table::alert_composites::Resolution::Composite(composite) = resolution {
                operand_ids.extend(
                    composite
                        .expression
                        .split(['{', '}'])
                        .skip(1)
                        .step_by(2)
                        .map(str::to_string),
                );
                composite_expressions.insert(id, composite.expression.clone());
            }
        }
        operand_ids.sort_unstable();
        operand_ids.dedup();
    }

    #[cfg(feature = "enterprise")]
    let hidden_siem = match _user_id {
        Some(user_id) => {
            let ids: Vec<&str> = operand_ids
                .iter()
                .map(String::as_str)
                .chain(parents_for_alerts.values().flatten().map(|p| p.id.as_str()))
                .chain(
                    parents_for_composites
                        .values()
                        .flatten()
                        .map(|p| p.id.as_str()),
                )
                .collect();
            security::hidden_siem_among(org_id, user_id, &ids).await?
        }
        None => Default::default(),
    };
    #[cfg(not(feature = "enterprise"))]
    let hidden_siem = std::collections::HashSet::<String>::new();

    let mut visible_child_names: hashbrown::HashMap<String, String> = hashbrown::HashMap::new();
    if !operand_ids.is_empty() {
        let operands = infra::table::alert_composites::resolve_many(db, org_id, &operand_ids)
            .await
            .unwrap_or_default();
        for (id, resolution) in operands {
            let (name, folder_id) = match resolution {
                infra::table::alert_composites::Resolution::Alert(alert) => {
                    (alert.name.clone(), alert.folder_id.clone())
                }
                infra::table::alert_composites::Resolution::Composite(composite) => {
                    (composite.name.clone(), composite.folder_id.clone())
                }
                _ => continue,
            };
            // Same gate as the reference counts above: a child the caller
            // cannot read is left out, which drops the whole summary for any
            // composite that mentions it.
            if !hidden_siem.contains(&id) && visible_alert(visibility, &id, &folder_id, &name) {
                visible_child_names.insert(id, name);
            }
        }
    }

    for item in list.iter_mut() {
        if !matches!(item.alert_type.as_str(), "scheduled" | "slo" | "composite") {
            continue;
        }
        let id = item.alert_id.to_string();
        if item.alert_type == "composite" {
            // Every listed composite exists; a composite with no child rows
            // still reports zero, matching the old per-row `children.len()`.
            item.child_count = Some(child_counts.get(&id).copied().unwrap_or(0));
            item.expression_summary = composite_expressions
                .get(&id)
                .and_then(|expression| name_resolved_expression(expression, &visible_child_names));
        }
        let parents = if item.alert_type == "composite" {
            &parents_for_composites
        } else {
            &parents_for_alerts
        };
        let readable = parents
            .get(&id)
            .map(|parents| {
                parents
                    .iter()
                    .filter(|parent| {
                        !hidden_siem.contains(&parent.id)
                            && visible_alert(
                                visibility,
                                &parent.id,
                                &parent.folder_id,
                                &parent.name,
                            )
                    })
                    .count()
            })
            .unwrap_or(0);
        item.referenced_by_composite_count = Some(readable);
    }
    Ok(())
}

/// Attach `last_outcome` / `last_outcome_at` / `last_outcome_since` to a page of
/// alerts from the `alert_states` rollup rows.
///
/// Best-effort: if the lookup fails the list is still returned, just without run
/// state. A state table problem must not take down the alerts page.
/// Re-sort a merged (regular + anomaly) list the way the SQL ORDER BY sorts
/// the regular one (PT-3): unset priority LAST in both directions, ties broken
/// on (name, folder name, id) so pagination stays a total order.
fn sort_merged_alert_list(
    list: &mut [ListAlertsResponseBodyItem],
    sort_by: Option<config::meta::alerts::alert::AlertSortField>,
    sort_desc: bool,
) {
    use std::cmp::Ordering;

    use config::meta::alerts::alert::AlertSortField;

    let tail = |a: &ListAlertsResponseBodyItem, b: &ListAlertsResponseBodyItem| {
        a.name
            .cmp(&b.name)
            .then_with(|| a.folder_name.cmp(&b.folder_name))
            .then_with(|| a.alert_id.to_string().cmp(&b.alert_id.to_string()))
    };
    match sort_by {
        Some(AlertSortField::Priority) => list.sort_by(|a, b| {
            // NULL priority sorts last regardless of direction, matching the
            // SQL's explicit CASE.
            let nulls = (a.priority.is_none() as u8).cmp(&(b.priority.is_none() as u8));
            let pri = match (a.priority, b.priority) {
                (Some(x), Some(y)) if sort_desc => y.cmp(&x),
                (Some(x), Some(y)) => x.cmp(&y),
                _ => Ordering::Equal,
            };
            nulls.then(pri).then_with(|| tail(a, b))
        }),
        Some(AlertSortField::Name) => list.sort_by(|a, b| {
            let name = if sort_desc {
                b.name.cmp(&a.name)
            } else {
                a.name.cmp(&b.name)
            };
            name.then_with(|| a.folder_name.cmp(&b.folder_name))
                .then_with(|| a.alert_id.to_string().cmp(&b.alert_id.to_string()))
        }),
        // Historical default, matching the SQL arm.
        None => list.sort_by(|a, b| {
            a.name
                .cmp(&b.name)
                .then_with(|| a.folder_name.cmp(&b.folder_name))
        }),
    }
}

/// Each group's ack in force on its current firing.
async fn group_acks(
    org_id: &str,
    alert_id: &str,
    groups: &[config::meta::alerts::state::AlertState],
) -> std::collections::HashMap<String, config::meta::alerts::ack::AckView> {
    if !groups.iter().any(|g| g.firing_started_at.is_some()) {
        return Default::default();
    }
    let acks = infra::table::alert_acks::list_for_alert(org_id, alert_id)
        .await
        .unwrap_or_default();
    let firing: std::collections::HashMap<&str, Option<i64>> = groups
        .iter()
        .map(|g| (g.group_key.as_str(), g.firing_started_at))
        .collect();
    acks.into_iter()
        .filter(|a| a.in_force_for(firing.get(a.group_key.as_str()).copied().flatten()))
        .map(|a| (a.group_key.clone(), a.view()))
        .collect()
}

/// Whether any live read failed, leaving the rows' live fields blank or incomplete.
async fn enrich_with_run_state(org_id: &str, list: &mut [ListAlertsResponseBodyItem]) -> bool {
    match read_live_fields(org_id, list).await {
        Ok(()) => false,
        Err(e) => {
            log::warn!("failed to load alert run state for list: {e}");
            true
        }
    }
}

/// Run state, acks and incidents onto every row.
async fn read_live_fields(
    org_id: &str,
    list: &mut [ListAlertsResponseBodyItem],
) -> Result<(), infra::errors::Error> {
    #[cfg_attr(not(feature = "enterprise"), allow(unused_variables))]
    let rollups = load_run_state(org_id, list).await?;
    #[cfg(feature = "enterprise")]
    enrich_with_incidents(org_id, list, &rollups).await?;
    Ok(())
}

/// Run state and acks onto every row, returning the rollups by alert id.
async fn load_run_state(
    org_id: &str,
    list: &mut [ListAlertsResponseBodyItem],
) -> Result<StdHashMap<String, AlertState>, infra::errors::Error> {
    if list.is_empty() {
        return Ok(StdHashMap::new());
    }
    let ids: Vec<String> = list.iter().map(|i| i.alert_id.to_string()).collect();
    let states = infra::table::alert_states::get_rollups(&ids).await?;
    if states.is_empty() {
        return Ok(StdHashMap::new());
    }
    let by_id: StdHashMap<_, _> = states
        .into_iter()
        .map(|s| (s.alert_id.clone(), s))
        .collect();
    for item in list.iter_mut() {
        if let Some(state) = by_id.get(&item.alert_id.to_string()) {
            item.last_outcome = state.last_outcome.as_ref().map(|o| o.to_string());
            item.last_outcome_at = state.last_outcome_at;
            item.last_outcome_since = state.since;
            item.level = state.level.map(|l| l.to_string());
            item.level_since = state.level_since;
            // §5.4: the group counts live on the rollup row and are the only
            // source for the "N of M groups firing" chip — they are computed
            // pre-cap, so they cannot be reconstructed by counting the
            // retained state rows. The exactness markers ride along because
            // exactness likewise cannot be re-derived from the counts and a
            // mutable cap setting.
            item.groups_observed = state.groups_observed.and_then(|n| i32::try_from(n).ok());
            item.groups_firing = state.groups_firing.and_then(|n| i32::try_from(n).ok());
            item.groups_observed_is_lower_bound = state.groups_observed_is_lower_bound;
            item.groups_firing_is_lower_bound = state.groups_firing_is_lower_bound;
            item.firing_started_at = state.firing_started_at;
        }
    }
    enrich_with_acks(org_id, list, &by_id).await?;
    Ok(by_id)
}

/// The list's ack chips: one read of every listed alert's acks, matched to each firing.
async fn enrich_with_acks(
    org_id: &str,
    list: &mut [ListAlertsResponseBodyItem],
    rollups: &StdHashMap<String, AlertState>,
) -> Result<(), infra::errors::Error> {
    let ids: Vec<String> = list.iter().map(|i| i.alert_id.to_string()).collect();
    let acks = infra::table::alert_acks::list_for_alerts(org_id, &ids).await?;
    let mut by_alert: std::collections::HashMap<String, Vec<config::meta::alerts::ack::AlertAck>> =
        Default::default();
    for a in acks {
        by_alert.entry(a.alert_id.clone()).or_default().push(a);
    }
    for item in list.iter_mut() {
        let id = item.alert_id.to_string();
        let Some(acks) = by_alert.get(&id) else {
            continue;
        };
        let mut firing: std::collections::HashMap<String, i64> = Default::default();
        if let Some(started) = rollups.get(&id).and_then(|r| r.firing_started_at) {
            firing.insert(
                config::meta::alerts::state::ROLLUP_GROUP_KEY.to_string(),
                started,
            );
        }
        if acks.iter().any(|a| !a.group_key.is_empty()) {
            let keys: Vec<String> = acks.iter().map(|a| a.group_key.clone()).collect();
            firing.extend(infra::table::alert_states::firing_groups(&id, Some(&keys)).await?);
        }
        item.ack = openobserve_core::alerts::ack::summary(acks, &firing);
    }
    Ok(())
}

/// The incident each firing alert's current episode belongs to (MK-1's Incident tile).
#[cfg(feature = "enterprise")]
async fn enrich_with_incidents(
    org_id: &str,
    list: &mut [ListAlertsResponseBodyItem],
    rollups: &StdHashMap<String, AlertState>,
) -> Result<(), infra::errors::Error> {
    use infra::table::alert_incidents::CaseFilter;
    use openobserve_core::alerts::ack::{episode_stands, pick_firing_incident};

    use crate::models::alerts::responses::AlertIncidentLink;

    let mut firing = Vec::new();
    for item in list.iter() {
        let id = item.alert_id.to_string();
        if let Some(rollup) = rollups.get(&id).filter(|r| r.is_firing()) {
            let detection = db::alerts::alert::any_siem_alert(org_id, [id.as_str()]).await;
            firing.push((id, rollup.episode_incident_id.clone(), detection));
        }
    }
    let episodes: Vec<String> = firing.iter().filter_map(|(_, e, _)| e.clone()).collect();
    let by_episode = infra::table::alert_incidents::get_many(org_id, &episodes).await?;
    let marked = |id: &String| by_episode.get(id).map(|m| m.security_case);
    // Only an alert whose episode is missing or of the other kind needs the batched lookup.
    let unlinked: StdHashMap<_, _> = firing
        .iter()
        .filter(|(_, e, d)| !e.as_ref().is_some_and(|e| episode_stands(marked(e), *d)))
        .map(|(id, _, d)| (id.clone(), CaseFilter::of_kind(*d)))
        .collect();
    let by_alert =
        infra::table::alert_incidents::find_open_incidents_containing_alerts(org_id, &unlinked)
            .await?;
    let mut links = StdHashMap::new();
    for (id, episode, detection) in firing {
        let open = by_alert.get(&id);
        let episode = episode.map(|e| (e.clone(), marked(&e)));
        let of_kind = async || Ok::<_, std::convert::Infallible>(open.map(|m| m.id.clone()));
        let Ok(Some(picked)) = pick_firing_incident(episode, detection, of_kind).await else {
            continue;
        };
        let Some(model) = open.filter(|m| m.id == picked).or(by_episode.get(&picked)) else {
            continue;
        };
        let link = AlertIncidentLink {
            id: model.id.clone(),
            title: model.title.clone(),
            status: model.status.parse().unwrap_or_default(),
        };
        links.insert(id, link);
    }
    for item in list.iter_mut() {
        if let Some(link) = links.get(&item.alert_id.to_string()) {
            item.incident = Some(link.clone());
        }
    }
    Ok(())
}

/// EnableAlert
#[utoipa::path(
    patch,
    path = "/v2/{org_id}/alerts/{alert_id}/enable",
    context_path = "/api",
    tag = "Alerts",
    operation_id = "EnableAlert",
    summary = "Enable or disable alert",
    description = "Toggles the active status of an alert to enable or disable its monitoring and notification functionality. When disabled, the alert will stop evaluating conditions and sending notifications until re-enabled.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("alert_id" = String, Path, description = "Alert ID"),
        EnableAlertQuery,
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = EnableAlertResponseBody),
        (status = 404, description = "NotFound", content_type = "application/json", body = ()),
        (status = 500, description = "Failure",  content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false, "description": "Enable or disable an alert", "category": "alerts"}))
    )
)]
pub async fn enable_alert(
    Path((org_id, alert_id)): Path<(String, String)>,
    Query(query): Query<EnableAlertQuery>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    let alert_id = match Ksuid::from_str(&alert_id) {
        Ok(id) => id,
        Err(_) => {
            return MetaHttpResponse::not_found(format!("invalid alert id {alert_id}"));
        }
    };
    let should_enable = query.value;
    #[cfg(feature = "enterprise")]
    if let Err(resp) = security::guard_siem_ids(
        &org_id,
        &user_email.user_id,
        "POST",
        [alert_id.to_string().as_str()],
    )
    .await
    {
        return resp;
    }
    #[cfg(feature = "enterprise")]
    if should_enable
        && let Err(resp) = openobserve_core::background_access::guard_loaded(
            &org_id,
            &user_email.user_id,
            openobserve_core::background_access::stored_alert_sources(
                &org_id,
                &alert_id.to_string(),
            ),
        )
        .await
    {
        return resp;
    }
    let client = get_orm_client_rw().await;
    let toggled =
        |object_type| AuditChange::toggled(object_type, alert_id.to_string(), should_enable);
    match alert::enable_by_id(client, &org_id, alert_id, should_enable).await {
        Ok(_) => {
            let resp_body = EnableAlertResponseBody {
                enabled: should_enable,
            };
            toggled(ObjectType::Alert).attach(MetaHttpResponse::json(resp_body))
        }
        Err(AlertError::AlertNotFound) => {
            if let Some(_composite) =
                openobserve_core::alerts::composite::get_composite(&org_id, &alert_id.to_string())
                    .await
                    .ok()
                    .flatten()
            {
                #[cfg(feature = "enterprise")]
                if let Err(res) =
                    composite_subject_guard(&_composite.definition, &user_email.user_id, "PUT")
                        .await
                {
                    return res;
                }
                return match openobserve_core::alerts::composite::set_composite_enabled(
                    &org_id,
                    &alert_id.to_string(),
                    should_enable,
                )
                .await
                {
                    Ok(()) => toggled(ObjectType::CompositeAlert).attach(MetaHttpResponse::json(
                        EnableAlertResponseBody {
                            enabled: should_enable,
                        },
                    )),
                    Err(error) => composite_error_response(error),
                };
            }
            #[cfg(not(feature = "enterprise"))]
            {
                MetaHttpResponse::not_found(format!("alert {alert_id} not found"))
            }
            #[cfg(feature = "enterprise")]
            {
                // Fall back to anomaly detection config
                use openobserve_core::anomaly_detection::UpdateAnomalyConfigRequest;
                if let Some(resp) = crate::request::anomaly_detection::disabled_response() {
                    return resp;
                }
                let req = UpdateAnomalyConfigRequest {
                    enabled: Some(should_enable),
                    ..Default::default()
                };
                match openobserve_core::anomaly_detection::update_config(
                    &org_id,
                    &alert_id.to_string(),
                    req,
                )
                .await
                {
                    Ok(_) => toggled(ObjectType::AnomalyDetection).attach(MetaHttpResponse::json(
                        EnableAlertResponseBody {
                            enabled: should_enable,
                        },
                    )),
                    Err(e) => {
                        let msg = e.to_string().to_lowercase();
                        if msg.contains("not found") {
                            MetaHttpResponse::not_found(e.to_string())
                        } else {
                            MetaHttpResponse::internal_error(e.to_string())
                        }
                    }
                }
            }
        }
        Err(e) => e.into(),
    }
}

/// EnableAlertBulk
#[utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/bulk/enable",
    context_path = "/api",
    tag = "Alerts",
    operation_id = "EnableAlertBulk",
    summary = "Enable or disable alert in bulk",
    description = "Toggles the active status of alerts to enable or disable its monitoring and notification functionality in bulk. When disabled, the alert will stop evaluating conditions and sending notifications until re-enabled.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        EnableAlertQuery,
    ),
    request_body(content = inline(AlertBulkEnableRequest), description = "Alert id list", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = AlertBulkEnableResponse),
        (status = 404, description = "NotFound", content_type = "application/json", body = ()),
        (status = 500, description = "Failure",  content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn enable_alert_bulk(
    Path(org_id): Path<String>,
    Query(query): Query<EnableAlertQuery>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    Json(req): Json<AlertBulkEnableRequest>,
) -> Response {
    let should_enable = query.value;
    let _folder_id = query.folder;

    #[cfg(feature = "enterprise")]
    {
        let user_id = &user_email.user_id;

        for id in &req.ids {
            let answer = try_check_permissions(
                &id.to_string(),
                &org_id,
                user_id,
                "alerts",
                "PUT",
                _folder_id.as_deref(),
                false,
                true,
                false,
            )
            .await;
            if let Err(res) = require_permission(answer, "Unauthorized Access") {
                return res;
            }
        }
        let ids: Vec<String> = req.ids.iter().map(ToString::to_string).collect();
        if let Err(resp) =
            security::guard_siem_ids(&org_id, user_id, "POST", ids.iter().map(String::as_str)).await
        {
            return resp;
        }
    }

    // Alert source checks run before any write, so their outage answers 503 with nothing enabled;
    // a composite is checked at its turn, so its outage answers 503 after earlier ids were toggled.
    #[cfg(feature = "enterprise")]
    let mut refusals = if should_enable {
        let ids: Vec<String> = req.ids.iter().map(ToString::to_string).collect();
        let (org_id, user_id) = (&org_id, &user_email.user_id);
        let refusal = |id: String| async move {
            openobserve_core::background_access::try_loaded_denial_message(
                org_id,
                user_id,
                openobserve_core::background_access::stored_alert_sources(org_id, &id),
            )
            .await
        };
        match bulk_enable_refusals(&ids, refusal).await {
            Ok(refusals) => refusals,
            Err(resp) => return resp,
        }
    } else {
        vec![None; req.ids.len()]
    }
    .into_iter();

    let mut successful = Vec::with_capacity(req.ids.len());
    let mut unsuccessful = Vec::with_capacity(req.ids.len());
    let mut err = None;
    let mut toggled = Vec::with_capacity(req.ids.len());

    let client = get_orm_client_rw().await;
    for id in req.ids {
        #[cfg(feature = "enterprise")]
        if let Some(message) = refusals.next().flatten() {
            unsuccessful.push(id);
            err = Some(message);
            continue;
        }
        match alert::enable_by_id(client, &org_id, id, should_enable).await {
            Ok(_) => {
                toggled.push((ObjectType::Alert, id.to_string()));
                successful.push(id);
            }
            Err(AlertError::AlertNotFound) => {
                if let Some(_composite) =
                    openobserve_core::alerts::composite::get_composite(&org_id, &id.to_string())
                        .await
                        .ok()
                        .flatten()
                {
                    #[cfg(feature = "enterprise")]
                    if let Err(res) =
                        composite_subject_guard(&_composite.definition, &user_email.user_id, "PUT")
                            .await
                    {
                        return bulk_change(&org_id, ChangeAction::toggle(should_enable), toggled)
                            .attach(res);
                    }
                    match openobserve_core::alerts::composite::set_composite_enabled(
                        &org_id,
                        &id.to_string(),
                        should_enable,
                    )
                    .await
                    {
                        Ok(()) => {
                            toggled.push((ObjectType::CompositeAlert, id.to_string()));
                            successful.push(id);
                        }
                        Err(error) => {
                            unsuccessful.push(id);
                            err = Some(error.to_string());
                        }
                    }
                    continue;
                }
                #[cfg(not(feature = "enterprise"))]
                {
                    unsuccessful.push(id);
                    err = Some(format!("alert {id} not found"));
                }
                #[cfg(feature = "enterprise")]
                {
                    // Fall back to anomaly detection config
                    use openobserve_core::anomaly_detection::UpdateAnomalyConfigRequest;
                    if crate::request::anomaly_detection::disabled_response().is_some() {
                        unsuccessful.push(id);
                        err = Some("Anomaly detection is disabled".to_string());
                        continue;
                    }
                    let req = UpdateAnomalyConfigRequest {
                        enabled: Some(should_enable),
                        ..Default::default()
                    };
                    match openobserve_core::anomaly_detection::update_config(
                        &org_id,
                        &id.to_string(),
                        req,
                    )
                    .await
                    {
                        Ok(_) => {
                            toggled.push((ObjectType::AnomalyDetection, id.to_string()));
                            successful.push(id);
                        }
                        Err(e) => {
                            log::error!("error in enabling anomaly config {id} : {e}");
                            unsuccessful.push(id);
                            err = Some(e.to_string());
                        }
                    }
                }
            }
            Err(e) => {
                log::error!("error in enabling alert {id} : {e}");
                unsuccessful.push(id);
                err = Some(e.to_string());
            }
        }
    }
    let change = bulk_change(&org_id, ChangeAction::toggle(should_enable), toggled);
    change.attach(MetaHttpResponse::json(AlertBulkEnableResponse {
        successful,
        unsuccessful,
        err,
    }))
}

/// TriggerAlert
#[utoipa::path(
    patch,
    path = "/v2/{org_id}/alerts/{alert_id}/trigger",
    context_path = "/api",
    tag = "Alerts",
    operation_id = "TriggerAlert",
    summary = "Manually trigger alert",
    description = "Manually triggers an alert to test its functionality and notification delivery. Useful for testing alert configurations, verifying notification channels, and ensuring alerts work as expected before relying on them for monitoring. When a destination or the on-call page could not be delivered, the response also carries `warning` with the reason. For an anomaly detection alert it runs detection now and returns `message`, `claim_lost`, `ineligible`, `anomaly_id`, `anomalies_found`, `points_scored` and `anomalies`; `claim_lost: true` means another detection run for this alert is in progress, and `ineligible: true` means the detector is disabled or untrained (`message` says which), so nothing was scored.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("alert_id" = String, Path, description = "Alert ID"),
        ("folder" = Option<String>, Query, description = "Folder ID (Required if RBAC enabled)"),
    ),
    responses(
        (status = 200, description = "Success; for an anomaly alert, the detection result (see description)", content_type = "application/json", body = Object),
        (status = 403, description = "Workflows is not in the license and the alert reached nobody else; `code` is 40001 and `error_detail` names the feature", content_type = "application/json", body = ()),
        (status = 404, description = "NotFound", content_type = "application/json", body = ()),
        (status = 500, description = "Failure",  content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false, "description": "Manually trigger an alert", "category": "alerts"}))
    )
)]
pub async fn trigger_alert(
    Path((org_id, alert_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    let alert_id = match Ksuid::from_str(&alert_id) {
        Ok(id) => id,
        Err(_) => {
            return MetaHttpResponse::not_found(format!("invalid alert id {alert_id}"));
        }
    };
    #[cfg(feature = "enterprise")]
    if let Err(resp) = security::guard_siem_ids(
        &org_id,
        &user_email.user_id,
        "POST",
        [alert_id.to_string().as_str()],
    )
    .await
    {
        return resp;
    }
    #[cfg(feature = "enterprise")]
    if let Err(resp) = openobserve_core::background_access::guard_loaded(
        &org_id,
        &user_email.user_id,
        openobserve_core::background_access::stored_alert_sources(&org_id, &alert_id.to_string()),
    )
    .await
    {
        return resp;
    }
    let client = get_orm_client_ro().await;
    match alert::trigger_by_id(client, &org_id, alert_id).await {
        Ok(triggered) => match triggered.warning() {
            Some(warning) => MetaHttpResponse::json(serde_json::json!({
                "code": 200,
                "message": triggered.response_message(),
                "warning": warning,
            })),
            None => MetaHttpResponse::ok(triggered.response_message()),
        },
        Err(AlertError::AlertNotFound) => {
            if let Some(_composite) =
                openobserve_core::alerts::composite::get_composite(&org_id, &alert_id.to_string())
                    .await
                    .ok()
                    .flatten()
            {
                #[cfg(feature = "enterprise")]
                if let Err(res) =
                    composite_subject_guard(&_composite.definition, &user_email.user_id, "PUT")
                        .await
                {
                    return res;
                }
                return match openobserve_core::alerts::composite::trigger_composite(
                    &org_id,
                    &alert_id.to_string(),
                )
                .await
                {
                    Ok(()) => MetaHttpResponse::ok("Alert triggered"),
                    Err(error) => composite_error_response(error),
                };
            }
            #[cfg(not(feature = "enterprise"))]
            {
                MetaHttpResponse::not_found(format!("alert {alert_id} not found"))
            }
            #[cfg(feature = "enterprise")]
            {
                if let Some(resp) = crate::request::anomaly_detection::disabled_response() {
                    return resp;
                }
                // Fall back to anomaly detection — trigger a detection run
                match openobserve_core::anomaly_detection::detect_anomalies(
                    &org_id,
                    &alert_id.to_string(),
                )
                .await
                {
                    // The reply carries `claim_lost`, so an in-flight run is not shown as fresh.
                    Ok(result) => MetaHttpResponse::json(result),
                    Err(e) => {
                        let msg = e.to_string().to_lowercase();
                        if msg.contains("not found") {
                            MetaHttpResponse::not_found(e.to_string())
                        } else {
                            MetaHttpResponse::internal_error(e.to_string())
                        }
                    }
                }
            }
        }
        Err(e) => e.into(),
    }
}

/// RetrainAlert
#[utoipa::path(
    patch,
    path = "/v2/{org_id}/alerts/{alert_id}/retrain",
    context_path = "/api",
    tag = "Alerts",
    operation_id = "RetrainAlert",
    summary = "Trigger retraining for an anomaly detection alert",
    description = "Triggers a model retrain for an anomaly detection alert. Returns 400 if called on a non-anomaly alert type.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("alert_id" = String, Path, description = "Anomaly detection alert ID"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = MetaHttpResponse),
        (status = 400, description = "Not an anomaly detection alert", content_type = "application/json", body = ()),
        (status = 404, description = "NotFound", content_type = "application/json", body = ()),
        (status = 500, description = "Failure",  content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false}))
    )
)]
pub async fn retrain_alert(
    Path((org_id, alert_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, alert_id);
        MetaHttpResponse::forbidden("Not Supported")
    }
    #[cfg(feature = "enterprise")]
    retrain_anomaly_alert(&org_id, alert_id, &user_email.user_id).await
}

#[cfg(feature = "enterprise")]
async fn retrain_anomaly_alert(org_id: &str, alert_id: String, user_id: &str) -> Response {
    let alert_id_str = alert_id.clone();
    let alert_id = match Ksuid::from_str(&alert_id) {
        Ok(id) => id,
        Err(_) => {
            return MetaHttpResponse::not_found(format!("invalid alert id {alert_id}"));
        }
    };
    let client = get_orm_client_ro().await;
    // Check if this is a regular alert — if so, return 400
    match alert::get_by_id(client, org_id, alert_id).await {
        Ok(_) => {
            return MetaHttpResponse::bad_request(
                "retrain is only supported for anomaly detection alerts",
            );
        }
        Err(AlertError::AlertNotFound) => {
            // Expected — fall through to anomaly detection
        }
        Err(e) => return e.into(),
    }
    if let Some(resp) = crate::request::anomaly_detection::disabled_response() {
        return resp;
    }
    if let Err(resp) = openobserve_core::background_access::guard_loaded(
        org_id,
        user_id,
        openobserve_core::background_access::runnable_anomaly_sources(org_id, &alert_id_str),
    )
    .await
    {
        return resp;
    }
    match openobserve_core::anomaly_detection::train_model(org_id, &alert_id_str).await {
        Ok(_) => MetaHttpResponse::ok("Retraining triggered"),
        Err(e) => {
            let msg = e.to_string().to_lowercase();
            if msg.contains("not found") {
                MetaHttpResponse::not_found(e.to_string())
            } else {
                MetaHttpResponse::internal_error(e.to_string())
            }
        }
    }
}

/// MoveAlerts
#[utoipa::path(
    patch,
    path = "/v2/{org_id}/alerts/move",
    context_path = "/api",
    tag = "Alerts",
    operation_id = "MoveAlerts",
    summary = "Move alerts between folders",
    description = "Moves one or more alerts from their current folder to a specified destination folder. Helps organize alerts into logical groups and manage access permissions when using role-based access control.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("folder" = Option<String>, Query, description = "From Folder ID (Required if RBAC enabled)"),
    ),
    request_body(content = inline(MoveAlertsRequestBody), description = "Identifies alerts and the destination folder", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = MetaHttpResponse),
        (status = 403, description = "Forbidden", content_type = "application/json", body = ()),
        (status = 404, description = "NotFound", content_type = "application/json", body = ()),
        (status = 500, description = "Failure",  content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false, "description": "Move alerts to another folder", "category": "alerts"}))
    )
)]
pub async fn move_alerts(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    Json(req_body): Json<MoveAlertsRequestBody>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let ids: Vec<String> = req_body.alert_ids.iter().map(ToString::to_string).collect();
        if let Err(resp) = security::guard_siem_ids(
            &org_id,
            &user_email.user_id,
            "POST",
            ids.iter().map(String::as_str),
        )
        .await
        {
            return resp;
        }
    }
    let client = get_orm_client_rw().await;
    let total_ids = req_body.alert_ids.len() + req_body.anomaly_config_ids.len();

    // anomaly_config_ids is now a required Vec (defaults to empty), so no
    // per-ID DB lookups are needed to classify those. Composite IDs are
    // resolved once into a set so the bulk move doesn't pay a per-ID
    // `get_composite` lookup.
    let composite_id_set: std::collections::HashSet<String> =
        infra::table::alert_composites::list_by_org(client, &org_id)
            .await
            .map(|definitions| {
                definitions
                    .into_iter()
                    .map(|definition| definition.id)
                    .collect()
            })
            .unwrap_or_default();
    let mut alert_ids: Vec<Ksuid> = Vec::new();
    let mut composite_ids = Vec::new();
    for id in req_body.alert_ids {
        if composite_id_set.contains(&id.to_string()) {
            composite_ids.push(id);
        } else {
            alert_ids.push(id);
        }
    }
    #[cfg(feature = "enterprise")]
    let anomaly_ids: Vec<Ksuid> = req_body.anomaly_config_ids;

    // The route is bypass:true, so the destination is only authorized here — the
    // anomaly and composite branches below have no folder check of their own.
    #[cfg(feature = "enterprise")]
    if let Err(res) = require_permission(
        try_check_folder_write_permissions(
            &org_id,
            &user_email.user_id,
            "alert_folders",
            &req_body.dst_folder_id,
        )
        .await,
        "Unauthorized Access",
    ) {
        return res;
    }

    // Every item is checked before any moves, so a batch with one bad id moves nothing.
    #[cfg(feature = "enterprise")]
    if !anomaly_ids.is_empty()
        && let Some(resp) = crate::request::anomaly_detection::disabled_response()
    {
        return resp;
    }
    #[cfg(feature = "enterprise")]
    for id in &anomaly_ids {
        if let Err(resp) = check_anomaly_move(&org_id, &user_email.user_id, &id.to_string()).await {
            return resp;
        }
    }
    let mut composite_moves = Vec::with_capacity(composite_ids.len());
    for id in composite_ids {
        match openobserve_core::alerts::composite::check_move_composite(
            &org_id,
            &id.to_string(),
            &user_email.user_id,
        )
        .await
        {
            Ok(src_folder) => composite_moves.push((id, src_folder)),
            Err(error) => return composite_error_response(error),
        }
    }

    // Checks all of its alerts before it updates any.
    if !alert_ids.is_empty()
        && let Err(e) = alert::move_to_folder(
            client,
            &org_id,
            &alert_ids,
            &req_body.dst_folder_id,
            &user_email.user_id,
        )
        .await
    {
        return e.into();
    }
    #[cfg(feature = "enterprise")]
    for id in anomaly_ids {
        use openobserve_core::anomaly_detection::UpdateAnomalyConfigRequest;
        let req = UpdateAnomalyConfigRequest {
            folder_id: Some(req_body.dst_folder_id.clone()),
            ..Default::default()
        };
        if let Err(e) =
            openobserve_core::anomaly_detection::update_config(&org_id, &id.to_string(), req).await
        {
            let msg = e.to_string().to_lowercase();
            if msg.contains("not found") {
                return MetaHttpResponse::not_found(e.to_string());
            }
            return MetaHttpResponse::internal_error(e.to_string());
        }
    }
    for (id, src_folder) in composite_moves {
        if let Err(error) = openobserve_core::alerts::composite::move_composite(
            &org_id,
            &id.to_string(),
            &src_folder,
            &req_body.dst_folder_id,
            &user_email.user_id,
        )
        .await
        {
            return composite_error_response(error);
        }
    }

    let message = if total_ids == 1 {
        "Alert moved"
    } else {
        "Alerts moved"
    };
    MetaHttpResponse::ok(message)
}

/// Refuses the move of an anomaly config the caller cannot edit in its current folder.
#[cfg(feature = "enterprise")]
async fn check_anomaly_move(org_id: &str, user_id: &str, id: &str) -> Result<(), Response> {
    // Fail closed: a read error or a config without a folder must deny.
    let src_folder = match openobserve_core::anomaly_detection::get_config(org_id, id).await {
        Ok(Some(cfg)) => cfg
            .get("folder_id")
            .and_then(|f| f.as_str())
            .map(str::to_string),
        Ok(None) => return Err(MetaHttpResponse::not_found(format!("alert {id} not found"))),
        Err(e) => return Err(MetaHttpResponse::internal_error(e.to_string())),
    };
    let Some(src_folder) = src_folder else {
        return Err(MetaHttpResponse::forbidden("Unauthorized Access"));
    };
    let answer = try_check_permissions(
        id,
        org_id,
        user_id,
        "alerts",
        "PUT",
        Some(&src_folder),
        false,
        true,
        false,
    )
    .await;
    require_permission(answer, "Unauthorized Access")
}

/// GenerateSql
#[utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/generate_sql",
    context_path = "/api",
    tag = "Alerts",
    operation_id = "GenerateSql",
    summary = "Generate SQL from alert query parameters",
    description = "Generates a SQL query string based on alert query parameters including stream, aggregations, and conditions. This endpoint is useful for testing alert queries and understanding the SQL that will be executed.",
    security(("Authorization"= [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    request_body(
        content = inline(GenerateSqlRequestBody),
        description = "SQL generation parameters",
        content_type = "application/json"
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = inline(GenerateSqlResponseBody)),
        (status = 400, description = "Bad request - invalid parameters", content_type = "application/json", body = Object),
        (status = 500, description = "Internal server error", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true, "description": "Generate SQL from natural language", "category": "alerts"}))
    )
)]
pub async fn generate_sql(
    Path(org_id): Path<String>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    #[cfg(not(feature = "enterprise"))] Headers(_user_email): Headers<UserEmail>,
    Json(req_body): Json<GenerateSqlRequestBody>,
) -> Response {
    // Convert HTTP models to internal types
    let stream_type: config::meta::stream::StreamType = req_body.stream_type.into();
    let query_condition: config::meta::alerts::QueryCondition = req_body.query_condition.into();

    #[cfg(feature = "enterprise")]
    {
        // Check stream permissions for enterprise builds
        if let Some(response) = check_stream_permissions(
            &req_body.stream_name,
            &org_id,
            &user_email.user_id,
            &stream_type,
            StreamPermissionResourceType::Search,
        )
        .await
        {
            return response;
        }
    }

    // Validate that the stream exists
    match infra::schema::get(&org_id, &req_body.stream_name, stream_type).await {
        Err(e) => {
            log::warn!(
                "Stream validation failed for org {} stream {} ({}): {}",
                org_id,
                req_body.stream_name,
                stream_type,
                e
            );
            return MetaHttpResponse::bad_request(format!(
                "Stream '{}' of type '{}' does not exist",
                req_body.stream_name, stream_type
            ));
        }
        Ok(schema) if schema.fields().is_empty() => {
            log::warn!(
                "Stream '{}' of type '{}' in org {} has no schema (does not exist)",
                req_body.stream_name,
                stream_type,
                org_id
            );
            return MetaHttpResponse::bad_request(format!(
                "Stream '{}' of type '{}' does not exist",
                req_body.stream_name, stream_type
            ));
        }
        Ok(_) => {
            // Stream exists and has a schema, continue
        }
    }

    // Extract conditions from query_condition or use default empty conditions
    let conditions = query_condition.conditions.clone().unwrap_or(
        config::meta::alerts::AlertConditionParams::V1(
            config::meta::alerts::ConditionList::LegacyConditions(vec![]),
        ),
    );

    let user_sql = match resolve_generate_sql(&query_condition) {
        Ok(v) => v,
        Err(e) => return e.into(),
    };
    if let Some(sql) = user_sql {
        // Unparseable user SQL cannot prove a GROUP BY, so report false instead of failing.
        let has_group_by = config::utils::sql::is_group_by_query(&sql).unwrap_or(false);
        return MetaHttpResponse::json(GenerateSqlResponseBody {
            sql,
            metadata: Some(GenerateSqlMetadata {
                has_aggregation: query_condition.aggregation.is_some(),
                has_conditions: conditions.len().await > 0,
                has_group_by,
            }),
        });
    }

    // Call the existing build_sql function from service layer
    match build_sql(
        &org_id,
        &req_body.stream_name,
        stream_type,
        &query_condition,
        &conditions,
    )
    .await
    {
        Ok(sql) => {
            // Calculate metadata
            let has_agg = query_condition.aggregation.is_some();
            let has_conds = conditions.len().await > 0;
            let has_group = has_agg
                && query_condition
                    .aggregation
                    .as_ref()
                    .map(|a| a.group_by.is_some() && !a.group_by.as_ref().unwrap().is_empty())
                    .unwrap_or(false);

            let response = GenerateSqlResponseBody {
                sql,
                metadata: Some(GenerateSqlMetadata {
                    has_aggregation: has_agg,
                    has_conditions: has_conds,
                    has_group_by: has_group,
                }),
            };
            MetaHttpResponse::json(response)
        }
        Err(e) => {
            let error_msg = e.to_string();
            log::warn!(
                "Failed to generate SQL for org {} stream {}: {}",
                org_id,
                req_body.stream_name,
                error_msg
            );
            MetaHttpResponse::bad_request(format!("Failed to generate SQL: {}", error_msg))
        }
    }
}

// `None` means fall through to build_sql; families that run no SQL are refused rather
// than silently answered with a generated `SELECT *`.
fn resolve_generate_sql(
    query_condition: &config::meta::alerts::QueryCondition,
) -> Result<Option<String>, AlertError> {
    use config::meta::alerts::QueryType;

    match query_condition.query_type {
        QueryType::Custom => Ok(None),
        QueryType::SQL => {
            let Some(sql) = query_condition.sql.as_ref().filter(|s| !s.is_empty()) else {
                return Err(AlertError::SqlMissingQuery);
            };
            if search::sql::RE_ONLY_SELECT.is_match(sql) {
                return Err(AlertError::SqlContainsSelectStar);
            }
            Ok(Some(sql.clone()))
        }
        QueryType::PromQL => Err(AlertError::SqlUnsupportedQueryType {
            query_type: "PromQL",
        }),
        QueryType::Slo => Err(AlertError::SqlUnsupportedQueryType { query_type: "SLO" }),
    }
}

#[cfg(test)]
mod tests {
    use axum::{http::StatusCode, response::Response};
    use config::meta::alerts::{QueryCondition, QueryType};
    use openobserve_core::alerts::alert::AlertError;
    use svix_ksuid::KsuidLike;

    use super::{
        BulkDeleteRequest, GetAlertResponseBody, HashMap, Headers, Json, Ksuid,
        ListAlertsResponseBodyItem, MetaAlert, ONCALL_LOCKED_WARNING, Path, Query, UserEmail,
        WORKFLOWS_LOCKED_WARNING, anomaly_row_visible, composite_created_response,
        composite_save_warnings, composite_updated_response, delete_alert_bulk, in_listable_folder,
        known_target_names, locked_target_ids, locked_target_warnings, resolve_generate_sql,
        save_warnings, visible_alert,
    };

    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn oss_retrain_alert_answers_403_before_parsing_the_id() {
        let resp = super::retrain_alert(Path(("o".to_string(), "not-an-id".to_string()))).await;
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
    }

    fn row(name: &str, extra: serde_json::Value) -> ListAlertsResponseBodyItem {
        let mut value = serde_json::json!({
            "alert_id": Ksuid::new(None, None).to_string(),
            "folder_id": "default",
            "folder_name": "default",
            "name": name,
            "alert_type": "scheduled",
            "enabled": true,
            "is_real_time": false,
        });
        value
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        serde_json::from_value(value).unwrap()
    }

    #[test]
    fn test_anomaly_rows_obey_the_callers_permissions() {
        let anomaly = row("a", serde_json::json!({"alert_type": "anomaly_detection"}));
        let regular = row("r", serde_json::json!({}));
        let grant = format!("alert:{}", anomaly.alert_id);
        let denied = Some((false, hashbrown::HashSet::new()));
        let allowed = Some((false, [grant].into_iter().collect()));
        let org_wide = Some((true, hashbrown::HashSet::new()));

        assert!(!anomaly_row_visible(&denied, &anomaly));
        assert!(anomaly_row_visible(&allowed, &anomaly));
        assert!(anomaly_row_visible(&org_wide, &anomaly));
        assert!(anomaly_row_visible(&None, &anomaly));
        assert!(anomaly_row_visible(&denied, &regular), "SQL path filtered");
    }

    /// Exporting `last_failed_at` hands an importer a backoff anchor for a model it never ran.
    #[cfg(feature = "enterprise")]
    #[test]
    fn test_export_strips_last_failed_at_with_the_rest_of_the_runtime_state() {
        let mut config = serde_json::json!({
            "anomaly_id": "a1",
            "name": "keep me",
            "threshold": 95,
            "is_trained": true,
            "training_started_at": 1_700_000_000_000_000i64,
            "training_completed_at": 1_700_000_000_000_000i64,
            "last_processed_timestamp": 1_700_000_000_000_000i64,
            "current_model_version": 7,
            "status": 3,
            "last_error": "boom",
            "retries": 4,
            "last_failed_at": 1_700_000_000_000_000i64,
            "last_alert_fired_at": 1_700_000_000_000_000i64,
            "last_recovery_notified_at": 1_700_000_000_000_000i64,
        });

        super::strip_anomaly_runtime_state(config.as_object_mut().unwrap());

        let left: Vec<&str> = config
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        assert_eq!(left, vec!["anomaly_id", "name", "threshold"]);
    }

    /// A detection converted from ops: its old incident until a case opens, then the case.
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn the_list_links_a_converted_alert_to_the_incident_acknowledgement_targets() {
        use config::meta::{
            alerts::{
                alert::{Alert, SIEM_ATTRIBUTE},
                state::{AlertState, ROLLUP_GROUP_KEY},
            },
            self_reporting::usage::RunOutcome,
        };
        use infra::table::alert_incidents::{add_alert_to_incident, create, mark_security_case};

        crate::request::security::tests::meta_store().await;
        let org = format!("convert_{}", config::ider::uuid());
        let mut item = row("a1", serde_json::json!({}));
        let id = item.alert_id.to_string();
        let mut alert = Alert::default();
        alert.context_attributes = Some([(SIEM_ATTRIBUTE.into(), "true".into())].into());
        let key = db::alerts::alert::cache_alert_key(&org, &id);
        let cached = (Default::default(), std::sync::Arc::new(alert));
        common::infra::config::ALERTS
            .write()
            .await
            .insert(key, cached);
        let hold = async |case: bool| {
            let held = create(&org, "P2", serde_json::json!({}), "alert_id", 1, None).await;
            let held = held.unwrap().id;
            if case {
                mark_security_case(&org, &held).await.unwrap();
            }
            add_alert_to_incident(&held, &id, "a1", "internal", 1, "alert_id")
                .await
                .unwrap();
            held
        };
        let ops = hold(false).await;
        let mut rollup = AlertState::empty(&id, ROLLUP_GROUP_KEY);
        rollup.last_outcome = Some(RunOutcome::Firing);
        rollup.episode_incident_id = Some(ops.clone());
        let rollups = super::StdHashMap::from([(id.clone(), rollup)]);
        let mut linked = async || {
            let list = std::slice::from_mut(&mut item);
            super::enrich_with_incidents(&org, list, &rollups)
                .await
                .unwrap();
            item.incident.as_ref().map(|link| link.id.clone())
        };
        assert_eq!(linked().await, Some(ops));
        let case = hold(true).await;
        assert_eq!(linked().await, Some(case));
    }

    fn status(err: AlertError) -> StatusCode {
        Response::from(err).status()
    }

    async fn body_json(response: Response) -> serde_json::Value {
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    fn composite_definition(
        workflows: serde_json::Value,
    ) -> infra::table::entity::alert_composites::Model {
        infra::table::entity::alert_composites::Model {
            id: "c1".to_string(),
            org: "org".to_string(),
            folder_id: "default".to_string(),
            name: "c1".to_string(),
            description: None,
            expression: "a".to_string(),
            warning_counts_as_firing: false,
            stale_child_policy: 0,
            destinations: serde_json::json!([]),
            template: None,
            context_attributes: None,
            enabled: true,
            silence_seconds: 0,
            creates_incident: false,
            workflows,
            priority: None,
            tags: None,
            owner: None,
            last_edited_by: None,
            updated_at: None,
            evaluation_generation: 0,
            pending_period_sec: 0,
            incident_title_template: None,
        }
    }

    #[tokio::test]
    async fn a_license_denied_trigger_answers_403_with_the_license_code() {
        let denied = AlertError::FeatureNotLicensed("workflows".to_string());
        let response = Response::from(denied);
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        let body = body_json(response).await;
        assert_eq!(body["code"], 40001);
        assert_eq!(body["error_detail"], "workflows");
    }

    #[test]
    fn locked_target_warnings_name_only_what_is_locked_and_kept() {
        let workflow = WORKFLOWS_LOCKED_WARNING;
        let team = ONCALL_LOCKED_WARNING;
        for (has_workflows, has_team, workflows_locked, oncall_locked, expected) in [
            (true, true, true, true, vec![workflow, team]),
            (true, false, true, true, vec![workflow]),
            (false, true, true, true, vec![team]),
            (true, true, false, false, vec![]),
            (true, true, false, true, vec![team]),
            (true, true, true, false, vec![workflow]),
            (false, false, true, true, vec![]),
        ] {
            assert_eq!(
                locked_target_warnings(has_workflows, has_team, workflows_locked, oncall_locked),
                expected
            );
        }
    }

    #[tokio::test]
    async fn an_explicit_team_still_gets_its_lock_warning_before_routing_returns_early() {
        let mut alert = MetaAlert::default();
        alert.oncall_team = Some("tm_sre".to_string());
        assert_eq!(
            save_warnings("org", &alert, false, true).await,
            vec![ONCALL_LOCKED_WARNING]
        );
        alert.workflows = vec!["wf".to_string()];
        assert_eq!(
            save_warnings("org", &alert, true, true).await,
            vec![WORKFLOWS_LOCKED_WARNING, ONCALL_LOCKED_WARNING]
        );
    }

    #[test]
    fn a_composite_warns_only_for_a_stored_workflow_while_locked() {
        let with_workflow = composite_definition(serde_json::json!(["wf"]));
        assert_eq!(
            composite_save_warnings(&with_workflow, true),
            vec![WORKFLOWS_LOCKED_WARNING]
        );
        assert!(composite_save_warnings(&with_workflow, false).is_empty());
        let without = composite_definition(serde_json::json!([]));
        assert!(composite_save_warnings(&without, true).is_empty());
    }

    #[tokio::test]
    async fn both_composite_save_responses_carry_warnings() {
        let warnings = vec![WORKFLOWS_LOCKED_WARNING.to_string()];
        let created = body_json(composite_created_response(
            "c1".to_string(),
            "name".to_string(),
            warnings.clone(),
        ))
        .await;
        assert_eq!(created["warnings"][0], WORKFLOWS_LOCKED_WARNING);
        assert_eq!(created["id"], "c1");
        assert_eq!(created["message"], "Alert saved");

        let updated = body_json(composite_updated_response(warnings)).await;
        assert_eq!(updated["warnings"][0], WORKFLOWS_LOCKED_WARNING);
        assert_eq!(updated["message"], "Alert Updated");

        let clean = body_json(composite_updated_response(Vec::new())).await;
        assert!(clean.get("warnings").is_none());
    }

    #[test]
    fn only_locked_targets_ask_for_a_name() {
        let workflows = vec!["wf".to_string()];
        let none: &[String] = &[];
        assert_eq!(
            locked_target_ids(&workflows, Some("tm"), true, true),
            (workflows.as_slice(), Some("tm"))
        );
        assert_eq!(
            locked_target_ids(&workflows, Some("tm"), false, false),
            (none, None)
        );
        assert_eq!(
            locked_target_ids(&workflows, Some("tm"), false, true),
            (none, Some("tm"))
        );
        assert_eq!(
            locked_target_ids(&workflows, Some("  "), true, true),
            (workflows.as_slice(), None)
        );
    }

    #[test]
    fn a_deleted_target_is_left_out_of_the_names() {
        let names = known_target_names(vec![
            ("wf-live".to_string(), Some("Restart pods".to_string())),
            ("wf-deleted".to_string(), None),
            ("tm".to_string(), Some("Platform SRE".to_string())),
        ]);
        assert_eq!(names.len(), 2);
        assert_eq!(names["wf-live"], "Restart pods");
        assert_eq!(names["tm"], "Platform SRE");
        assert!(!names.contains_key("wf-deleted"));
    }

    #[test]
    fn the_get_body_keeps_the_alert_shape_and_adds_names_only_when_present() {
        let mut body: GetAlertResponseBody = (MetaAlert::default(), None).into();
        let bare = serde_json::to_value(&body).unwrap();
        assert_eq!(bare, serde_json::to_value(&body.alert).unwrap());
        assert!(bare.get("locked_target_names").is_none());

        body.locked_target_names
            .insert("wf".to_string(), "Restart pods".to_string());
        let named = serde_json::to_value(&body).unwrap();
        assert_eq!(named["locked_target_names"]["wf"], "Restart pods");
        assert_eq!(named["name"], bare["name"]);

        let parsed: GetAlertResponseBody = serde_json::from_value(named).unwrap();
        assert_eq!(parsed.locked_target_names["wf"], "Restart pods");
        assert_eq!(parsed.alert.name, body.alert.name);
    }

    #[test]
    fn the_get_body_names_the_folder_only_when_set() {
        let mut body: GetAlertResponseBody = (MetaAlert::default(), None).into();
        let bare = serde_json::to_value(&body).unwrap();
        assert!(bare.get("folder_id").is_none());
        assert!(bare.get("folder_name").is_none());

        body.folder_id = Some("2abc".to_string());
        body.folder_name = Some("Payments".to_string());
        let filed = serde_json::to_value(&body).unwrap();
        assert_eq!(filed["folder_id"], "2abc");
        assert_eq!(filed["folder_name"], "Payments");
        assert_eq!(filed["name"], bare["name"]);

        let parsed: GetAlertResponseBody = serde_json::from_value(filed).unwrap();
        assert_eq!(parsed.folder_id.as_deref(), Some("2abc"));
        assert_eq!(parsed.folder_name.as_deref(), Some("Payments"));
    }

    #[tokio::test]
    async fn a_composite_child_answers_400_with_a_stable_code() {
        use openobserve_core::alerts::composite::CompositeServiceError;

        let response = super::composite_error_response(CompositeServiceError::ChildIsComposite(
            "c1".to_string(),
        ));
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(body["code"], "child_is_composite");
    }

    // 400 Bad Request
    #[test]
    fn test_alert_name_missing_is_bad_request() {
        assert_eq!(
            status(AlertError::AlertNameMissing),
            StatusCode::BAD_REQUEST
        );
    }

    #[test]
    fn test_alert_name_contains_forward_slash_is_bad_request() {
        assert_eq!(
            status(AlertError::AlertNameContainsForwardSlash),
            StatusCode::BAD_REQUEST
        );
    }

    #[test]
    fn test_alert_name_ofga_unsupported_is_bad_request() {
        assert_eq!(
            status(AlertError::AlertNameOfgaUnsupported),
            StatusCode::BAD_REQUEST
        );
    }

    #[test]
    fn test_alert_id_missing_is_bad_request() {
        assert_eq!(status(AlertError::AlertIdMissing), StatusCode::BAD_REQUEST);
    }

    #[test]
    fn test_sql_missing_query_is_bad_request() {
        assert_eq!(status(AlertError::SqlMissingQuery), StatusCode::BAD_REQUEST);
    }

    #[test]
    fn test_sql_contains_select_star_is_bad_request() {
        assert_eq!(
            status(AlertError::SqlContainsSelectStar),
            StatusCode::BAD_REQUEST
        );
    }

    #[test]
    fn test_promql_missing_query_is_bad_request() {
        assert_eq!(
            status(AlertError::PromqlMissingQuery),
            StatusCode::BAD_REQUEST
        );
    }

    #[test]
    fn test_promql_missing_condition_is_bad_request() {
        assert_eq!(
            status(AlertError::PromqlMissingCondition),
            StatusCode::BAD_REQUEST
        );
    }

    #[test]
    fn test_realtime_missing_custom_query_is_bad_request() {
        assert_eq!(
            status(AlertError::RealtimeMissingCustomQuery),
            StatusCode::BAD_REQUEST
        );
    }

    #[test]
    fn test_template_not_configured_is_bad_request() {
        assert_eq!(
            status(AlertError::TemplateNotConfigured {
                dest: "slack".to_string()
            }),
            StatusCode::BAD_REQUEST
        );
    }

    #[test]
    fn test_period_exceeds_max_query_range_is_bad_request() {
        assert_eq!(
            status(AlertError::PeriodExceedsMaxQueryRange {
                max_query_range_hours: 24,
                stream_name: "logs".to_string(),
            }),
            StatusCode::BAD_REQUEST
        );
    }

    // 404 Not Found
    #[test]
    fn test_alert_not_found_is_not_found() {
        assert_eq!(status(AlertError::AlertNotFound), StatusCode::NOT_FOUND);
    }

    #[test]
    fn test_create_folder_not_found_is_not_found() {
        assert_eq!(
            status(AlertError::CreateFolderNotFound),
            StatusCode::NOT_FOUND
        );
    }

    #[test]
    fn test_move_destination_folder_not_found_is_not_found() {
        assert_eq!(
            status(AlertError::MoveDestinationFolderNotFound),
            StatusCode::NOT_FOUND
        );
    }

    #[test]
    fn test_composite_missing_destination_or_template_is_not_found() {
        use openobserve_core::alerts::composite::CompositeServiceError;
        for error in [
            AlertError::AlertDestinationNotFound {
                dest: "pagerduty".to_string(),
            },
            AlertError::AlertTemplateNotFound {
                template: "default".to_string(),
            },
        ] {
            let response =
                super::composite_error_response(CompositeServiceError::NotificationTarget(error));
            assert_eq!(response.status(), StatusCode::NOT_FOUND);
        }
    }

    #[test]
    fn test_alert_destination_not_found_is_not_found() {
        assert_eq!(
            status(AlertError::AlertDestinationNotFound {
                dest: "pagerduty".to_string()
            }),
            StatusCode::NOT_FOUND
        );
    }

    #[test]
    fn test_stream_not_found_is_not_found() {
        assert_eq!(
            status(AlertError::StreamNotFound {
                stream_name: "events".to_string()
            }),
            StatusCode::NOT_FOUND
        );
    }

    #[test]
    fn test_alert_template_not_found_is_not_found() {
        assert_eq!(
            status(AlertError::AlertTemplateNotFound {
                template: "default".to_string()
            }),
            StatusCode::NOT_FOUND
        );
    }

    // 409 Conflict
    #[test]
    fn test_create_already_exists_is_conflict() {
        assert_eq!(
            status(AlertError::CreateAlreadyExists),
            StatusCode::CONFLICT
        );
    }

    #[test]
    fn test_cross_folder_list_keeps_only_listable_folders() {
        let listable = Some(vec!["mine".to_string()]);
        assert!(in_listable_folder(&listable, "mine"));
        assert!(!in_listable_folder(&listable, "other"));
        assert!(!in_listable_folder(&Some(vec![]), "mine"));
        assert!(in_listable_folder(&None, "other"));
    }

    #[test]
    fn test_folder_grant_makes_a_folders_rows_visible() {
        let visibility = Some((false, ["afolder:mine".to_string()].into_iter().collect()));
        assert!(visible_alert(&visibility, "a1", "mine", "n"));
        assert!(!visible_alert(&visibility, "a1", "other", "n"));
    }

    // 403 Forbidden
    #[test]
    fn test_permitted_alerts_missing_user_is_forbidden() {
        assert_eq!(
            status(AlertError::PermittedAlertsMissingUser),
            StatusCode::FORBIDDEN
        );
    }

    #[test]
    fn test_permission_denied_is_forbidden() {
        assert_eq!(status(AlertError::PermissionDenied), StatusCode::FORBIDDEN);
    }

    #[test]
    fn test_user_not_found_is_forbidden() {
        assert_eq!(status(AlertError::UserNotFound), StatusCode::FORBIDDEN);
    }

    #[test]
    fn test_permitted_alerts_validator_is_forbidden() {
        assert_eq!(
            status(AlertError::PermittedAlertsValidator("err".to_string())),
            StatusCode::FORBIDDEN
        );
    }

    // 500 Internal Server Error
    #[test]
    fn test_create_default_folder_error_is_internal_error() {
        assert_eq!(
            status(AlertError::CreateDefaultFolderError),
            StatusCode::INTERNAL_SERVER_ERROR
        );
    }

    #[test]
    fn test_send_notification_error_is_internal_error() {
        assert_eq!(
            status(AlertError::SendNotificationError {
                error_message: "timeout".to_string()
            }),
            StatusCode::INTERNAL_SERVER_ERROR
        );
    }

    #[test]
    fn test_resolve_stream_name_error_is_internal_error() {
        assert_eq!(
            status(AlertError::ResolveStreamNameError(anyhow::anyhow!("err"))),
            StatusCode::INTERNAL_SERVER_ERROR
        );
    }

    #[test]
    fn test_infra_error_is_internal_server_error() {
        let err = infra::errors::Error::DbError(infra::errors::DbError::SeaORMError(
            "db unavailable".to_string(),
        ));
        assert_eq!(
            status(AlertError::InfraError(err)),
            StatusCode::INTERNAL_SERVER_ERROR
        );
    }

    #[test]
    fn test_decode_vrl_is_bad_request() {
        let io_err = std::io::Error::new(std::io::ErrorKind::InvalidData, "bad vrl");
        assert_eq!(
            status(AlertError::DecodeVrl(io_err)),
            StatusCode::BAD_REQUEST
        );
    }

    #[test]
    fn test_parse_cron_is_bad_request() {
        use std::str::FromStr as _;
        let cron_err = cron::Schedule::from_str("not-a-cron").unwrap_err();
        assert_eq!(
            status(AlertError::ParseCron(cron_err)),
            StatusCode::BAD_REQUEST
        );
    }

    #[test]
    fn test_frequency_out_of_range_is_bad_request() {
        assert_eq!(
            status(AlertError::FrequencyOutOfRange),
            StatusCode::BAD_REQUEST
        );
    }

    #[test]
    fn test_silence_out_of_range_is_bad_request() {
        assert_eq!(
            status(AlertError::SilenceOutOfRange),
            StatusCode::BAD_REQUEST
        );
    }

    #[test]
    fn test_tolerance_out_of_range_is_bad_request() {
        assert_eq!(
            status(AlertError::ToleranceOutOfRange),
            StatusCode::BAD_REQUEST
        );
    }

    #[test]
    fn test_tz_offset_out_of_range_is_bad_request() {
        assert_eq!(
            status(AlertError::TzOffsetOutOfRange),
            StatusCode::BAD_REQUEST
        );
    }

    #[test]
    fn test_cron_has_no_future_occurrence_is_bad_request() {
        assert_eq!(
            status(AlertError::CronHasNoFutureOccurrence {
                cron: "0 0 0 1 1 * 2020".to_string()
            }),
            StatusCode::BAD_REQUEST
        );
    }

    #[test]
    fn test_get_destination_with_template_error_is_internal_server_error() {
        use db::alerts::destinations::DestinationError;
        assert_eq!(
            status(AlertError::GetDestinationWithTemplateError(
                DestinationError::NotFound
            )),
            StatusCode::INTERNAL_SERVER_ERROR
        );
    }

    fn query_condition(query_type: QueryType, sql: Option<&str>) -> QueryCondition {
        QueryCondition {
            query_type,
            sql: sql.map(str::to_string),
            ..Default::default()
        }
    }

    #[test]
    fn generate_sql_returns_the_users_sql_for_sql_query_type() {
        let qc = query_condition(QueryType::SQL, Some("SELECT count(*) FROM \"logs\""));
        let resolved = resolve_generate_sql(&qc).unwrap();
        assert_eq!(
            resolved,
            Some("SELECT count(*) FROM \"logs\"".to_string()),
            "SQL-type conditions must not be discarded in favour of SELECT *"
        );
    }

    #[test]
    fn generate_sql_rejects_sql_query_type_with_no_query() {
        assert!(matches!(
            resolve_generate_sql(&query_condition(QueryType::SQL, None)),
            Err(AlertError::SqlMissingQuery)
        ));
        assert!(matches!(
            resolve_generate_sql(&query_condition(QueryType::SQL, Some(""))),
            Err(AlertError::SqlMissingQuery)
        ));
    }

    #[test]
    fn generate_sql_rejects_sql_query_type_containing_select_star() {
        assert!(matches!(
            resolve_generate_sql(&query_condition(
                QueryType::SQL,
                Some("SELECT * FROM \"logs\"")
            )),
            Err(AlertError::SqlContainsSelectStar)
        ));
    }

    #[test]
    fn generate_sql_defers_to_the_builder_for_custom_query_type() {
        // None means "no user-supplied SQL", i.e. the caller falls through to build_sql.
        assert_eq!(
            resolve_generate_sql(&query_condition(QueryType::Custom, None)).unwrap(),
            None
        );
    }

    #[test]
    fn generate_sql_rejects_promql_and_slo_rather_than_emitting_select_star() {
        // A query is supplied so the rejection is provably about the TYPE, not a missing
        // query — otherwise SqlMissingQuery would satisfy a bare is_err().
        for ty in [QueryType::PromQL, QueryType::Slo] {
            let err = resolve_generate_sql(&query_condition(ty, Some("SELECT 1")))
                .expect_err("must not silently fall through to SELECT *");
            assert_ne!(
                err.to_string(),
                AlertError::SqlMissingQuery.to_string(),
                "rejected for the wrong reason"
            );
            assert_eq!(status(err), StatusCode::BAD_REQUEST);
        }
    }

    #[tokio::test]
    async fn bulk_delete_refuses_an_invalid_id_instead_of_panicking() {
        let valid = Ksuid::new(None, None).to_string();
        for ids in [
            vec!["not-a-ksuid".to_string()],
            vec![valid, "not-a-ksuid".to_string()],
        ] {
            let resp = delete_alert_bulk(
                Path("default".to_string()),
                Query(HashMap::new()),
                Headers(UserEmail {
                    user_id: "user@example.com".to_string(),
                }),
                Json(BulkDeleteRequest { ids: ids.clone() }),
            )
            .await;
            assert_eq!(
                resp.status(),
                StatusCode::BAD_REQUEST,
                "{ids:?} must be refused with a 400"
            );
        }
    }

    #[tokio::test]
    async fn a_bulk_delete_outage_still_lists_the_deleted_alerts() {
        use openobserve_core::authz::unavailable::{AuthzUnavailable, UnavailableReason};

        let outage = AuthzUnavailable::from(UnavailableReason::Timeout);
        let resp = super::bulk_delete_unavailable(outage, vec!["deleted".to_string()]);
        assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(body["error_code"], "authz_unavailable");
        assert_eq!(body["successful"], serde_json::json!(["deleted"]));
    }

    #[cfg(feature = "enterprise")]
    mod bulk_delete_authorization {
        use std::sync::Mutex;

        use axum::http::StatusCode;
        use openobserve_core::authz::unavailable::{AuthzUnavailable, UnavailableReason};

        use super::super::authorize_bulk_delete;

        type Asked = Vec<(String, String)>;

        // id1 is a regular alert; id2 is a composite stored outside the query-string folder.
        async fn authorize(
            own_folder_answer: Result<bool, AuthzUnavailable>,
        ) -> (StatusCode, Asked) {
            let ids = vec!["id1".to_string(), "id2".to_string()];
            let asked = Mutex::new(Vec::new());
            let own_folder = |id: String| async move { (id == "id2").then(|| "own".to_string()) };
            let check = |id: String, folder: String| {
                asked.lock().unwrap().push((id, folder.clone()));
                async move {
                    if folder == "own" {
                        own_folder_answer
                    } else {
                        Ok(true)
                    }
                }
            };
            let status = match authorize_bulk_delete(&ids, "query", own_folder, check).await {
                Ok(()) => StatusCode::OK,
                Err(resp) => resp.status(),
            };
            (status, asked.into_inner().unwrap())
        }

        fn pair(id: &str, folder: &str) -> (String, String) {
            (id.to_string(), folder.to_string())
        }

        #[tokio::test]
        async fn a_composite_is_checked_on_its_own_folder_before_any_delete() {
            let (status, asked) = authorize(Ok(true)).await;
            assert_eq!(status, StatusCode::OK);
            assert_eq!(
                asked,
                vec![
                    pair("id1", "query"),
                    pair("id2", "query"),
                    pair("id2", "own")
                ]
            );
        }

        #[tokio::test]
        async fn a_deny_on_a_later_ids_own_folder_refuses_the_whole_batch_with_403() {
            let (status, asked) = authorize(Ok(false)).await;
            assert_eq!(status, StatusCode::FORBIDDEN);
            assert_eq!(asked.last(), Some(&pair("id2", "own")));
        }

        #[tokio::test]
        async fn an_outage_on_a_later_ids_own_folder_refuses_the_whole_batch_with_503() {
            let outage = AuthzUnavailable::from(UnavailableReason::Timeout);
            let (status, asked) = authorize(Err(outage)).await;
            assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
            assert_eq!(asked.last(), Some(&pair("id2", "own")));
        }
    }

    #[cfg(feature = "enterprise")]
    mod bulk_enable_refusals {
        use axum::http::StatusCode;
        use openobserve_core::authz::unavailable::{AuthzUnavailable, UnavailableReason};

        use super::super::bulk_enable_refusals;

        fn ids(names: &[&str]) -> Vec<String> {
            names.iter().map(ToString::to_string).collect()
        }

        #[tokio::test]
        async fn a_repeated_refused_id_is_refused_at_every_position() {
            let refusal =
                |id: String| async move { Ok((id == "x").then(|| format!("no read on {id}"))) };
            let refusals = bulk_enable_refusals(&ids(&["x", "y", "x"]), refusal)
                .await
                .unwrap();
            let refused = Some("no read on x".to_string());
            assert_eq!(refusals, vec![refused.clone(), None, refused]);
        }

        #[tokio::test]
        async fn an_outage_on_any_id_answers_503() {
            let refusal = |id: String| async move {
                if id == "y" {
                    Err(AuthzUnavailable::from(UnavailableReason::Timeout))
                } else {
                    Ok(None)
                }
            };
            let resp = bulk_enable_refusals(&ids(&["x", "y"]), refusal)
                .await
                .unwrap_err();
            assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);
        }
    }

    mod name_resolved_expression {
        use super::super::name_resolved_expression;

        fn names(pairs: &[(&str, &str)]) -> hashbrown::HashMap<String, String> {
            pairs
                .iter()
                .map(|(id, name)| (id.to_string(), name.to_string()))
                .collect()
        }

        #[test]
        fn resolves_operands_and_spells_out_operators() {
            let map = names(&[("a1", "checkout_errors"), ("b2", "db_latency")]);
            assert_eq!(
                name_resolved_expression("({a1} && {b2})", &map).unwrap(),
                // Parens stay tight against the operand, matching the
                // front-end's nameResolvedExpression for the same input.
                "(checkout_errors AND db_latency)"
            );
            assert_eq!(
                name_resolved_expression("{a1} || !{b2}", &map).unwrap(),
                "checkout_errors OR NOT db_latency"
            );
        }

        #[test]
        fn a_negated_operand_inside_a_group_reads_cleanly() {
            // The backend canonicalises `a && !b` into a nested form, so this
            // shape is what the list actually renders, not a synthetic case.
            let map = names(&[("a1", "checkout_errors"), ("b2", "db_latency")]);
            assert_eq!(
                name_resolved_expression("({a1} && (!{b2}))", &map).unwrap(),
                "(checkout_errors AND (NOT db_latency))"
            );
        }

        #[test]
        fn drops_the_summary_when_any_child_is_not_readable() {
            // The whole string is withheld rather than partially rendered: a
            // summary naming one of two children is worse than none, and a
            // placeholder would still confirm the hidden alert exists.
            let map = names(&[("a1", "checkout_errors")]);
            assert!(name_resolved_expression("{a1} && {b2}", &map).is_none());
        }

        #[test]
        fn leaves_a_malformed_expression_alone_instead_of_panicking() {
            let map = names(&[("a1", "checkout_errors")]);
            assert!(name_resolved_expression("{a1", &map).is_none());
        }

        #[test]
        fn a_name_containing_braces_cannot_break_the_next_operand() {
            // Substitution walks the source once and never re-scans what it
            // wrote, so a brace inside a name is inert rather than being
            // treated as the start of another operand.
            let map = names(&[("a1", "weird{b2}name"), ("b2", "second")]);
            assert_eq!(
                name_resolved_expression("{a1} && {b2}", &map).unwrap(),
                "weird{b2}name AND second"
            );
        }
    }

    #[cfg(feature = "enterprise")]
    mod stream_access {
        use axum::{
            Json,
            body::to_bytes,
            extract::{OriginalUri, Path},
            http::{StatusCode, Uri},
        };
        use config::meta::stream::StreamType;
        use openobserve_api_common::extractors::Headers;
        use openobserve_core::{
            auth::UserEmail,
            authz::{QuerySource, TypedStream, fake_checker},
            background_access::{anomaly_sources, guard_write},
        };
        use serde_json::json;

        use super::super::*;

        fn user() -> String {
            format!("{}@example.com", config::ider::uuid())
        }

        fn logs(org: &str, name: &str) -> TypedStream {
            TypedStream {
                org_id: org.to_string(),
                stream_type: StreamType::Logs,
                name: name.to_string(),
            }
        }

        async fn create(
            org: &str,
            user: &str,
            body: serde_json::Value,
        ) -> (StatusCode, serde_json::Value) {
            let resp = create_alert(
                Path(org.to_string()),
                OriginalUri(Uri::from_static("/api/v2/org/alerts")),
                Headers(UserEmail {
                    user_id: user.to_string(),
                }),
                Json(serde_json::from_value(body).unwrap()),
            )
            .await;
            json_body(resp).await
        }

        async fn json_body(resp: Response) -> (StatusCode, serde_json::Value) {
            let status = resp.status();
            let bytes = to_bytes(resp.into_body(), usize::MAX).await.unwrap();
            (status, serde_json::from_slice(&bytes).unwrap_or_default())
        }

        async fn guard_body(
            org: &str,
            user: &str,
            body: serde_json::Value,
        ) -> (StatusCode, serde_json::Value) {
            let req: CreateAlertRequestBody = serde_json::from_value(body).unwrap();
            let alert: MetaAlert = req.into();
            match guard_write(org, user, &alert_sources(org, &alert)).await {
                Ok(()) => (StatusCode::OK, serde_json::Value::Null),
                Err(resp) => json_body(resp).await,
            }
        }

        #[tokio::test]
        async fn alert_denied_stream_is_refused() {
            let caller = user();
            fake_checker().grant_read(&caller, &logs("sa_org1", "allowed"));
            let (status, body) = guard_body(
                "sa_org1",
                &caller,
                json!({
                    "name": "a1",
                    "stream_type": "logs",
                    "stream_name": "secret",
                    "query_condition": {
                        "type": "sql",
                        "sql": "SELECT * FROM secret JOIN allowed ON true JOIN other ON true"
                    }
                }),
            )
            .await;
            assert_eq!(status, StatusCode::FORBIDDEN);
            assert_eq!(
                body["message"],
                "Unauthorized Access: no read permission on logs/secret, logs/other"
            );
            assert!(body["hint"].as_str().is_some_and(|h| !h.is_empty()));
        }

        #[tokio::test]
        async fn the_save_validation_answers_before_the_stream_check() {
            fake_checker();
            let caller = user();
            let (status, body) = create(
                "sa_org1",
                &caller,
                json!({"name": "a:4", "stream_type": "logs", "stream_name": "secret",
                       "query_condition": {"type": "sql", "sql": "SELECT * FROM secret"}}),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST);
            assert_eq!(
                body["message"],
                AlertError::AlertNameOfgaUnsupported.to_string()
            );
        }

        #[tokio::test]
        async fn custom_and_promql_alerts_are_refused_on_their_streams() {
            fake_checker();
            let caller = user();
            let (status, body) = guard_body(
                "sa_org1",
                &caller,
                json!({"name": "a2", "stream_type": "logs", "stream_name": "secret",
                       "query_condition": {"type": "custom"}}),
            )
            .await;
            assert_eq!(status, StatusCode::FORBIDDEN);
            assert_eq!(
                body["message"],
                "Unauthorized Access: no read permission on logs/secret"
            );

            let (status, body) = guard_body(
                "sa_org1",
                &caller,
                json!({"name": "a3", "stream_type": "metrics", "stream_name": "cpu",
                       "query_condition": {"type": "promql", "promql": "cpu / mem"}}),
            )
            .await;
            assert_eq!(status, StatusCode::FORBIDDEN);
            assert_eq!(
                body["message"],
                "Unauthorized Access: no read permission on metrics/cpu, metrics/mem"
            );
        }

        #[tokio::test]
        async fn decrypt_key_without_permission_is_refused() {
            let caller = user();
            fake_checker().grant_read(&caller, &logs("sa_org1", "app"));
            let sources = [QuerySource::Sql {
                org_id: "sa_org1".to_string(),
                sql: "SELECT decrypt(body, 'vault_key') FROM app".to_string(),
                default_type: StreamType::Logs,
            }];
            let resp = guard_write("sa_org1", &caller, &sources).await.unwrap_err();
            let bytes = to_bytes(resp.into_body(), usize::MAX).await.unwrap();
            let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(
                body["message"],
                "Unauthorized Access: cipher keys: vault_key"
            );

            fake_checker().grant_cipher_key("sa_org1", &caller, "vault_key");
            assert!(guard_write("sa_org1", &caller, &sources).await.is_ok());
        }

        #[tokio::test]
        async fn readable_alert_body_passes_the_guard() {
            let caller = user();
            fake_checker().grant_read(&caller, &logs("sa_org1", "app"));
            let mut alert = MetaAlert::default();
            alert.stream_name = "app".to_string();
            alert.query_condition.query_type = config::meta::alerts::QueryType::SQL;
            alert.query_condition.sql = Some("SELECT count(*) FROM app".to_string());
            let sources = openobserve_core::background_access::alert_sources("sa_org1", &alert);
            assert!(guard_write("sa_org1", &caller, &sources).await.is_ok());
        }

        #[tokio::test]
        async fn org_admin_and_root_pass_and_admin_shortcut_stays_in_its_org() {
            let admin = user();
            fake_checker().grant_admin("sa_org1", &admin);
            let own = anomaly_sources("sa_org1", "logs", "secret", Some("SELECT * FROM other"));
            assert!(guard_write("sa_org1", &admin, &own).await.is_ok());
            let foreign = [QuerySource::Stream {
                org_id: "sa_org2".to_string(),
                stream_type: StreamType::Logs,
                name: "secret".to_string(),
            }];
            assert!(guard_write("sa_org1", &admin, &foreign).await.is_err());

            let root = user();
            fake_checker().grant_root(&root);
            assert!(guard_write("sa_org1", &root, &foreign).await.is_ok());
        }

        #[tokio::test]
        async fn undecodable_vrl_adds_no_source_so_the_save_answers_its_own_400() {
            let caller = user();
            fake_checker().grant_read(&caller, &logs("sa_org1", "app"));
            let mut alert = MetaAlert::default();
            alert.stream_name = "app".to_string();
            alert.query_condition.query_type = config::meta::alerts::QueryType::Custom;
            alert.query_condition.vrl_function = Some("%%%".to_string());
            let sources = openobserve_core::background_access::alert_sources("sa_org1", &alert);
            assert!(guard_write("sa_org1", &caller, &sources).await.is_ok());
        }

        #[tokio::test]
        async fn anomaly_denied_custom_sql_is_refused() {
            let caller = user();
            fake_checker().grant_read(&caller, &logs("sa_org1", "app"));
            let sources = anomaly_sources("sa_org1", "logs", "app", Some("SELECT * FROM secret"));
            let resp = guard_write("sa_org1", &caller, &sources).await.unwrap_err();
            assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        }

        #[test]
        fn a_composite_keeps_the_owner_its_body_names() {
            let req: CreateAlertRequestBody = serde_json::from_value(json!({
                "name": "c1",
                "owner": "someone@example.com",
                "composite_condition": {"expression": "{a}"}
            }))
            .unwrap();
            let condition = req.composite_condition.clone().unwrap();
            let input = composite_input(
                None,
                "sa_org1",
                "default",
                "caller@example.com".to_string(),
                req.alert,
                condition,
            );
            assert_eq!(input.owner.as_deref(), Some("someone@example.com"));
            assert_eq!(input.last_edited_by.as_deref(), Some("caller@example.com"));
        }

        #[test]
        fn an_update_moves_the_owner_only_when_it_names_one() {
            let stored = Some("alice@example.com".to_string());
            assert_eq!(updated_owner(None, stored.clone()), stored);
            assert_eq!(updated_owner(Some(String::new()), stored.clone()), stored);
            assert_eq!(
                updated_owner(Some("bob@example.com".to_string()), stored).as_deref(),
                Some("bob@example.com")
            );
        }

        #[tokio::test]
        async fn an_invalid_anomaly_alert_create_from_a_denied_user_gets_the_400() {
            fake_checker();
            let req: openobserve_core::anomaly_detection::CreateAnomalyConfigRequest =
                serde_json::from_value(json!({
                    "name": "a5", "stream_name": "secret", "stream_type": "logs",
                    "query_mode": "bogus", "detection_function": "count(*)",
                    "histogram_interval": "5m", "schedule_interval": "1h",
                    "detection_window_seconds": 3600
                }))
                .unwrap();
            let resp = guard_anomaly_create("sa_org1", &user(), &req)
                .await
                .unwrap_err();
            let (status, body) = json_body(resp).await;
            assert_eq!(status, StatusCode::BAD_REQUEST);
            assert!(
                body["message"]
                    .as_str()
                    .is_some_and(|m| m.contains("validation error"))
            );
        }

        #[tokio::test]
        async fn an_anomaly_alert_update_answers_its_own_read_before_the_stream_check() {
            fake_checker();
            let req = openobserve_core::anomaly_detection::UpdateAnomalyConfigRequest {
                custom_sql: Some("SELECT * FROM secret".to_string()),
                ..Default::default()
            };
            let resp = guard_anomaly_update("sa_org1", "missing_anomaly", &user(), &req)
                .await
                .unwrap_err();
            assert_ne!(resp.status(), StatusCode::FORBIDDEN);
        }
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_every_save_of_a_stored_alert_guards_a_detections_definition() {
        let text = include_str!("mod.rs");
        for signature in ["pub async fn create_alert(", "pub async fn update_alert("] {
            let start = text.find(signature).expect("handler");
            let body = &text[start..];
            let body = &body[..body.find("\n}\n").expect("handler end")];
            assert!(
                body.contains("security::guard_detection_definition("),
                "{signature} must refuse a change to a detection's Sigma-compiled query"
            );
        }
    }

    fn if_match(value: &str) -> axum::http::HeaderMap {
        let mut headers = axum::http::HeaderMap::new();
        headers.insert(axum::http::header::IF_MATCH, value.parse().unwrap());
        headers
    }

    #[test]
    fn an_if_match_names_the_version_the_editor_read() {
        let none = axum::http::HeaderMap::new();
        assert_eq!(super::if_match_version(&none).ok(), Some(None));
        assert_eq!(super::if_match_version(&if_match("*")).ok(), Some(None));
        for tag in [
            "1765000000123456",
            "\"1765000000123456\"",
            "W/\"1765000000123456\"",
        ] {
            let version = super::if_match_version(&if_match(tag)).ok();
            assert_eq!(version, Some(Some(1_765_000_000_123_456)), "{tag}");
        }
        let bad = super::if_match_version(&if_match("\"abc\"")).unwrap_err();
        assert_eq!(bad.status(), StatusCode::BAD_REQUEST);
    }

    #[test]
    fn a_conditional_save_hands_back_its_version() {
        let resp = super::with_etag(Response::default(), Some(42));
        assert_eq!(resp.headers()[axum::http::header::ETAG], "\"42\"");
        let unconditional = super::with_etag(Response::default(), None);
        assert!(
            !unconditional
                .headers()
                .contains_key(axum::http::header::ETAG)
        );
    }

    async fn json_of(resp: Response) -> serde_json::Value {
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    #[tokio::test]
    async fn a_lost_save_is_a_conflict_the_editor_can_tell_apart() {
        let resp: Response = AlertError::EditConflict.into();
        assert_eq!(resp.status(), StatusCode::CONFLICT);
        let other: Response = AlertError::CreateAlreadyExists.into();
        assert_eq!(other.status(), StatusCode::CONFLICT);
        assert_eq!(
            json_of(resp).await["error_detail"],
            openobserve_core::alerts::alert::EDIT_CONFLICT_DETAIL
        );
        assert!(json_of(other).await.get("error_detail").is_none());
    }

    #[test]
    fn the_user_save_checks_the_version_it_was_sent() {
        let text = include_str!("mod.rs");
        let start = text.find("pub async fn update_alert(").expect("handler");
        let body = &text[start..];
        let body = &body[..body.find("\n}\n").expect("handler end")];
        assert!(body.contains("if_match_version(&headers)"));
        assert!(body.contains("alert::update_if_unchanged(client, &org_id, alert, us)"));
    }
}
