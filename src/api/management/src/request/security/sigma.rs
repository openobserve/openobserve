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

use std::collections::HashMap;

use axum::{
    Json,
    extract::{Path, Query, rejection::JsonRejection},
    response::Response,
};
use config::{
    meta::{
        alerts::alert::Alert, search::Request as SearchRequest,
        self_reporting::usage::SIEM_TRIGGERS_STREAM, stream::StreamType,
    },
    utils::sql::{quote_identifier, quote_like_pattern, quote_sql_string},
};
use o2_enterprise::enterprise::security::{
    detection::GROUP_BY_ATTRIBUTE,
    sigma::{
        self, ApplicableRule, CatalogRule, MitreCoverage,
        attack::{MatrixDetection, matrix_detection},
        catalog::{self, SourceLogsource},
        compile::{CompiledSigma, UnseenField},
        content::{self, Attribution},
        correlation::{CompiledCorrelation, FiredGroup, fired_groups},
        types::SigmaRule,
    },
};
use openobserve_api_common::extractors::Headers;
use openobserve_core::{
    alerts::alert::{detection_streams, get_by_id},
    auth::UserEmail,
    authz::unavailable::{
        AuthzUnavailable, authz_unavailable_response, require_permission, search_unavailable,
    },
};
use search_service::input::SearchInput;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::try_security_allowed;
use crate::{
    common::meta::http::HttpResponse as MetaHttpResponse, request::alerts::history::FIRING_STATUSES,
};

/// Pasted rules are hand-written YAML; anything larger is not a rule.
const MAX_RULE_YAML: usize = 256 * 1024;

/// Evidence rows shown per fired group.
const EVIDENCE_ROWS: i64 = 50;

/// How far a trigger row's claim time may sit from the case's firing time, the same claim.
const FIRING_TOLERANCE_US: i64 = 5_000_000;

/// How long after its claim a run may start and stamp its trigger row.
const MAX_QUEUE_US: i64 = 10 * 60_000_000;

/// Trigger rows read around a firing time: one per run, plus acknowledgements.
const FIRING_CANDIDATES: i64 = 50;

/// A suppressed run still fired; the alert history's firing statuses cover the rest.
const SUPPRESSED: &str = "suppressed";

#[derive(Debug, Serialize)]
pub struct SigmaCatalogError {
    pub message: String,
    pub yaml: String,
}

#[derive(Debug, Serialize)]
pub struct SigmaCatalogResponse {
    /// Single-event rules, then correlations.
    pub rules: Vec<CatalogRule>,
    /// Deprecated rules: never offered for install, listed so their detections can be flagged.
    pub deprecated: Vec<CatalogRule>,
    /// Shipped rules that failed to parse, surfaced rather than dropped.
    pub errors: Vec<SigmaCatalogError>,
}

#[derive(Debug, Default, Deserialize)]
pub struct SigmaCompileRequest {
    /// A pasted rule or correlation file; takes precedence over `rule_id`.
    #[serde(default)]
    pub rule_yaml: Option<String>,
    /// A catalog rule's key (its id, else its title).
    #[serde(default)]
    pub rule_id: Option<String>,
    /// The classifier's source type id; unknown or empty compiles with no source.
    #[serde(default)]
    pub source_type: Option<String>,
    #[serde(default)]
    pub stream: Option<String>,
    /// Defaults to logs.
    #[serde(default)]
    pub stream_type: Option<String>,
    /// The stream's columns; loaded from its schema when omitted.
    #[serde(default)]
    pub fields: Option<Vec<String>>,
    /// Column to stored type; loaded with the schema when `fields` is omitted.
    #[serde(default)]
    pub field_types: Option<HashMap<String, String>>,
    /// With no rule named, list runnability and reasons only, without predicates or SQL.
    #[serde(default)]
    pub summary: bool,
}

/// The OCSF class guard a rule runs under on an OCSF-native stream.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OcsfBridge {
    pub class_uid: u32,
    pub activity_id: Option<u32>,
    pub product: Option<String>,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SigmaCompileResponse {
    /// The rule that was compiled.
    pub rule: Option<CatalogRule>,
    pub compiled: Option<CompiledSigma>,
    /// The grouped SQL, for a correlation rule on a named stream.
    pub correlation: Option<CompiledCorrelation>,
    /// Set when runnable on a named stream; a detection saves it as its SQL.
    pub sql: Option<String>,
    /// Host and user columns the query projects so its firings group into one case.
    pub entity_fields: Vec<String>,
    /// False when the rule was written for another logsource than the source's.
    pub applies: bool,
    pub ocsf_bridge: Option<OcsfBridge>,
    /// When no rule is named, every catalog rule for the source, runnable and most severe first.
    pub applicable: Vec<ApplicableRule>,
    /// Why a pasted rule did not parse.
    pub parse_error: Option<String>,
    /// Columns no event has carried yet; a detection creates them so it is armed before the first.
    pub unseen_fields: Vec<UnseenField>,
}

#[derive(Debug, Deserialize)]
pub struct EvidenceParams {
    /// The firing's trigger-row timestamp, in microseconds.
    pub firing_time: i64,
    /// The run's evaluated window, in microseconds; used when the firing stored no groups.
    pub start_time: i64,
    pub end_time: i64,
    /// The case's first and last event, so a run's other cases' evidence stays out of it.
    #[serde(default)]
    pub case_first: Option<i64>,
    #[serde(default)]
    pub case_last: Option<i64>,
}

/// The trigger row nearest a firing: its stored groups, if any, and the window it evaluated.
#[derive(Debug, Default, PartialEq)]
struct StoredFiring {
    groups: Option<Vec<FiredGroup>>,
    window: Option<(i64, i64)>,
}

