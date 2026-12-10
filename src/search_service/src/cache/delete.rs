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

//! Deletes cached results and aggregation cells, on this node or on every querier.

use ::search::datafusion::physical_plan::streaming_aggs_exec::files::STREAMING_AGGS_CACHE_DIR;
use config::{cluster::LOCAL_NODE, meta::cluster::get_internal_grpc_token};
use infra::{
    cache::file_data::disk,
    client::grpc::get_cached_channel,
    cluster,
    errors::{Error, ErrorCodes},
};
use proto::cluster_rpc;
use tonic::{Request, codec::CompressionEncoding, metadata::MetadataValue};
use tracing::{Instrument, info_span};

enum DeletionCriteria {
    TimeRange(i64, i64),
    ThresholdTimestamp(i64),
    DeleteAll,
}

/// Deletes the cache under `path` on every querier, this node included; `false` if any failed.
pub async fn delete_cached_results(path: String, delete_ts: i64) -> bool {
    let trace_id = path.clone();
    let mut delete_response = true;
    // get nodes from cluster
    let mut nodes = match cluster::get_cached_online_querier_nodes(None).await {
        Some(nodes) => nodes,
        None => {
            log::error!("[trace_id {trace_id}] delete_cached_results: no querier node online");
            return false;
        }
    };
    nodes.sort_by(|a, b| a.grpc_addr.cmp(&b.grpc_addr));
    nodes.dedup_by(|a, b| a.grpc_addr == b.grpc_addr);

    nodes.sort_by_key(|x| x.id);

    let local_node = cluster::get_node_by_uuid(LOCAL_NODE.uuid.as_str()).await;
    nodes.retain(|node| node.is_querier() && !node.uuid.eq(LOCAL_NODE.uuid.as_str()));

    let querier_num = nodes.len();
    if querier_num == 0 && local_node.is_none() {
        log::error!("no querier node online");
        return false;
    };

    let mut tasks = Vec::new();

    for node in nodes {
        let cfg = config::get_config();
        let node_addr = node.grpc_addr.clone();

        let grpc_span = info_span!(
            "service:search:cache:delete_cached_results",
            node_id = node.id,
            node_addr = node_addr.as_str(),
        );

        let trace_id = trace_id.clone();
        let local_path = path.clone();
        let task = tokio::task::spawn(
            async move {
                let req = cluster_rpc::DeleteResultCacheRequest {
                   path: local_path.clone(),
                   ts: delete_ts,
                };

                let request = tonic::Request::new(req);

                log::info!(
                    "[trace_id {trace_id}] delete_cached_results->grpc: request node: {}",
                    node_addr
                );

                let token: MetadataValue<_> = get_internal_grpc_token()
                    .parse()
                    .map_err(|_| Error::Message("invalid token".to_string()))?;
                let channel = get_cached_channel(&node_addr).await.map_err(|err| {
                    log::error!(
                        "[trace_id {trace_id}] delete_cached_results->grpc: node: {}, connect err: {:?}",
                        node.grpc_addr,
                        err
                    );
                    Error::ErrorCode(ErrorCodes::ServerInternalError("connect search node error".to_string()))
                })?;
                let mut client =
                    cluster_rpc::query_cache_client::QueryCacheClient::with_interceptor(
                        channel,
                        move |mut req: Request<()>| {
                            req.metadata_mut().insert("authorization", token.clone());

                            Ok(req)
                        },
                    );
                client = client
                    .send_compressed(CompressionEncoding::Gzip)
                    .accept_compressed(CompressionEncoding::Gzip)
                    .max_decoding_message_size(cfg.grpc.max_message_size * 1024 * 1024)
                    .max_encoding_message_size(cfg.grpc.max_message_size * 1024 * 1024);
                let response = match client.delete_result_cache(request).await {
                    Ok(res) => res.into_inner(),
                    Err(err) => {
                        log::error!(
                            "[trace_id {trace_id}] delete_cached_results->grpc: node: {}, get_cached_results err: {:?}",
                            node.grpc_addr,
                            err
                        );
                        let err = ErrorCodes::from_json(err.message())?;
                        return Err(Error::ErrorCode(err));
                    }
                };

                Ok((node.clone(), response))
            }
            .instrument(grpc_span),
        );
        tasks.push(task);
    }
    match delete_cache(&path, delete_ts, None, None).await {
        Ok(_) => {
            log::info!(
                "[trace_id {trace_id}] delete_cached_results->grpc: local node delete success"
            );
        }
        Err(e) => {
            delete_response = false;
            log::error!(
                "[trace_id {trace_id}] delete_cached_results->grpc: local node delete error: {e}"
            );
        }
    };

    for task in tasks {
        match task.await {
            Ok(res) => match res {
                Ok((node, node_res)) => match node_res.deleted {
                    true => {
                        log::debug!(
                            "[trace_id {trace_id}] delete_cached_results->grpc: node: {}, delete success",
                            node.grpc_addr
                        );
                    }
                    false => {
                        delete_response = false;
                        log::error!(
                            "[trace_id {trace_id}] delete_cached_results->grpc: node delete error: node: {}",
                            node.grpc_addr
                        );
                    }
                },
                Err(err) => {
                    delete_response = false;
                    log::error!(
                        "[trace_id {trace_id}] delete_cached_results->grpc: node delete error: {err}"
                    );
                }
            },
            Err(e) => {
                delete_response = false;
                log::error!(
                    "[trace_id {trace_id}] delete_cached_results-> grpc: node delete error: {e}"
                );
            }
        }
    }
    delete_response
}

