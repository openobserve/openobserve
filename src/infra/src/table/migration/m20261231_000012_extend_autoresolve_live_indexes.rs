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

//! Rebuilds the two "one run that has not ended" unique indexes of `autoresolve_runs`, so a run
//! that waits for its incident's analysis also holds its AutoResolve and its incident.

use sea_orm_migration::prelude::*;

use super::{
    m20261225_000001_create_autoresolve_tables::RUNS_LIVE_IDX,
    m20261228_000001_add_autoresolve_run_incident::RUNS_INCIDENT_LIVE_IDX,
};

const BEFORE: [&str; 4] = [
    "investigating",
    "waiting_approval",
    "proceeding",
    "checking",
];
const WAITING_ANALYSIS: &str = "waiting_analysis";

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        let mut states = BEFORE.to_vec();
        states.push(WAITING_ANALYSIS);
        rebuild(manager, &states).await
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        rebuild(manager, &BEFORE).await
    }
}

#[derive(DeriveIden, Clone, Copy)]
enum AutoresolveRuns {
    Table,
    Org,
    AutoresolveId,
    IncidentId,
    State,
}

/// A partial index cannot be altered, so each is dropped and created again over `states`; a
/// retry after a failed create finds nothing to drop.
async fn rebuild(manager: &SchemaManager<'_>, states: &[&str]) -> Result<(), DbErr> {
    let indexes = [
        (RUNS_LIVE_IDX, AutoresolveRuns::AutoresolveId),
        (RUNS_INCIDENT_LIVE_IDX, AutoresolveRuns::IncidentId),
    ];
    for (name, holder) in indexes {
        manager
            .drop_index(
                Index::drop()
                    .if_exists()
                    .name(name)
                    .table(AutoresolveRuns::Table)
                    .to_owned(),
            )
            .await?;
        manager
            .create_index(
                Index::create()
                    .if_not_exists()
                    .name(name)
                    .table(AutoresolveRuns::Table)
                    .col(AutoresolveRuns::Org)
                    .col(holder)
                    .unique()
                    .and_where(Expr::col(holder).is_not_null())
                    .and_where(Expr::col(AutoresolveRuns::State).is_in(states.iter().copied()))
                    .to_owned(),
            )
            .await?;
    }
    Ok(())
}
