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

//! The Advisor's read and ignore services over the stored rows, under the caller's permissions.

use std::{
    collections::{BTreeMap, HashSet},
    sync::{LazyLock, Mutex},
};

use config::{
    meta::{
        promql::METRICS_STRUCTURAL_LABELS,
        stream::StreamType,
        telemetry_advisor::{
            FACTS_STREAM, FINDINGS_STREAM, LogPattern, RETENTION_DAYS, RUN_BUDGET_SECS, RefRole,
            SAMPLED_STREAM_TYPES, is_product_owned_stream,
        },
        telemetry_advisor_rules::{pattern_target, validate_target},
    },
    utils::time::{day_micros, hour_micros, now_micros, second_micros},
};
use infra::{
    db::{get_orm_client_ro, get_orm_client_rw},
    errors::{DbError, Error as InfraError},
    table::{
        advisor_configs::{self, DEFAULT_WINDOW_DAYS},
        advisor_ignores::{self, NewIgnore},
        entity::advisor_ignores::Model as Ignore,
    },
};
use o2_enterprise::enterprise::telemetry_advisor::{
    AdvisorPort, RunContext, analyse_stream, last_sample_at, sample_window,
};
use serde_json::Value;

use super::{
    port::CoreAdvisorPort,
    read::{
        AnalyseView, FieldFlags, FieldParams, FieldsView, FindingParams, FindingView,
        IgnoreRequest, LastRun, LatestSample, Page, ReadError, StreamParams, StreamView,
        SummaryView, UsageView, ValueFieldsView, can_read, day_queries, expand_match_all,
        field_views, finding_views, open_counts, paged, select_findings, stream_views,
        validate_ignore, value_fields, visible_objects,
    },
    read_rows,
    rule_service::condition_sql,
    rules::{PatternView, PatternsView, pattern_count_query, pattern_filter, total_query},
};
use crate::authz::list::{AuthzUnavailable, SITE_TELEMETRY_ADVISOR, Scope, StreamSet};

/// A run writes its rows before its summary, within its budget and the write allowance.
const RUN_SPAN_SECS: i64 = RUN_BUDGET_SECS + 120;
/// Analyse is refused within this long of the stream's last sample.
const ANALYSE_GAP_HOURS: i64 = 1;
/// A sample older than this no longer counts as covering its stream.
const SAMPLE_DAYS: i64 = 7;

/// Streams this node is analysing now, so a second click does not start a second pass.
static ANALYSING: LazyLock<Mutex<HashSet<AnalyseKey>>> = LazyLock::new(Mutex::default);

type FieldRef = (String, RefRole, i64, u64);
type AnalyseKey = (String, StreamType, String);

/// One stream's place in `ANALYSING`; the drop frees it even when the analyse task panics.
struct Analysing(AnalyseKey);

impl Analysing {
    fn start(key: AnalyseKey) -> Option<Self> {
        let started = ANALYSING
            .lock()
            .map(|mut running| running.insert(key.clone()));
        started.unwrap_or(false).then_some(Self(key))
    }
}

impl Drop for Analysing {
    fn drop(&mut self) {
        if let Ok(mut running) = ANALYSING.lock() {
            running.remove(&self.0);
        }
    }
}

pub async fn summary(org: &str, user: &str) -> Result<SummaryView, ReadError> {
    let config = advisor_configs::get(get_orm_client_ro().await, org).await?;
    let last_run = last_run(org).await?;
    let open_by_kind = match &last_run {
        Some(run) => {
            let rows = run_rows(org, run, FINDINGS_STREAM, "").await?;
            let readable = readable(org, user, stream_set(&rows)).await?;
            open_counts(&finding_views(&rows, &ignores(org).await?, &readable))
        }
        None => BTreeMap::new(),
    };
    Ok(SummaryView {
        last_run,
        window_days: config
            .as_ref()
            .map_or(DEFAULT_WINDOW_DAYS, |c| c.window_days),
        history_from: config.as_ref().and_then(|c| c.history_from),
        history_to: config.as_ref().and_then(|c| c.history_to),
        open_by_kind,
        streams_sampled: streams_sampled(org).await?,
    })
}

