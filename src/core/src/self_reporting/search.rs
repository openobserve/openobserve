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

use anyhow::{Result, anyhow};
use config::{
    META_ORG_ID,
    cluster::LOCAL_NODE,
    ider,
    meta::{
        cluster::{NodeInfo, RoleGroup},
        search::{
            Query, Request as SearchRequest, RequestEncoding, SearchEventType, default_use_cache,
        },
        self_reporting::usage::USAGE_STREAM,
        stream::StreamType,
    },
    utils::json,
};
use infra::{client::grpc::make_grpc_search_client, cluster::get_node_by_uuid, errors::ErrorCodes};
use proto::cluster_rpc::GetLicenseUsageResponse;

use crate::search::{self as SearchService, input::SearchInput};

pub async fn get_usage(
    sql: String,
    start_time: i64,
    end_time: i64,
    local: bool,
) -> Result<Vec<json::Value>> {
    get_usage_as(sql, start_time, end_time, local, SearchEventType::Other).await
}

/// As [`get_usage`], recorded in usage under `search_type` so readers can tell it apart.
pub async fn get_usage_as(
    sql: String,
    start_time: i64,
    end_time: i64,
    local: bool,
    search_type: SearchEventType,
) -> Result<Vec<json::Value>> {
    let (clusters, regions) = if local {
        (vec!["local".into()], vec!["local".into()])
    } else {
        (vec![], vec![])
    };

    // return empty if usage stream is not there
    if !infra::schema::exists(META_ORG_ID, StreamType::Logs, USAGE_STREAM).await {
        return Ok(vec![]);
    }

    let req = SearchRequest {
        query: Query {
            sql,
            size: -1,
            start_time,
            end_time,
            ..Default::default()
        },
        encoding: RequestEncoding::Empty,
        regions,
        clusters,
        timeout: 0,
        search_type: Some(search_type),
        search_event_context: None,
        use_cache: default_use_cache(),
        use_index: true,
        clear_cache: false,
        local_mode: None,
        agent_options: None,
        raw_streams: None,
    };

    let trace_id = ider::ksuid();
    let resp = if LOCAL_NODE.is_querier() {
        let input = SearchInput::internal(&trace_id, META_ORG_ID, StreamType::Logs, req);
        SearchService::search(input).await?
    } else {
        // Off a querier this is a background job, so a Background querier leads it.
        SearchService::grpc_search::grpc_search(
            &trace_id,
            META_ORG_ID,
            StreamType::Logs,
            None,
            &req,
            Some(RoleGroup::Background),
        )
        .await
        .and_then(|output| output.into_response())?
    };

    if resp.is_partial {
        return Err(anyhow!(
            "Partial response: {}",
            resp.function_error.join(", ")
        ));
    }

    Ok(resp.hits)
}

pub async fn get_license_usage_data_from_node(node_id: String) -> Result<GetLicenseUsageResponse> {
    let node = get_node_by_uuid(&node_id)
        .await
        .ok_or_else(|| anyhow::anyhow!("node {node_id} not found"))?;
    let node = std::sync::Arc::new(node) as std::sync::Arc<dyn NodeInfo>;

    // Keep the request inside the check future so refresh cancellation drops the RPC.
    let mut request = tonic::Request::new(proto::cluster_rpc::GetLicenseUsageRequest {});
    let mut client =
        make_grpc_search_client("license-usage-grpc-request", &mut request, &node, 0).await?;
    match client.get_license_usage_info(request).await {
        Ok(res) => {
            let response = res.into_inner();
            Ok(response)
        }
        Err(err) => {
            log::error!(
                "[trace_id: license-usage-grpc-request] error getting license usage info node {} : {err:?}",
                node.get_grpc_addr(),
            );
            let err = ErrorCodes::from_json(err.message())?;
            Err(anyhow::anyhow!("error getting license usage info : {err}"))
        }
    }
}
