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

//! `relay_min_protocol`: the relay's minimum protocol revision while it refuses ours (A11-R5).

use sea_orm_migration::prelude::*;

const TABLE: &str = "push_relay_registration";
const COLUMN: &str = "relay_min_protocol";

#[derive(DeriveMigrationName)]
pub struct Migration;

#[derive(DeriveIden, Clone)]
enum PushRelayRegistration {
    Table,
    RelayMinProtocol,
}

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        if manager.has_column(TABLE, COLUMN).await? {
            return Ok(());
        }
        manager.alter_table(add_column_stmt()).await?;
        Ok(())
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        if !manager.has_column(TABLE, COLUMN).await? {
            return Ok(());
        }
        manager.alter_table(drop_column_stmt()).await?;
        Ok(())
    }
}

/// Nullable: set only while the relay refuses this server's protocol revision.
fn add_column_stmt() -> TableAlterStatement {
    Table::alter()
        .table(PushRelayRegistration::Table)
        .add_column(
            ColumnDef::new(PushRelayRegistration::RelayMinProtocol)
                .small_integer()
                .null(),
        )
        .to_owned()
}

fn drop_column_stmt() -> TableAlterStatement {
    Table::alter()
        .table(PushRelayRegistration::Table)
        .drop_column(PushRelayRegistration::RelayMinProtocol)
        .to_owned()
}

#[cfg(test)]
mod tests {
    use collapse::*;

    use super::*;

    #[test]
    fn postgres() {
        collapsed_eq!(
            &add_column_stmt().to_string(PostgresQueryBuilder),
            r#"ALTER TABLE "push_relay_registration" ADD COLUMN "relay_min_protocol" smallint NULL"#
        );
    }

    #[test]
    fn sqlite() {
        collapsed_eq!(
            &add_column_stmt().to_string(SqliteQueryBuilder),
            r#"ALTER TABLE "push_relay_registration" ADD COLUMN "relay_min_protocol" smallint NULL"#
        );
    }
}
