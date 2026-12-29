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

//! The Advisor writes a rule's change itself: a Fleet draft, or its own realtime pipeline.

use std::collections::{HashMap, HashSet};

use config::{
    meta::{
        fleet::{Collector, CollectorStatus, IssueSeverity},
        function::Transform,
        pipeline::Pipeline,
        stream::{StreamParams, StreamType},
        telemetry_advisor_rules::{
            ApplyRequest, DraftToken, FleetChoice, FleetDiffRequest, RuleKind, RulePath,
            RuleTarget, ValidTarget, advisor_pipeline_condition, processor_id, quoted_literal,
            validate_target,
        },
    },
    utils::time::now_micros,
};
use infra::{
    db::{get_orm_client_ro, get_orm_client_rw},
    errors::{DbError, Error as InfraError},
    table::{
        advisor_rules::{self, FleetDraft, NewRule, PENDING},
        entity::fleet_configs::Model as FleetConfig,
        fleet_collectors, fleet_configs, fleet_rollouts,
    },
};
use o2_enterprise::enterprise::{
    fleet::{
        configs::{has_errors, validate},
        service::{ensure_enabled, is_outdated, list_collectors_with},
        settings::get_settings_with,
    },
    telemetry_advisor::{
        Carried, EditRefused, FleetFacts, FleetRollout, FleetState, MERGE_MIN_VERSION,
        RunningCollector, TargetClass, TargetSignal, add_branch, add_processor, branch_id, carried,
        delivered_at, fleet_state, is_branch, stream_targets, unified_diff,
    },
};

use super::{
    read::ReadError,
    rule_service::{PENDING_STALE_MICROS, collector_for, condition_sql, stream_schema},
    rules::{
        ADVISOR_PIPELINE_PREFIX, AdvisorShape, FleetConfigView, FleetDiffView, FleetEffectView,
        FleetTargetView, FleetTargetsQuery, FleetTargetsView, PipelinePlan, PipelineSlot, RuleView,
        advisor_function_name, advisor_pipeline, advisor_pipeline_id, another_is_applying,
        drop_fields_of, drop_fields_vrl, is_rule_id, next_drop_fields, shared_function_refusal,
        slot_of,
    },
    service::require_readable,
};
use crate::{authz::WriteCheck, common::meta::http::HttpResponse as MetaHttpResponse};

/// An apply is cut off well before its pending row turns stale, so no live write outlasts that row.
const APPLY_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(120);
/// Collectors do not share a counter's state, so each would write its own part of the total.
const MANY_COLLECTORS: &str = "more than one collector runs this configuration, and each would write its own part of a merged counter to the same series; point these collectors at one gateway and merge in the gateway's configuration";
const _: () = assert!(APPLY_TIMEOUT.as_secs() * 1_000_000 * 4 <= PENDING_STALE_MICROS as u64);

/// The caller's grants on the features the Advisor writes to, checked by the route.
#[derive(Clone, Copy, Debug, Default)]
pub struct Rights {
    pub fleet_read: bool,
    pub fleet_write: bool,
    pub fleet_publish: bool,
    pub pipeline_create: bool,
    pub pipeline_update: bool,
    pub pipeline_delete: bool,
    pub function_create: bool,
    pub function_update: bool,
    pub function_delete: bool,
}

/// The Advisor's drop-fields function of a stream, as read before a `field` rule is added.
enum FunctionSlot {
    Missing,
    /// Its fields, and the body they were read from.
    Ours(Vec<String>, String),
}

/// The function write a `field` rule needs before its pipeline names the function.
pub(super) enum FunctionWrite {
    Keep,
    Create(Transform),
    Update(Transform, String),
}

/// Refuses the update when another write changed the function since the Advisor read it.
struct UnchangedFunction<'a> {
    org: &'a str,
    read: &'a str,
}

#[async_trait::async_trait]
impl WriteCheck<Transform> for UnchangedFunction<'_> {
    async fn check(&self, function: &Transform) -> Result<(), axum::response::Response> {
        match db::functions::get(self.org, &function.name).await {
            Ok(stored) if stored.function == self.read => Ok(()),
            _ => Err(MetaHttpResponse::conflict(format!(
                "the function {} changed while the Advisor was editing it; try again",
                function.name
            ))),
        }
    }
}

