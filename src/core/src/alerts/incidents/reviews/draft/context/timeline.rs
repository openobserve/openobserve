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

use config::meta::alerts::{
    incidents::{IncidentEvent, IncidentEventType},
    recovery::RecoveryCondition,
};
use infra::table::entity::alert_incidents::Model as Incident;
use serde_json::{Value, json};

use crate::alerts::incidents::SYSTEM_USER_EMAIL;

const FIRST_ENTRIES: usize = 120;
const LAST_ENTRIES: usize = 80;

pub(super) fn project(
    incident: &Incident,
    mut events: Vec<IncidentEvent>,
) -> (Vec<Value>, Option<Value>, Vec<String>) {
    events.sort_by_key(|event| (event.timestamp, event.seq));
    let fix = fix_info(incident, &events);
    let mut actors = Vec::new();
    let mut timeline: Vec<_> = events
        .iter()
        .filter_map(|event| timeline_entry(incident, event, &mut actors))
        .collect();
    let keep_tail = timeline.len().saturating_sub(LAST_ENTRIES);
    if keep_tail > FIRST_ENTRIES {
        timeline.drain(FIRST_ENTRIES..keep_tail);
    }
    (timeline, fix, actors)
}

fn timeline_entry(
    incident: &Incident,
    event: &IncidentEvent,
    actors: &mut Vec<String>,
) -> Option<Value> {
    use IncidentEventType::*;

    let (kind, text, actor) = match &event.event_type {
        Created => ("created", "Incident opened".to_string(), Some("system")),
        Alert { alert_name, .. } => (
            "alert",
            format!("Alert fired: {alert_name}"),
            Some("system"),
        ),
        Declared { declared_by } => (
            "declared",
            "Incident declared".to_string(),
            Some(declared_by.as_str()),
        ),
        ContextAttached { kind, .. } => (
            "context_attached",
            format!("{} context attached", kind.as_str()),
            None,
        ),
        Acknowledged { user_id, .. } => (
            "acknowledged",
            "Incident acknowledged".to_string(),
            Some(user_id.as_str()),
        ),
        Resolved { user_id } => (
            "resolved",
            "Incident resolved".to_string(),
            Some(user_id.as_deref().unwrap_or("system")),
        ),
        Reopened { user_id, .. } => (
            "reopened",
            "Incident reopened".to_string(),
            Some(user_id.as_str()),
        ),
        AssignmentChanged { user_id, .. } => (
            "assignment_changed",
            "Incident ownership changed".to_string(),
            user_id.as_deref(),
        ),
        FixApplied { summary, actor, .. } => ("fix_applied", summary.clone(), Some(actor.as_str())),
        FixRetracted { .. } => ("fix_retracted", "Fix retracted".to_string(), None),
        RecoveryVerified { .. } => (
            "recovery_verified",
            "Recovery verified".to_string(),
            Some("system"),
        ),
        RecoveryHeld { .. } => ("recovery_held", "Recovery held".to_string(), Some("system")),
        RecoveryRelapsed { .. } => (
            "recovery_relapsed",
            "Recovery relapsed".to_string(),
            Some("system"),
        ),
        RecoveryFailed { reason, .. } => (
            "recovery_failed",
            format!("Recovery check failed: {}", reason.as_str()),
            Some("system"),
        ),
        RecoveryConditionChanged {
            old, new, actor, ..
        } => (
            "recovery_condition_changed",
            format!(
                "Recovery condition changed from {} to {}",
                condition(old),
                condition(new)
            ),
            Some(actor.as_str()),
        ),
        AIAnalysisBegin => (
            "analysis_started",
            "Analysis started".to_string(),
            Some("ai"),
        ),
        AIAnalysisComplete => (
            "analysis_completed",
            "Analysis completed".to_string(),
            Some("ai"),
        ),
        AIAnalysisFailed { .. } => ("analysis_failed", "Analysis failed".to_string(), Some("ai")),
        CauseReviewed { actor, .. } => (
            "cause_reviewed",
            "Cause reviewed".to_string(),
            Some(actor.as_str()),
        ),
        ResolutionRecorded { actor, .. } => (
            "resolution_recorded",
            "Resolution recorded".to_string(),
            Some(actor.as_str()),
        ),
        _ => return None,
    };
    let mut entry = json!({"at": event.timestamp, "kind": kind, "text": text});
    if let Some(actor) = actor {
        let role = actor_role(incident, actor);
        if matches!(role, "responder" | "lead") {
            actors.push(actor.to_string());
        }
        entry["actor"] = json!(role);
    }
    Some(entry)
}

fn condition(condition: &RecoveryCondition) -> String {
    format!(
        "recovery threshold {}, alert threshold {}, expected effect {}s, volume floor {}%",
        condition.recover_threshold,
        condition.alert_threshold,
        condition.expect_effect_secs,
        condition.volume_floor_pct,
    )
}

