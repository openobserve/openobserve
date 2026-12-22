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

//! Turning a rule off: the Advisor takes back the change it wrote to its pipeline or to Fleet.

use config::{
    meta::{
        fleet::PublishRequest,
        telemetry_advisor_rules::{
            RuleKind, RulePath, RuleTarget, describe, processor_id, validate_target,
        },
    },
    utils::time::now_micros,
};
use infra::{
    db::get_orm_client_rw,
    table::{advisor_rules::Model as Rule, fleet_configs},
};
use o2_enterprise::enterprise::{
    fleet::{configs::publish, service::FleetError},
    telemetry_advisor::{branch_components, runs_processor},
};
use serde_yaml::Value;

use super::{
    read::ReadError,
    rule_apply::{
        FunctionWrite, Rights, checked, drop_function, fleet_unavailable, function_shared,
        pipeline_error, save_function, stored_function, user_pipeline, write_pipeline,
    },
    rule_service::target_of,
    rules::{
        AdvisorShape, PipelineRemoval, PipelineUndo, StopView, advisor_function_name, pipeline_undo,
    },
};

/// Fleet caps a version message; a long condition is cut well below that.
const MAX_CONDITION_CHARS: usize = 500;

/// What turning a rule off does to its Fleet configuration.
#[derive(Debug, PartialEq)]
enum FleetUndo {
    /// Neither the latest version nor the draft carries the rule.
    Nothing,
    Refused(String),
    SaveDraft(String),
    Publish(String),
}

/// Takes back what the Advisor wrote for `rule`; a rule applied by hand is not touched.
pub(super) async fn undo(
    org: &str,
    user: &str,
    rule: &Rule,
    rights: Rights,
) -> Result<StopView, ReadError> {
    let path: RulePath = rule.path.parse().map_err(|e: String| anyhow::anyhow!(e))?;
    match path {
        RulePath::CollectorManual | RulePath::PipelineManual => Ok(StopView::RecordOnly),
        RulePath::Pipeline => undo_pipeline(org, &target_of(rule)?, rights).await,
        RulePath::Fleet => undo_fleet(org, user, rule, rights).await,
    }
}

/// A function that could not be deleted stays unused, and the next field rule resets it.
async fn undo_pipeline(
    org: &str,
    target: &RuleTarget,
    rights: Rights,
) -> Result<StopView, ReadError> {
    let valid = validate_target(org, target).map_err(ReadError::Invalid)?;
    let stream = target.stream_name.as_str();
    let name = advisor_function_name(org, stream);
    let function = match target.kind {
        RuleKind::Field => stored_function(org, &name).await?,
        RuleKind::Rows | RuleKind::Stream | RuleKind::Aggregation => None,
    };
    let stored = user_pipeline(org, stream).await?;
    let removal = match pipeline_undo(stored, function.as_ref(), org, &valid) {
        PipelineUndo::Nothing => return Ok(StopView::RecordOnly),
        PipelineUndo::Refused(reason) => return Err(ReadError::Conflict(reason)),
        PipelineUndo::Remove(removal) => *removal,
    };
    let by_hand = "remove the field from it by hand, then turn the rule off again";
    if removal.fields.is_some()
        && let Some(reason) = function_shared(org, stream, by_hand).await
    {
        return Err(ReadError::Conflict(reason));
    }
    if let Some(lacking) = lacking_right(&removal, rights) {
        return Err(ReadError::Forbidden(lacking.to_string()));
    }
    let PipelineRemoval {
        pipeline,
        before,
        after,
        fields,
    } = removal;
    let pipeline_id = pipeline.id.clone();
    if after == AdvisorShape::default() {
        crate::pipeline::delete_user_pipeline(org, &pipeline_id)
            .await
            .map_err(pipeline_error)?;
    } else {
        write_pipeline(org, stream, &pipeline_id, Some(pipeline), &before, &after).await?;
    }
    match (fields, function) {
        (Some(left), Some(read)) if !left.is_empty() => {
            let write = FunctionWrite::Update(drop_function(name, &left), read.function);
            save_function(org, write).await?;
        }
        (Some(_), _) => {
            if let Err(e) = crate::functions::delete_function(org, &name).await {
                log::warn!("[telemetry_advisor] the unused function {org}/{name} stays: {e:?}");
            }
        }
        (None, _) => {}
    }
    Ok(StopView::PipelineChanged)
}

