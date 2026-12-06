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

#[cfg(feature = "enterprise")]
use ::search::AuditContext;
use axum::{http::HeaderMap, response::Response};
use config::meta::{
    search::{Request, Response as SearchResponse, SearchEventContext, SearchEventType},
    sql::resolve_stream_names,
    stream::StreamType,
};
use hashbrown::HashMap;
use search::{
    sql::histogram::{convert_to_histogram_query, resolve_histogram_breakdown_field},
    utils::is_permissable_function_error,
};
use search_service::input::SearchInput;

#[cfg(feature = "enterprise")]
use crate::search::utils::check_cipher_key_permissions;
use crate::{
    common::{
        meta::http::HttpResponse as MetaHttpResponse,
        utils::http::{
            get_clear_cache_from_request, get_client_search_type, get_dashboard_info_from_request,
            get_fallback_order_by_col_from_request, get_is_ui_histogram_from_request,
            get_or_create_trace_id, get_search_event_context_from_request,
            get_search_type_from_request, get_stream_type_from_request, get_use_cache_from_request,
        },
    },
    search::{
        error_utils::map_error_to_http_response,
        utils::{StreamPermissionResourceType, get_bool_from_request, validate_query_fields},
    },
};

/// The handler's request span; the name must be a literal, so each handler passes its own.
macro_rules! http_span {
    ($($arg:tt)+) => {
        if config::get_config().common.should_create_span() {
            tracing::info_span!($($arg)+)
        } else {
            tracing::Span::none()
        }
    };
}
pub(crate) use http_span;

/// Who asks, under which trace, and the URL options of an admitted search request.
pub(crate) struct SearchCtx {
    pub(crate) org_id: String,
    pub(crate) user_id: String,
    pub(crate) trace_id: String,
    pub(crate) stream_type: StreamType,
    pub(crate) url_query: HashMap<String, String>,
    /// Set on a streaming request, whose handler answers before the search it audits ends.
    #[cfg(feature = "enterprise")]
    audit: Option<AuditContext>,
}

impl SearchCtx {
    /// Builds the context under the headers' trace id, refusing an org whose cloud trial ended.
    pub(crate) async fn admit(
        org_id: String,
        user_id: String,
        headers: &HeaderMap,
        span: &tracing::Span,
        url_query: HashMap<String, String>,
    ) -> Result<Self, Refusal> {
        let trace_id = get_or_create_trace_id(headers, span);

        #[cfg(feature = "cloud")]
        {
            let expired =
                match openobserve_core::organization::is_org_in_free_trial_period(&org_id).await {
                    Ok(true) => None,
                    Ok(false) => Some(format!("org {org_id} has expired its trial period")),
                    Err(e) => Some(e.to_string()),
                };

            if let Some(reason) = expired {
                return Err(Refusal::refused(
                    MetaHttpResponse::forbidden(&reason),
                    &reason,
                ));
            }
        }

        Ok(Self {
            stream_type: get_stream_type_from_request(&url_query).unwrap_or_default(),
            org_id,
            user_id,
            trace_id,
            url_query,
            #[cfg(feature = "enterprise")]
            audit: None,
        })
    }

    /// The search of `req` this request asks for, with the options its URL carries.
    pub(crate) fn search_input(&self, req: Request) -> SearchInput {
        SearchInput::new(&self.trace_id, &self.org_id, self.stream_type, req)
            .with_user_id(Some(self.user_id.as_str()))
            .with_fallback_order_by_col(get_fallback_order_by_col_from_request(&self.url_query))
            .with_dashboard_info(get_dashboard_info_from_request(&self.url_query))
    }

    /// The URL's search type and the event context it names; a multi search sets both on every
    /// query instead of honouring the body's.
    pub(crate) fn search_event(
        &self,
    ) -> Result<(Option<SearchEventType>, Option<SearchEventContext>), std::io::Error> {
        let search_type = get_search_type_from_request(&self.url_query)?;
        let event_context = search_type.as_ref().and_then(|event_type| {
            get_search_event_context_from_request(event_type, &self.url_query)
        });
        Ok((search_type, event_context))
    }

