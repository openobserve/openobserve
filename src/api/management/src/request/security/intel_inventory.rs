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
    Json,
    extract::{Path, Query},
    response::{IntoResponse, Response},
};
use config::meta::{
    enrichment_table::EnrichmentTableUrlJob,
    search::{Request as SearchRequest, Response as SearchResponse},
    stream::StreamType,
};
use o2_enterprise::enterprise::security::intel::is_intel_list;
use openobserve_api_common::extractors::Headers;
use openobserve_core::{auth::UserEmail, authz::unavailable::require_permission};
use search_service::input::SearchInput;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use super::try_security_allowed;
use crate::common::meta::http::HttpResponse as MetaHttpResponse;

const REFUSAL: &str = "Threat-intel lists need the Security read permission (security GET)";
/// Most rows one page of a list returns.
const MAX_PAGE: usize = 500;
/// Longest indicator filter accepted.
const MAX_FILTER_CHARS: usize = 256;
/// Where a list keeps its indicator, in the order the Intel page looks for it.
const INDICATOR_COLUMNS: [&str; 3] = ["indicator", "ioc", "value"];
/// Microseconds; enrichment rows carry their upload time, so the window must span every upload.
const READ_START_US: i64 = 1_000_000;

#[derive(Debug, Serialize, ToSchema)]
pub struct IntelListsResponse {
    pub lists: Vec<IntelList>,
}

/// One threat-intel list as the Intel page lists it; its rows are read through search.
#[derive(Debug, PartialEq, Serialize, ToSchema)]
pub struct IntelList {
    pub name: String,
    /// Rows by stream stats, which lag an upload briefly.
    pub docs: i64,
    /// Microseconds; `None` when the stream does not record it.
    pub created_at: Option<i64>,
    /// The latest feed job, when the list is fed from a URL; the URL itself is never returned.
    pub feed: Option<IntelFeed>,
    /// The feed jobs could not be read, so the list may be a feed and must not be hand-edited.
    pub feed_unknown: bool,
}

#[derive(Debug, PartialEq, Serialize, ToSchema)]
pub struct IntelFeed {
    pub status: String,
    pub error: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
pub struct IndicatorsQuery {
    #[serde(default)]
    pub offset: usize,
    pub limit: Option<usize>,
    /// Case-insensitive substring of the indicator value.
    pub q: Option<String>,
}

#[derive(Debug, PartialEq, Serialize, ToSchema)]
pub struct IndicatorsPage {
    /// Rows matching the filter, across all pages.
    pub total: u64,
    #[schema(value_type = Vec<Object>)]
    pub rows: Vec<serde_json::Value>,
    /// The list's content version; pages that differ in it were read from different contents.
    pub version: i64,
}

/// The two searches one page needs: its rows and the count of every matching row.
#[derive(Debug, PartialEq)]
struct PageSql {
    rows: String,
    count: String,
}

/// Lists the threat-intel lists for Security readers, without the enrichment-table grant.
#[utoipa::path(
    get,
    path = "/{org_id}/security/intel/lists",
    context_path = "/api",
    tag = "Security",
    operation_id = "ListSecurityIntelLists",
    summary = "The org's threat-intel lists",
    description = "Every threat-intel list with its row count, creation time and the state of its URL feed; the feed URL is never returned",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = IntelListsResponse),
        (status = 403, description = "Forbidden", content_type = "application/json"),
        (status = 500, description = "Internal Server Error", content_type = "application/json"),
    ),
    extensions(
        ("x-o2-mcp" = json!({
            "enabled": true,
            "readOnlyHint": true,
            "category": "security",
            "description": "List the org's threat-intel (IOC) lists with their size and feed state; read one with ListSecurityIntelIndicators",
            "summary_fields": ["name", "docs", "created_at", "feed.status", "feed_unknown"]
        }))
    ),
)]
pub async fn list_intel_lists(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    if let Err(denied) = require_permission(
        try_security_allowed(&org_id, &user_email.user_id, "GET").await,
        REFUSAL,
    ) {
        return denied;
    }
    let streams =
        match stream::try_get_streams(&org_id, Some(StreamType::EnrichmentTables), false, None)
            .await
        {
            Ok(streams) => streams,
            Err(e) => {
                log::error!("[SECURITY] listing the intel lists of {org_id}: {e}");
                return MetaHttpResponse::internal_error("Failed to list the threat-intel lists");
            }
        };
    let jobs = match db::enrichment_table::list_url_jobs(&org_id).await {
        Ok(jobs) => Some(jobs),
        Err(e) => {
            log::warn!("[SECURITY] reading the intel feeds of {org_id}: {e}");
            None
        }
    };
    let tables = streams
        .iter()
        .map(|s| (s.name.as_str(), s.stats.doc_num, s.stats.created_at));
    Json(IntelListsResponse {
        lists: inventory(tables, jobs.as_deref()),
    })
    .into_response()
}