pub async fn findings(
    org: &str,
    user: &str,
    params: &FindingParams,
) -> Result<Page<FindingView>, ReadError> {
    let Some(run) = last_run(org).await? else {
        return Ok(paged(Vec::new(), &params.paging()));
    };
    let mut filter = params
        .stream_type
        .zip(params.stream_name.as_deref())
        .map_or_else(String::new, |(ty, name)| stream_filter(ty, name));
    if let Some(group) = params.group {
        let kinds = group
            .kinds()
            .iter()
            .map(|kind| format!("'{}'", kind.as_str()))
            .collect::<Vec<_>>()
            .join(", ");
        filter.push_str(&format!(" AND kind IN ({kinds})"));
    }
    let rows = run_rows(org, &run, FINDINGS_STREAM, &filter).await?;
    let readable = readable(org, user, stream_set(&rows)).await?;
    let views = finding_views(&rows, &ignores(org).await?, &readable);
    Ok(paged(select_findings(views, params), &params.paging()))
}

pub async fn streams(
    org: &str,
    user: &str,
    params: &StreamParams,
) -> Result<Page<StreamView>, ReadError> {
    let Some(run) = last_run(org).await? else {
        return Ok(paged(Vec::new(), &params.paging()));
    };
    let volumes = run_rows(org, &run, FACTS_STREAM, " AND kind = 'stream_volume'").await?;
    let findings = run_rows(org, &run, FINDINGS_STREAM, "").await?;
    let mut wanted = stream_set(&volumes);
    wanted.extend(stream_set(&findings));
    let readable = readable(org, user, wanted).await?;
    let open = select_findings(
        finding_views(&findings, &ignores(org).await?, &readable),
        &FindingParams::default(),
    );
    Ok(paged(
        stream_views(&volumes, &open, &readable, params),
        &params.paging(),
    ))
}

pub async fn stream_usage(
    org: &str,
    user: &str,
    stream_type: StreamType,
    stream: &str,
) -> Result<UsageView, ReadError> {
    require_readable(org, user, stream_type, stream).await?;
    let window_days = window_days(org).await?;
    let now = now_micros();
    let refs = stream_refs(
        org,
        stream_type,
        stream,
        window_start(window_days, now),
        now,
    )
    .await?;
    let (days, unparsed_searches) = day_queries(&refs);
    let mut view = UsageView {
        window_days,
        days,
        unparsed_searches,
        not_checked: config::meta::telemetry_advisor::NOT_CHECKED_OBJECT_KINDS
            .iter()
            .map(|kind| kind.to_string())
            .collect(),
        ..Default::default()
    };
    if let Some(run) = last_run(org).await? {
        let filter = format!(
            " AND kind = 'object_refs'{}",
            stream_filter(stream_type, stream)
        );
        let rows = run_rows(org, &run, FACTS_STREAM, &filter).await?;
        if !rows.is_empty() {
            let listable = crate::metrics::usage::listable_objects(org, user).await?;
            (view.objects, view.hidden_objects) = visible_objects(&rows, &listable);
        }
    }
    Ok(view)
}

