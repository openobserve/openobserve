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

//! Creates `security_hunts` and `security_hunt_bookmarks`: saved hunts and the events they keep.

use sea_orm_migration::prelude::*;

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager.create_table(hunts_table()).await?;
        manager.create_index(hunt_name_index()).await?;
        manager.create_table(bookmarks_table()).await?;
        manager.create_index(bookmark_hunt_index()).await
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        for table in [
            SecurityHuntBookmarks::Table.into_iden(),
            SecurityHunts::Table.into_iden(),
        ] {
            manager
                .drop_table(Table::drop().table(table).if_exists().to_owned())
                .await?;
        }
        Ok(())
    }
}

#[derive(DeriveIden)]
enum SecurityHunts {
    Table,
    Id,
    OrgId,
    Name,
    Hypothesis,
    Techniques,
    Status,
    Outcome,
    Owner,
    TimeRange,
    Queries,
    Schedule,
    LastRun,
    TemplateId,
    CreatedAt,
    UpdatedAt,
}

#[derive(DeriveIden)]
enum SecurityHuntBookmarks {
    Table,
    Id,
    OrgId,
    HuntId,
    Stream,
    EventTs,
    EventId,
    Fields,
    Note,
    CreatedBy,
    CreatedAt,
}

fn hunts_table() -> TableCreateStatement {
    Table::create()
        .table(SecurityHunts::Table)
        .if_not_exists()
        .col(
            ColumnDef::new(SecurityHunts::Id)
                .string_len(27)
                .not_null()
                .primary_key(),
        )
        .col(
            ColumnDef::new(SecurityHunts::OrgId)
                .string_len(256)
                .not_null(),
        )
        .col(
            ColumnDef::new(SecurityHunts::Name)
                .string_len(256)
                .not_null(),
        )
        .col(ColumnDef::new(SecurityHunts::Hypothesis).text().not_null())
        .col(ColumnDef::new(SecurityHunts::Techniques).text().not_null())
        .col(
            ColumnDef::new(SecurityHunts::Status)
                .string_len(16)
                .not_null(),
        )
        .col(ColumnDef::new(SecurityHunts::Outcome).string_len(16).null())
        .col(
            ColumnDef::new(SecurityHunts::Owner)
                .string_len(256)
                .not_null(),
        )
        .col(ColumnDef::new(SecurityHunts::TimeRange).text().not_null())
        .col(ColumnDef::new(SecurityHunts::Queries).text().not_null())
        .col(ColumnDef::new(SecurityHunts::Schedule).text().null())
        .col(ColumnDef::new(SecurityHunts::LastRun).text().null())
        .col(
            ColumnDef::new(SecurityHunts::TemplateId)
                .string_len(64)
                .null(),
        )
        .col(
            ColumnDef::new(SecurityHunts::CreatedAt)
                .big_integer()
                .not_null(),
        )
        .col(
            ColumnDef::new(SecurityHunts::UpdatedAt)
                .big_integer()
                .not_null(),
        )
        .to_owned()
}

/// Names are unique per org, so the list and a link can name a hunt without its id.
fn hunt_name_index() -> IndexCreateStatement {
    Index::create()
        .if_not_exists()
        .name("security_hunts_org_name_idx")
        .table(SecurityHunts::Table)
        .col(SecurityHunts::OrgId)
        .col(SecurityHunts::Name)
        .unique()
        .to_owned()
}

fn bookmarks_table() -> TableCreateStatement {
    Table::create()
        .table(SecurityHuntBookmarks::Table)
        .if_not_exists()
        .col(
            ColumnDef::new(SecurityHuntBookmarks::Id)
                .string_len(27)
                .not_null()
                .primary_key(),
        )
        .col(
            ColumnDef::new(SecurityHuntBookmarks::OrgId)
                .string_len(256)
                .not_null(),
        )
        .col(
            ColumnDef::new(SecurityHuntBookmarks::HuntId)
                .string_len(27)
                .not_null(),
        )
        .col(
            ColumnDef::new(SecurityHuntBookmarks::Stream)
                .string_len(256)
                .not_null(),
        )
        .col(
            ColumnDef::new(SecurityHuntBookmarks::EventTs)
                .big_integer()
                .not_null(),
        )
        .col(
            ColumnDef::new(SecurityHuntBookmarks::EventId)
                .string_len(256)
                .null(),
        )
        .col(
            ColumnDef::new(SecurityHuntBookmarks::Fields)
                .text()
                .not_null(),
        )
        .col(
            ColumnDef::new(SecurityHuntBookmarks::Note)
                .text()
                .not_null(),
        )
        .col(
            ColumnDef::new(SecurityHuntBookmarks::CreatedBy)
                .string_len(256)
                .not_null(),
        )
        .col(
            ColumnDef::new(SecurityHuntBookmarks::CreatedAt)
                .big_integer()
                .not_null(),
        )
        .to_owned()
}

fn bookmark_hunt_index() -> IndexCreateStatement {
    Index::create()
        .if_not_exists()
        .name("security_hunt_bookmarks_hunt_idx")
        .table(SecurityHuntBookmarks::Table)
        .col(SecurityHuntBookmarks::OrgId)
        .col(SecurityHuntBookmarks::HuntId)
        .to_owned()
}

#[cfg(test)]
mod tests {
    use sea_orm::Database;

    use super::*;

    #[tokio::test]
    async fn up_is_idempotent_and_down_drops_both_tables() {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        let manager = SchemaManager::new(&db);
        Migration.up(&manager).await.unwrap();
        Migration.up(&manager).await.unwrap();
        for (table, index) in [
            ("security_hunts", "security_hunts_org_name_idx"),
            (
                "security_hunt_bookmarks",
                "security_hunt_bookmarks_hunt_idx",
            ),
        ] {
            assert!(manager.has_table(table).await.unwrap(), "{table}");
            assert!(manager.has_index(table, index).await.unwrap(), "{index}");
        }
        Migration.down(&manager).await.unwrap();
        for table in ["security_hunts", "security_hunt_bookmarks"] {
            assert!(!manager.has_table(table).await.unwrap(), "{table}");
        }
    }
}
