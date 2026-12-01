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

mod analysis;
mod privacy;
mod timeline;

use std::collections::HashSet;

use common::meta::organization::AiDataSharingLevel;
use config::meta::{
    alerts::{
        incidents::{IncidentTopology, affected_services},
        reviews::{AI_SECTION_NAMES, Review},
    },
    oncall::rca::DeclaredContext,
};
use infra::table::{
    entity::{alert_incidents::Model as Incident, incident_reviews::Model as ReviewRow},
    incident_events,
};
use serde_json::{Map, Value, json};

use super::evidence;
use crate::alerts::incidents::{
    action_items::review_projection, declare, reviews::review_from_row,
};

const MAX_CONTEXT_BYTES: usize = 256 * 1024;

pub(super) async fn build(
    row: &ReviewRow,
    requested: Option<&[String]>,
    level: AiDataSharingLevel,
) -> anyhow::Result<Value> {
    let org = &row.org_id;
    let incident_id = &row.incident_id;
    let conn = infra::db::get_orm_client_rw().await;
    let (inputs, events, declared, actions) = tokio::join!(
        evidence::read_for_draft(org, incident_id),
        incident_events::get_rw(org, incident_id),
        declare::declared_rca_context(org, incident_id, row.draft_requested_by.as_deref()),
        review_projection(conn, org, incident_id),
    );
    let (incident, records) = inputs?;
    let events = events?;
    let declared = declared.unwrap_or_else(|error| {
        log::warn!(
            "[Incident review] Declared context for {org}/{incident_id} unreadable: {error}"
        );
        None
    });
    let review = review_from_row(row)?;
    let redacted = super::super::evidence::redacted_ids(row, &review)?;
    let redacted = redacted.iter().map(String::as_str).collect();
    let analysis::Analysis {
        evidence,
        hypotheses,
        mut actors,
    } = analysis::project(&records, level, &redacted);
    let (timeline, fix, timeline_actors) = timeline::project(&incident, events);
    actors.extend(timeline_actors);
    let (items, action_items_omitted) = actions?;
    let mut action_items = Vec::with_capacity(items.len());
    for item in items {
        actors.extend(item.owner);
        let mut action = json!({"title": item.title, "state": item.state});
        if let Some(due_at) = item.due_at {
            action["due_at"] = json!(due_at);
        }
        action_items.push(action);
    }
    let mut context = json!({
        "review_draft_version": 1,
        "policy": {"data_sharing_level": level.as_str()},
        "sections": requested.map_or_else(
            || json!(AI_SECTION_NAMES),
            |names| json!(names),
        ),
        "incident": incident_fields(&incident),
        "timeline": timeline,
        "evidence": evidence,
        "hypotheses": hypotheses,
        "action_items": action_items,
        "action_items_omitted": action_items_omitted,
        "existing": existing(&review, requested),
    });
    if let Some(mut declared) = declared {
        strip_declared_summary(&mut declared, level);
        context["declared_context"] = serde_json::to_value(declared)?;
    }
    if let Some(fix) = fix {
        context["fix"] = fix;
    }
    privacy::redact(
        &mut context,
        &incident,
        row.draft_requested_by.as_deref(),
        actors,
    )
    .await?;
    fit(&mut context)?;
    Ok(context)
}

fn incident_fields(incident: &Incident) -> Value {
    let topology: Option<IncidentTopology> = incident
        .topology_context
        .clone()
        .and_then(|value| serde_json::from_value(value).ok());
    let mut fields = json!({
        "number": incident.number,
        "title": incident.title.as_deref().unwrap_or_default(),
        "severity": incident.severity,
        "status": incident.status,
        "opened_at": incident.created_at,
        "resolved_at": incident.resolved_at,
        "impact_start_at": incident.impact_start_at,
        "impact_end_at": incident.impact_end_at,
        "mitigated_at": incident.mitigated_at,
        "first_opened_at": incident.first_opened_at,
        "customer_impact": incident.customer_impact,
        "impact_headline": incident.impact_headline,
        "resolution_cause": incident.resolution_cause,
        "services": affected_services(&incident.group_values, topology.as_ref()),
    });
    if let Some(object) = fields.as_object_mut() {
        object.retain(|name, value| {
            matches!(name.as_str(), "number" | "resolved_at") || !value.is_null()
        });
    }
    if let (Some(_), Some(at), Some(sentence)) = (
        &incident.cause_reviewed_by,
        incident.cause_reviewed_at,
        &incident.cause_line,
    ) {
        fields["cause_reviewed"] = json!({"sentence": sentence, "at": at});
    }
    fields
}

fn existing(review: &Review, requested: Option<&[String]>) -> Map<String, Value> {
    let mut fields = Map::new();
    fields.insert("impact".into(), json!(review.sections.impact));
    if let Some(addendum) = &review.sections.addendum {
        fields.insert("addendum".into(), json!(addendum));
    }
    let Some(requested) = requested else {
        return fields;
    };
    for (section, value) in [
        ("leadership_summary", json!(review.leadership_summary)),
        ("trigger", json!(review.sections.trigger)),
        ("contributing", json!(review.sections.contributing)),
        ("ruled_out", json!(review.sections.ruled_out)),
        ("went_well", json!(review.sections.went_well)),
        ("hard", json!(review.sections.hard)),
        ("open_questions", json!(review.sections.open_questions)),
        ("customer_statement", json!(review.customer_statement)),
    ] {
        if !value.is_null() && !requested.iter().any(|name| name == section) {
            fields.insert(section.to_string(), value);
        }
    }
    fields
}

