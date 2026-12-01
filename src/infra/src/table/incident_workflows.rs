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

use config::meta::alerts::incident_workflows::{MAX_WORKFLOWS, WorkflowInput};
use sea_orm::{
    ActiveModelTrait, ColumnTrait, ConnectionTrait, DatabaseBackend, DatabaseConnection, DbErr,
    EntityTrait, PaginatorTrait, QueryFilter, QueryOrder, Select, Statement, TransactionTrait,
    sea_query::{Expr, Func, SimpleExpr},
};

use super::{
    entity::incident_workflows::{ActiveModel, Column, Entity, Model},
    incident_field_defs::CatalogError,
};

pub async fn list(conn: &impl ConnectionTrait, org: &str) -> Result<Vec<Model>, DbErr> {
    for_org(org)
        .order_by_asc(Column::Name)
        .order_by_asc(Column::Id)
        .all(conn)
        .await
}

pub async fn matching(
    conn: &impl ConnectionTrait,
    org: &str,
    trigger: &str,
) -> Result<Vec<Model>, DbErr> {
    for_org(org)
        .filter(Column::Enabled.eq(true))
        .filter(Column::Trigger.eq(trigger))
        .order_by_asc(Column::Id)
        .all(conn)
        .await
}

pub async fn get(conn: &impl ConnectionTrait, org: &str, id: &str) -> Result<Option<Model>, DbErr> {
    for_org(org).filter(Column::Id.eq(id)).one(conn).await
}

pub async fn create(conn: &DatabaseConnection, row: Model) -> Result<Model, CatalogError> {
    let txn = conn.begin().await?;
    txn.execute(Statement::from_sql_and_values(
        DatabaseBackend::Postgres,
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        [format!("incident_workflows/{}", row.org_id).into()],
    ))
    .await?;
    if for_org(&row.org_id).count(&txn).await? >= MAX_WORKFLOWS as u64 {
        return Err(CatalogError::Invalid(format!(
            "An organization can have at most {MAX_WORKFLOWS} incident workflows"
        )));
    }
    let row = ActiveModel::from(row).insert(&txn).await?;
    txn.commit().await?;
    Ok(row)
}

pub async fn update(conn: &impl ConnectionTrait, row: Model) -> Result<Option<Model>, DbErr> {
    let rows = Entity::update_many()
        .filter(Column::OrgId.eq(row.org_id))
        .filter(Column::Id.eq(row.id))
        .col_expr(Column::Name, Expr::value(row.name))
        .col_expr(Column::Enabled, Expr::value(row.enabled))
        .col_expr(Column::Trigger, Expr::value(row.trigger))
        .col_expr(Column::TriggerFieldKey, Expr::value(row.trigger_field_key))
        .col_expr(Column::Conditions, Expr::value(row.conditions))
        .col_expr(Column::Actions, Expr::value(row.actions))
        .col_expr(Column::UpdatedBy, Expr::value(row.updated_by))
        .col_expr(Column::UpdatedAt, next_updated_at(row.updated_at))
        .exec_with_returning(conn)
        .await?;
    Ok(rows.into_iter().next())
}

pub async fn set_enabled(
    conn: &impl ConnectionTrait,
    org: &str,
    id: &str,
    enabled: bool,
    actor: &str,
    now: i64,
) -> Result<Option<Model>, DbErr> {
    let rows = Entity::update_many()
        .filter(Column::OrgId.eq(org))
        .filter(Column::Id.eq(id))
        .col_expr(Column::Enabled, Expr::value(enabled))
        .col_expr(
            Column::UpdatedBy,
            Expr::case(Column::Enabled.ne(enabled), actor)
                .finally(Expr::col(Column::UpdatedBy))
                .into(),
        )
        .col_expr(
            Column::UpdatedAt,
            Expr::case(Column::Enabled.ne(enabled), next_updated_at(now))
                .finally(Expr::col(Column::UpdatedAt))
                .into(),
        )
        .exec_with_returning(conn)
        .await?;
    Ok(rows.into_iter().next())
}

pub async fn delete(conn: &impl ConnectionTrait, org: &str, id: &str) -> Result<bool, DbErr> {
    let result = Entity::delete_many()
        .filter(Column::OrgId.eq(org))
        .filter(Column::Id.eq(id))
        .exec(conn)
        .await?;
    Ok(result.rows_affected == 1)
}

pub async fn delete_by_org(conn: &impl ConnectionTrait, org: &str) -> Result<(), DbErr> {
    Entity::delete_many()
        .filter(Column::OrgId.eq(org))
        .exec(conn)
        .await?;
    Ok(())
}

pub fn input(row: &Model) -> Result<WorkflowInput, DbErr> {
    let invalid = |error: &dyn std::fmt::Display| DbErr::Custom(error.to_string());
    Ok(WorkflowInput {
        name: row.name.clone(),
        enabled: row.enabled,
        trigger: row.trigger.parse().map_err(|error| invalid(&error))?,
        trigger_field_key: row.trigger_field_key.clone(),
        conditions: serde_json::from_str(&row.conditions).map_err(|error| invalid(&error))?,
        actions: serde_json::from_str(&row.actions).map_err(|error| invalid(&error))?,
    })
}

fn for_org(org: &str) -> Select<Entity> {
    Entity::find().filter(Column::OrgId.eq(org))
}

fn next_updated_at(now: i64) -> SimpleExpr {
    // The timestamp also fences enqueues evaluated against an earlier workflow.
    Func::greatest([Expr::col(Column::UpdatedAt).add(1), Expr::value(now)]).into()
}
