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

//! Drop rules: preview, register, list, stop tracking and effect, under the caller's permissions.

use std::collections::{BTreeMap, HashSet};

use arrow_schema::{DataType, Schema};
use config::{
    meta::{
        search::SearchEventType,
        self_reporting::usage::USAGE_STREAM,
        stream::StreamType,
        telemetry_advisor::{
            FACTS_STREAM, NOT_CHECKED_OBJECT_KINDS, ObjectRef, SELF_SEARCH_FILTER, StreamVolume,
        },
        telemetry_advisor_rules::{
            PreviewRequest, RuleKind, RuleTarget, STATE_REGISTERED, TrackRequest, ValidTarget,
            describe, validate_target,
        },
    },
    utils::time::now_micros,
};
use infra::{
    db::{get_orm_client_ro, get_orm_client_rw},
    errors::{DbError, Error as InfraError},
    table::advisor_rules::{self, NewRule},
};
use o2_enterprise::enterprise::telemetry_advisor::{
    CollectorEdit, DependencyReason, LiteralKind, collector_edit, object_dependencies,
    query_dependencies,
};

use super::{
    aggregation, merge_drops,
    read::{ReadError, StreamSet, can_read},
    rule_apply::{self, Rights},
    rule_undo,
    rules::{
        CollectorView, DEPENDENCY_TEXTS, DependencyView, DependentObject, DependentQuery,
        EffectMeasure, EffectView, PipelineView, PreviewView, RuleView, SnippetView, StopView,
        StoredFigures, count_query, effect_queries, field_queries, is_rule_id, pipeline_view,
        stream_queries,
    },
    service::{
        last_run, latest_sample, quote, readable, require_readable, run_rows, stream_filter,
        stream_refs, window_days, window_start,
    },
};
use crate::alerts::ConditionGroupExt;

/// A pending rule older than this was left by a crashed apply and may be stopped.
pub(super) const PENDING_STALE_MICROS: i64 = 10 * 60 * 1_000_000;

pub async fn preview(
    org: &str,
    user: &str,
    request: PreviewRequest,
) -> Result<PreviewView, ReadError> {
    let mut valid = validate_target(org, &request.target).map_err(ReadError::Invalid)?;
    let stream_name = valid.target.stream_name.clone();
    require_readable(org, user, valid.target.stream_type, &stream_name).await?;
    let schema = stream_schema(org, &valid).await?;
    let mut refused = None;
    if valid.target.kind == RuleKind::Aggregation {
        match aggregation::sender_interval(org, &stream_name, &schema).await? {
            Ok(interval) => valid.target.window_secs = Some(aggregation::window_for(interval)),
            Err(reason) => refused = Some(reason),
        }
    }
    let target = &valid.target;
    let condition_sql = condition_sql(&valid, &schema).await?;
    let now = now_micros();
    let existing = advisor_rules::find_target(
        get_orm_client_ro().await,
        org,
        target.stream_type.as_str(),
        &target.stream_name,
        target.kind.as_str(),
        &valid.target_hash,
    )
    .await?;
    let rule_id = config::ider::uuid();
    let edit = match refused {
        Some(reason) => CollectorEdit {
            not_translatable: Some(reason),
            ..Default::default()
        },
        None => collector_edit(
            &valid,
            &rule_id,
            &literal_kinds(&schema, &valid),
            &request.keys,
        ),
    };
    Ok(PreviewView {
        condition_text: target.condition.as_ref().map(describe),
        count: condition_sql
            .as_deref()
            .map(|c| count_query(&target.stream_name, c, now)),
        existing: existing.as_ref().map(RuleView::from_rule),
        stored: stored_figures(org, &valid).await?,
        dependencies: dependencies(org, user, &valid, now).await?,
        pipeline: with_plan(org, &valid, pipeline_view(&valid)).await?,
        collector: collector_view(edit),
        target: target.clone(),
        rule_id,
    })
}

