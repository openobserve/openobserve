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

use axum::{
    Json,
    extract::{Path, Query, Request, rejection::QueryRejection},
    response::Response,
};
#[cfg(feature = "enterprise")]
use axum::{extract::FromRequest, http::StatusCode, response::IntoResponse};
#[cfg(feature = "enterprise")]
use common::meta::incidents_v2::incidents_v2_enabled;
#[cfg(not(feature = "enterprise"))]
use common::meta::incidents_v2::incidents_v2_off_response;
use config::meta::alerts::action_items::{ActionItem, ActionItemKind, ActionItemState};
#[cfg(feature = "enterprise")]
use config::utils::time::now_micros;
#[cfg(feature = "enterprise")]
use infra::table::alert_incidents;
use openobserve_api_common::extractors::Headers;
#[cfg(feature = "enterprise")]
use openobserve_api_common::{auth::delegation::DelegatedCaller, extractors::ValidatedJson};
#[cfg(feature = "enterprise")]
use openobserve_core::alerts::incidents::action_items::{
    self, AcceptRequest, CreateRequest, Cursor, Error, ListFilter, PatchRequest, TrackerRequest,
};
use openobserve_core::auth::UserEmail;
#[cfg(feature = "enterprise")]
use serde::de::DeserializeOwned;
use serde::{Deserialize, Deserializer, Serialize};
use utoipa::{IntoParams, ToSchema};

#[cfg(feature = "enterprise")]
use super::{ack, incident_archive::archived_conflict};
use crate::common::meta::http::HttpResponse as MetaHttpResponse;
#[cfg(feature = "enterprise")]
use crate::request::security;

#[cfg(feature = "enterprise")]
const DEFAULT_LIMIT: u64 = 50;
#[cfg(feature = "enterprise")]
const MAX_LIMIT: u64 = 200;
#[cfg(feature = "enterprise")]
const MAX_SEARCH_CHARS: usize = 200;

#[derive(Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
pub struct ListQuery {
    /// One or more comma-separated values from proposed, open, in_progress, done, and wont_do.
    #[serde(default, deserialize_with = "parse_states")]
    #[param(value_type = String, example = "open,in_progress")]
    pub state: Vec<ActionItemState>,
    pub owner_team: Option<String>,
    pub owner: Option<String>,
    pub kind: Option<ActionItemKind>,
    pub overdue: Option<bool>,
    /// Case-insensitive substring of title, detail, or tracker key.
    /// Blank text is ignored. The 200-character limit applies after trimming.
    pub q: Option<String>,
    /// Inclusive incident creation time, in Unix microseconds.
    pub incident_from: Option<i64>,
    /// Exclusive incident creation time, in Unix microseconds.
    pub incident_to: Option<i64>,
    pub cursor: Option<String>,
    #[param(minimum = 1, maximum = 200)]
    pub limit: Option<u64>,
}

#[cfg(feature = "enterprise")]
impl ListQuery {
    fn filter(
        &self,
        limit: u64,
        now: i64,
        include_cases: bool,
    ) -> Result<ListFilter<'_>, Response> {
        let q = self.q.as_deref().map(str::trim).filter(|q| !q.is_empty());
        if q.is_some_and(|q| q.chars().count() > MAX_SEARCH_CHARS) {
            return Err(MetaHttpResponse::bad_request(
                "q must be at most 200 characters",
            ));
        }
        if self
            .incident_from
            .zip(self.incident_to)
            .is_some_and(|(from, to)| from > to)
        {
            return Err(MetaHttpResponse::bad_request(
                "incident_from must be less than or equal to incident_to",
            ));
        }
        Ok(ListFilter {
            states: &self.state,
            owner_team: self.owner_team.as_deref(),
            owner: self.owner.as_deref(),
            kind: self.kind,
            overdue: self.overdue,
            q,
            incident_from: self.incident_from,
            incident_to: self.incident_to,
            now,
            after: None,
            limit,
            include_cases,
        })
    }
}

#[derive(Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
pub struct DeleteQuery {
    pub expected_updated_at: Option<i64>,
}

#[derive(Serialize, ToSchema)]
pub struct ActionItemPage {
    pub items: Vec<ActionItem>,
    pub next_cursor: Option<String>,
}

#[derive(Serialize, ToSchema)]
pub struct DeletedActionItem {
    pub deleted: bool,
}

