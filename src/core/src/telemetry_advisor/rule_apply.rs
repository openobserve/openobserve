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

use config::{
    meta::{
        alerts::ConditionList,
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
        service::ensure_enabled,
        settings::get_settings_with,
    },
    telemetry_advisor::{
        FleetFacts, FleetRollout, FleetState, RunningCollector, TargetClass, TargetSignal,
        add_processor, delivered_at, fleet_state, runs_processor, stream_targets, unified_diff,
    },
};

use super::{
    read::ReadError,
    rule_service::{PENDING_STALE_MICROS, collector_for, condition_sql, stream_schema},
    rules::{
        ADVISOR_PIPELINE_PREFIX, FleetConfigView, FleetDiffView, FleetEffectView, FleetTargetView,
        FleetTargetsQuery, FleetTargetsView, PipelinePlan, RuleView, advisor_condition,
        advisor_pipeline, advisor_pipeline_id, is_rule_id,
    },
    service::require_readable,
};

/// An apply is cut off well before its pending row turns stale, so no live write outlasts that row.
const APPLY_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(120);
const _: () = assert!(APPLY_TIMEOUT.as_secs() * 1_000_000 * 4 <= PENDING_STALE_MICROS as u64);

/// The caller's grants on the features the Advisor writes to, checked by the route.
#[derive(Clone, Copy, Debug, Default)]
pub struct Rights {
    pub fleet_read: bool,
    pub fleet_write: bool,
    pub pipeline_create: bool,
    pub pipeline_update: bool,
}

