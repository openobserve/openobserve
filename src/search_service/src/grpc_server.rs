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
use common::meta::grpc::{MetadataMap, set_parent_or_trace_id};
use config::{
    meta::{search, stream::StreamType},
    utils::{json, time::now_micros},
};
use proto::cluster_rpc::{
    CancelQueryRequest, CancelQueryResponse, DeleteResultRequest, DeleteResultResponse,
    GetLicenseUsageRequest, GetLicenseUsageResponse, GetResultRequest, GetResultResponse,
    GetSourcemapFileRequest, GetSourcemapFileResponse, GetTableRequest, GetTableResponse,
    GetWorkflowInputsRequest, GetWorkflowInputsResponse, QueryStatusRequest, QueryStatusResponse,
    SearchRequest, SearchResponse, search_server::Search,
};
use tonic::{Request, Response, Status};
#[cfg(feature = "enterprise")]
use {
    config::metrics,
    o2_enterprise::enterprise::search::{WorkGroup, admission::ledger::NODE_LEDGER},
    proto::cluster_rpc::{
        ReleaseQueryRequest, ReleaseQueryResponse, StartQueryRequest, StartQueryResponse,
        TryAcquireRequest, TryAcquireResponse,
    },
    std::str::FromStr,
};

use crate as SearchService;
use crate::{
    input::{RangeLimit, SearchInput},
    searcher::Searcher,
    streaming::collect::{self, FailOn, search_by_partitions},
};

#[tonic::async_trait]
impl Search for Searcher {
    #[tracing::instrument(name = "grpc:search:search", skip_all)]
    async fn search(
        &self,
        req: Request<SearchRequest>,
    ) -> Result<Response<SearchResponse>, Status> {
        let parent_cx = opentelemetry::global::get_text_map_propagator(|prop| {
            prop.extract(&MetadataMap(req.metadata()))
        });

        let start = std::time::Instant::now();
        let req = req.into_inner();
        set_parent_or_trace_id(&tracing::Span::current(), parent_cx, &req.trace_id);

        let mut request = json::from_slice::<search::Request>(&req.request)
            .map_err(|e| Status::internal(format!("failed to parse search request: {e}")))?;
        // The sender resolved the permission; an old sender without the field gets redaction.
        request.raw_streams = Some(search::RawStreams::from(req.raw_streams));
        let stream_type = StreamType::from(req.stream_type.as_str());

        // a job's leader runs here, so partition planning and the aggregation cache stay local
        let is_job = request.search_type == Some(search::SearchEventType::SearchJob);
        let job_size = request.query.size;
        let input = SearchInput::new(&req.trace_id, &req.org_id, stream_type, request)
            .with_user_id(req.user_id.as_deref())
            // A job reads its whole window, and any other sender already cut it.
            .with_range_limit(RangeLimit::Skip);

        let ret = if is_job {
            let res = search_by_partitions(input).await;
            // a larger SQL LIMIT wins inside the search; cut before the rows cross gRPC
            res.map(|mut res| {
                truncate_job_rows(&mut res, job_size);
                res
            })
        } else if req.fold_partitions {
            // the caller keeps its own row limit, as its local fold did
            search_by_partitions(input).await
        } else {
            collect::search(input).await
        };

        let ret = ret.map(|mut ret| {
            ret.set_took(start.elapsed().as_millis() as usize);
            ret
        });
        if is_job {
            let mut ret = ret.map_err(|e| search_error_status(&e, "search failed"))?;
            let result_path = store_job_result(&req.trace_id, &mut ret).await?;
            return Ok(Response::new(SearchResponse {
                trace_id: req.trace_id,
                response: Vec::new(),
                result_path: Some(result_path),
                reply_too_large: false,
            }));
        }
        if req.fold_partitions {
            return folded_reply(req.trace_id, ret, req.max_reply_bytes);
        }
        search_reply(req.trace_id, ret)
    }