/// One page of a threat-intel list's rows for Security readers, read through search.
#[utoipa::path(
    get,
    path = "/{org_id}/security/intel/lists/{table}/indicators",
    context_path = "/api",
    tag = "Security",
    operation_id = "ListSecurityIntelIndicators",
    summary = "One page of a threat-intel list's indicators",
    description = "Rows of one threat-intel list, optionally filtered by a case-insensitive substring of the indicator, with the count of every matching row",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("table" = String, Path, description = "Threat-intel list name"),
        ("offset" = Option<usize>, Query, description = "Rows to skip (default 0)"),
        ("limit" = Option<usize>, Query, description = "Rows per page, 1 to 500 (default 500)"),
        ("q" = Option<String>, Query, description = "Case-insensitive substring of the indicator, at most 256 characters"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = IndicatorsPage),
        (status = 400, description = "Bad Request", content_type = "application/json"),
        (status = 403, description = "Forbidden", content_type = "application/json"),
        (status = 404, description = "No such threat-intel list", content_type = "application/json"),
        (status = 503, description = "The list could only be read in part", content_type = "application/json"),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true, "category": "security", "description": "One page of a threat-intel list's indicators, filterable by substring `q`; page with `offset` and `limit` (at most 500, ask for 100 or fewer)"}))
    ),
)]
pub async fn list_intel_indicators(
    Path((org_id, table)): Path<(String, String)>,
    Query(query): Query<IndicatorsQuery>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    let user_id = user_email.user_id;
    if let Err(denied) = require_permission(
        try_security_allowed(&org_id, &user_id, "GET").await,
        REFUSAL,
    ) {
        return denied;
    }
    if !is_intel_list(&table) {
        return MetaHttpResponse::not_found(format!("No threat-intel list {table}"));
    }
    let filter = query.q.as_deref().map(str::trim).filter(|q| !q.is_empty());
    if filter.is_some_and(|q| q.chars().count() > MAX_FILTER_CHARS) {
        return MetaHttpResponse::bad_request(format!(
            "The filter cannot exceed {MAX_FILTER_CHARS} characters"
        ));
    }
    let columns: Vec<String> =
        match infra::schema::get(&org_id, &table, StreamType::EnrichmentTables).await {
            Ok(schema) => schema
                .fields()
                .iter()
                .map(|f| f.name().to_string())
                .collect(),
            Err(e) => return MetaHttpResponse::internal_error(e),
        };
    if columns.is_empty() {
        // A feed listed before its first import landed has no row yet, so nothing is searched.
        return match db::enrichment_table::get_url_jobs_for_table(&org_id, &table).await {
            Ok(jobs) if !jobs.is_empty() => Json(IndicatorsPage {
                total: 0,
                rows: vec![],
                version: 0,
            })
            .into_response(),
            Ok(_) => MetaHttpResponse::not_found(format!("No threat-intel list {table}")),
            Err(e) => MetaHttpResponse::internal_error(e),
        };
    }
    if let Err(e) = search_service::gate::check_org_search_allowed(&org_id) {
        return MetaHttpResponse::too_many_requests(e.to_string());
    }
    let version = match list_version(&org_id, &table).await {
        Ok(version) => version,
        Err(res) => return res,
    };
    let Some(sql) = page_sql(&table, &columns, filter) else {
        return Json(IndicatorsPage {
            total: 0,
            rows: vec![],
            version,
        })
        .into_response();
    };
    let limit = query.limit.unwrap_or(MAX_PAGE).clamp(1, MAX_PAGE);
    let end = chrono::Utc::now().timestamp_micros() + 3_600_000_000;
    let rows = SearchRequest::new(sql.rows, READ_START_US, end)
        .with_from(i64::try_from(query.offset).unwrap_or(i64::MAX))
        .with_size(limit as i64);
    let count = SearchRequest::new(sql.count, READ_START_US, end).with_size(1);
    let (rows, count) = match tokio::try_join!(
        run_search(&org_id, &user_id, rows),
        run_search(&org_id, &user_id, count)
    ) {
        Ok(answers) => answers,
        Err(e) => {
            log::warn!("[SECURITY] reading intel list {org_id}/{table}: {e}");
            return MetaHttpResponse::internal_error(format!("Failed to read {table}"));
        }
    };
    if rows.is_partial || count.is_partial {
        return MetaHttpResponse::service_unavailable(format!(
            "{table} could only be read in part; retry"
        ));
    }
    // A write between the two reads may have changed the rows this page saw.
    match list_version(&org_id, &table).await {
        Ok(after) if after == version => {}
        Ok(_) => {
            return MetaHttpResponse::service_unavailable(format!(
                "{table} changed while it was read; retry"
            ));
        }
        Err(res) => return res,
    }
    Json(IndicatorsPage {
        total: count_of(&count),
        rows: rows.hits,
        version,
    })
    .into_response()
}