    /// Audits this request as a POST to `route` (the path after `/api/{org_id}/`) with `body`.
    #[cfg(feature = "enterprise")]
    pub(crate) fn with_audit(mut self, route: &str, body: &[u8]) -> Self {
        self.audit = Some(AuditContext {
            method: "POST".to_string(),
            path: format!("/api/{}/{route}", self.org_id),
            query_params: self
                .url_query
                .iter()
                .map(|(k, v)| format!("{k}={v}"))
                .collect::<Vec<_>>()
                .join("&"),
            body: String::from_utf8_lossy(body).into_owned(),
        });
        self
    }

    #[cfg(not(feature = "enterprise"))]
    pub(crate) fn with_audit(self, _route: &str, _body: &[u8]) -> Self {
        self
    }

    /// The response to `refusal`, audited when the request is.
    pub(crate) async fn refuse(&self, refusal: Refusal) -> Response {
        #[cfg(feature = "enterprise")]
        {
            let code = refusal.response.status().into();
            self.report_audit(code, Some(refusal.reason)).await;
        }
        refusal.response
    }

    /// Audits a search that ran: 200, or the failed run's status and message.
    pub(crate) async fn audit_outcome(&self, outcome: Result<(), (u16, String)>) {
        #[cfg(feature = "enterprise")]
        match outcome {
            Ok(()) => self.report_audit(200, None).await,
            Err((code, message)) => self.report_audit(code, Some(message)).await,
        }
        #[cfg(not(feature = "enterprise"))]
        let _ = outcome;
    }

    #[cfg(feature = "enterprise")]
    async fn report_audit(&self, code: u16, error_msg: Option<String>) {
        let Some(audit) = &self.audit else {
            return;
        };
        audit::report_http(
            self.user_id.clone(),
            self.org_id.clone(),
            self.trace_id.clone(),
            code,
            error_msg,
            audit.method.clone(),
            audit.path.clone(),
            audit.query_params.clone(),
            audit.body.clone(),
        )
        .await;
    }
}

/// A refused search request: the response to send and the reason its audit record keeps.
pub(crate) struct Refusal {
    pub(crate) response: Response,
    #[cfg(feature = "enterprise")]
    pub(crate) reason: String,
}

impl Refusal {
    pub(crate) fn error(e: infra::errors::Error, trace_id: &str) -> Self {
        Self {
            #[cfg(feature = "enterprise")]
            reason: e.to_string(),
            response: map_error_to_http_response(&e, Some(trace_id.to_string())),
        }
    }

    pub(crate) fn bad_request(message: &str) -> Self {
        Self {
            response: MetaHttpResponse::bad_request(message),
            #[cfg(feature = "enterprise")]
            reason: message.to_string(),
        }
    }

    #[cfg(feature = "enterprise")]
    pub(crate) fn refused(response: Response, reason: &str) -> Self {
        Self {
            response,
            reason: reason.to_string(),
        }
    }
}

/// What a `_search` or `_search_stream` handler changes on each result page.
pub(crate) struct PageShape {
    is_ui: bool,
    /// The UI histogram query the request was converted to, and its breakdown field.
    histogram: Option<(String, Option<String>)>,
}

impl PageShape {
    pub(crate) fn apply(&self, res: &mut SearchResponse) {
        // The default query-limit notice is not an error to a UI search.
        if self.is_ui && is_permissable_function_error(&res.function_error) {
            res.function_error.clear();
            res.is_partial = false;
        }
        if let Some((query, breakdown_field)) = &self.histogram {
            res.converted_histogram_query = Some(query.clone());
            res.histogram_breakdown_field = breakdown_field.clone();
        }
    }
}

/// A `_search` or `_search_stream` request that passed every check and is ready to run.
pub(crate) struct Prepared {
    pub(crate) input: SearchInput,
    pub(crate) shape: PageShape,
    /// The streams the SQL reads, for the field suggestions of a failed search.
    pub(crate) stream_names: Vec<String>,
}