/// Fleet configurations with a collector pipeline that sends the rule's data here.
pub async fn fleet_targets(
    org: &str,
    user: &str,
    query: FleetTargetsQuery,
    rights: Rights,
) -> Result<FleetTargetsView, ReadError> {
    require_readable(org, user, query.stream_type, &query.stream_name).await?;
    if let Some(reason) = fleet_unavailable(rights.fleet_read) {
        return Ok(FleetTargetsView {
            available: false,
            reason: Some(reason),
            configs: Vec::new(),
        });
    }
    let signal = signal_of(query.kind);
    let processor = processor_id(query.kind, &query.id);
    let conn = get_orm_client_ro().await;
    let header = config::get_config().grpc.stream_header_key.clone();
    let aggregation = query.kind == RuleKind::Aggregation;
    let unmergeable = if aggregation {
        unmergeable_configs(conn, org).await?
    } else {
        HashMap::new()
    };
    let rules = advisor_rules::list(conn, org).await?;
    let mut configs = Vec::new();
    for row in fleet_configs::list_with(conn, org).await? {
        let Some(config) = fleet_configs::get_with(conn, org, &row.id).await? else {
            continue;
        };
        let (base, blocked) = match base_of(conn, org, user, &config).await? {
            Base::Text(base, yaml) => {
                let targets: Vec<FleetTargetView> =
                    stream_targets(&yaml, org, &header, signal, &query.stream_name, &processor)
                        .into_iter()
                        .filter(|t| !is_branch(&t.pipeline))
                        .map(|t| FleetTargetView {
                            pipeline: t.pipeline,
                            class: class_name(t.class).to_string(),
                            exporters: t.exporters,
                            others: t.others,
                            has_processor: t.has_processor,
                        })
                        .collect();
                if targets.is_empty() {
                    continue;
                }
                let blocked = unmergeable
                    .get(&config.id)
                    .cloned()
                    .or_else(|| merged_already(&rules, query.kind, &query.stream_name, &yaml));
                configs.push(FleetConfigView {
                    config_id: config.id.clone(),
                    description: config.description.clone(),
                    latest_version: config.latest_version,
                    base,
                    targets: if blocked.is_some() {
                        Vec::new()
                    } else {
                        targets
                    },
                    blocked,
                });
                continue;
            }
            Base::Blocked(reason) => ("version".to_string(), reason),
            Base::Empty => continue,
        };
        configs.push(FleetConfigView {
            config_id: config.id.clone(),
            description: config.description.clone(),
            latest_version: config.latest_version,
            base,
            blocked: Some(blocked),
            targets: Vec::new(),
        });
    }
    Ok(FleetTargetsView {
        available: true,
        reason: None,
        configs,
    })
}

/// The edit the Advisor would save as a draft, and its diff; writes nothing.
pub async fn fleet_diff(
    org: &str,
    user: &str,
    request: FleetDiffRequest,
    rights: Rights,
) -> Result<FleetDiffView, ReadError> {
    if let Some(reason) = fleet_unavailable(rights.fleet_read) {
        return Err(ReadError::Forbidden(reason));
    }
    let valid = checked_target(org, user, &request.id, &request.target).await?;
    let edit = fleet_edit(
        org,
        user,
        &valid,
        &request.id,
        &request.keys,
        &request.fleet,
    )
    .await?;
    let (diff, refused) = match edit.edited {
        Ok(edited) => match unified_diff(&edit.text, &edited) {
            Some(diff) => (Some(diff), None),
            None => (None, Some("the change is too large to show".to_string())),
        },
        Err(reason) => (None, Some(reason)),
    };
    Ok(FleetDiffView {
        config_id: request.fleet.config_id,
        pipeline: request.fleet.pipeline,
        base: edit.base,
        token: edit.token,
        diff,
        refused,
    })
}

/// Registers the rule pending, saves the draft or the pipeline, then confirms the rule.
pub async fn apply(
    org: &str,
    user: &str,
    request: ApplyRequest,
    rights: Rights,
) -> Result<RuleView, ReadError> {
    let valid = checked_target(org, user, &request.id, &request.target).await?;
    let target = &valid.target;
    let existing = advisor_rules::find_target(
        get_orm_client_ro().await,
        org,
        target.stream_type.as_str(),
        &target.stream_name,
        target.kind.as_str(),
        &valid.target_hash,
    )
    .await?;
    if let Some(rule) = existing {
        return Err(ReadError::Conflict(format!(
            "this rule is already tracked as {}",
            rule.id
        )));
    }
    let write = async {
        match request.path {
            RulePath::Fleet => apply_fleet(org, user, &valid, &request, rights).await,
            RulePath::Pipeline => apply_pipeline(org, user, &valid, &request.id, rights).await,
            _ => Err(ReadError::Invalid(
                "a change applied by hand is registered with POST /rules".to_string(),
            )),
        }
    };
    tokio::time::timeout(APPLY_TIMEOUT, write)
        .await
        .unwrap_or_else(|_| {
            Err(ReadError::Other(anyhow::anyhow!(
                "the change did not finish within two minutes and may still be saved; the rule stays pending, so check the pipeline or draft before trying again"
            )))
        })
}

/// The Advisor's pipeline slot of a stream: free, its own and unchanged, or someone else's.
pub async fn pipeline_slot(org: &str, valid: &ValidTarget) -> Result<PipelineSlot, ReadError> {
    if let Some(value) = quoted_literal(valid) {
        return Ok(PipelineSlot::Blocked(format!(
            "the value {value} starts or ends with a double quote, which the Advisor's pipeline cannot match exactly; add the condition by hand"
        )));
    }
    let stream = valid.target.stream_name.as_str();
    let field = valid.target.kind == RuleKind::Field;
    if field && let Err(reason) = function_slot(org, stream).await? {
        return Ok(PipelineSlot::Blocked(reason));
    }
    let change = if field { "function" } else { "condition" };
    let slot = slot_of(user_pipeline(org, stream).await?, org, stream, change);
    if field
        && !matches!(slot, PipelineSlot::Blocked(_))
        && let Some(reason) = function_shared(org, stream, "delete the field by hand").await
    {
        return Ok(PipelineSlot::Blocked(reason));
    }
    Ok(slot)
}

