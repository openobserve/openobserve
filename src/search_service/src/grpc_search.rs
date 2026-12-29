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

use std::sync::Arc;

use config::{
    meta::{
        cluster::{Node, Role, RoleGroup},
        search::{self, AgentSearchMode, SearchEventType},
        stream::StreamType,
    },
    utils::json,
};
use infra::{
    client::grpc::make_grpc_search_client,
    cluster,
    errors::{Error, ErrorCodes},
};
use rand::{SeedableRng, rngs::StdRng, seq::IndexedRandom};
use tracing::{Instrument, info_span};

use crate::{
    cluster::span_in_trace,
    input::{CacheMode, SearchInput},
};

/// What a querier hands back.
#[derive(Debug)]
pub enum GrpcOutput {
    /// The querier wrote a search job's result to this path.
    Stored(String),
    /// The result itself; an older querier returns a job's result this way too.
    Inline(Box<search::Response>),
}

impl GrpcOutput {
    /// Only a search job's result is stored, so any other search reads it here.
    pub fn into_response(self) -> Result<search::Response, Error> {
        match self {
            Self::Inline(response) => Ok(*response),
            Self::Stored(path) => Err(Error::ErrorCode(ErrorCodes::ServerInternalError(format!(
                "search result stored at {path}, expected it inline"
            )))),
        }
    }
}

/// Runs the search on the querier its org and SQL hash to, so the leader holding the aggregation
/// cache stays the same across runs. A job or `AgentSearchMode::Partition` runs by partitions.
pub async fn grpc_search(input: SearchInput) -> Result<GrpcOutput, Error> {
    let span = span_in_trace(info_span!("service:search:grpc_search"), &input.trace_id);
    search_on_hashed_querier(input).instrument(span).await
}

pub async fn grpc_search_multi(
    trace_id: &str,
    org_id: &str,
    stream_type: StreamType,
    user_id: Option<String>,
    in_req: &search::MultiStreamRequest,
) -> Result<search::Response, Error> {
    let span = span_in_trace(info_span!("service:search:grpc_search_multi"), trace_id);
    search_multi_on_querier(trace_id, org_id, stream_type, user_id, in_req)
        .instrument(span)
        .await
}

async fn search_on_hashed_querier(input: SearchInput) -> Result<GrpcOutput, Error> {
    let in_req = &input.req;
    let nodes = online_queriers(&input.trace_id).await?;
    // the aggregation cache is per org, so the org spreads shared SQL across queriers
    let key = format!("{}/{}", input.org_id, in_req.query.sql);
    let hashed =
        cluster::get_node_from_consistent_hash(&key, &Role::Querier, Some(RoleGroup::Background))
            .await;
    let node = hashed_node(&nodes, hashed.as_deref());

    let is_job = in_req.search_type == Some(SearchEventType::SearchJob);
    let mut request = search_request(&input)?;
    request.use_partition = !is_job && is_partitioned(in_req);
    // `timeout` bounds each partition of a job; the whole job only ends with its retention
    let timeout = if is_job {
        config::get_config().limit.search_job_retention.max(1) as u64 * 24 * 3600
    } else {
        in_req.timeout as u64
    };

    let response = send_search_request(request, node, timeout).await?;
    grpc_output(response)
}

async fn search_multi_on_querier(
    trace_id: &str,
    org_id: &str,
    stream_type: StreamType,
    user_id: Option<String>,
    in_req: &search::MultiStreamRequest,
) -> Result<search::Response, Error> {
    let nodes = online_queriers(trace_id).await?;

    let mut rng = StdRng::seed_from_u64(rand::random());
    let node = nodes.choose(&mut rng).unwrap().clone();

    // make cluster request
    let node_addr = node.grpc_addr.clone();
    let grpc_span = info_span!(
        "service:search:cluster:grpc_search_multi",
        node_id = node.id,
        node_addr = node_addr.as_str(),
    );

    let trace_id = trace_id.to_string();
    let org_id = org_id.to_string();
    let stream_type = stream_type.as_str();
    let in_req = in_req.clone();
    let task = tokio::task::spawn(
        async move {
            let req = bytes::Bytes::from(json::to_string(&in_req)?).to_vec();
            let mut request = tonic::Request::new(proto::cluster_rpc::SearchRequest {
                trace_id: trace_id.to_string(),
                org_id: org_id.to_string(),
                stream_type: stream_type.to_string(),
                user_id: user_id.clone(),
                request: req,
                raw_streams: Vec::new(),
                use_partition: false,
                // the receiver splits the queries and picks their cache itself
                use_cache: false,
                clear_cache: false,
            });
            let node = Arc::new(node) as _;
            let timeout = in_req.timeout as u64;
            let mut client =
                make_grpc_search_client(&trace_id, &mut request, &node, timeout).await?;
            let response = match client.search_multi(request).await {
                Ok(res) => res.into_inner(),
                Err(err) => {
                    log::error!(
                        "[trace_id: {trace_id}] search->grpc: node: {}, search err: {:?}",
                        node.get_grpc_addr(),
                        err,
                    );
                    let err = ErrorCodes::from_json(err.message())?;
                    return Err(Error::ErrorCode(err));
                }
            };
            Ok(response)
        }
        .instrument(grpc_span),
    );

    let response = task
        .await
        .map_err(|e| Error::ErrorCode(ErrorCodes::ServerInternalError(e.to_string())))??;
    let response = json::from_slice::<search::Response>(&response.response)?;

    Ok(response)
}

fn raw_streams_of(raw_streams: Option<&search::RawStreams>) -> Vec<String> {
    raw_streams
        .map(search::RawStreams::to_vec)
        .unwrap_or_default()
}

