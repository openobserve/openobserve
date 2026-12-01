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

use sea_orm::{
    ActiveModelTrait, ColumnTrait, Condition, DatabaseTransaction, EntityTrait, JoinType,
    QueryFilter, QueryOrder, QuerySelect, RelationTrait, TryInsertResult,
    sea_query::{Expr, LockType, OnConflict},
};
use serde::{Deserialize, Serialize};

use super::entity::{
    alert_incidents,
    incident_reviews::{ActiveModel, Column, Entity, Model, Relation},
};
use crate::db::get_orm_client_rw;

#[derive(Serialize, Deserialize)]
pub struct Cursor {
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
        serde_json::from_str(&json).ok()
    }

    fn after(&self) -> Condition {
        let same_date = Condition::all().add(Column::Id.gt(&self.id));
        match self.due_at {
            Some(due_at) => Condition::any()
                .add(Column::DueAt.is_null())
                .add(Column::DueAt.gt(due_at))
                .add(same_date.add(Column::DueAt.eq(due_at))),
            None => same_date.add(Column::DueAt.is_null()),
        }
    }
}

pub struct ListFilter<'a> {
    pub state: Option<&'a str>,
    pub due_before: Option<i64>,
    pub team: Option<&'a str>,
    pub after: Option<Cursor>,
    pub limit: u64,
    pub include_cases: bool,
}

pub async fn get(org: &str, incident: &str) -> Result<Option<Model>, sea_orm::DbErr> {
    by_incident(org, incident)
        .one(get_orm_client_rw().await)
        .await
}

pub async fn get_locked_in(
    txn: &DatabaseTransaction,
    org: &str,
    incident: &str,
) -> Result<Option<Model>, sea_orm::DbErr> {
    by_incident(org, incident)
        .lock(LockType::Update)
        .one(txn)
        .await
}

pub async fn get_by_id_locked_in(
    txn: &DatabaseTransaction,
    org: &str,
    id: &str,
) -> Result<Option<Model>, sea_orm::DbErr> {
    Entity::find_by_id(id)
        .filter(Column::OrgId.eq(org))
        .filter(Column::DeletedAt.is_null())
        .lock(LockType::Update)
        .one(txn)
        .await
}

pub async fn incident_for_review(org: &str, id: &str) -> Result<Option<String>, sea_orm::DbErr> {
    Entity::find_by_id(id)
        .select_only()
        .column(Column::IncidentId)
        .filter(Column::OrgId.eq(org))
        .filter(Column::DeletedAt.is_null())
        .into_tuple()
        .one(get_orm_client_rw().await)
        .await
}

pub async fn save_deliveries_in(
    txn: &DatabaseTransaction,
    row: &Model,
    deliveries: String,
) -> Result<(), sea_orm::DbErr> {
    Entity::update_many()
        .col_expr(Column::Deliveries, Expr::value(deliveries))
        .filter(Column::Id.eq(&row.id))
        .filter(Column::OrgId.eq(&row.org_id))
        .exec(txn)
        .await?;
    Ok(())
}

pub async fn delivery_reconcile_page(
    org: &str,
    after: &str,
    limit: u64,
) -> Result<Vec<(String, i32, String)>, sea_orm::DbErr> {
    Entity::find()
        .join(JoinType::InnerJoin, Relation::Incident.def())
        .select_only()
        .columns([Column::Id, Column::ApprovedVersion, Column::Deliveries])
        .filter(Column::OrgId.eq(org))
        .filter(alert_incidents::Column::OrgId.eq(org))
        .filter(Column::DeletedAt.is_null())
        .filter(alert_incidents::Column::ArchivedAt.is_null())
        .filter(Column::ApprovedVersion.is_not_null())
        .filter(Column::Deliveries.is_not_null())
        .filter(Column::Id.gt(after))
        .order_by_asc(Column::Id)
        .limit(limit)
        .into_tuple()
        .all(get_orm_client_rw().await)
        .await
}

pub async fn insert_draft_in(
    txn: &DatabaseTransaction,
    row: Model,
) -> Result<bool, sea_orm::DbErr> {
    let result = Entity::insert(ActiveModel::from(row))
        .on_conflict(
            OnConflict::columns([Column::OrgId, Column::IncidentId])
                .do_nothing()
                .to_owned(),
        )
        .do_nothing()
        .exec(txn)
        .await?;
    Ok(matches!(result, TryInsertResult::Inserted(_)))
}

pub async fn update_in(
    txn: &DatabaseTransaction,
    row: Model,
    expected_version: i32,
    expected_state: &str,
) -> Result<bool, sea_orm::DbErr> {
    let org = row.org_id.clone();
    let id = row.id.clone();
    let result = Entity::update_many()
        .set(ActiveModel::from(row).reset_all())
        .filter(Column::Id.eq(id))
        .filter(Column::OrgId.eq(org))
        .filter(Column::DeletedAt.is_null())
        .filter(Column::Version.eq(expected_version))
        .filter(Column::State.eq(expected_state))
        .exec(txn)
        .await?;
    Ok(result.rows_affected == 1)
}

pub async fn list_page(org: &str, filter: ListFilter<'_>) -> Result<Vec<Model>, sea_orm::DbErr> {
    let mut query = Entity::find()
        .join(JoinType::InnerJoin, Relation::Incident.def())
        .filter(Column::OrgId.eq(org))
        .filter(alert_incidents::Column::OrgId.eq(org))
        .filter(Column::DeletedAt.is_null());
    if !filter.include_cases {
        query = query.filter(alert_incidents::Column::SecurityCase.eq(false));
    }
    if let Some(state) = filter.state {
        query = query.filter(Column::State.eq(state));
    }
    if let Some(due_before) = filter.due_before {
        query = query.filter(Column::DueAt.lt(due_before));
    }
    if let Some(team) = filter.team {
        query = query.filter(alert_incidents::Column::OwnerTeamId.eq(team));
    }
    if let Some(cursor) = filter.after {
        query = query.filter(cursor.after());
    }
    query
        .order_by_asc(Expr::col((Entity, Column::DueAt)).is_null())
        .order_by_asc(Column::DueAt)
        .order_by_asc(Column::Id)
        .limit(filter.limit)
        .all(get_orm_client_rw().await)
        .await
}

pub async fn states_for_incidents(
    org: &str,
    ids: &[String],
    include_cases: bool,
) -> Result<HashMap<String, String>, sea_orm::DbErr> {
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    let mut query = Entity::find()
        .join(JoinType::InnerJoin, Relation::Incident.def())
        .select_only()
        .columns([Column::IncidentId, Column::State])
        .filter(Column::OrgId.eq(org))
        .filter(alert_incidents::Column::OrgId.eq(org))
        .filter(Column::IncidentId.is_in(ids.iter().cloned()))
        .filter(Column::DeletedAt.is_null());
    if !include_cases {
        query = query.filter(alert_incidents::Column::SecurityCase.eq(false));
    }
    Ok(query
        .into_tuple::<(String, String)>()
        .all(get_orm_client_rw().await)
        .await?
        .into_iter()
        .collect())
}

fn by_incident(org: &str, incident: &str) -> sea_orm::Select<Entity> {
    Entity::find()
        .filter(Column::OrgId.eq(org))
        .filter(Column::IncidentId.eq(incident))
        .filter(Column::DeletedAt.is_null())
}