/// What the Advisor can write for the stream's `rows` rules: a new pipeline or its own.
pub enum PipelineSlot {
    Create,
    Extend(Box<Pipeline>),
    Blocked(String),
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
                configs.push(FleetConfigView {
                    config_id: config.id.clone(),
                    description: config.description.clone(),
                    latest_version: config.latest_version,
                    base,
                    blocked: None,
                    targets,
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
    let params = StreamParams::new(org, stream, StreamType::Logs);
    let pipelines = infra::pipeline::get_by_stream(&params)
        .await
        .map_err(anyhow::Error::from)?;
    let Some(pipeline) = pipelines.into_iter().find(Pipeline::is_user) else {
        return Ok(PipelineSlot::Create);
    };
    let ours = !advisor_rules::list_by_pipeline(get_orm_client_ro().await, org, &pipeline.id)
        .await?
        .is_empty();
    if ours && !pipeline.enabled {
        return Ok(PipelineSlot::Blocked(format!(
            "the Advisor's pipeline {} is paused; resume it in Pipelines, or add the condition by hand",
            pipeline.name
        )));
    }
    if ours && advisor_condition(&pipeline, org, stream).is_some() {
        return Ok(PipelineSlot::Extend(Box::new(pipeline)));
    }
    Ok(PipelineSlot::Blocked(if ours {
        format!(
            "the Advisor's pipeline {} was changed by hand, so the Advisor no longer edits it",
            pipeline.name
        )
    } else {
        format!(
            "the stream already has the pipeline {}; add the condition to it by hand",
            pipeline.name
        )
    }))
}

/// What a plan shows the user before they choose the pipeline path.
pub fn plan_of(slot: &PipelineSlot, stream: &str) -> (Option<PipelinePlan>, Option<String>) {
    match slot {
        PipelineSlot::Create => (
            Some(PipelinePlan {
                action: "create".to_string(),
                pipeline_id: None,
                pipeline_name: format!("{ADVISOR_PIPELINE_PREFIX}{stream}"),
            }),
            None,
        ),
        PipelineSlot::Extend(p) => (
            Some(PipelinePlan {
                action: "extend".to_string(),
                pipeline_id: Some(p.id.clone()),
                pipeline_name: p.name.clone(),
            }),
            None,
        ),
        PipelineSlot::Blocked(reason) => (None, Some(reason.clone())),
    }
}

/// Confirms a pending pipeline rule whose write landed after its apply gave up; whether it did.
/// A Fleet rule is confirmed in its draft's transaction, so a pending one never landed.
pub async fn confirm_if_landed(
    org: &str,
    rule: &advisor_rules::Model,
    valid: &ValidTarget,
) -> Result<bool, ReadError> {
    let Some(id) = &rule.pipeline_id else {
        return Ok(false);
    };
    let params = StreamParams::new(org, &rule.stream_name, StreamType::Logs);
    let stored = infra::pipeline::get_by_stream(&params)
        .await
        .map_err(anyhow::Error::from)?
        .into_iter()
        .find(|p| &p.id == id)
        .and_then(|p| advisor_condition(&p, org, &rule.stream_name));
    let landed = match (advisor_pipeline_condition(None, valid), stored) {
        (Some(ConditionList::AndNode { and: wanted }), Some(ConditionList::AndNode { and })) => {
            wanted.iter().all(|w| and.contains(w))
        }
        _ => false,
    };
    if landed {
        confirm(org, &rule.id).await?;
    }
    Ok(landed)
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
    let processor = processor_id(kind, &rule.id);
    let versions_carrying = versions_carrying(org, rule, &config_id, &processor).await?;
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
        draft_carries: config
            .draft_yaml
            .as_deref()
            .is_some_and(|d| runs_processor(d, &processor)),
        versions_carrying,
        rollouts: rollouts_of(org, &config_id).await?,
        running,
    };
    let (state, version, started_at) = match fleet_state(&facts) {
        FleetState::DraftInFleet => ("draft_in_fleet", None, None),
        FleetState::DraftDiscarded => ("draft_discarded", None, None),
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
    if valid.target.kind != RuleKind::Rows {
        return Err(ReadError::Invalid(
            "the Advisor writes a pipeline for rows rules only; a field is dropped with del(.field) by hand"
                .to_string(),
        ));
    }
    match pipeline_slot(org, valid).await? {
        PipelineSlot::Blocked(reason) => Err(ReadError::Invalid(reason)),
        PipelineSlot::Create => {
            if !rights.pipeline_create {
                return Err(ReadError::Forbidden(
                    "creating a pipeline needs the pipelines create permission".to_string(),
                ));
            }
            let pipeline_id = advisor_pipeline_id(org, stream);
            let rule = new_rule(valid, id, RulePath::Pipeline, user, |rule| {
                rule.pipeline_id = Some(pipeline_id.clone());
            })?;
            let condition = advisor_pipeline_condition(None, valid).ok_or_else(not_droppable)?;
            add_pending(org, rule).await?;
            let mut pipeline = advisor_pipeline(&pipeline_id, org, stream, condition);
            // The id repeats after a delete, so a fresh version keeps a stale extension from
            // matching.
            pipeline.version = i32::try_from(rand::random::<u32>() >> 2).unwrap_or_default();
            match crate::pipeline::create_user_pipeline(pipeline).await {
                Ok(()) => confirm(org, id).await,
                Err(e) => {
                    drop_pending(org, id).await;
                    Err(pipeline_error(e))
                }
            }
        }
        PipelineSlot::Extend(mut pipeline) => {
            if !rights.pipeline_update {
                return Err(ReadError::Forbidden(
                    "changing a pipeline needs the pipelines update permission".to_string(),
                ));
            }
            let existing = advisor_condition(&pipeline, org, stream);
            let rule = new_rule(valid, id, RulePath::Pipeline, user, |rule| {
                rule.pipeline_id = Some(pipeline.id.clone());
            })?;
            let condition =
                advisor_pipeline_condition(existing.as_ref(), valid).ok_or_else(not_droppable)?;
            add_pending(org, rule).await?;
            if let Some(node) = pipeline.nodes.get_mut(1) {
                node.data = config::meta::pipeline::components::NodeData::Condition(
                    config::meta::pipeline::components::ConditionParams::V1 {
                        conditions: condition,
                    },
                );
            }
            match crate::pipeline::update_user_pipeline(org, *pipeline).await {
                Ok(()) => confirm(org, id).await,
                Err(e) => {
                    drop_pending(org, id).await;
                    Err(pipeline_error(e))
                }
            }
        }
    }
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
    let edited = match refusal {
        Some(reason) => Err(reason),
        None => match add_processor(&text, &choice.pipeline, &processor, &body) {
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

/// Fleet's own validation and the org's restricted components decide whether a draft is offered.
async fn checked<C: sea_orm::ConnectionTrait>(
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
            .filter(|issue| issue.severity == config::meta::fleet::IssueSeverity::Error)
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
        field: target.field.clone(),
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

fn pipeline_error(e: crate::pipeline::db::PipelineError) -> ReadError {
    use crate::pipeline::db::PipelineError;
    match e {
        PipelineError::Modified(_) => ReadError::Conflict(
            "the pipeline changed while the Advisor was editing it; preview again".to_string(),
        ),
        PipelineError::StreamInUse => {
            ReadError::Conflict("another pipeline now reads this stream; preview again".to_string())
        }
        other => ReadError::Other(anyhow::anyhow!(other.to_string())),
    }
}

/// Published versions after the rule's base that run its processor.
async fn versions_carrying(
    org: &str,
    rule: &advisor_rules::Model,
    config_id: &str,
    processor: &str,
) -> Result<Vec<i64>, ReadError> {
    let conn = get_orm_client_ro().await;
    let base = rule.fleet_base_version.unwrap_or(0);
    let mut carrying = Vec::new();
    for version in fleet_configs::list_versions_with(conn, org, config_id).await? {
        if version.version <= base {
            continue;
        }
        if let Some(row) =
            fleet_configs::get_version_with(conn, org, config_id, version.version).await?
            && runs_processor(&row.yaml, processor)
        {
            carrying.push(version.version);
        }
    }
    Ok(carrying)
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

fn fleet_unavailable(allowed: bool) -> Option<String> {
    if ensure_enabled().is_err() {
        return Some("Fleet management is off for this deployment.".to_string());
    }
    (!allowed).then(|| "You lack the Fleet configurations permission.".to_string())
}

fn signal_of(kind: RuleKind) -> TargetSignal {
    match kind {
        RuleKind::Stream => TargetSignal::Metrics,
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
    use super::*;

    #[test]
    fn a_stream_taken_by_a_racing_create_asks_to_preview_again() {
        let error = pipeline_error(crate::pipeline::db::PipelineError::StreamInUse);
        assert!(
            matches!(&error, ReadError::Conflict(msg) if msg.contains("preview again")),
            "{error:?}"
        );
    }
}
