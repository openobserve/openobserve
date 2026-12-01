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
        manager.create_table(installations_table()).await?;
        manager.create_table(tokens_table()).await?;
        manager
            .create_index(
                Index::create()
                    .name("teams_connect_tokens_expires_at_idx")
                    .table(TeamsConnectTokens::Table)
                    .col(TeamsConnectTokens::ExpiresAt)
                    .to_owned(),
            )
            .await?;
        manager
            .alter_table(
                Table::alter()
                    .table(OncallTeams::Table)
                    .add_column(ColumnDef::new(OncallTeams::TeamsConversationRef).text())
                    .to_owned(),
            )
            .await?;
        if manager.get_database_backend() == sea_orm::DbBackend::Postgres {
            manager.alter_table(widen_room_ids()).await?;
        }
        Ok(())
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        // Widened room IDs can outlive a rollback.
        manager
            .alter_table(
                Table::alter()
                    .table(OncallTeams::Table)
                    .drop_column(OncallTeams::TeamsConversationRef)
                    .to_owned(),
            )
            .await?;
        manager
            .drop_table(Table::drop().table(TeamsConnectTokens::Table).to_owned())
            .await?;
        manager
            .drop_table(Table::drop().table(TeamsInstallations::Table).to_owned())
            .await
    }
}

#[derive(DeriveIden)]
enum TeamsInstallations {
    Table,
    Id,
    OrgId,
    TenantId,
    BotAppId,
    CredentialRef,
    ServiceUrl,
    InstalledBy,
    CreatedAt,
    RevokedAt,
}

#[derive(DeriveIden)]
enum TeamsConnectTokens {
    Table,
    TokenHash,
    TenantId,
    ConversationId,
    ExpiresAt,
    UsedAt,
}

#[derive(DeriveIden)]
enum OncallTeams {
    Table,
    TeamsConversationRef,
}

#[derive(DeriveIden)]
enum IncidentChatRooms {
    Table,
    ChannelId,
    FactsMessageId,
}

fn installations_table() -> TableCreateStatement {
    use TeamsInstallations as I;

    Table::create()
        .table(I::Table)
        .col(
            ColumnDef::new(I::Id)
                .string_len(27)
                .not_null()
                .primary_key(),
        )
        .col(ColumnDef::new(I::OrgId).string_len(256).not_null())
        .col(
            ColumnDef::new(I::TenantId)
                .string_len(64)
                .not_null()
                .unique_key(),
        )
        .col(ColumnDef::new(I::BotAppId).string_len(64).not_null())
        .col(ColumnDef::new(I::CredentialRef).string_len(64))
        .col(ColumnDef::new(I::ServiceUrl).string_len(512).not_null())
        .col(ColumnDef::new(I::InstalledBy).string_len(256).not_null())
        .col(ColumnDef::new(I::CreatedAt).big_integer().not_null())
        .col(ColumnDef::new(I::RevokedAt).big_integer())
        .to_owned()
}

fn tokens_table() -> TableCreateStatement {
    use TeamsConnectTokens as T;

    Table::create()
        .table(T::Table)
        .col(
            ColumnDef::new(T::TokenHash)
                .string_len(64)
                .not_null()
                .primary_key(),
        )
        .col(ColumnDef::new(T::TenantId).string_len(64).not_null())
        .col(ColumnDef::new(T::ConversationId).string_len(256).not_null())
        .col(ColumnDef::new(T::ExpiresAt).big_integer().not_null())
        .col(ColumnDef::new(T::UsedAt).big_integer())
        .to_owned()
}

fn widen_room_ids() -> TableAlterStatement {
    use IncidentChatRooms as R;

    Table::alter()
        .table(R::Table)
        .modify_column(ColumnDef::new(R::ChannelId).string_len(256).not_null())
        .modify_column(ColumnDef::new(R::FactsMessageId).string_len(256).not_null())
        .to_owned()
}
