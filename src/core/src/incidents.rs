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

use config::meta::alerts::incidents::{IncidentEvent, IncidentEventType};
use db::workflows::WorkflowTriggerType;
use infra::table::workflows::get_all_associations_for_trigger_type;
use serde_json::Value;

use crate::{
    alerts::incidents::get_incident_with_triggers,
    workflows::{TriggerRequest, send_member_workflow_trigger},
};

async fn get_event_metadata(
    org_id: &str,
    incident_id: &str,
    event: IncidentEvent,
) -> Result<HashMap<String, Value>, anyhow::Error> {
    let incident = get_incident_with_triggers(org_id, incident_id)
        .await?
        .ok_or_else(|| anyhow::anyhow!("incident with given id not found"))?;

    let mut metadata: Vec<(&str, Value)> = Vec::new();

    let now = chrono::Utc::now().timestamp_micros();

    metadata.push(("org_id", org_id.into()));
    metadata.push(("incident_id", incident_id.into()));
    metadata.push(("_timestamp", now.into()));
    metadata.push(("created_at", incident.incident.created_at.into()));
    metadata.push(("updated_at", incident.incident.updated_at.into()));
    metadata.push(("first_alert_at", incident.incident.first_alert_at.into()));
    metadata.push(("last_alert_at", incident.incident.last_alert_at.into()));
    metadata.push(("severity", incident.incident.severity.to_string().into()));
    metadata.push(("title", incident.incident.title.unwrap_or_default().into()));
    metadata.push(("status", incident.incident.status.to_string().into()));

    let alert_names: Vec<_> = incident
        .triggers
        .iter()
        .map(|a| a.alert_name.clone())
        .collect();
    let alert_ids: Vec<_> = incident
        .triggers
        .iter()
        .map(|a| a.alert_id.clone())
        .collect();
    metadata.push(("alert_names", alert_names.into()));
    metadata.push(("alert_ids", alert_ids.into()));

    match event.event_type {
        IncidentEventType::Created => {
            metadata.push(("event_type", "created".into()));
        }
        IncidentEventType::Alert {
            alert_id,
            alert_name,
            count,
            first_at,
            last_at,
        } => {
            metadata.push(("event_type", "alert".into()));
            metadata.push(("alert_name", alert_name.into()));
            metadata.push(("alert_id", alert_id.into()));
            metadata.push(("alert_count", count.into()));
            metadata.push(("first_alert_at", first_at.into()));
            metadata.push(("last_alert_at", last_at.into()));
        }
        IncidentEventType::SeverityUpgrade {
            from, to, reason, ..
        } => {
            metadata.push(("event_type", "severity_upgrade".into()));
            metadata.push(("old_severity", from.to_string().into()));
            metadata.push(("new_severity", to.to_string().into()));
            metadata.push(("reason", reason.into()));
        }
        IncidentEventType::SeverityOverride { from, to, user_id } => {
            metadata.push(("event_type", "severity_override".into()));
            metadata.push(("old_severity", from.to_string().into()));
            metadata.push(("new_severity", to.to_string().into()));
            metadata.push(("user_id", user_id.into()));
        }

        IncidentEventType::Acknowledged { user_id } => {
            metadata.push(("event_type", "acknowledged".into()));
            metadata.push(("user_id", user_id.into()));
        }

        IncidentEventType::Resolved { user_id, reason } => {
            metadata.push(("event_type", "resolved".into()));
            metadata.push((
                "user_id",
                user_id.unwrap_or_else(|| "system".to_string()).into(),
            ));
            if let Some(reason) = reason {
                metadata.push(("reason", reason.into()));
            }
        }

        IncidentEventType::Reopened { user_id, reason } => {
            metadata.push(("event_type", "reopened".into()));
            metadata.push(("user_id", user_id.into()));
            metadata.push(("reason", reason.into()));
        }

        IncidentEventType::AckEndedByPageResolve { user_id } => {
            metadata.push(("event_type", "ack_ended_by_page_resolve".into()));
            metadata.push(("user_id", user_id.into()));
        }

        IncidentEventType::DimensionsUpgraded { from_key, to_key } => {
            metadata.push(("event_type", "dimensions_upgraded".into()));
            metadata.push(("from_key", from_key.into()));
            metadata.push(("to_key", to_key.into()));
        }

        IncidentEventType::TitleChanged { from, to, user_id } => {
            metadata.push(("event_type", "title_changed".into()));
            metadata.push(("old_title", from.into()));
            metadata.push(("new_title", to.into()));
            metadata.push(("user_id", user_id.into()));
        }
        IncidentEventType::AssignmentChanged { from, to, user_id } => {
            metadata.push(("event_type", "assignment_changed".into()));
            if let Some(user_id) = user_id {
                metadata.push(("user_id", user_id.into()));
            }
            metadata.push((
                "from_user",
                from.unwrap_or_else(|| "unknown".to_string()).into(),
            ));
            metadata.push((
                "to_user",
                to.unwrap_or_else(|| "unknown".to_string()).into(),
            ));
        }

        IncidentEventType::Verdict {
            user_id,
            verdict,
            reason,
        } => {
            metadata.push(("event_type", "verdict".into()));
            metadata.push(("user_id", user_id.into()));
            metadata.push(("verdict", verdict.as_str().into()));
            metadata.push(("reason", reason.into()));
        }

        IncidentEventType::AlertsAttached {
            user_id,
            alert_names,
            ..
        } => {
            metadata.push(("event_type", "alerts_attached".into()));
            metadata.push(("user_id", user_id.into()));
            metadata.push(("alert_names", alert_names.join(", ").into()));
        }

        IncidentEventType::EventAttached {
            user_id,
            stream,
            event_at,
        } => {
            metadata.push(("event_type", "event_attached".into()));
            metadata.push(("user_id", user_id.into()));
            metadata.push(("stream", stream.into()));
            metadata.push(("event_at", event_at.to_string().into()));
        }

        IncidentEventType::DetectionJoined {
            alert_id,
            alert_name,
            rule,
            level,
            ..
        } => {
            metadata.push(("event_type", "detection_joined".into()));
            metadata.push(("alert_id", alert_id.into()));
            metadata.push(("alert_name", alert_name.into()));
            metadata.push(("rule", rule.into()));
            metadata.push(("level", level.into()));
        }

        IncidentEventType::Comment { user_id, comment } => {
            metadata.push(("event_type", "comment".into()));
            metadata.push(("user_id", user_id.into()));
            metadata.push(("comment", comment.into()));
        }

        IncidentEventType::SplitFrom {
            from_incident_id,
            alert_id,
            alert_name,
            inferred_by,
            reason,
            ..
        } => {
            metadata.push(("event_type", "split_from".into()));
            metadata.push(("from_incident_id", from_incident_id.into()));
            metadata.push(("alert_id", alert_id.into()));
            metadata.push(("alert_name", alert_name.into()));
            metadata.push(("inferred_by", inferred_by.as_str().to_string().into()));
            metadata.push(("reason", reason.into()));
        }

        IncidentEventType::ContinuationOf { incident_id } => {
            metadata.push(("event_type", "continuation_of".into()));
            metadata.push(("linked_incident_id", incident_id.into()));
        }
        IncidentEventType::ContinuedAs { incident_id } => {
            metadata.push(("event_type", "continued_as".into()));
            metadata.push(("linked_incident_id", incident_id.into()));
        }
        IncidentEventType::RecurrenceOf { incident_id } => {
            metadata.push(("event_type", "recurrence_of".into()));
            metadata.push(("linked_incident_id", incident_id.into()));
        }
        IncidentEventType::RecurredAs { incident_id } => {
            metadata.push(("event_type", "recurred_as".into()));
            metadata.push(("linked_incident_id", incident_id.into()));
        }
        IncidentEventType::PromotedFrom { incident_id, .. } => {
            metadata.push(("event_type", "promoted_from".into()));
            metadata.push(("linked_incident_id", incident_id.into()));
        }
        IncidentEventType::PromotedTo { incident_id, .. } => {
            metadata.push(("event_type", "promoted_to".into()));
            metadata.push(("linked_incident_id", incident_id.into()));
        }
        IncidentEventType::Overflow {
            alert_id,
            alert_name,
            limit,
        } => {
            metadata.push(("event_type", "overflow".into()));
            metadata.push(("alert_id", alert_id.into()));
            metadata.push(("alert_name", alert_name.into()));
            metadata.push(("limit", limit.into()));
        }
        IncidentEventType::EntitiesDigest { entities } => {
            metadata.push(("event_type", "entities_digest".into()));
            metadata.push(("entities", serde_json::to_value(entities)?));
        }
        IncidentEventType::EntitiesJoined { entities } => {
            metadata.push(("event_type", "entities_joined".into()));
            metadata.push(("entities", serde_json::to_value(entities)?));
        }
        IncidentEventType::EntitiesDigestClaimed { until } => {
            metadata.push(("event_type", "entities_digest_claimed".into()));
            metadata.push(("until", until.into()));
        }
        IncidentEventType::EscalatedTo { incident_id } => {
            metadata.push(("event_type", "escalated_to".into()));
            metadata.push(("linked_incident_id", incident_id.into()));
        }
        IncidentEventType::EscalatedFrom { case_id, .. } => {
            metadata.push(("event_type", "escalated_from".into()));
            metadata.push(("linked_incident_id", case_id.into()));
        }
        IncidentEventType::AutoResolveProposed { run_id, entities } => {
            metadata.push(("event_type", "autoresolve_proposed".into()));
            metadata.push(("run_id", run_id.into()));
            metadata.push(("entities", serde_json::to_value(entities)?));
        }
        IncidentEventType::AutoResolveDecided {
            run_id,
            approved,
            by,
            reason,
        } => {
            metadata.push(("event_type", "autoresolve_decided".into()));
            metadata.push(("run_id", run_id.into()));
            metadata.push(("approved", approved.into()));
            metadata.push(("by", by.into()));
            metadata.push(("reason", reason.unwrap_or_default().into()));
        }
        IncidentEventType::AutoResolveEnded {
            run_id,
            verdict,
            entities,
            allowlist,
            ..
        } => {
            metadata.push(("event_type", "autoresolve_ended".into()));
            metadata.push(("run_id", run_id.into()));
            metadata.push(("verdict", verdict.into()));
            metadata.push(("entities", serde_json::to_value(entities)?));
            metadata.push(("allowlist", allowlist.unwrap_or_default().into()));
        }

        IncidentEventType::AIAnalysisBegin => {
            metadata.push(("event_type", "ai_analysis_begin".into()));
        }

        IncidentEventType::AIAnalysisComplete => {
            metadata.push(("event_type", "ai_analysis_complete".into()));
        }
        IncidentEventType::AIAnalysisFailed {
            reason,
            trigger_type,
            error_details,
        } => {
            metadata.push(("event_type", "ai_analysis_failed".into()));
            metadata.push(("reason", reason.into()));
            metadata.push(("analysis_trigger_type", trigger_type.to_string().into()));
            metadata.push(("error_details", error_details.unwrap_or_default().into()));
        }
        IncidentEventType::AIAnalysisCancelled { user_id } => {
            metadata.push(("event_type", "ai_analysis_cancelled".into()));
            metadata.push(("user_id", user_id.into()));
        }
        IncidentEventType::AiAnalysisSteered {
            run_id,
            steer_id,
            user_id,
            kind,
        } => {
            metadata.push(("event_type", "ai_analysis_steered".into()));
            metadata.push(("run_id", run_id.into()));
            metadata.push(("steer_id", steer_id.into()));
            metadata.push(("user_id", user_id.into()));
            metadata.push(("kind", kind.into()));
        }
        IncidentEventType::AiAnalysisNeedsInput {
            run_id,
            question_id,
            need,
            question,
            deadline_at,
        } => {
            metadata.push(("event_type", "ai_analysis_needs_input".into()));
            metadata.push(("run_id", run_id.into()));
            metadata.push(("question_id", question_id.into()));
            metadata.push(("need", need.into()));
            metadata.push(("question", question.into()));
            metadata.push(("deadline_at", deadline_at.into()));
        }
        IncidentEventType::Unknown(value) => {
            metadata.push(("event_type", "unknown".into()));
            metadata.push(("value", value));
        }
    }

    let ret: HashMap<_, _> = metadata
        .into_iter()
        .map(|(k, v)| (k.to_string(), v))
        .collect();

    Ok(ret)
}

