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

//! Fleet management: every permission is an OpenFGA check, as on dashboards, and never a role.

#[cfg(feature = "enterprise")]
use std::collections::HashSet;

use axum::{
    extract::{Path, Query},
    response::Response,
};
#[cfg(feature = "enterprise")]
use axum::{http::StatusCode, response::IntoResponse};
use common::meta::http::HttpResponse as MetaHttpResponse;
use config::meta::fleet::{
    AuditQuery, CollectorsQuery, CreateConfigRequest, CreateFleetRequest, CreateTokenRequest,
    FleetSettings, FlowQuery, PageQuery, PublishRequest, RenameCollectorRequest,
    RenameFleetRequest, RolloutsQuery, SaveDraftRequest, SetDesiredRequest, Settings, SkipRequest,
    ValidateRequest,
};
#[cfg(feature = "enterprise")]
use config::meta::{
    fleet::{Fleet, FleetList},
    folder::{Folder, FolderType},
};
#[cfg(feature = "enterprise")]
use o2_enterprise::enterprise::common::auditor::AuditTarget;
#[cfg(feature = "enterprise")]
use openobserve_api_common::extractors::Headers;
use openobserve_api_common::extractors::ValidatedJson;

#[cfg(feature = "enterprise")]
use crate::service::{
    auth::{UserEmail, try_check_permissions},
    authz::unavailable::{
        AuthzUnavailable, SITE_PERMISSION_CHECK, require_permission, unavailable,
        unavailable_response,
    },
    fleet::FLEETS,
};

#[cfg(feature = "enterprise")]
const FLEET_CONFIGS: &str = "fleet_configs";
/// Settings, audit, summary and pipelines.
#[cfg(feature = "enterprise")]
const FLEET_MANAGEMENT: &str = "fleet_management";
/// Per-fleet checks in flight at once when withholding token values.
#[cfg(feature = "enterprise")]
const FLEET_CHECK_CONCURRENCY: usize = 16;

