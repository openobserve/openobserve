// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

//! Drops `secret_backends.ttl_secs` and `stale_max_secs`: no value cache reads them.

use sea_orm_migration::prelude::*;

const SECRET_BACKENDS: &str = "secret_backends";
/// Each column with the default `down` restores it with; one column per ALTER keeps SQLite valid.
const COLUMNS: [(&str, i32); 2] = [("ttl_secs", 300), ("stale_max_secs", 900)];

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        if !manager.has_table(SECRET_BACKENDS).await? {
            return Ok(());
        }
        for (column, _) in COLUMNS {
            if manager.has_column(SECRET_BACKENDS, column).await? {
                manager.alter_table(drop_column(column)).await?;
            }
        }
        Ok(())
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        if !manager.has_table(SECRET_BACKENDS).await? {
            return Ok(());
        }
        for (column, default) in COLUMNS {
            if !manager.has_column(SECRET_BACKENDS, column).await? {
                manager.alter_table(add_column(column, default)).await?;
            }
        }
        Ok(())
    }
}

fn drop_column(column: &str) -> TableAlterStatement {
    Table::alter()
        .table(Alias::new(SECRET_BACKENDS))
        .drop_column(Alias::new(column))
        .to_owned()
}

fn add_column(column: &str, default: i32) -> TableAlterStatement {
    Table::alter()
        .table(Alias::new(SECRET_BACKENDS))
        .add_column(
            ColumnDef::new(Alias::new(column))
                .integer()
                .not_null()
                .default(default),
        )
        .to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::table::testing::meta_store;

    #[test]
    fn postgres_statements() {
        assert_eq!(
            drop_column("ttl_secs").to_string(PostgresQueryBuilder),
            r#"ALTER TABLE "secret_backends" DROP COLUMN "ttl_secs""#
        );
        assert_eq!(
            add_column("stale_max_secs", 900).to_string(PostgresQueryBuilder),
            r#"ALTER TABLE "secret_backends" ADD COLUMN "stale_max_secs" integer NOT NULL DEFAULT 900"#
        );
    }

    #[tokio::test]
    async fn up_down_up_on_the_meta_store() {
        if !meta_store().await {
            return;
        }
        let manager = SchemaManager::new(crate::db::get_orm_client_ddl().await);
        if !manager.has_table(SECRET_BACKENDS).await.unwrap() {
            return;
        }
        Migration.down(&manager).await.unwrap();
        Migration.down(&manager).await.unwrap();
        assert_eq!(present(&manager).await, [true, true]);
        Migration.up(&manager).await.unwrap();
        Migration.up(&manager).await.unwrap();
        assert_eq!(present(&manager).await, [false, false]);
    }

    async fn present(manager: &SchemaManager<'_>) -> Vec<bool> {
        let mut found = Vec::new();
        for (column, _) in COLUMNS {
            found.push(manager.has_column(SECRET_BACKENDS, column).await.unwrap());
        }
        found
    }
}
