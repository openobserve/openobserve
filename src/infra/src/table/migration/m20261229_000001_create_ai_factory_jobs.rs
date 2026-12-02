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

//! Creates `ai_factory_jobs`: the Slurm job records AI Factory resolves GPU samples against,
//! keyed on (org, cluster, hpc_job, start time) because Slurm reuses job ids.

use sea_orm_migration::prelude::*;

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager.create_table(jobs_table()).await
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager
            .drop_table(
                Table::drop()
                    .table(AiFactoryJobs::Table)
                    .if_exists()
                    .to_owned(),
            )
            .await
    }
}

#[derive(DeriveIden, Clone, Copy)]
enum AiFactoryJobs {
    Table,
    Org,
    Cluster,
    HpcJob,
    StartTimeUs,
    Account,
    Partition,
    Username,
    JobName,
    CreatedAtUs,
}

fn jobs_table() -> TableCreateStatement {
    use AiFactoryJobs as T;
    Table::create()
        .table(T::Table)
        .if_not_exists()
        .col(ColumnDef::new(T::Org).string_len(256).not_null())
        .col(ColumnDef::new(T::Cluster).string_len(256).not_null())
        .col(ColumnDef::new(T::HpcJob).string_len(128).not_null())
        .col(ColumnDef::new(T::StartTimeUs).big_integer().not_null())
        .col(ColumnDef::new(T::Account).string_len(256).not_null())
        .col(ColumnDef::new(T::Partition).string_len(256).not_null())
        .col(ColumnDef::new(T::Username).string_len(256).not_null())
        .col(ColumnDef::new(T::JobName).string_len(512).not_null())
        .col(ColumnDef::new(T::CreatedAtUs).big_integer().not_null())
        .primary_key(
            Index::create()
                .col(T::Org)
                .col(T::Cluster)
                .col(T::HpcJob)
                .col(T::StartTimeUs),
        )
        .to_owned()
}
