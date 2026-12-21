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

use std::collections::BTreeSet;

use axum::{
    Json,
    body::Bytes,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use openobserve_core::{
    autoresolve::{AutoResolveError, ConnectionRefusal, alert_reader::AlertReader, autoresolve_on},
    background_access::rbac_enforced,
};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use crate::{
    common::meta::http::HttpResponse as MetaHttpResponse,
    request::{alert_calibration::dismissals::visible_alerts, alert_grants::VisibilityError},
};

const DISABLED_MESSAGE: &str = "AutoResolve is not enabled.";
const FAILED_MESSAGE: &str = "The request could not be completed; try again.";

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
        | AutoResolveError::Refused(_)
        | AutoResolveError::SecretRefused(_) => StatusCode::UNPROCESSABLE_ENTITY,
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
