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

use config::meta::triggers::Trigger;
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

/// What a save does to the hunt's scheduler job.
#[derive(Debug, Clone)]
pub enum JobWrite {
    Arm(Trigger),
    Disarm(Trigger),
    Keep,
}

/// Whether a bookmark was added, and why not.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BookmarkAdd {
    Added,
    HuntGone,
    Full,
}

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

/// Saves the hunt and its job in one transaction, the job decided on the locked stored row.
pub async fn save_with_job<C, F>(
    conn: &C,
    hunt: &Hunt,
    created: bool,
    job: F,
) -> Result<bool, Error>
where
    C: TransactionTrait,
    F: FnOnce(Option<&Hunt>) -> JobWrite,
{
    let txn = conn.begin().await?;
    let job = if created {
        create(&txn, hunt.clone()).await?;
        job(None)
    } else {
        let current = hunts::Entity::find_by_id(&hunt.id)
            .filter(hunts::Column::OrgId.eq(&hunt.org_id))
            .lock_exclusive()
            .one(&txn)
            .await?;
        let Some(current) = current else {
            return Ok(false);
        };
        let job = job(Some(&current));
        if !update(&txn, hunt).await? {
            return Ok(false);
        }
        job
    };
    match &job {
        JobWrite::Arm(trigger) => crate::scheduler::arm_with(&txn, trigger).await?,
        JobWrite::Disarm(trigger) => crate::scheduler::delete_with(&txn, trigger).await?,
        JobWrite::Keep => {}
    }
    txn.commit().await?;
    Ok(true)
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
    // The hunt row goes first, so a bookmark insert holding its lock commits before ours reads.
    let gone = hunts::Entity::delete_many()
        .filter(hunts::Column::OrgId.eq(org_id))
        .filter(hunts::Column::Id.eq(id))
        .exec(&txn)
        .await?;
    bookmarks::Entity::delete_many()
        .filter(bookmarks::Column::OrgId.eq(org_id))
        .filter(bookmarks::Column::HuntId.eq(id))
        .exec(&txn)
        .await?;
    txn.commit().await?;
    Ok(gone.rows_affected > 0)
}

