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

//! This cluster's sign-up at the push relay, at most one row; region-local, never replicated.

use sea_orm_migration::prelude::*;

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager.create_table(create_table()).await
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager
            .drop_table(
                Table::drop()
                    .table(PushRelayRegistration::Table)
                    .if_exists()
                    .to_owned(),
            )
            .await
    }
}

#[derive(DeriveIden)]
enum PushRelayRegistration {
    Table,
    RelayUrl,
    InstallationId,
    RegisteredAt,
    InstanceKeyId,
    LicenseId,
    PushStopsAt,
    ClockSkewAt,
    ClockSkewSecs,
}

fn create_table() -> TableCreateStatement {
    Table::create()
        .table(PushRelayRegistration::Table)
        .if_not_exists()
        .col(
            ColumnDef::new(PushRelayRegistration::RelayUrl)
                .string()
                .not_null()
                .primary_key(),
        )
        .col(
            ColumnDef::new(PushRelayRegistration::InstallationId)
                .string()
                .not_null(),
        )
        .col(
            ColumnDef::new(PushRelayRegistration::RegisteredAt)
                .big_integer()
                .not_null(),
        )
        .col(
            ColumnDef::new(PushRelayRegistration::InstanceKeyId)
                .string()
                .not_null(),
        )
        .col(
            ColumnDef::new(PushRelayRegistration::LicenseId)
                .string()
                .not_null(),
        )
        .col(
            ColumnDef::new(PushRelayRegistration::PushStopsAt)
                .big_integer()
                .null(),
        )
        .col(
            ColumnDef::new(PushRelayRegistration::ClockSkewAt)
                .big_integer()
                .null(),
        )
        .col(
            ColumnDef::new(PushRelayRegistration::ClockSkewSecs)
                .big_integer()
                .null(),
        )
        .to_owned()
}

#[cfg(test)]
mod tests {
    use sea_orm::{ConnectionTrait, Database, DatabaseConnection, Statement};
    use sea_orm_migration::{MigrationName, MigrationTrait};

    use super::*;

    const TABLE: &str = "push_relay_registration";

    async fn columns(db: &DatabaseConnection) -> Vec<String> {
        let rows = db
            .query_all(Statement::from_string(
                sea_orm::DbBackend::Sqlite,
                format!("SELECT name FROM pragma_table_info('{TABLE}') ORDER BY name"),
            ))
            .await
            .unwrap();
        rows.iter()
            .map(|r| r.try_get::<String>("", "name").unwrap())
            .collect()
    }

    #[tokio::test]
    async fn test_up_creates_the_table_and_is_idempotent() {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        let manager = SchemaManager::new(&db);

        Migration.up(&manager).await.expect("first run");
        Migration.up(&manager).await.expect("second run");

        assert!(manager.has_table(TABLE).await.unwrap());
        assert_eq!(
            columns(&db).await,
            vec![
                "clock_skew_at",
                "clock_skew_secs",
                "installation_id",
                "instance_key_id",
                "license_id",
                "push_stops_at",
                "registered_at",
                "relay_url",
            ]
        );
        let insert = Statement::from_string(
            sea_orm::DbBackend::Sqlite,
            "INSERT INTO push_relay_registration \
             (relay_url, installation_id, registered_at, instance_key_id, license_id) \
             VALUES ('https://push.example', 'inst_1', 1, 'k1', 'lic_1')",
        );
        db.execute(insert.clone())
            .await
            .expect("a row with the notices unset must be insertable");
        assert!(db.execute(insert).await.is_err(), "relay_url is the key");
    }

    #[tokio::test]
    async fn test_down_drops_the_table() {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        let manager = SchemaManager::new(&db);
        Migration.up(&manager).await.unwrap();
        Migration.down(&manager).await.unwrap();
        assert!(!manager.has_table(TABLE).await.unwrap());
        Migration.down(&manager).await.unwrap();
    }

    #[test]
    fn test_migration_name() {
        assert_eq!(
            Migration.name(),
            "m20261231_000004_create_push_relay_registration"
        );
    }
}
