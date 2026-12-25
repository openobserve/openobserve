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

//! Deletes the shared per-stream eval watermarks from `kv_store`; each trace/session eval job now
//! keeps its own cursor in its scheduler row, so nothing reads them.

use sea_orm::ConnectionTrait;
use sea_orm_migration::prelude::*;

const KV_STORE: &str = "kv_store";
/// `/llm_eval/evaluation_watermarks/` as a LIKE pattern; `!` escapes the `_` wildcards.
const WATERMARK_KEYS: &str = "/llm!_eval/evaluation!_watermarks/%";

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        if !manager.has_table(KV_STORE).await? {
            return Ok(());
        }
        let db = manager.get_connection();
        let removed = db
            .execute(db.get_database_backend().build(&delete_statement()))
            .await?
            .rows_affected();
        if removed > 0 {
            log::info!("[EVAL_JOBS] removed {removed} shared eval watermark kv_store rows");
        }
        Ok(())
    }

    async fn down(&self, _manager: &SchemaManager) -> Result<(), DbErr> {
        Ok(())
    }
}

fn delete_statement() -> DeleteStatement {
    Query::delete()
        .from_table(KvStore::Table)
        .and_where(Expr::col(KvStore::Key).like(LikeExpr::new(WATERMARK_KEYS).escape('!')))
        .to_owned()
}

#[derive(DeriveIden)]
enum KvStore {
    Table,
    Key,
}

#[cfg(test)]
mod tests {
    use sea_orm::{Database, Statement};

    use super::*;

    #[test]
    fn postgres() {
        assert_eq!(
            &delete_statement().to_string(PostgresQueryBuilder),
            r#"DELETE FROM "kv_store" WHERE "key" LIKE '/llm!_eval/evaluation!_watermarks/%' ESCAPE '!'"#
        );
    }

    #[tokio::test]
    async fn watermark_rows_are_removed_in_every_org_and_nothing_else() {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        let manager = SchemaManager::new(&db);
        Migration.up(&manager).await.expect("no kv_store table yet");
        db.execute_unprepared(
            "CREATE TABLE kv_store (org_id varchar(256), key varchar(256), value blob, \
             created_at bigint, updated_at bigint, PRIMARY KEY (org_id, key))",
        )
        .await
        .unwrap();
        db.execute_unprepared(
            "INSERT INTO kv_store VALUES \
             ('acme', '/llm_eval/evaluation_watermarks/acme/traces/default', x'00', 1, 1), \
             ('beta', '/llm_eval/evaluation_watermarks/beta/traces/a%2Fb', x'00', 1, 1), \
             ('acme', '/llmXeval/evaluationXwatermarks/acme/traces/default', x'00', 1, 1), \
             ('acme', '/llm_eval/other/acme', x'00', 1, 1)",
        )
        .await
        .unwrap();

        Migration.up(&manager).await.unwrap();
        Migration.up(&manager).await.expect("a rerun finds nothing");

        let rows = db
            .query_all(Statement::from_string(
                db.get_database_backend(),
                "SELECT key FROM kv_store ORDER BY key",
            ))
            .await
            .unwrap();
        let left: Vec<String> = rows.iter().map(|r| r.try_get("", "key").unwrap()).collect();
        assert_eq!(
            left,
            [
                "/llm_eval/other/acme".to_string(),
                "/llmXeval/evaluationXwatermarks/acme/traces/default".to_string(),
            ]
        );
    }
}
