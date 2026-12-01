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

const RUNS: &str = "autoresolve_runs";
const CHECKS: &str = "incident_recovery_checks";
const INCIDENTS: &str = "alert_incidents";
const RUN_ATTEMPT_INDEX: &str = "autoresolve_runs_org_attempt_idx";
const EFFECT_KEY_INDEX: &str = "autoresolve_incident_effects_org_key_uidx";
const EFFECT_INCIDENT_INDEX: &str = "autoresolve_incident_effects_org_incident_idx";

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        add_run_columns(manager).await?;
        add_recovery_check_columns(manager).await?;
        add_columns(manager, INCIDENTS, incident_columns()).await?;
        manager
            .create_index(
                Index::create()
                    .name(RUN_ATTEMPT_INDEX)
                    .table(Alias::new(RUNS))
                    .col(Alias::new("org"))
                    .col(Alias::new("attempt_id"))
                    .if_not_exists()
                    .to_owned(),
            )
            .await?;
        create_effects_table(manager).await
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager
            .drop_table(
                Table::drop()
                    .table(AutoresolveIncidentEffects::Table)
                    .if_exists()
                    .to_owned(),
            )
            .await?;
        manager
            .drop_index(
                Index::drop()
                    .name(RUN_ATTEMPT_INDEX)
                    .table(Alias::new(RUNS))
                    .if_exists()
                    .to_owned(),
            )
            .await?;
        for (table, columns) in [
            (INCIDENTS, &incident_columns()[..]),
            (CHECKS, &recovery_check_columns()[..]),
            (RUNS, &run_columns()[..]),
        ] {
            for column in columns.iter().rev() {
                let name = column.get_column_name();
                if manager.has_column(table, &name).await? {
                    manager
                        .alter_table(
                            Table::alter()
                                .table(Alias::new(table))
                                .drop_column(Alias::new(name))
                                .to_owned(),
                        )
                        .await?;
                }
            }
        }
        Ok(())
    }
}

#[derive(Clone, Copy, DeriveIden)]
enum AutoresolveIncidentEffects {
    Table,
    Id,
    Org,
    IncidentId,
    EffectKey,
    RunId,
    Outcome,
    CreatedAtUs,
}

pub(super) async fn add_run_columns(manager: &SchemaManager<'_>) -> Result<(), DbErr> {
    add_columns(manager, RUNS, run_columns()).await
}

pub(super) async fn add_recovery_check_columns(manager: &SchemaManager<'_>) -> Result<(), DbErr> {
    add_columns(manager, CHECKS, recovery_check_columns()).await
}

pub(super) async fn create_effects_table(manager: &SchemaManager<'_>) -> Result<(), DbErr> {
    use AutoresolveIncidentEffects as E;

    manager
        .create_table(
            Table::create()
                .table(E::Table)
                .if_not_exists()
                .col(
                    ColumnDef::new(E::Id)
                        .string_len(27)
                        .not_null()
                        .primary_key(),
                )
                .col(ColumnDef::new(E::Org).string_len(256).not_null())
                .col(ColumnDef::new(E::IncidentId).string_len(27).not_null())
                .col(ColumnDef::new(E::EffectKey).string_len(128).not_null())
                .col(ColumnDef::new(E::RunId).string_len(27).not_null())
                .col(ColumnDef::new(E::Outcome).string_len(32).not_null())
                .col(ColumnDef::new(E::CreatedAtUs).big_integer().not_null())
                .foreign_key(
                    ForeignKey::create()
                        .from(E::Table, E::IncidentId)
                        .to(Alias::new(INCIDENTS), Alias::new("id"))
                        .on_delete(ForeignKeyAction::Cascade),
                )
                .to_owned(),
        )
        .await?;
    manager
        .create_index(
            Index::create()
                .name(EFFECT_KEY_INDEX)
                .table(E::Table)
                .col(E::Org)
                .col(E::EffectKey)
                .unique()
                .if_not_exists()
                .to_owned(),
        )
        .await?;
    manager
        .create_index(
            Index::create()
                .name(EFFECT_INCIDENT_INDEX)
                .table(E::Table)
                .col(E::Org)
                .col(E::IncidentId)
                .col(E::CreatedAtUs)
                .if_not_exists()
                .to_owned(),
        )
        .await
}

