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

//! The groups one team page of a per-group alert follows, one row per page and group.

use std::collections::HashMap;

use config::meta::oncall::page_group::{
    PageGroup, PageGroupLabel, PageGroupList, PageGroupState, render_pairs,
};
use sea_orm::{
    ColumnTrait, ConnectionTrait, EntityTrait, Order, QueryFilter, QueryOrder, QuerySelect, Set,
    TransactionTrait,
    sea_query::{Expr, OnConflict},
};

use super::entity::oncall_response_groups::{ActiveModel, Column, Entity, Model};
use crate::{
    db::{get_orm_client_ro, get_orm_client_rw},
    errors::{self, DbError, Error},
};

/// Rows per statement: ten bound columns each keeps a chunk far under SQLite's parameter limit.
const UPSERT_CHUNK: usize = 100;
const TRACKING: [i16; 2] = [0, 1];

/// Every still-tracking row of this alert, on open and closed pages alike.
pub async fn tracking_for_alert(
    org_id: &str,
    alert_id: &str,
) -> Result<Vec<PageGroup>, errors::Error> {
    tracking_for_alert_with(get_orm_client_rw().await, org_id, alert_id).await
}

/// Writes the rows; a key already on the page takes the new state, labels, incident and cycle.
pub async fn upsert(rows: &[PageGroup]) -> Result<(), errors::Error> {
    upsert_with(get_orm_client_rw().await, rows).await
}

/// Ends every tracking row of a page an automatic close resolved, and returns the rows it ended.
pub async fn end_at_close(response_id: &str, at: i64) -> Result<Vec<PageGroup>, errors::Error> {
    end_at_close_with(get_orm_client_rw().await, response_id, at).await
}

/// Recovers every tracking row of a deleted alert, by page, and returns the rows it ended.
pub async fn end_for_alert(
    org_id: &str,
    alert_id: &str,
    at: i64,
) -> Result<Vec<PageGroup>, errors::Error> {
    end_for_alert_with(get_orm_client_rw().await, org_id, alert_id, at).await
}

/// The page read's groups: open, then muted, then recovered, each by `fired_at`, with uncapped
/// counts.
pub async fn list_for_response(
    org_id: &str,
    response_id: &str,
    limit: u64,
) -> Result<PageGroupList, errors::Error> {
    list_for_response_with(get_orm_client_ro().await, org_id, response_id, limit).await
}

/// Up to `limit` rendered labels of the page's open groups, oldest first, and how many are open.
pub async fn open_labels(
    response_id: &str,
    limit: u64,
) -> Result<(Vec<String>, u64), errors::Error> {
    open_labels_with(get_orm_client_rw().await, response_id, limit).await
}

/// Applies replicated rows, keeping a stored row that is newer than the incoming one.
pub async fn put_snapshot(rows: &[PageGroup]) -> Result<(), errors::Error> {
    put_snapshot_with(get_orm_client_rw().await, rows).await
}

/// Deletes the rows of exactly these pages; only pruning of closed pages calls it.
pub async fn delete_for_responses(response_ids: &[String]) -> Result<u64, errors::Error> {
    delete_for_responses_with(get_orm_client_rw().await, response_ids).await
}

pub(crate) async fn tracking_for_alert_with<C: ConnectionTrait>(
    db: &C,
    org_id: &str,
    alert_id: &str,
) -> Result<Vec<PageGroup>, errors::Error> {
    let rows = Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::AlertId.eq(alert_id))
        .filter(Column::State.is_in(TRACKING))
        .all(db)
        .await
        .map_err(db_err)?;
    Ok(rows.into_iter().filter_map(from_model).collect())
}

pub(crate) async fn upsert_with<C: ConnectionTrait>(
    db: &C,
    rows: &[PageGroup],
) -> Result<(), errors::Error> {
    for chunk in rows.chunks(UPSERT_CHUNK) {
        Entity::insert_many(chunk.iter().map(to_active))
            .on_conflict(on_key())
            .exec_without_returning(db)
            .await
            .map_err(db_err)?;
    }
    Ok(())
}

