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

//! Security case SLA due times, team and handoff time; open cases get the default targets.

use config::meta::alerts::case_sla::SlaTargets;
use sea_orm_migration::prelude::*;

const TABLE: &str = "alert_incidents";
const ACK_INDEX: &str = "alert_incidents_org_sla_ack_idx";
const RESOLVE_INDEX: &str = "alert_incidents_org_sla_resolve_idx";
const MICROS_PER_MINUTE: i64 = 60_000_000;

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        for (name, column) in columns() {
            // SQLite drops IF NOT EXISTS, so a retry must skip a column already added.
            if !manager.has_column(TABLE, name).await? {
                manager
                    .alter_table(
                        Table::alter()
                            .table(AlertIncidents::Table)
                            .add_column(column.clone())
                            .to_owned(),
                    )
                    .await?;
            }
        }
        for (name, due) in [
            (ACK_INDEX, AlertIncidents::SlaAckDueAt),
            (RESOLVE_INDEX, AlertIncidents::SlaResolveDueAt),
        ] {
            manager.create_index(due_index(name, due)).await?;
        }
        let db = manager.get_connection();
        let backend = db.get_database_backend();
        for stmt in fill_open_cases(&SlaTargets::default()) {
            db.execute(backend.build(&stmt)).await?;
        }
        Ok(())
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        for name in [ACK_INDEX, RESOLVE_INDEX] {
            manager
                .drop_index(
                    Index::drop()
                        .if_exists()
                        .name(name)
                        .table(AlertIncidents::Table)
                        .to_owned(),
                )
                .await?;
        }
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

#[derive(DeriveIden, Clone, Copy)]
enum AlertIncidents {
    Table,
    OrgId,
    Status,
    Severity,
    SecurityCase,
    CreatedAt,
    TriagedAt,
    SlaAckDueAt,
    SlaResolveDueAt,
    SlaStartedAt,
    Team,
    HandedOffAt,
}

