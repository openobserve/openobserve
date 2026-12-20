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

//! Telemetry Advisor rules: drops a user applied and the Advisor tracks, one per target.

use sea_orm::{
    ActiveValue::Set, ColumnTrait, Condition, ConnectionTrait, DbErr, EntityTrait, QueryFilter,
    QueryOrder, SqlErr, TransactionTrait, sea_query::Expr,
};

pub use super::entity::advisor_rules::Model;
/// Written before the Advisor saves a draft or a pipeline, confirmed after.
pub const PENDING: &str = "pending";
pub const REGISTERED: &str = "registered";
use super::entity::advisor_rules::{ActiveModel, Column, Entity};
use crate::errors::{DbError, Error};

/// A rule as registered: by "I've applied it", or pending while the Advisor writes its change.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct NewRule {
    pub id: String,
    pub stream_type: String,
    pub stream_name: String,
    pub kind: String,
    pub condition: Option<String>,
    pub field: Option<String>,
    pub target_hash: String,
    pub path: String,
    pub state: String,
    pub reported_by_user: bool,
    pub registered_by: String,
    pub fleet_config_id: Option<String>,
    /// The published version the Fleet edit was made on; only later versions can carry it.
    pub fleet_base_version: Option<i64>,
    pub fleet_pipeline: Option<String>,
    pub pipeline_id: Option<String>,
}

/// The Fleet draft a pending rule's apply saves, on the version and draft it was made from.
pub struct FleetDraft<'a> {
    pub config_id: &'a str,
    pub yaml: &'a str,
    pub by: &'a str,
    pub expected_latest: i64,
    pub expected_draft_at: Option<i64>,
}

pub async fn list<C: ConnectionTrait>(conn: &C, org: &str) -> Result<Vec<Model>, Error> {
    Ok(Entity::find()
        .filter(Column::Org.eq(org))
        .order_by_desc(Column::CreatedAt)
        .order_by_asc(Column::Id)
        .all(conn)
        .await?)
}

pub async fn get<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    id: &str,
) -> Result<Option<Model>, Error> {
    Ok(Entity::find_by_id(id)
        .filter(Column::Org.eq(org))
        .one(conn)
        .await?)
}

/// The tracked rule with the same target, if any.
pub async fn find_target<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    stream_type: &str,
    stream_name: &str,
    kind: &str,
    target_hash: &str,
) -> Result<Option<Model>, Error> {
    Ok(Entity::find()
        .filter(Column::Org.eq(org))
        .filter(Column::StreamType.eq(stream_type))
        .filter(Column::StreamName.eq(stream_name))
        .filter(Column::Kind.eq(kind))
        .filter(Column::TargetHash.eq(target_hash))
        .one(conn)
        .await?)
}

/// A rule whose id or target is already tracked fails with `DbError::UniqueViolation`.
pub async fn add<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    rule: NewRule,
    now: i64,
) -> Result<Model, Error> {
    let id = rule.id.clone();
    let row = ActiveModel {
        id: Set(rule.id),
        org: Set(org.to_string()),
        stream_type: Set(rule.stream_type),
        stream_name: Set(rule.stream_name),
        kind: Set(rule.kind),
        condition: Set(rule.condition),
        field: Set(rule.field),
        target_hash: Set(rule.target_hash),
        path: Set(rule.path),
        fleet_config_id: Set(rule.fleet_config_id),
        fleet_base_version: Set(rule.fleet_base_version),
        fleet_pipeline: Set(rule.fleet_pipeline),
        fleet_exporter: Set(None),
        pipeline_id: Set(rule.pipeline_id),
        registered_at: Set((rule.state != PENDING).then_some(now)),
        state: Set(rule.state),
        reported_by_user: Set(rule.reported_by_user),
        registered_by: Set(Some(rule.registered_by)),
        created_at: Set(now),
    };
    Entity::insert(row)
        .exec_without_returning(conn)
        .await
        .map_err(unique_violation)?;
    Entity::find_by_id(id)
        .one(conn)
        .await?
        .ok_or_else(|| Error::DbError(DbError::SeaORMError("rule vanished after insert".into())))
}

/// Marks a pending rule registered once its change is saved; `false` when it is gone.
pub async fn confirm<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    id: &str,
    now: i64,
) -> Result<bool, Error> {
    let result = Entity::update_many()
        .col_expr(Column::State, Expr::value(REGISTERED))
        .col_expr(Column::RegisteredAt, Expr::value(now))
        .filter(Column::Org.eq(org))
        .filter(Column::Id.eq(id))
        .filter(Column::State.eq(PENDING))
        .exec(conn)
        .await?;
    Ok(result.rows_affected > 0)
}

