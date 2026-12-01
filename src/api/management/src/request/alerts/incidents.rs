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

//! HTTP handlers for alert incident management

use std::collections::BTreeMap;

#[cfg(feature = "enterprise")]
use axum::{Json, response::IntoResponse};
use axum::{
    extract::{Path, Query, RawQuery},
    response::Response,
};
#[cfg(any(feature = "enterprise", test))]
use config::meta::alerts::incident_fields::ImpactWindow;
#[cfg(feature = "enterprise")]
use config::meta::alerts::incident_fields::ResolutionDetails;
#[cfg(feature = "enterprise")]
use config::meta::alerts::{
    incident_chat::{ChatProvider, ChatRoomView},
    incidents::{AlertNoImpactCount, IncidentWithAlerts},
};
use config::meta::{
    alerts::{
        incident_custom_fields::FieldValueInput,
        incident_fields::CustomerImpact,
        incidents::{Incident, IncidentLink, ListViewCounts},
        reviews::ReviewState,
    },
    oncall::response::ResolutionCause,
};
#[cfg(feature = "enterprise")]
use infra::table::alert_incidents::{CaseChanged, CaseFence};
#[cfg(feature = "enterprise")]
use openobserve_api_common::auth::delegation::DelegatedCaller;
use openobserve_api_common::extractors::Headers;
use openobserve_core::auth::UserEmail;
use serde::{Deserialize, Serialize};
use utoipa::{IntoParams, ToSchema};

use crate::common::meta::http::HttpResponse as MetaHttpResponse;
#[cfg(feature = "enterprise")]
use crate::request::security;

const MAX_LIST_LIMIT: u64 = 200;
#[cfg(feature = "enterprise")]
const MAX_NO_IMPACT_ALERT_IDS: usize = 50;
#[cfg(feature = "enterprise")]
const NO_IMPACT_LOOKBACK_MICROS: i64 = 90 * 24 * 60 * 60 * 1_000_000;

/// Query parameters for listing incidents
#[derive(Debug, Deserialize, IntoParams, ToSchema)]
pub struct ListIncidentsQuery {
    /// Comma list of open, acknowledged, resolved; `active` is open and acknowledged
    #[serde(default)]
    pub status: Option<String>,
    /// Comma list of P1, P2, P3, P4
    #[serde(default)]
    pub severity: Option<String>,
    /// Comma list of emails, `me` or `none`
    #[serde(default)]
    pub assigned_to: Option<String>,
    /// Comma list of team ids or `mine`
    #[serde(default)]
    pub owner_team: Option<String>,
    /// Comma list of open, mitigated, resolved, fix_applied or not_recovering
    #[serde(default)]
    pub phase: Option<String>,
    /// Comma list of correct, partly, wrong, cannot_tell or none
    #[serde(default)]
    pub ai_outcome: Option<String>,
    #[serde(default)]
    pub view_counts: bool,
    #[serde(default)]
    pub review_state: Option<ReviewState>,
    /// Comma-separated type IDs or `default`.
    #[serde(default, rename = "type")]
    pub incident_type: Option<String>,
    /// `only` keeps archived incidents and `include` keeps both.
    #[serde(default)]
    pub archived: Option<String>,
    /// Exact `service` dimension
    #[serde(default)]
    pub service: Option<String>,
    /// Text in the title, dimensions, status or severity
    #[serde(default)]
    pub q: Option<String>,
    /// Earliest `first_alert_at`, in microseconds
    #[serde(default)]
    pub start_time: Option<i64>,
    /// Latest `first_alert_at`, in microseconds
    #[serde(default)]
    pub end_time: Option<i64>,
    /// `needs_response` accepts only `:asc`. Other sorts accept `:asc` or `:desc`.
    #[serde(default)]
    pub sort: Option<String>,
    /// `next_cursor` of the previous page, read under the same sort
    #[serde(default)]
    pub cursor: Option<String>,
    /// Maximum number of results; values above 200 are served as 200
    #[serde(default = "default_limit")]
    pub limit: u64,
    /// Rows skipped after the cursor; kept for clients that page by offset
    #[serde(default)]
    pub offset: u64,
    /// Only incidents that contain at least one SIEM detection
    #[cfg(feature = "enterprise")]
    #[serde(default)]
    pub siem: bool,
}

fn default_limit() -> u64 {
    50
}

/// The SQL binders take `i64`, and a larger page value panics the request.
#[cfg(any(feature = "enterprise", test))]
fn bounded_page(limit: u64, offset: u64) -> (u64, u64) {
    let max = i64::MAX as u64;
    (limit.min(max), offset.min(max))
}

/// Severity values for incident updates
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub enum IncidentSeverity {
    P1,
    P2,
    P3,
    P4,
}

impl IncidentSeverity {
    pub fn as_str(&self) -> &str {
        match self {
            IncidentSeverity::P1 => "P1",
            IncidentSeverity::P2 => "P2",
            IncidentSeverity::P3 => "P3",
            IncidentSeverity::P4 => "P4",
        }
    }
}

/// Status values for incident updates
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum IncidentStatus {
    Open,
    Acknowledged,
    Resolved,
}

impl IncidentStatus {
    pub fn as_str(&self) -> &str {
        match self {
            IncidentStatus::Open => "open",
            IncidentStatus::Acknowledged => "acknowledged",
            IncidentStatus::Resolved => "resolved",
        }
    }
}

/// `deny_unknown_fields` prevents mixing edits from different variants.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(untagged, deny_unknown_fields)]
pub enum UpdatePayload {
    /// Update incident title
    Title {
        title: String,
    },
    /// Update incident severity
    Severity {
        severity: IncidentSeverity,
    },
    /// Update incident status; closing a security case also needs a verdict and a reason
    Status {
        status: IncidentStatus,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        fields: Option<Vec<FieldValueInput>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        verdict: Option<config::meta::alerts::incidents::CaseVerdict>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        resolution_cause: Option<ResolutionCause>,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        from_suggestion: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        resolution_note: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        customer_impact: Option<CustomerImpact>,
        #[serde(
            default,
            deserialize_with = "optional_impact_timestamp",
            skip_serializing_if = "Option::is_none"
        )]
        #[schema(value_type = Option<i64>)]
        impact_start_at: Option<Option<i64>>,
        #[serde(
            default,
            deserialize_with = "optional_impact_timestamp",
            skip_serializing_if = "Option::is_none"
        )]
        #[schema(value_type = Option<i64>)]
        impact_end_at: Option<Option<i64>>,
    },
    IncidentType {
        #[serde(deserialize_with = "present_or_null")]
        type_id: Option<String>,
    },
    Fields {
        fields: Vec<FieldValueInput>,
    },
    /// Assign the incident to an org member's email; an empty string unassigns it
    Assignee {
        assigned_to: String,
    },
    /// Move the incident to an on-call team of the org; `null` clears it
    OwnerTeam {
        #[serde(deserialize_with = "present_or_null")]
        owner_team_id: Option<String>,
    },
    /// Name the comms owner by an org member's email; an empty string clears it
    CommsOwner {
        comms_owner: String,
    },
    /// Set the impact window in microseconds; the end may be `null` while impact lasts
    ImpactWindow {
        impact_start_at: i64,
        #[serde(default)]
        impact_end_at: Option<i64>,
    },
    /// State whether customers were affected
    CustomerImpact {
        customer_impact: config::meta::alerts::incident_fields::CustomerImpact,
    },
}

impl UpdatePayload {
    /// The variants Incidents v2 added; they answer 409 while v2 is off.
    pub fn is_v2_field(&self) -> bool {
        matches!(
            self,
            Self::IncidentType { .. }
                | Self::Fields { .. }
                | Self::Status {
                    fields: Some(_),
                    ..
                }
                | Self::OwnerTeam { .. }
                | Self::CommsOwner { .. }
                | Self::ImpactWindow { .. }
                | Self::CustomerImpact { .. }
                | Self::Status {
                    resolution_cause: Some(_),
                    ..
                }
                | Self::Status {
                    from_suggestion: true,
                    ..
                }
                | Self::Status {
                    resolution_note: Some(_),
                    ..
                }
                | Self::Status {
                    customer_impact: Some(_),
                    ..
                }
                | Self::Status {
                    impact_start_at: Some(_),
                    ..
                }
                | Self::Status {
                    impact_end_at: Some(_),
                    ..
                }
        )
    }

    pub fn requires_human(&self) -> bool {
        matches!(
            self,
            Self::Status { .. }
                | Self::Severity { .. }
                | Self::Assignee { .. }
                | Self::IncidentType { .. }
                | Self::Fields { .. }
        )
    }

    fn off_response(&self, v2_enabled: bool) -> Option<Response> {
        (!v2_enabled && self.is_v2_field())
            .then(common::meta::incidents_v2::incidents_v2_off_response)
    }
}

#[cfg(feature = "enterprise")]
#[derive(Serialize, ToSchema)]
pub(super) struct RequiredFieldResponse {
    message: String,
    field_key: String,
}

/// Response of `POST …/opened`.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct OpenedResponse {
    /// The first qualifying open, in microseconds; `null` until one happens
    pub first_opened_at: Option<i64>,
}

/// Response for list incidents
#[derive(Debug, Serialize, ToSchema)]
pub struct ListIncidentsResponse {
    pub incidents: Vec<Incident>,
    /// Counted over every filter except `severity`
    pub counts_by_severity: SeverityCounts,
    /// Incidents every filter keeps, on any page
    pub total: u64,
    /// Absent on the last page
    pub next_cursor: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub view_counts: Option<ListViewCounts>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub merge_links: Vec<IncidentLink>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub merged_sources: Vec<Incident>,
}

/// Incidents per severity
#[derive(Debug, Default, PartialEq, Eq, Serialize, ToSchema)]
pub struct SeverityCounts {
    #[serde(rename = "P1")]
    pub p1: u64,
    #[serde(rename = "P2")]
    pub p2: u64,
    #[serde(rename = "P3")]
    pub p3: u64,
    #[serde(rename = "P4")]
    pub p4: u64,
}

impl From<[u64; 4]> for SeverityCounts {
    fn from([p1, p2, p3, p4]: [u64; 4]) -> Self {
        Self { p1, p2, p3, p4 }
    }
}

#[utoipa::path(post, path = "/v2/{org_id}/alerts/incidents", context_path = "/api", tag = "Incidents", operation_id = "CreateServiceIncident", summary = "Open or attach to a service version incident", params(("org_id" = String, Path)), request_body = config::meta::alerts::incidents::ManualIncidentRequest, responses((status = 201, description = "Incident created", content_type = "application/json", body = Object), (status = 200, description = "Attached to incident", content_type = "application/json", body = Object), (status = 403, description = "Forbidden")), security(("Authorization" = [])), extensions(("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "create"})), ("x-o2-mcp" = json!({"enabled": false}))))]
pub async fn create_incident(
    Path(org): Path<String>,
    Headers(user): Headers<UserEmail>,
    #[cfg(feature = "enterprise")] Json(request): Json<
        config::meta::alerts::incidents::ManualIncidentRequest,
    >,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if !openobserve_core::auth::check_permissions(
            &org,
            &org,
            &user.user_id,
            "incidents",
            "POST",
            None,
            true,
            false,
            false,
        )
        .await
        {
            return MetaHttpResponse::forbidden("Unauthorized Access");
        }
        if request.title.trim().is_empty()
            || request.service.trim().is_empty()
            || request.where_key.trim().is_empty()
            || !matches!(request.severity.as_str(), "P1" | "P2" | "P3" | "P4")
        {
            return MetaHttpResponse::bad_request(
                "title, service, where_key and a P1-P4 severity are required",
            );
        }
        match openobserve_core::alerts::incidents::open_manual_incident(
            &org,
            &user.user_id,
            &request,
        )
        .await
        {
            Ok((id, created)) => {
                use axum::response::IntoResponse;
                (
                    if created {
                        axum::http::StatusCode::CREATED
                    } else {
                        axum::http::StatusCode::OK
                    },
                    Json(serde_json::json!({"incident_id":id,"created":created})),
                )
                    .into_response()
            }
            Err(error) => MetaHttpResponse::internal_error(error),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, user);
        MetaHttpResponse::forbidden("Service incidents require the enterprise build")
    }
}

#[cfg(feature = "enterprise")]
/// ListIncidents
#[utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/incidents",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "ListIncidents",
    summary = "List alert incidents",
    description = "Lists incidents. Use field.<key>=v1,v2 to match any listed value for a custom field.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ListIncidentsQuery,
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = ListIncidentsResponse),
        (status = 400, description = "Invalid list filter", body = MetaHttpResponse),
        (status = 409, description = "Incidents v2 is off", body = MetaHttpResponse),
        (status = 500, description = "Internal error", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "list"})),
        ("x-o2-mcp" = json!({"description": "List all incidents", "category": "alerts"}))
    )
)]
pub async fn list_incidents(
    Path(org_id): Path<String>,
    Query(query): Query<ListIncidentsQuery>,
    RawQuery(raw_query): RawQuery,
    Headers(user_email): Headers<UserEmail>,
    headers: axum::http::HeaderMap,
) -> Response {
    let field_queries = parse_field_filter_queries(raw_query.as_deref());
    if list_v2_refused(&query, !field_queries.is_empty()) {
        return common::meta::incidents_v2::incidents_v2_off_response();
    }
    let rca = security::rca_scope::rca_caller(&org_id, &user_email.user_id, &headers).await;
    let empty_page = || {
        MetaHttpResponse::json(ListIncidentsResponse {
            incidents: Vec::new(),
            counts_by_severity: SeverityCounts::default(),
            total: 0,
            next_cursor: None,
            view_counts: None,
            merge_links: Vec::new(),
            merged_sources: Vec::new(),
        })
    };
    if !rca.history_allowed() {
        return empty_page();
    }
    if query.review_state.is_some()
        && crate::request::alerts::ack::is_ai_principal(
            &org_id,
            &user_email.user_id,
            None,
            &headers,
        )
    {
        return MetaHttpResponse::forbidden("Only a person can filter by incident review state");
    }
    let mut page_query = match list_page_query(&query, &user_email.user_id) {
        Ok(page_query) => page_query,
        Err(message) => return MetaHttpResponse::bad_request(message),
    };
    page_query.cases = if query.siem {
        if let Err(resp) =
            security::guard_siem_case(&org_id, &user_email.user_id, "GET", true).await
        {
            return resp;
        }
        if rca.is_rca() {
            return empty_page();
        }
        infra::table::alert_incidents::CaseFilter::OnlyCases
    } else {
        security::visible_cases(&org_id, &user_email.user_id).await
    };
    if rca.is_rca() {
        page_query.cases = infra::table::alert_incidents::CaseFilter::NoCases;
    }
    let caller_teams =
        match list_caller_teams(&org_id, &user_email.user_id, &query, &mut page_query).await {
            Ok(teams) => teams,
            Err(error) => return MetaHttpResponse::internal_error(error),
        };
    if let Err(response) =
        resolve_list_custom_filters(&org_id, &mut page_query, field_queries).await
    {
        return response;
    }
    (page_query.limit, page_query.offset) = bounded_page(page_query.limit, page_query.offset);
    match openobserve_core::alerts::incidents::list_incidents_page(
        &org_id,
        &page_query,
        query.service.as_deref(),
        query.q.as_deref(),
    )
    .await
    {
        Ok((incidents, page)) => {
            let (merge_links, merged_sources) =
                match list_page_merges(&org_id, &incidents, &page_query).await {
                    Ok(merges) => merges,
                    Err(error) => return MetaHttpResponse::internal_error(error),
                };
            let view_counts = if query.view_counts {
                match infra::table::alert_incidents::list_view_counts(
                    &org_id,
                    page_query.cases,
                    &user_email.user_id,
                    &caller_teams,
                )
                .await
                {
                    Ok(mut counts) => {
                        if !common::meta::incidents_v2::incidents_v2_enabled() {
                            counts.archived = 0;
                        }
                        Some(counts)
                    }
                    Err(error) => return MetaHttpResponse::internal_error(error),
                }
            } else {
                None
            };
            let has_history = view_counts.is_some()
                || incidents
                    .iter()
                    .chain(&merged_sources)
                    .any(|incident| security::rca_scope::incident_has_history(&rca, incident));
            if !security::rca_scope::record_history_response(&org_id, &rca, has_history).await {
                return empty_page();
            }
            MetaHttpResponse::json(ListIncidentsResponse {
                incidents,
                counts_by_severity: page.counts_by_severity.into(),
                total: page.total,
                next_cursor: page.next.map(|cursor| cursor.encode()),
                view_counts,
                merge_links,
                merged_sources,
            })
        }
        Err(e) => MetaHttpResponse::internal_error(e),
    }
}

#[cfg(feature = "enterprise")]
/// GetIncident
#[utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "GetIncident",
    summary = "Get incident details",
    description = "Retrieves detailed information about a specific incident including all correlated alerts.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("incident_id" = String, Path, description = "Incident ID"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = config::meta::alerts::incidents::IncidentWithAlerts),
        (status = 404, description = "Not found", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "get"})),
        ("x-o2-mcp" = json!({"description": "Get an incident's details", "category": "alerts", "pinned": true}))
    )
)]
pub async fn get_incident(
    Path((org_id, incident_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    headers: axum::http::HeaderMap,
    delegated: Option<axum::Extension<DelegatedCaller>>,
) -> Response {
    let rca = security::rca_scope::rca_caller(&org_id, &user_email.user_id, &headers).await;
    if !security::rca_scope::may_read_incident(&org_id, &rca, &incident_id).await {
        return MetaHttpResponse::forbidden("This analysis cannot read that incident");
    }
    match openobserve_core::alerts::incidents::get_incident_with_alerts(
        &org_id,
        &incident_id,
        &user_email.user_id,
    )
    .await
    {
        Ok(Some(mut incident)) => {
            let is_case = security::incident_touches_siem(&org_id, &incident_id).await;
            if (is_case || incident.incident.security_case)
                && delegated
                    .as_deref()
                    .is_some_and(DelegatedCaller::is_chat_action)
            {
                return MetaHttpResponse::forbidden(security::case_refusal("GET"));
            }
            if let Err(resp) =
                security::guard_siem_case(&org_id, &user_email.user_id, "GET", is_case).await
            {
                return resp;
            }
            let is_detection = |alert: &config::meta::alerts::alert::Alert| {
                security::marks_siem(alert.context_attributes.as_ref())
            };
            if incident.alerts.iter().any(is_detection)
                && security::guard_siem(&org_id, &user_email.user_id, "GET", true)
                    .await
                    .is_err()
            {
                incident.alerts.retain(|alert| !is_detection(alert));
            }
            if !incident.incident.security_case {
                match incident_chat(&org_id, &incident_id).await {
                    Ok(chat) => incident.chat = chat,
                    Err(error) => {
                        log::error!(
                            "[incidents] Could not load chat rooms for {org_id}/{incident_id}: {error:#}"
                        );
                        return MetaHttpResponse::internal_error(
                            "Could not load incident chat rooms",
                        );
                    }
                }
            }
            let history_allowed =
                security::rca_scope::may_read_run_history(&org_id, &rca, &incident_id).await;
            let counts = if history_allowed {
                no_impact_resolution_counts(&org_id, &incident).await
            } else {
                Vec::new()
            };
            let has_history = !counts.is_empty()
                || security::rca_scope::incident_has_history(&rca, &incident.incident);
            let history_allowed = history_allowed
                && security::rca_scope::record_history_response(&org_id, &rca, has_history).await;
            if rca.is_rca() && !history_allowed {
                if rca.own_incident() != Some(incident_id.as_str()) {
                    return MetaHttpResponse::forbidden("This analysis cannot read that incident");
                }
                return match serde_json::to_value(incident) {
                    Ok(mut incident) => {
                        security::rca_scope::strip_rca(&mut incident);
                        MetaHttpResponse::json(incident)
                    }
                    Err(error) => MetaHttpResponse::internal_error(error),
                };
            }
            incident.no_impact_resolutions = counts;
            MetaHttpResponse::json(incident)
        }
        Ok(None) => MetaHttpResponse::not_found("Incident not found"),
        Err(e) => MetaHttpResponse::internal_error(e),
    }
}

#[cfg(feature = "enterprise")]
#[utoipa::path(
    patch,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/update",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "UpdateIncident",
    summary = "Update incident fields",
    description = "Updates an incident, including its type, custom fields or status.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("incident_id" = String, Path, description = "Incident ID"),
    ),
    request_body(content = UpdatePayload, description = "Field to update", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = config::meta::alerts::incidents::Incident),
        (status = 403, description = "Enterprise feature", content_type = "application/json", body = ()),
        (status = 409, description = "Incidents v2 is off, the incident became a security case, or the status change conflicts"),
        (status = 422, description = "A required field is empty", body = RequiredFieldResponse),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"description": "Update an incident's title.", "category": "alerts"}))
    )
)]
pub async fn update_incident(
    path: Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    delegated: Option<axum::Extension<DelegatedCaller>>,
    headers: axum::http::HeaderMap,
    Json(body): Json<UpdatePayload>,
) -> Response {
    let v2_enabled = common::meta::incidents_v2::incidents_v2_enabled();
    if let Some(response) = body.off_response(v2_enabled) {
        return response;
    }
    let (org_id, incident_id) = path.0;
    let user_id = user_email.user_id;
    let caller =
        crate::request::alerts::ack::caller_of(&org_id, &user_id, delegated.as_deref(), &headers);
    if caller.ai && body.requires_human() {
        return MetaHttpResponse::forbidden("Only a person can make this incident edit");
    }
    let is_case = security::incident_touches_siem(&org_id, &incident_id).await;
    let chat_action = delegated
        .as_deref()
        .is_some_and(DelegatedCaller::is_chat_action);
    if is_case && chat_action {
        return MetaHttpResponse::forbidden(security::case_refusal("PUT"));
    }
    if delegated
        .as_deref()
        .is_some_and(DelegatedCaller::is_teams_action)
        && !matches!(&body, UpdatePayload::Severity { .. })
    {
        return MetaHttpResponse::forbidden("Teams can only edit incident severity");
    }
    if let Err(resp) = security::guard_siem_case(&org_id, &user_id, "PUT", is_case).await {
        return resp;
    }
    infra::race_point!("incident_patch.after_case_guard");
    infra::race_point!("incident_patch.before_write");
    let case_fence = CaseFence {
        checked_case: is_case,
    };

    match body {
        UpdatePayload::Title { title } => {
            if title.trim().is_empty() {
                return MetaHttpResponse::bad_request("Title cannot be empty");
            }
            if title.len() > 255 {
                return MetaHttpResponse::bad_request("Title cannot exceed 255 characters");
            }

            let updated = case_fence
                .run(openobserve_core::alerts::incidents::update_title(
                    &org_id,
                    &incident_id,
                    &title,
                    &user_id,
                ))
                .await;
            match updated {
                Ok(incident) => rca_fenced_response(&org_id, &user_id, &headers, incident).await,
                Err(e) => incident_update_error(e),
            }
        }
        UpdatePayload::Severity { severity } => {
            let updated = case_fence
                .run(openobserve_core::alerts::incidents::update_severity(
                    &org_id,
                    &incident_id,
                    severity.as_str(),
                    &user_id,
                ))
                .await;
            match updated {
                Ok(incident) => {
                    let in_flight = incident
                        .rca
                        .as_ref()
                        .is_some_and(|rca| rca.state.is_live() && !rca.stale);
                    MetaHttpResponse::json(UpdateSeverityResponse {
                        incident,
                        analysis_in_flight: in_flight,
                    })
                }
                Err(e) => incident_update_error(e),
            }
        }
        UpdatePayload::Assignee { assigned_to } => {
            let assigned_to = assigned_to.trim();
            if !assigned_to.is_empty()
                && !matches!(db::user::get(Some(&org_id), assigned_to).await, Ok(Some(_)))
            {
                return MetaHttpResponse::bad_request("The assignee is not a member of this org");
            }
            let updated = case_fence
                .run(openobserve_core::alerts::incidents::update_assignee(
                    &org_id,
                    &incident_id,
                    Some(assigned_to).filter(|a| !a.is_empty()),
                    &user_id,
                ))
                .await;
            match updated {
                Ok(incident) => MetaHttpResponse::json(incident),
                Err(e) => incident_update_error(e),
            }
        }
        edit @ (UpdatePayload::OwnerTeam { .. }
        | UpdatePayload::CommsOwner { .. }
        | UpdatePayload::ImpactWindow { .. }
        | UpdatePayload::CustomerImpact { .. }) => {
            case_fence
                .run(update_v2_field(&org_id, &incident_id, &caller, edit))
                .await
        }
        UpdatePayload::IncidentType { type_id } => {
            let updated = case_fence
                .run(
                    openobserve_core::alerts::incidents::custom_fields::set_type(
                        &org_id,
                        &incident_id,
                        type_id.as_deref(),
                        &user_id,
                    ),
                )
                .await;
            match updated {
                Ok(incident) => MetaHttpResponse::json(incident),
                Err(error) => incident_update_error(error),
            }
        }
        UpdatePayload::Fields { fields } => {
            let updated = case_fence
                .run(
                    openobserve_core::alerts::incidents::custom_fields::set_values(
                        &org_id,
                        &incident_id,
                        &fields,
                        &user_id,
                    ),
                )
                .await;
            match updated {
                Ok(incident) => MetaHttpResponse::json(incident),
                Err(error) => incident_update_error(error),
            }
        }
        UpdatePayload::Status {
            status,
            fields,
            verdict,
            reason,
            resolution_cause,
            from_suggestion,
            resolution_note,
            customer_impact,
            impact_start_at,
            impact_end_at,
        } => {
            if status != IncidentStatus::Resolved && fields.is_some() {
                return MetaHttpResponse::bad_request(
                    "Fields on a status change require resolved status",
                );
            }
            let impact_window =
                match resolution_window(customer_impact, impact_start_at, impact_end_at) {
                    Ok(window) => window,
                    Err(message) => return MetaHttpResponse::bad_request(message),
                };
            let details = ResolutionDetails {
                resolution_cause,
                resolution_note,
                customer_impact,
                impact_window,
            };
            if let Some(response) = validate_resolution(status, &details) {
                return response;
            }
            let verdict = match o2_enterprise::enterprise::security::cases::closing_verdict(
                is_case,
                status == IncidentStatus::Resolved,
                verdict,
                reason.as_deref(),
            ) {
                Ok(verdict) => verdict,
                Err(msg) => return MetaHttpResponse::bad_request(msg),
            };
            if let Err(e) = openobserve_core::alerts::incidents::authorize_status(
                &org_id,
                &incident_id,
                status.as_str(),
                &caller,
            )
            .await
            {
                return crate::request::alerts::ack::error_response(e);
            }
            let updated = case_fence
                .run(async {
                    if v2_enabled && status == IncidentStatus::Resolved {
                        openobserve_core::alerts::incidents::resolve_with_edit(
                            &org_id,
                            &incident_id,
                            &user_id,
                            infra::table::alert_incidents::ResolutionEdit {
                                details: (!details.is_empty()).then_some(&details),
                                fields: Some(fields.as_deref().unwrap_or_default()),
                                from_suggestion,
                            },
                        )
                        .await
                    } else {
                        openobserve_core::alerts::incidents::update_status(
                            &org_id,
                            &incident_id,
                            status.as_str(),
                            &user_id,
                        )
                        .await
                    }
                })
                .await;
            match updated {
                Ok(incident) if status == IncidentStatus::Resolved => {
                    if let Some((verdict, reason)) = verdict
                        && let Err(e) =
                            record_case_verdict(&org_id, &incident, &user_id, verdict, reason).await
                    {
                        log::error!(
                            "[INCIDENTS] could not record the verdict of {incident_id}: {e}"
                        );
                    }
                    if chat_action {
                        CaseFence {
                            checked_case: false,
                        }
                        .run(CaseFence::run_ack_effects(
                            &org_id,
                            &incident_id,
                            end_ack_after_resolve(&org_id, &incident_id, &user_id, incident),
                        ))
                        .await
                    } else {
                        end_ack_after_resolve(&org_id, &incident_id, &user_id, incident).await
                    }
                }
                Ok(incident) => MetaHttpResponse::json(incident),
                Err(e)
                    if e.downcast_ref::<infra::errors::Error>()
                        .is_some_and(|error| {
                            matches!(error, infra::errors::Error::OtherError(inner)
                        if inner.is::<infra::table::incident_recovery_checks::ClosedIncident>()
                            || inner.is::<infra::table::alert_incidents::ResolutionConflict>())
                        }) =>
                {
                    MetaHttpResponse::conflict(e)
                }
                Err(e) => incident_update_error(e),
            }
        }
    }
}

#[cfg(feature = "enterprise")]
#[utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/opened",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "MarkIncidentOpened",
    summary = "Record that a responder opened the incident",
    description = "Idempotent. Stamps the first open only for a responder paged by the incident's on-call record, its lead or a member of its owner team; every other call returns the stored value.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("incident_id" = String, Path, description = "Incident ID"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = OpenedResponse),
        (status = 404, description = "Not found", content_type = "application/json", body = ()),
        (status = 409, description = "Incidents v2 is off", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn mark_incident_opened(
    Path((org_id, incident_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    if !common::meta::incidents_v2::incidents_v2_enabled() {
        return common::meta::incidents_v2::incidents_v2_off_response();
    }
    let user_id = user_email.user_id;
    let is_case = security::incident_touches_siem(&org_id, &incident_id).await;
    if let Err(resp) = security::guard_siem_case(&org_id, &user_id, "GET", is_case).await {
        return resp;
    }
    match openobserve_core::alerts::incidents::mark_opened(&org_id, &incident_id, &user_id).await {
        Ok(Some(first_opened_at)) => MetaHttpResponse::json(OpenedResponse { first_opened_at }),
        Ok(None) => MetaHttpResponse::not_found("Incident not found"),
        Err(e) => MetaHttpResponse::internal_error(e),
    }
}

#[cfg(feature = "enterprise")]
/// GetExternalAlertPayload
#[utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/incidents/external-alerts/{external_alert_id}/payload",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "GetExternalAlertPayload",
    summary = "Get the raw payload of an external alert",
    description = "Retrieves the original, unmodified webhook payload received for an external alert event. Used to inspect exactly what the source system sent.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("external_alert_id" = String, Path, description = "External alert ID"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = ()),
        (status = 404, description = "Not found", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false, "description": "Get the raw payload of an external alert", "category": "alerts"}))
    )
)]
pub async fn get_external_alert_payload(
    Path((org_id, external_alert_id)): Path<(String, String)>,
) -> Response {
    match infra::table::external_alerts::get_by_id(&org_id, &external_alert_id).await {
        Ok(Some(record)) => MetaHttpResponse::json(serde_json::json!({
            "id": record.id,
            "detected_source": record.detected_source,
            "source_url": record.source_url,
            "first_seen_at": record.first_seen_at,
            "last_seen_at": record.last_seen_at,
            "last_payload": record.last_payload,
        })),
        Ok(None) => MetaHttpResponse::not_found("External alert not found"),
        Err(e) => MetaHttpResponse::internal_error(e),
    }
}

#[cfg(feature = "enterprise")]
/// GetIncidentStats
#[utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/incidents/stats",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "GetIncidentStats",
    summary = "Get incident statistics",
    description = "Retrieves statistics about incidents including counts by status and severity.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = config::meta::alerts::incidents::IncidentStats),
        (status = 500, description = "Internal error", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "get"})),
        ("x-o2-mcp" = json!({"description": "Get incident statistics", "category": "alerts"}))
    )
)]
pub async fn get_incident_stats(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    use infra::table::alert_incidents::count_open_filtered;

    let cases = security::visible_cases(&org_id, &user_email.user_id).await;
    let open_count = match count_open_filtered(&org_id, cases).await {
        Ok(c) => c as i64,
        Err(e) => return MetaHttpResponse::internal_error(e),
    };

    let stats = config::meta::alerts::incidents::IncidentStats {
        total_incidents: 0, // Would need additional query
        open_incidents: open_count,
        acknowledged_incidents: 0,
        resolved_incidents: 0,
        by_severity: std::collections::HashMap::new(),
        by_service: std::collections::HashMap::new(),
        mttr_minutes: None,
        alerts_per_incident_avg: 0.0,
    };

    MetaHttpResponse::json(stats)
}

/// Response for severity update — wraps Incident and signals whether analysis is running
#[derive(Debug, Serialize, ToSchema)]
pub struct UpdateSeverityResponse {
    #[serde(flatten)]
    pub incident: config::meta::alerts::incidents::Incident,
    pub analysis_in_flight: bool,
}

/// Response for a started RCA analysis (202)
#[derive(Debug, Serialize, ToSchema)]
pub struct RcaStartedResponse {
    pub message: String,
    /// The started run
    pub run_id: String,
}

/// Response for a resumed RCA run (202)
#[cfg(feature = "enterprise")]
#[derive(Debug, Serialize, ToSchema)]
pub struct RcaResumedResponse {
    pub message: String,
    /// The new run
    pub run_id: String,
    /// The failed or cancelled run it continues
    pub resumed_from: String,
    /// Finished steps of the earlier run that the new run keeps
    pub reused_steps: u32,
    /// The step the new run redoes first
    pub from_step: openobserve_core::alerts::rca_resume::ResumeStep,
}

/// Response for cancelling an in-flight RCA analysis
#[derive(Debug, Serialize, ToSchema)]
pub struct CancelRcaResponse {
    /// The cancelled run
    pub run_id: String,
    pub cancelled: bool,
}

#[cfg(feature = "enterprise")]
#[derive(Debug, Serialize, ToSchema)]
struct CancelRcaConflict {
    code: &'static str,
    message: &'static str,
}

/// Default page size of the incident's run list.
pub const RCA_RUNS_DEFAULT_LIMIT: u64 = 25;
/// Largest page size of the incident's run list.
pub const RCA_RUNS_MAX_LIMIT: u64 = 100;
/// Skipped pages returned with one page of the run list.
pub const RCA_SKIPPED_PAGES_MAX: u64 = 100;

/// Query parameters for listing an incident's analysis runs
#[derive(Debug, Deserialize, IntoParams, ToSchema)]
#[into_params(parameter_in = Query)]
pub struct ListRcaRunsQuery {
    /// Page size (default 25, max 100)
    #[serde(default)]
    #[param(nullable)]
    pub limit: Option<u64>,
    /// Return runs older than this run id (the last run of the previous page)
    #[serde(default)]
    #[param(nullable)]
    pub before: Option<String>,
}

/// Query parameters for reading an analysis run's investigation thread
#[derive(Debug, Deserialize, IntoParams, ToSchema)]
#[into_params(parameter_in = Query)]
pub struct RcaThreadQuery {
    /// The `state_version` of the caller's copy; an equal version returns `not_modified`
    #[serde(default)]
    #[param(nullable)]
    pub known_version: Option<String>,
}

/// Query parameters for RCA trigger
#[derive(Debug, Deserialize, IntoParams, ToSchema)]
pub struct TriggerRcaQuery {
    /// Include the previous report; default false keeps the new investigation fresh.
    #[serde(default)]
    pub build_on_previous: bool,
}

#[cfg(feature = "enterprise")]
/// TriggerIncidentRca
#[utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/rca",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "TriggerIncidentRca",
    summary = "Trigger RCA analysis for an incident",
    description = "Starts a root cause analysis run for an incident and returns 202 with the run id as soon as the run exists; its investigation turn is launched in the background. A launch that fails (too many analyses running, agent unreachable) ends the run as `failed` with its error code. Follow the run through the run list and its thread. An optional JSON body `{guidance}` (1 to 2000 characters) is given to the agent with the first prompt; other fields are refused.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("incident_id" = String, Path, description = "Incident ID"),
        TriggerRcaQuery,
    ),
    request_body(content = TriggerRcaBody, description = "Optional guidance for the new run", content_type = "application/json"),
    responses(
        (status = 202, description = "Analysis started", content_type = "application/json", body = RcaStartedResponse),
        (status = 400, description = "RCA not enabled, no RCA agent is configured (`error_code: agent_not_configured`), an analysis is already in progress, an invalid body (`error_code: invalid_body`, also for unknown fields) or invalid guidance (`error_code: invalid_guidance`)", content_type = "application/json", body = ()),
        (status = 402, description = "AI credits exhausted", content_type = "application/json", body = ()),
        (status = 403, description = "AI Assistant is not included in the license (`code: 40001`, `error_detail: ai_assistant`)", content_type = "application/json", body = Object),
        (status = 412, description = "Paid usage requires organization consent", content_type = "application/json", body = ()),
        (status = 404, description = "Not found", content_type = "application/json", body = ()),
        (status = 500, description = "Internal error", content_type = "application/json", body = Object),
        (status = 503, description = "Billing state unavailable", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn trigger_incident_rca(
    Path((org_id, incident_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    Query(query): Query<TriggerRcaQuery>,
    body: axum::body::Bytes,
) -> Response {
    use config::meta::{
        alerts::rca_runs::{RunMode, RunTrigger},
        feature::Feature,
    };
    use o2_enterprise::enterprise::{
        common::config::get_config as get_o2_config, license::check_features,
    };
    use openobserve_core::alerts::rca_runs;

    // The route checks only a read, so a security case needs triage and any other incident POST.
    if let Err(resp) =
        security::guard_case_or_incidents(&org_id, &user_email.user_id, &incident_id, "PUT", "POST")
            .await
    {
        return resp;
    }

    // The body is optional; when present it is `{guidance}`.
    let guidance = if body.iter().all(u8::is_ascii_whitespace) {
        None
    } else {
        let body: TriggerRcaBody = match serde_json::from_slice(&body) {
            Ok(body) => body,
            Err(e) => {
                return rca_error_response(
                    axum::http::StatusCode::BAD_REQUEST,
                    &format!("Invalid request body: {e}"),
                    Some("invalid_body"),
                    None,
                );
            }
        };
        match body.guidance {
            None => None,
            Some(text) => match openobserve_core::alerts::rca_steering::validate_guidance(&text) {
                Ok(text) => Some(text),
                Err(e) => return steer_error_response(&e, "Failed to start the analysis"),
            },
        }
    };

    let o2_cfg = get_o2_config();

    // Check if RCA is enabled
    if !o2_cfg.incidents.enabled || !o2_cfg.incidents.rca_enabled {
        return MetaHttpResponse::bad_request("RCA is not enabled");
    }

    if let Some(denied) =
        ai_license_denial(o2_cfg.ai.enabled, check_features(&[Feature::AiAssistant]))
    {
        return denied;
    }

    if !openobserve_core::alerts::incidents::rca_agent_available() {
        return rca_error_response(
            axum::http::StatusCode::BAD_REQUEST,
            "RCA agent is not available",
            Some("agent_not_configured"),
            None,
        );
    }

    // Validate existence before quota; the context builder hydrates the incident later.
    match infra::table::alert_incidents::get(&org_id, &incident_id).await {
        Ok(Some(_)) => {}
        Ok(None) => return MetaHttpResponse::not_found("Incident not found"),
        Err(e) => return MetaHttpResponse::internal_error(e),
    }

    // Completed history determines both trigger type and Cloud usage feature.
    let has_completed_run =
        match infra::table::rca_runs::newest_completed_for_incident(&org_id, &incident_id).await {
            Ok(run) => run.is_some(),
            Err(e) => return MetaHttpResponse::internal_error(e),
        };
    let trigger = if has_completed_run {
        RunTrigger::Reanalyze
    } else {
        RunTrigger::Manual
    };

    // Precheck → start CAS → authorize avoids charging a rejected duplicate start.
    #[cfg(feature = "cloud")]
    let (usage_feature, usage_context) = {
        let feature = if has_completed_run {
            openobserve_core::trial_quota::TrialQuotaFeature::IncidentReAnalysis
        } else {
            openobserve_core::trial_quota::TrialQuotaFeature::NewIncident
        };
        if let Err(error) =
            openobserve_core::trial_quota::precheck_ai_usage(&org_id, feature, &user_email.user_id)
                .await
        {
            return crate::request::ai::chat::ai_authorization_error_response(error);
        }
        let usage_context = openobserve_core::trial_quota::AiUsageContext {
            user_email: user_email.user_id.clone(),
            incident_id: Some(incident_id.clone()),
            ..Default::default()
        };
        (feature, usage_context)
    };

    // User starts skip cooldown; the transaction owns the in-flight guard and Begin event.
    let run_id = match rca_runs::start_run(rca_runs::StartRun {
        org_id: org_id.clone(),
        subject: rca_runs::RunSubject::Incident(incident_id.clone()),
        trigger,
        mode: if query.build_on_previous {
            RunMode::BuildOnPrevious
        } else {
            RunMode::Fresh
        },
        started_by: user_email.user_id.clone(),
        guidance: guidance.clone(),
        skip_cooldown: true,
        oncall_subjects: None,
        context_used: None,
        recipients: Vec::new(),
        page_key: None,
    })
    .await
    {
        Ok(rca_runs::StartOutcome::Started { run_id }) => run_id,
        Ok(rca_runs::StartOutcome::InFlight) | Ok(rca_runs::StartOutcome::CoolingDown) => {
            return MetaHttpResponse::bad_request("Analysis already in progress");
        }
        Err(e) => {
            return MetaHttpResponse::internal_error(format!("Failed to start analysis: {e}"));
        }
    };

    let started = rca_started_response(run_id.clone());
    launch_started_run(
        org_id,
        incident_id,
        run_id,
        #[cfg(feature = "cloud")]
        (usage_feature, usage_context),
        openobserve_core::alerts::incidents::RcaLaunch {
            trigger,
            user_email: user_email.user_id,
            build_on_previous: query.build_on_previous,
            usage_permit: None,
            guidance,
            resume: None,
        },
        started,
    )
    .await
}

#[cfg(feature = "cloud")]
async fn authorize_started_rca(
    org_id: &str,
    incident_id: &str,
    run_id: &str,
    trigger: config::meta::alerts::rca_runs::RunTrigger,
    feature: openobserve_core::trial_quota::TrialQuotaFeature,
    context: &openobserve_core::trial_quota::AiUsageContext,
) -> Result<openobserve_core::trial_quota::AiUsagePermit, Response> {
    use openobserve_core::alerts::rca_runs;
    match openobserve_core::trial_quota::authorize_ai_usage(org_id, feature, context).await {
        Ok(permit) => Ok(permit),
        Err(error) => {
            match rca_runs::fail_run(
                org_id,
                run_id,
                trigger,
                rca_runs::ERROR_USAGE_DENIED,
                rca_runs::USAGE_DENIED_REASON,
                Some(error.to_string()),
            )
            .await
            {
                Ok(true) => {
                    // The guidance committed with the run is never read by a turn.
                    openobserve_core::alerts::rca_steering::close_unread(
                        org_id,
                        run_id,
                        config::meta::alerts::rca_runs::RunState::Failed,
                    )
                    .await;
                    o2_enterprise::enterprise::alerts::rca_service::skip_analysis_for_incident(
                        org_id,
                        incident_id,
                    )
                    .await
                }
                Ok(false) => {}
                Err(error) => {
                    log::error!("[INCIDENTS::RCA] cannot end unauthorized run {run_id}: {error}")
                }
            }
            Err(crate::request::ai::chat::ai_authorization_error_response(
                error,
            ))
        }
    }
}

/// `202 {message, run_id}`: the run is started; its turn launches in the background.
#[cfg(feature = "enterprise")]
fn rca_started_response(run_id: String) -> Response {
    json_status_response(
        axum::http::StatusCode::ACCEPTED,
        serde_json::to_value(RcaStartedResponse {
            message: "Analysis started".to_string(),
            run_id,
        })
        .unwrap_or_default(),
    )
}

/// Launches a started run's first turn in a detached task, so the run is ended even if the
/// request disconnects, and answers `started` once the launch is under way: at once, or on Cloud
/// once usage is authorized. The answer does not wait for the turn: every launch error ends the
/// run as failed with its code (`trigger_rca_for_incident`).
#[cfg(feature = "enterprise")]
async fn launch_started_run(
    org_id: String,
    incident_id: String,
    run_id: String,
    #[cfg(feature = "cloud")] usage: (
        openobserve_core::trial_quota::TrialQuotaFeature,
        openobserve_core::trial_quota::AiUsageContext,
    ),
    launch: openobserve_core::alerts::incidents::RcaLaunch,
    started: Response,
) -> Response {
    let (launching, launched) = tokio::sync::oneshot::channel::<Option<Response>>();
    tokio::spawn(async move {
        // Meter usage only now, after the start: a refused start never costs a credit.
        #[cfg(feature = "cloud")]
        let launch = {
            let (feature, context) = usage;
            match authorize_started_rca(
                &org_id,
                &incident_id,
                &run_id,
                launch.trigger,
                feature,
                &context,
            )
            .await
            {
                Ok(permit) => openobserve_core::alerts::incidents::RcaLaunch {
                    usage_permit: Some(permit),
                    ..launch
                },
                Err(refused) => {
                    let _ = launching.send(Some(refused));
                    return;
                }
            }
        };
        let _ = launching.send(None);
        // The error is logged and stored on the run there.
        let _ = openobserve_core::alerts::incidents::trigger_rca_for_incident(
            org_id,
            incident_id,
            run_id,
            launch,
        )
        .await;
    });
    match launched.await {
        Ok(None) => started,
        Ok(Some(refused)) => refused,
        Err(e) => MetaHttpResponse::internal_error(format!("The analysis task failed: {e}")),
    }
}

#[cfg(feature = "enterprise")]
fn json_status_response(status: axum::http::StatusCode, body: serde_json::Value) -> Response {
    axum::response::Response::builder()
        .status(status)
        .header(axum::http::header::CONTENT_TYPE, "application/json")
        .body(axum::body::Body::from(body.to_string()))
        .unwrap()
}

#[cfg(feature = "enterprise")]
fn refuse_v2_field(
    v2_enabled: bool,
    caller: &openobserve_core::alerts::ack::Caller,
) -> Option<Response> {
    if !v2_enabled {
        return Some(common::meta::incidents_v2::incidents_v2_off_response());
    }
    caller
        .ai
        .then(|| MetaHttpResponse::forbidden("Only a person can change the owner or impact"))
}

/// Writes one Incidents v2 field edit after its refusals and its checks.
#[cfg(feature = "enterprise")]
async fn update_v2_field(
    org_id: &str,
    incident_id: &str,
    caller: &openobserve_core::alerts::ack::Caller,
    edit: UpdatePayload,
) -> Response {
    let v2_enabled = common::meta::incidents_v2::incidents_v2_enabled();
    if let Some(refused) = refuse_v2_field(v2_enabled, caller) {
        return refused;
    }
    let edit = match v2_field_edit(org_id, edit).await {
        Ok(edit) => edit,
        Err(message) => return MetaHttpResponse::bad_request(message),
    };
    match openobserve_core::alerts::incidents::update_fields(
        org_id,
        incident_id,
        edit,
        &caller.email,
    )
    .await
    {
        Ok(Some(incident)) => MetaHttpResponse::json(incident),
        Ok(None) => MetaHttpResponse::not_found("Incident not found"),
        Err(e) => case_changed_response(&e).unwrap_or_else(|| MetaHttpResponse::internal_error(e)),
    }
}

#[cfg(feature = "enterprise")]
fn case_changed_response(error: &anyhow::Error) -> Option<Response> {
    match error.downcast_ref::<infra::errors::Error>()? {
        infra::errors::Error::OtherError(inner) if inner.is::<CaseChanged>() => {
            Some(MetaHttpResponse::conflict(CaseChanged))
        }
        _ => None,
    }
}

#[cfg(feature = "enterprise")]
fn expected_cancel_run_id(query: Option<&str>) -> Option<String> {
    let raw = query?.as_bytes();
    if raw.iter().enumerate().any(|(index, byte)| {
        *byte == b'%'
            && !raw
                .get(index + 1..index + 3)
                .is_some_and(|hex| hex.iter().all(u8::is_ascii_hexdigit))
    }) {
        return None;
    }
    let mut ids = url::form_urlencoded::parse(raw)
        .filter_map(|(key, value)| (key == "expected_run_id").then_some(value));
    let id = ids.next()?;
    let trimmed = id.trim();
    if ids.next().is_some()
        || trimmed.is_empty()
        || trimmed.contains('\u{fffd}')
        || id.chars().any(char::is_control)
    {
        return None;
    }
    Some(trimmed.to_owned())
}

#[cfg(feature = "enterprise")]
async fn incident_chat(org: &str, id: &str) -> anyhow::Result<Vec<ChatRoomView>> {
    let rooms = infra::table::incident_chat_rooms::list_visible_by_incident(
        infra::db::get_orm_client_rw().await,
        org,
        id,
    )
    .await?;
    let mut chat = Vec::with_capacity(rooms.len());
    for room in rooms {
        let provider = room.provider.parse()?;
        let url = match provider {
            ChatProvider::Slack if !room.channel_id.is_empty() => {
                let query = url::form_urlencoded::Serializer::new(String::new())
                    .append_pair("channel", &room.channel_id)
                    .finish();
                Some(format!("https://slack.com/app_redirect?{query}"))
            }
            ChatProvider::Slack => None,
            ChatProvider::Teams => {
                o2_enterprise::enterprise::teams::incidents::card_url(&room).await
            }
        };
        chat.push(ChatRoomView {
            provider,
            channel_id: room.channel_id,
            channel_name: room.channel_name,
            state: room.state.parse()?,
            failure: room.failure,
            url,
        });
    }
    Ok(chat)
}

#[cfg(feature = "enterprise")]
async fn no_impact_resolution_counts(
    org_id: &str,
    incident: &IncidentWithAlerts,
) -> Vec<AlertNoImpactCount> {
    if !common::meta::incidents_v2::incidents_v2_enabled() {
        return Vec::new();
    }
    let alert_ids: Vec<_> = incident
        .alerts
        .iter()
        .filter_map(|alert| alert.id.map(|id| id.to_string()))
        .take(MAX_NO_IMPACT_ALERT_IDS)
        .collect();
    if alert_ids.is_empty() {
        return Vec::new();
    }
    let since = config::utils::time::now_micros() - NO_IMPACT_LOOKBACK_MICROS;
    let db = infra::db::get_orm_client_rw().await;
    match infra::table::alert_incidents::count_no_impact_resolutions(db, org_id, alert_ids, since)
        .await
    {
        Ok(counts) => counts,
        Err(e) => {
            log::warn!(
                "[incidents] Failed to count no-impact resolutions for {org_id}/{}: {e}",
                incident.incident.id
            );
            Vec::new()
        }
    }
}

#[cfg(feature = "enterprise")]
pub(super) fn required_field_response(
    field: &infra::table::incident_field_values::MissingField,
) -> Response {
    (
        axum::http::StatusCode::UNPROCESSABLE_ENTITY,
        Json(RequiredFieldResponse {
            message: field.to_string(),
            field_key: field.key.clone(),
        }),
    )
        .into_response()
}

#[cfg(feature = "enterprise")]
fn incident_update_error(error: anyhow::Error) -> Response {
    use infra::{
        errors::Error,
        table::{
            incident_field_defs::CatalogError, incident_field_values::MissingField,
            incident_recovery_checks::ClosedIncident,
        },
    };

    let cause = match error.downcast_ref::<Error>() {
        Some(Error::OtherError(inner)) => inner,
        _ => &error,
    };
    if let Some(field) = cause.downcast_ref::<MissingField>() {
        return required_field_response(field);
    }
    if let Some(CatalogError::Invalid(message)) = cause.downcast_ref::<CatalogError>() {
        return MetaHttpResponse::bad_request(message);
    }
    if let Some(closed) = cause.downcast_ref::<ClosedIncident>() {
        return MetaHttpResponse::conflict(closed);
    }
    if let Some(response) = super::incident_archive::archived_cause(&error)
        .map(super::incident_archive::archived_conflict)
        .or_else(|| case_changed_response(&error))
    {
        return response;
    }
    if error.to_string().contains("not found") {
        MetaHttpResponse::not_found("Incident not found")
    } else {
        MetaHttpResponse::internal_error(error)
    }
}

#[cfg(feature = "enterprise")]
async fn record_case_verdict(
    org_id: &str,
    incident: &config::meta::alerts::incidents::Incident,
    user_id: &str,
    verdict: config::meta::alerts::incidents::CaseVerdict,
    reason: String,
) -> Result<(), anyhow::Error> {
    if let Some(event) = infra::table::incident_events::append_verdict_once(
        org_id,
        &incident.id,
        incident.resolved_at,
        user_id,
        verdict,
        reason,
    )
    .await?
    {
        openobserve_core::incidents::send_incident_event_trigger(org_id, &incident.id, event)
            .await?;
    }
    Ok(())
}

/// The checked edit; the error is the 400's message.
#[cfg(feature = "enterprise")]
async fn v2_field_edit(
    org_id: &str,
    payload: UpdatePayload,
) -> Result<infra::table::alert_incidents::FieldEdit, String> {
    use infra::table::alert_incidents::FieldEdit;

    let trimmed = |value: &str| Some(value.trim().to_string()).filter(|v| !v.is_empty());
    match payload {
        UpdatePayload::OwnerTeam { owner_team_id } => {
            let team = owner_team_id.as_deref().and_then(trimmed);
            if let Some(team) = &team
                && !matches!(
                    infra::table::oncall_teams::get(org_id, team).await,
                    Ok(Some(_))
                )
            {
                return Err("The owner team is not a team of this org".to_string());
            }
            Ok(FieldEdit::OwnerTeam(team))
        }
        UpdatePayload::CommsOwner { comms_owner } => {
            let owner = trimmed(&comms_owner);
            if let Some(owner) = &owner
                && !matches!(db::user::get(Some(org_id), owner).await, Ok(Some(_)))
            {
                return Err("The comms owner is not a member of this org".to_string());
            }
            Ok(FieldEdit::CommsOwner(owner))
        }
        UpdatePayload::ImpactWindow {
            impact_start_at,
            impact_end_at,
        } => impact_window(impact_start_at, impact_end_at)
            .map(|ImpactWindow { start, end }| FieldEdit::ImpactWindow { start, end }),
        UpdatePayload::CustomerImpact { customer_impact } => Ok(FieldEdit::CustomerImpact(
            customer_impact.as_str().to_string(),
        )),
        _ => Err("Not an owner or impact field".to_string()),
    }
}

/// Start at or before the end; an open end means the impact still lasts.
#[cfg(any(feature = "enterprise", test))]
fn impact_window(start: i64, end: Option<i64>) -> Result<ImpactWindow, String> {
    if start <= 0 {
        return Err("impact_start_at must be a time in microseconds".to_string());
    }
    if end.is_some_and(|end| end < start) {
        return Err("impact_start_at must not be after impact_end_at".to_string());
    }
    Ok(ImpactWindow { start, end })
}

#[cfg(feature = "enterprise")]
fn resolution_window(
    customer_impact: Option<CustomerImpact>,
    start: Option<Option<i64>>,
    end: Option<Option<i64>>,
) -> Result<Option<ImpactWindow>, String> {
    let no_impact = customer_impact == Some(CustomerImpact::None);
    if no_impact && (start.flatten().is_some() || end.flatten().is_some()) {
        return Err("A window needs customer impact confirmed or unknown".to_owned());
    }
    match (start, end) {
        (Some(Some(start)), end) => impact_window(start, end.flatten()).map(Some),
        (Some(None), _) if no_impact => Ok(None),
        (Some(None), _) => Err("impact_start_at must be a time in microseconds".to_owned()),
        (None, Some(_)) => Err("impact_end_at requires impact_start_at".to_owned()),
        (None, None) => Ok(None),
    }
}

/// Requires the field to be present, while still accepting `null`.
fn present_or_null<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer)
}

/// Explicit null still opts in to window validation and the v2 gate.
fn optional_impact_timestamp<'de, D>(deserializer: D) -> Result<Option<Option<i64>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    present_or_null(deserializer).map(Some)
}

#[cfg(feature = "enterprise")]
fn validate_resolution(status: IncidentStatus, details: &ResolutionDetails) -> Option<Response> {
    if details.is_empty() {
        return None;
    }
    if status != IncidentStatus::Resolved {
        return Some(MetaHttpResponse::bad_request(
            "Resolution details require resolved status",
        ));
    }
    if details
        .resolution_note
        .as_ref()
        .is_some_and(|note| note.chars().count() > 2000)
    {
        return Some(MetaHttpResponse::bad_request(
            "Resolution note cannot exceed 2000 characters",
        ));
    }
    None
}

/// A person resolved the incident: end the ack its alerts carry, then answer with the incident.
#[cfg(feature = "enterprise")]
async fn end_ack_after_resolve(
    org_id: &str,
    incident_id: &str,
    actor: &str,
    incident: config::meta::alerts::incidents::Incident,
) -> Response {
    let episode = infra::table::alert_incidents::Episode {
        status: incident.status.to_string(),
        resolved_at: incident.resolved_at,
    };
    match openobserve_core::alerts::ack::resolve_incident_episode(
        org_id,
        incident_id,
        actor,
        &episode,
    )
    .await
    {
        Ok(_) => MetaHttpResponse::json(incident),
        Err(e) => crate::request::alerts::ack::error_response(e),
    }
}

/// An analysis caller that may not read run history gets the incident without its run summary.
#[cfg(feature = "enterprise")]
async fn rca_fenced_response(
    org_id: &str,
    user_id: &str,
    headers: &axum::http::HeaderMap,
    incident: config::meta::alerts::incidents::Incident,
) -> Response {
    let rca = security::rca_scope::rca_caller(org_id, user_id, headers).await;
    if !rca.is_rca() {
        return MetaHttpResponse::json(incident);
    }
    let has_history = security::rca_scope::incident_has_history(&rca, &incident);
    let history_allowed = security::rca_scope::may_read_run_history(org_id, &rca, &incident.id)
        .await
        && security::rca_scope::record_history_response(org_id, &rca, has_history).await;
    if history_allowed {
        return MetaHttpResponse::json(incident);
    }
    match serde_json::to_value(incident) {
        Ok(mut incident) => {
            security::rca_scope::strip_rca(&mut incident);
            MetaHttpResponse::json(incident)
        }
        Err(error) => MetaHttpResponse::internal_error(error),
    }
}

#[cfg(feature = "enterprise")]
/// CancelIncidentRca
#[utoipa::path(
    delete,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/rca",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "CancelIncidentRca",
    summary = "Cancel the in-flight RCA analysis for an incident",
    description = "Cancels the running root cause analysis: the run ends `cancelled`, its investigation turn is stopped, and the in-flight guard is released so a new analysis can be started immediately.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("incident_id" = String, Path, description = "Incident ID"),
        ("expected_run_id" = Option<String>, Query, description = "Selected run ID, required when Incidents v2 is enabled"),
    ),
    responses(
        (status = 200, description = "Analysis cancelled", content_type = "application/json", body = CancelRcaResponse),
        (status = 400, description = "Missing or malformed run ID, or no analysis is running with Incidents v2 disabled"),
        (status = 403, description = "Security triage permission required"),
        (status = 409, description = "The selected run changed or the incident became a security case", body = CancelRcaConflict),
        (status = 500, description = "Internal error", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn cancel_incident_rca(
    Path((org_id, incident_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    RawQuery(query): RawQuery,
) -> Response {
    let user_id = &user_email.user_id;
    let is_case = security::incident_touches_siem(&org_id, &incident_id).await;
    if let Err(resp) = security::guard_siem_case(&org_id, user_id, "PUT", is_case).await {
        return resp;
    }
    let v2 = common::meta::incidents_v2::incidents_v2_enabled();
    let result = if v2 {
        let Some(run_id) = expected_cancel_run_id(query.as_deref()) else {
            return MetaHttpResponse::bad_request("Provide one nonblank expected_run_id");
        };
        openobserve_core::alerts::rca_turn::cancel_expected_rca_run(
            &org_id,
            &incident_id,
            &run_id,
            user_id,
            CaseFence {
                checked_case: is_case,
            },
        )
        .await
    } else {
        openobserve_core::alerts::rca_turn::cancel_rca_run(&org_id, &incident_id, user_id).await
    };
    match result {
        Ok(None) if v2 => (
            axum::http::StatusCode::CONFLICT,
            Json(CancelRcaConflict {
                code: "rca_run_changed",
                message: "The selected analysis run is no longer current and live",
            }),
        )
            .into_response(),
        Ok(None) => MetaHttpResponse::bad_request("Analysis is not running"),
        Ok(Some(run_id)) => MetaHttpResponse::json(CancelRcaResponse {
            run_id,
            cancelled: true,
        }),
        Err(e) => case_changed_response(&e).unwrap_or_else(|| {
            MetaHttpResponse::internal_error(format!("Failed to cancel analysis: {e}"))
        }),
    }
}

#[cfg(feature = "enterprise")]
/// ListIncidentRcaRuns
#[utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/rca/runs",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "ListIncidentRcaRuns",
    summary = "List the analysis runs of an incident",
    description = "Returns the incident's analysis runs, newest first, without report text. Page with `before` set to the last run id of the previous page. Reports from before analysis runs existed follow on the last page with `report_format: v1`.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("incident_id" = String, Path, description = "Incident ID"),
        ListRcaRunsQuery,
    ),
    responses(
        (status = 200, description = "Analysis runs", content_type = "application/json", body = config::meta::alerts::rca_runs::ListRcaRunsResponse),
        (status = 404, description = "Incident not found", content_type = "application/json", body = ()),
        (status = 500, description = "Internal error", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": true, "description": "List past incident RCA runs", "category": "alerts"}))
    )
)]
pub async fn list_incident_rca_runs(
    Path((org_id, incident_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    Query(query): Query<ListRcaRunsQuery>,
    headers: axum::http::HeaderMap,
) -> Response {
    let rca = security::rca_scope::rca_caller(&org_id, &user_email.user_id, &headers).await;
    if !security::rca_scope::may_read_run_history(&org_id, &rca, &incident_id).await {
        return MetaHttpResponse::json(config::meta::alerts::rca_runs::ListRcaRunsResponse {
            runs: Vec::new(),
            has_more: false,
            skipped_pages: Vec::new(),
        });
    }
    if let Err(resp) = security::guard_case(&org_id, &user_email.user_id, "GET", &incident_id).await
    {
        return resp;
    }
    let incident = match infra::table::alert_incidents::get(&org_id, &incident_id).await {
        Ok(Some(incident)) => incident,
        Ok(None) => return MetaHttpResponse::not_found("Incident not found"),
        Err(e) => return MetaHttpResponse::internal_error(e),
    };
    let limit = query
        .limit
        .unwrap_or(RCA_RUNS_DEFAULT_LIMIT)
        .clamp(1, RCA_RUNS_MAX_LIMIT);
    let before = query.before.as_deref();
    let v1_cursor = before.filter(|id| config::meta::alerts::rca_runs::is_v1_run_id(id));
    let (mut runs, mut has_more) = if v1_cursor.is_some() {
        (Vec::new(), false)
    } else {
        match infra::table::rca_runs::list_for_incident(&org_id, &incident_id, limit, before).await
        {
            Ok((runs, has_more)) => (
                runs.iter()
                    .map(infra::table::rca_runs::to_item)
                    .collect::<Vec<_>>(),
                has_more,
            ),
            Err(e) => return MetaHttpResponse::internal_error(e),
        }
    };
    let mut v1_cursor_at = None;
    if !has_more {
        let v1 = match openobserve_core::alerts::rca_runs::v1_reports_of(&org_id, &incident).await {
            Ok(v1) => v1,
            Err(e) => return MetaHttpResponse::internal_error(e),
        };
        v1_cursor_at = v1_cursor.and_then(|id| {
            v1.iter()
                .find(|report| report.run_id == id)
                .map(|report| report.at)
        });
        // A v1 cursor continues among the v1 reports, which are already newest first.
        let mut rest = v1
            .iter()
            .skip_while(|report| v1_cursor.is_some_and(|id| report.run_id != id))
            .skip(usize::from(v1_cursor.is_some()));
        let room = usize::try_from(limit)
            .unwrap_or(usize::MAX)
            .saturating_sub(runs.len());
        runs.extend(rest.by_ref().take(room).map(|report| report.item()));
        has_more = rest.next().is_some();
    }
    let skipped_pages = match skipped_pages_of(
        &org_id,
        &incident_id,
        &runs,
        has_more,
        before,
        v1_cursor_at,
    )
    .await
    {
        Ok(pages) => pages,
        Err(e) => return MetaHttpResponse::internal_error(e),
    };
    if !security::rca_scope::record_history_response(
        &org_id,
        &rca,
        !runs.is_empty() || !skipped_pages.is_empty(),
    )
    .await
    {
        return MetaHttpResponse::json(config::meta::alerts::rca_runs::ListRcaRunsResponse {
            runs: Vec::new(),
            has_more: false,
            skipped_pages: Vec::new(),
        });
    }
    MetaHttpResponse::json(config::meta::alerts::rca_runs::ListRcaRunsResponse {
        runs,
        has_more,
        skipped_pages,
    })
}

/// The incident's skipped pages from below `before` down to the page's oldest run while more
/// follow, at most [RCA_SKIPPED_PAGES_MAX]; a cursor with no known time lists none.
#[cfg(feature = "enterprise")]
async fn skipped_pages_of(
    org_id: &str,
    incident_id: &str,
    runs: &[config::meta::alerts::rca_runs::RcaRunItem],
    has_more: bool,
    before: Option<&str>,
    v1_cursor_at: Option<i64>,
) -> Result<Vec<config::meta::alerts::rca_runs::RcaSkippedPage>, sea_orm::DbErr> {
    use infra::table::rca_skipped_pages::{PageStart, list_for_incident};

    let cursor_at = match before {
        Some(cursor) if config::meta::alerts::rca_runs::is_v1_run_id(cursor) => v1_cursor_at,
        Some(cursor) => infra::table::rca_runs::get(org_id, cursor)
            .await?
            .map(|run| run.started_at),
        None => None,
    };
    let oldest_shown = if has_more {
        runs.last().map(|run| run.started_at)
    } else {
        None
    };
    list_for_incident(
        org_id,
        incident_id,
        PageStart::of(before, cursor_at),
        oldest_shown,
        RCA_SKIPPED_PAGES_MAX,
    )
    .await
}

#[cfg(feature = "enterprise")]
/// GetIncidentRcaRun
#[utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/rca/runs/{run_id}",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "GetIncidentRcaRun",
    summary = "Get one analysis run of an incident",
    description = "Returns one analysis run of the incident, including its report and error.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("incident_id" = String, Path, description = "Incident ID"),
        ("run_id" = String, Path, description = "Run ID"),
    ),
    responses(
        (status = 200, description = "Analysis run", content_type = "application/json", body = config::meta::alerts::rca_runs::RcaRun),
        (status = 404, description = "Run not found", content_type = "application/json", body = ()),
        (status = 500, description = "Internal error", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false})),
    )
)]
pub async fn get_incident_rca_run(
    Path((org_id, incident_id, run_id)): Path<(String, String, String)>,
    Headers(user_email): Headers<UserEmail>,
    headers: axum::http::HeaderMap,
) -> Response {
    let rca = security::rca_scope::rca_caller(&org_id, &user_email.user_id, &headers).await;
    if !security::rca_scope::may_read_run_history(&org_id, &rca, &incident_id).await {
        return MetaHttpResponse::forbidden("This analysis cannot read past runs");
    }
    if let Err(resp) = security::guard_case(&org_id, &user_email.user_id, "GET", &incident_id).await
    {
        return resp;
    }
    if config::meta::alerts::rca_runs::is_v1_run_id(&run_id) {
        return match openobserve_core::alerts::rca_runs::v1_run(&org_id, &incident_id, &run_id)
            .await
        {
            Ok(Some(run)) => {
                if !security::rca_scope::record_history_response(&org_id, &rca, true).await {
                    return MetaHttpResponse::forbidden("This analysis cannot read past runs");
                }
                incident_rca_run_response(&org_id, &incident_id, run).await
            }
            Ok(None) => MetaHttpResponse::not_found("Run not found"),
            Err(e) => MetaHttpResponse::internal_error(e),
        };
    }
    match infra::table::rca_runs::get(&org_id, &run_id).await {
        Ok(Some(mut run)) if run.incident_id.as_deref() == Some(incident_id.as_str()) => {
            if !security::rca_scope::record_history_response(&org_id, &rca, true).await {
                return MetaHttpResponse::forbidden("This analysis cannot read past runs");
            }
            let fenced = match infra::table::rca_fence::is_fenced(&run).await {
                Ok(fenced) => fenced,
                Err(error) => return MetaHttpResponse::internal_error(error),
            };
            let v2 = common::meta::incidents_v2::incidents_v2_enabled();
            let run_number = if v2 {
                infra::table::rca_runs::run_number(&run)
            } else {
                None
            };
            if v2 && fenced {
                run.fenced = true;
            }
            let mut run = infra::table::rca_runs::to_run(run);
            run.run_number = run_number;
            if let Some(result) = run.result.as_mut() {
                openobserve_core::alerts::rca_live::project_run_result(
                    &org_id,
                    &user_email.user_id,
                    result,
                    v2,
                )
                .await;
                if !v2 {
                    strip_run_result_citations(result);
                }
            }
            if fenced
                && let Some(used) = run
                    .context_used
                    .as_mut()
                    .and_then(serde_json::Value::as_object_mut)
            {
                used.remove("past_causes");
            }
            incident_rca_run_response(&org_id, &incident_id, run).await
        }
        Ok(_) => MetaHttpResponse::not_found("Run not found"),
        Err(e) => MetaHttpResponse::internal_error(e),
    }
}

#[cfg(feature = "enterprise")]
/// GetIncidentRcaThread
#[utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/rca/runs/{run_id}/thread",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "GetIncidentRcaThread",
    summary = "Get the investigation thread of an analysis run",
    description = "Returns the steps, notes and tool calls of one analysis run of the incident. Pass the last `state_version` as `known_version` to get `not_modified` when nothing changed. Tool input and output show only when the org setting `ai_rca_thread_tool_output` is on.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("incident_id" = String, Path, description = "Incident ID"),
        ("run_id" = String, Path, description = "Run ID"),
        RcaThreadQuery,
    ),
    responses(
        (status = 200, description = "Investigation thread, or `{not_modified: true, state_version}`", content_type = "application/json", body = openobserve_core::ai_chat::rca_thread::RcaThread),
        (status = 404, description = "Run not found", content_type = "application/json", body = ()),
        (status = 410, description = "The run's transcript expired (`error_code: transcript_expired`)", content_type = "application/json", body = ()),
        (status = 500, description = "Internal error", content_type = "application/json", body = ()),
        (status = 503, description = "The transcript could not be read in full (`error_code: history_unavailable`)", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false})),
    )
)]
pub async fn get_incident_rca_thread(
    Path((org_id, incident_id, run_id)): Path<(String, String, String)>,
    Headers(user_email): Headers<UserEmail>,
    Query(query): Query<RcaThreadQuery>,
) -> Response {
    use openobserve_core::alerts::rca_live::{RunParts, RunSession, StoreReader};

    if let Err(resp) = security::guard_case(&org_id, &user_email.user_id, "GET", &incident_id).await
    {
        return resp;
    }

    let run = match infra::table::rca_runs::get(&org_id, &run_id).await {
        Ok(Some(run)) if run.incident_id.as_deref() == Some(incident_id.as_str()) => run,
        Ok(_) => return MetaHttpResponse::not_found("Run not found"),
        Err(e) => return MetaHttpResponse::internal_error(e),
    };
    let session = match RunSession::load(&org_id, &run).await {
        Ok(session) => session,
        Err(e) => return MetaHttpResponse::internal_error(e),
    };
    let show_tool_io = match &session {
        RunSession::Present(_) => {
            match db::organization::read_org_setting(&org_id, |s| s.ai_rca_thread_tool_output).await
            {
                Ok(show) => show,
                Err(e) => return MetaHttpResponse::internal_error(e),
            }
        }
        _ => false,
    };
    let parts = RunParts::new(&org_id, &run, &session, &StoreReader);
    if let Some(version) = parts.thread_version(show_tool_io)
        && query.known_version.as_deref() == Some(version.as_str())
    {
        return MetaHttpResponse::json(serde_json::json!({
            "not_modified": true,
            "state_version": version,
        }));
    }
    match parts.thread(show_tool_io).await {
        Ok(thread) => MetaHttpResponse::json(thread),
        Err(e) => part_error_response(&e),
    }
}

/// Optional body of `POST …/rca`: guidance for the new run. Unknown fields are refused.
#[derive(Debug, Default, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct TriggerRcaBody {
    /// What the responder wants this analysis to look at; 1 to 2000 characters.
    #[serde(default)]
    pub guidance: Option<String>,
}

/// Derive author from authentication and reject unknown body fields.
#[derive(Debug, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct SteerRequestBody {
    /// The message; ignored for `hypothesis_action`, where the server writes the text.
    #[serde(default)]
    pub text: String,
    /// `message` or `hypothesis_action`.
    pub kind: String,
    /// For `hypothesis_action`: `disprove`, `reopen` or `test_first`.
    #[serde(default)]
    pub action: Option<String>,
    /// For `hypothesis_action`: the hypothesis id in the run's ledger.
    #[serde(default)]
    pub hypothesis_id: Option<String>,
}

#[cfg(feature = "enterprise")]
fn ai_license_denial(ai_enabled: bool, ai_entitled: bool) -> Option<Response> {
    use axum::response::IntoResponse;

    if !ai_enabled || ai_entitled {
        return None;
    }
    let feature: &str = config::meta::feature::Feature::AiAssistant.into();
    let err = infra::errors::ErrorCodes::LicenseFeatureNotEntitled(feature.to_string());
    Some(
        (
            axum::http::StatusCode::FORBIDDEN,
            Json(MetaHttpResponse::error_code(err)),
        )
            .into_response(),
    )
}

/// `{code, message, error_code[, retry_after_secs]}`, the RCA routes' error body.
#[cfg(feature = "enterprise")]
fn rca_error_response(
    status: axum::http::StatusCode,
    message: &str,
    error_code: Option<&str>,
    retry_after_secs: Option<u64>,
) -> Response {
    let mut body = serde_json::json!({
        "code": status.as_u16(),
        "message": message,
    });
    if let Some(error_code) = error_code {
        body["error_code"] = error_code.into();
    }
    if let Some(secs) = retry_after_secs {
        body["retry_after_secs"] = secs.into();
    }
    let mut response = json_status_response(status, body);
    if let Some(secs) = retry_after_secs {
        response
            .headers_mut()
            .insert(axum::http::header::RETRY_AFTER, secs.into());
    }
    response
}

#[cfg(feature = "enterprise")]
/// Expose the fixed message and log the internal cause.
fn steer_error_response(
    error: &openobserve_core::alerts::rca_steering::SteerError,
    server_message: &str,
) -> Response {
    let status = axum::http::StatusCode::from_u16(error.status())
        .unwrap_or(axum::http::StatusCode::INTERNAL_SERVER_ERROR);
    if status.is_server_error() {
        log::error!("[INCIDENTS::RCA] {server_message}: {error}");
        return rca_error_response(status, server_message, None, None);
    }
    rca_error_response(
        status,
        &error.to_string(),
        error.code(),
        error.retry_after_secs(),
    )
}

#[cfg(feature = "enterprise")]
/// SteerIncidentRcaRun
#[utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/rca/runs/{run_id}/steer",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "SteerIncidentRcaRun",
    summary = "Send a message to a live analysis run",
    description = "Saves a responder message for the incident's live analysis run and hands it to the agent, which reads it after its current step. A `hypothesis_action` asks the agent to disprove, reopen or test one hypothesis first; the server writes its text. The author is the authenticated user. A 201 can carry a `rejected` record: it was saved but not sent.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("incident_id" = String, Path, description = "Incident ID"),
        ("run_id" = String, Path, description = "Run ID"),
    ),
    request_body(content = SteerRequestBody, description = "The message", content_type = "application/json"),
    responses(
        (status = 201, description = "Message saved; `{steer, run_state}`", content_type = "application/json", body = openobserve_core::alerts::rca_steering::SteerOutcome),
        (status = 400, description = "Invalid body (`error_code`: `invalid_body`, `invalid_text`, `invalid_kind`, `invalid_action`, `unknown_hypothesis`)", content_type = "application/json", body = Object),
        (status = 403, description = "The user cannot run an analysis on this incident", content_type = "application/json", body = Object),
        (status = 404, description = "Unknown incident or run", content_type = "application/json", body = Object),
        (status = 409, description = "`error_code`: `run_not_steerable`, `run_closing` or `duplicate_action`", content_type = "application/json", body = Object),
        (status = 429, description = "`error_code: rate_limited` with `retry_after_secs`", content_type = "application/json", body = Object),
        (status = 500, description = "Internal error", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false})),
    )
)]
pub async fn steer_incident_rca_run(
    Path((org_id, incident_id, run_id)): Path<(String, String, String)>,
    Headers(user_email): Headers<UserEmail>,
    body: axum::body::Bytes,
) -> Response {
    use axum::http::StatusCode;
    use openobserve_core::alerts::rca_steering;

    // The route checks only a read, so a security case needs triage and any other incident POST.
    if let Err(resp) =
        security::guard_case_or_incidents(&org_id, &user_email.user_id, &incident_id, "PUT", "POST")
            .await
    {
        return resp;
    }

    // Use 400 for malformed bodies, including forged author fields.
    let body: SteerRequestBody = match serde_json::from_slice(&body) {
        Ok(body) => body,
        Err(e) => {
            return rca_error_response(
                StatusCode::BAD_REQUEST,
                &format!("Invalid request body: {e}"),
                Some("invalid_body"),
                None,
            );
        }
    };

    // OpenFGA middleware and RCA feature flags both gate writes.
    if !crate::request::ai::chat::can_run_incident_rca(&org_id, &user_email.user_id, &incident_id)
        .await
    {
        return match infra::table::alert_incidents::get(&org_id, &incident_id).await {
            Ok(None) => MetaHttpResponse::not_found("Incident not found"),
            Err(e) => MetaHttpResponse::internal_error(e),
            Ok(Some(_)) => rca_error_response(
                StatusCode::FORBIDDEN,
                "You cannot run an analysis on this incident",
                None,
                None,
            ),
        };
    }

    match rca_steering::steer(
        &org_id,
        &incident_id,
        &run_id,
        &user_email.user_id,
        rca_steering::SteerRequest {
            text: body.text,
            kind: body.kind,
            action: body.action,
            hypothesis_id: body.hypothesis_id,
        },
    )
    .await
    {
        Ok(outcome) => json_status_response(
            StatusCode::CREATED,
            serde_json::to_value(outcome).unwrap_or_default(),
        ),
        Err(e) => steer_error_response(&e, "Failed to steer the analysis"),
    }
}

#[cfg(feature = "enterprise")]
/// GetIncidentRcaSteering
#[utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/rca/runs/{run_id}/steering",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "GetIncidentRcaSteering",
    summary = "Get the responder messages and the open question of an analysis run",
    description = "Returns the run's responder messages with their delivery state (queued, delivered, read, applied, declined, not read, rejected), the question the agent is waiting on, if any, and whether the caller can send a message now.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("incident_id" = String, Path, description = "Incident ID"),
        ("run_id" = String, Path, description = "Run ID"),
    ),
    responses(
        (status = 200, description = "Steering state", content_type = "application/json", body = openobserve_core::alerts::rca_steering::SteeringView),
        (status = 404, description = "Run not found", content_type = "application/json", body = Object),
        (status = 500, description = "Internal error", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false})),
    )
)]
pub async fn get_incident_rca_steering(
    Path((org_id, incident_id, run_id)): Path<(String, String, String)>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    use openobserve_core::alerts::rca_steering;

    if let Err(resp) = security::guard_case(&org_id, &user_email.user_id, "GET", &incident_id).await
    {
        return resp;
    }

    let can_steer =
        crate::request::ai::chat::can_run_incident_rca(&org_id, &user_email.user_id, &incident_id)
            .await;
    match rca_steering::steering_view(&org_id, &incident_id, &run_id, can_steer).await {
        Ok(view) => MetaHttpResponse::json(view),
        Err(e) => steer_error_response(&e, "Failed to read the steering messages"),
    }
}

/// Unknown runs and runs owned by another incident both return 404.
#[cfg(feature = "enterprise")]
async fn incident_run(
    org_id: &str,
    incident_id: &str,
    run_id: &str,
) -> Result<infra::table::rca_runs::Model, Response> {
    match infra::table::rca_runs::get(org_id, run_id).await {
        Ok(Some(run)) if run.incident_id.as_deref() == Some(incident_id) => Ok(run),
        Ok(_) => Err(rca_error_response(
            axum::http::StatusCode::NOT_FOUND,
            "Run not found",
            None,
            None,
        )),
        Err(e) => Err(MetaHttpResponse::internal_error(e)),
    }
}

#[cfg(feature = "enterprise")]
/// ResumeIncidentRcaRun
#[utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/rca/runs/{run_id}/resume",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "ResumeIncidentRcaRun",
    summary = "Resume a failed or cancelled analysis run",
    description = "Starts a new analysis run that keeps the finished steps of the incident's latest run, when that run failed or was cancelled, and redoes the step it stopped in. Returns 202 with the new run id as soon as the run exists; its investigation turn is launched in the background, and a launch that fails ends the run as `failed` with its error code. The body is empty.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("incident_id" = String, Path, description = "Incident ID"),
        ("run_id" = String, Path, description = "Run ID of the failed or cancelled run"),
    ),
    responses(
        (status = 202, description = "Resumed run started", content_type = "application/json", body = RcaResumedResponse),
        (status = 400, description = "RCA not enabled, or no RCA agent is configured (`error_code: agent_not_configured`)", content_type = "application/json", body = ()),
        (status = 402, description = "AI credits exhausted", content_type = "application/json", body = ()),
        (status = 403, description = "AI Assistant is not included in the license (`code: 40001`, `error_detail: ai_assistant`)", content_type = "application/json", body = Object),
        (status = 404, description = "Unknown incident or run", content_type = "application/json", body = Object),
        (status = 409, description = "`error_code`: `not_resumable`, `nothing_to_resume` or `run_in_flight`", content_type = "application/json", body = Object),
        (status = 410, description = "`error_code: transcript_expired`: the earlier run's transcript is gone", content_type = "application/json", body = Object),
        (status = 412, description = "Paid usage requires organization consent", content_type = "application/json", body = ()),
        (status = 500, description = "Internal error", content_type = "application/json", body = Object),
        (status = 503, description = "Billing state unavailable, or the earlier run's transcript could not be read in full (`error_code: history_unavailable`)", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false})),
    )
)]
pub async fn resume_incident_rca_run(
    Path((org_id, incident_id, run_id)): Path<(String, String, String)>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    // The route checks only a read, so a security case needs triage and any other incident POST.
    if let Err(resp) =
        security::guard_case_or_incidents(&org_id, &user_email.user_id, &incident_id, "PUT", "POST")
            .await
    {
        return resp;
    }
    let response = resume_run(org_id.clone(), incident_id, run_id, user_email).await;
    let status = response.status();
    let result = if status == axum::http::StatusCode::ACCEPTED {
        Some("started")
    } else if status.is_client_error() {
        Some("refused")
    } else {
        None
    };
    if let Some(result) = result {
        config::metrics::RCA_RESUME_TOTAL
            .with_label_values(&[org_id.as_str(), result])
            .inc();
    }
    response
}

/// Precheck → prepare → start → authorize → launch; the caller owns metrics.
#[cfg(feature = "enterprise")]
async fn resume_run(
    org_id: String,
    incident_id: String,
    run_id: String,
    user_email: UserEmail,
) -> Response {
    use axum::http::StatusCode;
    use config::meta::feature::Feature;
    use o2_enterprise::enterprise::{
        common::config::get_config as get_o2_config, license::check_features,
    };
    use openobserve_core::alerts::rca_resume;

    match infra::table::alert_incidents::get_rw(&org_id, &incident_id).await {
        Ok(Some(incident)) if incident.security_case => {
            return resume_error_response(&run_id, &rca_resume::ResumeError::SecurityCase);
        }
        Ok(_) => {}
        Err(error) => return MetaHttpResponse::internal_error(error),
    }
    let o2_cfg = get_o2_config();
    if !o2_cfg.incidents.enabled || !o2_cfg.incidents.rca_enabled {
        return MetaHttpResponse::bad_request("RCA is not enabled");
    }
    if let Some(denied) =
        ai_license_denial(o2_cfg.ai.enabled, check_features(&[Feature::AiAssistant]))
    {
        return denied;
    }
    if !openobserve_core::alerts::incidents::rca_agent_available() {
        return rca_error_response(
            StatusCode::BAD_REQUEST,
            "RCA agent is not available",
            Some("agent_not_configured"),
            None,
        );
    }

    #[cfg(feature = "cloud")]
    if let Err(error) = openobserve_core::trial_quota::precheck_ai_usage(
        &org_id,
        openobserve_core::trial_quota::TrialQuotaFeature::IncidentReAnalysis,
        &user_email.user_id,
    )
    .await
    {
        return crate::request::ai::chat::ai_authorization_error_response(error);
    }

    let seed = match rca_resume::prepare_resume(&org_id, &incident_id, &run_id).await {
        Ok(seed) => seed,
        Err(error) => return resume_error_response(&run_id, &error),
    };
    start_resumed_run(org_id, incident_id, user_email, seed).await
}

/// The answer for a run that cannot be resumed.
#[cfg(feature = "enterprise")]
fn resume_error_response(
    run_id: &str,
    error: &openobserve_core::alerts::rca_resume::ResumeError,
) -> Response {
    use axum::http::StatusCode;
    use openobserve_core::alerts::rca_resume::ResumeError;

    match error {
        ResumeError::SecurityCase => rca_error_response(
            StatusCode::CONFLICT,
            "Security-case analyses cannot be resumed",
            Some("security_case_resume_blocked"),
            None,
        ),
        ResumeError::NotFound => {
            rca_error_response(StatusCode::NOT_FOUND, "Run not found", None, None)
        }
        ResumeError::NotResumable(message) => {
            rca_error_response(StatusCode::CONFLICT, message, Some("not_resumable"), None)
        }
        ResumeError::NothingToResume => rca_error_response(
            StatusCode::CONFLICT,
            "The run finished no step, so there is nothing to resume",
            Some("nothing_to_resume"),
            None,
        ),
        ResumeError::TranscriptExpired => rca_error_response(
            StatusCode::GONE,
            "The run's transcript is no longer available, so it cannot be resumed",
            Some("transcript_expired"),
            None,
        ),
        ResumeError::Unavailable(e) => {
            log::warn!("[INCIDENTS::RCA] Cannot read the transcript of run {run_id}: {e}");
            rca_error_response(
                StatusCode::SERVICE_UNAVAILABLE,
                "This analysis transcript could not be read in full; please retry",
                Some("history_unavailable"),
                None,
            )
        }
        ResumeError::Internal(e) => {
            log::error!("[INCIDENTS::RCA] Failed to prepare resuming run {run_id}: {e}");
            rca_error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Failed to resume the analysis",
                None,
                None,
            )
        }
    }
}

/// The rest of [resume_run] once the seed is ready: start → authorize → launch.
#[cfg(feature = "enterprise")]
async fn start_resumed_run(
    org_id: String,
    incident_id: String,
    user_email: UserEmail,
    seed: openobserve_core::alerts::rca_resume::ResumeSeed,
) -> Response {
    use axum::http::StatusCode;
    use config::meta::alerts::rca_runs::RunTrigger;
    use openobserve_core::alerts::rca_runs;

    #[cfg(feature = "cloud")]
    let (usage_feature, usage_context) = (
        openobserve_core::trial_quota::TrialQuotaFeature::IncidentReAnalysis,
        openobserve_core::trial_quota::AiUsageContext {
            user_email: user_email.user_id.clone(),
            incident_id: Some(incident_id.clone()),
            ..Default::default()
        },
    );

    // The start transaction refuses a live run or any start since the check, and appends Begin.
    let new_run_id = match rca_runs::start_run_if_latest(
        rca_runs::StartRun {
            org_id: org_id.clone(),
            subject: rca_runs::RunSubject::Incident(incident_id.clone()),
            trigger: RunTrigger::Resume,
            mode: seed.mode,
            started_by: user_email.user_id.clone(),
            guidance: None,
            skip_cooldown: true,
            oncall_subjects: None,
            context_used: Some(serde_json::json!({ "resumed_from": seed.resumed_from() })),
            recipients: Vec::new(),
            page_key: None,
        },
        &seed.latest_run_id,
    )
    .await
    {
        Ok(rca_runs::StartOutcome::Started { run_id }) => run_id,
        Ok(rca_runs::StartOutcome::InFlight) | Ok(rca_runs::StartOutcome::CoolingDown) => {
            return rca_error_response(
                StatusCode::CONFLICT,
                "Analysis already in progress",
                Some("run_in_flight"),
                None,
            );
        }
        Err(e) => {
            return MetaHttpResponse::internal_error(format!("Failed to start analysis: {e}"));
        }
    };

    let started = json_status_response(
        StatusCode::ACCEPTED,
        serde_json::to_value(RcaResumedResponse {
            message: "Analysis resumed".to_string(),
            run_id: new_run_id.clone(),
            resumed_from: seed.source_run_id.clone(),
            reused_steps: seed.reused_steps,
            from_step: seed.from_step.clone(),
        })
        .unwrap_or_default(),
    );
    launch_started_run(
        org_id,
        incident_id,
        new_run_id,
        #[cfg(feature = "cloud")]
        (usage_feature, usage_context),
        openobserve_core::alerts::incidents::RcaLaunch {
            trigger: RunTrigger::Resume,
            user_email: user_email.user_id,
            build_on_previous: false,
            usage_permit: None,
            guidance: None,
            resume: Some(seed),
        },
        started,
    )
    .await
}

/// The answer of a part route that could not build its part.
#[cfg(feature = "enterprise")]
fn part_error_response(error: &openobserve_core::alerts::rca_live::PartError) -> Response {
    match error.status {
        axum::http::StatusCode::NOT_FOUND => MetaHttpResponse::not_found(&error.message),
        axum::http::StatusCode::INTERNAL_SERVER_ERROR => {
            MetaHttpResponse::internal_error(&error.message)
        }
        status => rca_error_response(status, &error.message, error.error_code, None),
    }
}

#[cfg(feature = "enterprise")]
/// GetIncidentRcaSummary
#[utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/rca/runs/{run_id}/summary",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "GetIncidentRcaSummary",
    summary = "Get the verdict, hypotheses and evidence of an analysis run",
    description = "Returns the summary of one analysis run of the incident: the verdict card, the causal timeline, the hypotheses, the verified evidence and the blind spots. A live run returns what the agent recorded so far. Pass the last `state_version` as `known_version` to get `not_modified` when nothing changed.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("incident_id" = String, Path, description = "Incident ID"),
        ("run_id" = String, Path, description = "Run ID"),
        RcaThreadQuery,
    ),
    responses(
        (status = 200, description = "Run summary, or `{run_id, state_version, not_modified: true}`", content_type = "application/json", body = config::meta::oncall::rca_run::RcaRunSummary),
        (status = 404, description = "Run not found", content_type = "application/json", body = ()),
        (status = 410, description = "The run's transcript expired (`error_code: transcript_expired`)", content_type = "application/json", body = ()),
        (status = 500, description = "Internal error", content_type = "application/json", body = ()),
        (status = 503, description = "The transcript could not be read in full (`error_code: history_unavailable`)", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false})),
    )
)]
pub async fn get_incident_rca_summary(
    Path((org_id, incident_id, run_id)): Path<(String, String, String)>,
    Headers(user_email): Headers<UserEmail>,
    Query(query): Query<RcaThreadQuery>,
    headers: axum::http::HeaderMap,
) -> Response {
    use openobserve_core::alerts::rca_live::{
        RunParts, RunSession, StoreReader, summary_reads_session,
    };

    if let Err(resp) = security::guard_case(&org_id, &user_email.user_id, "GET", &incident_id).await
    {
        return resp;
    }

    let v2 = common::meta::incidents_v2::incidents_v2_enabled();
    let rca = if v2 {
        let rca = security::rca_scope::rca_caller(&org_id, &user_email.user_id, &headers).await;
        if !security::rca_scope::may_read_run_history(&org_id, &rca, &incident_id).await {
            return MetaHttpResponse::forbidden("This analysis cannot read past runs");
        }
        Some(rca)
    } else {
        None
    };
    let row = if v2 {
        infra::table::rca_runs::get_rw(&org_id, &run_id).await
    } else {
        infra::table::rca_runs::get(&org_id, &run_id).await
    };
    let run = match row {
        Ok(Some(run)) if run.incident_id.as_deref() == Some(incident_id.as_str()) => run,
        Ok(_) => return MetaHttpResponse::not_found("Run not found"),
        Err(e) => return MetaHttpResponse::internal_error(e),
    };
    if let Some(rca) = rca
        && !security::rca_scope::record_history_response(&org_id, &rca, true).await
    {
        return MetaHttpResponse::forbidden("This analysis cannot read past runs");
    }
    let session = if summary_reads_session(&run) {
        match RunSession::load(&org_id, &run).await {
            Ok(session) => session,
            Err(e) => return MetaHttpResponse::internal_error(e),
        }
    } else {
        RunSession::None
    };
    let parts = RunParts::new(&org_id, &run, &session, &StoreReader);
    if !v2
        && let Some(version) = parts.summary_version()
        && query.known_version.as_deref() == Some(version.as_str())
    {
        return MetaHttpResponse::json(serde_json::json!({
            "run_id": run_id,
            "state_version": version,
            "not_modified": true,
        }));
    }
    match parts.summary_for_viewer(&user_email.user_id).await {
        Ok(summary) if query.known_version.as_deref() == Some(summary.state_version.as_str()) => {
            MetaHttpResponse::json(serde_json::json!({
                "run_id": run_id,
                "state_version": summary.state_version,
                "not_modified": true,
            }))
        }
        Ok(summary) => MetaHttpResponse::json(summary),
        Err(e) => part_error_response(&e),
    }
}

/// Query of `GET …/rca/live_stream`.
#[derive(Debug, Deserialize, IntoParams, ToSchema)]
#[into_params(parameter_in = Query)]
pub struct RcaLiveStreamQuery {
    /// The run whose thread, summary and steering to send; without it, only the incident's state.
    #[serde(default)]
    #[param(nullable)]
    pub run_id: Option<String>,
}

#[cfg(feature = "enterprise")]
/// GetIncidentRcaLiveStream
#[utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/rca/live_stream",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "GetIncidentRcaLiveStream",
    summary = "Stream the changes of the incident's analysis",
    description = "Server-sent events. `rca` carries the incident's analysis state; with `run_id`, `thread`, `summary` and `steering` carry the bodies of the run's GET routes. Each event is a full snapshot and goes out when its part changes. `error` reports a part that could not be read, as `{part, status, error_code, message}`. `end` closes the stream once the run (or, without `run_id`, the latest run) ended. A stream also closes after 300 s; reconnect to get every part again.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("incident_id" = String, Path, description = "Incident ID"),
        RcaLiveStreamQuery,
    ),
    responses(
        (status = 200, description = "Event stream", content_type = "text/event-stream", body = String),
        (status = 404, description = "Incident or run not found", content_type = "application/json", body = Object),
        (status = 500, description = "Internal error", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false})),
    )
)]
pub async fn get_incident_rca_live_stream(
    Path((org_id, incident_id)): Path<(String, String)>,
    Query(query): Query<RcaLiveStreamQuery>,
    Headers(user_email): Headers<UserEmail>,
    headers: axum::http::HeaderMap,
) -> Response {
    use openobserve_core::alerts::rca_live::{
        LIVE_PROBE_INTERVAL, LiveSpec, LiveStream, OpenStream, StoreReader,
    };

    if let Err(resp) = security::guard_case(&org_id, &user_email.user_id, "GET", &incident_id).await
    {
        return resp;
    }

    let viewer = user_email.user_id;
    let rca_viewer = security::rca_scope::is_sys_rca_agent(&org_id, &viewer);
    if rca_viewer
        && common::meta::incidents_v2::incidents_v2_enabled()
        && !can_read_rca_history(&org_id, &incident_id, &viewer, &headers).await
    {
        return MetaHttpResponse::forbidden("This analysis cannot read past runs");
    }

    // Everything the stream can refuse is a JSON answer before the first byte.
    match infra::table::alert_incidents::get(&org_id, &incident_id).await {
        Ok(Some(_)) => {}
        Ok(None) => return MetaHttpResponse::not_found("Incident not found"),
        Err(e) => return MetaHttpResponse::internal_error(e),
    }
    let (show_tool_io, can_steer) = match query.run_id.as_deref() {
        Some(run_id) => {
            if let Err(response) = incident_run(&org_id, &incident_id, run_id).await {
                return response;
            }
            let show_tool_io =
                match db::organization::read_org_setting(&org_id, |s| s.ai_rca_thread_tool_output)
                    .await
                {
                    Ok(show) => show,
                    Err(e) => return MetaHttpResponse::internal_error(e),
                };
            let can_steer =
                crate::request::ai::chat::can_run_incident_rca(&org_id, &viewer, &incident_id)
                    .await;
            (show_tool_io, can_steer)
        }
        None => (false, false),
    };

    let open = OpenStream::open(&org_id);
    let spec = LiveSpec {
        org_id: org_id.clone(),
        incident_id: incident_id.clone(),
        viewer: Some(viewer.clone()),
        run_id: query.run_id,
        show_tool_io,
        can_steer,
    };
    let events = async_stream::stream! {
        let _open = open;
        let mut live = LiveStream::new(spec, StoreReader, config::utils::time::now_micros());
        let mut probe = tokio::time::interval(LIVE_PROBE_INTERVAL);
        probe.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        while !live.is_done() {
            probe.tick().await;
            if rca_viewer
                && common::meta::incidents_v2::incidents_v2_enabled()
                && !can_read_rca_history(&org_id, &incident_id, &viewer, &headers).await
            {
                break;
            }
            let now = config::utils::time::now_micros();
            // The head goes out before the tail reads the transcript.
            for frame in live.head(now).await {
                yield Ok::<bytes::Bytes, std::io::Error>(bytes::Bytes::from(frame.to_sse()));
            }
            for frame in live.tail(now).await {
                yield Ok::<bytes::Bytes, std::io::Error>(bytes::Bytes::from(frame.to_sse()));
            }
        }
    };

    axum::http::Response::builder()
        .status(axum::http::StatusCode::OK)
        .header(
            axum::http::header::CONTENT_TYPE,
            mime::TEXT_EVENT_STREAM.as_ref(),
        )
        .header(axum::http::header::CACHE_CONTROL, "no-cache")
        .header("X-Accel-Buffering", "no")
        .body(axum::body::Body::from_stream(events))
        .unwrap_or_else(|_| Response::new(axum::body::Body::empty()))
}

/// Query of `GET …/events`.
#[derive(Debug, Deserialize, IntoParams, ToSchema)]
#[into_params(parameter_in = Query)]
pub struct IncidentEventsQuery {
    /// A `delta: true` page holds only `seq > since`; merge alerts by ID and `first_at`, others by
    /// type and timestamp. Other pages are whole; refetch whole for deletions or a repeat key.
    #[serde(default)]
    #[param(nullable)]
    pub since: Option<i64>,
}

/// Get incident events timeline
#[cfg(feature = "enterprise")]
#[utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/events",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "GetIncidentEvents",
    summary = "Get the event timeline of an incident",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("incident_id" = String, Path, description = "Incident id"),
        IncidentEventsQuery,
        ("If-None-Match" = Option<String>, Header, description = "The `ETag` of the caller's copy; a current one answers 304"),
    ),
    responses(
        (status = 200, description = "`{events, seq, delta?}`; the `ETag` header is `\"<seq>\"`", content_type = "application/json", body = Object),
        (status = 304, description = "The timeline's `seq` equals `If-None-Match` and every event is stamped; no body"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": true, "description": "Get the event timeline of an incident; with since, the events added or changed after that seq", "category": "alerts"}))
    )
)]
pub async fn get_incident_events(
    Path((org_id, incident_id)): Path<(String, String)>,
    Query(query): Query<IncidentEventsQuery>,
    Headers(user_email): Headers<UserEmail>,
    headers: axum::http::HeaderMap,
) -> Response {
    let rca = security::rca_scope::rca_caller(&org_id, &user_email.user_id, &headers).await;
    if !security::rca_scope::may_read_incident(&org_id, &rca, &incident_id).await {
        return MetaHttpResponse::forbidden("This analysis cannot read that incident");
    }
    if let Err(resp) = security::guard_case(&org_id, &user_email.user_id, "GET", &incident_id).await
    {
        return resp;
    }
    let project_timeline = rca.projects_timeline();
    let if_none_match = headers
        .get(axum::http::header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok());
    let (mut events, mut seq) = match infra::table::incident_events::get_page(&org_id, &incident_id)
        .await
    {
        Ok(page) => page,
        Err(e) => return MetaHttpResponse::internal_error(format!("Failed to get events: {e}")),
    };
    let mut partial_reconstruction = false;
    // Timelines lost in older releases are rebuilt lazily to avoid a migration.
    if events.is_empty() {
        match infra::table::incident_events::reconstruct_if_empty(&org_id, &incident_id).await {
            Ok(Some(_)) => match infra::table::incident_events::get_page(&org_id, &incident_id)
                .await
            {
                Ok(page) => {
                    (events, seq) = page;
                    // The rebuilt page is missing events that lived only in the lost blob.
                    partial_reconstruction = true;
                }
                Err(e) => {
                    return MetaHttpResponse::internal_error(format!("Failed to get events: {e}"));
                }
            },
            Ok(None) => {}
            // Repair is best-effort: a failure here must not fail the read.
            Err(e) => {
                log::warn!("[INCIDENTS] timeline reconstruction failed for {incident_id}: {e}");
            }
        }
    }

    let v2_enabled = common::meta::incidents_v2::incidents_v2_enabled();
    let incremental = match project_timeline_events(
        &org_id,
        &incident_id,
        &user_email.user_id,
        &mut events,
        v2_enabled,
    )
    .await
    {
        Ok(incremental) => incremental,
        Err(response) => return response,
    };
    if incremental && !partial_reconstruction && events_etag_matches(if_none_match, seq) {
        return events_not_modified(seq);
    }
    let since = query.since.filter(|_| incremental);
    let mut events = if project_timeline {
        security::rca_scope::project_timeline(events)
    } else {
        events
    };
    if !project_timeline
        && !security::rca_scope::record_timeline_response(
            &org_id,
            &rca,
            &incident_id,
            &events,
            since,
        )
        .await
    {
        if rca.own_incident() != Some(incident_id.as_str()) {
            return MetaHttpResponse::forbidden("This analysis cannot read that incident");
        }
        events = security::rca_scope::project_timeline(events);
    }
    events_page(events, seq, since, partial_reconstruction)
}

/// Get incident events timeline (OSS)
#[cfg(not(feature = "enterprise"))]
#[utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/events",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "GetIncidentEvents",
    summary = "Get the event timeline of an incident",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("incident_id" = String, Path, description = "Incident id"),
        IncidentEventsQuery,
        ("If-None-Match" = Option<String>, Header, description = "The `ETag` of the caller's copy; a current one answers 304"),
    ),
    responses(
        (status = 200, description = "`{events, seq, delta?}`; the `ETag` header is `\"<seq>\"`", content_type = "application/json", body = Object),
        (status = 304, description = "The timeline's `seq` equals `If-None-Match` and every event is stamped; no body"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn get_incident_events(_path: Path<(String, String)>) -> Response {
    MetaHttpResponse::forbidden("Not Supported")
}

/// The timeline's `seq` as a strong validator.
#[cfg(any(feature = "enterprise", test))]
fn events_etag(seq: i64) -> String {
    format!("\"{seq}\"")
}

/// True when any entity tag in `If-None-Match` names `seq`; a weak `W/` prefix still matches.
#[cfg(any(feature = "enterprise", test))]
fn events_etag_matches(if_none_match: Option<&str>, seq: i64) -> bool {
    let current = events_etag(seq);
    if_none_match.is_some_and(|value| {
        value
            .split(',')
            .map(|tag| tag.trim().trim_start_matches("W/"))
            .any(|tag| tag == current)
    })
}

/// Whether every event carries a seq stamp; an older writer drops them all and keeps the row seq,
/// so its write is invisible to a seq validator or delta.
#[cfg(any(feature = "enterprise", test))]
fn seq_complete(events: &[config::meta::alerts::incidents::IncidentEvent]) -> bool {
    !events.is_empty() && events.iter().all(|event| event.seq > 0)
}

#[cfg(any(feature = "enterprise", test))]
fn events_not_modified(seq: i64) -> Response {
    axum::http::Response::builder()
        .status(axum::http::StatusCode::NOT_MODIFIED)
        .header(axum::http::header::ETAG, events_etag(seq))
        .body(axum::body::Body::empty())
        .unwrap_or_else(|_| Response::new(axum::body::Body::empty()))
}

/// `{events, seq}` with the `ETag`; `since` keeps only the events later writes added or changed.
#[cfg(any(feature = "enterprise", test))]
fn events_page(
    mut events: Vec<config::meta::alerts::incidents::IncidentEvent>,
    seq: i64,
    since: Option<i64>,
    partial_reconstruction: bool,
) -> Response {
    if let Some(since) = since {
        events.retain(|event| event.seq > since);
    }
    let mut body = serde_json::json!({ "events": events, "seq": seq });
    if since.is_some() {
        body["delta"] = serde_json::Value::Bool(true);
    }
    if partial_reconstruction {
        body["partial_reconstruction"] = serde_json::Value::Bool(true);
    }
    let mut resp = MetaHttpResponse::json(body);
    if let Ok(etag) = axum::http::HeaderValue::from_str(&events_etag(seq)) {
        resp.headers_mut().insert(axum::http::header::ETAG, etag);
    }
    resp
}

/// Post a comment on an incident
#[cfg(feature = "enterprise")]
#[utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/events/comment",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "AddIncidentComment",
    summary = "Add a comment to an incident",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("incident_id" = String, Path, description = "Incident id"),
    ),
    request_body(content = CommentRequest, description = "Request body", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = MetaHttpResponse),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn post_incident_comment(
    Path((org_id, incident_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    Json(body): Json<CommentRequest>,
) -> Response {
    use config::meta::alerts::incidents::IncidentEvent;

    if body.comment.trim().is_empty() {
        return MetaHttpResponse::bad_request("Comment cannot be blank");
    }
    if body.comment.len() > 10_000 {
        return MetaHttpResponse::bad_request("Comment must be 10,000 characters or fewer");
    }

    if let Err(resp) =
        security::guard_case_or_incidents(&org_id, &user_email.user_id, &incident_id, "PUT", "POST")
            .await
    {
        return resp;
    }
    let event = IncidentEvent::comment(user_email.user_id, body.comment);

    match openobserve_core::incidents::append_event(&org_id, &incident_id, event).await {
        Ok(()) => MetaHttpResponse::ok("Comment added"),
        Err(e) => MetaHttpResponse::internal_error(format!("Failed to add comment: {e}")),
    }
}

/// Post a comment (OSS)
#[cfg(not(feature = "enterprise"))]
#[utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/events/comment",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "AddIncidentComment",
    summary = "Add a comment to an incident",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("incident_id" = String, Path, description = "Incident id"),
    ),
    request_body(content = CommentRequest, description = "Request body", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = MetaHttpResponse),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn post_incident_comment(
    _path: Path<(String, String)>,
    _headers: Headers<UserEmail>,
) -> Response {
    MetaHttpResponse::forbidden("Not Supported")
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct CommentRequest {
    pub comment: String,
}

#[cfg(not(feature = "enterprise"))]
#[utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/rca",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "TriggerIncidentRca",
    summary = "Trigger RCA analysis for an incident",
    description = "Triggers root cause analysis for an incident. This endpoint is only available with enterprise features enabled.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("incident_id" = String, Path, description = "Incident ID"),
    ),
    responses(
        (status = 200, description = "SSE stream", content_type = "text/event-stream"),
        (status = 403, description = "Enterprise feature", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn trigger_incident_rca(_path: Path<(String, String)>) -> Response {
    MetaHttpResponse::forbidden("Not Supported")
}

#[cfg(not(feature = "enterprise"))]
#[utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/incidents",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "ListIncidents",
    summary = "List alert incidents",
    description = "Retrieves a list of correlated alert incidents. This endpoint is only available with enterprise features enabled.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ListIncidentsQuery,
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = ListIncidentsResponse),
        (status = 403, description = "Enterprise feature", content_type = "application/json", body = ()),
        (status = 409, description = "Incidents v2 is off", body = MetaHttpResponse),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "list"})),
        ("x-o2-mcp" = json!({"description": "List all incidents", "category": "alerts"}))
    )
)]
pub async fn list_incidents(
    _path: Path<String>,
    Query(query): Query<ListIncidentsQuery>,
    RawQuery(raw_query): RawQuery,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    let field_queries = parse_field_filter_queries(raw_query.as_deref());
    if list_v2_refused(&query, !field_queries.is_empty()) {
        return common::meta::incidents_v2::incidents_v2_off_response();
    }
    if let Err(message) = list_page_query(&query, &user_email.user_id) {
        return MetaHttpResponse::bad_request(message);
    }
    MetaHttpResponse::json(ListIncidentsResponse {
        incidents: vec![],
        counts_by_severity: SeverityCounts::default(),
        total: 0,
        next_cursor: None,
        view_counts: None,
        merge_links: Vec::new(),
        merged_sources: Vec::new(),
    })
}

#[cfg(not(feature = "enterprise"))]
#[utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "GetIncident",
    summary = "Get incident details",
    description = "Retrieves detailed information about a specific incident. This endpoint is only available with enterprise features enabled.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("incident_id" = String, Path, description = "Incident ID"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = config::meta::alerts::incidents::IncidentWithAlerts),
        (status = 403, description = "Enterprise feature", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "get"})),
        ("x-o2-mcp" = json!({"description": "Get an incident's details", "category": "alerts"}))
    )
)]
pub async fn get_incident(_path: Path<(String, String)>) -> Response {
    MetaHttpResponse::forbidden("Not Supported")
}

#[cfg(not(feature = "enterprise"))]
#[utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/incidents/external-alerts/{external_alert_id}/payload",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "GetExternalAlertPayload",
    summary = "Get the raw payload of an external alert",
    description = "Retrieves the original webhook payload for an external alert event. This endpoint is only available with enterprise features enabled.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("external_alert_id" = String, Path, description = "External alert ID"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = ()),
        (status = 403, description = "Enterprise feature", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false, "description": "Get the raw payload of an external alert", "category": "alerts"}))
    )
)]
pub async fn get_external_alert_payload(_path: Path<(String, String)>) -> Response {
    MetaHttpResponse::forbidden("Not Supported")
}

#[cfg(not(feature = "enterprise"))]
#[utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/incidents/stats",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "GetIncidentStats",
    summary = "Get incident statistics",
    description = "Retrieves statistics about incidents. This endpoint is only available with enterprise features enabled.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = config::meta::alerts::incidents::IncidentStats),
        (status = 403, description = "Enterprise feature", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "get"})),
        ("x-o2-mcp" = json!({"description": "Get incident statistics", "category": "alerts"}))
    )
)]
pub async fn get_incident_stats(_path: Path<String>) -> Response {
    MetaHttpResponse::forbidden("Not Supported")
}

#[cfg(not(feature = "enterprise"))]
#[utoipa::path(
    patch,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/update",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "UpdateIncident",
    summary = "Update incident fields",
    description = "Updates incident title, severity, or status. This endpoint is only available with enterprise features enabled.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("incident_id" = String, Path, description = "Incident ID"),
    ),
    request_body(content = UpdatePayload, description = "Field to update", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = config::meta::alerts::incidents::Incident),
        (status = 403, description = "Enterprise feature", content_type = "application/json", body = ()),
        (status = 409, description = "Incidents v2 is off"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"description": "Update an incident's title, severity, or status", "category": "alerts"}))
    )
)]
pub async fn update_incident(
    _path: Path<(String, String)>,
    body: Result<axum::Json<UpdatePayload>, axum::extract::rejection::JsonRejection>,
) -> Response {
    if let Ok(axum::Json(payload)) = body
        && let Some(response) = payload.off_response(false)
    {
        return response;
    }
    MetaHttpResponse::forbidden("Not Supported")
}

#[cfg(not(feature = "enterprise"))]
#[utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/opened",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "MarkIncidentOpened",
    summary = "Record that a responder opened the incident",
    description = "This endpoint is only available with enterprise features enabled.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("incident_id" = String, Path, description = "Incident ID"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = OpenedResponse),
        (status = 403, description = "Enterprise feature", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn mark_incident_opened(_path: Path<(String, String)>) -> Response {
    MetaHttpResponse::forbidden("Not Supported")
}

#[cfg(not(feature = "enterprise"))]
#[utoipa::path(
    delete,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/rca",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "CancelIncidentRca",
    summary = "Cancel the in-flight RCA analysis for an incident",
    description = "Aborts a running root cause analysis. This endpoint is only available with enterprise features enabled.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("incident_id" = String, Path, description = "Incident ID"),
    ),
    responses(
        (status = 403, description = "Enterprise feature", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn cancel_incident_rca(
    _path: Path<(String, String)>,
    _user_email: Headers<UserEmail>,
) -> Response {
    MetaHttpResponse::forbidden("Not Supported")
}

#[cfg(not(feature = "enterprise"))]
#[utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/rca/runs",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "ListIncidentRcaRuns",
    summary = "List the analysis runs of an incident",
    description = "Returns the incident's analysis runs, newest first. This endpoint is only available with enterprise features enabled.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("incident_id" = String, Path, description = "Incident ID"),
        ListRcaRunsQuery,
    ),
    responses(
        (status = 403, description = "Not supported without enterprise features", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": true, "description": "List past incident RCA runs", "category": "alerts"}))
    )
)]
pub async fn list_incident_rca_runs(_path: Path<(String, String)>) -> Response {
    MetaHttpResponse::forbidden("Not Supported")
}

#[cfg(not(feature = "enterprise"))]
#[utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/rca/runs/{run_id}",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "GetIncidentRcaRun",
    summary = "Get one analysis run of an incident",
    description = "Returns one analysis run of the incident. This endpoint is only available with enterprise features enabled.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("incident_id" = String, Path, description = "Incident ID"),
        ("run_id" = String, Path, description = "Run ID"),
    ),
    responses(
        (status = 403, description = "Not supported without enterprise features", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false})),
    )
)]
pub async fn get_incident_rca_run(_path: Path<(String, String, String)>) -> Response {
    MetaHttpResponse::forbidden("Not Supported")
}

#[cfg(not(feature = "enterprise"))]
#[utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/rca/runs/{run_id}/thread",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "GetIncidentRcaThread",
    summary = "Get the investigation thread of an analysis run",
    description = "Returns the investigation thread of one analysis run. This endpoint is only available with enterprise features enabled.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("incident_id" = String, Path, description = "Incident ID"),
        ("run_id" = String, Path, description = "Run ID"),
        RcaThreadQuery,
    ),
    responses(
        (status = 403, description = "Not supported without enterprise features", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false})),
    )
)]
pub async fn get_incident_rca_thread(_path: Path<(String, String, String)>) -> Response {
    MetaHttpResponse::forbidden("Not Supported")
}

#[cfg(not(feature = "enterprise"))]
#[utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/rca/runs/{run_id}/summary",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "GetIncidentRcaSummary",
    summary = "Get the verdict, hypotheses and evidence of an analysis run",
    description = "Returns the summary of one analysis run. This endpoint is only available with enterprise features enabled.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("incident_id" = String, Path, description = "Incident ID"),
        ("run_id" = String, Path, description = "Run ID"),
        RcaThreadQuery,
    ),
    responses(
        (status = 403, description = "Not supported without enterprise features", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false})),
    )
)]
pub async fn get_incident_rca_summary(_path: Path<(String, String, String)>) -> Response {
    MetaHttpResponse::forbidden("Not Supported")
}

#[cfg(not(feature = "enterprise"))]
#[utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/rca/runs/{run_id}/steer",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "SteerIncidentRcaRun",
    summary = "Send a message to a live analysis run",
    description = "Sends a responder message to a live analysis run. This endpoint is only available with enterprise features enabled.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("incident_id" = String, Path, description = "Incident ID"),
        ("run_id" = String, Path, description = "Run ID"),
    ),
    request_body(content = SteerRequestBody, description = "The message", content_type = "application/json"),
    responses(
        (status = 403, description = "Not supported without enterprise features", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false})),
    )
)]
pub async fn steer_incident_rca_run(
    _path: Path<(String, String, String)>,
    _headers: Headers<UserEmail>,
) -> Response {
    MetaHttpResponse::forbidden("Steering an analysis is only available in enterprise")
}

#[cfg(not(feature = "enterprise"))]
#[utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/rca/runs/{run_id}/steering",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "GetIncidentRcaSteering",
    summary = "Get the responder messages and the open question of an analysis run",
    description = "Returns the steering state of one analysis run. This endpoint is only available with enterprise features enabled.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("incident_id" = String, Path, description = "Incident ID"),
        ("run_id" = String, Path, description = "Run ID"),
    ),
    responses(
        (status = 403, description = "Not supported without enterprise features", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false})),
    )
)]
pub async fn get_incident_rca_steering(
    _path: Path<(String, String, String)>,
    _headers: Headers<UserEmail>,
) -> Response {
    MetaHttpResponse::forbidden("Steering an analysis is only available in enterprise")
}

#[cfg(not(feature = "enterprise"))]
#[utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/rca/live_stream",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "GetIncidentRcaLiveStream",
    summary = "Stream the changes of the incident's analysis",
    description = "Server-sent events of the incident's analysis. This endpoint is only available with enterprise features enabled.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("incident_id" = String, Path, description = "Incident ID"),
        RcaLiveStreamQuery,
    ),
    responses(
        (status = 403, description = "Not supported without enterprise features", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false})),
    )
)]
pub async fn get_incident_rca_live_stream(
    _path: Path<(String, String)>,
    _headers: Headers<UserEmail>,
) -> Response {
    MetaHttpResponse::forbidden("Not Supported")
}

#[cfg(not(feature = "enterprise"))]
#[utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/rca/runs/{run_id}/resume",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "ResumeIncidentRcaRun",
    summary = "Resume a failed or cancelled analysis run",
    description = "Starts a new analysis run that keeps the finished steps of a failed or cancelled run. This endpoint is only available with enterprise features enabled.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("incident_id" = String, Path, description = "Incident ID"),
        ("run_id" = String, Path, description = "Run ID of the failed or cancelled run"),
    ),
    responses(
        (status = 403, description = "Not supported without enterprise features", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false})),
    )
)]
pub async fn resume_incident_rca_run(
    _path: Path<(String, String, String)>,
    _headers: Headers<UserEmail>,
) -> Response {
    MetaHttpResponse::forbidden("Resuming an analysis is only available in enterprise")
}

#[cfg(feature = "enterprise")]
async fn project_timeline_events(
    org_id: &str,
    incident_id: &str,
    viewer: &str,
    events: &mut Vec<config::meta::alerts::incidents::IncidentEvent>,
    v2_enabled: bool,
) -> Result<bool, Response> {
    use config::meta::alerts::incidents::IncidentEventType;

    let has_move_history = project_move_events(org_id, incident_id, viewer, events).await?;
    let has_run_titles = events.iter().any(|event| {
        matches!(
            event.event_type,
            IncidentEventType::AutoResolveApplying { .. }
        )
    });
    if has_run_titles
        && !openobserve_core::autoresolve::incident::may_read_runs(org_id, viewer).await
    {
        for event in events.iter_mut() {
            if let IncidentEventType::AutoResolveApplying { title, .. } = &mut event.event_type {
                "Change".clone_into(title);
            }
        }
    }
    let before = events.len();
    if !v2_enabled {
        events.retain(|event| match &event.event_type {
            IncidentEventType::FieldChanged { .. }
            | IncidentEventType::TypeChanged { .. }
            | IncidentEventType::MissingFields { .. } => false,
            IncidentEventType::Unknown(raw) => !matches!(
                raw["type"].as_str(),
                Some("FieldChanged" | "TypeChanged" | "MissingFields")
            ),
            _ => true,
        });
    }
    let hidden_custom_fields = before != events.len();
    let has_watch_budget = project_watch_budgets(events, v2_enabled);
    let is_revision = |event: &config::meta::alerts::incidents::IncidentEvent| {
        matches!(
            event.event_type,
            IncidentEventType::CauseTheoryChanged { .. }
        ) || matches!(&event.event_type, IncidentEventType::Unknown(raw)
            if raw["type"] == "CauseTheoryChanged")
    };
    if !events.iter().any(is_revision) {
        // Toggling v2 changes the budget projection without advancing the sequence.
        return Ok(!has_move_history
            && !has_run_titles
            && !hidden_custom_fields
            && !has_watch_budget
            && seq_complete(events));
    }
    events.retain(|event| {
        !is_revision(event)
            || (v2_enabled
                && matches!(
                    event.event_type,
                    IncidentEventType::CauseTheoryChanged { .. }
                ))
    });
    if v2_enabled {
        let case = infra::table::incident_events::retain_visible_cause_theory_changes(
            org_id,
            incident_id,
            events,
        )
        .await
        .map_err(MetaHttpResponse::internal_error)?;
        security::guard_siem_case(org_id, viewer, "GET", case).await?;
    }
    // A flag or fence can change the projection without a seq increment.
    Ok(false)
}

#[cfg(feature = "enterprise")]
fn project_watch_budgets(
    events: &mut [config::meta::alerts::incidents::IncidentEvent],
    v2_enabled: bool,
) -> bool {
    use config::meta::alerts::incidents::IncidentEventType;

    let mut has_budget = false;
    for event in events {
        if let IncidentEventType::FixApplied {
            watch_cap,
            watch_limit,
            ..
        } = &mut event.event_type
            && (watch_cap.is_some() || watch_limit.is_some())
        {
            has_budget = true;
            if !v2_enabled {
                *watch_cap = None;
                *watch_limit = None;
            }
        }
    }
    has_budget
}

#[cfg(feature = "enterprise")]
async fn can_read_rca_history(
    org_id: &str,
    incident_id: &str,
    user_id: &str,
    headers: &axum::http::HeaderMap,
) -> bool {
    use security::rca_scope;

    let caller = rca_scope::rca_caller(org_id, user_id, headers).await;
    rca_scope::may_read_run_history(org_id, &caller, incident_id).await
        && rca_scope::record_history_response(org_id, &caller, true).await
}

#[cfg(feature = "enterprise")]
async fn project_move_events(
    org: &str,
    incident: &str,
    viewer: &str,
    events: &mut Vec<config::meta::alerts::incidents::IncidentEvent>,
) -> Result<bool, Response> {
    let mut ids: Vec<_> = events
        .iter()
        .flat_map(move_event_endpoints)
        .flatten()
        .collect();
    if ids.is_empty() {
        return Ok(false);
    }
    ids.push(incident);
    ids.sort_unstable();
    ids.dedup();
    let readable = super::incident_links::recheck_link_endpoints(org, viewer, &ids).await?;
    if !readable.contains(incident) {
        return Err(MetaHttpResponse::forbidden(security::case_refusal("GET")));
    }
    events.retain(|event| {
        move_event_endpoints(event)
            .into_iter()
            .flatten()
            .all(|id| readable.contains(id))
    });
    // Case visibility can change without an event sequence increment.
    Ok(true)
}

#[cfg(feature = "enterprise")]
fn move_event_endpoints(
    event: &config::meta::alerts::incidents::IncidentEvent,
) -> [Option<&str>; 2] {
    use config::meta::alerts::incidents::IncidentEventType;

    match &event.event_type {
        IncidentEventType::Merged { source, target, .. }
        | IncidentEventType::Unmerged { source, target, .. } => [Some(source), Some(target)],
        IncidentEventType::SplitFrom {
            from_incident_id, ..
        } => [Some(from_incident_id), None],
        IncidentEventType::Unknown(raw) => match raw["type"].as_str() {
            Some("Merged" | "Unmerged") => [
                raw["data"]["source"].as_str(),
                raw["data"]["target"].as_str(),
            ],
            Some("SplitFrom") => [raw["data"]["from_incident_id"].as_str(), None],
            _ => [None, None],
        },
        _ => [None, None],
    }
}

#[cfg(feature = "enterprise")]
async fn incident_rca_run_response(
    org: &str,
    incident: &str,
    mut run: config::meta::alerts::rca_runs::RcaRun,
) -> Response {
    if common::meta::incidents_v2::incidents_v2_enabled() {
        match infra::table::rca_run_grades::get(
            infra::db::get_orm_client_rw().await,
            org,
            incident,
            &run.run_id,
        )
        .await
        {
            Ok(grade) => run.grade = grade,
            Err(error) => return MetaHttpResponse::internal_error(error),
        }
    }
    MetaHttpResponse::json(run)
}

#[cfg(feature = "enterprise")]
fn strip_run_result_citations(result: &mut serde_json::Value) {
    use serde_json::Value;

    let Some(verdict) = result.get_mut("verdict") else {
        return;
    };
    if let Some(actions) = verdict
        .get_mut("proposed_actions")
        .and_then(Value::as_array_mut)
    {
        for action in actions.iter_mut().filter_map(Value::as_object_mut) {
            action.remove("evidence_ids");
        }
    }
    if let Some(step) = verdict.get_mut("next_step").and_then(Value::as_object_mut) {
        step.remove("evidence_ids");
    }
}

fn list_v2_refused(query: &ListIncidentsQuery, has_field_filters: bool) -> bool {
    use infra::table::alert_incidents::{ListSort, ListSortColumn};

    !common::meta::incidents_v2::incidents_v2_enabled()
        && (query.phase.is_some()
            || query.ai_outcome.is_some()
            || query.incident_type.is_some()
            || has_field_filters
            || query.view_counts
            || query
                .sort
                .as_deref()
                .and_then(|sort| ListSort::parse(sort.trim()))
                .is_some_and(|sort| {
                    matches!(
                        sort.column,
                        ListSortColumn::UpdatedAt
                            | ListSortColumn::ImpactStartAt
                            | ListSortColumn::NeedsResponse
                    )
                }))
}

fn parse_field_filter_queries(raw_query: Option<&str>) -> BTreeMap<String, Vec<String>> {
    let mut filters = BTreeMap::<String, Vec<String>>::new();
    for (name, value) in url::form_urlencoded::parse(raw_query.unwrap_or_default().as_bytes()) {
        if let Some(key) = name.strip_prefix("field.") {
            filters
                .entry(key.to_string())
                .or_default()
                .extend(value.split(',').map(str::to_owned));
        }
    }
    filters
}

#[cfg(feature = "enterprise")]
async fn resolve_list_custom_filters(
    org_id: &str,
    query: &mut infra::table::alert_incidents::ListPageQuery,
    field_queries: BTreeMap<String, Vec<String>>,
) -> Result<(), Response> {
    use infra::table::{incident_field_defs, incident_types};

    if query.type_ids.is_empty() && field_queries.is_empty() {
        return Ok(());
    }
    let db = infra::db::get_orm_client_rw().await;
    if !query.type_ids.is_empty()
        && let Some(default) = incident_types::get_default(db, org_id)
            .await
            .map_err(MetaHttpResponse::internal_error)?
    {
        for id in &mut query.type_ids {
            if *id == default.id {
                *id = "default".to_string();
            }
        }
    }
    if field_queries.is_empty() {
        return Ok(());
    }
    let definitions = incident_field_defs::list(db, org_id)
        .await
        .map_err(MetaHttpResponse::internal_error)?;
    query.field_filters = field_queries
        .into_iter()
        .map(|(key, values)| list_field_filter(&definitions, &key, values))
        .collect::<Result<_, _>>()
        .map_err(MetaHttpResponse::bad_request)?;
    Ok(())
}

#[cfg(any(feature = "enterprise", test))]
fn list_field_filter(
    definitions: &[config::meta::alerts::incident_custom_fields::FieldDef],
    key: &str,
    values: Vec<String>,
) -> Result<infra::table::alert_incidents::ListFieldFilter, String> {
    use config::meta::alerts::incident_custom_fields::FieldKind;
    use infra::table::alert_incidents::{ListFieldFilter, ListFieldValues};

    let definition = definitions
        .iter()
        .find(|definition| definition.key == key)
        .ok_or_else(|| format!("unknown incident field `{key}`"))?;
    let values = match definition.kind {
        FieldKind::Number => ListFieldValues::Number(
            values
                .iter()
                .map(|value| {
                    value
                        .trim()
                        .parse::<f64>()
                        .ok()
                        .filter(|number| number.is_finite())
                        .ok_or_else(|| format!("field `{key}` requires a number"))
                })
                .collect::<Result<_, _>>()?,
        ),
        FieldKind::MultiSelect => ListFieldValues::MultiSelect(values),
        FieldKind::SingleSelect | FieldKind::Text | FieldKind::Link => {
            ListFieldValues::Text(values)
        }
    };
    Ok(ListFieldFilter {
        field_id: definition.id.clone(),
        values,
    })
}

#[cfg(feature = "enterprise")]
async fn list_caller_teams(
    org: &str,
    caller: &str,
    query: &ListIncidentsQuery,
    page_query: &mut infra::table::alert_incidents::ListPageQuery,
) -> Result<Vec<String>, infra::errors::Error> {
    let mine = page_query
        .owner_team_ids
        .as_mut()
        .filter(|teams| teams.iter().any(|team| team == "mine"));
    if mine.is_none() && !query.view_counts {
        return Ok(Vec::new());
    }
    let caller_teams: Vec<_> = infra::table::oncall_teams::list_for_user(org, caller)
        .await?
        .into_iter()
        .map(|team| team.id)
        .collect();
    if let Some(teams) = mine {
        teams.retain(|team| team != "mine");
        teams.extend(caller_teams.iter().cloned());
    }
    Ok(caller_teams)
}

#[cfg(feature = "enterprise")]
async fn list_page_merges(
    org: &str,
    incidents: &[Incident],
    page_query: &infra::table::alert_incidents::ListPageQuery,
) -> Result<(Vec<IncidentLink>, Vec<Incident>), sea_orm::DbErr> {
    if incidents.is_empty() || !common::meta::incidents_v2::incidents_v2_enabled() {
        return Ok((Vec::new(), Vec::new()));
    }
    let db = infra::db::get_orm_client_rw().await;
    let page_ids: Vec<_> = incidents
        .iter()
        .map(|incident| incident.id.as_str())
        .collect();
    let sources = openobserve_core::alerts::incidents::list_merged_sources(
        db,
        org,
        &page_ids,
        page_query.cases,
        page_query.limit,
    )
    .await?;
    let source_ids: Vec<_> = sources
        .iter()
        .map(|incident| incident.id.as_str())
        .collect();
    let links =
        infra::table::incident_links::list_confirmed_merges(db, org, &page_ids, &source_ids)
            .await?;
    Ok((links, sources))
}

fn list_page_query(
    query: &ListIncidentsQuery,
    caller: &str,
) -> Result<infra::table::alert_incidents::ListPageQuery, String> {
    use infra::table::alert_incidents::{
        ArchiveFilter, ListAiOutcome, ListCursor, ListPageQuery, ListPhase, ListSort,
    };

    let mut statuses = Vec::new();
    for status in comma_list(query.status.as_deref()) {
        match status.as_str() {
            "active" => statuses.extend(["open".to_string(), "acknowledged".to_string()]),
            "open" | "acknowledged" | "resolved" => statuses.push(status),
            _ => return Err(format!("unknown status `{status}`")),
        }
    }
    let severities: Vec<String> = comma_list(query.severity.as_deref())
        .into_iter()
        .map(|severity| severity.to_uppercase())
        .collect();
    if let Some(bad) = severities
        .iter()
        .find(|severity| !matches!(severity.as_str(), "P1" | "P2" | "P3" | "P4"))
    {
        return Err(format!("unknown severity `{bad}`"));
    }
    let phases = comma_list(query.phase.as_deref())
        .into_iter()
        .map(|phase| ListPhase::parse(&phase).ok_or_else(|| format!("unknown phase `{phase}`")))
        .collect::<Result<_, _>>()?;
    let ai_outcomes = comma_list(query.ai_outcome.as_deref())
        .into_iter()
        .map(|outcome| {
            ListAiOutcome::parse(&outcome).ok_or_else(|| format!("unknown ai_outcome `{outcome}`"))
        })
        .collect::<Result<_, _>>()?;
    let teams = comma_list(query.owner_team.as_deref());
    if let (Some(start), Some(end)) = (query.start_time, query.end_time)
        && start > end
    {
        return Err("start_time must not be after end_time".to_string());
    }
    let sort = match query.sort.as_deref().map(str::trim) {
        None | Some("") => ListSort::default(),
        Some(sort) => ListSort::parse(sort).ok_or_else(|| format!("unknown sort `{sort}`"))?,
    };
    let after = match query.cursor.as_deref().map(str::trim) {
        None | Some("") => None,
        Some(raw) => {
            let cursor = ListCursor::decode(raw).ok_or("invalid cursor")?;
            if cursor.sort != sort.as_param() {
                return Err("the cursor belongs to another sort".to_string());
            }
            Some(cursor)
        }
    };
    let archived = if common::meta::incidents_v2::incidents_v2_enabled() {
        match query.archived.as_deref() {
            None => ArchiveFilter::Exclude,
            Some("only") => ArchiveFilter::Only,
            Some("include") => ArchiveFilter::Include,
            Some(_) => return Err("archived must be `only` or `include`".to_owned()),
        }
    } else {
        ArchiveFilter::Exclude
    };
    Ok(ListPageQuery {
        archived,
        review_state: query.review_state,
        statuses,
        severities,
        phases,
        ai_outcomes,
        assigned_to: list_assignees(query.assigned_to.as_deref(), caller)?,
        owner_team_ids: (!teams.is_empty()).then_some(teams),
        type_ids: comma_list(query.incident_type.as_deref()),
        start_time: query.start_time,
        end_time: query.end_time,
        sort,
        after,
        offset: query.offset,
        // Clamped, not refused: callers written before the cap still send larger pages.
        limit: query.limit.clamp(1, MAX_LIST_LIMIT),
        ..Default::default()
    })
}

fn list_assignees(
    raw: Option<&str>,
    caller: &str,
) -> Result<Vec<infra::table::alert_incidents::ListAssignee>, String> {
    use infra::table::alert_incidents::ListAssignee;

    let assignees = comma_list(raw);
    if assignees.len() > 20 {
        return Err("assigned_to accepts at most 20 values".to_string());
    }
    assignees
        .into_iter()
        .map(|assignee| match assignee.as_str() {
            "me" => Ok(ListAssignee::User(caller.to_string())),
            "none" => Ok(ListAssignee::Unassigned),
            email if email.chars().count() <= 256 => Ok(ListAssignee::User(assignee)),
            _ => Err("assigned_to accepts at most 256 characters per value".to_string()),
        })
        .collect()
}

fn comma_list(raw: Option<&str>) -> Vec<String> {
    raw.into_iter()
        .flat_map(|raw| raw.split(','))
        .map(str::trim)
        .filter(|item| !item.is_empty())
        .map(str::to_string)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(feature = "enterprise")]
    const CAPTURE_END_US: i64 = 1_784_600_000_000_000;

    #[cfg(feature = "enterprise")]
    struct RcaNumberFixture {
        org: String,
        incident: String,
        viewer: String,
    }

    #[cfg(feature = "enterprise")]
    impl RcaNumberFixture {
        async fn new() -> Option<Self> {
            if config::get_config().common.meta_store != "postgres" {
                return None;
            }
            security::tests::meta_store().await;
            let org = steering_org("gaps_b5_rca_number");
            let db = infra::db::get_orm_client_rw().await;
            steering_incident(db, &org, "incident", None).await;
            let incident = sid(&org, "incident");
            let viewer = format!("{org}@example.test");
            Some(Self {
                org,
                incident,
                viewer,
            })
        }

        async fn start(&self) -> String {
            use config::meta::alerts::rca_runs::{RunMode, RunSubjectType, RunTrigger};
            use infra::table::rca_runs::{self, NewRun, StartGuards, StartResult};

            let started = rca_runs::start_run(
                NewRun {
                    run_id: rca_runs::new_run_id(),
                    org_id: self.org.clone(),
                    subject_type: RunSubjectType::Incident,
                    subject_id: self.incident.clone(),
                    incident_id: Some(self.incident.clone()),
                    trigger: RunTrigger::Manual,
                    mode: RunMode::Fresh,
                    started_by: self.viewer.clone(),
                    guidance: None,
                    oncall_subjects: None,
                    context_used: Some(serde_json::json!({"history_read": true})),
                    recipients: Vec::new(),
                    page_key: None,
                },
                StartGuards {
                    now_us: config::utils::time::now_micros(),
                    rca_timeout_secs: 600,
                    cooldown_us: None,
                    history_limit: 10,
                    latest_run_id: None,
                    first_run: false,
                },
                None,
                None,
            )
            .await
            .unwrap();
            let StartResult::Started { run_id, .. } = started else {
                panic!("expected run to start: {started:?}");
            };
            run_id
        }

        async fn detail(&self, run_id: &str) -> (axum::http::StatusCode, serde_json::Value) {
            status_and_body(
                get_incident_rca_run(
                    Path((self.org.clone(), self.incident.clone(), run_id.to_owned())),
                    Headers(UserEmail {
                        user_id: self.viewer.clone(),
                    }),
                    axum::http::HeaderMap::new(),
                )
                .await,
            )
            .await
        }

        async fn list(&self) -> config::meta::alerts::rca_runs::ListRcaRunsResponse {
            let (status, body) = status_and_body(
                list_incident_rca_runs(
                    Path((self.org.clone(), self.incident.clone())),
                    Headers(UserEmail {
                        user_id: self.viewer.clone(),
                    }),
                    Query(ListRcaRunsQuery {
                        limit: None,
                        before: None,
                    }),
                    axum::http::HeaderMap::new(),
                )
                .await,
            )
            .await;
            assert_eq!(status, axum::http::StatusCode::OK, "{body}");
            serde_json::from_value(body).unwrap()
        }
    }

    #[test]
    fn test_default_limit() {
        assert_eq!(default_limit(), 50);
    }

    #[test]
    fn a_page_larger_than_i64_is_clamped_for_the_sql_binder() {
        let max = i64::MAX as u64;
        assert_eq!(bounded_page(50, 0), (50, 0));
        assert_eq!(bounded_page(max + 1, u64::MAX), (max, max));
    }

    fn payload(body: serde_json::Value) -> Result<UpdatePayload, serde_json::Error> {
        serde_json::from_value(body)
    }

    #[test]
    fn the_v2_variants_parse_one_field_each_and_need_their_field_present() {
        use config::meta::alerts::incident_fields::CustomerImpact;

        assert!(matches!(
            payload(serde_json::json!({"owner_team_id": null})).unwrap(),
            UpdatePayload::OwnerTeam {
                owner_team_id: None
            }
        ));
        assert!(
            payload(serde_json::json!({})).is_err(),
            "no field clears nothing"
        );
        assert!(matches!(
            payload(serde_json::json!({"impact_start_at": 5})).unwrap(),
            UpdatePayload::ImpactWindow {
                impact_start_at: 5,
                impact_end_at: None
            }
        ));
        assert!(matches!(
            payload(serde_json::json!({"customer_impact": "none"})).unwrap(),
            UpdatePayload::CustomerImpact {
                customer_impact: CustomerImpact::None
            }
        ));
        assert!(payload(serde_json::json!({"customer_impact": "maybe"})).is_err());
        assert!(payload(serde_json::json!({"owner_team_id": "t", "title": "x"})).is_err());
        assert!(
            payload(serde_json::json!({"comms_owner": ""}))
                .unwrap()
                .is_v2_field()
        );
        assert!(
            !payload(serde_json::json!({"title": "x"}))
                .unwrap()
                .is_v2_field()
        );
    }

    #[test]
    fn an_impact_window_starts_at_or_before_its_end() {
        assert!(impact_window(10, Some(10)).is_ok());
        assert!(impact_window(10, None).is_ok());
        assert_eq!(
            impact_window(20, Some(10)).unwrap_err(),
            "impact_start_at must not be after impact_end_at"
        );
        assert!(impact_window(0, None).is_err());
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn only_a_person_edits_the_v2_fields_and_only_while_v2_is_on() {
        use axum::http::{HeaderMap, StatusCode};
        use config::utils::delegation::{
            SCOPE_ASSISTANT, SCOPE_AUTORESOLVE, SCOPE_SLACK_ACTION, SCOPE_TEAMS_ACTION,
        };

        let actor = "ops@example.com";
        let headers = HeaderMap::new();
        let caller_of = |delegated: Option<&DelegatedCaller>| {
            crate::request::alerts::ack::caller_of("acme", actor, delegated, &headers)
        };
        let person = caller_of(None);
        assert_eq!(
            refuse_v2_field(false, &person).unwrap().status(),
            StatusCode::CONFLICT
        );
        assert!(refuse_v2_field(true, &person).is_none());
        for scope in [
            SCOPE_SLACK_ACTION,
            SCOPE_TEAMS_ACTION,
            SCOPE_ASSISTANT,
            SCOPE_AUTORESOLVE,
        ] {
            let delegated = incident_delegate("acme", scope);
            let caller = caller_of(Some(&delegated.0));
            let refused = refuse_v2_field(true, &caller).map(|response| response.status());
            assert_eq!(
                refused,
                (!matches!(scope, SCOPE_SLACK_ACTION | SCOPE_TEAMS_ACTION))
                    .then_some(StatusCode::FORBIDDEN),
                "{scope}"
            );
        }
    }

    #[cfg(feature = "enterprise")]
    fn incident_delegate(org: &str, scope: &str) -> axum::Extension<DelegatedCaller> {
        axum::Extension(DelegatedCaller {
            link_id: "link".into(),
            installation_id: "install".into(),
            org: org.into(),
            jti: "token".into(),
            scope: scope.into(),
        })
    }

    fn list_query(params: serde_json::Value) -> ListIncidentsQuery {
        serde_json::from_value(params).unwrap()
    }

    #[test]
    fn custom_field_filters_preserve_exact_decoded_values() {
        let filters = parse_field_filter_queries(Some(
            "type=default&field.region=a%25,b&field.region=%20c&field.notes=two+words",
        ));
        assert_eq!(filters["region"], ["a%", "b", " c"]);
        assert_eq!(filters["notes"], ["two words"]);
        assert!(!filters.contains_key("type"));
        let page = list_page_query(
            &list_query(serde_json::json!({"type": "default,custom"})),
            "user",
        )
        .unwrap();
        assert_eq!(page.type_ids, ["default", "custom"]);
    }

    #[test]
    fn custom_field_filter_uses_the_definition_kind() {
        use config::meta::alerts::incident_custom_fields::{FieldDef, FieldKind, RequiredAt};
        use infra::table::alert_incidents::ListFieldValues;

        let definition = FieldDef {
            id: "weight-id".into(),
            key: "weight".into(),
            label: "Weight".into(),
            kind: FieldKind::Number,
            options: vec![],
            required_at: RequiredAt::Never,
            export_to_stream: false,
            position: 0,
            archived_at: None,
        };
        let definitions = [definition];
        let filter = list_field_filter(&definitions, "weight", vec!["2.0".into()]).unwrap();
        assert!(matches!(filter.values, ListFieldValues::Number(values) if values == [2.0]));
        assert!(list_field_filter(&definitions, "weight", vec!["NaN".into()]).is_err());
    }

    async fn list_response(org: &str, user: &str, query: &str) -> Response {
        use axum::{Router, body::Body, http::Request, routing::get};
        use tower::ServiceExt;

        Router::new()
            .route("/api/v2/{org}/alerts/incidents", get(list_incidents))
            .oneshot(
                Request::builder()
                    .uri(format!("/api/v2/{org}/alerts/incidents?{query}"))
                    .header("user_id", user)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn gaps_b1_v2_list_parameters_return_conflict_while_disabled() {
        let requests = async {
            for query in [
                "phase=open",
                "ai_outcome=none",
                "view_counts=true",
                "sort=updated_at",
                "sort=impact_start_at:asc",
                "sort=needs_response",
            ] {
                let response = list_response("org", "ops@example.com", query).await;
                assert_eq!(
                    response.status(),
                    axum::http::StatusCode::CONFLICT,
                    "{query}"
                );
                let body = axum::body::to_bytes(response.into_body(), usize::MAX)
                    .await
                    .unwrap();
                let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
                assert_eq!(body["message"], "Incidents v2 is off on this deployment");
            }
        };
        #[cfg(feature = "enterprise")]
        o2_enterprise::enterprise::common::config::with_incidents_v2(false, requests).await;
        #[cfg(not(feature = "enterprise"))]
        requests.await;
    }

    #[cfg(feature = "enterprise")]
    mod list_regressions {
        use std::collections::BTreeSet;

        use axum::http::StatusCode;
        use infra::table::{alert_incidents, oncall_teams};
        use o2_enterprise::enterprise::common::config::with_incidents_v2;
        use serde_json::{Value, json};

        use super::{list_response, status_and_body};
        use crate::request::security::tests::{grant, meta_store};

        async fn postgres_org() -> Option<String> {
            if config::get_config().common.meta_store != "postgres" {
                eprintln!("skipped: set ZO_META_STORE=postgres for incident list DB tests");
                return None;
            }
            meta_store().await;
            Some(format!("list_{}", config::ider::uuid()))
        }

        async fn ids(org: &str, caller: &str, query: &str) -> BTreeSet<String> {
            let (status, body) = status_and_body(list_response(org, caller, query).await).await;
            assert_eq!(status, StatusCode::OK, "{body}");
            body["incidents"]
                .as_array()
                .unwrap()
                .iter()
                .map(|row| row["id"].as_str().unwrap().to_owned())
                .collect()
        }

        #[tokio::test]
        async fn gaps_b1_list_matches_multiple_teams_and_expands_mine() {
            let Some(org) = postgres_org().await else {
                return;
            };
            let caller = format!("ops-{org}@example.com");
            let other = format!("other-{org}@example.com");
            grant(&caller, &[]);
            grant(&other, &[]);
            let mut teams = Vec::new();
            let mut incidents = Vec::new();
            for name in ["Edge", "Storage", "Database"] {
                let team = oncall_teams::create(&org, name, "UTC", None).await.unwrap();
                let row = alert_incidents::create(&org, "P2", json!({}), "AlertId", 1, None)
                    .await
                    .unwrap();
                assert!(
                    alert_incidents::set_owner_team_if_unset(&org, &row.id, &team.id)
                        .await
                        .unwrap()
                );
                teams.push(team.id);
                incidents.push(row.id);
            }
            for team in &teams[..2] {
                oncall_teams::add_member(team, &caller).await.unwrap();
            }
            with_incidents_v2(false, async {
                assert_eq!(
                    ids(
                        &org,
                        &caller,
                        &format!("owner_team={},{}", teams[0], teams[2])
                    )
                    .await,
                    BTreeSet::from([incidents[0].clone(), incidents[2].clone()])
                );
                assert_eq!(
                    ids(&org, &caller, "owner_team=mine").await,
                    BTreeSet::from([incidents[0].clone(), incidents[1].clone()])
                );
                assert!(ids(&org, &other, "owner_team=mine").await.is_empty());
            })
            .await;

            let query = format!("owner_team={}&view_counts=true", teams[2]);
            let (status, body) = with_incidents_v2(true, async {
                status_and_body(list_response(&org, &caller, &query).await).await
            })
            .await;
            assert_eq!(status, StatusCode::OK, "{body}");
            assert_eq!(body["total"], 1);
            assert_eq!(
                body["view_counts"],
                json!({"needs_response": 3, "assigned_to_me": 0, "my_team": 2, "all": 3, "archived": 0})
            );
        }

        #[tokio::test]
        async fn gaps_b1_list_matches_any_assignee_me_and_unassigned() {
            let Some(org) = postgres_org().await else {
                return;
            };
            let caller = format!("ops-{org}@example.com");
            grant(&caller, &[]);
            let mut incidents = Vec::new();
            for assignee in [Some(caller.as_str()), Some("other@example.com"), None] {
                let row = alert_incidents::create(&org, "P3", json!({}), "AlertId", 1, None)
                    .await
                    .unwrap();
                alert_incidents::update_assigned_to(&org, &row.id, assignee)
                    .await
                    .unwrap();
                incidents.push(row.id);
            }
            with_incidents_v2(false, async {
                for (query, index) in [
                    ("assigned_to=me", 0),
                    ("assigned_to=%20other%40example.com%20", 1),
                    ("assigned_to=none", 2),
                ] {
                    assert_eq!(
                        ids(&org, &caller, query).await,
                        BTreeSet::from([incidents[index].clone()])
                    );
                }
                assert_eq!(
                    ids(&org, &caller, "assigned_to=me,none,other%40example.com").await,
                    incidents.into_iter().collect::<BTreeSet<_>>()
                );
            })
            .await;
        }

        #[tokio::test]
        async fn gaps_b1_list_omits_view_counts_when_rca_history_is_refused() {
            let (status, body) = with_incidents_v2(true, async {
                status_and_body(
                    list_response(
                        "org",
                        "o2-sre-agent.org-org@openobserve.internal",
                        "view_counts=true",
                    )
                    .await,
                )
                .await
            })
            .await;
            assert_eq!(status, StatusCode::OK, "{body}");
            assert_eq!(body["incidents"], json!([]));
            assert!(body.get("view_counts").is_none());
        }

        #[tokio::test]
        async fn gaps_b1_list_rejects_unknown_values_and_invalid_sort_directions() {
            with_incidents_v2(true, async {
                let values = vec!["me"; 21].join(",");
                let too_many_assignees = format!("assigned_to={values}");
                let long_email = format!("assigned_to={}%40example.com", "a".repeat(257));
                for query in [
                    "phase=invalid",
                    "ai_outcome=invalid",
                    "sort=needs_response:desc",
                    &too_many_assignees,
                    &long_email,
                ] {
                    let (status, body): (_, Value) =
                        status_and_body(list_response("org", "ops@example.com", query).await).await;
                    assert_eq!(status, StatusCode::BAD_REQUEST, "{query}: {body}");
                }
            })
            .await;
        }
    }

    #[test]
    fn test_list_incidents_query_defaults() {
        let query = list_query(serde_json::json!({}));
        assert_eq!(query.limit, 50);
        assert_eq!(query.offset, 0);
        assert!(query.status.is_none());
        let page = list_page_query(&query, "me@acme.io").unwrap();
        assert_eq!(page.sort.as_param(), "last_alert_at:desc");
        assert!(page.statuses.is_empty() && page.severities.is_empty());
    }

    #[test]
    fn list_filters_parse_into_the_sql_query() {
        let query = list_query(serde_json::json!({
            "status": "active,resolved",
            "severity": "p1, P3",
            "assigned_to": "me",
            "start_time": 10,
            "end_time": 20,
            "sort": "title:asc",
            "limit": 200,
            "offset": 4,
            "owner_team": " team-9 ",
        }));
        let page = list_page_query(&query, "me@acme.io").unwrap();
        assert_eq!(page.statuses, ["open", "acknowledged", "resolved"]);
        assert_eq!(page.severities, ["P1", "P3"]);
        assert!(matches!(
            page.assigned_to.as_slice(),
            [infra::table::alert_incidents::ListAssignee::User(user)] if user == "me@acme.io"
        ));
        assert_eq!((page.start_time, page.end_time), (Some(10), Some(20)));
        assert_eq!(page.sort.as_param(), "title:asc");
        assert_eq!((page.limit, page.offset), (200, 4));
        assert_eq!(page.owner_team_ids.unwrap(), ["team-9"]);
    }

    #[test]
    fn list_clamps_the_page_size_instead_of_refusing_it() {
        let limit = |n: u64| {
            list_page_query(&list_query(serde_json::json!({"limit": n})), "me@acme.io")
                .unwrap()
                .limit
        };
        assert_eq!((limit(1000), limit(201), limit(0)), (200, 200, 1));
    }

    #[test]
    fn list_refuses_what_it_cannot_serve() {
        use infra::table::alert_incidents::{ListCursor, SortKey};

        let refused = |params: serde_json::Value| {
            list_page_query(&list_query(params), "me@acme.io").unwrap_err()
        };
        refused(serde_json::json!({"status": "closed"}));
        refused(serde_json::json!({"severity": "P5"}));
        refused(serde_json::json!({"start_time": 2, "end_time": 1}));
        refused(serde_json::json!({"sort": "phase:desc"}));
        refused(serde_json::json!({"cursor": "garbage"}));
        let cursor = ListCursor {
            sort: "last_alert_at:desc".into(),
            key: SortKey::Int(5),
            id: "x".into(),
        }
        .encode();
        assert_eq!(
            refused(serde_json::json!({"cursor": cursor, "sort": "last_alert_at:asc"})),
            "the cursor belongs to another sort"
        );
        let same = list_query(serde_json::json!({"cursor": cursor}));
        assert!(
            list_page_query(&same, "me@acme.io")
                .unwrap()
                .after
                .is_some()
        );
    }

    #[test]
    fn test_list_incidents_response_structure() {
        let response = ListIncidentsResponse {
            incidents: vec![],
            counts_by_severity: [1, 0, 2, 0].into(),
            total: 0,
            next_cursor: None,
            view_counts: None,
            merge_links: Vec::new(),
            merged_sources: Vec::new(),
        };
        let json = serde_json::to_value(&response).unwrap();
        assert_eq!(
            json["counts_by_severity"],
            serde_json::json!({"P1": 1, "P2": 0, "P3": 2, "P4": 0})
        );
        assert_eq!(json["next_cursor"], serde_json::Value::Null);
        assert!(json.get("view_counts").is_none());
        assert!(json.get("merge_links").is_none());
        assert!(json.get("merged_sources").is_none());
    }

    #[test]
    fn test_list_incidents_response_with_data() {
        let incident = config::meta::alerts::incidents::Incident {
            id: "test-id".to_string(),
            org_id: "default".to_string(),
            number: None,
            incident_type_id: None,
            incident_type: None,
            fields: None,
            status: config::meta::alerts::incidents::IncidentStatus::Open,
            severity: config::meta::alerts::incidents::IncidentSeverity::P1,
            topology_context: None,
            first_alert_at: 1000,
            last_alert_at: 2000,
            resolved_at: None,
            archived_at: None,
            archived_by: None,
            alert_count: 5,
            title: Some("Test Incident".to_string()),
            assigned_to: None,
            acknowledged_by: None,
            acknowledged_at: None,
            created_at: 1000,
            updated_at: 2000,
            group_values: serde_json::Value::Object(Default::default()),
            key_type: config::meta::alerts::incidents::KeyType::default(),
            muted_by_downtime_id: None,
            rca: None,
            rca_off_reason: None,
            alert_groups: None,
            historical: false,
            group_values_display: None,
            last_detection_at: None,
            owner_team_id: None,
            comms_owner: None,
            impact_start_at: None,
            impact_end_at: None,
            customer_impact: None,
            resolution_cause: None,
            cause_reviewed_by: None,
            cause_reviewed_at: None,
            phase: Default::default(),
            fix_applied_at: None,
            fix_applied_by: None,
            fix_attempt_id: None,
            not_recovering_at: None,
            recovery_due_at: None,
            mitigated_at: None,
            impact_headline: None,
            impact_source: None,
            declared_from: None,
            cause_line: None,
            security_case: false,
        };

        let response = ListIncidentsResponse {
            incidents: vec![incident],
            counts_by_severity: SeverityCounts::default(),
            total: 1,
            next_cursor: None,
            view_counts: None,
            merge_links: Vec::new(),
            merged_sources: Vec::new(),
        };
        assert_eq!(response.incidents.len(), 1);
        assert_eq!(response.total, 1);
        assert_eq!(response.incidents[0].id, "test-id");
        assert_eq!(response.incidents[0].alert_count, 5);
    }

    #[test]
    fn test_update_severity_enum() {
        assert_eq!(IncidentSeverity::P1.as_str(), "P1");
        assert_eq!(IncidentSeverity::P2.as_str(), "P2");
        assert_eq!(IncidentSeverity::P3.as_str(), "P3");
        assert_eq!(IncidentSeverity::P4.as_str(), "P4");
    }

    #[test]
    fn test_update_status_enum() {
        assert_eq!(IncidentStatus::Open.as_str(), "open");
        assert_eq!(IncidentStatus::Acknowledged.as_str(), "acknowledged");
        assert_eq!(IncidentStatus::Resolved.as_str(), "resolved");
    }

    #[test]
    fn test_update_payload_title_serialization() {
        let payload = UpdatePayload::Title {
            title: "New Incident Title".to_string(),
        };
        let json = serde_json::to_string(&payload).unwrap();
        assert!(json.contains("New Incident Title"));
        assert!(json.contains("title"));
    }

    #[test]
    fn test_update_payload_severity_serialization() {
        let payload = UpdatePayload::Severity {
            severity: IncidentSeverity::P1,
        };
        let json = serde_json::to_string(&payload).unwrap();
        assert!(json.contains("P1"));
        assert!(json.contains("severity"));
    }

    #[test]
    fn test_update_payload_status_serialization() {
        let payload = UpdatePayload::Status {
            status: IncidentStatus::Acknowledged,
            fields: None,
            verdict: None,
            reason: None,
            resolution_cause: None,
            from_suggestion: false,
            resolution_note: None,
            customer_impact: None,
            impact_start_at: None,
            impact_end_at: None,
        };
        let json = serde_json::to_string(&payload).unwrap();
        assert!(json.contains("acknowledged"));
        assert!(json.contains("status"));
    }

    #[test]
    fn custom_field_patches_require_v2_and_a_person() {
        for input in [
            serde_json::json!({"type_id": null}),
            serde_json::json!({"fields": [{"field_key": "region", "value": "west"}]}),
            serde_json::json!({"status": "resolved", "fields": []}),
        ] {
            let payload: UpdatePayload = serde_json::from_value(input.clone()).unwrap();
            assert!(payload.is_v2_field());
            assert!(payload.requires_human());
            assert_eq!(serde_json::to_value(payload).unwrap(), input);
        }
        assert!(payload(serde_json::json!({"fields": [{"field_key": "region"}]})).is_err());
        assert!(payload(serde_json::json!({"type_id": null, "fields": []})).is_err());
    }

    #[test]
    fn resolution_details_parse_as_v2_status_fields() {
        let payload: UpdatePayload = serde_json::from_value(serde_json::json!({
            "status": "resolved",
            "resolution_cause": "dependency_failure",
            "resolution_note": "Upstream timeouts",
            "customer_impact": "confirmed",
        }))
        .unwrap();
        assert!(payload.is_v2_field());
        assert!(matches!(
            payload,
            UpdatePayload::Status {
                status: IncidentStatus::Resolved,
                resolution_cause: Some(ResolutionCause::DependencyFailure),
                from_suggestion: false,
                resolution_note: Some(note),
                customer_impact: Some(CustomerImpact::Confirmed),
                ..
            } if note == "Upstream timeouts"
        ));
    }

    #[test]
    fn gaps_a_g4_status_impact_fields_require_incidents_v2_and_a_person() {
        use axum::http::StatusCode;

        for field in ["impact_start_at", "impact_end_at"] {
            for value in [serde_json::Value::Null, serde_json::json!(10)] {
                let mut body = serde_json::json!({"status": "resolved"});
                body[field] = value;
                let request = payload(body).unwrap();
                assert!(request.requires_human());
                assert!(request.off_response(true).is_none());
                assert_eq!(
                    request.off_response(false).unwrap().status(),
                    StatusCode::CONFLICT
                );
            }
        }
    }

    #[cfg(feature = "enterprise")]
    mod cancel_regressions {
        use axum::{extract::RawQuery, http::StatusCode};
        use config::{
            meta::{
                alerts::{
                    incidents::{IncidentEvent, IncidentEventType},
                    rca_runs::{RunMode, RunState, RunSubjectType, RunTrigger},
                },
                oncall::{SubjectRef, SubjectType},
            },
            utils::time::now_micros,
        };
        use infra::{
            race::Barriers,
            table::{
                alert_incidents, incident_events, rca_delivery_obligations,
                rca_delivery_obligations::{ObligationKind, ObligationState, Recipient},
                rca_runs::{self, NewRun, RunUpdate, StartGuards, StartResult},
            },
        };
        use o2_enterprise::enterprise::{ai::chat::registry, common::config::with_incidents_v2};
        use serde_json::json;

        use super::*;

        #[derive(Clone)]
        struct Fixture {
            org: String,
            incident: String,
            actor: String,
        }

        impl Fixture {
            async fn postgres() -> Option<Self> {
                if config::get_config().common.meta_store != "postgres" {
                    return None;
                }
                security::tests::meta_store().await;
                let org = steering_org("gaps_b5_cancel");
                let actor = format!("{org}@example.com");
                security::tests::grant(&actor, &[]);
                let incident = alert_incidents::create(&org, "P2", json!({}), "AlertId", 1, None)
                    .await
                    .unwrap();
                Some(Self {
                    org,
                    incident: incident.id,
                    actor,
                })
            }

            async fn start(&self) -> String {
                let run_id = rca_runs::new_run_id();
                let new = NewRun {
                    run_id: run_id.clone(),
                    org_id: self.org.clone(),
                    subject_type: RunSubjectType::Incident,
                    subject_id: self.incident.clone(),
                    incident_id: Some(self.incident.clone()),
                    trigger: RunTrigger::Manual,
                    mode: RunMode::Fresh,
                    started_by: self.actor.clone(),
                    guidance: None,
                    oncall_subjects: None,
                    context_used: Some(json!({"history_read": false})),
                    recipients: vec![Recipient {
                        response_id: format!("response-{run_id}"),
                        subject: SubjectRef::new(SubjectType::Incident, &self.incident, 1),
                        ladder_run: 1,
                    }],
                    page_key: None,
                };
                let result = rca_runs::start_run(
                    new,
                    StartGuards {
                        now_us: now_micros(),
                        rca_timeout_secs: 60,
                        cooldown_us: None,
                        history_limit: 10,
                        latest_run_id: None,
                        first_run: false,
                    },
                    Some(IncidentEvent::ai_analysis_begin()),
                    None,
                )
                .await
                .unwrap();
                assert!(matches!(result, StartResult::Started { .. }));
                run_id
            }

            async fn update(&self, run: &str, patch: RunUpdate) {
                assert!(rca_runs::update_run(&self.org, run, patch).await.unwrap());
            }

            async fn cancel(&self, query: Option<String>) -> Response {
                cancel_incident_rca(
                    Path((self.org.clone(), self.incident.clone())),
                    Headers(UserEmail {
                        user_id: self.actor.clone(),
                    }),
                    RawQuery(query),
                )
                .await
            }

            async fn row(&self) -> alert_incidents::Model {
                alert_incidents::get_rw(&self.org, &self.incident)
                    .await
                    .unwrap()
                    .unwrap()
            }

            async fn assert_conflict(response: Response) {
                let (status, body) = status_and_body(response).await;
                assert_eq!(status, StatusCode::CONFLICT);
                assert_eq!(
                    body,
                    json!({"code": "rca_run_changed", "message": "The selected analysis run is no longer current and live"})
                );
            }

            async fn cancel_events(&self) -> usize {
                incident_events::get_rw(&self.org, &self.incident)
                    .await
                    .unwrap()
                    .iter()
                    .filter(|event| {
                        matches!(
                            event.event_type,
                            IncidentEventType::AIAnalysisCancelled { .. }
                        )
                    })
                    .count()
            }
        }

        async fn wait_for_arrival(race: &Barriers, point: &'static str) {
            tokio::time::timeout(std::time::Duration::from_secs(10), async {
                while race.arrived(point) == 0 {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();
        }

        #[tokio::test]
        async fn gaps_b5_cancel_expected_run_race() {
            for point in [
                "rca_cancel.before_run_lookup",
                "rca_fence.before_incident_lock",
            ] {
                let Some(fixture) = Fixture::postgres().await else {
                    return;
                };
                let first = fixture.start().await;
                let race = Barriers::new();
                race.arm(point, 2);
                let cancel = {
                    let (fixture, race) = (fixture.clone(), race.clone());
                    let query = format!("expected_run_id={first}");
                    tokio::spawn(async move {
                        with_incidents_v2(true, race.run(fixture.cancel(Some(query)))).await
                    })
                };
                wait_for_arrival(&race, point).await;
                fixture
                    .update(
                        &first,
                        RunUpdate {
                            state: Some(RunState::Completed),
                            event: Some(IncidentEvent::ai_analysis_complete()),
                            now_us: now_micros(),
                            ..Default::default()
                        },
                    )
                    .await;
                let replacement = fixture.start().await;
                fixture
                    .update(
                        &replacement,
                        RunUpdate {
                            session_id: Some(replacement.clone()),
                            now_us: now_micros(),
                            ..Default::default()
                        },
                    )
                    .await;
                let active =
                    registry::register(&fixture.org, &replacement, "turn", &fixture.actor, None);
                let before = rca_delivery_obligations::for_run(&fixture.org, &replacement)
                    .await
                    .unwrap();
                assert_eq!(before.len(), 1);
                assert_eq!(before[0].state, ObligationState::Armed);
                race.wait(point).await;
                let response = cancel.await.unwrap();
                race.assert_all_met();
                Fixture::assert_conflict(response).await;
                let row = fixture.row().await;
                assert_eq!(row.rca_run_id.as_deref(), Some(replacement.as_str()));
                assert_eq!(row.rca_state.as_deref(), Some("running"));
                let run = rca_runs::get_rw(&fixture.org, &replacement)
                    .await
                    .unwrap()
                    .unwrap();
                assert_eq!(run.state, "running");
                assert_eq!(fixture.cancel_events().await, 0);
                assert_eq!(active.signal().reason(), None);
                assert_eq!(
                    rca_delivery_obligations::for_run(&fixture.org, &replacement)
                        .await
                        .unwrap(),
                    before
                );
            }
        }

        #[tokio::test]
        async fn gaps_b5_cancel_current() {
            let Some(fixture) = Fixture::postgres().await else {
                return;
            };
            with_incidents_v2(true, async {
                let run = fixture.start().await;
                fixture
                    .update(
                        &run,
                        RunUpdate {
                            state: Some(RunState::WaitingInput),
                            input_deadline_at: Some(Some(now_micros() + 60_000_000)),
                            pending_question_id: Some(Some("pending".to_owned())),
                            now_us: now_micros(),
                            ..Default::default()
                        },
                    )
                    .await;
                alert_incidents::update_status(&fixture.org, &fixture.incident, "resolved")
                    .await
                    .unwrap();
                let archived =
                    alert_incidents::archive(&fixture.org, &fixture.incident, &fixture.actor)
                        .await
                        .unwrap();
                let query = format!("expected_run_id={run}");
                for invalid in [
                    None,
                    Some("expected_run_id=%20".to_owned()),
                    Some("expected_run_id=%xx".to_owned()),
                    Some(format!("{query}&{query}")),
                ] {
                    assert_eq!(
                        fixture.cancel(invalid).await.status(),
                        StatusCode::BAD_REQUEST
                    );
                }
                let foreign = Fixture::postgres().await.unwrap().start().await;
                for wrong in [rca_runs::new_run_id(), foreign] {
                    let response = fixture
                        .cancel(Some(format!("expected_run_id={wrong}")))
                        .await;
                    Fixture::assert_conflict(response).await;
                }
                let (status, body) =
                    status_and_body(fixture.cancel(Some(query.clone())).await).await;
                assert_eq!(status, StatusCode::OK);
                assert_eq!(body, json!({"run_id": run, "cancelled": true}));
                let row = fixture.row().await;
                assert_eq!(row.archived_at, archived.archived_at);
                assert_eq!(row.status, "resolved");
                assert_eq!(row.rca_state.as_deref(), Some("cancelled"));
                let cancelled = rca_runs::get_rw(&fixture.org, &run).await.unwrap().unwrap();
                assert_eq!(cancelled.input_deadline_at, None);
                assert_eq!(cancelled.pending_question_id, None);
                let owed = rca_delivery_obligations::for_run(&fixture.org, &run)
                    .await
                    .unwrap();
                assert_eq!(owed.len(), 1);
                assert_eq!(owed[0].kind, Some(ObligationKind::NoVerdict));
                assert_ne!(owed[0].state, ObligationState::Armed);
                Fixture::assert_conflict(fixture.cancel(Some(query.clone())).await).await;
                assert_eq!(fixture.cancel_events().await, 1);

                alert_incidents::mark_security_case(&fixture.org, &fixture.incident)
                    .await
                    .unwrap();
                let (status, body) = status_and_body(fixture.cancel(Some(query)).await).await;
                assert_eq!(status, StatusCode::FORBIDDEN);
                assert!(body.get("run_id").is_none());
                assert_eq!(body["message"], security::case_refusal("PUT"));
            })
            .await;
        }

        #[tokio::test]
        async fn gaps_b5_cancel_case_promotion_after_guard() {
            let Some(fixture) = Fixture::postgres().await else {
                return;
            };
            let run = fixture.start().await;
            let race = Barriers::new();
            let point = "rca_fence.before_incident_lock";
            race.arm(point, 2);
            let query = format!("expected_run_id={run}");
            let cancel = {
                let (fixture, race) = (fixture.clone(), race.clone());
                tokio::spawn(async move {
                    with_incidents_v2(true, race.run(fixture.cancel(Some(query)))).await
                })
            };
            wait_for_arrival(&race, point).await;
            alert_incidents::mark_security_case(&fixture.org, &fixture.incident)
                .await
                .unwrap();
            race.wait(point).await;
            let (status, body) = status_and_body(cancel.await.unwrap()).await;
            race.assert_all_met();
            assert_eq!(status, StatusCode::CONFLICT);
            assert_eq!(body["message"], CaseChanged.to_string());
            assert!(body.get("run_id").is_none());
            assert_eq!(fixture.row().await.rca_state.as_deref(), Some("running"));
            assert_eq!(fixture.cancel_events().await, 0);
        }

        #[tokio::test]
        async fn gaps_b5_cancel_v2_off() {
            let Some(fixture) = Fixture::postgres().await else {
                return;
            };
            let run = fixture.start().await;
            with_incidents_v2(false, async {
                let (status, body) = status_and_body(fixture.cancel(None).await).await;
                assert_eq!(status, StatusCode::OK);
                assert_eq!(body, json!({"run_id": run, "cancelled": true}));
                assert_eq!(fixture.cancel(None).await.status(), StatusCode::BAD_REQUEST);
            })
            .await;
        }
    }

    #[cfg(feature = "enterprise")]
    mod patch_regressions {
        use axum::{
            Router,
            body::{Body, to_bytes},
            http::{Method, Request, StatusCode},
            routing::patch,
        };
        use config::meta::alerts::incidents::{IncidentEvent, IncidentEventType};
        use infra::table::{alert_incidents, entity::alert_incidents::Model, incident_events};
        use o2_enterprise::enterprise::common::config::with_incidents_v2;
        use serde_json::{Value, json};
        use tower::ServiceExt;

        use super::*;

        struct Fixture {
            org: String,
            id: String,
            actor: String,
        }

        impl Fixture {
            async fn new_on_postgres() -> Option<Self> {
                if config::get_config().common.meta_store != "postgres" {
                    return None;
                }
                Some(Self::new().await)
            }

            async fn new() -> Self {
                use crate::request::security::tests::{grant, meta_store};

                meta_store().await;
                let org = format!("patch_{}", config::ider::uuid());
                let actor = format!("ops-{org}@example.com");
                grant(&actor, &[]);
                let incident = alert_incidents::create(
                    &org,
                    "P2",
                    json!({}),
                    "AlertId",
                    1,
                    Some("Original title".to_owned()),
                )
                .await
                .unwrap();
                Self {
                    org,
                    id: incident.id,
                    actor,
                }
            }

            async fn patch(&self, body: Value) -> Response {
                self.patch_raw(&body.to_string()).await
            }

            async fn patch_raw(&self, body: &str) -> Response {
                let request = Request::builder()
                    .method(Method::PATCH)
                    .uri(format!(
                        "/api/v2/{}/alerts/incidents/{}/update",
                        self.org, self.id
                    ))
                    .header("user_id", self.actor.as_str())
                    .header("content-type", "application/json")
                    .body(Body::from(body.to_owned()))
                    .unwrap();
                Router::new()
                    .route(
                        "/api/v2/{org}/alerts/incidents/{incident}/update",
                        patch(update_incident),
                    )
                    .oneshot(request)
                    .await
                    .unwrap()
            }

            async fn row(&self) -> Model {
                alert_incidents::get_rw(&self.org, &self.id)
                    .await
                    .unwrap()
                    .unwrap()
            }

            async fn events(&self) -> Vec<IncidentEvent> {
                incident_events::get_rw(&self.org, &self.id).await.unwrap()
            }

            async fn set_impact_window(&self) {
                assert_eq!(
                    self.patch(json!({"impact_start_at": 10, "impact_end_at": 20}))
                        .await
                        .status(),
                    StatusCode::OK
                );
                assert!(
                    alert_incidents::set_impact_snapshot(
                        &self.org,
                        &self.id,
                        "Impact estimate",
                        alert_incidents::ImpactSource::Slo,
                    )
                    .await
                    .unwrap()
                );
            }
        }

        async fn assert_case_promotion_rejected(body: Value) {
            let fixture = Fixture::new().await;
            let before = fixture.row().await;
            let events = fixture.events().await;
            assert!(!before.security_case);
            let barriers = infra::race::Barriers::new();
            barriers.arm("incident_patch.after_case_guard", 2);
            barriers.arm("incident_patch.before_write", 2);
            let request = barriers.run(fixture.patch(body));
            let promote = async {
                barriers.wait("incident_patch.after_case_guard").await;
                alert_incidents::mark_security_case(&fixture.org, &fixture.id)
                    .await
                    .unwrap();
                let promoted = fixture.row().await;
                barriers.wait("incident_patch.before_write").await;
                promoted
            };
            let (response, promoted) = tokio::join!(request, promote);
            barriers.assert_all_met();
            assert_eq!(response.status(), StatusCode::CONFLICT);
            let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
            let body: Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(
                body["message"],
                "The incident became a security case; reload it and try again"
            );
            assert!(promoted.security_case);
            assert_eq!(fixture.row().await, promoted);
            assert_eq!(json!(fixture.events().await), json!(events));
        }

        #[tokio::test]
        async fn gaps_a_g2_title_patch_rejects_promotion_after_the_guard() {
            assert_case_promotion_rejected(json!({"title": "Replacement title"})).await;
        }

        #[tokio::test]
        async fn gaps_a_g2_resolve_patch_rejects_promotion_after_the_guard() {
            assert_case_promotion_rejected(json!({"status": "resolved"})).await;
        }

        #[tokio::test]
        async fn slack_reads_and_edits_ops_incidents_but_cannot_access_cases() {
            use config::utils::delegation::SCOPE_SLACK_ACTION;

            let Some(fixture) = Fixture::new_on_postgres().await else {
                return;
            };
            security::tests::grant(&fixture.actor, &["GET", "PUT"]);
            let path = || Path((fixture.org.clone(), fixture.id.clone()));
            let user = || {
                Headers(UserEmail {
                    user_id: fixture.actor.clone(),
                })
            };
            let slack = || Some(incident_delegate(&fixture.org, SCOPE_SLACK_ACTION));
            let get = || get_incident(path(), user(), Default::default(), slack());
            let patch = |body: Value| {
                update_incident(
                    path(),
                    user(),
                    slack(),
                    Default::default(),
                    Json(serde_json::from_value(body).unwrap()),
                )
            };
            with_incidents_v2(true, async {
                assert_eq!(get().await.status(), StatusCode::OK);
                assert_eq!(
                    patch(json!({"comms_owner": ""})).await.status(),
                    StatusCode::OK
                );
                let resolve = json!({"status": "resolved", "resolution_note": "Service recovered"});
                assert_eq!(patch(resolve.clone()).await.status(), StatusCode::OK);

                alert_incidents::mark_security_case(&fixture.org, &fixture.id)
                    .await
                    .unwrap();
                let (status, body) = status_and_body(get().await).await;
                assert_eq!(status, StatusCode::FORBIDDEN);
                assert_eq!(body["message"], security::case_refusal("GET"));
                let (status, body) = status_and_body(patch(resolve).await).await;
                assert_eq!(status, StatusCode::FORBIDDEN);
                assert_eq!(body["message"], security::case_refusal("PUT"));
            })
            .await;
        }

        #[tokio::test]
        async fn teams_actions_refuse_security_cases() {
            use config::utils::delegation::SCOPE_TEAMS_ACTION;

            let Some(fixture) = Fixture::new_on_postgres().await else {
                return;
            };
            security::tests::grant(&fixture.actor, &["GET", "PUT"]);
            let path = || Path((fixture.org.clone(), fixture.id.clone()));
            let user = || {
                Headers(UserEmail {
                    user_id: fixture.actor.clone(),
                })
            };
            let delegate = || Some(incident_delegate(&fixture.org, SCOPE_TEAMS_ACTION));
            let get = || get_incident(path(), user(), Default::default(), delegate());
            let patch = |body: Value| {
                update_incident(
                    path(),
                    user(),
                    delegate(),
                    Default::default(),
                    Json(serde_json::from_value(body).unwrap()),
                )
            };
            let ack = || {
                crate::request::alerts::ack::ack_incident(
                    path(),
                    user(),
                    delegate(),
                    Default::default(),
                    axum::body::Bytes::from_static(
                        br#"{"assign_self":true,"expected_holder":null,"expected_lead":null}"#,
                    ),
                )
            };
            with_incidents_v2(true, async {
                assert_eq!(get().await.status(), StatusCode::OK);
                assert_eq!(
                    patch(json!({"severity": "P2"})).await.status(),
                    StatusCode::OK
                );
                assert_eq!(
                    patch(json!({"status": "resolved"})).await.status(),
                    StatusCode::FORBIDDEN
                );
                alert_incidents::mark_security_case(&fixture.org, &fixture.id)
                    .await
                    .unwrap();
                for (response, method) in [
                    (get().await, "GET"),
                    (patch(json!({"severity": "P1"})).await, "PUT"),
                    (ack().await, "PUT"),
                ] {
                    let (status, body) = status_and_body(response).await;
                    assert_eq!(status, StatusCode::FORBIDDEN);
                    assert_eq!(body["message"], security::case_refusal(method));
                }
            })
            .await;
        }

        #[tokio::test]
        async fn gaps_a_g4_resolve_patch_writes_the_window_and_status_once() {
            let fixture = Fixture::new().await;
            let body = json!({"status": "resolved", "impact_start_at": 10, "impact_end_at": 20});
            let workflows = infra::race::Barriers::new();
            workflows.arm("incident_fields.before_edit_workflows", 1);
            let patches = with_incidents_v2(true, async {
                assert_eq!(fixture.patch(body.clone()).await.status(), StatusCode::OK);
                let resolved = fixture.row().await;
                assert_eq!(resolved.status, "resolved");
                assert_eq!(
                    (resolved.impact_start_at, resolved.impact_end_at),
                    (Some(10), Some(20))
                );
                let events = fixture.events().await;
                let impact_events: Vec<_> = events
                    .iter()
                    .filter_map(|event| match &event.event_type {
                        IncidentEventType::ImpactWindowChanged {
                            from_start,
                            from_end,
                            to_start,
                            to_end,
                            ..
                        } => Some((*from_start, *from_end, *to_start, *to_end)),
                        _ => None,
                    })
                    .collect();
                assert_eq!(impact_events, vec![(Some(1), None, Some(10), Some(20))]);
                assert_eq!(
                    events
                        .iter()
                        .filter(|event| matches!(
                            event.event_type,
                            IncidentEventType::Resolved { .. }
                        ))
                        .count(),
                    1
                );
                assert_eq!(fixture.patch(body).await.status(), StatusCode::OK);
                assert_eq!(fixture.row().await, resolved);
                assert_eq!(json!(fixture.events().await), json!(events));
            });
            workflows.run(patches).await;
            assert_eq!(
                workflows.arrived("incident_fields.before_edit_workflows"),
                1
            );
        }

        #[tokio::test]
        async fn gaps_a_g4_resolve_conflict_leaves_the_window_and_events_unchanged() {
            let fixture = Fixture::new().await;
            with_incidents_v2(true, async {
                assert_eq!(
                    fixture
                        .patch(json!({
                            "status": "resolved", "impact_start_at": 10, "impact_end_at": 20,
                        }))
                        .await
                        .status(),
                    StatusCode::OK
                );
                let before = fixture.row().await;
                assert_eq!(before.status, "resolved");
                assert_eq!(
                    (before.impact_start_at, before.impact_end_at),
                    (Some(10), Some(20))
                );
                let events = fixture.events().await;
                let response = fixture
                    .patch(json!({
                        "status": "resolved", "impact_start_at": 11, "impact_end_at": 22,
                    }))
                    .await;
                assert_eq!(response.status(), StatusCode::CONFLICT);
                assert_eq!(fixture.row().await, before);
                assert_eq!(json!(fixture.events().await), json!(events));
            })
            .await;
        }

        #[tokio::test]
        async fn gaps_a_g4_status_patch_rejects_invalid_impact_windows() {
            let fixture = Fixture::new().await;
            let before = fixture.row().await;
            let events = fixture.events().await;
            with_incidents_v2(true, async {
                for body in [
                    r#"{"status":"open","impact_start_at":10}"#,
                    r#"{"status":"resolved","impact_end_at":20}"#,
                    r#"{"status":"resolved","impact_start_at":0}"#,
                    r#"{"status":"resolved","impact_start_at":20,"impact_end_at":10}"#,
                    r#"{"status":"resolved","impact_start_at":null}"#,
                    r#"{"status":"resolved","impact_end_at":null}"#,
                ] {
                    assert_eq!(
                        fixture.patch_raw(body).await.status(),
                        StatusCode::BAD_REQUEST,
                        "{body}"
                    );
                }
            })
            .await;
            assert_eq!(fixture.row().await, before);
            assert_eq!(json!(fixture.events().await), json!(events));
        }

        #[tokio::test]
        async fn gaps_b4_resolve_none_clears_the_stored_window_once() {
            let Some(fixture) = Fixture::new_on_postgres().await else {
                return;
            };
            with_incidents_v2(true, async {
                fixture.set_impact_window().await;
                assert_eq!(
                    fixture.patch(json!({"customer_impact": "none"})).await.status(),
                    StatusCode::OK
                );
                let before = fixture.row().await;
                assert_eq!((before.impact_start_at, before.impact_end_at), (Some(10), Some(20)));
                assert_eq!(before.impact_source.as_deref(), Some("slo"));

                let body = json!({
                    "status": "resolved", "customer_impact": "none", "resolution_note": "False alarm",
                });
                assert_eq!(fixture.patch(body.clone()).await.status(), StatusCode::OK);
                let resolved = fixture.row().await;
                assert_eq!(resolved.status, "resolved");
                assert_eq!(resolved.customer_impact.as_deref(), Some("none"));
                assert_eq!((resolved.impact_start_at, resolved.impact_end_at), (None, None));
                assert_eq!(resolved.impact_source, None);
                let events = fixture.events().await;
                let clears: Vec<_> = events
                    .iter()
                    .filter_map(|event| match &event.event_type {
                        IncidentEventType::ImpactWindowChanged {
                            from_start, from_end, to_start: None, to_end: None, user_id,
                        } => Some((*from_start, *from_end, user_id.as_deref())),
                        _ => None,
                    })
                    .collect();
                assert_eq!(clears, [(Some(10), Some(20), Some(fixture.actor.as_str()))]);

                assert_eq!(fixture.patch(body).await.status(), StatusCode::OK);
                assert_eq!(fixture.row().await, resolved);
                assert_eq!(json!(fixture.events().await), json!(events));
            })
            .await;
        }

        #[tokio::test]
        async fn gaps_b4_resolve_none_accepts_explicit_null_window() {
            with_incidents_v2(true, async {
                for explicit_end in [false, true] {
                    let Some(fixture) = Fixture::new_on_postgres().await else {
                        return;
                    };
                    fixture.set_impact_window().await;
                    let omitted = json!({"status": "resolved", "customer_impact": "none"});
                    let mut explicit = omitted.clone();
                    explicit["impact_start_at"] = Value::Null;
                    if explicit_end {
                        explicit["impact_end_at"] = Value::Null;
                    }
                    assert_eq!(fixture.patch(explicit).await.status(), StatusCode::OK);
                    let resolved = fixture.row().await;
                    let events = fixture.events().await;
                    assert_eq!(
                        (resolved.impact_start_at, resolved.impact_end_at),
                        (None, None)
                    );
                    assert_eq!(resolved.impact_source, None);
                    assert_eq!(fixture.patch(omitted).await.status(), StatusCode::OK);
                    assert_eq!(fixture.row().await, resolved);
                    assert_eq!(json!(fixture.events().await), json!(events));
                }
            })
            .await;
        }

        #[tokio::test]
        async fn gaps_b4_resolve_none_without_a_stored_window_emits_no_window_event() {
            use sea_orm::{ActiveModelTrait, Set};

            let Some(fixture) = Fixture::new_on_postgres().await else {
                return;
            };
            infra::table::entity::alert_incidents::ActiveModel {
                id: Set(fixture.id.clone()),
                impact_start_at: Set(None),
                impact_source: Set(Some("slo".to_owned())),
                ..Default::default()
            }
            .update(infra::db::get_orm_client_rw().await)
            .await
            .unwrap();
            with_incidents_v2(true, async {
                let body = json!({"status": "resolved", "customer_impact": "none"});
                assert_eq!(fixture.patch(body).await.status(), StatusCode::OK);
                assert_eq!(fixture.row().await.impact_source, None);
                assert!(!fixture.events().await.iter().any(|event| matches!(
                    event.event_type,
                    IncidentEventType::ImpactWindowChanged { .. }
                )));
            })
            .await;
        }

        #[tokio::test]
        async fn gaps_b4_resolve_none_rejects_non_null_window_fields() {
            let Some(fixture) = Fixture::new_on_postgres().await else {
                return;
            };
            with_incidents_v2(true, async {
                let before = fixture.row().await;
                let events = fixture.events().await;
                for (body, message) in [
                    (
                        r#"{"status":"resolved","customer_impact":"none","impact_start_at":10}"#,
                        "A window needs customer impact confirmed or unknown",
                    ),
                    (
                        r#"{"status":"resolved","customer_impact":"none","impact_start_at":null,"impact_end_at":20}"#,
                        "A window needs customer impact confirmed or unknown",
                    ),
                    (
                        r#"{"status":"resolved","impact_start_at":null}"#,
                        "impact_start_at must be a time in microseconds",
                    ),
                ] {
                    let response = fixture.patch_raw(body).await;
                    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
                    let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
                    let body: Value = serde_json::from_slice(&body).unwrap();
                    assert_eq!(body["message"], message);
                }
                assert_eq!(fixture.row().await, before);
                assert_eq!(json!(fixture.events().await), json!(events));
            })
            .await;
        }

        #[tokio::test]
        async fn gaps_b4_resolve_confirmed_or_unknown_preserves_the_stored_window() {
            with_incidents_v2(true, async {
                for impact in ["confirmed", "unknown"] {
                    let Some(fixture) = Fixture::new_on_postgres().await else {
                        return;
                    };
                    fixture.set_impact_window().await;
                    let body = json!({"status": "resolved", "customer_impact": impact});
                    assert_eq!(fixture.patch(body).await.status(), StatusCode::OK);
                    let resolved = fixture.row().await;
                    assert_eq!(resolved.customer_impact.as_deref(), Some(impact));
                    assert_eq!(
                        (resolved.impact_start_at, resolved.impact_end_at),
                        (Some(10), Some(20))
                    );
                    assert_eq!(resolved.impact_source.as_deref(), Some("slo"));
                }
            })
            .await;
        }

        #[tokio::test]
        async fn gaps_b4_resolve_none_is_gated_while_incidents_v2_is_off() {
            let Some(fixture) = Fixture::new_on_postgres().await else {
                return;
            };
            with_incidents_v2(true, fixture.set_impact_window()).await;
            let before = fixture.row().await;
            let events = fixture.events().await;
            with_incidents_v2(false, async {
                let body = json!({"status": "resolved", "customer_impact": "none"});
                assert_eq!(
                    fixture.patch(body.clone()).await.status(),
                    StatusCode::CONFLICT
                );
                let mut body = body;
                body["impact_start_at"] = Value::Null;
                body["impact_end_at"] = Value::Null;
                assert_eq!(fixture.patch(body).await.status(), StatusCode::CONFLICT);
            })
            .await;
            assert_eq!(fixture.row().await, before);
            assert_eq!(json!(fixture.events().await), json!(events));
        }

        #[tokio::test]
        async fn gaps_a_g4_identical_case_resolve_retry_records_one_verdict() {
            let fixture = Fixture::new().await;
            crate::request::security::tests::grant(&fixture.actor, &["PUT"]);
            alert_incidents::mark_security_case(&fixture.org, &fixture.id)
                .await
                .unwrap();
            with_incidents_v2(true, async {
                let body = json!({
                    "status": "resolved", "impact_start_at": 10, "impact_end_at": null,
                    "verdict": "benign", "reason": "Planned activity",
                });
                assert_eq!(fixture.patch(body.clone()).await.status(), StatusCode::OK);
                let events = fixture.events().await;
                assert_eq!(
                    events
                        .iter()
                        .filter(|event| matches!(
                            event.event_type,
                            IncidentEventType::Verdict { .. }
                        ))
                        .count(),
                    1
                );
                assert_eq!(fixture.patch(body.clone()).await.status(), StatusCode::OK);
                assert_eq!(json!(fixture.events().await), json!(events));

                let mut distinct = body.clone();
                distinct["reason"] = json!("Confirmed maintenance");
                assert_eq!(fixture.patch(distinct).await.status(), StatusCode::OK);
                let events = fixture.events().await;
                assert_eq!(
                    events
                        .iter()
                        .filter(|event| matches!(
                            event.event_type,
                            IncidentEventType::Verdict { .. }
                        ))
                        .count(),
                    2
                );
                assert_eq!(fixture.patch(body).await.status(), StatusCode::OK);
                assert_eq!(json!(fixture.events().await), json!(events));
            })
            .await;
        }
    }

    #[tokio::test]
    async fn resolution_fields_return_conflict_while_incidents_v2_is_off() {
        use axum::http::StatusCode;

        for (key, value) in [
            ("resolution_cause", "still_unknown"),
            ("resolution_note", "Investigation continues"),
            ("customer_impact", "unknown"),
        ] {
            let mut json = serde_json::json!({"status": "resolved"});
            json[key] = serde_json::json!(value);
            let payload: UpdatePayload = serde_json::from_value(json).unwrap();
            assert!(payload.off_response(true).is_none());
            assert_eq!(
                payload.off_response(false).unwrap().status(),
                StatusCode::CONFLICT
            );
            #[cfg(not(feature = "enterprise"))]
            assert_eq!(
                update_incident(
                    Path(("org".to_owned(), "incident".to_owned())),
                    Ok(axum::Json(payload)),
                )
                .await
                .status(),
                StatusCode::CONFLICT,
            );
        }
        let legacy: UpdatePayload = serde_json::from_str(r#"{"status":"resolved"}"#).unwrap();
        assert!(legacy.off_response(false).is_none());
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn resolution_note_limit_counts_characters() {
        let mut details = ResolutionDetails {
            resolution_note: Some("é".repeat(2000)),
            ..Default::default()
        };
        assert!(validate_resolution(IncidentStatus::Resolved, &details).is_none());
        details.resolution_note.as_mut().unwrap().push('é');
        assert_eq!(
            validate_resolution(IncidentStatus::Resolved, &details)
                .unwrap()
                .status(),
            axum::http::StatusCode::BAD_REQUEST,
        );
    }

    #[test]
    fn test_update_payload_title_deserialization() {
        let json = r#"{"title":"Critical Production Issue"}"#;
        let payload: UpdatePayload = serde_json::from_str(json).unwrap();
        match payload {
            UpdatePayload::Title { title } => {
                assert_eq!(title, "Critical Production Issue");
            }
            _ => panic!("Expected Title variant"),
        }
    }

    #[test]
    fn test_update_payload_severity_deserialization() {
        let json = r#"{"severity":"P2"}"#;
        let payload: UpdatePayload = serde_json::from_str(json).unwrap();
        match payload {
            UpdatePayload::Severity { severity } => {
                assert_eq!(severity, IncidentSeverity::P2);
            }
            _ => panic!("Expected Severity variant"),
        }
    }

    #[test]
    fn test_update_payload_status_deserialization() {
        let json = r#"{"status":"resolved"}"#;
        let payload: UpdatePayload = serde_json::from_str(json).unwrap();
        match payload {
            UpdatePayload::Status { status, .. } => {
                assert_eq!(status, IncidentStatus::Resolved);
            }
            _ => panic!("Expected Status variant"),
        }
    }

    #[test]
    fn test_update_payload_rejects_a_second_field() {
        for json in [
            r#"{"title":"x","status":"resolved"}"#,
            r#"{"severity":"P4","status":"resolved"}"#,
            r#"{"title":"x","severity":"P1"}"#,
            r#"{"status":"resolved","note":"x"}"#,
        ] {
            assert!(
                serde_json::from_str::<UpdatePayload>(json).is_err(),
                "{json} must not deserialize to one field"
            );
        }
    }

    #[test]
    fn test_update_payload_carries_a_verdict_or_an_assignee() {
        let close: UpdatePayload = serde_json::from_str(
            r#"{"status":"resolved","verdict":"false_positive","reason":"admin script"}"#,
        )
        .unwrap();
        assert!(matches!(
            close,
            UpdatePayload::Status {
                status: IncidentStatus::Resolved,
                verdict: Some(config::meta::alerts::incidents::CaseVerdict::FalsePositive),
                reason: Some(_),
                ..
            }
        ));
        let assign: UpdatePayload = serde_json::from_str(r#"{"assigned_to":"a@acme.io"}"#).unwrap();
        assert!(
            matches!(assign, UpdatePayload::Assignee { assigned_to } if assigned_to == "a@acme.io")
        );
        assert!(serde_json::from_str::<UpdatePayload>("{}").is_err());
        assert!(
            serde_json::from_str::<UpdatePayload>(r#"{"assigned_to":"a","title":"x"}"#).is_err()
        );
    }

    #[test]
    fn test_update_status_serde_roundtrip() {
        for status in [
            IncidentStatus::Open,
            IncidentStatus::Acknowledged,
            IncidentStatus::Resolved,
        ] {
            let json = serde_json::to_string(&status).unwrap();
            let deserialized: IncidentStatus = serde_json::from_str(&json).unwrap();
            assert_eq!(status, deserialized);
        }
    }

    #[test]
    fn test_update_severity_serde_roundtrip() {
        for severity in [
            IncidentSeverity::P1,
            IncidentSeverity::P2,
            IncidentSeverity::P3,
            IncidentSeverity::P4,
        ] {
            let json = serde_json::to_string(&severity).unwrap();
            let deserialized: IncidentSeverity = serde_json::from_str(&json).unwrap();
            assert_eq!(severity, deserialized);
        }
    }

    #[test]
    fn test_update_severity_equality() {
        assert_eq!(IncidentSeverity::P1, IncidentSeverity::P1);
        assert_ne!(IncidentSeverity::P1, IncidentSeverity::P2);
        assert_ne!(IncidentSeverity::P3, IncidentSeverity::P4);
    }

    #[test]
    fn test_update_status_equality() {
        assert_eq!(IncidentStatus::Open, IncidentStatus::Open);
        assert_ne!(IncidentStatus::Open, IncidentStatus::Acknowledged);
        assert_ne!(IncidentStatus::Acknowledged, IncidentStatus::Resolved);
    }

    #[test]
    fn test_rca_started_response_carries_the_run_id() {
        let json = serde_json::to_value(RcaStartedResponse {
            message: "Analysis started".to_string(),
            run_id: "2abc".to_string(),
        })
        .unwrap();
        assert_eq!(
            json,
            serde_json::json!({"message": "Analysis started", "run_id": "2abc"})
        );
    }

    #[test]
    fn test_steer_and_trigger_bodies_refuse_unknown_fields() {
        let body: SteerRequestBody = serde_json::from_str(
            r#"{"kind":"hypothesis_action","action":"disprove","hypothesis_id":"h3"}"#,
        )
        .unwrap();
        assert_eq!(body.text, "");
        assert_eq!(body.action.as_deref(), Some("disprove"));
        assert!(
            serde_json::from_str::<SteerRequestBody>(
                r#"{"text":"hi","kind":"message","author_email":"x@y.z"}"#
            )
            .is_err()
        );
        let trigger: TriggerRcaBody = serde_json::from_str(r#"{"guidance":"look at db"}"#).unwrap();
        assert_eq!(trigger.guidance.as_deref(), Some("look at db"));
        let empty: TriggerRcaBody = serde_json::from_str("{}").unwrap();
        assert_eq!(empty.guidance, None);
        for body in [
            r#"{"guidance":"look at db","mode":"fresh"}"#,
            r#"{"guidence":"look at db"}"#,
        ] {
            assert!(
                serde_json::from_str::<TriggerRcaBody>(body).is_err(),
                "{body}"
            );
        }
    }

    #[test]
    fn test_cancel_rca_response_shape() {
        let json = serde_json::to_value(CancelRcaResponse {
            run_id: "2abc".to_string(),
            cancelled: true,
        })
        .unwrap();
        assert_eq!(
            json,
            serde_json::json!({"run_id": "2abc", "cancelled": true})
        );
    }

    #[test]
    fn test_list_rca_runs_query_and_response_shape() {
        use config::meta::alerts::rca_runs::{
            ListRcaRunsResponse, RcaRunItem, ReportFormat, RunMode, RunState, RunSubjectType,
            RunTrigger,
        };

        let empty: ListRcaRunsQuery = serde_json::from_str("{}").unwrap();
        assert_eq!((empty.limit, empty.before), (None, None));
        let page: ListRcaRunsQuery =
            serde_json::from_str(r#"{"limit": 10, "before": "2abc"}"#).unwrap();
        assert_eq!(
            (page.limit, page.before.as_deref()),
            (Some(10), Some("2abc"))
        );
        const { assert!(RCA_RUNS_DEFAULT_LIMIT <= RCA_RUNS_MAX_LIMIT) };

        let json = serde_json::to_value(ListRcaRunsResponse {
            runs: vec![RcaRunItem {
                run_id: "2abc".to_string(),
                report_format: ReportFormat::V2,
                subject_type: RunSubjectType::Incident,
                trigger: RunTrigger::Reanalyze,
                mode: RunMode::BuildOnPrevious,
                started_by: "a.rao@acme.io".to_string(),
                state: RunState::Cancelled,
                started_at: 1,
                ended_at: Some(2),
                outcome: None,
                confidence: None,
                cancelled_by: Some("a.rao@acme.io".to_string()),
                error_reason: None,
                has_record: true,
                run_number: Some(3),
            }],
            has_more: true,
            skipped_pages: Vec::new(),
        })
        .unwrap();
        assert_eq!(json["has_more"], true);
        assert!(
            json.get("skipped_pages").is_none(),
            "empty skipped pages are omitted"
        );
        let run = &json["runs"][0];
        assert_eq!(run["run_number"], 3);
        assert_eq!(run["run_id"], "2abc");
        assert_eq!(run["subject_type"], "incident");
        assert_eq!(run["trigger"], "reanalyze");
        assert_eq!(run["mode"], "build_on_previous");
        assert_eq!(run["state"], "cancelled");
        assert_eq!(run["cancelled_by"], "a.rao@acme.io");
        assert_eq!(run["has_record"], true);
        assert!(run.get("report").is_none());
    }

    #[test]
    fn skipped_pages_list_each_refusal_with_its_covering_run() {
        use config::meta::alerts::rca_runs::{ListRcaRunsResponse, RcaSkippedPage, SkipReason};

        let json = serde_json::to_value(ListRcaRunsResponse {
            runs: Vec::new(),
            has_more: false,
            skipped_pages: vec![
                RcaSkippedPage {
                    at_us: 20,
                    reason: SkipReason::CoolingDown,
                    covering_run_id: "run_2".to_string(),
                    covering_run_number: Some(2),
                    retry_after_us: Some(30),
                    cooldown_us: Some(10),
                },
                RcaSkippedPage {
                    at_us: 10,
                    reason: SkipReason::InFlight,
                    covering_run_id: "run_1".to_string(),
                    covering_run_number: None,
                    retry_after_us: None,
                    cooldown_us: None,
                },
            ],
        })
        .unwrap();
        assert_eq!(
            json["skipped_pages"],
            serde_json::json!([
                {"at_us": 20, "reason": "cooling_down", "covering_run_id": "run_2",
                 "covering_run_number": 2, "retry_after_us": 30, "cooldown_us": 10},
                {"at_us": 10, "reason": "in_flight", "covering_run_id": "run_1"},
            ])
        );
    }

    #[test]
    fn test_never_analyzed_incident_serializes_rca_null() {
        let incident = config::meta::alerts::incidents::Incident {
            id: "inc".to_string(),
            org_id: "default".to_string(),
            number: None,
            incident_type_id: None,
            incident_type: None,
            fields: None,
            status: config::meta::alerts::incidents::IncidentStatus::Open,
            severity: config::meta::alerts::incidents::IncidentSeverity::P2,
            topology_context: None,
            first_alert_at: 1,
            last_alert_at: 1,
            resolved_at: None,
            archived_at: None,
            archived_by: None,
            alert_count: 1,
            title: None,
            assigned_to: None,
            acknowledged_by: None,
            acknowledged_at: None,
            created_at: 1,
            updated_at: 1,
            group_values: serde_json::json!({}),
            key_type: config::meta::alerts::incidents::KeyType::default(),
            muted_by_downtime_id: None,
            rca: None,
            rca_off_reason: Some("l0_off".to_string()),
            alert_groups: None,
            historical: false,
            group_values_display: None,
            last_detection_at: None,
            owner_team_id: None,
            comms_owner: None,
            impact_start_at: None,
            impact_end_at: None,
            customer_impact: None,
            resolution_cause: None,
            cause_reviewed_by: None,
            cause_reviewed_at: None,
            phase: Default::default(),
            fix_applied_at: None,
            fix_applied_by: None,
            fix_attempt_id: None,
            not_recovering_at: None,
            recovery_due_at: None,
            mitigated_at: None,
            impact_headline: None,
            impact_source: None,
            declared_from: None,
            cause_line: None,
            security_case: false,
        };
        let json = serde_json::to_value(&incident).unwrap();
        assert!(json.as_object().unwrap().contains_key("rca"));
        assert!(json["rca"].is_null());
        assert_eq!(json["rca_off_reason"], "l0_off");
    }

    #[cfg(feature = "enterprise")]
    async fn status_and_body(resp: Response) -> (axum::http::StatusCode, serde_json::Value) {
        let status = resp.status();
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        (status, serde_json::from_slice(&body).unwrap())
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn gaps_b5_run_detail_number() {
        use axum::http::StatusCode;
        use config::meta::alerts::rca_runs::{RunState, V1_REPORT_KEY};
        use infra::table::{alert_incidents, entity, rca_runs};
        use o2_enterprise::enterprise::common::config::with_incidents_v2;
        use sea_orm::{ActiveModelTrait, Set};

        let Some(fixture) = RcaNumberFixture::new().await else {
            return;
        };
        with_incidents_v2(true, async {
            let db = infra::db::get_orm_client_rw().await;
            steering_run(db, &fixture.org, "unnumbered", "incident", "completed").await;
            entity::alert_incidents::ActiveModel {
                id: Set(fixture.incident.clone()),
                topology_context: Set(Some(serde_json::json!({V1_REPORT_KEY: "Old report"}))),
                ..Default::default()
            }
            .update(db)
            .await
            .unwrap();
            let first = fixture.start().await;
            assert!(
                rca_runs::update_run(
                    &fixture.org,
                    &first,
                    rca_runs::RunUpdate {
                        state: Some(RunState::Completed),
                        ..Default::default()
                    },
                )
                .await
                .unwrap()
            );
            let second = fixture.start().await;
            let listed = fixture.list().await;
            for (run_id, ordinal) in [(&first, 1), (&second, 2)] {
                let (status, detail) = fixture.detail(run_id).await;
                assert_eq!(status, StatusCode::OK, "{detail}");
                let listed = listed
                    .runs
                    .iter()
                    .find(|item| item.run_id == *run_id)
                    .unwrap();
                assert_eq!(listed.run_number, Some(ordinal));
                assert_eq!(detail["run_number"], ordinal);
            }
            for run_id in [sid(&fixture.org, "unnumbered"), "v1-0".to_owned()] {
                let (status, detail) = fixture.detail(&run_id).await;
                assert_eq!(status, StatusCode::OK, "{detail}");
                assert!(detail.get("run_number").is_none());
            }

            alert_incidents::update_status_by(
                &fixture.org,
                &fixture.incident,
                "resolved",
                &fixture.viewer,
            )
            .await
            .unwrap();
            alert_incidents::archive(&fixture.org, &fixture.incident, &fixture.viewer)
                .await
                .unwrap();
            let (status, detail) = fixture.detail(&first).await;
            assert_eq!(status, StatusCode::OK, "{detail}");
            assert_eq!(detail["run_number"], 1);

            alert_incidents::mark_security_case(&fixture.org, &fixture.incident)
                .await
                .unwrap();
            security::tests::grant(&fixture.viewer, &[]);
            let (status, detail) = fixture.detail(&second).await;
            assert_eq!(status, StatusCode::FORBIDDEN, "{detail}");
            assert!(detail.get("run_number").is_none());

            security::tests::grant(&fixture.viewer, &["GET"]);
            let (status, detail) = fixture.detail(&second).await;
            assert_eq!(status, StatusCode::OK, "{detail}");
            assert_eq!(detail["run_number"], 2);
        })
        .await;
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn gaps_b5_run_detail_number_v2_off() {
        use axum::http::StatusCode;
        use o2_enterprise::enterprise::common::config::with_incidents_v2;

        let Some(fixture) = RcaNumberFixture::new().await else {
            return;
        };
        let run_id = with_incidents_v2(true, fixture.start()).await;
        let (status, detail) = with_incidents_v2(false, fixture.detail(&run_id)).await;
        assert_eq!(status, StatusCode::OK, "{detail}");
        assert_eq!(detail["run_id"], run_id);
        assert!(detail.get("run_number").is_none());
    }

    #[cfg(feature = "enterprise")]
    fn replay_record() -> serde_json::Value {
        use config::meta::oncall::{
            confidence::{GradeTrust, ToolCallRecord, call_ref, signal_class},
            rca_run::{
                EndedBy, LedgerCall, LedgerTool, RunEndInput, evidence_target, parse_submit,
                record_run_end_with_evidence_metadata,
            },
        };
        use serde_json::json;

        const PUBLIC: &str = "SELECT count(*) FROM replay_public";
        const MIXED: &str = "SELECT * FROM replay_public JOIN replay_private ON true \
                             JOIN replay_private AS again ON true";
        const FAILED: &str = "SELECT * FROM replay_public WHERE true";
        const UNPROVEN: &str = "SELECT * FROM replay_unknown";
        const OPAQUE: &str = "SELECT transform_value(message) FROM replay_private";
        const AMBIGUOUS: &str = "SELECT * FROM replay_public WHERE false";
        const TRACE_FILTER: &str = "service_name IN (SELECT service_name FROM logs.replay_private)";
        let mut ambiguous = serde_json::json!({
            "id": "e10", "tool": "SearchSQL", "query": AMBIGUOUS,
            "polarity": "supports", "strength": "decisive", "observation": "Two possible calls",
        });
        ambiguous["ref"] = json!(call_ref("call_20569"));
        let item = |id, query, polarity, target| {
            json!({
                "id": id, "tool": "SearchSQL", "query": query, "polarity": polarity,
                "strength": "decisive", "observation": format!("Observed {id}"),
                "title": format!("Title {id}"), "explained_by": target,
                "claim_scope": {"env": "prod"},
            })
        };
        let calls = [
            LedgerCall {
                seq: 1,
                part_id: "hyp1".to_owned(),
                at_us: 10,
                tool: LedgerTool::Hypothesis,
                input: json!({
                    "id": "h1", "statement": "Hypothesis one", "status": "root_cause", "reason": "r",
                    "evidence": [
                        item("e1", PUBLIC, "contradicts", "e2"),
                        item("e2", MIXED, "supports", "e1"),
                        item("e3", PUBLIC, "contradicts", "e3"),
                        item("e4", PUBLIC, "contradicts", "missing"),
                        item("e5", PUBLIC, "contradicts", "e12"),
                        item("e6", FAILED, "contradicts", "e1"),
                        item("e7", UNPROVEN, "contradicts", "e1"),
                        item("e8", OPAQUE, "supports", "e1"),
                        item("e9", PUBLIC, "contradicts", "e10"),
                        ambiguous,
                    ],
                }),
            },
            LedgerCall {
                seq: 2,
                part_id: "hyp2".to_owned(),
                at_us: 20,
                tool: LedgerTool::Hypothesis,
                input: json!({
                    "id": "h2", "statement": "Hypothesis two", "status": "likely", "reason": "r",
                    "evidence": [
                        item("e12", MIXED, "supports", "e1"),
                        {"id": "e11", "tool": "GetLatestTraces", "ref": call_ref("trace-replay-call"),
                         "polarity": "supports", "strength": "decisive", "observation": "Trace result"},
                    ],
                }),
            },
        ];
        let mut tool_log = [
            (PUBLIC, true),
            (MIXED, true),
            (FAILED, false),
            (OPAQUE, true),
            (AMBIGUOUS, true),
            (AMBIGUOUS, true),
        ]
        .into_iter()
        .enumerate()
        .map(|(index, (sql, success))| {
            let input = json!({"type": "logs", "request_body": {"query": {"sql": sql}}});
            ToolCallRecord {
                call_id: match index {
                    4 => "call_20569".to_owned(),
                    5 => "call_23557".to_owned(),
                    _ => format!("replay-call-{index}"),
                },
                tool: "SearchSQL".to_owned(),
                key_arg: sql.to_owned(),
                stream_type: Some("logs".to_owned()),
                replay_source_incomplete: Some(false),
                capture: None,
                success,
                result_count: success.then_some(1),
                started_at_us: index as i64 + 1,
                duration_ms: 1,
                error_type: None,
                signal: signal_class("SearchSQL", &input),
                target: evidence_target("SearchSQL", &input),
                observed: None,
                change_rows: None,
                result_summary: format!("Result {sql}"),
                coverage: None,
            }
        })
        .collect::<Vec<_>>();
        let trace_input = json!({"stream_name": "trace_main", "filter": TRACE_FILTER});
        tool_log.push(ToolCallRecord {
            call_id: "trace-replay-call".to_owned(),
            tool: "GetLatestTraces".to_owned(),
            key_arg: trace_input.to_string(),
            stream_type: None,
            replay_source_incomplete: None,
            capture: None,
            success: true,
            result_count: Some(1),
            started_at_us: 9,
            duration_ms: 1,
            error_type: None,
            signal: signal_class("GetLatestTraces", &trace_input),
            target: evidence_target("GetLatestTraces", &trace_input),
            observed: None,
            change_rows: None,
            result_summary: "Trace result".to_owned(),
            coverage: None,
        });
        let submit = parse_submit(&json!({
            "markdown": "report",
            "verdict": {
                "probable_cause": "Hypothesis one",
                "claimed_confidence": "high",
                "claimed_outcome": "root_cause_identified",
                "page_recommendation": {"action": "page", "reason": "r"},
                "report_ref": "report",
            },
        }))
        .unwrap();
        let result = record_run_end_with_evidence_metadata(
            &RunEndInput {
                submit: Some(&submit),
                calls: &calls,
                tool_log: &tool_log,
                stages_run: &[],
                ended_by: EndedBy::Agent,
                completed: true,
                steer_authors: &Default::default(),
                ended_at_us: 30,
            },
            &GradeTrust::default(),
            true,
        );
        serde_json::to_value(result.record).unwrap()
    }

    #[cfg(feature = "enterprise")]
    async fn store_replay_record(fixture: &RcaNumberFixture) -> String {
        use config::{meta::alerts::rca_runs::RunState, utils::time::now_micros};
        use infra::table::rca_runs::RunUpdate;

        let run = fixture.start().await;
        assert!(
            openobserve_core::alerts::rca_runs::update_run(
                &fixture.org,
                &run,
                RunUpdate {
                    state: Some(RunState::Completed),
                    result: Some(replay_record()),
                    now_us: now_micros(),
                    ..Default::default()
                },
            )
            .await
            .unwrap()
        );
        run
    }

    #[cfg(feature = "enterprise")]
    async fn view_replay_summary(
        fixture: &RcaNumberFixture,
        run: &str,
        known_version: Option<String>,
    ) -> (axum::http::StatusCode, serde_json::Value) {
        status_and_body(
            get_incident_rca_summary(
                Path((
                    fixture.org.clone(),
                    fixture.incident.clone(),
                    run.to_owned(),
                )),
                Headers(UserEmail {
                    user_id: fixture.viewer.clone(),
                }),
                Query(RcaThreadQuery { known_version }),
                axum::http::HeaderMap::new(),
            )
            .await,
        )
        .await
    }

    #[cfg(feature = "enterprise")]
    fn replay_summary_frame(
        frames: Vec<openobserve_core::alerts::rca_live::LiveFrame>,
    ) -> serde_json::Value {
        use openobserve_core::alerts::rca_live::LiveFrame;

        frames
            .into_iter()
            .find_map(|frame| match frame {
                LiveFrame::Event {
                    name: "summary",
                    data,
                } => Some(serde_json::from_str(&data).unwrap()),
                _ => None,
            })
            .unwrap()
    }

    #[cfg(feature = "enterprise")]
    async fn store_capture_record(fixture: &RcaNumberFixture, v2: bool) -> String {
        use config::{
            meta::oncall::{
                confidence::{GradeTrust, ToolClassMap},
                rca_run::{EndedBy, RunEndInput, record_run_end_with_evidence_metadata},
            },
            utils::time::now_micros,
        };
        use infra::table::rca_runs::RunUpdate;
        use o2_enterprise::enterprise::ai::chat::batcher::DurableEvent;
        use openobserve_core::ai_chat::rca_ledger::decode_run_with;
        use serde_json::{Value, json};

        let start = CAPTURE_END_US - 300_000_000;
        let end = CAPTURE_END_US + 10_000_000;
        let session = config::ider::generate();
        let event = |seq: i64, event_type: &str, data| DurableEvent {
            id: format!("capture-{seq}"),
            aggregate_id: session.clone(),
            seq,
            event_type: event_type.to_owned(),
            data,
        };
        let mut events = vec![event(
            0,
            "message.updated.1",
            json!({
                "sessionID": session, "info": {"id": "m", "sessionID": session, "role": "assistant"}
            }),
        )];
        let tool_event = |seq, tool, input: Value, output: Value| {
            event(
                seq,
                "message.part.updated.1",
                json!({
                    "sessionID": session, "part": {
                        "id": format!("part-{seq}"), "type": "tool", "callID": format!("call-{seq}"),
                        "tool": tool, "sessionID": session, "messageID": "m", "state": {
                            "status": "completed", "input": input, "output": output.to_string(),
                            "time": {"start": CAPTURE_END_US / 1000 - 111, "end": CAPTURE_END_US / 1000}
                        }
                    }
                }),
            )
        };
        let mut citations = Vec::new();
        let cases = [
            (
                "SELECT histogram(_timestamp, '1 minute') AS bucket, count(*) AS matches FROM capture_logs GROUP BY bucket",
                json!({"is_partial": false, "total": 2, "hits": [
                 {"bucket": start, "matches": 4}, {"bucket": start + 60_000_000, "matches": 5}]}),
                false,
            ),
            (
                "SELECT * FROM capture_logs WHERE status = 999",
                json!({"is_partial": false, "total": 0, "hits": []}),
                true,
            ),
            (
                "SELECT histogram(_timestamp, '1 second') AS bucket, count(*) AS matches FROM capture_logs GROUP BY bucket",
                json!({"is_partial": true, "total": 4, "hits": [
                    {"bucket": CAPTURE_END_US + 1_000_000, "matches": 7},
                    {"bucket": start - 1, "matches": 7},
                    {"bucket": CAPTURE_END_US - 1, "matches": 0},
                    {"bucket": start + 1, "matches": 1}
                ]}),
                false,
            ),
        ];
        for (i, (sql, body, exact)) in cases.into_iter().enumerate() {
            let seq = i as i64 + 1;
            events.push(tool_event(seq, "o2_SearchSQL", json!({"type": "logs", "request_body": {
                "query": {"sql": sql, "start_time": start, "end_time": end, "size": 20, "track_total_hits": exact}
            }}), body));
            citations.push(
                json!({"id": format!("e{seq}"), "tool": "SearchSQL", "query": sql,
                "polarity": "supports", "strength": "decisive", "observation": "Search completed"}),
            );
        }
        for seq in 4..9 {
            let query = format!(r#"capture_metric{{service="s{seq}"}}"#);
            let series: Vec<_> = (0..9)
                .map(|index| {
                    let mut values: Vec<_> = (0..121)
                        .map(|i| json!([CAPTURE_END_US / 1_000_000 - i, "1.25"]))
                        .collect();
                    values.push(json!([CAPTURE_END_US / 1_000_000 + 1, "9"]));
                    values.push(json!([CAPTURE_END_US / 1_000_000 - 1, "NaN"]));
                    json!({"metric": {"region": format!("r{index}")}, "values": values})
                })
                .collect();
            events.push(tool_event(
                seq,
                "o2_PrometheusRangeQuery",
                json!({
                    "query": query, "start": start / 1_000_000, "end": end / 1_000_000,
                }),
                json!({"status": "success", "data": {"resultType": "matrix", "result": series}}),
            ));
            citations.push(
                json!({"id": format!("e{seq}"), "tool": "PrometheusRangeQuery", "query": query,
                "polarity": "supports", "strength": "decisive", "observation": "Range completed"}),
            );
        }
        events.push(tool_event(
            9,
            "record_hypothesis",
            json!({
                "id": "h1", "statement": "One measured hypothesis", "status": "likely",
                "reason": "Measurements", "evidence": citations,
            }),
            json!({}),
        ));
        let decoded = decode_run_with(&events, &ToolClassMap::default());
        assert_eq!(decoded.tool_log.len(), 8);
        assert_eq!(decoded.tool_log[0].capture.is_some(), v2);

        let run = fixture.start().await;
        let end = record_run_end_with_evidence_metadata(
            &RunEndInput {
                submit: None,
                calls: &decoded.calls,
                tool_log: &decoded.tool_log,
                stages_run: &decoded.stages_run,
                ended_by: EndedBy::Agent,
                completed: true,
                steer_authors: &Default::default(),
                ended_at_us: now_micros(),
            },
            &GradeTrust::default(),
            v2,
        );
        let record = serde_json::to_value(end.record).unwrap();
        assert_eq!(record["evidence"][0].get("capture").is_some(), v2);
        assert!(record["cited_calls"][0].get("capture").is_none());
        assert!(
            openobserve_core::alerts::rca_runs::complete_run(
                &fixture.org,
                &run,
                "Completed report",
                RunUpdate {
                    session_id: Some(session),
                    result: Some(record),
                    now_us: now_micros(),
                    ..Default::default()
                },
            )
            .await
            .unwrap()
        );
        run
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn gaps_b5_retained_capture() {
        use axum::http::StatusCode;
        use config::meta::stream::StreamType;
        use infra::table::alert_incidents;
        use o2_enterprise::enterprise::common::config::with_incidents_v2;
        use openobserve_core::{
            alerts::rca_live::{LiveSpec, LiveStream, StoreReader},
            authz::{TypedStream, fake_checker},
        };

        let Some(fixture) = RcaNumberFixture::new().await else {
            return;
        };
        with_incidents_v2(true, async {
            let run = store_capture_record(&fixture, true).await;
            let checker = fake_checker();
            let logs = TypedStream {
                org_id: fixture.org.clone(),
                stream_type: StreamType::Logs,
                name: "capture_logs".to_owned(),
            };
            checker.grant_read(&fixture.viewer, &logs);
            checker.grant_read(
                &fixture.viewer,
                &TypedStream {
                    stream_type: StreamType::Metrics,
                    name: "capture_metric".to_owned(),
                    ..logs.clone()
                },
            );
            let (status, summary) = view_replay_summary(&fixture, &run, None).await;
            assert_eq!(status, StatusCode::OK);
            let evidence = summary["evidence"].as_array().unwrap();
            assert_eq!(evidence[0]["capture"]["match_count"], 9);
            assert_eq!(
                evidence[0]["capture"]["series"][0]["points"]
                    .as_array()
                    .unwrap()
                    .len(),
                2
            );
            assert_eq!(evidence[1]["capture"]["match_count"], 0);
            assert!(evidence[2]["capture"].get("match_count").is_none());
            let points = evidence[2]["capture"]["series"][0]["points"]
                .as_array()
                .unwrap();
            assert_eq!(points.len(), 2);
            assert_eq!(points[1]["ts"], CAPTURE_END_US - 1);
            assert_eq!(points[1]["value"], 0.0);
            assert_eq!(evidence[3]["capture"]["captured_at_us"], CAPTURE_END_US);
            assert_eq!(evidence[3]["capture"]["series_truncated"], true);
            let series = evidence[3]["capture"]["series"].as_array().unwrap();
            assert_eq!(series.len(), 8);
            let points = series[0]["points"].as_array().unwrap();
            assert_eq!(points.len(), 120);
            assert_eq!(points[0]["ts"], CAPTURE_END_US - 119_000_000);
            assert_eq!(points[119]["ts"], CAPTURE_END_US);
            assert_eq!(points[119]["value"], 1.25);
            let capture_bytes: usize = evidence
                .iter()
                .filter_map(|entry| entry.get("capture"))
                .map(|capture| capture.to_string().len() + 1)
                .sum();
            assert!(capture_bytes <= 64 * 1024);
            assert!(evidence[7]["capture"].get("series").is_none());
            assert_eq!(evidence[7]["capture"]["series_truncated"], true);

            let now = config::utils::time::now_micros();
            let mut live = LiveStream::new(
                LiveSpec {
                    org_id: fixture.org.clone(),
                    incident_id: fixture.incident.clone(),
                    viewer: Some(fixture.viewer.clone()),
                    run_id: Some(run.clone()),
                    show_tool_io: false,
                    can_steer: false,
                },
                StoreReader,
                now,
            );
            assert_eq!(replay_summary_frame(live.tick(now).await), summary);
            let (_, raw) = fixture.detail(&run).await;
            assert!(raw["result"]["evidence"][0].get("capture").is_none());
            alert_incidents::update_status_by(
                &fixture.org,
                &fixture.incident,
                "resolved",
                &fixture.viewer,
            )
            .await
            .unwrap();
            alert_incidents::archive(&fixture.org, &fixture.incident, &fixture.viewer)
                .await
                .unwrap();
            let (status, archived) = view_replay_summary(&fixture, &run, None).await;
            assert_eq!(status, StatusCode::OK);
            assert_eq!(archived["evidence"][0]["capture"], evidence[0]["capture"]);
            checker.revoke_read(&fixture.viewer, &logs);
            let (_, revoked) = view_replay_summary(&fixture, &run, None).await;
            assert!(revoked["evidence"][0].get("capture").is_none());
            alert_incidents::mark_security_case(&fixture.org, &fixture.incident)
                .await
                .unwrap();
            security::tests::grant(&fixture.viewer, &[]);
            assert_eq!(
                view_replay_summary(&fixture, &run, None).await.0,
                StatusCode::FORBIDDEN
            );
            security::tests::grant(&fixture.viewer, &["GET"]);
            let (_, fenced) = view_replay_summary(&fixture, &run, None).await;
            assert_eq!(fenced["evidence"], serde_json::json!([]));
        })
        .await;
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn gaps_b5_capture_v2_off() {
        use axum::http::StatusCode;
        use o2_enterprise::enterprise::common::config::with_incidents_v2;

        let Some(fixture) = RcaNumberFixture::new().await else {
            return;
        };
        let stored = with_incidents_v2(true, store_capture_record(&fixture, true)).await;
        with_incidents_v2(false, async {
            let legacy = store_capture_record(&fixture, false).await;
            for run in [legacy, stored] {
                let (status, summary) = view_replay_summary(&fixture, &run, None).await;
                assert_eq!(status, StatusCode::OK);
                assert_eq!(summary["evidence"].as_array().unwrap().len(), 8);
                assert!(
                    summary["evidence"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .all(|entry| entry.get("capture").is_none())
                );
            }
        })
        .await;
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn gaps_b5_evidence_replay_projection() {
        use axum::http::StatusCode;
        use config::{meta::stream::StreamType, utils::time::now_micros};
        use infra::table::alert_incidents;
        use o2_enterprise::enterprise::common::config::with_incidents_v2;
        use openobserve_core::{
            alerts::rca_live::{LiveSpec, LiveStream, StoreReader},
            authz::{TypedStream, fake_checker},
        };
        use serde_json::json;

        let Some(fixture) = RcaNumberFixture::new().await else {
            return;
        };
        with_incidents_v2(true, async {
            let run = store_replay_record(&fixture).await;
            fixture.start().await;
            let checker = fake_checker();
            let stream = |name: &str| TypedStream {
                org_id: fixture.org.clone(),
                stream_type: StreamType::Logs,
                name: name.to_owned(),
            };
            checker.grant_read(&fixture.viewer, &stream("replay_public"));
            checker.grant_read(&fixture.viewer, &stream("replay_private"));
            checker.grant_read(&fixture.viewer, &TypedStream {
                stream_type: StreamType::Traces,
                ..stream("trace_main")
            });
            let (status, available) = view_replay_summary(&fixture, &run, None).await;
            assert_eq!(status, StatusCode::OK);
            let entry = &available["evidence"][0];
            assert_eq!(entry["replay_access"], json!({"status": "allowed"}));
            let citations = entry["citations"].as_array().unwrap();
            let citation = |id: &str| citations.iter().find(|item| item["evidence_id"] == id).unwrap();
            assert_eq!(citation("e1")["title"], "Title e1");
            assert_eq!(citation("e1")["observation"], "Observed e1");
            assert_eq!(citation("e1")["explained_by"], json!({"evidence_number": 2}));
            for id in ["e3", "e4", "e5", "e9"] {
                assert!(citation(id).get("explained_by").is_none(), "{id}");
            }
            assert_eq!(available["evidence"][2]["replay_access"], json!({"status": "unavailable"}));
            assert_eq!(available["evidence"][2]["link"]["streams"], json!([]));
            assert_eq!(available["evidence"][3]["replay_access"], json!({"status": "allowed"}));
            assert_eq!(available["unverified"][0]["description"], "Observed e6");
            assert_eq!(available["unverified"][0]["title"], "Title e6");
            assert!(available["unverified"][1].get("description").is_none());
            assert_eq!(available["unverified"][2]["reason"], "ambiguous");
            let version = available["state_version"].as_str().unwrap().to_owned();
            let (_, unchanged) = view_replay_summary(&fixture, &run, Some(version.clone())).await;
            assert_eq!(unchanged, json!({"run_id": run, "state_version": version, "not_modified": true}));

            let now = now_micros();
            let mut live = LiveStream::new(
                LiveSpec {
                    org_id: fixture.org.clone(),
                    incident_id: fixture.incident.clone(),
                    viewer: Some(fixture.viewer.clone()),
                    run_id: Some(run.clone()),
                    show_tool_io: false,
                    can_steer: false,
                },
                StoreReader,
                now,
            );
            assert_eq!(replay_summary_frame(live.tick(now).await), available);
            checker.revoke_read(&fixture.viewer, &stream("replay_private"));
            let (_, denied) = view_replay_summary(&fixture, &run, Some(version)).await;
            assert_eq!(replay_summary_frame(live.tick(now + 1_000_000).await), denied);
            assert_eq!(denied["not_modified"], false);
            assert_eq!(
                denied["evidence"][1]["replay_access"],
                json!({"status": "denied", "denied_streams": [{"slot": 1, "reason": "read_denied"}]}),
            );
            assert_eq!(denied["evidence"][3]["replay_access"], denied["evidence"][1]["replay_access"]);
            assert!(denied["evidence"][3]["link"].get("filter").is_none());
            assert!(denied["evidence"][0]["citations"][0].get("explained_by").is_none());
            assert!(!denied.to_string().contains("replay_private"));

            let (_, raw) = fixture.detail(&run).await;
            let raw = raw["result"].to_string();
            for hidden in ["replay_private", "replay_unknown", "replay_access", "replay_targets",
                           "replay_source_incomplete", "explained_by", "Title e", "Observed e6", "prod"] {
                assert!(!raw.contains(hidden), "{hidden}");
            }

            alert_incidents::mark_security_case(&fixture.org, &fixture.incident)
                .await
                .unwrap();
            security::tests::grant(&fixture.viewer, &[]);
            let (status, restricted) = view_replay_summary(&fixture, &run, None).await;
            assert_eq!(status, StatusCode::FORBIDDEN);
            assert!(restricted.get("evidence").is_none());
            security::tests::grant(&fixture.viewer, &["GET"]);
            let (status, fenced) = view_replay_summary(&fixture, &run, None).await;
            assert_eq!(status, StatusCode::OK);
            assert_eq!(fenced["evidence"], json!([]));
            assert_eq!(fenced["unverified"], json!([]));
        })
        .await;
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn gaps_b5_evidence_replay_v2_off() {
        use axum::http::StatusCode;
        use o2_enterprise::enterprise::common::config::with_incidents_v2;
        use openobserve_core::authz::fake_checker;

        let Some(fixture) = RcaNumberFixture::new().await else {
            return;
        };
        let run = with_incidents_v2(true, store_replay_record(&fixture)).await;
        let checker = fake_checker();
        let before = checker.calls(&fixture.viewer);
        let (status, summary) =
            with_incidents_v2(false, view_replay_summary(&fixture, &run, None)).await;
        assert_eq!(status, StatusCode::OK);
        assert!(
            summary["evidence"][1]["link"]["sql"]
                .as_str()
                .unwrap()
                .contains("replay_private")
        );
        assert!(summary["evidence"][1].get("replay_access").is_none());
        let citation = &summary["evidence"][0]["citations"][0];
        assert!(citation.get("title").is_none());
        assert!(citation.get("explained_by").is_none());
        assert!(summary["unverified"][0].get("description").is_none());
        assert!(summary["unverified"][0].get("title").is_none());
        assert_eq!(checker.calls(&fixture.viewer), before);
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_ai_on_but_unlicensed_is_a_403_naming_the_feature() {
        let (status, body) = status_and_body(ai_license_denial(true, false).unwrap()).await;
        assert_eq!(status, axum::http::StatusCode::FORBIDDEN);
        assert_eq!(body["code"], 40001);
        assert_eq!(body["error_detail"], "ai_assistant");
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_ai_off_or_licensed_is_not_a_license_denial() {
        assert!(ai_license_denial(false, false).is_none());
        assert!(ai_license_denial(false, true).is_none());
        assert!(ai_license_denial(true, true).is_none());
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_a_started_analysis_is_a_202_naming_the_run() {
        let (status, body) = status_and_body(rca_started_response("2abc".to_string())).await;
        assert_eq!(status, axum::http::StatusCode::ACCEPTED);
        assert_eq!(
            body,
            serde_json::json!({"message": "Analysis started", "run_id": "2abc"})
        );
    }

    /// The trigger answers 202 once the run exists; a launch that fails afterwards (no agent at
    /// the configured URL) still ends that run as failed with its code.
    #[cfg(all(feature = "enterprise", not(feature = "cloud")))]
    #[tokio::test]
    async fn test_a_trigger_answers_202_and_a_failed_launch_still_ends_the_run() {
        use axum::http::StatusCode;

        let conn = steering_tables().await;
        let org = steering_org("trigger202");
        steering_incident(conn, &org, "inc_1", None).await;
        let (status, body) = status_and_body(
            trigger_incident_rca(
                Path((org.clone(), sid(&org, "inc_1"))),
                Headers(UserEmail {
                    user_id: STEER_ROOT.to_string(),
                }),
                Query(TriggerRcaQuery {
                    build_on_previous: false,
                }),
                axum::body::Bytes::new(),
            )
            .await,
        )
        .await;
        assert_eq!(status, StatusCode::ACCEPTED, "{body}");
        let runs = settled_runs(conn, &org, "inc_1").await;
        assert_eq!(runs.len(), 1, "{runs:?}");
        assert_eq!(body["run_id"], runs[0].run_id.as_str());
        assert_eq!(runs[0].state, "failed");
        let error = infra::table::rca_runs::decode::<serde_json::Value>(runs[0].error.as_deref())
            .expect("the failed launch is on the run");
        assert!(
            error["code"].as_str().is_some_and(|code| !code.is_empty()),
            "{error}"
        );
    }

    /// The global SQLite meta store with the run, chat and incident tables; the case guard reads
    /// the last.
    #[cfg(feature = "enterprise")]
    async fn thread_tables() -> &'static sea_orm::DatabaseConnection {
        use infra::table::entity::{ai_chat_sessions, alert_incidents, rca_runs};
        use sea_orm::{ConnectionTrait, Schema};

        let cfg = config::get_config();
        assert!(
            cfg.common.meta_store.is_empty() || cfg.common.meta_store == "sqlite",
            "the thread route test needs the default SQLite meta store, found {:?}",
            cfg.common.meta_store
        );
        std::fs::create_dir_all(&cfg.common.data_db_dir).unwrap();
        let conn = infra::db::get_orm_client_rw().await;
        let backend = conn.get_database_backend();
        let schema = Schema::new(backend);
        for mut table in [
            schema.create_table_from_entity(rca_runs::Entity),
            schema.create_table_from_entity(infra::table::entity::rca_delivery_obligations::Entity),
            schema.create_table_from_entity(infra::table::entity::rca_skipped_pages::Entity),
            schema.create_table_from_entity(ai_chat_sessions::Entity),
            schema.create_table_from_entity(alert_incidents::Entity),
        ] {
            conn.execute(backend.build(table.if_not_exists()))
                .await
                .unwrap();
        }
        conn
    }

    #[cfg(feature = "enterprise")]
    fn thread_run(
        org_id: &str,
        run_id: &str,
        incident_id: &str,
        session_id: Option<&str>,
    ) -> infra::table::entity::rca_runs::Model {
        infra::table::entity::rca_runs::Model {
            run_id: run_id.to_string(),
            org_id: org_id.to_string(),
            subject_type: "incident".to_string(),
            subject_id: incident_id.to_string(),
            incident_id: Some(incident_id.to_string()),
            trigger: "manual".to_string(),
            mode: "fresh".to_string(),
            started_by: "a.rao@acme.io".to_string(),
            guidance: None,
            state: "completed".to_string(),
            started_at: 1_000,
            updated_at: 2_000,
            ended_at: Some(2_000),
            cancelled_by: None,
            outcome: None,
            confidence: None,
            report: Some("report".to_string()),
            result: None,
            error: None,
            session_id: session_id.map(str::to_string),
            stats: None,
            stage: None,
            stage_index: None,
            context_used: Some(serde_json::json!({"history_read": false}).to_string()),
            continuations: 0,
            oncall_subjects: None,
            input_deadline_at: None,
            pending_question_id: None,
            questions_asked: 0,
            deadline_closed_at: None,
            run_number: None,
            fenced: false,
        }
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_the_thread_route_answers_by_run_and_session() {
        use axum::http::StatusCode;
        use infra::table::entity::{ai_chat_sessions, rca_runs};
        use sea_orm::{ActiveModelTrait, EntityTrait};

        let conn = thread_tables().await;
        let org = format!(
            "thread_{}",
            infra::table::rca_runs::new_run_id().to_lowercase()
        );
        let (legacy, live, expired) = ("run_legacy", "run_live", "run_expired");
        let (never_started, failed_later) = ("run_never_started", "run_failed_later");
        let failed = |run_id: &str, session: &str, code: &str| {
            let mut run = thread_run(&org, run_id, "inc_1", Some(session));
            run.state = "failed".to_string();
            run.report = None;
            run.error = Some(serde_json::json!({"code": code, "reason": "r"}).to_string());
            run
        };
        for run in [
            thread_run(&org, legacy, "inc_1", None),
            thread_run(&org, live, "inc_1", Some("ses_live")),
            thread_run(&org, expired, "inc_1", Some("ses_gone")),
            failed(never_started, "ses_never", "turn_limit"),
            failed(failed_later, "ses_lost", "agent_error"),
        ] {
            rca_runs::Entity::insert(rca_runs::ActiveModel::from(run).reset_all())
                .exec(conn)
                .await
                .unwrap();
        }
        // The org shows no tool input/output; cached, as the route reads it.
        let settings_key = format!("/organization/setting/{org}");
        common::infra::config::ORGANIZATION_SETTING
            .write()
            .await
            .insert(settings_key.clone(), Default::default());
        let session = ai_chat_sessions::Model {
            org_id: org.clone(),
            session_id: "ses_live".to_string(),
            user_id: "sys".to_string(),
            user_email: "sys@acme.io".to_string(),
            opencode_session_id: None,
            agent_type: "sre-rca".to_string(),
            title: "Analyze incident inc_1".to_string(),
            title_source: "prompt".to_string(),
            status: "active".to_string(),
            created_at: 1_000,
            updated_at: 1_500,
            first_event_at: None,
            last_event_at: None,
            last_committed_seq: 41,
            session_epoch: 1,
            last_turn_id: None,
            forked_from_share: None,
            fork_seed_seq: None,
            replica_purged_at: None,
            pinned: false,
            pinned_at: None,
            seed: None,
            search_text: None,
            branched_from: None,
        };
        ai_chat_sessions::Entity::insert(ai_chat_sessions::ActiveModel::from(session).reset_all())
            .exec(conn)
            .await
            .unwrap();

        let read = |incident: &str, run: &str, known: Option<&str>| {
            get_incident_rca_thread(
                Path((org.clone(), incident.to_string(), run.to_string())),
                Headers(UserEmail {
                    user_id: "analyst@acme.io".to_string(),
                }),
                Query(RcaThreadQuery {
                    known_version: known.map(str::to_string),
                }),
            )
        };

        let (status, _) = status_and_body(read("inc_2", legacy, None).await).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "another incident's run");
        let (status, _) = status_and_body(read("inc_1", "run_unknown", None).await).await;
        assert_eq!(status, StatusCode::NOT_FOUND);

        let (status, body) = status_and_body(read("inc_1", legacy, None).await).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["transcript"], "none");
        assert_eq!(body["run_id"], legacy);
        assert_eq!(body["steps"], serde_json::json!([]));
        assert_eq!(body["state_version"], "-1.0.2000");
        assert_eq!(body["active"], false);

        let (status, body) = status_and_body(read("inc_1", expired, None).await).await;
        assert_eq!(status, StatusCode::GONE);
        assert_eq!(body["error_code"], "transcript_expired");

        // A run whose turn never started has a session id but never had a session.
        for code in ["turn_limit", "credentials", "agent_unavailable", "busy"] {
            let run_id = format!("run_start_{code}");
            let run = failed(&run_id, &format!("ses_{code}"), code);
            rca_runs::Entity::insert(rca_runs::ActiveModel::from(run).reset_all())
                .exec(conn)
                .await
                .unwrap();
            let (status, body) = status_and_body(read("inc_1", &run_id, None).await).await;
            assert_eq!(status, StatusCode::OK, "{code}");
            assert_eq!(body["transcript"], "none", "{code}");
        }
        let (status, body) = status_and_body(read("inc_1", never_started, None).await).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["transcript"], "none");
        assert_eq!(body["steps"], serde_json::json!([]));
        let (status, body) = status_and_body(read("inc_1", failed_later, None).await).await;
        assert_eq!(
            status,
            StatusCode::GONE,
            "a run that had a turn lost its transcript"
        );
        assert_eq!(body["error_code"], "transcript_expired");

        let (status, body) = status_and_body(read("inc_1", live, Some("41.1500.2000")).await).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            body,
            serde_json::json!({"not_modified": true, "state_version": "41.1500.2000"})
        );

        // With the setting on, the version names it, so the copy above is stale.
        common::infra::config::ORGANIZATION_SETTING
            .write()
            .await
            .insert(
                settings_key,
                common::meta::organization::OrganizationSetting {
                    ai_rca_thread_tool_output: true,
                    ..Default::default()
                },
            );
        let (status, body) =
            status_and_body(read("inc_1", live, Some("41.1500.2000.io")).await).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            body,
            serde_json::json!({"not_modified": true, "state_version": "41.1500.2000.io"})
        );
    }

    #[cfg(feature = "enterprise")]
    fn stored_record() -> serde_json::Value {
        use config::meta::oncall::{
            confidence::{ToolCallRecord, signal_class, stream_type},
            rca_run::{
                EndedBy, LedgerCall, LedgerTool, RunEndInput, evidence_target, parse_submit,
                record_run_end, summarize_result,
            },
        };
        use serde_json::json;

        const SQL: &str = "SELECT count(*) FROM app_logs WHERE level = 'error'";
        let e1 = json!({"id": "e1", "tool": "SearchSQL", "query": SQL, "polarity": "supports", "strength": "decisive", "observation": "errors began at 10:02"});
        let e9 = json!({"id": "e9", "tool": "SearchSQL", "query": "SELECT 2", "polarity": "supports", "strength": "supporting", "observation": "never ran"});
        let calls = [
            LedgerCall {
                seq: 3,
                part_id: String::new(),
                at_us: 1_000,
                tool: LedgerTool::Hypothesis,
                input: json!({"id": "h1", "statement": "The pool ran dry", "status": "testing", "reason": "r1", "evidence": [e1.clone()]}),
            },
            LedgerCall {
                seq: 7,
                part_id: String::new(),
                at_us: 2_000,
                tool: LedgerTool::Hypothesis,
                input: json!({"id": "h1", "statement": "The pool ran dry", "status": "root_cause", "reason": "r2", "evidence": [e1, e9], "trigger_steer_id": "stg_1"}),
            },
            LedgerCall {
                seq: 9,
                part_id: String::new(),
                at_us: 3_000,
                tool: LedgerTool::BlindSpot,
                input: json!({"id": "b1", "axis": "other", "title": "Feature-flag history", "why": "w", "fix": "connect_toolset"}),
            },
        ];
        let input =
            json!({"org_id": "default", "type": "logs", "request_body": {"query": {"sql": SQL}}});
        let (result_summary, result_count) = summarize_result(
            "SearchSQL",
            &json!({"took": 3, "hits": [{}, {}], "total": 2}),
        );
        let tool_log = [ToolCallRecord {
            call_id: "call_1".to_string(),
            tool: "SearchSQL".to_string(),
            key_arg: SQL.to_string(),
            stream_type: stream_type("SearchSQL", &input),
            success: true,
            result_count,
            started_at_us: 900,
            duration_ms: 41,
            error_type: None,
            signal: signal_class("SearchSQL", &input),
            target: evidence_target("SearchSQL", &input),
            observed: None,
            change_rows: None,
            coverage: None,
            replay_source_incomplete: Some(false),
            capture: None,
            result_summary,
        }];
        let submit = parse_submit(&json!({
            "markdown": "report",
            "verdict": {
                "probable_cause": "The pool ran dry",
                "claimed_confidence": "high",
                "claimed_outcome": "root_cause_identified",
                "page_recommendation": {"action": "page", "reason": "r"},
                "report_ref": "report",
                "proposed_actions": [
                    {"title": "Scale", "kind": "scale", "detail": "Add capacity", "evidence_ids": ["e1"]}
                ],
                "next_step": {"leads": ["B1"], "why": "Check the pool", "evidence_ids": ["e1"]},
            },
            "timeline": [{"at": 500, "text": "Errors began", "status": "confirmed", "evidence_ids": ["e1"]}],
        }))
        .unwrap();
        let end = record_run_end(&RunEndInput {
            submit: Some(&submit),
            calls: &calls,
            tool_log: &tool_log,
            stages_run: &[],
            ended_by: EndedBy::Agent,
            completed: true,
            steer_authors: &std::collections::BTreeMap::from([(
                "stg_1".to_string(),
                "a.rao@acme.io".to_string(),
            )]),
            ended_at_us: 0,
        });
        serde_json::to_value(end.record).unwrap()
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_the_summary_route_answers_by_run_record_and_session() {
        use axum::http::StatusCode;
        use infra::table::entity::{ai_chat_sessions, rca_runs};
        use sea_orm::{ActiveModelTrait, EntityTrait};
        use serde_json::json;

        let conn = thread_tables().await;
        let org = format!(
            "summary_{}",
            infra::table::rca_runs::new_run_id().to_lowercase()
        );
        let live = |run_id: &str, session: Option<&str>| {
            let mut run = thread_run(&org, run_id, "inc_1", session);
            run.state = "running".to_string();
            run.ended_at = None;
            run.report = None;
            run
        };
        let mut recorded = thread_run(&org, "run_recorded", "inc_1", Some("ses_gone"));
        recorded.result = Some(stored_record().to_string());
        let mut unreadable = thread_run(&org, "run_unreadable", "inc_1", None);
        unreadable.result = Some(json!({"schema_version": "one", "ledger": 5}).to_string());
        let mut never_started = live("run_live_never", Some("ses_never"));
        never_started.error = Some(json!({"code": "turn_limit", "reason": "r"}).to_string());
        for run in [
            recorded,
            unreadable,
            thread_run(&org, "run_sum_legacy", "inc_1", None),
            live("run_live_bare", None),
            live("run_live_gone", Some("ses_gone")),
            live("run_sum_live", Some("ses_live")),
            never_started,
        ] {
            rca_runs::Entity::insert(rca_runs::ActiveModel::from(run).reset_all())
                .exec(conn)
                .await
                .unwrap();
        }
        let session = ai_chat_sessions::Model {
            org_id: org.clone(),
            session_id: "ses_live".to_string(),
            user_id: "sys".to_string(),
            user_email: "sys@acme.io".to_string(),
            opencode_session_id: None,
            agent_type: "sre-rca".to_string(),
            title: "Analyze incident inc_1".to_string(),
            title_source: "prompt".to_string(),
            status: "active".to_string(),
            created_at: 1_000,
            updated_at: 1_500,
            first_event_at: None,
            last_event_at: None,
            last_committed_seq: 41,
            session_epoch: 1,
            last_turn_id: None,
            forked_from_share: None,
            fork_seed_seq: None,
            replica_purged_at: None,
            pinned: false,
            pinned_at: None,
            seed: None,
            search_text: None,
            branched_from: None,
        };
        ai_chat_sessions::Entity::insert(ai_chat_sessions::ActiveModel::from(session).reset_all())
            .exec(conn)
            .await
            .unwrap();

        let read = |incident: &str, run: &str, known: Option<&str>| {
            get_incident_rca_summary(
                Path((org.clone(), incident.to_string(), run.to_string())),
                Headers(UserEmail {
                    user_id: "analyst@acme.io".to_string(),
                }),
                Query(RcaThreadQuery {
                    known_version: known.map(str::to_string),
                }),
                axum::http::HeaderMap::new(),
            )
        };

        let (status, _) = status_and_body(read("inc_2", "run_recorded", None).await).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "another incident's run");
        let (status, _) = status_and_body(read("inc_1", "run_unknown", None).await).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "an unknown run");

        let (status, body) = status_and_body(read("inc_1", "run_recorded", None).await).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["run_id"], "run_recorded");
        assert_eq!(body["state"], "completed");
        assert_eq!(body["state_version"], "-1.0.2000");
        assert_eq!(body["not_modified"], false);
        assert_eq!(body["legacy"], false);
        let card = &body["card"];
        assert_eq!(card["outcome"], "root_cause_identified");
        assert_eq!(card["outcome_reason"], "root_cause_graded");
        assert_eq!(card["headline"], "The pool ran dry");
        assert_eq!(card["band"], "medium");
        assert_eq!(
            card["confidence"],
            json!({
                "claimed": "high",
                "evidence": "medium",
                "evidence_reason": "1 decisive source (logs)",
                "next_level": "High needs a second decisive source and a ruled-out alternative",
                "caps": [],
            })
        );
        assert!(card["leading"].is_null() && card["verdict_so_far"].is_null());
        assert_eq!(
            body["timeline"],
            json!([{"at": 500, "text": "Errors began", "status": "confirmed", "evidence_numbers": [1]}])
        );
        let h1 = &body["hypotheses"][0];
        assert_eq!(h1["id"], "h1");
        assert_eq!(h1["status"], "root_cause");
        assert_eq!(h1["reason"], "r2");
        assert_eq!(h1["evidence_numbers"], json!([1]));
        assert_eq!(h1["unverified_ids"], json!(["e9"]));
        assert_eq!(h1["first_seen_seq"], 3);
        assert!(h1.get("label").is_none(), "F10: no server label");
        assert_eq!(
            h1["history"],
            json!([
                {"at": 1_000, "status": "testing"},
                {"at": 2_000, "status": "root_cause", "steered_by": "a.rao@acme.io"},
            ])
        );
        let e = &body["evidence"][0];
        assert_eq!(e["number"], 1);
        assert_eq!(e["ids"], json!(["e1"]));
        assert_eq!(e["target"], "logs");
        assert_eq!(e["decisive"], true);
        assert_eq!(e["link"]["signal"], "logs");
        assert_eq!(e["link"]["streams"], json!(["app_logs"]));
        assert_eq!(
            e["link"]["sql"],
            "SELECT count(*) FROM app_logs WHERE level = 'error'"
        );
        assert_eq!(e["result_summary"], "2 rows · took 3 ms");
        assert_eq!(
            e["citations"],
            json!([{"hypothesis_id": "h1", "evidence_id": "e1", "polarity": "supports", "strength": "decisive", "observation": "errors began at 10:02"}])
        );
        assert_eq!(body["unverified"][0]["evidence_id"], "e9");
        assert_eq!(body["unverified"][0]["reason"], "not_run");
        assert_eq!(
            body["blind_spots"],
            json!([{"id": "b1", "axis": "other", "title": "Feature-flag history", "why": "w", "fix": "connect_toolset"}])
        );

        // No result, or one that does not read, is a legacy run.
        for run_id in ["run_sum_legacy", "run_unreadable"] {
            let (status, body) = status_and_body(read("inc_1", run_id, None).await).await;
            assert_eq!(status, StatusCode::OK, "{run_id}");
            assert_eq!(body["legacy"], true, "{run_id}");
            assert_eq!(body["state"], "completed", "{run_id}");
            assert!(body["card"]["outcome"].is_null(), "{run_id}");
            assert!(body["card"]["band"].is_null(), "{run_id}");
            assert_eq!(body["hypotheses"], json!([]), "{run_id}");
        }

        let (status, body) =
            status_and_body(read("inc_1", "run_recorded", Some("-1.0.2000")).await).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            body,
            json!({"run_id": "run_recorded", "state_version": "-1.0.2000", "not_modified": true})
        );

        // A live run with no session yet: an empty live summary, no grade or outcome.
        let (status, body) = status_and_body(read("inc_1", "run_live_bare", None).await).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["state"], "running");
        assert_eq!(body["legacy"], false);
        assert_eq!(body["state_version"], "-1.0.2000");
        assert!(body["card"]["band"].is_null() && body["card"]["outcome"].is_null());
        assert_eq!(body["hypotheses"], json!([]));
        assert_eq!(body["timeline"], json!([]));

        let (status, body) = status_and_body(read("inc_1", "run_live_gone", None).await).await;
        assert_eq!(status, StatusCode::GONE);
        assert_eq!(body["error_code"], "transcript_expired");
        let (status, body) = status_and_body(read("inc_1", "run_live_never", None).await).await;
        assert_eq!(
            status,
            StatusCode::OK,
            "a turn that never started had no transcript"
        );
        assert_eq!(body["legacy"], false);
        assert_eq!(body["hypotheses"], json!([]));

        // A live run's version is the thread's, without the tool output setting.
        let (status, body) =
            status_and_body(read("inc_1", "run_sum_live", Some("41.1500.2000")).await).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            body,
            json!({"run_id": "run_sum_live", "state_version": "41.1500.2000", "not_modified": true})
        );
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_an_ended_run_without_its_record_reads_its_session() {
        use axum::http::StatusCode;
        use infra::table::entity::{ai_chat_sessions, rca_runs};
        use sea_orm::{ActiveModelTrait, EntityTrait};
        use serde_json::json;

        let conn = thread_tables().await;
        let org = format!(
            "partial_{}",
            infra::table::rca_runs::new_run_id().to_lowercase()
        );
        let ended = |run_id: &str, state: &str, session: Option<&str>| {
            let mut run = thread_run(&org, run_id, "inc_1", session);
            run.state = state.to_string();
            run.report = None;
            run
        };
        for run in [
            ended("run_part_cancelled", "cancelled", Some("ses_partial")),
            ended("run_part_failed", "failed", Some("ses_partial")),
            ended("run_part_completed", "completed", Some("ses_partial")),
            ended("run_part_gone", "cancelled", Some("ses_missing")),
            ended("run_part_bare", "cancelled", None),
        ] {
            rca_runs::Entity::insert(rca_runs::ActiveModel::from(run).reset_all())
                .exec(conn)
                .await
                .unwrap();
        }
        let session = ai_chat_sessions::Model {
            org_id: org.clone(),
            session_id: "ses_partial".to_string(),
            user_id: "sys".to_string(),
            user_email: "sys@acme.io".to_string(),
            opencode_session_id: None,
            agent_type: "sre-rca".to_string(),
            title: "Analyze incident inc_1".to_string(),
            title_source: "prompt".to_string(),
            status: "active".to_string(),
            created_at: 1_000,
            updated_at: 1_700,
            first_event_at: None,
            last_event_at: None,
            last_committed_seq: 7,
            session_epoch: 1,
            last_turn_id: None,
            forked_from_share: None,
            fork_seed_seq: None,
            replica_purged_at: None,
            pinned: false,
            pinned_at: None,
            seed: None,
            search_text: None,
            branched_from: None,
        };
        ai_chat_sessions::Entity::insert(ai_chat_sessions::ActiveModel::from(session).reset_all())
            .exec(conn)
            .await
            .unwrap();
        let read = |run: &str, known: Option<&str>| {
            get_incident_rca_summary(
                Path((org.clone(), "inc_1".to_string(), run.to_string())),
                Headers(UserEmail {
                    user_id: "analyst@acme.io".to_string(),
                }),
                Query(RcaThreadQuery {
                    known_version: known.map(str::to_string),
                }),
                axum::http::HeaderMap::new(),
            )
        };

        // The session path: the version is the live formula over the session.
        for run_id in ["run_part_cancelled", "run_part_failed"] {
            let (status, body) = status_and_body(read(run_id, Some("7.1700.2000")).await).await;
            assert_eq!(status, StatusCode::OK, "{run_id}");
            assert_eq!(
                body,
                json!({"run_id": run_id, "state_version": "7.1700.2000", "not_modified": true}),
                "{run_id}"
            );
        }

        for run_id in ["run_part_completed", "run_part_gone", "run_part_bare"] {
            let (status, body) = status_and_body(read(run_id, None).await).await;
            assert_eq!(status, StatusCode::OK, "{run_id}");
            assert_eq!(body["legacy"], true, "{run_id}");
            assert_eq!(body["state_version"], "-1.0.2000", "{run_id}");
        }
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_a_failed_thread_read_maps_by_run_state_and_error() {
        use axum::http::StatusCode;
        use openobserve_core::ai_chat::ReadError;

        let gap = || ReadError::Gap {
            expected: 5,
            found: Some(7),
        };
        let incomplete = (StatusCode::GONE, "transcript_incomplete");
        let unavailable = (StatusCode::SERVICE_UNAVAILABLE, "history_unavailable");
        for (terminal, error, (status, code)) in [
            (true, gap(), incomplete),
            (
                true,
                ReadError::Divergence {
                    seq: 3,
                    a: "h1".to_string(),
                    b: "h2".to_string(),
                },
                incomplete,
            ),
            (true, ReadError::Corrupt("bad hash".to_string()), incomplete),
            (true, ReadError::Search("timeout".to_string()), unavailable),
            (true, ReadError::NoTimeRange, unavailable),
            (false, gap(), unavailable),
            // A lost tail of an ended run is served as a truncated thread; a running one waits.
            (
                false,
                ReadError::Gap {
                    expected: 5,
                    found: None,
                },
                unavailable,
            ),
            (
                false,
                ReadError::Corrupt("bad hash".to_string()),
                unavailable,
            ),
        ] {
            let label = format!("terminal={terminal} {error:?}");
            let error = openobserve_core::alerts::rca_live::PartError::read(
                "run_1", "ses_1", terminal, &error,
            );
            let (got, body) = status_and_body(part_error_response(&error)).await;
            assert_eq!(got, status, "{label}");
            assert_eq!(body["error_code"], code, "{label}");
            assert_eq!(body["code"], status.as_u16(), "{label}");
            let message = body["message"].as_str().unwrap();
            assert!(!message.is_empty(), "{label}");
            assert!(
                !message.contains("hash") && !message.contains("seq"),
                "{label}: {message}"
            );
        }
    }

    #[cfg(feature = "enterprise")]
    const STEER_ROOT: &str = "root@steering.incidents.test";
    /// Fails it while the incident exists: `check_permissions` finds no user record.
    #[cfg(feature = "enterprise")]
    const STEER_READER: &str = "reader@steering.incidents.test";

    #[cfg(feature = "enterprise")]
    async fn steering_tables() -> &'static sea_orm::DatabaseConnection {
        static TABLES: tokio::sync::OnceCell<()> = tokio::sync::OnceCell::const_new();
        TABLES
            .get_or_init(|| async {
                unsafe {
                    std::env::set_var("O2_INCIDENTS_ENABLED", "true");
                    std::env::set_var("O2_INCIDENTS_RCA_ENABLED", "true");
                    std::env::set_var("O2_AGENT_URL", "http://127.0.0.1:1");
                }
                o2_enterprise::enterprise::common::config::refresh_config().unwrap();
                let cfg = config::get_config();
                assert!(
                    cfg.common.meta_store.is_empty() || cfg.common.meta_store == "sqlite",
                    "the steering route tests need the default SQLite meta store, found {:?}",
                    cfg.common.meta_store
                );
                // Migrated like every other test here, so tables built from entities never collide.
                crate::request::security::tests::meta_store().await;
                // A start's triage hold lives on `scheduled_jobs`.
                infra::scheduler::init().await.unwrap();
                common::infra::config::ORG_USERS.insert(
                    format!("{}/{STEER_ROOT}", config::DEFAULT_ORG),
                    infra::table::org_users::OrgUserRecord::new(
                        config::DEFAULT_ORG,
                        STEER_ROOT,
                        config::meta::user::UserRole::Root,
                        "token",
                        None,
                    ),
                );
            })
            .await;
        infra::db::get_orm_client_rw().await
    }

    #[cfg(feature = "cloud")]
    #[tokio::test]
    async fn cloud_manual_and_resume_refusal_after_start_releases_the_page_without_usage() {
        use config::meta::{
            alerts::rca_runs::{RunMode, RunTrigger},
            oncall::{AnalysisStatus, ResponderRole, SubjectRef, SubjectType},
            triggers::{Trigger, TriggerModule, TriggerStatus},
        };
        use infra::table::entity::{oncall_responses, trial_quota_usage};
        use o2_enterprise::enterprise::oncall::escalation::EscalationTriggerData;
        use openobserve_core::{alerts::rca_runs, trial_quota};
        use sea_orm::{ConnectionTrait, Schema};
        let db = steering_tables().await;
        db.execute_unprepared(
            "CREATE TABLE IF NOT EXISTS customer_billings (
                id TEXT PRIMARY KEY, email TEXT NOT NULL, org_id TEXT NOT NULL,
                customer_id TEXT, subscription_id TEXT, subscription_type SMALLINT NOT NULL,
                session_id TEXT, metering_offset BIGINT NOT NULL, provider TEXT NOT NULL,
                end_date BIGINT, expiry_notified_stage SMALLINT
            )",
        )
        .await
        .unwrap();
        let backend = db.get_database_backend();
        let schema = Schema::new(backend);
        for mut table in [
            schema.create_table_from_entity(oncall_responses::Entity),
            schema.create_table_from_entity(trial_quota_usage::Entity),
        ] {
            db.execute(backend.build(table.if_not_exists()))
                .await
                .unwrap();
        }
        for trigger in [RunTrigger::Manual, RunTrigger::Resume] {
            let org = steering_org("cloud-refusal");
            let incident = sid(&org, "incident");
            steering_incident(db, &org, "incident", None).await;
            let feature = if trigger == RunTrigger::Manual {
                trial_quota::TrialQuotaFeature::NewIncident
            } else {
                trial_quota::TrialQuotaFeature::IncidentReAnalysis
            };
            trial_quota::set_limit(&org, 100).await.unwrap();
            trial_quota::precheck_ai_usage(&org, feature, STEER_ROOT)
                .await
                .unwrap();
            let started = rca_runs::start_run(rca_runs::StartRun {
                org_id: org.clone(),
                subject: rca_runs::RunSubject::Incident(incident.clone()),
                trigger,
                mode: RunMode::Fresh,
                started_by: STEER_ROOT.to_string(),
                guidance: Some("Check the deploy".to_string()),
                skip_cooldown: true,
                oncall_subjects: None,
                context_used: None,
                recipients: Vec::new(),
                page_key: None,
            })
            .await
            .unwrap();
            let rca_runs::StartOutcome::Started { run_id } = started else {
                panic!("{started:?}")
            };
            let subject = SubjectRef::new(SubjectType::Incident, &incident, 1);
            let record = infra::table::oncall_responses::open(
                &org,
                &subject,
                None,
                2,
                None,
                ResponderRole::Owner,
                None,
            )
            .await
            .unwrap();
            let mut hold = EscalationTriggerData::none();
            hold.analysis.status = AnalysisStatus::Pending;
            infra::scheduler::push(Trigger {
                org: org.clone(),
                module: TriggerModule::OncallEscalation,
                module_key: record.id.clone(),
                next_run_at: config::utils::time::now_micros() + 3_600_000_000,
                status: TriggerStatus::Waiting,
                data: hold.write(),
                ..Default::default()
            })
            .await
            .unwrap();
            trial_quota::set_limit(&org, 0).await.unwrap();
            let response = authorize_started_rca(
                &org,
                &incident,
                &run_id,
                trigger,
                feature,
                &trial_quota::AiUsageContext {
                    user_email: STEER_ROOT.to_string(),
                    incident_id: Some(incident.clone()),
                    ..Default::default()
                },
            )
            .await
            .err()
            .expect("billing refuses after the successful precheck");
            assert_eq!(response.status(), axum::http::StatusCode::PAYMENT_REQUIRED);
            let run = infra::table::rca_runs::get_rw(&org, &run_id)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(run.state, "failed");
            assert_eq!(run.error.as_ref().unwrap()["code"], "usage_denied");
            assert!(run.ended_at.is_some());
            assert_eq!(trial_quota::get_used(&org), 0);
            let guidance = infra::table::rca_steering::list_for_run(&org, &run_id)
                .await
                .unwrap();
            assert_eq!(guidance.len(), 1);
            assert_eq!(
                (guidance[0].status, guidance[0].status_reason),
                (
                    config::meta::alerts::rca_steering::SteerStatus::NotRead,
                    Some(config::meta::alerts::rca_steering::SteerStatusReason::RunFailed)
                )
            );
            let scheduled =
                infra::scheduler::get(&org, TriggerModule::OncallEscalation, &record.id)
                    .await
                    .unwrap();
            assert_eq!(
                EscalationTriggerData::read(&scheduled.data).analysis.status,
                AnalysisStatus::Skipped
            );
        }
    }

    /// A fresh org name for one test.
    #[cfg(feature = "enterprise")]
    fn steering_org(prefix: &str) -> String {
        format!(
            "{prefix}_{}",
            infra::table::rca_runs::new_run_id().to_lowercase()
        )
    }

    /// Incident and run ids are primary keys across orgs: each test's names are scoped to its org.
    #[cfg(feature = "enterprise")]
    fn sid(org_id: &str, name: &str) -> String {
        static IDS: std::sync::LazyLock<
            std::sync::Mutex<std::collections::HashMap<(String, String), String>>,
        > = std::sync::LazyLock::new(Default::default);
        IDS.lock()
            .unwrap()
            .entry((org_id.to_string(), name.to_string()))
            .or_insert_with(infra::table::rca_runs::new_run_id)
            .clone()
    }

    /// An open incident whose latest run is `rca_run_id`.
    #[cfg(feature = "enterprise")]
    async fn steering_incident(
        conn: &sea_orm::DatabaseConnection,
        org_id: &str,
        incident_id: &str,
        rca_run_id: Option<&str>,
    ) {
        use infra::table::entity::alert_incidents;
        use sea_orm::{ActiveModelTrait, EntityTrait};

        let now = config::utils::time::now_micros();
        let row = alert_incidents::Model {
            id: sid(org_id, incident_id),
            org_id: org_id.to_string(),
            number: None,
            status: "open".to_string(),
            severity: "P2".to_string(),
            group_values: serde_json::json!({}),
            key_type: "alert_id".to_string(),
            topology_context: None,
            first_alert_at: now,
            last_alert_at: now,
            resolved_at: None,
            alert_count: 1,
            title: Some("checkout errors".to_string()),
            assigned_to: None,
            acknowledged_by: None,
            acknowledged_at: None,
            created_at: now,
            updated_at: now,
            muted_by_downtime_id: None,
            rca_run_id: rca_run_id.map(|run_id| sid(org_id, run_id)),
            rca_state: None,
            rca_started_at: None,
            rca_updated_at: None,
            rca_outcome: None,
            rca_confidence: None,
            rca_summary: None,
            rca_off_reason: None,
            security_case: false,
            historical: false,
            last_detection_at: None,
            incident_type_id: None,
            ..Default::default()
        };
        alert_incidents::Entity::insert(alert_incidents::ActiveModel::from(row).reset_all())
            .exec(conn)
            .await
            .unwrap();
    }

    /// A run of `incident_id` in `state`, with no session (so no transcript and no ledger).
    #[cfg(feature = "enterprise")]
    async fn steering_run(
        conn: &sea_orm::DatabaseConnection,
        org_id: &str,
        run_id: &str,
        incident_id: &str,
        state: &str,
    ) {
        use infra::table::entity::rca_runs;
        use sea_orm::{ActiveModelTrait, EntityTrait};

        let mut run = thread_run(
            org_id,
            &sid(org_id, run_id),
            &sid(org_id, incident_id),
            None,
        );
        run.state = state.to_string();
        if matches!(state, "running" | "waiting_input") {
            run.ended_at = None;
            run.report = None;
        }
        rca_runs::Entity::insert(rca_runs::ActiveModel::from(run).reset_all())
            .exec(conn)
            .await
            .unwrap();
    }

    #[cfg(feature = "enterprise")]
    async fn steer_as(
        org_id: &str,
        incident_id: &str,
        run_id: &str,
        user: &str,
        body: &str,
    ) -> Response {
        steer_incident_rca_run(
            Path((
                org_id.to_string(),
                sid(org_id, incident_id),
                sid(org_id, run_id),
            )),
            Headers(UserEmail {
                user_id: user.to_string(),
            }),
            axum::body::Bytes::from(body.to_string()),
        )
        .await
    }

    #[cfg(feature = "enterprise")]
    async fn steering_as(
        org_id: &str,
        incident_id: &str,
        run_id: &str,
        user: &str,
    ) -> (axum::http::StatusCode, serde_json::Value) {
        status_and_body(
            get_incident_rca_steering(
                Path((
                    org_id.to_string(),
                    sid(org_id, incident_id),
                    sid(org_id, run_id),
                )),
                Headers(UserEmail {
                    user_id: user.to_string(),
                }),
            )
            .await,
        )
        .await
    }

    #[cfg(feature = "enterprise")]
    async fn steer_rows(
        org_id: &str,
        run_id: &str,
    ) -> Vec<config::meta::alerts::rca_steering::SteerRecord> {
        infra::table::rca_steering::list_for_run(org_id, &sid(org_id, run_id))
            .await
            .unwrap()
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_a_steer_to_a_live_run_answers_201_with_the_row_and_run_state() {
        use axum::http::StatusCode;

        let conn = steering_tables().await;
        let org = steering_org("steer201");
        steering_incident(conn, &org, "inc_1", Some("run_live")).await;
        steering_run(conn, &org, "run_live", "inc_1", "running").await;

        let (status, body) = status_and_body(
            steer_as(
                &org,
                "inc_1",
                "run_live",
                STEER_ROOT,
                r#"{"text":"  We raised the orders pool to 150 on Oct 8  ","kind":"message"}"#,
            )
            .await,
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "{body}");
        let mut keys: Vec<&str> = body
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(keys, ["run_state", "steer"]);
        assert_eq!(body["run_state"], "running");
        let steer = &body["steer"];
        let steer_id = steer["steer_id"].as_str().unwrap();
        assert!(
            regex::Regex::new(r"^stg_[0-9A-Za-z]{27}$")
                .unwrap()
                .is_match(steer_id),
            "{steer_id}"
        );
        assert_eq!(steer["org_id"], org.as_str());
        assert_eq!(steer["run_id"], sid(&org, "run_live"));
        assert_eq!(steer["incident_id"], sid(&org, "inc_1"));
        assert_eq!(steer["author_email"], STEER_ROOT);
        assert_eq!(steer["kind"], "message");
        assert!(steer["action"].is_null() && steer["hypothesis_id"].is_null());
        assert_eq!(steer["text"], "We raised the orders pool to 150 on Oct 8");
        assert_eq!(steer["status"], "rejected");
        assert_eq!(steer["status_reason"], "agent_unreachable");
        assert!(steer["created_at"].as_i64().unwrap() > 0);
        assert!(steer["delivered_at"].is_null());

        let rows = steer_rows(&org, "run_live").await;
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].steer_id, steer_id);
        assert_eq!(
            serde_json::to_value(&rows[0]).unwrap(),
            *steer,
            "the answer is the stored row"
        );
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_an_invalid_steer_body_is_400_with_its_code() {
        use axum::http::StatusCode;

        let conn = steering_tables().await;
        let org = steering_org("steer400");
        steering_incident(conn, &org, "inc_1", Some("run_live")).await;
        steering_run(conn, &org, "run_live", "inc_1", "running").await;

        let too_long = serde_json::json!({"text": "é".repeat(2001), "kind": "message"}).to_string();
        for (body, code) in [
            (
                r#"{"text":"hi","kind":"message","author_email":"x@acme.io"}"#,
                "invalid_body",
            ),
            (
                r#"{"text":"hi","kind":"message","priority":1}"#,
                "invalid_body",
            ),
            ("not json", "invalid_body"),
            (r#"{"text":"   ","kind":"message"}"#, "invalid_text"),
            (r#"{"kind":"message"}"#, "invalid_text"),
            (too_long.as_str(), "invalid_text"),
            (r#"{"text":"hi","kind":"answer"}"#, "invalid_kind"),
            (r#"{"text":"hi","kind":"guidance"}"#, "invalid_kind"),
            (r#"{"text":"hi","kind":"shout"}"#, "invalid_kind"),
            (
                r#"{"text":"hi","kind":"message","action":"disprove"}"#,
                "invalid_action",
            ),
            (
                r#"{"text":"hi","kind":"message","hypothesis_id":"h1"}"#,
                "invalid_action",
            ),
            (
                r#"{"kind":"hypothesis_action","hypothesis_id":"h1"}"#,
                "invalid_action",
            ),
            (
                r#"{"kind":"hypothesis_action","action":"explode","hypothesis_id":"h1"}"#,
                "invalid_action",
            ),
            (
                r#"{"kind":"hypothesis_action","action":"disprove"}"#,
                "invalid_action",
            ),
            (
                r#"{"kind":"hypothesis_action","action":"disprove","hypothesis_id":"h9"}"#,
                "unknown_hypothesis",
            ),
        ] {
            let label: String = body.chars().take(80).collect();
            let (status, answer) =
                status_and_body(steer_as(&org, "inc_1", "run_live", STEER_ROOT, body).await).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{label}: {answer}");
            assert_eq!(answer["code"], 400, "{label}");
            assert_eq!(answer["error_code"], code, "{label}: {answer}");
            assert!(answer.get("retry_after_secs").is_none(), "{label}");
        }
        assert!(steer_rows(&org, "run_live").await.is_empty());

        // Counts scalar values, not bytes: 2,000 two-byte characters are 4,000 bytes.
        let longest = serde_json::json!({"text": "é".repeat(2000), "kind": "message"}).to_string();
        let (status, answer) =
            status_and_body(steer_as(&org, "inc_1", "run_live", STEER_ROOT, &longest).await).await;
        assert_eq!(status, StatusCode::CREATED, "{answer}");
        assert_eq!(
            answer["steer"]["text"].as_str().unwrap().chars().count(),
            2000
        );
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_steering_needs_the_rca_permission_and_a_known_run() {
        use axum::http::StatusCode;

        let conn = steering_tables().await;
        let org = steering_org("steer403");
        steering_incident(conn, &org, "inc_1", Some("run_live")).await;
        steering_incident(conn, &org, "inc_2", None).await;
        steering_run(conn, &org, "run_live", "inc_1", "running").await;
        let message = r#"{"text":"Check the orders pool","kind":"message"}"#;

        let (status, body) =
            status_and_body(steer_as(&org, "inc_1", "run_live", STEER_READER, message).await).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
        assert!(steer_rows(&org, "run_live").await.is_empty());

        // The handler checks the grant first, so a reader learns nothing about other incidents.
        for (user, want) in [
            (STEER_ROOT, StatusCode::NOT_FOUND),
            (STEER_READER, StatusCode::FORBIDDEN),
        ] {
            let (status, body) =
                status_and_body(steer_as(&org, "inc_unknown", "run_live", user, message).await)
                    .await;
            assert_eq!(status, want, "{user}: {body}");
        }
        for (incident, run) in [("inc_1", "run_unknown"), ("inc_2", "run_live")] {
            let (status, body) =
                status_and_body(steer_as(&org, incident, run, STEER_ROOT, message).await).await;
            assert_eq!(status, StatusCode::NOT_FOUND, "{incident}/{run}: {body}");
        }
        assert!(steer_rows(&org, "run_live").await.is_empty());
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_a_run_that_takes_no_messages_is_409_and_gets_no_row() {
        use axum::http::StatusCode;
        use infra::table::entity::rca_runs;
        use sea_orm::{ActiveModelTrait, EntityTrait};

        let conn = steering_tables().await;
        let org = steering_org("steer409");
        steering_incident(conn, &org, "inc_done", Some("run_done")).await;
        steering_run(conn, &org, "run_done", "inc_done", "completed").await;
        steering_incident(conn, &org, "inc_newer", Some("run_newer")).await;
        steering_run(conn, &org, "run_older", "inc_newer", "running").await;
        steering_run(conn, &org, "run_newer", "inc_newer", "running").await;
        steering_incident(conn, &org, "inc_closing", Some("run_closing")).await;
        let mut closing = thread_run(
            &org,
            &sid(&org, "run_closing"),
            &sid(&org, "inc_closing"),
            None,
        );
        closing.state = "running".to_string();
        closing.ended_at = None;
        closing.report = None;
        closing.deadline_closed_at = Some(config::utils::time::now_micros());
        rca_runs::Entity::insert(rca_runs::ActiveModel::from(closing).reset_all())
            .exec(conn)
            .await
            .unwrap();

        let message = r#"{"text":"Check the orders pool","kind":"message"}"#;
        for (incident, run, code) in [
            ("inc_done", "run_done", "run_not_steerable"),
            ("inc_newer", "run_older", "run_not_steerable"),
            ("inc_closing", "run_closing", "run_closing"),
        ] {
            let (status, body) =
                status_and_body(steer_as(&org, incident, run, STEER_ROOT, message).await).await;
            assert_eq!(status, StatusCode::CONFLICT, "{run}: {body}");
            assert_eq!(body["code"], 409, "{run}");
            assert_eq!(body["error_code"], code, "{run}");
            assert!(steer_rows(&org, run).await.is_empty(), "{run}");
        }
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_a_second_message_within_5_seconds_is_429_with_retry_after() {
        use axum::http::StatusCode;

        let conn = steering_tables().await;
        let org = steering_org("steer429");
        steering_incident(conn, &org, "inc_1", Some("run_live")).await;
        steering_run(conn, &org, "run_live", "inc_1", "running").await;
        let message = r#"{"text":"Check the orders pool","kind":"message"}"#;

        let first = steer_as(&org, "inc_1", "run_live", STEER_ROOT, message).await;
        assert_eq!(first.status(), StatusCode::CREATED);
        tokio::time::sleep(std::time::Duration::from_secs(1)).await;

        let second = steer_as(&org, "inc_1", "run_live", STEER_ROOT, message).await;
        let header = second
            .headers()
            .get(axum::http::header::RETRY_AFTER)
            .map(|value| value.to_str().unwrap().to_string());
        let (status, body) = status_and_body(second).await;
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS, "{body}");
        assert_eq!(body["code"], 429);
        assert_eq!(body["error_code"], "rate_limited");
        let retry_after = body["retry_after_secs"].as_u64().unwrap();
        assert!((4..=5).contains(&retry_after), "{retry_after}");
        assert_eq!(header, Some(retry_after.to_string()));
        assert_eq!(steer_rows(&org, "run_live").await.len(), 1);
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_the_steering_view_lists_rows_and_who_can_steer() {
        use axum::http::StatusCode;
        use config::meta::alerts::rca_steering::{
            SteerKind, SteerRecord, SteerStatus, SteerStatusReason,
        };
        use infra::table::entity::rca_runs;
        use sea_orm::{ActiveModelTrait, EntityTrait};

        let conn = steering_tables().await;
        let org = steering_org("steering");
        steering_incident(conn, &org, "inc_1", Some("run_live")).await;
        steering_run(conn, &org, "run_done", "inc_1", "completed").await;
        steering_run(conn, &org, "run_live", "inc_1", "running").await;
        steering_incident(conn, &org, "inc_wait", Some("run_wait")).await;
        steering_run(conn, &org, "run_wait", "inc_wait", "waiting_input").await;
        steering_incident(conn, &org, "inc_closing", Some("run_closing")).await;
        let mut closing = thread_run(
            &org,
            &sid(&org, "run_closing"),
            &sid(&org, "inc_closing"),
            None,
        );
        closing.state = "running".to_string();
        closing.ended_at = None;
        closing.report = None;
        closing.deadline_closed_at = Some(config::utils::time::now_micros());
        rca_runs::Entity::insert(rca_runs::ActiveModel::from(closing).reset_all())
            .exec(conn)
            .await
            .unwrap();

        let row = |steer_id: &str, created_at: i64, status: SteerStatus| SteerRecord {
            org_id: org.clone(),
            steer_id: steer_id.to_string(),
            run_id: sid(&org, "run_live"),
            incident_id: sid(&org, "inc_1"),
            author_email: "a.rao@acme.io".to_string(),
            kind: SteerKind::Message,
            action: None,
            hypothesis_id: None,
            question_id: None,
            text: format!("message {steer_id}"),
            status,
            status_reason: None,
            created_at,
            delivered_at: None,
            read_at: None,
            acted_at: None,
            agent_note: None,
            opencode_message_id: None,
        };
        let mut applied = row("stg_applied", 2_000, SteerStatus::Applied);
        applied.delivered_at = Some(2_100);
        applied.read_at = Some(2_200);
        applied.acted_at = Some(2_300);
        applied.agent_note = Some("checked the pool first".to_string());
        let mut rejected = row("stg_rejected", 1_000, SteerStatus::Rejected);
        rejected.status_reason = Some(SteerStatusReason::AgentUnreachable);
        for record in [&applied, &rejected] {
            infra::table::rca_steering::insert(record).await.unwrap();
        }
        let stored = steer_rows(&org, "run_live").await;

        let (status, root_view) = steering_as(&org, "inc_1", "run_live", STEER_ROOT).await;
        assert_eq!(status, StatusCode::OK, "{root_view}");
        assert_eq!(
            root_view,
            serde_json::json!({
                "items": [
                    serde_json::to_value(&rejected).unwrap(),
                    serde_json::to_value(&applied).unwrap(),
                ],
                "open_question": null,
                "can_steer": true,
            })
        );

        // The reader sees the thread's messages but no steer box.
        let (status, reader_view) = steering_as(&org, "inc_1", "run_live", STEER_READER).await;
        assert_eq!(status, StatusCode::OK, "{reader_view}");
        assert_eq!(reader_view["items"], root_view["items"]);
        assert_eq!(reader_view["can_steer"], false);

        for (incident, run, can_steer) in [
            ("inc_1", "run_done", false),
            ("inc_wait", "run_wait", true),
            ("inc_closing", "run_closing", false),
        ] {
            let (status, view) = steering_as(&org, incident, run, STEER_ROOT).await;
            assert_eq!(status, StatusCode::OK, "{run}: {view}");
            assert_eq!(view["can_steer"], can_steer, "{run}");
            assert_eq!(view["items"], serde_json::json!([]), "{run}");
            assert!(view["open_question"].is_null(), "{run}");
        }

        for (incident, run) in [
            ("inc_1", "run_unknown"),
            ("inc_wait", "run_live"),
            ("inc_unknown", "run_live"),
        ] {
            let (status, _) = steering_as(&org, incident, run, STEER_ROOT).await;
            assert_eq!(status, StatusCode::NOT_FOUND, "{incident}/{run}");
        }
        assert_eq!(
            steer_rows(&org, "run_live").await,
            stored,
            "the view writes nothing"
        );
    }

    #[cfg(feature = "enterprise")]
    fn live_stream_as(
        org_id: &str,
        incident_id: &str,
        run_id: Option<&str>,
        user: &str,
    ) -> impl Future<Output = Response> {
        get_incident_rca_live_stream(
            Path((org_id.to_string(), sid(org_id, incident_id))),
            Query(RcaLiveStreamQuery {
                run_id: run_id.map(|run_id| sid(org_id, run_id)),
            }),
            Headers(UserEmail {
                user_id: user.to_string(),
            }),
            axum::http::HeaderMap::new(),
        )
    }

    /// The events of a live stream up to `last`, as `(name, data)`.
    #[cfg(feature = "enterprise")]
    async fn live_events(response: Response, last: &str) -> Vec<(String, serde_json::Value)> {
        use futures::StreamExt;

        let mut body = response.into_body().into_data_stream();
        let mut text = String::new();
        let mut events = Vec::new();
        while let Some(chunk) = body.next().await {
            text.push_str(std::str::from_utf8(&chunk.unwrap()).unwrap());
            while let Some(end) = text.find("\n\n") {
                let frame: String = text.drain(..end + 2).collect();
                let mut lines = frame.lines();
                let name = lines.next().unwrap().strip_prefix("event: ").unwrap();
                let data = lines.next().unwrap().strip_prefix("data: ").unwrap();
                events.push((name.to_string(), serde_json::from_str(data).unwrap()));
                if name == last {
                    return events;
                }
            }
        }
        panic!("the stream closed before {last}: {events:?}");
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_the_live_stream_refuses_with_json_before_the_first_byte() {
        use axum::http::StatusCode;

        let conn = steering_tables().await;
        let org = steering_org("live");
        steering_incident(conn, &org, "inc_1", Some("run_1")).await;
        steering_incident(conn, &org, "inc_2", None).await;
        steering_run(conn, &org, "run_1", "inc_1", "running").await;

        for (incident, run, message) in [
            ("inc_unknown", None, "Incident not found"),
            ("inc_2", Some("run_1"), "Run not found"),
            ("inc_1", Some("run_unknown"), "Run not found"),
        ] {
            let response = live_stream_as(&org, incident, run, STEER_ROOT).await;
            assert_eq!(
                response.headers()[axum::http::header::CONTENT_TYPE],
                "application/json",
                "{incident}/{run:?}"
            );
            let (status, body) = status_and_body(response).await;
            assert_eq!(status, StatusCode::NOT_FOUND, "{incident}/{run:?}");
            assert_eq!(body["message"], message, "{incident}/{run:?}");
        }
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_a_live_stream_without_a_run_sends_rca_then_end() {
        let conn = steering_tables().await;
        let org = steering_org("live");
        steering_incident(conn, &org, "inc_1", None).await;

        let response = live_stream_as(&org, "inc_1", None, STEER_ROOT).await;
        assert_eq!(response.status(), axum::http::StatusCode::OK);
        assert_eq!(
            response.headers()[axum::http::header::CONTENT_TYPE],
            "text/event-stream"
        );
        assert_eq!(response.headers()["X-Accel-Buffering"], "no");
        let events = live_events(response, "end").await;
        assert_eq!(
            events,
            [
                ("rca".to_string(), serde_json::Value::Null),
                ("end".to_string(), serde_json::json!({"state": null})),
            ]
        );
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_the_live_steering_names_who_can_steer_and_the_stream_is_counted() {
        let conn = steering_tables().await;
        let org = steering_org("live");
        steering_incident(conn, &org, "inc_1", Some("run_live")).await;
        steering_run(conn, &org, "run_live", "inc_1", "running").await;
        // The org shows no tool input/output; cached, as the route reads it.
        common::infra::config::ORGANIZATION_SETTING
            .write()
            .await
            .insert(format!("/organization/setting/{org}"), Default::default());
        let open = || {
            config::metrics::RCA_LIVE_STREAMS
                .with_label_values(&[org.as_str()])
                .get()
        };

        for (user, can_steer) in [(STEER_ROOT, true), (STEER_READER, false)] {
            let response = live_stream_as(&org, "inc_1", Some("run_live"), user).await;
            assert_eq!(open(), 1, "{user}");
            let events = live_events(response, "steering").await;
            let names: Vec<&str> = events.iter().map(|(name, _)| name.as_str()).collect();
            assert_eq!(names, ["rca", "thread", "summary", "steering"], "{user}");
            assert_eq!(events[3].1["can_steer"], can_steer, "{user}");
            assert_eq!(events[1].1["run_id"], sid(&org, "run_live"), "{user}");
        }
        assert_eq!(open(), 0, "a dropped stream is no longer counted");
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_each_live_part_is_its_get_body() {
        use config::meta::alerts::rca_steering::{SteerKind, SteerRecord, SteerStatus};
        use infra::table::entity::rca_runs;
        use sea_orm::{ActiveModelTrait, EntityTrait};

        let conn = steering_tables().await;
        let org = steering_org("parity");
        steering_incident(conn, &org, "inc_1", Some("run_done")).await;
        let mut run = thread_run(&org, &sid(&org, "run_done"), &sid(&org, "inc_1"), None);
        run.result = Some(stored_record().to_string());
        rca_runs::Entity::insert(rca_runs::ActiveModel::from(run).reset_all())
            .exec(conn)
            .await
            .unwrap();
        let steer = SteerRecord {
            org_id: org.clone(),
            steer_id: "stg_parity".to_string(),
            run_id: sid(&org, "run_done"),
            incident_id: sid(&org, "inc_1"),
            author_email: "a.rao@acme.io".to_string(),
            kind: SteerKind::Message,
            action: None,
            hypothesis_id: None,
            question_id: None,
            text: "check the pool".to_string(),
            status: SteerStatus::Applied,
            status_reason: None,
            created_at: 1_500,
            delivered_at: Some(1_600),
            read_at: Some(1_700),
            acted_at: Some(1_800),
            agent_note: Some("checked".to_string()),
            opencode_message_id: None,
        };
        infra::table::rca_steering::insert(&steer).await.unwrap();
        common::infra::config::ORGANIZATION_SETTING
            .write()
            .await
            .insert(format!("/organization/setting/{org}"), Default::default());

        let response = live_stream_as(&org, "inc_1", Some("run_done"), STEER_ROOT).await;
        let events: std::collections::HashMap<String, serde_json::Value> =
            live_events(response, "end").await.into_iter().collect();
        let path = || Path((org.clone(), sid(&org, "inc_1"), sid(&org, "run_done")));
        let no_version = || {
            Query(RcaThreadQuery {
                known_version: None,
            })
        };
        let analyst = || {
            Headers(UserEmail {
                user_id: STEER_ROOT.to_string(),
            })
        };
        let (_, thread) =
            status_and_body(get_incident_rca_thread(path(), analyst(), no_version()).await).await;
        let (_, summary) = status_and_body(
            get_incident_rca_summary(
                path(),
                analyst(),
                no_version(),
                axum::http::HeaderMap::new(),
            )
            .await,
        )
        .await;
        let (_, steering) = steering_as(&org, "inc_1", "run_done", STEER_ROOT).await;
        assert_eq!(events["thread"], thread);
        assert_eq!(events["summary"], summary);
        assert_eq!(events["steering"], steering);
        assert_eq!(summary["card"]["headline"], "The pool ran dry");
        assert_eq!(steering["items"][0]["steer_id"], "stg_parity");
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_guidance_on_a_reanalysis_reaches_the_run_and_its_row() {
        use axum::http::StatusCode;
        use config::meta::alerts::rca_steering::SteerKind;
        use infra::table::entity::rca_runs;
        use sea_orm::{ColumnTrait, EntityTrait, QueryFilter};

        let conn = steering_tables().await;
        let org = steering_org("guidance");
        steering_incident(conn, &org, "inc_1", None).await;
        steering_incident(conn, &org, "inc_2", None).await;
        let trigger = |incident: &'static str, body: String| {
            trigger_incident_rca(
                Path((org.clone(), sid(&org, incident))),
                Headers(UserEmail {
                    user_id: STEER_ROOT.to_string(),
                }),
                Query(TriggerRcaQuery {
                    build_on_previous: false,
                }),
                axum::body::Bytes::from(body),
            )
        };
        let runs_of = async |incident: &str| {
            rca_runs::Entity::find()
                .filter(rca_runs::Column::OrgId.eq(org.as_str()))
                .filter(rca_runs::Column::IncidentId.eq(sid(&org, incident)))
                .all(conn)
                .await
                .unwrap()
        };

        for (body, code) in [
            (r#"{"guidance":"   "}"#.to_string(), "invalid_guidance"),
            (r#"{"guidance":""}"#.to_string(), "invalid_guidance"),
            (
                serde_json::json!({"guidance": "é".repeat(2001)}).to_string(),
                "invalid_guidance",
            ),
            ("guidance please".to_string(), "invalid_body"),
            (
                r#"{"guidance":"look at db","priority":1}"#.to_string(),
                "invalid_body",
            ),
        ] {
            let label: String = body.chars().take(40).collect();
            let (status, answer) = status_and_body(trigger("inc_1", body).await).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{label}: {answer}");
            assert_eq!(answer["error_code"], code, "{label}");
        }
        assert!(
            runs_of("inc_1").await.is_empty(),
            "a refused body starts no run"
        );

        let response = trigger(
            "inc_1",
            serde_json::json!({"guidance": "  Check the orders pool first  "}).to_string(),
        )
        .await;
        let status = response.status();
        assert!(
            status != StatusCode::BAD_REQUEST && status != StatusCode::NOT_FOUND,
            "{status}"
        );
        let runs = runs_of("inc_1").await;
        assert_eq!(runs.len(), 1);
        let run = &runs[0];
        assert_eq!(run.guidance.as_deref(), Some("Check the orders pool first"));
        assert_eq!(run.started_by, STEER_ROOT);
        let rows = infra::table::rca_steering::list_for_run(&org, &run.run_id)
            .await
            .unwrap();
        assert_eq!(rows.len(), 1, "{rows:?}");
        assert_eq!(rows[0].kind, SteerKind::Guidance);
        assert_eq!(rows[0].text, "Check the orders pool first");
        assert_eq!(rows[0].author_email, STEER_ROOT);
        assert_eq!(rows[0].incident_id, sid(&org, "inc_1"));

        let response = trigger("inc_2", String::new()).await;
        assert_ne!(response.status(), StatusCode::BAD_REQUEST);
        let runs = runs_of("inc_2").await;
        assert_eq!(runs.len(), 1);
        assert_eq!(runs[0].guidance, None);
        assert!(
            infra::table::rca_steering::list_for_run(&org, &runs[0].run_id)
                .await
                .unwrap()
                .is_empty()
        );
    }

    #[cfg(all(feature = "enterprise", not(feature = "cloud")))]
    fn run_path(org_id: &str, incident_id: &str, run_id: &str) -> Path<(String, String, String)> {
        Path((
            org_id.to_string(),
            sid(org_id, incident_id),
            sid(org_id, run_id),
        ))
    }

    #[cfg(all(feature = "enterprise", not(feature = "cloud")))]
    async fn resume_source(
        conn: &sea_orm::DatabaseConnection,
        org_id: &str,
        run_id: &str,
        incident_id: &str,
        state: &str,
        session: Option<&str>,
        error_code: Option<&str>,
    ) {
        use infra::table::entity::rca_runs;
        use sea_orm::{ActiveModelTrait, EntityTrait};

        let session = session.map(|name| sid(org_id, name));
        let mut run = thread_run(
            org_id,
            &sid(org_id, run_id),
            &sid(org_id, incident_id),
            session.as_deref(),
        );
        run.state = state.to_string();
        run.report = None;
        if matches!(state, "running" | "waiting_input") {
            run.ended_at = None;
        }
        run.error =
            error_code.map(|code| serde_json::json!({"code": code, "reason": "r"}).to_string());
        rca_runs::Entity::insert(rca_runs::ActiveModel::from(run).reset_all())
            .exec(conn)
            .await
            .unwrap();
    }

    #[cfg(all(feature = "enterprise", not(feature = "cloud")))]
    fn resume_session_row(
        org_id: &str,
        name: &str,
        status: &str,
        last_committed_seq: i64,
    ) -> infra::table::ai_chat_sessions::Model {
        infra::table::ai_chat_sessions::Model {
            org_id: org_id.to_string(),
            session_id: sid(org_id, name),
            user_id: "sys".to_string(),
            user_email: "sys@acme.io".to_string(),
            opencode_session_id: Some(format!("ses_{name}")),
            agent_type: "sre-rca".to_string(),
            title: "Analyze incident".to_string(),
            title_source: "prompt".to_string(),
            status: status.to_string(),
            created_at: 1_000,
            updated_at: 1_500,
            first_event_at: None,
            last_event_at: None,
            last_committed_seq,
            session_epoch: 1,
            last_turn_id: None,
            forked_from_share: None,
            fork_seed_seq: None,
            replica_purged_at: None,
            pinned: false,
            pinned_at: None,
            seed: None,
            search_text: None,
            branched_from: None,
        }
    }

    #[cfg(all(feature = "enterprise", not(feature = "cloud")))]
    async fn insert_session(
        conn: &sea_orm::DatabaseConnection,
        row: infra::table::ai_chat_sessions::Model,
    ) {
        use infra::table::entity::ai_chat_sessions;
        use sea_orm::{ActiveModelTrait, EntityTrait};

        ai_chat_sessions::Entity::insert(ai_chat_sessions::ActiveModel::from(row).reset_all())
            .exec(conn)
            .await
            .unwrap();
    }

    #[cfg(all(feature = "enterprise", not(feature = "cloud")))]
    async fn resume_as(
        org_id: &str,
        incident_id: &str,
        run_id: &str,
    ) -> (axum::http::StatusCode, serde_json::Value) {
        status_and_body(
            resume_incident_rca_run(
                run_path(org_id, incident_id, run_id),
                Headers(UserEmail {
                    user_id: STEER_ROOT.to_string(),
                }),
            )
            .await,
        )
        .await
    }

    #[cfg(all(feature = "enterprise", not(feature = "cloud")))]
    fn resume_count(org_id: &str, result: &str) -> u64 {
        config::metrics::RCA_RESUME_TOTAL
            .with_label_values(&[org_id, result])
            .get()
    }

    #[cfg(all(feature = "enterprise", not(feature = "cloud")))]
    async fn incident_runs(
        conn: &sea_orm::DatabaseConnection,
        org_id: &str,
        incident_id: &str,
    ) -> Vec<infra::table::entity::rca_runs::Model> {
        use infra::table::entity::rca_runs;
        use sea_orm::{ColumnTrait, EntityTrait, QueryFilter};

        rca_runs::Entity::find()
            .filter(rca_runs::Column::OrgId.eq(org_id))
            .filter(rca_runs::Column::IncidentId.eq(sid(org_id, incident_id)))
            .all(conn)
            .await
            .unwrap()
    }

    /// The incident's runs once none is live: the launch goes on after the 202.
    #[cfg(all(feature = "enterprise", not(feature = "cloud")))]
    async fn settled_runs(
        conn: &sea_orm::DatabaseConnection,
        org_id: &str,
        incident_id: &str,
    ) -> Vec<infra::table::entity::rca_runs::Model> {
        for _ in 0..200 {
            let runs = incident_runs(conn, org_id, incident_id).await;
            if runs
                .iter()
                .all(|run| !matches!(run.state.as_str(), "running" | "waiting_input"))
            {
                return runs;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        panic!("a run of {incident_id} is still live after 10 s");
    }

    #[cfg(all(feature = "enterprise", not(feature = "cloud")))]
    #[tokio::test]
    async fn test_a_run_that_cannot_be_resumed_answers_by_reason() {
        use axum::http::StatusCode;
        use infra::table::ai_chat_sessions::{NO_SEQ, STATUS_ACTIVE, STATUS_DELETED};

        let conn = steering_tables().await;
        let org = steering_org("resume_refused");
        // (incident, its latest run, run state, session, error code)
        type Source<'a> = (&'a str, &'a str, &'a str, Option<&'a str>, Option<&'a str>);
        let sources: [Source; 9] = [
            ("inc_done", "run_done", "completed", Some("ses_full"), None),
            ("inc_live", "run_live", "running", Some("ses_full"), None),
            (
                "inc_deleted",
                "run_deleted",
                "failed",
                Some("ses_full"),
                Some("transcript_deleted"),
            ),
            (
                "inc_never",
                "run_never",
                "failed",
                Some("ses_full"),
                Some("turn_limit"),
            ),
            ("inc_bare", "run_bare", "failed", None, Some("timeout")),
            (
                "inc_gone",
                "run_gone",
                "cancelled",
                Some("ses_missing"),
                None,
            ),
            (
                "inc_purged",
                "run_purged",
                "failed",
                Some("ses_deleted"),
                Some("timeout"),
            ),
            (
                "inc_empty",
                "run_empty",
                "failed",
                Some("ses_empty"),
                Some("timeout"),
            ),
            (
                "inc_unread",
                "run_unread",
                "cancelled",
                Some("ses_unread"),
                None,
            ),
        ];
        for (incident, run, state, session, code) in sources {
            steering_incident(conn, &org, incident, Some(run)).await;
            resume_source(conn, &org, run, incident, state, session, code).await;
        }
        // An older failed run of an incident whose latest run completed.
        steering_incident(conn, &org, "inc_newer", Some("run_newer")).await;
        resume_source(
            conn,
            &org,
            "run_old",
            "inc_newer",
            "failed",
            Some("ses_full"),
            Some("timeout"),
        )
        .await;
        resume_source(
            conn,
            &org,
            "run_newer",
            "inc_newer",
            "completed",
            Some("ses_full"),
            None,
        )
        .await;
        for row in [
            resume_session_row(&org, "ses_full", STATUS_ACTIVE, 9),
            resume_session_row(&org, "ses_deleted", STATUS_DELETED, 9),
            resume_session_row(&org, "ses_empty", STATUS_ACTIVE, NO_SEQ),
            resume_session_row(&org, "ses_unread", STATUS_ACTIVE, 9),
        ] {
            insert_session(conn, row).await;
        }
        let runs_before = {
            let mut count = 0;
            for incident in [
                "inc_done",
                "inc_live",
                "inc_deleted",
                "inc_never",
                "inc_bare",
                "inc_gone",
                "inc_purged",
                "inc_empty",
                "inc_unread",
                "inc_newer",
            ] {
                count += incident_runs(conn, &org, incident).await.len();
            }
            count
        };

        let mut refused = 0;
        for (incident, run, status, code) in [
            ("inc_done", "run_unknown", StatusCode::NOT_FOUND, None),
            ("inc_live", "run_done", StatusCode::NOT_FOUND, None),
            ("inc_unknown", "run_done", StatusCode::NOT_FOUND, None),
            (
                "inc_done",
                "run_done",
                StatusCode::CONFLICT,
                Some("not_resumable"),
            ),
            (
                "inc_live",
                "run_live",
                StatusCode::CONFLICT,
                Some("not_resumable"),
            ),
            (
                "inc_newer",
                "run_old",
                StatusCode::CONFLICT,
                Some("not_resumable"),
            ),
            (
                "inc_deleted",
                "run_deleted",
                StatusCode::CONFLICT,
                Some("not_resumable"),
            ),
            (
                "inc_never",
                "run_never",
                StatusCode::CONFLICT,
                Some("not_resumable"),
            ),
            (
                "inc_bare",
                "run_bare",
                StatusCode::CONFLICT,
                Some("not_resumable"),
            ),
            (
                "inc_gone",
                "run_gone",
                StatusCode::GONE,
                Some("transcript_expired"),
            ),
            (
                "inc_purged",
                "run_purged",
                StatusCode::GONE,
                Some("transcript_expired"),
            ),
            (
                "inc_empty",
                "run_empty",
                StatusCode::CONFLICT,
                Some("nothing_to_resume"),
            ),
        ] {
            let (got, body) = resume_as(&org, incident, run).await;
            assert_eq!(got, status, "{incident}/{run}: {body}");
            assert_eq!(body["code"], status.as_u16(), "{incident}/{run}: {body}");
            assert_eq!(
                body.get("error_code").and_then(|c| c.as_str()),
                code,
                "{incident}/{run}: {body}"
            );
            refused += 1;
            assert_eq!(resume_count(&org, "refused"), refused, "{incident}/{run}");
        }

        let (got, body) = resume_as(&org, "inc_unread", "run_unread").await;
        assert_eq!(got, StatusCode::SERVICE_UNAVAILABLE, "{body}");
        assert_eq!(body["error_code"], "history_unavailable");
        assert_eq!(
            resume_count(&org, "refused"),
            refused,
            "a 503 is not a refusal"
        );
        assert_eq!(resume_count(&org, "started"), 0);

        let mut runs_after = 0;
        for incident in [
            "inc_done",
            "inc_live",
            "inc_deleted",
            "inc_never",
            "inc_bare",
            "inc_gone",
            "inc_purged",
            "inc_empty",
            "inc_unread",
            "inc_newer",
        ] {
            runs_after += incident_runs(conn, &org, incident).await.len();
        }
        assert_eq!(runs_after, runs_before, "a refused resume starts no run");
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_each_resume_refusal_maps_to_its_status_and_code() {
        use axum::http::StatusCode;
        use openobserve_core::alerts::rca_resume::ResumeError;

        let details = "reading the chat-events stream failed: search 10.0.0.7:5080 timed out";
        let reason = "Only a failed or cancelled analysis can be resumed";
        for (error, status, code) in [
            (ResumeError::NotFound, StatusCode::NOT_FOUND, None),
            (
                ResumeError::NotResumable(reason.to_string()),
                StatusCode::CONFLICT,
                Some("not_resumable"),
            ),
            (
                ResumeError::NothingToResume,
                StatusCode::CONFLICT,
                Some("nothing_to_resume"),
            ),
            (
                ResumeError::TranscriptExpired,
                StatusCode::GONE,
                Some("transcript_expired"),
            ),
            (
                ResumeError::Unavailable(details.to_string()),
                StatusCode::SERVICE_UNAVAILABLE,
                Some("history_unavailable"),
            ),
            (
                ResumeError::Internal(details.to_string()),
                StatusCode::INTERNAL_SERVER_ERROR,
                None,
            ),
        ] {
            let (got, body) = status_and_body(resume_error_response("run_1", &error)).await;
            assert_eq!(got, status, "{error:?}");
            assert_eq!(body["code"], status.as_u16(), "{error:?}");
            assert_eq!(
                body.get("error_code").and_then(|c| c.as_str()),
                code,
                "{error:?}: {body}"
            );
            let message = body["message"].as_str().unwrap();
            assert!(!message.is_empty(), "{error:?}");
            assert!(
                !message.contains("10.0.0.7") && !message.contains("search"),
                "{error:?}: {message}"
            );
            if matches!(error, ResumeError::NotResumable(_)) {
                assert_eq!(message, reason);
            }
        }
    }

    #[cfg(all(feature = "enterprise", not(feature = "cloud")))]
    fn resume_seed(
        org_id: &str,
        source_run_id: &str,
    ) -> openobserve_core::alerts::rca_resume::ResumeSeed {
        use openobserve_core::alerts::rca_resume::{ResumeSeed, ResumeStep};

        ResumeSeed {
            source_run_id: sid(org_id, source_run_id),
            source_session: resume_session_row(
                org_id,
                "ses_src",
                infra::table::ai_chat_sessions::STATUS_ACTIVE,
                infra::table::ai_chat_sessions::NO_SEQ,
            ),
            prefix: Vec::new(),
            cut_seq: 17,
            reused_steps: 3,
            from_step: ResumeStep {
                index: 4,
                stage: "verify".to_string(),
                title: "Check the orders pool".to_string(),
            },
            mode: config::meta::alerts::rca_runs::RunMode::BuildOnPrevious,
            latest_run_id: sid(org_id, source_run_id),
        }
    }

    #[cfg(all(feature = "enterprise", not(feature = "cloud")))]
    #[tokio::test]
    async fn test_a_resume_starts_a_run_that_names_its_source() {
        use axum::http::StatusCode;
        use serde_json::json;

        let conn = steering_tables().await;
        let org = steering_org("resume202");
        steering_incident(conn, &org, "inc_1", Some("run_src")).await;
        resume_source(
            conn,
            &org,
            "run_src",
            "inc_1",
            "failed",
            Some("ses_src"),
            Some("timeout"),
        )
        .await;
        insert_session(
            conn,
            resume_session_row(
                &org,
                "ses_src",
                infra::table::ai_chat_sessions::STATUS_ACTIVE,
                infra::table::ai_chat_sessions::NO_SEQ,
            ),
        )
        .await;

        let (status, body) = status_and_body(
            start_resumed_run(
                org.clone(),
                sid(&org, "inc_1"),
                UserEmail {
                    user_id: STEER_ROOT.to_string(),
                },
                resume_seed(&org, "run_src"),
            )
            .await,
        )
        .await;
        assert_eq!(status, StatusCode::ACCEPTED, "{body}");
        let runs = settled_runs(conn, &org, "inc_1").await;
        assert_eq!(runs.len(), 2, "{runs:?}");
        let new_run = runs
            .iter()
            .find(|run| run.run_id != sid(&org, "run_src"))
            .unwrap();
        let mut keys: Vec<&str> = body
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            [
                "from_step",
                "message",
                "resumed_from",
                "reused_steps",
                "run_id"
            ]
        );
        assert!(!body["message"].as_str().unwrap().is_empty());
        assert_eq!(body["run_id"], new_run.run_id.as_str());
        assert_eq!(body["resumed_from"], sid(&org, "run_src"));
        assert_eq!(body["reused_steps"], 3);
        let from_step = json!({"index": 4, "stage": "verify", "title": "Check the orders pool"});
        assert_eq!(body["from_step"], from_step);

        assert_eq!(new_run.trigger, "resume");
        assert_eq!(new_run.mode, "build_on_previous");
        assert_eq!(new_run.started_by, STEER_ROOT);
        assert_eq!(new_run.guidance, None);
        assert_eq!(
            infra::table::rca_runs::decode::<serde_json::Value>(new_run.context_used.as_deref())
                .map(|used| used["resumed_from"].clone()),
            Some(json!({"run_id": sid(&org, "run_src"), "steps": 3, "from_step": from_step})),
            "{:?}",
            new_run.context_used
        );
        assert_eq!(new_run.state, "failed");
        assert_eq!(
            infra::table::rca_runs::error_of(new_run).map(|error| error.code),
            Some("resume_failed".to_string())
        );
        let source = runs
            .iter()
            .find(|run| run.run_id == sid(&org, "run_src"))
            .unwrap();
        assert_eq!(source.state, "failed", "the source is not touched");

        let (status, body) = resume_as(&org, "inc_1", "run_src").await;
        assert_eq!(status, StatusCode::CONFLICT, "{body}");
        assert_eq!(body["error_code"], "nothing_to_resume", "{body}");
    }

    #[cfg(all(feature = "enterprise", not(feature = "cloud")))]
    #[tokio::test]
    async fn test_a_resume_while_a_run_is_live_is_409_and_starts_nothing() {
        use axum::http::StatusCode;
        use infra::table::entity::alert_incidents;
        use sea_orm::{ColumnTrait, EntityTrait, QueryFilter, sea_query::Expr};

        let conn = steering_tables().await;
        let org = steering_org("resume_inflight");
        steering_incident(conn, &org, "inc_1", Some("run_live")).await;
        resume_source(
            conn,
            &org,
            "run_src",
            "inc_1",
            "failed",
            Some("ses_src"),
            Some("timeout"),
        )
        .await;
        resume_source(conn, &org, "run_live", "inc_1", "running", None, None).await;
        alert_incidents::Entity::update_many()
            .col_expr(alert_incidents::Column::RcaState, Expr::value("running"))
            .col_expr(
                alert_incidents::Column::RcaUpdatedAt,
                Expr::value(config::utils::time::now_micros()),
            )
            .filter(alert_incidents::Column::Id.eq(sid(&org, "inc_1")))
            .exec(conn)
            .await
            .unwrap();

        let (status, body) = status_and_body(
            start_resumed_run(
                org.clone(),
                sid(&org, "inc_1"),
                UserEmail {
                    user_id: STEER_ROOT.to_string(),
                },
                resume_seed(&org, "run_src"),
            )
            .await,
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT, "{body}");
        assert_eq!(body["code"], 409);
        assert_eq!(body["error_code"], "run_in_flight");
        assert_eq!(incident_runs(conn, &org, "inc_1").await.len(), 2);
    }

    #[cfg(all(feature = "enterprise", not(feature = "cloud")))]
    #[tokio::test]
    async fn test_a_resume_that_fails_at_launch_keeps_its_lineage_and_its_source() {
        use axum::http::StatusCode;
        use sea_orm::ConnectionTrait;
        use serde_json::json;

        let conn = steering_tables().await;
        let org = steering_org("resume_lineage");
        steering_incident(conn, &org, "inc_1", Some("run_src")).await;
        resume_source(
            conn,
            &org,
            "run_src",
            "inc_1",
            "failed",
            Some("ses_src"),
            Some("timeout"),
        )
        .await;
        insert_session(
            conn,
            resume_session_row(
                &org,
                "ses_src",
                infra::table::ai_chat_sessions::STATUS_ACTIVE,
                9,
            ),
        )
        .await;
        let trigger = format!("freeze_lineage_{org}");
        conn.execute_unprepared(&format!(
            "CREATE TRIGGER {trigger} BEFORE UPDATE ON rca_runs \
             WHEN NEW.org_id = '{org}' AND NEW.context_used IS NOT OLD.context_used \
             BEGIN SELECT RAISE(ABORT, 'lineage update refused by the test'); END"
        ))
        .await
        .unwrap();
        let response = start_resumed_run(
            org.clone(),
            sid(&org, "inc_1"),
            UserEmail {
                user_id: STEER_ROOT.to_string(),
            },
            resume_seed(&org, "run_src"),
        )
        .await;
        assert_eq!(response.status(), StatusCode::ACCEPTED);
        let runs = settled_runs(conn, &org, "inc_1").await;
        conn.execute_unprepared(&format!("DROP TRIGGER {trigger}"))
            .await
            .unwrap();
        assert_eq!(runs.len(), 2, "{runs:?}");
        let new_run = runs
            .iter()
            .find(|run| run.run_id != sid(&org, "run_src"))
            .unwrap();
        assert_eq!(new_run.trigger, "resume");
        assert_eq!(new_run.state, "failed");
        assert_eq!(
            infra::table::rca_runs::error_of(new_run).map(|error| error.code),
            Some("resume_failed".to_string())
        );
        assert!(new_run.session_id.is_none());
        assert!(!infra::table::rca_fence::read_history(new_run));
        assert_eq!(
            infra::table::rca_runs::decode::<serde_json::Value>(new_run.context_used.as_deref())
                .map(|used| used["resumed_from"].clone()),
            Some(json!({
                "run_id": sid(&org, "run_src"),
                "steps": 3,
                "from_step": {"index": 4, "stage": "verify", "title": "Check the orders pool"},
            })),
            "{:?}",
            new_run.context_used
        );

        let (status, body) = resume_as(&org, "inc_1", "run_src").await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{body}");
        assert_eq!(body["error_code"], "history_unavailable", "{body}");
    }

    #[cfg(all(feature = "enterprise", not(feature = "cloud")))]
    #[tokio::test]
    async fn test_only_a_failed_resume_of_the_source_leaves_it_resumable() {
        use axum::http::StatusCode;
        use infra::table::entity::rca_runs;
        use sea_orm::{ActiveModelTrait, EntityTrait};

        let conn = steering_tables().await;
        let org = steering_org("resume_child");
        for (incident, trigger, resumed_from, code) in [
            ("inc_own", "resume", "run_src", "nothing_to_resume"),
            ("inc_other", "resume", "run_elsewhere", "not_resumable"),
            ("inc_manual", "manual", "", "not_resumable"),
        ] {
            let source = format!("run_src_{incident}");
            let child = format!("run_child_{incident}");
            let session = format!("ses_{incident}");
            steering_incident(conn, &org, incident, Some(&child)).await;
            resume_source(
                conn,
                &org,
                &source,
                incident,
                "failed",
                Some(&session),
                Some("timeout"),
            )
            .await;
            insert_session(
                conn,
                resume_session_row(
                    &org,
                    &session,
                    infra::table::ai_chat_sessions::STATUS_ACTIVE,
                    infra::table::ai_chat_sessions::NO_SEQ,
                ),
            )
            .await;
            let mut run = thread_run(&org, &sid(&org, &child), &sid(&org, incident), None);
            run.trigger = trigger.to_string();
            run.state = "failed".to_string();
            run.report = None;
            run.error =
                Some(serde_json::json!({"code": "agent_unavailable", "reason": "r"}).to_string());
            if !resumed_from.is_empty() {
                let named = if resumed_from == "run_src" {
                    sid(&org, &source)
                } else {
                    sid(&org, resumed_from)
                };
                run.context_used = Some(serde_json::json!({
                    "resumed_from": {"run_id": named, "steps": 1, "from_step": {"index": 2, "stage": "", "title": "t"}},
                }).to_string());
            }
            rca_runs::Entity::insert(rca_runs::ActiveModel::from(run).reset_all())
                .exec(conn)
                .await
                .unwrap();

            let (status, body) = resume_as(&org, incident, &source).await;
            assert_eq!(status, StatusCode::CONFLICT, "{incident}: {body}");
            assert_eq!(body["error_code"], code, "{incident}: {body}");
        }
    }

    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn test_the_oss_resume_route_is_403() {
        let response = resume_incident_rca_run(
            Path((
                "default".to_string(),
                "inc_1".to_string(),
                "run_1".to_string(),
            )),
            Headers(UserEmail {
                user_id: "a.rao@acme.io".to_string(),
            }),
        )
        .await;
        assert_eq!(response.status(), axum::http::StatusCode::FORBIDDEN);
    }

    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn test_the_oss_steering_routes_are_403() {
        let path = || {
            Path((
                "default".to_string(),
                "inc_1".to_string(),
                "run_1".to_string(),
            ))
        };
        let user = || {
            Headers(UserEmail {
                user_id: "a.rao@acme.io".to_string(),
            })
        };
        for response in [
            steer_incident_rca_run(path(), user()).await,
            get_incident_rca_steering(path(), user()).await,
        ] {
            assert_eq!(response.status(), axum::http::StatusCode::FORBIDDEN);
            let body = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap();
            let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(
                body["message"],
                "Steering an analysis is only available in enterprise"
            );
        }
    }

    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn test_the_oss_live_stream_is_403() {
        let response = get_incident_rca_live_stream(
            Path(("default".to_string(), "inc_1".to_string())),
            Headers(UserEmail {
                user_id: "a.rao@acme.io".to_string(),
            }),
        )
        .await;
        assert_eq!(response.status(), axum::http::StatusCode::FORBIDDEN);
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_a_security_case_sub_route_needs_the_security_grant() {
        use axum::http::StatusCode;
        use config::meta::{alerts::alert::Alert, folder::Folder};
        use svix_ksuid::{Ksuid, KsuidLike};

        let conn = steering_tables().await;
        let org = steering_org("siemcase");
        steering_incident(conn, &org, "case", None).await;
        steering_incident(conn, &org, "ops", None).await;
        let detection = Ksuid::new(None, None);
        let mut alert = Alert::default();
        alert.id = Some(detection);
        alert.org_id = org.clone();
        alert.context_attributes = Some(
            [("siem".to_string(), "true".to_string())]
                .into_iter()
                .collect(),
        );
        common::infra::config::ALERTS.write().await.insert(
            db::alerts::alert::cache_alert_key(&org, &detection.to_string()),
            (Folder::default(), alert),
        );
        infra::table::alert_incidents::add_alert_to_incident(
            &sid(&org, "case"),
            &detection.to_string(),
            "Encoded_PowerShell_Command",
            "internal",
            config::utils::time::now_micros(),
            "manual",
        )
        .await
        .unwrap();
        infra::table::alert_incidents::mark_security_case(&org, &sid(&org, "case"))
            .await
            .unwrap();
        let stranger = || {
            Headers(UserEmail {
                user_id: STEER_READER.to_string(),
            })
        };
        let case = || Path((org.clone(), sid(&org, "case")));
        let runs = || {
            Query(ListRcaRunsQuery {
                limit: None,
                before: None,
            })
        };

        let refused = [
            get_incident_events(
                case(),
                Query(IncidentEventsQuery { since: None }),
                stranger(),
                axum::http::HeaderMap::new(),
            )
            .await,
            list_incident_rca_runs(case(), stranger(), runs(), axum::http::HeaderMap::new()).await,
            cancel_incident_rca(case(), stranger(), RawQuery(None)).await,
            get_incident_rca_run(
                Path((org.clone(), sid(&org, "case"), "run".to_string())),
                stranger(),
                axum::http::HeaderMap::new(),
            )
            .await,
        ];
        for resp in refused {
            assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        }

        let ops = get_incident_events(
            Path((org.clone(), sid(&org, "ops"))),
            Query(IncidentEventsQuery { since: None }),
            stranger(),
            axum::http::HeaderMap::new(),
        )
        .await;
        assert_eq!(ops.status(), StatusCode::OK);
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_the_org_run_list_hides_a_case_run_without_the_security_grant() {
        use super::super::rca_runs_org::{OrgRcaRunsQuery, list_org_rca_runs};

        const READER: &str = "runs-reader@steering.incidents.test";
        const ANALYST: &str = "analyst@steering.incidents.test";
        let conn = steering_tables().await;
        let org = steering_org("caseruns");
        steering_incident(conn, &org, "case", None).await;
        steering_incident(conn, &org, "ops", None).await;
        infra::table::alert_incidents::mark_security_case(&org, &sid(&org, "case"))
            .await
            .unwrap();
        steering_run(conn, &org, "case_run", "case", "completed").await;
        steering_run(conn, &org, "ops_run", "ops", "completed").await;
        for member in [READER, ANALYST] {
            common::infra::config::USERS.insert(
                member.to_string(),
                infra::table::users::UserRecord {
                    email: member.to_string(),
                    first_name: String::new(),
                    last_name: String::new(),
                    password: String::new(),
                    salt: String::new(),
                    is_root: false,
                    password_ext: None,
                    user_type: config::meta::user::UserType::Internal,
                    created_at: 0,
                    updated_at: 0,
                    must_reset_password: false,
                    password_reset_reason: None,
                    flagged_at: None,
                    password_updated_at: None,
                },
            );
            common::infra::config::ORG_USERS.insert(
                format!("{org}/{member}"),
                infra::table::org_users::OrgUserRecord::new(
                    &org,
                    member,
                    config::meta::user::UserRole::Editor,
                    "token",
                    None,
                ),
            );
        }
        crate::request::security::tests::grant(READER, &[]);
        crate::request::security::tests::grant(ANALYST, &["GET"]);
        let listed = |user: &'static str| {
            let org = org.clone();
            async move {
                let response = list_org_rca_runs(
                    Path(org),
                    Headers(UserEmail {
                        user_id: user.to_string(),
                    }),
                    Query(OrgRcaRunsQuery::default()),
                )
                .await;
                assert_eq!(response.status(), axum::http::StatusCode::OK);
                let body = axum::body::to_bytes(response.into_body(), usize::MAX)
                    .await
                    .unwrap();
                let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
                body["runs"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|run| run["incident_id"].as_str().unwrap().to_string())
                    .collect::<Vec<_>>()
            }
        };
        assert_eq!(listed(READER).await, [sid(&org, "ops")]);
        let mut seen = listed(ANALYST).await;
        seen.sort();
        assert_eq!(seen, [sid(&org, "case"), sid(&org, "ops")]);
    }

    fn stamped(seq: i64) -> config::meta::alerts::incidents::IncidentEvent {
        let mut event = config::meta::alerts::incidents::IncidentEvent::created();
        event.seq = seq;
        event
    }

    async fn events_body(resp: Response) -> serde_json::Value {
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        serde_json::from_slice(&body).unwrap()
    }

    #[tokio::test]
    async fn a_matching_if_none_match_is_not_modified() {
        assert!(events_etag_matches(Some("\"7\""), 7));
        assert!(events_etag_matches(Some("W/\"7\""), 7));
        assert!(events_etag_matches(Some("\"3\", \"7\""), 7));
        assert!(!events_etag_matches(Some("\"6\""), 7));
        assert!(
            !events_etag_matches(Some("7"), 7),
            "an unquoted tag is not an entity tag"
        );
        assert!(!events_etag_matches(None, 7));
        let resp = events_not_modified(7);
        assert_eq!(resp.status(), axum::http::StatusCode::NOT_MODIFIED);
        assert_eq!(resp.headers()[axum::http::header::ETAG], "\"7\"");
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        assert!(body.is_empty());
    }

    #[tokio::test]
    async fn since_keeps_only_later_events_and_every_page_carries_its_etag() {
        let all = events_page(vec![stamped(1), stamped(2), stamped(5)], 5, None, false);
        assert_eq!(all.headers()[axum::http::header::ETAG], "\"5\"");
        let body = events_body(all).await;
        assert_eq!(body["seq"], 5);
        assert_eq!(body["events"].as_array().unwrap().len(), 3);
        assert!(body.get("partial_reconstruction").is_none());
        assert!(body.get("delta").is_none());

        let newer = events_body(events_page(
            vec![stamped(1), stamped(2), stamped(5)],
            5,
            Some(2),
            false,
        ))
        .await;
        assert_eq!(newer["delta"], true);
        let seqs: Vec<_> = newer["events"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e["seq"].as_i64().unwrap())
            .collect();
        assert_eq!(seqs, vec![5]);

        let rebuilt = events_body(events_page(vec![stamped(1)], 1, None, true)).await;
        assert_eq!(rebuilt["partial_reconstruction"], true);
        assert_eq!(rebuilt["seq"], 1);
    }

    #[test]
    fn an_unstamped_event_forces_a_full_timeline_read() {
        // An older node rewrites the row without seq stamps and leaves the row seq unchanged.
        let mixed = vec![stamped(0), stamped(0), stamped(0)];
        assert!(!seq_complete(&mixed));
        assert!(!seq_complete(&[stamped(3), stamped(0)]));
        assert!(
            !seq_complete(&[]),
            "an empty page must reach the reconstruction path"
        );
        assert!(seq_complete(&[stamped(1), stamped(3)]));
    }

    #[tokio::test]
    async fn a_page_without_since_is_whole_even_with_unstamped_events() {
        let body = events_body(events_page(vec![stamped(0), stamped(4)], 4, None, false)).await;
        assert_eq!(body["events"].as_array().unwrap().len(), 2);
        assert!(body.get("delta").is_none());
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn gaps_b3_timeline_hides_stored_cause_theory_changes_with_v2_off() {
        use axum::http::{HeaderMap, StatusCode, header};
        use o2_enterprise::enterprise::common::config::with_incidents_v2;

        let Some((org, _)) = s19_guard_fixture().await else {
            return;
        };
        let incident = sid(&org, "incident");
        let run_id = sid(&org, "run");
        add_test_cause_revision(&org, &run_id).await;
        let viewer = format!("timeline-reader-{org}@example.test");
        security::tests::grant(&viewer, &["GET"]);
        let mut headers = HeaderMap::new();
        let mut since = None;
        for (enabled, reclassified) in [(true, false), (false, false), (true, false), (true, true)]
        {
            if reclassified {
                infra::table::alert_incidents::mark_security_case(&org, &incident)
                    .await
                    .unwrap();
            }
            let response = with_incidents_v2(
                enabled,
                get_incident_events(
                    Path((org.clone(), incident.clone())),
                    Query(IncidentEventsQuery { since }),
                    Headers(UserEmail {
                        user_id: viewer.clone(),
                    }),
                    headers.clone(),
                ),
            )
            .await;
            assert_eq!(response.status(), StatusCode::OK);
            headers.insert(
                header::IF_NONE_MATCH,
                response.headers()[header::ETAG].clone(),
            );
            let body = events_body(response).await;
            since = body["seq"].as_i64();
            assert!(body.get("delta").is_none());
            assert_eq!(timeline_has_cause_revision(&body), enabled && !reclassified);
        }
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn gaps_b3_case_timeline_withholds_completed_history_through_pruning() {
        use axum::http::{HeaderMap, StatusCode};
        use config::meta::alerts::rca_runs::RunState;
        use infra::table::{entity::rca_runs, rca_runs::RunUpdate};
        use o2_enterprise::enterprise::common::config::with_incidents_v2;
        use sea_orm::EntityTrait;

        for read_history in [true, false] {
            let Some((org, _)) = s19_history_fixture(read_history).await else {
                return;
            };
            let incident = sid(&org, "incident");
            let run_id = sid(&org, "run");
            add_test_cause_revision(&org, &run_id).await;
            assert!(
                infra::table::rca_runs::update_run(
                    &org,
                    &run_id,
                    RunUpdate {
                        state: Some(RunState::Completed),
                        ..Default::default()
                    },
                )
                .await
                .unwrap()
            );
            let viewer = format!("case-timeline-reader-{org}@example.test");
            security::tests::grant(&viewer, &["GET"]);
            let contains_revision = async || {
                let response = with_incidents_v2(
                    true,
                    get_incident_events(
                        Path((org.clone(), incident.clone())),
                        Query(IncidentEventsQuery { since: None }),
                        Headers(UserEmail {
                            user_id: viewer.clone(),
                        }),
                        HeaderMap::new(),
                    ),
                )
                .await;
                assert_eq!(response.status(), StatusCode::OK);
                timeline_has_cause_revision(&events_body(response).await)
            };
            assert!(contains_revision().await);

            infra::table::alert_incidents::mark_security_case(&org, &incident)
                .await
                .unwrap();
            assert_eq!(contains_revision().await, !read_history);

            let deleted = rca_runs::Entity::delete_by_id(run_id)
                .exec(infra::db::get_orm_client_rw().await)
                .await
                .unwrap();
            assert_eq!(deleted.rows_affected, 1);
            assert!(!contains_revision().await);
        }
    }

    #[cfg(feature = "enterprise")]
    async fn add_test_cause_revision(org: &str, run_id: &str) {
        use config::meta::alerts::incidents::{IncidentEvent, IncidentEventType};

        infra::table::incident_events::append_cause_theory_changes(
            org,
            run_id,
            &[IncidentEvent {
                timestamp: 1,
                seq: 0,
                event_type: IncidentEventType::CauseTheoryChanged {
                    run_id: run_id.to_owned(),
                    was: "Old theory".into(),
                    theory: "New theory".into(),
                    part_id: "part".into(),
                    unconfirmed: true,
                },
            }],
        )
        .await
        .unwrap();
    }

    #[cfg(feature = "enterprise")]
    fn timeline_has_cause_revision(body: &serde_json::Value) -> bool {
        body["events"]
            .as_array()
            .unwrap()
            .iter()
            .any(|event| event["type"] == "CauseTheoryChanged")
    }

    #[cfg(feature = "enterprise")]
    async fn seed_no_impact_history() -> Option<(String, String, String)> {
        use config::meta::folder::FolderType;
        use infra::table::entity::{alert_incident_alerts, alert_incidents, alerts, folders};
        use sea_orm::{ActiveModelTrait, Set};

        if config::get_config().common.meta_store != "postgres" {
            return None;
        }
        security::tests::meta_store().await;
        let db = infra::db::get_orm_client_rw().await;
        let org = steering_org("impact_counts");
        let other_org = steering_org("impact_counts_other");
        let folder = folders::ActiveModel {
            id: Set(config::ider::uuid()),
            org: Set(org.clone()),
            folder_id: Set("ops".to_owned()),
            name: Set("Ops".to_owned()),
            r#type: Set(FolderType::Alerts as i16),
            ..Default::default()
        }
        .insert(db)
        .await
        .unwrap();
        let alert = alerts::ActiveModel {
            id: Set(config::ider::uuid()),
            org: Set(org.clone()),
            folder_id: Set(folder.id),
            name: Set("Checkout errors".to_owned()),
            stream_type: Set("logs".to_owned()),
            stream_name: Set("checkout".to_owned()),
            is_real_time: Set(false),
            destinations: Set(serde_json::json!([])),
            row_template_type: Set(0),
            enabled: Set(false),
            tz_offset: Set(0),
            query_type: Set(0),
            trigger_threshold_operator: Set(">".to_owned()),
            trigger_period_seconds: Set(60),
            trigger_threshold_count: Set(1),
            trigger_frequency_type: Set(1),
            trigger_frequency_seconds: Set(300),
            trigger_silence_seconds: Set(600),
            align_time: Set(false),
            dedup_enabled: Set(false),
            creates_incident: Set(false),
            workflows: Set(serde_json::json!([])),
            pending_period_sec: Set(0),
            ..Default::default()
        }
        .insert(db)
        .await
        .unwrap();
        let alert_id = alert.id;
        let now = config::utils::time::now_micros();
        let older = now - chrono::Duration::days(91).num_seconds() * 1_000_000;
        for (owner, name, impact, at, security_case) in [
            (&org, "current", "none", now, false),
            (&org, "previous", "none", now, false),
            (&org, "confirmed", "confirmed", now, false),
            (&org, "security", "none", now, true),
            (&org, "old", "none", older, false),
            (&other_org, "other", "none", now, false),
        ] {
            steering_incident(db, owner, name, None).await;
            let id = sid(owner, name);
            alert_incidents::ActiveModel {
                id: Set(id.clone()),
                status: Set("resolved".to_owned()),
                resolved_at: Set(Some(at)),
                customer_impact: Set(Some(impact.to_owned())),
                security_case: Set(security_case),
                alert_count: Set(2),
                ..Default::default()
            }
            .update(db)
            .await
            .unwrap();
            for fired_at in [at - 2, at - 1] {
                alert_incident_alerts::ActiveModel {
                    incident_id: Set(id.clone()),
                    alert_id: Set(alert_id.clone()),
                    alert_fired_at: Set(fired_at),
                    alert_name: Set(alert.name.clone()),
                    alert_kind: Set("internal".to_owned()),
                    created_at: Set(fired_at),
                    resolved_at: Set(Some(at)),
                    ..Default::default()
                }
                .insert(db)
                .await
                .unwrap();
            }
        }
        let incident_id = sid(&org, "current");
        Some((org, incident_id, alert_id))
    }

    #[cfg(feature = "enterprise")]
    async fn no_impact_history_response(
        org: String,
        incident_id: String,
        enabled: bool,
    ) -> serde_json::Value {
        use o2_enterprise::enterprise::common::config::with_incidents_v2;

        let response = with_incidents_v2(
            enabled,
            get_incident(
                Path((org, incident_id)),
                Headers(UserEmail {
                    user_id: "ops@example.com".to_owned(),
                }),
                axum::http::HeaderMap::new(),
                None,
            ),
        )
        .await;
        let (status, body) = status_and_body(response).await;
        assert_eq!(status, axum::http::StatusCode::OK, "{body}");
        body
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn gaps_b4_incident_detail_counts_distinct_recent_no_impact_resolutions() {
        let Some((org, incident_id, alert_id)) = seed_no_impact_history().await else {
            return;
        };
        let body = no_impact_history_response(org, incident_id, true).await;
        assert_eq!(body["alerts"][0]["id"], alert_id);
        assert_eq!(
            body["no_impact_resolutions"],
            serde_json::json!([{"alert_id": alert_id, "count": 2}])
        );
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn s69_incident_detail_excludes_archived_no_impact_resolutions() {
        let Some((org, incident_id, alert_id)) = seed_no_impact_history().await else {
            return;
        };
        infra::table::alert_incidents::archive(&org, &sid(&org, "previous"), "ops@example.com")
            .await
            .unwrap();
        let body = no_impact_history_response(org, incident_id, true).await;
        assert_eq!(
            body["no_impact_resolutions"],
            serde_json::json!([{"alert_id": alert_id, "count": 1}])
        );
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn gaps_b4_incident_detail_omits_no_impact_history_with_v2_off() {
        let Some((org, incident_id, alert_id)) = seed_no_impact_history().await else {
            return;
        };
        let body = no_impact_history_response(org, incident_id, false).await;
        assert_eq!(body["alerts"][0]["id"], alert_id);
        assert!(body.get("no_impact_resolutions").is_none());
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn gaps_b4_incident_detail_records_and_fences_no_impact_history() {
        use axum::http::StatusCode;
        use infra::table::{alert_incidents, entity::rca_runs as run_rows, rca_fence, rca_runs};
        use o2_enterprise::enterprise::common::config::with_incidents_v2;
        use sea_orm::ActiveModelTrait;
        use serde_json::json;

        let Some((org, incident_id, alert_id)) = seed_no_impact_history().await else {
            return;
        };
        let db = infra::db::get_orm_client_rw().await;
        let run_id = sid(&org, "run");
        let session_id = sid(&org, "session");
        let run = run_rows::Model {
            state: "running".to_owned(),
            ended_at: None,
            report: None,
            ..thread_run(&org, &run_id, &incident_id, Some(&session_id))
        };
        let active: run_rows::ActiveModel = run.into();
        let run = active.reset_all().insert(db).await.unwrap();
        assert!(!rca_fence::read_history(&run));
        let agent = format!("o2-sre-agent.org-{org}@openobserve.internal");
        security::tests::grant(&agent, &["GET"]);
        let get = || {
            get_incident(
                Path((org.clone(), incident_id.clone())),
                Headers(UserEmail {
                    user_id: agent.clone(),
                }),
                s19_headers(&org),
                None,
            )
        };

        let (status, body) = status_and_body(with_incidents_v2(true, get()).await).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(
            body["no_impact_resolutions"],
            json!([{"alert_id": alert_id, "count": 2}])
        );
        let run = rca_runs::get_rw(&org, &run_id).await.unwrap().unwrap();
        assert!(rca_fence::read_history(&run));

        alert_incidents::mark_security_case(&org, &incident_id)
            .await
            .unwrap();
        let (status, body) = status_and_body(with_incidents_v2(true, get()).await).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["alerts"][0]["id"], alert_id);
        assert!(body.get("no_impact_resolutions").is_none());
    }

    #[cfg(feature = "enterprise")]
    async fn s19_guard_fixture() -> Option<(String, String)> {
        s19_history_fixture(true).await
    }

    #[cfg(feature = "enterprise")]
    async fn s19_history_fixture(read_history: bool) -> Option<(String, String)> {
        if std::env::var("ZO_META_STORE").is_err() {
            return None;
        }
        security::tests::meta_store().await;
        let db = infra::db::get_orm_client_rw().await;
        let org = steering_org("s19_guards");
        steering_incident(db, &org, "incident", Some("run")).await;
        steering_run(db, &org, "run", "incident", "running").await;
        let agent = format!("o2-sre-agent.org-{org}@openobserve.internal");
        security::tests::grant(&agent, &["GET", "PUT", "POST"]);
        infra::table::rca_runs::update_run(
            &org,
            &sid(&org, "run"),
            infra::table::rca_runs::RunUpdate {
                state: Some(config::meta::alerts::rca_runs::RunState::Running),
                session_id: Some(sid(&org, "session")),
                context_used: Some(serde_json::json!({"history_read": read_history})),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        Some((org, agent))
    }

    #[cfg(feature = "enterprise")]
    fn s19_headers(org: &str) -> axum::http::HeaderMap {
        let mut headers = axum::http::HeaderMap::new();
        headers.insert(
            security::rca_scope::ASSISTANT_SESSION_HEADER,
            sid(org, "session").parse().unwrap(),
        );
        headers
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn recovery_check_get_applies_rca_scope_before_not_modified() {
        use axum::http::{HeaderMap, StatusCode, header};

        use crate::request::alerts::incident_recovery_checks;

        let Some((org, agent)) = s19_guard_fixture().await else {
            return;
        };
        let own = sid(&org, "incident");
        infra::table::alert_incidents::mark_security_case(&org, &own)
            .await
            .unwrap();
        let other = infra::table::alert_incidents::create(
            &org,
            "P3",
            serde_json::json!({}),
            "AlertId",
            config::utils::time::now_micros(),
            None,
        )
        .await
        .unwrap();
        let get = |id: &str, user: &str, headers| {
            incident_recovery_checks::get(
                Path((org.clone(), id.to_owned())),
                Headers(UserEmail {
                    user_id: user.to_owned(),
                }),
                headers,
            )
        };
        let response = get(&other.id, "human", HeaderMap::new()).await;
        assert_eq!(response.status(), StatusCode::OK);
        let etag = response.headers()[header::ETAG].clone();
        for mut headers in [HeaderMap::new(), s19_headers(&org)] {
            headers.insert(header::IF_NONE_MATCH, etag.clone());
            let refused = get(&other.id, &agent, headers).await;
            assert_eq!(refused.status(), StatusCode::FORBIDDEN);
            assert!(!refused.headers().contains_key(header::ETAG));
        }
        let allowed = get(&own, &agent, s19_headers(&org)).await;
        assert_eq!(allowed.status(), StatusCode::OK);
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn s19_case_guards_and_ordinary_history() {
        use config::meta::alerts::incidents::IncidentEvent;
        let Some((org, agent)) = s19_guard_fixture().await else {
            return;
        };
        let incident_id = sid(&org, "incident");
        let user = || {
            Headers(UserEmail {
                user_id: agent.clone(),
            })
        };
        let path = || Path((org.clone(), incident_id.clone()));
        let query = || {
            Query(ListRcaRunsQuery {
                limit: None,
                before: None,
            })
        };
        let response = get_incident(path(), user(), s19_headers(&org), None).await;
        let (_, body) = status_and_body(response).await;
        assert!(body.get("rca").is_some_and(|rca| !rca.is_null()));
        let (_, list) = status_and_body(
            list_incidents(
                Path(org.clone()),
                Query(serde_json::from_value(serde_json::json!({})).unwrap()),
                RawQuery(None),
                user(),
                s19_headers(&org),
            )
            .await,
        )
        .await;
        assert_eq!(list["incidents"].as_array().unwrap().len(), 1);
        assert!(!list["incidents"][0]["rca"].is_null());
        let (status, cases) = status_and_body(
            list_incidents(
                Path(org.clone()),
                Query(serde_json::from_value(serde_json::json!({"siem": true})).unwrap()),
                RawQuery(None),
                user(),
                s19_headers(&org),
            )
            .await,
        )
        .await;
        assert_eq!(status, axum::http::StatusCode::OK);
        assert_eq!(
            cases,
            serde_json::json!({
                "incidents": [],
                "counts_by_severity": {"P1": 0, "P2": 0, "P3": 0, "P4": 0},
                "total": 0,
                "next_cursor": null,
            })
        );
        let (status, unbound_detail) =
            status_and_body(get_incident(path(), user(), axum::http::HeaderMap::new(), None).await)
                .await;
        assert_eq!(status, axum::http::StatusCode::FORBIDDEN);
        assert!(unbound_detail.get("rca").is_none());
        let (_, history) = status_and_body(
            list_incident_rca_runs(path(), user(), query(), s19_headers(&org)).await,
        )
        .await;
        assert_eq!(history["runs"].as_array().unwrap().len(), 1);
        let (_, unbound) = status_and_body(
            list_incident_rca_runs(path(), user(), query(), axum::http::HeaderMap::new()).await,
        )
        .await;
        assert!(unbound["runs"].as_array().unwrap().is_empty());
        infra::table::incident_events::append(&org, &incident_id, IncidentEvent::created())
            .await
            .unwrap();
        infra::table::incident_events::append(
            &org,
            &incident_id,
            IncidentEvent::ai_analysis_complete(),
        )
        .await
        .unwrap();
        infra::table::alert_incidents::mark_security_case(&org, &incident_id)
            .await
            .unwrap();
        let (_, detail) =
            status_and_body(get_incident(path(), user(), s19_headers(&org), None).await).await;
        assert!(detail.get("rca").is_none());
        for headers in [s19_headers(&org), axum::http::HeaderMap::new()] {
            let (_, list) = status_and_body(
                list_incidents(
                    Path(org.clone()),
                    Query(serde_json::from_value(serde_json::json!({})).unwrap()),
                    RawQuery(None),
                    user(),
                    headers,
                )
                .await,
            )
            .await;
            assert!(list["incidents"].as_array().unwrap().is_empty());
        }
        let (_, timeline) = status_and_body(
            get_incident_events(
                path(),
                Query(IncidentEventsQuery { since: None }),
                user(),
                s19_headers(&org),
            )
            .await,
        )
        .await;
        assert!(
            timeline["events"]
                .as_array()
                .unwrap()
                .iter()
                .all(|event| event["type"] == "Created")
        );
        let (_, history) = status_and_body(
            list_incident_rca_runs(path(), user(), query(), s19_headers(&org)).await,
        )
        .await;
        assert!(history["runs"].as_array().unwrap().is_empty());
        let error = openobserve_core::alerts::rca_resume::prepare_resume(
            &org,
            &incident_id,
            &sid(&org, "run"),
        )
        .await
        .unwrap_err();
        assert_eq!(
            error,
            openobserve_core::alerts::rca_resume::ResumeError::SecurityCase
        );
        let (status, refusal) = status_and_body(resume_error_response("run", &error)).await;
        assert_eq!(status, axum::http::StatusCode::CONFLICT);
        assert_eq!(refusal["error_code"], "security_case_resume_blocked");
        let human = Headers(UserEmail {
            user_id: "s19_person".into(),
        });
        security::tests::grant("s19_person", &["GET"]);
        let (_, human_detail) =
            status_and_body(get_incident(path(), human, axum::http::HeaderMap::new(), None).await)
                .await;
        assert!(human_detail.get("rca").is_some());
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn gaps_b3_rca_run_detail_hides_stored_citations_with_v2_off() {
        use o2_enterprise::enterprise::common::config::with_incidents_v2;
        use serde_json::json;

        let Some((org, _)) = s19_guard_fixture().await else {
            return;
        };
        let incident_id = sid(&org, "incident");
        let run_id = sid(&org, "run");
        infra::table::rca_runs::update_run(
            &org,
            &run_id,
            infra::table::rca_runs::RunUpdate {
                result: Some(stored_record()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        for enabled in [true, false, true] {
            let response = with_incidents_v2(
                enabled,
                get_incident_rca_run(
                    Path((org.clone(), incident_id.clone(), run_id.clone())),
                    Headers(UserEmail {
                        user_id: "citation_reader".into(),
                    }),
                    axum::http::HeaderMap::new(),
                ),
            )
            .await;
            let (status, body) = status_and_body(response).await;
            assert_eq!(status, axum::http::StatusCode::OK);
            let verdict = &body["result"]["verdict"];
            let ids = enabled.then(|| json!(["e1"]));
            assert_eq!(
                verdict["proposed_actions"][0].get("evidence_ids"),
                ids.as_ref()
            );
            assert_eq!(verdict["next_step"].get("evidence_ids"), ids.as_ref());
            assert_eq!(verdict["proposed_actions"][0]["title"], "Scale");
            assert_eq!(verdict["next_step"]["leads"], json!(["B1"]));
        }
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn fenced_run_detail_drops_past_causes_before_and_after_end() {
        let Some((org, _)) = s19_guard_fixture().await else {
            return;
        };
        let incident_id = sid(&org, "incident");
        let run_id = sid(&org, "run");
        security::tests::grant("s19_reader", &["GET"]);
        infra::table::rca_runs::update_run(
            &org,
            &run_id,
            infra::table::rca_runs::RunUpdate {
                result: Some(serde_json::json!({
                    "ledger":{"hypotheses":[{"prediction":"private-prediction", "checks":[{"check":"silence", "result":"unchecked"}]}]},
                    "evidence":[{"coverage":{"observed_from_us":123}}],
                    "cited_calls":[{"coverage":{"is_partial":false}}]
                })),
                ..Default::default()
            },
        ).await.unwrap();
        infra::table::alert_incidents::mark_security_case(&org, &incident_id)
            .await
            .unwrap();
        for ended in [false, true] {
            if ended {
                openobserve_core::alerts::rca_runs::fail_run(
                    &org,
                    &run_id,
                    config::meta::alerts::rca_runs::RunTrigger::Manual,
                    "timeout",
                    "Timed out",
                    None,
                )
                .await
                .unwrap();
            }
            let response = get_incident_rca_run(
                Path((org.clone(), incident_id.clone(), run_id.clone())),
                Headers(UserEmail {
                    user_id: "s19_reader".into(),
                }),
                axum::http::HeaderMap::new(),
            )
            .await;
            let (status, run) = status_and_body(response).await;
            assert_eq!(status, axum::http::StatusCode::OK);
            assert!(run["context_used"].get("past_causes").is_none());
            assert!(run["context_used"].get("history_read").is_none());
            assert!(run["context_used"].get("history_injected").is_none());
            assert!(run["result"].is_null());
            let (_, summary) = status_and_body(
                get_incident_rca_summary(
                    Path((org.clone(), incident_id.clone(), run_id.clone())),
                    Headers(UserEmail {
                        user_id: "s19_reader".into(),
                    }),
                    Query(RcaThreadQuery {
                        known_version: None,
                    }),
                    axum::http::HeaderMap::new(),
                )
                .await,
            )
            .await;
            assert!(summary["evidence"].as_array().unwrap().is_empty());
            assert!(summary["hypotheses"].as_array().unwrap().is_empty());
            let wire = serde_json::to_string(&summary).unwrap();
            assert!(!wire.contains("coverage"));
            assert!(!wire.contains("private-prediction"));
        }
    }
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn history_responses_record_consumption_only_when_data_is_returned() {
        use config::meta::alerts::rca_runs::RunState;
        use infra::table::rca_runs::{self as table, RunUpdate};
        for attempt in ["failed", "blocked", "empty", "own_case", "consumed"] {
            let Some((org, agent)) = s19_history_fixture(false).await else {
                return;
            };
            let incident_id = sid(&org, "incident");
            let run_id = sid(&org, "run");
            let user = || {
                Headers(UserEmail {
                    user_id: agent.clone(),
                })
            };
            let response = match attempt {
                "failed" => {
                    get_incident_rca_run(
                        Path((org.clone(), incident_id.clone(), "missing".into())),
                        user(),
                        s19_headers(&org),
                    )
                    .await
                }
                "blocked" => {
                    steering_incident(infra::db::get_orm_client_rw().await, &org, "blocked", None)
                        .await;
                    let blocked = sid(&org, "blocked");
                    infra::table::alert_incidents::mark_security_case(&org, &blocked)
                        .await
                        .unwrap();
                    get_incident_rca_run(
                        Path((org.clone(), blocked, "missing".into())),
                        user(),
                        s19_headers(&org),
                    )
                    .await
                }
                "own_case" => {
                    infra::table::alert_incidents::mark_security_case(&org, &incident_id)
                        .await
                        .unwrap();
                    get_incident(
                        Path((org.clone(), incident_id.clone())),
                        user(),
                        s19_headers(&org),
                        None,
                    )
                    .await
                }
                _ => {
                    list_incident_rca_runs(
                        Path((org.clone(), incident_id.clone())),
                        user(),
                        Query(ListRcaRunsQuery {
                            limit: None,
                            before: (attempt == "empty").then(|| run_id.clone()),
                        }),
                        s19_headers(&org),
                    )
                    .await
                }
            };
            let (status, body) = status_and_body(response).await;
            match attempt {
                "failed" => assert_eq!(status, axum::http::StatusCode::NOT_FOUND),
                "blocked" => assert_eq!(status, axum::http::StatusCode::FORBIDDEN),
                "empty" => assert!(body["runs"].as_array().unwrap().is_empty()),
                "own_case" => assert!(body.get("rca").is_none()),
                _ => assert_eq!(body["runs"].as_array().unwrap().len(), 1),
            }
            let consumed = attempt == "consumed";
            let row = table::get_rw(&org, &run_id).await.unwrap().unwrap();
            assert_eq!(
                infra::table::rca_fence::read_history(&row),
                consumed,
                "{attempt}"
            );
            infra::table::alert_incidents::mark_security_case(&org, &incident_id)
                .await
                .unwrap();
            assert!(
                openobserve_core::alerts::rca_runs::complete_run(
                    &org,
                    &run_id,
                    "safe report",
                    RunUpdate {
                        result: Some(serde_json::json!({"safe": true})),
                        ..Default::default()
                    },
                )
                .await
                .unwrap()
            );
            let row = table::get_rw(&org, &run_id).await.unwrap().unwrap();
            assert_eq!(
                row.state,
                if consumed {
                    RunState::Failed.as_str()
                } else {
                    RunState::Completed.as_str()
                }
            );
            assert_eq!(
                row.report.is_some() && row.result.is_some(),
                !consumed,
                "{attempt}"
            );
        }
    }
}
