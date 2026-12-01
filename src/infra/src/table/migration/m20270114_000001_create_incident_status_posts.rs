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

const NOTICE_INCIDENT_INDEX: &str = "status_page_notices_org_incident_idx";

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        use StatusPageNotices as N;

        if !manager
            .has_column("status_page_notices", "incident_id")
            .await?
        {
            manager
                .alter_table(
                    Table::alter()
                        .table(N::Table)
                        .add_column(ColumnDef::new(N::IncidentId).string_len(27))
                        .to_owned(),
                )
                .await?;
        }
        manager
            .create_index(
                Index::create()
                    .name(NOTICE_INCIDENT_INDEX)
                    .if_not_exists()
                    .table(N::Table)
                    .col(N::OrgId)
                    .col(N::IncidentId)
                    .to_owned(),
            )
            .await?;
        manager.create_table(post_table()).await?;
        use IncidentStatusPosts as P;
        manager
            .create_index(
                Index::create()
                    .name("incident_status_posts_org_incident_page_uidx")
                    .if_not_exists()
                    .unique()
                    .table(P::Table)
                    .col(P::OrgId)
                    .col(P::IncidentId)
                    .col(P::PageId)
                    .to_owned(),
            )
            .await
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager
            .drop_table(
                Table::drop()
                    .table(IncidentStatusPosts::Table)
                    .if_exists()
                    .to_owned(),
            )
            .await?;
        if manager
            .has_column("status_page_notices", "incident_id")
            .await?
        {
            use StatusPageNotices as N;
            manager
                .drop_index(
                    Index::drop()
                        .name(NOTICE_INCIDENT_INDEX)
                        .table(N::Table)
                        .if_exists()
                        .to_owned(),
                )
                .await?;
            manager
                .alter_table(
                    Table::alter()
                        .table(N::Table)
                        .drop_column(N::IncidentId)
                        .to_owned(),
                )
                .await?;
        }
        Ok(())
    }
}

#[derive(DeriveIden)]
enum StatusPageNotices {
    Table,
    OrgId,
    IncidentId,
}

#[derive(DeriveIden)]
enum IncidentStatusPosts {
    Table,
    Id,
    OrgId,
    IncidentId,
    PageId,
    NoticeId,
    Mode,
    State,
    ResolveRule,
    OverrideReason,
    LastActivityId,
    CreatedBy,
    CreatedAt,
    UpdatedAt,
}

fn post_table() -> TableCreateStatement {
    use IncidentStatusPosts as C;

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
        .col(ColumnDef::new(C::PageId).string_len(27).not_null())
        .col(ColumnDef::new(C::NoticeId).string_len(27).not_null())
        .col(ColumnDef::new(C::Mode).string_len(8).not_null())
        .col(ColumnDef::new(C::State).string_len(16).not_null())
        // "verified_at_resolve" needs 19 characters on PostgreSQL.
        .col(ColumnDef::new(C::ResolveRule).string_len(19))
        .col(ColumnDef::new(C::OverrideReason).text())
        .col(ColumnDef::new(C::LastActivityId).string_len(27))
        .col(ColumnDef::new(C::CreatedBy).string_len(256).not_null())
        .col(ColumnDef::new(C::CreatedAt).big_integer().not_null())
        .col(ColumnDef::new(C::UpdatedAt).big_integer().not_null())
        .to_owned()
}