    #[tracing::instrument(name = "grpc:search:search_multi", skip_all)]
    async fn search_multi(
        &self,
        req: Request<SearchRequest>,
    ) -> Result<Response<SearchResponse>, Status> {
        let parent_cx = opentelemetry::global::get_text_map_propagator(|prop| {
            prop.extract(&MetadataMap(req.metadata()))
        });

        let req = req.into_inner();
        set_parent_or_trace_id(&tracing::Span::current(), parent_cx, &req.trace_id);

        let mut request =
            json::from_slice::<search::MultiStreamRequest>(&req.request).map_err(|e| {
                Status::internal(format!("failed to parse multi-stream search request: {e}"))
            })?;

        let stream_type = StreamType::from(req.stream_type.as_str());
        let raw_streams = search::RawStreams::from(req.raw_streams);
        let trace_id = SearchService::leader_trace_id(&req.trace_id);
        // A multi-window alert's `#ResultArray#` VRL compares its windows, so it sees them all at
        // once; the response keeps the rows flat unless the caller asked for one array per query.
        let per_query_response = request.per_query_response;
        request.per_query_response = true;
        let (queries, post_vrl) = request.split_queries();

        let mut inputs = Vec::with_capacity(queries.len());
        for mut query in queries {
            query
                .decode()
                .map_err(|e| Status::invalid_argument(format!("decode sql error: {e:?}")))?;
            query.raw_streams = Some(raw_streams.clone());
            inputs.push(
                SearchInput::new(&trace_id, &req.org_id, stream_type, query)
                    .with_range_limit(RangeLimit::Skip),
            );
        }

        let ret =
            collect::search_multi(inputs, per_query_response, post_vrl, FailOn::FirstQuery).await;
        search_reply(req.trace_id, ret)
    }

    async fn get_table(
        &self,
        req: Request<GetTableRequest>,
    ) -> Result<Response<GetTableResponse>, Status> {
        let path = req.into_inner().path;
        if !::search::datafusion::distributed::codec::is_join_result_path(&path) {
            return Err(Status::invalid_argument("invalid table path"));
        }
        let res = infra::storage::get_bytes("", &path)
            .await
            .map_err(|e| Status::internal(format!("failed to get table: {e}")))?;
        Ok(Response::new(GetTableResponse { data: res.to_vec() }))
    }

    #[cfg(feature = "enterprise")]
    async fn get_result(
        &self,
        req: Request<GetResultRequest>,
    ) -> Result<Response<GetResultResponse>, Status> {
        let path = req.into_inner().path;
        if !crate::search_jobs::is_search_job_result_path(&path) {
            return Err(Status::invalid_argument("invalid result path"));
        }
        let res = infra::storage::get_bytes("", &path)
            .await
            .map_err(|e| Status::internal(format!("failed to get result: {e}")))?;
        Ok(Response::new(GetResultResponse {
            response: res.to_vec(),
        }))
    }

    #[cfg(not(feature = "enterprise"))]
    async fn get_result(
        &self,
        _req: Request<GetResultRequest>,
    ) -> Result<Response<GetResultResponse>, Status> {
        Err(Status::unimplemented("Not Supported"))
    }

    #[cfg(feature = "enterprise")]
    async fn delete_result(
        &self,
        req: Request<DeleteResultRequest>,
    ) -> Result<Response<DeleteResultResponse>, Status> {
        let paths = req.into_inner().paths;
        if paths
            .iter()
            .any(|path| !crate::search_jobs::is_search_job_result_path(path))
        {
            return Err(Status::invalid_argument("invalid result path"));
        }
        let paths = paths
            .iter()
            .map(|path| ("", path.as_str()))
            .collect::<Vec<_>>();
        let _ = infra::storage::del(paths)
            .await
            .map_err(|e| Status::internal(format!("failed to delete result: {e}")))?;
        Ok(Response::new(DeleteResultResponse {}))
    }

    #[cfg(not(feature = "enterprise"))]
    async fn delete_result(
        &self,
        _req: Request<DeleteResultRequest>,
    ) -> Result<Response<DeleteResultResponse>, Status> {
        Err(Status::unimplemented("Not Supported"))
    }

