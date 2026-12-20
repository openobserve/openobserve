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

//! Token-authenticated inbound webhook endpoint for external alert sources
//! (Grafana, Alertmanager, generic webhooks). Deliberately registered in
//! `basic_routes()` (not the authenticated `service_routes` scope) — token
//! validation happens only inside this handler, never in
//! `src/api/common/src/auth/validator.rs`. See GHSA-wffq-g8qf-ccmv: widening
//! the shared token classifier there caused an auth bypass in the past; this
//! new `o2iat_` token type must not repeat that mistake.

#[cfg(feature = "enterprise")]
use axum::Json;
use axum::{extract::Path, http::HeaderMap, response::Response};

use crate::common::meta::http::HttpResponse as MetaHttpResponse;

/// Maximum number of individual alerts accepted in a single webhook request.
pub const MAX_ALERTS_PER_REQUEST: usize = 200;

/// Maximum request body size accepted for these routes (bytes).
pub const MAX_BODY_BYTES: usize = 1_048_576;

/// The incident changes of one request: one row per incident, a resolve replacing an earlier one.
#[cfg(feature = "enterprise")]
#[derive(Debug, Default)]
struct IncidentChanges(
    std::collections::BTreeMap<String, (config::meta::audit::ChangeAction, String)>,
);

#[cfg(feature = "enterprise")]
impl IncidentChanges {
    fn correlated(
        &mut self,
        outcome: &config::meta::alerts::incidents::IncidentCorrelationOutcome,
        source: &str,
        title: &str,
    ) {
        let Some(change) = outcome.change(&format!("{title} ({source})")) else {
            return;
        };
        self.0
            .entry(outcome.incident_id().to_string())
            .or_insert(change);
    }

    fn resolved(&mut self, incident_id: String) {
        let reason = "auto-resolved: all external alerts resolved".to_string();
        self.0.insert(
            incident_id,
            (config::meta::audit::ChangeAction::Resolve, reason),
        );
    }

    fn record(self, org_id: &str) {
        for (incident_id, (action, reason)) in self.0 {
            audit::record_change(audit::Change {
                reason: Some(reason),
                ..audit::Change::new(
                    org_id,
                    config::meta::audit::ObjectType::Incident,
                    &incident_id,
                    action,
                )
            });
        }
    }
}

/// Extracts the integration token from either the `Authorization: Bearer` header
/// or a path-embedded token, preferring the header when both are present.
#[cfg_attr(not(feature = "enterprise"), allow(dead_code))]
pub(crate) fn extract_token(auth_header: Option<&str>, path_token: Option<&str>) -> Option<String> {
    if let Some(h) = auth_header
        && let Some(t) = h.strip_prefix("Bearer ")
        && t.starts_with(infra::table::incident_integrations::INCIDENT_INTEGRATION_TOKEN_PREFIX)
    {
        return Some(t.to_string());
    }
    path_token
        .filter(|t| {
            t.starts_with(infra::table::incident_integrations::INCIDENT_INTEGRATION_TOKEN_PREFIX)
        })
        .map(|t| t.to_string())
}

/// 403 when the org is blocked or gone (a leaked token dies with it), 500 when unreadable.
pub async fn inactive_org_response(org_id: &str) -> Option<Response> {
    org_status_refusal(org_id, db::org_status::read_active(org_id).await)
}

/// 403 for an inactive org, 500 when its status could not be read; None lets the request on.
pub fn org_status_refusal(
    org_id: &str,
    active: Result<bool, impl std::fmt::Display>,
) -> Option<Response> {
    match active {
        Ok(true) => None,
        Ok(false) => Some(MetaHttpResponse::forbidden("organization is not active")),
        Err(e) => {
            log::error!("cannot read the status of org {org_id}: {e}");
            Some(MetaHttpResponse::internal_error(
                "cannot read the organization status",
            ))
        }
    }
}