pub async fn stream_fields(
    org: &str,
    user: &str,
    stream_type: StreamType,
    stream: &str,
    params: &FieldParams,
) -> Result<FieldsView, ReadError> {
    require_readable(org, user, stream_type, stream).await?;
    let window_days = window_days(org).await?;
    let now = now_micros();
    let schema = infra::schema::get_cache(org, stream, stream_type)
        .await
        .map_err(anyhow::Error::from)?;
    let fields: Vec<(String, String)> = schema
        .schema()
        .fields()
        .iter()
        .filter(|f| !is_internal_column(stream_type, f.name()))
        .map(|f| (f.name().to_string(), f.data_type().to_string()))
        .collect();
    let settings = infra::schema::get_settings(org, stream, stream_type)
        .await
        .map(|s| (*s).clone())
        .unwrap_or_default();
    let mut kinds: std::collections::HashMap<String, Vec<String>> = Default::default();
    for (list, kind) in [
        (&settings.index_fields, "secondary index"),
        (&settings.bloom_filter_fields, "bloom filter"),
        (&settings.full_text_search_keys, "full text"),
    ] {
        for field in list {
            kinds
                .entry(field.clone())
                .or_default()
                .push(kind.to_string());
        }
    }
    let full_text: Vec<String> = infra::schema::get_stream_setting_fts_fields(&Some(&settings))
        .into_iter()
        .filter(|field| fields.iter().any(|(name, _)| name == field))
        .collect();
    let refs = stream_refs(
        org,
        stream_type,
        stream,
        window_start(window_days, now),
        now,
    )
    .await?;
    let refs = expand_match_all(refs, &full_text);
    let sample = latest_sample(org, stream_type, stream).await?;
    let run = last_run(org).await?;
    let flags = match &run {
        Some(run) => {
            let rows = run_rows(
                org,
                run,
                FINDINGS_STREAM,
                &stream_filter(stream_type, stream),
            )
            .await?;
            FieldFlags::from_findings(&finding_views(&rows, &ignores(org).await?, &None))
        }
        None => FieldFlags::default(),
    };
    let mut page = field_views(&fields, &kinds, &refs, sample.as_ref(), &flags, params);
    if stream_type == StreamType::Metrics {
        for field in &mut page.items {
            field.mergeable = !METRICS_STRUCTURAL_LABELS.contains(&field.name.as_str());
        }
    }
    Ok(FieldsView {
        sampled: sample.is_some(),
        sample: sample.as_ref().map(|s| s.sample.clone()),
        window_days,
        judged_at: run.map(|run| run.finished_at),
        fields: page,
    })
}

pub async fn value_fields_of(
    org: &str,
    user: &str,
    stream_type: StreamType,
    stream: &str,
) -> Result<ValueFieldsView, ReadError> {
    require_readable(org, user, stream_type, stream).await?;
    let sample = latest_sample(org, stream_type, stream).await?;
    Ok(ValueFieldsView {
        sampled: sample.is_some(),
        fields: sample.as_ref().map(value_fields).unwrap_or_default(),
        sample: sample.map(|s| s.sample),
    })
}

