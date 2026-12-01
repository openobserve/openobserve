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
        if !manager.has_column("alert_incidents", "activity_n").await? {
            manager
                .alter_table(
                    Table::alter()
                        .table(Alias::new("alert_incidents"))
                        .add_column(
                            ColumnDef::new(Alias::new("activity_n"))
                                .big_integer()
                                .not_null()
                                .default(0),
                        )
                        .to_owned(),
                )
                .await?;
        }
        manager.create_table(activity_table()).await?;
        manager.create_table(cursors_table()).await?;
        manager
            .create_index(
                Index::create()
                    .name("incident_activity_cursors_consumer_next_at_idx")
                    .if_not_exists()
                    .table(IncidentActivityCursors::Table)
                    .col(IncidentActivityCursors::Consumer)
                    .col(IncidentActivityCursors::NextAt)
                    .to_owned(),
            )
            .await
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        for table in ["incident_activity_cursors", "incident_activity"] {
            manager
                .drop_table(
                    Table::drop()
                        .table(Alias::new(table))
                        .if_exists()
                        .to_owned(),
                )
                .await?;
        }
        if manager.has_column("alert_incidents", "activity_n").await? {
            manager
                .alter_table(
                    Table::alter()
                        .table(Alias::new("alert_incidents"))
                        .drop_column(Alias::new("activity_n"))
                        .to_owned(),
                )
                .await?;
        }
        Ok(())
    }
}

#[derive(DeriveIden)]
enum IncidentActivity {
    Table,
    Id,
    OrgId,
    IncidentId,
    N,
    Kind,
    OccurredAt,
    ActorKind,
    ActorId,
    Snapshot,
    Detail,
    RootId,
    Depth,
    CreatedAt,
}

#[derive(DeriveIden)]
enum IncidentActivityCursors {
    Table,
    OrgId,
    IncidentId,
    Consumer,
    N,
    LeaseOwner,
    LeaseUntil,
    Attempts,
    NextAt,
    LastError,
    UpdatedAt,
}

fn activity_table() -> TableCreateStatement {
    use IncidentActivity as C;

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
        .col(ColumnDef::new(C::N).big_integer().not_null())
        .col(ColumnDef::new(C::Kind).string_len(32).not_null())
        .col(ColumnDef::new(C::OccurredAt).big_integer().not_null())
        .col(ColumnDef::new(C::ActorKind).string_len(16).not_null())
        .col(ColumnDef::new(C::ActorId).string_len(256))
        .col(ColumnDef::new(C::Snapshot).text().not_null())
        .col(ColumnDef::new(C::Detail).text())
        .col(ColumnDef::new(C::RootId).string_len(27).not_null())
        .col(ColumnDef::new(C::Depth).small_integer().not_null())
        .col(ColumnDef::new(C::CreatedAt).big_integer().not_null())
        .index(
            Index::create()
                .unique()
                .col(C::OrgId)
                .col(C::IncidentId)
                .col(C::N),
        )
        .foreign_key(
            ForeignKey::create()
                .name("incident_activity_incident_fk")
                .from(C::Table, C::IncidentId)
                .to(Alias::new("alert_incidents"), Alias::new("id"))
                .on_delete(ForeignKeyAction::Cascade),
        )
        .to_owned()
}

fn cursors_table() -> TableCreateStatement {
    use IncidentActivityCursors as C;

    Table::create()
        .table(C::Table)
        .if_not_exists()
        .col(ColumnDef::new(C::OrgId).string_len(256).not_null())
        .col(ColumnDef::new(C::IncidentId).string_len(27).not_null())
        .col(ColumnDef::new(C::Consumer).string_len(16).not_null())
        .col(ColumnDef::new(C::N).big_integer().not_null())
        .col(ColumnDef::new(C::LeaseOwner).string_len(64))
        .col(ColumnDef::new(C::LeaseUntil).big_integer())
        .col(ColumnDef::new(C::Attempts).integer().not_null())
        .col(ColumnDef::new(C::NextAt).big_integer().not_null())
        .col(ColumnDef::new(C::LastError).text())
        .col(ColumnDef::new(C::UpdatedAt).big_integer().not_null())
        .primary_key(
            Index::create()
                .col(C::OrgId)
                .col(C::IncidentId)
                .col(C::Consumer),
        )
        .foreign_key(
            ForeignKey::create()
                .name("incident_activity_cursors_incident_fk")
                .from(C::Table, C::IncidentId)
                .to(Alias::new("alert_incidents"), Alias::new("id"))
                .on_delete(ForeignKeyAction::Cascade),
        )
        .to_owned()
}