/// The list's content version, which every row write and published cutoff changes.
async fn list_version(org_id: &str, table: &str) -> Result<i64, Response> {
    infra::table::enrichment_tables::content_version(org_id, table)
        .await
        .map_err(|e| {
            log::warn!("[SECURITY] versioning intel list {org_id}/{table}: {e}");
            MetaHttpResponse::service_unavailable(format!("{table} could not be read; retry"))
        })
}

/// The intel lists among `tables` (name, rows, created at) and feeds not yet imported, with jobs.
fn inventory<'a>(
    tables: impl Iterator<Item = (&'a str, i64, i64)>,
    jobs: Option<&[EnrichmentTableUrlJob]>,
) -> Vec<IntelList> {
    let mut lists: Vec<IntelList> = tables
        .filter(|(name, ..)| is_intel_list(name))
        .map(|(name, docs, created_at)| IntelList {
            name: name.to_string(),
            docs,
            created_at: (created_at > 0).then_some(created_at),
            feed: jobs.and_then(|jobs| latest_feed(jobs, name)),
            feed_unknown: jobs.is_none(),
        })
        .collect();
    let mut pending: Vec<&str> = jobs
        .unwrap_or_default()
        .iter()
        .map(|job| job.table_name.as_str())
        .filter(|name| is_intel_list(name) && !lists.iter().any(|l| l.name == *name))
        .collect();
    pending.sort_unstable();
    pending.dedup();
    lists.extend(pending.into_iter().map(|name| IntelList {
        name: name.to_string(),
        docs: 0,
        created_at: None,
        feed: jobs.and_then(|jobs| latest_feed(jobs, name)),
        feed_unknown: false,
    }));
    lists.sort_by(|a, b| a.name.cmp(&b.name));
    lists
}