/// Publishing reaches no collector: the user rolls the new version out in Fleet.
async fn undo_fleet(
    org: &str,
    user: &str,
    rule: &Rule,
    rights: Rights,
) -> Result<StopView, ReadError> {
    let Some(config_id) = &rule.fleet_config_id else {
        return Ok(StopView::RecordOnly);
    };
    let conn = get_orm_client_rw().await;
    let Some(config) = fleet_configs::get_with(conn, org, config_id).await? else {
        return Ok(StopView::RecordOnly);
    };
    let latest = config.latest_version;
    let published = fleet_configs::get_version_with(conn, org, config_id, latest)
        .await?
        .map(|version| version.yaml);
    let draft = config
        .draft_yaml
        .as_deref()
        .map(|yaml| (yaml, config.draft_by.as_deref().unwrap_or_default()));
    let target = target_of(rule)?;
    let components = components_of(target.kind, &rule.id);
    let config_id = config_id.clone();
    match fleet_undo(published.as_deref(), draft, user, &components) {
        FleetUndo::Nothing => Ok(StopView::RecordOnly),
        FleetUndo::Refused(reason) => Err(ReadError::Conflict(reason)),
        FleetUndo::SaveDraft(yaml) => {
            if let Some(reason) = fleet_unavailable(rights.fleet_write) {
                return Err(ReadError::Forbidden(reason));
            }
            let now = now_micros();
            let read_at = config.draft_at;
            let saved = fleet_configs::save_draft_if_with(
                conn, org, &config_id, &yaml, user, now, latest, read_at,
            )
            .await?;
            if saved == 0 {
                return Err(moved(&config_id));
            }
            Ok(StopView::DraftChanged { config_id })
        }
        FleetUndo::Publish(yaml) => {
            if let Some(reason) = fleet_unavailable(rights.fleet_publish) {
                return Err(ReadError::Forbidden(reason));
            }
            let request = PublishRequest {
                yaml: checked(conn, org, yaml)
                    .await?
                    .map_err(ReadError::Invalid)?,
                message: version_message(&target),
            };
            let published = publish(org, user, &config_id, request).await.map_err(|e| {
                match e.downcast_ref::<FleetError>() {
                    Some(FleetError::Conflict(_)) => moved(&config_id),
                    _ => ReadError::from(e),
                }
            })?;
            Ok(StopView::VersionPublished {
                config_id,
                version: published.version,
            })
        }
    }
}

fn moved(config_id: &str) -> ReadError {
    ReadError::Conflict(format!(
        "configuration {config_id} changed while the Advisor was editing it; try again"
    ))
}

fn lacking_right(removal: &PipelineRemoval, rights: Rights) -> Option<&'static str> {
    let deletes = removal.after == AdvisorShape::default();
    if deletes && !rights.pipeline_delete {
        return Some("deleting the Advisor's pipeline needs the pipelines delete permission");
    }
    if !deletes && removal.after != removal.before && !rights.pipeline_update {
        return Some("changing a pipeline needs the pipelines update permission");
    }
    match &removal.fields {
        Some(left) if left.is_empty() && !rights.function_delete => {
            Some("deleting a function needs the functions delete permission")
        }
        Some(left) if !left.is_empty() && !rights.function_update => {
            Some("changing a function needs the functions update permission")
        }
        _ => None,
    }
}

/// Everything the rule put into a configuration, its processor first.
fn components_of(kind: RuleKind, rule_id: &str) -> Vec<String> {
    let mut components = vec![processor_id(kind, rule_id)];
    if kind == RuleKind::Aggregation {
        components.extend(branch_components(rule_id));
    }
    components
}