/// One group a firing fired on and the events behind it.
#[derive(Debug, Serialize)]
pub struct EvidenceGroup {
    #[serde(flatten)]
    pub group: FiredGroup,
    pub sql: String,
    pub rows: Vec<Value>,
}

#[derive(Debug, Default, Serialize)]
pub struct DetectionEvidence {
    pub stream: String,
    pub correlation: bool,
    /// False when the firing predates stored groups, so they were re-derived from its window.
    pub stored: bool,
    pub groups: Vec<EvidenceGroup>,
    /// Who wrote the rule; DRL 1.1 asks for the author wherever matches are shown.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attribution: Option<Attribution>,
    /// Why there is no evidence query, such as a rule that no longer compiles on the stream.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

pub async fn get_catalog(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    if let Err(res) = require_permission(
        try_security_allowed(&org_id, &user_email.user_id, "GET").await,
        "The detection catalog needs the Security permission",
    ) {
        return res;
    }
    let errors = catalog::catalog_errors()
        .iter()
        .chain(catalog::correlation_catalog_errors())
        .map(|e| SigmaCatalogError {
            message: e.message.clone(),
            yaml: e.yaml.clone(),
        })
        .collect();
    MetaHttpResponse::json(SigmaCatalogResponse {
        rules: catalog::detection_catalog()
            .iter()
            .map(sigma::catalog_rule)
            .collect(),
        deprecated: catalog::deprecated_catalog()
            .iter()
            .map(sigma::catalog_rule)
            .collect(),
        errors,
    })
}

pub async fn compile(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    body: Result<Json<SigmaCompileRequest>, JsonRejection>,
) -> Response {
    if let Err(res) = require_permission(
        try_security_allowed(&org_id, &user_email.user_id, "GET").await,
        "Compiling detections needs the Security permission",
    ) {
        return res;
    }
    let Json(req) = match body {
        Ok(body) => body,
        Err(e) => return MetaHttpResponse::bad_request(e.body_text()),
    };
    if req
        .rule_yaml
        .as_ref()
        .is_some_and(|y| y.len() > MAX_RULE_YAML)
    {
        return MetaHttpResponse::bad_request("rule_yaml is too large");
    }
    let stream = req.stream.clone().unwrap_or_default();
    let stream_type = StreamType::from(req.stream_type.as_deref().unwrap_or("logs"));
    if req.fields.is_none()
        && !stream.is_empty()
        && let Err(denied) =
            guard_schema_read(&org_id, &user_email.user_id, &stream, stream_type).await
    {
        return denied;
    }
    let source = stream_source(&org_id, &stream, req.source_type.as_deref()).await;
    let (fields, field_types) = match req.fields.clone() {
        Some(fields) => (fields, req.field_types.clone()),
        None if !stream.is_empty() => {
            match infra::schema::get(&org_id, &stream, stream_type).await {
                Ok(schema) => schema_fields(&schema),
                Err(e) => {
                    return MetaHttpResponse::internal_error(format!(
                        "Failed to read the stream schema: {e}"
                    ));
                }
            }
        }
        None => (Vec::new(), None),
    };
    match respond(
        &req,
        source.as_ref(),
        &stream,
        &fields,
        field_types.as_ref(),
    ) {
        Ok(response) => MetaHttpResponse::json(response),
        Err(response) => response,
    }
}

#[utoipa::path(
    get,
    path = "/{org_id}/security/mitre/coverage",
    context_path = "/api",
    tag = "Security",
    operation_id = "GetMitreCoverage",
    summary = "ATT&CK coverage of the catalog and the org's detections",
    description = "The ATT&CK Enterprise matrix with the shipped Sigma rules (correlations included) and the org's SIEM detections placed on it, and the coverage summary; firing counts are not included",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = MitreCoverage),
        (status = 403, description = "Forbidden", content_type = "application/json"),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true, "category": "security", "description": "MITRE ATT&CK coverage: which tactics and techniques the shipped Sigma rules and the org's SIEM detections cover, with a summary"}))
    ),
)]
pub async fn get_mitre_coverage(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    if let Err(res) = require_permission(
        try_security_allowed(&org_id, &user_email.user_id, "GET").await,
        "ATT&CK coverage needs the Security permission",
    ) {
        return res;
    }
    let detections = siem_detections(&org_id).await;
    MetaHttpResponse::json(sigma::coverage(&detections, &[]))
}

