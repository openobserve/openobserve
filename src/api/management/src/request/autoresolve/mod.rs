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

//! AutoResolve routes: the run page, decisions on a plan, saved AutoResolves, and the internal
//! routes an AutoResolve turn reports through.

pub mod internal;
pub mod runs;
pub mod saved;

use std::{collections::BTreeSet, str::FromStr};

use axum::{
    Json,
    body::Bytes,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use config::meta::alerts::alert::Alert;
use infra::db::get_orm_client_rw;
use openobserve_core::{
    alerts::alert::{self, AlertError},
    auth::try_check_permissions,
    authz::unavailable::{SITE_PERMISSION_CHECK, unavailable_response},
    autoresolve::{
        AutoResolveError, ConnectionRefusal, RunSubject, alert_reader::AlertReader, autoresolve_on,
        incident,
    },
    background_access::rbac_enforced,
};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use svix_ksuid::Ksuid;

use crate::{
    common::meta::http::HttpResponse as MetaHttpResponse,
    request::{
        alert_calibration::dismissals::visible_alerts, alert_grants::VisibilityError, security,
    },
};

const DISABLED_MESSAGE: &str = "AutoResolve is not enabled.";
const FAILED_MESSAGE: &str = "The request could not be completed; try again.";
const ALERT_NOT_FOUND: &str = "Alert not found.";
const ONE_SUBJECT: &str = "Choose an alert or an incident, not both.";

/// The alerts the calling user may read, judged in one batch as alert calibration judges them.
struct CallerAlerts<'a>(&'a str);

#[async_trait::async_trait]
impl AlertReader for CallerAlerts<'_> {
    async fn readable(
        &self,
        org: &str,
        alert_ids: Vec<String>,
    ) -> Result<BTreeSet<String>, anyhow::Error> {
        // Without RBAC every alert is readable, and the check would read each one for nothing.
        if !rbac_enforced().await {
            return Ok(alert_ids.into_iter().collect());
        }
        visible_alerts(org, self.0, alert_ids)
            .await
            .map_err(VisibilityError::into_anyhow)
    }
}

/// Every route is a 404 while the gate is closed: flag, licence, signing keys or internal secret.
fn disabled() -> Option<Response> {
    (!autoresolve_on()).then(|| MetaHttpResponse::not_found(DISABLED_MESSAGE))
}

fn refusal(status: StatusCode, message: impl ToString) -> Response {
    (status, Json(MetaHttpResponse::error(status, message))).into_response()
}

/// A refusal the page tells apart by `reason`, a word that outlives a reworded sentence; `more`
/// adds the fields that refusal carries.
fn reasoned(status: StatusCode, message: String, reason: Option<&str>, more: Value) -> Response {
    let mut body = json!({ "code": status.as_u16(), "message": message });
    if let Some(fields) = body.as_object_mut() {
        fields.extend(reason.map(|reason| ("reason".to_string(), json!(reason))));
        if let Value::Object(more) = more {
            fields.extend(more);
        }
    }
    (status, Json(body)).into_response()
}

fn status_of(code: u16) -> StatusCode {
    StatusCode::from_u16(code).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR)
}

/// Database and internal errors are logged, never shown: the body is one generic sentence.
fn failed(context: &str, e: impl std::fmt::Display) -> Response {
    log::error!("[autoresolve] {context}: {e}");
    refusal(StatusCode::INTERNAL_SERVER_ERROR, FAILED_MESSAGE)
}

/// [`failed`], or a 503 when the error is an OpenFGA outage the caller can retry.
fn db_failed(context: &str, e: &anyhow::Error) -> Response {
    match openobserve_core::authz::unavailable::list_unavailable(e) {
        Some(outage) => openobserve_core::authz::unavailable::unavailable_response(
            openobserve_core::authz::unavailable::SITE_PERMISSION_CHECK,
            outage,
        ),
        None => failed(context, e),
    }
}

fn autoresolve_error(context: &str, e: AutoResolveError) -> Response {
    let status = match &e {
        AutoResolveError::NotEnabled
        | AutoResolveError::IncidentNotFound
        | AutoResolveError::RunNotFound => StatusCode::NOT_FOUND,
        AutoResolveError::StepNotRunning
        | AutoResolveError::RunInProgress
        | AutoResolveError::IncidentHasRun(_) => StatusCode::CONFLICT,
        AutoResolveError::NoConnections
        | AutoResolveError::ConnectionsGone
        | AutoResolveError::Refused(_) => StatusCode::UNPROCESSABLE_ENTITY,
        AutoResolveError::Admission(_) | AutoResolveError::Turn(_) => {
            StatusCode::SERVICE_UNAVAILABLE
        }
        AutoResolveError::Connections(_) => StatusCode::BAD_REQUEST,
        AutoResolveError::Db(err) => return db_failed(context, err),
    };
    match e {
        AutoResolveError::Connections(e) => connection_refusal(context, e),
        e => refusal(status, e),
    }
}

