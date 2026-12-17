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

use std::str::FromStr;

use arrow_schema::Schema;
use axum::{
    extract::{Path, Query},
    response::Response,
};
use chrono::{Duration, Utc};
use config::{
    meta::{
        search::Request as SearchRequest,
        self_reporting::usage::{TRIGGERS_STREAM, TriggerDataType, normalize_outcome},
        stream::StreamType,
    },
    utils::{
        sql::{quote_like_pattern, quote_sql_string},
        time::now_micros,
    },
};
use openobserve_api_common::extractors::Headers;
use openobserve_core::{
    alerts::alert::get_by_id,
    auth::UserEmail,
    authz::unavailable::{authz_unavailable_response, search_unavailable},
    self_reporting::triggers_schema::{self as trigger_stream, HISTORY_COLUMNS},
};
use search_service::{input::SearchInput, query_range::get_settings_max_query_range};
use serde::{Deserialize, Serialize};
use svix_ksuid::Ksuid;
use tracing::{Instrument, Span};
use utoipa::ToSchema;

use crate::common::{
    meta::http::HttpResponse as MetaHttpResponse, utils::http::get_or_create_trace_id,
};

/// Most ids one request may name; keeps the generated predicate bounded.
const MAX_ALERT_IDS: usize = 500;
/// Longer id lists become one regex, since each leading-wildcard LIKE is a separate scan.
const LIKE_PREDICATE_MAX_IDS: usize = 20;

/// Latest accepted end time (9999-12-31); search adds offsets to it and overflows near `i64::MAX`.
const MAX_END_TIME_MICROS: i64 = 253_402_300_799_999_999;

/// Read after [HISTORY_COLUMNS], each only once the stream has it.
const ALERT_HISTORY_COLUMNS: [&str; 20] = [
    "level",
    "actual_value",
    "threshold_value",
    "threshold_operator",
    "group_label",
    "value_is_lower_bound",
    "delay_in_secs",
    "evaluation_took_in_secs",
    "source_node",
    "query_took",
    "error",
    "severity",
    "downtime_id",
    "acked_by",
    "ack_action",
    "ack_source",
    "taken_over_from",
    "repeat_suppressed",
    "suppressed_by",
    "success_response",
];

/// A webhook can answer with a body of any size, and the list returns up to 1000 rows.
const SUCCESS_RESPONSE_MAX_CHARS: usize = 500;