/// Confirms a pending rule and saves its draft in one transaction, so stopping the rule and a late
/// save exclude each other; `None` when the rule is gone, `Some(false)` when the draft moved.
pub async fn confirm_with_draft<C: TransactionTrait>(
    db: &C,
    org: &str,
    id: &str,
    now: i64,
    draft: &FleetDraft<'_>,
) -> Result<Option<bool>, Error> {
    let txn = db.begin().await?;
    if !confirm(&txn, org, id, now).await? {
        return Ok(None);
    }
    let saved = super::fleet_configs::save_draft_if_with(
        &txn,
        org,
        draft.config_id,
        draft.yaml,
        draft.by,
        now,
        draft.expected_latest,
        draft.expected_draft_at,
    )
    .await?;
    if saved == 0 {
        return Ok(Some(false));
    }
    txn.commit().await?;
    Ok(Some(true))
}

/// The rules whose change lives in one Advisor pipeline.
pub async fn list_by_pipeline<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    pipeline_id: &str,
) -> Result<Vec<Model>, Error> {
    Ok(Entity::find()
        .filter(Column::Org.eq(org))
        .filter(Column::PipelineId.eq(pipeline_id))
        .order_by_asc(Column::CreatedAt)
        .all(conn)
        .await?)
}

/// Stops tracking; `false` when the org holds no such rule.
pub async fn delete<C: ConnectionTrait>(conn: &C, org: &str, id: &str) -> Result<bool, Error> {
    let result = Entity::delete_many()
        .filter(Column::Org.eq(org))
        .filter(Column::Id.eq(id))
        .exec(conn)
        .await?;
    Ok(result.rows_affected > 0)
}

/// Deletes a rule unless it is pending and was created at or after `pending_since`.
pub async fn delete_settled<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    id: &str,
    pending_since: i64,
) -> Result<bool, Error> {
    let result = Entity::delete_many()
        .filter(Column::Org.eq(org))
        .filter(Column::Id.eq(id))
        .filter(
            Condition::any()
                .add(Column::State.ne(PENDING))
                .add(Column::CreatedAt.lt(pending_since)),
        )
        .exec(conn)
        .await?;
    Ok(result.rows_affected > 0)
}