// NOTE: This is specifically for sending event trigger without appending event in db
// This should ideally avoided for anything except created and alert events, has its handling for db
// is different than other event types. For anything other than these, we should use the
// append_event fn below
pub async fn send_incident_event_trigger(
    org_id: &str,
    incident_id: &str,
    event: IncidentEvent,
) -> Result<(), anyhow::Error> {
    let member = match &event.event_type {
        IncidentEventType::Alert { alert_id, .. } => Some(alert_id.clone()),
        _ => None,
    };
    send_member_event_trigger(org_id, incident_id, event, member).await
}

/// The event's workflows run only while `member` is still in the incident when they start.
pub async fn send_member_event_trigger(
    org_id: &str,
    incident_id: &str,
    event: IncidentEvent,
    member: Option<String>,
) -> Result<(), anyhow::Error> {
    let workflows = match get_all_associations_for_trigger_type(
        org_id,
        &WorkflowTriggerType::IncidentEvent.to_string(),
    )
    .await
    {
        Ok(v) => v,
        Err(e) => {
            log::error!("error getting incident event workflows for {org_id}/{incident_id} : {e}");
            return Ok(());
        }
    };

    let metadata = match get_event_metadata(org_id, incident_id, event).await {
        Ok(v) => v,
        Err(e) => {
            log::error!("error getting incident event metadata for {org_id}/{incident_id} : {e}");
            return Ok(());
        }
    };

    for workflow in workflows {
        let trace_id = config::ider::generate_trace_id();
        log::info!(
            "associating trace id {trace_id} with workflow {} for incident {incident_id} event trigger",
            workflow.workflow_id
        );
        let request = TriggerRequest {
            trace_id: &trace_id,
            org_id,
            source_id: incident_id.to_string(),
            trigger_type: WorkflowTriggerType::IncidentEvent,
            workflow_id: &workflow.workflow_id,
            metadata: metadata.clone(),
            member_alert_id: member.clone(),
        };
        if let Err(e) = send_member_workflow_trigger(request, &[]).await {
            log::error!(
                "error sending workflow trigger for {org_id}/{} trace_id {trace_id} incident {incident_id} : {e}",
                workflow.workflow_id
            );
        }
    }
    Ok(())
}

pub async fn append_event(
    org_id: &str,
    incident_id: &str,
    event: IncidentEvent,
) -> Result<(), anyhow::Error> {
    infra::table::incident_events::append(org_id, incident_id, event.clone()).await?;

    send_incident_event_trigger(org_id, incident_id, event).await?;

    Ok(())
}

// this fn is basically a wrapper over the above with types changed
// the ent streaming analyze fn needs to go through it and the types
// make it so that we cannot have params which are &refs , hence
// a thin wrapper which takes params by ownership and calls the above.
// if found a better way remove this completely.
pub async fn append_event_send(
    org_id: String,
    incident_id: String,
    event: IncidentEvent,
) -> Result<(), anyhow::Error> {
    append_event(&org_id, &incident_id, event).await?;
    Ok(())
}
