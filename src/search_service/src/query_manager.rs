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

#[cfg(feature = "enterprise")]
use std::sync::Arc;

#[cfg(feature = "enterprise")]
use config::meta::search;
#[cfg(feature = "enterprise")]
use infra::errors::Error;
#[cfg(feature = "enterprise")]
use {
    infra::errors::ErrorCodes,
    infra::{client::grpc::make_grpc_search_client, cluster::get_cached_online_query_nodes},
    tracing::{Instrument, info_span},
};

#[cfg(feature = "enterprise")]
use crate::SEARCH_SERVER;

#[cfg(feature = "enterprise")]
pub async fn query_status() -> Result<search::QueryStatusResponse, Error> {
    // get nodes from cluster

    let mut nodes = match get_cached_online_query_nodes(None).await {
        Some(nodes) => nodes,
        None => {
            log::error!("query_status: no querier node online");
            return Err(Error::ErrorCode(ErrorCodes::ServerInternalError(
                "no querier node online".to_string(),
            )));
        }
    };
    // dedup_by only drops adjacent duplicates, so sort by the same key first.
    nodes.sort_by(|a, b| a.grpc_addr.cmp(&b.grpc_addr));
    nodes.dedup_by(|a, b| a.grpc_addr == b.grpc_addr);
    let nodes = nodes;

    // make cluster request
    let trace_id = config::ider::generate_trace_id();
    let mut tasks = Vec::with_capacity(nodes.len());
    for node in nodes {
        let node_addr = node.grpc_addr.clone();
        let grpc_span = info_span!(
            "service:search:cluster:grpc_query_status",
            node_id = node.id,
            node_addr = node_addr.as_str(),
        );

        let trace_id = trace_id.clone();
        let task = tokio::task::spawn(
            async move {
                let mut request = tonic::Request::new(proto::cluster_rpc::QueryStatusRequest {});
                let node = Arc::new(node) as _;
                let mut client = make_grpc_search_client(&trace_id, &mut request, &node, 0).await?;
                let response = match client.query_status(request).await {
                    Ok(res) => res.into_inner(),
                    Err(err) => {
                        log::error!(
                            "[trace_id {trace_id}] search->grpc: node: {}, search err: {err:?}",
                            node.get_grpc_addr(),
                        );
                        let err = ErrorCodes::from_json(err.message())?;
                        return Err(Error::ErrorCode(err));
                    }
                };
                Ok(response)
            }
            .instrument(grpc_span),
        );
        tasks.push(task);
    }

    let mut results = Vec::with_capacity(tasks.len());
    for task in tasks {
        match task.await {
            Ok(res) => match res {
                Ok(res) => results.push(res),
                Err(err) => {
                    return Err(err);
                }
            },
            Err(e) => {
                return Err(Error::ErrorCode(ErrorCodes::ServerInternalError(
                    e.to_string(),
                )));
            }
        }
    }

    let mut status = vec![];
    for result in unique_queries(results.into_iter().flat_map(|v| v.status.into_iter())) {
        let query = result.query.as_ref().map(|query| search::QueryInfo {
            sql: query.sql.clone(),
            start_time: query.start_time,
            end_time: query.end_time,
        });
        let scan_stats = result
            .scan_stats
            .as_ref()
            .map(|scan_stats| search::ScanStats {
                files: scan_stats.files,
                records: scan_stats.records,
                original_size: scan_stats.original_size / 1024 / 1024, // change to MB
                compressed_size: scan_stats.compressed_size / 1024 / 1024, // change to MB
                querier_files: scan_stats.querier_files,
                querier_memory_cached_files: scan_stats.querier_memory_cached_files,
                querier_disk_cached_files: scan_stats.querier_disk_cached_files,
                idx_scan_size: scan_stats.idx_scan_size / 1024 / 1024, // change to MB
                idx_took: scan_stats.idx_took,
                file_list_took: scan_stats.file_list_took,
                aggs_cache_ratio: scan_stats.aggs_cache_ratio,
                peak_memory_usage: scan_stats.peak_memory_usage / 1024 / 1024, // change to MB
                wait_in_queue: scan_stats.wait_in_queue,
            });
        let query_status = if result.is_queue {
            "waiting"
        } else {
            "processing"
        };
        let work_group = result.work_group.clone().unwrap_or_default();
        let search_type: Option<search::SearchEventType> = result.search_type.map(|s_event_type| {
            s_event_type
                .parse::<search::SearchEventType>()
                .unwrap_or(search::SearchEventType::UI)
        });
        status.push(search::QueryStatus {
            trace_id: result.trace_id,
            created_at: result.created_at,
            started_at: result.started_at,
            status: query_status.to_string(),
            user_id: result.user_id,
            org_id: result.org_id,
            stream_type: result.stream_type,
            query,
            scan_stats,
            work_group,
            search_type,
            search_event_context: result.search_event_context.map(Into::into),
        });
    }

    Ok(search::QueryStatusResponse { status })
}