/// The anomaly reads' run detail columns, each read only once the stream has it.
const ANOMALY_COLUMNS: [&str; 3] = ["evaluation_took_in_secs", "error", "success_response"];

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AlertHistoryQuery {
    /// Filter by specific alert name
    pub alert_id: Option<Ksuid>,
    /// Comma-separated alert ids; rows of any of them (ignored when `alert_id` is set).
    pub alert_ids: Option<String>,
    /// Comma-separated run outcomes (`firing`, `normal`, `error`, ...), legacy values included.
    pub outcome: Option<String>,
    /// Only the org's SIEM detections, resolved server-side (ignored when ids are given).
    #[cfg(feature = "enterprise")]
    pub siem: Option<bool>,
    /// Filter by anomaly detection config ID (mutually exclusive with alert_id).
    /// When set, queries the _anomalies stream instead of the triggers stream.
    pub anomaly_id: Option<String>,
    /// Start time in Unix timestamp microseconds
    pub start_time: Option<i64>,
    /// End time in Unix timestamp microseconds
    pub end_time: Option<i64>,
    /// Pagination offset
    pub from: Option<i64>,
    /// Number of results to return
    pub size: Option<i64>,
    /// Field to sort by (timestamp, alert_name, status, is_realtime, is_silenced, start_time,
    /// end_time, duration, retries, delay_in_secs, evaluation_took_in_secs, source_node,
    /// query_took)
    pub sort_by: Option<String>,
    /// Sort order (asc or desc, default: desc)
    pub sort_order: Option<String>,
    /// Only runs this downtime suppressed; also reads synthetics and anomaly runs.
    pub downtime_id: Option<String>,
    /// Filter by run outcome, for example `suppressed`.
    pub status: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct AlertHistoryEntry {
    pub timestamp: i64,
    pub alert_name: String,
    /// The alert's id from the trigger key; names are not unique and change on rename.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alert_id: Option<String>,
    pub org: String,
    pub status: String,
    pub is_realtime: bool,
    pub is_silenced: bool,
    pub start_time: i64,
    pub end_time: i64,
    pub retries: i32,
    pub error: Option<String>,
    pub success_response: Option<String>,
    pub is_partial: Option<bool>,
    pub delay_in_secs: Option<i64>,
    pub evaluation_took_in_secs: Option<f64>,
    pub source_node: Option<String>,
    pub query_took: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub grouped: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group_size: Option<i32>,
    /// Number of anomalies found in this evaluation run (anomaly detection only).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub anomaly_count: Option<i32>,
    // ── Value context (T-9/T-10, alerts_2.md §7.5) ──────────────────────────
    // Absent on rows written before these fields existed; the UI renders "—".
    /// Severity of the matched threshold: "ok" | "warning" | "critical".
    #[serde(skip_serializing_if = "Option::is_none")]
    pub level: Option<String>,
    /// SIEM detections only: the rule's Sigma level ("informational" to "critical").
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub severity: Option<String>,
    /// The value that was compared (row count, or the aggregate).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actual_value: Option<f64>,
    /// The threshold that matched. Absent on `normal` rows — T-10 renders
    /// those as actual value + Ok, with no threshold.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub threshold_value: Option<f64>,
    /// Operator, so the row reads standalone ("112 >= 100").
    #[serde(skip_serializing_if = "Option::is_none")]
    pub threshold_operator: Option<String>,
    /// Which group/series produced `actual_value` ("host=b,region=eu");
    /// absent for count alerts and pre-change rows.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group_label: Option<String>,
    /// True when `actual_value` is a LOWER BOUND (legacy capped count fetch,
    /// §7.5) — the UI renders "≥ N". Absent = exact.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value_is_lower_bound: Option<bool>,
    /// The downtime that suppressed this run.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub downtime_id: Option<String>,
    /// Whose ack withheld this run's send, or who acted on an `ack_event` row.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub acked_by: Option<String>,
    /// `ack`, `unack` or `take_over`, on `ack_event` rows.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ack_action: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ack_source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub taken_over_from: Option<String>,
    /// `suppress_repeats` withheld this run because it repeated the last delivered state.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub repeat_suppressed: Option<bool>,
    /// JSON text of the record the alert's suppression rule left when it withheld this run.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub suppressed_by: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct AlertHistoryResponse {
    pub total: usize,
    pub from: i64,
    pub size: i64,
    pub hits: Vec<AlertHistoryEntry>,
}

/// GetAlertHistory
///
/// # Security Note
/// The `user_id` header used by the `UserEmail` extractor is set by the authentication
/// middleware after validating the user's credentials (token/session/basic auth).
/// See `src/handler/http/auth/validator.rs::validator()` for the middleware implementation.
/// This prevents header forgery attacks as the header is populated server-side after
/// authentication.
#[utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/history",
    context_path = "/api",
    tag = "Alerts",
    operation_id = "GetAlertHistory",
    summary = "Get alert execution history",
    description = "Retrieves the execution history of alerts for the organization. This endpoint queries the organization's own triggers stream to provide details about when alerts were triggered, their status, and execution details.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("alert_id" = Option<String>, Query, description = "Filter by specific alert id"),
        ("alert_ids" = Option<String>, Query, description = "Comma-separated alert ids to include, at most 500; ignored when alert_id is set"),
        ("outcome" = Option<String>, Query, description = "Comma-separated outcomes to include: firing, normal, error, skipped, succeeded, notify_failed"),
        ("siem" = Option<bool>, Query, description = "Only SIEM detections, resolved by the server; ignored when alert_id or alert_ids is set"),
        ("anomaly_id" = Option<String>, Query, description = "Return history for this anomaly detection config"),
        ("start_time" = Option<i64>, Query, description = "Start time in Unix timestamp microseconds"),
        ("end_time" = Option<i64>, Query, description = "End time in Unix timestamp microseconds"),
        ("from" = Option<i64>, Query, description = "Pagination offset (default: 0)"),
        ("size" = Option<i64>, Query, description = "Number of results to return (default: 100, max: 1000)"),
        ("sort_by" = Option<String>, Query, description = "Field to sort by: timestamp, alert_name, status, is_realtime, is_silenced, start_time, end_time, duration, retries, delay_in_secs, evaluation_took_in_secs, source_node, query_took (default: timestamp)"),
        ("sort_order" = Option<String>, Query, description = "Sort order: asc or desc (default: desc)"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = inline(AlertHistoryResponse)),
        (status = 400, description = "Bad Request: an invalid or over-limit alert_ids list, an unknown outcome or sort field, or an invalid time range", content_type = "application/json"),
        (status = 403, description = "Forbidden", content_type = "application/json"),
        (status = 404, description = "Alert or anomaly config not found", content_type = "application/json"),
        (status = 500, description = "Internal Server Error", content_type = "application/json"),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})),
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "list"}))
    )
)]
pub async fn get_alert_history(
    Path(org_id): Path<String>,
    Query(query): Query<AlertHistoryQuery>,
    Headers(user_email): Headers<UserEmail>,
    req: axum::http::Request<axum::body::Body>,
) -> Response {
    // Set default pagination values
    let from = query.from.unwrap_or(0).max(0);
    let size = query.size.unwrap_or(100).clamp(1, 1000);

    // Set default time range (last 7 days if not specified)
    let end_time = query.end_time.unwrap_or_else(now_micros);
    let mut start_time = query
        .start_time
        .unwrap_or_else(|| (Utc::now() - Duration::try_days(7).unwrap()).timestamp_micros());

    // Check the max query range allowed on the triggers stream
    if let Some(settings) =
        infra::schema::get_settings(&org_id, TRIGGERS_STREAM, StreamType::Logs).await
    {
        let max_query_range = get_settings_max_query_range(
            settings.max_query_range,
            &org_id,
            Some(&user_email.user_id),
        )
        .await;
        if let Some(clamped) =
            config::utils::query_range::clamp_start_time(start_time, end_time, max_query_range)
        {
            start_time = clamped;
            log::warn!(
                "Start time for alert History api for org {org_id} updated as per max query range set for triggers stream"
            )
        }
    }

    // Validate time range
    if let Err(msg) = validate_history_range(start_time, end_time) {
        return MetaHttpResponse::bad_request(msg);
    }

    // Validate and map sort_by field to SQL column name or expression
    let sort_column = if let Some(ref sort_by) = query.sort_by {
        match sort_by.to_lowercase().as_str() {
            "timestamp" => "_timestamp",
            "alert_name" => "key", // alert_name is extracted from key field
            "status" => "status",
            "is_realtime" => "is_realtime",
            "is_silenced" => "is_silenced",
            "start_time" => "start_time",
            "end_time" => "end_time",
            "duration" => "(end_time - start_time)", // Calculated field
            "retries" => "retries",
            "delay_in_secs" => "delay_in_secs",
            "evaluation_took_in_secs" => "evaluation_took_in_secs",
            "source_node" => "source_node",
            "query_took" => "query_took",
            _ => {
                return MetaHttpResponse::bad_request(format!(
                    "Invalid sort_by field: '{sort_by}'. Valid fields are: timestamp, alert_name, status, is_realtime, is_silenced, start_time, end_time, duration, retries, delay_in_secs, evaluation_took_in_secs, source_node, query_took"
                ));
            }
        }
    } else {
        "_timestamp" // Default sort by timestamp
    };

    // Validate sort_order
    let sort_order = if let Some(ref order) = query.sort_order {
        match order.to_lowercase().as_str() {
            "asc" => "ASC",
            "desc" => "DESC",
            _ => {
                return MetaHttpResponse::bad_request(format!(
                    "Invalid sort_order: '{order}'. Valid values are: asc, desc"
                ));
            }
        }
    } else {
        "DESC" // Default sort order
    };

    // Anomaly detection history: query the triggers stream with module = 'anomaly_detection'.
    // The anomaly_count is stored in success_response as {"anomalies_found": N}.
    // Result is derived: "anomaly" when count > 0, "normal" when 0, "failed"/"skipped" on error.
    if let Some(ref anomaly_id) = query.anomaly_id {
        // The route is bypass:true and this branch returns before the RBAC block below.
        #[cfg(feature = "enterprise")]
        {
            let conn = infra::db::get_orm_client_ro().await;
            let folder_pk =
                match infra::table::anomaly_detection::config::get_by_id(conn, &org_id, anomaly_id)
                    .await
                {
                    Ok(Some(cfg)) => cfg.folder_id,
                    Ok(None) => {
                        return MetaHttpResponse::not_found(format!(
                            "Anomaly config '{anomaly_id}' not found"
                        ));
                    }
                    Err(e) => return MetaHttpResponse::internal_error(e.to_string()),
                };
            // Fail closed: never fall back to the default folder on a failed folder read.
            let Ok(Some(folder_id)) = infra::table::folders::get_name_by_pk(&folder_pk).await
            else {
                return MetaHttpResponse::forbidden("Unauthorized Access");
            };
            let answer = openobserve_core::auth::try_check_permissions(
                anomaly_id,
                &org_id,
                &user_email.user_id,
                "alerts",
                "GET",
                Some(&folder_id),
                false,
                true,
                false,
            )
            .await;
            if let Err(res) = openobserve_core::authz::unavailable::require_permission(
                answer,
                &format!("Access denied to anomaly config '{anomaly_id}'"),
            ) {
                return res;
            }
        }

        let pattern = quote_like_pattern("%/", anomaly_id, "");
        let where_clause = format!(
            "module = 'anomaly_detection' AND key LIKE {pattern} \
             AND org = '{org_id}' AND _timestamp >= {start_time} AND _timestamp <= {end_time}"
        );

        let trace_id = get_or_create_trace_id(req.headers(), &Span::current());

        let count_sql =
            format!("SELECT _timestamp FROM \"{TRIGGERS_STREAM}\" WHERE {where_clause}");
        let count_req = SearchRequest::new(count_sql, start_time, end_time)
            .with_size(1)
            .with_track_total_hits(true);
        let input = SearchInput::internal(&trace_id, &org_id, StreamType::Logs, count_req)
            .with_user_id(Some(user_email.user_id.as_str()));
        let total_count = match search_service::search(input)
            .instrument(Span::current())
            .await
        {
            Ok(r) => r.total_hits(),
            Err(e) => {
                // Triggers stream doesn't exist yet — treat as empty.
                let msg = e.to_string().to_lowercase();
                if msg.contains("not found") || msg.contains("stream not found") {
                    return MetaHttpResponse::json(AlertHistoryResponse {
                        total: 0,
                        from,
                        size,
                        hits: vec![],
                    });
                }
                log::error!("Failed to get anomaly history count: {e}");
                return search_failure("Failed to get anomaly history count", &e);
            }
        };

        if total_count == 0 || from >= total_count as i64 {
            return MetaHttpResponse::json(AlertHistoryResponse {
                total: total_count,
                from,
                size,
                hits: vec![],
            });
        }

        let schema = match read_triggers_schema(&org_id).await {
            Ok(schema) => schema,
            Err(response) => return response,
        };
        let columns = trigger_stream::present_columns(
            ["_timestamp", "status"].into_iter().chain(ANOMALY_COLUMNS),
            &schema,
        );
        let sort_column = trigger_stream::sortable_column(sort_column, &schema);
        let data_sql = format!(
            "SELECT {columns} FROM \"{TRIGGERS_STREAM}\" WHERE {where_clause} \
             ORDER BY {sort_column} {sort_order} LIMIT {size} OFFSET {from}"
        );
        let data_req = SearchRequest::new(data_sql, start_time, end_time).with_size(size);
        let input = SearchInput::internal(&trace_id, &org_id, StreamType::Logs, data_req)
            .with_user_id(Some(user_email.user_id.as_str()));
        let search_result = match search_service::search(input)
            .instrument(Span::current())
            .await
        {
            Ok(r) => r,
            Err(e) => {
                log::error!("Failed to search anomaly history: {e}");
                return search_failure("Failed to search anomaly history", &e);
            }
        };

        let hits: Vec<AlertHistoryEntry> = search_result
            .hits
            .into_iter()
            .map(|hit| {
                // Post-cutover rows already carry `firing`/`normal` directly;
                // legacy rows stored `completed` regardless of the anomaly
                // count, so the normalizer re-reads `success_response` for
                // those. See Part III of alerts.md.
                let raw_status = hit
                    .get("status")
                    .and_then(|v| v.as_str())
                    .unwrap_or("unknown");
                let success_response = hit.get("success_response").and_then(|v| v.as_str());
                let anomaly_count = success_response
                    .and_then(|s| serde_json::from_str::<serde_json::Value>(s).ok())
                    .and_then(|v| v["anomalies_found"].as_i64())
                    .unwrap_or(0);
                let result = normalize_outcome(
                    raw_status,
                    &TriggerDataType::AnomalyDetection,
                    success_response,
                )
                .map(|o| o.to_string())
                .unwrap_or_else(|| "unknown".to_string());
                AlertHistoryEntry {
                    timestamp: hit.get("_timestamp").and_then(|v| v.as_i64()).unwrap_or(0),
                    alert_name: String::new(),
                    alert_id: None,
                    org: org_id.clone(),
                    status: result,
                    is_realtime: false,
                    is_silenced: false,
                    start_time: hit.get("_timestamp").and_then(|v| v.as_i64()).unwrap_or(0),
                    end_time: hit.get("_timestamp").and_then(|v| v.as_i64()).unwrap_or(0),
                    retries: 0,
                    error: hit.get("error").and_then(|v| v.as_str()).map(String::from),
                    success_response: None,
                    is_partial: None,
                    delay_in_secs: None,
                    evaluation_took_in_secs: hit
                        .get("evaluation_took_in_secs")
                        .and_then(|v| v.as_f64()),
                    source_node: None,
                    query_took: None,
                    grouped: None,
                    group_size: None,
                    anomaly_count: Some(anomaly_count as i32),
                    // Anomaly rows: the count IS the observed value; the level
                    // comes from the normalized outcome upstream.
                    level: None,
                    severity: None,
                    actual_value: Some(anomaly_count as f64),
                    threshold_value: None,
                    threshold_operator: None,
                    group_label: None,
                    value_is_lower_bound: None,
                    downtime_id: None,
                    acked_by: None,
                    ack_action: None,
                    ack_source: None,
                    taken_over_from: None,
                    repeat_suppressed: None,
                    suppressed_by: None,
                }
            })
            .collect();

        return MetaHttpResponse::json(AlertHistoryResponse {
            total: total_count,
            from,
            size,
            hits,
        });
    }

    // If alert_id filter is provided, validate it exists
    let _folder_id = if let Some(alert_id) = query.alert_id {
        // Verify the alert exists in the organization
        let conn = infra::db::get_orm_client_ro().await;
        match get_by_id(conn, &org_id, alert_id).await {
            Ok((f, _)) => Some(f.folder_id),
            Err(_) => {
                match openobserve_core::alerts::composite::get_composite(
                    &org_id,
                    &alert_id.to_string(),
                )
                .await
                {
                    Ok(Some(composite)) => Some(composite.definition.folder_id),
                    _ => {
                        return MetaHttpResponse::not_found(format!(
                            "Alert '{alert_id}' not found in organization"
                        ));
                    }
                }
            }
        }
    } else {
        None
    };

    // RBAC: Check permissions and filter by accessible alerts
    #[cfg(not(feature = "enterprise"))]
    let permitted_alert_ids: Option<Vec<String>> = None;

    // RBAC: Check permissions for the requested alert(s)
    #[cfg(feature = "enterprise")]
    let permitted_alert_ids = {
        let user_id = &user_email.user_id;
        if let Some(ref alert_id) = query.alert_id {
            // Same check as the alert's own GET route: a grant on the folder or on
            // `alert:{folder}/{id}` both open its history.
            let folder_id = _folder_id.clone().unwrap_or_default();
            let answer = openobserve_core::auth::try_check_permissions(
                &alert_id.to_string(),
                &org_id,
                user_id,
                "alerts",
                "GET",
                Some(&folder_id),
                false,
                true,
                false,
            )
            .await;
            if let Err(res) = openobserve_core::authz::unavailable::require_permission(
                answer,
                &format!("Access denied to alert '{alert_id}'"),
            ) {
                return res;
            }
            None
        } else {
            match readable_alert_ids(&org_id, user_id).await {
                Ok(permitted) => permitted,
                Err(resp) => return resp,
            }
        }
    };

    // Composites publish with module = "composite" and share the ordinary
    // alert outcome vocabulary, so include them in the same history read.
    // Anomaly detections are the `alerts` resource, so the alert check above already gates them.
    let synthetics_readable = if query.downtime_id.is_some() {
        match reads_every_synthetic(&org_id, &user_email.user_id).await {
            Ok(readable) => readable,
            Err(err) => {
                return openobserve_core::authz::unavailable::unavailable_response(
                    openobserve_core::authz::unavailable::SITE_PERMISSION_CHECK,
                    err,
                );
            }
        }
    } else {
        false
    };
    let modules = history_modules(query.downtime_id.is_some(), synthetics_readable);
    let triggers_schema = match read_triggers_schema(&org_id).await {
        Ok(schema) => schema,
        Err(response) => return response,
    };
    if query
        .downtime_id
        .as_deref()
        .is_some_and(|id| !id.is_empty())
        && triggers_schema.field_with_name("downtime_id").is_err()
    {
        return MetaHttpResponse::json(AlertHistoryResponse {
            total: 0,
            from,
            size,
            hits: vec![],
        });
    }
    let mut where_clause = format!(
        "module IN ({modules}) AND org = '{org_id}' AND _timestamp >= {start_time} AND _timestamp <= {end_time}"
    );
    where_clause.push_str(&downtime_filters(
        query.downtime_id.as_deref(),
        query.status.as_deref(),
    ));

    let empty = || {
        MetaHttpResponse::json(AlertHistoryResponse {
            total: 0,
            from,
            size,
            hits: vec![],
        })
    };
    #[cfg(feature = "enterprise")]
    let (siem_rows, siem_only) = (
        o2_enterprise::enterprise::security::history_summary::siem_rows_predicate(&triggers_schema),
        query.siem == Some(true),
    );
    #[cfg(not(feature = "enterprise"))]
    let (siem_rows, siem_only): (Option<String>, bool) = (None, false);
    // Add alert ID filter if provided
    // The key field contains the alert ID in the format "alert_name/alert_id"
    if let Some(ref alert_id) = query.alert_id {
        // We need to filter where key ends with the alert ID
        where_clause.push_str(&format!(" AND key LIKE '%{alert_id}'"))
    } else if let Some(raw) = query.alert_ids.as_deref() {
        let ids = match parse_alert_ids(raw) {
            Ok(ids) => restrict_to_permitted(ids, permitted_alert_ids.as_deref()),
            Err(msg) => return MetaHttpResponse::bad_request(msg),
        };
        if ids.is_empty() {
            return empty();
        }
        where_clause.push_str(&format!(" AND ({})", alert_ids_predicate(&ids)));
    } else if siem_only {
        let Some(siem_rows) = siem_rows.as_deref() else {
            return empty();
        };
        if let Some(permitted_ids) = permitted_alert_ids.as_deref() {
            if permitted_ids.is_empty() {
                return empty();
            }
            where_clause.push_str(&format!(" AND ({})", alert_ids_predicate(permitted_ids)));
        }
        where_clause.push_str(&format!(" AND {siem_rows}"));
    } else if let Some(permitted_ids) = permitted_alert_ids {
        let Some(readable) = readable_rows_predicate(&permitted_ids, synthetics_readable) else {
            return empty();
        };
        where_clause.push_str(&format!(" AND {readable}"));
    }
    // If permitted_alert_ids is None, user has access to all alerts
    // No additional filter needed in WHERE clause
    if let Some(siem_rows) = siem_rows.as_deref() {
        match crate::request::security::try_security_allowed(&org_id, &user_email.user_id, "GET")
            .await
        {
            Ok(true) => {}
            Ok(false) => where_clause.push_str(&format!(" AND NOT {siem_rows}")),
            Err(err) => {
                return openobserve_core::authz::unavailable::unavailable_response(
                    openobserve_core::authz::unavailable::SITE_PERMISSION_CHECK,
                    err,
                );
            }
        }
    }
    if let Some(raw) = query.outcome.as_deref() {
        match outcome_predicate(raw) {
            Ok(predicate) => where_clause.push_str(&format!(" AND {predicate}")),
            Err(msg) => return MetaHttpResponse::bad_request(msg),
        }
    }

    // Get trace ID for the request
    let trace_id = get_or_create_trace_id(req.headers(), &Span::current());

    // Step 1: Get the total count of matching records
    // Build count query (no LIMIT/OFFSET, will be rewritten to COUNT(*) by track_total_hits)
    let count_sql = format!("SELECT _timestamp FROM \"{TRIGGERS_STREAM}\" WHERE {where_clause}");

    let count_req = SearchRequest::new(count_sql, start_time, end_time)
        .with_size(1)
        .with_track_total_hits(true);

    let input = SearchInput::internal(&trace_id, &org_id, StreamType::Logs, count_req)
        .with_user_id(Some(user_email.user_id.as_str()));
    let total_count = match search_service::search(input)
        .instrument(Span::current())
        .await
    {
        Ok(result) => result.total_hits(),
        Err(e) => {
            // Triggers stream doesn't exist yet (no alert has ever fired in this org).
            let msg = e.to_string().to_lowercase();
            if msg.contains("stream not found") || msg.contains("not found") {
                return MetaHttpResponse::json(AlertHistoryResponse {
                    total: 0,
                    from,
                    size,
                    hits: vec![],
                });
            }
            log::error!("Failed to get alert history count: {}", e);
            return search_failure("Failed to get alert history count", &e);
        }
    };

    // If no results or offset is beyond total, return empty
    if total_count == 0 || from >= total_count as i64 {
        return MetaHttpResponse::json(AlertHistoryResponse {
            total: total_count,
            from,
            size,
            hits: vec![],
        });
    }

    // Step 2: Get the actual paginated results
    // Build data query with LIMIT/OFFSET for pagination
    let columns = history_columns(&triggers_schema);
    let sort_column = trigger_stream::sortable_column(sort_column, &triggers_schema);
    let data_sql = format!(
        "SELECT {columns} FROM \"{TRIGGERS_STREAM}\" \
         WHERE {where_clause} \
         ORDER BY {sort_column} {sort_order} LIMIT {size} OFFSET {from}"
    );

    let data_req = SearchRequest::new(data_sql, start_time, end_time).with_size(size);

    // Execute search against organization's own triggers stream
    let input = SearchInput::internal(&trace_id, &org_id, StreamType::Logs, data_req)
        .with_user_id(Some(user_email.user_id.as_str()));
    let search_result = match search_service::search(input)
        .instrument(Span::current())
        .await
    {
        Ok(result) => result,
        Err(e) => {
            log::error!("Failed to search alert history: {}", e);
            return search_failure("Failed to search alert history", &e);
        }
    };

    // Parse the search results into AlertHistoryEntry objects
    let mut entries = Vec::new();
    for hit in search_result.hits {
        // Extract alert name from key field (format: "alert_name/alert_id")
        let key = hit.get("key").and_then(|v| v.as_str()).unwrap_or("");

        let alert_name = key.split('/').next().unwrap_or("").to_string();

        // Skip if alert_name is empty
        if alert_name.is_empty() {
            continue;
        }

        entries.push(AlertHistoryEntry {
            timestamp: hit.get("_timestamp").and_then(|v| v.as_i64()).unwrap_or(0),
            alert_name,
            alert_id: key
                .rsplit_once('/')
                .map(|(_, id)| id.to_string())
                .filter(|id| !id.is_empty()),
            org: hit
                .get("org")
                .and_then(|v| v.as_str())
                .unwrap_or(&org_id)
                .to_string(),
            // Normalize legacy values so the API speaks one vocabulary across
            // the retention window (Part III of alerts.md).
            status: hit
                .get("status")
                .and_then(|v| v.as_str())
                .and_then(|raw| {
                    normalize_outcome(
                        raw,
                        &TriggerDataType::Alert,
                        hit.get("success_response").and_then(|v| v.as_str()),
                    )
                })
                .map(|o| o.to_string())
                .unwrap_or_else(|| "unknown".to_string()),
            is_realtime: hit
                .get("is_realtime")
                .and_then(|v| v.as_bool())
                .unwrap_or(false),
            is_silenced: hit
                .get("is_silenced")
                .and_then(|v| v.as_bool())
                .unwrap_or(false),
            start_time: hit.get("start_time").and_then(|v| v.as_i64()).unwrap_or(0),
            end_time: hit.get("end_time").and_then(|v| v.as_i64()).unwrap_or(0),
            retries: hit.get("retries").and_then(|v| v.as_i64()).unwrap_or(0) as i32,
            error: hit.get("error").and_then(|v| v.as_str()).map(String::from),
            success_response: hit
                .get("success_response")
                .and_then(|v| v.as_str())
                .map(capped_success_response),
            is_partial: hit.get("is_partial").and_then(|v| v.as_bool()),
            delay_in_secs: hit.get("delay_in_secs").and_then(|v| v.as_i64()),
            evaluation_took_in_secs: hit.get("evaluation_took_in_secs").and_then(|v| v.as_f64()),
            source_node: hit
                .get("source_node")
                .and_then(|v| v.as_str())
                .map(String::from),
            query_took: hit.get("query_took").and_then(|v| v.as_i64()),
            grouped: hit.get("grouped").and_then(|v| v.as_bool()),
            group_size: hit
                .get("group_size")
                .and_then(|v| v.as_i64())
                .map(|v| v as i32),
            anomaly_count: None,
            // Value context (T-9). `level` is stored as an int; map it back to
            // the string vocabulary the UI already understands.
            level: hit
                .get("level")
                .and_then(|v| v.as_i64())
                .and_then(|v| config::meta::alerts::level::AlertLevel::from_i32(v as i32))
                .map(|l| l.to_string()),
            severity: hit_text(&hit, "severity"),
            actual_value: hit.get("actual_value").and_then(|v| v.as_f64()),
            threshold_value: hit.get("threshold_value").and_then(|v| v.as_f64()),
            threshold_operator: hit
                .get("threshold_operator")
                .and_then(|v| v.as_str())
                .map(String::from),
            group_label: hit
                .get("group_label")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(String::from),
            value_is_lower_bound: hit.get("value_is_lower_bound").and_then(|v| v.as_bool()),
            downtime_id: hit_text(&hit, "downtime_id"),
            acked_by: hit_text(&hit, "acked_by"),
            ack_action: hit_text(&hit, "ack_action"),
            ack_source: hit_text(&hit, "ack_source"),
            taken_over_from: hit_text(&hit, "taken_over_from"),
            repeat_suppressed: hit.get("repeat_suppressed").and_then(|v| v.as_bool()),
            suppressed_by: hit_text(&hit, "suppressed_by"),
        });
    }

    // Build response with the accurate total count
    let response = AlertHistoryResponse {
        total: total_count, // Use the count from the first query, not search_result.total
        from,
        size,
        hits: entries,
    };

    MetaHttpResponse::json(response)
}

