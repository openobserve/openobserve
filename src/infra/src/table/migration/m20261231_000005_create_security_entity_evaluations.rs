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

//! Creates `security_entity_evaluations`: each evaluation of a SIEM detection that named an
//! entity, pruned after a week, from which a firing reads how often it saw that entity.

use sea_orm_migration::prelude::*;

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager.create_table(create_statement()).await?;
        manager.create_index(evaluated_at_index()).await
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager
            .drop_table(
                Table::drop()
                    .table(SecurityEntityEvaluations::Table)
                    .if_exists()
                    .to_owned(),
            )
            .await
    }
}

#[derive(DeriveIden)]
enum SecurityEntityEvaluations {
    Table,
    OrgId,
    DetectionKey,
    EntityKind,
    EntityValue,
    EvaluatedAt,
}

fn create_statement() -> TableCreateStatement {
    Table::create()
        .table(SecurityEntityEvaluations::Table)
        .if_not_exists()
        .col(
            ColumnDef::new(SecurityEntityEvaluations::OrgId)
                .string_len(256)
                .not_null(),
        )
        .col(
            ColumnDef::new(SecurityEntityEvaluations::DetectionKey)
                .string_len(64)
                .not_null(),
        )
        .col(
            ColumnDef::new(SecurityEntityEvaluations::EntityKind)
                .string_len(32)
                .not_null(),
        )
        .col(
            ColumnDef::new(SecurityEntityEvaluations::EntityValue)
                .string_len(64)
                .not_null(),
        )
        .col(
            ColumnDef::new(SecurityEntityEvaluations::EvaluatedAt)
                .big_integer()
                .not_null(),
        )
        .primary_key(
            Index::create()
                .name("pk_security_entity_evaluations")
                .col(SecurityEntityEvaluations::OrgId)
                .col(SecurityEntityEvaluations::DetectionKey)
                .col(SecurityEntityEvaluations::EntityKind)
                .col(SecurityEntityEvaluations::EntityValue)
                .col(SecurityEntityEvaluations::EvaluatedAt),
        )
        .to_owned()
}

/// The prune deletes by age across every org, which the primary key cannot serve.
fn evaluated_at_index() -> IndexCreateStatement {
    Index::create()
        .if_not_exists()
        .name("security_entity_evaluations_evaluated_at_idx")
        .table(SecurityEntityEvaluations::Table)
        .col(SecurityEntityEvaluations::EvaluatedAt)
        .to_owned()
}

#[cfg(test)]
mod tests {
    use sea_orm::Database;

    use super::*;

    #[tokio::test]
    async fn up_is_idempotent_and_down_drops() {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        let manager = SchemaManager::new(&db);
        Migration.up(&manager).await.unwrap();
        Migration.up(&manager).await.unwrap();
        assert!(
            manager
                .has_table("security_entity_evaluations")
                .await
                .unwrap()
        );
        assert!(
            manager
                .has_index(
                    "security_entity_evaluations",
                    "security_entity_evaluations_evaluated_at_idx"
                )
                .await
                .unwrap()
        );
        Migration.down(&manager).await.unwrap();
        assert!(
            !manager
                .has_table("security_entity_evaluations")
                .await
                .unwrap()
        );
    }
}