/// What a plan shows the user before they choose the pipeline path.
pub fn plan_of(
    slot: &PipelineSlot,
    org: &str,
    valid: &ValidTarget,
) -> (Option<PipelinePlan>, Option<String>) {
    let stream = valid.target.stream_name.as_str();
    let function_name =
        (valid.target.kind == RuleKind::Field).then(|| advisor_function_name(org, stream));
    match slot {
        PipelineSlot::Create => (
            Some(PipelinePlan {
                action: "create".to_string(),
                pipeline_id: None,
                pipeline_name: format!("{ADVISOR_PIPELINE_PREFIX}{stream}"),
                function_name,
            }),
            None,
        ),
        PipelineSlot::Extend(p, _) => (
            Some(PipelinePlan {
                action: "extend".to_string(),
                pipeline_id: Some(p.id.clone()),
                pipeline_name: p.name.clone(),
                function_name,
            }),
            None,
        ),
        PipelineSlot::Blocked(reason) => (None, Some(reason.clone())),
    }
}

/// Where a Fleet rule stands; `None` when the configuration is gone.
pub async fn fleet_effect(
    org: &str,
    rule: &advisor_rules::Model,
) -> Result<Option<FleetEffectView>, ReadError> {
    let Some(config_id) = rule.fleet_config_id.clone() else {
        return Ok(None);
    };
    let conn = get_orm_client_ro().await;
    let Some(config) = fleet_configs::get_with(conn, org, &config_id).await? else {
        return Ok(None);
    };
    let kind: RuleKind = rule.kind.parse().map_err(|e: String| anyhow::anyhow!(e))?;
    let (newest, versions_carrying) = versions_carrying(org, rule, &config_id, kind).await?;
    let running = fleet_collectors::running_with(conn, org, &config_id, &versions_carrying)
        .await?
        .into_iter()
        .map(|(id, fleet_id, version)| RunningCollector {
            id,
            fleet_id,
            version,
        })
        .collect();
    let facts = FleetFacts {
        draft: config
            .draft_yaml
            .as_deref()
            .map_or(Carried::Nothing, |d| carried(d, kind, &rule.id)),
        newest,
        versions_carrying,
        rollouts: rollouts_of(org, &config_id).await?,
        running,
    };
    let (state, version, started_at) = match fleet_state(&facts) {
        FleetState::DraftInFleet => ("draft_in_fleet", None, None),
        FleetState::DraftDiscarded => ("draft_discarded", None, None),
        FleetState::Incomplete => ("incomplete", None, None),
        FleetState::PublishedNotRolledOut { version } => {
            ("published_not_rolled_out", Some(version), None)
        }
        FleetState::RollingOut {
            version,
            started_at,
        } => ("rolling_out", Some(version), Some(started_at)),
        FleetState::RolledOut {
            version,
            started_at,
        } => ("rolled_out", Some(version), Some(started_at)),
    };
    Ok(Some(FleetEffectView {
        config_id,
        pipeline: rule.fleet_pipeline.clone(),
        state: state.to_string(),
        version,
        started_at,
    }))
}

async fn apply_fleet(
    org: &str,
    user: &str,
    valid: &ValidTarget,
    request: &ApplyRequest,
    rights: Rights,
) -> Result<RuleView, ReadError> {
    if let Some(reason) = fleet_unavailable(rights.fleet_read && rights.fleet_write) {
        return Err(ReadError::Forbidden(reason));
    }
    let choice = request
        .fleet
        .as_ref()
        .ok_or_else(|| ReadError::Invalid("a Fleet apply names a configuration".to_string()))?;
    let expected = request.expected.ok_or_else(|| {
        ReadError::Invalid("a Fleet apply carries the token of the diff it saves".to_string())
    })?;
    let edit = fleet_edit(org, user, valid, &request.id, &request.keys, choice).await?;
    if edit.token != expected {
        return Err(changed(&choice.config_id));
    }
    let edited = edit.edited.map_err(ReadError::Invalid)?;
    let rule = new_rule(valid, &request.id, RulePath::Fleet, user, |rule| {
        rule.fleet_config_id = Some(choice.config_id.clone());
        rule.fleet_base_version = Some(expected.latest_version);
        rule.fleet_pipeline = Some(choice.pipeline.clone());
    })?;
    add_pending(org, rule).await?;
    let draft = FleetDraft {
        config_id: &choice.config_id,
        yaml: &edited,
        by: user,
        expected_latest: expected.latest_version,
        expected_draft_at: expected.draft_at,
    };
    let saved = advisor_rules::confirm_with_draft(
        get_orm_client_rw().await,
        org,
        &request.id,
        now_micros(),
        &draft,
    )
    .await;
    match saved {
        Ok(Some(true)) => rule_view(org, &request.id).await,
        Ok(None) => Err(ReadError::Conflict(
            "tracking was stopped while the change was being applied, so nothing was saved"
                .to_string(),
        )),
        Ok(Some(false)) => {
            drop_pending(org, &request.id).await;
            Err(changed(&choice.config_id))
        }
        Err(e) => {
            drop_pending(org, &request.id).await;
            Err(e.into())
        }
    }
}