fn columns() -> [(&'static str, ColumnDef); 5] {
    let big = |col: AlertIncidents| ColumnDef::new(col).big_integer().null().to_owned();
    [
        ("sla_ack_due_at", big(AlertIncidents::SlaAckDueAt)),
        ("sla_resolve_due_at", big(AlertIncidents::SlaResolveDueAt)),
        ("sla_started_at", big(AlertIncidents::SlaStartedAt)),
        (
            "team",
            ColumnDef::new(AlertIncidents::Team)
                .string_len(64)
                .null()
                .to_owned(),
        ),
        ("handed_off_at", big(AlertIncidents::HandedOffAt)),
    ]
}

fn due_index(name: &str, due: AlertIncidents) -> IndexCreateStatement {
    Index::create()
        .if_not_exists()
        .name(name)
        .table(AlertIncidents::Table)
        .col(AlertIncidents::OrgId)
        .col(AlertIncidents::SecurityCase)
        .col(due)
        .to_owned()
}

/// One update per priority and clock, touching only unfilled open cases, so a rerun is a no-op.
fn fill_open_cases(targets: &SlaTargets) -> Vec<UpdateStatement> {
    let open = || {
        Query::update()
            .table(AlertIncidents::Table)
            .and_where(Expr::col(AlertIncidents::SecurityCase).eq(true))
            .and_where(Expr::col(AlertIncidents::Status).ne("resolved"))
            .and_where(Expr::col(AlertIncidents::SlaStartedAt).is_null())
            .to_owned()
    };
    let mut out = Vec::new();
    for severity in ["P1", "P2", "P3", "P4"] {
        let Some(target) = targets.target(severity) else {
            continue;
        };
        let after = |minutes: u32| {
            (minutes > 0).then(|| {
                Expr::col(AlertIncidents::CreatedAt).add(i64::from(minutes) * MICROS_PER_MINUTE)
            })
        };
        if let Some(ack) = after(target.ack_minutes) {
            out.push(
                open()
                    .value(AlertIncidents::SlaAckDueAt, ack)
                    .and_where(Expr::col(AlertIncidents::Severity).eq(severity))
                    .and_where(Expr::col(AlertIncidents::TriagedAt).is_null())
                    .to_owned(),
            );
        }
        let mut resolve = open();
        resolve
            .value(
                AlertIncidents::SlaStartedAt,
                Expr::col(AlertIncidents::CreatedAt),
            )
            .and_where(Expr::col(AlertIncidents::Severity).eq(severity));
        if let Some(due) = after(target.resolve_minutes) {
            resolve.value(AlertIncidents::SlaResolveDueAt, due);
        }
        out.push(resolve);
    }
    out
}

#[cfg(test)]
mod tests {
    use sea_orm::{ConnectionTrait, Database, DatabaseConnection, Statement};
    use sea_orm_migration::SchemaManager;

    use super::*;

    const MIN: i64 = MICROS_PER_MINUTE;

    async fn cases_db() -> DatabaseConnection {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        db.execute_unprepared(
            "CREATE TABLE alert_incidents (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, \
             status TEXT NOT NULL, severity TEXT NOT NULL, security_case BOOLEAN NOT NULL \
             DEFAULT FALSE, created_at BIGINT NOT NULL, triaged_at BIGINT NULL)",
        )
        .await
        .unwrap();
        for (id, status, severity, security, triaged) in [
            ("open-p1", "open", "P1", true, None),
            ("acked-p2", "acknowledged", "P2", true, Some(5 * MIN)),
            ("closed", "resolved", "P1", true, None),
            ("ops", "open", "P1", false, None),
        ] {
            db.execute(Statement::from_sql_and_values(
                db.get_database_backend(),
                "INSERT INTO alert_incidents (id, org_id, status, severity, security_case, \
                 created_at, triaged_at) VALUES (?, 'acme', ?, ?, ?, 0, ?)",
                vec![
                    id.into(),
                    status.into(),
                    severity.into(),
                    security.into(),
                    triaged.into(),
                ],
            ))
            .await
            .unwrap();
        }
        db
    }

    async fn due_of(db: &DatabaseConnection, id: &str) -> (Option<i64>, Option<i64>, Option<i64>) {
        let row = db
            .query_one(Statement::from_sql_and_values(
                db.get_database_backend(),
                "SELECT sla_ack_due_at, sla_resolve_due_at, sla_started_at FROM alert_incidents \
                 WHERE id = ?",
                vec![id.into()],
            ))
            .await
            .unwrap()
            .unwrap();
        (
            row.try_get("", "sla_ack_due_at").unwrap(),
            row.try_get("", "sla_resolve_due_at").unwrap(),
            row.try_get("", "sla_started_at").unwrap(),
        )
    }

    async fn index_names(db: &DatabaseConnection) -> Vec<String> {
        db.query_all(Statement::from_string(
            db.get_database_backend(),
            "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'alert_incidents'",
        ))
        .await
        .unwrap()
        .iter()
        .map(|r| r.try_get::<String>("", "name").unwrap())
        .collect()
    }

    #[tokio::test]
    async fn up_fills_open_cases_only_and_reruns_and_down_undo_it() {
        let db = cases_db().await;
        let manager = SchemaManager::new(&db);
        Migration.up(&manager).await.unwrap();

        assert_eq!(
            due_of(&db, "open-p1").await,
            (Some(15 * MIN), Some(240 * MIN), Some(0))
        );
        assert_eq!(
            due_of(&db, "acked-p2").await,
            (None, Some(24 * 60 * MIN), Some(0)),
            "a case a person already acted on has met its acknowledgement"
        );
        assert_eq!(due_of(&db, "closed").await, (None, None, None));
        assert_eq!(due_of(&db, "ops").await, (None, None, None));
        let indexes = index_names(&db).await;
        assert!(indexes.iter().any(|i| i == ACK_INDEX), "{indexes:?}");
        assert!(indexes.iter().any(|i| i == RESOLVE_INDEX), "{indexes:?}");

        Migration.up(&manager).await.unwrap();
        assert_eq!(
            due_of(&db, "open-p1").await,
            (Some(15 * MIN), Some(240 * MIN), Some(0))
        );

        Migration.down(&manager).await.unwrap();
        assert!(!manager.has_column(TABLE, "team").await.unwrap());
        assert!(!manager.has_column(TABLE, "sla_ack_due_at").await.unwrap());
        assert!(index_names(&db).await.iter().all(|n| !n.contains("sla")));
    }
}
