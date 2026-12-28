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

//! Indexes for the incident list and Insights, which read one org by a time.

use sea_orm_migration::prelude::*;

const TABLE: &str = "alert_incidents";
/// `(index, column)`; each index leads with the org.
const INDEXES: [(&str, &str); 3] = [
    ("alert_incidents_org_created_idx", "created_at"),
    ("alert_incidents_org_last_alert_idx", "last_alert_at"),
    ("alert_incidents_org_resolved_idx", "resolved_at"),
];

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        for (name, column) in INDEXES {
            manager.create_index(org_index(name, column)).await?;
        }
        Ok(())
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        for (name, _) in INDEXES {
            manager
                .drop_index(
                    Index::drop()
                        .if_exists()
                        .name(name)
                        .table(Alias::new(TABLE))
                        .to_owned(),
                )
                .await?;
        }
        Ok(())
    }
}

fn org_index(name: &str, column: &str) -> IndexCreateStatement {
    Index::create()
        .if_not_exists()
        .name(name)
        .table(Alias::new(TABLE))
        .col(Alias::new("org_id"))
        .col(Alias::new(column))
        .to_owned()
}

#[cfg(test)]
mod tests {
    use sea_orm::{ConnectionTrait, Database};

    use super::*;

    #[test]
    fn an_index_leads_with_the_org_on_both_backends() {
        let (name, column) = INDEXES[0];
        let expected = r#"CREATE INDEX IF NOT EXISTS "alert_incidents_org_created_idx" ON "alert_incidents" ("org_id", "created_at")"#;
        assert_eq!(
            org_index(name, column).to_string(PostgresQueryBuilder),
            expected
        );
        assert_eq!(
            org_index(name, column).to_string(SqliteQueryBuilder),
            expected
        );
    }

    #[tokio::test]
    async fn up_and_down_can_run_twice() {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        db.execute_unprepared(
            "CREATE TABLE alert_incidents (id TEXT PRIMARY KEY, org_id TEXT, created_at BIGINT, \
             last_alert_at BIGINT, resolved_at BIGINT)",
        )
        .await
        .unwrap();
        let manager = SchemaManager::new(&db);
        for _ in 0..2 {
            Migration.up(&manager).await.unwrap();
        }
        for (name, _) in INDEXES {
            assert!(manager.has_index(TABLE, name).await.unwrap(), "{name}");
        }
        for _ in 0..2 {
            Migration.down(&manager).await.unwrap();
        }
        for (name, _) in INDEXES {
            assert!(!manager.has_index(TABLE, name).await.unwrap(), "{name}");
        }
    }
}