/// "I've applied it": registering changes nothing outside the Advisor's table, so read access to
/// the stream is enough.
pub async fn track(org: &str, user: &str, request: TrackRequest) -> Result<RuleView, ReadError> {
    if !is_rule_id(&request.id) {
        return Err(ReadError::Invalid(
            "the rule id is the one the preview gave".to_string(),
        ));
    }
    if !request.path.is_manual() {
        return Err(ReadError::Invalid(
            "a change the Advisor writes is registered by POST /rules/apply".to_string(),
        ));
    }
    let valid = validate_target(org, &request.target).map_err(ReadError::Invalid)?;
    let target = &valid.target;
    require_readable(org, user, target.stream_type, &target.stream_name).await?;
    let schema = stream_schema(org, &valid).await?;
    condition_sql(&valid, &schema).await?;
    let rule = NewRule {
        id: request.id,
        stream_type: target.stream_type.as_str().to_string(),
        stream_name: target.stream_name.clone(),
        kind: target.kind.as_str().to_string(),
        condition: target
            .condition
            .as_ref()
            .map(serde_json::to_string)
            .transpose()
            .map_err(anyhow::Error::from)?,
        field: target.stored_field(),
        target_hash: valid.target_hash.clone(),
        path: request.path.as_str().to_string(),
        state: STATE_REGISTERED.to_string(),
        reported_by_user: true,
        registered_by: user.to_string(),
        ..Default::default()
    };
    let conn = get_orm_client_rw().await;
    match advisor_rules::add(conn, org, rule, now_micros()).await {
        Ok(rule) => Ok(RuleView::from_rule(&rule)),
        Err(InfraError::DbError(DbError::UniqueViolation)) => {
            let existing = advisor_rules::find_target(
                get_orm_client_ro().await,
                org,
                target.stream_type.as_str(),
                &target.stream_name,
                target.kind.as_str(),
                &valid.target_hash,
            )
            .await?;
            Err(ReadError::Conflict(match existing {
                Some(rule) => format!("this rule is already tracked as {}", rule.id),
                None => "a rule with this id is already tracked".to_string(),
            }))
        }
        Err(e) => Err(e.into()),
    }
}

/// Only rules on streams the caller can read are listed.
pub async fn list_rules(org: &str, user: &str) -> Result<Vec<RuleView>, ReadError> {
    let rules = advisor_rules::list(get_orm_client_ro().await, org).await?;
    let wanted: StreamSet = rules
        .iter()
        .map(|r| {
            (
                StreamType::from(r.stream_type.as_str()),
                r.stream_name.clone(),
            )
        })
        .collect();
    let readable = readable(org, user, wanted).await?;
    let mut views = Vec::new();
    for rule in rules.iter().filter(|r| {
        can_read(
            &readable,
            StreamType::from(r.stream_type.as_str()),
            &r.stream_name,
        )
    }) {
        let mut view = RuleView::from_rule(rule);
        view.stream_deleted = stream_deleted(org, rule).await?;
        views.push(view);
    }
    Ok(views)
}

/// The rule leaves the list last, so after a failure in between, stopping it again finishes the
/// job.
pub async fn stop_tracking(
    org: &str,
    user: &str,
    id: &str,
    rights: Rights,
) -> Result<StopView, ReadError> {
    let rule = tracked(org, user, id).await?;
    let pending_since = now_micros() - PENDING_STALE_MICROS;
    if rule.state == advisor_rules::PENDING && rule.created_at >= pending_since {
        return Err(ReadError::Conflict(
            "the rule is still being applied; try again in a moment".to_string(),
        ));
    }
    let undone = rule_undo::undo(org, user, &rule, rights).await?;
    if advisor_rules::delete_settled(get_orm_client_rw().await, org, &rule.id, pending_since)
        .await?
    {
        return Ok(undone);
    }
    Err(not_found(id))
}

pub async fn effect(org: &str, user: &str, id: &str) -> Result<EffectView, ReadError> {
    let rule = tracked(org, user, id).await?;
    let fleet = rule_apply::fleet_effect(org, &rule).await?;
    let mut view = RuleView::from_rule(&rule);
    view.stream_deleted = stream_deleted(org, &rule).await?;
    if view.stream_deleted {
        return Ok(EffectView {
            rule: view,
            fleet,
            measure: None,
        });
    }
    let valid = validate_target(org, &target_of(&rule)?).map_err(|e| anyhow::anyhow!(e))?;
    let schema = stream_schema(org, &valid).await?;
    let condition_sql = condition_sql(&valid, &schema).await?;
    // A Fleet rule changes the data when its rollout starts, not when it was registered.
    let changed_at = fleet
        .as_ref()
        .and_then(|f| f.started_at)
        .or(rule.registered_at)
        .unwrap_or(rule.created_at);
    let now = now_micros();
    let queries = effect_queries(&valid, condition_sql.as_deref(), changed_at, now);
    let drops = match valid.target.kind {
        RuleKind::Aggregation => {
            Some(merge_drops::drops_view(org, user, &rule.id, changed_at, now).await?)
        }
        _ => None,
    };
    Ok(EffectView {
        rule: view,
        fleet,
        measure: Some(EffectMeasure {
            before: queries.before,
            after: queries.after,
            daily: queries.daily,
            stored: stored_figures(org, &valid).await?,
            drops,
        }),
    })
}

