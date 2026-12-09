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

//! The groups one team page of a per-group alert follows.

use sea_orm::ConnectionTrait;
use sea_orm_migration::prelude::*;

const ALERT_IDX: &str = "idx_oncall_response_groups_alert";

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        create_all(manager.get_connection()).await
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager
            .drop_table(
                Table::drop()
                    .table(OncallResponseGroups::Table)
                    .if_exists()
                    .to_owned(),
            )
            .await
    }
}

#[derive(DeriveIden, Clone, Copy)]
enum OncallResponseGroups {
    Table,
    OrgId,
    ResponseId,
    AlertId,
    GroupKey,
    GroupLabels,
    IncidentId,
    State,
    FiredAt,
    RecoveredAt,
    UpdatedAt,
}

/// Creates `oncall_response_groups` and its index; shared by the migration and the test helper.
pub(crate) async fn create_all<C: ConnectionTrait>(conn: &C) -> Result<(), DbErr> {
    let backend = conn.get_database_backend();
    conn.execute(backend.build(&table())).await?;
    conn.execute(backend.build(&alert_index())).await?;
    Ok(())
}

fn table() -> TableCreateStatement {
    use OncallResponseGroups as T;
    Table::create()
        .table(T::Table)
        .if_not_exists()
        .col(ColumnDef::new(T::OrgId).string().not_null())
        .col(ColumnDef::new(T::ResponseId).string().not_null())
        .col(ColumnDef::new(T::AlertId).string_len(27).not_null())
        .col(ColumnDef::new(T::GroupKey).string_len(256).not_null())
        .col(ColumnDef::new(T::GroupLabels).text().not_null())
        .col(ColumnDef::new(T::IncidentId).char_len(27).null())
        .col(ColumnDef::new(T::State).small_integer().not_null())
        .col(ColumnDef::new(T::FiredAt).big_integer().not_null())
        .col(ColumnDef::new(T::RecoveredAt).big_integer().null())
        .col(ColumnDef::new(T::UpdatedAt).big_integer().not_null())
        .primary_key(
            Index::create()
                .name("pk_oncall_response_groups")
                .col(T::ResponseId)
                .col(T::GroupKey),
        )
        .to_owned()
}

fn alert_index() -> IndexCreateStatement {
    Index::create()
        .if_not_exists()
        .name(ALERT_IDX)
        .table(OncallResponseGroups::Table)
        .col(OncallResponseGroups::OrgId)
        .col(OncallResponseGroups::AlertId)
        .col(OncallResponseGroups::State)
        .to_owned()
}

#[cfg(test)]
mod tests {
    use collapse::*;
    use sea_orm::Database;

    use super::*;

    #[test]
    fn postgres_table_and_index_match_the_spec() {
        collapsed_eq!(
            &table().to_string(PostgresQueryBuilder),
            r#"CREATE TABLE IF NOT EXISTS "oncall_response_groups" (
                "org_id" varchar NOT NULL,
                "response_id" varchar NOT NULL,
                "alert_id" varchar(27) NOT NULL,
                "group_key" varchar(256) NOT NULL,
                "group_labels" text NOT NULL,
                "incident_id" char(27) NULL,
                "state" smallint NOT NULL,
                "fired_at" bigint NOT NULL,
                "recovered_at" bigint NULL,
                "updated_at" bigint NOT NULL,
                CONSTRAINT "pk_oncall_response_groups" PRIMARY KEY ("response_id", "group_key")
            )"#
        );
        assert_eq!(
            alert_index().to_string(PostgresQueryBuilder),
            r#"CREATE INDEX IF NOT EXISTS "idx_oncall_response_groups_alert" ON "oncall_response_groups" ("org_id", "alert_id", "state")"#
        );
    }

    #[tokio::test]
    async fn up_is_rerunnable_and_down_drops_the_table() {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        let manager = SchemaManager::new(&db);
        Migration.up(&manager).await.expect("first run");
        Migration.up(&manager).await.expect("second run");
        assert!(manager.has_table("oncall_response_groups").await.unwrap());
        assert!(
            manager
                .has_index("oncall_response_groups", ALERT_IDX)
                .await
                .unwrap()
        );
        Migration.down(&manager).await.unwrap();
        Migration.down(&manager).await.unwrap();
        assert!(!manager.has_table("oncall_response_groups").await.unwrap());
    }
}