pub(crate) async fn end_at_close_with<C: ConnectionTrait + TransactionTrait>(
    db: &C,
    response_id: &str,
    at: i64,
) -> Result<Vec<PageGroup>, errors::Error> {
    let txn = db.begin().await.map_err(db_err)?;
    let rows = Entity::find()
        .filter(Column::ResponseId.eq(response_id))
        .filter(Column::State.is_in(TRACKING))
        .all(&txn)
        .await
        .map_err(db_err)?;
    let mut ended = Vec::with_capacity(rows.len());
    for row in rows.into_iter().filter_map(from_model) {
        let next = match row.state {
            PageGroupState::Open => PageGroup {
                state: PageGroupState::Recovered,
                recovered_at: Some(at),
                updated_at: at,
                ..row
            },
            _ => PageGroup {
                state: PageGroupState::MutedAtClose,
                updated_at: at,
                ..row
            },
        };
        ended.push(next);
    }
    for chunk in ended.chunks(UPSERT_CHUNK) {
        Entity::insert_many(chunk.iter().map(to_active))
            .on_conflict(on_key())
            .exec_without_returning(&txn)
            .await
            .map_err(db_err)?;
    }
    txn.commit().await.map_err(db_err)?;
    Ok(ended)
}

pub(crate) async fn end_for_alert_with<C: ConnectionTrait + TransactionTrait>(
    db: &C,
    org_id: &str,
    alert_id: &str,
    at: i64,
) -> Result<Vec<PageGroup>, errors::Error> {
    let txn = db.begin().await.map_err(db_err)?;
    let rows = Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::AlertId.eq(alert_id))
        .filter(Column::State.is_in(TRACKING))
        .order_by_asc(Column::ResponseId)
        .order_by_asc(Column::GroupKey)
        .all(&txn)
        .await
        .map_err(db_err)?;
    let ended: Vec<PageGroup> = rows
        .into_iter()
        .filter_map(from_model)
        .map(|row| PageGroup {
            state: PageGroupState::Recovered,
            recovered_at: Some(at),
            updated_at: at,
            ..row
        })
        .collect();
    upsert_with(&txn, &ended).await?;
    txn.commit().await.map_err(db_err)?;
    Ok(ended)
}

pub(crate) async fn list_for_response_with<C: ConnectionTrait>(
    db: &C,
    org_id: &str,
    response_id: &str,
    limit: u64,
) -> Result<PageGroupList, errors::Error> {
    let counts: Vec<(i16, i64)> = Entity::find()
        .select_only()
        .column(Column::State)
        .column_as(Column::GroupKey.count(), "n")
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::ResponseId.eq(response_id))
        .group_by(Column::State)
        .into_tuple()
        .all(db)
        .await
        .map_err(db_err)?;
    let mut list = PageGroupList::default();
    for (state, n) in counts {
        let n = n.max(0) as u64;
        list.groups_total += n;
        match PageGroupState::from_i16(state) {
            Some(PageGroupState::Open) => list.groups_open += n,
            Some(PageGroupState::Muted | PageGroupState::MutedAtClose) => list.groups_muted += n,
            _ => {}
        }
    }
    if list.groups_total == 0 {
        return Ok(list);
    }
    let rows = Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::ResponseId.eq(response_id))
        .order_by(
            Expr::cust("CASE state WHEN 0 THEN 0 WHEN 2 THEN 2 ELSE 1 END"),
            Order::Asc,
        )
        .order_by_asc(Column::FiredAt)
        .order_by_asc(Column::GroupKey)
        .limit(limit)
        .all(db)
        .await
        .map_err(db_err)?;
    list.groups = rows
        .into_iter()
        .filter_map(from_model)
        .map(|g| g.view())
        .collect();
    Ok(list)
}

