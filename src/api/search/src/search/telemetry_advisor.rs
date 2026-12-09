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

//! The Telemetry Advisor's two live searches, answered in the `_search_stream` format.

use axum::{
    extract::{Path, Query},
    http::HeaderMap,
    response::Response,
};
use config::meta::search::Response as SearchResponse;
#[cfg(feature = "enterprise")]
use config::{
    meta::{
        search::{Query as SearchQuery, Request, SearchEventType},
        stream::StreamType,
        telemetry_advisor::is_product_owned_stream,
    },
    utils::{
        sql::quote_identifier,
        time::{hour_micros, now_micros},
    },
};
#[cfg(feature = "enterprise")]
use futures::FutureExt;
use openobserve_api_common::extractors::Headers;
use openobserve_core::auth::UserEmail;
use serde::Deserialize;

#[cfg(feature = "enterprise")]
use crate::{
    common::meta::http::HttpResponse as MetaHttpResponse,
    search::{
        context::{self, Refusal, SearchCtx},
        search_stream::serve_stream_search,
        utils::StreamPermissionResourceType,
    },
};

/// Values of one field shown; the rest are summed into one "other" row.
pub const TOP_VALUES: usize = 20;
/// Services shown; the rest are summed into one "other" row.
pub const TOP_SERVICES: usize = 200;
/// Groups a search returns; past it the "other" row undercounts and the page says so.
const READ_CAP: usize = 10_000;
#[cfg(feature = "enterprise")]
const WINDOW_HOURS: i64 = 24;
const KEY: &str = "zo_sql_key";
const COUNT: &str = "zo_sql_num";
const ERRORS: &str = "zo_sql_errors";
/// The search's notice when it read `READ_CAP` groups and so may have left some out.
pub const CAPPED_GROUPS_MSG: &str = "more groups than the Advisor reads; the other row undercounts";

#[derive(Debug, Deserialize, utoipa::IntoParams)]
pub struct ValuesParams {
    /// The field whose values are counted.
    pub field: String,
}

#[utoipa::path(
    get,
    path = "/{org_id}/advisor/streams/{stream_type}/{stream_name}/values",
    context_path = "/api",
    tag = "Telemetry Advisor",
    operation_id = "TelemetryAdvisorFieldValues",
    summary = "Top values of one field over the last 24 hours",
    description = "Counts the rows of each value of one field of a logs stream over the last 24 hours, the 20 largest and one row holding the rest, as a Telemetry Advisor search under the caller's stream permissions. Answers in the `_search_stream` event format.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("stream_type" = String, Path, description = "logs"),
        ("stream_name" = String, Path, description = "Stream name"),
        ValuesParams,
    ),
    responses(
        (status = 200, description = "Success", content_type = "text/event-stream"),
        (status = 400, description = "Not a logs stream, or a field the stream does not have", content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden, or not an enterprise build", content_type = "application/json", body = Object),
        (status = 404, description = "Disabled, or a stream the Advisor does not show", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false})),
        ("x-o2-ratelimit" = json!({"module": "Telemetry Advisor", "operation": "get"}))
    )
)]
pub async fn advisor_field_values(
    Path((org_id, stream_type, stream_name)): Path<(String, String, String)>,
    Query(params): Query<ValuesParams>,
    Headers(user): Headers<UserEmail>,
    headers: HeaderMap,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if stream_type != StreamType::Logs.as_str() {
            return MetaHttpResponse::bad_request("value distribution is for logs streams");
        }
        let search = LiveSearch {
            org_id,
            stream_type: StreamType::Logs,
            stream_name,
            group_by: params.field,
            errors: false,
            keep: TOP_VALUES,
        };
        search.serve(user, &headers).await
    }
    #[cfg(not(feature = "enterprise"))]
    {
        drop((org_id, stream_type, stream_name, params, user, headers));
        not_enterprise()
    }
}

#[utoipa::path(
    get,
    path = "/{org_id}/advisor/traces/{stream_name}/volume",
    context_path = "/api",
    tag = "Telemetry Advisor",
    operation_id = "TelemetryAdvisorTraceVolume",
    summary = "Spans and errors by service over the last 24 hours",
    description = "Counts spans and error spans of each service of a traces stream over the last 24 hours, the 200 largest and one row holding the rest, as a Telemetry Advisor search under the caller's stream permissions. Answers in the `_search_stream` event format.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("stream_name" = String, Path, description = "Traces stream name"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "text/event-stream"),
        (status = 400, description = "A stream with no service_name", content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden, or not an enterprise build", content_type = "application/json", body = Object),
        (status = 404, description = "Disabled, or a stream the Advisor does not show", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false})),
        ("x-o2-ratelimit" = json!({"module": "Telemetry Advisor", "operation": "get"}))
    )
)]
pub async fn advisor_trace_volume(
    Path((org_id, stream_name)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
    headers: HeaderMap,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let search = LiveSearch {
            org_id,
            stream_type: StreamType::Traces,
            stream_name,
            group_by: "service_name".to_string(),
            errors: true,
            keep: TOP_SERVICES,
        };
        search.serve(user, &headers).await
    }
    #[cfg(not(feature = "enterprise"))]
    {
        drop((org_id, stream_name, user, headers));
        not_enterprise()
    }
}