/// The hashed querier keeps a query's aggregation cache on one disk; any online one runs it
/// otherwise.
fn hashed_node(nodes: &[Node], hashed: Option<&str>) -> Node {
    if let Some(node) = hashed.and_then(|name| nodes.iter().find(|n| n.name == name)) {
        return node.clone();
    }
    let mut rng = StdRng::seed_from_u64(rand::random());
    nodes.choose(&mut rng).unwrap().clone()
}

fn is_partitioned(in_req: &search::Request) -> bool {
    in_req
        .agent_options
        .as_ref()
        .is_some_and(|o| o.mode == AgentSearchMode::Partition)
}

/// Only code off a querier searches through here, and that is background work.
async fn online_queriers(trace_id: &str) -> Result<Vec<Node>, Error> {
    let mut nodes = cluster::get_cached_online_querier_nodes(Some(RoleGroup::Background))
        .await
        .unwrap_or_default();
    // sort nodes by node_id this will improve hit cache ratio
    nodes.sort_by(|a, b| a.grpc_addr.cmp(&b.grpc_addr));
    nodes.dedup_by(|a, b| a.grpc_addr == b.grpc_addr);
    if nodes.is_empty() {
        log::error!("[trace_id: {trace_id}] search->grpc: no querier node online");
        return Err(Error::ErrorCode(ErrorCodes::ServerInternalError(
            "no querier node online".to_string(),
        )));
    }
    Ok(nodes)
}

fn grpc_output(response: proto::cluster_rpc::SearchResponse) -> Result<GrpcOutput, Error> {
    match response.result_path {
        Some(path) => Ok(GrpcOutput::Stored(path)),
        None => Ok(GrpcOutput::Inline(Box::new(json::from_slice(
            &response.response,
        )?))),
    }
}

fn search_request(input: &SearchInput) -> Result<proto::cluster_rpc::SearchRequest, Error> {
    Ok(proto::cluster_rpc::SearchRequest {
        trace_id: input.trace_id.clone(),
        org_id: input.org_id.clone(),
        stream_type: input.stream_type.as_str().to_string(),
        user_id: input.user_id.clone(),
        request: json::to_vec(&input.req)?,
        raw_streams: raw_streams_of(input.raw_streams.as_ref()),
        use_partition: false,
        use_cache: input.cache == CacheMode::Use,
        clear_cache: input.cache == CacheMode::Refresh,
    })
}

async fn send_search_request(
    request: proto::cluster_rpc::SearchRequest,
    node: Node,
    timeout: u64,
) -> Result<proto::cluster_rpc::SearchResponse, Error> {
    let node_addr = node.grpc_addr.clone();
    let grpc_span = info_span!(
        "service:search:cluster:grpc_search",
        node_id = node.id,
        node_addr = node_addr.as_str(),
    );

    let trace_id = request.trace_id.clone();
    // The caller owns the RPC so cancelling a usage check also cancels its search.
    async move {
        let mut request = tonic::Request::new(request);
        let node = Arc::new(node) as _;
        let mut client = make_grpc_search_client(&trace_id, &mut request, &node, timeout).await?;
        let response = match client.search(request).await {
            Ok(res) => res.into_inner(),
            Err(err) => {
                log::error!(
                    "[trace_id: {trace_id}] search->grpc: node: {}, search err: {:?}",
                    node.get_grpc_addr(),
                    err
                );
                let err = ErrorCodes::from_json(err.message())?;
                return Err(Error::ErrorCode(err));
            }
        };
        Ok(response)
    }
    .instrument(grpc_span)
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn node(name: &str) -> Node {
        Node {
            name: name.to_string(),
            ..Default::default()
        }
    }

    #[test]
    fn a_search_reads_its_result_path_or_the_inline_result() {
        let stored = proto::cluster_rpc::SearchResponse {
            result_path: Some("result/x/final.result.json".into()),
            ..Default::default()
        };
        assert!(
            matches!(grpc_output(stored), Ok(GrpcOutput::Stored(p)) if p == "result/x/final.result.json")
        );

        let inline = proto::cluster_rpc::SearchResponse {
            response: json::to_vec(&search::Response::default()).unwrap(),
            ..Default::default()
        };
        assert!(matches!(grpc_output(inline), Ok(GrpcOutput::Inline(_))));
    }

    #[test]
    fn a_search_runs_on_its_hashed_querier_while_it_is_online() {
        let nodes = vec![node("q1"), node("q2"), node("q3")];
        for _ in 0..20 {
            assert_eq!(hashed_node(&nodes, Some("q2")).name, "q2");
        }
    }

    #[test]
    fn a_search_falls_back_to_an_online_querier_when_its_hashed_one_is_gone() {
        let nodes = vec![node("q1"), node("q3")];
        for hashed in [Some("q2"), None] {
            let picked = hashed_node(&nodes, hashed).name;
            assert!(picked == "q1" || picked == "q3", "picked {picked}");
        }
    }

    #[test]
    fn only_a_stored_result_fails_to_read_as_a_response() {
        let inline = GrpcOutput::Inline(Box::default());
        assert!(inline.into_response().is_ok());
        assert!(GrpcOutput::Stored("p".into()).into_response().is_err());
    }

    #[test]
    fn the_partition_mode_runs_a_search_by_partitions() {
        let mut req = search::Request::default();
        assert!(!is_partitioned(&req));

        req.agent_options = Some(search::AgentOptions {
            mode: AgentSearchMode::Partition,
            ..Default::default()
        });
        assert!(is_partitioned(&req));
    }
}
