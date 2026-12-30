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
    search::{MISSING_FILES_MSG, Request, Response as SearchResponse, SearchEventType},
    sql::resolve_stream_names,
    stream::StreamType,
};
use hashbrown::HashMap;
use openobserve_core::auth::UserEmail;
#[cfg(feature = "enterprise")]
use openobserve_core::authz::unavailable::require_permission;
use search::{
    sql::histogram::{convert_to_histogram_query, resolve_histogram_breakdown_field},
    utils::is_permissable_function_error,
};
use search_service::input::{CacheMode, SearchInput};

#[cfg(feature = "enterprise")]
use crate::search::utils::check_cipher_key_permissions;
use crate::{
    common::{
        meta::http::HttpResponse as MetaHttpResponse,
        utils::http::{
            get_clear_cache_from_request, get_client_search_type, get_dashboard_info_from_request,
            get_fallback_order_by_col_from_request, get_is_ui_histogram_from_request,
            get_or_create_trace_id, get_search_event_context_from_request,
            get_stream_type_from_request, get_use_cache_from_request,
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

/// Who asks, under which trace, and the URL options of a search request.
pub(crate) struct SearchCtx {
    pub(crate) org_id: String,
    pub(crate) user_id: String,
    pub(crate) trace_id: String,
    pub(crate) stream_type: StreamType,
    pub(crate) url_query: HashMap<String, String>,
    /// What the URL's `use_cache` and `clear_cache` flags ask for.
    pub(crate) cache: CacheMode,
    /// Set on a streaming request, whose handler answers before the search it audits ends.
    #[cfg(feature = "enterprise")]
    audit: Option<AuditContext>,
}

impl SearchCtx {
    /// Builds the context under the headers' trace id, refusing an org whose cloud trial ended.
    pub(crate) async fn from_request(
        org_id: String,
        user: UserEmail,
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
            cache: CacheMode::from_flags(
                get_use_cache_from_request(&url_query),
                get_clear_cache_from_request(&url_query),
            ),
            org_id,
            user_id: user.user_id,
            trace_id,
            url_query,
            #[cfg(feature = "enterprise")]
            audit: None,
        })
    }

    /// The search of `req` this request asks for, with the options its URL carries.
    pub(crate) fn search_input(&self, req: Request, cache: CacheMode) -> SearchInput {
        SearchInput::new(&self.trace_id, &self.org_id, self.stream_type, req)
            .with_cache(cache)
            .with_user_id(Some(self.user_id.as_str()))
            .with_fallback_order_by_col(get_fallback_order_by_col_from_request(&self.url_query))
            .with_dashboard_info(get_dashboard_info_from_request(&self.url_query))
    }

    /// Reads, authorizes and field-checks a search request into its search, its page shape and
    /// the streams its SQL reads, which a failed search's suggestions use.
    pub(crate) async fn check(
        &self,
        mut req: Request,
        resource: fn(Option<SearchEventType>) -> StreamPermissionResourceType,
    ) -> Result<(SearchInput, PageShape, Vec<String>), Refusal> {
        let stream_names = self.read_request(&mut req)?;

        let histogram = if get_is_ui_histogram_from_request(&self.url_query) {
            let converted = convert_ui_histogram(self, &stream_names, &mut req).await;
            Some(converted.map_err(|e| Refusal::error(e, &self.trace_id))?)
        } else {
            None
        };

        let clear_cache = (self.cache == CacheMode::Refresh).then_some(stream_names.as_slice());
        let query_fn = req.query.query_fn.as_deref();
        authorize(
            self,
            resource(req.search_type),
            &req.query.sql,
            query_fn.as_slice(),
            clear_cache,
        )
        .await?;

        if get_bool_from_request(&self.url_query, "validate") {
            for stream_name in &stream_names {
                validate_query_fields(&self.org_id, stream_name, self.stream_type, &req.query.sql)
                    .await
                    .map_err(|e| Refusal::error(e, &self.trace_id))?;
            }
        }

        let is_ui = req.search_type == Some(SearchEventType::UI);
        let shape = PageShape { is_ui, histogram };
        Ok((self.search_input(req, self.cache), shape, stream_names))
    }

    /// Decodes `req`, applies the URL's search type, and returns the streams it reads.
    pub(crate) fn read_request(&self, req: &mut Request) -> Result<Vec<String>, Refusal> {
        let (trace_id, url_query) = (&self.trace_id, &self.url_query);
        req.decode()
            .map_err(|e| Refusal::error(e.into(), trace_id))?;

        let stream_names =
            resolve_stream_names(&req.query.sql).map_err(|e| Refusal::error(e.into(), trace_id))?;
        req.search_type = get_client_search_type(req.search_type, url_query)
            .map_err(|e| Refusal::error(e.into(), trace_id))?;

        if req.search_event_context.is_none() {
            req.search_event_context = req.search_type.as_ref().and_then(|event_type| {
                get_search_event_context_from_request(event_type, url_query)
            });
        }

        Ok(stream_names)
    }

    /// Audits this request as a POST to `route` (the path after `/api/{org_id}/`) with `body`.
    #[cfg(feature = "enterprise")]
    pub(crate) fn with_audit(mut self, route: &str, body: &[u8]) -> Self {
        self.audit = Some(AuditContext {
            method: "POST".to_string(),
            path: format!("/api/{}/{route}", self.org_id),
            query_params: config::utils::audit_redact::redact_query_pairs(&self.url_query),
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
            let reason = refusal_audit_reason(&refusal.response, refusal.reason);
            self.report_audit(code, Some(reason)).await;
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
    histogram: Option<UiHistogram>,
}

impl PageShape {
    pub(crate) fn apply(&self, res: &mut SearchResponse) {
        // The default query-limit notice is not an error to a UI search. A cut result can miss
        // files too, and then one error holds both texts.
        let misses_files = |error: &String| error.contains(MISSING_FILES_MSG);
        if self.is_ui
            && is_permissable_function_error(&res.function_error)
            && !res.function_error.iter().any(misses_files)
        {
            res.function_error.clear();
            res.is_partial = false;
        }
        if let Some(histogram) = &self.histogram {
            res.converted_histogram_query = Some(histogram.query.clone());
            res.histogram_breakdown_field = histogram.breakdown_field.clone();
        }
    }
}

/// The histogram query a UI histogram request was converted to.
struct UiHistogram {
    query: String,
    breakdown_field: Option<String>,
}

/// Rewrites a UI histogram request into its histogram query.
async fn convert_ui_histogram(
    ctx: &SearchCtx,
    stream_names: &[String],
    req: &mut Request,
) -> Result<UiHistogram, infra::errors::Error> {
    let breakdown_field = match stream_names.first() {
        Some(stream_name) => {
            resolve_histogram_breakdown_field(&ctx.org_id, stream_name, ctx.stream_type).await
        }
        None => None,
    };

    req.query.sql =
        convert_to_histogram_query(&req.query.sql, stream_names, breakdown_field.as_deref())?;
    Ok(UiHistogram {
        query: req.query.sql.clone(),
        breakdown_field,
    })
}

/// Only stream routes set `audit`, and the generic auditor skips them: an outage's only row.
#[cfg(any(feature = "enterprise", test))]
fn refusal_audit_reason(response: &Response, reason: String) -> String {
    if super::is_authz_outage(response) {
        "authz_unavailable".to_string()
    } else {
        reason
    }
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

    // Before the permission check, whose refusal a security scope can waive.
    if let Some(refusal) = super::digest_query_refusal(sql, stream_type, &ctx.trace_id) {
        return Err(refusal);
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
    {
        match super::security_scope_admits(
            sql,
            org_id,
            user_id,
            stream_type,
            resource,
            &ctx.url_query,
        )
        .await
        {
            Ok(true) => {}
            Ok(false) => return Err(Refusal::refused(res, "Unauthorized Access")),
            Err(outage) => return Err(Refusal::refused(outage, "Unauthorized Access")),
        }
    }

    if let Some(res) = super::check_query_fn_permissions(org_id, user_id, query_fns).await {
        return Err(Refusal::refused(res, "Unauthorized Access"));
    }

    if let Some(stream_names) = clear_cache
        && let Err(res) = require_permission(
            super::can_clear_cache(org_id, user_id, stream_type, stream_names).await,
            "Unauthorized Access",
        )
    {
        return Err(Refusal::refused(
            res,
            "Unauthorized to clear cache - requires stream edit permission",
        ));
    }

    if let Some(res) = check_cipher_key_permissions(org_id, user_id, sql).await {
        return Err(Refusal::refused(res, "Unauthorized Access to key"));
    }

    Ok(())
}

// Enterprise `authorize` checks real grants, which the test account has none of.
#[cfg(all(test, not(feature = "enterprise")))]
mod tests {
    use std::sync::Mutex;

    use axum::http::HeaderMap;
    use config::meta::search::{
        CAPPED_RESULTS_MSG, MISSING_FILES_MSG, Request, Response, SearchEventType,
    };
    use hashbrown::HashMap;
    use openobserve_core::auth::UserEmail;

    use super::{PageShape, SearchCtx};
    use crate::search::utils::StreamPermissionResourceType;

    static SEEN: Mutex<Option<Option<SearchEventType>>> = Mutex::new(None);

    fn record(search_type: Option<SearchEventType>) -> StreamPermissionResourceType {
        *SEEN.lock().unwrap() = Some(search_type);
        StreamPermissionResourceType::Search
    }

    #[tokio::test]
    async fn the_grant_follows_the_search_type_the_url_sets() {
        let url_query = HashMap::from([("search_type".to_string(), "insights".to_string())]);
        let user = UserEmail {
            user_id: "user@example.com".to_string(),
        };
        let span = tracing::Span::none();
        let ctx =
            SearchCtx::from_request("org".to_string(), user, &HeaderMap::new(), &span, url_query)
                .await
                .ok()
                .unwrap();
        let mut req = Request::default();
        req.query.sql = "SELECT * FROM logs".to_string();

        assert!(ctx.check(req, record).await.is_ok());
        assert_eq!(*SEEN.lock().unwrap(), Some(Some(SearchEventType::Insights)));
    }

    #[test]
    fn a_cut_result_that_misses_files_stays_partial_in_the_ui() {
        let shape = PageShape {
            is_ui: true,
            histogram: None,
        };
        let cases = [
            (CAPPED_RESULTS_MSG.to_string(), false),
            (MISSING_FILES_MSG.to_string(), true),
            (format!("{MISSING_FILES_MSG}\n{CAPPED_RESULTS_MSG}"), true),
        ];
        for (error, partial) in cases {
            let mut res = Response::default();
            res.set_partial(true, error.clone());
            shape.apply(&mut res);
            assert_eq!(
                (res.is_partial, res.function_error.is_empty()),
                (partial, !partial),
                "{error}"
            );
        }
    }

    #[test]
    fn a_refused_stream_search_audits_an_outage_as_authz_unavailable() {
        use openobserve_core::authz::unavailable::{UnavailableReason, authz_unavailable_response};

        use crate::common::meta::http::HttpResponse;

        let reason = || "Unauthorized Access".to_string();
        let outage = authz_unavailable_response(UnavailableReason::Timeout.into());
        assert_eq!(
            super::refusal_audit_reason(&outage, reason()),
            "authz_unavailable"
        );
        let denied = HttpResponse::forbidden("Unauthorized Access");
        assert_eq!(super::refusal_audit_reason(&denied, reason()), reason());
    }
}
