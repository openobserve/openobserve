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

use chrono::{DateTime, Datelike, TimeZone, Utc};
use config::{
    meta::{
        search::{self, Response},
        stream::StreamType,
    },
    utils::json,
};
use db::search_job::{search_job_partitions::*, search_job_results::*, search_jobs::*};
use infra::{
    client::grpc::make_grpc_search_client,
    errors::{Error, ErrorCodes},
    storage,
    table::entity::{search_job_results::Model as JobResult, search_jobs::Model as Job},
};
use o2_enterprise::enterprise::{
    common::config::get_config as get_o2_config,
    super_cluster::{
        kv::cluster::get_grpc_addr,
        search::{get_cluster_node_by_name, get_cluster_nodes},
    },
};
use tokio::sync::mpsc;

use crate::grpc_search::{JobOutput, grpc_search_job};

/// Why a running job stopped before its search finished.
#[derive(Debug, PartialEq)]
enum Stop {
    /// Cancelled, deleted or claimed by another run; the row no longer belongs to this run.
    Cancelled,
    /// Search is blocked; the job went back to pending and reruns from the start.
    Paused,
}

/// Claims the oldest pending job, runs it on the querier its SQL hashes to and stores the
/// result. A job that stops early keeps no partial result.
pub async fn run(id: i64) -> Result<(), anyhow::Error> {
    // Jobs stay pending while search is blocked, so none is claimed only to be released again.
    if !o2_enterprise::enterprise::license::search_allowed() {
        return Ok(());
    }
    let job = match get_job().await? {
        Some(job) => job,
        None => return Ok(()),
    };

    let start = std::time::Instant::now();
    log::info!(
        "[SEARCH JOB {id}] job_id: {}, start running, trace_id: {}",
        job.id,
        job.trace_id
    );

    // like the compactor, refresh updated_at so check_running_jobs does not reclaim the job
    let ttl = std::cmp::max(60, config::get_config().limit.search_job_run_timeout / 4) as u64;
    let job_id = job.id.clone();
    let (_tx, mut rx) = mpsc::channel::<()>(1);
    tokio::task::spawn(async move {
        loop {
            tokio::select! {
                _ = tokio::time::sleep(tokio::time::Duration::from_secs(ttl)) => {}
                _ = rx.recv() => {
                    log::debug!("[SEARCH JOB {id}] job_id: {job_id}, update_running_jobs done");
                    return;
                }
            }

            if let Err(e) = update_running_job(&job_id).await {
                log::error!("[SEARCH JOB {id}] job_id: {job_id}, update_job_status failed: {e}");
            }
        }
    });

    // dropping the search future cancels the job's RPC, and the querier then ends its partitions
    let res = tokio::select! {
        res = search_job(&job) => res,
        stop = wait_for_stop(&job) => {
            log::warn!("[SEARCH JOB {id}] job_id: {}, stopped: {stop:?}", job.id);
            return stop.map(|_| ());
        }
    };
    // outside the select, so a stop seen mid-write cannot orphan the file or cut the sync short
    let res = match res {
        Ok(output) => finish_job(&job, output).await,
        Err(e) => Err(e),
    };
    if let Err(e) = res {
        log::error!("[SEARCH JOB {id}] job_id: {}, run error: {e}", job.id);
        set_job_error_message(&job.id, &job.trace_id, &e.to_string()).await?;
        return Err(e);
    }

    log::info!(
        "[SEARCH JOB {id}] finish running, job_id: {}, time_elapsed: {}ms",
        job.id,
        start.elapsed().as_millis()
    );
    Ok(())
}

async fn search_job(job: &Job) -> Result<JobOutput, anyhow::Error> {
    let mut req = job_request(job)?;
    // The submitter's permission at run time, so a revoke also reaches a queued job.
    req.raw_streams = Some(job_raw_streams(job, &req).await);
    if req.query.size <= 0 {
        req.query.size = config::get_config().limit.query_default_limit;
    }
    Ok(grpc_search_job(
        &job.trace_id,
        &job.org_id,
        StreamType::from(job.stream_type.as_str()),
        Some(job.user_id.clone()),
        &req,
        &generate_result_path(job.created_at, &job.trace_id, None),
    )
    .await?)
}

