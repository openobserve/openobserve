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

//! Indexes `autoresolve_runs` by incident, newest first: an incident lists every run on it, and
//! the one-live-run index holds only the runs that have not ended.

use sea_orm_migration::prelude::*;

const RUNS_INCIDENT_IDX: &str = "autoresolve_runs_org_incident_created_idx";

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        // Most runs are on no incident, so the index holds only those that name one.
        manager
            .create_index(
                Index::create()
                    .if_not_exists()
                    .name(RUNS_INCIDENT_IDX)
                    .table(AutoresolveRuns::Table)
                    .col(AutoresolveRuns::Org)
                    .col(AutoresolveRuns::IncidentId)
                    .col(AutoresolveRuns::CreatedAtUs)
                    .and_where(Expr::col(AutoresolveRuns::IncidentId).is_not_null())
                    .to_owned(),
            )
            .await
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager
            .drop_index(
                Index::drop()
                    .if_exists()
                    .name(RUNS_INCIDENT_IDX)
                    .table(AutoresolveRuns::Table)
                    .to_owned(),
            )
            .await
    }
}

#[derive(DeriveIden)]
enum AutoresolveRuns {
    Table,
    Org,
    IncidentId,
    CreatedAtUs,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::table::autoresolve_test_support::{backends, drop_schema};

    #[tokio::test]
    async fn up_can_run_again_and_down_takes_the_index_back() {
        // The test tables are built through this migration, so this `up` is its second run.
        for (backend, db, schema) in backends().await {
            let manager = SchemaManager::new(&db);
            Migration.up(&manager).await.unwrap();
            let table = AutoresolveRuns::Table.to_string();
            let has_index = || manager.has_index(&table, RUNS_INCIDENT_IDX);
            assert!(has_index().await.unwrap(), "{backend}");

            Migration.down(&manager).await.unwrap();
            assert!(!has_index().await.unwrap(), "{backend}");
            Migration.down(&manager).await.unwrap();
            drop_schema(schema).await;
        }
    }
}