#[derive(Serialize, ToSchema)]
pub struct ActionItemConflict {
    pub code: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[cfg_attr(feature = "enterprise", utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/action_items",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "ListIncidentActionItems",
    summary = "List action items for an incident",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("incident_id" = String, Path)),
    responses(
        (status = 200, description = "Action item result", body = [ActionItem]),
        (status = 403, description = "Access denied", body = MetaHttpResponse),
        (status = 404, description = "Incident or item not found", body = MetaHttpResponse),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
#[cfg_attr(not(feature = "enterprise"), utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/action_items",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "ListIncidentActionItems",
    summary = "List action items for an incident",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("incident_id" = String, Path)),
    responses((status = 409, description = "Incidents v2 is off", body = MetaHttpResponse)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
pub async fn list_for_incident(
    Path((org, incident)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
) -> Result<Json<Vec<ActionItem>>, Response> {
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, incident, user);
        Err(incidents_v2_off_response())
    }
    #[cfg(feature = "enterprise")]
    {
        require_read_principal(&org, &user.user_id)?;
        let items = action_items::list_for_incident(&org, &incident)
            .await
            .map_err(error_response)?;
        authorize_incident(&org, &incident, &user.user_id, "GET").await?;
        Ok(Json(items))
    }
}

#[cfg_attr(feature = "enterprise", utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/action_items",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "CreateIncidentActionItem",
    summary = "Create an incident action item",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("incident_id" = String, Path)),
    request_body = CreateRequest,
    responses(
        (status = 200, description = "Action item result", body = ActionItem),
        (status = 400, description = "Malformed request", body = MetaHttpResponse),
        (status = 403, description = "Access denied", body = MetaHttpResponse),
        (status = 404, description = "Incident or item not found", body = MetaHttpResponse),
        (status = 409, description = "Action item conflict or Incidents v2 is off", body = ActionItemConflict),
        (status = 415, description = "Expected an application/json request", body = MetaHttpResponse),
        (status = 422, description = "Invalid action item request", body = MetaHttpResponse),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
#[cfg_attr(not(feature = "enterprise"), utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/action_items",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "CreateIncidentActionItem",
    summary = "Create an incident action item",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("incident_id" = String, Path)),
    responses(
        (status = 409, description = "Incidents v2 is off", body = MetaHttpResponse),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
pub async fn create(
    Path((org, incident)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
    request: Request,
) -> Result<Json<ActionItem>, Response> {
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, incident, user, request);
        Err(incidents_v2_off_response())
    }
    #[cfg(feature = "enterprise")]
    {
        let actor = human_writer(&org, &user.user_id, &request)?;
        let case = authorize_incident(&org, &incident, &actor, "POST").await?;
        let body: CreateRequest = json_body(request).await?;
        action_items::create(&org, &incident, &actor, case, body)
            .await
            .map(Json)
            .map_err(error_response)
    }
}

#[cfg_attr(feature = "enterprise", utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/action_items/{aid}/accept",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "AcceptIncidentActionItem",
    summary = "Accept an incident action item",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("aid" = String, Path)),
    request_body = AcceptRequest,
    responses(
        (status = 200, description = "Action item result", body = ActionItem),
        (status = 400, description = "Malformed request", body = MetaHttpResponse),
        (status = 403, description = "Access denied", body = MetaHttpResponse),
        (status = 404, description = "Incident or item not found", body = MetaHttpResponse),
        (status = 409, description = "Action item conflict or Incidents v2 is off", body = ActionItemConflict),
        (status = 415, description = "Expected an application/json request", body = MetaHttpResponse),
        (status = 422, description = "Invalid action item request", body = MetaHttpResponse),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
#[cfg_attr(not(feature = "enterprise"), utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/action_items/{aid}/accept",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "AcceptIncidentActionItem",
    summary = "Accept an incident action item",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("aid" = String, Path)),
    responses(
        (status = 409, description = "Incidents v2 is off", body = MetaHttpResponse),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
pub async fn accept(
    Path((org, item)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
    request: Request,
) -> Result<Json<ActionItem>, Response> {
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, item, user, request);
        Err(incidents_v2_off_response())
    }
    #[cfg(feature = "enterprise")]
    {
        let actor = human_writer(&org, &user.user_id, &request)?;
        let case = authorize_item_write(&org, &item, &actor).await?;
        let body: AcceptRequest = json_body(request).await?;
        action_items::accept(&org, &item, &actor, case, body)
            .await
            .map(Json)
            .map_err(error_response)
    }
}

