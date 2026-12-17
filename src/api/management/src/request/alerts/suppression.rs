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

//! The suppression-rule editor's endpoints: the function catalog and the Test (dry run).

use axum::{Json, extract::Path, response::Response};
use config::meta::{
    alerts::suppression::{FnSpec, Suppression, SuppressionRule},
    stream::StreamType,
};
#[cfg(feature = "enterprise")]
use openobserve_api_common::extractors::Headers;
#[cfg(feature = "enterprise")]
use openobserve_core::auth::UserEmail;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::common::meta::http::HttpResponse as MetaHttpResponse;

/// Longest Test window: a year, far past any stream's query range.
#[cfg(feature = "enterprise")]
const MAX_PERIOD_MINUTES: i64 = 366 * 24 * 60;

#[derive(Debug, Serialize, ToSchema)]
pub struct SuppressionFunctionsResponse {
    pub functions: Vec<&'static FnSpec>,
}

/// A rule to test against current alert states and the last `period_minutes` of data.
#[derive(Clone, Debug, Deserialize, ToSchema)]
pub struct EvaluateSuppressionRequest {
    /// The alert being edited, so its own state is excluded; absent for a new alert.
    #[serde(default)]
    pub alert_id: Option<String>,
    /// The type a query table without a type prefix reads; defaults to logs.
    #[serde(default)]
    #[schema(value_type = String)]
    pub stream_type: StreamType,
    pub period_minutes: i64,
    #[schema(value_type = Suppression)]
    pub suppression: SuppressionRule,
}

/// ListSuppressionFunctions
#[utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/suppression/functions",
    context_path = "/api",
    tag = "Alerts",
    operation_id = "ListSuppressionFunctions",
    summary = "List alert suppression functions",
    description = "Lists the functions an alert's suppression rule can call by name, with their typed arguments. Enterprise only.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    responses(
        (status = 200, body = SuppressionFunctionsResponse),
        (status = 403, description = "Not supported in this build"),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false})),
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "list"}))
    )
)]
pub async fn list_suppression_functions(Path(_org_id): Path<String>) -> Response {
    if !cfg!(feature = "enterprise") {
        return MetaHttpResponse::forbidden("Not Supported");
    }
    MetaHttpResponse::json(SuppressionFunctionsResponse {
        functions: config::meta::alerts::suppression::catalog(),
    })
}

/// EvaluateSuppression
#[utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/suppression/evaluate",
    context_path = "/api",
    tag = "Alerts",
    operation_id = "EvaluateSuppression",
    summary = "Test an alert suppression rule",
    description = "Evaluates every condition of a suppression rule against the current alert states and runs its query over the last period_minutes, without saving anything. A broken reference or a failed query is reported inside the 200 response. Enterprise only.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    request_body(content = EvaluateSuppressionRequest, content_type = "application/json"),
    responses(
        (status = 200, body = config::meta::alerts::suppression::SuppressionRecord),
        (status = 400, description = "The rule cannot be evaluated"),
        (status = 403, description = "Not supported in this build, or the caller cannot read what the rule references"),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false})),
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "create"}))
    )
)]
pub async fn evaluate_suppression(
    Path(org_id): Path<String>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    Json(request): Json<EvaluateSuppressionRequest>,
) -> Response {
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, request);
        MetaHttpResponse::forbidden("Not Supported")
    }
    #[cfg(feature = "enterprise")]
    {
        evaluate_as(&org_id, &user_email.user_id, request).await
    }
}

/// 403 unless the user can read every alert and folder the rule references and its query's
/// streams, read as `stream_type`: the type the search resolves unprefixed tables to.
#[cfg(feature = "enterprise")]
pub(crate) async fn guard_references(
    org_id: &str,
    user_id: &str,
    rule: &Suppression,
    stream_type: StreamType,
) -> Result<(), Response> {
    use config::meta::alerts::suppression::Reference;

    if !openobserve_core::background_access::rbac_enforced().await {
        return Ok(());
    }
    let (mut alert_ids, mut folder_ids) = (Vec::new(), Vec::new());
    for reference in rule
        .conditions
        .items
        .iter()
        .flat_map(|item| item.function.references())
    {
        match reference {
            Reference::Alert(id) => alert_ids.push(id),
            Reference::Folder(id) => folder_ids.push(id),
        }
    }
    let mut denied = Vec::new();
    if !alert_ids.is_empty() || !folder_ids.is_empty() {
        let listable = openobserve_core::alerts::alert::listable_alert_folders(org_id, user_id)
            .await
            .map_err(Response::from)?;
        denied.extend(
            folder_ids
                .iter()
                .filter(|id| !super::in_listable_folder(&listable, id))
                .map(|id| format!("folder {id}")),
        );
        denied.extend(unreadable_alerts(org_id, user_id, &listable, &alert_ids).await?);
    }
    if !denied.is_empty() {
        return Err(MetaHttpResponse::forbidden(format!(
            "The suppression rule references what you cannot read: {}",
            denied.join(", ")
        )));
    }
    let sources = openobserve_core::alerts::suppression::query_sources(org_id, rule, stream_type);
    openobserve_core::background_access::guard_write(org_id, user_id, &sources).await
}