/// The latest sample's patterns that have an exact condition, this sample's first.
pub async fn stream_patterns(
    org: &str,
    user: &str,
    stream_type: StreamType,
    stream: &str,
) -> Result<PatternsView, ReadError> {
    if stream_type != StreamType::Logs {
        return Err(ReadError::Invalid(format!(
            "patterns are mined from log streams, not {stream_type}"
        )));
    }
    require_readable(org, user, stream_type, stream).await?;
    let Some(sample) = latest_sample(org, stream_type, stream).await? else {
        return Ok(PatternsView::default());
    };
    let ts = sample.sample.measured_at;
    let sql = format!(
        "SELECT * FROM \"{FACTS_STREAM}\" WHERE kind = 'log_pattern'{} AND _timestamp = {ts}",
        stream_filter(stream_type, stream)
    );
    let rows = read_rows(org, FACTS_STREAM, sql, &["kind", "pattern_key"], ts, ts + 1).await?;
    let mut patterns: Vec<LogPattern> = rows
        .into_iter()
        .filter_map(|row| serde_json::from_value(row).ok())
        .collect();
    patterns.sort_by(|a, b| {
        (b.last_seen, b.pattern_share)
            .partial_cmp(&(a.last_seen, a.pattern_share))
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    let schema = infra::schema::get_cache(org, stream, stream_type)
        .await
        .map_err(anyhow::Error::from)?;
    let schema = schema.schema().as_ref().clone();
    let settings = infra::schema::get_settings(org, stream, stream_type).await;
    let full_text = infra::schema::get_stream_setting_fts_fields(&settings);
    let now = now_micros();
    let mut views = Vec::with_capacity(patterns.len());
    for pattern in patterns {
        views.extend(pattern_view(org, stream, pattern, &schema, &full_text, now).await?);
    }
    Ok(PatternsView {
        sampled: true,
        sample: Some(sample.sample),
        total: Some(total_query(stream, now)),
        patterns: views,
    })
}

/// Read access is enough: a sample changes nothing on the stream, and its cost is bounded by the
/// hourly refusal and the node's sampling concurrency.
pub async fn analyse(
    org: &str,
    user: &str,
    stream_type: StreamType,
    stream: &str,
) -> Result<AnalyseView, ReadError> {
    if !SAMPLED_STREAM_TYPES.contains(&stream_type) {
        return Err(ReadError::Invalid(format!(
            "the Advisor samples logs and metrics, not {stream_type}"
        )));
    }
    require_readable(org, user, stream_type, stream).await?;
    let config = advisor_configs::get(get_orm_client_ro().await, org).await?;
    let Some(config) = config.filter(|c| c.enabled) else {
        return Err(ReadError::Invalid(
            "Telemetry Advisor is off for this organization".to_string(),
        ));
    };
    let token = crate::ingestion::feature_writer::token(
        crate::ingestion::feature_writer::FeatureWriter::TelemetryAdvisor,
        org,
    )
    .await
    .map_err(|e| anyhow::anyhow!("the Advisor's ingestion token: {e}"))?;
    let port = CoreAdvisorPort::new(token);
    let now = now_micros();
    let since = now - hour_micros(ANALYSE_GAP_HOURS);
    if let Some(at) = last_sample_at(org, (stream_type, stream), since, &port).await? {
        return Err(ReadError::Conflict(format!(
            "this stream was sampled less than an hour ago (at {at}); analyse again an hour after that"
        )));
    }
    let (start, end) = sample_window(now);
    if port
        .files(org, stream_type, stream, start, end)
        .await?
        .is_empty()
    {
        return Err(ReadError::Invalid(
            "this stream has no file in the 7 whole days before today, so there is nothing to sample yet"
                .to_string(),
        ));
    }
    let settings = infra::schema::get_settings(org, stream, stream_type)
        .await
        .map(|settings| (*settings).clone())
        .unwrap_or_default();
    let Some(running) = Analysing::start((org.to_string(), stream_type, stream.to_string())) else {
        return Err(ReadError::Conflict(
            "this stream is being analysed now".to_string(),
        ));
    };
    let context = RunContext {
        run_id: format!("analyse-{}", config::ider::uuid()),
        region: config::get_cluster_name(),
        window_days: config.window_days,
        history: None,
    };
    tokio::spawn(async move {
        let (org, stream_type, stream) = &running.0;
        let stream_key = (*stream_type, stream.clone());
        match analyse_stream(org, &context, stream_key, &settings, &port).await {
            Ok(result) if result.sample.files_sampled == 0 => log::info!(
                "[telemetry_advisor] org={org} analyse of {stream_type}/{stream}: no files in the last 7 days"
            ),
            Ok(_) => {}
            Err(e) => log::error!(
                "[telemetry_advisor] org={org} analyse of {stream_type}/{stream} failed: {e}"
            ),
        }
    });
    Ok(AnalyseView {
        status: "started".to_string(),
    })
}

/// Only ignores of streams the caller can read are listed.
pub async fn list_ignores(org: &str, user: &str) -> Result<Vec<Ignore>, ReadError> {
    let all = ignores(org).await?;
    let wanted = all
        .iter()
        .map(|i| {
            (
                StreamType::from(i.stream_type.as_str()),
                i.stream_name.clone(),
            )
        })
        .collect();
    let readable = readable(org, user, wanted).await?;
    Ok(all
        .into_iter()
        .filter(|i| {
            can_read(
                &readable,
                StreamType::from(i.stream_type.as_str()),
                &i.stream_name,
            )
        })
        .collect())
}

pub async fn add_ignore(
    org: &str,
    user: &str,
    request: IgnoreRequest,
) -> Result<Ignore, ReadError> {
    validate_ignore(org, &request)?;
    require_readable(org, user, request.stream_type, &request.stream_name).await?;
    let ignore = NewIgnore {
        kind: request.kind.as_str().to_string(),
        stream_type: request.stream_type.as_str().to_string(),
        stream_name: request.stream_name,
        field: request.field,
        reason: request.reason.filter(|r| !r.trim().is_empty()),
        created_by: user.to_string(),
    };
    let id = config::ider::uuid();
    match advisor_ignores::add(get_orm_client_rw().await, org, &id, ignore, now_micros()).await {
        Err(InfraError::DbError(DbError::UniqueViolation)) => Err(ReadError::Conflict(
            "this judgment is already ignored".to_string(),
        )),
        other => Ok(other?),
    }
}

/// Restoring needs the same reach as ignoring: the module permission and a readable stream.
pub async fn delete_ignore(org: &str, user: &str, id: &str) -> Result<(), ReadError> {
    let not_found = || ReadError::NotFound(format!("ignore {id} not found"));
    let ignore = advisor_ignores::get(get_orm_client_ro().await, org, id)
        .await?
        .ok_or_else(not_found)?;
    let stream_type = StreamType::from(ignore.stream_type.as_str());
    require_readable(org, user, stream_type, &ignore.stream_name).await?;
    if !advisor_ignores::delete(get_orm_client_rw().await, org, id).await? {
        return Err(not_found());
    }
    Ok(())
}

pub(super) async fn ignores(org: &str) -> Result<Vec<Ignore>, ReadError> {
    Ok(advisor_ignores::list(get_orm_client_ro().await, org).await?)
}

pub(super) async fn window_days(org: &str) -> Result<i32, ReadError> {
    Ok(advisor_configs::get(get_orm_client_ro().await, org)
        .await?
        .map_or(DEFAULT_WINDOW_DAYS, |c| c.window_days))
}

/// The first day of the window, as the run computes it: whole days up to an hour ago.
pub(super) fn window_start(window_days: i32, now: i64) -> i64 {
    let day = day_micros(1);
    let target = now - hour_micros(1);
    let today = target - target.rem_euclid(day);
    today - (i64::from(window_days.max(1)) - 1) * day
}

/// The stream's latest sample, however old; its rows share its `_timestamp`.
pub(super) async fn latest_sample(
    org: &str,
    stream_type: StreamType,
    stream: &str,
) -> Result<Option<LatestSample>, ReadError> {
    let now = now_micros();
    let since = now - day_micros(RETENTION_DAYS);
    let filter = stream_filter(stream_type, stream);
    let latest_sql = format!(
        "SELECT MAX(_timestamp) AS ts FROM \"{FACTS_STREAM}\" WHERE kind = 'stream_sample'{filter}"
    );
    let latest = read_rows(
        org,
        FACTS_STREAM,
        latest_sql,
        &["kind", "files_sampled"],
        since,
        now + 1,
    )
    .await?;
    let Some(ts) = latest.first().and_then(|row| row["ts"].as_i64()) else {
        return Ok(None);
    };
    let sql = format!(
        "SELECT * FROM \"{FACTS_STREAM}\" WHERE kind IN ('stream_sample', 'field_stats', 'sensitive_hits'){filter} AND _timestamp = {ts}"
    );
    let rows = read_rows(
        org,
        FACTS_STREAM,
        sql,
        &["kind", "files_sampled"],
        ts,
        ts + 1,
    )
    .await?;
    Ok(LatestSample::from_rows(&rows))
}

/// Counts only, so no stream name reaches a caller who cannot read it.
async fn streams_sampled(org: &str) -> Result<BTreeMap<String, u64>, ReadError> {
    let now = now_micros();
    let sql = format!(
        "SELECT stream_type, COUNT(DISTINCT stream_name) AS streams FROM \"{FACTS_STREAM}\" WHERE kind = 'stream_sample' AND files_sampled > 0 GROUP BY stream_type"
    );
    let since = now - day_micros(SAMPLE_DAYS);
    let rows = read_rows(
        org,
        FACTS_STREAM,
        sql,
        &["kind", "files_sampled"],
        since,
        now + 1,
    )
    .await?;
    Ok(rows
        .iter()
        .filter_map(|row| {
            Some((
                row["stream_type"].as_str()?.to_string(),
                row["streams"].as_u64().unwrap_or(0),
            ))
        })
        .collect())
}

pub(super) async fn last_run(org: &str) -> Result<Option<LastRun>, ReadError> {
    let now = now_micros();
    let sql = format!(
        "SELECT * FROM \"{FACTS_STREAM}\" WHERE kind = 'run_summary' ORDER BY _timestamp DESC LIMIT 1"
    );
    let since = now - day_micros(RETENTION_DAYS);
    let rows = read_rows(org, FACTS_STREAM, sql, &["kind", "run_id"], since, now + 1).await?;
    Ok(rows
        .into_iter()
        .next()
        .and_then(|row| serde_json::from_value(row).ok()))
}

pub(super) async fn run_rows(
    org: &str,
    run: &LastRun,
    stream: &'static str,
    filter: &str,
) -> Result<Vec<Value>, ReadError> {
    let sql = format!(
        "SELECT * FROM \"{stream}\" WHERE run_id = '{}'{filter}",
        quote(&run.run_id)
    );
    let start = run.finished_at - second_micros(RUN_SPAN_SECS);
    let rows = read_rows(
        org,
        stream,
        sql,
        &["run_id", "stream_name"],
        start,
        run.finished_at + 1,
    )
    .await?;
    Ok(rows)
}

/// Each day's latest chunk rows of one stream over the window.
pub(super) async fn stream_refs(
    org: &str,
    stream_type: StreamType,
    stream: &str,
    window_start: i64,
    now: i64,
) -> Result<Vec<FieldRef>, ReadError> {
    const COLUMNS: [&str; 4] = ["day", "role", "field", "queries"];
    let scope = format!(
        "FROM \"{FACTS_STREAM}\" WHERE kind = 'field_refs'{} AND day >= {window_start}",
        stream_filter(stream_type, stream)
    );
    let latest_sql = format!("SELECT day, MAX(_timestamp) AS ts {scope} GROUP BY day");
    let latest = read_rows(
        org,
        FACTS_STREAM,
        latest_sql,
        &COLUMNS,
        window_start,
        now + 1,
    )
    .await?;
    let picks: Vec<String> = latest
        .iter()
        .filter_map(|row| {
            Some(format!(
                "(day = {} AND _timestamp = {})",
                row["day"].as_i64()?,
                row["ts"].as_i64()?
            ))
        })
        .collect();
    if picks.is_empty() {
        return Ok(Vec::new());
    }
    let sql = format!(
        "SELECT field, role, day, SUM(queries) AS queries {scope} AND ({}) GROUP BY field, role, day",
        picks.join(" OR ")
    );
    let rows = read_rows(org, FACTS_STREAM, sql, &COLUMNS, window_start, now + 1).await?;
    Ok(rows
        .iter()
        .filter_map(|row| {
            Some((
                row["field"].as_str().unwrap_or_default().to_string(),
                serde_json::from_value(row["role"].clone()).ok()?,
                row["day"].as_i64()?,
                row["queries"].as_u64().unwrap_or(0),
            ))
        })
        .collect())
}

pub(super) async fn require_readable(
    org: &str,
    user: &str,
    stream_type: StreamType,
    stream: &str,
) -> Result<(), ReadError> {
    let wanted = StreamSet::from([(stream_type, stream.to_string())]);
    let readable = readable(org, user, wanted).await?;
    if is_product_owned_stream(org, stream) || !can_read(&readable, stream_type, stream) {
        return Err(ReadError::NotFound(format!(
            "stream {stream_type}/{stream} not found"
        )));
    }
    Ok(())
}

/// One list call for every stream the response may show.
pub(super) async fn readable(
    org: &str,
    user: &str,
    streams: StreamSet,
) -> Result<Option<StreamSet>, AuthzUnavailable> {
    let checker = crate::authz::active_checker();
    crate::authz::list::readable_streams(
        checker.as_ref(),
        SITE_TELEMETRY_ADVISOR,
        user,
        org,
        streams,
        &Scope::every(),
    )
    .await
}

async fn pattern_view(
    org: &str,
    stream: &str,
    pattern: LogPattern,
    schema: &arrow_schema::Schema,
    full_text: &[String],
    now: i64,
) -> Result<Option<PatternView>, ReadError> {
    let target = pattern_target(stream, &pattern.field, &pattern.condition_regex);
    let valid = (pattern.exact && schema.field_with_name(&pattern.field).is_ok())
        .then(|| validate_target(org, &target).ok())
        .flatten();
    let Some(valid) = valid else {
        return Ok(None);
    };
    let condition = condition_sql(&valid, schema).await?.unwrap_or_default();
    // match_all reads only full-text fields, so words of another field would drop its rows.
    let words: Vec<&str> = if full_text.contains(&pattern.field) {
        pattern.condition_words.split_whitespace().collect()
    } else {
        Vec::new()
    };
    let filter = pattern_filter(&words, &condition);
    Ok(Some(PatternView {
        count: pattern_count_query(stream, &filter, now),
        logs_filter: filter,
        target: valid.target,
        pattern,
    }))
}

/// A metric's name and the columns ingestion keeps out of the series hash are not labels to act on.
fn is_internal_column(stream_type: StreamType, name: &str) -> bool {
    use config::meta::promql::{NAME_LABEL, is_metrics_hash_excluded_label};
    stream_type == StreamType::Metrics
        && (name == NAME_LABEL || is_metrics_hash_excluded_label(name))
}

fn stream_set(rows: &[Value]) -> StreamSet {
    rows.iter()
        .filter_map(|row| {
            Some((
                serde_json::from_value(row["stream_type"].clone()).ok()?,
                row["stream_name"].as_str()?.to_string(),
            ))
        })
        .collect()
}

pub(super) fn stream_filter(stream_type: StreamType, stream: &str) -> String {
    format!(
        " AND stream_type = '{}' AND stream_name = '{}'",
        stream_type.as_str(),
        quote(stream)
    )
}

pub(super) fn quote(value: &str) -> String {
    value.replace('\'', "''")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_panicked_analyse_frees_its_stream() {
        let key = || ("acme".to_string(), StreamType::Logs, "app".to_string());
        let running = Analysing::start(key()).unwrap();
        assert!(Analysing::start(key()).is_none());
        let task = tokio::spawn(async move {
            let _running = running;
            panic!("corrupt parquet");
        });
        assert!(task.await.is_err());
        assert!(Analysing::start(key()).is_some());
    }

    #[test]
    fn only_a_metric_drops_its_name_and_internal_columns() {
        for name in ["__name__", "__hash__", "value", "exemplars", "start_time"] {
            assert!(is_internal_column(StreamType::Metrics, name), "{name}");
            assert!(!is_internal_column(StreamType::Logs, name), "{name}");
        }
        assert!(!is_internal_column(StreamType::Metrics, "host"));
    }
}