/// Keeps the `keep` largest groups of a page and sums the rest into one row with a null key and
/// `other: true`, so the rows still add up to the total the search counted.
pub fn keep_top_groups(res: &mut SearchResponse, keep: usize) {
    let mut rows = std::mem::take(&mut res.hits);
    if rows.len() >= READ_CAP {
        res.is_partial = true;
        if !res.function_error.iter().any(|e| e == CAPPED_GROUPS_MSG) {
            res.function_error.push(CAPPED_GROUPS_MSG.to_string());
        }
    }
    let count = |row: &serde_json::Value, col: &str| row.get(col).and_then(|v| v.as_u64());
    rows.sort_by_key(|row| std::cmp::Reverse(count(row, COUNT)));
    let rest = rows.split_off(keep.min(rows.len()));
    if !rest.is_empty() {
        let mut other = serde_json::json!({
            KEY: null,
            COUNT: rest.iter().filter_map(|r| count(r, COUNT)).sum::<u64>(),
            "other": true,
        });
        if rest.iter().any(|r| r.get(ERRORS).is_some()) {
            other[ERRORS] = rest
                .iter()
                .filter_map(|r| count(r, ERRORS))
                .sum::<u64>()
                .into();
        }
        rows.push(other);
    }
    res.total = rows.len();
    res.hits = rows;
}

/// The GROUP BY the page runs; `errors` adds the count of error spans.
pub fn group_sql(stream: &str, column: &str, errors: bool) -> String {
    let errors = if errors {
        format!(", SUM(CASE WHEN span_status = 'ERROR' THEN 1 ELSE 0 END) AS {ERRORS}")
    } else {
        String::new()
    };
    format!(
        "SELECT {column} AS {KEY}, COUNT(*) AS {COUNT}{errors} FROM {stream} GROUP BY {KEY} ORDER BY {COUNT} DESC LIMIT {READ_CAP}"
    )
}

/// One live Advisor search: a GROUP BY over the last 24 hours of one stream.
#[cfg(feature = "enterprise")]
struct LiveSearch {
    org_id: String,
    stream_type: StreamType,
    stream_name: String,
    group_by: String,
    errors: bool,
    keep: usize,
}

#[cfg(feature = "enterprise")]
impl LiveSearch {
    async fn serve(self, user: UserEmail, headers: &HeaderMap) -> Response {
        if !o2_enterprise::enterprise::telemetry_advisor::is_enabled() {
            return MetaHttpResponse::not_found(
                "Telemetry Advisor is disabled for this deployment (O2_TELEMETRY_ADVISOR_ENABLED=false)",
            );
        }
        if is_product_owned_stream(&self.org_id, &self.stream_name) {
            return MetaHttpResponse::not_found(format!(
                "stream {}/{} not found",
                self.stream_type, self.stream_name
            ));
        }
        let span = context::http_span!(
            "/api/{org_id}/advisor/live_search",
            org_id = self.org_id.clone()
        );
        let url_query = [("type".to_string(), self.stream_type.as_str().to_string())]
            .into_iter()
            .collect();
        let org_id = self.org_id.clone();
        let ctx = match SearchCtx::from_request(org_id, user, headers, &span, url_query).await {
            Ok(ctx) => ctx,
            Err(refusal) => return refusal.response,
        };
        let req = match self.request().await {
            Ok(req) => req,
            Err(refusal) => return ctx.refuse(refusal).await,
        };
        let resource = StreamPermissionResourceType::Search;
        if let Err(refusal) = context::authorize(&ctx, resource, &req.query.sql, &[], None).await {
            return ctx.refuse(refusal).await;
        }
        let input = ctx.search_input(req);
        let keep = self.keep;
        let run = |tx| search_service::streaming::stream_search(input, tx).map(Some);
        serve_stream_search(ctx, run, span, move |res| keep_top_groups(res, keep))
    }