/// Which folder members the Test may name: the alert list's own visibility, loaded once.
#[cfg(feature = "enterprise")]
async fn member_visibility(
    org_id: &str,
    user_id: &str,
) -> Result<Option<(Option<Vec<String>>, super::AlertVisibility)>, Response> {
    if !openobserve_core::background_access::rbac_enforced().await {
        return Ok(None);
    }
    let listable = openobserve_core::alerts::alert::listable_alert_folders(org_id, user_id)
        .await
        .map_err(Response::from)?;
    let visibility = super::permitted_alert_visibility(org_id, user_id)
        .await
        .map_err(Response::from)?;
    Ok(Some((listable, visibility)))
}

#[cfg(feature = "enterprise")]
async fn evaluate_as(org_id: &str, user_id: &str, request: EvaluateSuppressionRequest) -> Response {
    let rule = match request.suppression.parsed() {
        Ok(rule) => rule,
        Err(e) => return rule_error(&e),
    };
    if !(1..=MAX_PERIOD_MINUTES).contains(&request.period_minutes) {
        return MetaHttpResponse::bad_request(format!(
            "period_minutes must be between 1 and {MAX_PERIOD_MINUTES}"
        ));
    }
    let id = match request.alert_id.as_deref().filter(|id| !id.is_empty()) {
        None => None,
        Some(raw) => match raw.parse::<svix_ksuid::Ksuid>() {
            Ok(id) => Some(id),
            Err(_) => return MetaHttpResponse::bad_request(format!("invalid alert_id {raw}")),
        },
    };
    if let Err(resp) = guard_references(org_id, user_id, rule, request.stream_type).await {
        return resp;
    }
    let members = match member_visibility(org_id, user_id).await {
        Ok(members) => members,
        Err(resp) => return resp,
    };
    let visible = members.as_ref().map(|(listable, visibility)| {
        move |id: &str, folder: &str, name: &str| {
            super::in_listable_folder(listable, folder)
                && super::visible_alert(visibility, id, folder, name)
        }
    });
    let visible = visible
        .as_ref()
        .map(|f| f as &openobserve_core::alerts::suppression::MemberVisible<'_>);
    let mut alert = config::meta::alerts::alert::Alert::default();
    alert.id = id;
    alert.org_id = org_id.to_string();
    alert.stream_type = request.stream_type;
    alert.trigger_condition.period = request.period_minutes;
    let now = config::utils::time::now_micros();
    let window = (now - request.period_minutes * 60_000_000, now);
    let trace_id = config::ider::generate_trace_id();
    match openobserve_core::alerts::suppression::dry_run(
        &trace_id, user_id, &alert, rule, window, visible,
    )
    .await
    {
        Ok(record) => MetaHttpResponse::json(record),
        Err(e) => rule_error(&e),
    }
}

/// Alert ids among `ids` the user cannot see; a missing id is left to save validation to name.
#[cfg(feature = "enterprise")]
async fn unreadable_alerts(
    org_id: &str,
    user_id: &str,
    listable: &Option<Vec<String>>,
    ids: &[String],
) -> Result<Vec<String>, Response> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let asked: Vec<&str> = ids.iter().map(String::as_str).collect();
    let conn = infra::db::get_orm_client_ro().await;
    let read_failed = |e: infra::errors::Error| MetaHttpResponse::internal_error(e);
    let folders = infra::table::alerts::folder_ids_by_ids(conn, org_id, &asked)
        .await
        .map_err(read_failed)?;
    let names: hashbrown::HashMap<String, String> =
        infra::table::alerts::link_rows_by_ids(conn, org_id, &asked)
            .await
            .map_err(read_failed)?
            .into_iter()
            .map(|row| (row.id, row.name))
            .collect();
    let visibility = super::permitted_alert_visibility(org_id, user_id)
        .await
        .map_err(Response::from)?;
    Ok(ids
        .iter()
        .filter(|id| {
            folders.get(id.as_str()).is_some_and(|folder| {
                let name = names.get(id.as_str()).map_or("", String::as_str);
                !super::in_listable_folder(listable, folder)
                    || !super::visible_alert(&visibility, id, folder, name)
            })
        })
        .map(|id| format!("alert {id}"))
        .collect())
}

#[cfg(feature = "enterprise")]
fn rule_error(e: &config::meta::alerts::suppression::SuppressionError) -> Response {
    let message = format!("Invalid suppression rule: {e}");
    if e.is_internal() {
        MetaHttpResponse::internal_error(message)
    } else {
        MetaHttpResponse::bad_request(message)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn evaluate_request_reads_the_wire_shape() {
        let request: EvaluateSuppressionRequest = serde_json::from_value(serde_json::json!({
            "period_minutes": 10,
            "suppression": {
                "conditions": { "items": [{ "fn": "later", "args": {} }] }
            }
        }))
        .unwrap();
        assert_eq!(request.stream_type, StreamType::Logs);
        assert_eq!(request.alert_id, None);
        assert_eq!(
            request.suppression.parsed().unwrap_err().code(),
            "UnknownFunction"
        );
    }

    #[test]
    fn catalog_lists_both_v1_functions() {
        let body = SuppressionFunctionsResponse {
            functions: config::meta::alerts::suppression::catalog(),
        };
        let v = serde_json::to_value(body).unwrap();
        assert_eq!(v["functions"][0]["name"], "alert_firing");
        assert_eq!(v["functions"][1]["name"], "any_alert_firing_in_folder");
    }
}
