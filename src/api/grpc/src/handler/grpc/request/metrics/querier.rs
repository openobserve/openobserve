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

use std::{collections::HashMap, pin::Pin};

use config::{meta::stream::StreamType, metrics};
use futures::Stream;
use infra::errors;
use opentelemetry::global;
use promql_service::search as SearchService;
use search_service::{QueryRegistration, SEARCH_SERVER};
use tokio::sync::mpsc;
use tokio_stream::wrappers::ReceiverStream;
use tonic::{Request, Response, Status};
use tracing_opentelemetry::OpenTelemetrySpanExt;

use crate::handler::grpc::{
    MetadataMap,
    cluster_rpc::{
        MetricsQueryRequest, MetricsQueryResponse, MetricsQueryStmt, WalMinTsRequest,
        WalMinTsResponse, metrics_server::Metrics,
    },
};

pub struct MetricsQuerier;

#[tonic::async_trait]
impl Metrics for MetricsQuerier {
    type DataStream =
        Pin<Box<dyn Stream<Item = Result<MetricsQueryResponse, Status>> + Send + 'static>>;

    #[tracing::instrument(name = "grpc:metrics:query", skip_all, fields(org_id = req.get_ref().org_id))]
    async fn query(
        &self,
        req: Request<MetricsQueryRequest>,
    ) -> Result<Response<MetricsQueryResponse>, Status> {
        let start = std::time::Instant::now();
        let parent_cx =
            global::get_text_map_propagator(|prop| prop.extract(&MetadataMap(req.metadata())));
        let _ = tracing::Span::current().set_parent(parent_cx);

        let req = req.into_inner();
        let (_, trace_id) = query_and_trace_id(&req)?;
        let (req, registration) = register_follower(req, &trace_id);

        let org_id = &req.org_id;
        let stream_type = StreamType::Metrics.as_str();
        let result = SearchService::grpc::search(&req, registration.tracker()).await;
        drop(registration);

        let result = result.map_err(|err| {
            let time = start.elapsed().as_secs_f64();
            metrics::GRPC_RESPONSE_TIME
                .with_label_values(&["/metrics/query", "500", org_id, stream_type, "", ""])
                .observe(time);
            metrics::GRPC_INCOMING_REQUESTS
                .with_label_values(&["/metrics/query", "500", org_id, stream_type, "", ""])
                .inc();
            error_status(err)
        })?;

        let time = start.elapsed().as_secs_f64();
        metrics::GRPC_RESPONSE_TIME
            .with_label_values(&["/metrics/query", "200", org_id, stream_type, "", ""])
            .observe(time);
        metrics::GRPC_INCOMING_REQUESTS
            .with_label_values(&["/metrics/query", "200", org_id, stream_type, "", ""])
            .inc();

        Ok(Response::new(result))
    }

    #[tracing::instrument(name = "grpc:metrics:data", skip_all, fields(org_id = req.get_ref().org_id))]
    async fn data(
        &self,
        req: Request<MetricsQueryRequest>,
    ) -> Result<Response<Self::DataStream>, Status> {
        let mut req: MetricsQueryRequest = req.into_inner();

        let (query, trace_id) = query_and_trace_id(&req)?;
        log::info!(
            "[trace_id {trace_id}] promql->data->grpc: org_id: {}, use_cache: {}, time_range: [{},{}), step: {}, query: {}, label_selector: {:?}",
            req.org_id,
            req.use_cache,
            query.start,
            query.end,
            query.step,
            query.query,
            query.label_selector,
        );
        if let Some(query) = req.query.as_mut() {
            query.query_data = true;
        }

        let (req, registration) = register_follower(req, &trace_id);

        // spawn a task to push streaming responses
        let cap = std::cmp::max(2, config::get_config().limit.cpu_num);
        let (tx, rx) = mpsc::channel::<Result<MetricsQueryResponse, Status>>(cap);
        tokio::task::spawn(async move {
            let result = SearchService::grpc::data(&req, registration.tracker(), &tx).await;
            drop(registration);
            if let Err(e) = result {
                log::error!("[gRPC:metrics:data] get data error: req:{req:?}, error:{e:?}");
                // a stream that just ends reads as complete; the send fails only if the reader left
                let _ = tx.send(Err(error_status(e))).await;
            }
        });

        let out_stream = ReceiverStream::new(rx);
        Ok(Response::new(Box::pin(out_stream) as Self::DataStream))
    }

    #[tracing::instrument(name = "grpc:metrics:wal_min_ts", skip_all, fields(org_id = req.get_ref().org_id))]
    async fn wal_min_ts(
        &self,
        req: Request<WalMinTsRequest>,
    ) -> Result<Response<WalMinTsResponse>, Status> {
        let req = req.into_inner();
        // the names become directory components of the WAL parquet path
        if !is_path_segment(&req.org_id) || !req.streams.iter().all(|s| is_path_segment(s)) {
            return Err(Status::invalid_argument("invalid org_id or stream name"));
        }
        let stream_type = StreamType::Metrics.as_str();
        let mut min_ts = HashMap::with_capacity(req.streams.len());
        for stream in req.streams {
            let ts = ingester::wal_min_ts(&req.org_id, stream_type, &stream)
                .await
                .unwrap_or(0);
            min_ts.insert(stream, ts);
        }
        Ok(Response::new(WalMinTsResponse { min_ts }))
    }
}

