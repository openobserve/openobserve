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

use std::{fmt::Display, str::FromStr};

use config::meta::alerts::{
    action_items::{ActionItem, ActionItemKind, ActionItemState},
    incidents::IncidentSeverity,
    reviews::PublishedActionItem,
};
use sea_orm::{
    ActiveModelTrait, ColumnTrait, Condition, ConnectionTrait, DatabaseTransaction, DbErr,
    EntityTrait, FromQueryResult, JoinType, QueryFilter, QueryOrder, QuerySelect, RelationTrait,
    Select,
    sea_query::{Expr, Func, LikeExpr, LockType},
};
use serde::{Deserialize, Serialize};

use super::{
    ai_chat_sessions::escape_like,
    entity::{
        alert_incidents,
        incident_action_items::{ActiveModel, Column, Entity, Model, Relation},
    },
};
use crate::db::get_orm_client_rw;

#[derive(Clone, Serialize, Deserialize)]
pub struct Cursor {
    pub priority: String,
    pub due_at: Option<i64>,
    pub id: String,
}

impl Cursor {
    pub fn encode(&self) -> Result<String, serde_json::Error> {
        Ok(config::utils::base64::encode_url(&serde_json::to_string(
            self,
        )?))
    }

    pub fn decode(raw: &str) -> Option<Self> {
        let json = config::utils::base64::decode_url(raw).ok()?;
        let cursor: Self = serde_json::from_str(&json).ok()?;
        let priority: IncidentSeverity = cursor.priority.parse().ok()?;
        (priority.as_str() == cursor.priority && !cursor.id.is_empty()).then_some(cursor)
    }

    fn after(&self) -> Condition {
        let same_date = Condition::all().add(Column::Id.gt(&self.id));
        let later_due = match self.due_at {
            Some(due_at) => Condition::any()
                .add(Column::DueAt.is_null())
                .add(Column::DueAt.gt(due_at))
                .add(same_date.add(Column::DueAt.eq(due_at))),
            None => same_date.add(Column::DueAt.is_null()),
        };
        Condition::any()
            .add(Column::Priority.gt(&self.priority))
            .add(
                Condition::all()
                    .add(Column::Priority.eq(&self.priority))
                    .add(later_due),
            )
    }
}

impl From<&Model> for Cursor {
    fn from(row: &Model) -> Self {
        Self {
            priority: row.priority.clone(),
            due_at: row.due_at,
            id: row.id.clone(),
        }
    }
}

pub struct ListFilter<'a> {
    pub states: &'a [ActionItemState],
    pub owner_team: Option<&'a str>,
    pub owner: Option<&'a str>,
    pub kind: Option<ActionItemKind>,
    pub overdue: Option<bool>,
    pub q: Option<&'a str>,
    pub incident_from: Option<i64>,
    pub incident_to: Option<i64>,
    pub now: i64,
    pub after: Option<Cursor>,
    pub limit: u64,
    pub include_cases: bool,
}

#[derive(FromQueryResult)]
struct ReviewItem {
    title: String,
    owner_email: Option<String>,
    owner_team_id: Option<String>,
    due_at: Option<i64>,
    state: String,
    total: i64,
}

pub async fn get(org: &str, id: &str) -> Result<Option<Model>, DbErr> {
    get_in(get_orm_client_rw().await, org, id).await
}

pub async fn get_in<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    id: &str,
) -> Result<Option<Model>, DbErr> {
    by_id(org, id).one(conn).await
}

pub async fn get_locked_in(
    txn: &DatabaseTransaction,
    org: &str,
    id: &str,
) -> Result<Option<Model>, DbErr> {
    by_id(org, id).lock(LockType::Update).one(txn).await
}

pub async fn get_tracker_locked_in(
    txn: &DatabaseTransaction,
    org: &str,
    id: &str,
) -> Result<Option<Model>, DbErr> {
    Entity::find_by_id(id)
        .filter(Column::OrgId.eq(org))
        .lock(LockType::Update)
        .one(txn)
        .await
}

pub async fn insert_in(txn: &DatabaseTransaction, row: Model) -> Result<(), DbErr> {
    Entity::insert(ActiveModel::from(row)).exec(txn).await?;
    Ok(())
}