fn strip_declared_summary(declared: &mut DeclaredContext, level: AiDataSharingLevel) {
    declared.result_summary = declared
        .result_summary
        .take()
        .and_then(|summary| result_summary(summary, level));
}

fn result_summary(summary: String, level: AiDataSharingLevel) -> Option<String> {
    match level {
        AiDataSharingLevel::Schema => None,
        AiDataSharingLevel::Raw => Some(summary),
        AiDataSharingLevel::Aggregates => {
            // RCA evidence summaries are aggregate text; declared summaries may encode JSON rows.
            let Ok(mut result) = serde_json::from_str::<Value>(&summary) else {
                return Some(summary);
            };
            remove_samples(&mut result);
            Some(result.to_string())
        }
    }
}

fn remove_samples(value: &mut Value) {
    match value {
        Value::Object(map) => {
            map.remove("sample");
            map.values_mut().for_each(remove_samples);
        }
        Value::Array(items) => items.iter_mut().for_each(remove_samples),
        _ => {}
    }
}

fn fit(context: &mut Value) -> anyhow::Result<()> {
    if size(context)? <= MAX_CONTEXT_BYTES {
        return Ok(());
    }
    if let Some(items) = context["evidence"].as_array_mut() {
        for item in items {
            if let Some(item) = item.as_object_mut() {
                item.remove("result_summary");
            }
        }
    }
    let mut bytes = size(context)?;
    if let Some(items) = context["evidence"].as_array_mut() {
        while bytes > MAX_CONTEXT_BYTES {
            let Some(item) = items.pop() else { break };
            bytes -= size(&item)? + usize::from(!items.is_empty());
        }
    }
    retain_citations(context);
    let mut bytes = size(context)?;
    if let Some(items) = context["timeline"].as_array_mut() {
        while bytes > MAX_CONTEXT_BYTES && items.len() > 2 {
            let dropped = items.remove(items.len() / 2);
            bytes -= size(&dropped)? + 1;
        }
    }
    while bytes > MAX_CONTEXT_BYTES {
        if context["action_items"]
            .as_array_mut()
            .and_then(Vec::pop)
            .is_none()
        {
            break;
        }
        let omitted = context["action_items_omitted"].as_u64().unwrap_or_default() + 1;
        context["action_items_omitted"] = json!(omitted);
        bytes = size(context)?;
    }
    anyhow::ensure!(
        bytes <= MAX_CONTEXT_BYTES,
        "Incident review context exceeds 256 KiB"
    );
    Ok(())
}

fn size(value: &Value) -> anyhow::Result<usize> {
    Ok(serde_json::to_vec(value)?.len())
}

fn retain_citations(context: &mut Value) {
    let ids: HashSet<String> = context["evidence"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|item| item["id"].as_str().map(str::to_string))
        .collect();
    if let Some(hypotheses) = context["hypotheses"].as_array_mut() {
        for hypothesis in hypotheses {
            if let Some(citations) = hypothesis["evidence_ids"].as_array_mut() {
                citations.retain(|citation| citation.as_str().is_some_and(|id| ids.contains(id)));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn schema_removes_summaries_and_aggregates_keep_counts_without_samples() {
        let raw =
            r#"{"rows":8,"sample":[{"message":"private"}],"nested":{"sample":[1],"count":2}}"#;
        let mut declared = DeclaredContext {
            result_summary: Some(raw.into()),
            ..Default::default()
        };
        assert_eq!(
            result_summary(raw.into(), AiDataSharingLevel::Raw).as_deref(),
            Some(raw)
        );
        assert_eq!(result_summary(raw.into(), AiDataSharingLevel::Schema), None);
        strip_declared_summary(&mut declared, AiDataSharingLevel::Aggregates);
        let projected: Value =
            serde_json::from_str(declared.result_summary.as_deref().unwrap()).unwrap();
        assert_eq!(projected, json!({"rows": 8, "nested": {"count": 2}}));
        assert_eq!(
            result_summary("8 rows".into(), AiDataSharingLevel::Aggregates).as_deref(),
            Some("8 rows")
        );
        strip_declared_summary(&mut declared, AiDataSharingLevel::Schema);
        assert!(declared.result_summary.is_none());
    }

    #[test]
    fn context_trims_summaries_then_evidence_then_middle_timeline() {
        let mut context = json!({
            "evidence": [
                {"id": "first", "result_summary": "x".repeat(MAX_CONTEXT_BYTES)},
                {"id": "last", "query": "x".repeat(MAX_CONTEXT_BYTES)},
            ],
            "hypotheses": [{"evidence_ids": ["first", "last"]}],
            "timeline": [{"at": 1}, {"at": 2, "text": "y".repeat(MAX_CONTEXT_BYTES)}, {"at": 3}],
        });
        fit(&mut context).unwrap();
        assert_eq!(context["timeline"], json!([{"at": 1}, {"at": 3}]));
        assert_eq!(context["evidence"], json!([]));
        assert_eq!(context["hypotheses"][0]["evidence_ids"], json!([]));
    }

    #[test]
    fn s37_context_counts_action_items_omitted_to_fit_byte_limit() {
        let mut context = json!({
            "action_items": [{"title": "First"}, {"title": "x".repeat(MAX_CONTEXT_BYTES)}],
            "action_items_omitted": 9,
        });
        fit(&mut context).unwrap();
        assert_eq!(context["action_items"], json!([{"title": "First"}]));
        assert_eq!(context["action_items_omitted"], 10);
    }
}