    #[cfg(feature = "enterprise")]
    async fn query_status(
        &self,
        _req: Request<QueryStatusRequest>,
    ) -> Result<Response<QueryStatusResponse>, Status> {
        let status = self.get_task_status().await;
        Ok(Response::new(QueryStatusResponse { status }))
    }

    #[cfg(not(feature = "enterprise"))]
    async fn query_status(
        &self,
        _req: Request<QueryStatusRequest>,
    ) -> Result<Response<QueryStatusResponse>, Status> {
        Err(Status::unimplemented("Not Supported"))
    }

    #[cfg(feature = "enterprise")]
    async fn cancel_query(
        &self,
        req: Request<CancelQueryRequest>,
    ) -> Result<Response<CancelQueryResponse>, Status> {
        let req = req.into_inner();
        let cancelled = self.cancel(&req.org_id, &req.trace_id);
        if cancelled > 0 {
            metrics::QUERY_CANCELED_NUMS
                .with_label_values(&[&req.org_id])
                .inc_by(cancelled as u64);
        }
        Ok(Response::new(CancelQueryResponse {
            is_success: cancelled > 0,
        }))
    }

    #[cfg(not(feature = "enterprise"))]
    async fn cancel_query(
        &self,
        _req: Request<CancelQueryRequest>,
    ) -> Result<Response<CancelQueryResponse>, Status> {
        Err(Status::unimplemented("Not Supported"))
    }

    #[cfg(feature = "enterprise")]
    async fn cluster_cancel_query(
        &self,
        req: Request<CancelQueryRequest>,
    ) -> Result<Response<CancelQueryResponse>, Status> {
        use crate as SearchService;

        let req = req.into_inner();
        let res = SearchService::cancel_query(&req.org_id, &req.trace_id)
            .await
            .map_err(|e| {
                log::error!("failed to cancel query: {e}");
                Status::internal(format!("failed to cancel query: {e}"))
            })?;
        Ok(Response::new(CancelQueryResponse {
            is_success: res.is_success,
        }))
    }

    #[cfg(not(feature = "enterprise"))]
    async fn cluster_cancel_query(
        &self,
        _req: Request<CancelQueryRequest>,
    ) -> Result<Response<CancelQueryResponse>, Status> {
        Err(Status::unimplemented("Not Supported"))
    }

    async fn get_sourcemap_file(
        &self,
        req: Request<GetSourcemapFileRequest>,
    ) -> Result<Response<GetSourcemapFileResponse>, Status> {
        let req = req.into_inner();
        log::info!(
            "got get request for sourcemap file : {}/{} at {}",
            req.org_id,
            req.original_name,
            req.path
        );

        if !infra::table::source_maps::is_sourcemap_path_for_org(&req.org_id, &req.path) {
            return Err(Status::invalid_argument("invalid sourcemap path"));
        }
        let res = infra::storage::get_bytes("", &req.path)
            .await
            .map_err(|e| {
                Status::internal(format!(
                    "failed to get sourcemap for {}/{} at path {}: {e}",
                    req.org_id, req.original_name, req.path
                ))
            })?;
        Ok(Response::new(GetSourcemapFileResponse {
            file_data: res.to_vec(),
        }))
    }
    async fn get_license_usage_info(
        &self,
        _: Request<GetLicenseUsageRequest>,
    ) -> Result<Response<GetLicenseUsageResponse>, Status> {
        #[cfg(not(feature = "enterprise"))]
        let res = GetLicenseUsageResponse {
            search_allowed: true,
            ingestion_used: 0.0,
            ingestion_limit_exceeded_count: 0,
            last_reporting_successful: true,
            last_reporting_timestamp: chrono::Utc::now().timestamp_micros(),
            days_since_last_report: 0,
            last_usage_response: "".into(),
            ingestion_history: Vec::new(),
            license_status_json: String::new(),
        };

        #[cfg(feature = "enterprise")]
        let res = o2_enterprise::enterprise::license::license_usage_snapshot().await;
        Ok(Response::new(res))
    }
    // --- Slot-based admission RPCs ---