    /// The search, set on the server to the Advisor's type so it is not counted as use.
    async fn request(&self) -> Result<Request, Refusal> {
        let schema = infra::schema::get(&self.org_id, &self.stream_name, self.stream_type)
            .await
            .map_err(|e| Refusal::bad_request(&e.to_string()))?;
        let column = &self.group_by;
        if column == config::TIMESTAMP_COL_NAME || schema.field_with_name(column).is_err() {
            return Err(Refusal::bad_request(&format!(
                "stream {} has no field {column}",
                self.stream_name
            )));
        }
        let sql = group_sql(
            &quote_identifier(&self.stream_name),
            &quote_identifier(column),
            self.errors,
        );
        let end_time = now_micros();
        let start_time = end_time - hour_micros(WINDOW_HOURS);
        Ok(Request {
            query: SearchQuery {
                sql,
                start_time,
                end_time,
                ..Default::default()
            },
            search_type: Some(SearchEventType::TelemetryAdvisor),
            ..Default::default()
        })
    }
}

#[cfg(not(feature = "enterprise"))]
fn not_enterprise() -> Response {
    crate::common::meta::http::HttpResponse::forbidden("Telemetry Advisor is an enterprise feature")
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn page(rows: Vec<serde_json::Value>) -> SearchResponse {
        SearchResponse {
            total: rows.len(),
            hits: rows,
            ..Default::default()
        }
    }

    #[test]
    fn the_other_row_carries_what_the_cut_left_out() {
        let mut res = page(vec![
            json!({KEY: "b", COUNT: 5, ERRORS: 1}),
            json!({KEY: "a", COUNT: 9, ERRORS: 0}),
            json!({KEY: "c", COUNT: 2, ERRORS: 2}),
            json!({KEY: null, COUNT: 1, ERRORS: 0}),
        ]);
        keep_top_groups(&mut res, 2);
        let keys: Vec<_> = res.hits.iter().map(|r| r[KEY].clone()).collect();
        assert_eq!(keys, vec![json!("a"), json!("b"), json!(null)]);
        assert_eq!(res.hits[2]["other"], true);
        assert_eq!(
            (&res.hits[2][COUNT], &res.hits[2][ERRORS]),
            (&json!(3), &json!(2))
        );
        let total: u64 = res.hits.iter().map(|r| r[COUNT].as_u64().unwrap()).sum();
        assert_eq!(total, 17);
        assert!(!res.is_partial);
    }

    #[test]
    fn a_page_within_the_cut_gets_no_other_row() {
        let mut res = page(vec![json!({KEY: "a", COUNT: 3})]);
        keep_top_groups(&mut res, 20);
        assert_eq!(res.hits, vec![json!({KEY: "a", COUNT: 3})]);
        assert_eq!(res.total, 1);
    }

    #[test]
    fn a_page_at_the_read_cap_is_partial() {
        let rows = (0..READ_CAP).map(|i| json!({KEY: i, COUNT: 1})).collect();
        let mut res = page(rows);
        keep_top_groups(&mut res, TOP_SERVICES);
        assert!(res.is_partial);
        assert_eq!(res.function_error, vec![CAPPED_GROUPS_MSG.to_string()]);
        assert_eq!(res.hits.len(), TOP_SERVICES + 1);
    }

    #[test]
    fn the_group_sql_counts_errors_only_for_traces() {
        let values = group_sql("\"app\"", "\"level\"", false);
        assert_eq!(
            values,
            "SELECT \"level\" AS zo_sql_key, COUNT(*) AS zo_sql_num FROM \"app\" GROUP BY zo_sql_key ORDER BY zo_sql_num DESC LIMIT 10000"
        );
        let traces = group_sql("\"default\"", "\"service_name\"", true);
        assert!(
            traces.contains(
                "SUM(CASE WHEN span_status = 'ERROR' THEN 1 ELSE 0 END) AS zo_sql_errors"
            )
        );
    }

    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn both_routes_answer_403_without_the_enterprise_build() {
        let user = || {
            Headers(UserEmail {
                user_id: "u@acme".into(),
            })
        };
        let values = advisor_field_values(
            Path(("acme".into(), "logs".into(), "app".into())),
            Query(ValuesParams {
                field: "level".into(),
            }),
            user(),
            HeaderMap::new(),
        )
        .await;
        let volume = advisor_trace_volume(
            Path(("acme".into(), "default".into())),
            user(),
            HeaderMap::new(),
        )
        .await;
        for response in [values, volume] {
            assert_eq!(response.status(), axum::http::StatusCode::FORBIDDEN);
        }
    }
}