#[cfg_attr(feature = "enterprise", utoipa::path(
    patch,
    path = "/v2/{org_id}/alerts/incidents/action_items/{aid}",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "EditIncidentActionItem",
    summary = "Edit an incident action item",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("aid" = String, Path)),
    request_body = PatchRequest,
    responses(
        (status = 200, description = "Action item result", body = ActionItem),
        (status = 400, description = "Malformed request", body = MetaHttpResponse),
        (status = 403, description = "Access denied", body = MetaHttpResponse),
        (status = 404, description = "Incident or item not found", body = MetaHttpResponse),
        (status = 409, description = "Action item conflict or Incidents v2 is off", body = ActionItemConflict),
        (status = 415, description = "Expected an application/json request", body = MetaHttpResponse),
        (status = 422, description = "Invalid action item request", body = MetaHttpResponse),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
#[cfg_attr(not(feature = "enterprise"), utoipa::path(
    patch,
    path = "/v2/{org_id}/alerts/incidents/action_items/{aid}",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "EditIncidentActionItem",
    summary = "Edit an incident action item",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("aid" = String, Path)),
    responses(
        (status = 409, description = "Incidents v2 is off", body = MetaHttpResponse),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
pub async fn patch(
    Path((org, item)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
    request: Request,
) -> Result<Json<ActionItem>, Response> {
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, item, user, request);
        Err(incidents_v2_off_response())
    }
    #[cfg(feature = "enterprise")]
    {
        let actor = human_writer(&org, &user.user_id, &request)?;
        let case = authorize_item_write(&org, &item, &actor).await?;
        let body: PatchRequest = json_body(request).await?;
        action_items::patch(&org, &item, &actor, case, body)
            .await
            .map(Json)
            .map_err(error_response)
    }
}

#[cfg_attr(feature = "enterprise", utoipa::path(
    delete,
    path = "/v2/{org_id}/alerts/incidents/action_items/{aid}",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "DeleteIncidentActionItem",
    summary = "Delete an incident action item",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("aid" = String, Path), DeleteQuery),
    responses(
        (status = 200, description = "Action item result", body = DeletedActionItem),
        (status = 400, description = "Invalid version parameter", body = MetaHttpResponse),
        (status = 403, description = "Access denied", body = MetaHttpResponse),
        (status = 404, description = "Incident or item not found", body = MetaHttpResponse),
        (status = 409, description = "Action item conflict or Incidents v2 is off", body = ActionItemConflict),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "delete"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
#[cfg_attr(not(feature = "enterprise"), utoipa::path(
    delete,
    path = "/v2/{org_id}/alerts/incidents/action_items/{aid}",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "DeleteIncidentActionItem",
    summary = "Delete an incident action item",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("aid" = String, Path), DeleteQuery),
    responses(
        (status = 409, description = "Incidents v2 is off", body = MetaHttpResponse),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "delete"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
pub async fn delete(
    Path((org, item)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
    query: Result<Query<DeleteQuery>, QueryRejection>,
    request: Request,
) -> Result<Json<DeletedActionItem>, Response> {
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, item, user, query, request);
        Err(incidents_v2_off_response())
    }
    #[cfg(feature = "enterprise")]
    {
        let actor = human_writer(&org, &user.user_id, &request)?;
        let case = authorize_item_write(&org, &item, &actor).await?;
        let Query(query) =
            query.map_err(|error| MetaHttpResponse::bad_request(error.body_text()))?;
        action_items::delete(&org, &item, &actor, case, query.expected_updated_at)
            .await
            .map_err(error_response)?;
        Ok(Json(DeletedActionItem { deleted: true }))
    }
}