/// The modules a history read covers; a `?downtime_id=` read adds those a downtime can mute.
fn history_modules(by_downtime: bool, synthetics_readable: bool) -> String {
    let mut modules = vec!["'alert'", "'composite'"];
    if by_downtime {
        modules.push("'anomaly_detection'");
        if synthetics_readable {
            modules.push("'synthetics'");
        }
    }
    modules.join(", ")
}

/// Synthetics runs carry no per-check filter here, so only an org-wide synthetics read sees them.
#[cfg(feature = "enterprise")]
async fn reads_every_synthetic(
    org_id: &str,
    user_id: &str,
) -> Result<bool, openobserve_core::authz::unavailable::AuthzUnavailable> {
    if db::user::is_root_user(user_id) || !o2_openfga::config::get_config().enabled {
        return Ok(true);
    }
    let object_type = o2_openfga::meta::mapping::OFGA_MODELS
        .get("synthetics")
        .map_or("synthetics", |model| model.key);
    let listed = match openobserve_api_common::auth::validator::list_objects_for_user(
        org_id,
        user_id,
        "GET",
        object_type,
    )
    .await
    {
        Ok(listed) => listed,
        Err(e) => {
            if let Some(outage) = openobserve_core::authz::unavailable::list_unavailable(&e) {
                return Err(outage);
            }
            log::warn!("synthetics read of {user_id} in {org_id} unreadable: {e}");
            return Ok(false);
        }
    };
    every_synthetic_readable(
        listed.as_deref(),
        &format!("{object_type}:_all_{org_id}"),
        async || {
            openobserve_core::auth::try_check_permissions(
                org_id,
                org_id,
                user_id,
                "synthetics",
                "GET",
                None,
                true,
                false,
                false,
            )
            .await
        },
    )
    .await
}

