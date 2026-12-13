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

//! Creates `alert_incident_links`: the links between incidents on services one call apart.

use sea_orm_migration::prelude::*;

const SECOND_INCIDENT_IDX: &str = "alert_incident_links_org_b_idx";

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager.create_table(create_statement()).await?;
        manager.create_index(second_incident_index()).await
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager
            .drop_table(
                Table::drop()
                    .table(AlertIncidentLinks::Table)
                    .if_exists()
                    .to_owned(),
            )
            .await
    }
}

#[derive(DeriveIden)]
enum AlertIncidentLinks {
    Table,
    OrgId,
    IncidentA,
    IncidentB,
    Direction,
    Path,
    CreatedAt,
    UpdatedAt,
}

fn create_statement() -> TableCreateStatement {
    Table::create()
        .table(AlertIncidentLinks::Table)
        .if_not_exists()
        .col(
            ColumnDef::new(AlertIncidentLinks::OrgId)
                .string_len(256)
                .not_null(),
        )
        .col(
            ColumnDef::new(AlertIncidentLinks::IncidentA)
                .string_len(128)
                .not_null(),
        )
        .col(
            ColumnDef::new(AlertIncidentLinks::IncidentB)
                .string_len(128)
                .not_null(),
        )
        .col(
            ColumnDef::new(AlertIncidentLinks::Direction)
                .string_len(16)
                .not_null(),
        )
        .col(ColumnDef::new(AlertIncidentLinks::Path).text().not_null())
        .col(
            ColumnDef::new(AlertIncidentLinks::CreatedAt)
                .big_integer()
                .not_null(),
        )
        .col(
            ColumnDef::new(AlertIncidentLinks::UpdatedAt)
                .big_integer()
                .not_null(),
        )
        .primary_key(
            Index::create()
                .col(AlertIncidentLinks::OrgId)
                .col(AlertIncidentLinks::IncidentA)
                .col(AlertIncidentLinks::IncidentB),
        )
        .to_owned()
}

/// The primary key serves lookups by the first incident; this one serves the second.
fn second_incident_index() -> IndexCreateStatement {
    Index::create()
        .if_not_exists()
        .name(SECOND_INCIDENT_IDX)
        .table(AlertIncidentLinks::Table)
        .col(AlertIncidentLinks::OrgId)
        .col(AlertIncidentLinks::IncidentB)
        .to_owned()
}

#[cfg(test)]
mod tests {
    use sea_orm::Database;

    use super::*;

    #[test]
    fn the_table_builds_on_both_backends_without_json_or_timestamp_columns() {
        for sql in [
            create_statement().to_string(PostgresQueryBuilder),
            create_statement().to_string(SqliteQueryBuilder),
        ] {
            assert!(sql.contains(r#""path" text NOT NULL"#), "{sql}");
            assert!(sql.contains(r#""created_at" bigint NOT NULL"#), "{sql}");
            assert!(sql.contains(r#""updated_at" bigint NOT NULL"#), "{sql}");
            assert!(
                sql.contains(r#"PRIMARY KEY ("org_id", "incident_a", "incident_b")"#),
                "{sql}"
            );
            assert!(!sql.contains("json") && !sql.contains("timestamp"), "{sql}");
        }
        let index = second_incident_index().to_string(PostgresQueryBuilder);
        assert!(index.contains(r#"("org_id", "incident_b")"#), "{index}");
    }

    #[tokio::test]
    async fn up_is_idempotent_and_down_drops() {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        let manager = SchemaManager::new(&db);
        Migration.up(&manager).await.unwrap();
        Migration.up(&manager).await.unwrap();
        assert!(manager.has_table("alert_incident_links").await.unwrap());
        assert!(
            manager
                .has_index("alert_incident_links", SECOND_INCIDENT_IDX)
                .await
                .unwrap()
        );
        Migration.down(&manager).await.unwrap();
        assert!(!manager.has_table("alert_incident_links").await.unwrap());
    }
}
