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
    action_items::ActionItemState,
    incidents::{IncidentEvent, IncidentTopology, affected_services},
    reviews::ReviewState,
};
use sea_orm::{
    ColumnTrait, ConnectionTrait, DbErr, EntityTrait, FromQueryResult, QueryFilter, QueryOrder,
    QuerySelect, Select,
};
use serde::Deserialize;

use super::{
    alert_incidents::{IncidentAlertCounts, get_alert_counts_with},
    entity::{
        alert_incidents as incidents, incident_action_items as items, incident_events as events,
        incident_reviews as reviews, rca_runs as runs,
    },
    incident_events,
};

pub struct Population<'a> {
    pub org: &'a str,
    pub start: i64,
    pub end: i64,
    pub team: Option<&'a str>,
    pub can_read_cases: bool,
}

#[derive(FromQueryResult)]
pub struct IncidentRow {
    pub id: String,
    pub first_alert_at: i64,
    pub impact_start_at: Option<i64>,
    pub acknowledged_at: Option<i64>,
    pub mitigated_at: Option<i64>,
    pub resolved_at: Option<i64>,
    pub severity: String,
    pub customer_impact: Option<String>,
    pub group_fingerprint: Option<String>,
    pub cause_reviewed_at: Option<i64>,
    pub cause_reviewed_by: Option<String>,
    pub assigned_to: Option<String>,
    pub security_case: bool,
    pub resolution_cause: Option<String>,
    pub group_values: serde_json::Value,
    pub topology_context: Option<serde_json::Value>,
}

#[derive(Default)]
pub struct RelatedRows {
    pub events: HashMap<String, Vec<IncidentEvent>>,
    pub action_items: HashMap<String, Vec<ActionRow>>,
    pub reviews: HashMap<String, ReviewCounts>,
    pub alerts: HashMap<String, IncidentAlertCounts>,
    pub results: HashMap<String, Vec<String>>,
}

#[derive(Default)]
pub struct ReviewCounts {
    pub overdue: usize,
    pub required: usize,
    pub on_time: usize,
}

#[derive(FromQueryResult)]
pub struct ActionRow {
    pub id: String,
    pub incident_id: String,
    pub title: String,
    pub kind: String,
    pub state: String,
    pub owner_team_id: Option<String>,
    pub due_at: Option<i64>,
    pub done_at: Option<i64>,
}

#[derive(FromQueryResult)]
struct EventRow {
    incident_id: String,
    events: serde_json::Value,
}

pub async fn population(
    db: &impl ConnectionTrait,
    scope: &Population<'_>,
    after: Option<&str>,
    page_size: u64,
) -> Result<Vec<IncidentRow>, DbErr> {
    let mut query = using_scope(scope);
    if let Some(after) = after {
        query = query.filter(incidents::Column::Id.gt(after));
    }
    query
        .select_only()
        .columns([
            incidents::Column::Id,
            incidents::Column::FirstAlertAt,
            incidents::Column::ImpactStartAt,
            incidents::Column::AcknowledgedAt,
            incidents::Column::MitigatedAt,
            incidents::Column::ResolvedAt,
            incidents::Column::Severity,
            incidents::Column::CustomerImpact,
            incidents::Column::GroupFingerprint,
            incidents::Column::CauseReviewedAt,
            incidents::Column::CauseReviewedBy,
            incidents::Column::AssignedTo,
            incidents::Column::SecurityCase,
            incidents::Column::ResolutionCause,
            incidents::Column::GroupValues,
            incidents::Column::TopologyContext,
        ])
        .order_by_asc(incidents::Column::Id)
        .limit(page_size)
        .into_model()
        .all(db)
        .await
}

pub async fn visible_ids(
    db: &impl ConnectionTrait,
    scope: &Population<'_>,
) -> Result<HashSet<String>, DbErr> {
    Ok(using_scope(scope)
        .select_only()
        .column(incidents::Column::Id)
        .into_tuple::<String>()
        .all(db)
        .await?
        .into_iter()
        .collect())
}

pub async fn related(
    db: &impl ConnectionTrait,
    org: &str,
    ids: &[String],
    now: i64,
) -> Result<RelatedRows, DbErr> {
    let (events, action_items, reviews, alerts, results) = tokio::try_join!(
        events(db, org, ids),
        action_items(db, org, ids),
        review_counts(db, org, ids, now),
        alert_counts(db, ids),
        results(db, org, ids),
    )?;
    Ok(RelatedRows {
        events,
        action_items,
        reviews,
        alerts,
        results,
    })
}

pub fn matches_service(row: &IncidentRow, service: Option<&str>) -> bool {
    let Some(service) = service else {
        return true;
    };
    let topology =
        row.topology_context
            .as_ref()
            .and_then(|raw| match IncidentTopology::deserialize(raw) {
                Ok(topology) => Some(topology),
                Err(error) => {
                    log::warn!(
                        "[incidents] invalid topology in Insights for {}: {error}",
                        row.id
                    );
                    None
                }
            });
    affected_services(&row.group_values, topology.as_ref())
        .iter()
        .any(|name| name == service)
}

