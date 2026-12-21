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

//! `autoresolve`: saved AutoResolve definitions; `autoresolve_triggers` holds what starts them.

use std::collections::HashMap;

use config::meta::autoresolve::TriggerKind;
use sea_orm::{
    ActiveModelTrait, ColumnTrait, ConnectionTrait, DbErr, EntityTrait, QueryFilter, QueryOrder,
    QuerySelect, Set, SqlErr, UpdateMany,
    sea_query::{Expr, SimpleExpr},
};

use super::{
    autoresolve_triggers,
    entity::{
        autoresolve::{ActiveModel, Column, Entity, Model},
        autoresolve_triggers::Model as TriggerModel,
    },
};
use crate::{
    db::{get_orm_client_ro, get_orm_client_rw},
    errors::{DbError, Error},
};

/// The row a saved AutoResolve is inserted as.
#[derive(Debug, Clone)]
pub struct NewAutoResolve {
    pub id: String,
    pub org: String,
    pub region: String,
    pub name: String,
    pub goal: String,
    /// A JSON array of connection ids.
    pub connection_ids: String,
    /// A JSON object of connection id to name, so a connection removed later keeps its name.
    pub connection_names: String,
    pub created_by: String,
    pub from_run_id: Option<String>,
    pub now_us: i64,
}

/// Columns an update sets; `None` leaves a column alone.
#[derive(Debug, Clone, Default)]
pub struct AutoResolvePatch {
    pub name: Option<String>,
    pub goal: Option<String>,
    pub connection_ids: Option<String>,
    pub connection_names: Option<String>,
    pub updated_at_us: i64,
    /// Writes only while the row still has this `updated_at_us`, so a write based on a stale
    /// read misses.
    pub if_updated_at_us: Option<i64>,
}

impl AutoResolvePatch {
    fn apply(self, update: UpdateMany<Entity>) -> UpdateMany<Entity> {
        let update = update.col_expr(Column::UpdatedAtUs, Expr::value(self.updated_at_us));
        let update = set(update, Column::Name, self.name);
        let update = set(update, Column::Goal, self.goal);
        let update = set(update, Column::ConnectionIds, self.connection_ids);
        set(update, Column::ConnectionNames, self.connection_names)
    }
}

/// A switched-on link of this region with the AutoResolve it starts.
#[derive(Debug, Clone)]
pub struct Triggered {
    pub link: TriggerModel,
    pub autoresolve: Model,
}

/// A taken `(org, name)` fails with `DbError::UniqueViolation`.
pub async fn insert(flow: NewAutoResolve) -> Result<Model, Error> {
    insert_with(get_orm_client_rw().await, flow).await
}

// Links live in `autoresolve_triggers`; the unread `trigger_*` columns are NOT NULL, so a row
// still writes "a person starts it" into them.
pub async fn insert_with<C: ConnectionTrait>(
    conn: &C,
    flow: NewAutoResolve,
) -> Result<Model, Error> {
    ActiveModel {
        id: Set(flow.id),
        org: Set(flow.org),
        region: Set(flow.region),
        name: Set(flow.name),
        goal: Set(flow.goal),
        connection_ids: Set(flow.connection_ids),
        connection_names: Set(flow.connection_names),
        trigger_kind: Set(TriggerKind::Person.as_str().to_string()),
        trigger_alert_id: Set(None),
        trigger_enabled: Set(false),
        trigger_approved_by: Set(None),
        trigger_approved_at_us: Set(None),
        created_by: Set(flow.created_by),
        created_at_us: Set(flow.now_us),
        updated_at_us: Set(flow.now_us),
        from_run_id: Set(flow.from_run_id),
    }
    .insert(conn)
    .await
    .map_err(unique_violation)
}

pub async fn get(org: &str, id: &str) -> Result<Option<Model>, Error> {
    get_with(get_orm_client_rw().await, org, id).await
}

pub async fn get_with<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    id: &str,
) -> Result<Option<Model>, Error> {
    Ok(Entity::find_by_id(id.to_string())
        .filter(Column::Org.eq(org))
        .one(conn)
        .await?)
}

/// Reads the saved AutoResolve under a row lock, except on SQLite, which serializes writers.
pub async fn locked(
    txn: &sea_orm::DatabaseTransaction,
    org: &str,
    id: &str,
) -> Result<Option<Model>, Error> {
    let mut query = Entity::find_by_id(id.to_string()).filter(Column::Org.eq(org));
    if txn.get_database_backend() != sea_orm::DatabaseBackend::Sqlite {
        query = query.lock(sea_orm::sea_query::LockType::Update);
    }
    Ok(query.one(txn).await?)
}