/// Aborts this node's `trace_id` search and its `{trace_id}-` children in `org_id`; OSS no-op.
pub async fn abort_trace_family(org_id: &str, trace_id: &str) {
    #[cfg(feature = "enterprise")]
    SEARCH_SERVER.cancel(org_id, trace_id);
    #[cfg(not(feature = "enterprise"))]
    let _ = (org_id, trace_id);
}

/// Cancels `trace_id` in `org_id` on every querier.
#[cfg(feature = "enterprise")]
pub async fn cancel_query(
    org_id: &str,
    trace_id: &str,
) -> Result<search::CancelQueryResponse, Error> {
    // get nodes from cluster
    let mut nodes = match get_cached_online_query_nodes(None).await {
        Some(nodes) => nodes,
        None => {
            log::error!("cancel_query: no querier node online");
            return Err(Error::ErrorCode(ErrorCodes::ServerInternalError(
                "no querier node online".to_string(),
            )));
        }
    };
    // dedup_by only drops adjacent duplicates, so sort by the same key first.
    nodes.sort_by(|a, b| a.grpc_addr.cmp(&b.grpc_addr));
    nodes.dedup_by(|a, b| a.grpc_addr == b.grpc_addr);
    let nodes = nodes;

    // make cluster request
    let mut tasks = Vec::new();
    for node in nodes.iter().cloned() {
        let node_addr = node.grpc_addr.clone();
        let grpc_span = info_span!(
            "service:search:cluster:grpc_cancel_query",
            node_id = node.id,
            node_addr = node_addr.as_str(),
        );

        let trace_id = trace_id.to_string();
        let org_id = org_id.to_string();
        let task = tokio::task::spawn(
            async move {
                let mut request = tonic::Request::new(proto::cluster_rpc::CancelQueryRequest {
                    trace_id: trace_id.clone(),
                    org_id,
                });
                let node = Arc::new(node) as _;
                let mut client = make_grpc_search_client(&trace_id, &mut request, &node, 0).await?;
                let response: proto::cluster_rpc::CancelQueryResponse = match client
                    .cancel_query(request)
                    .await
                {
                    Ok(res) => res.into_inner(),
                    Err(err) => {
                        log::error!(
                            "[trace_id {trace_id}] grpc_cancel_query: node: {}, search err: {err:?}",
                            node.get_grpc_addr(),
                        );
                        let err = ErrorCodes::from_json(err.message())?;
                        return Err(Error::ErrorCode(err));
                    }
                };
                Ok(response)
            }
            .instrument(grpc_span),
        );
        tasks.push(task);
    }

    let mut outcomes = Vec::with_capacity(tasks.len());
    for task in tasks {
        outcomes.push(match task.await {
            Ok(res) => res.map(|res| res.is_success),
            Err(e) => Err(Error::ErrorCode(ErrorCodes::ServerInternalError(
                e.to_string(),
            ))),
        });
    }

    Ok(search::CancelQueryResponse {
        trace_id: trace_id.to_string(),
        is_success: merge_cancel_outcomes(outcomes)?,
    })
}

/// The first row of each query; two orgs may run the same trace id, so a query is its org and id.
#[cfg(feature = "enterprise")]
fn unique_queries(
    rows: impl Iterator<Item = proto::cluster_rpc::QueryStatus>,
) -> Vec<proto::cluster_rpc::QueryStatus> {
    let mut seen = std::collections::HashSet::new();
    rows.filter(|row| seen.insert((row.org_id.clone(), row.trace_id.clone())))
        .collect()
}