/// Prepares, authorizes and, with `validate`, field-checks a `_search` or `_search_stream`
/// request, converting a UI histogram.
pub(crate) async fn prepare_search(
    ctx: &SearchCtx,
    mut req: Request,
    resource: StreamPermissionResourceType,
) -> Result<Prepared, Refusal> {
    let stream_names = prepare(ctx, &mut req)?;

    let histogram = if get_is_ui_histogram_from_request(&ctx.url_query) {
        let converted = convert_ui_histogram(ctx, &stream_names, &mut req).await;
        Some(converted.map_err(|e| Refusal::error(e, &ctx.trace_id))?)
    } else {
        None
    };

    let clear_cache = req.clear_cache.then_some(stream_names.as_slice());
    let query_fn = req.query.query_fn.as_deref();
    authorize(
        ctx,
        resource,
        &req.query.sql,
        query_fn.as_slice(),
        clear_cache,
    )
    .await?;

    if get_bool_from_request(&ctx.url_query, "validate") {
        for stream_name in &stream_names {
            validate_query_fields(&ctx.org_id, stream_name, ctx.stream_type, &req.query.sql)
                .await
                .map_err(|e| Refusal::error(e, &ctx.trace_id))?;
        }
    }

    let is_ui = req.search_type == Some(SearchEventType::UI);
    Ok(Prepared {
        input: ctx.search_input(req),
        shape: PageShape { is_ui, histogram },
        stream_names,
    })
}

/// Decodes `req`, applies the URL's cache flags and search type, and returns the streams it reads.
pub(crate) fn prepare(ctx: &SearchCtx, req: &mut Request) -> Result<Vec<String>, Refusal> {
    let (trace_id, url_query) = (&ctx.trace_id, &ctx.url_query);
    req.decode()
        .map_err(|e| Refusal::error(e.into(), trace_id))?;
    req.clear_cache = get_clear_cache_from_request(url_query);
    req.use_cache = get_use_cache_from_request(url_query) && !req.clear_cache;
    let stream_names =
        resolve_stream_names(&req.query.sql).map_err(|e| Refusal::error(e.into(), trace_id))?;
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
async fn convert_ui_histogram(
    ctx: &SearchCtx,
    stream_names: &[String],
    req: &mut Request,
) -> Result<(String, Option<String>), infra::errors::Error> {
    let breakdown_field = match stream_names.first() {
        Some(stream_name) => {
            resolve_histogram_breakdown_field(&ctx.org_id, stream_name, ctx.stream_type).await
        }
        None => None,
    };
    req.query.sql =
        convert_to_histogram_query(&req.query.sql, stream_names, breakdown_field.as_deref())?;
    Ok((req.query.sql.clone(), breakdown_field))
}

/// Refuses `sql` on a protected stream; OSS has no stream permissions to check beyond that.
#[cfg(not(feature = "enterprise"))]
pub(crate) async fn authorize(
    ctx: &SearchCtx,
    _resource: StreamPermissionResourceType,
    sql: &str,
    _query_fns: &[&str],
    _clear_cache: Option<&[String]>,
) -> Result<(), Refusal> {
    match super::digest_query_refusal(sql, ctx.stream_type, &ctx.trace_id) {
        Some(refusal) => Err(refusal),
        None => Ok(()),
    }
}

/// Refuses `sql` unless the license allows it and the user may read its streams as `resource`,
/// run `query_fns`, clear the cache of the `clear_cache` streams and use its cipher keys.
#[cfg(feature = "enterprise")]
pub(crate) async fn authorize(
    ctx: &SearchCtx,
    resource: StreamPermissionResourceType,
    sql: &str,
    query_fns: &[&str],
    clear_cache: Option<&[String]>,
) -> Result<(), Refusal> {
    let (org_id, user_id, stream_type) = (&ctx.org_id, &ctx.user_id, ctx.stream_type);

    if let Some(refused) = super::search_license_refusal(org_id, sql, stream_type) {
        return Err(Refusal::refused(refused, "Search refused by the license"));
    }

    if let Some(res) = super::check_sql_stream_permissions(
        sql,
        org_id,
        user_id,
        stream_type,
        resource,
        &ctx.trace_id,
    )
    .await
        && !super::security_scope_admits(
            sql,
            org_id,
            user_id,
            stream_type,
            resource,
            &ctx.url_query,
        )
        .await
    {
        return Err(Refusal::refused(res, "Unauthorized Access"));
    }

    if let Some(res) = super::check_query_fn_permissions(org_id, user_id, query_fns).await {
        return Err(Refusal::refused(res, "Unauthorized Access"));
    }

    if let Some(stream_names) = clear_cache
        && !super::can_clear_cache(org_id, user_id, stream_type, stream_names).await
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