pub async fn get_detection_evidence(
    Path((org_id, alert_id)): Path<(String, String)>,
    Query(params): Query<EvidenceParams>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    let user_id = user_email.user_id;
    if let Err(res) = require_permission(
        try_security_allowed(&org_id, &user_id, "GET").await,
        "Detection evidence needs the Security permission",
    ) {
        return res;
    }
    let Ok(id) = alert_id.parse() else {
        return MetaHttpResponse::not_found(format!("No detection {alert_id}"));
    };
    let conn = infra::db::get_orm_client_ro().await;
    let (folder, alert) = match get_by_id(conn, &org_id, id).await {
        Ok((folder, alert)) if super::marks_siem(alert.context_attributes.as_ref()) => {
            (folder, alert)
        }
        _ => return MetaHttpResponse::not_found(format!("No detection {alert_id}")),
    };
    if let Err(resp) =
        super::guard_alert_read(&org_id, &user_id, &alert_id, &folder.folder_id).await
    {
        return resp;
    }
    let streams = detection_streams(&alert);
    if let Err(resp) =
        super::guard_stream_reads(&org_id, &user_id, streams.iter().map(String::as_str)).await
    {
        return resp;
    }
    let attrs = alert.context_attributes.clone().unwrap_or_default();
    let attr = |key: &str| attrs.get(key).cloned().unwrap_or_default();
    let stream = alert.stream_name.clone();
    if attr("sigma_yaml").trim().is_empty() {
        return ruleless_evidence(&org_id, &user_id, &alert, &streams, &params).await;
    }
    let rule = match sigma::parse_any(&attr("sigma_yaml")) {
        Ok(rule) => rule,
        Err(e) => return MetaHttpResponse::bad_request(format!("The detection's rule: {e}")),
    };
    let source = stream_source(&org_id, &stream, Some(&attr("source_type"))).await;
    let (fields, field_types) = match infra::schema::get(&org_id, &stream, StreamType::Logs).await {
        Ok(schema) => schema_fields(&schema),
        Err(e) => {
            return MetaHttpResponse::internal_error(format!(
                "Failed to read the stream schema: {e}"
            ));
        }
    };
    let compiled = sigma::compile_rule(
        &rule,
        source.as_ref(),
        &stream,
        &fields,
        field_types.as_ref(),
    );
    let mut evidence = DetectionEvidence {
        stream: stream.clone(),
        correlation: rule.correlation.is_some(),
        attribution: content::attribution_of(&attrs, rule.author.as_deref()),
        ..Default::default()
    };
    let firing = match stored_firing(&org_id, &user_id, &alert_id, params.firing_time).await {
        Ok(firing) => firing.unwrap_or_default(),
        Err(outage) => return authz_unavailable_response(outage),
    };
    let case_span = params.case_first.zip(params.case_last);
    let (start_time, end_time) = within_case(
        firing
            .window
            .unwrap_or((params.start_time, params.end_time)),
        case_span,
    );
    // Stored groups none of which meet the case are another case's; the case's span is re-read.
    let stored = firing
        .groups
        .map(|groups| groups_of_case(groups, case_span))
        .filter(|groups| !groups.is_empty());
    evidence.stored = stored.is_some();
    let groups = match stored {
        Some(groups) => groups,
        None => match &compiled.correlation {
            Some(correlation) if correlation.runnable => {
                let rows = match try_search_rows(
                    &org_id,
                    &user_id,
                    &stream,
                    correlation.sql.clone(),
                    start_time,
                    end_time,
                    sigma::correlation::MAX_FIRED_GROUPS as i64,
                )
                .await
                {
                    Ok(rows) => rows.unwrap_or_default(),
                    Err(outage) => return authz_unavailable_response(outage),
                };
                let rows: Vec<Map<String, Value>> = rows
                    .into_iter()
                    .filter_map(|r| r.as_object().cloned())
                    .collect();
                fired_groups(&rows)
            }
            Some(_) => Vec::new(),
            // The window is half-open and a group's last_seen inclusive.
            None => vec![FiredGroup {
                values: Map::new(),
                first_seen: start_time,
                last_seen: end_time.saturating_sub(1),
                event_count: 0,
            }],
        },
    };
    let queries = match sigma::evidence_queries(
        &rule,
        source.as_ref(),
        &stream,
        &fields,
        field_types.as_ref(),
        &groups,
    ) {
        Ok(queries) => queries,
        Err(reason) => {
            evidence.error = Some(reason);
            return MetaHttpResponse::json(evidence);
        }
    };
    let queries = queries.into_iter().map(|sql| vec![(stream.clone(), sql)]);
    evidence_response(&org_id, &user_id, evidence, groups.into_iter().zip(queries)).await
}

/// Evidence of a detection with no Sigma rule: the rows of each stored group, by its group columns.
async fn ruleless_evidence(
    org_id: &str,
    user_id: &str,
    alert: &Alert,
    streams: &[String],
    params: &EvidenceParams,
) -> Response {
    let id = alert.id.map(|id| id.to_string()).unwrap_or_default();
    let firing = match stored_firing(org_id, user_id, &id, params.firing_time).await {
        Ok(firing) => firing.unwrap_or_default(),
        Err(outage) => return authz_unavailable_response(outage),
    };
    let groups = groups_of_case(
        firing.groups.unwrap_or_default(),
        params.case_first.zip(params.case_last),
    );
    let mut evidence = DetectionEvidence {
        stream: alert.stream_name.clone(),
        stored: !groups.is_empty(),
        ..Default::default()
    };
    if groups.is_empty() {
        evidence.error = Some("The matches of this run are no longer stored.".to_string());
        return MetaHttpResponse::json(evidence);
    }
    let columns: Vec<&str> = alert
        .context_attributes
        .as_ref()
        .and_then(|attrs| attrs.get(GROUP_BY_ATTRIBUTE))
        .map(|columns| columns.split(',').map(str::trim).collect())
        .unwrap_or_default();
    let queried: Vec<_> = groups
        .into_iter()
        .map(|group| {
            let sql = |stream: &String| (stream.clone(), group_rows_sql(stream, &columns, &group));
            let queries = streams.iter().map(sql).collect();
            (group, queries)
        })
        .collect();
    evidence_response(org_id, user_id, evidence, queried).await
}

/// The stored rows whose `columns` hold the group's values.
fn group_rows_sql(stream: &str, columns: &[&str], group: &FiredGroup) -> String {
    let filters: Vec<String> = columns
        .iter()
        .filter_map(|column| {
            let value = group.values.get(*column)?;
            let value = value
                .as_str()
                .map_or_else(|| value.to_string(), str::to_string);
            Some(format!(
                "CAST({} AS VARCHAR) = {}",
                quote_identifier(column),
                quote_sql_string(&value)
            ))
        })
        .collect();
    let stream = quote_identifier(stream);
    if filters.is_empty() {
        return format!("SELECT * FROM {stream}");
    }
    format!("SELECT * FROM {stream} WHERE {}", filters.join(" AND "))
}