fn using_scope(scope: &Population<'_>) -> Select<incidents::Entity> {
    let mut query = incidents::Entity::find()
        .filter(incidents::Column::OrgId.eq(scope.org))
        .filter(incidents::Column::FirstAlertAt.between(scope.start, scope.end))
        .filter(incidents::Column::ArchivedAt.is_null())
        .filter(incidents::Column::MergedIntoId.is_null());
    if !scope.can_read_cases {
        query = query.filter(incidents::Column::SecurityCase.eq(false));
    }
    if let Some(team) = scope.team {
        query = query.filter(incidents::Column::OwnerTeamId.eq(team));
    }
    query
}

async fn events(
    db: &impl ConnectionTrait,
    org: &str,
    ids: &[String],
) -> Result<HashMap<String, Vec<IncidentEvent>>, DbErr> {
    let rows = events::Entity::find()
        .select_only()
        .columns([events::Column::IncidentId, events::Column::Events])
        .filter(events::Column::OrgId.eq(org))
        .filter(events::Column::IncidentId.is_in(ids.iter().map(String::as_str)))
        .into_model::<EventRow>()
        .all(db)
        .await?;
    Ok(rows
        .into_iter()
        .map(|row| {
            let timeline = incident_events::visible_events(org, &row.incident_id, &row.events);
            (row.incident_id, timeline)
        })
        .collect())
}

async fn action_items(
    db: &impl ConnectionTrait,
    org: &str,
    ids: &[String],
) -> Result<HashMap<String, Vec<ActionRow>>, DbErr> {
    let rows = items::Entity::find()
        .select_only()
        .columns([
            items::Column::Id,
            items::Column::IncidentId,
            items::Column::Title,
            items::Column::Kind,
            items::Column::State,
            items::Column::OwnerTeamId,
            items::Column::DueAt,
            items::Column::DoneAt,
        ])
        .filter(items::Column::OrgId.eq(org))
        .filter(items::Column::IncidentId.is_in(ids.iter().map(String::as_str)))
        .filter(items::Column::DeletedAt.is_null())
        .filter(
            items::Column::State.is_in(
                [
                    ActionItemState::Open,
                    ActionItemState::InProgress,
                    ActionItemState::Done,
                ]
                .map(ActionItemState::as_str),
            ),
        )
        .into_model::<ActionRow>()
        .all(db)
        .await?;
    let mut by_incident = HashMap::<_, Vec<_>>::new();
    for row in rows {
        by_incident
            .entry(row.incident_id.clone())
            .or_default()
            .push(row);
    }
    Ok(by_incident)
}

async fn review_counts(
    db: &impl ConnectionTrait,
    org: &str,
    ids: &[String],
    now: i64,
) -> Result<HashMap<String, ReviewCounts>, DbErr> {
    let rows = reviews::Entity::find()
        .select_only()
        .columns([
            reviews::Column::IncidentId,
            reviews::Column::State,
            reviews::Column::DueAt,
            reviews::Column::PublishedAt,
        ])
        .filter(reviews::Column::OrgId.eq(org))
        .filter(reviews::Column::IncidentId.is_in(ids.iter().map(String::as_str)))
        .filter(reviews::Column::Required.eq(true))
        .filter(reviews::Column::DeletedAt.is_null())
        .filter(
            reviews::Column::DueAt
                .lt(now)
                .or(reviews::Column::PublishedAt.is_not_null()),
        )
        .into_tuple::<(String, String, Option<i64>, Option<i64>)>()
        .all(db)
        .await?;
    let mut by_incident = HashMap::<_, ReviewCounts>::new();
    for (id, state, due_at, published_at) in rows {
        let counts = by_incident.entry(id).or_default();
        counts.required += 1;
        if published_at.is_some_and(|published| due_at.is_none_or(|due| published <= due)) {
            counts.on_time += 1;
        }
        if due_at.is_some_and(|due| due < now)
            && [ReviewState::Draft.as_str(), ReviewState::InReview.as_str()]
                .contains(&state.as_str())
        {
            counts.overdue += 1;
        }
    }
    Ok(by_incident)
}

async fn alert_counts(
    db: &impl ConnectionTrait,
    ids: &[String],
) -> Result<HashMap<String, IncidentAlertCounts>, DbErr> {
    get_alert_counts_with(db, ids)
        .await
        .map_err(|error| DbErr::Custom(error.to_string()))
}

async fn results(
    db: &impl ConnectionTrait,
    org: &str,
    ids: &[String],
) -> Result<HashMap<String, Vec<String>>, DbErr> {
    let rows = runs::Entity::find()
        .select_only()
        .columns([runs::Column::IncidentId, runs::Column::Result])
        .filter(runs::Column::OrgId.eq(org))
        .filter(runs::Column::IncidentId.is_in(ids.iter().map(String::as_str)))
        .filter(runs::Column::Result.is_not_null())
        .filter(runs::Column::Fenced.eq(false))
        .into_tuple::<(String, String)>()
        .all(db)
        .await?;
    let mut by_incident = HashMap::<_, Vec<_>>::new();
    for (id, result) in rows {
        by_incident.entry(id).or_default().push(result);
    }
    Ok(by_incident)
}