/// Publishing clears the open draft, so a draft with other changes is never published over.
fn fleet_undo(
    published: Option<&str>,
    draft: Option<(&str, &str)>,
    user: &str,
    components: &[String],
) -> FleetUndo {
    let edited = |yaml: &str, save: fn(String) -> FleetUndo| {
        remove_components(yaml, components)
            .and_then(|after| match stranded(yaml, &after) {
                Some(id) => Err(format!(
                    "{} also runs {id}, which would stop with this rule; move {id} to another pipeline in Fleet, then turn the rule off again",
                    components.get(1).unwrap_or(&components[0])
                )),
                None => Ok(after),
            })
            .map_or_else(FleetUndo::Refused, save)
    };
    let runs = |yaml: &str| components.iter().any(|id| runs_processor(yaml, id));
    let holds = |yaml: &str| components.iter().any(|id| yaml.contains(id.as_str()));
    let draft = draft.filter(|(yaml, _)| Some(*yaml) != published);
    if let Some(yaml) = published.filter(|yaml| runs(yaml)) {
        return match draft {
            Some((_, by)) => FleetUndo::Refused(format!(
                "{by} has an open draft of the configuration; publish it or take its changes back in Fleet, then turn the rule off again"
            )),
            None => edited(yaml, FleetUndo::Publish),
        };
    }
    match draft {
        Some((yaml, by)) if holds(yaml) && by == user => edited(yaml, FleetUndo::SaveDraft),
        Some((yaml, by)) if holds(yaml) => FleetUndo::Refused(format!(
            "the rule is in an open draft of {by}; ask them to remove it, then turn the rule off again"
        )),
        _ => FleetUndo::Nothing,
    }
}

fn version_message(target: &RuleTarget) -> String {
    let stream = &target.stream_name;
    if target.kind == RuleKind::Aggregation {
        let labels = target.labels.join(", ");
        let cut: String = labels.chars().take(MAX_CONDITION_CHARS).collect();
        return format!(
            "Telemetry Advisor rule turned off, to stop merging labels of {stream}: {cut}"
        );
    }
    let what = match (&target.condition, &target.field) {
        (Some(condition), _) => {
            let text = describe(condition);
            let cut: String = text.chars().take(MAX_CONDITION_CHARS).collect();
            format!("rows of {stream} where {cut}")
        }
        (None, Some(field)) => format!("the field {field} of {stream}"),
        (None, None) => format!("the stream {stream}"),
    };
    format!("Telemetry Advisor rule turned off, to stop dropping {what}")
}

/// A processor that ran before the edit, is still defined after it, and no longer runs.
fn stranded(before: &str, after: &str) -> Option<String> {
    let root: Value = serde_yaml::from_str(after).ok()?;
    let defined = root.get("processors")?.as_mapping()?;
    defined
        .keys()
        .filter_map(Value::as_str)
        .find(|id| runs_processor(before, id) && !runs_processor(after, id))
        .map(str::to_string)
}

/// The text without the rule's components; else what to do by hand.
fn remove_components(yaml: &str, components: &[String]) -> Result<String, String> {
    components
        .iter()
        .try_fold(yaml.to_string(), |text, id| remove_component(&text, id))
        .map_err(|why| {
            let what = match components {
                [processor] => format!("the processor {processor}"),
                all => all.join(", "),
            };
            format!("{why}; remove {what} from it in Fleet by hand, then turn the rule off again")
        })
}

/// Takes the processor or pipeline `id` out of the text, so comments and layout stay.
/// The line edit may be loose, as its result must parse to exactly the configuration without `id`.
fn remove_component(yaml: &str, id: &str) -> Result<String, String> {
    let root: Value =
        serde_yaml::from_str(yaml).map_err(|e| format!("the configuration does not parse: {e}"))?;
    let lines: Vec<&str> = yaml.lines().collect();
    let mut kept: Vec<Option<String>> = lines.iter().map(|l| Some(l.to_string())).collect();
    for (i, line) in lines.iter().enumerate() {
        let code = code_of(line);
        if is_key(code, id) {
            kept[i..block_end(&lines, i)].fill(None);
        } else if code.strip_prefix("- ").is_some_and(|v| unquoted(v) == id) {
            kept[i] = None;
        } else if code.starts_with("processors:") && code.contains(id) {
            kept[i] = without_item(line, id);
        }
    }
    for (i, line) in lines.iter().enumerate() {
        let mut children = (i + 1..block_end(&lines, i)).filter(|&c| !code_of(lines[c]).is_empty());
        let emptied = code_of(line) == "processors:"
            && children.clone().next().is_some()
            && children.all(|c| kept[c].is_none());
        if emptied {
            kept[i] = None;
        }
    }
    let mut edited = kept.into_iter().flatten().collect::<Vec<_>>().join("\n");
    if yaml.ends_with('\n') {
        edited.push('\n');
    }
    match serde_yaml::from_str::<Value>(&edited) {
        Ok(actual) if actual == without_component(root, id) => Ok(edited),
        _ => Err("the Advisor cannot edit this configuration".to_string()),
    }
}

