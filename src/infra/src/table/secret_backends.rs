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

use sea_orm::{
    ActiveModelTrait, ColumnTrait, ConnectionTrait, EntityTrait, QueryFilter, QueryOrder, Set,
    sea_query::{Expr, SimpleExpr},
};

pub use super::entity::secret_backends::{ActiveModel, Column, Entity, Model};
use crate::{db::get_orm_client_rw, errors::Error};

/// A passed connection test of one identity revision, held in the backend row's `ready_*` slots.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReadyPass {
    pub identity_rev: String,
    pub backend_rev: String,
    pub passed_at: i64,
}

pub async fn get_in<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    id: &str,
) -> Result<Option<Model>, Error> {
    Ok(Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::Id.eq(id))
        .one(conn)
        .await?)
}

pub async fn get_by_name_in<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    name: &str,
) -> Result<Option<Model>, Error> {
    Ok(Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::Name.eq(name))
        .one(conn)
        .await?)
}

pub async fn list_in<C: ConnectionTrait>(conn: &C, org_id: &str) -> Result<Vec<Model>, Error> {
    Ok(Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .order_by_asc(Column::Name)
        .all(conn)
        .await?)
}

pub async fn insert_in<C: ConnectionTrait>(conn: &C, row: ActiveModel) -> Result<Model, Error> {
    Ok(row.insert(conn).await?)
}

pub async fn update_in<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    mut row: ActiveModel,
) -> Result<Option<Model>, Error> {
    // A no-op update in SeaORM fetches by primary key and discards the org filter.
    row.org_id = Set(org_id.to_owned());
    match Entity::update(row)
        .filter(Column::OrgId.eq(org_id))
        .exec(conn)
        .await
    {
        Ok(model) => Ok(Some(model)),
        Err(sea_orm::DbErr::RecordNotUpdated) => Ok(None),
        Err(e) => Err(e.into()),
    }
}

pub async fn delete_in<C: ConnectionTrait>(conn: &C, org_id: &str, id: &str) -> Result<u64, Error> {
    Ok(Entity::delete_many()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::Id.eq(id))
        .exec(conn)
        .await?
        .rows_affected)
}

pub async fn delete_by_org(org_id: &str) -> Result<u64, Error> {
    delete_by_org_in(get_orm_client_rw().await, org_id).await
}

pub async fn delete_by_org_in<C: ConnectionTrait>(conn: &C, org_id: &str) -> Result<u64, Error> {
    let res = Entity::delete_many()
        .filter(Column::OrgId.eq(org_id))
        .exec(conn)
        .await?;
    Ok(res.rows_affected)
}

pub async fn get_ready_pass_in<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    id: &str,
    identity_rev: &str,
) -> Result<Option<ReadyPass>, Error> {
    Ok(get_in(conn, org_id, id)
        .await?
        .and_then(|row| ready_pass(&row, identity_rev)))
}

/// Overwrites both slots: `passes` (at most two) become the only passes, all at `backend_rev`.
pub async fn write_passes_in<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    id: &str,
    backend_rev: &str,
    passes: &[(String, i64)],
) -> Result<(), Error> {
    let slot = |i: usize| passes.get(i).cloned().unwrap_or_default();
    let ((first, first_at), (next, next_at)) = (slot(0), slot(1));
    let backend_rev = if passes.is_empty() { "" } else { backend_rev };
    Entity::update_many()
        .col_expr(Column::ReadyBackendRev, Expr::value(backend_rev))
        .col_expr(Column::ReadyIdentityRev, Expr::value(first))
        .col_expr(Column::ReadyAt, Expr::value(first_at))
        .col_expr(Column::ReadyNextIdentityRev, Expr::value(next))
        .col_expr(Column::ReadyNextAt, Expr::value(next_at))
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::Id.eq(id))
        .exec(conn)
        .await?;
    Ok(())
}

/// Clears the slot holding `identity_rev` only while the pass is still at `backend_rev`.
pub async fn withdraw_pass_in<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    id: &str,
    backend_rev: &str,
    identity_rev: &str,
) -> Result<(), Error> {
    let mut update = Entity::update_many();
    for (rev, at) in [
        (Column::ReadyIdentityRev, Column::ReadyAt),
        (Column::ReadyNextIdentityRev, Column::ReadyNextAt),
    ] {
        update = update
            .col_expr(rev, clear_slot(rev, identity_rev, Expr::value(""), rev))
            .col_expr(at, clear_slot(rev, identity_rev, Expr::value(0_i64), at));
    }
    update
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::Id.eq(id))
        .filter(Column::ReadyBackendRev.eq(backend_rev))
        .exec(conn)
        .await?;
    Ok(())
}