/// Adds what the Advisor would write itself for a `rows` or `field` rule: its pipeline.
async fn with_plan(
    org: &str,
    valid: &ValidTarget,
    mut view: PipelineView,
) -> Result<PipelineView, ReadError> {
    if matches!(valid.target.kind, RuleKind::Rows | RuleKind::Field) {
        let slot = rule_apply::pipeline_slot(org, valid).await?;
        (view.auto, view.auto_blocked) = rule_apply::plan_of(&slot, org, valid);
        if valid.target.kind == RuleKind::Rows
            && view.kept_condition.is_none()
            && view.auto.is_none()
        {
            view.not_offered = Some(
                "A pipeline condition cannot write the opposite of a range test without also dropping records whose field is not a number, and the Advisor cannot write its own pipeline for this rule, so drop these rows at the sender."
                    .to_string(),
            );
        }
    }
    Ok(view)
}

async fn tracked(
    org: &str,
    user: &str,
    id: &str,
) -> Result<infra::table::advisor_rules::Model, ReadError> {
    let rule = advisor_rules::get(get_orm_client_ro().await, org, id)
        .await?
        .ok_or_else(|| not_found(id))?;
    let stream_type = StreamType::from(rule.stream_type.as_str());
    require_readable(org, user, stream_type, &rule.stream_name).await?;
    Ok(rule)
}

/// The target a stored rule was registered with.
pub(super) fn target_of(rule: &advisor_rules::Model) -> Result<RuleTarget, ReadError> {
    let kind: RuleKind = rule.kind.parse().map_err(|e: String| anyhow::anyhow!(e))?;
    let (field, labels) = RuleTarget::read_field(kind, rule.field.as_deref());
    Ok(RuleTarget {
        kind,
        stream_type: StreamType::from(rule.stream_type.as_str()),
        stream_name: rule.stream_name.clone(),
        condition: rule
            .condition
            .as_deref()
            .map(serde_json::from_str)
            .transpose()
            .map_err(anyhow::Error::from)?,
        field,
        labels,
        window_secs: None,
    })
}

fn not_found(id: &str) -> ReadError {
    ReadError::NotFound(format!("rule {id} not found"))
}

/// The collector change of a rule, with each field's literal kind from the stream schema.
pub(super) async fn collector_for(
    org: &str,
    valid: &ValidTarget,
    id: &str,
    keys: &BTreeMap<String, String>,
) -> Result<CollectorEdit, ReadError> {
    let schema = stream_schema(org, valid).await?;
    let target = &valid.target;
    // The window is the one the user previewed; a metric that slowed since would lose points.
    if target.kind == RuleKind::Aggregation {
        let interval = aggregation::sender_interval(org, &target.stream_name, &schema)
            .await?
            .map_err(ReadError::Invalid)?;
        if target.window_secs.is_none_or(|window| window < interval) {
            return Err(ReadError::Conflict(format!(
                "the metric is now sent every {interval} seconds; preview again"
            )));
        }
    }
    Ok(collector_edit(
        valid,
        id,
        &literal_kinds(&schema, valid),
        keys,
    ))
}

/// A rule names only fields the stream has, so the preview and the count agree.
pub(super) async fn stream_schema(org: &str, valid: &ValidTarget) -> Result<Schema, ReadError> {
    let target = &valid.target;
    let schema = infra::schema::get_cache(org, &target.stream_name, target.stream_type)
        .await
        .map_err(anyhow::Error::from)?;
    let schema = schema.schema().as_ref().clone();
    if let Some(missing) = valid
        .fields()
        .into_iter()
        .find(|f| schema.field_with_name(f).is_err())
    {
        return Err(ReadError::Invalid(format!(
            "stream {} has no field {missing}",
            target.stream_name
        )));
    }
    Ok(schema)
}

/// A deleted stream leaves no schema; a failed read is an error, not a deletion.
async fn stream_deleted(org: &str, rule: &advisor_rules::Model) -> Result<bool, ReadError> {
    let stream_type = StreamType::from(rule.stream_type.as_str());
    let schema = infra::schema::get_cache(org, &rule.stream_name, stream_type)
        .await
        .map_err(anyhow::Error::from)?;
    Ok(schema.is_empty())
}