/// The configuration without the component; a `processors` key it leaves empty goes too.
fn without_component(mut root: Value, id: &str) -> Value {
    if let Some(top) = root.as_mapping_mut()
        && let Some(defined) = top.get_mut("processors").and_then(Value::as_mapping_mut)
        && defined.remove(id).is_some()
        && defined.is_empty()
    {
        top.remove("processors");
    }
    let mut pipelines = root
        .get_mut("service")
        .and_then(|s| s.get_mut("pipelines"))
        .and_then(Value::as_mapping_mut);
    if let Some(pipelines) = pipelines.as_deref_mut() {
        pipelines.remove(id);
    }
    for (_, pipeline) in pipelines.into_iter().flatten() {
        let Some(pipeline) = pipeline.as_mapping_mut() else {
            continue;
        };
        if let Some(list) = pipeline
            .get_mut("processors")
            .and_then(Value::as_sequence_mut)
        {
            let before = list.len();
            list.retain(|p| p.as_str() != Some(id));
            if list.is_empty() && before > 0 {
                pipeline.remove("processors");
            }
        }
    }
    root
}

/// A one-line `processors: [a, b]` without `id`; `None` when nothing else is in it.
fn without_item(line: &str, id: &str) -> Option<String> {
    let (Some(open), Some(close)) = (line.find('['), line.rfind(']')) else {
        return Some(line.to_string());
    };
    let items: Vec<&str> = line[open + 1..close]
        .split(',')
        .map(str::trim)
        .filter(|item| !item.is_empty() && unquoted(item) != id)
        .collect();
    (!items.is_empty()).then(|| format!("{}{}{}", &line[..=open], items.join(", "), &line[close..]))
}

/// The end of the block under line `at`; list items may sit at their key's own indent.
fn block_end(lines: &[&str], at: usize) -> usize {
    let own = indent(lines[at]);
    let mut end = at + 1;
    for (i, line) in lines.iter().enumerate().skip(at + 1) {
        let code = code_of(line);
        if code.is_empty() {
            continue;
        }
        if indent(line) < own || (indent(line) == own && !code.starts_with("- ")) {
            break;
        }
        end = i + 1;
    }
    end
}

fn is_key(code: &str, id: &str) -> bool {
    code.split_once(": ")
        .map(|(key, _)| key)
        .or_else(|| code.strip_suffix(':'))
        .is_some_and(|key| unquoted(key) == id)
}

/// The line without its indent and comment.
fn code_of(line: &str) -> &str {
    let text = line.trim();
    if text.starts_with('#') {
        return "";
    }
    text.split(" #").next().unwrap_or_default().trim_end()
}

fn unquoted(text: &str) -> &str {
    text.trim().trim_matches(['"', '\''])
}

fn indent(line: &str) -> usize {
    line.len() - line.trim_start_matches(' ').len()
}

#[cfg(test)]
mod tests {
    use config::meta::{
        alerts::{
            ConditionGroup, ConditionItem, ConditionItemCondition, LogicalOperator, Operator,
        },
        stream::StreamType,
        telemetry_advisor_rules::advisor_pipeline_condition,
    };
    use o2_enterprise::enterprise::telemetry_advisor::{add_branch, add_processor, branch_id};

    use super::{
        super::rules::{advisor_pipeline, advisor_pipeline_id, advisor_shape, drop_fields_of},
        *,
    };

