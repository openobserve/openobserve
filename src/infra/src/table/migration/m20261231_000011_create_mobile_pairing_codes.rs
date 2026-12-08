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

//! One row per QR pairing code, stored only as a hash; region-local (MS-2).

use sea_orm_migration::prelude::*;

use super::get_text_type;

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager.create_table(create_table()).await?;
        manager.create_index(create_hash_idx()).await?;
        manager.create_index(create_user_idx()).await
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager
            .drop_table(
                Table::drop()
                    .table(MobilePairingCodes::Table)
                    .if_exists()
                    .to_owned(),
            )
            .await
    }
}

#[derive(DeriveIden)]
enum MobilePairingCodes {
    Table,
    Id,
    OrgId,
    CodeHash,
    UserEmail,
    CreatedAt,
    ExpiresAt,
    Claim,
    MatchNumber,
    ApprovedAt,
    BurnedAt,
    SpentAt,
    SpentBySession,
}

fn create_table() -> TableCreateStatement {
    use MobilePairingCodes as T;
    Table::create()
        .table(T::Table)
        .if_not_exists()
        .col(ColumnDef::new(T::Id).string().not_null().primary_key())
        .col(ColumnDef::new(T::OrgId).string().not_null())
        .col(ColumnDef::new(T::CodeHash).string().not_null())
        .col(ColumnDef::new(T::UserEmail).string().not_null())
        .col(ColumnDef::new(T::CreatedAt).big_integer().not_null())
        .col(ColumnDef::new(T::ExpiresAt).big_integer().not_null())
        .col(
            ColumnDef::new(T::Claim)
                .custom(Alias::new(get_text_type()))
                .null(),
        )
        .col(ColumnDef::new(T::MatchNumber).small_integer().null())
        .col(ColumnDef::new(T::ApprovedAt).big_integer().null())
        .col(ColumnDef::new(T::BurnedAt).big_integer().null())
        .col(ColumnDef::new(T::SpentAt).big_integer().null())
        .col(ColumnDef::new(T::SpentBySession).string().null())
        .to_owned()
}

fn create_hash_idx() -> IndexCreateStatement {
    Index::create()
        .if_not_exists()
        .table(MobilePairingCodes::Table)
        .name("idx_mobile_pairing_codes_code_hash")
        .col(MobilePairingCodes::CodeHash)
        .unique()
        .to_owned()
}

fn create_user_idx() -> IndexCreateStatement {
    Index::create()
        .if_not_exists()
        .table(MobilePairingCodes::Table)
        .name("idx_mobile_pairing_codes_user_created")
        .col(MobilePairingCodes::UserEmail)
        .col(MobilePairingCodes::CreatedAt)
        .to_owned()
}

#[cfg(test)]
mod tests {
    use sea_orm::{ConnectionTrait, Database, Statement};
    use sea_orm_migration::{MigrationName, MigrationTrait, sea_query::MysqlQueryBuilder};

    use super::*;

    const TABLE: &str = "mobile_pairing_codes";

    fn insert(id: &str, hash: &str) -> Statement {
        Statement::from_string(
            sea_orm::DbBackend::Sqlite,
            format!(
                "INSERT INTO mobile_pairing_codes \
                 (id, org_id, code_hash, user_email, created_at, expires_at) \
                 VALUES ('{id}', 'acme', '{hash}', 'ana@o2.ai', 1, 2)"
            ),
        )
    }

    /// A2a-R1: the table, its unique hash and its (user, created) index.
    #[tokio::test]
    async fn test_up_creates_the_table_and_its_indexes_and_is_idempotent() {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        let manager = SchemaManager::new(&db);

        Migration.up(&manager).await.expect("first run");
        Migration.up(&manager).await.expect("second run");

        assert!(manager.has_table(TABLE).await.unwrap());
        for idx in [
            "idx_mobile_pairing_codes_code_hash",
            "idx_mobile_pairing_codes_user_created",
        ] {
            assert!(manager.has_index(TABLE, idx).await.unwrap(), "{idx}");
        }
        db.execute(insert("c_1", "h1"))
            .await
            .expect("a fresh code with every nullable column absent is insertable");
        assert!(
            db.execute(insert("c_2", "h1")).await.is_err(),
            "one row per code hash"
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
        for col in ["code_hash", "user_email"] {
            assert!(table.contains(&format!("`{col}` varchar(")), "{table}");
        }
    }

    #[test]
    fn test_migration_name() {
        assert_eq!(
            Migration.name(),
            "m20261231_000011_create_mobile_pairing_codes"
        );
    }
}
