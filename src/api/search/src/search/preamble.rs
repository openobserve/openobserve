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

use axum::response::Response;
use config::meta::{search::Request, sql::resolve_stream_names, stream::StreamType};
use hashbrown::HashMap;

#[cfg(feature = "enterprise")]
use crate::{
    common::meta::http::HttpResponse as MetaHttpResponse,
    search::utils::{StreamPermissionResourceType, check_cipher_key_permissions},
};
use crate::{
    common::utils::http::{
        get_clear_cache_from_request, get_client_search_type,
        get_search_event_context_from_request, get_use_cache_from_request,
    },
    search::error_utils::map_error_to_http_response,
};

/// A refused search request: the response to send and the reason its audit record keeps.
pub(crate) struct Refusal {
    pub(crate) response: Response,
    #[cfg_attr(not(feature = "enterprise"), allow(dead_code))]
    pub(crate) reason: String,
}

impl Refusal {
    pub(crate) fn error(e: infra::errors::Error, trace_id: &str) -> Self {
        Self {
            reason: e.to_string(),
            response: map_error_to_http_response(&e, Some(trace_id.to_string())),
        }
    }

    pub(crate) fn refused(response: Response, reason: &str) -> Self {
        Self {
            response,
            reason: reason.to_string(),
        }
    }
}

/// Decodes `req`, applies the URL's cache flags and search type, and returns the streams it reads.
#[cfg_attr(not(feature = "enterprise"), allow(unused_variables))]
pub(crate) fn prepare(
    org_id: &str,
    trace_id: &str,
    url_query: &HashMap<String, String>,
    stream_type: StreamType,
    req: &mut Request,
) -> Result<Vec<String>, Refusal> {
    req.decode()
        .map_err(|e| Refusal::error(e.into(), trace_id))?;
    req.clear_cache = get_clear_cache_from_request(url_query);
    req.use_cache = get_use_cache_from_request(url_query) && !req.clear_cache;
    let stream_names =
        resolve_stream_names(&req.query.sql).map_err(|e| Refusal::error(e.into(), trace_id))?;
    #[cfg(feature = "enterprise")]
    if let Some(refused) = super::search_license_refusal(org_id, &req.query.sql, stream_type) {
        return Err(Refusal::refused(refused, "Search refused by the license"));
    }
    req.search_type = get_client_search_type(req.search_type, url_query)
        .map_err(|e| Refusal::error(e.into(), trace_id))?;
    if req.search_event_context.is_none() {
        req.search_event_context = req
            .search_type
            .as_ref()
            .and_then(|event_type| get_search_event_context_from_request(event_type, url_query));
    }
    Ok(stream_names)
}

/// Rewrites a UI histogram request into its histogram query; returns it and the breakdown field.
pub(crate) async fn convert_ui_histogram(
    org_id: &str,
    stream_type: StreamType,
    stream_names: &[String],
    is_multi_stream_search: bool,
    req: &mut Request,
) -> Result<(String, Option<String>), infra::errors::Error> {
    let breakdown_field = match stream_names.first() {
        Some(stream_name) if !is_multi_stream_search => {
            search::sql::histogram::resolve_histogram_breakdown_field(
                org_id,
                stream_name,
                stream_type,
            )
            .await
        }
        _ => None,
    };
    req.query.sql = search::sql::histogram::convert_to_histogram_query(
        &req.query.sql,
        stream_names,
        is_multi_stream_search,
        breakdown_field.as_deref(),
    )?;
    Ok((req.query.sql.clone(), breakdown_field))
}

/// Refuses `req` unless the user may read its streams as `resource`, run its function, clear its
/// cache and use its cipher keys.
#[cfg(feature = "enterprise")]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn authorize(
    org_id: &str,
    user_id: &str,
    trace_id: &str,
    url_query: &HashMap<String, String>,
    stream_type: StreamType,
    stream_names: &[String],
    resource: StreamPermissionResourceType,
    req: &Request,
) -> Result<(), Refusal> {
    let sql = &req.query.sql;
    if let Some(res) =
        super::check_sql_stream_permissions(sql, org_id, user_id, stream_type, resource, trace_id)
            .await
        && !super::security_scope_admits(sql, org_id, user_id, stream_type, resource, url_query)
            .await
    {
        return Err(Refusal::refused(res, "Unauthorized Access"));
    }
    let query_fn = req.query.query_fn.as_deref();
    if let Some(res) = super::check_query_fn_permissions(org_id, user_id, query_fn.as_slice()).await
    {
        return Err(Refusal::refused(res, "Unauthorized Access"));
    }
    if req.clear_cache && !super::can_clear_cache(org_id, user_id, stream_type, stream_names).await
    {
        return Err(Refusal::refused(
            MetaHttpResponse::forbidden("Unauthorized Access"),
            "Unauthorized to clear cache - requires stream edit permission",
        ));
    }
    if let Some(res) = check_cipher_key_permissions(org_id, user_id, sql).await {
        return Err(Refusal::refused(res, "Unauthorized Access to key"));
    }
    Ok(())
}
