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

//! Saved hunts and their bookmarks. Rows hold the hunt's JSON as written; the handlers parse it.

use std::collections::HashMap;

use sea_orm::{
    ActiveModelTrait, ColumnTrait, ConnectionTrait, DbErr, EntityTrait, PaginatorTrait,
    QueryFilter, QueryOrder, QuerySelect, SqlErr, TransactionTrait,
};

use super::entity::{security_hunt_bookmarks as bookmarks, security_hunts as hunts};
pub use super::entity::{
    security_hunt_bookmarks::Model as Bookmark, security_hunts::Model as Hunt,
};
use crate::{
    db::get_orm_client_rw,
    errors::{DbError, Error},
};

/// Inserts a hunt; a name the org already uses is `DbError::UniqueViolation`.
pub async fn create<C: ConnectionTrait>(conn: &C, hunt: Hunt) -> Result<(), Error> {
    hunts::Entity::insert(hunts::ActiveModel::from(hunt))
        .exec_without_returning(conn)
        .await
        .map_err(unique_violation)?;
    Ok(())
}

pub async fn get<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    id: &str,
) -> Result<Option<Hunt>, Error> {
    Ok(hunts::Entity::find_by_id(id)
        .filter(hunts::Column::OrgId.eq(org_id))
        .one(conn)
        .await?)
}

/// The org's hunts, most recently changed first.
pub async fn list<C: ConnectionTrait>(conn: &C, org_id: &str) -> Result<Vec<Hunt>, Error> {
    Ok(hunts::Entity::find()
        .filter(hunts::Column::OrgId.eq(org_id))
        .order_by_desc(hunts::Column::UpdatedAt)
        .order_by_asc(hunts::Column::Id)
        .all(conn)
        .await?)
}

/// Replaces what a caller edits; the owner, creation time and last run stay. False when gone.
pub async fn update<C: ConnectionTrait>(conn: &C, hunt: &Hunt) -> Result<bool, Error> {
    let result = hunts::Entity::update_many()
        .col_expr(hunts::Column::Name, hunt.name.clone().into())
        .col_expr(hunts::Column::Hypothesis, hunt.hypothesis.clone().into())
        .col_expr(hunts::Column::Techniques, hunt.techniques.clone().into())
        .col_expr(hunts::Column::Status, hunt.status.clone().into())
        .col_expr(hunts::Column::Outcome, hunt.outcome.clone().into())
        .col_expr(hunts::Column::TimeRange, hunt.time_range.clone().into())
        .col_expr(hunts::Column::Queries, hunt.queries.clone().into())
        .col_expr(hunts::Column::Schedule, hunt.schedule.clone().into())
        .col_expr(hunts::Column::TemplateId, hunt.template_id.clone().into())
        .col_expr(hunts::Column::UpdatedAt, hunt.updated_at.into())
        .filter(hunts::Column::OrgId.eq(&hunt.org_id))
        .filter(hunts::Column::Id.eq(&hunt.id))
        .exec(conn)
        .await
        .map_err(unique_violation)?;
    Ok(result.rows_affected > 0)
}

/// Records a scheduled run; leaves `updated_at` alone, since a run is not an edit.
pub async fn set_last_run<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    id: &str,
    last_run: &str,
) -> Result<bool, Error> {
    let result = hunts::Entity::update_many()
        .col_expr(hunts::Column::LastRun, Some(last_run.to_string()).into())
        .filter(hunts::Column::OrgId.eq(org_id))
        .filter(hunts::Column::Id.eq(id))
        .exec(conn)
        .await?;
    Ok(result.rows_affected > 0)
}

/// Deletes a hunt and its bookmarks in one transaction; false when it was already gone.
pub async fn delete<C: TransactionTrait>(conn: &C, org_id: &str, id: &str) -> Result<bool, Error> {
    let txn = conn.begin().await?;
    bookmarks::Entity::delete_many()
        .filter(bookmarks::Column::OrgId.eq(org_id))
        .filter(bookmarks::Column::HuntId.eq(id))
        .exec(&txn)
        .await?;
    let gone = hunts::Entity::delete_many()
        .filter(hunts::Column::OrgId.eq(org_id))
        .filter(hunts::Column::Id.eq(id))
        .exec(&txn)
        .await?;
    txn.commit().await?;
    Ok(gone.rows_affected > 0)
}