async fn apply_pipeline(
    org: &str,
    user: &str,
    valid: &ValidTarget,
    id: &str,
    rights: Rights,
) -> Result<RuleView, ReadError> {
    let stream = valid.target.stream_name.as_str();
    let (existing, shape) = match pipeline_slot(org, valid).await? {
        PipelineSlot::Blocked(reason) => return Err(ReadError::Invalid(reason)),
        PipelineSlot::Create if !rights.pipeline_create => {
            return Err(ReadError::Forbidden(
                "creating a pipeline needs the pipelines create permission".to_string(),
            ));
        }
        PipelineSlot::Extend(..) if !rights.pipeline_update => {
            return Err(ReadError::Forbidden(
                "changing a pipeline needs the pipelines update permission".to_string(),
            ));
        }
        PipelineSlot::Create => (None, AdvisorShape::default()),
        PipelineSlot::Extend(pipeline, shape) => (Some(*pipeline), shape),
    };
    let mut next = shape.clone();
    let function = match (&valid.target.kind, &valid.target.field) {
        (RuleKind::Rows, _) => {
            next.condition = Some(
                advisor_pipeline_condition(shape.condition.as_ref(), valid)
                    .ok_or_else(not_droppable)?,
            );
            FunctionWrite::Keep
        }
        (RuleKind::Field, Some(field)) => {
            let name = advisor_function_name(org, stream);
            next.function = Some(name.clone());
            let slot = function_slot(org, stream)
                .await?
                .map_err(ReadError::Invalid)?;
            function_write(name, field, slot, shape.function.is_some(), rights)?
        }
        _ => {
            return Err(ReadError::Invalid(
                "the Advisor writes a pipeline for rows and field rules only".to_string(),
            ));
        }
    };
    let pipeline_id = existing
        .as_ref()
        .map_or_else(|| advisor_pipeline_id(org, stream), |p| p.id.clone());
    let rule = new_rule(valid, id, RulePath::Pipeline, user, |rule| {
        rule.pipeline_id = Some(pipeline_id.clone());
    })?;
    add_pending(org, rule).await?;
    let written = async {
        if next.function.is_some() && shape.function.is_none() {
            refuse_racing_apply(org, stream, id, &pipeline_id, existing.as_ref()).await?;
        }
        save_function(org, function).await?;
        write_pipeline(org, stream, &pipeline_id, existing, &shape, &next).await
    };
    match written.await {
        Ok(()) => confirm(org, id).await,
        Err(e) => {
            drop_pending(org, id).await;
            Err(e)
        }
    }
}

pub(super) async fn user_pipeline(org: &str, stream: &str) -> Result<Option<Pipeline>, ReadError> {
    let params = StreamParams::new(org, stream, StreamType::Logs);
    Ok(infra::pipeline::get_by_stream(&params)
        .await
        .map_err(anyhow::Error::from)?
        .into_iter()
        .find(Pipeline::is_user))
}

/// Why the drop-fields function cannot be written, as another pipeline runs it or may run it.
pub(super) async fn function_shared(org: &str, stream: &str, by_hand: &str) -> Option<String> {
    let name = advisor_function_name(org, stream);
    match crate::functions::get_dependencies(org, &name).await {
        Ok(used_by) => {
            shared_function_refusal(&name, &used_by, &advisor_pipeline_id(org, stream), by_hand)
        }
        Err(e) => {
            log::error!("[telemetry_advisor] could not list the pipelines using {org}/{name}: {e}");
            Some(format!(
                "the Advisor could not check which pipelines use the function {name}; try again, or {by_hand}"
            ))
        }
    }
}

/// Refuses to reset a leftover function that another apply may be putting into use.
/// Runs after this rule's pending row is saved, so of two applies at least one sees the other.
async fn refuse_racing_apply(
    org: &str,
    stream: &str,
    id: &str,
    pipeline_id: &str,
    read: Option<&Pipeline>,
) -> Result<(), ReadError> {
    let rules =
        advisor_rules::list_by_pipeline(get_orm_client_rw().await, org, pipeline_id).await?;
    let racing = another_is_applying(&rules, id, now_micros() - PENDING_STALE_MICROS);
    // Read after the rules: an apply confirmed by then has already saved its pipeline.
    let stored = user_pipeline(org, stream).await?;
    let version = |p: &Pipeline| (p.id.clone(), p.version);
    if racing || stored.as_ref().map(version) != read.map(version) {
        return Err(ReadError::Conflict(
            "another drop rule of this stream is being applied; preview again in a moment"
                .to_string(),
        ));
    }
    Ok(())
}

