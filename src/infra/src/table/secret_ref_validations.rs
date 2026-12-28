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

//! Which slot texts a user with the use right saved: ref text written before its module joined
//! the store has no row here, so it never resolves.

use sea_orm::{
    ColumnTrait, Condition, ConnectionTrait, DbErr, EntityTrait, QueryFilter, QuerySelect,
    sea_query::{Expr, LockBehavior, LockType, OnConflict},
};

pub use super::entity::secret_ref_validations::Model;
use super::entity::secret_ref_validations::{ActiveModel, Column, Entity};
use crate::{db::get_orm_client_rw, errors};

/// `validated_at` of a record whose secret was deleted; a later passing save restamps it.
pub const REVOKED_AT: i64 = 0;

/// Inserts `row`, or restamps it, on the caller's connection; other digests of the slot stay, so a
/// test of edited text or older pinned versions never unseat a saved text.
pub async fn upsert_in<C: ConnectionTrait>(conn: &C, row: Model) -> Result<(), DbErr> {
    let active: ActiveModel = row.into();
    Entity::insert(active)
        .on_conflict(
            OnConflict::columns([
                Column::OrgId,
                Column::Consumer,
                Column::ObjectId,
                Column::Slot,
                Column::TextDigest,
            ])
            .update_columns([Column::ValidatedBy, Column::ValidatedAt])
            .to_owned(),
        )
        .exec(conn)
        .await?;
    Ok(())
}

pub async fn get<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    consumer: &str,
    object_id: &str,
    slot: &str,
    text_digest: &str,
) -> Result<Option<Model>, DbErr> {
    Entity::find_by_id((
        org_id.to_string(),
        consumer.to_string(),
        object_id.to_string(),
        slot.to_string(),
        text_digest.to_string(),
    ))
    .one(conn)
    .await
}

pub async fn list_for_object<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    consumer: &str,
    object_id: &str,
) -> Result<Vec<Model>, DbErr> {
    Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::Consumer.eq(consumer))
        .filter(Column::ObjectId.eq(object_id))
        .all(conn)
        .await
}

/// Every record of the org, for a cleanup that must find the records of retired objects.
pub async fn list_for_org<C: ConnectionTrait>(conn: &C, org_id: &str) -> Result<Vec<Model>, DbErr> {
    Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .all(conn)
        .await
}

/// [`list_for_object`] locked until the caller's transaction ends, so a restamp waits for a cleanup
/// that read the object as gone; rows a concurrent save holds are skipped, never waited on.
pub async fn list_for_object_for_update<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    consumer: &str,
    object_id: &str,
) -> Result<Vec<Model>, DbErr> {
    Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::Consumer.eq(consumer))
        .filter(Column::ObjectId.eq(object_id))
        .lock_with_behavior(LockType::Update, LockBehavior::SkipLocked)
        .all(conn)
        .await
}

/// Gives object `to` every recorded text of object `from`, for a row that takes over its slots.
pub async fn copy_object_in<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    consumer: &str,
    from: &str,
    to: &str,
) -> Result<(), DbErr> {
    for row in list_for_object(conn, org_id, consumer, from).await? {
        upsert_in(
            conn,
            Model {
                object_id: to.to_string(),
                ..row
            },
        )
        .await?;
    }
    Ok(())
}

pub async fn delete_in<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    consumer: &str,
    object_id: &str,
    keys: &[(String, String)],
) -> Result<(), DbErr> {
    if keys.is_empty() {
        return Ok(());
    }
    Entity::delete_many()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::Consumer.eq(consumer))
        .filter(Column::ObjectId.eq(object_id))
        .filter(any_key(keys))
        .exec(conn)
        .await?;
    Ok(())
}

/// Marks the named records revoked (`validated_at = 0`): their text no longer resolves, yet it is
/// not pre-store text either, so a send fails closed instead of going out literally.
pub async fn revoke_in<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    consumer: &str,
    object_id: &str,
    keys: &[(String, String)],
) -> Result<(), DbErr> {
    if keys.is_empty() {
        return Ok(());
    }
    Entity::update_many()
        .col_expr(Column::ValidatedAt, Expr::value(REVOKED_AT))
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::Consumer.eq(consumer))
        .filter(Column::ObjectId.eq(object_id))
        .filter(any_key(keys))
        .exec(conn)
        .await?;
    Ok(())
}

/// Deletes every record of one object, for a consumer delete.
pub async fn delete_object_in<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    consumer: &str,
    object_id: &str,
) -> Result<(), DbErr> {
    Entity::delete_many()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::Consumer.eq(consumer))
        .filter(Column::ObjectId.eq(object_id))
        .exec(conn)
        .await?;
    Ok(())
}

pub async fn delete_by_org(org_id: &str) -> Result<(), errors::Error> {
    Entity::delete_many()
        .filter(Column::OrgId.eq(org_id))
        .exec(get_orm_client_rw().await)
        .await?;
    Ok(())
}

fn any_key(keys: &[(String, String)]) -> Condition {
    keys.iter().fold(Condition::any(), |any, (slot, digest)| {
        any.add(
            Condition::all()
                .add(Column::Slot.eq(slot.as_str()))
                .add(Column::TextDigest.eq(digest.as_str())),
        )
    })
}

#[cfg(test)]
mod tests {
    use sea_orm::{ConnectOptions, Database, DatabaseConnection};