pub(super) async fn condition_sql(
    valid: &ValidTarget,
    schema: &Schema,
) -> Result<Option<String>, ReadError> {
    match &valid.target.condition {
        Some(condition) => condition
            .to_sql(schema)
            .await
            .map(Some)
            .map_err(|e| ReadError::Invalid(e.to_string())),
        None => Ok(None),
    }
}

fn literal_kinds(schema: &Schema, valid: &ValidTarget) -> BTreeMap<String, LiteralKind> {
    valid
        .fields()
        .into_iter()
        .filter_map(|field| {
            let kind = match schema.field_with_name(&field).ok()?.data_type() {
                DataType::Boolean => LiteralKind::Bool,
                t if t.is_numeric() => LiteralKind::Number,
                _ => LiteralKind::Text,
            };
            Some((field, kind))
        })
        .collect()
}

fn collector_view(edit: CollectorEdit) -> CollectorView {
    CollectorView {
        snippets: edit
            .snippets
            .into_iter()
            .map(|s| SnippetView {
                sender: s.sender,
                yaml: s.yaml,
            })
            .collect(),
        not_translatable: edit.not_translatable,
        keys: edit.keys,
        notes: edit.notes,
    }
}

/// The stream's volume from the last run, and for a `field` rule the field's latest sample.
async fn stored_figures(org: &str, valid: &ValidTarget) -> Result<StoredFigures, ReadError> {
    let target = &valid.target;
    let mut figures = StoredFigures::default();
    if let Some(run) = last_run(org).await? {
        let filter = format!(
            " AND kind = 'stream_volume'{}",
            stream_filter(target.stream_type, &target.stream_name)
        );
        let rows = run_rows(org, &run, FACTS_STREAM, &filter).await?;
        if let Some(volume) = rows
            .into_iter()
            .find_map(|row| serde_json::from_value::<StreamVolume>(row).ok())
        {
            figures.volume_measured_at = Some(volume.measured_at);
            figures.bytes_per_day = volume.bytes_per_day;
            figures.rows_per_day = volume.rows_per_day;
        }
    }
    let Some(field) = &target.field else {
        return Ok(figures);
    };
    if let Some(sample) = latest_sample(org, target.stream_type, &target.stream_name).await? {
        figures.sample_at = Some(sample.sample.measured_at);
        figures.sizes_available = Some(sample.sample.sizes_available);
        if let Some(stats) = sample.fields.get(field) {
            figures.field_share = stats.share;
            figures.field_bytes_per_day = stats.share.map(|s| s * figures.bytes_per_day);
            figures.field_empty_ratio = Some(stats.null_ratio);
            figures.field_avg_value_bytes = Some(stats.avg_value_bytes);
        }
    }
    Ok(figures)
}

async fn dependencies(
    org: &str,
    user: &str,
    valid: &ValidTarget,
    now: i64,
) -> Result<DependencyView, ReadError> {
    let target = &valid.target;
    // The label merge analysis already says who reads the labels.
    if target.kind == RuleKind::Aggregation {
        return Ok(DependencyView::default());
    }
    let window_days = window_days(org).await?;
    let mut view = DependencyView {
        window_days,
        not_checked: NOT_CHECKED_OBJECT_KINDS
            .iter()
            .map(|k| k.to_string())
            .collect(),
        ..Default::default()
    };
    object_view(org, user, valid, &mut view).await?;
    let start = window_start(window_days, now);
    match target.kind {
        RuleKind::Rows => query_view(org, user, valid, start, now, &mut view).await?,
        RuleKind::Field => {
            let refs =
                stream_refs(org, target.stream_type, &target.stream_name, start, now).await?;
            let full_text = full_text_fields(org, target).await;
            let field = target.field.as_deref().unwrap_or_default();
            view.field_queries = field_queries(refs, &full_text, field);
        }
        RuleKind::Stream => {
            let refs =
                stream_refs(org, target.stream_type, &target.stream_name, start, now).await?;
            view.stream_queries = stream_queries(&refs);
        }
        RuleKind::Aggregation => {}
    }
    Ok(view)
}