/// Marks the job done, writing the result first when an older querier returned it inline.
async fn finish_job(job: &Job, output: JobOutput) -> Result<(), anyhow::Error> {
    let path = match output {
        JobOutput::Stored(path) => path,
        JobOutput::Inline(mut response) => {
            response.set_trace_id(job.trace_id.clone());
            let path = generate_result_path(job.created_at, &job.trace_id, None);
            storage::put("", &path, json::to_vec(&response)?.into()).await?;
            path
        }
    };
    set_job_finish(&job.id, &job.trace_id, &path).await?;
    Ok(())
}

/// Resolves when the job leaves the running state or search becomes blocked.
async fn wait_for_stop(job: &Job) -> Result<Stop, anyhow::Error> {
    let interval = config::get_config()
        .limit
        .search_job_scheduler_interval
        .max(1) as u64;
    loop {
        // a failed read says nothing about the job, and giving up would rerun it from the start
        match get_run_state(&job.id, &job.org_id).await {
            Ok(Some((status, trace_id))) if status == 1 && trace_id == job.trace_id => {}
            Ok(_) => return Ok(Stop::Cancelled),
            Err(e) => log::warn!("[SEARCH JOB] job_id: {}, status check failed: {e}", job.id),
        }
        if let Some(reason) = job_pause_reason() {
            log::warn!("[SEARCH JOB] job_id: {}, paused: {reason}", job.id);
            set_job_pending(&job.id).await?;
            return Ok(Stop::Paused);
        }
        tokio::time::sleep(tokio::time::Duration::from_secs(interval)).await;
    }
}

/// Audits each raw read; the pipeline keeps the streams it is handed.
async fn job_raw_streams(job: &Job, req: &search::Request) -> search::RawStreams {
    crate::raw_streams::resolve_and_audit(
        &job.trace_id,
        &job.org_id,
        StreamType::from(job.stream_type.as_str()),
        Some(&job.user_id),
        &req.query.sql,
    )
    .await
}

/// Parses the job request with named zones pinned at the job end, so partitions share one offset.
fn job_request(job: &Job) -> Result<search::Request, anyhow::Error> {
    let mut req: search::Request = json::from_str(&job.payload)?;
    // jobs queued before submit dropped `clear_cache` may still carry it
    req.clear_cache = false;
    crate::Sql::normalize_query(&mut req.query)?;
    Ok(req)
}

fn generate_result_path(
    created_at: i64,           // the job's created_at
    trace_id: &str,            // the job's trace_id
    partition_id: Option<i64>, // None means it is the final result
) -> String {
    let datetime: DateTime<Utc> = Utc.timestamp_nanos(created_at * 1000);

    format!(
        "result/{year}/{month}/{day}/{trace_id}/{partition_id}.result.json",
        year = datetime.year(),
        month = datetime.month(),
        day = datetime.day(),
        trace_id = trace_id,
        partition_id = if let Some(partition_id) = partition_id {
            partition_id.to_string()
        } else {
            "final".to_string()
        }
    )
}

async fn delete_job_data(job: &Job) -> Result<(), anyhow::Error> {
    let retries = get_job_result(&job.id).await?;
    let deleted_files = job_result_files(job, &retries);
    if !deleted_files.is_empty()
        && let Err(e) = delete_result(deleted_files).await
    {
        log::warn!("[SEARCH JOB] delete_jobs failed to delete files error: {e}");
    }
    clean_deleted_partition_job(&job.id).await?;
    clean_deleted_job_result(&job.id).await?;
    clean_deleted_job(&job.id).await?;
    Ok(())
}

/// Every result file of the job and its retries; only jobs run before the pipeline have
/// `partition_num` and per-partition files.
fn job_result_files(job: &Job, retries: &[JobResult]) -> Vec<String> {
    let partition_files = |trace_id: &str| {
        (0..job.partition_num.unwrap_or(0))
            .map(|i| generate_result_path(job.created_at, trace_id, Some(i)))
            .collect::<Vec<_>>()
    };
    let mut files = partition_files(&job.trace_id);
    files.extend(job.result_path.clone());
    for retry in retries {
        files.extend(retry.result_path.clone());
        files.extend(partition_files(&retry.trace_id));
    }
    files
}

