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

//! `ai_factory_jobs`: Slurm job-start records, read in one batch per rollup run.

use config::utils::time::now_micros;
use sea_orm::{
    ColumnTrait, Condition, EntityTrait, QueryFilter, QueryOrder, Set,
    sea_query::{Alias, Expr, OnConflict, Query, SimpleExpr},
};

use super::entity::ai_factory_jobs::{ActiveModel, Column, Entity, Model};
use crate::{
    db::{get_orm_client_ro, get_orm_client_rw},
    errors::Error,
};

/// Rows per statement, under the variable limit of every backend.
const INSERT_CHUNK: usize = 500;
/// (cluster, hpc_job) pairs per statement of a batch read.
const FIND_CHUNK: usize = 200;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewJob {
    pub cluster: String,
    pub hpc_job: String,
    pub start_time_us: i64,
    pub account: String,
    pub partition: String,
    pub username: String,
    pub job_name: String,
}

/// Adds the records; one already stored under the same key is left as it is.
pub async fn insert_many(org: &str, jobs: &[NewJob]) -> Result<(), Error> {
    let conn = get_orm_client_rw().await;
    let now = now_micros();
    for chunk in jobs.chunks(INSERT_CHUNK) {
        let rows = chunk.iter().map(|j| ActiveModel {
            org: Set(org.to_string()),
            cluster: Set(j.cluster.clone()),
            hpc_job: Set(j.hpc_job.clone()),
            start_time_us: Set(j.start_time_us),
            account: Set(j.account.clone()),
            partition: Set(j.partition.clone()),
            username: Set(j.username.clone()),
            job_name: Set(j.job_name.clone()),
            created_at_us: Set(now),
        });
        Entity::insert_many(rows)
            .on_conflict(
                OnConflict::columns([
                    Column::Org,
                    Column::Cluster,
                    Column::HpcJob,
                    Column::StartTimeUs,
                ])
                .do_nothing()
                .to_owned(),
            )
            .do_nothing()
            .exec(conn)
            .await?;
    }
    Ok(())
}

/// The records of each (cluster, hpc_job) pair that start in `[from, to]`, plus the latest one
/// starting before `from`, oldest start first.
pub async fn find_many(
    org: &str,
    keys: &[(String, String)],
    from: i64,
    to: i64,
) -> Result<Vec<Model>, Error> {
    let conn = get_orm_client_ro().await;
    // Built from sea-query parts: a `?` in hand-written SQL is a placeholder on SQLite only.
    let prev = Alias::new("prev");
    let prev_col = |c: Column| Expr::col((prev.clone(), c));
    let latest_before = Query::select()
        .expr(prev_col(Column::StartTimeUs).max())
        .from_as(Entity, prev.clone())
        .and_where(prev_col(Column::Org).equals((Entity, Column::Org)))
        .and_where(prev_col(Column::Cluster).equals((Entity, Column::Cluster)))
        .and_where(prev_col(Column::HpcJob).equals((Entity, Column::HpcJob)))
        .and_where(prev_col(Column::StartTimeUs).lt(from))
        .to_owned()
        .into_sub_query_statement();
    let wanted = Condition::any()
        .add(Column::StartTimeUs.between(from, to))
        .add(
            Expr::col((Entity, Column::StartTimeUs))
                .eq(SimpleExpr::SubQuery(None, Box::new(latest_before))),
        );
    let mut out = Vec::new();
    for chunk in keys.chunks(FIND_CHUNK) {
        let any = chunk.iter().fold(Condition::any(), |c, (cluster, job)| {
            c.add(
                Condition::all()
                    .add(Column::Cluster.eq(cluster.as_str()))
                    .add(Column::HpcJob.eq(job.as_str())),
            )
        });
        out.extend(
            Entity::find()
                .filter(Column::Org.eq(org))
                .filter(any)
                .filter(wanted.clone())
                .order_by_asc(Column::StartTimeUs)
                .all(conn)
                .await?,
        );
    }
    Ok(out)
}

/// Drops every record of the org.
pub async fn delete_by_org(org: &str) -> Result<(), Error> {
    let conn = get_orm_client_rw().await;
    Entity::delete_many()
        .filter(Column::Org.eq(org))
        .exec(conn)
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn job(cluster: &str, hpc_job: &str, start_time_us: i64) -> NewJob {
        NewJob {
            cluster: cluster.to_string(),
            hpc_job: hpc_job.to_string(),
            start_time_us,
            account: String::new(),
            partition: String::new(),
            username: String::new(),
            job_name: String::new(),
        }
    }

    #[tokio::test]
    async fn find_many_returns_the_window_and_the_latest_start_before_it() {
        if !crate::table::testing::meta_store().await {
            return;
        }
        let org = crate::table::testing::unique("t_aif_jobs");
        let other_org = format!("{org}_other");
        let mut jobs: Vec<NewJob> = [10, 20, 25, 30, 40, 50]
            .into_iter()
            .map(|t| job("c1", "7", t))
            .collect();
        // Later than 20 but another job, cluster or org: only a correlated subquery skips them.
        jobs.extend([job("c1", "8", 22), job("c2", "7", 23)]);
        insert_many(&org, &jobs).await.unwrap();
        insert_many(&other_org, &[job("c1", "7", 24)])
            .await
            .unwrap();

        let found = find_many(&org, &[("c1".to_string(), "7".to_string())], 25, 40).await;
        delete_by_org(&org).await.unwrap();
        delete_by_org(&other_org).await.unwrap();

        let starts: Vec<i64> = found.unwrap().iter().map(|m| m.start_time_us).collect();
        assert_eq!(starts, [20, 25, 30, 40]);
    }
}