fn latest_feed(jobs: &[EnrichmentTableUrlJob], table: &str) -> Option<IntelFeed> {
    let job = jobs
        .iter()
        .filter(|job| job.table_name == table)
        .max_by_key(|job| job.updated_at)?;
    Some(IntelFeed {
        status: serde_json::to_value(&job.status)
            .ok()
            .and_then(|status| status.as_str().map(str::to_string))
            .unwrap_or_default(),
        error: job.error_message.clone(),
    })
}

/// The page and count SQL on each row's indicator cell; `None` when a filter has none to match.
fn page_sql(table: &str, columns: &[String], filter: Option<&str>) -> Option<PageSql> {
    let cell = indicator_cell(columns);
    let filter = match (filter, &cell) {
        (None, _) => String::new(),
        (Some(_), None) => return None,
        (Some(q), Some(cell)) => format!(
            " WHERE strpos(lower({cell}), {}) > 0",
            config::utils::sql::quote_sql_string(&q.to_lowercase())
        ),
    };
    // Every column breaks ties, so a page boundary splits only rows that are wholly identical.
    let mut sorted: Vec<&String> = columns.iter().collect();
    sorted.sort();
    let order: Vec<String> = cell
        .into_iter()
        .chain(sorted.into_iter().map(|c| quoted(c)))
        .collect();
    let order = if order.is_empty() {
        String::new()
    } else {
        format!(" ORDER BY {}", order.join(", "))
    };
    let from = quoted(table);
    Some(PageSql {
        rows: format!("SELECT * FROM {from}{filter}{order}"),
        count: format!("SELECT COUNT(*) AS zo_n FROM {from}{filter}"),
    })
}

/// A row's indicator as the Intel page reads it: the first of its indicator columns not null.
fn indicator_cell(columns: &[String]) -> Option<String> {
    let cells: Vec<String> = INDICATOR_COLUMNS
        .iter()
        .filter(|c| columns.iter().any(|have| have == *c))
        .map(|c| format!("CAST({} AS VARCHAR)", quoted(c)))
        .collect();
    match cells.len() {
        0 => None,
        1 => cells.into_iter().next(),
        _ => Some(format!("COALESCE({})", cells.join(", "))),
    }
}

fn quoted(identifier: &str) -> String {
    format!("\"{}\"", identifier.replace('"', "\"\""))
}

fn count_of(count: &SearchResponse) -> u64 {
    count
        .hits
        .first()
        .and_then(|hit| hit.get("zo_n"))
        .and_then(serde_json::Value::as_u64)
        .unwrap_or_default()
}

async fn run_search(
    org_id: &str,
    user_id: &str,
    req: SearchRequest,
) -> Result<SearchResponse, infra::errors::Error> {
    let trace_id = config::ider::generate_trace_id();
    let input = SearchInput::internal(&trace_id, org_id, StreamType::EnrichmentTables, req)
        .with_user_id(Some(user_id));
    search_service::search(input).await
}

#[cfg(test)]
mod tests {
    use axum::{body::to_bytes, http::StatusCode};
    use config::meta::enrichment_table::EnrichmentTableStatus;

    use super::*;

    fn job(table: &str, status: EnrichmentTableStatus, updated_at: i64) -> EnrichmentTableUrlJob {
        let mut job = EnrichmentTableUrlJob::new(
            "org".to_string(),
            table.to_string(),
            "https://user:secret@feeds.example/ioc.csv".to_string(),
            false,
        );
        job.status = status;
        job.updated_at = updated_at;
        job
    }

    #[test]
    fn test_only_intel_lists_are_listed_with_their_counts() {
        let tables = [
            ("geoip", 9, 1),
            ("ioc_manual", 3, 7),
            ("Threat_Intel_tor", 0, 0),
        ];
        let lists = inventory(tables.into_iter(), Some(&[]));
        assert_eq!(
            lists,
            vec![
                IntelList {
                    name: "Threat_Intel_tor".to_string(),
                    docs: 0,
                    created_at: None,
                    feed: None,
                    feed_unknown: false,
                },
                IntelList {
                    name: "ioc_manual".to_string(),
                    docs: 3,
                    created_at: Some(7),
                    feed: None,
                    feed_unknown: false,
                },
            ]
        );
    }