pub async fn add_bookmark<C: ConnectionTrait>(conn: &C, bookmark: Bookmark) -> Result<(), Error> {
    bookmarks::ActiveModel::from(bookmark).insert(conn).await?;
    Ok(())
}

/// A hunt's bookmarks, oldest event first, so a case built from them reads in order.
pub async fn list_bookmarks<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    hunt_id: &str,
) -> Result<Vec<Bookmark>, Error> {
    Ok(bookmarks::Entity::find()
        .filter(bookmarks::Column::OrgId.eq(org_id))
        .filter(bookmarks::Column::HuntId.eq(hunt_id))
        .order_by_asc(bookmarks::Column::EventTs)
        .order_by_asc(bookmarks::Column::Id)
        .all(conn)
        .await?)
}

pub async fn get_bookmark<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    hunt_id: &str,
    id: &str,
) -> Result<Option<Bookmark>, Error> {
    Ok(bookmarks::Entity::find_by_id(id)
        .filter(bookmarks::Column::OrgId.eq(org_id))
        .filter(bookmarks::Column::HuntId.eq(hunt_id))
        .one(conn)
        .await?)
}

pub async fn delete_bookmark<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    hunt_id: &str,
    id: &str,
) -> Result<bool, Error> {
    let gone = bookmarks::Entity::delete_many()
        .filter(bookmarks::Column::OrgId.eq(org_id))
        .filter(bookmarks::Column::HuntId.eq(hunt_id))
        .filter(bookmarks::Column::Id.eq(id))
        .exec(conn)
        .await?;
    Ok(gone.rows_affected > 0)
}

pub async fn count_bookmarks<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    hunt_id: &str,
) -> Result<u64, Error> {
    Ok(bookmarks::Entity::find()
        .filter(bookmarks::Column::OrgId.eq(org_id))
        .filter(bookmarks::Column::HuntId.eq(hunt_id))
        .count(conn)
        .await?)
}

/// Bookmarks per hunt across the org, in one grouped read; hunts with none are absent.
pub async fn bookmark_counts<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
) -> Result<HashMap<String, u64>, Error> {
    let rows: Vec<(String, i64)> = bookmarks::Entity::find()
        .select_only()
        .column(bookmarks::Column::HuntId)
        .column_as(bookmarks::Column::Id.count(), "n")
        .filter(bookmarks::Column::OrgId.eq(org_id))
        .group_by(bookmarks::Column::HuntId)
        .into_tuple()
        .all(conn)
        .await?;
    Ok(rows
        .into_iter()
        .map(|(hunt, n)| (hunt, u64::try_from(n).unwrap_or(0)))
        .collect())
}

pub async fn delete_by_org(org_id: &str) -> Result<(), Error> {
    let client = get_orm_client_rw().await;
    bookmarks::Entity::delete_many()
        .filter(bookmarks::Column::OrgId.eq(org_id))
        .exec(client)
        .await?;
    hunts::Entity::delete_many()
        .filter(hunts::Column::OrgId.eq(org_id))
        .exec(client)
        .await?;
    Ok(())
}

fn unique_violation(e: DbErr) -> Error {
    match e.sql_err() {
        Some(SqlErr::UniqueConstraintViolation(_)) => Error::DbError(DbError::UniqueViolation),
        _ => e.into(),
    }
}

#[cfg(test)]
mod tests {
    use sea_orm::{Database, DatabaseConnection};

    use super::*;
    use crate::table::migration::create_security_hunts_for_test;

    async fn db() -> DatabaseConnection {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        create_security_hunts_for_test(&db).await.unwrap();
        db
    }

    fn hunt(org: &str, id: &str, name: &str, at: i64) -> Hunt {
        Hunt {
            id: id.to_string(),
            org_id: org.to_string(),
            name: name.to_string(),
            hypothesis: String::new(),
            techniques: "[]".to_string(),
            status: "active".to_string(),
            outcome: None,
            owner: "owner@acme.io".to_string(),
            time_range: r#"{"relativeMinutes":1440}"#.to_string(),
            queries: "[]".to_string(),
            schedule: None,
            last_run: None,
            template_id: None,
            created_at: at,
            updated_at: at,
        }
    }