/// Runs each group's query per stream over the group's own span and answers with the rows.
async fn evidence_response(
    org_id: &str,
    user_id: &str,
    mut evidence: DetectionEvidence,
    queries: impl IntoIterator<Item = (FiredGroup, Vec<(String, String)>)>,
) -> Response {
    for (group, queries) in queries {
        let mut rows = Vec::new();
        let mut shown = None;
        for (stream, sql) in queries {
            let found = match try_search_rows(
                org_id,
                user_id,
                &stream,
                sql.clone(),
                group.first_seen,
                group.last_seen + 1,
                EVIDENCE_ROWS - rows.len() as i64,
            )
            .await
            {
                Ok(found) => found.unwrap_or_default(),
                Err(outage) => return authz_unavailable_response(outage),
            };
            // The query shown is the first that found something.
            if shown.is_none() || rows.is_empty() && !found.is_empty() {
                shown = Some(sql);
            }
            rows.extend(found);
            if rows.len() as i64 >= EVIDENCE_ROWS {
                break;
            }
        }
        evidence.groups.push(EvidenceGroup {
            group,
            sql: shown.unwrap_or_default(),
            rows,
        });
    }
    MetaHttpResponse::json(evidence)
}

/// The classifier's source for a stream, marked packed when an OCSF pack is attached to it.
pub(super) async fn stream_source(
    org_id: &str,
    stream: &str,
    requested: Option<&str>,
) -> Option<SourceLogsource> {
    let setting = if stream.is_empty() {
        None
    } else {
        infra::schema::get_settings(org_id, stream, StreamType::Logs)
            .await
            .and_then(|s| s.security.clone())
    };
    let id = requested
        .filter(|id| !id.is_empty())
        .map(str::to_string)
        .or_else(|| setting.as_ref().map(|s| s.source_type.clone()))?;
    let mut source = catalog::source_logsource(&id)?.clone();
    source.packed = setting.is_some_and(|s| !s.pack_id.is_empty());
    Some(source)
}

/// [`super::guard_stream_reads`] for a stream of any type, so a schema read needs a search grant.
async fn guard_schema_read(
    org_id: &str,
    user_id: &str,
    stream: &str,
    stream_type: StreamType,
) -> Result<(), Response> {
    use openobserve_core::authz::{QuerySource, authorize_query_sources, stream_access_forbidden};

    if stream_type == StreamType::Logs {
        return super::guard_stream_reads(org_id, user_id, [stream]).await;
    }
    let source = QuerySource::Stream {
        org_id: org_id.to_string(),
        stream_type,
        name: stream.to_string(),
    };
    authorize_query_sources(user_id, std::slice::from_ref(&source))
        .await
        .map_err(|denied| stream_access_forbidden(org_id, &denied))
}

/// The run row of this firing, the one claimed nearest its time within
/// [`FIRING_TOLERANCE_US`]; `None` when the SIEM run stream is unreadable or holds no such row.
async fn stored_firing(
    org_id: &str,
    user_id: &str,
    alert_id: &str,
    firing_time: i64,
) -> Result<Option<StoredFiring>, AuthzUnavailable> {
    let Ok(schema) = infra::schema::get(org_id, SIEM_TRIGGERS_STREAM, StreamType::Logs).await
    else {
        return Ok(None);
    };
    let optional: String = ["siem_groups", "status", "time_in_queue_ms"]
        .into_iter()
        .filter(|field| schema.field_with_name(field).is_ok())
        .map(|field| format!(", {field}"))
        .collect();
    let pattern = quote_like_pattern("%", alert_id, "%");
    let sql = format!(
        "SELECT _timestamp, start_time, end_time{optional} FROM \"{SIEM_TRIGGERS_STREAM}\" WHERE key LIKE {pattern}"
    );
    let rows = try_search_rows(
        org_id,
        user_id,
        SIEM_TRIGGERS_STREAM,
        sql,
        firing_time - FIRING_TOLERANCE_US,
        firing_time + MAX_QUEUE_US + 1,
        FIRING_CANDIDATES,
    )
    .await?
    .unwrap_or_default();
    Ok(nearest_firing(&rows, firing_time))
}

/// Runs `sql` over the stream with the caller's permissions; `None` when it cannot be read.
pub(super) async fn search_rows(
    org_id: &str,
    user_id: &str,
    stream: &str,
    sql: String,
    start_time: i64,
    end_time: i64,
    size: i64,
) -> Option<Vec<Value>> {
    try_search_rows(org_id, user_id, stream, sql, start_time, end_time, size)
        .await
        .ok()
        .flatten()
}

/// [`search_rows`] with whether the search covered less than the whole window.
pub(super) async fn search_rows_partial(
    org_id: &str,
    user_id: &str,
    stream: &str,
    sql: String,
    (start_time, end_time): (i64, i64),
    size: i64,
) -> Option<(Vec<Value>, bool)> {
    let res = try_search(org_id, user_id, stream, sql, (start_time, end_time), size)
        .await
        .ok()
        .flatten()?;
    Some((res.hits, res.is_partial))
}