/// The function is written first, because a pipeline can only name a saved function.
pub(super) async fn write_pipeline(
    org: &str,
    stream: &str,
    pipeline_id: &str,
    existing: Option<Pipeline>,
    before: &AdvisorShape,
    next: &AdvisorShape,
) -> Result<(), ReadError> {
    match existing {
        None => {
            let mut pipeline = advisor_pipeline(pipeline_id, org, stream, next);
            // The id repeats after a delete, so a fresh version keeps a stale extension from
            // matching.
            pipeline.version = i32::try_from(rand::random::<u32>() >> 2).unwrap_or_default();
            crate::pipeline::create_user_pipeline(pipeline)
                .await
                .map_err(pipeline_error)
        }
        Some(_) if before == next => Ok(()),
        Some(current) => {
            let mut pipeline = advisor_pipeline(&current.id, org, stream, next);
            pipeline.version = current.version;
            pipeline.name = current.name;
            crate::pipeline::update_user_pipeline(org, pipeline)
                .await
                .map(|_| ())
                .map_err(pipeline_error)
        }
    }
}

pub(super) async fn stored_function(org: &str, name: &str) -> Result<Option<Transform>, ReadError> {
    match db::functions::get(org, name).await {
        Ok(stored) => Ok(Some(stored)),
        Err(e)
            if matches!(
                e.downcast_ref::<InfraError>(),
                Some(InfraError::DbError(DbError::KeyNotExists(_)))
            ) =>
        {
            Ok(None)
        }
        Err(e) => Err(e.into()),
    }
}

/// The stream's drop-fields function, or why the Advisor no longer edits it.
async fn function_slot(org: &str, stream: &str) -> Result<Result<FunctionSlot, String>, ReadError> {
    let name = advisor_function_name(org, stream);
    let Some(stored) = stored_function(org, &name).await? else {
        return Ok(Ok(FunctionSlot::Missing));
    };
    Ok(match drop_fields_of(&stored.function) {
        Some(fields) if stored.is_vrl() => Ok(FunctionSlot::Ours(fields, stored.function)),
        _ => Err(format!(
            "the function {name} was changed by hand, so the Advisor no longer edits it; delete the field by hand"
        )),
    })
}

pub(super) fn drop_function(name: String, fields: &[String]) -> Transform {
    Transform {
        function: drop_fields_vrl(fields),
        name,
        params: "row".to_string(),
        num_args: 0,
        trans_type: Some(0),
        streams: None,
    }
}

fn function_write(
    name: String,
    field: &str,
    slot: FunctionSlot,
    in_use: bool,
    rights: Rights,
) -> Result<FunctionWrite, ReadError> {
    let (stored, read) = match slot {
        FunctionSlot::Ours(fields, read) => (fields, Some(read)),
        FunctionSlot::Missing => (Vec::new(), None),
    };
    let Some(fields) = next_drop_fields(&stored, in_use, field) else {
        return Ok(FunctionWrite::Keep);
    };
    let transform = drop_function(name, &fields);
    match read {
        None if !rights.function_create => Err(ReadError::Forbidden(
            "creating a function needs the functions create permission".to_string(),
        )),
        Some(_) if !rights.function_update => Err(ReadError::Forbidden(
            "changing a function needs the functions update permission".to_string(),
        )),
        None => Ok(FunctionWrite::Create(transform)),
        Some(read) => Ok(FunctionWrite::Update(transform, read)),
    }
}

pub(super) async fn save_function(org: &str, write: FunctionWrite) -> Result<(), ReadError> {
    let (name, saved) = match write {
        FunctionWrite::Keep => return Ok(()),
        FunctionWrite::Create(transform) => (
            transform.name.clone(),
            crate::functions::save_function(org.to_string(), transform).await,
        ),
        FunctionWrite::Update(transform, read) => {
            let name = transform.name.clone();
            let check = UnchangedFunction { org, read: &read };
            let saved =
                crate::functions::update_function_checked(org, &name, transform, Some(&check))
                    .await;
            (name, saved)
        }
    };
    let response = saved.map_err(anyhow::Error::from)?;
    if response.status().is_success() {
        return Ok(());
    }
    let status = response.status();
    let body = axum::body::to_bytes(response.into_body(), 64 * 1024)
        .await
        .unwrap_or_default();
    let message = serde_json::from_slice::<serde_json::Value>(&body)
        .ok()
        .and_then(|v| v.get("message").and_then(|m| m.as_str()).map(String::from))
        .unwrap_or_else(|| String::from_utf8_lossy(&body).into_owned());
    let reason = format!("the function {name} was not saved: {message}");
    Err(if status == axum::http::StatusCode::CONFLICT {
        ReadError::Conflict(reason)
    } else {
        ReadError::Invalid(reason)
    })
}

enum Base {
    /// `draft` or `version`, and the text the edit is made on.
    Text(String, String),
    Blocked(String),
    Empty,
}

/// The caller's own open draft, else the latest published version; another user's draft blocks.
async fn base_of<C: sea_orm::ConnectionTrait>(
    conn: &C,
    org: &str,
    user: &str,
    config: &FleetConfig,
) -> Result<Base, ReadError> {
    if let Some(draft) = &config.draft_yaml {
        let by = config.draft_by.clone().unwrap_or_default();
        if by != user {
            return Ok(Base::Blocked(format!(
                "{by} has an open draft of this configuration; it is not overwritten"
            )));
        }
        return Ok(Base::Text("draft".to_string(), draft.clone()));
    }
    if config.latest_version == 0 {
        return Ok(Base::Empty);
    }
    let row = fleet_configs::get_version_with(conn, org, &config.id, config.latest_version).await?;
    Ok(row.map_or(Base::Empty, |row| {
        Base::Text("version".to_string(), row.yaml)
    }))
}

