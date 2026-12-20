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
use common::meta::http::HttpResponse as MetaHttpResponse;
use config::META_ORG_ID;
use o2_enterprise::enterprise::{
    common::config::get_config as get_o2_config,
    super_cluster::health::{self, SetAsideError, SetAsideOutcome, Site},
};
use openobserve_api_common::extractors::Headers;
use openobserve_core::{auth::UserEmail, users::is_org_admin};
use serde::Serialize;

#[derive(Serialize, utoipa::ToSchema)]
pub struct SetAsideResponse {
    /// The site as `region/cluster`.
    pub site: String,
    pub set_aside: bool,
    /// False when the other sites could not be told in time; this site keeps the change anyway.
    pub sent_to_other_sites: bool,
}

/// SetAsideSite
#[utoipa::path(
    put,
    path = "/{org_id}/super_cluster/sites/{region}/{cluster}/set_aside",
    context_path = "/api",
    tag = "Clusters",
    operation_id = "SetAsideSite",
    summary = "Stop waiting for a site that is not reporting",
    description = "Tells the super cluster to stop waiting for a site that is not reporting. Jobs that write data \
                   no longer wait for it, and searches across all sites are no longer partial because of it. The \
                   site rejoins by itself when it reports again. Only a site that is not reporting can be set \
                   aside. Available in the `_meta` organization to the root user and its administrators.",
    params(
        ("org_id" = String, Path, description = "Must be '_meta'"),
        ("region" = String, Path, description = "Region of the site"),
        ("cluster" = String, Path, description = "Cluster name of the site"),
    ),
    security(
        ("Authorization"= [])
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = SetAsideResponse),
        (status = 400, description = "The super cluster is not enabled", content_type = "application/json", body = ()),
        (status = 403, description = "Forbidden", content_type = "application/json", body = ()),
        (status = 404, description = "The site is not a participant", content_type = "application/json", body = ()),
        (status = 409, description = "The site is reporting", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Clusters", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn set_aside(
    Path((org_id, region, cluster)): Path<(String, String, String)>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    if let Err(resp) = authorize(&org_id, &user_email.user_id).await {
        return resp;
    }
    let site = Site { region, cluster };
    let result = health::set_aside(&site, &user_email.user_id).await;
    respond(&site, true, result)
}

/// ClearSetAsideSite
#[utoipa::path(
    delete,
    path = "/{org_id}/super_cluster/sites/{region}/{cluster}/set_aside",
    context_path = "/api",
    tag = "Clusters",
    operation_id = "ClearSetAsideSite",
    summary = "Wait for a set-aside site again",
    description = "Undoes setting a site aside: the super cluster waits for the site again while it is not \
                   reporting. Available in the `_meta` organization to the root user and its administrators.",
    params(
        ("org_id" = String, Path, description = "Must be '_meta'"),
        ("region" = String, Path, description = "Region of the site"),
        ("cluster" = String, Path, description = "Cluster name of the site"),
    ),
    security(
        ("Authorization"= [])
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = SetAsideResponse),
        (status = 400, description = "The super cluster is not enabled", content_type = "application/json", body = ()),
        (status = 403, description = "Forbidden", content_type = "application/json", body = ()),
        (status = 404, description = "The site is not set aside", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Clusters", "operation": "delete"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn clear_set_aside(
    Path((org_id, region, cluster)): Path<(String, String, String)>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    if let Err(resp) = authorize(&org_id, &user_email.user_id).await {
        return resp;
    }
    let site = Site { region, cluster };
    let result = health::clear_set_aside(&site).await;
    respond(&site, false, result)
}

/// The route's OpenFGA row bypasses the check, so the `_meta` admin gate lives here.
async fn authorize(org_id: &str, user_id: &str) -> Result<(), Response> {
    if org_id != META_ORG_ID {
        return Err(MetaHttpResponse::forbidden(
            "This API is only available for the _meta organization",
        ));
    }
    if !is_org_admin(META_ORG_ID, user_id).await {
        return Err(MetaHttpResponse::forbidden(format!(
            "Setting a site aside requires the root user or an administrator of the {META_ORG_ID} \
             organization"
        )));
    }
    if !get_o2_config().super_cluster.enabled {
        return Err(MetaHttpResponse::bad_request(
            "The super cluster is not enabled",
        ));
    }
    Ok(())
}

fn respond(
    site: &Site,
    set_aside: bool,
    result: Result<SetAsideOutcome, SetAsideError>,
) -> Response {
    let name = format!("{}/{}", site.region, site.cluster);
    match result {
        Ok(outcome) => MetaHttpResponse::json(SetAsideResponse {
            site: name,
            set_aside,
            sent_to_other_sites: outcome.sent_to_other_sites,
        }),
        Err(SetAsideError::NotAParticipant) => {
            MetaHttpResponse::not_found(format!("site {name} is not a participant"))
        }
        Err(SetAsideError::Reporting) => MetaHttpResponse::conflict(format!(
            "site {name} is reporting; only a site that is not reporting can be set aside"
        )),
        Err(SetAsideError::NotSetAside) => {
            MetaHttpResponse::not_found(format!("site {name} is not set aside"))
        }
        Err(SetAsideError::Store(e)) => {
            log::error!("[SUPER_CLUSTER] set aside of site {name} failed: {e}");
            MetaHttpResponse::internal_error(format!("site {name} could not be changed"))
        }
    }
}