pub async fn delete_by_org<C: ConnectionTrait>(conn: &C, org: &str) -> Result<(), Error> {
    Entity::delete_many()
        .filter(Column::Org.eq(org))
        .exec(conn)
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
    use crate::table::migration::create_advisor_tables_for_test;

    async fn db() -> DatabaseConnection {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        create_advisor_tables_for_test(&db).await.unwrap();
        db
    }

    fn rule(id: &str, hash: &str) -> NewRule {
        NewRule {
            id: id.into(),
            stream_type: "logs".into(),
            stream_name: "app".into(),
            kind: "rows".into(),
            condition: Some("{}".into()),
            field: None,
            target_hash: hash.into(),
            path: "collector_manual".into(),
            state: "registered".into(),
            reported_by_user: true,
            registered_by: "u@acme".into(),
            ..Default::default()
        }
    }

    #[tokio::test]
    async fn a_target_is_tracked_once_per_org() {
        let db = db().await;
        let row = add(&db, "acme", rule("r1", "h1"), 10).await.unwrap();
        assert_eq!((row.registered_at, row.created_at), (Some(10), 10));
        assert_eq!(row.registered_by.as_deref(), Some("u@acme"));
        let again = add(&db, "acme", rule("r2", "h1"), 11).await;
        assert!(matches!(
            again,
            Err(Error::DbError(DbError::UniqueViolation))
        ));
        let same_id = add(&db, "globex", rule("r1", "h9"), 11).await;
        assert!(matches!(
            same_id,
            Err(Error::DbError(DbError::UniqueViolation))
        ));
        add(&db, "acme", rule("r3", "h2"), 12).await.unwrap();
        add(&db, "globex", rule("r4", "h1"), 13).await.unwrap();
        let ids: Vec<String> = list(&db, "acme")
            .await
            .unwrap()
            .into_iter()
            .map(|r| r.id)
            .collect();
        assert_eq!(ids, vec!["r3", "r1"]);
        let found = find_target(&db, "acme", "logs", "app", "rows", "h1")
            .await
            .unwrap();
        assert_eq!(found.map(|r| r.id).as_deref(), Some("r1"));
        assert!(get(&db, "globex", "r1").await.unwrap().is_none());
    }

    #[tokio::test]
    async fn a_pending_rule_is_confirmed_once_and_listed_by_its_pipeline() {
        let db = db().await;
        let pending = NewRule {
            state: PENDING.into(),
            reported_by_user: false,
            pipeline_id: Some("p1".into()),
            ..rule("r1", "h1")
        };
        let row = add(&db, "acme", pending, 10).await.unwrap();
        assert_eq!((row.state.as_str(), row.registered_at), (PENDING, None));
        assert!(!confirm(&db, "globex", "r1", 11).await.unwrap());
        assert!(confirm(&db, "acme", "r1", 11).await.unwrap());
        assert!(
            !confirm(&db, "acme", "r1", 12).await.unwrap(),
            "already registered"
        );
        let row = get(&db, "acme", "r1").await.unwrap().unwrap();
        assert_eq!(
            (row.state.as_str(), row.registered_at),
            (REGISTERED, Some(11))
        );
        let ids: Vec<String> = list_by_pipeline(&db, "acme", "p1")
            .await
            .unwrap()
            .into_iter()
            .map(|r| r.id)
            .collect();
        assert_eq!(ids, vec!["r1"]);
    }

    #[tokio::test]
    async fn stop_tracking_frees_the_target() {
        let db = db().await;
        add(&db, "acme", rule("r1", "h1"), 10).await.unwrap();
        assert!(!delete(&db, "globex", "r1").await.unwrap());
        assert!(delete(&db, "acme", "r1").await.unwrap());
        assert!(!delete(&db, "acme", "r1").await.unwrap());
        add(&db, "acme", rule("r2", "h1"), 11).await.unwrap();
        delete_by_org(&db, "acme").await.unwrap();
        assert!(list(&db, "acme").await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_rule_being_applied_is_not_stopped_until_it_is_stale() {
        let db = db().await;
        let pending = NewRule {
            state: PENDING.into(),
            ..rule("r1", "h1")
        };
        add(&db, "acme", pending, 10).await.unwrap();
        add(&db, "acme", rule("r2", "h2"), 10).await.unwrap();
        assert!(!delete_settled(&db, "acme", "r1", 10).await.unwrap());
        assert!(delete_settled(&db, "acme", "r2", 10).await.unwrap());
        assert!(delete_settled(&db, "acme", "r1", 11).await.unwrap());
        assert!(list(&db, "acme").await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_draft_is_saved_only_while_its_rule_is_pending() {
        use crate::table::{fleet_configs, migration::create_fleet_collectors_for_test};
        let db = db().await;
        create_fleet_collectors_for_test(&db).await.unwrap();
        let config = fleet_configs::Model {
            org_id: "acme".into(),
            id: "c1".into(),
            description: String::new(),
            latest_version: 1,
            draft_yaml: Some("old".into()),
            draft_by: None,
            draft_at: Some(5),
            updated_at: 5,
            updated_by: "u@acme".into(),
            live_version: None,
        };
        fleet_configs::insert_with(&db, config).await.unwrap();
        let draft = |at| FleetDraft {
            config_id: "c1",
            yaml: "new",
            by: "u@acme",
            expected_latest: 1,
            expected_draft_at: Some(at),
        };
        let pending = |id| NewRule {
            state: PENDING.into(),
            ..rule(id, id)
        };
        let stored = |db| async move {
            fleet_configs::get_with(db, "acme", "c1")
                .await
                .unwrap()
                .unwrap()
                .draft_yaml
        };

        add(&db, "acme", pending("r1"), 10).await.unwrap();
        assert!(delete_settled(&db, "acme", "r1", 11).await.unwrap());
        let late = confirm_with_draft(&db, "acme", "r1", 20, &draft(5)).await;
        assert_eq!(late.unwrap(), None, "a stopped rule saves nothing");
        assert_eq!(stored(&db).await.as_deref(), Some("old"));

        add(&db, "acme", pending("r2"), 10).await.unwrap();
        let moved = confirm_with_draft(&db, "acme", "r2", 20, &draft(4)).await;
        assert_eq!(moved.unwrap(), Some(false));
        assert_eq!(
            get(&db, "acme", "r2").await.unwrap().unwrap().state,
            PENDING
        );
        assert_eq!(stored(&db).await.as_deref(), Some("old"));

        let saved = confirm_with_draft(&db, "acme", "r2", 20, &draft(5)).await;
        assert_eq!(saved.unwrap(), Some(true));
        assert_eq!(
            get(&db, "acme", "r2").await.unwrap().unwrap().state,
            REGISTERED
        );
        assert_eq!(stored(&db).await.as_deref(), Some("new"));
    }
}
