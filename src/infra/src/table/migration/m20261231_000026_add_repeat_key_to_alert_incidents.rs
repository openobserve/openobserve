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

//! The alert that opened an incident and a key for that alert on its target, so incidents that
//! keep coming back can be counted.

use std::collections::HashMap;

use config::meta::alerts::incidents::{repeat_key, repeat_target};
use sea_orm::{ConnectionTrait, TransactionTrait};
use sea_orm_migration::prelude::*;

const TABLE: &str = "alert_incidents";
const REPEAT_IDX: &str = "alert_incidents_org_repeat_key_created_idx";
const PAGE_SIZE: u64 = 500;
/// The window the Recurring view and "seen before" look back over by default.
const BACKFILL_MICROS: i64 = 30 * 24 * 60 * 60 * 1_000_000;

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        for (name, column) in columns() {
            if !manager.has_column(TABLE, name).await? {
                manager.alter_table(add_column_stmt(column)).await?;
            }
        }
        manager.create_index(repeat_index()).await?;
        let since = config::utils::time::now_micros() - BACKFILL_MICROS;
        backfill(manager.get_connection(), since).await
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager
            .drop_index(
                Index::drop()
                    .if_exists()
                    .name(REPEAT_IDX)
                    .table(AlertIncidents::Table)
                    .to_owned(),
            )
            .await?;
        for (name, _) in columns() {
            if manager.has_column(TABLE, name).await? {
                manager
                    .alter_table(
                        Table::alter()
                            .table(AlertIncidents::Table)
                            .drop_column(Alias::new(name))
                            .to_owned(),
                    )
                    .await?;
            }
        }
        Ok(())
    }
}

#[derive(DeriveIden)]
enum AlertIncidents {
    Table,
    Id,
    OrgId,
    Status,
    GroupValues,
    SecurityCase,
    CreatedAt,
    OpeningAlertId,
    RepeatKey,
}

#[derive(DeriveIden)]
enum AlertIncidentAlerts {
    Table,
    IncidentId,
    AlertId,
    AlertFiredAt,
    Labels,
    CreatedAt,
}

