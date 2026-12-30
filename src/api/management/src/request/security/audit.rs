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

use axum::{
    extract::{Path, Query},
    response::Response,
};
use chrono::{Duration, Utc};
use config::{
    META_ORG_ID,
    meta::{search::Request as SearchRequest, sql::MAX_OFFSET, stream::StreamType},
    utils::time::now_micros,
};
use o2_enterprise::enterprise::{
    common::{auditor::AUDIT_STREAM, config::get_config},
    security::audit::{AuditColumns, SecurityAuditEvent, audit_count_sql, audit_sql, event},
};
use openobserve_api_common::extractors::Headers;
use openobserve_core::{auth::UserEmail, authz::unavailable::require_permission};
use search_service::input::SearchInput;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::{
    common::meta::http::HttpResponse as MetaHttpResponse,
    request::alerts::history::validate_history_range,
};

const DEFAULT_SIZE: i64 = 100;
const MAX_SIZE: i64 = 500;

#[derive(Debug, Clone, Default, Deserialize)]
pub struct SecurityAuditQuery {
    /// Start time in Unix timestamp microseconds (default: the start of data retention).
    pub start_time: Option<i64>,
    /// End time in Unix timestamp microseconds (default: now).
    pub end_time: Option<i64>,
    pub from: Option<i64>,
    pub size: Option<i64>,
    /// Also list Security requests that only read, such as sweeps and searches.
    #[serde(default)]
    pub include_reads: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct SecurityAuditResponse {
    /// False when the deployment does not record an audit trail.
    pub audit_enabled: bool,
    pub start_time: i64,
    pub end_time: i64,
    pub events: Vec<SecurityAuditEvent>,
    /// Events in the whole window, so the page can be turned on the server.
    pub total: usize,
}

#[utoipa::path(
    get,
    path = "/{org_id}/security/audit",
    context_path = "/api",
    tag = "Security",
    operation_id = "ListSecurityAudit",
    summary = "Changes to the org's Security configuration",
    description = "Who changed SIEM detections, Security source streams and cases, and when, read from the audit trail so the org's own SOC can review it; newest first",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("start_time" = Option<i64>, Query, description = "Start time in Unix timestamp microseconds (default: the start of data retention)"),
        ("end_time" = Option<i64>, Query, description = "End time in Unix timestamp microseconds (default: now)"),
        ("from" = Option<i64>, Query, description = "Offset of the first event"),
        ("size" = Option<i64>, Query, description = "Events per page (default 100, at most 500)"),
        ("include_reads" = Option<bool>, Query, description = "Also list Security requests that only read (default false)"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = SecurityAuditResponse),
        (status = 400, description = "Bad Request", content_type = "application/json"),
        (status = 403, description = "Forbidden", content_type = "application/json"),
        (status = 500, description = "Internal Server Error", content_type = "application/json"),
    ),
    extensions(
        ("x-o2-mcp" = json!({
            "enabled": true,
            "readOnlyHint": true,
            "category": "security",
            "description": "Security change log: who changed detections, Security sources, cases and intel, when, and whether it was refused; newest first, paged with `from` and `size`"
        }))
    ),
)]
pub async fn list_security_audit(
    Path(org_id): Path<String>,
    Query(query): Query<SecurityAuditQuery>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    if let Err(res) = require_permission(
        super::try_security_allowed(&org_id, &user_email.user_id, "GET").await,
        "Security audit needs the Security permission",
    ) {
        return res;
    }
    let (start_time, end_time, from, size) = match page(&query) {
        Ok(page) => page,
        Err(msg) => return MetaHttpResponse::bad_request(msg),
    };
    let response = SecurityAuditResponse {
        start_time,
        end_time,
        ..Default::default()
    };
    match search_audit(&org_id, response, from, size, query.include_reads).await {
        Ok(response) => MetaHttpResponse::json(response),
        Err(e) => {
            log::error!("Failed to read the Security audit trail: {e}");
            MetaHttpResponse::internal_error(format!(
                "Failed to read the Security audit trail: {e}"
            ))
        }
    }
}