    #[cfg(feature = "enterprise")]
    async fn try_acquire(
        &self,
        req: Request<TryAcquireRequest>,
    ) -> Result<Response<TryAcquireResponse>, Status> {
        let r = req.into_inner();
        let wg = WorkGroup::from_str(&r.work_group).unwrap_or(WorkGroup::Short);
        match NODE_LEDGER.try_acquire(&r.trace_id, &wg, r.ttl_ms) {
            Ok(()) => Ok(Response::new(TryAcquireResponse {
                success: true,
                reason: String::new(),
            })),
            Err(reason) => Ok(Response::new(TryAcquireResponse {
                success: false,
                reason,
            })),
        }
    }

    #[cfg(not(feature = "enterprise"))]
    async fn try_acquire(
        &self,
        _req: Request<proto::cluster_rpc::TryAcquireRequest>,
    ) -> Result<Response<proto::cluster_rpc::TryAcquireResponse>, Status> {
        Err(Status::unimplemented("Not Supported"))
    }

    #[cfg(feature = "enterprise")]
    async fn start_query(
        &self,
        req: Request<StartQueryRequest>,
    ) -> Result<Response<StartQueryResponse>, Status> {
        let trace_id = req.into_inner().trace_id;
        match NODE_LEDGER.start(&trace_id) {
            Ok(()) => Ok(Response::new(StartQueryResponse {
                success: true,
                reason: String::new(),
            })),
            Err(reason) => Ok(Response::new(StartQueryResponse {
                success: false,
                reason,
            })),
        }
    }

    #[cfg(not(feature = "enterprise"))]
    async fn start_query(
        &self,
        _req: Request<proto::cluster_rpc::StartQueryRequest>,
    ) -> Result<Response<proto::cluster_rpc::StartQueryResponse>, Status> {
        Err(Status::unimplemented("Not Supported"))
    }

    #[cfg(feature = "enterprise")]
    async fn release_query(
        &self,
        req: Request<ReleaseQueryRequest>,
    ) -> Result<Response<ReleaseQueryResponse>, Status> {
        let trace_id = req.into_inner().trace_id;
        NODE_LEDGER.release(&trace_id);
        Ok(Response::new(ReleaseQueryResponse { success: true }))
    }

    #[cfg(not(feature = "enterprise"))]
    async fn release_query(
        &self,
        _req: Request<proto::cluster_rpc::ReleaseQueryRequest>,
    ) -> Result<Response<proto::cluster_rpc::ReleaseQueryResponse>, Status> {
        Err(Status::unimplemented("Not Supported"))
    }

    #[cfg(feature = "enterprise")]
    async fn get_workflow_inputs(
        &self,
        req: Request<GetWorkflowInputsRequest>,
    ) -> Result<Response<GetWorkflowInputsResponse>, Status> {
        let req = req.into_inner();

        let org_id = req.org_id;
        let w_id = req.workflow_id;
        let r_id = req.run_id;
        let is_errors = req.is_error_data;

        log::info!(
            "got get request for inputs data for {org_id}/{w_id}/{r_id} error data {is_errors}"
        );

        let data = if is_errors {
            let err = infra::table::workflows::get_errors_for_run(&org_id, &w_id, &r_id)
                .await
                .map_err(|e| {
                    log::error!("error getting workflow errors for {org_id}/{w_id}/{r_id} : {e}");
                    Status::internal(format!("error getting workflow error : {e}"))
                })?;
            match err {
                Some(v) => {
                    if let Some(v) = v.input_data {
                        v
                    } else {
                        log::error!(
                            "workflow errors input data for {org_id}/{w_id}/{r_id} not present in the cluster"
                        );
                        return Err(Status::internal(
                            "workflow error data not stored".to_string(),
                        ));
                    }
                }
                None => {
                    log::error!("workflow errors for {org_id}/{w_id}/{r_id} not found");
                    return Err(Status::internal("workflow error not found".to_string()));
                }
            }
        } else {
            let err = infra::table::workflows::get_run_data(&org_id, &w_id, &r_id)
                .await
                .map_err(|e| {
                    log::error!("error getting workflow rn data for {org_id}/{w_id}/{r_id} : {e}");
                    Status::internal(format!("error getting workflow run data : {e}"))
                })?;
            match err {
                Some(v) => v,
                None => {
                    log::error!("workflow run data for {org_id}/{w_id}/{r_id} not found");
                    return Err(Status::internal("workflow run data not found".to_string()));
                }
            }
        };

        Ok(Response::new(GetWorkflowInputsResponse { data }))
    }

