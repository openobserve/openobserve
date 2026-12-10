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
    match delete_cache(&path, delete_ts).await {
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

/// Deletes the result and aggregation cache files under `path` on this node; a positive
/// `delete_ts` keeps the files starting after it.
#[tracing::instrument]
pub async fn delete_cache(path: &str, delete_ts: i64) -> std::io::Result<bool> {
    let results = disk::scan_keys(&format!("results/{path}"), "json").await;
    let aggs = disk::scan_keys(&format!("{STREAMING_AGGS_CACHE_DIR}/{path}"), "arrow").await;

    for file_key in results.into_iter().chain(aggs) {
        if !should_delete_cache_file(&file_key, delete_ts) {
            continue;
        }
        if let Err(e) = disk::remove(&file_key).await {
            log::error!("Error deleting cache: {:?}", e);
            return Err(std::io::Error::other("Error deleting cache"));
        }
    }

    Ok(true)
}

fn parse_cache_file_start(file_path: &str) -> Option<i64> {
    let file_name = file_path.split('/').next_back()?;
    let (start, rest) = file_name.split_once('_')?;
    // The end follows the start, so a name without one is not a cache cell.
    rest.split(['_', '.']).next()?.parse::<i64>().ok()?;
    start.parse().ok()
}

fn should_delete_cache_file(file_path: &str, delete_ts: i64) -> bool {
    parse_cache_file_start(file_path).is_some_and(|start| delete_ts <= 0 || start <= delete_ts)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_cache_file_start() {
        assert_eq!(parse_cache_file_start("cache/1000_2000.json"), Some(1000));
        assert_eq!(
            parse_cache_file_start("cache/1000_2000_0_1.json"),
            Some(1000)
        );
        assert_eq!(parse_cache_file_start("cache/1000_2000"), Some(1000));
        assert_eq!(parse_cache_file_start("cache/abc_def.json"), None);
        assert_eq!(parse_cache_file_start("cache/1000.json"), None);
    }

    #[test]
    fn test_should_delete_cache_file_delete_all() {
        assert!(should_delete_cache_file("path/1000_2000.json", 0));
        assert!(!should_delete_cache_file("path/no_timestamps_here.json", 0));
    }

    #[test]
    fn test_should_delete_cache_file_threshold() {
        assert!(should_delete_cache_file("path/1000_2000.json", 1500));
        assert!(!should_delete_cache_file("path/2000_3000.json", 1500));
    }
}