struct FleetEdit {
    base: String,
    text: String,
    token: DraftToken,
    /// The edited configuration, or why the snippet is the way instead.
    edited: Result<String, String>,
}

async fn fleet_edit(
    org: &str,
    user: &str,
    valid: &ValidTarget,
    id: &str,
    keys: &std::collections::BTreeMap<String, String>,
    choice: &FleetChoice,
) -> Result<FleetEdit, ReadError> {
    let target = &valid.target;
    let collector = collector_for(org, valid, id, keys).await?;
    let (processor, body) = collector.processor.ok_or_else(|| {
        ReadError::Invalid(
            collector
                .not_translatable
                .unwrap_or_else(|| "this rule has no collector processor".to_string()),
        )
    })?;
    let conn = get_orm_client_ro().await;
    let config = fleet_configs::get_with(conn, org, &choice.config_id)
        .await?
        .ok_or_else(|| {
            ReadError::NotFound(format!("configuration {} not found", choice.config_id))
        })?;
    let token = DraftToken {
        latest_version: config.latest_version,
        draft_at: config.draft_at,
    };
    let (base, text) = match base_of(conn, org, user, &config).await? {
        Base::Text(base, text) => (base, text),
        Base::Blocked(reason) => return Err(ReadError::Conflict(reason)),
        Base::Empty => {
            return Err(ReadError::Invalid(
                "the configuration has no published version to edit".to_string(),
            ));
        }
    };
    let header = config::get_config().grpc.stream_header_key.clone();
    let signal = signal_of(target.kind);
    let class = stream_targets(&text, org, &header, signal, &target.stream_name, &processor)
        .into_iter()
        .find(|t| t.pipeline == choice.pipeline)
        .map(|t| t.class);
    let refusal = match class {
        None => Some(format!(
            "pipeline {} does not send this data to OpenObserve",
            choice.pipeline
        )),
        Some(_) if is_branch(&choice.pipeline) => Some(format!(
            "pipeline {} belongs to another rule, which removes it when turned off",
            choice.pipeline
        )),
        Some(TargetClass::Shared) => Some(format!(
            "pipeline {} also exports elsewhere; a processor there would drop that data too",
            choice.pipeline
        )),
        Some(TargetClass::Unresolved) if !choice.confirm_unresolved => Some(format!(
            "pipeline {} names its stream through a variable; confirm that it sends to {}",
            choice.pipeline, target.stream_name
        )),
        _ => None,
    };
    let refusal = match refusal {
        None if target.kind == RuleKind::Aggregation => unmergeable_configs(conn, org)
            .await?
            .remove(&choice.config_id),
        None => {
            let rules = advisor_rules::list(conn, org).await?;
            merged_already(&rules, target.kind, &target.stream_name, &text)
        }
        refusal => refusal,
    };
    let edited = match refusal {
        Some(reason) => Err(reason),
        None => match add_change(
            &text,
            &choice.pipeline,
            id,
            (&processor, &body),
            &collector.branch,
        ) {
            Ok(edited) => checked(conn, org, edited).await?,
            Err(refused) => Err(refused.to_string()),
        },
    };
    Ok(FleetEdit {
        base,
        text,
        token,
        edited,
    })
}

/// The rule's processor in the pipeline, and the second pipeline an aggregation rule needs.
fn add_change(
    yaml: &str,
    pipeline: &str,
    rule_id: &str,
    (processor, body): (&str, &str),
    branch: &[(String, String)],
) -> Result<String, EditRefused> {
    let edited = add_processor(yaml, pipeline, processor, body)?;
    if branch.is_empty() {
        return Ok(edited);
    }
    add_branch(&edited, pipeline, processor, &branch_id(rule_id), branch)
}

/// A merge sends its metric by a second pipeline, which a drop in the first does not reach.
fn merged_already(
    rules: &[advisor_rules::Model],
    kind: RuleKind,
    stream: &str,
    yaml: &str,
) -> Option<String> {
    let merged = rules.iter().any(|rule| {
        rule.kind == RuleKind::Aggregation.as_str()
            && rule.stream_name == stream
            && carried(yaml, RuleKind::Aggregation, &rule.id) != Carried::Nothing
    });
    (kind == RuleKind::Stream && merged).then(|| {
        format!(
            "another rule merges labels of {stream} in this configuration; turn that rule off first"
        )
    })
}

/// Why a configuration's collectors cannot merge a counter; one that Fleet calls offline is gone or
/// replaced.
async fn unmergeable_configs<C: sea_orm::ConnectionTrait>(
    conn: &C,
    org: &str,
) -> Result<HashMap<String, String>, ReadError> {
    let collectors = list_collectors_with(conn, org, None, now_micros()).await?;
    Ok(merge_refusals(&collectors.items))
}