    #[cfg(not(feature = "enterprise"))]
    async fn get_workflow_inputs(
        &self,
        _req: Request<GetWorkflowInputsRequest>,
    ) -> Result<Response<GetWorkflowInputsResponse>, Status> {
        Err(Status::unimplemented("Not Supported"))
    }
}

/// Generates the object-storage path of a search job's final or per-partition result.
pub(crate) fn generate_result_path(
    created_at: i64,
    trace_id: &str,
    partition_id: Option<i64>,
) -> String {
    let datetime: DateTime<Utc> = Utc.timestamp_nanos(created_at * 1000);
    let partition = partition_id.map_or_else(|| "final".to_string(), |id| id.to_string());
    format!(
        "result/{}/{}/{}/{trace_id}/{partition}.result.json",
        datetime.year(),
        datetime.month(),
        datetime.day(),
    )
}

/// The gRPC reply of a search: its serialized result, or the status its error maps to.
fn search_reply<T: serde::Serialize>(
    trace_id: String,
    ret: Result<T, infra::errors::Error>,
) -> Result<Response<SearchResponse>, Status> {
    let ret = ret.map_err(|e| search_error_status(&e, "search failed"))?;
    let response = json::to_vec(&ret)
        .map_err(|e| Status::internal(format!("failed to serialize search response: {e}")))?;
    Ok(Response::new(SearchResponse {
        trace_id,
        response,
        result_path: None,
        reply_too_large: false,
    }))
}

/// A folded reply carries typed errors, and an empty body when it would not fit the smaller
/// of the installed server codec limit and the client's decoding limit.
fn folded_reply(
    trace_id: String,
    ret: Result<search::Response, infra::errors::Error>,
    client_max_bytes: u64,
) -> Result<Response<SearchResponse>, Status> {
    let ret = ret.map_err(|e| folded_error_status(&e))?;
    let body = json::to_vec(&ret)
        .map_err(|e| Status::internal(format!("failed to serialize search response: {e}")))?;
    let limit = config::grpc_limits::folded_reply_limit(
        config::grpc_limits::search_server_max_encoding_bytes(),
        client_max_bytes,
    );
    Ok(Response::new(folded_response(trace_id, body, limit)))
}

pub(crate) fn folded_response(trace_id: String, body: Vec<u8>, limit: usize) -> SearchResponse {
    let reply_too_large = body.len() > limit;
    if reply_too_large {
        log::warn!(
            "[trace_id {trace_id}] folded search reply of {} bytes exceeds the {limit}-byte limit",
            body.len()
        );
    }
    SearchResponse {
        trace_id,
        response: if reply_too_large { Vec::new() } else { body },
        result_path: None,
        reply_too_large,
    }
}

/// A 503 stays decodable by the caller; other errors keep the text callers already parse.
fn search_error_status(e: &infra::errors::Error, context: &str) -> Status {
    e.to_unavailable_status()
        .unwrap_or_else(|| Status::internal(format!("{context}: {e}")))
}

/// A folded search sends the bare error code JSON, so the client decodes the same code.
pub(crate) fn folded_error_status(e: &infra::errors::Error) -> Status {
    match (e.to_unavailable_status(), e) {
        (Some(status), _) => status,
        (None, infra::errors::Error::ErrorCode(code)) => Status::internal(code.to_json()),
        (None, _) => search_error_status(e, "search failed"),
    }
}

/// Writes a job result to storage, so a large one never meets the gRPC size cap.
async fn store_job_result(trace_id: &str, res: &mut search::Response) -> Result<String, Status> {
    let path = generate_result_path(now_micros(), trace_id, None);
    res.set_trace_id(trace_id.to_string());
    let body = json::to_vec(res)
        .map_err(|e| Status::internal(format!("failed to serialize search response: {e}")))?;
    infra::storage::put("", &path, body.into())
        .await
        .map_err(|e| Status::internal(format!("failed to store result: {e}")))?;
    Ok(path)
}

