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

//! Security case triage: lifecycle settings, each detection's open case, and promotion.

use std::collections::HashMap;

use axum::{
    Json,
    extract::{Path, Query},
    response::Response,
};
use config::meta::alerts::incidents::IncidentSeverity;
use o2_enterprise::enterprise::security::{
    audit,
    cases::{AttachedFiring, CaseSettings, most_severe, sigma_severity},
};
use openobserve_api_common::extractors::Headers;
use openobserve_core::{auth::UserEmail, authz::unavailable::require_permission};
use serde::{Deserialize, Serialize};
use svix_ksuid::Ksuid;
use utoipa::{IntoParams, ToSchema};

use super::{guard_siem_case, try_security_allowed};
use crate::common::meta::http::HttpResponse as MetaHttpResponse;

const MAX_LOOKUP_IDS: usize = 500;
const MAX_PROMOTED_FIRINGS: usize = 100;
const MAX_CASE_TITLE_CHARS: usize = 255;
const MAX_EVENT_FIELDS: usize = 500;
const MAX_CASE_ENTITIES: usize = 10;
const MAX_CASE_NOTE_CHARS: usize = 4000;

#[derive(Debug, Deserialize, IntoParams, ToSchema)]
pub struct CaseLookupQuery {
    /// Comma-separated detection ids.
    pub alert_ids: String,
}

/// The open case a detection currently fires into.
#[derive(Debug, Clone, PartialEq, Serialize, ToSchema)]
pub struct CaseRef {
    pub id: String,
    pub title: Option<String>,
    pub status: String,
    pub severity: String,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct CaseLookupResponse {
    /// Open case by detection id; detections with no open case are absent.
    pub cases: HashMap<String, CaseRef>,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
pub struct PromoteFiring {
    pub alert_id: String,
    /// When the detection fired, in microseconds.
    pub fired_at: i64,
}

/// One event to open a case from, as the Events page shows it.
#[derive(Debug, Clone, Deserialize, ToSchema)]
pub struct PromoteEvent {
    pub stream: String,
    /// The event's `_timestamp`, in microseconds.
    pub timestamp: i64,
    /// The event's fields; its host, user or source address becomes the case's entity.
    #[serde(default)]
    #[schema(value_type = Object)]
    pub fields: serde_json::Map<String, serde_json::Value>,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
pub struct PromoteRequest {
    #[serde(default)]
    pub firings: Vec<PromoteFiring>,
    /// Open the case from this event instead of from firings.
    #[serde(default)]
    pub event: Option<PromoteEvent>,
    /// Attach to this open case instead of opening a new one.
    #[serde(default)]
    pub case_id: Option<String>,
    /// Title of a new case; defaults to the first detection's title.
    #[serde(default)]
    pub title: Option<String>,
    /// A new event case's priority; defaults to P3.
    #[serde(default)]
    pub priority: Option<IncidentSeverity>,
    /// A new event case's entities, instead of the one its fields name; the first keys the case.
    #[serde(default)]
    pub entities: Vec<CaseEntityRequest>,
    /// Recorded on the case timeline as the caller's comment.
    #[serde(default)]
    pub note: Option<String>,
}

/// Where to escalate a security case.
#[derive(Debug, Clone, Deserialize, ToSchema)]
pub struct EscalateRequest {
    /// An open observability incident to link; `null` opens a new one from the case.
    #[serde(default)]
    pub incident_id: Option<String>,
    /// The new incident's title; defaults to the case's. Ignored when linking.
    #[serde(default)]
    pub title: Option<String>,
    /// The new incident's severity; defaults to the case's priority. Ignored when linking.
    #[serde(default)]
    pub severity: Option<IncidentSeverity>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct EscalateResponse {
    pub incident_id: String,
    /// Whether escalating opened the incident.
    pub created: bool,
}

/// One entity an analyst confirms when opening a case from an event.
#[derive(Debug, Clone, Deserialize, ToSchema)]
pub struct CaseEntityRequest {
    /// `user`, `host` or `ip`.
    pub kind: String,
    pub value: String,
}

/// GetCaseSettings
#[utoipa::path(
    get,
    path = "/{org_id}/security/cases/settings",
    context_path = "/api",
    tag = "Security",
    operation_id = "GetCaseSettings",
    summary = "Security case lifecycle settings",
    description = "When quiet low-priority security cases close on their own, how long firings on the same entity keep joining one case, when a case shows as quiet, and how many entity cases a detection opens per hour",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = CaseSettings),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Security", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    ),
)]
pub async fn get_case_settings(Path(org_id): Path<String>) -> Response {
    match db::organization::read_org_setting(&org_id, |s| s.security_cases).await {
        Ok(settings) => MetaHttpResponse::json(settings),
        Err(e) => MetaHttpResponse::internal_error(e),
    }
}

/// UpdateCaseSettings
#[utoipa::path(
    put,
    path = "/{org_id}/security/cases/settings",
    context_path = "/api",
    tag = "Security",
    operation_id = "UpdateCaseSettings",
    summary = "Update security case lifecycle settings",
    description = "Sets the days without a firing after which a P3, P4 or unprioritized case nobody owns closes on its own (auto_close_low_priority_days, 0 never closes one), the entity grouping window in minutes (0 opens one case per detection), the hours after which a case shows as quiet, and the entity cases a detection opens per hour before the rest join its rolled-up case (0 is no limit). Needs the Security admin grant.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    request_body(content = CaseSettings, content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = CaseSettings),
        (status = 400, description = "Out of range", content_type = "application/json", body = ()),
        (status = 403, description = "Needs the Security admin grant", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Security", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    ),
)]
pub async fn update_case_settings(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    Json(settings): Json<CaseSettings>,
) -> Response {
    if let Err(msg) = settings.validate() {
        return MetaHttpResponse::bad_request(msg);
    }
    if let Err(res) = require_permission(
        try_security_allowed(&org_id, &user_email.user_id, "DELETE").await,
        "Case settings need the Security admin permission",
    ) {
        return res;
    }
    audit::mark();
    match db::organization::update_org_setting(&org_id, move |data| {
        data.security_cases = settings;
        true
    })
    .await
    {
        Ok(_) => MetaHttpResponse::json(settings),
        Err(e) => MetaHttpResponse::internal_error(e),
    }
}

