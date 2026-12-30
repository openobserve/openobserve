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

//! Indexes `security_entity_evaluations` by entity, so a firing asks whether any other detection
//! evaluated its entity without reading the org's every evaluation.

use sea_orm_migration::prelude::*;

const INDEX: &str = "security_entity_evaluations_entity_idx";

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager.create_index(entity_index()).await
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager
            .drop_index(
                Index::drop()
                    .if_exists()
                    .name(INDEX)
                    .table(SecurityEntityEvaluations::Table)
                    .to_owned(),
            )
            .await
    }
}

#[derive(DeriveIden)]
enum SecurityEntityEvaluations {
    Table,
    OrgId,
    EntityKind,
    EntityValue,
    EvaluatedAt,
}

fn entity_index() -> IndexCreateStatement {
    Index::create()
        .if_not_exists()
        .name(INDEX)
        .table(SecurityEntityEvaluations::Table)
        .col(SecurityEntityEvaluations::OrgId)
        .col(SecurityEntityEvaluations::EntityKind)
        .col(SecurityEntityEvaluations::EntityValue)
        .col(SecurityEntityEvaluations::EvaluatedAt)
        .to_owned()
}

#[cfg(test)]
mod tests {
    use sea_orm::{ConnectionTrait, Database, Statement};

    use super::*;

    #[tokio::test]
    async fn up_is_idempotent_and_down_drops_the_index() {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        let manager = SchemaManager::new(&db);
        super::super::m20261231_000005_create_security_entity_evaluations::Migration
            .up(&manager)
            .await
            .unwrap();
        let indexed = || async {
            let found = db
                .query_one(Statement::from_string(
                    db.get_database_backend(),
                    format!(
                        "SELECT name FROM sqlite_master WHERE type = 'index' AND name = '{INDEX}'"
                    ),
                ))
                .await
                .unwrap();
            found.is_some()
        };
        Migration.up(&manager).await.unwrap();
        Migration.up(&manager).await.unwrap();
        assert!(indexed().await);
        Migration.down(&manager).await.unwrap();
        assert!(!indexed().await);
    }
}
