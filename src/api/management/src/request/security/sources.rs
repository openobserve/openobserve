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

use std::{
    borrow::Cow,
    collections::{BTreeMap, HashMap, HashSet},
    sync::{Arc, LazyLock, Mutex},
};

use axum::{
    Json,
    extract::Path,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use config::{
    meta::{
        function::Transform,
        pipeline::Pipeline,
        search::Request as SearchRequest,
        stream::{SecuritySourceSetting, StreamSettings, StreamType, UpdateStreamSettings},
    },
    utils::{flatten::format_label_name_cow, sql::quote_identifier, time::now_micros},
};
use infra::schema::FieldsAdded;
use o2_enterprise::enterprise::security::{
    ocsf::severity::{SeveritySql, severity_sql},
    sigma::{catalog::OCSF_NATIVE, compile::INGEST_FLATTEN_LEVEL},
    sources::{
        activity::{
            ACTIVITY_LOOKBACK_US, Activity, needs_recount_for, newest_timestamp, record_recount,
            record_seen, with_recent_count, with_seen,
        },
        attach::{
            AttachConfig, AttachError, AttachErrorCode, AttachPlan, DetachPlan, DetachSkip,
            ExtendPlan, FunctionPlan, StreamForChecks, attached_setting, detach_target,
            detached_setting, entity_program, find_pack, function_name, new_pipeline, offered_pack,
            our_node, overwritten_columns, pick_winner, pipeline_id, plan_attach, plan_detach,
            plan_extend, plan_function, pre_attach_checks, realtime_pipelines_for,
            setting_function_name,
        },
        catalog::{source_type, source_types},
        classify::{Classification, best_match, is_security_source},
        listing::{SourceListing, StreamInput, build_listing},
        selection::{
            CLASSIFIER_ACTOR, ClassifyCandidate, ClassifyMemo, StreamRef, StreamVerdict,
            classify_queue, judge_stream, manual_type_update, source_reason, unmatched_verdict,
            verdict_update,
        },
        silence::{SilenceSettings, SilenceState, SilenceView, SourceInput},
    },
};
use openobserve_api_common::extractors::Headers;
use openobserve_core::{
    auth::{UserEmail, try_check_permissions},
    authz::{
        list::{ListMode, Scope, StreamSet, authz_unavailable_response},
        unavailable::{
            AuthzUnavailable, SITE_LIST_OBJECTS, SITE_PERMISSION_CHECK, SITE_STREAM_CHECK,
            list_error_response, list_unavailable, require_permission, unavailable_response,
        },
    },
    background_access::StreamReadCheck,
    pipeline as pipeline_service,
    pipeline::db::PipelineError,
    security::{admit_security_sources_once, readable_sources_in_mode},
};
use search_service::input::SearchInput;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use utoipa::ToSchema;

use super::try_security_allowed;
use crate::common::meta::http::HttpResponse as MetaHttpResponse;

const SAMPLE_ROWS: i64 = 30;
/// A day, so a source that is quiet this hour still classifies from its rows.
const SAMPLE_WINDOW_US: i64 = 24 * 3_600_000_000;
const CONCURRENCY: usize = 2;
/// Most columns one request may add; a Sigma rule reads far fewer.
const MAX_NEW_COLUMNS: usize = 50;
const MAX_COLUMN_NAME_CHARS: usize = 256;
/// The types the Sigma compiler creates a rule's unseen columns with.
const COLUMN_TYPES: [&str; 2] = ["Utf8", "Int64"];
const NOT_A_SOURCE: &str = "Columns can be added only to a Security source";

/// What this node last learned per (org, stream), so a classify pass skips settled streams.
static CLASSIFY_MEMO: LazyLock<Mutex<HashMap<(String, String), ClassifyMemo>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
/// One attach or detach per stream at a time on this node.
static STREAM_LOCKS: LazyLock<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

#[derive(Debug, Default, Deserialize)]
pub struct ClassifyRequest {
    /// Streams to classify now; empty lets the server pick the ones that need it.
    #[serde(default)]
    pub streams: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct ClassifyResult {
    pub stream: String,
    pub verdict: StreamVerdict,
    pub sampled: bool,
    /// False when the stored verdict stands under the stability rule.
    pub stored: bool,
}

#[derive(Debug, Serialize)]
pub struct ClassifyResponse {
    pub classified: Vec<ClassifyResult>,
}

#[derive(Debug, Deserialize)]
pub struct MatchRequest {
    pub fields: Vec<String>,
    #[serde(default)]
    pub sample: Option<Map<String, Value>>,
}

#[derive(Debug, Serialize)]
pub struct MatchResponse {
    pub classification: Option<Classification>,
    pub is_security: bool,
    /// The severity every Events query reads; absent when the fields say nothing about it.
    pub severity: Option<SeveritySql>,
}

#[derive(Debug, Default, Deserialize)]
pub struct AttachRequest {
    /// Defaults to the full pack for the stream's source type, else the entity pack.
    #[serde(default)]
    pub pack_id: Option<String>,
    #[serde(default)]
    pub pack_version: Option<u32>,
    /// Runs every check and returns the plan without writing anything.
    #[serde(default)]
    pub dry_run: bool,
}

#[derive(Debug, Serialize)]
pub struct AttachResponse {
    pub setting: SecuritySourceSetting,
    pub pipeline_id: String,
    /// True only when this call created the pipeline, so always false on a dry run.
    pub pipeline_created: bool,
    pub plan: AttachPlan,
    pub dry_run: bool,
}

#[derive(Debug, Serialize)]
pub struct DetachResponse {
    pub setting: Option<SecuritySourceSetting>,
    /// Set when the recorded pipeline was left alone because it no longer belongs to the stream.
    pub skipped: Option<DetachSkip>,
}

#[derive(Debug, Deserialize)]
pub struct InclusionRequest {
    pub included: bool,
}

#[derive(Debug, Serialize)]
pub struct InclusionResponse {
    pub setting: SecuritySourceSetting,
}

#[derive(Debug, Default, Deserialize)]
pub struct SourceTypeRequest {
    /// A catalog source type id; empty or absent hands the stream back to the classifier.
    #[serde(default)]
    pub source_type: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct SourceTypeResponse {
    pub setting: SecuritySourceSetting,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct SourcesResponse {
    #[serde(flatten)]
    pub listing: SourceListing,
    /// False when the caller may read no logs stream, so an empty list is a missing grant.
    pub streams_readable: bool,
    /// Each Security source's expected cadence and whether it is silent past it.
    pub silence: BTreeMap<String, SilenceView>,
}

#[derive(Debug, Deserialize)]
pub struct CadenceRequest {
    /// Minutes between events before the source is silent; `None` learns the cadence.
    #[serde(default)]
    pub expected_gap_minutes: Option<u32>,
}

#[derive(Debug, Serialize)]
pub struct CadenceResponse {
    pub setting: SecuritySourceSetting,
}

#[derive(Debug, Deserialize)]
pub struct ColumnsRequest {
    pub fields: Vec<ColumnField>,
}

/// A column a detection reads, with the dotted event path it holds when the compiler knows it.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
pub struct ColumnField {
    pub name: String,
    pub r#type: String,
    #[serde(default)]
    pub path: Option<String>,
}

#[derive(Debug, Default, PartialEq, Serialize)]
pub struct ColumnsResponse {
    pub added: Vec<String>,
    /// Already in the schema, so left as they are.
    pub present: Vec<String>,
    /// Owned by ingestion, so never created here.
    pub reserved: Vec<String>,
}

/// Why a stream's settings rule out adding a request's columns.
#[derive(Debug, PartialEq)]
enum ColumnRefusal {
    NotASource,
    /// Columns a user-defined schema would pack into the catch-all field instead of filling.
    OutsideUds(Vec<String>),
    /// Columns nested deeper than the stream flattens, which ingestion keeps inside a parent.
    TooDeep {
        names: Vec<String>,
        level: u32,
    },
}

impl ColumnRefusal {
    fn response(self, stream_name: &str) -> Response {
        match self {
            Self::NotASource => MetaHttpResponse::forbidden(NOT_A_SOURCE),
            Self::OutsideUds(names) => MetaHttpResponse::conflict(format!(
                "Stream {stream_name} stores only its user-defined schema fields, so ingestion \
                 would never fill {}; add them to its user-defined schema first",
                names.join(", ")
            )),
            Self::TooDeep { names, level } => MetaHttpResponse::bad_request(format!(
                "Stream {stream_name} flattens nested fields only {level} levels deep, so \
                 ingestion keeps {} inside a parent field's JSON and never fills them; raise its \
                 flatten level to {INGEST_FLATTEN_LEVEL} first",
                names.join(", ")
            )),
        }
    }
}

#[utoipa::path(
    get,
    path = "/{org_id}/security/sources",
    context_path = "/api",
    tag = "Security",
    operation_id = "ListSecuritySources",
    summary = "Streams as Security sources",
    description = "Every stream the caller can read with its Security source state, source type, attached OCSF pack, health and recent activity, plus undecided suggestions and pack notices",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = SourcesResponse),
        (status = 403, description = "Forbidden", content_type = "application/json"),
    ),
    extensions(
        ("x-o2-mcp" = json!({
            "enabled": true,
            "readOnlyHint": true,
            "category": "security",
            "description": "Security sources overview: each log stream's Security source state, source type, health and recent activity; the streams the investigation tools' `plans` name"
        }))
    ),
)]
pub async fn list_sources(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    let user_id = user_email.user_id;
    if let Err(denied) = require(&org_id, &user_id, "GET").await {
        return denied;
    }
    let (streams, streams_readable) =
        match readable_streams(&org_id, &user_id, &Scope::every()).await {
            Ok(found) => found,
            Err(denied) => return denied,
        };
    let now = now_micros();
    let recount: Vec<&str> = streams
        .iter()
        .filter(|s| {
            o2_enterprise::enterprise::security::sources::selection::source_reason(
                s.settings.security.as_ref(),
            )
            .is_some()
                && needs_recount_for(&org_id, &s.name, activity_of(s), now)
        })
        .map(|s| s.name.as_str())
        .collect();
    let mut counts: HashMap<String, Activity> = HashMap::new();
    for chunk in recount.chunks(CONCURRENCY) {
        let counted = futures::future::join_all(
            chunk
                .iter()
                .map(|name| recent_activity(&org_id, &user_id, name, now)),
        )
        .await;
        for (name, activity) in chunk.iter().zip(counted) {
            if let Some(activity) = activity {
                record_recount(&org_id, name, activity, now);
                counts.insert(name.to_string(), activity);
            }
        }
    }
    let inputs: Vec<StreamInput<'_>> = streams
        .iter()
        .map(|s| {
            let stats = with_seen(&org_id, &s.name, activity_of(s));
            StreamInput {
                name: &s.name,
                setting: s.settings.security.as_ref(),
                activity: counts
                    .get(&s.name)
                    .and_then(|c| with_recent_count(stats, c.doc_num, c.doc_time_max))
                    .unwrap_or(stats),
            }
        })
        .collect();
    let pipelines = match readable_pipelines(&org_id, &user_id).await {
        Ok(pipelines) => pipelines,
        Err(unavailable) => return unavailable,
    };
    let mut listing = build_listing(&org_id, &inputs, pipelines.as_deref(), now);
    let silence = silence_views(&org_id, &inputs, now).await;
    for row in &mut listing.streams {
        if let Some(view) = silence.get(&row.name) {
            row.health = health_by_cadence(row.health, view);
        }
    }
    Json(SourcesResponse {
        listing,
        streams_readable,
        silence,
    })
    .into_response()
}

