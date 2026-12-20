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

use std::time::Duration;

use config::meta::cluster::get_internal_grpc_token;
use infra::errors::{Error, Result};
use openobserve_node::grpc::get_ingester_channel;
use proto::cluster_rpc;
use tonic::{Request, codec::CompressionEncoding, metadata::MetadataValue};

/// Request metadata key asking the ingester for the reply codes feature writers get.
pub const STRICT_REPLY_KEY: &str = "strict_reply";
/// A strict reply's text when the storage write failed; some rows may still have been written.
pub const WRITE_FAILED_MESSAGE: &str = "write to storage failed";

/// Why an internal ingest call got no reply.
#[derive(Debug)]
pub enum IngestCallError {
    /// No ingester could be reached, so nothing was sent.
    NoIngester(String),
    Status {
        addr: String,
        status: tonic::Status,
    },
}

impl std::fmt::Display for IngestCallError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            IngestCallError::NoIngester(e) => write!(f, "{e}"),
            IngestCallError::Status { addr, status } => {
                write!(f, "Ingest node {addr}, response error: {status}")
            }
        }
    }
}

pub async fn ingest(req: cluster_rpc::IngestionRequest) -> Result<cluster_rpc::IngestionResponse> {
    let timeout = Duration::from_secs(config::get_config().limit.grpc_ingest_timeout);
    send(req, timeout)
        .await
        .map_err(|e| Error::IngestionError(e.to_string()))
}

/// Asks for strict reply codes and keeps the gRPC status of a failed call for the caller.
pub async fn ingest_strict(
    mut req: cluster_rpc::IngestionRequest,
    timeout: Duration,
) -> std::result::Result<cluster_rpc::IngestionResponse, IngestCallError> {
    req.metadata
        .get_or_insert_with(Default::default)
        .data
        .insert(STRICT_REPLY_KEY.to_string(), "true".to_string());
    send(req, timeout).await
}

async fn send(
    req: cluster_rpc::IngestionRequest,
    timeout: Duration,
) -> std::result::Result<cluster_rpc::IngestionResponse, IngestCallError> {
    let cfg = config::get_config();
    let token: MetadataValue<_> = get_internal_grpc_token()
        .parse()
        .map_err(|_| IngestCallError::NoIngester("invalid token".to_string()))?;
    let (addr, channel) = get_ingester_channel()
        .await
        .map_err(|e| IngestCallError::NoIngester(e.to_string()))?;
    let mut client = cluster_rpc::ingest_client::IngestClient::with_interceptor(
        channel,
        move |mut req: Request<()>| {
            req.metadata_mut().insert("authorization", token.clone());
            Ok(req)
        },
    );

    let mut request = tonic::Request::new(req);
    request.set_timeout(timeout);

    client = client
        .send_compressed(CompressionEncoding::Gzip)
        .accept_compressed(CompressionEncoding::Gzip)
        .max_decoding_message_size(cfg.grpc.max_message_size * 1024 * 1024)
        .max_encoding_message_size(cfg.grpc.max_message_size * 1024 * 1024);
    match client.ingest(request).await {
        Ok(r) => Ok(r.into_inner()),
        Err(e) => {
            log::error!("[InternalIngestion] export partial_success node: {addr}, response: {e}");
            Err(IngestCallError::Status { addr, status: e })
        }
    }
}
