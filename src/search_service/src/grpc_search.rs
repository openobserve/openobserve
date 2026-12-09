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
    client::grpc::{make_grpc_search_client, make_grpc_search_client_with_limit},
    cluster,
    errors::{Error, ErrorCodes},
};
use rand::{SeedableRng, rngs::StdRng, seq::IndexedRandom};
use tracing::{Instrument, info_span};

use crate::server_internal_error;

/// What a querier hands back for a search job.
#[derive(Debug)]
pub enum JobOutput {
    /// The querier wrote the result to this path.
    Stored(String),
    /// An older querier returns the result inline.
    Inline(Box<search::Response>),
}

/// What a querier hands back for a folded partitioned search.
#[derive(Debug)]
pub enum Folded {
    Reply(Box<search::Response>),
    /// The querier ran the search, but the reply does not fit in one gRPC message.
    TooLarge,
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

/// Runs the partitioned search with a random querier of `role_group` as its leader and returns
/// the folded response; `deadline_secs` bounds the call and `in_req.timeout` each partition.
#[tracing::instrument(name = "service:search:grpc_search_folded", skip_all)]
pub async fn grpc_search_folded(
    trace_id: &str,
    org_id: &str,
    stream_type: StreamType,
    in_req: &search::Request,
    role_group: Option<RoleGroup>,
    deadline_secs: u64,
) -> Result<Folded, Error> {
    let nodes = online_queriers(trace_id, role_group).await?;
    let mut rng = StdRng::seed_from_u64(rand::random());
    let node = nodes.choose(&mut rng).unwrap().clone();
    // one snapshot, so the server never sends more than this client decodes
    let max_message_bytes = config::grpc_limits::grpc_max_message_bytes();
    let mut request = search_request(trace_id, org_id, stream_type, None, in_req)?;
    request.fold_partitions = true;
    request.max_reply_bytes = max_message_bytes as u64;
    let response = send_search_request(request, node, deadline_secs, max_message_bytes).await?;
    folded_output(response)
}

/// The folded search of a scheduled caller on a Background querier; `None` means the caller runs
/// it locally: the kill switch is off, the page is over the row cap, or the reply did not fit.
pub async fn fold_on_querier(
    trace_id: &str,
    org_id: &str,
    stream_type: StreamType,
    in_req: &search::Request,
    deadline_secs: u64,
) -> Result<Option<search::Response>, Error> {
    if !folds_on_querier(
        config::get_config().limit.anomaly_search_on_querier,
        in_req.query.size,
        folded_row_cap(),
    ) {
        return Ok(None);
    }
    let group = Some(RoleGroup::Background);
    match grpc_search_folded(trace_id, org_id, stream_type, in_req, group, deadline_secs).await? {
        Folded::Reply(response) => Ok(Some(*response)),
        Folded::TooLarge => {
            log::warn!(
                "[trace_id {trace_id}] folded search reply does not fit one gRPC message, searching locally"
            );
            Ok(None)
        }
    }
}

/// Rows above which a folded reply is unlikely to fit; an optimization, not a guarantee.
pub fn folded_row_cap() -> i64 {
    (config::grpc_limits::grpc_max_message_bytes() / 512) as i64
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
        return Err(server_internal_error("no querier node online"));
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
                ..Default::default()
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

fn folds_on_querier(enabled: bool, size: i64, row_cap: i64) -> bool {
    enabled && size <= row_cap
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
        return Err(server_internal_error("no querier node online"));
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
    let max_message_bytes = config::grpc_limits::grpc_max_message_bytes();
    send_search_request(request, node, timeout, max_message_bytes).await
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
        fold_partitions: false,
        max_reply_bytes: 0,
    })
}