#[cfg_attr(feature = "enterprise", utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/action_items/{aid}/tracker",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "LinkIncidentActionItemTracker",
    summary = "Link a tracker issue to an incident action item",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("aid" = String, Path)),
    request_body = TrackerRequest,
    responses(
        (status = 200, description = "Action item result", body = ActionItem),
        (status = 400, description = "Malformed request", body = MetaHttpResponse),
        (status = 403, description = "Access denied", body = MetaHttpResponse),
        (status = 404, description = "Incident or item not found", body = MetaHttpResponse),
        (status = 409, description = "Action item conflict or Incidents v2 is off", body = ActionItemConflict),
        (status = 415, description = "Expected an application/json request", body = MetaHttpResponse),
        (status = 422, description = "Invalid action item request", body = MetaHttpResponse),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
#[cfg_attr(not(feature = "enterprise"), utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/action_items/{aid}/tracker",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "LinkIncidentActionItemTracker",
    summary = "Link a tracker issue to an incident action item",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("aid" = String, Path)),
    responses(
        (status = 409, description = "Incidents v2 is off", body = MetaHttpResponse),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
pub async fn tracker(
    Path((org, item)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
    request: Request,
) -> Result<Json<ActionItem>, Response> {
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, item, user, request);
        Err(incidents_v2_off_response())
    }
    #[cfg(feature = "enterprise")]
    {
        let actor = human_writer(&org, &user.user_id, &request)?;
        let case = authorize_item_write(&org, &item, &actor).await?;
        let body: TrackerRequest = json_body(request).await?;
        if let TrackerRequest::Create { destination } = &body {
            authorize_destination(&org, &actor, destination).await?;
        }
        action_items::link_tracker(&org, &item, &actor, case, body)
            .await
            .map(Json)
            .map_err(error_response)
    }
}

#[cfg_attr(feature = "enterprise", utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/incidents/action_items",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "ListOrgIncidentActionItems",
    summary = "List action items across incidents",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ListQuery),
    responses(
        (status = 200, description = "Action item result", body = ActionItemPage),
        (status = 400, description = "Invalid filters or cursor", body = MetaHttpResponse),
        (status = 403, description = "Access denied", body = MetaHttpResponse),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
#[cfg_attr(not(feature = "enterprise"), utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/incidents/action_items",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "ListOrgIncidentActionItems",
    summary = "List action items across incidents",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ListQuery),
    responses((status = 409, description = "Incidents v2 is off", body = MetaHttpResponse)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
pub async fn list(
    Path(org): Path<String>,
    Headers(user): Headers<UserEmail>,
    query: Result<Query<ListQuery>, QueryRejection>,
) -> Result<Json<ActionItemPage>, Response> {
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, user, query);
        Err(incidents_v2_off_response())
    }
    #[cfg(feature = "enterprise")]
    {
        let Query(query) =
            query.map_err(|error| MetaHttpResponse::bad_request(error.body_text()))?;
        let principal = &user.user_id;
        require_read_principal(&org, principal)?;
        require_incident_list(&org, principal).await?;
        let include_cases = security::security_allowed(&org, principal, "GET").await;
        list_page(&org, principal, &query, include_cases)
            .await
            .map(Json)
    }
}

fn parse_states<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Vec<ActionItemState>, D::Error> {
    let mut states = Vec::new();
    for state in String::deserialize(deserializer)?.split(',').map(str::trim) {
        let parsed = state.parse().map_err(|_| {
            <D::Error as serde::de::Error>::custom(format!("Invalid action item state: {state}"))
        })?;
        if !states.contains(&parsed) {
            states.push(parsed);
        }
    }
    Ok(states)
}

#[cfg(feature = "enterprise")]
async fn list_page(
    org: &str,
    principal: &str,
    query: &ListQuery,
    include_cases: bool,
) -> Result<ActionItemPage, Response> {
    let limit = query.limit.unwrap_or(DEFAULT_LIMIT);
    if !(1..=MAX_LIMIT).contains(&limit) {
        return Err(MetaHttpResponse::bad_request(
            "Limit must be between 1 and 200",
        ));
    }
    let mut after = query
        .cursor
        .as_deref()
        .map(|raw| {
            Cursor::decode(raw).ok_or_else(|| MetaHttpResponse::bad_request("Invalid cursor"))
        })
        .transpose()?;
    let now = now_micros();
    let batch_size = limit + 1;
    let filter = query.filter(batch_size, now, include_cases)?;
    let mut items = Vec::new();
    let mut last_visible: Option<Cursor> = None;
    let next_cursor = 'page: loop {
        let rows = action_items::list_page(org, ListFilter { after, ..filter })
            .await
            .map_err(error_response)?;
        let exhausted = rows.len() < batch_size as usize;
        after = rows.last().map(|(cursor, _)| cursor.clone());
        for (cursor, item) in rows {
            match authorize_incident(org, &item.incident_id, principal, "LIST").await {
                Ok(_) => (),
                Err(response)
                    if matches!(
                        response.status(),
                        StatusCode::FORBIDDEN | StatusCode::NOT_FOUND
                    ) =>
                {
                    continue;
                }
                Err(response) => return Err(response),
            }
            if items.len() == limit as usize {
                break 'page last_visible
                    .as_ref()
                    .map(Cursor::encode)
                    .transpose()
                    .map_err(internal_error)?;
            }
            items.push(item);
            last_visible = Some(cursor);
        }
        if exhausted {
            break None;
        }
    };
    action_items::fill_recurrence_counts(org, &mut items, include_cases, now)
        .await
        .map_err(error_response)?;
    Ok(ActionItemPage { items, next_cursor })
}