pub(crate) async fn open_labels_with<C: ConnectionTrait>(
    db: &C,
    response_id: &str,
    limit: u64,
) -> Result<(Vec<String>, u64), errors::Error> {
    let open = Entity::find()
        .filter(Column::ResponseId.eq(response_id))
        .filter(Column::State.eq(PageGroupState::Open.to_i16()));
    let count: i64 = open
        .clone()
        .select_only()
        .column_as(Column::GroupKey.count(), "n")
        .into_tuple()
        .one(db)
        .await
        .map_err(db_err)?
        .unwrap_or_default();
    let rows = open
        .order_by_asc(Column::FiredAt)
        .order_by_asc(Column::GroupKey)
        .limit(limit)
        .all(db)
        .await
        .map_err(db_err)?;
    let labels = rows
        .into_iter()
        .filter_map(from_model)
        .map(|g| render_pairs(&g.labels))
        .collect();
    Ok((labels, count.max(0) as u64))
}

pub(crate) async fn put_snapshot_with<C: ConnectionTrait>(
    db: &C,
    rows: &[PageGroup],
) -> Result<(), errors::Error> {
    // One row per key in a batch, the newest, so a statement never conflicts with itself.
    let mut newest: HashMap<(&str, &str), &PageGroup> = HashMap::new();
    for row in rows {
        let key = (row.response_id.as_str(), row.group_key.as_str());
        if newest
            .get(&key)
            .is_none_or(|kept| kept.updated_at <= row.updated_at)
        {
            newest.insert(key, row);
        }
    }
    let rows: Vec<&PageGroup> = newest.into_values().collect();
    for chunk in rows.chunks(UPSERT_CHUNK) {
        Entity::insert_many(chunk.iter().map(|r| to_active(r)))
            .on_conflict(
                on_key()
                    .action_and_where(
                        Expr::col((Entity, Column::UpdatedAt))
                            .lte(Expr::cust("excluded.updated_at")),
                    )
                    .to_owned(),
            )
            .exec_without_returning(db)
            .await
            .map_err(db_err)?;
    }
    Ok(())
}

pub(crate) async fn delete_for_responses_with<C: ConnectionTrait>(
    db: &C,
    response_ids: &[String],
) -> Result<u64, errors::Error> {
    if response_ids.is_empty() {
        return Ok(0);
    }
    Ok(Entity::delete_many()
        .filter(Column::ResponseId.is_in(response_ids.iter().cloned()))
        .exec(db)
        .await
        .map_err(db_err)?
        .rows_affected)
}

fn on_key() -> OnConflict {
    OnConflict::columns([Column::ResponseId, Column::GroupKey])
        .update_columns([
            Column::State,
            Column::GroupLabels,
            Column::IncidentId,
            Column::FiredAt,
            Column::RecoveredAt,
            Column::UpdatedAt,
        ])
        .to_owned()
}

fn to_active(row: &PageGroup) -> ActiveModel {
    ActiveModel {
        org_id: Set(row.org_id.clone()),
        response_id: Set(row.response_id.clone()),
        alert_id: Set(row.alert_id.clone()),
        group_key: Set(row.group_key.clone()),
        group_labels: Set(serde_json::to_string(&row.labels).unwrap_or_else(|_| "[]".to_string())),
        incident_id: Set(row.incident_id.clone()),
        state: Set(row.state.to_i16()),
        fired_at: Set(row.fired_at),
        recovered_at: Set(row.recovered_at),
        updated_at: Set(row.updated_at),
    }
}

/// `None` for a state a newer node wrote that this one cannot read.
fn from_model(m: Model) -> Option<PageGroup> {
    let state = PageGroupState::from_i16(m.state)?;
    let labels: Vec<PageGroupLabel> = serde_json::from_str(&m.group_labels).unwrap_or_default();
    Some(PageGroup {
        org_id: m.org_id,
        response_id: m.response_id,
        alert_id: m.alert_id,
        group_key: m.group_key,
        labels,
        incident_id: m.incident_id,
        state,
        fired_at: m.fired_at,
        recovered_at: m.recovered_at,
        updated_at: m.updated_at,
    })
}

fn db_err(e: sea_orm::DbErr) -> Error {
    Error::DbError(DbError::SeaORMError(e.to_string()))
}

#[cfg(test)]
mod tests {
    use sea_orm::{Database, DatabaseConnection, Schema};

    use super::*;