/// Saved objects from the last run; names only those the caller can open.
async fn object_view(
    org: &str,
    user: &str,
    valid: &ValidTarget,
    view: &mut DependencyView,
) -> Result<(), ReadError> {
    let Some(run) = last_run(org).await? else {
        return Ok(());
    };
    let target = &valid.target;
    let filter = format!(
        " AND kind = 'object_refs'{}",
        stream_filter(target.stream_type, &target.stream_name)
    );
    let objects: Vec<ObjectRef> = run_rows(org, &run, FACTS_STREAM, &filter)
        .await?
        .into_iter()
        .filter_map(|row| serde_json::from_value(row).ok())
        .collect();
    if objects.is_empty() {
        return Ok(());
    }
    let deps = object_dependencies(valid, &objects);
    view.collapsed_objects = deps.collapsed;
    let listable = crate::metrics::usage::listable_objects(org, user).await?;
    for (object, reason) in deps.listed {
        let kind = object.object_kind.as_str();
        if !listable
            .iter()
            .any(|(k, id)| *k == kind && *id == object.object_id)
        {
            view.hidden_objects += 1;
            continue;
        }
        view.objects.push(DependentObject {
            object_kind: object.object_kind,
            object_id: object.object_id,
            object_name: object.object_name,
            folder_id: object.folder_id,
            reason: reason_name(reason).to_string(),
        });
    }
    Ok(())
}

/// One aggregation over the stream's search texts in the window; a text is shown only to a
/// caller who can read every stream it names.
async fn query_view(
    org: &str,
    user: &str,
    valid: &ValidTarget,
    start: i64,
    now: i64,
    view: &mut DependencyView,
) -> Result<(), ReadError> {
    let target = &valid.target;
    let usage = infra::schema::get_cache(config::META_ORG_ID, USAGE_STREAM, StreamType::Logs)
        .await
        .map_err(anyhow::Error::from)?;
    if !usage.contains_field("request_body") {
        view.query_texts_missing = true;
        return Ok(());
    }
    let own = if usage.contains_field("search_type") {
        format!(" AND {SELF_SEARCH_FILTER}")
    } else {
        String::new()
    };
    let sql = format!(
        "SELECT request_body AS text, COUNT(*) AS queries FROM \"{USAGE_STREAM}\" WHERE org_id = '{}' AND event = 'Search' AND stream_type = '{}' AND str_match(stream_name, '{}'){own} GROUP BY request_body ORDER BY queries DESC LIMIT {}",
        quote(org),
        target.stream_type.as_str(),
        quote(&target.stream_name),
        DEPENDENCY_TEXTS + 1
    );
    let rows = crate::self_reporting::search::get_usage_as(
        sql,
        start,
        now,
        true,
        SearchEventType::TelemetryAdvisor,
    )
    .await?;
    view.queries_truncated = rows.len() > DEPENDENCY_TEXTS;
    let texts: Vec<(String, u64)> = rows
        .iter()
        .take(DEPENDENCY_TEXTS)
        .filter_map(|row| {
            Some((
                row["text"].as_str()?.to_string(),
                row["queries"].as_u64().unwrap_or(0),
            ))
        })
        .collect();
    let deps = query_dependencies(valid, (target.stream_type, &target.stream_name), &texts);
    view.unfiltered_queries = deps.unfiltered;
    view.disjoint_queries = deps.disjoint;
    view.unparsed_queries = deps.unparsed;
    let wanted: StreamSet = deps
        .affected
        .iter()
        .flat_map(|q| q.streams.iter().cloned())
        .collect();
    let readable = readable(org, user, wanted).await?;
    for query in deps.affected {
        if query
            .streams
            .iter()
            .all(|(t, n)| can_read(&readable, *t, n))
        {
            view.queries.push(DependentQuery {
                text: query.text,
                queries: query.queries,
            });
        } else {
            view.hidden_queries += query.queries;
        }
    }
    Ok(())
}

async fn full_text_fields(org: &str, target: &RuleTarget) -> Vec<String> {
    let settings = infra::schema::get_settings(org, &target.stream_name, target.stream_type)
        .await
        .map(|s| (*s).clone());
    let fields: HashSet<String> = infra::schema::get_stream_setting_fts_fields(&settings.as_ref())
        .into_iter()
        .collect();
    fields.into_iter().collect()
}

fn reason_name(reason: DependencyReason) -> &'static str {
    match reason {
        DependencyReason::NamesField => "names_field",
        DependencyReason::ReadsStream => "reads_stream",
        DependencyReason::UnknownFields => "unknown_fields",
        DependencyReason::Unparsed => "unparsed",
    }
}