/// Runs the request under its own `{trace_id}-{suffix}` id that a cancel of `trace_id` reaches.
fn register_follower(
    mut req: MetricsQueryRequest,
    trace_id: &str,
) -> (MetricsQueryRequest, QueryRegistration) {
    let registration = SEARCH_SERVER.register_follower(&req.org_id, trace_id);
    // file lists are keyed by this id, so concurrent requests need their own
    if let Some(job) = req.job.as_mut() {
        job.trace_id = registration.tracker().query_id().to_string();
    }
    (req, registration)
}

fn error_status(err: errors::Error) -> Status {
    let message = if let errors::Error::ErrorCode(code) = err {
        code.to_json()
    } else {
        err.to_string()
    };
    Status::internal(message)
}

fn query_and_trace_id(req: &MetricsQueryRequest) -> Result<(&MetricsQueryStmt, String), Status> {
    let Some(query) = req.query.as_ref() else {
        return Err(Status::invalid_argument("metrics request has no query"));
    };
    let Some(job) = req.job.as_ref() else {
        return Err(Status::invalid_argument("metrics request has no job"));
    };
    Ok((query, job.trace_id.clone()))
}

fn is_path_segment(name: &str) -> bool {
    !name.is_empty() && name != "." && name != ".." && !name.contains(['/', '\\'])
}

#[cfg(test)]
mod tests {
    use futures::StreamExt;

    use super::*;
    use crate::handler::grpc::cluster_rpc::Job;

    fn requests_missing_fields() -> [MetricsQueryRequest; 2] {
        [
            MetricsQueryRequest::default(),
            MetricsQueryRequest {
                query: Some(MetricsQueryStmt::default()),
                ..Default::default()
            },
        ]
    }

    #[tokio::test]
    async fn test_query_without_query_or_job_is_invalid_argument() {
        for req in requests_missing_fields() {
            let status = MetricsQuerier.query(Request::new(req)).await.unwrap_err();
            assert_eq!(status.code(), tonic::Code::InvalidArgument);
        }
    }

    #[tokio::test]
    async fn test_data_without_query_or_job_is_invalid_argument() {
        let job_only = MetricsQueryRequest {
            job: Some(Job::default()),
            ..Default::default()
        };
        for req in requests_missing_fields().into_iter().chain([job_only]) {
            let Err(status) = MetricsQuerier.data(Request::new(req)).await else {
                panic!("a request without a query and a job must be rejected");
            };
            assert_eq!(status.code(), tonic::Code::InvalidArgument);
        }
    }

    #[tokio::test]
    async fn test_data_ends_a_failed_stream_with_the_error() {
        for end in [0, 60_000_000] {
            let req = MetricsQueryRequest {
                org_id: "org".to_string(),
                job: Some(Job::default()),
                query: Some(MetricsQueryStmt {
                    query: "sum(".to_string(),
                    end,
                    step: 15_000_000,
                    ..Default::default()
                }),
                ..Default::default()
            };
            let stream = MetricsQuerier.data(Request::new(req)).await.unwrap();
            let items: Vec<_> = stream.into_inner().collect().await;
            assert_eq!(items.len(), 1);
            let status = items[0].as_ref().unwrap_err();
            assert_eq!(status.code(), tonic::Code::Internal);
        }
    }

    #[test]
    fn test_follower_runs_under_its_own_id_below_the_trace() {
        let req = |trace_id: &str| MetricsQueryRequest {
            org_id: "org".to_string(),
            job: Some(Job {
                trace_id: trace_id.to_string(),
                ..Default::default()
            }),
            ..Default::default()
        };
        let (first, first_registration) = register_follower(req("t"), "t");
        let (second, second_registration) = register_follower(req("t"), "t");

        let first_id = first.job.unwrap().trace_id;
        let second_id = second.job.unwrap().trace_id;
        assert_ne!(first_id, second_id);
        assert!(first_id.starts_with("t-"));
        assert_eq!(first_id, first_registration.tracker().query_id());
        assert_eq!(second_id, second_registration.tracker().query_id());
    }

    #[tokio::test]
    async fn test_wal_min_ts_reports_zero_for_streams_without_wal_data() {
        let req = WalMinTsRequest {
            org_id: "wal_min_ts_rpc_org".to_string(),
            streams: vec!["up".to_string(), "cpu_usage".to_string()],
        };
        let resp = MetricsQuerier
            .wal_min_ts(Request::new(req))
            .await
            .unwrap()
            .into_inner();
        assert_eq!(resp.min_ts.len(), 2);
        assert_eq!(resp.min_ts.get("up"), Some(&0));
        assert_eq!(resp.min_ts.get("cpu_usage"), Some(&0));
    }

    #[tokio::test]
    async fn test_wal_min_ts_rejects_names_that_escape_the_wal_dir() {
        let bad = [("", "up"), ("org", ".."), ("org", "a/b"), ("../org", "up")];
        for (org_id, stream) in bad {
            let req = WalMinTsRequest {
                org_id: org_id.to_string(),
                streams: vec![stream.to_string()],
            };
            let status = MetricsQuerier
                .wal_min_ts(Request::new(req))
                .await
                .unwrap_err();
            assert_eq!(status.code(), tonic::Code::InvalidArgument);
        }
    }
}
