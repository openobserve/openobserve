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
        use IncidentActionItems as C;

        manager.create_table(action_item_table()).await?;
        for (name, columns) in [
            (
                "incident_action_items_org_incident_idx",
                &[C::OrgId, C::IncidentId][..],
            ),
            (
                "incident_action_items_org_state_due_idx",
                &[C::OrgId, C::State, C::DueAt][..],
            ),
            (
                "incident_action_items_org_team_state_idx",
                &[C::OrgId, C::OwnerTeamId, C::State][..],
            ),
        ] {
            let mut index = Index::create();
            index.name(name).if_not_exists().table(C::Table);
            for column in columns {
                index.col(*column);
            }
            manager.create_index(index).await?;
        }
        Ok(())
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager
            .drop_table(
                Table::drop()
                    .table(IncidentActionItems::Table)
                    .if_exists()
                    .to_owned(),
            )
            .await
    }
}

#[derive(DeriveIden, Clone, Copy)]
enum IncidentActionItems {
    Table,
    Id,
    OrgId,
    IncidentId,
    Title,
    Detail,
    Kind,
    Priority,
    State,
    OwnerEmail,
    OwnerTeamId,
    DueAt,
    DoneAt,
    DoneBy,
    DoneProof,
    TrackerKind,
    TrackerKey,
    TrackerUrl,
    TrackerState,
    Origin,
    OriginRef,
    CauseClass,
    ServiceName,
    CreatedBy,
    CreatedAt,
    UpdatedAt,
    DeletedAt,
}

fn action_item_table() -> TableCreateStatement {
    use IncidentActionItems as C;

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
        .col(ColumnDef::new(C::Title).string_len(256).not_null())
        .col(ColumnDef::new(C::Detail).text())
        .col(ColumnDef::new(C::Kind).string_len(16).not_null())
        .col(ColumnDef::new(C::Priority).string_len(16).not_null())
        .col(ColumnDef::new(C::State).string_len(16).not_null())
        .col(ColumnDef::new(C::OwnerEmail).string_len(256))
        .col(ColumnDef::new(C::OwnerTeamId).string_len(27))
        .col(ColumnDef::new(C::DueAt).big_integer())
        .col(ColumnDef::new(C::DoneAt).big_integer())
        .col(ColumnDef::new(C::DoneBy).string_len(256))
        .col(ColumnDef::new(C::DoneProof).text())
        .col(ColumnDef::new(C::TrackerKind).string_len(16))
        .col(ColumnDef::new(C::TrackerKey).string_len(256))
        .col(ColumnDef::new(C::TrackerUrl).text())
        .col(ColumnDef::new(C::TrackerState).string_len(16))
        .col(ColumnDef::new(C::Origin).string_len(16).not_null())
        .col(ColumnDef::new(C::OriginRef).text())
        .col(ColumnDef::new(C::CauseClass).string_len(32))
        .col(ColumnDef::new(C::ServiceName).string_len(256))
        .col(ColumnDef::new(C::CreatedBy).string_len(256).not_null())
        .col(ColumnDef::new(C::CreatedAt).big_integer().not_null())
        .col(ColumnDef::new(C::UpdatedAt).big_integer().not_null())
        .col(ColumnDef::new(C::DeletedAt).big_integer())
        .foreign_key(
            ForeignKey::create()
                .name("incident_action_items_incident_fk")
                .from(C::Table, C::IncidentId)
                .to(Alias::new("alert_incidents"), Alias::new("id"))
                .on_delete(ForeignKeyAction::Cascade),
        )
        .to_owned()
}