    const RULE: &str = "filter/o2_advisor_r1";
    const OTHER: &str = "transform/o2_advisor_r2";
    const BODY: &str =
        "error_mode: ignore\nlogs:\n  log_record:\n    - 'attributes[\"level\"] == \"debug\"'\n";
    const CONFIG: &str = r#"# edge collectors
receivers:
  otlp:
    protocols:
      grpc: {}
processors:
  memory_limiter:
    limit_mib: 512
  batch: {}   # defaults
exporters:
  otlphttp/app:
    endpoint: https://o2.example.com/api/acme
service:
  pipelines:
    logs/app:
      receivers: [otlp]
      processors:
        - memory_limiter
        - batch
      exporters: [otlphttp/app]
    logs/audit:
      receivers: [otlp]
      processors: [memory_limiter, batch]   # keep the order
      exporters: [otlphttp/app]
"#;
    const NO_PROCESSORS: &str = r#"receivers:
  otlp: {}
exporters:
  otlphttp/app: {}
service:
  pipelines:
    logs/app:
      receivers: [otlp]
      exporters: [otlphttp/app]
"#;

    fn with(yaml: &str, pipeline: &str, id: &str) -> String {
        add_processor(yaml, pipeline, id, BODY).unwrap()
    }

    fn level(value: &str) -> ConditionGroup {
        ConditionGroup {
            filter_type: "group".into(),
            logical_operator: LogicalOperator::And,
            conditions: vec![ConditionItem::Condition(ConditionItemCondition {
                column: "level".into(),
                operator: Operator::EqualTo,
                value: value.into(),
                ignore_case: None,
                case_insensitive: None,
                logical_operator: LogicalOperator::And,
            })],
        }
    }

    fn target(condition: Option<ConditionGroup>, field: Option<&str>) -> RuleTarget {
        RuleTarget {
            kind: if field.is_some() {
                RuleKind::Field
            } else {
                RuleKind::Rows
            },
            stream_type: StreamType::Logs,
            stream_name: "app".into(),
            condition,
            field: field.map(String::from),
            labels: Vec::new(),
            window_secs: None,
        }
    }

    #[test]
    fn removing_a_processor_gives_back_the_text_it_was_added_to() {
        for (yaml, pipeline) in [
            (CONFIG, "logs/app"),
            (CONFIG, "logs/audit"),
            (NO_PROCESSORS, "logs/app"),
        ] {
            let added = with(yaml, pipeline, RULE);
            assert_eq!(remove_component(&added, RULE).unwrap(), yaml, "{pipeline}");
        }
    }

    /// `yaml` with the merge rule `id`: a filter in `pipeline`, and the second pipeline.
    fn merging(yaml: &str, pipeline: &str, id: &str) -> String {
        let components = components_of(RuleKind::Aggregation, id);
        let branch: Vec<_> = components[2..]
            .iter()
            .map(|c| (c.clone(), format!("x: {c}\n")))
            .collect();
        let edited = with(yaml, pipeline, &components[0]);
        add_branch(&edited, pipeline, &components[0], &branch_id(id), &branch).unwrap()
    }

    #[test]
    fn turning_a_merge_off_takes_its_pipeline_back_and_leaves_another_merge() {
        let undo = |yaml: &str, id: &str| {
            remove_components(yaml, &components_of(RuleKind::Aggregation, id)).unwrap()
        };
        for (yaml, pipeline) in [
            (CONFIG, "logs/app"),
            (CONFIG, "logs/audit"),
            (NO_PROCESSORS, "logs/app"),
        ] {
            let one = merging(yaml, pipeline, "r1");
            assert_eq!(undo(&one, "r1"), yaml, "{pipeline}");
            let both = merging(&one, pipeline, "r2");
            assert_eq!(undo(&both, "r2"), one);
            assert_eq!(undo(&both, "r1"), merging(yaml, pipeline, "r2"));
        }
    }

    #[test]
    fn a_merge_whose_filter_was_removed_by_hand_still_loses_its_pipeline() {
        let components = components_of(RuleKind::Aggregation, "r1");
        let left = remove_component(&merging(CONFIG, "logs/app", "r1"), &components[0]).unwrap();
        assert_eq!(
            fleet_undo(Some(&left), None, "me", &components),
            FleetUndo::Publish(CONFIG.to_string())
        );
    }

