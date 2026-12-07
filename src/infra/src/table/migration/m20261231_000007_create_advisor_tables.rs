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

//! Telemetry Advisor tables: the per-org config, the ignore list and the tracked drop rules.

use sea_orm_migration::prelude::*;

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager.create_table(configs_table()).await?;
        manager.create_table(ignores_table()).await?;
        manager.create_index(ignores_unique_index()).await?;
        manager.create_table(rules_table()).await?;
        manager.create_index(rules_unique_index()).await
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        for table in [
            AdvisorRules::Table.into_iden(),
            AdvisorIgnores::Table.into_iden(),
            AdvisorConfigs::Table.into_iden(),
        ] {
            manager
                .drop_table(Table::drop().table(table).if_exists().to_owned())
                .await?;
        }
        Ok(())
    }
}

#[derive(DeriveIden)]
enum AdvisorConfigs {
    Table,
    Org,
    Enabled,
    FrequencyMinutes,
    WindowDays,
    HistoryFrom,
    HistoryTo,
    CreatedAt,
    UpdatedAt,
}

#[derive(DeriveIden)]
enum AdvisorIgnores {
    Table,
    Id,
    Org,
    Kind,
    StreamType,
    StreamName,
    Field,
    Reason,
    CreatedBy,
    CreatedAt,
}

#[derive(DeriveIden)]
enum AdvisorRules {
    Table,
    Id,
    Org,
    StreamType,
    StreamName,
    Kind,
    Condition,
    Field,
    TargetHash,
    Path,
    FleetConfigId,
    FleetBaseVersion,
    FleetPipeline,
    FleetExporter,
    PipelineId,
    State,
    ReportedByUser,
    RegisteredBy,
    RegisteredAt,
    CreatedAt,
}

fn configs_table() -> TableCreateStatement {
    Table::create()
        .table(AdvisorConfigs::Table)
        .if_not_exists()
        .col(
            ColumnDef::new(AdvisorConfigs::Org)
                .string_len(256)
                .not_null()
                .primary_key(),
        )
        .col(
            ColumnDef::new(AdvisorConfigs::Enabled)
                .boolean()
                .not_null()
                .default(false),
        )
        .col(
            ColumnDef::new(AdvisorConfigs::FrequencyMinutes)
                .integer()
                .not_null()
                .default(1440),
        )
        .col(
            ColumnDef::new(AdvisorConfigs::WindowDays)
                .integer()
                .not_null()
                .default(30),
        )
        .col(
            ColumnDef::new(AdvisorConfigs::HistoryFrom)
                .big_integer()
                .null(),
        )
        .col(
            ColumnDef::new(AdvisorConfigs::HistoryTo)
                .big_integer()
                .null(),
        )
        .col(
            ColumnDef::new(AdvisorConfigs::CreatedAt)
                .big_integer()
                .not_null(),
        )
        .col(
            ColumnDef::new(AdvisorConfigs::UpdatedAt)
                .big_integer()
                .not_null(),
        )
        .to_owned()
}

fn ignores_table() -> TableCreateStatement {
    Table::create()
        .table(AdvisorIgnores::Table)
        .if_not_exists()
        .col(
            ColumnDef::new(AdvisorIgnores::Id)
                .string_len(27)
                .not_null()
                .primary_key(),
        )
        .col(
            ColumnDef::new(AdvisorIgnores::Org)
                .string_len(256)
                .not_null(),
        )
        .col(
            ColumnDef::new(AdvisorIgnores::Kind)
                .string_len(64)
                .not_null(),
        )
        .col(
            ColumnDef::new(AdvisorIgnores::StreamType)
                .string_len(32)
                .not_null(),
        )
        .col(
            ColumnDef::new(AdvisorIgnores::StreamName)
                .string_len(256)
                .not_null(),
        )
        // Empty for a stream-level finding: a NULL would never collide in the unique key.
        .col(
            ColumnDef::new(AdvisorIgnores::Field)
                .string_len(512)
                .not_null()
                .default(""),
        )
        .col(ColumnDef::new(AdvisorIgnores::Reason).text().null())
        .col(
            ColumnDef::new(AdvisorIgnores::CreatedBy)
                .string_len(256)
                .not_null(),
        )
        .col(
            ColumnDef::new(AdvisorIgnores::CreatedAt)
                .big_integer()
                .not_null(),
        )
        .to_owned()
}