/// Why a job waits for search to be allowed again, `None` when it may run.
fn job_pause_reason() -> Option<String> {
    // installation-wide like the claim check, so `_meta` and operational-stream jobs wait too
    (!o2_enterprise::enterprise::license::search_allowed()).then(|| {
        crate::search_blocked_message(
            o2_enterprise::enterprise::license::current_license_id().as_deref(),
        )
    })
}

/// Only search-job result files under `result/` may be read back from object storage.
pub fn is_search_job_result_path(path: &str) -> bool {
    use std::path::{Component, Path};
    path.starts_with("result/")
        && path.ends_with(".result.json")
        && Path::new(path)
            .components()
            .all(|c| matches!(c, Component::Normal(_)))
}

/// Tries every job of the org and returns the first storage error.
pub async fn delete_org_result_files(org_id: &str) -> Result<(), anyhow::Error> {
    let jobs = list_status_by_org_id(org_id).await?;
    let mut first_err = None;
    for job in jobs.iter() {
        // the org is going away, so a job whose retry history cannot be read still loses its files
        let retries = get_job_result(&job.id).await.unwrap_or_default();
        let deleted_files = job_result_files(job, &retries);
        if !deleted_files.is_empty()
            && let Err(e) = delete_result(deleted_files).await
        {
            log::warn!(
                "[SEARCH JOB] delete_org_result_files org={org_id} job={} error: {e}",
                job.id
            );
            first_err.get_or_insert(anyhow::anyhow!("job {}: {e}", job.id));
        }
    }
    first_err.map_or(Ok(()), Err)
}

/// Tries every deleted job, so one that fails to clean up does not hold back the rest.
pub async fn delete_jobs() -> Result<(), anyhow::Error> {
    let jobs = get_deleted_jobs().await?;
    for job in jobs.iter() {
        if let Err(e) = delete_job_data(job).await {
            log::warn!("[SEARCH JOB] delete_jobs job_id: {} error: {e}", job.id);
        }
    }
    Ok(())
}

// get the response in this cluster or other cluster
pub async fn get_result(
    path: &str,
    cluster: &str,
    from: i64,
    size: i64,
) -> Result<Response, anyhow::Error> {
    if *cluster == config::get_cluster_name() {
        let buf = storage::get_bytes("", path).await?;
        let mut res: Response = json::from_slice::<Response>(&buf)?;
        res.pagination(from, size);
        return Ok(res);
    }

    // super cluster
    if get_o2_config().super_cluster.enabled {
        let trace_id = config::ider::generate_trace_id();
        let node = get_cluster_node_by_name(cluster).await?;
        let path = path.to_string();
        let task = tokio::task::spawn(async move {
            let mut request = tonic::Request::new(proto::cluster_rpc::GetResultRequest { path });
            let mut client = make_grpc_search_client(&trace_id, &mut request, &node, 0).await?;
            let response = match client.get_result(request).await {
                Ok(res) => res.into_inner(),
                Err(err) => {
                    log::error!(
                        "search->grpc: node: {}, search err: {err:?}",
                        node.get_grpc_addr(),
                    );
                    let err = ErrorCodes::from_json(err.message())?;
                    return Err(Error::ErrorCode(err));
                }
            };
            Ok(response)
        });

        let response = task
            .await
            .map_err(|e| Error::ErrorCode(ErrorCodes::ServerInternalError(e.to_string())))??;
        let mut response = json::from_slice::<search::Response>(&response.response)?;
        response.pagination(from, size);
        return Ok(response);
    }

    Err(anyhow::anyhow!(format!(
        "cluster name: {cluster} in partition job equal to current cluster name: {}",
        config::get_cluster_name()
    )))
}