#[cfg(not(feature = "enterprise"))]
async fn reads_every_synthetic(
    _org_id: &str,
    _user_id: &str,
) -> Result<bool, openobserve_core::authz::unavailable::AuthzUnavailable> {
    Ok(true)
}

/// `None` from ListObjects means no list filtering, not a grant, so the org-wide check decides.
#[cfg_attr(not(feature = "enterprise"), allow(dead_code))]
async fn every_synthetic_readable(
    listed: Option<&[String]>,
    all_key: &str,
    org_wide_grant: impl AsyncFnOnce() -> Result<
        bool,
        openobserve_core::authz::unavailable::AuthzUnavailable,
    >,
) -> Result<bool, openobserve_core::authz::unavailable::AuthzUnavailable> {
    match listed {
        Some(permitted) => Ok(permitted.iter().any(|object| object == all_key)),
        None => org_wide_grant().await,
    }
}

async fn read_triggers_schema(org_id: &str) -> Result<Schema, Response> {
    triggers_schema(trigger_stream::get(org_id).await)
}

/// The triggers stream's schema; a failed read is a server error, never an empty stream.
fn triggers_schema(read: infra::errors::Result<Schema>) -> Result<Schema, Response> {
    read.map_err(|e| {
        log::error!("Failed to read the alert history schema: {e}");
        MetaHttpResponse::internal_error(format!("Failed to read the alert history schema: {e}"))
    })
}

fn history_columns(schema: &Schema) -> String {
    trigger_stream::present_columns(
        HISTORY_COLUMNS.into_iter().chain(ALERT_HISTORY_COLUMNS),
        schema,
    )
}

fn capped_success_response(text: &str) -> String {
    text.chars().take(SUCCESS_RESPONSE_MAX_CHARS).collect()
}

/// A non-empty text column of a history hit.
fn hit_text(hit: &serde_json::Value, column: &str) -> Option<String> {
    hit.get(column)
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(String::from)
}

/// The downtime filters of the history read; values must survive the search service's re-print.
fn downtime_filters(downtime_id: Option<&str>, status: Option<&str>) -> String {
    let mut clause = String::new();
    if let Some(id) = downtime_id.filter(|id| !id.is_empty()) {
        clause.push_str(&format!(" AND downtime_id = {}", quote_sql_string(id)));
    }
    if let Some(status) = status.filter(|status| !status.is_empty()) {
        clause.push_str(&format!(" AND status = {}", quote_sql_string(status)));
    }
    clause
}

/// Bulk anomaly history query — returns the most recent N hits per anomaly config in one request.
///
/// Instead of the caller firing one request per config, this endpoint queries the triggers stream
/// once for `module = 'anomaly_detection'` and groups the results by config ID.
///
/// Response shape:
/// ```json
/// { "configs": { "<config_id>": [ { "timestamp": …, "anomaly_count": …, "status": … } ] } }
/// ```
#[utoipa::path(
    get,
    path = "/{org_id}/anomaly_detection/history",
    context_path = "/api",
    tag = "Anomaly Detection",
    operation_id = "GetAllAnomalyHistory",
    summary = "Bulk anomaly detection history",
    description = "Returns recent detection history for all anomaly configs in one request.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization identifier"),
        ("limit" = Option<i64>, Query, description = "Max hits to return per config (default 20, max 100)"),
        ("start_time" = Option<i64>, Query, description = "Start time in Unix timestamp microseconds"),
        ("end_time" = Option<i64>, Query, description = "End time in Unix timestamp microseconds"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json"),
        (status = 400, description = "start_time is not before end_time", content_type = "application/json"),
        (status = 403, description = "The caller's alert listing was refused", content_type = "application/json"),
        (status = 500, description = "Internal Server Error", content_type = "application/json"),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true, "description": "Recent detection history for all anomaly detection configs", "category": "anomaly_detection"})),
        ("x-o2-ratelimit" = json!({"module": "Anomaly Detection", "operation": "list"}))
    )
)]
#[tracing::instrument(skip_all, fields(org_id = %org_id))]
pub async fn get_all_anomaly_history(
    Path(org_id): Path<String>,
    Query(query): Query<AnomalyBulkHistoryQuery>,
    Headers(user_email): Headers<UserEmail>,
    req: axum::http::Request<axum::body::Body>,
) -> Response {
    let limit = query.limit.unwrap_or(20).clamp(1, 100);
    let end_time = query.end_time.unwrap_or_else(now_micros);
    let start_time = query
        .start_time
        .unwrap_or_else(|| (Utc::now() - Duration::try_days(7).unwrap()).timestamp_micros());

    if let Err(msg) = validate_history_range(start_time, end_time) {
        return MetaHttpResponse::bad_request(msg);
    }

    // RBAC: determine which config IDs this user may see.
    // None  → no restriction (root user or RBAC disabled)
    // Some([]) → no access at all → return empty immediately
    // Some(ids) → filter to these IDs only
    #[cfg(not(feature = "enterprise"))]
    let permitted_config_ids: Option<Vec<String>> = None;

    // Rows expose anomaly data, so the list switch must not unhide them (o2-enterprise#3566).
    #[cfg(feature = "enterprise")]
    let permitted_config_ids = match readable_alert_ids(&org_id, &user_email.user_id).await {
        Ok(Some(ids)) if ids.is_empty() => {
            return MetaHttpResponse::json(serde_json::json!({ "configs": [] }));
        }
        Ok(permitted) => permitted,
        Err(resp) => return resp,
    };

    let where_clause = format!(
        "module = 'anomaly_detection' AND org = '{org_id}' \
         AND _timestamp >= {start_time} AND _timestamp <= {end_time}"
    );

    let trace_id = get_or_create_trace_id(req.headers(), &Span::current());

    // Fetch more rows than limit*max_configs so we have headroom to fill each config bucket.
    // We cap at 5000 to avoid oversized responses.
    let fetch_size = (limit * 200).min(5000);
    let schema = match read_triggers_schema(&org_id).await {
        Ok(schema) => schema,
        Err(response) => return response,
    };
    let columns = trigger_stream::present_columns(
        ["_timestamp", "key", "status"]
            .into_iter()
            .chain(ANOMALY_COLUMNS),
        &schema,
    );
    let data_sql = format!(
        "SELECT {columns} FROM \"{TRIGGERS_STREAM}\" WHERE {where_clause} \
         ORDER BY _timestamp DESC LIMIT {fetch_size}"
    );

    let data_req = SearchRequest::new(data_sql, start_time, end_time).with_size(fetch_size);

    let input = SearchInput::internal(&trace_id, &org_id, StreamType::Logs, data_req)
        .with_user_id(Some(user_email.user_id.as_str()));
    let search_result = match search_service::search(input)
        .instrument(Span::current())
        .await
    {
        Ok(r) => r,
        Err(e) => {
            let msg = e.to_string().to_lowercase();
            if msg.contains("not found") || msg.contains("stream not found") {
                return MetaHttpResponse::json(serde_json::json!({ "configs": {} }));
            }
            log::error!("Failed to fetch bulk anomaly history: {e}");
            return search_failure("Failed to fetch bulk anomaly history", &e);
        }
    };

    // Group hits by config ID. The key field format is "alert_name/config_id".
    let mut grouped: std::collections::HashMap<String, Vec<serde_json::Value>> =
        std::collections::HashMap::new();

    for hit in search_result.hits {
        let key = hit.get("key").and_then(|v| v.as_str()).unwrap_or("");
        // Extract config_id from "name/config_id" (last segment)
        let config_id = match key.rsplit('/').next() {
            Some(id) if !id.is_empty() => id.to_string(),
            _ => continue,
        };

        // Skip configs the user has no access to
        if let Some(ref allowed) = permitted_config_ids
            && !allowed.contains(&config_id)
        {
            continue;
        }

        let bucket = grouped.entry(config_id).or_default();
        if bucket.len() >= limit as usize {
            continue;
        }

        let raw_status = hit
            .get("status")
            .and_then(|v| v.as_str())
            .unwrap_or("unknown");
        let success_response = hit.get("success_response").and_then(|v| v.as_str());
        let anomaly_count = success_response
            .and_then(|s| serde_json::from_str::<serde_json::Value>(s).ok())
            .and_then(|v| v["anomalies_found"].as_i64())
            .unwrap_or(0);

        let status = normalize_outcome(
            raw_status,
            &TriggerDataType::AnomalyDetection,
            success_response,
        )
        .map(|o| o.to_string())
        .unwrap_or_else(|| "unknown".to_string());

        bucket.push(serde_json::json!({
            "timestamp": hit.get("_timestamp").and_then(|v| v.as_i64()).unwrap_or(0),
            "anomaly_count": anomaly_count,
            "status": status,
            "error": hit.get("error").and_then(|v| v.as_str()),
            "evaluation_took_in_secs": hit.get("evaluation_took_in_secs").and_then(|v| v.as_f64()),
        }));
    }

    // Convert to Vec<{cfg, hits}> shape that the frontend fallback path expects
    let payload: Vec<serde_json::Value> = grouped
        .into_iter()
        .map(|(cfg_id, hits)| serde_json::json!({ "cfg": { "id": cfg_id }, "hits": hits }))
        .collect();

    MetaHttpResponse::json(serde_json::json!({ "configs": payload }))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AnomalyBulkHistoryQuery {
    pub limit: Option<i64>,
    pub start_time: Option<i64>,
    pub end_time: Option<i64>,
}

/// Like `validate_time_range`, but also rejects end times too large for search to offset.
pub(crate) fn validate_history_range(start_time: i64, end_time: i64) -> Result<(), &'static str> {
    openobserve_api_common::request::validate_time_range(start_time, end_time)?;
    if end_time > MAX_END_TIME_MICROS {
        return Err("end_time is out of range");
    }
    Ok(())
}

