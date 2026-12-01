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

const TABLE: &str = "incident_reviews";

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager.create_table(review_table()).await?;
        manager
            .create_index(
                Index::create()
                    .name("incident_reviews_org_state_due_idx")
                    .if_not_exists()
                    .table(Alias::new(TABLE))
                    .col(Alias::new("org_id"))
                    .col(Alias::new("state"))
                    .col(Alias::new("due_at"))
                    .to_owned(),
            )
            .await
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager
            .drop_table(
                Table::drop()
                    .table(Alias::new(TABLE))
                    .if_exists()
                    .to_owned(),
            )
            .await
    }
}

fn review_table() -> TableCreateStatement {
    Table::create()
        .table(Alias::new(TABLE))
        .if_not_exists()
        .col(
            ColumnDef::new(Alias::new("id"))
                .string_len(27)
                .not_null()
                .primary_key(),
        )
        .col(
            ColumnDef::new(Alias::new("org_id"))
                .string_len(256)
                .not_null(),
        )
        .col(
            ColumnDef::new(Alias::new("incident_id"))
                .string_len(27)
                .not_null(),
        )
        .col(
            ColumnDef::new(Alias::new("state"))
                .string_len(16)
                .not_null(),
        )
        .col(ColumnDef::new(Alias::new("required")).boolean().not_null())
        .col(ColumnDef::new(Alias::new("due_at")).big_integer())
        .col(
            ColumnDef::new(Alias::new("title"))
                .string_len(256)
                .not_null(),
        )
        .col(
            ColumnDef::new(Alias::new("leadership_summary"))
                .text()
                .not_null(),
        )
        .col(ColumnDef::new(Alias::new("body")).text().not_null())
        .col(ColumnDef::new(Alias::new("sections")).text().not_null())
        .col(ColumnDef::new(Alias::new("timeline")).text().not_null())
        .col(ColumnDef::new(Alias::new("evidence_snapshot")).text())
        .col(ColumnDef::new(Alias::new("customer_statement")).text())
        .col(ColumnDef::new(Alias::new("ai_sections")).text().not_null())
        .col(ColumnDef::new(Alias::new("source_run_id")).string_len(27))
        .col(
            ColumnDef::new(Alias::new("author_email"))
                .string_len(256)
                .not_null(),
        )
        .col(ColumnDef::new(Alias::new("approvers")).text().not_null())
        .col(ColumnDef::new(Alias::new("recipients")).text().not_null())
        .col(ColumnDef::new(Alias::new("approved_by")).string_len(256))
        .col(ColumnDef::new(Alias::new("approved_version")).integer())
        .col(ColumnDef::new(Alias::new("approved_at")).big_integer())
        .col(ColumnDef::new(Alias::new("published_at")).big_integer())
        .col(ColumnDef::new(Alias::new("published_body")).text())
        .col(ColumnDef::new(Alias::new("deliveries")).text())
        .col(ColumnDef::new(Alias::new("skip_reason")).text())
        .col(ColumnDef::new(Alias::new("version")).integer().not_null())
        .col(
            ColumnDef::new(Alias::new("created_at"))
                .big_integer()
                .not_null(),
        )
        .col(
            ColumnDef::new(Alias::new("updated_at"))
                .big_integer()
                .not_null(),
        )
        .col(ColumnDef::new(Alias::new("deleted_at")).big_integer())
        .col(ColumnDef::new(Alias::new("draft_state")).string_len(16))
        .col(ColumnDef::new(Alias::new("draft_sections")).text())
        .col(ColumnDef::new(Alias::new("draft_requested_by")).string_len(256))
        .col(ColumnDef::new(Alias::new("draft_requested_at")).big_integer())
        .col(ColumnDef::new(Alias::new("draft_token")).string_len(36))
        .col(ColumnDef::new(Alias::new("draft_claimed_at")).big_integer())
        .col(
            ColumnDef::new(Alias::new("draft_attempts"))
                .integer()
                .not_null()
                .default(0),
        )
        .col(ColumnDef::new(Alias::new("draft_error")).text())
        .foreign_key(
            ForeignKey::create()
                .name("incident_reviews_incident_fk")
                .from(Alias::new(TABLE), Alias::new("incident_id"))
                .to(Alias::new("alert_incidents"), Alias::new("id"))
                .on_delete(ForeignKeyAction::Cascade),
        )
        .index(
            Index::create()
                .name("incident_reviews_org_incident_idx")
                .col(Alias::new("org_id"))
                .col(Alias::new("incident_id"))
                .unique(),
        )
        .to_owned()
}