fn run_columns() -> [ColumnDef; 6] {
    [
        ColumnDef::new(Alias::new("attempt_id"))
            .string_len(27)
            .null()
            .to_owned(),
        ColumnDef::new(Alias::new("platform_verdict"))
            .string_len(16)
            .null()
            .to_owned(),
        ColumnDef::new(Alias::new("platform_verdict_at_us"))
            .big_integer()
            .null()
            .to_owned(),
        ColumnDef::new(Alias::new("platform_verdict_n"))
            .big_integer()
            .not_null()
            .default(0)
            .to_owned(),
        ColumnDef::new(Alias::new("verdict_incident_id"))
            .string_len(27)
            .null()
            .to_owned(),
        ColumnDef::new(Alias::new("incident_slack_ref"))
            .string_len(256)
            .null()
            .to_owned(),
    ]
}

fn recovery_check_columns() -> [ColumnDef; 2] {
    [
        ColumnDef::new(Alias::new("pre_fix_values"))
            .text()
            .null()
            .to_owned(),
        ColumnDef::new(Alias::new("worse_at"))
            .big_integer()
            .null()
            .to_owned(),
    ]
}

fn incident_columns() -> [ColumnDef; 3] {
    [
        ColumnDef::new(Alias::new("lifecycle_epoch"))
            .big_integer()
            .not_null()
            .default(0)
            .to_owned(),
        ColumnDef::new(Alias::new("suggested_cause"))
            .text()
            .null()
            .to_owned(),
        ColumnDef::new(Alias::new("cause_source"))
            .string_len(32)
            .null()
            .to_owned(),
    ]
}

async fn add_columns(
    manager: &SchemaManager<'_>,
    table: &str,
    columns: impl IntoIterator<Item = ColumnDef>,
) -> Result<(), DbErr> {
    for column in columns {
        if !manager.has_column(table, &column.get_column_name()).await? {
            manager
                .alter_table(
                    Table::alter()
                        .table(Alias::new(table))
                        .add_column(column)
                        .to_owned(),
                )
                .await?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use sea_orm::{ConnectionTrait, Database};

    use super::*;

    #[tokio::test]
    async fn up_down_up_down_preserves_existing_rows() {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        for sql in [
            "CREATE TABLE autoresolve_runs (id TEXT PRIMARY KEY, org TEXT NOT NULL)",
            "CREATE TABLE alert_incidents (id TEXT PRIMARY KEY)",
            "CREATE TABLE incident_recovery_checks (id TEXT PRIMARY KEY)",
            "INSERT INTO autoresolve_runs (id, org) VALUES ('run', 'org')",
            "INSERT INTO alert_incidents (id) VALUES ('incident')",
        ] {
            db.execute_unprepared(sql).await.unwrap();
        }
        let manager = SchemaManager::new(&db);
        let effects = AutoresolveIncidentEffects::Table.to_string();
        for _ in 0..2 {
            Migration.up(&manager).await.unwrap();
            Migration.up(&manager).await.unwrap();
            assert_schema(&manager, &effects, true).await;
            for (table, column) in [(RUNS, "platform_verdict_n"), (INCIDENTS, "lifecycle_epoch")] {
                let row = db
                    .query_one(sea_orm::Statement::from_string(
                        db.get_database_backend(),
                        format!("SELECT {column} FROM {table}"),
                    ))
                    .await
                    .unwrap()
                    .unwrap();
                assert_eq!(row.try_get::<i64>("", column).unwrap(), 0);
            }
            Migration.down(&manager).await.unwrap();
            assert_schema(&manager, &effects, false).await;
        }
    }

    async fn assert_schema(manager: &SchemaManager<'_>, effects: &str, present: bool) {
        assert_eq!(manager.has_table(effects).await.unwrap(), present);
        assert_eq!(
            manager.has_index(RUNS, RUN_ATTEMPT_INDEX).await.unwrap(),
            present
        );
        if present {
            for index in [EFFECT_KEY_INDEX, EFFECT_INCIDENT_INDEX] {
                assert!(manager.has_index(effects, index).await.unwrap());
            }
        }
        for (table, columns) in [
            (
                RUNS,
                &[
                    "attempt_id",
                    "platform_verdict",
                    "platform_verdict_at_us",
                    "platform_verdict_n",
                    "verdict_incident_id",
                    "incident_slack_ref",
                ][..],
            ),
            (CHECKS, &["pre_fix_values", "worse_at"][..]),
            (
                INCIDENTS,
                &["lifecycle_epoch", "suggested_cause", "cause_source"][..],
            ),
        ] {
            for column in columns {
                assert_eq!(manager.has_column(table, column).await.unwrap(), present);
            }
        }
    }
}