/// 503 for a permission-service outage, which is retryable; 500 for any other search failure.
pub(crate) fn search_failure(context: &str, e: &infra::errors::Error) -> Response {
    match search_unavailable(e) {
        Some(outage) => authz_unavailable_response(outage),
        None => MetaHttpResponse::internal_error(format!("{context}: {e}")),
    }
}

/// Parses a comma-separated id list; ids are KSUIDs, so they need no SQL escaping.
pub(crate) fn parse_alert_ids(raw: &str) -> Result<Vec<String>, String> {
    let ids: Vec<String> = raw
        .split(',')
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(|id| {
            Ksuid::from_str(id)
                .map(|k| k.to_string())
                .map_err(|_| format!("Invalid alert id: '{id}'"))
        })
        .collect::<Result<_, _>>()?;
    if ids.len() > MAX_ALERT_IDS {
        return Err(format!("At most {MAX_ALERT_IDS} alert ids per request"));
    }
    Ok(ids)
}

/// Alert ids the user may read, whatever the list switch says, because history rows expose
/// alert data; `None` means every alert.
#[cfg(feature = "enterprise")]
pub(crate) async fn readable_alert_ids(
    org_id: &str,
    user_id: &str,
) -> Result<Option<Vec<String>>, Response> {
    if db::user::is_root_user(user_id) || !o2_openfga::config::get_config().enabled {
        return Ok(None);
    }
    if openobserve_core::users::get_user(Some(org_id), user_id)
        .await
        .is_none()
    {
        return Err(MetaHttpResponse::forbidden("User not found"));
    }
    let object_type = o2_openfga::meta::mapping::OFGA_MODELS
        .get("alerts")
        .map_or("alerts", |model| model.key);
    let listed = db::authz::list_permitted_objects(org_id, user_id, "GET", object_type)
        .await
        .map_err(|e| openobserve_core::authz::unavailable::list_error_response(&e))?;
    let Some(listed) =
        listed.and_then(|objects| ListedAlerts::parse(&objects, object_type, org_id))
    else {
        return Ok(None);
    };
    let current = match alert_folders(org_id, &listed.scoped_ids()).await {
        Ok(current) => current,
        Err(e) => return Err(MetaHttpResponse::internal_error(e.to_string())),
    };
    Ok(Some(listed.permitted(&current)))
}

/// The public folder id of each alert, composite or anomaly config among `ids`.
#[cfg(feature = "enterprise")]
async fn alert_folders(
    org_id: &str,
    ids: &[&str],
) -> anyhow::Result<std::collections::HashMap<String, String>> {
    let mut folders = std::collections::HashMap::new();
    if ids.is_empty() {
        return Ok(folders);
    }
    let conn = infra::db::get_orm_client_ro().await;
    folders.extend(infra::table::alerts::folder_ids_by_ids(conn, org_id, ids).await?);
    for composite in infra::table::alert_composites::list_by_ids(conn, org_id, ids).await? {
        folders.insert(composite.id, composite.folder_id);
    }
    let anomalies =
        infra::table::anomaly_detection::config::folder_pks_by_ids(conn, org_id, ids).await?;
    let pks: Vec<String> = anomalies.iter().map(|(_, pk)| pk.clone()).collect();
    let public = infra::table::folders::get_public_ids_by_pks(conn, &pks).await?;
    for (id, pk) in anomalies {
        if let Some(folder_id) = public.get(&pk) {
            folders.insert(id, folder_id.clone());
        }
    }
    Ok(folders)
}

/// The alerts a ListObjects answer names: a folder grant lists `{type}:{id}`, a per-alert grant
/// `{type}:{folder}/{id}`, which holds only while the alert is still in that folder.
#[derive(Debug, Default, PartialEq)]
pub(crate) struct ListedAlerts {
    ids: Vec<String>,
    scoped: Vec<(String, String)>,
}

#[cfg_attr(not(feature = "enterprise"), allow(dead_code))]
impl ListedAlerts {
    /// `None` when the answer holds the org-wide grant.
    pub(crate) fn parse(objects: &[String], object_type: &str, org_id: &str) -> Option<Self> {
        if objects.contains(&format!("{object_type}:_all_{org_id}")) {
            return None;
        }
        let mut listed = Self::default();
        for rest in objects
            .iter()
            .filter_map(|object| object.split_once(':').map(|(_, rest)| rest))
            .filter(|rest| !rest.starts_with("_all_"))
        {
            match rest.rsplit_once('/') {
                Some((folder, id)) if !folder.is_empty() && !id.is_empty() => {
                    listed.scoped.push((folder.to_string(), id.to_string()))
                }
                Some(_) => {}
                None if !rest.is_empty() => listed.ids.push(rest.to_string()),
                None => {}
            }
        }
        Some(listed)
    }

    /// Ids whose per-alert grant names a folder, to look up where they live now.
    pub(crate) fn scoped_ids(&self) -> Vec<&str> {
        self.scoped.iter().map(|(_, id)| id.as_str()).collect()
    }

    /// Readable ids, given each scoped alert's current folder; a grant left on the folder an
    /// alert moved out of opens nothing, as the alert's own GET route decides.
    pub(crate) fn permitted(
        self,
        current: &std::collections::HashMap<String, String>,
    ) -> Vec<String> {
        let mut ids = self.ids;
        ids.extend(
            self.scoped
                .into_iter()
                .filter(|(folder, id)| current.get(id) == Some(folder))
                .map(|(_, id)| id),
        );
        ids.sort();
        ids.dedup();
        ids
    }
}

/// Rows of the readable alerts, plus synthetics rows when those were authorized on their own;
/// `None` when nothing is readable. Alert rows match on the `/{id}` key suffix, never on a
/// substring of the name (o2-enterprise#3566).
pub(crate) fn readable_rows_predicate(
    permitted_ids: &[String],
    synthetics_readable: bool,
) -> Option<String> {
    match (permitted_ids.is_empty(), synthetics_readable) {
        (true, false) => None,
        (true, true) => Some("module = 'synthetics'".to_string()),
        (false, false) => Some(format!("({})", alert_ids_predicate(permitted_ids))),
        (false, true) => Some(format!(
            "(module = 'synthetics' OR ({}))",
            alert_ids_predicate(permitted_ids)
        )),
    }
}

/// Keeps only the ids the caller may read; `None` means every alert is readable.
pub(crate) fn restrict_to_permitted(ids: Vec<String>, permitted: Option<&[String]>) -> Vec<String> {
    match permitted {
        None => ids,
        Some(allowed) => ids.into_iter().filter(|id| allowed.contains(id)).collect(),
    }
}

/// Matches trigger rows of the given alerts; the key is `"{alert_name}/{alert_id}"`.
pub(crate) fn alert_ids_predicate(ids: &[String]) -> String {
    // Only KSUID-shaped ids pass, so a stray permission id cannot put a quote in the SQL.
    let ids: Vec<&str> = ids
        .iter()
        .map(String::as_str)
        .filter(|id| !id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric()))
        .collect();
    if ids.is_empty() {
        return "FALSE".to_string();
    }
    if ids.len() <= LIKE_PREDICATE_MAX_IDS {
        return ids
            .iter()
            .map(|id| format!("key LIKE '%/{id}'"))
            .collect::<Vec<_>>()
            .join(" OR ");
    }
    format!("regexp_like(key, '/({})$')", ids.join("|"))
}

/// A `status IN (...)` predicate; each outcome also matches its legacy spellings.
pub(crate) fn outcome_predicate(raw: &str) -> Result<String, String> {
    let mut values: Vec<&str> = Vec::new();
    for outcome in raw.split(',').map(str::trim).filter(|o| !o.is_empty()) {
        let stored: &[&str] = match outcome.to_lowercase().as_str() {
            // A run that matched but failed to notify still fired, as the frontend counts it.
            "firing" => &["firing", "completed", "notify_failed"],
            "normal" => &["normal", "condition_not_satisfied"],
            "error" => &["error", "failed"],
            "succeeded" => &["succeeded"],
            "skipped" => &["skipped"],
            "notify_failed" => &["notify_failed"],
            _ => return Err(format!("Invalid outcome: '{outcome}'")),
        };
        values.extend_from_slice(stored);
    }
    if values.is_empty() {
        return Err("outcome must name at least one value".to_string());
    }
    values.sort_unstable();
    values.dedup();
    let list = values
        .iter()
        .map(|v| format!("'{v}'"))
        .collect::<Vec<_>>()
        .join(", ");
    Ok(format!("status IN ({list})"))
}

#[cfg(test)]
mod tests {
    use arrow_schema::{DataType, Field};
    use sqlparser::{dialect::PostgreSqlDialect, parser::Parser};
    use svix_ksuid::KsuidLike as _;

    use super::*;

