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

//! Playwright script checks: the frozen job `runtime`, the per-agent script approval and the
//! probe token `kind`. Old nodes ignore every new column, so no script lease can happen before
//! `ZO_SYNTHETICS_SCRIPTS_ENABLED` is turned on after the whole cluster runs this release.

use sea_orm_migration::prelude::*;

const JOBS: &str = "synthetics_jobs";
const AGENTS: &str = "synthetics_agents";
const TOKENS: &str = "synthetics_probe_tokens";

#[derive(DeriveMigrationName)]
pub struct Migration;

fn columns() -> Vec<(&'static str, &'static str, ColumnDef)> {
    vec![
        (
            JOBS,
            "runtime",
            ColumnDef::new(Alias::new("runtime"))
                .text()
                .null()
                .to_owned(),
        ),
        (
            AGENTS,
            "scripts_approved",
            ColumnDef::new(Alias::new("scripts_approved"))
                .boolean()
                .not_null()
                .default(false)
                .to_owned(),
        ),
        (
            AGENTS,
            "scripts_approved_by",
            ColumnDef::new(Alias::new("scripts_approved_by"))
                .text()
                .null()
                .to_owned(),
        ),
        (
            AGENTS,
            "scripts_approved_at",
            ColumnDef::new(Alias::new("scripts_approved_at"))
                .big_integer()
                .null()
                .to_owned(),
        ),
        (
            AGENTS,
            "scripts_approved_token_id",
            ColumnDef::new(Alias::new("scripts_approved_token_id"))
                .text()
                .null()
                .to_owned(),
        ),
        (
            TOKENS,
            "kind",
            ColumnDef::new(Alias::new("kind"))
                .string_len(32)
                .not_null()
                .default("probe")
                .to_owned(),
        ),
    ]
}

fn add(table: &str, mut def: ColumnDef) -> TableAlterStatement {
    Table::alter()
        .table(Alias::new(table))
        .add_column(&mut def)
        .to_owned()
}

fn drop(table: &str, column: &str) -> TableAlterStatement {
    Table::alter()
        .table(Alias::new(table))
        .drop_column(Alias::new(column))
        .to_owned()
}

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        // One column per ALTER keeps SQLite valid.
        for (table, column, def) in columns() {
            if manager.has_table(table).await? && !manager.has_column(table, column).await? {
                manager.alter_table(add(table, def)).await?;
            }
        }
        Ok(())
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        for (table, column, _) in columns().into_iter().rev() {
            if manager.has_table(table).await? && manager.has_column(table, column).await? {
                manager.alter_table(drop(table, column)).await?;
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn postgres_statements() {
        let stmts: Vec<String> = columns()
            .into_iter()
            .map(|(t, _, d)| add(t, d).to_string(PostgresQueryBuilder))
            .collect();
        assert_eq!(
            stmts[0],
            r#"ALTER TABLE "synthetics_jobs" ADD COLUMN "runtime" text NULL"#
        );
        assert_eq!(
            stmts[1],
            r#"ALTER TABLE "synthetics_agents" ADD COLUMN "scripts_approved" bool NOT NULL DEFAULT FALSE"#
        );
        assert_eq!(
            stmts[5],
            r#"ALTER TABLE "synthetics_probe_tokens" ADD COLUMN "kind" varchar(32) NOT NULL DEFAULT 'probe'"#
        );
    }
}