    #[test]
    fn test_a_feed_shows_its_latest_job_and_never_its_url() {
        let jobs = [
            job("ioc_feed", EnrichmentTableStatus::Completed, 1),
            job("ioc_feed", EnrichmentTableStatus::Failed, 2),
            job("geoip", EnrichmentTableStatus::Completed, 3),
        ];
        let lists = inventory([("ioc_feed", 5, 1)].into_iter(), Some(&jobs));
        assert_eq!(
            lists[0].feed,
            Some(IntelFeed {
                status: "failed".to_string(),
                error: None
            })
        );
        let body = serde_json::to_string(&lists).unwrap();
        assert!(
            !body.contains("secret") && !body.contains("feeds.example"),
            "{body}"
        );
    }

    #[test]
    fn test_a_feed_whose_first_import_failed_is_listed_with_its_status() {
        let jobs = [
            job("ioc_new_feed", EnrichmentTableStatus::Failed, 2),
            job("geoip_feed", EnrichmentTableStatus::Failed, 2),
            job("ioc_feed", EnrichmentTableStatus::Completed, 1),
        ];
        let lists = inventory([("ioc_feed", 5, 1)].into_iter(), Some(&jobs));
        let names: Vec<&str> = lists.iter().map(|l| l.name.as_str()).collect();
        assert_eq!(names, ["ioc_feed", "ioc_new_feed"]);
        assert_eq!(
            lists[1],
            IntelList {
                name: "ioc_new_feed".to_string(),
                docs: 0,
                created_at: None,
                feed: Some(IntelFeed {
                    status: "failed".to_string(),
                    error: None
                }),
                feed_unknown: false,
            }
        );
    }

    #[test]
    fn test_unreadable_feed_jobs_mark_every_list_unknown() {
        let lists = inventory([("ioc_a", 1, 1), ("ioc_b", 1, 1)].into_iter(), None);
        assert!(lists.iter().all(|l| l.feed_unknown && l.feed.is_none()));
    }

    fn columns(names: &[&str]) -> Vec<String> {
        names.iter().map(|n| n.to_string()).collect()
    }