#[tracing::instrument]
pub async fn delete_cache(
    path: &str,
    delete_ts: i64,
    clean_start_ts: Option<i64>,
    clean_end_ts: Option<i64>,
) -> std::io::Result<bool> {
    // Part 1: delete the results cache
    let files = disk::scan_keys(&format!("results/{path}"), "json").await;

    let criteria = match (clean_start_ts, clean_end_ts, delete_ts) {
        // First check for time range
        (Some(start), Some(end), _) => DeletionCriteria::TimeRange(start, end),
        // Second check for threshold timestamp
        (_, _, ts) if ts > 0 => DeletionCriteria::ThresholdTimestamp(ts),
        // Last check for delete all
        _ => DeletionCriteria::DeleteAll,
    };

    for file_key in files {
        if !should_delete_cache_file(&file_key, &criteria) {
            continue;
        }
        if let Err(e) = disk::remove(&file_key).await {
            log::error!("Error deleting cache: {:?}", e);
            return Err(std::io::Error::other("Error deleting cache"));
        }
    }

    // Part 2: delete the aggregation cache
    let aggs_files = disk::scan_keys(&format!("{STREAMING_AGGS_CACHE_DIR}/{path}"), "arrow").await;

    for file_key in aggs_files {
        if !should_delete_cache_file(&file_key, &criteria) {
            continue;
        }
        if let Err(e) = disk::remove(&file_key).await {
            log::error!("Error deleting cache: {:?}", e);
            return Err(std::io::Error::other("Error deleting cache"));
        }
    }

    Ok(true)
}

fn parse_cache_file_timestamps(file_path: &str) -> Option<(i64, i64)> {
    let file_name = file_path.split('/').next_back()?;
    // Remove file extension (e.g., .json, .arrow) before parsing
    let file_name_without_ext = file_name.split('.').next()?;

    let parts: Vec<&str> = file_name_without_ext.split('_').collect();
    if parts.len() >= 2
        && let (Ok(start_ts), Ok(end_ts)) = (parts[0].parse::<i64>(), parts[1].parse::<i64>())
    {
        return Some((start_ts, end_ts));
    }
    None
}

fn time_ranges_overlap(start1: i64, end1: i64, start2: i64, end2: i64) -> bool {
    // Check if file data range overlaps with clean range
    // File overlaps if: file_start < clean_end AND file_end > clean_start
    // NOTE: Partial overlap is considered an overlap
    start1 < end2 && end1 > start2
}

fn should_delete_cache_file(file_path: &str, criteria: &DeletionCriteria) -> bool {
    let Some((file_start_ts, file_end_ts)) = parse_cache_file_timestamps(file_path) else {
        return false;
    };

    match criteria {
        // First check for time range overlapping files
        DeletionCriteria::TimeRange(clean_start, clean_end) => {
            time_ranges_overlap(file_start_ts, file_end_ts, *clean_start, *clean_end)
        }
        // Second check for threshold timestamp
        // Only delete if start_time <= delete_ts (keep cache from delete_ts onwards)
        DeletionCriteria::ThresholdTimestamp(delete_ts) => file_start_ts <= *delete_ts,
        // Last check for delete all
        DeletionCriteria::DeleteAll => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_cache_file_timestamps_valid() {
        let (start, end) = parse_cache_file_timestamps("cache/1000_2000.json").unwrap();
        assert_eq!(start, 1000);
        assert_eq!(end, 2000);
    }

    #[test]
    fn test_parse_cache_file_timestamps_no_extension() {
        let result = parse_cache_file_timestamps("cache/1000_2000");
        assert!(result.is_some());
        let (start, end) = result.unwrap();
        assert_eq!(start, 1000);
        assert_eq!(end, 2000);
    }

    #[test]
    fn test_parse_cache_file_timestamps_invalid_returns_none() {
        assert!(parse_cache_file_timestamps("cache/abc_def.json").is_none());
    }

    #[test]
    fn test_time_ranges_overlap_overlapping() {
        assert!(time_ranges_overlap(100, 300, 200, 400));
    }

    #[test]
    fn test_time_ranges_overlap_non_overlapping() {
        assert!(!time_ranges_overlap(100, 200, 300, 400));
    }

    #[test]
    fn test_time_ranges_overlap_adjacent_no_overlap() {
        assert!(!time_ranges_overlap(100, 200, 200, 300));
    }

    #[test]
    fn test_should_delete_cache_file_delete_all() {
        let criteria = DeletionCriteria::DeleteAll;
        assert!(should_delete_cache_file("path/1000_2000.json", &criteria));
    }

    #[test]
    fn test_should_delete_cache_file_invalid_path_returns_false() {
        let criteria = DeletionCriteria::DeleteAll;
        assert!(!should_delete_cache_file(
            "path/no_timestamps_here.json",
            &criteria
        ));
    }

    #[test]
    fn test_should_delete_cache_file_threshold() {
        let criteria = DeletionCriteria::ThresholdTimestamp(1500);
        // start_ts=1000 <= 1500 → delete
        assert!(should_delete_cache_file("path/1000_2000.json", &criteria));
        // start_ts=2000 > 1500 → keep
        assert!(!should_delete_cache_file("path/2000_3000.json", &criteria));
    }
}
