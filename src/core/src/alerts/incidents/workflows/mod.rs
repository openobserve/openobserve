// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

pub(super) mod consumer;
pub(super) mod executor;
mod notify;
pub mod preview;

use std::collections::HashMap;

use config::meta::alerts::{
    incident_workflows::{Condition, MAX_DEPTH, OpenedBy, Trigger, WorkflowInput},
    incidents::ActivitySnapshot,
};
use infra::table::entity::incident_activity::{Column, Entity, Model};
use sea_orm::{ColumnTrait, ConnectionTrait, EntityTrait, QueryFilter, QuerySelect};

fn matches(
    workflow: &WorkflowInput,
    activity: &Model,
    snapshot: &ActivitySnapshot,
    opened_by: Option<OpenedBy>,
) -> bool {
    activity.depth < MAX_DEPTH
        && Trigger::for_activity(&activity.kind) == Some(workflow.trigger)
        && (workflow.trigger != Trigger::FieldChanged
            || workflow.trigger_field_key == activity.detail)
        && workflow.conditions.iter().all(|condition| match condition {
            Condition::Severity { values } => values.contains(&snapshot.severity),
            Condition::Type { values } => snapshot
                .type_id
                .as_ref()
                .is_some_and(|id| values.contains(id)),
            Condition::OwnerTeam { values } => snapshot
                .owner_team_id
                .as_ref()
                .is_some_and(|id| values.contains(id)),
            Condition::Service { values } => snapshot
                .services
                .iter()
                .any(|service| values.contains(service)),
            Condition::Field { key, values } => snapshot
                .fields
                .get(key)
                .is_some_and(|value| values.contains(value)),
            Condition::OpenedBy { values } => {
                opened_by.is_some_and(|source| values.contains(&source))
            }
            Condition::Verdict { values } => snapshot
                .autoresolve
                .and_then(|run| run.platform_verdict)
                .is_some_and(|verdict| values.contains(&verdict)),
        })
}

fn eligible(workflow_id: &str, activity: &Model, snapshot: &ActivitySnapshot) -> bool {
    !snapshot.security_case
        && !(activity.actor_kind == "workflow"
            && activity
                .actor_id
                .as_deref()
                .and_then(|actor| actor.strip_prefix("workflow:"))
                == Some(workflow_id))
}

async fn opening_sources(
    conn: &impl ConnectionTrait,
    org: &str,
    incidents: &[String],
) -> Result<HashMap<String, OpenedBy>, sea_orm::DbErr> {
    let rows = Entity::find()
        .select_only()
        .columns([Column::IncidentId, Column::ActorKind])
        .filter(Column::OrgId.eq(org))
        .filter(Column::IncidentId.is_in(incidents.iter().cloned()))
        .filter(Column::Kind.eq("opened"))
        .into_tuple::<(String, String)>()
        .all(conn)
        .await?;
    Ok(rows
        .into_iter()
        .filter_map(|(id, actor)| {
            let source = match actor.as_str() {
                "person" => OpenedBy::Person,
                "system" => OpenedBy::Alert,
                _ => return None,
            };
            Some((id, source))
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use config::meta::alerts::incident_workflows::Action;

    use super::*;

    #[test]
    fn matches_conditions_on_the_trigger_snapshot_and_field_key() {
        let workflow = WorkflowInput {
            name: "Page checkout".into(),
            enabled: true,
            trigger: Trigger::FieldChanged,
            trigger_field_key: Some("tier".into()),
            conditions: vec![
                Condition::Severity {
                    values: vec!["P1".into(), "P2".into()],
                },
                Condition::Service {
                    values: vec!["checkout".into()],
                },
                Condition::OpenedBy {
                    values: vec![OpenedBy::Person],
                },
                Condition::Field {
                    key: "tier".into(),
                    values: vec!["enterprise".into()],
                },
            ],
            actions: vec![Action::PageTeam {
                team_id: "team".into(),
            }],
        };
        let mut activity = activity();
        activity.kind = "field_changed".into();
        activity.detail = Some("tier".into());
        let snapshot = snapshot();
        assert!(matches(
            &workflow,
            &activity,
            &snapshot,
            Some(OpenedBy::Person)
        ));
        assert!(!matches(
            &workflow,
            &activity,
            &snapshot,
            Some(OpenedBy::Alert)
        ));
        activity.detail = Some("other".into());
        assert!(!matches(
            &workflow,
            &activity,
            &snapshot,
            Some(OpenedBy::Person)
        ));
    }

    #[test]
    fn stops_at_depth_three() {
        let mut activity = activity();
        let [template, ..] = config::meta::alerts::incident_workflows::templates();
        let workflow = template.workflow;
        assert!(matches(&workflow, &activity, &snapshot(), None));
        activity.depth = MAX_DEPTH;
        assert!(!matches(&workflow, &activity, &snapshot(), None));
    }

    #[test]
    fn excludes_own_activity_and_security_cases() {
        let mut activity = activity();
        activity.actor_kind = "workflow".into();
        activity.actor_id = Some("workflow:first".into());
        assert!(!eligible("first", &activity, &snapshot()));
        assert!(eligible("second", &activity, &snapshot()));
        let mut snapshot = snapshot();
        snapshot.security_case = true;
        assert!(!eligible("second", &activity, &snapshot));
    }

    pub(super) fn activity() -> Model {
        Model {
            id: "activity".into(),
            org_id: "org".into(),
            incident_id: "incident".into(),
            n: 1,
            kind: "opened".into(),
            occurred_at: 1,
            actor_kind: "person".into(),
            actor_id: Some("person".into()),
            snapshot: String::new(),
            detail: None,
            root_id: "activity".into(),
            depth: 0,
            created_at: 1,
        }
    }

    pub(super) fn snapshot() -> ActivitySnapshot {
        ActivitySnapshot {
            severity: "P1".into(),
            phase: "open".into(),
            owner_team_id: None,
            type_id: None,
            services: vec!["api".into(), "checkout".into()],
            fields: [("tier".into(), "enterprise".into())].into(),
            security_case: false,
            impact_start_us: None,
            impact_end_us: None,
            measured_recovery_end_us: None,
            customer_impact: None,
            cause_class: None,
            autoresolve: None,
        }
    }
}
