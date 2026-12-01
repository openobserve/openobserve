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

use sea_orm_migration::{
    prelude::*,
    sea_orm::{ConnectionTrait, DatabaseBackend, Statement},
};

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager.create_table(workflows()).await?;
        manager.create_table(runs()).await?;
        manager.create_table(actions()).await?;
        for index in indexes() {
            manager.create_index(index).await?;
        }
        if manager.get_database_backend() == DatabaseBackend::Postgres {
            seed_live_cursors(manager).await?;
        }
        Ok(())
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager
            .get_connection()
            .execute_unprepared(
                "DELETE FROM incident_activity_cursors WHERE consumer = 'workflows'",
            )
            .await?;
        manager
            .drop_index(
                Index::drop()
                    .name("incident_activity_org_occurred_idx")
                    .table(Alias::new("incident_activity"))
                    .if_exists()
                    .to_owned(),
            )
            .await?;
        for table in [
            "incident_workflow_actions",
            "incident_workflow_runs",
            "incident_workflows",
        ] {
            manager
                .drop_table(
                    Table::drop()
                        .table(Alias::new(table))
                        .if_exists()
                        .to_owned(),
                )
                .await?;
        }
        Ok(())
    }
}

#[derive(DeriveIden)]
enum IncidentWorkflows {
    Table,
    Id,
    OrgId,
    Name,
    Enabled,
    Trigger,
    TriggerFieldKey,
    Conditions,
    Actions,
    CreatedBy,
    UpdatedBy,
    CreatedAt,
    UpdatedAt,
}

#[derive(DeriveIden)]
enum IncidentWorkflowRuns {
    Table,
    Id,
    OrgId,
    WorkflowId,
    Name,
    IncidentId,
    ActivityId,
    RootId,
    Depth,
    State,
    LeaseOwner,
    LeaseUntil,
    CreatedAt,
    EndedAt,
}

#[derive(DeriveIden)]
enum IncidentWorkflowActions {
    Table,
    RunId,
    Position,
    Action,
    Params,
    State,
    Skipped,
    Dispatching,
    IdempotencyKey,
    Attempts,
    Error,
    EffectRef,
    UpdatedAt,
}

fn workflows() -> TableCreateStatement {
    use IncidentWorkflows as C;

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
        .col(ColumnDef::new(C::Name).string_len(128).not_null())
        .col(ColumnDef::new(C::Enabled).boolean().not_null())
        .col(ColumnDef::new(C::Trigger).string_len(32).not_null())
        .col(ColumnDef::new(C::TriggerFieldKey).string_len(64))
        .col(ColumnDef::new(C::Conditions).text().not_null())
        .col(ColumnDef::new(C::Actions).text().not_null())
        .col(ColumnDef::new(C::CreatedBy).string_len(256).not_null())
        .col(ColumnDef::new(C::UpdatedBy).string_len(256).not_null())
        .col(ColumnDef::new(C::CreatedAt).big_integer().not_null())
        .col(ColumnDef::new(C::UpdatedAt).big_integer().not_null())
        .to_owned()
}

fn runs() -> TableCreateStatement {
    use IncidentWorkflowRuns as C;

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
        .col(ColumnDef::new(C::WorkflowId).string_len(27).not_null())
        .col(ColumnDef::new(C::Name).string_len(128).not_null())
        .col(ColumnDef::new(C::IncidentId).string_len(27).not_null())
        .col(ColumnDef::new(C::ActivityId).string_len(27).not_null())
        .col(ColumnDef::new(C::RootId).string_len(27).not_null())
        .col(ColumnDef::new(C::Depth).small_integer().not_null())
        .col(ColumnDef::new(C::State).string_len(16).not_null())
        .col(ColumnDef::new(C::LeaseOwner).string_len(64))
        .col(ColumnDef::new(C::LeaseUntil).big_integer())
        .col(ColumnDef::new(C::CreatedAt).big_integer().not_null())
        .col(ColumnDef::new(C::EndedAt).big_integer())
        .index(
            Index::create()
                .unique()
                .col(C::WorkflowId)
                .col(C::ActivityId),
        )
        .to_owned()
}

fn actions() -> TableCreateStatement {
    use IncidentWorkflowActions as C;

    Table::create()
        .table(C::Table)
        .if_not_exists()
        .col(ColumnDef::new(C::RunId).string_len(27).not_null())
        .col(ColumnDef::new(C::Position).small_integer().not_null())
        .col(ColumnDef::new(C::Action).string_len(32).not_null())
        .col(ColumnDef::new(C::Params).text().not_null())
        .col(ColumnDef::new(C::State).string_len(16).not_null())
        .col(ColumnDef::new(C::Skipped).boolean().not_null())
        .col(ColumnDef::new(C::Dispatching).boolean().not_null())
        .col(ColumnDef::new(C::IdempotencyKey).string_len(64).not_null())
        .col(ColumnDef::new(C::Attempts).small_integer().not_null())
        .col(ColumnDef::new(C::Error).text())
        .col(ColumnDef::new(C::EffectRef).string_len(128))
        .col(ColumnDef::new(C::UpdatedAt).big_integer().not_null())
        .primary_key(Index::create().col(C::RunId).col(C::Position))
        .foreign_key(
            ForeignKey::create()
                .name("incident_workflow_actions_run_fk")
                .from(C::Table, C::RunId)
                .to(IncidentWorkflowRuns::Table, IncidentWorkflowRuns::Id)
                .on_delete(ForeignKeyAction::Cascade),
        )
        .to_owned()
}

fn indexes() -> [IndexCreateStatement; 4] {
    use IncidentWorkflowRuns as R;
    use IncidentWorkflows as W;

    [
        Index::create()
            .name("incident_activity_org_occurred_idx")
            .if_not_exists()
            .table(Alias::new("incident_activity"))
            .col(Alias::new("org_id"))
            .col(Alias::new("occurred_at"))
            .col(Alias::new("id"))
            .to_owned(),
        Index::create()
            .name("incident_workflows_org_enabled_trigger_idx")
            .if_not_exists()
            .table(W::Table)
            .col(W::OrgId)
            .col(W::Enabled)
            .col(W::Trigger)
            .to_owned(),
        Index::create()
            .name("incident_workflow_runs_log_idx")
            .if_not_exists()
            .table(R::Table)
            .col(R::OrgId)
            .col(R::WorkflowId)
            .col(R::CreatedAt)
            .col(R::Id)
            .to_owned(),
        Index::create()
            .name("incident_workflow_runs_reclaim_idx")
            .if_not_exists()
            .table(R::Table)
            .col(R::State)
            .col(R::LeaseUntil)
            .to_owned(),
    ]
}

async fn seed_live_cursors(manager: &SchemaManager<'_>) -> Result<(), DbErr> {
    manager
        .get_connection()
        .execute(Statement::from_string(
            DatabaseBackend::Postgres,
            "INSERT INTO incident_activity_cursors
                 (org_id, incident_id, consumer, n, attempts, next_at, updated_at)
             SELECT org_id, id, 'workflows', activity_n, 0, now_us, now_us
             FROM alert_incidents CROSS JOIN
                 (SELECT (EXTRACT(EPOCH FROM clock_timestamp()) * 1000000)::bigint AS now_us) clock
             WHERE activity_n > 0
             ON CONFLICT DO NOTHING",
        ))
        .await?;
    Ok(())
}
