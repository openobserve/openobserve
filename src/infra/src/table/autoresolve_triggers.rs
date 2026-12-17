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

//! `autoresolve_triggers`: the alerts a saved AutoResolve starts from, one link per alert and
//! kind, each with its own switch and approver.

use config::meta::autoresolve::TriggerKind;
use sea_orm::{
    ActiveModelTrait, ColumnTrait, ConnectionTrait, DbErr, EntityTrait, QueryFilter, QueryOrder,
    Select, Set, SqlErr, sea_query::Expr,
};

use super::entity::autoresolve_triggers::{ActiveModel, Column, Entity, Model};
use crate::{
    db::get_orm_client_rw,
    errors::{DbError, Error},
};

/// The row a link is inserted as.
#[derive(Debug, Clone)]
pub struct NewTrigger {
    pub id: String,
    pub org: String,
    pub region: String,
    pub autoresolve_id: String,
    pub kind: TriggerKind,
    pub alert_id: String,
    pub enabled: bool,
    pub approved_by: Option<String>,
    pub approved_at_us: Option<i64>,
    pub created_by: String,
    pub now_us: i64,
}

/// A second link of one AutoResolve to the same alert and kind fails with
/// `DbError::UniqueViolation`.
pub async fn add_with<C: ConnectionTrait>(conn: &C, link: NewTrigger) -> Result<Model, Error> {
    ActiveModel {
        id: Set(link.id),
        org: Set(link.org),
        region: Set(link.region),
        autoresolve_id: Set(link.autoresolve_id),
        kind: Set(link.kind.as_str().to_string()),
        alert_id: Set(link.alert_id),
        enabled: Set(link.enabled),
        approved_by: Set(link.approved_by),
        approved_at_us: Set(link.approved_at_us),
        paused_by: Set(None),
        paused_at_us: Set(None),
        created_by: Set(link.created_by),
        created_at_us: Set(link.now_us),
        updated_at_us: Set(link.now_us),
    }
    .insert(conn)
    .await
    .map_err(unique_violation)
}

pub async fn get_with<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    autoresolve_id: &str,
    id: &str,
) -> Result<Option<Model>, Error> {
    Ok(Entity::find_by_id(id.to_string())
        .filter(Column::Org.eq(org))
        .filter(Column::AutoresolveId.eq(autoresolve_id))
        .one(conn)
        .await?)
}

/// Switches the link off and records who did it; the approval stays. False when the link does
/// not exist.
pub async fn pause_with<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    id: &str,
    by: &str,
    now_us: i64,
) -> Result<bool, Error> {
    let res = Entity::update_many()
        .col_expr(Column::Enabled, Expr::value(false))
        .col_expr(Column::PausedBy, Expr::value(by))
        .col_expr(Column::PausedAtUs, Expr::value(now_us))
        .col_expr(Column::UpdatedAtUs, Expr::value(now_us))
        .filter(Column::Org.eq(org))
        .filter(Column::Id.eq(id))
        .exec(conn)
        .await?;
    Ok(res.rows_affected == 1)
}

/// Switches the link on; `approved` records who approved it and when, and `None` keeps the last
/// approval. False when the link does not exist.
pub async fn resume_with<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    id: &str,
    approved: Option<(&str, i64)>,
    now_us: i64,
) -> Result<bool, Error> {
    let mut update = Entity::update_many()
        .col_expr(Column::Enabled, Expr::value(true))
        .col_expr(Column::PausedBy, Expr::value(None::<String>))
        .col_expr(Column::PausedAtUs, Expr::value(None::<i64>))
        .col_expr(Column::UpdatedAtUs, Expr::value(now_us));
    if let Some((by, at_us)) = approved {
        update = update
            .col_expr(Column::ApprovedBy, Expr::value(by))
            .col_expr(Column::ApprovedAtUs, Expr::value(at_us));
    }
    let res = update
        .filter(Column::Org.eq(org))
        .filter(Column::Id.eq(id))
        .exec(conn)
        .await?;
    Ok(res.rows_affected == 1)
}

