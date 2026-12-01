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
        use IncidentChatRooms as C;

        manager.create_table(chat_rooms_table()).await?;
        manager
            .create_index(
                Index::create()
                    .name("incident_chat_rooms_org_incident_provider_uidx")
                    .if_not_exists()
                    .unique()
                    .table(C::Table)
                    .col(C::OrgId)
                    .col(C::IncidentId)
                    .col(C::Provider)
                    .to_owned(),
            )
            .await?;
        manager
            .create_index(
                Index::create()
                    .name("incident_chat_rooms_archive_idx")
                    .if_not_exists()
                    .table(C::Table)
                    .col(C::OrgId)
                    .col(C::State)
                    .col(C::ArchivedAt)
                    .to_owned(),
            )
            .await
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager
            .drop_table(
                Table::drop()
                    .table(IncidentChatRooms::Table)
                    .if_exists()
                    .to_owned(),
            )
            .await
    }
}

#[derive(DeriveIden)]
enum IncidentChatRooms {
    Table,
    Id,
    OrgId,
    IncidentId,
    Provider,
    InstallationId,
    ChannelId,
    ChannelName,
    FactsMessageId,
    State,
    LastRenderedN,
    Failure,
    CreatedAt,
    ArchivedAt,
}

fn chat_rooms_table() -> TableCreateStatement {
    use IncidentChatRooms as C;

    Table::create()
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
        .col(ColumnDef::new(C::Provider).string_len(8).not_null())
        .col(ColumnDef::new(C::InstallationId).string_len(64).not_null())
        .col(ColumnDef::new(C::ChannelId).string_len(64).not_null())
        .col(ColumnDef::new(C::ChannelName).string_len(80).not_null())
        .col(ColumnDef::new(C::FactsMessageId).string_len(64).not_null())
        .col(ColumnDef::new(C::State).string_len(16).not_null())
        .col(ColumnDef::new(C::LastRenderedN).big_integer().not_null())
        .col(ColumnDef::new(C::Failure).text())
        .col(ColumnDef::new(C::CreatedAt).big_integer().not_null())
        .col(ColumnDef::new(C::ArchivedAt).big_integer())
        .foreign_key(
            ForeignKey::create()
                .name("incident_chat_rooms_incident_fk")
                .from(C::Table, C::IncidentId)
                .to(Alias::new("alert_incidents"), Alias::new("id"))
                .on_delete(ForeignKeyAction::Cascade),
        )
        .to_owned()
}