/// [`search_rows`], except a permission-service outage is an error rather than no rows.
async fn try_search_rows(
    org_id: &str,
    user_id: &str,
    stream: &str,
    sql: String,
    start_time: i64,
    end_time: i64,
    size: i64,
) -> Result<Option<Vec<Value>>, AuthzUnavailable> {
    let res = try_search(org_id, user_id, stream, sql, (start_time, end_time), size).await?;
    Ok(res.map(|res| res.hits))
}

async fn try_search(
    org_id: &str,
    user_id: &str,
    stream: &str,
    sql: String,
    (start_time, end_time): (i64, i64),
    size: i64,
) -> Result<Option<config::meta::search::Response>, AuthzUnavailable> {
    if search_service::gate::check_search_allowed(org_id, Some((stream, StreamType::Logs))).is_err()
    {
        return Ok(None);
    }
    let req = SearchRequest::new(sql, start_time, end_time).with_size(size);
    let trace_id = config::ider::generate_trace_id();
    let input =
        SearchInput::internal(&trace_id, org_id, StreamType::Logs, req).with_user_id(Some(user_id));
    rows_or_outage(search_service::search(input).await)
}

/// The firing trigger row claimed nearest `firing_time`, with its stored groups and window.
fn nearest_firing(rows: &[Value], firing_time: i64) -> Option<StoredFiring> {
    let micros = |row: &Value, key: &str| row.get(key).and_then(Value::as_i64);
    // A row is stamped when its run starts; the time it queued gives back the claim a case keeps.
    let claimed = |row: &Value| {
        let queued = micros(row, "time_in_queue_ms").unwrap_or_default();
        Some(micros(row, "_timestamp")?.saturating_sub(queued.saturating_mul(1000)))
    };
    let row = rows
        .iter()
        .filter(|row| {
            row.get("status")
                .and_then(Value::as_str)
                .is_none_or(|status| status == SUPPRESSED || FIRING_STATUSES.contains(&status))
        })
        // The Alerts history sends the row's own stamp, which wins over a claim near it.
        .filter_map(|row| {
            if micros(row, "_timestamp")? == firing_time {
                return Some((0, false, row));
            }
            Some((claimed(row)?.abs_diff(firing_time), true, row))
        })
        .filter(|(off, ..)| *off <= FIRING_TOLERANCE_US.unsigned_abs())
        .min_by_key(|(off, inexact, _)| (*inexact, *off))?
        .2;
    let groups = stored_groups(row);
    let window = micros(row, "start_time")
        .zip(micros(row, "end_time"))
        .filter(|(start, end)| 0 < *start && start < end);
    Some(StoredFiring { groups, window })
}

/// `window` cut to the case's event span; the span alone when they do not meet.
fn within_case(window: (i64, i64), case_span: Option<(i64, i64)>) -> (i64, i64) {
    let Some((first, last)) = case_span else {
        return window;
    };
    let cut = (window.0.max(first), window.1.min(last.saturating_add(1)));
    if cut.0 < cut.1 {
        cut
    } else {
        (first, last.saturating_add(1))
    }
}

/// The fired groups within the case's event span, cut to it.
fn groups_of_case(groups: Vec<FiredGroup>, case_span: Option<(i64, i64)>) -> Vec<FiredGroup> {
    let Some((first, last)) = case_span else {
        return groups;
    };
    groups
        .into_iter()
        .filter(|g| g.first_seen <= last && first <= g.last_seen)
        .map(|g| FiredGroup {
            first_seen: g.first_seen.max(first),
            last_seen: g.last_seen.min(last),
            ..g
        })
        .collect()
}

/// The fired groups a trigger row stored; `None` for a row written before they were.
fn stored_groups(row: &Value) -> Option<Vec<FiredGroup>> {
    row.get("siem_groups")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .and_then(|text| serde_json::from_str(text).ok())
}

/// No rows for a failed search, except an outage, which must not read as an empty answer.
fn rows_or_outage<T>(
    result: Result<T, infra::errors::Error>,
) -> Result<Option<T>, AuthzUnavailable> {
    match result {
        Ok(rows) => Ok(Some(rows)),
        Err(e) => search_unavailable(&e).map_or(Ok(None), Err),
    }
}

/// The org's SIEM detections, as the matrix reads them, from the alert cache.
async fn siem_detections(org_id: &str) -> Vec<MatrixDetection> {
    let prefix = format!("{org_id}/");
    let cache = common::infra::config::ALERTS.read().await;
    let mut detections: Vec<MatrixDetection> = cache
        .iter()
        .filter(|(key, _)| key.starts_with(&prefix))
        .filter_map(|(_, (_, alert))| {
            let id = alert.id.map(|id| id.to_string()).unwrap_or_default();
            matrix_detection(
                &id,
                &alert.name,
                alert.enabled,
                alert.context_attributes.as_ref(),
            )
        })
        .collect();
    detections.sort_by(|a, b| a.name.cmp(&b.name).then(a.id.cmp(&b.id)));
    detections
}

pub(super) fn schema_fields(
    schema: &arrow_schema::Schema,
) -> (Vec<String>, Option<HashMap<String, String>>) {
    let fields = schema.fields().iter().map(|f| f.name().clone()).collect();
    let types = schema
        .fields()
        .iter()
        .map(|f| (f.name().clone(), f.data_type().to_string()))
        .collect();
    (fields, Some(types))
}