pub async fn list(org: &str) -> Result<Vec<Model>, Error> {
    Ok(Entity::find()
        .filter(Column::Org.eq(org))
        .order_by_asc(Column::Name)
        .all(get_orm_client_ro().await)
        .await?)
}

/// The AutoResolves with a link to one of these alerts, whatever its kind or switch, by name.
pub async fn list_for_alerts(org: &str, alert_ids: &[String]) -> Result<Vec<Model>, Error> {
    list_for_alerts_with(get_orm_client_rw().await, org, alert_ids).await
}

pub async fn list_for_alerts_with<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    alert_ids: &[String],
) -> Result<Vec<Model>, Error> {
    let links = autoresolve_triggers::list_for_alerts_with(conn, org, alert_ids).await?;
    if links.is_empty() {
        return Ok(vec![]);
    }
    Ok(Entity::find()
        .filter(Column::Org.eq(org))
        .filter(Column::Id.is_in(links.into_iter().map(|l| l.autoresolve_id)))
        .order_by_asc(Column::Name)
        .all(conn)
        .await?)
}

/// The switched-on links of this region for this kind and alert with their AutoResolves, oldest
/// link first, so every node tries the same AutoResolve first.
pub async fn list_triggered(
    org: &str,
    region: &str,
    kind: TriggerKind,
    alert_id: &str,
) -> Result<Vec<Triggered>, Error> {
    list_triggered_with(get_orm_client_rw().await, org, region, kind, alert_id).await
}

pub async fn list_triggered_with<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    region: &str,
    kind: TriggerKind,
    alert_id: &str,
) -> Result<Vec<Triggered>, Error> {
    let links = autoresolve_triggers::list_enabled_with(conn, org, region, kind, alert_id).await?;
    if links.is_empty() {
        return Ok(vec![]);
    }
    let mut rows: HashMap<String, Model> = Entity::find()
        .filter(Column::Org.eq(org))
        .filter(Column::Id.is_in(links.iter().map(|l| l.autoresolve_id.clone())))
        .all(conn)
        .await?
        .into_iter()
        .map(|row| (row.id.clone(), row))
        .collect();
    Ok(links
        .into_iter()
        .filter_map(|link| {
            let autoresolve = rows.remove(&link.autoresolve_id)?;
            Some(Triggered { link, autoresolve })
        })
        .collect())
}

/// Every link to this alert, whatever its kind or switch, oldest first, and the names of the
/// AutoResolves they belong to, by id.
pub async fn links_of_alert_with<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    alert_id: &str,
) -> Result<(Vec<TriggerModel>, HashMap<String, String>), Error> {
    let alert = [alert_id.to_string()];
    let links = autoresolve_triggers::list_for_alerts_with(conn, org, &alert).await?;
    if links.is_empty() {
        return Ok((links, HashMap::new()));
    }
    let names: Vec<(String, String)> = Entity::find()
        .select_only()
        .column(Column::Id)
        .column(Column::Name)
        .filter(Column::Org.eq(org))
        .filter(Column::Id.is_in(links.iter().map(|l| l.autoresolve_id.clone())))
        .into_tuple()
        .all(conn)
        .await?;
    Ok((links, names.into_iter().collect()))
}

/// False when the AutoResolve does not exist or moved past `if_updated_at_us`; a taken name fails
/// with `DbError::UniqueViolation`.
pub async fn update(org: &str, id: &str, patch: AutoResolvePatch) -> Result<bool, Error> {
    update_with(get_orm_client_rw().await, org, id, patch).await
}

pub async fn update_with<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    id: &str,
    patch: AutoResolvePatch,
) -> Result<bool, Error> {
    let read_at = patch.if_updated_at_us;
    let mut update = patch
        .apply(Entity::update_many())
        .filter(Column::Org.eq(org))
        .filter(Column::Id.eq(id));
    if let Some(at) = read_at {
        update = update.filter(Column::UpdatedAtUs.eq(at));
    }
    let res = update.exec(conn).await.map_err(unique_violation)?;
    Ok(res.rows_affected == 1)
}

/// False when the AutoResolve does not exist.
pub async fn delete(org: &str, id: &str) -> Result<bool, Error> {
    delete_with(get_orm_client_rw().await, org, id).await
}

pub async fn delete_with<C: ConnectionTrait>(conn: &C, org: &str, id: &str) -> Result<bool, Error> {
    let res = Entity::delete_many()
        .filter(Column::Org.eq(org))
        .filter(Column::Id.eq(id))
        .exec(conn)
        .await?;
    Ok(res.rows_affected == 1)
}