/// Adds a bookmark under its hunt's row lock, so the cap holds and none outlives a deleted hunt.
pub async fn add_bookmark<C: TransactionTrait>(
    conn: &C,
    bookmark: Bookmark,
    max: u64,
) -> Result<BookmarkAdd, Error> {
    let txn = conn.begin().await?;
    let hunt = hunts::Entity::find_by_id(&bookmark.hunt_id)
        .filter(hunts::Column::OrgId.eq(&bookmark.org_id))
        .lock_exclusive()
        .one(&txn)
        .await?;
    if hunt.is_none() {
        return Ok(BookmarkAdd::HuntGone);
    }
    if count_bookmarks(&txn, &bookmark.org_id, &bookmark.hunt_id).await? >= max {
        return Ok(BookmarkAdd::Full);
    }
    bookmarks::ActiveModel::from(bookmark).insert(&txn).await?;
    txn.commit().await?;
    Ok(BookmarkAdd::Added)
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
    use config::meta::triggers::{TriggerModule, TriggerStatus};
    use sea_orm::{Database, DatabaseConnection};

    use super::*;
    use crate::table::migration::create_security_hunts_for_test;

    async fn db() -> DatabaseConnection {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        create_security_hunts_for_test(&db).await.unwrap();
        db
    }

    async fn with_jobs(db: &DatabaseConnection) {
        db.execute_unprepared(
            "CREATE TABLE scheduled_jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, org TEXT NOT NULL, \
             module INT NOT NULL, module_key TEXT NOT NULL, is_realtime BOOLEAN DEFAULT false \
             NOT NULL, is_silenced BOOLEAN DEFAULT false NOT NULL, status INT NOT NULL, \
             start_time BIGINT, end_time BIGINT, retries INT NOT NULL, next_run_at BIGINT NOT \
             NULL, data TEXT NOT NULL, claim_epoch BIGINT DEFAULT 0 NOT NULL, \
             UNIQUE (org, module, module_key))",
        )
        .await
        .unwrap();
    }

    async fn job_count(db: &DatabaseConnection, id: &str) -> i64 {
        let sql = format!("SELECT COUNT(*) AS n FROM scheduled_jobs WHERE module_key = '{id}'");
        let row = db
            .query_one(sea_orm::Statement::from_string(
                db.get_database_backend(),
                sql,
            ))
            .await
            .unwrap()
            .unwrap();
        row.try_get::<i64>("", "n").unwrap()
    }

    fn job_trigger(id: &str) -> Trigger {
        Trigger {
            org: "o1".to_string(),
            module: TriggerModule::SecurityHunt,
            module_key: id.to_string(),
            next_run_at: 5,
            status: TriggerStatus::Waiting,
            ..Default::default()
        }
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
            let added = add_bookmark(&db, bookmark("o1", h, id, at), 10)
                .await
                .unwrap();
            assert_eq!(added, BookmarkAdd::Added);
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

    #[tokio::test]
    async fn a_bookmark_needs_its_hunt_and_room_under_the_cap() {
        let db = db().await;
        create(&db, hunt("o1", "h1", "LOLBins", 1)).await.unwrap();
        for (id, want) in [
            ("b1", BookmarkAdd::Added),
            ("b2", BookmarkAdd::Added),
            ("b3", BookmarkAdd::Full),
        ] {
            let added = add_bookmark(&db, bookmark("o1", "h1", id, 1), 2)
                .await
                .unwrap();
            assert_eq!(added, want, "{id}");
        }
        assert_eq!(count_bookmarks(&db, "o1", "h1").await.unwrap(), 2);
        assert!(delete(&db, "o1", "h1").await.unwrap());
        let late = add_bookmark(&db, bookmark("o1", "h1", "b4", 1), 2)
            .await
            .unwrap();
        assert_eq!(late, BookmarkAdd::HuntGone);
        assert!(
            list_bookmarks(&db, "o1", "h1").await.unwrap().is_empty(),
            "no snapshot outlives its hunt"
        );
    }

    #[tokio::test]
    async fn a_save_whose_job_fails_leaves_the_hunt_so_the_retry_arms_it() {
        let db = db().await;
        let arm = JobWrite::Arm(job_trigger("h1"));
        let first = hunt("o1", "h1", "LOLBins", 1);
        assert!(
            save_with_job(&db, &first, true, |_| arm.clone())
                .await
                .is_err()
        );
        assert!(
            get(&db, "o1", "h1").await.unwrap().is_none(),
            "no hunt without its job"
        );
        assert!(
            save_with_job(&db, &first, true, |_| JobWrite::Keep)
                .await
                .unwrap()
        );

        let mut scheduled = first.clone();
        scheduled.schedule = Some(r#"{"intervalMinutes":60,"onNew":"notify"}"#.to_string());
        assert!(
            save_with_job(&db, &scheduled, false, |_| arm.clone())
                .await
                .is_err()
        );
        let kept = get(&db, "o1", "h1").await.unwrap().unwrap();
        assert_eq!(
            kept.schedule, None,
            "the stored schedule still differs, so a retry re-arms"
        );

        with_jobs(&db).await;
        assert!(
            save_with_job(&db, &scheduled, false, |_| arm.clone())
                .await
                .unwrap()
        );
        let row = db
            .query_one(sea_orm::Statement::from_string(
                db.get_database_backend(),
                "SELECT next_run_at FROM scheduled_jobs WHERE module_key = 'h1'",
            ))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(row.try_get::<i64>("", "next_run_at").unwrap(), 5);
        let mut gone = scheduled.clone();
        gone.id = "nope".to_string();
        assert!(
            !save_with_job(&db, &gone, false, |_| JobWrite::Keep)
                .await
                .unwrap()
        );
    }

    #[tokio::test]
    async fn a_stale_save_decides_its_job_on_the_stored_row_not_the_one_it_read() {
        let db = db().await;
        with_jobs(&db).await;
        let scheduled = |status: &str| Hunt {
            status: status.to_string(),
            schedule: Some(r#"{"intervalMinutes":60,"onNew":"notify"}"#.to_string()),
            ..hunt("o1", "h1", "LOLBins", 1)
        };
        let runs = |h: &Hunt| h.status == "active" && h.schedule.is_some();
        let decide = |next: Hunt| {
            move |current: Option<&Hunt>| match (current.is_some_and(runs), runs(&next)) {
                (false, true) => JobWrite::Arm(job_trigger("h1")),
                (true, false) => JobWrite::Disarm(job_trigger("h1")),
                _ => JobWrite::Keep,
            }
        };
        let active = scheduled("active");
        assert!(
            save_with_job(&db, &active, true, decide(active.clone()))
                .await
                .unwrap()
        );
        assert_eq!(job_count(&db, "h1").await, 1);
        let stale_read = get(&db, "o1", "h1").await.unwrap().unwrap();

        let paused = scheduled("paused");
        assert!(
            save_with_job(&db, &paused, false, decide(paused.clone()))
                .await
                .unwrap()
        );
        assert_eq!(job_count(&db, "h1").await, 0, "the pause disarmed");

        let edited = Hunt {
            hypothesis: "edited".to_string(),
            ..stale_read
        };
        assert!(
            save_with_job(&db, &edited, false, decide(edited.clone()))
                .await
                .unwrap()
        );
        assert_eq!(
            job_count(&db, "h1").await,
            1,
            "an active hunt saved over a paused one is armed again"
        );
    }
}