/// The pass of `identity_rev` in either slot, at whatever backend revision it was taken.
pub fn ready_pass(row: &Model, identity_rev: &str) -> Option<ReadyPass> {
    if identity_rev.is_empty() {
        return None;
    }
    [
        (&row.ready_identity_rev, row.ready_at),
        (&row.ready_next_identity_rev, row.ready_next_at),
    ]
    .into_iter()
    .find(|(rev, _)| rev.as_str() == identity_rev)
    .map(|(rev, passed_at)| ReadyPass {
        identity_rev: rev.clone(),
        backend_rev: row.ready_backend_rev.clone(),
        passed_at,
    })
}

/// Empties both slots in memory, for a caller that writes the whole row back.
pub fn clear_passes(row: &mut Model) {
    row.ready_backend_rev.clear();
    row.ready_identity_rev.clear();
    row.ready_at = 0;
    row.ready_next_identity_rev.clear();
    row.ready_next_at = 0;
}

/// Every pass on the row, in slot order.
pub fn ready_passes(row: &Model) -> Vec<(String, i64)> {
    [
        (&row.ready_identity_rev, row.ready_at),
        (&row.ready_next_identity_rev, row.ready_next_at),
    ]
    .into_iter()
    .filter(|(rev, _)| !rev.is_empty())
    .map(|(rev, at)| (rev.clone(), at))
    .collect()
}

fn clear_slot(rev: Column, identity_rev: &str, cleared: SimpleExpr, column: Column) -> SimpleExpr {
    Expr::case(Expr::col(rev).eq(identity_rev), cleared)
        .finally(Expr::col(column))
        .into()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::table::testing::{meta_store, unique};

    fn backend(org: &str) -> ActiveModel {
        ActiveModel {
            id: Set(config::ider::ksuid()),
            org_id: Set(org.to_owned()),
            name: Set("primary".to_owned()),
            kind: Set("aws_sm".to_owned()),
            config: Set("{}".to_owned()),
            path_prefixes: Set("[]".to_owned()),
            auth_mode: Set("static".to_owned()),
            state: Set("active".to_owned()),
            backend_rev: Set(config::ider::ksuid()),
            ttl_secs: Set(60),
            stale_max_secs: Set(60),
            created_by: Set("owner".to_owned()),
            updated_by: Set("owner".to_owned()),
            created_at: Set(1),
            updated_at: Set(1),
            ..Default::default()
        }
    }

    #[tokio::test]
    async fn unchanged_backend_updates_respect_org_ownership() {
        if !meta_store().await {
            return;
        }
        let conn = get_orm_client_rw().await;
        let org = unique("backend_owner");
        let foreign = unique("backend_foreign");
        let backend = insert_in(conn, backend(&org)).await.unwrap();
        assert!(
            update_in(conn, &foreign, backend.clone().into())
                .await
                .unwrap()
                .is_none()
        );
        let mut update: ActiveModel = backend.clone().into();
        update.org_id = Set(foreign);
        update.description = Set("updated".to_owned());
        let updated = update_in(conn, &org, update).await.unwrap().unwrap();
        assert_eq!(updated.org_id, org);
        assert_eq!(updated.description, "updated");
        assert_eq!(delete_in(conn, &org, &backend.id).await.unwrap(), 1);
    }

    #[tokio::test]
    async fn pass_slots_replace_together_and_withdraw_one_at_its_revision() {
        if !meta_store().await {
            return;
        }
        let conn = get_orm_client_rw().await;
        let org = unique("backend_passes");
        let row = insert_in(conn, backend(&org)).await.unwrap();
        let (org_id, id) = (org.as_str(), row.id.as_str());
        let get = move |rev: &'static str| get_ready_pass_in(conn, org_id, id, rev);
        assert!(get("east:i1").await.unwrap().is_none());
        let both = [("east:i1".to_owned(), 1), ("east:i2".to_owned(), 2)];
        write_passes_in(conn, &org, &row.id, "rev1", &both)
            .await
            .unwrap();
        let next = get("east:i2").await.unwrap().unwrap();
        assert_eq!((next.backend_rev.as_str(), next.passed_at), ("rev1", 2));
        withdraw_pass_in(conn, &org, &row.id, "rev0", "east:i1")
            .await
            .unwrap();
        assert!(get("east:i1").await.unwrap().is_some());
        withdraw_pass_in(conn, &org, &row.id, "rev1", "east:i1")
            .await
            .unwrap();
        assert!(get("east:i1").await.unwrap().is_none());
        assert_eq!(get("east:i2").await.unwrap().unwrap().passed_at, 2);
        let one = [("west:i1".to_owned(), 3)];
        write_passes_in(conn, &org, &row.id, "rev2", &one)
            .await
            .unwrap();
        assert!(get("east:i2").await.unwrap().is_none());
        let row = get_in(conn, &org, &row.id).await.unwrap().unwrap();
        assert_eq!(ready_passes(&row), one);
        write_passes_in(conn, &org, &row.id, "rev2", &[])
            .await
            .unwrap();
        let row = get_in(conn, &org, &row.id).await.unwrap().unwrap();
        assert!(ready_passes(&row).is_empty() && row.ready_backend_rev.is_empty());
        delete_by_org(&org).await.unwrap();
    }
}