/// The compile answer for a request whose stream columns are already known.
fn respond(
    req: &SigmaCompileRequest,
    source: Option<&SourceLogsource>,
    stream: &str,
    fields: &[String],
    field_types: Option<&HashMap<String, String>>,
) -> Result<SigmaCompileResponse, Response> {
    let rule: SigmaRule = match (&req.rule_yaml, &req.rule_id) {
        (Some(yaml), _) => match sigma::parse_any(yaml) {
            Ok(rule) => rule,
            Err(parse_error) => {
                return Ok(SigmaCompileResponse {
                    parse_error: Some(parse_error),
                    ..Default::default()
                });
            }
        },
        (None, Some(id)) => match catalog::detection_catalog().iter().find(|r| r.key() == id) {
            Some(rule) => rule.clone(),
            None => return Err(MetaHttpResponse::not_found(format!("No catalog rule {id}"))),
        },
        (None, None) => {
            let Some(source) = source else {
                return Err(MetaHttpResponse::bad_request(
                    "source_type is required to list the rules for a stream",
                ));
            };
            // A source's pack runs to thousands of rules, so listing pages skip the SQL.
            let applicable = if req.summary {
                sigma::applicable_summaries(source, fields, field_types)
            } else {
                sigma::applicable_rules(source, stream, fields, field_types)
            };
            return Ok(SigmaCompileResponse {
                applies: true,
                applicable,
                ..Default::default()
            });
        }
    };
    let result = sigma::compile_rule(&rule, source, stream, fields, field_types);
    Ok(SigmaCompileResponse {
        applies: source.is_none_or(|s| sigma::rule_applies_to(&rule, s)),
        ocsf_bridge: sigma::ocsf_bridge(&rule, source).map(|p| OcsfBridge {
            class_uid: p.class_uid,
            activity_id: p.activity_id,
            product: p.product.map(str::to_string),
        }),
        rule: Some(sigma::catalog_rule(&rule)),
        sql: result.sql,
        entity_fields: result.entity_fields,
        unseen_fields: result.compiled.unseen_fields.clone(),
        compiled: Some(result.compiled),
        // A correlation's SQL names the stream, so it is only meaningful for a named one.
        correlation: result.correlation.filter(|_| !stream.is_empty()),
        ..Default::default()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(rule_id: Option<&str>, rule_yaml: Option<&str>) -> SigmaCompileRequest {
        SigmaCompileRequest {
            rule_id: rule_id.map(str::to_string),
            rule_yaml: rule_yaml.map(str::to_string),
            source_type: Some("okta_system_log".to_string()),
            ..Default::default()
        }
    }

    fn strings(values: &[&str]) -> Vec<String> {
        values.iter().map(|v| v.to_string()).collect()
    }

    #[tokio::test]
    async fn test_compile_refuses_a_stream_the_caller_cannot_read() {
        openobserve_core::authz::fake_checker();
        let user_id = format!("{}@example.com", config::ider::ksuid());
        super::super::tests::grant(&user_id, &["GET"]);
        let mut req = request(None, None);
        req.stream = Some("edr".to_string());
        let refused = compile(
            Path("org".to_string()),
            Headers(UserEmail { user_id }),
            Ok(Json(req)),
        )
        .await;
        assert_eq!(refused.status(), axum::http::StatusCode::FORBIDDEN);
        let body = axum::body::to_bytes(refused.into_body(), usize::MAX)
            .await
            .unwrap();
        let body: Value = serde_json::from_slice(&body).unwrap();
        assert!(body["message"].as_str().unwrap().contains("edr"), "{body}");
    }

    #[test]
    fn test_compiles_a_catalog_correlation_with_its_grouped_sql() {
        let travel = catalog::detection_catalog()
            .iter()
            .find(|r| r.title == "Okta Impossible Travel")
            .unwrap();
        let fields = strings(&[
            "_timestamp",
            "eventtype",
            "outcome_result",
            "actor_alternateid",
            "client_geographicalcontext_country",
        ]);
        let source = catalog::source_logsource("okta_system_log");
        let response = respond(
            &request(Some(travel.key()), None),
            source,
            "okta_auth",
            &fields,
            None,
        )
        .unwrap();
        assert!(response.applies);
        assert!(response.compiled.unwrap().runnable);
        let correlation = response.correlation.unwrap();
        assert!(correlation.sql.contains("FROM \"okta_auth\""));
        assert_eq!(correlation.timespan_minutes, 15);
        assert!(response.rule.unwrap().correlation);
    }

    #[test]
    fn test_a_single_event_rule_answers_its_sql_with_the_entity_columns() {
        let yaml = "title: T\nlogsource: {product: windows, service: security}\ndetection: {s: {EventID: 4625}, condition: s}";
        let source = catalog::source_logsource("windows_security");
        let mut req = request(None, Some(yaml));
        req.source_type = Some("windows_security".to_string());
        let response = respond(
            &req,
            source,
            "winsec",
            &strings(&["_timestamp", "eventid", "computer", "targetusername"]),
            None,
        )
        .unwrap();
        assert_eq!(
            response.entity_fields,
            strings(&["computer", "targetusername"])
        );
        assert_eq!(
            response.sql.as_deref(),
            Some(
                "SELECT \"_timestamp\", \"eventid\", \"computer\", \"targetusername\" FROM \"winsec\" WHERE TRY_CAST(\"eventid\" AS DOUBLE) = 4625"
            )
        );
        let body = serde_json::to_value(&response).unwrap();
        assert!(body["sql"].is_string());
        assert_eq!(
            body["entityFields"],
            serde_json::json!(["computer", "targetusername"])
        );
    }

    #[test]
    fn test_answers_the_columns_a_detection_must_create_first() {
        let root = catalog::detection_catalog()
            .iter()
            .find(|r| r.title == "AWS Root Account Activity")
            .unwrap();
        let response = respond(
            &request(Some(root.key()), None),
            catalog::source_logsource("aws_cloudtrail"),
            "aws_cloudtrail",
            &strings(&[
                "_timestamp",
                "eventname",
                "eventsource",
                "useridentity_type",
            ]),
            None,
        )
        .unwrap();
        assert!(response.compiled.as_ref().unwrap().runnable);
        assert_eq!(response.unseen_fields.len(), 1);
        assert_eq!(response.unseen_fields[0].name, "eventtype");
        let body = serde_json::to_value(&response).unwrap();
        assert_eq!(body["unseenFields"][0]["type"], "Utf8");
        assert!(response.sql.unwrap().contains("\"eventtype\""));
    }

    #[test]
    fn test_reports_a_pasted_rule_that_does_not_parse() {
        let response = respond(
            &request(None, Some("title: [unclosed")),
            None,
            "",
            &[],
            None,
        )
        .unwrap();
        assert!(response.parse_error.is_some());
        assert!(response.compiled.is_none());
    }

    #[test]
    fn test_flags_a_rule_written_for_another_logsource() {
        let yaml = "title: T\nlogsource: {product: windows, service: security}\ndetection: {s: {EventID: 1}, condition: s}";
        let source = catalog::source_logsource("okta_system_log");
        let response = respond(
            &request(None, Some(yaml)),
            source,
            "s",
            &strings(&["EventID"]),
            None,
        )
        .unwrap();
        assert!(!response.applies);
        assert!(response.compiled.unwrap().runnable);
    }

    #[test]
    fn test_lists_applicable_rules_and_refuses_an_unknown_rule() {
        let source = catalog::source_logsource("okta_system_log");
        let listed = respond(
            &request(None, None),
            source,
            "s",
            &strings(&["eventType"]),
            None,
        )
        .unwrap();
        assert!(!listed.applicable.is_empty());
        // Okta's documented fields arm its rules before any event and name the new columns.
        assert!(
            listed
                .applicable
                .iter()
                .any(|r| r.runnable && !r.compiled.unseen_fields.is_empty())
        );
        let ocsf = respond(
            &request(None, None),
            catalog::source_logsource("ocsf_native"),
            "s",
            &strings(&["class_uid"]),
            None,
        )
        .unwrap();
        assert!(
            ocsf.applicable
                .iter()
                .any(|r| !r.runnable && r.reason.is_some())
        );
        assert!(respond(&request(Some("nope"), None), source, "s", &[], None).is_err());
        let mut no_source = request(None, None);
        no_source.source_type = None;
        assert!(respond(&no_source, None, "s", &[], None).is_err());
    }

    #[test]
    fn test_evidence_keeps_an_outage_and_reads_other_failures_as_no_rows() {
        use infra::errors::{Error, ErrorCodes};
        let outage = Error::ErrorCode(ErrorCodes::AuthzUnavailable("timeout".into()));
        assert!(rows_or_outage::<Vec<Value>>(Err(outage)).is_err());
        let other = Error::Message("boom".into());
        assert_eq!(rows_or_outage::<Vec<Value>>(Err(other)), Ok(None));
        assert_eq!(rows_or_outage(Ok(Vec::<Value>::new())), Ok(Some(vec![])));
    }

    #[test]
    fn test_a_case_firing_finds_its_runs_trigger_row_by_claim_time() {
        let claimed = 1_797_503_033_130_000_i64;
        let groups = serde_json::json!([{
            "values": {"computer": "WIN-FIN-07"},
            "first_seen": 10,
            "last_seen": 20,
            "event_count": 1
        }])
        .to_string();
        let run = |stamped: i64, queued_ms: i64, status: &str, window: (i64, i64)| {
            serde_json::json!({
                "_timestamp": stamped,
                "time_in_queue_ms": queued_ms,
                "status": status,
                "start_time": window.0,
                "end_time": window.1,
            })
        };
        // Stamped six seconds after its claim, when the run started.
        let mut late = run(claimed + 6_000_000, 6_000, "firing", (100, 200));
        late["siem_groups"] = serde_json::json!(groups);
        let ack = run(claimed + 1_000, 0, "ack_event", (0, 0));
        let previous = run(claimed - 60_000_000 + 3_000, 0, "firing", (1, 2));
        let found = nearest_firing(&[ack.clone(), previous.clone(), late.clone()], claimed);
        let found = found.unwrap();
        assert_eq!(found.window, Some((100, 200)));
        assert_eq!(found.groups.unwrap()[0].first_seen, 10);

        let quiet = run(claimed + 2_000, 2, "normal", (5, 6));
        assert_eq!(
            nearest_firing(&[ack, quiet, previous], claimed),
            None,
            "an acknowledgement, a quiet run or another run is not this firing"
        );
        let legacy =
            serde_json::json!({"_timestamp": claimed + 2_623, "start_time": 1, "end_time": 2});
        assert_eq!(
            nearest_firing(&[legacy], claimed),
            Some(StoredFiring {
                groups: None,
                window: Some((1, 2))
            }),
            "a row without queue time or status still matches within the tolerance"
        );
        let mut exact = run(claimed + 6_000_000, 6_000, "firing", (300, 400));
        exact["siem_groups"] = serde_json::json!(groups);
        let near = run(claimed + 6_000_000 + 2_000, 0, "firing", (7, 8));
        assert_eq!(
            nearest_firing(&[near, exact], claimed + 6_000_000)
                .unwrap()
                .window,
            Some((300, 400)),
            "the history row's own stamp wins over a claim time near it"
        );
        let completed = run(claimed + 3_000, 0, "completed", (9, 10));
        assert_eq!(
            nearest_firing(&[completed], claimed).unwrap().window,
            Some((9, 10)),
            "a legacy completed row is a firing"
        );
        let blank = run(claimed, 0, "firing", (0, 0));
        assert_eq!(
            nearest_firing(&[blank], claimed),
            Some(StoredFiring::default())
        );
        assert_eq!(nearest_firing(&[], claimed), None);
    }

    #[test]
    fn test_evidence_stays_within_the_cases_event_span() {
        const HOUR: i64 = 3_600_000_000;
        let backfill = (0, 24 * HOUR);
        assert_eq!(within_case(backfill, None), backfill);
        assert_eq!(
            within_case(backfill, Some((23 * HOUR, 23 * HOUR + 5))),
            (23 * HOUR, 23 * HOUR + 6),
            "a current case of a backfill run reads only its own events"
        );
        assert_eq!(
            within_case((10, 20), Some((50, 60))),
            (50, 61),
            "a window missing the case reads the case's span"
        );
        let group = |first, last| FiredGroup {
            values: Map::new(),
            first_seen: first,
            last_seen: last,
            event_count: 1,
        };
        let groups = vec![group(HOUR, HOUR), group(23 * HOUR, 23 * HOUR)];
        let current = groups_of_case(groups.clone(), Some((22 * HOUR, 24 * HOUR)));
        assert_eq!(current, [group(23 * HOUR, 23 * HOUR)]);
        assert_eq!(
            groups_of_case(vec![group(10, 200)], Some((100, 150))),
            [group(100, 150)],
            "a group reaching past the case is searched only within it"
        );
        assert!(
            groups_of_case(groups.clone(), Some((5, 6))).is_empty(),
            "groups another case's events fired on are none of this case's"
        );
        assert_eq!(groups_of_case(groups.clone(), None), groups);
        let case = (22 * HOUR, 24 * HOUR);
        for g in groups_of_case(vec![group(0, 30 * HOUR), group(HOUR, 2 * HOUR)], Some(case)) {
            assert!(
                case.0 <= g.first_seen && g.last_seen <= case.1,
                "a search window outside the case: {g:?}"
            );
        }
    }

    #[test]
    fn test_schema_fields_carry_arrow_type_names() {
        let schema = arrow_schema::Schema::new(vec![
            arrow_schema::Field::new("eventid", arrow_schema::DataType::Int64, true),
            arrow_schema::Field::new("user", arrow_schema::DataType::Utf8, true),
        ]);
        let (fields, types) = schema_fields(&schema);
        assert_eq!(fields, strings(&["eventid", "user"]));
        let types = types.unwrap();
        assert_eq!(types["eventid"], "Int64");
        assert_eq!(types["user"], "Utf8");
    }

    #[test]
    fn test_a_summary_lists_the_whole_pack_without_its_sql() {
        let pack = |source_id: &str, fields: &[String]| {
            let source = catalog::source_logsource(source_id).unwrap();
            let mut req = request(None, None);
            req.source_type = Some(source_id.to_string());
            let full = respond(&req, Some(source), "s", fields, None).unwrap();
            req.summary = true;
            let summary = respond(&req, Some(source), "s", fields, None).unwrap();
            assert_eq!(summary.applicable.len(), full.applicable.len());
            for (s, f) in summary.applicable.iter().zip(&full.applicable) {
                assert_eq!(
                    (&s.key, s.runnable, &s.reason),
                    (&f.key, f.runnable, &f.reason)
                );
                assert_eq!(s.compiled.assumed_absent, f.compiled.assumed_absent);
                assert_eq!(s.compiled.unsupported, f.compiled.unsupported);
                assert!(s.sql.is_none() && s.compiled.where_clause.is_empty());
            }
            let again = respond(&req, Some(source), "s", fields, None).unwrap();
            assert_eq!(
                again.applicable, summary.applicable,
                "a cached pack answers the same"
            );
            (full, summary)
        };
        let sysmon = catalog::source_logsource("windows_sysmon").unwrap();
        let mut fields: Vec<String> = catalog::documented_fields(sysmon).into_keys().collect();
        fields.push("_timestamp".to_string());
        fields.sort();
        let (full, summary) = pack("windows_sysmon", &fields);
        let runnable = full.applicable.iter().filter(|r| r.runnable).count();
        assert!(
            runnable > 0,
            "{} rules, none runnable",
            full.applicable.len()
        );
        // Each rule sheds its SQL, so the ratio holds for any pack size (166 rules: 9.5x).
        let size = |r: &SigmaCompileResponse| serde_json::to_vec(r).unwrap().len();
        assert!(
            size(&summary) * 4 < size(&full),
            "summary {} bytes, full {} bytes, {runnable} runnable rules",
            size(&summary),
            size(&full)
        );
        let (_, refused) = pack("ocsf_native", &strings(&["class_uid"]));
        assert!(
            refused
                .applicable
                .iter()
                .any(|r| !r.runnable && r.reason.is_some())
        );
    }

    #[test]
    fn test_reads_detections_off_siem_attributes_only() {
        let attrs: hashbrown::HashMap<String, String> = [
            ("siem", "true"),
            ("sigma_id", "x"),
            ("sigma_level", "HIGH"),
            ("mitre_techniques", "T1110, T1078.004,"),
            ("mitre_tactics", "credential_access"),
        ]
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
        let detection = matrix_detection("1", "d", true, Some(&attrs)).unwrap();
        assert_eq!(detection.techniques, strings(&["T1110", "T1078.004"]));
        assert_eq!(detection.level, "high");
        assert!(matrix_detection("2", "plain", true, None).is_none());
    }
}
