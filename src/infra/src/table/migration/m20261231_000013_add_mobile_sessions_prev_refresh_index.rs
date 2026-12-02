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

//! Indexes `mobile_sessions.prev_refresh_hash` uniquely, for endpoint 5's lookup (A2b Q3).

use sea_orm_migration::prelude::*;

const PREV_REFRESH_IDX: &str = "idx_mobile_sessions_prev_refresh_hash";

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager.create_index(create_prev_refresh_index()).await
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager
            .drop_index(
                Index::drop()
                    .if_exists()
                    .name(PREV_REFRESH_IDX)
                    .table(MobileSessions::Table)
                    .to_owned(),
            )
            .await
    }
}

#[derive(DeriveIden)]
enum MobileSessions {
    Table,
    PrevRefreshHash,
}

fn create_prev_refresh_index() -> IndexCreateStatement {
    Index::create()
        .if_not_exists()
        .name(PREV_REFRESH_IDX)
        .table(MobileSessions::Table)
        .col(MobileSessions::PrevRefreshHash)
        .unique()
        .to_owned()
}

#[cfg(test)]
mod tests {
    use sea_orm::{ConnectionTrait, Statement};
    use sea_orm_migration::MigrationName;

    use super::*;

    const TABLE: &str = "mobile_sessions";

    fn insert(id: &str, install: &str, refresh: &str, prev: &str) -> Statement {
        Statement::from_string(
            sea_orm::DbBackend::Sqlite,
            format!(
                "INSERT INTO mobile_sessions \
                 (id, user_email, install_id, device_name, platform, device_public_key, \
                 access_hash, access_expires_at, refresh_hash, prev_refresh_hash, \
                 refresh_expires_at, created_at) \
                 VALUES ('{id}', 'ana@o2.ai', '{install}', 'Pixel 8', 2, 'pk', 'a_{id}', 1, \
                 '{refresh}', {prev}, 1, 1)"
            ),
        )
    }

    /// A2b-R3: a previous refresh token names one session; empty ones never collide.
    #[tokio::test]
    async fn test_up_adds_a_unique_index_on_the_previous_refresh_hash_and_down_drops_it() {
        let mut opts = sea_orm::ConnectOptions::new("sqlite::memory:".to_string());
        opts.max_connections(1);
        let db = sea_orm::Database::connect(opts).await.unwrap();
        let manager = SchemaManager::new(&db);
        super::super::m20261231_000012_create_mobile_sessions::Migration
            .up(&manager)
            .await
            .unwrap();

        Migration.up(&manager).await.expect("first up");
        Migration.up(&manager).await.expect("second up");

        assert!(manager.has_index(TABLE, PREV_REFRESH_IDX).await.unwrap());
        db.execute(insert("s_1", "i_1", "r1", "NULL"))
            .await
            .unwrap();
        db.execute(insert("s_2", "i_2", "r2", "NULL"))
            .await
            .expect("two sessions without a previous token");
        db.execute(insert("s_3", "i_3", "r3", "'p1'"))
            .await
            .unwrap();
        assert!(
            db.execute(insert("s_4", "i_4", "r4", "'p1'"))
                .await
                .is_err(),
            "a previous token held by two sessions"
        );

        Migration.down(&manager).await.expect("first down");
        Migration.down(&manager).await.expect("second down");
        assert!(!manager.has_index(TABLE, PREV_REFRESH_IDX).await.unwrap());
    }

    #[test]
    fn test_migration_name() {
        assert_eq!(
            Migration.name(),
            "m20261231_000013_add_mobile_sessions_prev_refresh_index"
        );
    }
}