fn columns() -> [(&'static str, ColumnDef); 2] {
    [
        (
            "opening_alert_id",
            ColumnDef::new(AlertIncidents::OpeningAlertId)
                .string_len(256)
                .null()
                .to_owned(),
        ),
        (
            "repeat_key",
            ColumnDef::new(AlertIncidents::RepeatKey)
                .string_len(64)
                .null()
                .to_owned(),
        ),
    ]
}

/// One column per statement, as SQLite takes no more.
fn add_column_stmt(mut column: ColumnDef) -> TableAlterStatement {
    Table::alter()
        .table(AlertIncidents::Table)
        .add_column(&mut column)
        .to_owned()
}

fn repeat_index() -> IndexCreateStatement {
    Index::create()
        .if_not_exists()
        .name(REPEAT_IDX)
        .table(AlertIncidents::Table)
        .col(AlertIncidents::OrgId)
        .col(AlertIncidents::RepeatKey)
        .col(AlertIncidents::CreatedAt)
        .to_owned()
}

/// Unresolved incidents are read whatever their age, as Insights counts them by opening alert.
fn candidates(after: &str, since: i64) -> SelectStatement {
    Query::select()
        .columns([AlertIncidents::Id, AlertIncidents::GroupValues])
        .from(AlertIncidents::Table)
        .and_where(Expr::col(AlertIncidents::RepeatKey).is_null())
        .and_where(Expr::col(AlertIncidents::SecurityCase).eq(false))
        .cond_where(
            Cond::any()
                .add(Expr::col(AlertIncidents::CreatedAt).gte(since))
                .add(Expr::col(AlertIncidents::Status).ne("resolved")),
        )
        .and_where(Expr::col(AlertIncidents::Id).gt(after))
        .order_by(AlertIncidents::Id, Order::Asc)
        .limit(PAGE_SIZE)
        .to_owned()
}

/// Each incident's firings linked first, the opening one first among them.
fn first_firings(ids: &[String]) -> SelectStatement {
    let (firing, first) = (Alias::new("firing"), Alias::new("first"));
    let first_at = Alias::new("first_at");
    let earliest = Query::select()
        .column(AlertIncidentAlerts::IncidentId)
        .expr_as(
            Expr::col(AlertIncidentAlerts::CreatedAt).min(),
            first_at.clone(),
        )
        .from(AlertIncidentAlerts::Table)
        .and_where(Expr::col(AlertIncidentAlerts::IncidentId).is_in(ids))
        .group_by_col(AlertIncidentAlerts::IncidentId)
        .to_owned();
    let of_firing = |column: AlertIncidentAlerts| (firing.clone(), column);
    Query::select()
        .columns([
            of_firing(AlertIncidentAlerts::IncidentId),
            of_firing(AlertIncidentAlerts::AlertId),
            of_firing(AlertIncidentAlerts::Labels),
        ])
        .from_as(AlertIncidentAlerts::Table, firing.clone())
        .join_subquery(
            JoinType::InnerJoin,
            earliest,
            first.clone(),
            Cond::all()
                .add(
                    Expr::col(of_firing(AlertIncidentAlerts::IncidentId))
                        .equals((first.clone(), AlertIncidentAlerts::IncidentId)),
                )
                .add(
                    Expr::col(of_firing(AlertIncidentAlerts::CreatedAt)).equals((first, first_at)),
                ),
        )
        .order_by(of_firing(AlertIncidentAlerts::IncidentId), Order::Asc)
        .order_by(of_firing(AlertIncidentAlerts::AlertFiredAt), Order::Asc)
        .order_by(of_firing(AlertIncidentAlerts::AlertId), Order::Asc)
        .to_owned()
}

/// Keys incidents from their group values as they are now; an incident without a firing keeps none.
async fn backfill<C: ConnectionTrait + TransactionTrait>(db: &C, since: i64) -> Result<(), DbErr> {
    let backend = db.get_database_backend();
    let mut after = String::new();
    loop {
        let rows = db
            .query_all(backend.build(&candidates(&after, since)))
            .await?;
        let Some(last) = rows.last() else {
            return Ok(());
        };
        after = last.try_get("", "id")?;
        let mut group_values: HashMap<String, serde_json::Value> = HashMap::new();
        for row in &rows {
            let id: String = row.try_get("", "id")?;
            match row.try_get("", "group_values") {
                Ok(values) => {
                    group_values.insert(id, values);
                }
                Err(e) => log::warn!("[MIGRATION] incident {id}: unreadable group_values: {e}"),
            }
        }
        let ids: Vec<String> = group_values.keys().cloned().collect();
        let txn = db.begin().await?;
        for row in txn.query_all(backend.build(&first_firings(&ids))).await? {
            let id: String = row.try_get("", "incident_id")?;
            // Only the first of an incident's rows opened it.
            let Some(values) = group_values.remove(&id) else {
                continue;
            };
            let opener: String = row.try_get("", "alert_id")?;
            let labels: Option<String> = row.try_get("", "labels")?;
            let key = repeat_key(&opener, &repeat_target(&values, labels.as_deref()));
            let stmt = Query::update()
                .table(AlertIncidents::Table)
                .value(AlertIncidents::OpeningAlertId, opener)
                .value(AlertIncidents::RepeatKey, key)
                .and_where(Expr::col(AlertIncidents::Id).eq(id))
                .to_owned();
            txn.execute(backend.build(&stmt)).await?;
        }
        txn.commit().await?;
    }
}

#[cfg(test)]
mod tests {
    use sea_orm::{Database, DatabaseConnection};

    use super::*;
    use crate::table::testing::meta_store;

    const NOW: i64 = 1_798_000_000_000_000;

    #[test]
    fn the_columns_and_the_index_build_on_both_backends() {
        let all = |build: &dyn Fn(TableAlterStatement) -> String, index: String| {
            let mut out: Vec<String> = columns()
                .into_iter()
                .map(|(_, column)| build(add_column_stmt(column)))
                .collect();
            out.push(index);
            out
        };
        let postgres = all(
            &|stmt| stmt.to_string(PostgresQueryBuilder),
            repeat_index().to_string(PostgresQueryBuilder),
        );
        assert_eq!(
            postgres,
            [
                r#"ALTER TABLE "alert_incidents" ADD COLUMN "opening_alert_id" varchar(256) NULL"#,
                r#"ALTER TABLE "alert_incidents" ADD COLUMN "repeat_key" varchar(64) NULL"#,
                r#"CREATE INDEX IF NOT EXISTS "alert_incidents_org_repeat_key_created_idx" ON "alert_incidents" ("org_id", "repeat_key", "created_at")"#,
            ]
        );
        let sqlite = all(
            &|stmt| stmt.to_string(SqliteQueryBuilder),
            repeat_index().to_string(SqliteQueryBuilder),
        );
        assert_eq!(sqlite, postgres);
    }

    async fn old_schema() -> DatabaseConnection {
        let mut opts = sea_orm::ConnectOptions::new("sqlite::memory:".to_string());
        opts.max_connections(1);
        let db = Database::connect(opts).await.unwrap();
        for table in [
            "CREATE TABLE alert_incidents (id TEXT PRIMARY KEY, org_id TEXT, status TEXT, \
             group_values TEXT, security_case BOOLEAN, created_at BIGINT)",
            "CREATE TABLE alert_incident_alerts (incident_id TEXT, alert_id TEXT, \
             alert_fired_at BIGINT, labels TEXT, created_at BIGINT)",
        ] {
            db.execute_unprepared(table).await.unwrap();
        }
        db
    }

    async fn keyed(db: &DatabaseConnection, id: &str) -> (Option<String>, Option<String>) {
        let sql =
            format!("SELECT opening_alert_id, repeat_key FROM alert_incidents WHERE id='{id}'");
        let stmt = sea_orm::Statement::from_string(db.get_database_backend(), sql);
        let row = db.query_one(stmt).await.unwrap().unwrap();
        (
            row.try_get("", "opening_alert_id").unwrap(),
            row.try_get("", "repeat_key").unwrap(),
        )
    }

    #[tokio::test]
    async fn the_backfill_keys_recent_and_unresolved_incidents_by_their_first_firing() {
        let db = old_schema().await;
        let manager = SchemaManager::new(&db);
        Migration.up(&manager).await.unwrap();
        for (id, status, values, case, created) in [
            ("grouped", "resolved", r#"{"service":"api"}"#, 0, NOW),
            ("bare", "resolved", "{}", 0, NOW),
            ("old-open", "open", "{}", 0, 1),
            ("old", "resolved", "{}", 0, 1),
            ("case", "open", "{}", 1, NOW),
            ("empty", "open", "{}", 0, NOW),
        ] {
            db.execute_unprepared(&format!(
                "INSERT INTO alert_incidents (id, org_id, status, group_values, security_case, \
                 created_at) VALUES ('{id}', 'acme', '{status}', '{values}', {case}, {created})"
            ))
            .await
            .unwrap();
        }
        for (id, alert, fired, linked) in [
            ("grouped", "later", 1, 9),
            ("grouped", "opener", 5, 5),
            ("bare", "b", 3, 5),
            ("bare", "a", 3, 5),
            ("old-open", "a", 3, 5),
            ("old", "a", 3, 5),
            ("case", "a", 3, 5),
        ] {
            db.execute_unprepared(&format!(
                "INSERT INTO alert_incident_alerts VALUES ('{id}', '{alert}', {fired}, \
                 '{{\"host\":\"h-{alert}\"}}', {linked})"
            ))
            .await
            .unwrap();
        }
        backfill(&db, NOW - BACKFILL_MICROS).await.unwrap();

        let key = |alert: &str, target: &str| {
            let target = repeat_target(&serde_json::from_str(target).unwrap(), None);
            (Some(alert.to_string()), Some(repeat_key(alert, &target)))
        };
        let expected = [
            ("grouped", key("opener", r#"{"service":"api"}"#)),
            ("bare", key("a", r#"{"host":"h-a"}"#)),
            ("old-open", key("a", r#"{"host":"h-a"}"#)),
            ("old", (None, None)),
            ("case", (None, None)),
            ("empty", (None, None)),
        ];
        for (id, want) in &expected {
            assert_eq!(&keyed(&db, id).await, want, "{id}");
        }
        db.execute_unprepared("UPDATE alert_incidents SET group_values = '{\"service\":\"b\"}'")
            .await
            .unwrap();
        backfill(&db, NOW - BACKFILL_MICROS).await.unwrap();
        assert_eq!(
            keyed(&db, "grouped").await,
            expected[0].1,
            "a rerun keeps keys"
        );
    }

    #[tokio::test]
    async fn the_backfill_pages_past_a_full_page() {
        let db = old_schema().await;
        let manager = SchemaManager::new(&db);
        Migration.up(&manager).await.unwrap();
        let last = PAGE_SIZE + 1;
        for n in 0..=last {
            db.execute_unprepared(&format!(
                "INSERT INTO alert_incidents (id, org_id, status, group_values, security_case, \
                 created_at) VALUES ('i{n:04}', 'acme', 'open', '{{}}', 0, {NOW})"
            ))
            .await
            .unwrap();
            db.execute_unprepared(&format!(
                "INSERT INTO alert_incident_alerts VALUES ('i{n:04}', 'a', 1, NULL, 1)"
            ))
            .await
            .unwrap();
        }
        backfill(&db, NOW).await.unwrap();
        for id in ["i0000".to_string(), format!("i{last:04}")] {
            assert_eq!(keyed(&db, &id).await.0.as_deref(), Some("a"), "{id}");
        }
    }

    #[tokio::test]
    async fn up_and_down_can_run_twice() {
        let db = old_schema().await;
        let manager = SchemaManager::new(&db);
        for _ in 0..2 {
            Migration.up(&manager).await.unwrap();
        }
        assert!(manager.has_index(TABLE, REPEAT_IDX).await.unwrap());
        for _ in 0..2 {
            Migration.down(&manager).await.unwrap();
        }
        assert!(!manager.has_index(TABLE, REPEAT_IDX).await.unwrap());
        assert!(!manager.has_column(TABLE, "repeat_key").await.unwrap());
    }

    #[tokio::test]
    async fn up_down_up_on_the_meta_store() {
        if !meta_store().await {
            return;
        }
        let manager = SchemaManager::new(crate::db::get_orm_client_ddl().await);
        Migration.down(&manager).await.unwrap();
        assert!(!manager.has_column(TABLE, "repeat_key").await.unwrap());
        Migration.up(&manager).await.unwrap();
        Migration.up(&manager).await.unwrap();
        assert!(manager.has_index(TABLE, REPEAT_IDX).await.unwrap());
    }
}