pub async fn update_in(
    txn: &DatabaseTransaction,
    row: Model,
    expected_updated_at: i64,
) -> Result<bool, DbErr> {
    let org = row.org_id.clone();
    let id = row.id.clone();
    let result = Entity::update_many()
        .set(ActiveModel::from(row).reset_all())
        .filter(Column::OrgId.eq(org))
        .filter(Column::Id.eq(id))
        .filter(Column::UpdatedAt.eq(expected_updated_at))
        .filter(Column::DeletedAt.is_null())
        .exec(txn)
        .await?;
    Ok(result.rows_affected == 1)
}

pub async fn update_tracker_in(txn: &DatabaseTransaction, row: &Model) -> Result<(), DbErr> {
    Entity::update_many()
        .col_expr(Column::TrackerKey, Expr::value(row.tracker_key.clone()))
        .col_expr(Column::TrackerUrl, Expr::value(row.tracker_url.clone()))
        .col_expr(Column::TrackerState, Expr::value(row.tracker_state.clone()))
        .col_expr(Column::UpdatedAt, Expr::value(row.updated_at))
        .filter(Column::OrgId.eq(&row.org_id))
        .filter(Column::Id.eq(&row.id))
        .exec(txn)
        .await?;
    Ok(())
}

pub async fn list_for_incident<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    incident: &str,
) -> Result<Vec<Model>, DbErr> {
    ordered(live_items(org).filter(Column::IncidentId.eq(incident)))
        .all(conn)
        .await
}

pub async fn review_items(
    conn: &impl ConnectionTrait,
    org: &str,
    incident: &str,
    limit: u64,
) -> Result<(Vec<PublishedActionItem>, usize), DbErr> {
    let items = ordered(
        live_items(org)
            .filter(Column::IncidentId.eq(incident))
            .filter(Column::State.ne(ActionItemState::Proposed.as_str())),
    )
    .select_only()
    .columns([
        Column::Title,
        Column::OwnerEmail,
        Column::OwnerTeamId,
        Column::DueAt,
        Column::State,
    ])
    .column_as(Expr::cust("COUNT(*) OVER ()"), "total")
    .limit(limit)
    .into_model::<ReviewItem>()
    .all(conn)
    .await?;
    let omitted = items
        .first()
        .map_or(0, |item| (item.total as usize).saturating_sub(items.len()));
    let projection = items
        .into_iter()
        .map(|item| PublishedActionItem {
            title: item.title,
            owner: item.owner_email.or(item.owner_team_id),
            due_at: item.due_at,
            state: item.state,
        })
        .collect();
    Ok((projection, omitted))
}

pub async fn list_page(org: &str, filter: ListFilter<'_>) -> Result<Vec<Model>, DbErr> {
    let mut query = live_items(org)
        .join(JoinType::InnerJoin, Relation::Incident.def())
        .filter(alert_incidents::Column::OrgId.eq(org));
    if !filter.include_cases {
        query = query.filter(alert_incidents::Column::SecurityCase.eq(false));
    }
    if !filter.states.is_empty() {
        query = query.filter(
            Column::State.is_in(filter.states.iter().copied().map(ActionItemState::as_str)),
        );
    }
    if let Some(team) = filter.owner_team {
        query = query.filter(Column::OwnerTeamId.eq(team));
    }
    if let Some(owner) = filter.owner {
        query = query.filter(Column::OwnerEmail.eq(owner));
    }
    if let Some(kind) = filter.kind {
        query = query.filter(Column::Kind.eq(kind.as_str()));
    }
    if let Some(overdue) = filter.overdue {
        let condition = if overdue {
            Condition::all().add(Column::DueAt.lt(filter.now))
        } else {
            Condition::any()
                .add(Column::DueAt.gte(filter.now))
                .add(Column::DueAt.is_null())
        };
        query = query.filter(condition);
    }
    if let Some(q) = filter.q {
        let pattern = format!("%{}%", escape_like(&q.to_lowercase()));
        let like = |column: Column| {
            Expr::expr(Func::lower(Expr::col((Entity, column))))
                .like(LikeExpr::new(&pattern).escape('\\'))
        };
        query = query.filter(
            Condition::any()
                .add(like(Column::Title))
                .add(like(Column::Detail))
                .add(like(Column::TrackerKey)),
        );
    }
    if let Some(from) = filter.incident_from {
        query = query.filter(alert_incidents::Column::CreatedAt.gte(from));
    }
    if let Some(to) = filter.incident_to {
        query = query.filter(alert_incidents::Column::CreatedAt.lt(to));
    }
    if let Some(cursor) = filter.after {
        query = query.filter(cursor.after());
    }
    ordered(query)
        .limit(filter.limit)
        .all(get_orm_client_rw().await)
        .await
}