#[cfg(feature = "enterprise")]
#[utoipa::path(
    post,
    path = "/v2/{org_id}/incidents/events",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "IngestExternalIncidentEvents",
    summary = "Ingest events from an external alert source",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    request_body(content = serde_json::Value, description = "Alert payload: one object, or an array of objects for the generic format", content_type = "application/json"),
    responses(
        (status = 202, description = "Accepted; carries the accepted and rejected counts and the per-alert errors", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn ingest_events(
    Path(org_id): Path<String>,
    headers: HeaderMap,
    Json(body): Json<serde_json::Value>,
) -> Response {
    let auth = headers.get("authorization").and_then(|v| v.to_str().ok());
    handle_events(org_id, extract_token(auth, None), headers, body).await
}

#[cfg(feature = "enterprise")]
#[utoipa::path(
    post,
    path = "/v2/{org_id}/incidents/events/{token}",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "IngestExternalIncidentEventsWithToken",
    summary = "Ingest events using a token in the URL",
    security(),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("token" = String, Path, description = "Integration token"),
    ),
    request_body(content = serde_json::Value, description = "Alert payload: one object, or an array of objects for the generic format", content_type = "application/json"),
    responses(
        (status = 202, description = "Accepted; carries the accepted and rejected counts and the per-alert errors", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn ingest_events_url_token(
    Path((org_id, token)): Path<(String, String)>,
    headers: HeaderMap,
    Json(body): Json<serde_json::Value>,
) -> Response {
    handle_events(org_id, extract_token(None, Some(&token)), headers, body).await
}

#[cfg(feature = "enterprise")]
async fn handle_events(
    org_id: String,
    token: Option<String>,
    headers: HeaderMap,
    body: serde_json::Value,
) -> Response {
    use o2_enterprise::enterprise::common::config::get_config as o2_config;
    if !o2_config().incidents.enabled {
        return MetaHttpResponse::forbidden("External alert sources not enabled");
    }
    let Some(token) = token else {
        return MetaHttpResponse::not_found("not found"); // never confirm token semantics
    };
    let integration = match infra::table::incident_integrations::find_by_token(&token).await {
        Ok(Some(i)) if i.org_id == org_id => i,
        Ok(_) => return MetaHttpResponse::not_found("not found"),
        Err(e) => return MetaHttpResponse::internal_error(e),
    };
    if let Some(resp) = inactive_org_response(&integration.org_id).await {
        return resp;
    }
    let ctx = config::meta::audit::AuditCtx::webhook(
        integration.id.clone(),
        integration.name.clone(),
        config::ider::generate_trace_id(),
    );
    config::meta::audit::audit_ctx::scope(ctx, ingest_for(org_id, integration, headers, body)).await
}

/// Ingests one request's events for its integration, as that integration's actor.
#[cfg(feature = "enterprise")]
async fn ingest_for(
    org_id: String,
    integration: infra::table::incident_integrations::IncidentIntegrationRecord,
    headers: HeaderMap,
    body: serde_json::Value,
) -> Response {
    let now = chrono::Utc::now().timestamp_micros();
    let ua = headers.get("user-agent").and_then(|v| v.to_str().ok());
    let detected = if integration.source_type == "auto" {
        openobserve_core::alerts::external_alerts::detect_source(ua, &body)
    } else {
        // explicit source_type pins the parser
        match integration.source_type.as_str() {
            "grafana" => openobserve_core::alerts::external_alerts::DetectedSource::Grafana,
            "alertmanager" => {
                openobserve_core::alerts::external_alerts::DetectedSource::Alertmanager
            }
            _ => openobserve_core::alerts::external_alerts::DetectedSource::Generic,
        }
    };

    let events = match openobserve_core::alerts::external_alerts::normalize(detected, &body, now) {
        Ok(evs) => evs,
        Err(reason) => {
            let _ = infra::table::incident_integrations::touch_sender(
                infra::table::incident_integrations::TouchSenderParams {
                    integration_id: &integration.id,
                    detected_source: detected.as_str(),
                    sender_label: None,
                    now,
                    accepted: 0,
                    rejected: 1,
                    saw_resolved: false,
                },
            )
            .await;
            return MetaHttpResponse::bad_request(reason);
        }
    };
    if events.len() > MAX_ALERTS_PER_REQUEST {
        return MetaHttpResponse::bad_request(format!(
            "too many alerts in one request: {} > {MAX_ALERTS_PER_REQUEST}",
            events.len()
        )); // 400; sources should configure max_alerts/grouping
    }

    let base_destinations: Vec<String> = integration.destinations.clone();

    let (mut accepted, mut rejected, mut saw_resolved) = (0u32, 0u32, false);
    let mut errors: Vec<serde_json::Value> = Vec::new();
    let mut changes = IncidentChanges::default();
    for (i, ev) in events.iter().enumerate() {
        if ev.status == config::meta::alerts::incidents::ExternalAlertStatus::Resolved {
            saw_resolved = true;
        }
        match infra::table::external_alerts::upsert_event(
            &org_id,
            &integration.id,
            detected.as_str(),
            ev,
        )
        .await
        {
            Ok((record, outcome)) => {
                accepted += 1;
                use infra::table::external_alerts::UpsertOutcome::*;
                if matches!(outcome, Inserted | Refreshed | Reopened) {
                    match openobserve_core::alerts::incidents::correlate_external_event(
                        &org_id,
                        &record,
                        base_destinations.clone(),
                        integration.oncall_team.as_deref(),
                    )
                    .await
                    {
                        Ok(Some(correlated)) => {
                            changes.correlated(&correlated, detected.as_str(), &record.title)
                        }
                        Ok(None) => {}
                        Err(e) => log::warn!(
                            "[external_alerts] correlation failed for {}: {e}",
                            record.id
                        ),
                    }
                } else if matches!(outcome, ResolvedApplied) {
                    match openobserve_core::alerts::incidents::try_auto_resolve_incident_for_external_alert(
                        &org_id, &record.id,
                    )
                    .await
                    {
                        Ok(Some(incident_id)) => changes.resolved(incident_id),
                        Ok(None) => {}
                        Err(e) => log::warn!(
                            "[external_alerts] auto-resolve check failed for {}: {e}",
                            record.id
                        ),
                    }
                }
            }
            Err(e) => {
                rejected += 1;
                errors.push(serde_json::json!({"index": i, "reason": e.to_string()}));
            }
        }
    }
    changes.record(&org_id);
    let sender_label = openobserve_core::alerts::external_alerts::derive_sender_label(&events);
    let _ = infra::table::incident_integrations::touch_sender(
        infra::table::incident_integrations::TouchSenderParams {
            integration_id: &integration.id,
            detected_source: detected.as_str(),
            sender_label: sender_label.as_deref(),
            now,
            accepted,
            rejected,
            saw_resolved,
        },
    )
    .await;

    Response::builder()
        .status(axum::http::StatusCode::ACCEPTED)
        .header(axum::http::header::CONTENT_TYPE, "application/json")
        .body(
            serde_json::json!({"accepted": accepted, "rejected": rejected, "errors": errors})
                .to_string()
                .into(),
        )
        .unwrap()
}

#[cfg(not(feature = "enterprise"))]
#[utoipa::path(
    post,
    path = "/v2/{org_id}/incidents/events",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "IngestExternalIncidentEvents",
    summary = "Ingest events from an external alert source",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    request_body(content = serde_json::Value, description = "Alert payload: one object, or an array of objects for the generic format", content_type = "application/json"),
    responses(
        (status = 202, description = "Accepted; carries the accepted and rejected counts and the per-alert errors", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn ingest_events(_path: Path<String>, _headers: HeaderMap) -> Response {
    MetaHttpResponse::forbidden("Not Supported")
}

#[cfg(not(feature = "enterprise"))]
#[utoipa::path(
    post,
    path = "/v2/{org_id}/incidents/events/{token}",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "IngestExternalIncidentEventsWithToken",
    summary = "Ingest events using a token in the URL",
    security(),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("token" = String, Path, description = "Integration token"),
    ),
    request_body(content = serde_json::Value, description = "Alert payload: one object, or an array of objects for the generic format", content_type = "application/json"),
    responses(
        (status = 202, description = "Accepted; carries the accepted and rejected counts and the per-alert errors", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn ingest_events_url_token(
    _path: Path<(String, String)>,
    _headers: HeaderMap,
) -> Response {
    MetaHttpResponse::forbidden("Not Supported")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_extract_token_prefers_bearer_then_path() {
        assert_eq!(
            extract_token(Some("Bearer o2iat_abc"), None),
            Some("o2iat_abc".to_string())
        );
        assert_eq!(
            extract_token(None, Some("o2iat_path")),
            Some("o2iat_path".to_string())
        );
        assert_eq!(
            extract_token(Some("Bearer o2iat_abc"), Some("o2iat_path")),
            Some("o2iat_abc".to_string())
        );
        assert_eq!(extract_token(Some("Basic xyz"), None), None); // wrong scheme
        assert_eq!(extract_token(Some("Bearer nope_prefix"), None), None); // wrong prefix
        assert_eq!(extract_token(None, None), None);
    }

    #[tokio::test]
    async fn test_inactive_org_response_refuses_blocked_and_missing_orgs() {
        // A missing org is read from the organizations table, which only the migrations create.
        crate::request::security::tests::meta_store().await;
        let blocked = "ext-events-blocked-org";
        common::infra::config::ORG_STATUS_CACHE.insert(
            blocked.into(),
            common::meta::organization::OrgStatus::Deleting,
        );
        let resp = inactive_org_response(blocked).await;
        common::infra::config::ORG_STATUS_CACHE.remove(blocked);
        assert_eq!(
            resp.map(|r| r.status()),
            Some(axum::http::StatusCode::FORBIDDEN)
        );
        let resp = inactive_org_response("ext-events-never-created").await;
        assert_eq!(
            resp.map(|r| r.status()),
            Some(axum::http::StatusCode::FORBIDDEN)
        );
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_one_request_records_one_change_per_incident_and_a_resolve_wins() {
        use config::meta::{
            alerts::incidents::IncidentCorrelationOutcome as O, audit::ChangeAction,
        };
        let outcome = |new: bool, id: &str| {
            let (incident_id, service_name) = (id.to_string(), String::new());
            match new {
                true => O::NewIncidentCreated {
                    incident_id,
                    service_name,
                },
                false => O::NewAlertTypeJoined {
                    incident_id,
                    service_name,
                },
            }
        };
        let capture = audit::capture_changes();
        let mut changes = IncidentChanges::default();
        changes.correlated(&outcome(true, "i1"), "source-a", "disk full");
        changes.correlated(&outcome(false, "i1"), "source-a", "cpu high");
        changes.correlated(
            &O::repeated("i2".into(), String::new(), false),
            "source-a",
            "x",
        );
        changes.correlated(&outcome(false, "i3"), "source-a", "cpu high");
        let escalated = O::SeverityEscalated {
            incident_id: "i4".into(),
            service_name: String::new(),
        };
        changes.correlated(&escalated, "source-a", "cpu high");
        changes.resolved("i3".to_string());
        changes.record("ext-events-org");
        let rows: Vec<_> = capture
            .take()
            .into_iter()
            .map(|r| {
                (
                    r.v2.object_id.unwrap(),
                    r.v2.action.unwrap(),
                    r.v2.reason.unwrap(),
                )
            })
            .collect();
        assert_eq!(
            rows,
            [
                (
                    "i1".into(),
                    ChangeAction::Create,
                    "alert disk full (source-a) fired".into()
                ),
                (
                    "i3".into(),
                    ChangeAction::Resolve,
                    "auto-resolved: all external alerts resolved".into()
                ),
                (
                    "i4".into(),
                    ChangeAction::Update,
                    "alert cpu high (source-a) fired at a higher severity".into()
                ),
            ]
        );
    }

    #[test]
    fn test_an_unreadable_org_status_is_a_server_error_not_a_refusal() {
        let status = |active: Result<bool, &str>| {
            org_status_refusal("ext-events-org", active).map(|r| r.status())
        };
        assert_eq!(status(Ok(true)), None);
        assert_eq!(status(Ok(false)), Some(axum::http::StatusCode::FORBIDDEN));
        assert_eq!(
            status(Err("db down")),
            Some(axum::http::StatusCode::INTERNAL_SERVER_ERROR)
        );
    }
}