    #[test]
    fn test_a_page_orders_and_filters_on_the_indicator_column() {
        let sql = page_sql("ioc_bad", &columns(&["_timestamp", "ioc", "value"]), None).unwrap();
        let cell = r#"COALESCE(CAST("ioc" AS VARCHAR), CAST("value" AS VARCHAR))"#;
        assert_eq!(
            sql.rows,
            format!(r#"SELECT * FROM "ioc_bad" ORDER BY {cell}, "_timestamp", "ioc", "value""#)
        );
        assert_eq!(sql.count, r#"SELECT COUNT(*) AS zo_n FROM "ioc_bad""#);

        let sql = page_sql("ioc_bad", &columns(&["indicator"]), Some("Evil.COM")).unwrap();
        let filter = r#" WHERE strpos(lower(CAST("indicator" AS VARCHAR)), 'evil.com') > 0"#;
        assert_eq!(
            sql.rows,
            format!(
                r#"SELECT * FROM "ioc_bad"{filter} ORDER BY CAST("indicator" AS VARCHAR), "indicator""#
            )
        );
        assert_eq!(
            sql.count,
            format!(r#"SELECT COUNT(*) AS zo_n FROM "ioc_bad"{filter}"#)
        );
    }

    #[test]
    fn test_the_filter_reads_the_cell_the_page_shows_when_the_first_column_is_empty() {
        let sql = page_sql(
            "ioc_mixed",
            &columns(&["ioc", "indicator", "source"]),
            Some("x"),
        )
        .unwrap();
        let cell = r#"COALESCE(CAST("indicator" AS VARCHAR), CAST("ioc" AS VARCHAR))"#;
        assert!(
            sql.rows
                .contains(&format!("WHERE strpos(lower({cell}), 'x') > 0")),
            "{}",
            sql.rows
        );
        assert!(sql.count.contains(cell), "{}", sql.count);
    }

    #[test]
    fn test_rows_tied_on_the_indicator_are_ordered_by_every_column() {
        let sql = page_sql(
            "ioc_t",
            &columns(&["source", "indicator", "_timestamp"]),
            None,
        )
        .unwrap();
        assert!(
            sql.rows.ends_with(
                r#"ORDER BY CAST("indicator" AS VARCHAR), "_timestamp", "indicator", "source""#
            ),
            "{}",
            sql.rows
        );
        let plain = page_sql("ioc_x", &columns(&["name", "city"]), None).unwrap();
        assert_eq!(
            plain.rows,
            r#"SELECT * FROM "ioc_x" ORDER BY "city", "name""#
        );
    }

    #[test]
    fn test_a_filter_cannot_break_out_of_its_literal_or_the_table_name() {
        let sql = page_sql("ioc_\"x", &columns(&["indicator"]), Some("a') OR 1=1 --")).unwrap();
        assert!(
            sql.rows.starts_with(r#"SELECT * FROM "ioc_""x" WHERE"#),
            "{}",
            sql.rows
        );
        assert!(sql.rows.contains(r#"'a'') or 1=1 --'"#), "{}", sql.rows);
        let escaped = page_sql("ioc_x", &columns(&["indicator"]), Some(r"\' OR 1=1 --")).unwrap();
        assert!(
            escaped
                .rows
                .contains(&config::utils::sql::quote_sql_string(r"\' or 1=1 --")),
            "{}",
            escaped.rows
        );
    }

    #[test]
    fn test_a_filter_on_a_list_without_an_indicator_column_is_an_empty_page() {
        assert_eq!(page_sql("ioc_x", &columns(&["name"]), Some("a")), None);
        let sql = page_sql("ioc_x", &columns(&["name"]), None).unwrap();
        assert_eq!(sql.rows, r#"SELECT * FROM "ioc_x" ORDER BY "name""#);
    }

    #[test]
    fn test_the_count_reads_its_one_row() {
        let mut count = SearchResponse::default();
        assert_eq!(count_of(&count), 0);
        count.hits = vec![serde_json::json!({"zo_n": 1234})];
        assert_eq!(count_of(&count), 1234);
    }

    #[tokio::test]
    async fn test_a_page_needs_security_read_and_an_intel_list() {
        let page = |user_id: &str, table: &str| {
            list_intel_indicators(
                Path(("org".to_string(), table.to_string())),
                Query(IndicatorsQuery::default()),
                Headers(UserEmail {
                    user_id: user_id.to_string(),
                }),
            )
        };
        let member = format!("{}@example.com", config::ider::ksuid());
        super::super::tests::grant(&member, &[]);
        assert_eq!(
            page(&member, "ioc_bad").await.status(),
            StatusCode::FORBIDDEN
        );
        let viewer = format!("{}@example.com", config::ider::ksuid());
        super::super::tests::grant(&viewer, &["GET"]);
        assert_eq!(page(&viewer, "geoip").await.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn test_listing_needs_security_read() {
        let viewer = format!("{}@example.com", config::ider::ksuid());
        super::super::tests::grant(&viewer, &[]);
        let refused = list_intel_lists(
            Path("org".to_string()),
            Headers(UserEmail { user_id: viewer }),
        )
        .await;
        assert_eq!(refused.status(), StatusCode::FORBIDDEN);
        let body = to_bytes(refused.into_body(), usize::MAX).await.unwrap();
        let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(body["message"], REFUSAL);
    }
}