fn merge_refusals(collectors: &[Collector]) -> HashMap<String, String> {
    let mut seen = HashSet::new();
    let mut refusals = HashMap::new();
    for collector in collectors {
        let Some(config) = &collector.config else {
            continue;
        };
        if collector.status == CollectorStatus::Offline {
            continue;
        }
        if !seen.insert(config) {
            refusals.insert(config.clone(), MANY_COLLECTORS.to_string());
        } else if is_outdated(collector.version.as_deref(), MERGE_MIN_VERSION) {
            refusals.insert(
                config.clone(),
                format!(
                    "the collector {} runs version {}, which loses counts when it merges a counter; update it to {MERGE_MIN_VERSION} or later",
                    collector.name,
                    collector.version.as_deref().unwrap_or_default()
                ),
            );
        }
    }
    refusals
}

/// Fleet's own validation and the org's restricted components decide whether a draft is offered.
pub(super) async fn checked<C: sea_orm::ConnectionTrait>(
    conn: &C,
    org: &str,
    edited: String,
) -> Result<Result<String, String>, ReadError> {
    let restricted = get_settings_with(conn, org)
        .await
        .map_err(ReadError::Other)?
        .restricted_components;
    let issues = validate(&edited, &restricted);
    if has_errors(&issues) {
        let messages: Vec<String> = issues
            .values()
            .flatten()
            .filter(|issue| issue.severity == IssueSeverity::Error)
            .map(|issue| issue.text.clone())
            .collect();
        return Ok(Err(format!(
            "Fleet would refuse the edited configuration: {}",
            messages.join("; ")
        )));
    }
    Ok(Ok(edited))
}

async fn checked_target(
    org: &str,
    user: &str,
    id: &str,
    target: &RuleTarget,
) -> Result<ValidTarget, ReadError> {
    if !is_rule_id(id) {
        return Err(ReadError::Invalid(
            "the rule id is the one the preview gave".to_string(),
        ));
    }
    let valid = validate_target(org, target).map_err(ReadError::Invalid)?;
    require_readable(
        org,
        user,
        valid.target.stream_type,
        &valid.target.stream_name,
    )
    .await?;
    let schema = stream_schema(org, &valid).await?;
    condition_sql(&valid, &schema).await?;
    Ok(valid)
}

fn new_rule(
    valid: &ValidTarget,
    id: &str,
    path: RulePath,
    user: &str,
    with: impl FnOnce(&mut NewRule),
) -> Result<NewRule, ReadError> {
    let target = &valid.target;
    let mut rule = NewRule {
        id: id.to_string(),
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
        path: path.as_str().to_string(),
        state: PENDING.to_string(),
        reported_by_user: false,
        registered_by: user.to_string(),
        ..Default::default()
    };
    with(&mut rule);
    Ok(rule)
}

async fn add_pending(org: &str, rule: NewRule) -> Result<(), ReadError> {
    match advisor_rules::add(get_orm_client_rw().await, org, rule, now_micros()).await {
        Ok(_) => Ok(()),
        Err(InfraError::DbError(DbError::UniqueViolation)) => Err(ReadError::Conflict(
            "this rule is already tracked".to_string(),
        )),
        Err(e) => Err(e.into()),
    }
}

async fn confirm(org: &str, id: &str) -> Result<RuleView, ReadError> {
    advisor_rules::confirm(get_orm_client_rw().await, org, id, now_micros()).await?;
    rule_view(org, id).await
}

async fn rule_view(org: &str, id: &str) -> Result<RuleView, ReadError> {
    let rule = advisor_rules::get(get_orm_client_rw().await, org, id)
        .await?
        .ok_or_else(|| ReadError::NotFound(format!("rule {id} not found")))?;
    Ok(RuleView::from_rule(&rule))
}

/// A failed write leaves no rule behind; if this fails too the rule stays pending for removal.
async fn drop_pending(org: &str, id: &str) {
    if let Err(e) = advisor_rules::delete(get_orm_client_rw().await, org, id).await {
        log::error!("[telemetry_advisor] org={org} pending rule {id} was not removed: {e}");
    }
}

fn changed(config_id: &str) -> ReadError {
    ReadError::Conflict(format!(
        "configuration {config_id} changed since its diff was read; review the new diff"
    ))
}

pub(super) fn pipeline_error(e: crate::pipeline::db::PipelineError) -> ReadError {
    use crate::pipeline::db::PipelineError;
    match e {
        PipelineError::Modified(_) => ReadError::Conflict(
            "the pipeline changed while the Advisor was editing it; try again".to_string(),
        ),
        PipelineError::StreamInUse => {
            ReadError::Conflict("another pipeline now reads this stream; preview again".to_string())
        }
        other => ReadError::Other(anyhow::anyhow!(other.to_string())),
    }
}

/// What the newest published version after the rule's base carries, and the versions that carry it
/// whole.
async fn versions_carrying(
    org: &str,
    rule: &advisor_rules::Model,
    config_id: &str,
    kind: RuleKind,
) -> Result<(Carried, Vec<i64>), ReadError> {
    let conn = get_orm_client_ro().await;
    let base = rule.fleet_base_version.unwrap_or(0);
    let (mut newest, mut whole) = ((base, Carried::Nothing), Vec::new());
    for version in fleet_configs::list_versions_with(conn, org, config_id).await? {
        let version = version.version;
        if version <= base {
            continue;
        }
        let Some(row) = fleet_configs::get_version_with(conn, org, config_id, version).await?
        else {
            continue;
        };
        let state = carried(&row.yaml, kind, &rule.id);
        if version > newest.0 {
            newest = (version, state);
        }
        if state == Carried::Whole {
            whole.push(version);
        }
    }
    Ok((newest.1, whole))
}