/// False when the link does not exist.
pub async fn remove_with<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    autoresolve_id: &str,
    id: &str,
) -> Result<bool, Error> {
    let res = Entity::delete_many()
        .filter(Column::Org.eq(org))
        .filter(Column::AutoresolveId.eq(autoresolve_id))
        .filter(Column::Id.eq(id))
        .exec(conn)
        .await?;
    Ok(res.rows_affected == 1)
}

/// The links of these AutoResolves, oldest first.
pub async fn list_for_autoresolves(
    org: &str,
    autoresolve_ids: &[String],
) -> Result<Vec<Model>, Error> {
    list_for_autoresolves_with(get_orm_client_rw().await, org, autoresolve_ids).await
}

pub async fn list_for_autoresolves_with<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    autoresolve_ids: &[String],
) -> Result<Vec<Model>, Error> {
    if autoresolve_ids.is_empty() {
        return Ok(vec![]);
    }
    let links = Entity::find()
        .filter(Column::Org.eq(org))
        .filter(Column::AutoresolveId.is_in(autoresolve_ids.iter().cloned()));
    Ok(oldest_first(links).all(conn).await?)
}

/// The links that name one of these alerts, whatever their kind or switch, oldest first.
pub async fn list_for_alerts_with<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    alert_ids: &[String],
) -> Result<Vec<Model>, Error> {
    if alert_ids.is_empty() {
        return Ok(vec![]);
    }
    let links = Entity::find()
        .filter(Column::Org.eq(org))
        .filter(Column::AlertId.is_in(alert_ids.iter().cloned()));
    Ok(oldest_first(links).all(conn).await?)
}

/// The switched-on links of this region for this kind and alert, oldest first, so every node
/// tries the same AutoResolve first.
pub async fn list_enabled_with<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    region: &str,
    kind: TriggerKind,
    alert_id: &str,
) -> Result<Vec<Model>, Error> {
    let links = Entity::find()
        .filter(Column::Org.eq(org))
        .filter(Column::Region.eq(region))
        .filter(Column::Kind.eq(kind.as_str()))
        .filter(Column::AlertId.eq(alert_id))
        .filter(Column::Enabled.eq(true));
    Ok(oldest_first(links).all(conn).await?)
}

/// The org's switched-on links of this region for this kind, oldest first.
pub async fn list_enabled_in_region_with<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    region: &str,
    kind: TriggerKind,
) -> Result<Vec<Model>, Error> {
    let links = Entity::find()
        .filter(Column::Org.eq(org))
        .filter(Column::Region.eq(region))
        .filter(Column::Kind.eq(kind.as_str()))
        .filter(Column::Enabled.eq(true));
    Ok(oldest_first(links).all(conn).await?)
}

pub async fn delete_for_autoresolve_with<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    autoresolve_id: &str,
) -> Result<u64, Error> {
    let res = Entity::delete_many()
        .filter(Column::Org.eq(org))
        .filter(Column::AutoresolveId.eq(autoresolve_id))
        .exec(conn)
        .await?;
    Ok(res.rows_affected)
}

pub async fn delete_by_org(org: &str) -> Result<u64, Error> {
    let res = Entity::delete_many()
        .filter(Column::Org.eq(org))
        .exec(get_orm_client_rw().await)
        .await?;
    Ok(res.rows_affected)
}

