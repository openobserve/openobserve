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

//! Creates `security_entity_risk`: each entity's detection risk by org, kind and identity.

use sea_orm_migration::prelude::*;

const RECENT_INDEX: &str = "security_entity_risk_org_kind_recent_idx";
const PRUNE_INDEX: &str = "security_entity_risk_last_contribution_idx";

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager.create_table(create_statement()).await?;
        manager.create_index(recent_index()).await?;
        manager.create_index(prune_index()).await
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager
            .drop_table(
                Table::drop()
                    .table(SecurityEntityRisk::Table)
                    .if_exists()
                    .to_owned(),
            )
            .await
    }
}

#[derive(DeriveIden)]
enum SecurityEntityRisk {
    Table,
    OrgId,
    EntityKind,
    Identity,
    Score,
    ScoreAt,
    Tactics,
    Sources,
    Contributions,
    LastContributionAt,
    LastNotableAt,
    Version,
}

fn create_statement() -> TableCreateStatement {
    Table::create()
        .table(SecurityEntityRisk::Table)
        .if_not_exists()
        .col(
            ColumnDef::new(SecurityEntityRisk::OrgId)
                .string_len(256)
                .not_null(),
        )
        .col(
            ColumnDef::new(SecurityEntityRisk::EntityKind)
                .string_len(16)
                .not_null(),
        )
        .col(
            ColumnDef::new(SecurityEntityRisk::Identity)
                .string_len(256)
                .not_null(),
        )
        .col(
            ColumnDef::new(SecurityEntityRisk::Score)
                .double()
                .not_null(),
        )
        .col(
            ColumnDef::new(SecurityEntityRisk::ScoreAt)
                .big_integer()
                .not_null(),
        )
        .col(
            ColumnDef::new(SecurityEntityRisk::Tactics)
                .text()
                .not_null(),
        )
        .col(
            ColumnDef::new(SecurityEntityRisk::Sources)
                .text()
                .not_null(),
        )
        .col(
            ColumnDef::new(SecurityEntityRisk::Contributions)
                .text()
                .not_null(),
        )
        .col(
            ColumnDef::new(SecurityEntityRisk::LastContributionAt)
                .big_integer()
                .not_null(),
        )
        .col(ColumnDef::new(SecurityEntityRisk::LastNotableAt).big_integer())
        .col(
            ColumnDef::new(SecurityEntityRisk::Version)
                .big_integer()
                .not_null(),
        )
        .primary_key(
            Index::create()
                .name("pk_security_entity_risk")
                .col(SecurityEntityRisk::OrgId)
                .col(SecurityEntityRisk::EntityKind)
                .col(SecurityEntityRisk::Identity),
        )
        .to_owned()
}

/// The Entities page reads an org's rows of one kind, latest contribution first.
fn recent_index() -> IndexCreateStatement {
    Index::create()
        .if_not_exists()
        .name(RECENT_INDEX)
        .table(SecurityEntityRisk::Table)
        .col(SecurityEntityRisk::OrgId)
        .col(SecurityEntityRisk::EntityKind)
        .col(SecurityEntityRisk::LastContributionAt)
        .to_owned()
}

/// The prune reads cold rows across every org, which the primary key cannot serve.
fn prune_index() -> IndexCreateStatement {
    Index::create()
        .if_not_exists()
        .name(PRUNE_INDEX)
        .table(SecurityEntityRisk::Table)
        .col(SecurityEntityRisk::LastContributionAt)
        .to_owned()
}

#[cfg(test)]
mod tests {
    use sea_orm::{ConnectionTrait, Database, Statement};

    use super::*;

    #[tokio::test]
    async fn up_is_idempotent_and_down_drops() {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        let manager = SchemaManager::new(&db);
        Migration.up(&manager).await.unwrap();
        Migration.up(&manager).await.unwrap();
        assert!(manager.has_table("security_entity_risk").await.unwrap());
        for index in [RECENT_INDEX, PRUNE_INDEX] {
            let found = db
                .query_one(Statement::from_string(
                    db.get_database_backend(),
                    format!(
                        "SELECT name FROM sqlite_master WHERE type = 'index' AND name = '{index}'"
                    ),
                ))
                .await
                .unwrap();
            assert!(found.is_some(), "{index}");
        }
        Migration.down(&manager).await.unwrap();
        assert!(!manager.has_table("security_entity_risk").await.unwrap());
    }
}