async fn search_audit(
    org_id: &str,
    mut response: SecurityAuditResponse,
    from: i64,
    size: i64,
    include_reads: bool,
) -> Result<SecurityAuditResponse, anyhow::Error> {
    if !get_config().common.audit_enabled {
        return Ok(response);
    }
    response.audit_enabled = true;
    // The stream exists only once the first audit row is written, and a search of it errors.
    let schema = infra::schema::get(META_ORG_ID, AUDIT_STREAM, StreamType::Logs).await?;
    if schema.fields().is_empty() {
        return Ok(response);
    }
    let has = |name: &str| schema.field_with_name(name).is_ok();
    let columns = AuditColumns {
        target: has("target"),
        action: has("action"),
        schema_version: has("schema_version"),
    };
    let rows = audit_sql(AUDIT_STREAM, org_id, columns, include_reads);
    let count = audit_count_sql(AUDIT_STREAM, org_id, columns, include_reads);
    let (start, end) = (response.start_time, response.end_time);
    let (rows, count) = futures::future::try_join(
        search_meta(rows, start, end, from, size),
        search_meta(count, start, end, 0, 1),
    )
    .await?;
    response.events = rows.hits.iter().map(event).collect();
    let counted = count
        .hits
        .first()
        .and_then(|h| h.get("zo_n"))
        .and_then(|n| n.as_u64())
        .unwrap_or(0) as usize;
    response.total = counted.max(from as usize + response.events.len());
    Ok(response)
}

async fn search_meta(
    sql: String,
    start_time: i64,
    end_time: i64,
    from: i64,
    size: i64,
) -> Result<config::meta::search::Response, anyhow::Error> {
    let req = SearchRequest::new(sql, start_time, end_time)
        .with_from(from)
        .with_size(size);
    let trace_id = config::ider::generate_trace_id();
    let input = SearchInput::internal(&trace_id, META_ORG_ID, StreamType::Logs, req);
    search_service::search(input)
        .await
        .map_err(|e| anyhow::anyhow!("{e}"))
}

/// The defaulted, validated window and page of a request.
fn page(query: &SecurityAuditQuery) -> Result<(i64, i64, i64, i64), String> {
    let end_time = query.end_time.unwrap_or_else(now_micros);
    // The whole trail the deployment keeps, so a change is listed until the audit stream drops it.
    let retention_days = config::get_config().compact.data_retention_days.max(1);
    let start_time = query.start_time.unwrap_or_else(|| {
        (Utc::now() - Duration::try_days(retention_days).unwrap_or(Duration::days(7)))
            .timestamp_micros()
    });
    validate_history_range(start_time, end_time)?;
    let from = query.from.unwrap_or(0);
    if !(0..=MAX_OFFSET).contains(&from) {
        return Err(format!("from must be between 0 and {MAX_OFFSET}"));
    }
    let size = query.size.unwrap_or(DEFAULT_SIZE);
    if !(1..=MAX_SIZE).contains(&size) {
        return Err(format!("size must be between 1 and {MAX_SIZE}"));
    }
    Ok((start_time, end_time, from, size))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_page_validates_the_window_and_the_page() {
        let query =
            |start: i64, end: i64, from: Option<i64>, size: Option<i64>| SecurityAuditQuery {
                start_time: Some(start),
                end_time: Some(end),
                from,
                size,
                include_reads: false,
            };
        assert_eq!(page(&query(1, 2, None, None)), Ok((1, 2, 0, DEFAULT_SIZE)));
        assert_eq!(
            page(&query(1, 2, Some(MAX_OFFSET), Some(MAX_SIZE))),
            Ok((1, 2, MAX_OFFSET, MAX_SIZE))
        );
        assert!(page(&query(i64::MIN, 2, None, None)).is_err());
        assert!(page(&query(1, i64::MAX, None, None)).is_err());
        assert!(page(&query(2, 1, None, None)).is_err());
        // 5582056768315 is the fuzzer input that wrapped to a negative 32-bit OFFSET.
        for (from, size, param) in [
            (-1, 10, "from"),
            (MAX_OFFSET + 1, 10, "from"),
            (5_582_056_768_315, 10, "from"),
            (0, 0, "size"),
            (0, -3, "size"),
            (0, MAX_SIZE + 1, "size"),
        ] {
            let err = page(&query(1, 2, Some(from), Some(size))).unwrap_err();
            assert!(err.starts_with(param), "{from}/{size}: {err}");
        }
    }

    #[tokio::test]
    async fn test_a_caller_without_the_security_grant_is_refused() {
        let resp = list_security_audit(
            Path("org".to_string()),
            Query(SecurityAuditQuery::default()),
            Headers(UserEmail {
                user_id: format!("{}@example.com", config::ider::ksuid()),
            }),
        )
        .await;
        assert_eq!(resp.status(), axum::http::StatusCode::FORBIDDEN);
    }
}