/// LookupSecurityCases
#[utoipa::path(
    get,
    path = "/{org_id}/security/cases/by_alert",
    context_path = "/api",
    tag = "Security",
    operation_id = "LookupSecurityCases",
    summary = "The open case of each detection",
    description = "For each SIEM detection id, the open case it currently fires into",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name"), CaseLookupQuery),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = CaseLookupResponse),
        (status = 400, description = "Too many ids", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Security", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    ),
)]
pub async fn lookup_cases(
    Path(org_id): Path<String>,
    Query(query): Query<CaseLookupQuery>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    if let Err(resp) = guard_siem_case(&org_id, &user_email.user_id, "GET", true).await {
        return resp;
    }
    let requested = parse_ids(&query.alert_ids);
    if requested.len() > MAX_LOOKUP_IDS {
        return MetaHttpResponse::bad_request(format!("At most {MAX_LOOKUP_IDS} alert ids"));
    }
    let mut cases = HashMap::new();
    for alert_id in requested {
        if !super::is_siem_alert(&org_id, &alert_id).await {
            continue;
        }
        // A detection that once fired as ops still holds its old ops incident beside its case.
        match infra::table::alert_incidents::find_open_incident_containing_alert(
            &org_id,
            &alert_id,
            infra::table::alert_incidents::CaseFilter::OnlyCases,
        )
        .await
        {
            Ok(Some(case)) => {
                cases.insert(
                    alert_id,
                    CaseRef {
                        id: case.id,
                        title: case.title,
                        status: case.status,
                        severity: case.severity,
                    },
                );
            }
            Ok(None) => {}
            Err(e) => return MetaHttpResponse::internal_error(e),
        }
    }
    MetaHttpResponse::json(CaseLookupResponse { cases })
}