/// A job keeps the records the user picked; the cut is not a partial result.
fn truncate_job_rows(res: &mut search::Response, size: i64) {
    let Ok(size) = usize::try_from(size) else {
        return;
    };
    if size > 0 && res.hits.len() > size {
        res.hits.truncate(size);
        res.total = size;
        res.size = size as i64;
    }
}

#[cfg(test)]
mod tests {
    use infra::errors::{Error, ErrorCodes};

    use super::*;

    #[test]
    fn test_search_error_status_keeps_a_503_retryable() {
        let overload = search_error_status(&Error::ResourceError("full".into()), "search failed");
        assert_eq!(overload.code(), tonic::Code::Unavailable);
        assert!(matches!(
            ErrorCodes::from_json(overload.message()).unwrap(),
            ErrorCodes::ServiceUnavailable(reason) if reason == "full"
        ));

        let timeout = Error::ErrorCode(ErrorCodes::SearchTimeout("slow".into()));
        let status = search_error_status(&timeout, "search failed");
        assert_eq!(status.code(), tonic::Code::Internal);
        assert_eq!(status.message(), format!("search failed: {timeout}"));
    }

    #[test]
    fn a_folded_error_carries_the_bare_code_json() {
        let missing = ErrorCodes::SearchStreamNotFound("logs/x".into());
        let status = folded_error_status(&Error::ErrorCode(missing.clone()));
        assert_eq!(status.code(), tonic::Code::Internal);
        assert_eq!(status.message(), missing.to_json());

        let overload = folded_error_status(&Error::ResourceError("full".into()));
        assert_eq!(overload.code(), tonic::Code::Unavailable);

        let other = Error::Message("node slot wait timed out".into());
        assert_eq!(
            folded_error_status(&other).message(),
            format!("search failed: {other}")
        );
    }

    #[test]
    fn a_folded_body_over_the_limit_is_sent_empty_with_the_flag() {
        let fits = folded_response("t".into(), vec![b'x'; 10], 10);
        assert_eq!((fits.response.len(), fits.reply_too_large), (10, false));
        assert_eq!(fits.result_path, None);
        let over = folded_response("t".into(), vec![b'x'; 11], 10);
        assert!(over.response.is_empty() && over.reply_too_large);
    }

    async fn search_missing_stream(fold_partitions: bool) -> Result<SearchResponse, Status> {
        let request = search::Request {
            query: search::Query {
                sql: "SELECT * FROM \"no_such_stream_4025\"".to_string(),
                start_time: 1,
                end_time: 2,
                size: 10,
                ..Default::default()
            },
            ..Default::default()
        };
        let req = SearchRequest {
            trace_id: format!("fold-{fold_partitions}"),
            org_id: "org_4025".to_string(),
            stream_type: "logs".to_string(),
            request: json::to_vec(&request).unwrap(),
            fold_partitions,
            ..Default::default()
        };
        Searcher::new()
            .search(Request::new(req))
            .await
            .map(Response::into_inner)
    }