/// Deletes the org's AutoResolves with their links.
pub async fn delete_by_org(org: &str) -> Result<u64, Error> {
    let res = Entity::delete_many()
        .filter(Column::Org.eq(org))
        .exec(get_orm_client_rw().await)
        .await?;
    autoresolve_triggers::delete_by_org(org).await?;
    Ok(res.rows_affected)
}

fn set<V: Into<SimpleExpr>>(
    update: UpdateMany<Entity>,
    col: Column,
    value: Option<V>,
) -> UpdateMany<Entity> {
    match value {
        Some(v) => update.col_expr(col, Expr::value(v)),
        None => update,
    }
}

fn unique_violation(e: DbErr) -> Error {
    match e.sql_err() {
        Some(SqlErr::UniqueConstraintViolation(_)) => Error::DbError(DbError::UniqueViolation),
        _ => e.into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::table::{
        autoresolve_test_support::{backends, drop_schema},
        autoresolve_triggers::NewTrigger,
    };

    const ORG: &str = "acme";

    fn saved(id: &str) -> NewAutoResolve {
        NewAutoResolve {
            id: id.into(),
            org: ORG.into(),
            region: "r1".into(),
            name: format!("flow {id}"),
            goal: "restart the stuck deploy".into(),
            connection_ids: r#"["c1"]"#.into(),
            connection_names: r#"{"c1":"k8s"}"#.into(),
            created_by: "ada@example.com".into(),
            from_run_id: None,
            now_us: 1,
        }
    }

    fn link(autoresolve_id: &str, alert_id: &str, at: i64) -> NewTrigger {
        NewTrigger {
            id: format!("{autoresolve_id}-{alert_id}"),
            org: ORG.into(),
            region: "r1".into(),
            autoresolve_id: autoresolve_id.into(),
            kind: TriggerKind::Alert,
            alert_id: alert_id.into(),
            enabled: true,
            approved_by: Some("ada@example.com".into()),
            approved_at_us: Some(at),
            created_by: "ada@example.com".into(),
            now_us: at,
        }
    }

    fn ids(rows: Vec<Model>) -> Vec<String> {
        rows.into_iter().map(|r| r.id).collect()
    }

    #[tokio::test]
    async fn fired_links_come_oldest_first_and_alert_rows_by_name() {
        for (backend, db, schema) in backends().await {
            for id in ["a", "b", "c", "d"] {
                insert_with(&db, saved(id)).await.unwrap();
            }
            let links = [
                ("b", "a1", 30),
                ("d", "a1", 10),
                ("c", "a1", 10),
                ("a", "a2", 5),
                ("b", "a2", 6),
                ("gone", "a1", 1),
            ];
            for (flow, alert, at) in links {
                autoresolve_triggers::add_with(&db, link(flow, alert, at))
                    .await
                    .unwrap();
            }
            let fired = || async {
                let fired = list_triggered_with(&db, ORG, "r1", TriggerKind::Alert, "a1").await;
                let fired = fired.unwrap().into_iter();
                fired
                    .map(|t| (t.autoresolve.id, t.link.id))
                    .collect::<Vec<_>>()
            };
            let pair = |flow: &str| (flow.to_string(), format!("{flow}-a1"));
            assert_eq!(
                fired().await,
                [pair("c"), pair("d"), pair("b")],
                "{backend}"
            );

            let paused = autoresolve_triggers::pause_with(&db, ORG, "d-a1", "ada@example.com", 40);
            assert!(paused.await.unwrap());
            assert_eq!(fired().await, [pair("c"), pair("b")], "{backend}");
            let named = |alerts: &[&str]| alerts.iter().map(|a| a.to_string()).collect::<Vec<_>>();
            let of_a1 = list_for_alerts_with(&db, ORG, &named(&["a1"])).await;
            assert_eq!(ids(of_a1.unwrap()), ["b", "c", "d"], "{backend}: off too");
            let of_both = list_for_alerts_with(&db, ORG, &named(&["a1", "a2"])).await;
            assert_eq!(ids(of_both.unwrap()), ["a", "b", "c", "d"], "{backend}");
            let of_none = list_for_alerts_with(&db, ORG, &[]).await;
            assert!(of_none.unwrap().is_empty(), "{backend}");
            let elsewhere = list_for_alerts_with(&db, "other", &named(&["a1"])).await;
            assert!(elsewhere.unwrap().is_empty(), "{backend}");
            drop_schema(schema).await;
        }
    }
}
