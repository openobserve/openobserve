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

use sea_orm_migration::prelude::*;

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        use IncidentLinks as C;

        let mut table = Table::create();
        table
            .table(C::Table)
            .if_not_exists()
            .col(
                ColumnDef::new(C::Id)
                    .string_len(27)
                    .not_null()
                    .primary_key(),
            )
            .col(ColumnDef::new(C::OrgId).string_len(256).not_null())
            .col(ColumnDef::new(C::IncidentId).string_len(27).not_null())
            .col(
                ColumnDef::new(C::RelatedIncidentId)
                    .string_len(27)
                    .not_null(),
            )
            .col(ColumnDef::new(C::Kind).string_len(16).not_null())
            .col(ColumnDef::new(C::Score).double())
            .col(ColumnDef::new(C::Reasons).text().not_null())
            .col(ColumnDef::new(C::MergeRecord).text())
            .col(ColumnDef::new(C::Source).string_len(8).not_null())
            .col(ColumnDef::new(C::State).string_len(16).not_null())
            .col(ColumnDef::new(C::CreatedBy).string_len(256).not_null())
            .col(ColumnDef::new(C::CreatedAt).big_integer().not_null())
            .col(ColumnDef::new(C::UpdatedAt).big_integer().not_null())
            .col(ColumnDef::new(C::DeletedAt).big_integer());
        for endpoint in [C::IncidentId, C::RelatedIncidentId] {
            table.foreign_key(
                ForeignKey::create()
                    .from(C::Table, endpoint)
                    .to(Alias::new("alert_incidents"), Alias::new("id"))
                    .on_delete(ForeignKeyAction::Cascade),
            );
        }
        manager.create_table(table.to_owned()).await?;
        manager
            .create_index(
                Index::create()
                    .name("idx_incident_links_pair_kind")
                    .if_not_exists()
                    .unique()
                    .table(C::Table)
                    .col(C::IncidentId)
                    .col(C::RelatedIncidentId)
                    .col(C::Kind)
                    .to_owned(),
            )
            .await?;
        manager
            .create_index(
                Index::create()
                    .name("idx_incident_links_org_related")
                    .if_not_exists()
                    .table(C::Table)
                    .col(C::OrgId)
                    .col(C::RelatedIncidentId)
                    .to_owned(),
            )
            .await
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager
            .drop_table(
                Table::drop()
                    .table(IncidentLinks::Table)
                    .if_exists()
                    .to_owned(),
            )
            .await
    }
}

#[derive(DeriveIden, Clone, Copy)]
enum IncidentLinks {
    Table,
    Id,
    OrgId,
    IncidentId,
    RelatedIncidentId,
    Kind,
    Score,
    Reasons,
    MergeRecord,
    Source,
    State,
    CreatedBy,
    CreatedAt,
    UpdatedAt,
    DeletedAt,
}