/// PromoteToSecurityCase
#[utoipa::path(
    post,
    path = "/{org_id}/security/cases",
    context_path = "/api",
    tag = "Security",
    operation_id = "PromoteToSecurityCase",
    summary = "Open a case from detection firings or an event, or add them to an open case",
    description = "Every firing must come from a SIEM detection. With `case_id` the firings join that open security case, raising its priority when one is more severe; without it a new case opens at the most severe firing's Sigma level. With `event` instead of firings, the case opens on the host, user or address the event names and spans the event's time. The case's timeline records who did it.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    request_body(content = PromoteRequest, content_type = "application/json"),
    responses(
        (status = 200, description = "The case", content_type = "application/json", body = config::meta::alerts::incidents::Incident),
        (status = 400, description = "Invalid firings or case", content_type = "application/json", body = ()),
        (status = 403, description = "Needs the Security triage grant", content_type = "application/json", body = ()),
        (status = 404, description = "Case not found", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Security", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    ),
)]
pub async fn promote_to_case(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    Json(req): Json<PromoteRequest>,
) -> Response {
    let user_id = user_email.user_id;
    if let Err(resp) = guard_siem_case(&org_id, &user_id, "PUT", true).await {
        return resp;
    }
    let title = req.title.as_deref().map(str::trim).unwrap_or_default();
    if title.chars().count() > MAX_CASE_TITLE_CHARS {
        return MetaHttpResponse::bad_request(format!(
            "Title cannot exceed {MAX_CASE_TITLE_CHARS} characters"
        ));
    }
    if let Some(event) = req.event {
        let opening = match event_opening(req.priority, &req.entities, req.note) {
            Ok(opening) => opening,
            Err(message) => return MetaHttpResponse::bad_request(message),
        };
        return promote_event(
            &org_id,
            &user_id,
            req.case_id.as_deref(),
            title,
            event,
            opening,
        )
        .await;
    }
    if req.firings.is_empty() || req.firings.len() > MAX_PROMOTED_FIRINGS {
        return MetaHttpResponse::bad_request(format!(
            "Send between 1 and {MAX_PROMOTED_FIRINGS} firings"
        ));
    }

    let client = infra::db::get_orm_client_ro().await;
    let mut firings = Vec::with_capacity(req.firings.len());
    let mut severity: Option<IncidentSeverity> = None;
    let mut first_title = None;
    for firing in &req.firings {
        let detection = match firing.alert_id.parse::<Ksuid>() {
            Ok(id) if super::is_siem_alert(&org_id, &firing.alert_id).await => {
                db::alerts::alert::get_by_id(client, &org_id, id).await
            }
            _ => Ok(None),
        };
        let alert = match detection {
            Ok(Some((_, alert))) => alert,
            Ok(None) => {
                return MetaHttpResponse::bad_request(format!(
                    "{} is not a Security detection",
                    firing.alert_id
                ));
            }
            Err(e) => return MetaHttpResponse::internal_error(e),
        };
        let attrs = alert.context_attributes.as_ref();
        let level = attrs
            .and_then(|a| a.get("sigma_level"))
            .and_then(|l| sigma_severity(l));
        severity = most_severe(severity, level);
        first_title.get_or_insert_with(|| {
            attrs
                .and_then(|a| a.get("sigma_title"))
                .filter(|t| !t.trim().is_empty())
                .cloned()
                .unwrap_or_else(|| alert.name.clone())
        });
        firings.push(AttachedFiring {
            alert_id: firing.alert_id.clone(),
            alert_name: alert.name,
            fired_at: firing.fired_at,
        });
    }

    if let Some(case_id) = req.case_id.as_deref()
        && let Err(resp) = open_security_case(&org_id, case_id).await
    {
        return resp;
    }

    let title = match (title.is_empty(), first_title) {
        (false, _) => title.to_string(),
        (true, Some(rule)) if req.firings.len() > 1 => {
            format!("{rule} (+{} more)", req.firings.len() - 1)
        }
        (true, rule) => rule.unwrap_or_default(),
    };
    audit::mark();
    match openobserve_core::alerts::incidents::attach_firings_to_case(
        &org_id,
        req.case_id.as_deref(),
        &title,
        severity.unwrap_or_default(),
        &firings,
        &user_id,
    )
    .await
    {
        Ok(case) => MetaHttpResponse::json(case),
        Err(e) if e.to_string().contains("not found") => {
            MetaHttpResponse::not_found("Incident not found")
        }
        Err(e) => MetaHttpResponse::internal_error(e),
    }
}