pub async fn delete_result(paths: Vec<String>) -> Result<(), anyhow::Error> {
    let local_paths = paths.iter().map(|s| ("", s.as_str())).collect();
    storage::del(local_paths).await?;

    if get_o2_config().super_cluster.enabled {
        let trace_id = config::ider::generate_trace_id();
        let nodes = get_cluster_nodes("delete_result", vec![], vec![], None).await?;
        // delete result in all cluster,
        // because for retry job, we don't know partition in which cluster
        for node in nodes {
            if node.get_grpc_addr() == get_grpc_addr() {
                continue;
            }
            let paths = paths.clone();
            let trace_id = trace_id.clone();
            let task = tokio::task::spawn(async move {
                let mut request =
                    tonic::Request::new(proto::cluster_rpc::DeleteResultRequest { paths });
                let mut client = make_grpc_search_client(&trace_id, &mut request, &node, 0).await?;
                let response = match client.delete_result(request).await {
                    Ok(res) => res.into_inner(),
                    Err(err) => {
                        log::error!(
                            "search->grpc: node: {}, search err: {err}",
                            node.get_grpc_addr(),
                        );
                        let err = ErrorCodes::from_json(err.message())?;
                        return Err(Error::ErrorCode(err));
                    }
                };
                Ok(response)
            });

            let _ = task
                .await
                .map_err(|e| Error::ErrorCode(ErrorCodes::ServerInternalError(e.to_string())))??;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_is_search_job_result_path() {
        assert!(is_search_job_result_path(
            "result/2026/09/29/abc123/final.result.json"
        ));
        assert!(is_search_job_result_path(
            "result/2026/09/29/abc123/0.result.json"
        ));
        assert!(!is_search_job_result_path("files/otherorg/logs/x.parquet"));
        assert!(!is_search_job_result_path(
            "result/../files/otherorg/secret.result.json"
        ));
        assert!(!is_search_job_result_path("/result/x.result.json"));
        assert!(!is_search_job_result_path("result/x.parquet"));
    }

    #[tokio::test]
    async fn job_pause_reason_follows_the_installation_gate() {
        use o2_enterprise::enterprise::license::close_search_gate_for_tests;

        let gate = close_search_gate_for_tests().await;
        let reason = job_pause_reason().expect("every job waits while search is blocked");
        assert!(
            reason.contains("Search is temporarily disabled"),
            "{reason}"
        );
        drop(gate);
        let _held = o2_enterprise::enterprise::license::TEST_STATICS_LOCK
            .lock()
            .await;
        assert_eq!(job_pause_reason(), None);
    }

    // the job tests claim every pending job before their own, so they must not interleave
    static JOBS_TABLE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    async fn claimed_job(trace_id: &str) -> Job {
        infra::db_init().await.unwrap();
        infra::table::migrate().await.unwrap();
        let id = submit(
            trace_id,
            "acme",
            "u@stop.test",
            "logs",
            r#"["logs"]"#,
            "{}",
            0,
            10,
        )
        .await
        .unwrap();
        // the table may hold older pending jobs from earlier runs, which are claimed first
        loop {
            let claimed = get_job()
                .await
                .unwrap()
                .expect("the submitted job is pending");
            if claimed.id == id {
                return claimed;
            }
        }
    }

    #[tokio::test]
    async fn a_job_blocked_from_search_goes_back_to_pending_and_is_not_claimed_again() {
        use o2_enterprise::enterprise::license::close_search_gate_for_tests;

        let _table = JOBS_TABLE.lock().await;
        let job = claimed_job("stop-paused").await;
        let _gate = close_search_gate_for_tests().await;
        assert_eq!(wait_for_stop(&job).await.unwrap(), Stop::Paused);
        assert_eq!(get(&job.id, "acme").await.unwrap().status, 0);
        run(1).await.unwrap();
        assert_eq!(
            get(&job.id, "acme").await.unwrap().status,
            0,
            "claimed while blocked"
        );
    }

    #[tokio::test]
    async fn a_cancelled_job_stops_its_run() {
        let _table = JOBS_TABLE.lock().await;
        let _open = o2_enterprise::enterprise::license::TEST_STATICS_LOCK
            .lock()
            .await;
        let job = claimed_job("stop-cancelled").await;
        cancel_job_by_job_id(&job.id).await.unwrap();
        assert_eq!(wait_for_stop(&job).await.unwrap(), Stop::Cancelled);
        assert_eq!(get(&job.id, "acme").await.unwrap().status, 3);
    }

    #[tokio::test]
    async fn a_run_stops_once_its_org_cleanup_deletes_the_row() {
        let _table = JOBS_TABLE.lock().await;
        let job = claimed_job("stop-deleted").await;
        clean_deleted_job(&job.id).await.unwrap();
        assert_eq!(wait_for_stop(&job).await.unwrap(), Stop::Cancelled);
    }

    #[tokio::test]
    async fn a_run_stops_once_another_run_claims_its_job() {
        let _table = JOBS_TABLE.lock().await;
        let job = claimed_job("stop-reclaimed").await;
        let stale = Job {
            trace_id: "stop-reclaimed-old".into(),
            ..job
        };
        assert_eq!(wait_for_stop(&stale).await.unwrap(), Stop::Cancelled);
    }

    #[tokio::test]
    async fn a_job_finishes_from_the_path_its_querier_wrote() {
        let _table = JOBS_TABLE.lock().await;
        let job = claimed_job("finish-stored").await;
        let path = generate_result_path(job.created_at, &job.trace_id, None);
        finish_job(&job, JobOutput::Stored(path.clone()))
            .await
            .unwrap();
        let row = get(&job.id, "acme").await.unwrap();
        assert_eq!((row.status, row.result_path), (2, Some(path)));
    }

    #[tokio::test]
    async fn a_job_writes_an_inline_result_from_an_older_querier() {
        let _table = JOBS_TABLE.lock().await;
        let job = claimed_job("finish-inline").await;
        finish_job(&job, JobOutput::Inline(Box::default()))
            .await
            .unwrap();
        let row = get(&job.id, "acme").await.unwrap();
        assert_eq!(row.status, 2);
        let stored = storage::get_bytes("", &row.result_path.unwrap())
            .await
            .unwrap();
        let stored: Response = json::from_slice(&stored).unwrap();
        assert_eq!(stored.trace_id, job.trace_id);
    }

    #[test]
    fn only_jobs_run_before_the_pipeline_list_partition_files() {
        let job = |partition_num| Job {
            id: "j".into(),
            trace_id: "t2".into(),
            org_id: "acme".into(),
            user_id: "u".into(),
            stream_type: "logs".into(),
            stream_names: "[]".into(),
            payload: "{}".into(),
            start_time: 0,
            end_time: 1,
            created_at: 0,
            updated_at: 0,
            status: 4,
            partition_num,
            started_at: None,
            ended_at: None,
            node: None,
            cluster: None,
            result_path: Some("result/1970/1/1/t2/final.result.json".into()),
            error_message: None,
        };
        let retry = JobResult {
            job_id: "j".into(),
            trace_id: "t1".into(),
            started_at: None,
            ended_at: None,
            cluster: None,
            result_path: None,
            error_message: Some("boom".into()),
        };
        assert_eq!(
            job_result_files(&job(None), std::slice::from_ref(&retry)),
            ["result/1970/1/1/t2/final.result.json"]
        );
        assert_eq!(
            job_result_files(&job(Some(1)), &[retry]),
            [
                "result/1970/1/1/t2/0.result.json",
                "result/1970/1/1/t2/final.result.json",
                "result/1970/1/1/t1/0.result.json",
            ]
        );
    }

    fn run_body() -> &'static str {
        let source = include_str!("search_jobs.rs");
        let start = source.find("pub async fn run(").unwrap();
        &source[start..start + source[start..].find("\n}\n").unwrap()]
    }

    #[test]
    fn worker_checks_the_licence_before_claiming_a_job() {
        let body = run_body();
        let check = body
            .find("search_allowed()")
            .expect("run must check the licence");
        assert!(check < body.find("get_job()").unwrap());
    }
}