fn actor_role(incident: &Incident, actor: &str) -> &'static str {
    if actor == "system" || actor.eq_ignore_ascii_case(SYSTEM_USER_EMAIL) {
        "system"
    } else if actor == "ai" || crate::organization::is_system_service_account(actor) {
        "ai"
    } else if incident
        .assigned_to
        .as_deref()
        .is_some_and(|lead| actor.eq_ignore_ascii_case(lead))
    {
        "lead"
    } else {
        "responder"
    }
}

fn fix_info(incident: &Incident, events: &[IncidentEvent]) -> Option<Value> {
    let attempt_id = incident.fix_attempt_id.as_deref()?;
    let activation =
        events
            .iter()
            .enumerate()
            .rev()
            .find_map(|(index, event)| match &event.event_type {
                IncidentEventType::FixApplied {
                    attempt_id: id,
                    summary,
                    ..
                } if id == attempt_id => Some((index, event.timestamp, Some(summary.as_str()))),
                IncidentEventType::FixRetracted {
                    revived_attempt_id, ..
                } if revived_attempt_id.as_deref() == Some(attempt_id) => {
                    Some((index, incident.fix_applied_at?, None))
                }
                _ => None,
            });
    let (applied_at, text, later) = match activation {
        Some((index, at, summary)) => (at, summary, &events[index + 1..]),
        None => (incident.fix_applied_at?, None, events),
    };
    let mut verified_at = incident.mitigated_at.filter(|&at| at >= applied_at);
    let mut relapsed = false;
    for event in later.iter().filter(|event| event.timestamp >= applied_at) {
        match &event.event_type {
            IncidentEventType::FixRetracted { attempt_id: id, .. } if id == attempt_id => {
                return None;
            }
            IncidentEventType::RecoveryVerified { .. } => {
                verified_at = Some(event.timestamp);
                relapsed = false;
            }
            IncidentEventType::RecoveryRelapsed { .. } => relapsed = true,
            _ => {}
        }
    }
    let mut fix = json!({"applied_at": applied_at, "attempt_id": attempt_id, "relapsed": relapsed});
    if let Some(text) = text.filter(|text| !text.is_empty()) {
        fix["text"] = json!(text);
    }
    if let Some(at) = verified_at {
        fix["verified_at"] = json!(at);
    }
    Some(fix)
}

#[cfg(test)]
mod tests {
    use config::meta::alerts::incidents::RecoveryRelapsePhase;

    use super::*;

    #[test]
    fn timeline_keeps_first_and_last_entries_in_time_order() {
        let events = (0..220)
            .rev()
            .map(|at| IncidentEvent {
                timestamp: at,
                seq: at,
                event_type: IncidentEventType::Created,
            })
            .collect();
        let (timeline, ..) = project(&Incident::default(), events);
        assert_eq!(timeline.len(), 200);
        assert_eq!(timeline[119]["at"], 119);
        assert_eq!(timeline[120]["at"], 140);
        assert_eq!(timeline[199]["at"], 219);
    }

    #[test]
    fn retracted_fix_is_absent_when_cleared_or_its_event_is_newer_than_the_row() {
        let events = [
            fix_applied(1, "retracted"),
            fix_retracted(2, "retracted", None),
        ];
        assert!(fix_info(&Incident::default(), &events).is_none());
        let stale = Incident {
            fix_attempt_id: Some("retracted".into()),
            fix_applied_at: Some(1),
            ..Default::default()
        };
        assert!(fix_info(&stale, &events).is_none());
    }

    #[test]
    fn revived_fix_keeps_original_application_time_but_uses_new_recovery_events() {
        let incident = Incident {
            fix_attempt_id: Some("revived".into()),
            fix_applied_at: Some(1),
            ..Default::default()
        };
        let events = [
            fix_applied(1, "original"),
            fix_applied(2, "retracted"),
            IncidentEvent {
                timestamp: 3,
                seq: 3,
                event_type: IncidentEventType::RecoveryRelapsed {
                    transition_id: "relapse".into(),
                    check_id: "check".into(),
                    phase: RecoveryRelapsePhase::Soak,
                    attempt_id: None,
                    generation: None,
                },
            },
            fix_retracted(4, "retracted", Some("revived")),
        ];
        assert_eq!(
            fix_info(&incident, &events),
            Some(json!({"applied_at": 1, "attempt_id": "revived", "relapsed": false})),
        );
    }

    fn fix_applied(at: i64, id: &str) -> IncidentEvent {
        IncidentEvent {
            timestamp: at,
            seq: at,
            event_type: IncidentEventType::FixApplied {
                transition_id: None,
                attempt_id: id.into(),
                summary: "Recorded mitigation".into(),
                kind: "manual".into(),
                option_key: None,
                command: None,
                source_ref: None,
                observed_ref: None,
                watch_refused: None,
                provenance: None,
                omitted_signals: Vec::new(),
                watch_cap: None,
                watch_limit: None,
                actor: "system".into(),
            },
        }
    }

    fn fix_retracted(at: i64, id: &str, revived: Option<&str>) -> IncidentEvent {
        IncidentEvent {
            timestamp: at,
            seq: at,
            event_type: IncidentEventType::FixRetracted {
                transition_id: None,
                attempt_id: id.into(),
                revived_attempt_id: revived.map(str::to_owned),
            },
        }
    }
}
