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

//! Turns `service_streams.id` from char(27) into varchar(27) on PostgreSQL: a char column is cast
//! to compare it with a text bind, which leaves the primary-key index unused.

use sea_orm_migration::prelude::*;

const ID_LEN: u32 = 27;

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        // SQLite has no char/varchar distinction.
        if manager.get_database_backend() != sea_orm::DbBackend::Postgres {
            return Ok(());
        }
        manager
            .alter_table(id_type_statement(
                ColumnDef::new(ServiceStreams::Id).string_len(ID_LEN),
            ))
            .await
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        if manager.get_database_backend() != sea_orm::DbBackend::Postgres {
            return Ok(());
        }
        manager
            .alter_table(id_type_statement(
                ColumnDef::new(ServiceStreams::Id).char_len(ID_LEN),
            ))
            .await
    }
}

#[derive(DeriveIden)]
enum ServiceStreams {
    Table,
    Id,
}

fn id_type_statement(column: &mut ColumnDef) -> TableAlterStatement {
    Table::alter()
        .table(ServiceStreams::Table)
        .modify_column(column.not_null())
        .to_owned()
}

#[cfg(test)]
mod tests {
    use sea_orm::{
        ConnectOptions, ConnectionTrait, Database, DatabaseBackend, DatabaseConnection, Statement,
    };
    use svix_ksuid::{Ksuid, KsuidLike};

    use super::*;

    async fn update_plan(db: &DatabaseConnection, id: &str) -> String {
        let explain = Statement::from_sql_and_values(
            DatabaseBackend::Postgres,
            "EXPLAIN UPDATE service_streams SET last_seen = last_seen WHERE id = $1",
            [id.into()],
        );
        let rows = db.query_all(explain).await.unwrap();
        rows.iter()
            .map(|row| row.try_get::<String>("", "QUERY PLAN").unwrap())
            .collect::<Vec<_>>()
            .join("\n")
    }

    #[tokio::test]
    async fn sqlite_is_untouched() {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        Migration.up(&SchemaManager::new(&db)).await.unwrap();
    }

    #[tokio::test]
    async fn postgres_text_bind_uses_primary_key_after_migration() {
        let Ok(dsn) = std::env::var("ZO_META_POSTGRES_DSN") else {
            return;
        };
        if dsn.trim().is_empty() {
            return;
        }
        let exec = |sql: String| Statement::from_string(DatabaseBackend::Postgres, sql);
        let schema = format!(
            "svc_streams_id_{}",
            Ksuid::new(None, None).to_string().to_ascii_lowercase()
        );
        let admin = Database::connect(&dsn).await.unwrap();
        admin
            .execute(exec(format!(r#"CREATE SCHEMA "{schema}""#)))
            .await
            .unwrap();
        let mut options = ConnectOptions::new(dsn);
        options
            .max_connections(1)
            .set_schema_search_path(schema.clone());
        let db = Database::connect(options).await.unwrap();
        let id = Ksuid::new(None, None).to_string();
        for sql in [
            "CREATE TABLE service_streams (id char(27) PRIMARY KEY, last_seen bigint)".to_string(),
            format!("INSERT INTO service_streams VALUES ('{id}', 1)"),
            "SET enable_seqscan = off".to_string(),
        ] {
            db.execute(exec(sql)).await.unwrap();
        }
        let before = update_plan(&db, &id).await;
        assert!(!before.contains("Index Scan"), "{before}");

        Migration.up(&SchemaManager::new(&db)).await.unwrap();
        let after = update_plan(&db, &id).await;
        assert!(
            after.contains("Index Scan using service_streams_pkey"),
            "{after}"
        );
        let matched = db
            .execute(Statement::from_sql_and_values(
                DatabaseBackend::Postgres,
                "UPDATE service_streams SET last_seen = 2 WHERE id = $1",
                [id.into()],
            ))
            .await
            .unwrap();
        assert_eq!(matched.rows_affected(), 1);

        db.close().await.unwrap();
        admin
            .execute(exec(format!(r#"DROP SCHEMA "{schema}" CASCADE"#)))
            .await
            .unwrap();
    }
}