/// A 400 for a chosen connection list; `connection` names the one to take out.
fn connection_refusal(context: &str, e: ConnectionRefusal) -> Response {
    let (message, reason) = (e.to_string(), e.reason());
    let more = match e {
        ConnectionRefusal::Db(e) => return db_failed(context, &e),
        ConnectionRefusal::NotMcp { connection }
        | ConnectionRefusal::NeedsSignIn { connection }
        | ConnectionRefusal::TurnedOff { connection } => {
            json!({ "connection": { "id": connection.id, "name": connection.name } })
        }
        // `connection` keeps naming one MCP, as the API documents it; the message names them all.
        ConnectionRefusal::Removed { connections } => json!({ "connection": connections.first() }),
        _ => Value::Null,
    };
    reasoned(StatusCode::BAD_REQUEST, message, reason, more)
}

/// The alert and its folder id; `None` when it is gone or the id is no KSUID.
async fn find_alert(org_id: &str, alert_id: &str) -> Result<Option<(String, Alert)>, Response> {
    let Ok(id) = Ksuid::from_str(alert_id) else {
        return Ok(None);
    };
    match alert::get_by_id(get_orm_client_rw().await, org_id, id).await {
        Ok((folder, alert)) => Ok(Some((folder.folder_id, alert))),
        Err(AlertError::AlertNotFound) => Ok(None),
        Err(e) => Err(failed("read alert", e)),
    }
}

/// Whether the caller holds `method` on the alert in `folder`, as the alert routes check it; a
/// permission check that cannot be made is the 503.
async fn alert_allows(
    org_id: &str,
    user_id: &str,
    alert_id: &str,
    folder: &str,
    method: &str,
) -> Result<bool, Response> {
    try_check_permissions(
        alert_id,
        org_id,
        user_id,
        "alerts",
        method,
        Some(folder),
        false,
        true,
        false,
    )
    .await
    .map_err(|e| unavailable_response(SITE_PERMISSION_CHECK, e))
}

/// The alert when the caller may update it, as the alert routes check it; `None` when it is gone.
async fn updatable_alert(
    org_id: &str,
    user_id: &str,
    alert_id: &str,
) -> Result<Option<Alert>, Response> {
    let alert_id = alert_id.trim();
    let Some((folder, alert)) = find_alert(org_id, alert_id).await? else {
        return Ok(None);
    };
    if !alert_allows(org_id, user_id, alert_id, &folder, "PUT").await? {
        let message = "You cannot update this alert.".to_string();
        return Err(reasoned(
            StatusCode::FORBIDDEN,
            message,
            Some("no_alert_rights"),
            Value::Null,
        ));
    }
    let siem = security::marks_siem(alert.context_attributes.as_ref());
    security::guard_siem(org_id, user_id, "POST", siem).await?;
    Ok(Some(alert))
}

/// The alert when the caller may read it; `None` when it is gone or hidden, so a refusal does not
/// tell a hidden alert from a missing one.
async fn readable_alert(
    org_id: &str,
    user_id: &str,
    alert_id: &str,
) -> Result<Option<Alert>, Response> {
    let alert_id = alert_id.trim();
    let Some((folder, alert)) = find_alert(org_id, alert_id).await? else {
        return Ok(None);
    };
    if !alert_allows(org_id, user_id, alert_id, &folder, "GET").await? {
        return Ok(None);
    }
    let siem = security::marks_siem(alert.context_attributes.as_ref());
    let shown = !siem
        || security::try_security_allowed(org_id, user_id, "GET")
            .await
            .map_err(|e| unavailable_response(SITE_PERMISSION_CHECK, e))?;
    Ok(shown.then_some(alert))
}

/// Whether the caller may read the incident and the case whose escalation opened it, whose
/// analysis its run is handed: a security case needs Security read, any other the incidents read.
async fn incident_readable(
    org_id: &str,
    user_id: &str,
    incident_id: &str,
) -> Result<bool, Response> {
    let home = incident::home_of(org_id, incident_id)
        .await
        .map_err(|e| autoresolve_error("incident home", e))?;
    for id in BTreeSet::from([incident_id, home.as_str()]) {
        let allowed = match security::incident_touches_siem(org_id, id).await {
            true => security::try_security_allowed(org_id, user_id, "GET").await,
            false => security::try_incidents_allowed(org_id, user_id, "GET").await,
        };
        if !allowed.map_err(|e| unavailable_response(SITE_PERMISSION_CHECK, e))? {
            return Ok(false);
        }
    }
    Ok(true)
}

