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

use axum::{extract::Path, response::Response};
use config::meta::folder::Folder;
use db::folders::{self, FolderError};
#[cfg(feature = "enterprise")]
use openobserve_api_common::extractors::Headers;
#[cfg(feature = "enterprise")]
use openobserve_core::auth::UserEmail;

use crate::{
    common::meta::http::HttpResponse as MetaHttpResponse,
    models::folders::{
        CreateFolderRequestBody, CreateFolderResponseBody, FolderType, GetFolderResponseBody,
        ListFoldersResponseBody, UpdateFolderRequestBody,
    },
};

fn folder_error_response(value: FolderError) -> Response {
    match value {
        FolderError::InfraError(err) => MetaHttpResponse::internal_error(err),
        FolderError::TableReportsError(err) => MetaHttpResponse::internal_error(err),
        FolderError::MissingName => MetaHttpResponse::bad_request("Folder name cannot be empty"),
        FolderError::UpdateDefaultFolder => {
            MetaHttpResponse::bad_request("Can't update default folder")
        }
        FolderError::DeleteWithDashboards => MetaHttpResponse::bad_request(
            "Folder contains dashboards, please move/delete dashboards from folder",
        ),
        FolderError::DeleteWithAlerts => MetaHttpResponse::bad_request(
            "Folder contains alerts, please move/delete alerts from folder",
        ),
        FolderError::DeleteWithReports => MetaHttpResponse::bad_request(
            "Folder contains reports, please move/delete reports from folder",
        ),
        FolderError::DeleteWithSynthetics => MetaHttpResponse::bad_request(
            "Folder contains synthetics, please move/delete synthetics from folder",
        ),
        FolderError::DeleteWithWorkflows => MetaHttpResponse::bad_request(
            "Folder contains workflows, please move/delete workflows from folder",
        ),
        FolderError::DeleteWithDowntimes => MetaHttpResponse::bad_request(
            "Folder contains downtimes, please move/delete downtimes from folder",
        ),
        FolderError::DeleteWithPrompts => MetaHttpResponse::bad_request(
            "Folder contains prompts, please move/delete prompts from folder",
        ),
        FolderError::DeleteFleet(message) | FolderError::FleetInUse(message, _) => {
            MetaHttpResponse::bad_request(message)
        }
        FolderError::FleetChanged(message) => MetaHttpResponse::conflict(message),
        FolderError::NotFound => MetaHttpResponse::not_found("Folder not found"),
        FolderError::PermittedFoldersMissingUser => MetaHttpResponse::forbidden(""),
        FolderError::PermittedFoldersValidator(err) => MetaHttpResponse::forbidden(err),
        FolderError::AuthzUnavailable(err) => {
            openobserve_core::authz::unavailable::list_error_response(&err)
        }
        FolderError::FolderNameAlreadyExists => MetaHttpResponse::bad_request(
            "Folder with this name already exists in this organization",
        ),
    }
}

/// An old node never meets the downtimes folder type while the feature is off.
fn refused_folder_type(
    folder_type: config::meta::folder::FolderType,
    downtimes_enabled: bool,
) -> Option<Response> {
    (folder_type == config::meta::folder::FolderType::Downtimes && !downtimes_enabled)
        .then(|| MetaHttpResponse::forbidden("Downtimes are not enabled"))
}

#[cfg(feature = "enterprise")]
fn downtimes_enabled() -> bool {
    openobserve_core::downtimes::ensure_enabled().is_ok()
}

#[cfg(not(feature = "enterprise"))]
fn downtimes_enabled() -> bool {
    false
}

