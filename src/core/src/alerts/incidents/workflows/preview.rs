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

use std::collections::{HashMap, HashSet};

use config::meta::alerts::{
    incident_workflows::{OpenedBy, PreviewMatch, PreviewResponse, WorkflowInput},
    incidents::ActivitySnapshot,
};
use infra::{
    db::{clock_micros, get_orm_client_rw},
    table::entity::{alert_incidents as incidents, incident_activity as activity},
};
use sea_orm::{
    ColumnTrait, Condition, ConnectionTrait, EntityTrait, QueryFilter, QueryOrder, QuerySelect,
};

const DAYS: u64 = 30;
const PREVIEW_LIMIT: usize = 30;
const PAGE_SIZE: u64 = 200;
const HISTORY_US: i64 = (DAYS * 24 * 60 * 60 * 1_000_000) as i64;

pub async fn preview(
    org: &str,
    workflow: &WorkflowInput,
    case_allowed: bool,
) -> anyhow::Result<PreviewResponse> {
    let conn = get_orm_client_rw().await;
    let now = clock_micros(conn).await?;
    let mut matched = Vec::new();
    let mut seen = HashSet::new();
    let mut cursor = None;
    loop {
        let rows = history(conn, org, workflow, now, cursor).await?;
        if rows.is_empty() {
            break;
        }
        for item in evaluate_page(conn, org, workflow, case_allowed, &rows).await? {
            if seen.insert(item.incident_id.clone()) {
                matched.push(item);
            }
            if matched.len() == PREVIEW_LIMIT {
                return Ok(PreviewResponse {
                    matched,
                    of: PREVIEW_LIMIT,
                });
            }
        }
        cursor = rows.last().map(|row| (row.occurred_at, row.id.clone()));
    }
    Ok(PreviewResponse {
        matched,
        of: PREVIEW_LIMIT,
    })
}

async fn history(
    conn: &impl ConnectionTrait,
    org: &str,
    workflow: &WorkflowInput,
    now: i64,
    cursor: Option<(i64, String)>,
) -> Result<Vec<activity::Model>, sea_orm::DbErr> {
    use activity::{Column, Entity};

    let mut query = Entity::find()
        .filter(Column::OrgId.eq(org))
        .filter(
            Column::Kind.is_in(
                workflow
                    .trigger
                    .activity_kinds()
                    .iter()
                    .map(|kind| kind.as_str()),
            ),
        )
        .filter(Column::OccurredAt.between(now - HISTORY_US, now));
    if let Some((at, id)) = cursor {
        query = query.filter(
            Condition::any().add(Column::OccurredAt.lt(at)).add(
                Condition::all()
                    .add(Column::OccurredAt.eq(at))
                    .add(Column::Id.lt(id)),
            ),
        );
    }
    query
        .order_by_desc(Column::OccurredAt)
        .order_by_desc(Column::Id)
        .limit(PAGE_SIZE)
        .all(conn)
        .await
}

async fn evaluate_page(
    conn: &impl ConnectionTrait,
    org: &str,
    workflow: &WorkflowInput,
    case_allowed: bool,
    rows: &[activity::Model],
) -> anyhow::Result<Vec<PreviewMatch>> {
    let ids: Vec<_> = rows.iter().map(|row| row.incident_id.clone()).collect();
    let incidents: HashMap<_, _> = incidents::Entity::find()
        .filter(incidents::Column::OrgId.eq(org))
        .filter(incidents::Column::Id.is_in(ids.iter().cloned()))
        .all(conn)
        .await?
        .into_iter()
        .map(|row| (row.id.clone(), row))
        .collect();
    let opened_by = super::opening_sources(conn, org, &ids).await?;
    let mut matched = Vec::new();
    for row in rows {
        let Some(incident) = incidents.get(&row.incident_id) else {
            continue;
        };
        let snapshot: ActivitySnapshot = serde_json::from_str(&row.snapshot)?;
        if let Some(item) = evaluate(
            workflow,
            row,
            &snapshot,
            incident,
            opened_by.get(&row.incident_id).copied(),
            case_allowed,
        ) {
            matched.push(item);
        }
    }
    Ok(matched)
}

fn evaluate(
    workflow: &WorkflowInput,
    row: &activity::Model,
    snapshot: &ActivitySnapshot,
    incident: &incidents::Model,
    opened_by: Option<OpenedBy>,
    case_allowed: bool,
) -> Option<PreviewMatch> {
    if !case_allowed && (snapshot.security_case || incident.security_case) {
        return None;
    }
    super::matches(workflow, row, snapshot, opened_by).then(|| PreviewMatch {
        incident_id: row.incident_id.clone(),
        title: incident.title.clone(),
        severity: snapshot.severity.clone(),
        at: row.occurred_at,
    })
}

