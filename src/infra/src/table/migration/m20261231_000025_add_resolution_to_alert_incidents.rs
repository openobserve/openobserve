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

//! Who closed an incident, and the cause and note they recorded; NULL is "not recorded".

use sea_orm_migration::prelude::*;

const TABLE: &str = "alert_incidents";

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        for (name, column) in columns() {
            if !manager.has_column(TABLE, name).await? {
                manager.alter_table(add_column_stmt(column)).await?;
            }
        }
        Ok(())
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        for (name, _) in columns() {
            if manager.has_column(TABLE, name).await? {
                manager.alter_table(drop_column_stmt(name)).await?;
            }
        }
        Ok(())
    }
}

fn columns() -> [(&'static str, ColumnDef); 3] {
    let named = |name: &str| ColumnDef::new(Alias::new(name));
    [
        (
            "resolved_by",
            named("resolved_by").string_len(256).null().to_owned(),
        ),
        (
            "resolve_cause",
            named("resolve_cause").string_len(64).null().to_owned(),
        ),
        (
            "resolve_note",
            named("resolve_note").text().null().to_owned(),
        ),
    ]
}

/// One column per statement, as SQLite takes no more.
fn add_column_stmt(mut column: ColumnDef) -> TableAlterStatement {
    Table::alter()
        .table(Alias::new(TABLE))
        .add_column(&mut column)
        .to_owned()
}

fn drop_column_stmt(name: &str) -> TableAlterStatement {
    Table::alter()
        .table(Alias::new(TABLE))
        .drop_column(Alias::new(name))
        .to_owned()
}

#[cfg(test)]
mod tests {
    use sea_orm::{ConnectionTrait, Database};

    use super::*;
    use crate::table::testing::meta_store;

    #[test]
    fn each_column_is_nullable_on_both_backends() {
        let postgres = columns()
            .map(|(_, column)| add_column_stmt(column).to_string(PostgresQueryBuilder))
            .join("\n");
        assert_eq!(
            postgres,
            r#"ALTER TABLE "alert_incidents" ADD COLUMN "resolved_by" varchar(256) NULL
ALTER TABLE "alert_incidents" ADD COLUMN "resolve_cause" varchar(64) NULL
ALTER TABLE "alert_incidents" ADD COLUMN "resolve_note" text NULL"#
        );
        let sqlite = columns()
            .map(|(_, column)| add_column_stmt(column).to_string(SqliteQueryBuilder))
            .join("\n");
        assert_eq!(sqlite, postgres);
    }

    #[tokio::test]
    async fn existing_rows_get_null_and_up_down_up_round_trips() {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        db.execute_unprepared("CREATE TABLE alert_incidents (id TEXT PRIMARY KEY)")
            .await
            .unwrap();
        db.execute_unprepared("INSERT INTO alert_incidents VALUES ('i')")
            .await
            .unwrap();
        let manager = SchemaManager::new(&db);
        Migration.up(&manager).await.unwrap();
        Migration.up(&manager).await.unwrap();
        let stmt = sea_orm::Statement::from_string(
            db.get_database_backend(),
            "SELECT * FROM alert_incidents",
        );
        let row = db.query_one(stmt).await.unwrap().unwrap();
        for (name, _) in columns() {
            assert_eq!(row.try_get::<Option<String>>("", name).unwrap(), None);
        }
        Migration.down(&manager).await.unwrap();
        Migration.down(&manager).await.unwrap();
        for (name, _) in columns() {
            assert!(!manager.has_column(TABLE, name).await.unwrap(), "{name}");
        }
        Migration.up(&manager).await.unwrap();
        assert!(manager.has_column(TABLE, "resolve_note").await.unwrap());
    }

    #[tokio::test]
    async fn up_down_up_on_the_meta_store() {
        if !meta_store().await {
            return;
        }
        let manager = SchemaManager::new(crate::db::get_orm_client_ddl().await);
        Migration.down(&manager).await.unwrap();
        assert!(!manager.has_column(TABLE, "resolved_by").await.unwrap());
        Migration.up(&manager).await.unwrap();
        Migration.up(&manager).await.unwrap();
        assert!(manager.has_column(TABLE, "resolved_by").await.unwrap());
    }
}