fn ignores_unique_index() -> IndexCreateStatement {
    Index::create()
        .name("advisor_ignores_target_idx")
        .table(AdvisorIgnores::Table)
        .col(AdvisorIgnores::Org)
        .col(AdvisorIgnores::Kind)
        .col(AdvisorIgnores::StreamType)
        .col(AdvisorIgnores::StreamName)
        .col(AdvisorIgnores::Field)
        .unique()
        .if_not_exists()
        .to_owned()
}

fn rules_table() -> TableCreateStatement {
    Table::create()
        .table(AdvisorRules::Table)
        .if_not_exists()
        .col(
            ColumnDef::new(AdvisorRules::Id)
                .string_len(27)
                .not_null()
                .primary_key(),
        )
        .col(ColumnDef::new(AdvisorRules::Org).string_len(256).not_null())
        .col(
            ColumnDef::new(AdvisorRules::StreamType)
                .string_len(32)
                .not_null(),
        )
        .col(
            ColumnDef::new(AdvisorRules::StreamName)
                .string_len(256)
                .not_null(),
        )
        .col(ColumnDef::new(AdvisorRules::Kind).string_len(32).not_null())
        .col(ColumnDef::new(AdvisorRules::Condition).text().null())
        .col(ColumnDef::new(AdvisorRules::Field).string_len(512).null())
        .col(
            ColumnDef::new(AdvisorRules::TargetHash)
                .string_len(64)
                .not_null(),
        )
        .col(ColumnDef::new(AdvisorRules::Path).string_len(32).not_null())
        .col(
            ColumnDef::new(AdvisorRules::FleetConfigId)
                .string_len(256)
                .null(),
        )
        .col(
            ColumnDef::new(AdvisorRules::FleetBaseVersion)
                .big_integer()
                .null(),
        )
        .col(
            ColumnDef::new(AdvisorRules::FleetPipeline)
                .string_len(256)
                .null(),
        )
        .col(
            ColumnDef::new(AdvisorRules::FleetExporter)
                .string_len(256)
                .null(),
        )
        .col(
            ColumnDef::new(AdvisorRules::PipelineId)
                .string_len(256)
                .null(),
        )
        .col(
            ColumnDef::new(AdvisorRules::State)
                .string_len(16)
                .not_null(),
        )
        .col(
            ColumnDef::new(AdvisorRules::ReportedByUser)
                .boolean()
                .not_null()
                .default(false),
        )
        .col(
            ColumnDef::new(AdvisorRules::RegisteredBy)
                .string_len(256)
                .null(),
        )
        .col(
            ColumnDef::new(AdvisorRules::RegisteredAt)
                .big_integer()
                .null(),
        )
        .col(
            ColumnDef::new(AdvisorRules::CreatedAt)
                .big_integer()
                .not_null(),
        )
        .to_owned()
}

fn rules_unique_index() -> IndexCreateStatement {
    Index::create()
        .name("advisor_rules_target_idx")
        .table(AdvisorRules::Table)
        .col(AdvisorRules::Org)
        .col(AdvisorRules::StreamType)
        .col(AdvisorRules::StreamName)
        .col(AdvisorRules::Kind)
        .col(AdvisorRules::TargetHash)
        .unique()
        .if_not_exists()
        .to_owned()
}

#[cfg(test)]
mod tests {
    use sea_orm::{ConnectOptions, Database};

    use super::*;

    #[tokio::test]
    async fn up_creates_the_three_tables_and_down_removes_them() {
        let mut opts = ConnectOptions::new("sqlite::memory:".to_string());
        opts.max_connections(1);
        let db = Database::connect(opts).await.unwrap();
        let manager = SchemaManager::new(&db);
        let tables = ["advisor_configs", "advisor_ignores", "advisor_rules"];
        for _ in 0..2 {
            Migration.up(&manager).await.unwrap();
            for table in tables {
                assert!(manager.has_table(table).await.unwrap(), "{table}");
            }
            assert!(
                manager
                    .has_index("advisor_ignores", "advisor_ignores_target_idx")
                    .await
                    .unwrap()
            );
            assert!(
                manager
                    .has_index("advisor_rules", "advisor_rules_target_idx")
                    .await
                    .unwrap()
            );
            Migration.down(&manager).await.unwrap();
            for table in tables {
                assert!(!manager.has_table(table).await.unwrap(), "{table}");
            }
        }
    }
}