    fn bookmark(org: &str, hunt: &str, id: &str, at: i64) -> Bookmark {
        Bookmark {
            id: id.to_string(),
            org_id: org.to_string(),
            hunt_id: hunt.to_string(),
            stream: "sysmon_process".to_string(),
            event_ts: at,
            event_id: None,
            fields: "{}".to_string(),
            note: String::new(),
            created_by: "analyst@acme.io".to_string(),
            created_at: at,
        }
    }

    #[tokio::test]
    async fn a_hunt_is_found_listed_and_edited_only_in_its_org_and_names_are_unique() {
        let db = db().await;
        create(&db, hunt("o1", "h1", "LOLBins", 1)).await.unwrap();
        create(&db, hunt("o1", "h2", "Spray", 2)).await.unwrap();
        create(&db, hunt("o2", "h3", "LOLBins", 3)).await.unwrap();
        let taken = create(&db, hunt("o1", "h4", "LOLBins", 4)).await;
        assert!(matches!(
            taken,
            Err(Error::DbError(DbError::UniqueViolation))
        ));

        let listed: Vec<String> = list(&db, "o1")
            .await
            .unwrap()
            .into_iter()
            .map(|h| h.id)
            .collect();
        assert_eq!(
            listed,
            ["h2", "h1"],
            "most recently changed first, one org only"
        );
        assert!(get(&db, "o2", "h1").await.unwrap().is_none());

        let mut edited = get(&db, "o1", "h1").await.unwrap().unwrap();
        edited.name = "LOLBins v2".to_string();
        edited.owner = "someone@else.io".to_string();
        edited.updated_at = 9;
        assert!(update(&db, &edited).await.unwrap());
        let stored = get(&db, "o1", "h1").await.unwrap().unwrap();
        assert_eq!(stored.name, "LOLBins v2");
        assert_eq!(
            stored.owner, "owner@acme.io",
            "an edit never moves the owner"
        );
        edited.name = "Spray".to_string();
        assert!(matches!(
            update(&db, &edited).await,
            Err(Error::DbError(DbError::UniqueViolation))
        ));
        let mut elsewhere = edited.clone();
        elsewhere.org_id = "o2".to_string();
        elsewhere.name = "Other".to_string();
        assert!(
            !update(&db, &elsewhere).await.unwrap(),
            "another org's id changes nothing"
        );

        assert!(set_last_run(&db, "o1", "h1", r#"{"at":5}"#).await.unwrap());
        let ran = get(&db, "o1", "h1").await.unwrap().unwrap();
        assert_eq!(ran.last_run.as_deref(), Some(r#"{"at":5}"#));
        assert_eq!(ran.updated_at, 9, "a run is not an edit");
    }

    #[tokio::test]
    async fn bookmarks_belong_to_their_hunt_and_go_with_it() {
        let db = db().await;
        create(&db, hunt("o1", "h1", "LOLBins", 1)).await.unwrap();
        create(&db, hunt("o1", "h2", "Spray", 2)).await.unwrap();
        for (h, id, at) in [("h1", "b2", 20), ("h1", "b1", 10), ("h2", "b3", 30)] {
            add_bookmark(&db, bookmark("o1", h, id, at)).await.unwrap();
        }
        let ids: Vec<String> = list_bookmarks(&db, "o1", "h1")
            .await
            .unwrap()
            .into_iter()
            .map(|b| b.id)
            .collect();
        assert_eq!(ids, ["b1", "b2"], "oldest event first");
        assert_eq!(count_bookmarks(&db, "o1", "h1").await.unwrap(), 2);
        let counts = bookmark_counts(&db, "o1").await.unwrap();
        assert_eq!((counts["h1"], counts["h2"]), (2, 1));
        assert!(
            get_bookmark(&db, "o1", "h2", "b1").await.unwrap().is_none(),
            "another hunt's id"
        );
        assert!(!delete_bookmark(&db, "o1", "h2", "b1").await.unwrap());
        assert!(delete_bookmark(&db, "o1", "h1", "b1").await.unwrap());

        assert!(delete(&db, "o1", "h1").await.unwrap());
        assert!(!delete(&db, "o1", "h1").await.unwrap(), "already gone");
        assert!(list_bookmarks(&db, "o1", "h1").await.unwrap().is_empty());
        assert_eq!(
            count_bookmarks(&db, "o1", "h2").await.unwrap(),
            1,
            "other hunts keep theirs"
        );
    }
}
