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

//! One row per mobile-app install registered for on-call pages in an org; replicated (MS-1).

use sea_orm_migration::prelude::*;

use super::get_text_type;

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager.create_table(create_table()).await?;
        manager.create_index(create_install_idx()).await?;
        manager.create_index(create_user_idx()).await
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager
            .drop_table(
                Table::drop()
                    .table(OncallPushDevices::Table)
                    .if_exists()
                    .to_owned(),
            )
            .await
    }
}

#[derive(DeriveIden)]
enum OncallPushDevices {
    Table,
    Id,
    OrgId,
    UserEmail,
    InstallId,
    SessionId,
    Platform,
    DeviceType,
    PushToken,
    PayloadKey,
    DevicePublicKey,
    DeviceName,
    OsVersion,
    AppVersion,
    Sound,
    RingThrough,
    CriticalAlerts,
    Health,
    Enabled,
    VerifiedAt,
    DisabledReason,
    LastSeenAt,
    CreatedAt,
    UpdatedAt,
}

fn create_table() -> TableCreateStatement {
    use OncallPushDevices as T;
    let text = || Alias::new(get_text_type());
    Table::create()
        .table(T::Table)
        .if_not_exists()
        .col(ColumnDef::new(T::Id).string().not_null().primary_key())
        .col(ColumnDef::new(T::OrgId).string().not_null())
        .col(ColumnDef::new(T::UserEmail).string().not_null())
        .col(ColumnDef::new(T::InstallId).string().not_null())
        .col(ColumnDef::new(T::SessionId).string().null())
        .col(ColumnDef::new(T::Platform).small_integer().not_null())
        .col(ColumnDef::new(T::DeviceType).string().not_null())
        .col(ColumnDef::new(T::PushToken).custom(text()).not_null())
        .col(ColumnDef::new(T::PayloadKey).custom(text()).not_null())
        .col(ColumnDef::new(T::DevicePublicKey).custom(text()).not_null())
        .col(ColumnDef::new(T::DeviceName).string().not_null())
        .col(ColumnDef::new(T::OsVersion).string().null())
        .col(ColumnDef::new(T::AppVersion).string().null())
        .col(ColumnDef::new(T::Sound).string().not_null())
        .col(ColumnDef::new(T::RingThrough).small_integer().not_null())
        .col(ColumnDef::new(T::CriticalAlerts).boolean().not_null())
        .col(ColumnDef::new(T::Health).custom(text()).null())
        .col(ColumnDef::new(T::Enabled).boolean().not_null())
        .col(ColumnDef::new(T::VerifiedAt).big_integer().null())
        .col(ColumnDef::new(T::DisabledReason).custom(text()).null())
        .col(ColumnDef::new(T::LastSeenAt).big_integer().null())
        .col(ColumnDef::new(T::CreatedAt).big_integer().not_null())
        .col(ColumnDef::new(T::UpdatedAt).big_integer().not_null())
        .to_owned()
}

fn create_install_idx() -> IndexCreateStatement {
    Index::create()
        .if_not_exists()
        .table(OncallPushDevices::Table)
        .name("idx_oncall_push_devices_org_user_install")
        .col(OncallPushDevices::OrgId)
        .col(OncallPushDevices::UserEmail)
        .col(OncallPushDevices::InstallId)
        .unique()
        .to_owned()
}

fn create_user_idx() -> IndexCreateStatement {
    Index::create()
        .if_not_exists()
        .table(OncallPushDevices::Table)
        .name("idx_oncall_push_devices_org_user")
        .col(OncallPushDevices::OrgId)
        .col(OncallPushDevices::UserEmail)
        .to_owned()
}

#[cfg(test)]
mod tests {
    use sea_orm::{ConnectionTrait, Database, Statement};
    use sea_orm_migration::{MigrationName, MigrationTrait, sea_query::MysqlQueryBuilder};

    use super::*;

    const TABLE: &str = "oncall_push_devices";

    fn insert(id: &str, org: &str, email: &str, install: &str) -> Statement {
        Statement::from_string(
            sea_orm::DbBackend::Sqlite,
            format!(
                "INSERT INTO oncall_push_devices \
                 (id, org_id, user_email, install_id, platform, device_type, push_token, \
                 payload_key, device_public_key, device_name, sound, ring_through, \
                 critical_alerts, enabled, created_at, updated_at) \
                 VALUES ('{id}', '{org}', '{email}', '{install}', 1, 'phone', 'tok', 'k', 'pk', \
                 'Pixel 8', 'default', 1, true, true, 1, 1)"
            ),
        )
    }

    #[tokio::test]
    async fn test_up_creates_the_table_and_its_indexes_and_is_idempotent() {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        let manager = SchemaManager::new(&db);

        Migration.up(&manager).await.expect("first run");
        Migration.up(&manager).await.expect("second run");

        assert!(manager.has_table(TABLE).await.unwrap());
        for idx in [
            "idx_oncall_push_devices_org_user_install",
            "idx_oncall_push_devices_org_user",
        ] {
            assert!(manager.has_index(TABLE, idx).await.unwrap(), "{idx}");
        }
        db.execute(insert("d_1", "acme", "ana@o2.ai", "i_1"))
            .await
            .expect("a row with every nullable column absent is insertable");
        db.execute(insert("d_2", "beta", "ana@o2.ai", "i_1"))
            .await
            .expect("the same install may register in another org");
        db.execute(insert("d_3", "acme", "bo@o2.ai", "i_1"))
            .await
            .expect("another person's install is a separate registration");
        assert!(
            db.execute(insert("d_4", "acme", "ana@o2.ai", "i_1"))
                .await
                .is_err(),
            "one row per (org, user, install)"
        );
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

    /// MySQL refuses an index on a TEXT column without a key length.
    #[test]
    fn test_indexed_columns_are_varchar_on_mysql() {
        let table = create_table().to_string(MysqlQueryBuilder);
        for col in ["org_id", "user_email", "install_id"] {
            assert!(table.contains(&format!("`{col}` varchar(")), "{table}");
        }
    }

    #[test]
    fn test_migration_name() {
        assert_eq!(
            Migration.name(),
            "m20261231_000010_create_oncall_push_devices"
        );
    }
}