    #[test]
    fn a_merge_stays_while_its_pipeline_runs_a_processor_nothing_else_runs() {
        let components = components_of(RuleKind::Aggregation, "r1");
        let merged = merging(CONFIG, "logs/app", "r1");
        let undo = |yaml: &str| fleet_undo(Some(yaml), None, "me", &components);

        let only_there = with(&merged, &branch_id("r1"), OTHER);
        let FleetUndo::Refused(reason) = undo(&only_there) else {
            panic!("the other rule would stop without a word");
        };
        assert!(reason.contains(OTHER) && reason.contains(&branch_id("r1")));

        let in_both = merging(&with(CONFIG, "logs/app", OTHER), "logs/app", "r1");
        assert_eq!(
            undo(&in_both),
            FleetUndo::Publish(with(CONFIG, "logs/app", OTHER))
        );
    }

    #[test]
    fn removing_a_processor_leaves_the_rules_beside_it() {
        for pipeline in ["logs/app", "logs/audit"] {
            let first = with(CONFIG, pipeline, RULE);
            let both = with(&first, pipeline, OTHER);
            assert_eq!(
                remove_component(&both, RULE).unwrap(),
                with(CONFIG, pipeline, OTHER)
            );
            assert_eq!(remove_component(&both, OTHER).unwrap(), first);
        }
    }

    #[test]
    fn a_processor_the_user_copied_into_another_pipeline_goes_from_both() {
        let added = with(CONFIG, "logs/app", RULE);
        let copied = added.replace(
            "processors: [memory_limiter, batch]",
            &format!("processors: [memory_limiter, \"{RULE}\", batch]"),
        );
        assert_ne!(added, copied);
        assert_eq!(remove_component(&copied, RULE).unwrap(), CONFIG);
    }

    #[test]
    fn a_list_at_its_keys_own_indent_is_edited() {
        let yaml = format!(
            "processors:\n  {RULE}:\n    logs: {{}}\nservice:\n  pipelines:\n    logs:\n      processors:\n      - {RULE}\n      receivers:\n      - otlp\n"
        );
        assert_eq!(
            remove_component(&yaml, RULE).unwrap(),
            "service:\n  pipelines:\n    logs:\n      receivers:\n      - otlp\n"
        );
    }

    #[test]
    fn a_layout_the_edit_cannot_follow_is_left_to_the_user() {
        let split = with(CONFIG, "logs/audit", RULE).replace(
            &format!("[memory_limiter, {RULE}, batch]"),
            &format!("[memory_limiter,\n        {RULE}, batch]"),
        );
        assert!(runs_processor(&split, RULE));
        for yaml in [
            split.as_str(),
            "a: [",
            &format!("processors: {{{RULE}: {{}}}}"),
        ] {
            let reason = remove_components(yaml, &[RULE.to_string()]).unwrap_err();
            assert!(
                reason.contains(&format!("the processor {RULE} ")),
                "{reason}"
            );
            assert!(reason.contains("in Fleet by hand"), "{reason}");
        }
    }

    #[test]
    fn a_published_rule_gets_a_new_version_unless_a_draft_is_open() {
        let carrying = with(CONFIG, "logs/app", RULE);
        let undo = |published, draft| fleet_undo(published, draft, "me", &[RULE.to_string()]);
        assert_eq!(
            undo(Some(&carrying), None),
            FleetUndo::Publish(CONFIG.to_string())
        );
        assert_eq!(
            undo(Some(&carrying), Some((&carrying, "you"))),
            FleetUndo::Publish(CONFIG.to_string()),
            "a draft equal to the version holds no work"
        );
        for by in ["me", "you"] {
            let FleetUndo::Refused(reason) = undo(Some(&carrying), Some((CONFIG, by))) else {
                panic!("published over a draft of {by}");
            };
            assert!(reason.contains("open draft"), "{reason}");
        }
    }

    #[test]
    fn an_unpublished_rule_leaves_only_the_callers_own_draft() {
        let carrying = with(CONFIG, "logs/app", RULE);
        let undo = |published, draft| fleet_undo(published, draft, "me", &[RULE.to_string()]);
        for published in [Some(CONFIG), None] {
            assert_eq!(
                undo(published, Some((&carrying, "me"))),
                FleetUndo::SaveDraft(CONFIG.to_string())
            );
            assert!(matches!(
                undo(published, Some((&carrying, "you"))),
                FleetUndo::Refused(_)
            ));
        }
        assert_eq!(undo(Some(CONFIG), None), FleetUndo::Nothing);
        assert_eq!(
            undo(Some(CONFIG), Some((NO_PROCESSORS, "you"))),
            FleetUndo::Nothing
        );
    }