#[cfg(feature = "enterprise")]
fn human_writer(org: &str, user: &str, request: &Request) -> Result<String, Response> {
    if !incidents_v2_enabled() {
        return Err(conflict("v2_disabled", None));
    }
    let delegated = request.extensions().get::<DelegatedCaller>();
    let caller = ack::caller_of(org, user, delegated, request.headers());
    if caller.ai || delegated.is_some() {
        return Err(MetaHttpResponse::forbidden(
            "Only a person can change incident action items",
        ));
    }
    Ok(caller.email)
}

#[cfg(feature = "enterprise")]
fn require_read_principal(org: &str, principal: &str) -> Result<(), Response> {
    if security::rca_scope::is_sys_rca_agent(org, principal) {
        return Err(MetaHttpResponse::forbidden(
            "This analysis cannot read incident action items",
        ));
    }
    Ok(())
}

#[cfg(feature = "enterprise")]
async fn authorize_item_write(org: &str, item: &str, principal: &str) -> Result<bool, Response> {
    let item = action_items::get(org, item).await.map_err(error_response)?;
    authorize_incident(org, &item.incident_id, principal, "PUT").await
}

#[cfg(feature = "enterprise")]
async fn authorize_incident(
    org: &str,
    incident: &str,
    principal: &str,
    method: &str,
) -> Result<bool, Response> {
    let case = alert_incidents::security_case_of(org, incident)
        .await
        .map_err(internal_error)?
        .ok_or_else(|| MetaHttpResponse::not_found("Incident not found"))?;
    let security_method = if matches!(method, "POST" | "PUT") {
        "PUT"
    } else {
        "GET"
    };
    security::guard_case_or_incidents(org, principal, incident, security_method, method).await?;
    Ok(case)
}

#[cfg(feature = "enterprise")]
async fn require_incident_list(org: &str, principal: &str) -> Result<(), Response> {
    if openobserve_core::auth::check_permissions(
        org,
        org,
        principal,
        "incidents",
        "LIST",
        None,
        true,
        false,
        false,
    )
    .await
    {
        return Ok(());
    }
    Err(MetaHttpResponse::forbidden("Unauthorized Access"))
}

#[cfg(feature = "enterprise")]
async fn authorize_destination(
    org: &str,
    principal: &str,
    destination: &str,
) -> Result<(), Response> {
    if openobserve_core::auth::check_permissions(
        destination,
        org,
        principal,
        "destinations",
        "GET",
        None,
        false,
        false,
        true,
    )
    .await
    {
        return Ok(());
    }
    Err(MetaHttpResponse::forbidden(
        "Destination read permission is required",
    ))
}

#[cfg(feature = "enterprise")]
async fn json_body<T: DeserializeOwned>(request: Request) -> Result<T, Response> {
    ValidatedJson::<T>::from_request(request, &())
        .await
        .map(|ValidatedJson(body)| body)
        .map_err(IntoResponse::into_response)
}

#[cfg(feature = "enterprise")]
fn conflict(code: &'static str, message: Option<String>) -> Response {
    (
        StatusCode::CONFLICT,
        Json(ActionItemConflict { code, message }),
    )
        .into_response()
}

#[cfg(feature = "enterprise")]
fn error_response(error: Error) -> Response {
    match error {
        Error::NotFound => MetaHttpResponse::not_found("Incident or action item not found"),
        Error::Disabled => conflict("v2_disabled", None),
        Error::Archived(error) => archived_conflict(error),
        Error::CaseChanged => conflict("case_changed", Some(error.to_string())),
        Error::Stale => conflict("stale", Some(error.to_string())),
        Error::Invalid(message) => (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(MetaHttpResponse::error(
                StatusCode::UNPROCESSABLE_ENTITY,
                message,
            )),
        )
            .into_response(),
        Error::Internal(error) => internal_error(error),
    }
}

#[cfg(feature = "enterprise")]
fn internal_error(error: impl std::fmt::Display) -> Response {
    log::error!("[incidents] action item request failed: {error}");
    MetaHttpResponse::internal_error("Could not process the incident action item request")
}

#[cfg(test)]
mod tests;