    #[tokio::test]
    async fn only_a_folded_search_sends_a_typed_error() {
        let folded = search_missing_stream(true).await.unwrap_err();
        assert!(matches!(
            ErrorCodes::from_json(folded.message()).unwrap(),
            ErrorCodes::SearchStreamNotFound(stream) if stream == "no_such_stream_4025"
        ));
        let plain = search_missing_stream(false).await.unwrap_err();
        assert!(plain.message().starts_with("search failed: "), "{plain:?}");
        assert!(matches!(
            ErrorCodes::from_json(plain.message()).unwrap(),
            ErrorCodes::ServerInternalError(_)
        ));
    }

    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn test_license_usage_info_sends_no_status_json_in_oss() {
        let res = Searcher::new()
            .get_license_usage_info(Request::new(GetLicenseUsageRequest {}))
            .await
            .unwrap()
            .into_inner();
        assert!(res.search_allowed);
        assert!(res.license_status_json.is_empty());
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_license_usage_info_carries_the_license_status() {
        let res = Searcher::new()
            .get_license_usage_info(Request::new(GetLicenseUsageRequest {}))
            .await
            .unwrap()
            .into_inner();
        let status: o2_enterprise::enterprise::license::LicenseStatus =
            config::utils::json::from_str(&res.license_status_json).unwrap();
        assert_eq!(
            status.decision.search_allowed,
            o2_enterprise::enterprise::license::search_allowed()
        );
    }

    #[cfg(feature = "enterprise")]
    async fn cancel_in(searcher: &Searcher, trace_id: &str, org_id: &str) -> bool {
        let req = Request::new(CancelQueryRequest {
            trace_id: trace_id.to_string(),
            org_id: org_id.to_string(),
        });
        searcher
            .cancel_query(req)
            .await
            .unwrap()
            .into_inner()
            .is_success
    }

    #[cfg(feature = "enterprise")]
    fn leader(searcher: &Searcher, org_id: &str, trace_id: &str) -> crate::QueryRegistration {
        let info = crate::LeaderInfo {
            user_id: None,
            stream_type: "logs",
            sql: "select 1",
            start_time: 0,
            end_time: 0,
            search_type: None,
            search_event_context: None,
        };
        searcher.register_leader(org_id, trace_id, info)
    }

    #[cfg(feature = "enterprise")]
    fn listed(searcher: &Searcher, org_id: &str) -> usize {
        searcher
            .query_manager
            .get_task_status()
            .iter()
            .filter(|status| status.org_id.as_deref() == Some(org_id))
            .count()
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_cancel_scoped_to_one_org_keeps_another_orgs_query() {
        let searcher = Searcher::new();
        let _query = leader(&searcher, "b", "t1");

        assert!(!cancel_in(&searcher, "t1", "a").await);
        assert!(!cancel_in(&searcher, "t1", "").await);
        assert_eq!(listed(&searcher, "b"), 1);
        assert!(cancel_in(&searcher, "t1", "b").await);
        assert_eq!(listed(&searcher, "b"), 0);
        assert!(!cancel_in(&searcher, "t1", "b").await);
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_one_trace_id_runs_and_cancels_in_two_orgs_independently() {
        let searcher = Searcher::new();
        let _a = leader(&searcher, "a", "t");
        let _b = leader(&searcher, "b", "t");
        let _b_sub = leader(&searcher, "b", "t-1");

        assert!(cancel_in(&searcher, "t", "a").await);
        assert_eq!(listed(&searcher, "a"), 0);
        assert_eq!(listed(&searcher, "b"), 2);

        let _a = leader(&searcher, "a", "t");
        assert!(cancel_in(&searcher, "t", "b").await);
        assert_eq!(listed(&searcher, "b"), 0);
        assert_eq!(listed(&searcher, "a"), 1);
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_concurrent_queries_sharing_a_trace_id_end_independently() {
        use crate::QueryPhase;

        let searcher = Searcher::new();
        let first = leader(&searcher, "a", "t");
        let registration = leader(&searcher, "a", "t");
        let second = registration.tracker();

        drop(first);
        assert_eq!(listed(&searcher, "a"), 1);
        assert!(second.abort_receiver(QueryPhase::Running).is_ok());
        assert!(cancel_in(&searcher, second.query_id(), "a").await);
        assert!(second.abort_receiver(QueryPhase::Running).is_err());
    }

    #[tokio::test]
    async fn test_get_table_rejects_non_join_paths() {
        let searcher = Searcher::new();
        for path in [
            "files/otherorg/logs/x.parquet",
            "../x",
            "join/../files/otherorg/secret.arrow",
        ] {
            let req = Request::new(GetTableRequest {
                path: path.to_string(),
            });
            let err = searcher
                .get_table(req)
                .await
                .expect_err(&format!("{path} was accepted"));
            assert_eq!(err.code(), tonic::Code::InvalidArgument);
        }
    }

    #[tokio::test]
    async fn test_get_table_accepts_join_result_path() {
        let searcher = Searcher::new();
        let path = "join/2026/09/29/0123456789abcdef0123456789abcdef/test.arrow";
        infra::storage::put("", path, Vec::new().into())
            .await
            .unwrap();

        let req = Request::new(GetTableRequest {
            path: path.to_string(),
        });
        let res = searcher.get_table(req).await;

        assert!(res.is_ok(), "join result path was rejected: {res:?}");
        let _ = infra::storage::del(vec![("", path)]).await;
    }

    #[tokio::test]
    async fn test_get_sourcemap_file_rejects_other_org_path() {
        let searcher = Searcher::new();
        for path in [
            "files/otherorg/sourcemaps/secret.map",
            "files/myorg/sourcemaps/../otherorg/sourcemaps/secret.map",
        ] {
            let req = Request::new(GetSourcemapFileRequest {
                org_id: "myorg".to_string(),
                original_name: "app.js.map".to_string(),
                path: path.to_string(),
            });
            let err = searcher
                .get_sourcemap_file(req)
                .await
                .expect_err(&format!("{path} was accepted"));
            assert_eq!(err.code(), tonic::Code::InvalidArgument);
        }
    }

    #[tokio::test]
    async fn test_get_sourcemap_file_accepts_own_org_path() {
        let searcher = Searcher::new();
        let path = "files/myorg/sourcemaps/app.js.map";
        infra::storage::put("", path, Vec::new().into())
            .await
            .unwrap();

        let req = Request::new(GetSourcemapFileRequest {
            org_id: "myorg".to_string(),
            original_name: "app.js.map".to_string(),
            path: path.to_string(),
        });
        let res = searcher.get_sourcemap_file(req).await;

        assert!(res.is_ok(), "own org sourcemap path was rejected: {res:?}");
        let _ = infra::storage::del(vec![("", path)]).await;
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_delete_result_rejects_non_result_paths() {
        let searcher = Searcher::new();
        let req = Request::new(DeleteResultRequest {
            paths: vec![
                "result/2026/09/29/abc123/final.result.json".to_string(),
                "files/otherorg/secret.result.json".to_string(),
            ],
        });
        let err = searcher
            .delete_result(req)
            .await
            .expect_err("a request mixing a valid and an invalid path was accepted");
        assert_eq!(err.code(), tonic::Code::InvalidArgument);
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_delete_result_accepts_result_paths() {
        let searcher = Searcher::new();
        let path = "result/2026/09/29/abc123/final.result.json";
        infra::storage::put("", path, Vec::new().into())
            .await
            .unwrap();

        let req = Request::new(DeleteResultRequest {
            paths: vec![path.to_string()],
        });
        let res = searcher.delete_result(req).await;

        assert!(res.is_ok(), "result path was rejected: {res:?}");
    }

    #[tokio::test]
    async fn a_job_result_is_stored_under_a_readable_result_path() {
        let mut res = search::Response::default();
        let path = store_job_result("store-job", &mut res).await.unwrap();
        assert!(path.ends_with("/store-job/final.result.json"), "{path}");
        let body = infra::storage::get_bytes("", &path).await.unwrap();
        let body: search::Response = json::from_slice(&body).unwrap();
        assert_eq!(body.trace_id, "store-job");
    }

    #[test]
    fn a_job_keeps_the_first_rows_up_to_its_size_without_a_partial_mark() {
        let hits: Vec<_> = (0..5).map(|i| json::json!({ "n": i })).collect();
        let mut res = search::Response {
            total: hits.len(),
            size: 5,
            hits,
            ..Default::default()
        };
        truncate_job_rows(&mut res, 3);
        let kept: Vec<_> = (0..3).map(|i| json::json!({ "n": i })).collect();
        assert_eq!(res.hits, kept);
        assert_eq!((res.total, res.size), (3, 3));
        assert!(!res.is_partial);

        truncate_job_rows(&mut res, 10);
        assert_eq!((res.hits.len(), res.total), (3, 3));
    }
}