    #[test]
    fn the_version_message_says_what_is_no_longer_dropped() {
        let field = target(None, Some("host"));
        assert_eq!(
            version_message(&field),
            "Telemetry Advisor rule turned off, to stop dropping the field host of app"
        );
        let merge = RuleTarget {
            kind: RuleKind::Aggregation,
            labels: vec!["node".into(), "pod".into()],
            ..target(None, None)
        };
        assert_eq!(
            version_message(&merge),
            "Telemetry Advisor rule turned off, to stop merging labels of app: node, pod"
        );
        let long = target(Some(level(&"x".repeat(2_000))), None);
        let message = version_message(&long);
        assert!(
            message.contains("rows of app where level = 'xxx"),
            "{message}"
        );
        assert!(message.chars().count() < 1_024, "Fleet's limit");
    }

    #[test]
    fn each_change_needs_its_own_right() {
        let shape = |function: bool| AdvisorShape {
            condition: None,
            function: function.then(|| "f".to_string()),
        };
        let removal = |after: AdvisorShape, fields: &[&str]| PipelineRemoval {
            pipeline: advisor_pipeline("p", "acme", "app", &shape(true)),
            before: shape(true),
            after,
            fields: Some(fields.iter().map(|f| f.to_string()).collect()),
        };
        let none = Rights::default();
        let last = removal(shape(false), &[]);
        assert!(
            lacking_right(&last, none)
                .unwrap()
                .contains("pipelines delete")
        );
        let pipelines = Rights {
            pipeline_delete: true,
            ..none
        };
        assert!(
            lacking_right(&last, pipelines)
                .unwrap()
                .contains("functions delete")
        );
        let both = Rights {
            function_delete: true,
            ..pipelines
        };
        assert_eq!(lacking_right(&last, both), None);
        let others_left = removal(shape(true), &["host"]);
        assert!(
            lacking_right(&others_left, both)
                .unwrap()
                .contains("functions update")
        );
        let update = Rights {
            function_update: true,
            ..none
        };
        assert_eq!(lacking_right(&others_left, update), None);
    }

    #[tokio::test]
    async fn turning_rules_off_one_by_one_ends_with_no_pipeline_and_no_function() {
        let org = &format!("advisor_undo_{}", now_micros());
        infra::db_init().await.unwrap();
        infra::table::migrate().await.unwrap();
        let rows = target(Some(level("debug")), None);
        let (host, trace) = (target(None, Some("host")), target(None, Some("trace_id")));
        let name = advisor_function_name(org, "app");
        let fields = ["host".to_string(), "trace_id".to_string()];
        let create = FunctionWrite::Create(drop_function(name.clone(), &fields));
        save_function(org, create).await.unwrap();
        let shape = AdvisorShape {
            condition: advisor_pipeline_condition(None, &validate_target(org, &rows).unwrap()),
            function: Some(name.clone()),
        };
        let id = advisor_pipeline_id(org, "app");
        write_pipeline(org, "app", &id, None, &AdvisorShape::default(), &shape)
            .await
            .unwrap();
        let dropped = async || {
            let function = stored_function(org, &name).await.unwrap();
            function.and_then(|f| drop_fields_of(&f.function))
        };
        let nodes = async || {
            let stored = user_pipeline(org, "app").await.unwrap();
            stored.and_then(|p| advisor_shape(&p, org, "app"))
        };

        let refused = undo_pipeline(org, &host, Rights::default()).await;
        assert!(
            matches!(refused, Err(ReadError::Forbidden(_))),
            "{refused:?}"
        );
        assert_eq!(dropped().await.unwrap(), fields);

        let rights = Rights {
            pipeline_update: true,
            pipeline_delete: true,
            function_update: true,
            function_delete: true,
            ..Default::default()
        };
        let done = StopView::PipelineChanged;
        assert_eq!(undo_pipeline(org, &host, rights).await.unwrap(), done);
        assert_eq!(dropped().await.unwrap(), ["trace_id"]);
        assert_eq!(nodes().await, Some(shape.clone()));

        assert_eq!(undo_pipeline(org, &trace, rights).await.unwrap(), done);
        assert_eq!(dropped().await, None);
        let rows_only = AdvisorShape {
            function: None,
            ..shape
        };
        assert_eq!(nodes().await, Some(rows_only));

        assert_eq!(undo_pipeline(org, &rows, rights).await.unwrap(), done);
        assert!(user_pipeline(org, "app").await.unwrap().is_none());
        assert_eq!(
            undo_pipeline(org, &rows, rights).await.unwrap(),
            StopView::RecordOnly,
            "a second try only removes the record"
        );
    }