/// A cancel succeeded when any node removed a match; a node error is reported only when none did.
#[cfg(feature = "enterprise")]
fn merge_cancel_outcomes(outcomes: Vec<Result<bool, Error>>) -> Result<bool, Error> {
    let mut first_err = None;
    for outcome in outcomes {
        match outcome {
            Ok(true) => return Ok(true),
            Ok(false) => {}
            Err(e) => {
                first_err.get_or_insert(e);
            }
        }
    }
    first_err.map_or(Ok(false), Err)
}

#[cfg(test)]
#[cfg(feature = "enterprise")]
mod tests {
    use super::*;
    use crate::{LeaderInfo, QueryPhase, QueryRegistration, SEARCH_SERVER};

    #[test]
    fn test_status_keeps_one_row_per_org_and_trace_id() {
        let row = |org: Option<&str>, trace_id: &str, user: &str| proto::cluster_rpc::QueryStatus {
            trace_id: trace_id.to_string(),
            org_id: org.map(str::to_string),
            user_id: Some(user.to_string()),
            ..Default::default()
        };
        let rows = vec![
            row(Some("a"), "t", "first"),
            row(Some("b"), "t", "first"),
            row(Some("a"), "t", "second"),
            row(None, "t", "first"),
            row(Some("a"), "u", "first"),
        ];
        let listed = unique_queries(rows.into_iter())
            .into_iter()
            .map(|row| (row.org_id, row.trace_id, row.user_id.unwrap()))
            .collect::<Vec<_>>();
        let expect = |org: Option<&str>, trace_id: &str| {
            (
                org.map(str::to_string),
                trace_id.to_string(),
                "first".to_string(),
            )
        };
        assert_eq!(
            listed,
            vec![
                expect(Some("a"), "t"),
                expect(Some("b"), "t"),
                expect(None, "t"),
                expect(Some("a"), "u"),
            ]
        );
    }

    #[test]
    fn test_cancel_succeeds_when_any_node_cancelled() {
        let err = || Err(Error::Message("node unreachable".to_string()));
        assert!(merge_cancel_outcomes(vec![Ok(false), Ok(true), Ok(false)]).unwrap());
        assert!(merge_cancel_outcomes(vec![Ok(true)]).unwrap());
        assert!(merge_cancel_outcomes(vec![err(), Ok(true)]).unwrap());
        assert!(merge_cancel_outcomes(vec![Ok(true), err()]).unwrap());
        assert!(!merge_cancel_outcomes(vec![Ok(false), Ok(false)]).unwrap());
        assert!(!merge_cancel_outcomes(vec![]).unwrap());
        assert!(merge_cancel_outcomes(vec![Ok(false), err()]).is_err());
        assert!(merge_cancel_outcomes(vec![err(), err()]).is_err());
    }

    #[tokio::test]
    async fn test_abort_trace_family_reaches_every_child_and_delta() {
        let org = "abort_family_org";
        let family = config::ider::generate_trace_id();
        let other = config::ider::generate_trace_id();
        let leader = |trace_id: &str| {
            SEARCH_SERVER.register_leader(
                org,
                trace_id,
                LeaderInfo {
                    user_id: None,
                    stream_type: "logs",
                    sql: "select 1",
                    start_time: 0,
                    end_time: 0,
                    search_type: Some("public_dashboard".to_string()),
                    search_event_context: None,
                },
            )
        };
        let child = leader(&format!("{family}-0"));
        let sibling = leader(&format!("{family}-1"));
        let delta = leader(&format!("{family}-0-1"));
        let unrelated = leader(&other);
        let receiver = |r: &QueryRegistration, phase| r.tracker().abort_receiver(phase).unwrap();
        let aborts = [
            receiver(&child, QueryPhase::Queued),
            receiver(&sibling, QueryPhase::Running),
            receiver(&delta, QueryPhase::Queued),
        ];
        let mut unrelated_abort = receiver(&unrelated, QueryPhase::Queued);

        abort_trace_family(org, &family).await;

        for abort in aborts {
            tokio::time::timeout(std::time::Duration::from_secs(1), abort)
                .await
                .expect("every family search is aborted")
                .unwrap();
        }
        assert!(unrelated_abort.try_recv().is_err());
        assert!(
            child.tracker().abort_receiver(QueryPhase::Queued).is_err(),
            "a cancelled child cannot start afterwards"
        );
        assert!(
            unrelated
                .tracker()
                .abort_receiver(QueryPhase::Queued)
                .is_ok()
        );
    }
}
