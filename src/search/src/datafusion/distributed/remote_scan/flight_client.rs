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

use arrow_flight::{Ticket, flight_service_client::FlightServiceClient};
use config::meta::cluster::NodeInfo;
use datafusion::common::Result;
use infra::client::grpc::{GrpcChannel, MetadataMap, get_cached_channel};
use prost::Message;
use proto::cluster_rpc;
use tonic::{
    Request, Status,
    metadata::{MetadataKey, MetadataValue},
    service::interceptor::InterceptedService,
};

use crate::datafusion::request::FlightSearchRequest;

/// Only `Unreachable` means a connect to the node failed; `Setup` failed before any connect.
#[derive(Debug)]
pub enum FlightClientError {
    Setup(Status),
    Unreachable(Status),
}

impl FlightClientError {
    pub fn into_status(self) -> Status {
        match self {
            Self::Setup(e) | Self::Unreachable(e) => e,
        }
    }
}

pub async fn make_flight_client(
    trace_id: String,
    org_id: &str,
    node: Arc<dyn NodeInfo>,
    request: FlightSearchRequest,
    context: &opentelemetry::Context,
    timeout: u64,
) -> Result<
    (
        FlightServiceClient<
            InterceptedService<GrpcChannel, impl Fn(Request<()>) -> Result<Request<()>, Status>>,
        >,
        tonic::Request<Ticket>,
    ),
    FlightClientError,
> {
    let cfg = config::get_config();
    let request: cluster_rpc::FlightSearchRequest = request.into();
    let mut buf: Vec<u8> = Vec::new();
    request
        .encode(&mut buf)
        .map_err(|e| FlightClientError::Setup(Status::internal(format!("{e:?}"))))?;

    let mut request = tonic::Request::new(Ticket { ticket: buf.into() });

    let org_id: MetadataValue<_> = org_id
        .parse()
        .map_err(|_| FlightClientError::Setup(Status::internal("invalid org_id".to_string())))?;

    opentelemetry::global::get_text_map_propagator(|propagator| {
        propagator.inject_context(context, &mut MetadataMap(request.metadata_mut()))
    });

    let org_header_key: MetadataKey<_> = cfg.grpc.org_header_key.parse().map_err(|_| {
        FlightClientError::Setup(Status::internal("invalid org_header_key".to_string()))
    })?;
    let token: MetadataValue<_> = node
        .get_auth_token()
        .parse()
        .map_err(|_| FlightClientError::Setup(Status::internal("invalid token".to_string())))?;
    let channel = match get_cached_channel(&node.get_grpc_addr()).await {
        Ok(channel) => channel,
        Err(e) => {
            log::error!(
                "[trace_id {trace_id}] flight->search: node: {}, connect err: {e:?}",
                node.get_grpc_addr()
            );
            let status = Status::internal(e.to_string());
            return Err(if infra::client::grpc::is_connect_error(&e) {
                FlightClientError::Unreachable(status)
            } else {
                FlightClientError::Setup(status)
            });
        }
    };

    let client =
        FlightServiceClient::with_interceptor(channel, move |mut req: tonic::Request<()>| {
            req.metadata_mut().insert("authorization", token.clone());
            req.metadata_mut()
                .insert(org_header_key.clone(), org_id.clone());
            req.set_timeout(std::time::Duration::from_secs(timeout));
            Ok(req)
        });
    // Batches are already ZSTD-compressed (Arrow IPC); dropping accept-gzip here stops the
    // server re-compressing the response stream. Don't re-add compression on the client.
    let client = client
        .max_decoding_message_size(cfg.grpc.max_message_size * 1024 * 1024)
        .max_encoding_message_size(cfg.grpc.max_message_size * 1024 * 1024);

    Ok((client, request))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A node at the given gRPC address with the given auth token.
    #[derive(Debug)]
    struct TestNode(&'static str, &'static str);

    impl NodeInfo for TestNode {
        fn get_grpc_addr(&self) -> String {
            self.0.to_string()
        }
        fn get_auth_token(&self) -> String {
            self.1.to_string()
        }
        fn get_name(&self) -> String {
            "test-node".to_string()
        }
        fn is_local(&self) -> bool {
            false
        }
    }

    #[tokio::test]
    async fn test_make_flight_client_error_kind() {
        // (org_id, node, unreachable)
        let cases = [
            ("default", TestNode("http://127.0.0.1:1", "t"), true),
            ("bad\norg", TestNode("http://127.0.0.1:1", "t"), false),
            (
                "default",
                TestNode("http://127.0.0.1:1", "bad\ntoken"),
                false,
            ),
            ("default", TestNode("not an address", "t"), false),
        ];
        for (org_id, node, unreachable) in cases {
            let request = FlightSearchRequest {
                query_identifier: Default::default(),
                search_info: Default::default(),
                index_info: Default::default(),
                super_cluster_info: Default::default(),
                raw_streams: vec![],
            };
            let ctx = opentelemetry::Context::current();
            let res =
                make_flight_client("t".into(), org_id, Arc::new(node), request, &ctx, 1).await;
            let Err(e) = res else {
                panic!("{org_id} should fail")
            };
            assert_eq!(
                matches!(e, FlightClientError::Unreachable(_)),
                unreachable,
                "{e:?}"
            );
        }
    }
}