    use super::*;
    use crate::table::create_secret_store_tables_for_test;

    async fn db() -> DatabaseConnection {
        let mut options = ConnectOptions::new("sqlite::memory:".to_string());
        options.max_connections(1);
        let db = Database::connect(options).await.unwrap();
        create_secret_store_tables_for_test(&db).await.unwrap();
        db
    }

    fn row(object: &str, slot: &str, digest: &str) -> Model {
        Model {
            org_id: "o1".into(),
            consumer: "telephony".into(),
            object_id: object.into(),
            slot: slot.into(),
            text_digest: digest.into(),
            validated_by: "u@example.com".into(),
            validated_at: 1,
        }
    }

    #[tokio::test]
    async fn a_slot_keeps_every_digest_and_a_repeat_only_restamps() {
        let db = db().await;
        upsert_in(&db, row("a", "token", "d1")).await.unwrap();
        upsert_in(&db, row("a", "token", "d2")).await.unwrap();
        upsert_in(
            &db,
            Model {
                validated_at: 9,
                ..row("a", "token", "d1")
            },
        )
        .await
        .unwrap();
        upsert_in(&db, row("a", "other", "d3")).await.unwrap();
        upsert_in(&db, row("b", "token", "d4")).await.unwrap();
        let got = get(&db, "o1", "telephony", "a", "token", "d1")
            .await
            .unwrap();
        assert_eq!(got.unwrap().validated_at, 9);
        assert!(
            get(&db, "o1", "telephony", "a", "token", "d2")
                .await
                .unwrap()
                .is_some()
        );
        assert_eq!(
            list_for_object(&db, "o1", "telephony", "a")
                .await
                .unwrap()
                .len(),
            3
        );
        assert!(
            get(&db, "o1", "synthetic", "a", "token", "d1")
                .await
                .unwrap()
                .is_none()
        );
    }

    #[tokio::test]
    async fn an_org_listing_holds_every_object_of_that_org_only() {
        let db = db().await;
        upsert_in(&db, row("a", "token", "d1")).await.unwrap();
        upsert_in(&db, row("b", "token", "d2")).await.unwrap();
        upsert_in(
            &db,
            Model {
                org_id: "o2".into(),
                ..row("a", "token", "d3")
            },
        )
        .await
        .unwrap();
        let mut got: Vec<_> = list_for_org(&db, "o1")
            .await
            .unwrap()
            .into_iter()
            .map(|row| (row.object_id, row.text_digest))
            .collect();
        got.sort();
        assert_eq!(
            got,
            [
                ("a".to_string(), "d1".to_string()),
                ("b".to_string(), "d2".to_string())
            ]
        );
    }

    #[tokio::test]
    async fn deletes_touch_only_the_named_records_of_one_object() {
        let db = db().await;
        for (object, slot, digest) in [
            ("a", "token", "d1"),
            ("a", "token", "d2"),
            ("a", "other", "d1"),
            ("b", "token", "d1"),
        ] {
            upsert_in(&db, row(object, slot, digest)).await.unwrap();
        }
        let stale = [("token".to_string(), "d1".to_string())];
        delete_in(&db, "o1", "telephony", "a", &stale)
            .await
            .unwrap();
        let mut left: Vec<_> = list_for_object(&db, "o1", "telephony", "a")
            .await
            .unwrap()
            .into_iter()
            .map(|row| (row.slot, row.text_digest))
            .collect();
        left.sort();
        assert_eq!(
            left,
            [
                ("other".to_string(), "d1".to_string()),
                ("token".to_string(), "d2".to_string())
            ]
        );
        delete_in(&db, "o1", "telephony", "a", &[]).await.unwrap();
        assert_eq!(
            list_for_object(&db, "o1", "telephony", "a")
                .await
                .unwrap()
                .len(),
            2
        );
        delete_object_in(&db, "o1", "telephony", "a").await.unwrap();
        assert!(
            list_for_object(&db, "o1", "telephony", "a")
                .await
                .unwrap()
                .is_empty()
        );
        assert!(
            get(&db, "o1", "telephony", "b", "token", "d1")
                .await
                .unwrap()
                .is_some()
        );
    }

    #[tokio::test]
    async fn a_revoke_marks_only_the_named_records_and_an_upsert_restamps_them() {
        let db = db().await;
        for (object, slot, digest) in [
            ("a", "token", "d1"),
            ("a", "token", "d2"),
            ("b", "token", "d1"),
        ] {
            upsert_in(&db, row(object, slot, digest)).await.unwrap();
        }
        let keys = [("token".to_string(), "d1".to_string())];
        revoke_in(&db, "o1", "telephony", "a", &keys).await.unwrap();
        revoke_in(&db, "o1", "telephony", "a", &[]).await.unwrap();
        let at = |object: &'static str, digest: &'static str| {
            let db = &db;
            async move {
                get(db, "o1", "telephony", object, "token", digest)
                    .await
                    .unwrap()
                    .unwrap()
                    .validated_at
            }
        };
        assert_eq!(at("a", "d1").await, REVOKED_AT);
        assert_eq!(at("a", "d2").await, 1);
        assert_eq!(at("b", "d1").await, 1);
        upsert_in(
            &db,
            Model {
                validated_at: 9,
                ..row("a", "token", "d1")
            },
        )
        .await
        .unwrap();
        assert_eq!(at("a", "d1").await, 9);
    }
}