/// EscalateSecurityCase
#[utoipa::path(
    post,
    path = "/{org_id}/security/cases/{case_id}/escalate",
    context_path = "/api",
    tag = "Security",
    operation_id = "EscalateSecurityCase",
    summary = "Escalate a security case to an observability incident",
    description = "Links the case to an open observability incident, or with `incident_id` null opens a new incident that pages on-call, notifies and starts its analysis like any new incident. The new incident takes `title` and `severity`, defaulting to the case's title and priority. A case escalated before answers with that incident. Closing either one never closes the other.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("case_id" = String, Path, description = "Security case ID"),
    ),
    request_body(content = EscalateRequest, content_type = "application/json"),
    responses(
        (status = 200, description = "The incident the case is escalated to", content_type = "application/json", body = EscalateResponse),
        (status = 400, description = "Title too long", content_type = "application/json", body = ()),
        (status = 403, description = "Needs the Security triage grant and the incidents write permission", content_type = "application/json", body = ()),
        (status = 404, description = "Case or incident not found", content_type = "application/json", body = ()),
        (status = 409, description = "The incident is a security case or resolved", content_type = "application/json", body = ()),
        (status = 500, description = "The incident was created but a step of its announcement failed; a retry finishes it", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Security", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    ),
)]
pub async fn escalate_case(
    Path((org_id, case_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    Json(req): Json<EscalateRequest>,
) -> Response {
    use openobserve_core::alerts::incidents::{EscalateTo, EscalationError};

    let user_id = user_email.user_id;
    if let Err(resp) = guard_siem_case(&org_id, &user_id, "PUT", true).await {
        return resp;
    }
    if req
        .title
        .as_deref()
        .is_some_and(|t| t.trim().chars().count() > MAX_CASE_TITLE_CHARS)
    {
        return MetaHttpResponse::bad_request(format!(
            "Title cannot exceed {MAX_CASE_TITLE_CHARS} characters"
        ));
    }
    // Opening an incident is a create, linking one an update.
    let method = if req.incident_id.is_some() {
        "PUT"
    } else {
        "POST"
    };
    if let Err(res) = require_permission(
        super::try_incidents_allowed(&org_id, &user_id, method).await,
        "Escalating a case needs the incidents write permission",
    ) {
        return res;
    }
    audit::mark();
    let to = match req.incident_id.as_deref() {
        Some(id) => EscalateTo::Incident(id),
        None => EscalateTo::New {
            title: req.title.as_deref(),
            severity: req.severity,
        },
    };
    match openobserve_core::alerts::incidents::escalate_case(&org_id, &case_id, to).await {
        Ok(escalation) => MetaHttpResponse::json(EscalateResponse {
            incident_id: escalation.incident_id,
            created: escalation.created,
        }),
        Err(EscalationError::NotFound(message)) => MetaHttpResponse::not_found(message),
        Err(EscalationError::Conflict(message)) => MetaHttpResponse::conflict(message),
        Err(EscalationError::Unannounced(message)) => MetaHttpResponse::internal_error(message),
        Err(EscalationError::Failed(e)) => MetaHttpResponse::internal_error(e),
    }
}

/// Opens a case from one event, or adds the event to an open case.
async fn promote_event(
    org_id: &str,
    user_id: &str,
    case_id: Option<&str>,
    title: &str,
    event: PromoteEvent,
    opening: openobserve_core::alerts::incidents::EventCaseOpening,
) -> Response {
    let stream = event.stream.trim();
    if stream.is_empty() || event.timestamp <= 0 {
        return MetaHttpResponse::bad_request("An event needs its stream and timestamp");
    }
    if event.fields.len() > MAX_EVENT_FIELDS {
        return MetaHttpResponse::bad_request(format!(
            "An event can carry at most {MAX_EVENT_FIELDS} fields"
        ));
    }
    if let Err(resp) = super::guard_stream_reads(org_id, user_id, [stream]).await {
        return resp;
    }
    if let Some(case_id) = case_id
        && let Err(resp) = open_security_case(org_id, case_id).await
    {
        return resp;
    }
    let event = openobserve_core::alerts::incidents::CaseEvent {
        stream: stream.to_string(),
        at: event.timestamp,
        fields: event.fields,
        opening,
    };
    audit::mark();
    match openobserve_core::alerts::incidents::attach_event_to_case(
        org_id,
        case_id,
        (!title.is_empty()).then_some(title),
        &event,
        user_id,
    )
    .await
    {
        Ok(case) => MetaHttpResponse::json(case),
        Err(e) if e.to_string().contains("not found") => {
            MetaHttpResponse::not_found("Incident not found")
        }
        Err(e) => MetaHttpResponse::internal_error(e),
    }
}

/// The priority, entities and note an analyst set on an event case, or why they are refused.
fn event_opening(
    priority: Option<IncidentSeverity>,
    entities: &[CaseEntityRequest],
    note: Option<String>,
) -> Result<openobserve_core::alerts::incidents::EventCaseOpening, String> {
    if entities.len() > MAX_CASE_ENTITIES {
        return Err(format!(
            "A case can name at most {MAX_CASE_ENTITIES} entities"
        ));
    }
    let note = note.map(|n| n.trim().to_string()).filter(|n| !n.is_empty());
    if note
        .as_ref()
        .is_some_and(|n| n.chars().count() > MAX_CASE_NOTE_CHARS)
    {
        return Err(format!(
            "A note cannot exceed {MAX_CASE_NOTE_CHARS} characters"
        ));
    }
    use o2_enterprise::enterprise::security::cases;
    let mut named: Vec<cases::Entity> = Vec::new();
    for e in entities {
        // An array field (k8s `sourceIPs`) names one entity per element.
        let values = cases::entity_values(&e.value);
        if values.is_empty() {
            return Err(format!("{} is not a {} entity", e.value.trim(), e.kind));
        }
        for value in values {
            let entity = cases::entity_from(&e.kind, &value)
                .ok_or_else(|| format!("{value} is not a {} entity", e.kind))?;
            if !named
                .iter()
                .any(|n| n.key == entity.key && n.value == entity.value)
            {
                named.push(entity);
            }
        }
    }
    if named.len() > MAX_CASE_ENTITIES {
        return Err(format!(
            "A case can name at most {MAX_CASE_ENTITIES} entities"
        ));
    }
    let entities = named;
    Ok(openobserve_core::alerts::incidents::EventCaseOpening {
        severity: priority,
        entities,
        note,
    })
}

/// `Ok` when `case_id` is an unresolved security case of the org.
async fn open_security_case(org_id: &str, case_id: &str) -> Result<(), Response> {
    match infra::table::alert_incidents::get(org_id, case_id).await {
        Ok(Some(case)) if case.status == "resolved" => {
            return Err(MetaHttpResponse::bad_request(
                "Reopen the case before adding to it",
            ));
        }
        Ok(Some(_)) => {}
        Ok(None) => return Err(MetaHttpResponse::not_found("Incident not found")),
        Err(e) => return Err(MetaHttpResponse::internal_error(e)),
    }
    if !super::incident_touches_siem(org_id, case_id).await {
        return Err(MetaHttpResponse::bad_request("Not a Security case"));
    }
    Ok(())
}

/// Distinct, non-empty ids from a comma-separated list, in order.
fn parse_ids(raw: &str) -> Vec<String> {
    let mut ids: Vec<String> = Vec::new();
    for id in raw.split(',').map(str::trim).filter(|id| !id.is_empty()) {
        if !ids.iter().any(|seen| seen == id) {
            ids.push(id.to_string());
        }
    }
    ids
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_an_event_case_takes_the_analysts_priority_entities_and_note() {
        let entity = |kind: &str, value: &str| CaseEntityRequest {
            kind: kind.to_string(),
            value: value.to_string(),
        };
        let opening = event_opening(
            Some(IncidentSeverity::P1),
            &[entity("host", "WS-01"), entity("ip", "10.0.0.5")],
            Some("  beacon seen  ".to_string()),
        )
        .unwrap();
        assert_eq!(opening.severity, Some(IncidentSeverity::P1));
        assert_eq!(opening.entities.len(), 2);
        assert_eq!(opening.note.as_deref(), Some("beacon seen"));
        assert!(
            event_opening(None, &[], Some(" ".to_string()))
                .unwrap()
                .note
                .is_none()
        );
        assert!(event_opening(None, &[entity("ip", "nope")], None).is_err());
        let many: Vec<_> = (0..11).map(|i| entity("host", &format!("h{i}"))).collect();
        assert!(event_opening(None, &many, None).is_err());
        assert!(event_opening(None, &[], Some("x".repeat(4001))).is_err());
        let k8s = event_opening(
            None,
            &[entity(
                "ip",
                r#"["45.137.21.9","45.137.21.10","45.137.21.9"]"#,
            )],
            None,
        )
        .unwrap();
        let ips: Vec<&str> = k8s.entities.iter().map(|e| e.value.as_str()).collect();
        assert_eq!(
            ips,
            ["45.137.21.9", "45.137.21.10"],
            "one entity per element"
        );
        assert_eq!(k8s.entities[0].display, "45.137.21.9");
        assert!(event_opening(None, &[entity("ip", "[]")], None).is_err());
    }

    #[test]
    fn test_parse_ids_drops_blanks_and_repeats() {
        assert_eq!(parse_ids(" a,b,,a , c"), ["a", "b", "c"]);
        assert!(parse_ids("").is_empty());
    }

    #[tokio::test]
    async fn test_escalating_a_case_answers_by_grant_case_and_incident() {
        use axum::{body::to_bytes, http::StatusCode};
        use infra::table::alert_incidents as rows;

        crate::request::security::tests::meta_store().await;
        let org = format!("esc_{}", config::ider::ksuid());
        let now = config::utils::time::now_micros();
        let open_case = |title: &'static str| {
            let org = org.clone();
            async move {
                let activity = rows::CaseActivity {
                    first_event_at: now,
                    last_event_at: now,
                    historical: false,
                };
                rows::create_security_case(
                    &org,
                    "P2",
                    serde_json::json!({}),
                    "AlertId",
                    activity,
                    Some(title.into()),
                    None,
                )
                .await
                .unwrap()
                .id
            }
        };
        let (case, other, spare) = (
            open_case("Brute force").await,
            open_case("Port scan").await,
            open_case("Beacon").await,
        );
        let incident = |title: &'static str| {
            let org = org.clone();
            async move {
                rows::create(
                    &org,
                    "P3",
                    serde_json::json!({}),
                    "AlertId",
                    now,
                    Some(title.into()),
                )
                .await
                .unwrap()
                .id
            }
        };
        let (ops, closed, quiet) = (
            incident("Checkout errors").await,
            incident("Disk full").await,
            incident("Slow login").await,
        );
        rows::update_status(&org, &closed, "resolved")
            .await
            .unwrap();
        let grant = |user: &str, methods: &[&'static str]| {
            crate::request::security::tests::grant(user, methods);
            user.to_string()
        };
        let reader = grant("reader@acme.io", &["GET"]);
        let triager = grant("triager@acme.io", &["GET", "PUT"]);
        let escalator = grant(
            "escalator@acme.io",
            &["GET", "PUT", "incidents:POST", "incidents:PUT"],
        );
        let to = |target: Option<&str>| EscalateRequest {
            incident_id: target.map(str::to_string),
            title: None,
            severity: None,
        };
        let escalate = |user: &String, case: &str, req: EscalateRequest| {
            let path = Path((org.clone(), case.to_string()));
            let caller = Headers(UserEmail {
                user_id: user.clone(),
            });
            async move {
                let response = escalate_case(path, caller, Json(req)).await;
                let status = response.status();
                let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
                (
                    status,
                    serde_json::from_slice::<EscalateResponse>(&body).ok(),
                )
            }
        };
        for (row, user, at, req, status) in [
            (
                "no Security triage",
                &reader,
                case.as_str(),
                to(None),
                StatusCode::FORBIDDEN,
            ),
            (
                "no incidents write",
                &triager,
                case.as_str(),
                to(None),
                StatusCode::FORBIDDEN,
            ),
            (
                "title too long",
                &escalator,
                case.as_str(),
                EscalateRequest {
                    title: Some("x".repeat(256)),
                    ..to(None)
                },
                StatusCode::BAD_REQUEST,
            ),
            (
                "no such case",
                &escalator,
                "missing",
                to(None),
                StatusCode::NOT_FOUND,
            ),
            (
                "not a case",
                &escalator,
                ops.as_str(),
                to(None),
                StatusCode::NOT_FOUND,
            ),
            (
                "no such incident",
                &escalator,
                other.as_str(),
                to(Some("missing")),
                StatusCode::NOT_FOUND,
            ),
            (
                "onto a case",
                &escalator,
                other.as_str(),
                to(Some(spare.as_str())),
                StatusCode::CONFLICT,
            ),
            (
                "onto a resolved incident",
                &escalator,
                other.as_str(),
                to(Some(closed.as_str())),
                StatusCode::CONFLICT,
            ),
        ] {
            assert_eq!(escalate(user, at, req).await, (status, None), "{row}");
        }
        let edited = EscalateRequest {
            title: Some(" Credential theft on WS-01 ".into()),
            severity: Some(IncidentSeverity::P1),
            ..to(None)
        };
        let (status, Some(created)) = escalate(&escalator, &case, edited).await else {
            panic!("no escalation body");
        };
        assert_eq!((status, created.created), (StatusCode::OK, true));
        let same = EscalateResponse {
            incident_id: created.incident_id.clone(),
            created: false,
        };
        for target in [None, Some(ops.as_str())] {
            assert_eq!(
                escalate(&escalator, &case, to(target)).await,
                (StatusCode::OK, Some(same.clone())),
                "{target:?}"
            );
        }
        let linked = EscalateResponse {
            incident_id: ops.clone(),
            created: false,
        };
        assert_eq!(
            escalate(&escalator, &other, to(Some(ops.as_str()))).await,
            (StatusCode::OK, Some(linked))
        );

        let caller = || {
            Headers(UserEmail {
                user_id: escalator.clone(),
            })
        };
        let body = |response: Response| async move {
            assert_eq!(response.status(), StatusCode::OK);
            let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
            serde_json::from_slice::<serde_json::Value>(&body).unwrap()
        };
        let want: HashMap<&str, Vec<&str>> = HashMap::from([
            (case.as_str(), vec![created.incident_id.as_str()]),
            (created.incident_id.as_str(), vec![case.as_str()]),
            (other.as_str(), vec![ops.as_str()]),
            (ops.as_str(), vec![other.as_str()]),
            (spare.as_str(), vec![]),
            (quiet.as_str(), vec![]),
            (closed.as_str(), vec![]),
        ]);
        let no_cases = serde_json::json!([]);
        let mut listed = 0;
        for siem in [false, true] {
            use crate::request::alerts::incidents::{ListIncidentsQuery, list_incidents};
            let query = ListIncidentsQuery {
                status: None,
                limit: 50,
                offset: 0,
                siem,
            };
            let page = body(list_incidents(Path(org.clone()), Query(query), caller()).await).await;
            for item in page["incidents"].as_array().unwrap() {
                let id = item["id"].as_str().unwrap();
                assert_eq!(
                    item["linked_ids"],
                    serde_json::json!(want[id]),
                    "list siem={siem} {id}"
                );
                // Only a security case answers with its promotion links; an incident never does.
                let cases = item.get("linked_case_ids");
                assert_eq!(cases, siem.then_some(&no_cases), "list siem={siem} {id}");
                listed += 1;
            }
        }
        assert_eq!(listed, want.len(), "both lists cover every row");
        let query = crate::request::security::triage::CaseSearchQuery::default();
        let search = crate::request::security::triage::search_cases(
            Path(org.clone()),
            Query(query),
            caller(),
        );
        let found = body(search.await).await;
        let found = found["incidents"].as_array().unwrap();
        assert_eq!(found.len(), 3, "the case search lists every case");
        for item in found {
            let id = item["id"].as_str().unwrap();
            assert_eq!(
                item["linked_ids"],
                serde_json::json!(want[id]),
                "search {id}"
            );
        }
        for id in [&case, &created.incident_id] {
            use crate::request::alerts::incidents::get_incident;
            let detail = body(get_incident(Path((org.clone(), id.clone())), caller()).await).await;
            assert_eq!(
                detail["linked_ids"],
                serde_json::json!(want[id.as_str()]),
                "detail {id}"
            );
            let cases = detail.get("linked_case_ids");
            assert_eq!(cases, (id == &case).then_some(&no_cases), "detail {id}");
        }
        let path = Path((org.clone(), created.incident_id.clone()));
        let opened = crate::request::alerts::incidents::get_incident(path, caller());
        let opened = body(opened.await).await;
        assert_eq!(
            (&opened["title"], &opened["severity"]),
            (
                &serde_json::json!("Credential theft on WS-01"),
                &serde_json::json!("P1")
            ),
            "the analyst's title and severity, not the case's P2"
        );
    }

    #[tokio::test]
    async fn test_out_of_range_case_settings_are_refused() {
        let defaults = CaseSettings::default();
        for settings in [
            CaseSettings {
                auto_close_days: 400,
                group_window_minutes: 60,
                ..defaults
            },
            CaseSettings {
                auto_close_low_priority_days: 400,
                ..defaults
            },
            CaseSettings {
                quiet_after_hours: 0,
                ..defaults
            },
            CaseSettings {
                overflow_cases_per_hour: 1001,
                ..defaults
            },
        ] {
            let response = update_case_settings(
                Path("org".to_string()),
                Headers(UserEmail {
                    user_id: "a@acme.io".to_string(),
                }),
                Json(settings),
            )
            .await;
            assert_eq!(
                response.status(),
                axum::http::StatusCode::BAD_REQUEST,
                "{settings:?}"
            );
        }
    }
}