/// Sets or clears the longest gap a source may go without data before it is silent.
pub async fn set_cadence(
    Path((org_id, stream_name)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    Json(req): Json<CadenceRequest>,
) -> Response {
    let user_id = user_email.user_id;
    if let Err(denied) = require(&org_id, &user_id, "POST").await {
        return denied;
    }
    if let Err(denied) = super::guard_own_stream_read(&org_id, &user_id, &stream_name).await {
        return denied;
    }
    let lock = stream_lock(&org_id, &stream_name);
    let _guard = lock.lock().await;
    let Some(settings) = infra::schema::get_settings(&org_id, &stream_name, StreamType::Logs).await
    else {
        return MetaHttpResponse::not_found("Stream not found");
    };
    let Some(current) = settings
        .security
        .clone()
        .filter(|s| source_reason(Some(s)).is_some())
    else {
        return MetaHttpResponse::bad_request(NOT_A_SOURCE);
    };
    let setting = SecuritySourceSetting {
        expected_gap_minutes: req.expected_gap_minutes,
        ..current
    };
    match store_setting(&org_id, &user_id, &stream_name, setting).await {
        Ok(setting) => Json(CadenceResponse { setting }).into_response(),
        Err(resp) => resp,
    }
}

pub async fn get_silence_settings(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    if let Err(denied) = require(&org_id, &user_email.user_id, "GET").await {
        return denied;
    }
    match db::organization::read_org_setting(&org_id, |s| s.security_source_silence.clone()).await {
        Ok(settings) => MetaHttpResponse::json(settings),
        Err(e) => MetaHttpResponse::internal_error(e),
    }
}

/// Admin-only, like case settings: it decides where every silence episode is sent.
pub async fn update_silence_settings(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    Json(settings): Json<SilenceSettings>,
) -> Response {
    if let Err(msg) = settings.validate() {
        return MetaHttpResponse::bad_request(msg);
    }
    if let Err(res) = require_permission(
        try_security_allowed(&org_id, &user_email.user_id, "DELETE").await,
        "Source silence settings need the Security admin permission",
    ) {
        return res;
    }
    o2_enterprise::enterprise::security::audit::mark();
    let stored = settings.clone();
    match db::organization::update_org_setting(&org_id, move |data| {
        data.security_source_silence = stored;
        true
    })
    .await
    {
        Ok(_) if settings.enabled => {
            match openobserve_core::alerts::scheduler::source_silence::arm_everywhere(&org_id).await
            {
                Ok(()) => MetaHttpResponse::json(settings),
                Err(e) => MetaHttpResponse::internal_error(format!(
                    "The settings were saved but {e}; save them again"
                )),
            }
        }
        Ok(_) => MetaHttpResponse::json(settings),
        Err(e) => MetaHttpResponse::internal_error(e),
    }
}

pub async fn list_source_types(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    if let Err(denied) = require(&org_id, &user_email.user_id, "GET").await {
        return denied;
    }
    Json(source_types()).into_response()
}

pub async fn match_source(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    Json(req): Json<MatchRequest>,
) -> Response {
    if let Err(denied) = require(&org_id, &user_email.user_id, "GET").await {
        return denied;
    }
    let classification = best_match(&req.fields, req.sample.as_ref());
    let is_security = is_security_source(classification.as_ref());
    let severity = severity_sql(classification.as_ref().map(|c| c.source), &req.fields);
    Json(MatchResponse {
        classification,
        is_security,
        severity,
    })
    .into_response()
}

pub async fn classify_sources(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    body: Option<Json<ClassifyRequest>>,
) -> Response {
    let user_id = user_email.user_id;
    if let Err(denied) = require(&org_id, &user_id, "POST").await {
        return denied;
    }
    let wanted = body.map(|Json(b)| b.streams).unwrap_or_default();
    let automatic = wanted.is_empty();
    let streams = match readable_streams(&org_id, &user_id, &classify_scope(wanted)).await {
        Ok((streams, _)) => streams,
        Err(denied) => return denied,
    };
    let now = now_micros();
    let memo = CLASSIFY_MEMO.lock().unwrap().clone();
    let candidates: Vec<ClassifyCandidate<'_>> = streams
        .iter()
        .map(|s| ClassifyCandidate {
            stream: StreamRef {
                name: &s.name,
                setting: s.settings.security.as_ref(),
            },
            created_at: s.stats.created_at,
            doc_num: s.stats.doc_num,
            memo: if automatic {
                memo.get(&(org_id.clone(), s.name.clone())).copied()
            } else {
                None
            },
        })
        .collect();
    let queue: Vec<&common::meta::stream::Stream> = classify_queue(&org_id, &candidates, now)
        .into_iter()
        .filter_map(|name| streams.iter().find(|s| s.name == name))
        .collect();
    let mut classified: Vec<ClassifyResult> = Vec::with_capacity(queue.len());
    for chunk in queue.chunks(CONCURRENCY) {
        let results = futures::future::join_all(
            chunk
                .iter()
                .map(|stream| classify_one(&org_id, &user_id, stream, now)),
        )
        .await;
        classified.extend(results.into_iter().flatten());
    }
    Json(ClassifyResponse { classified }).into_response()
}

pub async fn attach_pack(
    Path((org_id, stream_name)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    body: Option<Json<AttachRequest>>,
) -> Response {
    let user_id = user_email.user_id;
    if let Err(denied) = require(&org_id, &user_id, "POST").await {
        return denied;
    }
    // An attached pack admits Security readers, so only someone who reads the stream may attach.
    if let Err(denied) = super::guard_own_stream_read(&org_id, &user_id, &stream_name).await {
        return denied;
    }
    let req = body.map(|Json(b)| b).unwrap_or_default();
    let lock = stream_lock(&org_id, &stream_name);
    let _guard = lock.lock().await;
    match attach(&org_id, &user_id, &stream_name, req).await {
        Ok(res) => config::meta::audit::AuditChange::default()
            .if_changed(!res.dry_run)
            .attach(Json(res).into_response()),
        Err(resp) => resp,
    }
}

pub async fn detach_pack(
    Path((org_id, stream_name)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    let user_id = user_email.user_id;
    if let Err(denied) = require(&org_id, &user_id, "DELETE").await {
        return denied;
    }
    let lock = stream_lock(&org_id, &stream_name);
    let _guard = lock.lock().await;
    match detach(&org_id, &user_id, &stream_name).await {
        Ok(res) => Json(res).into_response(),
        Err(resp) => resp,
    }
}

pub async fn get_source_schema(
    Path((org_id, stream_name)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    if let Err(denied) =
        super::guard_stream_reads(&org_id, &user_email.user_id, [stream_name.as_str()]).await
    {
        return denied;
    }
    let query = axum::extract::Query(hashbrown::HashMap::from([(
        "type".to_string(),
        "logs".to_string(),
    )]));
    crate::request::stream::schema(Path((org_id, stream_name)), Headers(user_email), query).await
}

pub async fn set_inclusion(
    Path((org_id, stream_name)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    Json(req): Json<InclusionRequest>,
) -> Response {
    let user_id = user_email.user_id;
    if let Err(denied) = require(&org_id, &user_id, "POST").await {
        return denied;
    }
    // Including opens the stream to every Security reader, so the author must read it already.
    if req.included
        && let Err(denied) = super::guard_own_stream_read(&org_id, &user_id, &stream_name).await
    {
        return denied;
    }
    let lock = stream_lock(&org_id, &stream_name);
    let _guard = lock.lock().await;
    let Some(settings) = infra::schema::get_settings(&org_id, &stream_name, StreamType::Logs).await
    else {
        return MetaHttpResponse::not_found("Stream not found");
    };
    let setting = SecuritySourceSetting {
        included: Some(req.included),
        ..settings.security.clone().unwrap_or_default()
    };
    match store_setting(&org_id, &user_id, &stream_name, setting).await {
        Ok(setting) => Json(InclusionResponse { setting }).into_response(),
        Err(resp) => resp,
    }
}

pub async fn set_source_type(
    Path((org_id, stream_name)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    Json(req): Json<SourceTypeRequest>,
) -> Response {
    let user_id = user_email.user_id;
    if let Err(denied) = require(&org_id, &user_id, "POST").await {
        return denied;
    }
    let wanted = req.source_type.unwrap_or_default();
    if !wanted.is_empty() && !source_type(&wanted).is_some_and(|s| s.superseded_by.is_none()) {
        return MetaHttpResponse::bad_request(format!("Unknown source type {wanted}"));
    }
    // A manual security type admits Security readers, so only someone who reads it may set one.
    if !wanted.is_empty()
        && let Err(denied) = super::guard_own_stream_read(&org_id, &user_id, &stream_name).await
    {
        return denied;
    }
    let lock = stream_lock(&org_id, &stream_name);
    let _guard = lock.lock().await;
    let Some(settings) = infra::schema::get_settings(&org_id, &stream_name, StreamType::Logs).await
    else {
        return MetaHttpResponse::not_found("Stream not found");
    };
    let setting = manual_type_update(settings.security.as_ref(), &wanted);
    match store_setting(&org_id, &user_id, &stream_name, setting).await {
        Ok(setting) => Json(SourceTypeResponse { setting }).into_response(),
        Err(resp) => resp,
    }
}

/// Creates the columns a detection reads before any event carries them, on a Security source only.
pub async fn add_columns(
    Path((org_id, stream_name)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    Json(req): Json<ColumnsRequest>,
) -> Response {
    let user_id = user_email.user_id;
    if let Err(denied) = require(&org_id, &user_id, "POST").await {
        return denied;
    }
    let fields = match checked_columns(req.fields) {
        Ok(fields) => fields,
        Err(message) => return MetaHttpResponse::bad_request(message),
    };
    let Some(settings) = infra::schema::get_settings(&org_id, &stream_name, StreamType::Logs).await
    else {
        return MetaHttpResponse::not_found("Stream not found");
    };
    let (wanted, reserved) = plan_columns(fields);
    if let Some(refusal) = column_refusal(&settings, &wanted) {
        return refusal.response(&stream_name);
    }
    if let Err(denied) = super::guard_stream_reads(&org_id, &user_id, [stream_name.as_str()]).await
    {
        return denied;
    }
    let arrow_fields: Vec<arrow_schema::Field> = wanted
        .iter()
        .map(|f| arrow_schema::Field::new(&f.name, column_type(&f.r#type), true))
        .collect();
    // The cached settings may be stale, so the locked write judges the stored ones again.
    let locked = db::schema::add_missing_fields(
        &org_id,
        &stream_name,
        StreamType::Logs,
        arrow_fields,
        stored_refusal(wanted.clone()),
    )
    .await;
    let added = match locked {
        Ok(FieldsAdded::Done { added, .. }) => added,
        Ok(FieldsAdded::Refused(refusal)) => return refusal.response(&stream_name),
        Err(e) => return MetaHttpResponse::internal_error(e),
    };
    if !added.is_empty() {
        // The watcher refreshes the cache later; the detection is validated against it right away.
        schema::refresh_local_stream_cache(&org_id, &stream_name, StreamType::Logs).await;
    }
    Json(column_outcome(wanted, reserved, &added)).into_response()
}

async fn require(org_id: &str, user_id: &str, method: &str) -> Result<(), Response> {
    require_permission(
        try_security_allowed(org_id, user_id, method).await,
        "Security sources need the Security permission",
    )?;
    o2_enterprise::enterprise::security::audit::mark();
    Ok(())
}

fn stream_lock(org_id: &str, stream: &str) -> Arc<tokio::sync::Mutex<()>> {
    STREAM_LOCKS
        .lock()
        .unwrap()
        .entry(format!("{org_id}/{stream}"))
        .or_default()
        .clone()
}

fn activity_of(stream: &common::meta::stream::Stream) -> Activity {
    Activity {
        doc_num: stream.stats.doc_num,
        doc_time_max: stream.stats.doc_time_max,
    }
}

/// The silence view of every listed source; an unreadable state reads as not yet learned.
async fn silence_views(
    org_id: &str,
    inputs: &[StreamInput<'_>],
    now: i64,
) -> BTreeMap<String, SilenceView> {
    use o2_enterprise::enterprise::security::sources::silence::{STATE_KEY, view};

    // Already logged; the listing still shows what the stored state knows.
    let _ = openobserve_core::alerts::scheduler::source_silence::ensure_trigger(org_id).await;
    let settings =
        db::organization::read_org_setting(org_id, |s| s.security_source_silence.clone())
            .await
            .unwrap_or_default();
    let state = match infra::table::kv_store::get(org_id, STATE_KEY).await {
        Ok(row) => row
            .map(|r| SilenceState::from_bytes(&r.value))
            .unwrap_or_default(),
        Err(e) => {
            log::warn!("[SECURITY] source silence state of org {org_id} unreadable: {e}");
            SilenceState::default()
        }
    };
    inputs
        .iter()
        .filter(|s| source_reason(s.setting).is_some())
        .map(|s| {
            let input = SourceInput {
                stream: s.name,
                setting: s.setting,
                activity: s.activity,
            };
            (s.name.to_string(), view(&state, &input, now, &settings))
        })
        .collect()
}

/// A source with data is quiet exactly when it is silent past its own cadence, not after a day.
fn health_by_cadence(
    health: o2_enterprise::enterprise::security::sources::activity::SourceHealth,
    view: &SilenceView,
) -> o2_enterprise::enterprise::security::sources::activity::SourceHealth {
    use o2_enterprise::enterprise::security::sources::activity::SourceHealth;
    match health {
        SourceHealth::Never => SourceHealth::Never,
        _ if view.silent => SourceHealth::Quiet,
        _ => SourceHealth::Live,
    }
}

fn attach_error(status: StatusCode, err: AttachError) -> Response {
    (status, Json(err)).into_response()
}

fn denied(code: AttachErrorCode, message: &str) -> Response {
    attach_error(StatusCode::FORBIDDEN, AttachError::new(code, message))
}

fn conflict(err: AttachError) -> Response {
    let status = match err.code {
        AttachErrorCode::PermissionDenied | AttachErrorCode::PipelineNoAccess => {
            StatusCode::FORBIDDEN
        }
        AttachErrorCode::UnknownPack => StatusCode::BAD_REQUEST,
        _ => StatusCode::CONFLICT,
    };
    attach_error(status, err)
}

/// The logs streams the caller may read, with settings and stats, and whether it may read any.
async fn readable_streams(
    org_id: &str,
    user_id: &str,
    scope: &Scope,
) -> Result<(Vec<common::meta::stream::Stream>, bool), Response> {
    use o2_openfga::meta::mapping::OFGA_MODELS;

    let key = OFGA_MODELS.get("logs").map_or("logs", |model| model.key);
    let permitted =
        openobserve_api_common::auth::validator::list_objects_for_user(org_id, user_id, "GET", key)
            .await
            .map_err(|e| list_error_response(&e))?;
    let mut streams: Vec<common::meta::stream::Stream> =
        stream::get_streams(org_id, Some(StreamType::Logs), false, None)
            .await
            .into_iter()
            .filter(|s| {
                !config::meta::self_reporting::ai_chat::is_protected_ai_chat_stream(&s.name)
            })
            .collect();
    let non_protected_logs = streams.len();
    streams.retain(|s| scope.shows(StreamType::Logs, &s.name));
    // With list_only_permitted off the list above is every stream, so ask what the caller holds.
    let readable = if needs_stream_grant_lookup(permitted.as_deref(), non_protected_logs) {
        match db::authz::list_permitted_objects(org_id, user_id, "GET", key).await {
            Ok(held) => any_stream_readable(held.as_deref()),
            Err(e) => match list_unavailable(&e) {
                Some(outage) => return Err(unavailable_response(SITE_LIST_OBJECTS, outage)),
                None => true,
            },
        }
    } else {
        any_stream_readable(permitted.as_deref())
    };
    // Security read covers the sources themselves, so a source-only analyst still sees them.
    if let Some(names) = &permitted {
        let all = format!("{key}:_all_{org_id}");
        streams.retain(|s| {
            let own = format!(
                "{key}:{}",
                config::utils::str::into_ofga_supported_format(&s.name)
            );
            o2_enterprise::enterprise::security::streams::admits_security_read(
                s.settings.security.as_ref(),
            ) || names.iter().any(|n| *n == all || *n == own)
        });
        let readable = readable || !streams.is_empty();
        return Ok((streams, readable));
    }
    if streams.is_empty() {
        return Ok((streams, still_readable(readable, 0, 0)));
    }
    // An unfiltered list would hand out doc counts and verdicts of streams a search refuses.
    let checker = openobserve_core::authz::active_checker();
    if checker.list_settings(user_id).mode == ListMode::Off {
        let denied =
            super::unreadable_streams(org_id, user_id, streams.iter().map(|s| s.name.as_str()))
                .await
                .map_err(|err| unavailable_response(SITE_STREAM_CHECK, err))?;
        streams.retain(|s| !denied.contains(s.name.as_str()));
        let readable = !streams.is_empty();
        return Ok((streams, readable));
    }
    let requested = streams
        .iter()
        .map(|s| (StreamType::Logs, s.name.clone()))
        .collect();
    let allowed = readable_sources_in_mode(
        checker.as_ref(),
        org_id,
        user_id,
        &requested,
        scope,
        |requested| legacy_sources(org_id, user_id, requested),
        |denied| admit_security_sources_once(checker.as_ref(), org_id, user_id, denied),
    )
    .await
    .map_err(authz_unavailable_response)?;
    let before = streams.len();
    if let Some(allowed) = allowed {
        let names: HashSet<_> = allowed
            .into_iter()
            .filter_map(|(kind, name)| (kind == StreamType::Logs).then_some(name))
            .collect();
        streams.retain(|s| names.contains(s.name.as_str()));
    }
    let readable = still_readable(readable, before, streams.len());
    Ok((streams, readable))
}

/// Classification of named streams reads only those, so no other stream's answer matters.
fn classify_scope(wanted: Vec<String>) -> Scope {
    if wanted.is_empty() {
        Scope::every()
    } else {
        Scope::requested(wanted.into_iter().map(|name| (StreamType::Logs, name)))
    }
}

async fn legacy_sources(
    org_id: &str,
    user_id: &str,
    mut requested: StreamSet,
) -> Result<Option<StreamSet>, AuthzUnavailable> {
    let denied = super::unreadable_streams(
        org_id,
        user_id,
        requested.iter().map(|(_, name)| name.as_str()),
    )
    .await?;
    requested.retain(|(_, name)| !denied.contains(name));
    Ok(Some(requested))
}

fn needs_stream_grant_lookup(permitted: Option<&[String]>, non_protected_logs: usize) -> bool {
    permitted.is_none() && non_protected_logs == 0
}

/// Whether any stream survived the read check; an org without streams keeps the grant's answer.
fn still_readable(readable: bool, before: usize, after: usize) -> bool {
    after > 0 || (readable && before == 0)
}

/// `None` is an unrestricted read; a list grants only the streams it names.
fn any_stream_readable(permitted: Option<&[String]>) -> bool {
    permitted.is_none_or(|names| !names.is_empty())
}

/// The org's pipelines the caller may read, as JSON; `None` when they may read none.
async fn readable_pipelines(org_id: &str, user_id: &str) -> Result<Option<Vec<Value>>, Response> {
    use o2_openfga::meta::mapping::OFGA_MODELS;

    let key = OFGA_MODELS
        .get("pipelines")
        .map_or("pipelines", |model| model.key);
    let permitted = match openobserve_api_common::auth::validator::list_objects_for_user(
        org_id, user_id, "GET", key,
    )
    .await
    {
        Ok(permitted) => permitted,
        Err(e) => {
            return match list_unavailable(&e) {
                Some(outage) => Err(unavailable_response(SITE_LIST_OBJECTS, outage)),
                None => Ok(None),
            };
        }
    };
    let Ok(list) = pipeline_service::list_user_pipelines(org_id, permitted).await else {
        return Ok(None);
    };
    Ok(Some(
        list.iter()
            .filter_map(|p| serde_json::to_value(p).ok())
            .collect(),
    ))
}

/// Readable or not, so an unreadable realtime pipeline is never mistaken for none.
async fn all_pipelines(org_id: &str) -> Result<Vec<Value>, Response> {
    let list = pipeline_service::list_user_pipelines(org_id, None)
        .await
        .map_err(Response::from)?;
    Ok(list
        .iter()
        .filter_map(|p| serde_json::to_value(p).ok())
        .collect())
}

async fn can(
    org_id: &str,
    user_id: &str,
    object_type: &str,
    method: &str,
    id: &str,
) -> Result<bool, Response> {
    try_check_permissions(
        id,
        org_id,
        user_id,
        object_type,
        method,
        None,
        id == org_id,
        false,
        true,
    )
    .await
    .map_err(|err| unavailable_response(SITE_PERMISSION_CHECK, err))
}

/// Runs `sql` over the stream with the caller's permissions; `None` when it cannot be read.
async fn search_rows(
    org_id: &str,
    user_id: &str,
    stream: &str,
    sql: String,
    start_time: i64,
    end_time: i64,
    size: i64,
) -> Option<Vec<Value>> {
    search_service::gate::check_search_allowed(org_id, Some((stream, StreamType::Logs))).ok()?;
    super::guard_stream_reads(org_id, user_id, [stream])
        .await
        .ok()?;
    let req = SearchRequest::new(sql, start_time, end_time).with_size(size);
    let trace_id = config::ider::generate_trace_id();
    let input =
        SearchInput::internal(&trace_id, org_id, StreamType::Logs, req).with_user_id(Some(user_id));
    search_service::search(input).await.ok().map(|res| res.hits)
}

async fn recent_activity(org_id: &str, user_id: &str, stream: &str, now: i64) -> Option<Activity> {
    let sql = format!(
        "SELECT COUNT(*) AS zo_n, MAX(_timestamp) AS zo_last FROM {}",
        quote_identifier(stream)
    );
    let hits = search_rows(
        org_id,
        user_id,
        stream,
        sql,
        now - ACTIVITY_LOOKBACK_US,
        now,
        1,
    )
    .await?;
    let row = hits.first()?;
    Some(Activity {
        doc_num: row.get("zo_n").and_then(Value::as_i64).unwrap_or(0),
        doc_time_max: row.get("zo_last").and_then(Value::as_i64).unwrap_or(0),
    })
}

async fn classify_one(
    org_id: &str,
    user_id: &str,
    stream: &common::meta::stream::Stream,
    now: i64,
) -> Option<ClassifyResult> {
    let schema = infra::schema::get(org_id, &stream.name, StreamType::Logs)
        .await
        .ok()?;
    let fields: Vec<String> = schema.fields().iter().map(|f| f.name().clone()).collect();
    let sql = format!("SELECT * FROM {}", quote_identifier(&stream.name));
    let samples: Vec<Map<String, Value>> = search_rows(
        org_id,
        user_id,
        &stream.name,
        sql,
        now - SAMPLE_WINDOW_US,
        now,
        SAMPLE_ROWS,
    )
    .await
    .unwrap_or_default()
    .into_iter()
    .filter_map(|row| match row {
        Value::Object(map) => Some(map),
        _ => None,
    })
    .collect();
    let sampled = !samples.is_empty();
    record_seen(
        org_id,
        &stream.name,
        samples.len() as i64,
        newest_timestamp(&samples),
    );
    let verdict = judge_stream(&fields, &samples).unwrap_or_else(unmatched_verdict);
    CLASSIFY_MEMO.lock().unwrap().insert(
        (org_id.to_string(), stream.name.clone()),
        ClassifyMemo {
            created_at: stream.stats.created_at,
            sampled,
            at: now,
        },
    );
    let current = infra::schema::get_settings(org_id, &stream.name, StreamType::Logs)
        .await
        .and_then(|s| s.security.clone());
    // Security read alone lets a caller sample a source; changing its setting needs a stream read.
    let stored = match verdict_update(current.as_ref(), &verdict) {
        Some(update)
            if super::guard_own_stream_read(org_id, user_id, &stream.name)
                .await
                .is_ok() =>
        {
            store_setting_as(org_id, user_id, CLASSIFIER_ACTOR, &stream.name, update)
                .await
                .is_ok()
        }
        _ => false,
    };
    Some(ClassifyResult {
        stream: stream.name.clone(),
        verdict,
        sampled,
        stored,
    })
}

/// Refuses a setting write before any side effect; the route's own Security grant authorized it.
async fn check_setting(
    org_id: &str,
    user_id: &str,
    stream_name: &str,
    setting: &SecuritySourceSetting,
) -> Result<(), Response> {
    let update = UpdateStreamSettings {
        security: Some(Some(setting.clone())),
        ..Default::default()
    };
    super::streams::guard_settings_update(org_id, user_id, stream_name, StreamType::Logs, &update)
        .await?;
    o2_enterprise::enterprise::security::sources::validate(setting)
        .map_err(MetaHttpResponse::bad_request)
}

/// Stores a stream's security setting with the same checks, stamp and audit as a settings update.
async fn store_setting(
    org_id: &str,
    user_id: &str,
    stream_name: &str,
    setting: SecuritySourceSetting,
) -> Result<SecuritySourceSetting, Response> {
    store_setting_as(org_id, user_id, user_id, stream_name, setting).await
}

/// [`store_setting`] checked against `user_id` but recorded and audited as made by `by`.
async fn store_setting_as(
    org_id: &str,
    user_id: &str,
    by: &str,
    stream_name: &str,
    setting: SecuritySourceSetting,
) -> Result<SecuritySourceSetting, Response> {
    check_setting(org_id, user_id, stream_name, &setting).await?;
    let (stored, change) = crate::request::stream::plan_security_setting(
        org_id,
        stream_name,
        StreamType::Logs,
        by,
        Some(setting),
    )
    .await?;
    let update = UpdateStreamSettings {
        security: Some(stored.clone()),
        index_all_values: all_values_indexed(stored.as_ref()),
        ..Default::default()
    };
    let resp = stream::update_stream_settings(org_id, stream_name, StreamType::Logs, update)
        .await
        .map_err(MetaHttpResponse::internal_error)?;
    if resp.status() != StatusCode::OK {
        return Err(resp);
    }
    if let Some(change) = change {
        crate::request::stream::audit_security_change(org_id, stream_name, by, change).await;
    }
    if source_reason(stored.as_ref()).is_some() {
        // Already logged, and the next Sources listing tries again.
        let _ = openobserve_core::alerts::scheduler::source_silence::ensure_trigger(org_id).await;
    }
    Ok(stored.unwrap_or_default())
}

/// `match_all()` needs a full-text field, which vendor logs lack until every value is indexed.
fn all_values_indexed(setting: Option<&SecuritySourceSetting>) -> Option<bool> {
    o2_enterprise::enterprise::security::streams::admits_security_read(setting).then_some(true)
}

/// The request's columns, deduplicated, with each type in its canonical spelling.
/// A name asked for twice with different types is refused, since either choice would be a guess.
fn checked_columns(fields: Vec<ColumnField>) -> Result<Vec<ColumnField>, String> {
    if fields.len() > MAX_NEW_COLUMNS {
        return Err(format!(
            "At most {MAX_NEW_COLUMNS} columns can be added at once"
        ));
    }
    let mut out: Vec<ColumnField> = Vec::with_capacity(fields.len());
    for field in fields {
        // The stored name must be the one the detection SQL reads, so no rewrite is accepted.
        let valid = !field.name.is_empty()
            && field.name.chars().count() <= MAX_COLUMN_NAME_CHARS
            && matches!(format_label_name_cow(&field.name), Cow::Borrowed(_));
        if !valid {
            return Err(format!("Invalid column name {:?}", field.name));
        }
        let Some(data_type) = COLUMN_TYPES
            .iter()
            .find(|t| t.eq_ignore_ascii_case(&field.r#type))
        else {
            return Err(format!(
                "Column {} has unsupported type {:?}",
                field.name, field.r#type
            ));
        };
        match out.iter_mut().find(|f| f.name == field.name) {
            Some(seen) if seen.r#type != *data_type => {
                return Err(format!(
                    "Column {} is asked for as both {} and {data_type}",
                    field.name, seen.r#type
                ));
            }
            // Two paths for one column leave its depth unknown, and an unknown depth is allowed.
            Some(seen) if seen.path != field.path => seen.path = None,
            Some(_) => {}
            None => out.push(ColumnField {
                name: field.name,
                r#type: data_type.to_string(),
                path: field.path,
            }),
        }
    }
    Ok(out)
}

/// Splits checked columns into those to ensure and the names ingestion owns, which stay as they
/// are.
fn plan_columns(fields: Vec<ColumnField>) -> (Vec<ColumnField>, Vec<String>) {
    let (reserved, wanted): (Vec<ColumnField>, Vec<ColumnField>) = fields
        .into_iter()
        .partition(|f| config::is_uds_internal_column(&f.name));
    (wanted, reserved.into_iter().map(|f| f.name).collect())
}

/// The refusal the stream's settings give the wanted columns, if any.
fn column_refusal(settings: &StreamSettings, wanted: &[ColumnField]) -> Option<ColumnRefusal> {
    // Without the Streams update grant, this route may only shape what Security already reads.
    if source_reason(settings.security.as_ref()).is_none() {
        return Some(ColumnRefusal::NotASource);
    }
    let uncovered = outside_uds(&settings.defined_schema_fields, wanted);
    if !uncovered.is_empty() {
        return Some(ColumnRefusal::OutsideUds(uncovered));
    }
    let level = settings
        .flatten_level
        .filter(|level| *level > 0)
        .map_or(config::get_config().limit.ingest_flatten_level, |level| {
            level as u32
        });
    let names = too_deep(level, wanted);
    (!names.is_empty()).then_some(ColumnRefusal::TooDeep { names, level })
}

/// [column_refusal] judged on the settings a locked schema row stores.
fn stored_refusal(
    wanted: Vec<ColumnField>,
) -> impl FnOnce(&arrow_schema::Schema) -> Option<ColumnRefusal> + Send + 'static {
    move |schema| {
        let settings = infra::schema::unwrap_stream_settings(schema).unwrap_or_default();
        column_refusal(&settings, &wanted)
    }
}

/// Wanted columns a user-defined schema would pack into the catch-all field instead of filling.
fn outside_uds(defined_schema_fields: &[String], wanted: &[ColumnField]) -> Vec<String> {
    if defined_schema_fields.is_empty() {
        return Vec::new();
    }
    let kept = schema::effective_uds_fields(StreamType::Logs, defined_schema_fields);
    wanted
        .iter()
        .filter(|f| !kept.contains(&f.name))
        .map(|f| f.name.clone())
        .collect()
}

/// Wanted columns whose event path nests deeper than the stream's flatten level (0 is unlimited).
fn too_deep(level: u32, wanted: &[ColumnField]) -> Vec<String> {
    // The compiler never reads a column nested deeper than its own level.
    if level == 0 || level as usize >= INGEST_FLATTEN_LEVEL {
        return Vec::new();
    }
    // A name's underscores may belong to one flat key, so only a known path proves the nesting.
    let nested_deeper =
        |path: &str| path.split('.').filter(|s| !s.is_empty()).count() > level as usize;
    wanted
        .iter()
        .filter(|f| f.path.as_deref().is_some_and(nested_deeper))
        .map(|f| f.name.clone())
        .collect()
}

fn column_type(name: &str) -> arrow_schema::DataType {
    if name == "Int64" {
        arrow_schema::DataType::Int64
    } else {
        arrow_schema::DataType::Utf8
    }
}

/// Reports every wanted column as added by this request or already present.
fn column_outcome(
    wanted: Vec<ColumnField>,
    reserved: Vec<String>,
    added: &[arrow_schema::Field],
) -> ColumnsResponse {
    let (added_now, present): (Vec<ColumnField>, Vec<ColumnField>) = wanted
        .into_iter()
        .partition(|f| added.iter().any(|a| a.name() == &f.name));
    ColumnsResponse {
        added: added_now.into_iter().map(|f| f.name).collect(),
        present: present.into_iter().map(|f| f.name).collect(),
        reserved,
    }
}

fn new_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

async fn attach(
    org_id: &str,
    user_id: &str,
    stream_name: &str,
    req: AttachRequest,
) -> Result<AttachResponse, Response> {
    let Some(settings) = infra::schema::get_settings(org_id, stream_name, StreamType::Logs).await
    else {
        return Err(MetaHttpResponse::not_found("Stream not found"));
    };
    let current = settings.security.clone();
    let source_type = current
        .as_ref()
        .map(|s| s.source_type.clone())
        .unwrap_or_default();
    let pack = match (req.pack_id.as_deref(), req.pack_version) {
        (Some(id), Some(version)) => find_pack(id, version),
        (Some(id), None) => o2_enterprise::enterprise::security::ocsf::packs()
            .iter()
            .filter(|p| p.manifest.id == id)
            .max_by_key(|p| p.manifest.version),
        _ => offered_pack(&source_type),
    }
    .ok_or_else(|| {
        let message = if source_type == OCSF_NATIVE {
            "This stream is already OCSF, so it needs no pack"
        } else {
            "Unknown OCSF pack"
        };
        conflict(AttachError::new(AttachErrorCode::UnknownPack, message))
    })?;

    for (object_type, method) in [
        ("functions", "POST"),
        ("pipelines", "POST"),
        ("pipelines", "PUT"),
    ] {
        if !can(org_id, user_id, object_type, method, org_id).await? {
            return Err(denied(
                AttachErrorCode::PermissionDenied,
                "You need permission to edit functions and pipelines for this stream.",
            ));
        }
    }

    let checks = StreamForChecks {
        flatten_level: settings.flatten_level,
        defined_schema_fields: Some(settings.defined_schema_fields.clone()),
    };
    let cfg = AttachConfig {
        global_flatten_level: config::get_config().limit.ingest_flatten_level as i64,
        ..Default::default()
    };
    let pipelines = all_pipelines(org_id).await?;
    let existing = realtime_pipelines_for(&pipelines, stream_name)
        .first()
        .map(|p| (*p).clone());
    let blocks = pre_attach_checks(&checks, existing.as_ref(), &cfg);
    if !blocks.is_empty() {
        return Err(conflict(AttachError {
            blocks,
            ..AttachError::new(
                AttachErrorCode::Blocked,
                "This stream cannot take a pack as configured.",
            )
        }));
    }
    if let Some(pipeline) = existing.as_ref()
        && !can(org_id, user_id, "pipelines", "PUT", pipeline_id(pipeline)).await?
    {
        return Err(denied(
            AttachErrorCode::PipelineNoAccess,
            "This stream has a pipeline you don't have access to.",
        ));
    }

    // The pipeline id is unknown until it is created; a fresh one validates as the real one will.
    let planned_pipeline = existing
        .as_ref()
        .map_or_else(config::ider::generate, |p| pipeline_id(p).to_string());
    let planned = attached_setting(
        current.as_ref(),
        pack,
        &source_type,
        &planned_pipeline,
        existing.is_none(),
        true,
        now_micros(),
    );
    check_setting(org_id, user_id, stream_name, &planned).await?;

    let name = function_name(pack, stream_name);
    let program = entity_program(&pack.vrl, stream_name);
    let stored = db::functions::get(org_id, &name)
        .await
        .ok()
        .map(|f| f.function);
    let mut plan = plan_attach(
        pack,
        stream_name,
        stored.as_deref(),
        existing.as_ref(),
        &checks,
        &cfg,
    )
    .map_err(conflict)?;
    if req.dry_run {
        let schema = infra::schema::get(org_id, stream_name, StreamType::Logs)
            .await
            .map_err(|e| MetaHttpResponse::internal_error(e.to_string()))?;
        let columns: Vec<String> = schema.fields().iter().map(|f| f.name().clone()).collect();
        plan.overwrites = overwritten_columns(pack, &columns);
        return Ok(AttachResponse {
            setting: planned,
            pipeline_id: plan.pipeline_id.clone(),
            // A dry run creates nothing; `plan.pipeline_action` says whether attach would.
            pipeline_created: false,
            plan,
            dry_run: true,
        });
    }
    ensure_function(org_id, user_id, &name, &program).await?;

    let check = StreamReadCheck { org_id, user_id };
    let (pipeline_id, created) = match existing {
        Some(pipeline) => (pipeline_id(&pipeline).to_string(), false),
        None => create_pipeline(org_id, stream_name, pack, &name, &check).await?,
    };
    if !created {
        extend_pipeline(
            org_id,
            &pipeline_id,
            pack,
            &checks,
            stream_name,
            &cfg,
            &check,
        )
        .await?;
    }
    let setting = attached_setting(
        current.as_ref(),
        pack,
        &source_type,
        &pipeline_id,
        created,
        true,
        now_micros(),
    );
    let setting = store_setting(org_id, user_id, stream_name, setting).await?;
    Ok(AttachResponse {
        setting,
        pipeline_id,
        pipeline_created: created,
        plan,
        dry_run: false,
    })
}

async fn ensure_function(
    org_id: &str,
    user_id: &str,
    name: &str,
    program: &str,
) -> Result<(), Response> {
    let stored = || async {
        db::functions::get(org_id, name)
            .await
            .ok()
            .map(|f| f.function)
    };
    let FunctionPlan::Create { name, program } =
        plan_function(stored().await.as_deref(), name, program).map_err(conflict)?
    else {
        return Ok(());
    };
    let transform = Transform {
        function: program.clone(),
        name: name.clone(),
        params: "row".to_string(),
        num_args: 0,
        trans_type: Some(0),
        streams: None,
    };
    let check = StreamReadCheck { org_id, user_id };
    let resp = openobserve_core::functions::save_function_checked(
        org_id.to_string(),
        transform,
        Some(&check),
    )
    .await
    .map_err(|e| MetaHttpResponse::internal_error(e.to_string()))?;
    if resp.status() == StatusCode::OK {
        return Ok(());
    }
    // A parallel attach may have created it first; that is fine when the text is ours.
    match stored().await {
        Some(after) => plan_function(Some(&after), &name, &program)
            .map(|_| ())
            .map_err(conflict),
        None => Err(resp),
    }
}

async fn create_pipeline(
    org_id: &str,
    stream_name: &str,
    pack: &o2_enterprise::enterprise::security::ocsf::OcsfPack,
    function: &str,
    check: &StreamReadCheck<'_>,
) -> Result<(String, bool), Response> {
    let node = our_node(
        &pack.manifest.id,
        pack.manifest.version,
        function,
        100.0,
        100.0,
        new_id(),
    );
    let mut next = new_id;
    let json = new_pipeline(org_id, stream_name, node, &mut next);
    let mut pipeline: Pipeline = serde_json::from_value(json)
        .map_err(|e| MetaHttpResponse::internal_error(e.to_string()))?;
    pipeline.id = config::ider::generate();
    pipeline.name = pipeline.name.trim().to_lowercase();
    pipeline.org = org_id.to_string();
    let mine = pipeline.id.clone();
    match pipeline_service::save_user_pipeline_checked(pipeline, Some(check)).await {
        Ok(()) => {}
        Err(PipelineError::StreamInUse) => {
            let list = all_pipelines(org_id).await?;
            let found = realtime_pipelines_for(&list, stream_name);
            if found.is_empty() {
                return Err(PipelineError::StreamInUse.into());
            }
            return Ok((pick_winner(&found).to_string(), false));
        }
        Err(e) => return Err(e.into()),
    }
    // The in-use check is read-then-insert, so two parallel creates can both land; keep one.
    let list = all_pipelines(org_id).await?;
    let found = realtime_pipelines_for(&list, stream_name);
    if found.len() > 1 {
        let winner = pick_winner(&found).to_string();
        if winner != mine
            && let Err(e) = pipeline_service::delete_user_pipeline(org_id, &mine).await
        {
            log::warn!(
                "[SECURITY] attach on {org_id}/{stream_name} left duplicate pipeline {mine}: {e}"
            );
        }
        let created = winner == mine;
        return Ok((winner, created));
    }
    Ok((mine, true))
}

async fn extend_pipeline(
    org_id: &str,
    id: &str,
    pack: &o2_enterprise::enterprise::security::ocsf::OcsfPack,
    checks: &StreamForChecks,
    stream_name: &str,
    cfg: &AttachConfig,
    check: &StreamReadCheck<'_>,
) -> Result<(), Response> {
    for attempt in 0..2 {
        let pipeline = pipeline_service::get_user_pipeline(org_id, id)
            .await
            .map_err(Response::from)?;
        let json = serde_json::to_value(&pipeline)
            .map_err(|e| MetaHttpResponse::internal_error(e.to_string()))?;
        let mut next = new_id;
        let ExtendPlan::Update(json) =
            plan_extend(&json, pack, checks, stream_name, Some(cfg), &mut next)
                .map_err(conflict)?
        else {
            return Ok(());
        };
        let updated: Pipeline = serde_json::from_value(json)
            .map_err(|e| MetaHttpResponse::internal_error(e.to_string()))?;
        match pipeline_service::update_user_pipeline_checked(org_id, updated, Some(check)).await {
            Ok(_) => return Ok(()),
            // A stale version is retried once against the reloaded pipeline, which is re-checked.
            Err(PipelineError::Modified(_)) if attempt == 0 => continue,
            Err(e) => return Err(e.into()),
        }
    }
    Ok(())
}

async fn detach(
    org_id: &str,
    user_id: &str,
    stream_name: &str,
) -> Result<DetachResponse, Response> {
    let current = infra::schema::get_settings(org_id, stream_name, StreamType::Logs)
        .await
        .and_then(|s| s.security.clone());
    let pipelines = all_pipelines(org_id).await?;
    let realtime = realtime_pipelines_for(&pipelines, stream_name)
        .first()
        .map(|p| (*p).clone());
    let Some(target) = detach_target(current.as_ref(), realtime.as_ref()) else {
        return Err(MetaHttpResponse::not_found(
            "No OCSF pack is attached to this stream",
        ));
    };
    if let Some(current) = current.as_ref() {
        check_setting(
            org_id,
            user_id,
            stream_name,
            &detached_setting(current, now_micros()),
        )
        .await?;
    }
    let mut skipped = None;
    if !target.pipeline_id.is_empty() {
        let recorded = pipeline_service::get_user_pipeline(org_id, &target.pipeline_id)
            .await
            .ok()
            .and_then(|p| serde_json::to_value(&p).ok());
        match plan_detach(recorded.as_ref(), &target, stream_name) {
            DetachPlan::Skip(reason) => {
                skipped = Some(DetachSkip {
                    pipeline_id: target.pipeline_id.clone(),
                    reason,
                });
            }
            DetachPlan::DeletePipeline => {
                if !can(org_id, user_id, "pipelines", "DELETE", &target.pipeline_id).await? {
                    return Err(denied(
                        AttachErrorCode::PermissionDenied,
                        "You need permission to delete this stream's pipeline.",
                    ));
                }
                pipeline_service::delete_user_pipeline(org_id, &target.pipeline_id)
                    .await
                    .map_err(Response::from)?;
            }
            DetachPlan::Update(json) => {
                if !can(org_id, user_id, "pipelines", "PUT", &target.pipeline_id).await? {
                    return Err(denied(
                        AttachErrorCode::PermissionDenied,
                        "You need permission to edit this stream's pipeline.",
                    ));
                }
                let updated: Pipeline = serde_json::from_value(json)
                    .map_err(|e| MetaHttpResponse::internal_error(e.to_string()))?;
                let check = StreamReadCheck { org_id, user_id };
                pipeline_service::update_user_pipeline_checked(org_id, updated, Some(&check))
                    .await
                    .map_err(Response::from)?;
            }
        }
    }
    // An undecided stream with an unrecorded node must not gain a setting it never had.
    let setting = match current.as_ref() {
        Some(current) => Some(
            store_setting(
                org_id,
                user_id,
                stream_name,
                detached_setting(current, now_micros()),
            )
            .await?,
        ),
        None => None,
    };
    let function = setting_function_name(&target, stream_name);
    // Best-effort cleanup after the detach is stored, so an outage keeps the function.
    if can(org_id, user_id, "functions", "DELETE", &function)
        .await
        .unwrap_or(false)
    {
        // A function another pipeline still uses refuses deletion; detach succeeds either way.
        if let Err(e) = openobserve_core::functions::delete_function(org_id, &function).await {
            use openobserve_core::functions::FunctionDeleteError;
            match e {
                FunctionDeleteError::FunctionInUse(m)
                | FunctionDeleteError::PipelineDependencies(m) => log::debug!(
                    "[SECURITY] detach on {org_id}/{stream_name} kept function {function}: {m}"
                ),
                FunctionDeleteError::NotFound => log::warn!(
                    "[SECURITY] detach on {org_id}/{stream_name} could not delete function {function}"
                ),
            }
        }
    }
    Ok(DetachResponse { setting, skipped })
}

#[cfg(test)]
mod tests {
    use openobserve_core::{
        authz::{
            FakeStreamChecker, TypedStream, fake_checker,
            list::{
                AuthzUnavailable, SITE_SECURITY_SOURCES, SMALL_REQUEST_OBJECTS, UnavailableReason,
            },
            within_budget,
        },
        security::admit_security_sources_once_with,
    };

    use super::*;
    use crate::request::{
        authz_error_table::security_sources,
        service_streams::tests::{SHADOW_TESTS, shadow_list_counts},
    };

    fn source_streams() -> StreamSet {
        ["granted", "private", "security_source"]
            .into_iter()
            .map(|name| (StreamType::Logs, name.to_string()))
            .collect()
    }

    async fn fake_sources_in_mode(
        checker: &FakeStreamChecker,
        org_id: &str,
        user_id: &str,
        requested: &StreamSet,
    ) -> Result<Option<StreamSet>, AuthzUnavailable> {
        readable_sources_in_mode(
            checker,
            org_id,
            user_id,
            requested,
            &Scope::every(),
            |requested| legacy_sources(org_id, user_id, requested),
            |denied| {
                admit_security_sources_once_with(checker, org_id, user_id, denied, true, |name| {
                    std::future::ready((name == "security_source").then_some(
                        SecuritySourceSetting {
                            included: Some(true),
                            ..Default::default()
                        },
                    ))
                })
            },
        )
        .await
    }

    #[test]
    fn test_list_objects_gate_requires_no_non_protected_logs() {
        assert!(needs_stream_grant_lookup(None, 0));
        assert!(!needs_stream_grant_lookup(None, 1));
        assert!(!needs_stream_grant_lookup(Some(&[]), 0));
        assert!(!needs_stream_grant_lookup(
            Some(&["logs:granted".to_string()]),
            0,
        ));
    }

    #[tokio::test]
    async fn test_source_modes_match_legacy_roles() {
        let checker = fake_checker();
        let requested = source_streams();
        for role in ["user", "custom", "editor", "admin"] {
            for mode in [ListMode::Off, ListMode::On] {
                let org_id = format!("security_sources_modes_{role}_{mode:?}");
                let user_id = if role == "admin" {
                    org_id.clone()
                } else {
                    format!("{org_id}_reader")
                };
                checker.set_role(&org_id, &user_id, role);
                checker.set_list_mode(&user_id, mode);
                if role == "admin" {
                    checker.grant_admin(&org_id, &user_id);
                }
                checker.grant_read(
                    &user_id,
                    &TypedStream {
                        org_id: org_id.clone(),
                        stream_type: StreamType::Logs,
                        name: "granted".to_string(),
                    },
                );
                let legacy = legacy_sources(&org_id, &user_id, requested.clone())
                    .await
                    .unwrap()
                    .unwrap();
                let expected_len = if matches!(role, "editor" | "admin") {
                    requested.len()
                } else {
                    1
                };
                assert_eq!(legacy.len(), expected_len);
                let readable = fake_sources_in_mode(&checker, &org_id, &user_id, &requested)
                    .await
                    .unwrap();
                let expected = if role == "admin" && mode == ListMode::On {
                    None
                } else {
                    Some(legacy)
                };
                assert_eq!(readable, expected, "role {role}, mode {mode:?}");
                assert_eq!(checker.calls(&user_id).object_checks, 0);
            }
        }
    }

    #[tokio::test]
    async fn test_source_new_path_within_five_calls() {
        let checker = fake_checker();
        let user_id = "security_sources_budget_analyst";
        checker.set_list_mode(user_id, ListMode::On);
        checker.grant_org_wide_check(user_id, "org", "security");
        let requested = source_streams();
        let readable = within_budget(
            5,
            fake_sources_in_mode(&checker, "org", user_id, &requested),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(
            readable,
            StreamSet::from([(StreamType::Logs, "security_source".to_string())])
        );
        assert_eq!(checker.calls(user_id).total(), 5);
        assert_eq!(checker.calls(user_id).org_wide_checks, 1);
        assert_eq!(checker.calls(user_id).object_checks, 0);
        assert_eq!(checker.calls(user_id).streams, 0);
    }

    #[tokio::test]
    async fn test_source_check_error_only_fails_when_security_does_not_admit_the_stream() {
        let failing = "a".repeat(220);
        for count in [2, SMALL_REQUEST_OBJECTS + 1] {
            let mut names = vec![failing.clone()];
            names.extend((1..count).map(|i| format!("denied_{i}")));
            let checker = FakeStreamChecker::default();
            for (user, admitted) in [("admitted", true), ("denied", false)] {
                checker.set_list_mode(user, ListMode::On);
                checker.set_small_request_objects(user, SMALL_REQUEST_OBJECTS);
                checker.grant_read(
                    user,
                    &TypedStream {
                        org_id: "org".to_string(),
                        stream_type: StreamType::Logs,
                        name: failing.clone(),
                    },
                );
                if admitted {
                    checker.grant_org_wide_check(user, "org", "security");
                }
                if count <= SMALL_REQUEST_OBJECTS {
                    checker.fail_stream_read_once(user, &failing);
                } else {
                    checker.fail_object_check_of(user, &failing, UnavailableReason::Timeout);
                }
                let result = within_budget(
                    7,
                    security_sources(
                        &checker,
                        "org",
                        user,
                        &names,
                        &Scope::every(),
                        Some(&failing),
                    ),
                )
                .await;
                let expected = if admitted {
                    Ok(Some(StreamSet::from([(StreamType::Logs, failing.clone())])))
                } else {
                    Err(UnavailableReason::Timeout.into())
                };
                assert_eq!(result, expected, "{count} streams, {user}");
                assert_eq!(checker.calls(user).org_wide_checks, 1);
            }
        }
    }

    #[tokio::test]
    async fn test_classify_scope_ignores_an_unrequested_stream_timeout() {
        let checker = FakeStreamChecker::default();
        let names = vec!["denied".to_string(), "timeout".to_string()];
        let scope = classify_scope(vec!["denied".to_string()]);
        for (user, mode) in [("off", ListMode::Off), ("on", ListMode::On)] {
            checker.set_list_mode(user, mode);
            checker.set_small_request_objects(user, SMALL_REQUEST_OBJECTS);
            checker.grant_read(
                user,
                &TypedStream {
                    org_id: "org".to_string(),
                    stream_type: StreamType::Logs,
                    name: "timeout".to_string(),
                },
            );
            checker.fail_stream_read_once(user, "timeout");
        }
        let off = security_sources(&checker, "org", "off", &names, &scope, None).await;
        let on = security_sources(&checker, "org", "on", &names, &scope, None).await;
        assert_eq!(off, Ok(Some(StreamSet::new())));
        assert_eq!(on, off);
        for user in ["off", "on"] {
            let calls = checker.calls(user);
            assert_eq!((calls.streams, calls.object_checks), (1, 0));
        }
    }

    #[tokio::test]
    async fn test_source_failures_return_unavailable_instead_of_partial_grants() {
        let checker = fake_checker();
        for security_failure in [false, true] {
            let user_id = format!("security_sources_failure_{security_failure}");
            checker.set_list_mode(&user_id, ListMode::On);
            if security_failure {
                checker.fail_org_wide_check_once(&user_id, UnavailableReason::Transport);
            } else {
                checker.fail_types_access_once(&user_id, UnavailableReason::Transport);
            }
            let error = fake_sources_in_mode(&checker, "org", &user_id, &source_streams())
                .await
                .unwrap_err();
            assert_eq!(error.reason, UnavailableReason::Transport);
            assert_eq!(checker.calls(&user_id).org_wide_checks, 1);
        }
    }

    #[tokio::test]
    async fn test_shadow_sources_keep_the_legacy_answer() {
        let _slot = SHADOW_TESTS.lock().await;
        let (compared, mismatches) = shadow_list_counts(SITE_SECURITY_SOURCES, StreamType::Logs);
        let checker = fake_checker();
        let user_id = "security_sources_shadow_reader";
        checker.set_list_mode(user_id, ListMode::Shadow);
        checker.set_shadow_sample(user_id, 1.0);
        checker.list_extra_once(user_id, StreamType::Logs, "private");
        let requested = source_streams();
        let legacy = legacy_sources("org", user_id, requested.clone())
            .await
            .unwrap();
        let readable = fake_sources_in_mode(&checker, "org", user_id, &requested)
            .await
            .unwrap();
        assert_eq!(readable, legacy);
        assert_eq!(checker.calls(user_id).streams, requested.len() * 2);
        assert_eq!(checker.calls(user_id).object_checks, 0);
        assert_eq!(
            shadow_list_counts(SITE_SECURITY_SOURCES, StreamType::Logs),
            (compared + 1, mismatches + 1),
        );
    }

    #[tokio::test]
    async fn test_off_and_shadow_sources_answer_a_legacy_check_outage_and_keep_denials() {
        let _slot = SHADOW_TESTS.lock().await;
        let checker = fake_checker();
        for mode in [ListMode::Off, ListMode::Shadow] {
            let user_id = format!("security_sources_legacy_denials_{mode:?}");
            checker.set_list_mode(&user_id, mode);
            checker.set_shadow_sample(&user_id, 1.0);
            checker.grant_read(
                &user_id,
                &TypedStream {
                    org_id: "org".to_string(),
                    stream_type: StreamType::Logs,
                    name: "granted".to_string(),
                },
            );
            checker.fail_stream_read_once(&user_id, "granted");
            let requested = source_streams();
            let readable = fake_sources_in_mode(&checker, "org", &user_id, &requested).await;
            assert_eq!(readable, Err(UnavailableReason::Timeout.into()), "{mode:?}");
            assert_eq!(checker.calls(&user_id).streams, requested.len());
            assert_eq!(checker.calls(&user_id).object_checks, 0);
            if mode == ListMode::Off {
                assert_eq!(checker.calls(&user_id).types_access, 0);
            }
            let readable = fake_sources_in_mode(&checker, "org", &user_id, &requested).await;
            let granted = StreamSet::from([(StreamType::Logs, "granted".to_string())]);
            assert_eq!(readable, Ok(Some(granted)), "{mode:?}");
        }
    }

    #[test]
    fn test_an_admitted_source_indexes_every_value_for_match_all() {
        let attached = SecuritySourceSetting {
            pack_id: "okta_system_log".to_string(),
            ..Default::default()
        };
        assert_eq!(all_values_indexed(Some(&attached)), Some(true));
        let included = SecuritySourceSetting {
            included: Some(true),
            ..Default::default()
        };
        assert_eq!(all_values_indexed(Some(&included)), Some(true));
        let classified_only = SecuritySourceSetting {
            source_type: "github_audit".to_string(),
            ..Default::default()
        };
        assert_eq!(
            all_values_indexed(Some(&classified_only)),
            None,
            "left as the operator set it"
        );
        assert_eq!(all_values_indexed(None), None);
    }

    #[test]
    fn test_any_stream_readable() {
        assert!(any_stream_readable(None));
        assert!(any_stream_readable(Some(&["logs:okta".to_string()])));
        assert!(!any_stream_readable(Some(&[])));
    }

    #[test]
    fn test_a_caller_left_with_no_stream_reads_none() {
        assert!(still_readable(true, 3, 1));
        assert!(!still_readable(true, 3, 0));
        assert!(still_readable(true, 0, 0));
        assert!(!still_readable(false, 0, 0));
        assert!(
            still_readable(false, 3, 1),
            "a Security source alone is readable"
        );
    }

    #[test]
    fn test_a_listed_source_is_quiet_exactly_when_it_is_silent_past_its_cadence() {
        use o2_enterprise::enterprise::security::sources::{
            activity::{Activity, SourceHealth},
            silence::{SilenceSettings, SilenceState, SourceInput, view},
        };
        let now = 1_800_000_000_000_000;
        let input = |doc_time_max| SourceInput {
            stream: "s",
            setting: None,
            activity: Activity {
                doc_num: 1,
                doc_time_max,
            },
        };
        let state = SilenceState::default();
        let settings = SilenceSettings::default();
        let fresh = view(&state, &input(now - 60_000_000), now, &settings);
        let stale = view(&state, &input(now - 3 * 86_400_000_000), now, &settings);
        assert_eq!(
            health_by_cadence(SourceHealth::Quiet, &fresh),
            SourceHealth::Live
        );
        assert_eq!(
            health_by_cadence(SourceHealth::Live, &stale),
            SourceHealth::Quiet
        );
        assert_eq!(
            health_by_cadence(SourceHealth::Never, &stale),
            SourceHealth::Never
        );
    }

    #[test]
    fn test_sources_response_flattens_the_listing() {
        let body = serde_json::to_value(SourcesResponse {
            listing: SourceListing::default(),
            streams_readable: false,
            silence: BTreeMap::new(),
        })
        .unwrap();
        assert_eq!(body["streams_readable"], false);
        assert!(body["silence"].as_object().unwrap().is_empty());
        assert!(body["streams"].as_array().unwrap().is_empty());
        assert!(body.get("listing").is_none());
    }

    #[test]
    fn test_conflict_statuses() {
        let status = |code| conflict(AttachError::new(code, "x")).status();
        assert_eq!(
            status(AttachErrorCode::PipelineNoAccess),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            status(AttachErrorCode::PermissionDenied),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            status(AttachErrorCode::UnknownPack),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(status(AttachErrorCode::Blocked), StatusCode::CONFLICT);
        assert_eq!(
            status(AttachErrorCode::FunctionEditedOutside),
            StatusCode::CONFLICT
        );
    }

    #[tokio::test]
    async fn test_a_stranger_cannot_use_the_routes() {
        let stranger = format!("{}@example.com", config::ider::ksuid());
        for method in ["GET", "PUT", "POST", "DELETE"] {
            let refused = require("org", &stranger, method).await.unwrap_err();
            assert_eq!(refused.status(), StatusCode::FORBIDDEN);
        }
    }

    fn column(name: &str, data_type: &str) -> ColumnField {
        ColumnField {
            name: name.to_string(),
            r#type: data_type.to_string(),
            path: None,
        }
    }

    fn column_at(name: &str, path: &str) -> ColumnField {
        ColumnField {
            path: Some(path.to_string()),
            ..column(name, "Utf8")
        }
    }

    #[test]
    fn test_checked_columns_refuse_names_the_stream_would_rewrite() {
        for name in ["", "EventID", "process.name", "a b", &"x".repeat(257)] {
            assert!(
                checked_columns(vec![column(name, "Utf8")]).is_err(),
                "{name:?}"
            );
        }
        assert!(checked_columns(vec![column("event_id", "Utf8")]).is_ok());
    }

    #[test]
    fn test_checked_columns_accept_only_the_compilers_types() {
        for data_type in ["Float64", "Boolean", "Binary", "", "Utf8; DROP"] {
            assert!(
                checked_columns(vec![column("x", data_type)]).is_err(),
                "{data_type:?}"
            );
        }
        let checked = checked_columns(vec![
            column("a", "utf8"),
            column("b", "INT64"),
            column("a", "Utf8"),
        ])
        .unwrap();
        let types: Vec<(&str, &str)> = checked
            .iter()
            .map(|f| (f.name.as_str(), f.r#type.as_str()))
            .collect();
        assert_eq!(types, [("a", "Utf8"), ("b", "Int64")]);
    }

    #[test]
    fn test_checked_columns_cap_one_request() {
        let many: Vec<ColumnField> = (0..=MAX_NEW_COLUMNS)
            .map(|i| column(&format!("c{i}"), "Utf8"))
            .collect();
        assert!(checked_columns(many[..MAX_NEW_COLUMNS].to_vec()).is_ok());
        assert!(checked_columns(many).is_err());
    }

    #[test]
    fn test_checked_columns_refuse_one_name_with_two_types() {
        let refused = checked_columns(vec![
            column("event_id", "Utf8"),
            column("event_id", "Int64"),
        ]);
        assert!(refused.is_err(), "{refused:?}");
        let refused = checked_columns(vec![
            column("event_id", "Int64"),
            column("event_id", "utf8"),
        ]);
        assert!(refused.is_err(), "{refused:?}");
    }

    #[test]
    fn test_plan_columns_sets_aside_every_column_ingestion_owns() {
        let all = config::get_config().common.column_all.clone();
        let (wanted, reserved) = plan_columns(vec![
            column(config::TIMESTAMP_COL_NAME, "Int64"),
            column(config::ALL_VALUES_COL_NAME, "Utf8"),
            column(&all, "Int64"),
            column("event_id", "Int64"),
        ]);
        let wanted: Vec<&str> = wanted.iter().map(|f| f.name.as_str()).collect();
        assert_eq!(wanted, ["event_id"]);
        assert_eq!(
            reserved,
            [
                config::TIMESTAMP_COL_NAME.to_string(),
                config::ALL_VALUES_COL_NAME.to_string(),
                all
            ]
        );
    }

    #[test]
    fn test_outside_uds_names_columns_ingestion_would_pack_away() {
        let wanted = vec![column("message", "Utf8"), column("eventtype", "Utf8")];
        assert!(outside_uds(&[], &wanted).is_empty());
        assert_eq!(
            outside_uds(&["message".to_string()], &wanted),
            ["eventtype".to_string()]
        );
        let both = ["message".to_string(), "eventtype".to_string()];
        assert!(outside_uds(&both, &wanted).is_empty());
    }

    #[test]
    fn test_columns_deeper_than_a_low_flatten_level_are_refused() {
        let wanted = vec![
            column_at("eventtype", "eventType"),
            column_at("user_name", "user.name"),
            column_at("actor_user_name", "actor.user.name"),
        ];
        assert_eq!(too_deep(1, &wanted), ["user_name", "actor_user_name"]);
        assert_eq!(too_deep(2, &wanted), ["actor_user_name"]);
        assert!(too_deep(0, &wanted).is_empty(), "0 flattens every level");
        assert!(too_deep(3, &wanted).is_empty());
        let settings = StreamSettings {
            flatten_level: Some(1),
            security: Some(SecuritySourceSetting {
                source_type: "aws_cloudtrail".to_string(),
                included: Some(true),
                ..Default::default()
            }),
            ..Default::default()
        };
        let refusal = column_refusal(&settings, &wanted);
        assert!(
            matches!(&refusal, Some(ColumnRefusal::TooDeep { level: 1, names }) if names.len() == 2),
            "{refusal:?}"
        );
        assert_eq!(
            refusal.unwrap().response("web").status(),
            StatusCode::BAD_REQUEST
        );
    }

    #[test]
    fn test_flat_names_with_underscores_are_never_judged_too_deep() {
        let flat = vec![
            column("user_name", "Utf8"),
            column_at("actor_user_name", "actor_user_name"),
        ];
        assert!(too_deep(1, &flat).is_empty());
        let settings = StreamSettings {
            flatten_level: Some(1),
            security: Some(SecuritySourceSetting {
                source_type: "aws_cloudtrail".to_string(),
                included: Some(true),
                ..Default::default()
            }),
            ..Default::default()
        };
        assert_eq!(column_refusal(&settings, &flat), None);
        let twice = checked_columns(vec![
            column_at("user_name", "user.name"),
            column_at("user_name", "user_name"),
        ])
        .unwrap();
        assert_eq!(twice[0].path, None, "two paths leave the depth unknown");
        assert!(too_deep(1, &twice).is_empty());
    }

    #[test]
    fn test_column_outcome_reports_only_what_the_write_added() {
        let added = [arrow_schema::Field::new(
            "event_id",
            arrow_schema::DataType::Int64,
            true,
        )];
        let outcome = column_outcome(
            vec![column("event_id", "Int64"), column("message", "Utf8")],
            vec!["_timestamp".to_string()],
            &added,
        );
        assert_eq!(
            outcome,
            ColumnsResponse {
                added: vec!["event_id".to_string()],
                present: vec!["message".to_string()],
                reserved: vec!["_timestamp".to_string()],
            }
        );
    }

    #[test]
    fn test_stream_lock_is_shared_per_stream() {
        let a = stream_lock("o", "s");
        let b = stream_lock("o", "s");
        let c = stream_lock("o", "t");
        assert!(Arc::ptr_eq(&a, &b));
        assert!(!Arc::ptr_eq(&a, &c));
    }

    mod end_to_end {
        use common::meta::stream::StreamCreate;
        use config::meta::{
            stream::{StreamField, StreamSettings},
            user::UserRole,
        };

        use super::*;
        use crate::request::{
            security::tests::{grant, meta_store},
            service_streams::tests::assert_authz_unavailable,
        };

        /// A fresh org's logs stream, and a root user whose Security grants are only `security`.
        async fn org_with_stream(security: &[&'static str]) -> (String, String) {
            use common::infra::config::{ORG_USERS, USERS};

            meta_store().await;
            let org = format!("srcs{}", &config::ider::ksuid().replace('-', "")[..10]);
            let user = format!("author-{org}@example.com");
            USERS.insert(
                user.clone(),
                infra::table::users::UserRecord {
                    email: user.clone(),
                    first_name: "A".to_string(),
                    last_name: "U".to_string(),
                    password: "hash".to_string(),
                    salt: "salt".to_string(),
                    is_root: false,
                    password_ext: None,
                    user_type: config::meta::user::UserType::Internal,
                    created_at: 0,
                    updated_at: 0,
                    must_reset_password: false,
                    password_reset_reason: None,
                    flagged_at: None,
                    password_updated_at: None,
                },
            );
            for (member_of, role) in [
                (org.as_str(), UserRole::Admin),
                (config::DEFAULT_ORG, UserRole::Root),
            ] {
                ORG_USERS.insert(
                    format!("{member_of}/{user}"),
                    infra::table::org_users::OrgUserRecord::new(
                        member_of, &user, role, "token", None,
                    ),
                );
            }
            grant(&user, security);
            openobserve_core::authz::fake_checker().grant_read(
                &user,
                &openobserve_core::authz::TypedStream {
                    org_id: org.clone(),
                    stream_type: StreamType::Logs,
                    name: "web".to_string(),
                },
            );
            let created = stream::create_stream(
                &org,
                "web",
                StreamType::Logs,
                StreamCreate {
                    fields: vec![StreamField {
                        name: "message".to_string(),
                        r#type: "Utf8".to_string(),
                    }],
                    settings: StreamSettings::default(),
                },
            )
            .await
            .unwrap();
            assert_eq!(created.status(), StatusCode::OK);
            (org, user)
        }

        fn as_user(user: &str) -> Headers<UserEmail> {
            Headers(UserEmail {
                user_id: user.to_string(),
            })
        }

        #[tokio::test]
        async fn list_and_classify_handlers_return_typed_503_on_list_failure() {
            let (org, user) = org_with_stream(&["GET", "POST"]).await;
            let checker = fake_checker();
            checker.set_list_mode(&user, ListMode::On);

            checker.fail_list_once(&user, UnavailableReason::Timeout);
            assert_authz_unavailable(list_sources(Path(org.clone()), as_user(&user)).await).await;

            checker.fail_list_once(&user, UnavailableReason::Timeout);
            assert_authz_unavailable(classify_sources(Path(org), as_user(&user), None).await).await;
            assert_eq!(checker.calls(&user).lists, 2);
        }

        async fn stored(org: &str) -> Option<SecuritySourceSetting> {
            infra::schema::get_settings(org, "web", StreamType::Logs)
                .await
                .and_then(|s| s.security.clone())
        }

        async fn functions_and_pipelines(org: &str) -> (usize, usize) {
            let functions = db::functions::list(org).await.unwrap_or_default().len();
            let pipelines = all_pipelines(org).await.map(|p| p.len()).unwrap_or(0);
            (functions, pipelines)
        }

        async fn assert_status(resp: Response, want: StatusCode) {
            let status = resp.status();
            let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
                .await
                .unwrap();
            assert_eq!(status, want, "{}", String::from_utf8_lossy(&body));
        }

        fn entity_pack() -> AttachRequest {
            AttachRequest {
                pack_id: Some("entity".to_string()),
                pack_version: None,
                dry_run: false,
            }
        }

        async fn body_json(resp: Response) -> (StatusCode, Value) {
            let status = resp.status();
            let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
                .await
                .unwrap();
            (status, serde_json::from_slice(&body).unwrap_or(Value::Null))
        }

        #[tokio::test]
        async fn test_a_dry_run_returns_the_plan_and_writes_nothing() {
            let (org, user) = org_with_stream(&["GET", "POST"]).await;
            let resp = attach_pack(
                Path((org.clone(), "web".to_string())),
                as_user(&user),
                Some(Json(AttachRequest {
                    dry_run: true,
                    ..entity_pack()
                })),
            )
            .await;
            let change = resp.extensions().get::<config::meta::audit::AuditChange>();
            assert!(
                change.is_some_and(|c| c.unchanged),
                "a dry run is no change"
            );
            let (status, body) = body_json(resp).await;
            assert_eq!(status, StatusCode::OK, "{body}");
            assert_eq!(body["dry_run"], true);
            assert_eq!(body["pipeline_created"], false);
            assert_eq!(body["plan"]["pack_id"], "entity");
            assert_eq!(body["plan"]["function_action"], "create");
            assert_eq!(body["plan"]["pipeline_action"], "create");
            assert_eq!(body["plan"]["ocsf_classes"], serde_json::json!([0]));
            assert_eq!(functions_and_pipelines(&org).await, (0, 0));
            assert!(stored(&org).await.is_none_or(|s| s.pack_id.is_empty()));
        }

        #[tokio::test]
        async fn test_a_dry_run_lists_the_stream_columns_the_pack_writes_over() {
            let (org, user) = org_with_stream(&["GET", "POST"]).await;
            openobserve_core::authz::fake_checker().grant_read(
                &user,
                &openobserve_core::authz::TypedStream {
                    org_id: org.clone(),
                    stream_type: StreamType::Logs,
                    name: "fw".to_string(),
                },
            );
            let fields = ["message", "severity"].map(|name| StreamField {
                name: name.to_string(),
                r#type: "Utf8".to_string(),
            });
            let created = stream::create_stream(
                &org,
                "fw",
                StreamType::Logs,
                StreamCreate {
                    fields: fields.to_vec(),
                    settings: StreamSettings::default(),
                },
            )
            .await
            .unwrap();
            assert_eq!(created.status(), StatusCode::OK);
            let resp = attach_pack(
                Path((org.clone(), "fw".to_string())),
                as_user(&user),
                Some(Json(AttachRequest {
                    dry_run: true,
                    ..entity_pack()
                })),
            )
            .await;
            let (status, body) = body_json(resp).await;
            assert_eq!(status, StatusCode::OK, "{body}");
            assert_eq!(
                body["plan"]["overwrites"],
                serde_json::json!([{"column": "severity", "moves_to": "unmapped_severity"}])
            );
        }

        #[tokio::test]
        async fn test_detach_reports_a_recorded_pipeline_it_left_alone() {
            let (org, user) = org_with_stream(&["GET", "POST", "DELETE"]).await;
            let attached = attach_pack(
                Path((org.clone(), "web".to_string())),
                as_user(&user),
                Some(Json(entity_pack())),
            )
            .await;
            let (_, attached) = body_json(attached).await;
            let pipeline = attached["pipeline_id"].as_str().unwrap().to_string();
            pipeline_service::delete_user_pipeline(&org, &pipeline)
                .await
                .unwrap();
            let resp = detach_pack(Path((org.clone(), "web".to_string())), as_user(&user)).await;
            let (status, body) = body_json(resp).await;
            assert_eq!(status, StatusCode::OK, "{body}");
            assert_eq!(body["skipped"]["pipeline_id"], pipeline.as_str());
            assert_eq!(body["skipped"]["reason"], "pipeline_missing");
        }

        #[tokio::test]
        async fn test_an_author_without_triage_attaches_and_the_setting_is_stored() {
            let (org, user) = org_with_stream(&["GET", "POST"]).await;
            let resp = attach_pack(
                Path((org.clone(), "web".to_string())),
                as_user(&user),
                Some(Json(entity_pack())),
            )
            .await;
            assert_status(resp, StatusCode::OK).await;
            let setting = stored(&org).await.expect("the attach stored the setting");
            assert_eq!(setting.pack_id, "entity");
            assert_eq!(setting.updated_by, user);
            assert_eq!(functions_and_pipelines(&org).await, (1, 1));
        }

        #[tokio::test]
        async fn test_triage_alone_cannot_include_a_source() {
            let (org, user) = org_with_stream(&["GET", "PUT"]).await;
            let resp = set_inclusion(
                Path((org.clone(), "web".to_string())),
                as_user(&user),
                Json(InclusionRequest { included: true }),
            )
            .await;
            assert_status(resp, StatusCode::FORBIDDEN).await;
            assert!(stored(&org).await.is_none_or(|s| s.included.is_none()));
        }

        #[tokio::test]
        async fn test_an_author_includes_but_only_an_admin_excludes() {
            let (org, user) = org_with_stream(&["GET", "POST"]).await;
            let include = |included| {
                set_inclusion(
                    Path((org.clone(), "web".to_string())),
                    as_user(&user),
                    Json(InclusionRequest { included }),
                )
            };
            assert_status(include(true).await, StatusCode::OK).await;
            assert_eq!(stored(&org).await.unwrap().included, Some(true));
            assert_status(include(false).await, StatusCode::FORBIDDEN).await;
            assert_eq!(stored(&org).await.unwrap().included, Some(true));
            grant(&user, &["GET", "POST", "DELETE"]);
            assert_status(include(false).await, StatusCode::OK).await;
            assert_eq!(stored(&org).await.unwrap().included, Some(false));
        }

        /// Creates the org's logs stream `name`, which the test author holds no stream grant on.
        async fn unread_stream(org: &str, name: &str) {
            let created = stream::create_stream(
                org,
                name,
                StreamType::Logs,
                StreamCreate {
                    fields: vec![StreamField {
                        name: "message".to_string(),
                        r#type: "Utf8".to_string(),
                    }],
                    settings: StreamSettings::default(),
                },
            )
            .await
            .unwrap();
            assert_eq!(created.status(), StatusCode::OK);
        }

        /// Writes `setting` as an operator's stream settings edit would, and waits for the cache.
        async fn write_security(org: &str, name: &str, setting: SecuritySourceSetting) {
            let update = UpdateStreamSettings {
                security: Some(Some(setting.clone())),
                ..Default::default()
            };
            stream::update_stream_settings(org, name, StreamType::Logs, update)
                .await
                .unwrap();
            for _ in 0..100 {
                let now = infra::schema::get_settings(org, name, StreamType::Logs)
                    .await
                    .and_then(|s| s.security.clone());
                if now
                    .is_some_and(|s| s.included == setting.included && s.verdict == setting.verdict)
                {
                    return;
                }
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
            panic!("the settings cache never saw the write");
        }

        #[tokio::test]
        async fn test_security_read_covers_chosen_sources_and_no_others() {
            let (org, user) = org_with_stream(&["GET", "POST"]).await;
            for name in ["edr", "billing", "noisy"] {
                unread_stream(&org, name).await;
            }
            let refused =
                crate::request::security::unreadable_streams(&org, &user, ["edr", "billing"])
                    .await
                    .unwrap();
            assert_eq!(refused.len(), 2, "no stream grant and no source yet");
            write_security(
                &org,
                "edr",
                SecuritySourceSetting {
                    included: Some(true),
                    ..Default::default()
                },
            )
            .await;
            assert!(
                crate::request::security::guard_stream_reads(&org, &user, ["edr"])
                    .await
                    .is_ok()
            );
            let refused =
                crate::request::security::guard_stream_reads(&org, &user, ["edr", "billing"])
                    .await
                    .unwrap_err();
            assert_eq!(refused.status(), StatusCode::FORBIDDEN);
            write_security(
                &org,
                "noisy",
                SecuritySourceSetting {
                    source_type: "linux_auth".to_string(),
                    verdict: Some(config::meta::stream::SecurityVerdict::Auto),
                    confidence: 0.9,
                    ..Default::default()
                },
            )
            .await;
            let refused = crate::request::security::unreadable_streams(&org, &user, ["noisy"])
                .await
                .unwrap();
            assert!(
                refused.contains("noisy"),
                "a classifier verdict alone opens no stream to Security readers"
            );
        }

        #[tokio::test]
        async fn test_an_author_cannot_make_a_source_of_a_stream_they_cannot_read() {
            let (org, user) = org_with_stream(&["GET", "POST", "DELETE"]).await;
            unread_stream(&org, "edr").await;
            let path = || Path((org.clone(), "edr".to_string()));
            let include = set_inclusion(
                path(),
                as_user(&user),
                Json(InclusionRequest { included: true }),
            )
            .await;
            assert_status(include, StatusCode::FORBIDDEN).await;
            let typed = set_source_type(
                path(),
                as_user(&user),
                Json(SourceTypeRequest {
                    source_type: Some("windows_security".to_string()),
                }),
            )
            .await;
            assert_status(typed, StatusCode::FORBIDDEN).await;
            let attached = attach_pack(path(), as_user(&user), Some(Json(entity_pack()))).await;
            assert_status(attached, StatusCode::FORBIDDEN).await;
            let setting = infra::schema::get_settings(&org, "edr", StreamType::Logs)
                .await
                .and_then(|s| s.security.clone());
            assert!(setting.is_none(), "{setting:?}");
            let excluded = set_inclusion(
                path(),
                as_user(&user),
                Json(InclusionRequest { included: false }),
            )
            .await;
            assert_status(excluded, StatusCode::OK).await;
        }

        #[tokio::test]
        async fn test_classify_stores_only_on_streams_the_caller_reads() {
            let (org, user) = org_with_stream(&["GET", "POST"]).await;
            unread_stream(&org, "edr").await;
            write_security(
                &org,
                "edr",
                SecuritySourceSetting {
                    included: Some(true),
                    ..Default::default()
                },
            )
            .await;
            let resp = classify_sources(
                Path(org.clone()),
                as_user(&user),
                Some(Json(ClassifyRequest {
                    streams: vec!["edr".to_string(), "web".to_string()],
                })),
            )
            .await;
            let (status, body) = body_json(resp).await;
            assert_eq!(status, StatusCode::OK, "{body}");
            let stored_for = |name: &str| {
                body["classified"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|r| r["stream"] == name)
                    .map(|r| r["stored"].as_bool().unwrap())
            };
            assert_eq!(stored_for("edr"), Some(false), "{body}");
            assert_eq!(stored_for("web"), Some(true), "{body}");
        }

        #[tokio::test]
        async fn test_an_admin_without_triage_detaches() {
            let (org, user) = org_with_stream(&["GET", "POST", "DELETE"]).await;
            let attached = attach_pack(
                Path((org.clone(), "web".to_string())),
                as_user(&user),
                Some(Json(entity_pack())),
            )
            .await;
            assert_status(attached, StatusCode::OK).await;
            grant(&user, &["DELETE"]);
            let resp = detach_pack(Path((org.clone(), "web".to_string())), as_user(&user)).await;
            let (status, body) = body_json(resp).await;
            assert_eq!(status, StatusCode::OK, "{body}");
            assert!(body["skipped"].is_null());
            let setting = stored(&org).await.expect("the detach kept the setting");
            assert!(setting.pack_id.is_empty());
            assert_eq!(functions_and_pipelines(&org).await.1, 0);
        }

        #[tokio::test]
        async fn test_an_author_sets_a_manual_source_type_and_can_hand_it_back() {
            let (org, user) = org_with_stream(&["GET", "POST", "DELETE"]).await;
            let set = |source_type: Option<&str>| {
                set_source_type(
                    Path((org.clone(), "web".to_string())),
                    as_user(&user),
                    Json(SourceTypeRequest {
                        source_type: source_type.map(str::to_string),
                    }),
                )
            };
            let (status, body) = body_json(set(Some("windows_security")).await).await;
            assert_eq!(status, StatusCode::OK, "{body}");
            let setting = stored(&org).await.unwrap();
            assert_eq!(setting.source_type, "windows_security");
            assert_eq!(
                setting.origin,
                Some(config::meta::stream::SecurityTypeOrigin::Manual)
            );
            assert_eq!(setting.updated_by, user);
            assert!(setting.changes.last().unwrap().summary.contains("manual"));
            for refused in ["no_such_type", "windows_sysmon_process", "<b>"] {
                assert_status(set(Some(refused)).await, StatusCode::BAD_REQUEST).await;
            }
            assert_status(set(None).await, StatusCode::OK).await;
            let cleared = stored(&org).await.unwrap();
            assert_eq!((cleared.source_type.as_str(), cleared.origin), ("", None));
        }

        #[tokio::test]
        async fn test_a_classifier_write_is_recorded_as_the_classifier_not_the_viewer() {
            let (org, user) = org_with_stream(&["GET", "POST"]).await;
            let verdict = SecuritySourceSetting {
                source_type: "linux_auth".to_string(),
                verdict: Some(config::meta::stream::SecurityVerdict::Suggested),
                confidence: 0.6,
                ..Default::default()
            };
            store_setting_as(&org, &user, CLASSIFIER_ACTOR, "web", verdict)
                .await
                .unwrap();
            let setting = stored(&org).await.unwrap();
            assert_eq!(setting.updated_by, CLASSIFIER_ACTOR);
            assert_eq!(setting.changes.last().unwrap().by, CLASSIFIER_ACTOR);
        }

        #[tokio::test]
        async fn test_a_refused_setting_leaves_no_function_or_pipeline() {
            let (org, user) = org_with_stream(&["GET", "POST"]).await;
            let invalid = UpdateStreamSettings {
                security: Some(Some(SecuritySourceSetting {
                    confidence: 2.0,
                    ..Default::default()
                })),
                ..Default::default()
            };
            stream::update_stream_settings(&org, "web", StreamType::Logs, invalid)
                .await
                .unwrap();
            // The settings cache follows the write asynchronously; attach must see the bad setting.
            for _ in 0..100 {
                if stored(&org).await.is_some_and(|s| s.confidence > 1.0) {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
            assert!(stored(&org).await.is_some_and(|s| s.confidence > 1.0));
            let before = functions_and_pipelines(&org).await;
            let resp = attach_pack(
                Path((org.clone(), "web".to_string())),
                as_user(&user),
                Some(Json(entity_pack())),
            )
            .await;
            assert_status(resp, StatusCode::BAD_REQUEST).await;
            assert_eq!(functions_and_pipelines(&org).await, before);
            assert_eq!(before, (0, 0));
        }

        async fn add(org: &str, user: &str, fields: Value) -> (StatusCode, Value) {
            add_to(org, user, "web", fields).await
        }

        async fn add_to(org: &str, user: &str, stream: &str, fields: Value) -> (StatusCode, Value) {
            let req: ColumnsRequest =
                serde_json::from_value(serde_json::json!({ "fields": fields })).unwrap();
            body_json(
                add_columns(
                    Path((org.to_string(), stream.to_string())),
                    as_user(user),
                    Json(req),
                )
                .await,
            )
            .await
        }

        fn included() -> SecuritySourceSetting {
            SecuritySourceSetting {
                included: Some(true),
                ..Default::default()
            }
        }

        async fn included_web(security: &[&'static str]) -> (String, String) {
            let (org, user) = org_with_stream(security).await;
            write_security(
                &org,
                "web",
                SecuritySourceSetting {
                    included: Some(true),
                    ..Default::default()
                },
            )
            .await;
            (org, user)
        }

        async fn has_column(org: &str, name: &str) -> bool {
            for _ in 0..100 {
                let schema = infra::schema::get(org, "web", StreamType::Logs)
                    .await
                    .unwrap();
                if schema.field_with_name(name).is_ok() {
                    return true;
                }
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
            false
        }

        #[tokio::test]
        async fn test_adding_columns_needs_the_security_author_grant() {
            let (org, user) = included_web(&["GET", "PUT"]).await;
            let (status, body) = add(
                &org,
                &user,
                serde_json::json!([{"name": "event_id", "type": "Int64"}]),
            )
            .await;
            assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
        }

        #[tokio::test]
        async fn test_columns_are_added_only_to_a_security_source() {
            let (org, user) = org_with_stream(&["GET", "POST"]).await;
            let (status, body) = add(
                &org,
                &user,
                serde_json::json!([{"name": "event_id", "type": "Int64"}]),
            )
            .await;
            assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
            let schema = infra::schema::get(&org, "web", StreamType::Logs)
                .await
                .unwrap();
            assert!(schema.field_with_name("event_id").is_err());
        }

        #[tokio::test]
        async fn test_an_invalid_column_is_refused_and_nothing_is_added() {
            let (org, user) = included_web(&["GET", "POST"]).await;
            let (status, body) = add(
                &org,
                &user,
                serde_json::json!([
                    {"name": "event_id", "type": "Int64"},
                    {"name": "Bad Name", "type": "Utf8"}
                ]),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
            let schema = infra::schema::get(&org, "web", StreamType::Logs)
                .await
                .unwrap();
            assert!(schema.field_with_name("event_id").is_err());
        }

        #[tokio::test]
        async fn test_existing_and_reserved_columns_are_a_no_op() {
            let (org, user) = included_web(&["GET", "POST"]).await;
            let (status, body) = add(
                &org,
                &user,
                serde_json::json!([
                    {"name": "message", "type": "Utf8"},
                    {"name": "_timestamp", "type": "Int64"}
                ]),
            )
            .await;
            assert_eq!(status, StatusCode::OK, "{body}");
            assert_eq!(body["added"], serde_json::json!([]));
            assert_eq!(body["present"], serde_json::json!(["message"]));
            assert_eq!(body["reserved"], serde_json::json!(["_timestamp"]));
        }

        #[tokio::test]
        async fn test_an_author_adds_a_security_sources_new_columns() {
            let (org, user) = included_web(&["GET", "POST"]).await;
            let (status, body) = add(
                &org,
                &user,
                serde_json::json!([
                    {"name": "event_id", "type": "Int64"},
                    {"name": "process_name", "type": "Utf8"},
                    {"name": "message", "type": "Utf8"}
                ]),
            )
            .await;
            assert_eq!(status, StatusCode::OK, "{body}");
            assert_eq!(
                body["added"],
                serde_json::json!(["event_id", "process_name"])
            );
            assert_eq!(body["present"], serde_json::json!(["message"]));
            assert!(has_column(&org, "event_id").await);
            assert!(has_column(&org, "process_name").await);
            let schema = infra::schema::get(&org, "web", StreamType::Logs)
                .await
                .unwrap();
            assert_eq!(
                schema.field_with_name("event_id").unwrap().data_type(),
                &arrow_schema::DataType::Int64
            );
        }

        #[tokio::test]
        async fn test_security_read_alone_admits_an_included_source() {
            let (org, user) = org_with_stream(&["GET", "POST"]).await;
            unread_stream(&org, "edr").await;
            write_security(&org, "edr", included()).await;
            let fields = serde_json::json!([{"name": "event_id", "type": "Int64"}]);
            let (status, body) = add_to(&org, &user, "edr", fields).await;
            assert_eq!(status, StatusCode::OK, "{body}");
            assert_eq!(body["added"], serde_json::json!(["event_id"]));
        }

        #[tokio::test]
        async fn test_an_author_who_cannot_read_the_source_is_refused() {
            let (org, user) = org_with_stream(&["GET", "POST"]).await;
            unread_stream(&org, "edr").await;
            // A classifier verdict makes a source but admits no Security reader, so only stream
            // RBAC could let this author read it.
            write_security(
                &org,
                "edr",
                SecuritySourceSetting {
                    source_type: "linux_auth".to_string(),
                    verdict: Some(config::meta::stream::SecurityVerdict::Auto),
                    confidence: 0.9,
                    ..Default::default()
                },
            )
            .await;
            let fields = serde_json::json!([{"name": "event_id", "type": "Int64"}]);
            let (status, body) = add_to(&org, &user, "edr", fields).await;
            assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
            let schema = infra::schema::get(&org, "edr", StreamType::Logs)
                .await
                .unwrap();
            assert!(schema.field_with_name("event_id").is_err());
        }

        #[tokio::test]
        async fn test_a_column_outside_the_user_defined_schema_is_refused() {
            let (org, user) = included_web(&["GET", "POST"]).await;
            let uds = UpdateStreamSettings {
                defined_schema_fields: config::meta::stream::UpdateSettingsWrapper {
                    add: vec!["message".to_string()],
                    remove: Vec::new(),
                },
                ..Default::default()
            };
            stream::update_stream_settings(&org, "web", StreamType::Logs, uds)
                .await
                .unwrap();
            for _ in 0..100 {
                let settings = infra::schema::get_settings(&org, "web", StreamType::Logs).await;
                if settings.is_some_and(|s| !s.defined_schema_fields.is_empty()) {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
            let (status, body) = add(
                &org,
                &user,
                serde_json::json!([{"name": "eventtype", "type": "Utf8"}]),
            )
            .await;
            assert_eq!(status, StatusCode::CONFLICT, "{body}");
            assert!(
                body["message"].as_str().unwrap().contains("eventtype"),
                "{body}"
            );
            let schema = infra::schema::get(&org, "web", StreamType::Logs)
                .await
                .unwrap();
            assert!(schema.field_with_name("eventtype").is_err());
        }

        #[tokio::test]
        async fn test_an_existing_column_keeps_its_type() {
            let (org, user) = included_web(&["GET", "POST"]).await;
            let (status, body) = add(
                &org,
                &user,
                serde_json::json!([{"name": "message", "type": "Int64"}]),
            )
            .await;
            assert_eq!(status, StatusCode::OK, "{body}");
            assert_eq!(body["present"], serde_json::json!(["message"]));
            let schema = infra::schema::get(&org, "web", StreamType::Logs)
                .await
                .unwrap();
            assert_eq!(
                schema.field_with_name("message").unwrap().data_type(),
                &arrow_schema::DataType::Utf8
            );
        }

        #[tokio::test]
        async fn test_adding_columns_leaves_the_stream_settings_alone() {
            let (org, user) = included_web(&["GET", "POST"]).await;
            let before = infra::schema::get_settings(&org, "web", StreamType::Logs)
                .await
                .unwrap();
            let (status, body) = add(
                &org,
                &user,
                serde_json::json!([{"name": "event_id", "type": "Int64"}]),
            )
            .await;
            assert_eq!(status, StatusCode::OK, "{body}");
            assert!(has_column(&org, "event_id").await);
            let after = infra::schema::get_settings(&org, "web", StreamType::Logs)
                .await
                .unwrap();
            assert_eq!(
                serde_json::to_value(&*before).unwrap(),
                serde_json::to_value(&*after).unwrap()
            );
        }

        fn field(name: &str, data_type: arrow_schema::DataType) -> arrow_schema::Field {
            arrow_schema::Field::new(name, data_type, true)
        }

        #[tokio::test]
        async fn test_the_locked_write_refuses_from_the_stored_settings() {
            let (org, _) = org_with_stream(&["GET", "POST"]).await;
            let wanted = vec![column("event_id", "Int64")];
            let outcome = db::schema::add_missing_fields(
                &org,
                "web",
                StreamType::Logs,
                vec![field("event_id", arrow_schema::DataType::Int64)],
                stored_refusal(wanted.clone()),
            )
            .await
            .unwrap();
            assert_eq!(outcome, FieldsAdded::Refused(ColumnRefusal::NotASource));
            write_security(&org, "web", included()).await;
            let uds = UpdateStreamSettings {
                defined_schema_fields: config::meta::stream::UpdateSettingsWrapper {
                    add: vec!["message".to_string()],
                    remove: Vec::new(),
                },
                ..Default::default()
            };
            stream::update_stream_settings(&org, "web", StreamType::Logs, uds)
                .await
                .unwrap();
            let outcome = db::schema::add_missing_fields(
                &org,
                "web",
                StreamType::Logs,
                vec![field("event_id", arrow_schema::DataType::Int64)],
                stored_refusal(wanted),
            )
            .await
            .unwrap();
            assert_eq!(
                outcome,
                FieldsAdded::Refused(ColumnRefusal::OutsideUds(vec!["event_id".to_string()]))
            );
            let stored = infra::schema::get_from_db(&org, "web", StreamType::Logs)
                .await
                .unwrap();
            assert!(stored.field_with_name("event_id").is_err());
        }

        #[tokio::test]
        async fn test_a_replayed_add_keeps_existing_types_and_reports_what_is_stored() {
            let (org, _) = org_with_stream(&["GET", "POST"]).await;
            let fields = || {
                vec![
                    field("message", arrow_schema::DataType::Int64),
                    field("event_id", arrow_schema::DataType::Int64),
                ]
            };
            let first =
                infra::schema::add_missing_fields(&org, "web", StreamType::Logs, fields(), |_| {
                    None::<()>
                })
                .await
                .unwrap();
            let want_stored = vec![
                field("message", arrow_schema::DataType::Utf8),
                field("event_id", arrow_schema::DataType::Int64),
            ];
            assert_eq!(
                first,
                FieldsAdded::Done {
                    added: vec![field("event_id", arrow_schema::DataType::Int64)],
                    stored: want_stored.clone(),
                }
            );
            // A retry after a failed send adds nothing but still names what to replicate.
            let retry =
                infra::schema::add_missing_fields(&org, "web", StreamType::Logs, fields(), |_| {
                    None::<()>
                })
                .await
                .unwrap();
            assert_eq!(
                retry,
                FieldsAdded::Done {
                    added: Vec::new(),
                    stored: want_stored,
                }
            );
        }
    }
}