    #[tokio::test]
    async fn turning_a_fleet_rule_off_edits_the_draft_or_publishes_the_next_version() {
        let org = &format!("advisor_undo_fleet_{}", now_micros());
        infra::db_init().await.unwrap();
        infra::table::migrate().await.unwrap();
        let conn = get_orm_client_rw().await;
        let carrying = with(CONFIG, "logs/app", RULE);
        let config = infra::table::entity::fleet_configs::Model {
            id: "c1".into(),
            org_id: org.clone(),
            description: String::new(),
            latest_version: 0,
            draft_yaml: None,
            draft_by: None,
            draft_at: None,
            updated_at: 1,
            updated_by: "me".into(),
            live_version: None,
        };
        fleet_configs::insert_with(conn, config).await.unwrap();
        let rule = Rule {
            id: "r1".into(),
            org: org.clone(),
            stream_type: "logs".into(),
            stream_name: "app".into(),
            kind: "rows".into(),
            condition: Some(serde_json::to_string(&level("debug")).unwrap()),
            field: None,
            target_hash: "h".into(),
            path: "fleet".into(),
            fleet_config_id: Some("c1".into()),
            fleet_base_version: Some(0),
            fleet_pipeline: Some("logs/app".into()),
            fleet_exporter: None,
            pipeline_id: None,
            state: "registered".into(),
            reported_by_user: false,
            registered_by: Some("me".into()),
            registered_at: Some(1),
            created_at: 1,
        };
        let rights = Rights {
            fleet_write: true,
            fleet_publish: true,
            ..Default::default()
        };
        let draft = async |yaml: &str, by: &str, at: i64| {
            fleet_configs::save_draft_with(conn, org, "c1", yaml, by, at)
                .await
                .unwrap();
        };
        let stored = async || {
            fleet_configs::get_with(conn, org, "c1")
                .await
                .unwrap()
                .unwrap()
        };

        draft(&carrying, "me", 5).await;
        let refused = undo(org, "me", &rule, Rights::default()).await;
        assert!(
            matches!(refused, Err(ReadError::Forbidden(_))),
            "{refused:?}"
        );
        assert_eq!(stored().await.draft_yaml.unwrap(), carrying);
        assert_eq!(
            undo(org, "me", &rule, rights).await.unwrap(),
            StopView::DraftChanged {
                config_id: "c1".into()
            }
        );
        assert_eq!(stored().await.draft_yaml.unwrap(), CONFIG);

        let request = PublishRequest {
            yaml: carrying,
            message: String::new(),
        };
        assert_eq!(publish(org, "me", "c1", request).await.unwrap().version, 1);
        draft(NO_PROCESSORS, "you", 6).await;
        let refused = undo(org, "me", &rule, rights).await;
        assert!(
            matches!(refused, Err(ReadError::Conflict(_))),
            "{refused:?}"
        );
        assert_eq!(stored().await.draft_yaml.unwrap(), NO_PROCESSORS);
        assert_eq!(stored().await.latest_version, 1);

        let published = fleet_configs::get_version_with(conn, org, "c1", 1).await;
        draft(&published.unwrap().unwrap().yaml, "you", 7).await;
        assert_eq!(
            undo(org, "me", &rule, rights).await.unwrap(),
            StopView::VersionPublished {
                config_id: "c1".into(),
                version: 2
            }
        );
        let version = fleet_configs::get_version_with(conn, org, "c1", 2)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(version.yaml, CONFIG);
        assert_eq!(version.author, "me");
        assert_eq!(
            version.message,
            "Telemetry Advisor rule turned off, to stop dropping rows of app where level = 'debug'"
        );
        assert_eq!(
            undo(org, "me", &rule, rights).await.unwrap(),
            StopView::RecordOnly,
            "a second try only removes the record"
        );
    }
}
