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

use sea_orm_migration::prelude::*;

const TABLE: &str = "alert_incidents";
const COLUMN: &str = "number";
const COUNTER_TABLE: &str = "alert_incident_numbers";
const INDEX: &str = "alert_incidents_org_number_idx";

// A deleted incident can leave the counter ahead of the live rows.
const BACKFILL: &str = "
    WITH org_max AS (
        SELECT org_id, MAX(number) AS max_number
        FROM (
            SELECT org_id, number FROM alert_incidents WHERE number IS NOT NULL
            UNION ALL
            SELECT org_id, last_number FROM alert_incident_numbers
        ) AS allocated_numbers
        GROUP BY org_id
    )
    UPDATE alert_incidents
    SET number = ranked.next_number
    FROM (
        SELECT incident.id, COALESCE(org_max.max_number, 0) +
            ROW_NUMBER() OVER (PARTITION BY incident.org_id ORDER BY incident.created_at, incident.id)
            AS next_number
        FROM alert_incidents AS incident
        LEFT JOIN org_max ON org_max.org_id = incident.org_id
        WHERE incident.number IS NULL
    ) AS ranked
    WHERE alert_incidents.id = ranked.id AND alert_incidents.number IS NULL";

const SEED_COUNTERS: &str = "
    INSERT INTO alert_incident_numbers (org_id, last_number)
    SELECT org_id, MAX(number) FROM alert_incidents WHERE number IS NOT NULL GROUP BY org_id
    ON CONFLICT (org_id) DO UPDATE SET last_number = excluded.last_number
    WHERE alert_incident_numbers.last_number < excluded.last_number";

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager.create_table(counter_table()).await?;
        if !manager.has_column(TABLE, COLUMN).await? {
            manager
                .alter_table(
                    Table::alter()
                        .table(Alias::new(TABLE))
                        .add_column(ColumnDef::new(Alias::new(COLUMN)).big_integer().null())
                        .to_owned(),
                )
                .await?;
        }

        let conn = manager.get_connection();
        conn.execute_unprepared(BACKFILL).await?;
        conn.execute_unprepared(SEED_COUNTERS).await?;
        manager
            .create_index(
                Index::create()
                    .name(INDEX)
                    .if_not_exists()
                    .table(Alias::new(TABLE))
                    .col(AlertIncidentNumbers::OrgId)
                    .col(Alias::new(COLUMN))
                    .unique()
                    .to_owned(),
            )
            .await
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager
            .drop_index(Index::drop().if_exists().name(INDEX).to_owned())
            .await?;
        if manager.has_column(TABLE, COLUMN).await? {
            manager
                .alter_table(
                    Table::alter()
                        .table(Alias::new(TABLE))
                        .drop_column(Alias::new(COLUMN))
                        .to_owned(),
                )
                .await?;
        }
        manager
            .drop_table(
                Table::drop()
                    .table(Alias::new(COUNTER_TABLE))
                    .if_exists()
                    .to_owned(),
            )
            .await
    }
}

#[derive(DeriveIden)]
enum AlertIncidentNumbers {
    OrgId,
    LastNumber,
}

fn counter_table() -> TableCreateStatement {
    Table::create()
        .table(Alias::new(COUNTER_TABLE))
        .if_not_exists()
        .col(
            ColumnDef::new(AlertIncidentNumbers::OrgId)
                .string_len(256)
                .not_null()
                .primary_key(),
        )
        .col(
            ColumnDef::new(AlertIncidentNumbers::LastNumber)
                .big_integer()
                .not_null(),
        )
        .to_owned()
}

#[cfg(test)]
mod tests {
    use sea_orm::{DatabaseConnection, Statement};

    use super::*;

    const NUMBERS: &str = "SELECT number FROM alert_incidents ORDER BY org_id, created_at, id";
    const COUNTERS: &str = "SELECT last_number FROM alert_incident_numbers ORDER BY org_id";

    #[tokio::test]
    async fn incident_numbers_backfill_per_org_and_resume_from_the_counter() {
        for db in crate::table::migration::sqlite_and_postgres_for_test("incident_numbers").await {
            db.execute_unprepared(
                "CREATE TABLE alert_incidents (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, \
                 created_at BIGINT NOT NULL)",
            )
            .await
            .unwrap();
            db.execute_unprepared(
                "INSERT INTO alert_incidents VALUES \
                 ('a3', 'a', 30), ('a2', 'a', 10), ('b2', 'b', 20), ('a1', 'a', 10), ('b1', 'b', 5)",
            )
            .await
            .unwrap();
            let manager = SchemaManager::new(&db);
            for _ in 0..2 {
                Migration.up(&manager).await.unwrap();
                assert_eq!(numbers(&db, NUMBERS, COLUMN).await, [1, 2, 3, 1, 2]);
                assert_eq!(numbers(&db, COUNTERS, "last_number").await, [3, 2]);
            }
            assert!(manager.has_index(TABLE, INDEX).await.unwrap());

            db.execute_unprepared("DELETE FROM alert_incidents WHERE id IN ('a3', 'b2')")
                .await
                .unwrap();
            db.execute_unprepared(
                "INSERT INTO alert_incidents (id, org_id, created_at) VALUES \
                 ('a4', 'a', 40), ('a5', 'a', 50)",
            )
            .await
            .unwrap();
            Migration.up(&manager).await.unwrap();
            assert_eq!(numbers(&db, NUMBERS, COLUMN).await, [1, 2, 4, 5, 1]);
            assert_eq!(numbers(&db, COUNTERS, "last_number").await, [5, 2]);
            assert!(
                db.execute_unprepared("INSERT INTO alert_incidents VALUES ('dup', 'a', 60, 1)")
                    .await
                    .is_err()
            );

            Migration.down(&manager).await.unwrap();
            assert!(!manager.has_index(TABLE, INDEX).await.unwrap());
            assert!(!manager.has_column(TABLE, COLUMN).await.unwrap());
            assert!(!manager.has_table(COUNTER_TABLE).await.unwrap());
        }
    }

    async fn numbers(db: &DatabaseConnection, sql: &str, column: &str) -> Vec<i64> {
        db.query_all(Statement::from_string(db.get_database_backend(), sql))
            .await
            .unwrap()
            .into_iter()
            .map(|row| row.try_get("", column).unwrap())
            .collect()
    }
}
