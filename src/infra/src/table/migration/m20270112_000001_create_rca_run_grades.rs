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

use sea_orm_migration::prelude::*;

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        use RcaRunGrades as C;

        manager.create_table(grades_table()).await?;
        manager
            .create_index(
                Index::create()
                    .name("rca_run_grades_org_graded_at_idx")
                    .if_not_exists()
                    .table(C::Table)
                    .col(C::OrgId)
                    .col(C::GradedAt)
                    .to_owned(),
            )
            .await
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager
            .drop_table(
                Table::drop()
                    .table(RcaRunGrades::Table)
                    .if_exists()
                    .to_owned(),
            )
            .await
    }
}

#[derive(DeriveIden, Clone, Copy)]
enum RcaRunGrades {
    Table,
    OrgId,
    IncidentId,
    RunId,
    LegacyRun,
    CauseRev,
    VerdictRev,
    Grade,
    Score,
    Source,
    Band,
    CoverageComplete,
    BlindSpots,
    CauseClass,
    JudgeReason,
    JudgeModel,
    Attempts,
    GradedAt,
    UpdatedAt,
}

fn grades_table() -> TableCreateStatement {
    use RcaRunGrades as C;

    Table::create()
        .table(C::Table)
        .if_not_exists()
        .col(ColumnDef::new(C::OrgId).string_len(256).not_null())
        .col(ColumnDef::new(C::IncidentId).string_len(27).not_null())
        .col(ColumnDef::new(C::RunId).string_len(27).not_null())
        .col(ColumnDef::new(C::LegacyRun).boolean().not_null())
        .col(ColumnDef::new(C::CauseRev).big_integer())
        .col(ColumnDef::new(C::VerdictRev).big_integer())
        .col(ColumnDef::new(C::Grade).string_len(16).not_null())
        .col(ColumnDef::new(C::Score).small_integer())
        .col(ColumnDef::new(C::Source).string_len(8).not_null())
        .col(ColumnDef::new(C::Band).string_len(8))
        .col(ColumnDef::new(C::CoverageComplete).boolean().not_null())
        .col(ColumnDef::new(C::BlindSpots).integer().not_null())
        .col(ColumnDef::new(C::CauseClass).string_len(32))
        .col(ColumnDef::new(C::JudgeReason).text())
        .col(ColumnDef::new(C::JudgeModel).string_len(128))
        .col(ColumnDef::new(C::Attempts).small_integer().not_null())
        .col(ColumnDef::new(C::GradedAt).big_integer().not_null())
        .col(ColumnDef::new(C::UpdatedAt).big_integer().not_null())
        .primary_key(
            Index::create()
                .col(C::OrgId)
                .col(C::IncidentId)
                .col(C::RunId),
        )
        .to_owned()
}
