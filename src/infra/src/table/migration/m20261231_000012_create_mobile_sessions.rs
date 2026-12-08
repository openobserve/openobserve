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

//! One mobile-app session per (person, install), holding only token hashes; region-local (MS-2).

use sea_orm_migration::prelude::*;

use super::get_text_type;

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager.create_table(create_table()).await?;
        for idx in [
            unique_idx(
                "idx_mobile_sessions_user_install",
                &[MobileSessions::UserEmail, MobileSessions::InstallId],
            ),
            unique_idx(
                "idx_mobile_sessions_access_hash",
                &[MobileSessions::AccessHash],
            ),
            unique_idx(
                "idx_mobile_sessions_refresh_hash",
                &[MobileSessions::RefreshHash],
            ),
        ] {
            manager.create_index(idx).await?;
        }
        Ok(())
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager
            .drop_table(
                Table::drop()
                    .table(MobileSessions::Table)
                    .if_exists()
                    .to_owned(),
            )
            .await
    }
}

#[derive(DeriveIden, Clone, Copy)]
enum MobileSessions {
    Table,
    Id,
    UserEmail,
    InstallId,
    DeviceName,
    Platform,
    DevicePublicKey,
    AccessHash,
    AccessExpiresAt,
    RefreshHash,
    PrevRefreshHash,
    RefreshExpiresAt,
    CreatedAt,
    LastUsedAt,
    RevokedAt,
}

fn create_table() -> TableCreateStatement {
    use MobileSessions as T;
    Table::create()
        .table(T::Table)
        .if_not_exists()
        .col(ColumnDef::new(T::Id).string().not_null().primary_key())
        .col(ColumnDef::new(T::UserEmail).string().not_null())
        .col(ColumnDef::new(T::InstallId).string().not_null())
        .col(ColumnDef::new(T::DeviceName).string().not_null())
        .col(ColumnDef::new(T::Platform).small_integer().not_null())
        .col(
            ColumnDef::new(T::DevicePublicKey)
                .custom(Alias::new(get_text_type()))
                .not_null(),
        )
        .col(ColumnDef::new(T::AccessHash).string().not_null())
        .col(ColumnDef::new(T::AccessExpiresAt).big_integer().not_null())
        .col(ColumnDef::new(T::RefreshHash).string().not_null())
        .col(ColumnDef::new(T::PrevRefreshHash).string().null())
        .col(ColumnDef::new(T::RefreshExpiresAt).big_integer().not_null())
        .col(ColumnDef::new(T::CreatedAt).big_integer().not_null())
        .col(ColumnDef::new(T::LastUsedAt).big_integer().null())
        .col(ColumnDef::new(T::RevokedAt).big_integer().null())
        .to_owned()
}

fn unique_idx(name: &str, cols: &[MobileSessions]) -> IndexCreateStatement {
    let mut idx = Index::create();
    idx.if_not_exists()
        .table(MobileSessions::Table)
        .name(name)
        .unique();
    for col in cols {
        idx.col(*col);
    }
    idx.to_owned()
}

#[cfg(test)]
mod tests {
    use sea_orm::{ConnectionTrait, Database, Statement};
    use sea_orm_migration::{MigrationName, MigrationTrait, sea_query::MysqlQueryBuilder};

    use super::*;

    const TABLE: &str = "mobile_sessions";

    fn insert(id: &str, email: &str, install: &str, access: &str, refresh: &str) -> Statement {
        Statement::from_string(
            sea_orm::DbBackend::Sqlite,
            format!(
                "INSERT INTO mobile_sessions \
                 (id, user_email, install_id, device_name, platform, device_public_key, \
                 access_hash, access_expires_at, refresh_hash, refresh_expires_at, created_at) \
                 VALUES ('{id}', '{email}', '{install}', 'Pixel 8', 2, 'pk', '{access}', 1, \
                 '{refresh}', 1, 1)"
            ),
        )
    }

    /// A2a-R1: one session per (user, install), and every token hash is unique.
    #[tokio::test]
    async fn test_up_creates_the_table_and_its_unique_indexes_and_is_idempotent() {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        let manager = SchemaManager::new(&db);

        Migration.up(&manager).await.expect("first run");
        Migration.up(&manager).await.expect("second run");

        assert!(manager.has_table(TABLE).await.unwrap());
        for idx in [
            "idx_mobile_sessions_user_install",
            "idx_mobile_sessions_access_hash",
            "idx_mobile_sessions_refresh_hash",
        ] {
            assert!(manager.has_index(TABLE, idx).await.unwrap(), "{idx}");
        }
        db.execute(insert("s_1", "ana@o2.ai", "i_1", "a1", "r1"))
            .await
            .expect("a session with prev_refresh_hash, last_used_at and revoked_at empty");
        db.execute(insert("s_2", "bo@o2.ai", "i_1", "a2", "r2"))
            .await
            .expect("another person on the same install");
        for (row, why) in [
            (
                insert("s_3", "ana@o2.ai", "i_1", "a3", "r3"),
                "a second session for the same user and install",
            ),
            (insert("s_4", "ana@o2.ai", "i_2", "a1", "r4"), "access hash"),
            (
                insert("s_5", "ana@o2.ai", "i_3", "a5", "r1"),
                "refresh hash",
            ),
        ] {
            assert!(db.execute(row).await.is_err(), "{why}");
        }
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
        for col in ["user_email", "install_id", "access_hash", "refresh_hash"] {
            assert!(table.contains(&format!("`{col}` varchar(")), "{table}");
        }
    }

    #[test]
    fn test_migration_name() {
        assert_eq!(Migration.name(), "m20261231_000012_create_mobile_sessions");
    }
}