#[utoipa::path(
    get,
    path = "/{org_id}/fleet/collectors",
    context_path = "/api",
    tag = "Fleet",
    operation_id = "ListFleetCollectors",
    summary = "List the org's collectors, or one fleet's, one page at a time",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name"), CollectorsQuery),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = config::meta::fleet::CollectorList),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})),
        ("x-o2-ratelimit" = json!({"module": "Fleet", "operation": "list"}))
    )
)]
pub async fn list_collectors(
    Path(org_id): Path<String>,
    Query(query): Query<CollectorsQuery>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        use config::meta::fleet::CollectorList;

        let user_id = &user_email.user_id;
        if let Some(failed) = ensure_default_fleet(&org_id).await {
            return failed;
        }
        let permitted = match permitted_fleets(&org_id, user_id).await {
            Ok(permitted) => permitted,
            Err(refused) => return refused,
        };
        let fleets = match query.fleet {
            None => permitted,
            Some(fleet) => match in_fleet(&org_id, user_id, fleet, permitted).await {
                Ok(fleets) => Some(fleets),
                Err(e) => return unavailable_response(SITE_PERMISSION_CHECK, e),
            },
        };
        let page = PageQuery {
            offset: query.offset,
            limit: query.limit,
        };
        match o2_enterprise::enterprise::fleet::service::list_collectors(&org_id, fleets.as_ref())
            .await
        {
            Ok(list) => {
                let (total, items) = page.page(list.items);
                MetaHttpResponse::json(CollectorList { total, items })
            }
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, query);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    get,
    path = "/{org_id}/fleet/collectors/{id}",
    context_path = "/api",
    tag = "Fleet",
    operation_id = "GetFleetCollector",
    summary = "Get one collector with its assignment, delivery evidence and history",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("id" = String, Path, description = "Collector instance UID"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = config::meta::fleet::CollectorDetail),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
        (status = 404, description = "Not found", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})),
        ("x-o2-ratelimit" = json!({"module": "Fleet", "operation": "get"}))
    )
)]
pub async fn get_collector(
    Path((org_id, id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let user_id = &user_email.user_id;
        match o2_enterprise::enterprise::fleet::service::get_collector(&org_id, &id).await {
            Ok(collector) => {
                match fleet_read(&org_id, user_id, &collector.collector.fleet.id).await {
                    Some(refused) => refused,
                    None => MetaHttpResponse::json(collector),
                }
            }
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, id);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    patch,
    path = "/{org_id}/fleet/collectors/{id}",
    context_path = "/api",
    tag = "Fleet",
    operation_id = "RenameFleetCollector",
    summary = "Set a collector's nickname; an empty name falls back to the host name",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("id" = String, Path, description = "Collector instance UID"),
    ),
    request_body(content = RenameCollectorRequest, content_type = "application/json"),
    responses(
        (status = 200, description = "The renamed collector", content_type = "application/json", body = config::meta::fleet::Collector),
        (status = 400, description = "Invalid", content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
        (status = 404, description = "Not found", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false})),
        ("x-o2-ratelimit" = json!({"module": "Fleet", "operation": "update"}))
    )
)]
pub async fn rename_collector(
    Path((org_id, id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    ValidatedJson(body): ValidatedJson<serde_json::Value>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        use o2_enterprise::enterprise::fleet::service;

        if let Err(refused) = collector_write(&org_id, &user_email.user_id, &id).await {
            return refused;
        }
        let req = match serde_json::from_value::<RenameCollectorRequest>(body) {
            Ok(req) => req,
            Err(e) => return MetaHttpResponse::bad_request(e),
        };
        match service::rename_collector(&org_id, &id, req.name.trim()).await {
            Ok(collector) => {
                let fleet = AuditTarget {
                    fleet_id: Some(collector.fleet.id.clone()),
                    target: collector.name.clone(),
                };
                audited(MetaHttpResponse::json(collector), fleet)
            }
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, id, body);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    delete,
    path = "/{org_id}/fleet/collectors/{id}",
    context_path = "/api",
    tag = "Fleet",
    operation_id = "DeleteFleetCollector",
    summary = "Delete a collector's row; a live host with a valid token reappears on its next heartbeat",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("id" = String, Path, description = "Collector instance UID"),
    ),
    responses(
        (status = 204, description = "Deleted"),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
        (status = 404, description = "Not found", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false, "requires_confirmation": true})),
        ("x-o2-ratelimit" = json!({"module": "Fleet", "operation": "delete"}))
    )
)]
pub async fn delete_collector(
    Path((org_id, id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        use o2_enterprise::enterprise::fleet::service;

        let fleet = match collector_write(&org_id, &user_email.user_id, &id).await {
            Ok(fleet) => fleet,
            Err(refused) => return refused,
        };
        let res = match service::delete_collector(&org_id, &id).await {
            Ok(()) => StatusCode::NO_CONTENT.into_response(),
            Err(e) => to_response(e),
        };
        audited(res, fleet)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, id);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    post,
    path = "/{org_id}/fleet/collectors/{id}/restart",
    context_path = "/api",
    tag = "Fleet",
    operation_id = "RestartFleetCollector",
    summary = "Queue a restart command, sent with the collector's next message",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("id" = String, Path, description = "Collector instance UID"),
    ),
    responses(
        (status = 202, description = "Queued", content_type = "application/json", body = config::meta::fleet::RestartQueued),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
        (status = 404, description = "Not found", content_type = "application/json", body = Object),
        (status = 409, description = "The collector is offline or does not accept restart commands", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false})),
        ("x-o2-ratelimit" = json!({"module": "Fleet", "operation": "create"}))
    )
)]
pub async fn restart_collector(
    Path((org_id, id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        use o2_enterprise::enterprise::fleet::service;

        let fleet = match collector_write(&org_id, &user_email.user_id, &id).await {
            Ok(fleet) => fleet,
            Err(refused) => return refused,
        };
        let res = match service::restart_collector(&org_id, &id).await {
            Ok(queued) => (StatusCode::ACCEPTED, axum::Json(queued)).into_response(),
            Err(e) => to_response(e),
        };
        audited(res, fleet)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, id);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    post,
    path = "/{org_id}/fleet/collectors/{id}/redeliver",
    context_path = "/api",
    tag = "Fleet",
    operation_id = "RedeliverFleetCollector",
    summary = "Rewrite the collector's assignment at a new revision to force a fresh apply",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("id" = String, Path, description = "Collector instance UID"),
    ),
    responses(
        (status = 202, description = "Rewritten", content_type = "application/json", body = config::meta::fleet::Redelivered),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
        (status = 404, description = "Not found", content_type = "application/json", body = Object),
        (status = 409, description = "Nothing assigned", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false})),
        ("x-o2-ratelimit" = json!({"module": "Fleet", "operation": "create"}))
    )
)]
pub async fn redeliver_collector(
    Path((org_id, id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        use o2_enterprise::enterprise::fleet::service;

        let fleet = match collector_write(&org_id, &user_email.user_id, &id).await {
            Ok(fleet) => fleet,
            Err(refused) => return refused,
        };
        let res = match service::redeliver_collector(&org_id, &id).await {
            Ok(redelivered) => (StatusCode::ACCEPTED, axum::Json(redelivered)).into_response(),
            Err(e) => to_response(e),
        };
        audited(res, fleet)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, id);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    get,
    path = "/{org_id}/fleet/fleets",
    context_path = "/api",
    tag = "Fleet",
    operation_id = "ListFleets",
    summary = "The fleets the caller may list; state is null where the caller may not read the fleet",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name"), PageQuery),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = config::meta::fleet::FleetList),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})),
        ("x-o2-ratelimit" = json!({"module": "Fleet", "operation": "list"}))
    )
)]
pub async fn list_fleets(
    Path(org_id): Path<String>,
    Query(page): Query<PageQuery>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let user_id = &user_email.user_id;
        if let Some(failed) = ensure_default_fleet(&org_id).await {
            return failed;
        }
        // The shared folder list decides which fleets show, exactly as for dashboards.
        let listed =
            match db::folders::list_folders(&org_id, Some(user_id), FolderType::Fleets).await {
                Ok(listed) => listed,
                Err(db::folders::FolderError::AuthzUnavailable(e)) => {
                    return openobserve_core::authz::unavailable::list_error_response(&e);
                }
                Err(e) => return MetaHttpResponse::forbidden(e),
            };
        let states = match o2_enterprise::enterprise::fleet::fleets::list_fleets(&org_id).await {
            Ok(states) => states,
            Err(e) => return to_response(e),
        };
        match fleet_page(&org_id, user_id, page, listed, &states).await {
            Ok(list) => MetaHttpResponse::json(list),
            Err(e) => unavailable_response(SITE_PERMISSION_CHECK, e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, page);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    post,
    path = "/{org_id}/fleet/fleets",
    context_path = "/api",
    tag = "Fleet",
    operation_id = "CreateFleet",
    summary = "Create a fleet; roles grant access to it, as for dashboard folders",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    request_body(content = CreateFleetRequest, content_type = "application/json"),
    responses(
        (status = 201, description = "Created", content_type = "application/json", body = config::meta::fleet::Fleet),
        (status = 400, description = "Invalid", content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
        (status = 409, description = "Name exists", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false})),
        ("x-o2-ratelimit" = json!({"module": "Fleet", "operation": "create"}))
    )
)]
pub async fn create_fleet(
    Path(org_id): Path<String>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    ValidatedJson(body): ValidatedJson<serde_json::Value>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let user_id = &user_email.user_id;
        if let Err(res) =
            require_permission(fleet_create_allowed(&org_id, user_id).await, "Forbidden")
        {
            return res;
        }
        let req = match serde_json::from_value::<CreateFleetRequest>(body) {
            Ok(req) => req,
            Err(e) => return MetaHttpResponse::bad_request(e),
        };
        if let Some(failed) = ensure_default_fleet(&org_id).await {
            return failed;
        }
        let folder = Folder {
            folder_id: String::new(),
            name: req.name,
            description: String::new(),
            icon: None,
        };
        match db::folders::save_folder(&org_id, folder, FolderType::Fleets, false).await {
            Ok(folder) => {
                let fleet = AuditTarget {
                    fleet_id: Some(folder.folder_id.clone()),
                    target: folder.name.clone(),
                };
                let res = (StatusCode::CREATED, axum::Json(fleet_item(folder, &[])));
                audited(res.into_response(), fleet)
            }
            Err(e) => folder_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, body);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    get,
    path = "/{org_id}/fleet/fleets/{fleet_id}",
    context_path = "/api",
    tag = "Fleet",
    operation_id = "GetFleet",
    summary = "Get one fleet with its versions, counts and setting overrides",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("fleet_id" = String, Path, description = "Fleet id"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = config::meta::fleet::Fleet),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
        (status = 404, description = "Not found", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})),
        ("x-o2-ratelimit" = json!({"module": "Fleet", "operation": "get"}))
    )
)]
pub async fn get_fleet(
    Path((org_id, fleet_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let user_id = &user_email.user_id;
        if let Some(refused) = fleet_read(&org_id, user_id, &fleet_id).await {
            return refused;
        }
        if let Some(failed) = ensure_default_fleet(&org_id).await {
            return failed;
        }
        let folder = match db::folders::get_folder(&org_id, &fleet_id, FolderType::Fleets).await {
            Ok(folder) => folder,
            Err(e) => return folder_response(e),
        };
        match o2_enterprise::enterprise::fleet::fleets::list_fleets(&org_id).await {
            Ok(states) => MetaHttpResponse::json(fleet_item(folder, &states)),
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, fleet_id);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    patch,
    path = "/{org_id}/fleet/fleets/{fleet_id}",
    context_path = "/api",
    tag = "Fleet",
    operation_id = "RenameFleet",
    summary = "Rename a fleet",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("fleet_id" = String, Path, description = "Fleet id"),
    ),
    request_body(content = RenameFleetRequest, content_type = "application/json"),
    responses(
        (status = 200, description = "Renamed", content_type = "application/json", body = config::meta::fleet::Fleet),
        (status = 400, description = "Invalid, or the default fleet", content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
        (status = 404, description = "Not found", content_type = "application/json", body = Object),
        (status = 409, description = "Name exists", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false})),
        ("x-o2-ratelimit" = json!({"module": "Fleet", "operation": "update"}))
    )
)]
pub async fn rename_fleet(
    Path((org_id, fleet_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    ValidatedJson(body): ValidatedJson<serde_json::Value>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let user_id = &user_email.user_id;
        if let Some(refused) = fleet_write(&org_id, user_id, &fleet_id, "PUT").await {
            return refused;
        }
        let req = match serde_json::from_value::<RenameFleetRequest>(body) {
            Ok(req) => req,
            Err(e) => return MetaHttpResponse::bad_request(e),
        };
        let name = req.name.trim();
        if name.is_empty() {
            return MetaHttpResponse::bad_request("name must not be empty");
        }
        let fleet = AuditTarget {
            fleet_id: Some(fleet_id.clone()),
            target: name.to_string(),
        };
        let res = async {
            let mut folder =
                match db::folders::get_folder(&org_id, &fleet_id, FolderType::Fleets).await {
                    Ok(folder) => folder,
                    Err(e) => return folder_response(e),
                };
            folder.name = name.to_string();
            let renamed =
                db::folders::update_folder(&org_id, &fleet_id, FolderType::Fleets, folder).await;
            let folder = match renamed {
                Ok(folder) => folder,
                Err(e) => return folder_response(e),
            };
            match o2_enterprise::enterprise::fleet::fleets::list_fleets(&org_id).await {
                Ok(states) => MetaHttpResponse::json(fleet_item(folder, &states)),
                Err(e) => to_response(e),
            }
        }
        .await;
        audited(res, fleet)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, fleet_id, body);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    delete,
    path = "/{org_id}/fleet/fleets/{fleet_id}",
    context_path = "/api",
    tag = "Fleet",
    operation_id = "DeleteFleet",
    summary = "Delete an empty fleet; the default fleet is never deleted",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("fleet_id" = String, Path, description = "Fleet id"),
    ),
    responses(
        (status = 204, description = "Deleted"),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
        (status = 404, description = "Not found", content_type = "application/json", body = Object),
        (status = 409, description = "Still referenced, with the counts in `references`; the default fleet; or changing", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false, "requires_confirmation": true})),
        ("x-o2-ratelimit" = json!({"module": "Fleet", "operation": "delete"}))
    )
)]
pub async fn delete_fleet(
    Path((org_id, fleet_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let user_id = &user_email.user_id;
        if let Some(refused) = fleet_write(&org_id, user_id, &fleet_id, "DELETE").await {
            return refused;
        }
        if fleet_id == config::meta::folder::DEFAULT_FOLDER {
            return MetaHttpResponse::conflict("the default fleet cannot be deleted");
        }
        // Named before the delete: afterwards the fleet has no name to record.
        let fleet = fleet_scope(&org_id, &fleet_id).await;
        let res = match db::folders::delete_folder(&org_id, &fleet_id, FolderType::Fleets).await {
            Ok(()) => StatusCode::NO_CONTENT.into_response(),
            Err(e) => folder_response(e),
        };
        audited(res, fleet)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, fleet_id);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    get,
    path = "/{org_id}/fleet/fleets/{fleet_id}/settings",
    context_path = "/api",
    tag = "Fleet",
    operation_id = "GetFleetOverrides",
    summary = "A fleet's setting overrides; a null field inherits the organization default",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("fleet_id" = String, Path, description = "Fleet id"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = FleetSettings),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
        (status = 404, description = "Not found", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})),
        ("x-o2-ratelimit" = json!({"module": "Fleet", "operation": "list"}))
    )
)]
pub async fn get_fleet_settings(
    Path((org_id, fleet_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        use o2_enterprise::enterprise::fleet::settings;

        let user_id = &user_email.user_id;
        if let Some(refused) = fleet_read(&org_id, user_id, &fleet_id).await {
            return refused;
        }
        match settings::get_fleet_settings(&org_id, &fleet_id).await {
            Ok(settings) => MetaHttpResponse::json(settings),
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, fleet_id);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    put,
    path = "/{org_id}/fleet/fleets/{fleet_id}/settings",
    context_path = "/api",
    tag = "Fleet",
    operation_id = "UpdateFleetOverrides",
    summary = "Replace a fleet's setting overrides",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("fleet_id" = String, Path, description = "Fleet id"),
    ),
    request_body(content = FleetSettings, content_type = "application/json"),
    responses(
        (status = 200, description = "The overrides as stored", content_type = "application/json", body = FleetSettings),
        (status = 400, description = "Invalid", content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
        (status = 404, description = "Not found", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true})),
        ("x-o2-ratelimit" = json!({"module": "Fleet", "operation": "update"}))
    )
)]
pub async fn put_fleet_settings(
    Path((org_id, fleet_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    ValidatedJson(body): ValidatedJson<serde_json::Value>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        use o2_enterprise::enterprise::fleet::settings;

        let user_id = &user_email.user_id;
        if let Some(refused) = fleet_write(&org_id, user_id, &fleet_id, "PUT").await {
            return refused;
        }
        let req = match serde_json::from_value::<FleetSettings>(body) {
            Ok(req) => req,
            Err(e) => return MetaHttpResponse::bad_request(e),
        };
        if let Err(e) = req.validate() {
            return MetaHttpResponse::bad_request(e);
        }
        let fleet = fleet_scope(&org_id, &fleet_id).await;
        let res = match settings::put_fleet_settings(&org_id, &fleet_id, req).await {
            Ok(settings) => MetaHttpResponse::json(settings),
            Err(e) => to_response(e),
        };
        audited(res, fleet)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, fleet_id, body);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    put,
    path = "/{org_id}/fleet/fleets/{fleet_id}/desired",
    context_path = "/api",
    tag = "Fleet",
    operation_id = "SetFleetDesired",
    summary = "Change a fleet's desired version, which starts a rollout; an already desired version returns its rollout",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("fleet_id" = String, Path, description = "Fleet id"),
    ),
    request_body(content = SetDesiredRequest, content_type = "application/json"),
    responses(
        (status = 200, description = "The rollout", content_type = "application/json", body = config::meta::fleet::Rollout),
        (status = 400, description = "Invalid", content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
        (status = 404, description = "Fleet, configuration or version not found", content_type = "application/json", body = Object),
        (status = 409, description = "A cluster upgrade is in progress, or desired keeps changing", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false})),
        ("x-o2-ratelimit" = json!({"module": "Fleet", "operation": "update"}))
    )
)]
pub async fn set_desired(
    Path((org_id, fleet_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    ValidatedJson(body): ValidatedJson<serde_json::Value>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        use o2_enterprise::enterprise::fleet::{audit, rollouts};

        let user_id = &user_email.user_id;
        let req = match desired_request(&org_id, user_id, &fleet_id, body).await {
            Ok(req) => req,
            Err(refused) => return refused,
        };
        let mut fleet = fleet_scope(&org_id, &fleet_id).await;
        fleet.target = audit::version_target(&fleet.target, &req.config, req.version);
        let res = match rollouts::set_desired(&org_id, user_id, &fleet_id, req).await {
            Ok(rollout) => MetaHttpResponse::json(rollout),
            Err(e) => to_response(e),
        };
        audited(res, fleet)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, fleet_id, body);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    post,
    path = "/{org_id}/fleet/fleets/{fleet_id}/desired/preview",
    context_path = "/api",
    tag = "Fleet",
    operation_id = "PreviewFleetDesired",
    summary = "The phases a desired-version change would run for the fleet's current size; changes nothing",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("fleet_id" = String, Path, description = "Fleet id"),
    ),
    request_body(content = SetDesiredRequest, content_type = "application/json"),
    responses(
        (status = 200, description = "The plan", content_type = "application/json", body = config::meta::fleet::PlanPreview),
        (status = 400, description = "Invalid", content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
        (status = 404, description = "Fleet not found", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})),
        ("x-o2-ratelimit" = json!({"module": "Fleet", "operation": "create"}))
    )
)]
pub async fn preview_desired(
    Path((org_id, fleet_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    ValidatedJson(body): ValidatedJson<serde_json::Value>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let user_id = &user_email.user_id;
        let req = match desired_request(&org_id, user_id, &fleet_id, body).await {
            Ok(req) => req,
            Err(refused) => return refused,
        };
        match o2_enterprise::enterprise::fleet::rollouts::preview_plan(&org_id, &fleet_id, &req)
            .await
        {
            Ok(plan) => MetaHttpResponse::json(plan),
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, fleet_id, body);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    get,
    path = "/{org_id}/fleet/tokens",
    context_path = "/api",
    tag = "Fleet",
    operation_id = "ListFleetTokens",
    summary = "List enrollment tokens; a token's value only on fleets the caller may PUT",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name"), PageQuery),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = config::meta::fleet::TokenList),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})),
        ("x-o2-ratelimit" = json!({"module": "Fleet", "operation": "list"}))
    )
)]
pub async fn list_tokens(
    Path(org_id): Path<String>,
    Query(page): Query<PageQuery>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let permitted = match permitted_fleets(&org_id, &user_email.user_id).await {
            Ok(permitted) => permitted,
            Err(refused) => return refused,
        };
        let fleets = permitted.as_ref();
        match o2_enterprise::enterprise::fleet::service::list_tokens(&org_id, fleets).await {
            Ok(list) => {
                let (total, mut items) = page.page(list.items);
                withhold_token_values(&org_id, &user_email.user_id, &mut items).await;
                MetaHttpResponse::json(config::meta::fleet::TokenList { total, items })
            }
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, page);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    post,
    path = "/{org_id}/fleet/tokens",
    context_path = "/api",
    tag = "Fleet",
    operation_id = "CreateFleetToken",
    summary = "Create an enrollment token placing collectors in a fleet",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    request_body(content = CreateTokenRequest, content_type = "application/json"),
    responses(
        (status = 201, description = "Created", content_type = "application/json", body = config::meta::fleet::CreatedToken),
        (status = 400, description = "Invalid", content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
        (status = 404, description = "Fleet not found", content_type = "application/json", body = Object),
        (status = 409, description = "Name exists", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false})),
        ("x-o2-ratelimit" = json!({"module": "Fleet", "operation": "create"}))
    )
)]
pub async fn create_token(
    Path(org_id): Path<String>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    ValidatedJson(body): ValidatedJson<serde_json::Value>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let user_id = &user_email.user_id;
        let req = match serde_json::from_value::<CreateTokenRequest>(body) {
            Ok(req) => req,
            Err(e) => return MetaHttpResponse::bad_request(e),
        };
        if let Some(failed) = ensure_default_fleet(&org_id).await {
            return failed;
        }
        if let Some(refused) = fleet_write(&org_id, user_id, &req.fleet, "PUT").await {
            return refused;
        }
        let fleet = AuditTarget {
            fleet_id: Some(req.fleet.clone()),
            target: req.name.clone(),
        };
        let res =
            match o2_enterprise::enterprise::fleet::service::create_token(&org_id, user_id, req)
                .await
            {
                Ok(created) => (StatusCode::CREATED, axum::Json(created)).into_response(),
                Err(e) => to_response(e),
            };
        audited(res, fleet)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, body);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    post,
    path = "/{org_id}/fleet/tokens/{id}/revoke",
    context_path = "/api",
    tag = "Fleet",
    operation_id = "RevokeFleetToken",
    summary = "Revoke an enrollment token and disconnect its collectors",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("id" = String, Path, description = "Token id"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = config::meta::fleet::EnrollmentToken),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
        (status = 404, description = "Not found", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false, "destructiveHint": true})),
        ("x-o2-ratelimit" = json!({"module": "Fleet", "operation": "create"}))
    )
)]
pub async fn revoke_token(
    Path((org_id, id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        use o2_enterprise::enterprise::fleet::service;

        let user_id = &user_email.user_id;
        let fleet = match service::token_fleet(&org_id, &id).await {
            Ok(fleet) => fleet,
            Err(e) => return to_response(e),
        };
        if let Some(refused) = fleet_write(&org_id, user_id, &fleet, "PUT").await {
            return refused;
        }
        match service::revoke_token(&org_id, &id).await {
            Ok(token) => {
                let fleet = AuditTarget {
                    fleet_id: Some(token.fleet.id.clone()),
                    target: token.name.clone(),
                };
                audited(MetaHttpResponse::json(token), fleet)
            }
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, id);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    get,
    path = "/{org_id}/fleet/configs",
    context_path = "/api",
    tag = "Fleet",
    operation_id = "ListFleetConfigs",
    summary = "List the org's collector configurations",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name"), PageQuery),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = config::meta::fleet::FleetConfigList),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})),
        ("x-o2-ratelimit" = json!({"module": "Fleet", "operation": "list"}))
    )
)]
pub async fn list_configs(
    Path(org_id): Path<String>,
    Query(page): Query<PageQuery>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = require_permission(
            allowed_on(FLEET_CONFIGS, &org_id, &user_email.user_id, "GET").await,
            "Forbidden",
        ) {
            return res;
        }
        let permitted = match permitted_fleets(&org_id, &user_email.user_id).await {
            Ok(permitted) => permitted,
            Err(refused) => return refused,
        };
        let fleets = permitted.as_ref();
        match o2_enterprise::enterprise::fleet::configs::list_configs(&org_id, fleets).await {
            Ok(list) => {
                let (total, items) = page.page(list.items);
                MetaHttpResponse::json(config::meta::fleet::FleetConfigList { total, items })
            }
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, page);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    post,
    path = "/{org_id}/fleet/configs",
    context_path = "/api",
    tag = "Fleet",
    operation_id = "CreateFleetConfig",
    summary = "Create a configuration with its first draft",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    request_body(content = CreateConfigRequest, content_type = "application/json"),
    responses(
        (status = 201, description = "Created", content_type = "application/json", body = config::meta::fleet::FleetConfigDetail),
        (status = 400, description = "Invalid", content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
        (status = 409, description = "Id exists", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false})),
        ("x-o2-ratelimit" = json!({"module": "Fleet", "operation": "create"}))
    )
)]
pub async fn create_config(
    Path(org_id): Path<String>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    ValidatedJson(body): ValidatedJson<CreateConfigRequest>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = require_permission(
            allowed_on(FLEET_CONFIGS, &org_id, &user_email.user_id, "POST").await,
            "Forbidden",
        ) {
            return res;
        }
        let named = org_target(&body.id);
        let res = match o2_enterprise::enterprise::fleet::configs::create_config(
            &org_id,
            &user_email.user_id,
            body,
        )
        .await
        {
            Ok(detail) => (StatusCode::CREATED, axum::Json(detail)).into_response(),
            Err(e) => to_response(e),
        };
        audited(res, named)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, body);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    get,
    path = "/{org_id}/fleet/configs/{id}",
    context_path = "/api",
    tag = "Fleet",
    operation_id = "GetFleetConfig",
    summary = "Get a configuration with its draft and version history; the draft YAML is masked without fleet_configs PUT or POST",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("id" = String, Path, description = "Configuration id"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = config::meta::fleet::FleetConfigDetail),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
        (status = 404, description = "Not found", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})),
        ("x-o2-ratelimit" = json!({"module": "Fleet", "operation": "get"}))
    )
)]
pub async fn get_config(
    Path((org_id, id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = require_permission(
            allowed_on(FLEET_CONFIGS, &org_id, &user_email.user_id, "GET").await,
            "Forbidden",
        ) {
            return res;
        }
        let permitted = match permitted_fleets(&org_id, &user_email.user_id).await {
            Ok(permitted) => permitted,
            Err(refused) => return refused,
        };
        let fleets = permitted.as_ref();
        match o2_enterprise::enterprise::fleet::configs::get_config(&org_id, &id, fleets).await {
            Ok(mut detail) => {
                let can_edit = match can_edit_configs(&org_id, &user_email.user_id).await {
                    Ok(can_edit) => can_edit,
                    Err(err) => return unavailable_response(SITE_PERMISSION_CHECK, err),
                };
                if !can_edit && let Some(draft) = detail.draft.as_mut() {
                    draft.yaml = masked_yaml(&draft.yaml);
                }
                MetaHttpResponse::json(detail)
            }
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, id);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    delete,
    path = "/{org_id}/fleet/configs/{id}",
    context_path = "/api",
    tag = "Fleet",
    operation_id = "DeleteFleetConfig",
    summary = "Delete a configuration and all its versions",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("id" = String, Path, description = "Configuration id"),
    ),
    responses(
        (status = 204, description = "Deleted"),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
        (status = 404, description = "Not found", content_type = "application/json", body = Object),
        (status = 409, description = "Referenced; the body's `references` holds the counts", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false, "requires_confirmation": true})),
        ("x-o2-ratelimit" = json!({"module": "Fleet", "operation": "delete"}))
    )
)]
pub async fn delete_config(
    Path((org_id, id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = require_permission(
            allowed_on(FLEET_CONFIGS, &org_id, &user_email.user_id, "DELETE").await,
            "Forbidden",
        ) {
            return res;
        }
        let res = match o2_enterprise::enterprise::fleet::configs::delete_config(&org_id, &id).await
        {
            Ok(()) => StatusCode::NO_CONTENT.into_response(),
            Err(e) => to_response(e),
        };
        audited(res, org_target(&id))
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, id);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    put,
    path = "/{org_id}/fleet/configs/{id}/draft",
    context_path = "/api",
    tag = "Fleet",
    operation_id = "SaveFleetConfigDraft",
    summary = "Replace a configuration's draft",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("id" = String, Path, description = "Configuration id"),
    ),
    request_body(content = SaveDraftRequest, content_type = "application/json"),
    responses(
        (status = 200, description = "Saved", content_type = "application/json", body = config::meta::fleet::DraftSaved),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
        (status = 404, description = "Not found", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false})),
        ("x-o2-ratelimit" = json!({"module": "Fleet", "operation": "update"}))
    )
)]
pub async fn save_config_draft(
    Path((org_id, id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    ValidatedJson(body): ValidatedJson<SaveDraftRequest>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = require_permission(
            allowed_on(FLEET_CONFIGS, &org_id, &user_email.user_id, "PUT").await,
            "Forbidden",
        ) {
            return res;
        }
        let res = match o2_enterprise::enterprise::fleet::configs::save_draft(
            &org_id,
            &user_email.user_id,
            &id,
            body,
        )
        .await
        {
            Ok(saved) => MetaHttpResponse::json(saved),
            Err(e) => to_response(e),
        };
        audited(res, org_target(&id))
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, id, body);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    post,
    path = "/{org_id}/fleet/configs/{id}/versions",
    context_path = "/api",
    tag = "Fleet",
    operation_id = "PublishFleetConfigVersion",
    summary = "Publish the YAML as the configuration's next version",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("id" = String, Path, description = "Configuration id"),
    ),
    request_body(content = PublishRequest, content_type = "application/json"),
    responses(
        (status = 201, description = "Published", content_type = "application/json", body = config::meta::fleet::Published),
        (status = 400, description = "Invalid", content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
        (status = 404, description = "Not found", content_type = "application/json", body = Object),
        (status = 409, description = "Published concurrently", content_type = "application/json", body = Object),
        (status = 422, description = "Validation errors", content_type = "application/json", body = config::meta::fleet::ValidationFailed),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false})),
        ("x-o2-ratelimit" = json!({"module": "Fleet", "operation": "create"}))
    )
)]
pub async fn publish_config_version(
    Path((org_id, id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    ValidatedJson(body): ValidatedJson<PublishRequest>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = require_permission(
            allowed_on(FLEET_CONFIGS, &org_id, &user_email.user_id, "POST").await,
            "Forbidden",
        ) {
            return res;
        }
        let res = match o2_enterprise::enterprise::fleet::configs::publish(
            &org_id,
            &user_email.user_id,
            &id,
            body,
        )
        .await
        {
            Ok(published) => (StatusCode::CREATED, axum::Json(published)).into_response(),
            Err(e) => to_response(e),
        };
        audited(res, org_target(&id))
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, id, body);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    get,
    path = "/{org_id}/fleet/configs/{id}/versions/{version}",
    context_path = "/api",
    tag = "Fleet",
    operation_id = "GetFleetConfigVersion",
    summary = "Get one published version's YAML and hash; the YAML is masked without fleet_configs PUT or POST",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("id" = String, Path, description = "Configuration id"),
        ("version" = i64, Path, description = "Version number"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = config::meta::fleet::ConfigVersion),
        (status = 400, description = "Invalid version", content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
        (status = 404, description = "Not found", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})),
        ("x-o2-ratelimit" = json!({"module": "Fleet", "operation": "get"}))
    )
)]
pub async fn get_config_version(
    Path((org_id, id, version)): Path<(String, String, i64)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = require_permission(
            allowed_on(FLEET_CONFIGS, &org_id, &user_email.user_id, "GET").await,
            "Forbidden",
        ) {
            return res;
        }
        match o2_enterprise::enterprise::fleet::configs::get_version(&org_id, &id, version).await {
            Ok(mut v) => {
                match can_edit_configs(&org_id, &user_email.user_id).await {
                    Ok(true) => {}
                    Ok(false) => v.yaml = masked_yaml(&v.yaml),
                    Err(err) => return unavailable_response(SITE_PERMISSION_CHECK, err),
                }
                MetaHttpResponse::json(v)
            }
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, id, version);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    post,
    path = "/{org_id}/fleet/configs/validate",
    context_path = "/api",
    tag = "Fleet",
    operation_id = "ValidateFleetConfig",
    summary = "Validate a configuration's YAML without saving it",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    request_body(content = ValidateRequest, content_type = "application/json"),
    responses(
        (status = 200, description = "The issues found, also when there are errors", content_type = "application/json", body = config::meta::fleet::ValidationResult),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})),
        ("x-o2-ratelimit" = json!({"module": "Fleet", "operation": "create"}))
    )
)]
pub async fn validate_config(
    Path(org_id): Path<String>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    ValidatedJson(body): ValidatedJson<ValidateRequest>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        // Validate changes nothing, so a viewer may run it.
        if let Err(res) = require_permission(
            allowed_on(FLEET_CONFIGS, &org_id, &user_email.user_id, "GET").await,
            "Forbidden",
        ) {
            return res;
        }
        match o2_enterprise::enterprise::fleet::configs::validate_config(&org_id, body).await {
            Ok(result) => MetaHttpResponse::json(result),
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, body);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    get,
    path = "/{org_id}/fleet/rollouts",
    context_path = "/api",
    tag = "Fleet",
    operation_id = "ListFleetRollouts",
    summary = "List the org's rollouts, or one fleet's, newest first",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name"), RolloutsQuery),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = config::meta::fleet::RolloutList),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})),
        ("x-o2-ratelimit" = json!({"module": "Fleet", "operation": "list"}))
    )
)]
pub async fn list_rollouts(
    Path(org_id): Path<String>,
    Query(query): Query<RolloutsQuery>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        use config::meta::fleet::RolloutList;

        let user_id = &user_email.user_id;
        let permitted = match permitted_fleets(&org_id, user_id).await {
            Ok(permitted) => permitted,
            Err(refused) => return refused,
        };
        let fleets = match query.fleet {
            None => permitted,
            Some(fleet) => match in_fleet(&org_id, user_id, fleet, permitted).await {
                Ok(fleets) => Some(fleets),
                Err(e) => return unavailable_response(SITE_PERMISSION_CHECK, e),
            },
        };
        let page = PageQuery {
            offset: query.offset,
            limit: query.limit,
        };
        match o2_enterprise::enterprise::fleet::rollouts::list_rollouts(&org_id, fleets.as_ref())
            .await
        {
            Ok(list) => {
                let listed = list
                    .items
                    .into_iter()
                    .filter(|r| fleets.as_ref().is_none_or(|f| f.contains(&r.fleet.id)))
                    .collect();
                let (total, items) = page.page(listed);
                MetaHttpResponse::json(RolloutList { total, items })
            }
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, query);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    get,
    path = "/{org_id}/fleet/rollouts/{id}",
    context_path = "/api",
    tag = "Fleet",
    operation_id = "GetFleetRollout",
    summary = "Get one rollout with its phases, members, halt and events",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("id" = String, Path, description = "Rollout id"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = config::meta::fleet::Rollout),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
        (status = 404, description = "Not found", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})),
        ("x-o2-ratelimit" = json!({"module": "Fleet", "operation": "get"}))
    )
)]
pub async fn get_rollout(
    Path((org_id, id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let user_id = &user_email.user_id;
        match o2_enterprise::enterprise::fleet::rollouts::get_rollout(&org_id, &id).await {
            Ok(rollout) => match fleet_read(&org_id, user_id, &rollout.fleet.id).await {
                Some(refused) => refused,
                None => MetaHttpResponse::json(rollout),
            },
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, id);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    post,
    path = "/{org_id}/fleet/rollouts/{id}/resume",
    context_path = "/api",
    tag = "Fleet",
    operation_id = "ResumeFleetRollout",
    summary = "Continue a halted rollout from its halted phase",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("id" = String, Path, description = "Rollout id"),
    ),
    responses(
        (status = 200, description = "The rollout", content_type = "application/json", body = config::meta::fleet::Rollout),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
        (status = 404, description = "Not found", content_type = "application/json", body = Object),
        (status = 409, description = "Not halted, or the halt does not offer this exit", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false})),
        ("x-o2-ratelimit" = json!({"module": "Fleet", "operation": "create"}))
    )
)]
pub async fn resume_rollout(
    Path((org_id, id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        use o2_enterprise::enterprise::fleet::rollouts;

        let user_id = &user_email.user_id;
        let fleet = match rollout_write(&org_id, user_id, &id).await {
            Ok(fleet) => fleet,
            Err(refused) => return refused,
        };
        let res = match rollouts::resume(&org_id, &id, user_id).await {
            Ok(rollout) => MetaHttpResponse::json(rollout),
            Err(e) => to_response(e),
        };
        audited(res, fleet)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, id);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    post,
    path = "/{org_id}/fleet/rollouts/{id}/skip",
    context_path = "/api",
    tag = "Fleet",
    operation_id = "SkipFleetRolloutCollectors",
    summary = "Exclude the failing collectors from a halted rollout and continue it",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("id" = String, Path, description = "Rollout id"),
    ),
    request_body(content = SkipRequest, content_type = "application/json"),
    responses(
        (status = 200, description = "The rollout", content_type = "application/json", body = config::meta::fleet::Rollout),
        (status = 400, description = "Invalid", content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
        (status = 404, description = "Not found", content_type = "application/json", body = Object),
        (status = 409, description = "Not halted, or the halt does not offer this exit", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false})),
        ("x-o2-ratelimit" = json!({"module": "Fleet", "operation": "create"}))
    )
)]
pub async fn skip_rollout(
    Path((org_id, id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    ValidatedJson(body): ValidatedJson<serde_json::Value>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        use o2_enterprise::enterprise::fleet::rollouts;

        let user_id = &user_email.user_id;
        let fleet = match rollout_write(&org_id, user_id, &id).await {
            Ok(fleet) => fleet,
            Err(refused) => return refused,
        };
        let req = match serde_json::from_value::<SkipRequest>(body) {
            Ok(req) => req,
            Err(e) => return MetaHttpResponse::bad_request(e),
        };
        if req.collector_ids.is_empty() {
            return MetaHttpResponse::bad_request("collector_ids must not be empty");
        }
        let res = match rollouts::skip(&org_id, &id, user_id, &req.collector_ids).await {
            Ok(rollout) => MetaHttpResponse::json(rollout),
            Err(e) => to_response(e),
        };
        audited(res, fleet)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, id, body);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    post,
    path = "/{org_id}/fleet/rollouts/{id}/rollback",
    context_path = "/api",
    tag = "Fleet",
    operation_id = "RollbackFleetRollout",
    summary = "Roll back to stable, or to the placeholder without one, and mark this rollout rolled back",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("id" = String, Path, description = "Rollout id"),
    ),
    responses(
        (status = 200, description = "The rollout to stable, or this rollout when the fleet has no stable version", content_type = "application/json", body = config::meta::fleet::Rollout),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
        (status = 404, description = "Not found", content_type = "application/json", body = Object),
        (status = 409, description = "Not halted, or the halt does not offer this exit", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false})),
        ("x-o2-ratelimit" = json!({"module": "Fleet", "operation": "create"}))
    )
)]
pub async fn rollback_rollout(
    Path((org_id, id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        use o2_enterprise::enterprise::fleet::rollouts;

        let user_id = &user_email.user_id;
        let fleet = match rollout_write(&org_id, user_id, &id).await {
            Ok(fleet) => fleet,
            Err(refused) => return refused,
        };
        let res = match rollouts::rollback(&org_id, &id, user_id).await {
            Ok(rollout) => MetaHttpResponse::json(rollout),
            Err(e) => to_response(e),
        };
        audited(res, fleet)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, id);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    get,
    path = "/{org_id}/fleet/summary",
    context_path = "/api",
    tag = "Fleet",
    operation_id = "GetFleetSummary",
    summary = "Collector counts by status and version",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = config::meta::fleet::FleetSummary),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})),
        ("x-o2-ratelimit" = json!({"module": "Fleet", "operation": "list"}))
    )
)]
pub async fn summary(
    Path(org_id): Path<String>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = require_permission(
            allowed_on(FLEET_MANAGEMENT, &org_id, &user_email.user_id, "GET").await,
            "Forbidden",
        ) {
            return res;
        }
        let permitted = match permitted_fleets(&org_id, &user_email.user_id).await {
            Ok(permitted) => permitted,
            Err(refused) => return refused,
        };
        match o2_enterprise::enterprise::fleet::service::summary(&org_id, permitted.as_ref()).await
        {
            Ok(summary) => MetaHttpResponse::json(summary),
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = org_id;
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    get,
    path = "/{org_id}/fleet/pipelines",
    context_path = "/api",
    tag = "Fleet",
    operation_id = "GetFleetPipelines",
    summary = "Throughput and issues per OTel pipeline of each readable fleet for the Pipelines page",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name"), FlowQuery),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = config::meta::fleet::PipelinesResponse),
        (status = 400, description = "Invalid window", content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})),
        ("x-o2-ratelimit" = json!({"module": "Fleet", "operation": "list"}))
    )
)]
pub async fn get_pipelines(
    Path(org_id): Path<String>,
    Query(query): Query<FlowQuery>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        // Fleet routes are outside the gated group, so this PromQL search checks the licence here.
        if let Err(e) = search_service::gate::check_org_search_allowed(&org_id) {
            return MetaHttpResponse::too_many_requests(e);
        }
        let user_id = &user_email.user_id;
        if let Err(res) = require_permission(
            allowed_on(FLEET_MANAGEMENT, &org_id, user_id, "GET").await,
            "Forbidden",
        ) {
            return res;
        }
        let permitted = match permitted_fleets(&org_id, user_id).await {
            Ok(permitted) => permitted,
            Err(refused) => return refused,
        };
        let window = query.window.unwrap_or_default();
        match openobserve_core::fleet::get_pipelines(&org_id, user_id, window, permitted.as_ref())
            .await
        {
            Ok(pipelines) => MetaHttpResponse::json(pipelines),
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, query);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    get,
    path = "/{org_id}/fleet/audit",
    context_path = "/api",
    tag = "Fleet",
    operation_id = "ListFleetAudit",
    summary = "One page of the fleet audit trail, newest first, from the last 30 days or a period",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name"), AuditQuery),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = config::meta::fleet::AuditList),
        (status = 400, description = "Invalid period or filter", content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})),
        ("x-o2-ratelimit" = json!({"module": "Fleet", "operation": "list"}))
    )
)]
pub async fn list_audit(
    Path(org_id): Path<String>,
    Query(query): Query<AuditQuery>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let user_id = &user_email.user_id;
        if let Err(res) = require_permission(
            allowed_on(FLEET_MANAGEMENT, &org_id, user_id, "GET").await,
            "Forbidden",
        ) {
            return res;
        }
        let permitted = match permitted_fleets(&org_id, user_id).await {
            Ok(permitted) => permitted,
            Err(refused) => return refused,
        };
        let fleets = match &query.fleet {
            None => permitted,
            Some(fleet) => match in_fleet(&org_id, user_id, fleet.clone(), permitted).await {
                Ok(fleets) => Some(fleets),
                Err(e) => return unavailable_response(SITE_PERMISSION_CHECK, e),
            },
        };
        match openobserve_core::fleet::list_audit(&org_id, query, fleets.as_ref()).await {
            Ok(list) => MetaHttpResponse::json(list),
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, query);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    get,
    path = "/{org_id}/fleet/settings",
    context_path = "/api",
    tag = "Fleet",
    operation_id = "GetFleetSettings",
    summary = "The org's fleet settings: target collector version, restricted components and fleet defaults",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Settings),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})),
        ("x-o2-ratelimit" = json!({"module": "Fleet", "operation": "list"}))
    )
)]
pub async fn get_settings(
    Path(org_id): Path<String>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = require_permission(
            allowed_on(FLEET_MANAGEMENT, &org_id, &user_email.user_id, "GET").await,
            "Forbidden",
        ) {
            return res;
        }
        match o2_enterprise::enterprise::fleet::settings::get_settings(&org_id).await {
            Ok(settings) => MetaHttpResponse::json(settings),
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = org_id;
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    put,
    path = "/{org_id}/fleet/settings",
    context_path = "/api",
    tag = "Fleet",
    operation_id = "UpdateFleetSettings",
    summary = "Replace the org's fleet settings",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    request_body(content = Settings, content_type = "application/json"),
    responses(
        (status = 200, description = "The settings as stored", content_type = "application/json", body = Settings),
        (status = 400, description = "Invalid", content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true})),
        ("x-o2-ratelimit" = json!({"module": "Fleet", "operation": "update"}))
    )
)]
pub async fn update_settings(
    Path(org_id): Path<String>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    ValidatedJson(body): ValidatedJson<serde_json::Value>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = require_permission(
            allowed_on(FLEET_MANAGEMENT, &org_id, &user_email.user_id, "PUT").await,
            "Forbidden",
        ) {
            return res;
        }
        // Decoded after the permission check, so a bad shape is a 400 an outsider never sees.
        let req = match serde_json::from_value::<Settings>(body) {
            Ok(req) => req,
            Err(e) => return MetaHttpResponse::bad_request(e),
        };
        if let Err(e) = req.fleet_defaults.validate() {
            return MetaHttpResponse::bad_request(e);
        }
        match o2_enterprise::enterprise::fleet::settings::update_settings(&org_id, req).await {
            Ok(settings) => {
                use o2_enterprise::enterprise::fleet::audit::settings_target;

                let stored = serde_json::to_value(&settings).unwrap_or_default();
                let named = org_target(&settings_target(&stored));
                audited(MetaHttpResponse::json(settings), named)
            }
            Err(e) => to_response(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, body);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

/// Configurations and management are org-level modules of their own.
#[cfg(feature = "enterprise")]
async fn allowed_on(
    module: &str,
    org_id: &str,
    user_id: &str,
    permission: &str,
) -> Result<bool, AuthzUnavailable> {
    #[cfg(test)]
    if let Some(answer) = tests::org_answer(module, permission) {
        return Ok(answer);
    }
    try_check_permissions(
        org_id, org_id, user_id, module, permission, None, true, false, false,
    )
    .await
}

/// Creating a fleet is org-level, as creating a dashboard folder is.
#[cfg(feature = "enterprise")]
async fn fleet_create_allowed(org_id: &str, user_id: &str) -> Result<bool, AuthzUnavailable> {
    try_check_permissions(
        org_id, org_id, user_id, FLEETS, "POST", None, true, false, false,
    )
    .await
}

/// D17-D18: the fleet's own check, as dashboards check theirs; no role is ever looked up.
#[cfg(feature = "enterprise")]
async fn fleet_write(org_id: &str, user_id: &str, fleet: &str, verb: &str) -> Option<Response> {
    require_permission(
        fleet_allowed(org_id, user_id, fleet, verb).await,
        "Forbidden",
    )
    .err()
}

/// D19a: an item read checks `GET` on the item's fleet, whatever the list setting.
#[cfg(feature = "enterprise")]
async fn fleet_read(org_id: &str, user_id: &str, fleet: &str) -> Option<Response> {
    fleet_write(org_id, user_id, fleet, "GET").await
}

#[cfg(feature = "enterprise")]
async fn fleet_page(
    org_id: &str,
    user_id: &str,
    page: PageQuery,
    listed: Vec<Folder>,
    states: &[Fleet],
) -> Result<FleetList, AuthzUnavailable> {
    // GET controls detail visibility only, so it cannot change page membership or total.
    let (total, folders) = page.page(listed);
    let mut items = Vec::with_capacity(folders.len());
    for folder in folders {
        let readable = fleet_allowed(org_id, user_id, &folder.folder_id, "GET").await?;
        let mut item = fleet_item(folder, states);
        if !readable {
            item.state = None;
            item.settings = FleetSettings::default();
        }
        items.push(item);
    }
    Ok(FleetList { total, items })
}

/// Lifted RBAC passes every item read in `check_permissions`, so no list is bounded either.
#[cfg(feature = "enterprise")]
async fn rbac_enforced() -> bool {
    #[cfg(test)]
    if let Some(enforced) = tests::rbac_enforced() {
        return enforced;
    }
    openobserve_core::authz::rbac_enforced().await
}

#[cfg(feature = "enterprise")]
async fn fleet_allowed(
    org_id: &str,
    user_id: &str,
    fleet: &str,
    verb: &str,
) -> Result<bool, AuthzUnavailable> {
    #[cfg(test)]
    if let Some(answer) = tests::fga_answer(org_id, user_id, fleet, verb) {
        return answer;
    }
    crate::service::fleet::try_fleet_allowed(org_id, user_id, fleet, verb).await
}

/// Every collector write is `PUT` on the collector's current fleet, which audits it.
#[cfg(feature = "enterprise")]
async fn collector_write(org_id: &str, user_id: &str, id: &str) -> Result<AuditTarget, Response> {
    use o2_enterprise::enterprise::fleet::{audit, service::FleetError};

    let fleet = match audit::collector_scope(org_id, id).await {
        Ok(found) => found,
        Err(e) => return Err(to_response(e)),
    };
    let Some(fleet) = fleet else {
        return Err(to_response(
            FleetError::CollectorNotFound(id.to_string()).into(),
        ));
    };
    let fleet_id = fleet.fleet_id.as_deref().unwrap_or_default();
    match fleet_write(org_id, user_id, fleet_id, "PUT").await {
        Some(refused) => Err(refused),
        None => Ok(fleet),
    }
}

/// A rollout exit is `PUT` on the rollout's fleet, which audits it.
#[cfg(feature = "enterprise")]
async fn rollout_write(org_id: &str, user_id: &str, id: &str) -> Result<AuditTarget, Response> {
    use o2_enterprise::enterprise::fleet::{audit, rollouts};

    let rollout = match rollouts::get_rollout(org_id, id).await {
        Ok(rollout) => rollout,
        Err(e) => return Err(to_response(e)),
    };
    match fleet_write(org_id, user_id, &rollout.fleet.id, "PUT").await {
        Some(refused) => Err(refused),
        None => Ok(audit::rollout_scope(&rollout)),
    }
}

/// The audit layer records the event as `named`; an extension never reaches the client.
#[cfg(feature = "enterprise")]
fn audited(mut res: Response, named: AuditTarget) -> Response {
    res.extensions_mut().insert(named);
    res
}

/// Configurations and the org's settings belong to no fleet, so every reader sees their events.
#[cfg(feature = "enterprise")]
fn org_target(target: &str) -> AuditTarget {
    AuditTarget {
        fleet_id: None,
        target: target.to_string(),
    }
}

/// A fleet named as it is now; a fleet not found keeps its id.
#[cfg(feature = "enterprise")]
async fn fleet_scope(org_id: &str, fleet_id: &str) -> AuditTarget {
    let found = db::folders::get_folder(org_id, fleet_id, FolderType::Fleets).await;
    AuditTarget {
        fleet_id: Some(fleet_id.to_string()),
        target: found.map_or_else(|_| fleet_id.to_string(), |f| f.name),
    }
}

/// Checks `PUT` on the fleet, then decodes the body so an unknown field is a 400 and not a 422.
#[cfg(feature = "enterprise")]
async fn desired_request(
    org_id: &str,
    user_id: &str,
    fleet_id: &str,
    body: serde_json::Value,
) -> Result<SetDesiredRequest, Response> {
    if let Some(refused) = fleet_write(org_id, user_id, fleet_id, "PUT").await {
        return Err(refused);
    }
    let req =
        serde_json::from_value::<SetDesiredRequest>(body).map_err(MetaHttpResponse::bad_request)?;
    if let Err(e) = validate_batching(&req) {
        return Err(MetaHttpResponse::bad_request(e));
    }
    match ensure_default_fleet(org_id).await {
        Some(failed) => Err(failed),
        None => Ok(req),
    }
}

/// D19c: the fleets an org-wide list or aggregate shows, whatever the list setting; `None` is all.
#[cfg(feature = "enterprise")]
async fn permitted_fleets(
    org_id: &str,
    user_id: &str,
) -> Result<Option<HashSet<String>>, Response> {
    use o2_openfga::meta::mapping::OFGA_MODELS;

    if !rbac_enforced().await {
        return Ok(None);
    }
    let key = OFGA_MODELS.get(FLEETS).map_or(FLEETS, |model| model.key);
    #[cfg(test)]
    if let Some(objects) = tests::listed_objects(org_id, user_id) {
        return Ok(permitted_from(org_id, key, objects));
    }
    match db::authz::list_permitted_objects(org_id, user_id, "GET", key).await {
        Ok(objects) => Ok(permitted_from(org_id, key, objects)),
        Err(e) => Err(openobserve_core::authz::unavailable::list_error_response(
            &e,
        )),
    }
}

/// An enrollment token ingests into the org, so only a caller who may change its fleet sees it.
/// An unanswered check withholds the token: the outage is counted, the list still answers.
#[cfg(feature = "enterprise")]
async fn withhold_token_values(
    org_id: &str,
    user_id: &str,
    items: &mut [config::meta::fleet::EnrollmentToken],
) {
    use futures::StreamExt;

    let mut fleets: Vec<String> = items
        .iter()
        .filter(|t| t.token.is_some())
        .map(|t| t.fleet.id.clone())
        .collect();
    if fleets.is_empty() {
        return;
    }
    let mut writable = HashSet::new();
    match allowed_on(FLEETS, org_id, user_id, "PUT").await {
        Ok(true) => return,
        Err(err) => {
            unavailable(SITE_PERMISSION_CHECK, err);
        }
        Ok(false) => {
            fleets.sort_unstable();
            fleets.dedup();
            let answers: Vec<_> = futures::stream::iter(fleets)
                .map(|fleet| async move {
                    let answer = fleet_allowed(org_id, user_id, &fleet, "PUT").await;
                    (fleet, answer)
                })
                .buffer_unordered(FLEET_CHECK_CONCURRENCY)
                .collect()
                .await;
            let mut outage = None;
            for (fleet, answer) in answers {
                match answer {
                    Ok(true) => {
                        writable.insert(fleet);
                    }
                    Ok(false) => {}
                    Err(err) => outage = Some(err),
                }
            }
            if let Some(err) = outage {
                unavailable(SITE_PERMISSION_CHECK, err);
            }
        }
    }
    for item in items.iter_mut() {
        if !writable.contains(&item.fleet.id) {
            item.token = None;
        }
    }
}

/// Draft save (PUT) and publish (POST) write the YAML back, so masking it would erase credentials.
#[cfg(feature = "enterprise")]
async fn can_edit_configs(org_id: &str, user_id: &str) -> Result<bool, AuthzUnavailable> {
    Ok(allowed_on(FLEET_CONFIGS, org_id, user_id, "PUT").await?
        || allowed_on(FLEET_CONFIGS, org_id, user_id, "POST").await?)
}

/// Exporter credentials are for configuration editors; unparsable YAML is withheld whole.
#[cfg(feature = "enterprise")]
fn masked_yaml(yaml: &str) -> String {
    o2_enterprise::enterprise::fleet::inventory::redact::redact_yaml(yaml).unwrap_or_default()
}

/// D19b: one fleet's items; without `GET` on it, the D19c filter bounded to it.
#[cfg(feature = "enterprise")]
async fn in_fleet(
    org_id: &str,
    user_id: &str,
    fleet: String,
    permitted: Option<HashSet<String>>,
) -> Result<HashSet<String>, AuthzUnavailable> {
    let readable = fleet_allowed(org_id, user_id, &fleet, "GET").await?
        || permitted.is_none_or(|p| p.contains(&fleet));
    if readable {
        Ok(HashSet::from([fleet]))
    } else {
        Ok(HashSet::new())
    }
}

#[cfg(feature = "enterprise")]
async fn ensure_default_fleet(org_id: &str) -> Option<Response> {
    match db::folders::ensure_default_folder(org_id, FolderType::Fleets).await {
        Ok(_) => None,
        Err(e) => {
            log::error!("[fleet] default fleet of {org_id}: {e}");
            Some(MetaHttpResponse::internal_error("internal error"))
        }
    }
}

/// `fleets:_all_{org}` covers every fleet, as `permitted_folders` reads it.
#[cfg(feature = "enterprise")]
fn permitted_from(
    org_id: &str,
    key: &str,
    objects: Option<Vec<String>>,
) -> Option<HashSet<String>> {
    let objects = objects?;
    let prefix = format!("{key}:");
    if objects.contains(&format!("{prefix}_all_{org_id}")) {
        return None;
    }
    Some(
        objects
            .iter()
            .filter_map(|o| o.strip_prefix(&prefix))
            .map(str::to_string)
            .collect(),
    )
}

/// The folder row names the fleet; a fleet without a state row has never been assigned anything.
#[cfg(feature = "enterprise")]
fn fleet_item(folder: Folder, states: &[config::meta::fleet::Fleet]) -> config::meta::fleet::Fleet {
    let found = states.iter().find(|s| s.id == folder.folder_id);
    config::meta::fleet::Fleet {
        state: Some(found.and_then(|s| s.state.clone()).unwrap_or_default()),
        settings: found.map(|s| s.settings).unwrap_or_default(),
        id: folder.folder_id,
        name: folder.name,
    }
}

/// Counts only: every size is at least one collector.
#[cfg(feature = "enterprise")]
fn validate_batching(req: &SetDesiredRequest) -> Result<(), String> {
    use config::meta::fleet::Batching;

    if req.version < 1 {
        return Err("version must be at least 1".to_string());
    }
    match req.batching {
        Batching::One => Ok(()),
        Batching::Canary { first } if first >= 1 => Ok(()),
        Batching::Canary { .. } => Err("batching.first must be at least 1".to_string()),
        Batching::Progressive {
            initial,
            multiplier,
            max,
        } => {
            if initial < 1 || max < initial {
                Err("batching needs 1 <= initial <= max".to_string())
            } else if multiplier < 1 {
                Err("batching.multiplier must be at least 1".to_string())
            } else {
                Ok(())
            }
        }
    }
}

#[cfg(feature = "enterprise")]
fn folder_response(e: db::folders::FolderError) -> Response {
    use db::folders::FolderError;
    match e {
        FolderError::NotFound => MetaHttpResponse::not_found("fleet not found"),
        FolderError::MissingName => MetaHttpResponse::bad_request("name must not be empty"),
        FolderError::UpdateDefaultFolder => {
            MetaHttpResponse::bad_request("the default fleet cannot be renamed")
        }
        FolderError::FolderNameAlreadyExists => {
            MetaHttpResponse::conflict("a fleet with this name already exists")
        }
        FolderError::DeleteFleet(message) | FolderError::FleetChanged(message) => {
            MetaHttpResponse::conflict(message)
        }
        FolderError::FleetInUse(message, references) => in_use_response(message, &references),
        FolderError::PermittedFoldersMissingUser | FolderError::PermittedFoldersValidator(_) => {
            MetaHttpResponse::forbidden("Forbidden")
        }
        FolderError::AuthzUnavailable(e) => {
            openobserve_core::authz::unavailable::list_error_response(&e)
        }
        other => {
            log::error!("[fleet] folder: {other}");
            MetaHttpResponse::internal_error("internal error")
        }
    }
}

#[cfg(feature = "enterprise")]
fn in_use_response(message: String, references: &config::meta::fleet::References) -> Response {
    let body = serde_json::json!({
        "code": StatusCode::CONFLICT.as_u16(),
        "message": message,
        "references": references,
    });
    (StatusCode::CONFLICT, axum::Json(body)).into_response()
}

/// The `sea-orm` text carries SQL fragments, so a server fault is logged, not returned.
#[cfg(feature = "enterprise")]
fn to_response(e: anyhow::Error) -> Response {
    use config::meta::fleet::ValidationFailed;
    use o2_enterprise::enterprise::fleet::service::FleetError;
    if let Some(outage) = openobserve_core::authz::unavailable::list_unavailable(&e) {
        return unavailable_response(SITE_PERMISSION_CHECK, outage);
    }
    match e.downcast_ref::<FleetError>() {
        Some(FleetError::ValidationFailed(issues)) => {
            let body = ValidationFailed {
                code: StatusCode::UNPROCESSABLE_ENTITY.as_u16(),
                message: e.to_string(),
                issues: issues.clone(),
            };
            (StatusCode::UNPROCESSABLE_ENTITY, axum::Json(body)).into_response()
        }
        Some(FleetError::ConfigInUse(_, references)) => in_use_response(e.to_string(), references),
        Some(err) => MetaHttpResponse::error(err.status_code(), e.to_string()).into_response(),
        None => {
            log::error!("[fleet] {e}");
            MetaHttpResponse::error(
                StatusCode::INTERNAL_SERVER_ERROR.as_u16(),
                "internal error".to_string(),
            )
            .into_response()
        }
    }
}

#[cfg(all(test, feature = "enterprise"))]
mod tests {
    use std::cell::RefCell;

    use arrow_schema::{DataType, Field, Schema};
    use o2_enterprise::enterprise::fleet::service::FleetError;

    use super::*;

    /// What OpenFGA answers in a test that turns it on: `(object, verb)` grants and list results.
    #[derive(Default)]
    struct Fga {
        grants: HashSet<(String, String)>,
        listed: Option<Option<Vec<String>>>,
        asked: Vec<(String, String)>,
        lifted: bool,
        down: bool,
    }

    thread_local! {
        static FGA: RefCell<Option<Fga>> = const { RefCell::new(None) };
    }

    /// `None` lets the real `check_permissions` answer, as with OpenFGA off.
    pub(super) fn fga_answer(
        _org_id: &str,
        _user_id: &str,
        fleet: &str,
        verb: &str,
    ) -> Option<Result<bool, AuthzUnavailable>> {
        FGA.with(|fga| {
            fga.borrow_mut().as_mut().map(|fga| {
                let key = (format!("fleets:{fleet}"), verb.to_string());
                fga.asked.push(key.clone());
                if fga.down {
                    return Err(
                        openobserve_core::authz::unavailable::UnavailableReason::Timeout.into(),
                    );
                }
                Ok(fga.grants.contains(&key))
            })
        })
    }

    /// Org-level modules other than `fleet`, which the tests leave to the real check.
    pub(super) fn org_answer(module: &str, verb: &str) -> Option<bool> {
        FGA.with(|fga| {
            fga.borrow_mut().as_mut().map(|fga| {
                let key = (module.to_string(), verb.to_string());
                fga.asked.push(key.clone());
                fga.grants.contains(&key)
            })
        })
    }

    pub(super) fn listed_objects(_org_id: &str, _user_id: &str) -> Option<Option<Vec<String>>> {
        FGA.with(|fga| fga.borrow().as_ref().and_then(|fga| fga.listed.clone()))
    }

    /// `None` lets the real enforcement answer, as with OpenFGA off.
    pub(super) fn rbac_enforced() -> Option<bool> {
        FGA.with(|fga| fga.borrow().as_ref().map(|fga| !fga.lifted))
    }

    fn openfga_on(grants: &[(&str, &str)], listed: Option<Option<Vec<&str>>>) {
        let fga = Fga {
            grants: grants
                .iter()
                .map(|(object, verb)| (object.to_string(), verb.to_string()))
                .collect(),
            listed: listed.map(|l| l.map(|v| v.into_iter().map(str::to_string).collect())),
            asked: vec![],
            lifted: false,
            down: false,
        };
        FGA.with(|cell| *cell.borrow_mut() = Some(fga));
    }

    fn openfga_off() {
        FGA.with(|cell| *cell.borrow_mut() = None);
    }

    /// OpenFGA stays on while a usage-report failure lifts RBAC.
    fn rbac_lifted() {
        FGA.with(|cell| {
            if let Some(fga) = cell.borrow_mut().as_mut() {
                fga.lifted = true;
            }
        });
    }

    fn openfga_down() {
        FGA.with(|cell| {
            if let Some(fga) = cell.borrow_mut().as_mut() {
                fga.down = true;
            }
        });
    }

    fn asked() -> Vec<(String, String)> {
        FGA.with(|fga| {
            fga.borrow()
                .as_ref()
                .map(|f| f.asked.clone())
                .unwrap_or_default()
        })
    }

    const ORG: &str = "fleet-fleets-handlers";

    fn seed_member(email: &str, role: config::meta::user::UserRole, org: &str) {
        use common::infra::config::{ORG_USERS, USERS};
        USERS.insert(
            email.to_string(),
            infra::table::users::UserRecord {
                email: email.to_string(),
                first_name: "F".to_string(),
                last_name: "L".to_string(),
                password: "hash".to_string(),
                salt: "salt".to_string(),
                is_root: role == config::meta::user::UserRole::Root,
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
        ORG_USERS.insert(
            format!("{org}/{email}"),
            infra::table::org_users::OrgUserRecord {
                role,
                token: "token".to_string(),
                rum_token: None,
                org_id: org.to_string(),
                email: email.to_string(),
                created_at: 0,
                allow_static_token: true,
            },
        );
    }

    fn forget(email: &str, org: &str) {
        common::infra::config::USERS.remove(email);
        common::infra::config::ORG_USERS.remove(&format!("{org}/{email}"));
    }

    async fn body_text(res: Response) -> String {
        let body = axum::body::to_bytes(res.into_body(), usize::MAX)
            .await
            .unwrap();
        String::from_utf8_lossy(&body).into_owned()
    }

    #[tokio::test]
    async fn fleet_errors_map_to_their_status_and_hide_server_faults() {
        use config::meta::fleet::{ConfigIssue, IssueSeverity, Issues};

        for (err, status) in [
            (
                FleetError::CollectorNotFound("c1".into()),
                StatusCode::NOT_FOUND,
            ),
            (
                FleetError::TokenNotFound("t1".into()),
                StatusCode::NOT_FOUND,
            ),
            (
                FleetError::ConfigNotFound("edge".into()),
                StatusCode::NOT_FOUND,
            ),
            (
                FleetError::VersionNotFound("edge".into(), 3),
                StatusCode::NOT_FOUND,
            ),
            (
                FleetError::RolloutNotFound("r1".into()),
                StatusCode::NOT_FOUND,
            ),
            (FleetError::FleetNotFound("f".into()), StatusCode::NOT_FOUND),
            (
                FleetError::TokenNameExists("n".into()),
                StatusCode::CONFLICT,
            ),
            (
                FleetError::ConfigExists("edge".into()),
                StatusCode::CONFLICT,
            ),
            (FleetError::Conflict("edge".into()), StatusCode::CONFLICT),
            (
                FleetError::ConfigInUse("edge".into(), Default::default()),
                StatusCode::CONFLICT,
            ),
            (FleetError::Disabled, StatusCode::SERVICE_UNAVAILABLE),
            (FleetError::ClusterUpgrading, StatusCode::CONFLICT),
            (
                FleetError::RolloutBusy {
                    collector: "c1".into(),
                    rollout: None,
                },
                StatusCode::CONFLICT,
            ),
            (
                FleetError::RolloutState {
                    id: "r1".into(),
                    status: "completed".into(),
                },
                StatusCode::CONFLICT,
            ),
            (FleetError::Invalid("bad".into()), StatusCode::BAD_REQUEST),
        ] {
            assert_eq!(to_response(err.clone().into()).status(), status, "{err}");
        }
        let issues = Issues::from([(
            "logs".to_string(),
            vec![ConfigIssue {
                severity: IssueSeverity::Error,
                text: "No exporter".to_string(),
            }],
        )]);
        let res = to_response(FleetError::ValidationFailed(issues).into());
        assert_eq!(res.status(), StatusCode::UNPROCESSABLE_ENTITY);
        let references = config::meta::fleet::References {
            fleets: 2,
            ..Default::default()
        };
        let res = to_response(FleetError::ConfigInUse("edge".into(), references).into());
        assert_eq!(res.status(), StatusCode::CONFLICT);
        assert!(body_text(res).await.contains(r#""fleets":2"#));
        let references = config::meta::fleet::References {
            collectors: 2,
            tokens: 1,
            ..Default::default()
        };
        let res = folder_response(db::folders::FolderError::FleetInUse(
            "fleet in use".to_string(),
            references,
        ));
        assert_eq!(res.status(), StatusCode::CONFLICT);
        let text = body_text(res).await;
        assert!(
            text.contains(r#""collectors":2"#) && text.contains(r#""tokens":1"#),
            "{text}"
        );
        let other = to_response(anyhow::anyhow!("SELECT secret FROM x"));
        assert_eq!(other.status(), StatusCode::INTERNAL_SERVER_ERROR);
        assert!(!body_text(other).await.contains("SELECT secret"));
    }

    #[tokio::test]
    async fn a_fleet_write_is_the_fleets_fga_check_and_never_a_role() {
        use config::meta::user::UserRole;

        let (root, custom) = (
            "root@fleet-fleets-handlers.test",
            "custom@fleet-fleets-handlers.test",
        );
        seed_member(root, UserRole::Root, "default");
        seed_member(custom, UserRole::User, ORG);

        openfga_off();
        assert!(fleet_write(ORG, root, "f", "PUT").await.is_none(), "root");
        assert!(
            fleet_write(ORG, custom, "f", "PUT").await.is_none(),
            "OpenFGA off: allowed, with no role lookup"
        );
        assert!(
            fleet_write(ORG, "stranger@fleet-fleets-handlers.test", "f", "PUT")
                .await
                .is_some(),
            "not a member of the org"
        );

        openfga_on(&[("fleets:f", "PUT")], None);
        assert!(fleet_write(ORG, custom, "f", "PUT").await.is_none());
        let refused = fleet_write(ORG, custom, "g", "PUT").await;
        assert_eq!(refused.map(|r| r.status()), Some(StatusCode::FORBIDDEN));
        assert_eq!(
            fleet_write(ORG, custom, "f", "DELETE")
                .await
                .map(|r| r.status()),
            Some(StatusCode::FORBIDDEN),
            "each verb is its own grant"
        );
        assert_eq!(
            asked(),
            vec![
                ("fleets:f".to_string(), "PUT".to_string()),
                ("fleets:g".to_string(), "PUT".to_string()),
                ("fleets:f".to_string(), "DELETE".to_string()),
            ],
            "exactly the fleet's check, nothing else"
        );
        assert!(
            fleet_read(ORG, custom, "g").await.is_some(),
            "an item read outside the user's fleets is 403 whatever the list setting"
        );
        openfga_down();
        assert_eq!(
            fleet_write(ORG, custom, "f", "PUT")
                .await
                .map(|r| r.status()),
            Some(StatusCode::SERVICE_UNAVAILABLE),
            "an outage is a 503, never a refusal"
        );
        assert!(
            in_fleet(ORG, custom, "f".to_string(), Some(HashSet::new()))
                .await
                .is_err(),
            "an outage never narrows a fleet-scoped list"
        );
        openfga_off();
        forget(root, "default");
        forget(custom, ORG);
    }

    #[tokio::test]
    async fn a_draft_saver_or_a_publisher_reads_configuration_yaml_whole() {
        let custom = "configs-yaml@fleet-fleets-handlers.test";
        seed_member(custom, config::meta::user::UserRole::User, ORG);
        for (grants, whole) in [
            (&[(FLEET_CONFIGS, "GET")][..], false),
            (&[(FLEET_CONFIGS, "GET"), (FLEET_CONFIGS, "PUT")][..], true),
            (&[(FLEET_CONFIGS, "GET"), (FLEET_CONFIGS, "POST")][..], true),
        ] {
            openfga_on(grants, None);
            assert_eq!(can_edit_configs(ORG, custom).await, Ok(whole), "{grants:?}");
        }
        openfga_off();
        forget(custom, ORG);
    }

    #[tokio::test]
    async fn configs_and_management_are_checked_on_their_own_modules() {
        let custom = "modules@fleet-fleets-handlers.test";
        seed_member(custom, config::meta::user::UserRole::User, ORG);
        openfga_on(&[(FLEET_CONFIGS, "GET"), (FLEET_MANAGEMENT, "PUT")], None);
        assert_eq!(
            allowed_on(FLEET_CONFIGS, ORG, custom, "GET").await,
            Ok(true)
        );
        assert_eq!(
            allowed_on(FLEET_CONFIGS, ORG, custom, "POST").await,
            Ok(false)
        );
        assert_eq!(
            allowed_on(FLEET_MANAGEMENT, ORG, custom, "GET").await,
            Ok(false)
        );
        assert_eq!(
            allowed_on(FLEET_MANAGEMENT, ORG, custom, "PUT").await,
            Ok(true)
        );
        assert_eq!(
            asked(),
            vec![
                ("fleet_configs".to_string(), "GET".to_string()),
                ("fleet_configs".to_string(), "POST".to_string()),
                ("fleet_management".to_string(), "GET".to_string()),
                ("fleet_management".to_string(), "PUT".to_string()),
            ]
        );
        let caller = UserEmail {
            user_id: custom.to_string(),
        };
        let res = get_settings(Path(ORG.to_string()), Headers(caller)).await;
        assert_eq!(
            res.status(),
            StatusCode::FORBIDDEN,
            "a settings read is fleet_management GET"
        );
        openfga_off();
        forget(custom, ORG);
    }

    #[tokio::test]
    async fn permitted_fleets_follow_the_dashboards_list_rules() {
        let custom = "lister@fleet-fleets-handlers.test";
        seed_member(custom, config::meta::user::UserRole::User, ORG);
        openfga_off();
        assert_eq!(
            permitted_fleets(ORG, custom).await.ok(),
            Some(None),
            "OpenFGA off: unfiltered"
        );
        for (listed, want) in [
            (None, None),
            (
                Some(vec![format!("fleets:_all_{ORG}"), "fleets:f".to_string()]),
                None,
            ),
            (
                Some(vec!["fleets:f".to_string(), "fleets:g".to_string()]),
                Some(HashSet::from(["f".to_string(), "g".to_string()])),
            ),
            (Some(vec![]), Some(HashSet::new())),
        ] {
            assert_eq!(
                permitted_from(ORG, "fleets", listed.clone()),
                want,
                "{listed:?}"
            );
        }
        forget(custom, ORG);
    }

    #[tokio::test]
    async fn fleet_page_checks_only_returned_fleets_and_redacts_denied_details() {
        let user = "page-reader@fleet-fleets-handlers.test";
        let page = PageQuery {
            offset: Some(1),
            limit: Some(2),
        };
        let settings = FleetSettings::builtin();
        let states = ["f1", "f2"].map(|id| Fleet {
            id: id.to_string(),
            name: id.to_string(),
            state: Some(Default::default()),
            settings,
        });
        for total in [4, 2_000] {
            openfga_on(&[("fleets:f1", "GET"), ("fleets:f3", "GET")], None);
            let folders = (0..total)
                .map(|i| Folder {
                    folder_id: format!("f{i}"),
                    name: format!("Fleet {i}"),
                    description: String::new(),
                    icon: None,
                })
                .collect();
            let result = fleet_page(ORG, user, page, folders, &states).await.unwrap();
            assert_eq!(result.total, total);
            assert_eq!(result.items.len(), 2);
            assert_eq!(result.items[0].id, "f1");
            assert!(result.items[0].state.is_some());
            assert_eq!(result.items[0].settings, settings);
            assert_eq!(result.items[1].id, "f2");
            assert!(result.items[1].state.is_none());
            assert_eq!(result.items[1].settings, FleetSettings::default());
            assert_eq!(
                asked(),
                [
                    ("fleets:f1".to_string(), "GET".to_string()),
                    ("fleets:f2".to_string(), "GET".to_string()),
                ],
            );
            openfga_off();
        }
    }

    #[tokio::test]
    async fn a_lifted_rbac_lists_every_fleet_as_the_item_reads_allow() {
        let custom = "lifted@fleet-fleets-handlers.test";
        seed_member(custom, config::meta::user::UserRole::User, ORG);
        openfga_on(&[], Some(Some(vec!["fleets:f"])));
        let bounded = Some(HashSet::from(["f".to_string()]));
        assert_eq!(permitted_fleets(ORG, custom).await.ok(), Some(bounded));
        rbac_lifted();
        assert_eq!(permitted_fleets(ORG, custom).await.ok(), Some(None));
        openfga_off();
        forget(custom, ORG);
    }

    #[tokio::test]
    async fn token_values_show_only_on_fleets_the_caller_may_change() {
        use config::meta::fleet::{CollectorFleet, EnrollmentToken};

        let custom = "tokens@fleet-fleets-handlers.test";
        seed_member(custom, config::meta::user::UserRole::User, ORG);
        let token = |id: &str, fleet: &str, value: Option<&str>| EnrollmentToken {
            id: id.to_string(),
            name: id.to_string(),
            prefix: "o2ft_abcd".to_string(),
            created_at: 1,
            expires_at: None,
            uses: 0,
            max_uses: None,
            fleet: CollectorFleet {
                id: fleet.to_string(),
                name: None,
            },
            revoked: false,
            token: value.map(str::to_string),
        };
        let mut items = vec![
            token("t1", "f", Some("o2ft_f1")),
            token("t2", "g", Some("o2ft_g1")),
            token("t3", "g", Some("o2ft_g2")),
            token("t4", "f", None),
        ];
        openfga_on(&[("fleets:f", "PUT"), ("fleets:g", "GET")], None);
        withhold_token_values(ORG, custom, &mut items).await;
        let values: Vec<_> = items.iter().map(|t| t.token.as_deref()).collect();
        assert_eq!(values, vec![Some("o2ft_f1"), None, None, None]);
        assert_eq!(
            asked(),
            vec![
                ("fleets".to_string(), "PUT".to_string()),
                ("fleets:f".to_string(), "PUT".to_string()),
                ("fleets:g".to_string(), "PUT".to_string()),
            ],
            "one PUT check per fleet after the org-wide one; reading a fleet does not reveal its tokens"
        );

        let mut items = vec![token("t1", "f", Some("o2ft_f1"))];
        openfga_on(&[(FLEETS, "PUT")], None);
        withhold_token_values(ORG, custom, &mut items).await;
        assert_eq!(items[0].token.as_deref(), Some("o2ft_f1"));
        assert_eq!(
            asked(),
            vec![("fleets".to_string(), "PUT".to_string())],
            "an org-wide writer needs no per-fleet check"
        );
        openfga_off();
        forget(custom, ORG);
    }

    #[tokio::test]
    async fn an_outage_withholds_every_unchecked_token_value_and_still_lists() {
        use config::meta::fleet::{CollectorFleet, EnrollmentToken};

        let custom = "tokens-down@fleet-fleets-handlers.test";
        seed_member(custom, config::meta::user::UserRole::User, ORG);
        let token = |id: &str, fleet: &str| EnrollmentToken {
            id: id.to_string(),
            name: id.to_string(),
            prefix: "o2ft_abcd".to_string(),
            created_at: 1,
            expires_at: None,
            uses: 0,
            max_uses: None,
            fleet: CollectorFleet {
                id: fleet.to_string(),
                name: None,
            },
            revoked: false,
            token: Some(format!("o2ft_{id}")),
        };
        let mut items = vec![token("t1", "f"), token("t2", "g")];
        openfga_on(&[("fleets:f", "PUT"), ("fleets:g", "PUT")], None);
        openfga_down();
        withhold_token_values(ORG, custom, &mut items).await;
        assert_eq!(items.len(), 2, "an outage keeps every row listed");
        assert!(
            items.iter().all(|t| t.token.is_none()),
            "a fleet grant OpenFGA could not confirm never reveals its token"
        );
        openfga_off();
        forget(custom, ORG);
    }

    #[tokio::test]
    async fn a_fleet_scoped_list_without_get_falls_back_to_the_list_filter_inside_it() {
        let custom = "scoped@fleet-fleets-handlers.test";
        seed_member(custom, config::meta::user::UserRole::User, ORG);
        let f = || "f".to_string();
        openfga_on(&[("fleets:f", "GET")], None);
        assert_eq!(
            in_fleet(ORG, custom, f(), Some(HashSet::new()))
                .await
                .unwrap(),
            HashSet::from([f()]),
            "GET on F: its collectors"
        );
        openfga_on(&[], None);
        assert_eq!(
            in_fleet(ORG, custom, f(), None).await.unwrap(),
            HashSet::from([f()]),
            "LIST only, list flag off: F's collectors and nothing outside F"
        );
        assert!(
            in_fleet(ORG, custom, f(), Some(HashSet::from(["g".to_string()])))
                .await
                .unwrap()
                .is_empty(),
            "LIST only, list flag on, F not permitted: none"
        );
        assert_eq!(
            in_fleet(ORG, custom, f(), Some(HashSet::from([f()])))
                .await
                .unwrap(),
            HashSet::from([f()])
        );
        openfga_off();
        forget(custom, ORG);
    }

    async fn put_settings_through_the_router(email: &str, body: &str) -> (StatusCode, String) {
        let app = axum::Router::new().route(
            "/api/{org_id}/fleet/settings",
            axum::routing::put(update_settings),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let res = reqwest::Client::builder()
            .no_proxy()
            .build()
            .unwrap()
            .put(format!("http://{addr}/api/{ORG}/fleet/settings"))
            .header("user_id", email)
            .header("content-type", "application/json")
            .body(body.to_string())
            .send()
            .await
            .unwrap();
        let status = StatusCode::from_u16(res.status().as_u16()).unwrap();
        let text = res.text().await.unwrap();
        server.abort();
        (status, text)
    }

    #[tokio::test]
    async fn settings_are_decided_by_the_fleet_check_alone_and_a_bad_shape_is_400() {
        let (viewer, custom) = (
            "settings-viewer@fleet-fleets-handlers.test",
            "settings-custom@fleet-fleets-handlers.test",
        );
        seed_member(viewer, config::meta::user::UserRole::Viewer, ORG);
        seed_member(custom, config::meta::user::UserRole::User, ORG);
        for (email, body, field) in [
            (viewer, r#"{"target_version":null}"#, "target_version"),
            (
                custom,
                r#"{"restricted_components":[],"show_drift":true}"#,
                "show_drift",
            ),
            (
                custom,
                r#"{"fleet_defaults":{"heartbeat_interval_secs":0}}"#,
                "heartbeat_interval_secs",
            ),
        ] {
            let (status, text) = put_settings_through_the_router(email, body).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{email}: {text}");
            assert!(text.contains(field), "{email}: {text}");
            assert!(!text.contains("administrators"), "no role check remains");
        }
        let body = r#"{"restricted_components":[],"target_collector_version":"0.170"}"#;
        let (status, text) = put_settings_through_the_router(custom, body).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{text}");
        assert!(text.contains("MAJOR.MINOR.PATCH"), "{text}");
        let (status, _) =
            put_settings_through_the_router("stranger@fleet-fleets-handlers.test", body).await;
        assert_eq!(
            status,
            StatusCode::FORBIDDEN,
            "an outsider is refused first"
        );
        forget(viewer, ORG);
        forget(custom, ORG);
    }

    #[tokio::test]
    async fn requests_refuse_unknown_fields_with_a_400() {
        for body in [
            serde_json::json!({"name": "t", "labels": {"env": "prod"}}),
            serde_json::json!({"name": "t", "fleet": "default", "x": 1}),
        ] {
            assert!(serde_json::from_value::<CreateTokenRequest>(body).is_err());
        }
        let wrong = serde_json::json!({"config": "edge", "version": 1, "strategy": "immediate"});
        assert!(serde_json::from_value::<SetDesiredRequest>(wrong).is_err());
        let wrong = serde_json::json!({"name": "n", "hostname": "h"});
        assert!(serde_json::from_value::<RenameCollectorRequest>(wrong).is_err());
    }

    #[test]
    fn batching_takes_counts_of_at_least_one_collector() {
        use config::meta::fleet::Batching;

        let req = |version, batching| SetDesiredRequest {
            config: "edge".to_string(),
            version,
            start: Default::default(),
            batching,
            verify: true,
            auto_rollback: false,
        };
        let progressive = |initial, multiplier, max| Batching::Progressive {
            initial,
            multiplier,
            max,
        };
        for ok in [
            Batching::One,
            Batching::Canary { first: 1 },
            progressive(3, 3, 27),
            progressive(5, 1, 5),
        ] {
            assert!(validate_batching(&req(1, ok)).is_ok(), "{ok:?}");
        }
        for bad in [
            Batching::Canary { first: 0 },
            progressive(0, 2, 4),
            progressive(4, 2, 2),
            progressive(1, 0, 4),
        ] {
            assert!(validate_batching(&req(1, bad)).is_err(), "{bad:?}");
        }
        assert!(validate_batching(&req(0, Batching::One)).is_err());
    }

    #[test]
    fn a_fleet_without_a_state_row_lists_with_empty_state() {
        use config::meta::fleet::{Fleet, FleetState, FleetVersion};

        let folder = |id: &str| Folder {
            folder_id: id.to_string(),
            name: format!("name-{id}"),
            description: String::new(),
            icon: None,
        };
        let stored = Fleet {
            id: "f1".to_string(),
            name: "stale".to_string(),
            state: Some(FleetState {
                desired: Some(FleetVersion {
                    config: "edge".to_string(),
                    version: 2,
                }),
                collectors: 3,
                ..Default::default()
            }),
            settings: FleetSettings {
                retention_days: Some(0),
                ..Default::default()
            },
        };
        let item = fleet_item(folder("f1"), std::slice::from_ref(&stored));
        assert_eq!(item.name, "name-f1", "the folder names the fleet");
        assert_eq!(item.state, stored.state);
        assert_eq!(item.settings, stored.settings);
        let empty = fleet_item(folder("f2"), &[stored]);
        assert_eq!(empty.state, Some(FleetState::default()));
        assert_eq!(empty.settings, FleetSettings::default());
    }

    /// Shared by the audit tests and never forgotten, since they run in parallel.
    const AUDIT_ROOT: &str = "audit-root@fleet-audit-scope.test";

    /// A fresh org with one fleet, written by a root caller, so every check passes for real.
    async fn audit_org(label: &str) -> (String, String) {
        crate::request::security::tests::meta_store().await;
        openfga_off();
        seed_member(
            AUDIT_ROOT,
            config::meta::user::UserRole::Root,
            config::DEFAULT_ORG,
        );
        let org = format!("fleet-audit-{label}-{}", config::utils::time::now_micros());
        let res = create_fleet(
            Path(org.clone()),
            root(),
            ValidatedJson(serde_json::json!({"name": "edge hosts"})),
        )
        .await;
        assert_eq!(res.status(), StatusCode::CREATED);
        let (fleet, target) = recorded(&res).expect("a created fleet is audited under itself");
        assert_eq!(target, "edge hosts");
        (org, fleet.expect("a fleet event names its fleet"))
    }

    fn root() -> Headers<UserEmail> {
        Headers(UserEmail {
            user_id: AUDIT_ROOT.to_string(),
        })
    }

    /// What the audit layer would record as the event's fleet and target.
    fn recorded(res: &Response) -> Option<(Option<String>, String)> {
        res.extensions()
            .get::<AuditTarget>()
            .map(|f| (f.fleet_id.clone(), f.target.clone()))
    }

    fn named(fleet: &str, target: &str) -> Option<(Option<String>, String)> {
        Some((Some(fleet.to_string()), target.to_string()))
    }

    fn org_wide(target: &str) -> Option<(Option<String>, String)> {
        Some((None, target.to_string()))
    }

    #[tokio::test]
    async fn fleet_and_token_writes_hand_their_fleet_to_the_audit_layer() {
        let (org, edge) = audit_org("fleets").await;
        let body = |v: serde_json::Value| ValidatedJson(v);
        let at = || Path((org.clone(), edge.clone()));

        let res = rename_fleet(at(), root(), body(serde_json::json!({"name": "edge"}))).await;
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(recorded(&res), named(&edge, "edge"));
        let res = put_fleet_settings(at(), root(), body(serde_json::json!({}))).await;
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(recorded(&res), named(&edge, "edge"));
        let desired = serde_json::json!({"config": "otel", "version": 3});
        let res = set_desired(at(), root(), body(desired)).await;
        assert_eq!(recorded(&res), named(&edge, "edge: otel v3"));

        let token = serde_json::json!({"name": "k8s", "fleet": edge});
        let res = create_token(Path(org.clone()), root(), body(token)).await;
        assert_eq!(res.status(), StatusCode::CREATED);
        assert_eq!(recorded(&res), named(&edge, "k8s"));
        let created: serde_json::Value = serde_json::from_str(&body_text(res).await).unwrap();
        let token_id = created["id"].as_str().unwrap().to_string();
        let res = revoke_token(Path((org.clone(), token_id)), root()).await;
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(recorded(&res), named(&edge, "k8s"));

        let res = delete_fleet(at(), root()).await;
        assert_eq!(
            recorded(&res),
            named(&edge, "edge"),
            "named before the delete removes the name"
        );
    }

    #[tokio::test]
    async fn collector_writes_hand_the_collectors_fleet_to_the_audit_layer() {
        use infra::table::entity::fleet_collectors::{ActiveModel, Entity, Model};
        use sea_orm::EntityTrait;

        let (org, edge) = audit_org("collectors").await;
        let row = Model {
            org_id: org.clone(),
            id: "c1".to_string(),
            fleet_id: edge.clone(),
            hostname: Some("web-1".to_string()),
            enrolled_at: 1,
            last_seen_at: 1,
            ..Default::default()
        };
        Entity::insert(ActiveModel::from(row))
            .exec_without_returning(infra::db::get_orm_client_rw().await)
            .await
            .unwrap();
        let at = || Path((org.clone(), "c1".to_string()));

        let res = restart_collector(at(), root()).await;
        assert_eq!(recorded(&res), named(&edge, "web-1"), "{}", res.status());
        let res = redeliver_collector(at(), root()).await;
        assert_eq!(recorded(&res), named(&edge, "web-1"), "{}", res.status());
        let name = ValidatedJson(serde_json::json!({"name": "edge-a"}));
        let res = rename_collector(at(), root(), name).await;
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(recorded(&res), named(&edge, "edge-a"));
        let res = delete_collector(at(), root()).await;
        assert_eq!(res.status(), StatusCode::NO_CONTENT);
        assert_eq!(
            recorded(&res),
            named(&edge, "edge-a"),
            "named before the delete removes the row"
        );
    }

    #[tokio::test]
    async fn configuration_and_settings_writes_name_their_target_without_a_fleet() {
        let (org, _) = audit_org("configs").await;
        let config = || Path((org.clone(), "otel".to_string()));
        let yaml = "receivers: {}\n";

        let created = CreateConfigRequest {
            id: "otel".to_string(),
            description: String::new(),
            yaml: String::new(),
        };
        let res = create_config(Path(org.clone()), root(), ValidatedJson(created)).await;
        assert_eq!(res.status(), StatusCode::CREATED);
        assert_eq!(recorded(&res), org_wide("otel"));
        let draft = SaveDraftRequest {
            yaml: yaml.to_string(),
        };
        let res = save_config_draft(config(), root(), ValidatedJson(draft)).await;
        assert_eq!(recorded(&res), org_wide("otel"), "{}", res.status());
        let version = PublishRequest {
            yaml: yaml.to_string(),
            message: String::new(),
        };
        let res = publish_config_version(config(), root(), ValidatedJson(version)).await;
        assert_eq!(recorded(&res), org_wide("otel"), "{}", res.status());
        let res = delete_config(config(), root()).await;
        assert_eq!(recorded(&res), org_wide("otel"), "{}", res.status());

        let settings = serde_json::json!({"restricted_components": ["debug"]});
        let res = update_settings(Path(org.clone()), root(), ValidatedJson(settings)).await;
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(
            recorded(&res),
            org_wide("target version default; restricted: debug")
        );
    }

    #[tokio::test]
    async fn rollout_exits_hand_the_rollouts_fleet_to_the_audit_layer() {
        use infra::table::fleet_rollouts::{self, Model};

        let (org, edge) = audit_org("rollouts").await;
        let row = Model {
            id: "r1".to_string(),
            org_id: org.clone(),
            config_id: "otel".to_string(),
            from_version: Some(1),
            to_version: 2,
            fleet_id: edge.clone(),
            strategy: "immediate".to_string(),
            status: "halted".to_string(),
            phases: "[]".to_string(),
            failure: None,
            events: "[]".to_string(),
            started_at: 1,
            started_by: AUDIT_ROOT.to_string(),
            rev: 0,
            auto_rollback: false,
            scheduled_for: None,
            gates: None,
        };
        fleet_rollouts::insert_with(infra::db::get_orm_client_rw().await, row, vec![])
            .await
            .unwrap();
        let at = || Path((org.clone(), "r1".to_string()));
        let want = named(&edge, "edge hosts: otel v2");

        let res = resume_rollout(at(), root()).await;
        assert_eq!(recorded(&res), want, "{}", res.status());
        let skip = ValidatedJson(serde_json::json!({"collector_ids": ["c1"]}));
        let res = skip_rollout(at(), root(), skip).await;
        assert_eq!(recorded(&res), want, "{}", res.status());
        let res = rollback_rollout(at(), root()).await;
        assert_eq!(recorded(&res), want, "{}", res.status());
    }

    async fn pipelines_as(user_id: &str) -> Response {
        pipelines_in(ORG, user_id).await
    }

    async fn pipelines_in(org: &str, user_id: &str) -> Response {
        get_pipelines(
            Path(org.to_string()),
            Query(FlowQuery { window: None }),
            Headers(UserEmail {
                user_id: user_id.to_string(),
            }),
        )
        .await
    }

    #[tokio::test]
    async fn pipelines_answer_the_search_licence_429_while_search_is_blocked() {
        use o2_enterprise::enterprise::license::close_search_gate_for_tests;

        let custom = "blocked@fleet-fleets-handlers.test";
        seed_member(custom, config::meta::user::UserRole::User, ORG);
        openfga_on(&[], None);
        let gate = close_search_gate_for_tests().await;
        let res = pipelines_as(custom).await;
        drop(gate);
        openfga_off();
        forget(custom, ORG);
        assert_eq!(res.status(), StatusCode::TOO_MANY_REQUESTS);
        let body: serde_json::Value = serde_json::from_str(&body_text(res).await).unwrap();
        assert_eq!(body["code"], 429);
        let message = body["message"].as_str().unwrap();
        assert!(
            message.contains(
                "Search is temporarily disabled due to exceeding allotted ingestion limit."
            ) && message.ends_with("Please contact your administrator."),
            "{message}"
        );
    }

    #[tokio::test]
    async fn meta_org_pipelines_reach_the_fleet_check_while_search_is_blocked() {
        use o2_enterprise::enterprise::license::close_search_gate_for_tests;

        let custom = "meta@fleet-fleets-handlers.test";
        seed_member(
            custom,
            config::meta::user::UserRole::User,
            config::META_ORG_ID,
        );
        openfga_on(&[], None);
        let gate = close_search_gate_for_tests().await;
        let res = pipelines_in(config::META_ORG_ID, custom).await;
        drop(gate);
        openfga_off();
        forget(custom, config::META_ORG_ID);
        assert_eq!(res.status(), StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn pipelines_reach_the_fleet_check_while_search_is_open() {
        let _held = o2_enterprise::enterprise::license::TEST_STATICS_LOCK
            .lock()
            .await;
        let custom = "open@fleet-fleets-handlers.test";
        seed_member(custom, config::meta::user::UserRole::User, ORG);
        openfga_on(&[], None);
        let res = pipelines_as(custom).await;
        openfga_off();
        forget(custom, ORG);
        assert_eq!(res.status(), StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn the_audit_trail_is_not_licence_gated_while_search_is_blocked() {
        use config::meta::{self_reporting::usage::AUDIT_STREAM, stream::StreamType};
        use o2_enterprise::enterprise::license::close_search_gate_for_tests;

        let (org, _) = audit_org("licence").await;
        // without an audit schema the read returns before it searches
        let schema = Schema::new(vec![
            Field::new("_timestamp", DataType::Int64, false),
            Field::new("http_method", DataType::Utf8, true),
            Field::new("http_path", DataType::Utf8, true),
            Field::new("user_email", DataType::Utf8, true),
        ]);
        let now = config::utils::time::now_micros();
        infra::schema::merge(
            config::META_ORG_ID,
            AUDIT_STREAM,
            StreamType::Logs,
            &schema,
            Some(now),
        )
        .await
        .unwrap();
        let gate = close_search_gate_for_tests().await;
        let refusal = search_service::gate::check_search_allowed(&org, None)
            .expect_err("the org's own searches are blocked")
            .to_string();
        let res = list_audit(Path(org.clone()), Query(AuditQuery::default()), root()).await;
        let audit = openobserve_core::fleet::list_audit(&org, AuditQuery::default(), None).await;
        drop(gate);
        // a unit test has no search backend, so only the licence refusal is ruled out
        assert_ne!(res.status(), StatusCode::TOO_MANY_REQUESTS);
        let body = body_text(res).await;
        assert!(!body.contains(&refusal), "{body}");
        if let Err(e) = audit {
            assert!(!e.to_string().contains(&refusal), "{e}");
        }
    }
}