    #[test]
    fn test_validate_history_range_rejects_out_of_range_times() {
        assert!(validate_history_range(1, MAX_END_TIME_MICROS).is_ok());
        assert!(validate_history_range(1, i64::MAX).is_err());
        assert!(validate_history_range(1, MAX_END_TIME_MICROS + 1).is_err());
        assert!(validate_history_range(i64::MIN, 2).is_err());
        assert!(validate_history_range(0, 2).is_err());
        assert!(validate_history_range(5, 5).is_err());
    }

    #[test]
    fn test_parse_alert_ids_accepts_ksuids_and_rejects_others() {
        let id = Ksuid::new(None, None).to_string();
        assert_eq!(
            parse_alert_ids(&format!(" {id} ,,")).unwrap(),
            vec![id.clone()]
        );
        assert!(parse_alert_ids("x' OR 1=1 --").is_err());
        let too_many = vec![id; MAX_ALERT_IDS + 1].join(",");
        assert!(parse_alert_ids(&too_many).is_err());
    }

    #[test]
    fn test_restrict_to_permitted() {
        let ids = vec!["a".to_string(), "b".to_string()];
        assert_eq!(restrict_to_permitted(ids.clone(), None), ids);
        let allowed = vec!["b".to_string()];
        assert_eq!(
            restrict_to_permitted(ids, Some(&allowed)),
            vec!["b".to_string()]
        );
    }

    #[test]
    fn test_alert_ids_predicate_matches_key_suffix() {
        let ids = vec!["a".to_string(), "b".to_string()];
        assert_eq!(
            alert_ids_predicate(&ids),
            "key LIKE '%/a' OR key LIKE '%/b'"
        );
    }

    #[test]
    fn test_alert_ids_predicate_drops_unsafe_ids_in_both_forms() {
        let ids = vec!["a1".to_string(), "x' OR '1'='1".to_string()];
        assert_eq!(alert_ids_predicate(&ids), "key LIKE '%/a1'");
        assert_eq!(alert_ids_predicate(&["bad'".to_string()]), "FALSE");
    }

    #[test]
    fn test_alert_ids_predicate_uses_one_regex_for_long_lists() {
        let mut ids: Vec<String> = (0..LIKE_PREDICATE_MAX_IDS)
            .map(|i| format!("id{i}"))
            .collect();
        assert!(alert_ids_predicate(&ids).starts_with("key LIKE"));
        ids.push("x' OR 1=1".to_string());
        ids.push("last".to_string());
        let predicate = alert_ids_predicate(&ids);
        assert!(
            predicate.starts_with("regexp_like(key, '/(id0|id1|"),
            "{predicate}"
        );
        assert!(predicate.ends_with("|id19|last)$')"), "{predicate}");
        assert!(!predicate.contains("OR 1=1"), "{predicate}");
    }

    #[test]
    fn test_outcome_predicate_expands_legacy_values() {
        assert_eq!(
            outcome_predicate("firing, error").unwrap(),
            "status IN ('completed', 'error', 'failed', 'firing', 'notify_failed')"
        );
        assert!(outcome_predicate("nope").is_err());
        assert!(outcome_predicate(" , ").is_err());
    }

    #[test]
    fn test_alert_history_query_defaults() {
        let query = AlertHistoryQuery {
            alert_id: None,
            alert_ids: None,
            outcome: None,
            #[cfg(feature = "enterprise")]
            siem: None,
            anomaly_id: None,
            start_time: None,
            end_time: None,
            from: None,
            size: None,
            sort_by: None,
            sort_order: None,
            downtime_id: None,
            status: None,
        };

        assert!(query.alert_id.is_none());
        assert!(query.start_time.is_none());
        assert!(query.end_time.is_none());
        assert!(query.from.is_none());
        assert!(query.size.is_none());
        assert!(query.sort_by.is_none());
        assert!(query.sort_order.is_none());
    }

    #[test]
    fn test_alert_history_entry_creation() {
        let entry = AlertHistoryEntry {
            timestamp: 1234567890000000,
            alert_name: "test_alert".to_string(),
            alert_id: None,
            org: "test_org".to_string(),
            status: "firing".to_string(),
            is_realtime: true,
            is_silenced: false,
            start_time: 1234567800000000,
            end_time: 1234567900000000,
            retries: 0,
            error: None,
            success_response: Some("Alert sent successfully".to_string()),
            is_partial: Some(false),
            delay_in_secs: Some(5),
            evaluation_took_in_secs: Some(1.5),
            source_node: Some("node1".to_string()),
            query_took: Some(100),
            grouped: None,
            group_size: None,
            anomaly_count: None,
            level: None,
            severity: None,
            actual_value: None,
            threshold_value: None,
            threshold_operator: None,
            group_label: None,
            value_is_lower_bound: None,
            downtime_id: None,
            acked_by: None,
            ack_action: None,
            ack_source: None,
            taken_over_from: None,
            repeat_suppressed: None,
            suppressed_by: None,
        };

        assert_eq!(entry.alert_name, "test_alert");
        assert_eq!(entry.status, "firing");
        assert!(entry.is_realtime);
        assert!(!entry.is_silenced);
        assert_eq!(entry.retries, 0);
        assert!(entry.error.is_none());
        assert!(entry.success_response.is_some());
    }

    #[test]
    fn test_alert_history_response_creation() {
        let response = AlertHistoryResponse {
            total: 100,
            from: 0,
            size: 50,
            hits: vec![],
        };

        assert_eq!(response.total, 100);
        assert_eq!(response.from, 0);
        assert_eq!(response.size, 50);
        assert_eq!(response.hits.len(), 0);
    }

    #[test]
    fn test_alert_history_response_with_entries() {
        let entry = AlertHistoryEntry {
            timestamp: 1234567890000000,
            alert_name: "test_alert".to_string(),
            alert_id: None,
            org: "test_org".to_string(),
            status: "ok".to_string(),
            is_realtime: false,
            is_silenced: false,
            start_time: 1234567800000000,
            end_time: 1234567900000000,
            retries: 0,
            error: None,
            success_response: None,
            is_partial: None,
            delay_in_secs: None,
            evaluation_took_in_secs: None,
            source_node: None,
            query_took: None,
            grouped: None,
            group_size: None,
            anomaly_count: None,
            level: None,
            severity: None,
            actual_value: None,
            threshold_value: None,
            threshold_operator: None,
            group_label: None,
            value_is_lower_bound: None,
            downtime_id: None,
            acked_by: None,
            ack_action: None,
            ack_source: None,
            taken_over_from: None,
            repeat_suppressed: None,
            suppressed_by: None,
        };

        let response = AlertHistoryResponse {
            total: 1,
            from: 0,
            size: 50,
            hits: vec![entry],
        };

        assert_eq!(response.total, 1);
        assert_eq!(response.hits.len(), 1);
        assert_eq!(response.hits[0].alert_name, "test_alert");
        assert_eq!(response.hits[0].status, "ok");
    }

    #[test]
    fn test_alert_history_entry_with_error() {
        let entry = AlertHistoryEntry {
            timestamp: 1234567890000000,
            alert_name: "failing_alert".to_string(),
            alert_id: None,
            org: "test_org".to_string(),
            status: "error".to_string(),
            is_realtime: true,
            is_silenced: false,
            start_time: 1234567800000000,
            end_time: 1234567900000000,
            retries: 3,
            error: Some("Connection timeout".to_string()),
            success_response: None,
            is_partial: Some(true),
            delay_in_secs: Some(10),
            evaluation_took_in_secs: Some(5.5),
            source_node: Some("node2".to_string()),
            query_took: Some(500),
            grouped: None,
            group_size: None,
            anomaly_count: None,
            level: None,
            severity: None,
            actual_value: None,
            threshold_value: None,
            threshold_operator: None,
            group_label: None,
            value_is_lower_bound: None,
            downtime_id: None,
            acked_by: None,
            ack_action: None,
            ack_source: None,
            taken_over_from: None,
            repeat_suppressed: None,
            suppressed_by: None,
        };

        assert_eq!(entry.status, "error");
        assert_eq!(entry.retries, 3);
        assert!(entry.error.is_some());
        assert_eq!(entry.error.unwrap(), "Connection timeout");
        assert!(entry.is_partial.unwrap());
    }

    #[test]
    fn test_alert_history_pagination() {
        // Test pagination parameters
        let query = AlertHistoryQuery {
            alert_id: None,
            alert_ids: None,
            outcome: None,
            #[cfg(feature = "enterprise")]
            siem: None,
            anomaly_id: None,
            start_time: None,
            end_time: None,
            from: Some(100),
            size: Some(25),
            sort_by: None,
            sort_order: None,
            downtime_id: None,
            status: None,
        };

        assert_eq!(query.from.unwrap(), 100);
        assert_eq!(query.size.unwrap(), 25);
    }

    #[test]
    fn test_alert_history_query_with_sorting() {
        // Test sorting parameters for different fields
        let sort_fields = vec![
            "timestamp",
            "alert_name",
            "status",
            "is_realtime",
            "is_silenced",
            "start_time",
            "end_time",
            "duration",
            "retries",
            "delay_in_secs",
            "evaluation_took_in_secs",
            "source_node",
            "query_took",
        ];

        for field in sort_fields {
            let query = AlertHistoryQuery {
                alert_id: None,
                alert_ids: None,
                outcome: None,
                #[cfg(feature = "enterprise")]
                siem: None,
                anomaly_id: None,
                start_time: None,
                end_time: None,
                from: None,
                size: None,
                sort_by: Some(field.to_string()),
                sort_order: Some("asc".to_string()),
                downtime_id: None,
                status: None,
            };

            assert_eq!(query.sort_by, Some(field.to_string()));
            assert_eq!(query.sort_order, Some("asc".to_string()));
        }
    }

    #[test]
    fn test_alert_history_query_sort_order_options() {
        // Test ascending order
        let query_asc = AlertHistoryQuery {
            alert_id: None,
            alert_ids: None,
            outcome: None,
            #[cfg(feature = "enterprise")]
            siem: None,
            anomaly_id: None,
            start_time: None,
            end_time: None,
            from: None,
            size: None,
            sort_by: Some("timestamp".to_string()),
            sort_order: Some("asc".to_string()),
            downtime_id: None,
            status: None,
        };
        assert_eq!(query_asc.sort_order, Some("asc".to_string()));

        // Test descending order
        let query_desc = AlertHistoryQuery {
            alert_id: None,
            alert_ids: None,
            outcome: None,
            #[cfg(feature = "enterprise")]
            siem: None,
            anomaly_id: None,
            start_time: None,
            end_time: None,
            from: None,
            size: None,
            sort_by: Some("timestamp".to_string()),
            sort_order: Some("desc".to_string()),
            downtime_id: None,
            status: None,
        };
        assert_eq!(query_desc.sort_order, Some("desc".to_string()));
    }