/// What a person's run works on, from the ids a start body carries; blank ids count as absent.
/// A run is told its incident's analysis or its alert's query, so it needs read on that subject;
/// one the caller may not read is refused like a missing one.
async fn run_subject(
    org_id: &str,
    user_id: &str,
    incident_id: Option<String>,
    alert_id: Option<String>,
) -> Result<RunSubject, Response> {
    let given = |id: Option<String>| {
        id.map(|id| id.trim().to_string())
            .filter(|id| !id.is_empty())
    };
    match (given(incident_id), given(alert_id)) {
        (Some(_), Some(_)) => Err(refusal(StatusCode::BAD_REQUEST, ONE_SUBJECT)),
        (Some(incident_id), None) => {
            match incident_readable(org_id, user_id, &incident_id).await? {
                true => Ok(RunSubject::Incident(incident_id)),
                false => Err(autoresolve_error(
                    "run subject",
                    AutoResolveError::IncidentNotFound,
                )),
            }
        }
        (None, Some(alert_id)) => match readable_alert(org_id, user_id, &alert_id).await? {
            Some(alert) => Ok(RunSubject::Alert(Box::new(alert))),
            None => Err(refusal(StatusCode::NOT_FOUND, ALERT_NOT_FOUND)),
        },
        (None, None) => Ok(RunSubject::Nothing),
    }
}

/// A person's request: the parser's text names internal fields, so it is only logged.
fn parse_body<T: DeserializeOwned>(body: &Bytes) -> Result<T, Response> {
    serde_json::from_slice(body).map_err(|e| {
        log::debug!("[autoresolve] request body refused: {e}");
        refusal(StatusCode::BAD_REQUEST, "The request body is not valid.")
    })
}

/// The model's request: it acts on the parser's detail.
fn parse_internal_body<T: DeserializeOwned>(body: &Bytes) -> Result<T, Response> {
    serde_json::from_slice(body).map_err(|e| {
        refusal(
            StatusCode::BAD_REQUEST,
            format!("The request body is not valid: {e}."),
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_run_works_on_one_subject_at_most() {
        security::tests::meta_store().await;
        security::tests::grant("ada@example.com", &["incidents:GET"]);
        let id = |id: &str| Some(id.to_string());
        let subject = |incident, alert| run_subject("acme", "ada@example.com", incident, alert);

        let both = subject(id("i1"), id("a1")).await.err().unwrap();
        assert_eq!(both.status(), StatusCode::BAD_REQUEST);
        let bytes = axum::body::to_bytes(both.into_body(), usize::MAX).await;
        let body: Value = serde_json::from_slice(&bytes.unwrap()).unwrap();
        assert_eq!(body["message"], ONE_SUBJECT);

        // A blank id is an absent one, so a form that sends both keys still starts a run.
        let on_incident = subject(id(" i1 "), id("  ")).await;
        assert!(matches!(on_incident, Ok(RunSubject::Incident(i)) if i == "i1"));
        assert!(matches!(
            subject(id(""), None).await,
            Ok(RunSubject::Nothing)
        ));
    }

    #[tokio::test]
    async fn a_run_on_an_incident_needs_read_on_it_and_on_the_case_that_opened_it() {
        use infra::table::{alert_incidents, incident_events};

        security::tests::meta_store().await;
        security::tests::grant("reader@example.com", &["incidents:GET"]);
        security::tests::grant("stranger@example.com", &["incidents:LIST", "GET"]);
        security::tests::grant("analyst@example.com", &["incidents:GET", "GET"]);
        let subject = |org: &str, user: &str, id: &str| {
            let (org, user, id) = (org.to_string(), user.to_string(), id.to_string());
            async move { run_subject(&org, &user, Some(id), None).await }
        };

        let read = subject("acme", "reader@example.com", "i1").await;
        assert!(matches!(read, Ok(RunSubject::Incident(i)) if i == "i1"));

        // A hidden incident answers as a missing one does, so the refusal does not tell them apart.
        let hidden = subject("acme", "stranger@example.com", "i1").await;
        let hidden = hidden.err().unwrap();
        let missing = autoresolve_error("run", AutoResolveError::IncidentNotFound);
        assert_eq!(hidden.status(), StatusCode::NOT_FOUND);
        let body = |response: Response| async {
            axum::body::to_bytes(response.into_body(), usize::MAX).await
        };
        assert_eq!(body(hidden).await.unwrap(), body(missing).await.unwrap());

        // The run is filed on the security case that opened the incident, so it needs that too.
        let org = format!("ar_home_{}", config::ider::uuid());
        let create = |title: &str| {
            alert_incidents::create(&org, "P2", json!({}), "AlertId", 1, Some(title.into()))
        };
        let (case, opened) = (
            create("case").await.unwrap(),
            create("opened").await.unwrap(),
        );
        alert_incidents::mark_security_case(&org, &case.id)
            .await
            .unwrap();
        let escalated =
            config::meta::alerts::incidents::IncidentEvent::escalated_from(&case.id, true);
        incident_events::append(&org, &opened.id, escalated)
            .await
            .unwrap();
        let on_opened = subject(&org, "analyst@example.com", &opened.id).await;
        assert!(matches!(on_opened, Ok(RunSubject::Incident(i)) if i == opened.id));
        let without_security = subject(&org, "reader@example.com", &opened.id).await;
        assert_eq!(
            without_security.err().unwrap().status(),
            StatusCode::NOT_FOUND
        );
    }
}
