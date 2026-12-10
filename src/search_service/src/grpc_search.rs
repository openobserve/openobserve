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
        search,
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

/// What a querier hands back for a search job.
#[derive(Debug)]
pub enum JobOutput {
    /// The querier wrote the result to this path.
    Stored(String),
    /// An older querier returns the result inline.
    Inline(Box<search::Response>),
}

#[tracing::instrument(name = "service:search:grpc_search", skip_all)]
pub async fn grpc_search(
    trace_id: &str,
    org_id: &str,
    stream_type: StreamType,
    user_id: Option<String>,
    in_req: &search::Request,
    role_group: Option<RoleGroup>,
) -> Result<search::Response, Error> {
    let nodes = online_queriers(trace_id, role_group).await?;
    let mut rng = StdRng::seed_from_u64(rand::random());
    let node = nodes.choose(&mut rng).unwrap().clone();
    let timeout = in_req.timeout as u64;
    search_on_node(
        trace_id,
        org_id,
        stream_type,
        user_id,
        in_req,
        node,
        timeout,
    )
    .await
}

/// Runs a search job on the Background querier its org and SQL hash to, so the leader holding
/// the aggregation cache on its disk stays the same across runs.
#[tracing::instrument(name = "service:search:grpc_search_job", skip_all)]
pub async fn grpc_search_job(
    trace_id: &str,
    org_id: &str,
    stream_type: StreamType,
    user_id: Option<String>,
    in_req: &search::Request,
) -> Result<JobOutput, Error> {
    let group = Some(RoleGroup::Background);
    let nodes = online_queriers(trace_id, group).await?;
    // the aggregation cache is per org, so the org spreads shared SQL across queriers
    let key = format!("{org_id}/{}", in_req.query.sql);
    let hashed = cluster::get_node_from_consistent_hash(&key, &Role::Querier, group).await;
    let node = job_node(&nodes, hashed.as_deref());
    // `timeout` bounds each partition; the whole job only ends with its retention
    let timeout = config::get_config().limit.search_job_retention.max(1) as u64 * 24 * 3600;
    let response = send_search(
        trace_id,
        org_id,
        stream_type,
        user_id,
        in_req,
        node,
        timeout,
    )
    .await?;
    job_output(response)
}

/// Runs the partitioned search with a random Background querier as its leader, so the
/// aggregation cache of its plan lives there; `timeout` bounds the whole search.
#[tracing::instrument(name = "service:search:grpc_search_partitioned", skip_all)]
pub async fn grpc_search_partitioned(
    trace_id: &str,
    org_id: &str,
    stream_type: StreamType,
    in_req: &search::Request,
    timeout: u64,
) -> Result<search::Response, Error> {
    let nodes = online_queriers(trace_id, Some(RoleGroup::Background)).await?;
    let mut rng = StdRng::seed_from_u64(rand::random());
    let node = nodes.choose(&mut rng).unwrap().clone();
    let mut request = search_request(trace_id, org_id, stream_type, None, in_req)?;
    request.use_partition = true;
    let response = send_search_request(request, node, timeout).await?;
    Ok(json::from_slice::<search::Response>(&response.response)?)
}

#[tracing::instrument(name = "service:search:grpc_search_multi", skip_all)]
pub async fn grpc_search_multi(
    trace_id: &str,
    org_id: &str,
    stream_type: StreamType,
    user_id: Option<String>,
    in_req: &search::MultiStreamRequest,
    role_group: Option<RoleGroup>,
) -> Result<search::Response, Error> {
    let mut nodes = cluster::get_cached_online_querier_nodes(role_group)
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

/// The hashed querier keeps a job's aggregation cache on one disk; any online one runs it
/// otherwise.
fn job_node(nodes: &[Node], hashed: Option<&str>) -> Node {
    if let Some(node) = hashed.and_then(|name| nodes.iter().find(|n| n.name == name)) {
        return node.clone();
    }
    let mut rng = StdRng::seed_from_u64(rand::random());
    nodes.choose(&mut rng).unwrap().clone()
}

async fn online_queriers(
    trace_id: &str,
    role_group: Option<RoleGroup>,
) -> Result<Vec<Node>, Error> {
    let mut nodes = cluster::get_cached_online_querier_nodes(role_group)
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

async fn search_on_node(
    trace_id: &str,
    org_id: &str,
    stream_type: StreamType,
    user_id: Option<String>,
    in_req: &search::Request,
    node: Node,
    timeout: u64,
) -> Result<search::Response, Error> {
    let response = send_search(
        trace_id,
        org_id,
        stream_type,
        user_id,
        in_req,
        node,
        timeout,
    )
    .await?;
    Ok(json::from_slice::<search::Response>(&response.response)?)
}

fn job_output(response: proto::cluster_rpc::SearchResponse) -> Result<JobOutput, Error> {
    match response.result_path {
        Some(path) => Ok(JobOutput::Stored(path)),
        None => Ok(JobOutput::Inline(Box::new(json::from_slice(
            &response.response,
        )?))),
    }
}

async fn send_search(
    trace_id: &str,
    org_id: &str,
    stream_type: StreamType,
    user_id: Option<String>,
    in_req: &search::Request,
    node: Node,
    timeout: u64,
) -> Result<proto::cluster_rpc::SearchResponse, Error> {
    let request = search_request(trace_id, org_id, stream_type, user_id, in_req)?;
    send_search_request(request, node, timeout).await
}

fn search_request(
    trace_id: &str,
    org_id: &str,
    stream_type: StreamType,
    user_id: Option<String>,
    in_req: &search::Request,
) -> Result<proto::cluster_rpc::SearchRequest, Error> {
    Ok(proto::cluster_rpc::SearchRequest {
        trace_id: trace_id.to_string(),
        org_id: org_id.to_string(),
        stream_type: stream_type.as_str().to_string(),
        user_id,
        request: json::to_vec(in_req)?,
        raw_streams: raw_streams_of(in_req.raw_streams.as_ref()),
        use_partition: false,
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
    fn a_job_reads_its_result_path_or_the_inline_result() {
        let stored = proto::cluster_rpc::SearchResponse {
            result_path: Some("result/x/final.result.json".into()),
            ..Default::default()
        };
        assert!(
            matches!(job_output(stored), Ok(JobOutput::Stored(p)) if p == "result/x/final.result.json")
        );

        let inline = proto::cluster_rpc::SearchResponse {
            response: json::to_vec(&search::Response::default()).unwrap(),
            ..Default::default()
        };
        assert!(matches!(job_output(inline), Ok(JobOutput::Inline(_))));
    }

    #[test]
    fn a_job_runs_on_its_hashed_querier_while_it_is_online() {
        let nodes = vec![node("q1"), node("q2"), node("q3")];
        for _ in 0..20 {
            assert_eq!(job_node(&nodes, Some("q2")).name, "q2");
        }
    }

    #[test]
    fn a_job_falls_back_to_an_online_querier_when_its_hashed_one_is_gone() {
        let nodes = vec![node("q1"), node("q3")];
        for hashed in [Some("q2"), None] {
            let picked = job_node(&nodes, hashed).name;
            assert!(picked == "q1" || picked == "q3", "picked {picked}");
        }
    }
}