    async fn backends() -> Vec<(&'static str, DatabaseConnection)> {
        let sqlite = Database::connect("sqlite::memory:").await.unwrap();
        let backend = sqlite.get_database_backend();
        let stmt = Schema::new(backend).create_table_from_entity(Entity);
        sqlite.execute(backend.build(&stmt)).await.unwrap();
        let mut out = vec![("sqlite", sqlite)];
        let dsn = std::env::var("ZO_META_POSTGRES_DSN").unwrap_or_default();
        if dsn.trim().is_empty() {
            return out;
        }
        let schema = format!("org_test_{}", config::ider::generate().to_ascii_lowercase());
        let admin = Database::connect(&dsn).await.unwrap();
        admin
            .execute_unprepared(&format!(r#"CREATE SCHEMA "{schema}""#))
            .await
            .unwrap();
        let mut options = sea_orm::ConnectOptions::new(dsn);
        options.max_connections(1).set_schema_search_path(schema);
        let pg = Database::connect(options).await.unwrap();
        let backend = pg.get_database_backend();
        let stmt = Schema::new(backend).create_table_from_entity(Entity);
        pg.execute(backend.build(&stmt)).await.unwrap();
        out.insert(0, ("postgres", pg));
        out
    }

    fn group(response: &str, key: &str, state: PageGroupState, fired_at: i64) -> PageGroup {
        PageGroup {
            org_id: "default".to_string(),
            response_id: response.to_string(),
            alert_id: "a1".to_string(),
            group_key: key.to_string(),
            labels: vec![PageGroupLabel {
                name: "host_name".to_string(),
                value: key.to_string(),
            }],
            incident_id: None,
            state,
            fired_at,
            recovered_at: (state == PageGroupState::Recovered).then_some(fired_at + 5),
            updated_at: fired_at,
        }
    }

    #[tokio::test]
    async fn list_orders_open_muted_recovered_and_counts_every_row() {
        for (name, db) in backends().await {
            let rows = [
                group("r1", "web-3", PageGroupState::Recovered, 1),
                group("r1", "web-2", PageGroupState::MutedAtClose, 2),
                group("r1", "web-1", PageGroupState::Open, 3),
                group("r1", "web-0", PageGroupState::Open, 2),
                group("r2", "web-9", PageGroupState::Open, 1),
            ];
            upsert_with(&db, &rows).await.unwrap();
            let list = list_for_response_with(&db, "default", "r1", 3)
                .await
                .unwrap();
            let keys: Vec<&str> = list.groups.iter().map(|g| g.group_key.as_str()).collect();
            assert_eq!(keys, ["web-0", "web-1", "web-2"], "{name}");
            assert_eq!(
                (list.groups_open, list.groups_muted, list.groups_total),
                (2, 1, 4),
                "{name}"
            );
            let none = list_for_response_with(&db, "default", "absent", 200)
                .await
                .unwrap();
            assert_eq!(none, PageGroupList::default(), "{name}");
            let (labels, open) = open_labels_with(&db, "r1", 5).await.unwrap();
            assert_eq!(labels, ["host_name=web-0", "host_name=web-1"], "{name}");
            assert_eq!(open, 2, "{name}");
        }
    }

    #[tokio::test]
    async fn a_join_onto_a_held_key_resets_the_cycle() {
        for (name, db) in backends().await {
            upsert_with(&db, &[group("r1", "web-1", PageGroupState::Recovered, 1)])
                .await
                .unwrap();
            upsert_with(&db, &[group("r1", "web-1", PageGroupState::Open, 9)])
                .await
                .unwrap();
            let rows = tracking_for_alert_with(&db, "default", "a1").await.unwrap();
            assert_eq!(rows.len(), 1, "{name}");
            assert_eq!(rows[0].fired_at, 9, "{name}");
            assert_eq!(rows[0].recovered_at, None, "{name}");
        }
    }

    #[tokio::test]
    async fn a_close_or_an_alert_delete_ends_tracking_rows_and_only_they_are_returned() {
        for (name, db) in backends().await {
            let mut other_alert = group("r3", "web-5", PageGroupState::Open, 1);
            other_alert.alert_id = "a2".to_string();
            let rows = [
                group("r1", "web-1", PageGroupState::Open, 1),
                group("r1", "web-2", PageGroupState::Muted, 1),
                group("r1", "web-3", PageGroupState::Recovered, 1),
                group("r2", "web-4", PageGroupState::Open, 1),
                group("r2", "web-6", PageGroupState::Muted, 1),
                other_alert,
            ];
            upsert_with(&db, &rows).await.unwrap();
            let mut ended = end_at_close_with(&db, "r1", 50).await.unwrap();
            ended.sort_by(|a, b| a.group_key.cmp(&b.group_key));
            assert_eq!(ended.len(), 2, "{name}");
            assert_eq!(ended[0].state, PageGroupState::Recovered, "{name}");
            assert_eq!(ended[0].recovered_at, Some(50), "{name}");
            assert_eq!(ended[1].state, PageGroupState::MutedAtClose, "{name}");

            let ended = end_for_alert_with(&db, "default", "a1", 60).await.unwrap();
            let ended: Vec<_> = ended
                .iter()
                .map(|g| (g.group_key.as_str(), g.state, g.recovered_at))
                .collect();
            assert_eq!(
                ended,
                [
                    ("web-4", PageGroupState::Recovered, Some(60)),
                    ("web-6", PageGroupState::Recovered, Some(60)),
                ],
                "{name}: a delete ends the other page's rows, muted ones too"
            );
            assert!(
                tracking_for_alert_with(&db, "default", "a1")
                    .await
                    .unwrap()
                    .is_empty(),
                "{name}"
            );
            let kept = tracking_for_alert_with(&db, "default", "a2").await.unwrap();
            assert_eq!(kept.len(), 1, "{name}: another alert's rows stay");
        }
    }

    #[tokio::test]
    async fn snapshot_is_idempotent_and_never_goes_back_in_time() {
        for (name, db) in backends().await {
            let newer = group("r1", "web-1", PageGroupState::Recovered, 20);
            let older = group("r1", "web-1", PageGroupState::Open, 10);
            put_snapshot_with(&db, std::slice::from_ref(&newer))
                .await
                .unwrap();
            put_snapshot_with(&db, std::slice::from_ref(&newer))
                .await
                .unwrap();
            put_snapshot_with(&db, &[older]).await.unwrap();
            let list = list_for_response_with(&db, "default", "r1", 200)
                .await
                .unwrap();
            assert_eq!(list.groups_total, 1, "{name}");
            assert_eq!(list.groups[0].recovered_at, Some(25), "{name}");
        }
    }

    #[tokio::test]
    async fn delete_touches_only_the_named_pages() {
        for (name, db) in backends().await {
            let rows = [
                group("r1", "web-1", PageGroupState::Recovered, 1),
                group("r2", "web-1", PageGroupState::Open, 1),
            ];
            upsert_with(&db, &rows).await.unwrap();
            assert_eq!(
                delete_for_responses_with(&db, &[]).await.unwrap(),
                0,
                "{name}"
            );
            let gone = delete_for_responses_with(&db, &["r1".to_string()])
                .await
                .unwrap();
            assert_eq!(gone, 1, "{name}");
            let kept = tracking_for_alert_with(&db, "default", "a1").await.unwrap();
            assert_eq!(kept.len(), 1, "{name}");
            assert_eq!(kept[0].response_id, "r2", "{name}");
        }
    }

    #[tokio::test]
    async fn a_five_hundred_group_page_upserts_in_chunks() {
        for (name, db) in backends().await {
            let rows: Vec<PageGroup> = (0..500)
                .map(|i| group("r1", &format!("web-{i}"), PageGroupState::Open, i))
                .collect();
            upsert_with(&db, &rows).await.unwrap();
            let list = list_for_response_with(&db, "default", "r1", 200)
                .await
                .unwrap();
            assert_eq!(list.groups.len(), 200, "{name}");
            assert_eq!(list.groups_total, 500, "{name}");
        }
    }
}