/// The configuration's rollouts, each with the collectors that ran its version.
async fn rollouts_of(org: &str, config_id: &str) -> Result<Vec<FleetRollout>, ReadError> {
    let conn = get_orm_client_ro().await;
    let rows = fleet_rollouts::events_for_config_with(conn, org, config_id).await?;
    let ids: Vec<String> = rows.iter().map(|(id, ..)| id.clone()).collect();
    let mut ran = fleet_rollouts::ran_by_with(conn, org, &ids).await?;
    Ok(rows
        .into_iter()
        .map(|(id, fleet_id, version, status, events)| FleetRollout {
            ran_by: ran.remove(&id).unwrap_or_default(),
            fleet_id,
            version,
            status,
            delivered_at: delivered_at(&events),
        })
        .collect())
}

fn not_droppable() -> ReadError {
    ReadError::Invalid("the rule has no condition a pipeline can drop by".to_string())
}

pub(super) fn fleet_unavailable(allowed: bool) -> Option<String> {
    if ensure_enabled().is_err() {
        return Some("Fleet management is off for this deployment.".to_string());
    }
    (!allowed).then(|| "You lack the Fleet configurations permission.".to_string())
}

fn signal_of(kind: RuleKind) -> TargetSignal {
    match kind {
        RuleKind::Stream | RuleKind::Aggregation => TargetSignal::Metrics,
        RuleKind::Rows | RuleKind::Field => TargetSignal::Logs,
    }
}

fn class_name(class: TargetClass) -> &'static str {
    match class {
        TargetClass::Exclusive => "exclusive",
        TargetClass::Shared => "shared",
        TargetClass::Unresolved => "unresolved",
    }
}

#[cfg(test)]
mod tests {
    use config::meta::fleet::CollectorFleet;

    use super::*;

    fn collector(config: &str, version: Option<&str>, status: CollectorStatus) -> Collector {
        Collector {
            id: "id".into(),
            name: "edge".into(),
            hostname: None,
            os: None,
            arch: None,
            distribution: None,
            version: version.map(String::from),
            outdated: false,
            status,
            last_connected_from: None,
            fleet: CollectorFleet {
                id: "f".into(),
                name: None,
            },
            token_id: None,
            last_seen: 0,
            enrolled_at: 0,
            config: Some(config.into()),
            config_version: None,
            delivery: None,
            delivery_error: None,
        }
    }

    #[test]
    fn a_drop_is_refused_only_where_the_metric_is_merged() {
        let rule = advisor_rules::Model {
            id: "r1".into(),
            org: "acme".into(),
            stream_type: "metrics".into(),
            stream_name: "requests_total".into(),
            kind: "aggregation".into(),
            condition: None,
            field: None,
            target_hash: String::new(),
            path: "fleet".into(),
            fleet_config_id: None,
            fleet_base_version: None,
            fleet_pipeline: None,
            fleet_exporter: None,
            pipeline_id: None,
            state: "active".into(),
            reported_by_user: false,
            registered_by: None,
            registered_at: None,
            created_at: 0,
        };
        let rules = [rule];
        let merged =
            "service:\n  pipelines:\n    metrics/o2_advisor_r1:\n      receivers: [otlp]\n";
        let refusal = |kind, stream, yaml| merged_already(&rules, kind, stream, yaml).is_some();
        assert!(refusal(RuleKind::Stream, "requests_total", merged));
        assert!(!refusal(RuleKind::Stream, "requests_total", "service: {}"));
        assert!(!refusal(RuleKind::Stream, "errors_total", merged));
        assert!(!refusal(RuleKind::Aggregation, "requests_total", merged));
    }

    #[test]
    fn a_merge_needs_one_collector_of_a_version_that_sums_deltas() {
        use CollectorStatus::{Offline, Online};
        let refusals = merge_refusals(&[
            collector("old", Some("0.161.0"), Online),
            collector("first", Some("v0.162.0"), Online),
            collector("unknown", None, Online),
            collector("replaced", Some("0.143.0"), Offline),
            collector("replaced", Some("0.167.0"), Online),
            collector("shared", Some("0.167.0"), Online),
            collector("shared", Some("0.167.0"), Online),
        ]);
        let mut refused: Vec<&str> = refusals.keys().map(String::as_str).collect();
        refused.sort();
        assert_eq!(refused, ["old", "shared"]);
        assert!(
            refusals["old"].contains("edge runs version 0.161.0"),
            "{}",
            refusals["old"]
        );
        assert_eq!(refusals["shared"], MANY_COLLECTORS);
    }

    #[test]
    fn a_stream_taken_by_a_racing_create_asks_to_preview_again() {
        let error = pipeline_error(crate::pipeline::db::PipelineError::StreamInUse);
        assert!(
            matches!(&error, ReadError::Conflict(msg) if msg.contains("preview again")),
            "{error:?}"
        );
    }
}