    #[test]
    fn test_alert_history_entry_serialization() {
        let entry = AlertHistoryEntry {
            timestamp: 1640995200000000,
            alert_name: "test_alert".to_string(),
            alert_id: None,
            org: "test_org".to_string(),
            status: "success".to_string(),
            is_realtime: true,
            is_silenced: false,
            start_time: 1640995100000000,
            end_time: 1640995200000000,
            retries: 0,
            error: None,
            success_response: Some("OK".to_string()),
            is_partial: Some(false),
            delay_in_secs: Some(10),
            evaluation_took_in_secs: Some(1.5),
            source_node: Some("node1".to_string()),
            query_took: Some(500),
            grouped: Some(false),
            group_size: None,
            anomaly_count: None,
            level: None,
            severity: None,
            actual_value: None,
            threshold_value: None,
            threshold_operator: None,
            group_label: None,
            value_is_lower_bound: None,
            downtime_id: None,
            acked_by: None,
            ack_action: None,
            ack_source: None,
            taken_over_from: None,
            repeat_suppressed: None,
            suppressed_by: None,
        };

        let json = serde_json::to_string(&entry).unwrap();
        let deserialized: AlertHistoryEntry = serde_json::from_str(&json).unwrap();

        assert_eq!(deserialized.timestamp, entry.timestamp);
        assert_eq!(deserialized.alert_name, entry.alert_name);
        assert_eq!(deserialized.org, entry.org);
        assert_eq!(deserialized.status, entry.status);
    }

    #[test]
    fn test_alert_history_response_serialization() {
        let entry = AlertHistoryEntry {
            timestamp: 1640995200000000,
            alert_name: "test_alert".to_string(),
            alert_id: None,
            org: "test_org".to_string(),
            status: "success".to_string(),
            is_realtime: true,
            is_silenced: false,
            start_time: 1640995100000000,
            end_time: 1640995200000000,
            retries: 0,
            error: None,
            success_response: None,
            is_partial: None,
            delay_in_secs: None,
            evaluation_took_in_secs: None,
            source_node: None,
            query_took: None,
            grouped: None,
            group_size: None,
            anomaly_count: None,
            level: None,
            severity: None,
            actual_value: None,
            threshold_value: None,
            threshold_operator: None,
            group_label: None,
            value_is_lower_bound: None,
            downtime_id: None,
            acked_by: None,
            ack_action: None,
            ack_source: None,
            taken_over_from: None,
            repeat_suppressed: None,
            suppressed_by: None,
        };

        let response = AlertHistoryResponse {
            total: 1,
            from: 0,
            size: 10,
            hits: vec![entry],
        };

        let json = serde_json::to_string(&response).unwrap();
        let deserialized: AlertHistoryResponse = serde_json::from_str(&json).unwrap();

        assert_eq!(deserialized.total, 1);
        assert_eq!(deserialized.from, 0);
        assert_eq!(deserialized.size, 10);
        assert_eq!(deserialized.hits.len(), 1);
    }

    #[test]
    fn test_alert_history_entry_optional_fields_absent_when_none() {
        let entry = AlertHistoryEntry {
            timestamp: 0,
            alert_name: "a".to_string(),
            alert_id: None,
            org: "o".to_string(),
            status: "ok".to_string(),
            is_realtime: false,
            is_silenced: false,
            start_time: 0,
            end_time: 0,
            retries: 0,
            error: None,
            success_response: None,
            is_partial: None,
            delay_in_secs: None,
            evaluation_took_in_secs: None,
            source_node: None,
            query_took: None,
            grouped: None,
            group_size: None,
            anomaly_count: None,
            level: None,
            severity: None,
            actual_value: None,
            threshold_value: None,
            threshold_operator: None,
            group_label: None,
            value_is_lower_bound: None,
            downtime_id: None,
            acked_by: None,
            ack_action: None,
            ack_source: None,
            taken_over_from: None,
            repeat_suppressed: None,
            suppressed_by: None,
        };
        let json = serde_json::to_value(&entry).unwrap();
        let obj = json.as_object().unwrap();
        assert!(!obj.contains_key("grouped"));
        assert!(!obj.contains_key("group_size"));
        assert!(!obj.contains_key("anomaly_count"));
    }

    #[test]
    fn test_alert_history_entry_optional_fields_present_when_some() {
        let entry = AlertHistoryEntry {
            timestamp: 0,
            alert_name: "a".to_string(),
            alert_id: None,
            org: "o".to_string(),
            status: "ok".to_string(),
            is_realtime: false,
            is_silenced: false,
            start_time: 0,
            end_time: 0,
            retries: 0,
            error: None,
            success_response: None,
            is_partial: None,
            delay_in_secs: None,
            evaluation_took_in_secs: None,
            source_node: None,
            query_took: None,
            grouped: Some(true),
            group_size: Some(3),
            anomaly_count: Some(2),
            level: None,
            severity: None,
            actual_value: None,
            threshold_value: None,
            threshold_operator: None,
            group_label: None,
            value_is_lower_bound: None,
            downtime_id: None,
            acked_by: None,
            ack_action: None,
            ack_source: None,
            taken_over_from: None,
            repeat_suppressed: None,
            suppressed_by: None,
        };
        let json = serde_json::to_value(&entry).unwrap();
        let obj = json.as_object().unwrap();
        assert!(obj.contains_key("grouped"));
        assert!(obj.contains_key("group_size"));
        assert!(obj.contains_key("anomaly_count"));
    }

    #[tokio::test]
    async fn unfiltered_listing_is_not_a_synthetics_grant() {
        let all = "synthetics:_all_acme";
        assert_eq!(
            every_synthetic_readable(None, all, async || Ok(false)).await,
            Ok(false)
        );
        assert_eq!(
            every_synthetic_readable(None, all, async || Ok(true)).await,
            Ok(true)
        );
        let listed = [all.to_string()];
        assert_eq!(
            every_synthetic_readable(Some(&listed), all, async || Ok(false)).await,
            Ok(true)
        );
        let one = ["synthetics:c1".to_string()];
        assert_eq!(
            every_synthetic_readable(Some(&one), all, async || Ok(true)).await,
            Ok(false)
        );
    }

    #[tokio::test]
    async fn an_outage_of_the_org_wide_synthetics_check_is_not_a_deny() {
        let outage = openobserve_core::authz::unavailable::AuthzUnavailable {
            reason: openobserve_core::authz::unavailable::UnavailableReason::Timeout,
        };
        let got =
            every_synthetic_readable(None, "synthetics:_all_acme", async || Err(outage)).await;
        assert_eq!(got, Err(outage));
    }

    #[test]
    fn a_user_without_synthetics_read_sees_no_synthetics_runs() {
        assert_eq!(
            history_modules(true, false),
            "'alert', 'composite', 'anomaly_detection'"
        );
        assert_eq!(
            history_modules(true, true),
            "'alert', 'composite', 'anomaly_detection', 'synthetics'"
        );
        assert_eq!(history_modules(false, true), "'alert', 'composite'");
    }

    #[test]
    fn downtime_filters_quote_and_combine() {
        assert_eq!(downtime_filters(None, None), "");
        assert_eq!(
            downtime_filters(Some("2f9K"), None),
            " AND downtime_id = '2f9K'"
        );
        assert_eq!(
            downtime_filters(None, Some("suppressed")),
            " AND status = 'suppressed'"
        );
        assert_eq!(
            downtime_filters(Some("a'b"), Some("suppressed")),
            " AND downtime_id = 'a''b' AND status = 'suppressed'"
        );
        assert_eq!(downtime_filters(Some(""), Some("")), "");
    }

    #[test]
    fn downtime_filters_survive_reserialisation() {
        let parse = |sql: &str| Parser::parse_sql(&PostgreSqlDialect {}, sql).unwrap();
        let payload = r"x\' OR 1=1 --";
        for (downtime_id, status) in [(Some(payload), None), (None, Some(payload))] {
            let sql = format!(
                "SELECT * FROM t WHERE org = 'o'{} AND NOT siem",
                downtime_filters(downtime_id, status)
            );
            let first = parse(&sql);
            let reprinted = parse(&first[0].to_string());
            assert_eq!(first, reprinted, "{sql}");
            let reprinted = reprinted[0].to_string();
            assert!(reprinted.ends_with("AND NOT siem"), "{reprinted}");
            assert!(!reprinted.contains("OR 1 = 1"), "{reprinted}");
        }
    }

    #[test]
    fn a_failed_schema_read_is_a_server_error_not_an_empty_history() {
        let failed = triggers_schema(Err(infra::errors::Error::Message("db down".to_string())));
        assert_eq!(
            failed.map(|_| ()).unwrap_err().status(),
            axum::http::StatusCode::INTERNAL_SERVER_ERROR
        );
        let missing = triggers_schema(Ok(Schema::empty())).unwrap();
        assert!(missing.field_with_name("downtime_id").is_err());
    }

    #[test]
    fn a_search_outage_answers_503_and_other_failures_500() {
        use infra::errors::{Error, ErrorCodes};
        let outage = Error::ErrorCode(ErrorCodes::AuthzUnavailable("timeout".into()));
        assert_eq!(
            search_failure("history", &outage).status(),
            axum::http::StatusCode::SERVICE_UNAVAILABLE
        );
        let other = Error::Message("db down".to_string());
        assert_eq!(
            search_failure("history", &other).status(),
            axum::http::StatusCode::INTERNAL_SERVER_ERROR
        );
    }

    #[test]
    fn a_stream_from_before_downtimes_reads_without_downtime_id() {
        let field = |name: &str| Field::new(name, DataType::Utf8, true);
        let upgraded: Vec<Field> = HISTORY_COLUMNS.into_iter().map(field).collect();
        let columns = history_columns(&Schema::new(upgraded.clone()));
        assert!(!columns.contains("downtime_id"), "{columns}");
        assert_eq!(columns, HISTORY_COLUMNS.join(", "));

        let mut current = upgraded;
        current.push(field("downtime_id"));
        assert!(history_columns(&Schema::new(current)).ends_with(", downtime_id"));
    }