/// CreateFolder
#[utoipa::path(
    post,
    path = "/v2/{org_id}/folders/{folder_type}",
    context_path = "/api",
    tag = "Folders",
    operation_id = "CreateFolder",
    summary = "Create new folder",
    description = "Creates a new folder for organizing dashboards, alerts, or reports. Folders help users organize their \
                   content into logical groups and manage access permissions when using role-based access control.",
    security(
        ("Authorization" = [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("folder_type" = FolderType, Path, description = "Type of data the folder can contain"),
    ),
    request_body(
        content = inline(CreateFolderRequestBody),
        description = "Folder details",
        example = json!({
            "name": "Infrastructure",
            "description": "Traffic patterns and network performance of the infrastructure",
        }),
    ),
    responses(
        (status = StatusCode::OK, description = "Folder created", body = inline(CreateFolderResponseBody)),
        (status = StatusCode::INTERNAL_SERVER_ERROR, description = "Internal Server Error", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Folders", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false, "description": "Create a new folder", "category": "folders"}))
    ),
)]
pub async fn create_folder(
    Path((org_id, folder_type)): Path<(String, FolderType)>,
    axum::Json(body): axum::Json<CreateFolderRequestBody>,
) -> Response {
    let folder_type: config::meta::folder::FolderType = folder_type.into();
    if let Some(refused) = refused_folder_type(folder_type, downtimes_enabled()) {
        return refused;
    }
    let folder = body.into();
    match folders::save_folder(&org_id, folder, folder_type, false).await {
        Ok(folder) => {
            let body: CreateFolderResponseBody = folder.into();
            MetaHttpResponse::json(body)
        }
        Err(err) => folder_error_response(err),
    }
}

/// UpdateFolder
#[utoipa::path(
    put,
    path = "/v2/{org_id}/folders/{folder_type}/{folder_id}",
    context_path = "/api",
    tag = "Folders",
    operation_id = "UpdateFolder",
    summary = "Update folder details",
    description = "Updates an existing folder's name, description, or other properties. Note that the default folder cannot be updated and folders containing content may have restrictions on certain changes.",
    security(
        ("Authorization" = [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("folder_type" = FolderType, Path, description = "Type of data the folder can contain"),
        ("folder_id" = String, Path, description = "Folder name"),
    ),
    request_body(
        content = inline(Folder),
        description = "Folder details",
        example = json!({
            "title": "Infra",
            "description": "Traffic patterns and network performance of the infrastructure",
        }),
    ),
    responses(
        (status = StatusCode::OK, description = "Folder updated", body = String),
        (status = StatusCode::INTERNAL_SERVER_ERROR, description = "Internal Server Error", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Folders", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false, "description": "Update folder properties", "category": "folders"}))
    ),
)]
pub async fn update_folder(
    Path((org_id, folder_type, folder_id)): Path<(String, FolderType, String)>,
    axum::Json(body): axum::Json<UpdateFolderRequestBody>,
) -> Response {
    let folder = body.into();
    match folders::update_folder(&org_id, &folder_id, folder_type.into(), folder).await {
        Ok(_) => MetaHttpResponse::ok("Folder updated"),
        Err(err) => folder_error_response(err),
    }
}

/// ListFolders
#[utoipa::path(
    get,
    path = "/v2/{org_id}/folders/{folder_type}",
    context_path = "/api",
    tag = "Folders",
    operation_id = "ListFolders",
    summary = "List organization folders",
    description = "Retrieves a list of all folders in the organization for the specified folder type. Users will only see folders they have access to when role-based access control is enabled.",
    security(
        ("Authorization" = [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("folder_type" = FolderType, Path, description = "Type of data the folder can contain"),
    ),
    responses(
        (status = StatusCode::OK, body = inline(ListFoldersResponseBody)),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Folders", "operation": "list"})),
        ("x-o2-mcp" = json!({
            "enabled": true,
            "readOnlyHint": true,
            "description": "List all folders",
            "category": "folders",
            "summary_fields": ["folderId", "name", "description"]
        }))
    ),
)]
#[allow(unused_variables)]
pub async fn list_folders(
    Path((org_id, folder_type)): Path<(String, FolderType)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(not(feature = "enterprise"))]
    let user_id = None;

    #[cfg(feature = "enterprise")]
    let user_id = Some(user_email.user_id.as_str());

    let folder_type = folder_type.into();
    if folder_type == config::meta::folder::FolderType::Synthetics {
        return match crate::request::synthetics::listable_folders(&org_id, user_id).await {
            Ok(folders) => MetaHttpResponse::json(ListFoldersResponseBody::from(folders)),
            Err(resp) => resp,
        };
    }
    match folders::list_folders(&org_id, user_id, folder_type).await {
        Ok(folders) => {
            #[cfg(feature = "enterprise")]
            let folders = if folder_type == config::meta::folder::FolderType::Downtimes {
                match openobserve_core::downtimes::listable_folders(
                    &org_id,
                    &user_email.user_id,
                    folders,
                )
                .await
                {
                    Ok(folders) => folders,
                    Err(e) => return crate::request::downtimes::error_response(e),
                }
            } else {
                folders
            };
            let body: ListFoldersResponseBody = folders.into();
            MetaHttpResponse::json(body)
        }
        Err(err) => folder_error_response(err),
    }
}

/// GetFolder
#[utoipa::path(
    get,
    path = "/v2/{org_id}/folders/{folder_type}/{folder_id}",
    context_path = "/api",
    tag = "Folders",
    operation_id = "GetFolder",
    summary = "Get folder details",
    description = "Retrieves detailed information about a specific folder including its name, description, creation details, and metadata. Returns folder information for the specified folder type and ID.",
    security(
        ("Authorization" = [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("folder_type" = FolderType, Path, description = "Type of data the folder can contain"),
        ("folder_id" = String, Path, description = "Folder ID"),
    ),
    responses(
        (status = StatusCode::OK, body = inline(GetFolderResponseBody)),
        (status = StatusCode::NOT_FOUND, description = "Folder not found", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Folders", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true, "description": "Get folder details by ID", "category": "folders"}))
    ),
)]
pub async fn get_folder(
    Path((org_id, folder_type, folder_id)): Path<(String, FolderType, String)>,
) -> Response {
    match folders::get_folder(&org_id, &folder_id, folder_type.into()).await {
        Ok(folder) => {
            let body: CreateFolderResponseBody = folder.into();
            MetaHttpResponse::json(body)
        }
        Err(err) => folder_error_response(err),
    }
}

/// GetFolderByName
#[utoipa::path(
    get,
    path = "/v2/{org_id}/folders/{folder_type}/name/{folder_name}",
    context_path = "/api",
    tag = "Folders",
    operation_id = "GetFolderByName",
    summary = "Get folder by name",
    description = "Retrieves detailed information about a specific folder by its name rather than ID. Useful when you know the folder name but not its unique identifier. Returns folder information for the specified folder type and name.",
    security(
        ("Authorization" = [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("folder_type" = FolderType, Path, description = "Type of data the folder can contain"),
        ("folder_name" = String, Path, description = "Folder Name"),
    ),
    responses(
        (status = StatusCode::OK, body = inline(GetFolderResponseBody)),
        (status = StatusCode::NOT_FOUND, description = "Folder not found", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Folders", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true, "description": "Get folder by name", "category": "folders"}))
    ),
)]
#[allow(unused_variables)]
pub async fn get_folder_by_name(
    Path((org_id, folder_type, folder_name)): Path<(String, FolderType, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    let folder_type = folder_type.into();
    match folders::get_folder_by_name(&org_id, &folder_name, folder_type).await {
        Ok(folder) => {
            #[cfg(feature = "enterprise")]
            let folder = if folder_type == config::meta::folder::FolderType::Downtimes {
                let listed = openobserve_core::downtimes::listable_folders(
                    &org_id,
                    &user_email.user_id,
                    vec![folder],
                )
                .await;
                let listed = match listed {
                    Ok(listed) => listed,
                    Err(e) => return crate::request::downtimes::error_response(e),
                };
                match listed.into_iter().next() {
                    Some(folder) => folder,
                    None => return MetaHttpResponse::forbidden("Unauthorized Access"),
                }
            } else {
                folder
            };
            let body: CreateFolderResponseBody = folder.into();
            MetaHttpResponse::json(body)
        }
        Err(err) => folder_error_response(err),
    }
}

/// DeleteFolder
#[utoipa::path(
    delete,
    path = "/v2/{org_id}/folders/{folder_type}/{folder_id}",
    context_path = "/api",
    tag = "Folders",
    operation_id = "DeleteFolder",
    summary = "Delete folder",
    description = "Permanently deletes a folder and removes it from the organization. The folder must be empty (no dashboards, alerts, or reports) before it can be deleted. The default folder cannot be deleted.",
    security(
        ("Authorization" = [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("folder_type" = FolderType, Path, description = "Type of data the folder can contain"),
        ("folder_id" = String, Path, description = "Folder ID"),
    ),
    responses(
        (status = StatusCode::OK, description = "Success", body = String),
        (status = StatusCode::NOT_FOUND, description = "NotFound", body = String),
        (status = StatusCode::INTERNAL_SERVER_ERROR, description = "Error", body = String),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Folders", "operation": "delete"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false, "description": "Delete a folder by ID", "category": "folders", "requires_confirmation": true}))
    ),
)]
pub async fn delete_folder(
    Path((org_id, folder_type, folder_id)): Path<(String, FolderType, String)>,
) -> Response {
    match folders::delete_folder(&org_id, &folder_id, folder_type.into()).await {
        Ok(()) => MetaHttpResponse::ok("Folder deleted"),
        Err(err) => folder_error_response(err),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_folder_error_conversion() {
        // Test conversion from FolderError to Response
        let test_cases = vec![
            (FolderError::MissingName, 400),
            (FolderError::UpdateDefaultFolder, 400),
            (FolderError::NotFound, 404),
            (FolderError::FolderNameAlreadyExists, 400),
            (FolderError::DeleteWithDashboards, 400),
            (FolderError::DeleteWithAlerts, 400),
            (FolderError::DeleteWithReports, 400),
            (FolderError::DeleteWithSynthetics, 400),
            (FolderError::DeleteWithPrompts, 400),
            (
                FolderError::DeleteFleet("holds collectors".to_string()),
                400,
            ),
            (FolderError::FleetChanged("retry".to_string()), 409),
            (FolderError::PermittedFoldersMissingUser, 403),
            (
                FolderError::PermittedFoldersValidator("test".to_string()),
                403,
            ),
        ];

        for (error, expected_status) in test_cases {
            let response = folder_error_response(error);
            assert_eq!(response.status().as_u16(), expected_status);
        }
    }

    #[test]
    fn a_downtimes_folder_is_forbidden_while_the_flag_is_off() {
        use config::meta::folder::FolderType as Stored;

        let refused = refused_folder_type(Stored::Downtimes, false).expect("refused");
        assert_eq!(refused.status().as_u16(), 403);
        assert!(refused_folder_type(Stored::Downtimes, true).is_none());
        assert!(refused_folder_type(Stored::Alerts, false).is_none());
    }

    #[test]
    fn test_folder_error_infra_error_is_500() {
        let err = FolderError::InfraError(infra::errors::Error::Message("db down".to_string()));
        let response = folder_error_response(err);
        assert_eq!(response.status().as_u16(), 500);
    }

    #[test]
    fn test_folder_error_table_reports_error_is_500() {
        let err = FolderError::TableReportsError(infra::table::reports::Error::ReportNotFound);
        let response = folder_error_response(err);
        assert_eq!(response.status().as_u16(), 500);
    }
}