fn oldest_first(links: Select<Entity>) -> Select<Entity> {
    links
        .order_by_asc(Column::CreatedAtUs)
        .order_by_asc(Column::Id)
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
    use crate::table::autoresolve_test_support::{backends, drop_schema};

    const ORG: &str = "acme";

    fn link(id: &str, autoresolve_id: &str, alert_id: &str, at: i64) -> NewTrigger {
        NewTrigger {
            id: id.into(),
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
    async fn a_link_is_one_alert_and_kind_of_one_autoresolve_with_its_own_switch() {
        for (backend, db, schema) in backends().await {
            add_with(&db, link("l1", "f1", "a1", 30)).await.unwrap();
            add_with(&db, link("l2", "f2", "a1", 10)).await.unwrap();
            add_with(&db, link("l3", "f1", "a2", 20)).await.unwrap();
            let again = add_with(&db, link("l4", "f1", "a1", 40)).await;
            let taken = matches!(again, Err(Error::DbError(DbError::UniqueViolation)));
            assert!(taken, "{backend}: {again:?}");
            let suggested = NewTrigger {
                kind: TriggerKind::Incident,
                ..link("l5", "f1", "a1", 50)
            };
            add_with(&db, suggested).await.unwrap();

            let fired = |kind| list_enabled_with(&db, ORG, "r1", kind, "a1");
            assert_eq!(
                ids(fired(TriggerKind::Alert).await.unwrap()),
                ["l2", "l1"],
                "{backend}"
            );
            assert_eq!(
                ids(fired(TriggerKind::Incident).await.unwrap()),
                ["l5"],
                "{backend}"
            );
            let elsewhere = list_enabled_with(&db, ORG, "r2", TriggerKind::Alert, "a1").await;
            assert!(elsewhere.unwrap().is_empty(), "{backend}");

            assert!(
                pause_with(&db, ORG, "l2", "carol@example.com", 60)
                    .await
                    .unwrap()
            );
            let paused = get_with(&db, ORG, "f2", "l2").await.unwrap().unwrap();
            assert_eq!(
                (paused.enabled, paused.approved_at_us, paused.updated_at_us),
                (false, Some(10), 60),
                "{backend}: a pause keeps the approval"
            );
            assert_eq!(
                (paused.paused_by.as_deref(), paused.paused_at_us),
                (Some("carol@example.com"), Some(60)),
                "{backend}"
            );
            assert_eq!(
                ids(fired(TriggerKind::Alert).await.unwrap()),
                ["l1"],
                "{backend}"
            );
            let by_bob = Some(("bob@example.com", 70));
            assert!(resume_with(&db, ORG, "l2", by_bob, 70).await.unwrap());
            let resumed = get_with(&db, ORG, "f2", "l2").await.unwrap().unwrap();
            assert_eq!(
                (resumed.enabled, resumed.approved_by.as_deref()),
                (true, Some("bob@example.com")),
                "{backend}"
            );
            assert_eq!(
                (resumed.paused_by, resumed.paused_at_us),
                (None, None),
                "{backend}: a resume forgets the pause"
            );

            let named = |names: &[&str]| names.iter().map(|n| n.to_string()).collect::<Vec<_>>();
            let of_f1 = list_for_autoresolves_with(&db, ORG, &named(&["f1"])).await;
            assert_eq!(ids(of_f1.unwrap()), ["l3", "l1", "l5"], "{backend}");
            let of_a1 = list_for_alerts_with(&db, ORG, &named(&["a1"])).await;
            assert_eq!(ids(of_a1.unwrap()), ["l2", "l1", "l5"], "{backend}");

            assert!(
                get_with(&db, ORG, "f2", "l1").await.unwrap().is_none(),
                "{backend}: another AutoResolve's link"
            );
            assert!(!remove_with(&db, ORG, "f2", "l1").await.unwrap());
            assert!(remove_with(&db, ORG, "f1", "l1").await.unwrap());
            let gone = delete_for_autoresolve_with(&db, ORG, "f1").await.unwrap();
            assert_eq!(gone, 2, "{backend}");
            let left = list_for_alerts_with(&db, ORG, &named(&["a1", "a2"])).await;
            assert_eq!(ids(left.unwrap()), ["l2"], "{backend}");
            drop_schema(schema).await;
        }
    }
}