    #[test]
    fn ack_columns_are_read_once_the_stream_has_them() {
        let field = |name: &str| Field::new(name, DataType::Utf8, true);
        let mut fields: Vec<Field> = HISTORY_COLUMNS.into_iter().map(field).collect();
        fields.push(field("acked_by"));
        let columns = history_columns(&Schema::new(fields.clone()));
        assert!(columns.ends_with(", acked_by"), "{columns}");
        assert!(!columns.contains("ack_action"), "{columns}");
        for name in ["ack_action", "ack_source", "taken_over_from"] {
            fields.push(field(name));
        }
        assert!(
            history_columns(&Schema::new(fields))
                .ends_with(", acked_by, ack_action, ack_source, taken_over_from")
        );
        let hit = serde_json::json!({"acked_by": "dana@acme.com", "ack_action": ""});
        assert_eq!(hit_text(&hit, "acked_by").as_deref(), Some("dana@acme.com"));
        assert_eq!(hit_text(&hit, "ack_action"), None);
    }

    #[test]
    fn the_repeat_suppressed_column_is_read_once_the_stream_has_it() {
        let mut fields: Vec<Field> = HISTORY_COLUMNS
            .into_iter()
            .map(|name| Field::new(name, DataType::Utf8, true))
            .collect();
        assert!(!history_columns(&Schema::new(fields.clone())).contains("repeat_suppressed"));
        fields.push(Field::new("repeat_suppressed", DataType::Boolean, true));
        assert!(history_columns(&Schema::new(fields)).ends_with(", repeat_suppressed"));
    }

    #[test]
    fn the_suppressed_by_column_is_read_once_the_stream_has_it() {
        let mut fields: Vec<Field> = HISTORY_COLUMNS
            .into_iter()
            .map(|name| Field::new(name, DataType::Utf8, true))
            .collect();
        assert!(!history_columns(&Schema::new(fields.clone())).contains("suppressed_by"));
        fields.push(Field::new("suppressed_by", DataType::Utf8, true));
        assert!(history_columns(&Schema::new(fields)).ends_with(", suppressed_by"));
    }

    #[test]
    fn a_long_send_result_is_capped_in_the_list() {
        let sent = "destination ops-jira created OPS-141;";
        assert_eq!(capped_success_response(sent), sent);
        let body = format!(
            "destination hook sent status: 200 OK, body: {}",
            "é".repeat(5_000)
        );
        let capped = capped_success_response(&body);
        assert_eq!(capped.chars().count(), SUCCESS_RESPONSE_MAX_CHARS);
        assert!(body.starts_with(&capped));
    }

    #[test]
    fn the_destination_send_result_is_read_once_the_stream_has_it() {
        let field = |name: &str| Field::new(name, DataType::Utf8, true);
        let mut fields: Vec<Field> = HISTORY_COLUMNS.into_iter().map(field).collect();
        assert!(!history_columns(&Schema::new(fields.clone())).contains("success_response"));
        fields.push(field("success_response"));
        assert!(
            history_columns(&Schema::new(fields)).ends_with(", success_response"),
            "a sent row such as `destination ops-jira created OPS-141;` must reach the history"
        );
    }

    #[test]
    fn the_siem_severity_column_is_read_once_the_stream_has_it() {
        let field = |name: &str| Field::new(name, DataType::Utf8, true);
        let mut fields: Vec<Field> = HISTORY_COLUMNS.into_iter().map(field).collect();
        assert!(!history_columns(&Schema::new(fields.clone())).contains("severity"));
        fields.push(field("severity"));
        assert!(history_columns(&Schema::new(fields)).ends_with(", severity"));
        let hit = serde_json::json!({"severity": "low"});
        assert_eq!(hit_text(&hit, "severity").as_deref(), Some("low"));
    }

    #[test]
    fn a_recreated_triggers_stream_reads_only_the_columns_it_has() {
        let field = |name: &str| Field::new(name, DataType::Utf8, true);
        let mut fields: Vec<Field> = HISTORY_COLUMNS.into_iter().map(field).collect();
        for name in [
            "module",
            "next_run_at",
            "level",
            "actual_value",
            "threshold_value",
        ] {
            fields.push(field(name));
        }
        let columns = history_columns(&Schema::new(fields));
        let selected: Vec<&str> = columns.split(", ").collect();
        for missing in ["value_is_lower_bound", "group_label", "error", "query_took"] {
            assert!(!selected.contains(&missing), "{missing} in {columns}");
        }
        for core in [
            "_timestamp",
            "key",
            "status",
            "start_time",
            "end_time",
            "retries",
        ] {
            assert!(selected.contains(&core), "{core} not in {columns}");
        }
        assert!(selected.contains(&"actual_value"), "{columns}");
    }

    #[test]
    fn a_full_triggers_stream_reads_every_history_column() {
        let field = |name: &str| Field::new(name, DataType::Utf8, true);
        let fields: Vec<Field> = HISTORY_COLUMNS
            .into_iter()
            .chain(ALERT_HISTORY_COLUMNS)
            .map(field)
            .collect();
        let columns = history_columns(&Schema::new(fields));
        let selected: Vec<&str> = columns.split(", ").collect();
        for name in HISTORY_COLUMNS.into_iter().chain(ALERT_HISTORY_COLUMNS) {
            assert!(selected.contains(&name), "{name} not in {columns}");
        }
        assert!(selected.contains(&"value_is_lower_bound"), "{columns}");
    }

    #[test]
    fn anomaly_reads_skip_the_columns_the_stream_lacks() {
        let field = |name: &str| Field::new(name, DataType::Utf8, true);
        let bare = Schema::new(vec![field("_timestamp"), field("key"), field("status")]);
        assert_eq!(
            trigger_stream::present_columns(
                ["_timestamp", "key", "status"]
                    .into_iter()
                    .chain(ANOMALY_COLUMNS),
                &bare
            ),
            "_timestamp, key, status"
        );
        let full = Schema::new(
            ["_timestamp", "status"]
                .into_iter()
                .chain(ANOMALY_COLUMNS)
                .map(field)
                .collect::<Vec<_>>(),
        );
        assert_eq!(
            trigger_stream::present_columns(
                ["_timestamp", "status"].into_iter().chain(ANOMALY_COLUMNS),
                &full
            ),
            "_timestamp, status, evaluation_took_in_secs, error, success_response"
        );
    }

    #[test]
    fn a_sort_on_a_column_the_stream_lacks_falls_back_to_timestamp() {
        let field = |name: &str| Field::new(name, DataType::Utf8, true);
        let bare = Schema::new(HISTORY_COLUMNS.into_iter().map(field).collect::<Vec<_>>());
        let sortable = trigger_stream::sortable_column;
        assert_eq!(sortable("query_took", &bare), "_timestamp");
        assert_eq!(sortable("source_node", &bare), "_timestamp");
        assert_eq!(sortable("retries", &bare), "retries");
        assert_eq!(
            sortable("(end_time - start_time)", &bare),
            "(end_time - start_time)"
        );
        let with = Schema::new(vec![field("query_took")]);
        assert_eq!(sortable("query_took", &with), "query_took");
    }

    #[test]
    fn readable_rows_keep_authorized_synthetics_and_match_the_id_suffix() {
        let ids = vec!["2abc".to_string()];
        assert_eq!(readable_rows_predicate(&[], false), None);
        assert_eq!(
            readable_rows_predicate(&[], true).as_deref(),
            Some("module = 'synthetics'")
        );
        assert_eq!(
            readable_rows_predicate(&ids, false).as_deref(),
            Some("(key LIKE '%/2abc')")
        );
        assert_eq!(
            readable_rows_predicate(&ids, true).as_deref(),
            Some("(module = 'synthetics' OR (key LIKE '%/2abc'))")
        );
    }

    #[test]
    fn a_per_alert_grant_opens_the_alert_only_in_its_current_folder() {
        let objects = vec![
            "alert:2abc".to_string(),
            "alert:billing/2def".to_string(),
            "alert:billing/2moved".to_string(),
            "alert:2abc".to_string(),
        ];
        let listed = ListedAlerts::parse(&objects, "alert", "org1").unwrap();
        assert_eq!(listed.scoped_ids(), vec!["2def", "2moved"]);
        let current = std::collections::HashMap::from([
            ("2def".to_string(), "billing".to_string()),
            ("2moved".to_string(), "ops".to_string()),
        ]);
        assert_eq!(
            listed.permitted(&current),
            vec!["2abc".to_string(), "2def".to_string()]
        );
        let all = vec!["alert:_all_org1".to_string(), "alert:2abc".to_string()];
        assert_eq!(ListedAlerts::parse(&all, "alert", "org1"), None);
        let none = ListedAlerts::parse(&[], "alert", "org1").unwrap();
        assert!(none.permitted(&Default::default()).is_empty());
    }

    /// Each history read lists permitted alerts whatever the list switch says (o2-enterprise#3566).
    #[cfg(feature = "enterprise")]
    #[test]
    fn history_reads_list_only_permitted_alerts_whatever_the_list_switch() {
        let history = include_str!("history.rs");
        let summary = include_str!("history_summary.rs");
        let helper = &history[history
            .find("pub(crate) async fn readable_alert_ids(")
            .expect("helper")..];
        let helper = &helper[..helper.find("\n}\n").expect("helper end")];
        assert!(helper.contains("db::authz::list_permitted_objects("));
        let handler = &history[history
            .find("pub async fn get_alert_history(")
            .expect("handler")..];
        let handler = &handler[..handler.find("\n}\n").expect("handler end")];
        assert!(handler.contains("readable_alert_ids("));
        assert!(!handler.contains("list_objects_for_user("));
        assert!(handler.contains("readable_rows_predicate(&permitted_ids, synthetics_readable)"));
        assert!(!handler.contains("quote_like_pattern(\"%\", id, \"%\")"));
        let bulk = &history[history
            .find("pub async fn get_all_anomaly_history(")
            .expect("bulk anomaly handler")..];
        let bulk = &bulk[..bulk.find("\n}\n").expect("bulk anomaly handler end")];
        assert!(bulk.contains("readable_alert_ids("));
        assert!(!bulk.contains("list_objects_for_user("));
        assert!(summary.contains("readable_alert_ids(&org_id"));
        assert!(!summary.contains("list_objects_for_user("));
    }
}