pub async fn tombstone_in(
    txn: &DatabaseTransaction,
    row: Model,
    expected_updated_at: i64,
) -> Result<bool, DbErr> {
    let result = Entity::update_many()
        .col_expr(Column::DeletedAt, Expr::value(row.deleted_at))
        .col_expr(Column::UpdatedAt, Expr::value(row.updated_at))
        .filter(Column::OrgId.eq(row.org_id))
        .filter(Column::Id.eq(row.id))
        .filter(Column::UpdatedAt.eq(expected_updated_at))
        .filter(Column::DeletedAt.is_null())
        .exec(txn)
        .await?;
    Ok(result.rows_affected == 1)
}

/// The caller holds the incident lock so proposal retries cannot race the first insert.
pub async fn origin_exists_in(
    txn: &DatabaseTransaction,
    org: &str,
    origin_ref: &str,
) -> Result<bool, DbErr> {
    Ok(Entity::find()
        .filter(Column::OrgId.eq(org))
        .filter(Column::OriginRef.eq(origin_ref))
        .select_only()
        .column(Column::Id)
        .into_tuple::<String>()
        .one(txn)
        .await?
        .is_some())
}

pub async fn delete_by_org<C: ConnectionTrait>(conn: &C, org: &str) -> Result<(), DbErr> {
    Entity::delete_many()
        .filter(Column::OrgId.eq(org))
        .exec(conn)
        .await?;
    Ok(())
}

pub fn to_action_item(row: Model) -> Result<ActionItem, DbErr> {
    let tracker_state = row.tracker_state.as_deref().map(parse).transpose()?;
    let tracker_url = row.tracker_url.filter(|_| row.tracker_key.is_some());
    Ok(ActionItem {
        id: row.id,
        org_id: row.org_id,
        incident_id: row.incident_id,
        title: row.title,
        detail: row.detail,
        kind: parse(&row.kind)?,
        priority: parse(&row.priority)?,
        state: parse(&row.state)?,
        owner_email: row.owner_email,
        owner_team_id: row.owner_team_id,
        due_at: row.due_at,
        done_at: row.done_at,
        done_by: row.done_by,
        done_proof: row.done_proof,
        tracker_kind: row.tracker_kind,
        tracker_key: row.tracker_key,
        tracker_url,
        tracker_state,
        origin: parse(&row.origin)?,
        origin_ref: row.origin_ref,
        cause_class: row.cause_class,
        service_name: row.service_name,
        created_by: row.created_by,
        created_at: row.created_at,
        updated_at: row.updated_at,
        deleted_at: row.deleted_at,
        suggested_owner_email: None,
        suggested_due_at: None,
        overdue: false,
        recurrence_count: None,
        recurrences_since_done: None,
    })
}

fn live_items(org: &str) -> Select<Entity> {
    Entity::find()
        .filter(Column::OrgId.eq(org))
        .filter(Column::DeletedAt.is_null())
}

fn by_id(org: &str, id: &str) -> Select<Entity> {
    live_items(org).filter(Column::Id.eq(id))
}

fn ordered(query: Select<Entity>) -> Select<Entity> {
    query
        .order_by_asc(Column::Priority)
        .order_by_asc(Expr::col((Entity, Column::DueAt)).is_null())
        .order_by_asc(Column::DueAt)
        .order_by_asc(Column::Id)
}

fn parse<T: FromStr<Err: Display>>(value: &str) -> Result<T, DbErr> {
    value
        .parse::<T>()
        .map_err(|err| DbErr::Type(err.to_string()))
}