/// The caller owns the RPC, so dropping it also cancels the search.
async fn send_search_request(
    request: proto::cluster_rpc::SearchRequest,
    node: Node,
    timeout: u64,
    max_message_bytes: usize,
) -> Result<proto::cluster_rpc::SearchResponse, Error> {
    let node_addr = node.grpc_addr.clone();
    let grpc_span = info_span!(
        "service:search:cluster:grpc_search",
        node_id = node.id,
        node_addr = node_addr.as_str(),
    );
    let trace_id = request.trace_id.clone();
    async move {
        let mut request = tonic::Request::new(request);
        let node = Arc::new(node) as _;
        let mut client = make_grpc_search_client_with_limit(
            &trace_id,
            &mut request,
            &node,
            timeout,
            max_message_bytes,
        )
        .await?;
        match client.search(request).await {
            Ok(res) => Ok(res.into_inner()),
            Err(err) => {
                log::error!(
                    "[trace_id: {trace_id}] search->grpc: node: {}, search err: {:?}",
                    node.get_grpc_addr(),
                    err
                );
                Err(Error::ErrorCode(ErrorCodes::from_json(err.message())?))
            }
        }
    }
    .instrument(grpc_span)
    .await
}

fn folded_output(response: proto::cluster_rpc::SearchResponse) -> Result<Folded, Error> {
    if response.reply_too_large {
        return Ok(Folded::TooLarge);
    }
    Ok(Folded::Reply(Box::new(json::from_slice(
        &response.response,
    )?)))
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
    fn the_kill_switch_and_the_row_cap_send_the_search_local() {
        assert!(folds_on_querier(true, 100, 100));
        assert!(!folds_on_querier(true, 101, 100));
        assert!(!folds_on_querier(false, 1, 100));
        assert_eq!(folded_row_cap(), (32 * 1024 * 1024 / 512) as i64);
    }

    #[test]
    fn a_folded_reply_reads_its_body_or_the_too_large_flag() {
        let too_large = proto::cluster_rpc::SearchResponse {
            reply_too_large: true,
            ..Default::default()
        };
        assert!(matches!(folded_output(too_large), Ok(Folded::TooLarge)));
        let reply = proto::cluster_rpc::SearchResponse {
            response: json::to_vec(&search::Response::default()).unwrap(),
            ..Default::default()
        };
        assert!(matches!(folded_output(reply), Ok(Folded::Reply(_))));
    }

    mod over_grpc {
        use std::time::Duration;

        use proto::cluster_rpc::{search_server::Search, *};
        use tonic::{Request, Response, Status, codec::CompressionEncoding};

        use super::*;

        const MIB: usize = 1024 * 1024;

        #[derive(Clone)]
        enum Reply {
            /// A response whose JSON body is this many bytes.
            Body(usize),
            Fail(Arc<dyn Fn() -> Error + Send + Sync>),
            Sleep(Duration),
        }

        /// A querier whose folded branch answers with a fixed reply under a fixed codec limit.
        #[derive(Clone)]
        struct FakeQuerier {
            server_max: usize,
            reply: Reply,
        }

        #[tonic::async_trait]
        impl Search for FakeQuerier {
            async fn search(
                &self,
                req: Request<SearchRequest>,
            ) -> Result<Response<SearchResponse>, Status> {
                let req = req.into_inner();
                assert!(req.fold_partitions);
                let body = match &self.reply {
                    Reply::Body(bytes) => json::to_vec(&response_of(*bytes)).unwrap(),
                    Reply::Fail(err) => {
                        return Err(crate::grpc_server::folded_error_status(&err()));
                    }
                    Reply::Sleep(wait) => {
                        tokio::time::sleep(*wait).await;
                        Vec::new()
                    }
                };
                let limit =
                    config::grpc_limits::folded_reply_limit(self.server_max, req.max_reply_bytes);
                Ok(Response::new(crate::grpc_server::folded_response(
                    req.trace_id,
                    body,
                    limit,
                )))
            }

            async fn search_multi(
                &self,
                _: Request<SearchRequest>,
            ) -> Result<Response<SearchResponse>, Status> {
                Err(Status::unimplemented(""))
            }

            async fn query_status(
                &self,
                _: Request<QueryStatusRequest>,
            ) -> Result<Response<QueryStatusResponse>, Status> {
                Err(Status::unimplemented(""))
            }

            async fn cancel_query(
                &self,
                _: Request<CancelQueryRequest>,
            ) -> Result<Response<CancelQueryResponse>, Status> {
                Err(Status::unimplemented(""))
            }

            async fn cluster_cancel_query(
                &self,
                _: Request<CancelQueryRequest>,
            ) -> Result<Response<CancelQueryResponse>, Status> {
                Err(Status::unimplemented(""))
            }

            async fn get_result(
                &self,
                _: Request<GetResultRequest>,
            ) -> Result<Response<GetResultResponse>, Status> {
                Err(Status::unimplemented(""))
            }

            async fn delete_result(
                &self,
                _: Request<DeleteResultRequest>,
            ) -> Result<Response<DeleteResultResponse>, Status> {
                Err(Status::unimplemented(""))
            }

            async fn get_table(
                &self,
                _: Request<GetTableRequest>,
            ) -> Result<Response<GetTableResponse>, Status> {
                Err(Status::unimplemented(""))
            }

            async fn get_sourcemap_file(
                &self,
                _: Request<GetSourcemapFileRequest>,
            ) -> Result<Response<GetSourcemapFileResponse>, Status> {
                Err(Status::unimplemented(""))
            }

            async fn try_acquire(
                &self,
                _: Request<TryAcquireRequest>,
            ) -> Result<Response<TryAcquireResponse>, Status> {
                Err(Status::unimplemented(""))
            }

            async fn start_query(
                &self,
                _: Request<StartQueryRequest>,
            ) -> Result<Response<StartQueryResponse>, Status> {
                Err(Status::unimplemented(""))
            }

            async fn release_query(
                &self,
                _: Request<ReleaseQueryRequest>,
            ) -> Result<Response<ReleaseQueryResponse>, Status> {
                Err(Status::unimplemented(""))
            }

            async fn get_license_usage_info(
                &self,
                _: Request<GetLicenseUsageRequest>,
            ) -> Result<Response<GetLicenseUsageResponse>, Status> {
                Err(Status::unimplemented(""))
            }

            async fn get_workflow_inputs(
                &self,
                _: Request<GetWorkflowInputsRequest>,
            ) -> Result<Response<GetWorkflowInputsResponse>, Status> {
                Err(Status::unimplemented(""))
            }
        }

        /// Hits of random base64-like text, which gzip shrinks the least among JSON results.
        fn response_of(bytes: usize) -> search::Response {
            use rand::{RngExt, distr::Alphanumeric};
            let empty = json::to_vec(&search::Response {
                hits: vec![json::json!({ "v": "" })],
                ..Default::default()
            })
            .unwrap()
            .len();
            let text: String = StdRng::seed_from_u64(7)
                .sample_iter(&Alphanumeric)
                .take(bytes - empty)
                .map(char::from)
                .collect();
            let res = search::Response {
                hits: vec![json::json!({ "v": text })],
                ..Default::default()
            };
            assert_eq!(json::to_vec(&res).unwrap().len(), bytes);
            res
        }

        /// Serves `querier` on a free local port with the real gzip codec and its codec limit.
        async fn serve(querier: FakeQuerier) -> Node {
            // the client sends the internal token, which a unit test process does not set up
            if config::get_config().grpc.internal_grpc_token.is_empty() {
                config::cache_stored_grpc_token("fold-test-token");
            }
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let max = querier.server_max;
            let svc = search_server::SearchServer::new(querier)
                .send_compressed(CompressionEncoding::Gzip)
                .accept_compressed(CompressionEncoding::Gzip)
                .max_decoding_message_size(max)
                .max_encoding_message_size(max);
            tokio::spawn(
                tonic::transport::Server::builder()
                    .add_service(svc)
                    .serve_with_incoming(tonic::transport::server::TcpIncoming::from(listener)),
            );
            Node {
                name: "fake-querier".to_string(),
                grpc_addr: format!("http://{addr}"),
                ..Default::default()
            }
        }

        async fn fold(
            querier: FakeQuerier,
            client_max: usize,
            deadline: u64,
        ) -> Result<Folded, Error> {
            let node = serve(querier).await;
            let in_req = search::Request::default();
            let mut request = search_request("t-fold", "org", StreamType::Logs, None, &in_req)?;
            request.fold_partitions = true;
            request.max_reply_bytes = client_max as u64;
            folded_output(send_search_request(request, node, deadline, client_max).await?)
        }

        fn body(server_max: usize, bytes: usize) -> FakeQuerier {
            FakeQuerier {
                server_max,
                reply: Reply::Body(bytes),
            }
        }

        #[tokio::test]
        async fn a_reply_just_below_the_limit_crosses_the_gzip_codec() {
            let bytes = config::grpc_limits::folded_reply_limit(2 * MIB, 2 * MIB as u64) - 1;
            match fold(body(2 * MIB, bytes), 2 * MIB, 30).await {
                Ok(Folded::Reply(res)) => assert_eq!(res.hits, response_of(bytes).hits),
                other => panic!("expected the reply inline, got {other:?}"),
            }
        }

        #[tokio::test]
        async fn a_client_limit_below_the_server_limit_gets_too_large_not_a_codec_error() {
            let res = fold(body(2 * MIB, 3 * MIB / 2), MIB, 30).await;
            assert!(matches!(res, Ok(Folded::TooLarge)), "{res:?}");
        }

        #[tokio::test]
        async fn a_server_limit_below_the_client_limit_gets_too_large_not_a_codec_error() {
            let res = fold(body(MIB, 3 * MIB / 2), 2 * MIB, 30).await;
            assert!(matches!(res, Ok(Folded::TooLarge)), "{res:?}");
        }

        async fn round_trip(err: impl Fn() -> Error + Send + Sync + 'static) -> ErrorCodes {
            let querier = FakeQuerier {
                server_max: MIB,
                reply: Reply::Fail(Arc::new(err)),
            };
            match fold(querier, MIB, 30).await {
                Err(Error::ErrorCode(code)) => code,
                other => panic!("expected an error code, got {other:?}"),
            }
        }

        #[tokio::test]
        async fn a_folded_error_decodes_to_the_code_the_querier_raised() {
            let codes = [
                ErrorCodes::SearchStreamNotFound("missing".into()),
                ErrorCodes::SearchSQLNotValid("bad sql".into()),
                ErrorCodes::SearchCancelQuery("cancelled".into()),
                ErrorCodes::SearchTimeout("slow".into()),
                ErrorCodes::ServiceUnavailable("full".into()),
            ];
            for code in codes {
                let raised = code.clone();
                let got = round_trip(move || Error::ErrorCode(raised.clone())).await;
                assert_eq!(got.to_json(), code.to_json());
            }
            let got = round_trip(|| Error::ResourceError("full".into())).await;
            assert!(matches!(got, ErrorCodes::ServiceUnavailable(r) if r == "full"));
            let got = round_trip(|| Error::Message("node slot wait timed out".into())).await;
            assert!(matches!(got, ErrorCodes::ServerInternalError(_)), "{got:?}");
        }

        #[tokio::test]
        async fn a_deadline_expiry_fails_as_an_internal_error() {
            let querier = FakeQuerier {
                server_max: MIB,
                reply: Reply::Sleep(Duration::from_secs(5)),
            };
            let res = fold(querier, MIB, 1).await;
            assert!(
                matches!(
                    res,
                    Err(Error::ErrorCode(ErrorCodes::ServerInternalError(_)))
                ),
                "{res:?}"
            );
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
