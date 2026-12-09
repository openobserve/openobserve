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
    sea_query::{Expr, OnConflict},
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
    let mut out = Vec::new();
    for chunk in keys.chunks(FIND_CHUNK) {
        let any = chunk.iter().fold(Condition::any(), |c, (cluster, job)| {
            c.add(
                Condition::all()
                    .add(Column::Cluster.eq(cluster.as_str()))
                    .add(Column::HpcJob.eq(job.as_str())),
            )
        });
        let wanted = Condition::any()
            .add(Column::StartTimeUs.between(from, to))
            .add(Expr::cust_with_values(
                "start_time_us = (SELECT MAX(prev.start_time_us) FROM ai_factory_jobs prev \
                 WHERE prev.org = ai_factory_jobs.org AND prev.cluster = ai_factory_jobs.cluster \
                 AND prev.hpc_job = ai_factory_jobs.hpc_job AND prev.start_time_us < ?)",
                [from],
            ));
        out.extend(
            Entity::find()
                .filter(Column::Org.eq(org))
                .filter(any)
                .filter(wanted)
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