#[cfg(test)]
mod tests {
    use config::meta::{
        alerts::{
            incident_workflows::{self, Trigger, templates},
            incidents::{ActivityKind, AutoResolveActivity},
        },
        autoresolve::{PlatformVerdict, Verdict},
    };
    use sea_orm::{ActiveModelTrait, ConnectOptions, Database, IntoActiveModel, Schema};

    use super::{
        super::tests::{activity, snapshot},
        *,
    };

    #[test]
    fn preview_evaluates_history_and_respects_both_case_markers() {
        let [template, ..] = templates();
        let workflow = template.workflow;
        let mut row = activity();
        let mut snapshot = snapshot();
        let mut incident = incidents::Model {
            title: Some("Checkout".into()),
            severity: "P2".into(),
            ..Default::default()
        };

        let item = evaluate(&workflow, &row, &snapshot, &incident, None, false).unwrap();
        assert_eq!(item.title.as_deref(), Some("Checkout"));
        assert_eq!(item.severity, "P1");

        row.kind = "severity_changed".into();
        assert!(evaluate(&workflow, &row, &snapshot, &incident, None, false).is_none());
        row.kind = "opened".into();
        incident.security_case = true;
        assert!(evaluate(&workflow, &row, &snapshot, &incident, None, false).is_none());
        incident.security_case = false;
        snapshot.security_case = true;
        assert!(evaluate(&workflow, &row, &snapshot, &incident, None, false).is_none());
        assert!(evaluate(&workflow, &row, &snapshot, &incident, None, true).is_some());
    }

    #[tokio::test]
    async fn verdict_preview_filters_recent_activity_by_the_recorded_platform_verdict() {
        let mut options = ConnectOptions::new("sqlite::memory:".to_string());
        options.max_connections(1);
        let db = Database::connect(options).await.unwrap();
        let backend = db.get_database_backend();
        let schema = Schema::new(backend);
        for table in [
            schema.create_table_from_entity(incidents::Entity),
            schema.create_table_from_entity(activity::Entity),
        ] {
            db.execute(backend.build(&table)).await.unwrap();
        }
        let base = activity();
        incidents::Model {
            id: base.incident_id.clone(),
            org_id: base.org_id.clone(),
            ..Default::default()
        }
        .into_active_model()
        .insert(&db)
        .await
        .unwrap();

        let now = 2 * HISTORY_US;
        for (n, kind, verdict, at) in [
            (
                1,
                ActivityKind::AutoResolveVerdict,
                Some(PlatformVerdict::Worse),
                now - HISTORY_US - 1,
            ),
            (
                2,
                ActivityKind::AutoResolveVerdict,
                Some(PlatformVerdict::Worse),
                now - 3,
            ),
            (
                3,
                ActivityKind::AutoResolveVerdict,
                Some(PlatformVerdict::Held),
                now - 2,
            ),
            (4, ActivityKind::AutoResolveVerdict, None, now - 1),
            (
                5,
                ActivityKind::RecoveryWorse,
                Some(PlatformVerdict::Worse),
                now,
            ),
        ] {
            let mut snapshot = snapshot();
            snapshot.autoresolve = verdict.map(|platform_verdict| AutoResolveActivity {
                run_revision: Some(1),
                platform_verdict: Some(platform_verdict),
                agent_verdict: Some(Verdict::Worse),
            });
            activity::Model {
                id: n.to_string(),
                n,
                kind: kind.as_str().into(),
                occurred_at: at,
                snapshot: serde_json::to_string(&snapshot).unwrap(),
                ..base.clone()
            }
            .into_active_model()
            .insert(&db)
            .await
            .unwrap();
        }

        let [template, ..] = templates();
        let workflow = WorkflowInput {
            trigger: Trigger::AutoResolveVerdict,
            conditions: vec![incident_workflows::Condition::Verdict {
                values: vec![PlatformVerdict::Worse],
            }],
            ..template.workflow
        };
        let rows = history(&db, &base.org_id, &workflow, now, None)
            .await
            .unwrap();
        assert_eq!(rows.iter().map(|row| row.n).collect::<Vec<_>>(), [4, 3, 2]);
        let matching = evaluate_page(&db, &base.org_id, &workflow, false, &rows)
            .await
            .unwrap();
        assert_eq!(matching.len(), 1);
        assert_eq!(matching[0].at, now - 3);
    }
}
