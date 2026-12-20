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

use axum::{extract::Query, response::Response};
use common::meta::http::HttpResponse as MetaHttpResponse;
use hashbrown::HashMap;
#[cfg(feature = "enterprise")]
use {
    config::meta::cluster::RoleGroup,
    o2_enterprise::enterprise::{
        common::config::get_config as get_o2_config, super_cluster::health,
    },
};

/// ListClusters
#[utoipa::path(
    get,
    path = "/clusters",
    context_path = "/api",
    tag = "Clusters",
    operation_id = "ListClusters",
    summary = "List available clusters",
    description = "Retrieves a list of all available clusters organized by region. Each region contains a list of cluster names \
                   that can be used for data processing and storage. This information is useful for understanding your \
                   deployment topology and selecting appropriate clusters for workload distribution. With `health=true` \
                   each region instead lists objects with the cluster `name`, its `state` (`reporting`, `suspect`, \
                   `not_reporting` or `unknown`), `last_beat_secs`, the seconds since it was last heard (`-1` for never), \
                   and `set_aside`, true when an administrator told the super cluster to stop waiting for it.",
    params(
        ("health" = Option<bool>, Query, description = "Return each known cluster's reporting state instead of the plain name list"),
    ),
    security(
        ("Authorization"= [])
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = inline(HashMap<String, Vec<String>>)),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Clusters", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn list_clusters(
    Query(query): Query<std::collections::HashMap<String, String>>,
) -> Response {
    let health = query.get("health").is_some_and(|v| v == "true");
    #[cfg(feature = "enterprise")]
    if health && get_o2_config().super_cluster.enabled {
        return MetaHttpResponse::json(site_health());
    }
    #[cfg(feature = "enterprise")]
    let clusters = if get_o2_config().super_cluster.enabled {
        match o2_enterprise::enterprise::super_cluster::kv::cluster::list_by_role_group(Some(
            RoleGroup::Interactive,
        ))
        .await
        {
            Ok(clusters) => {
                let mut regions = HashMap::with_capacity(clusters.len());
                for c in clusters {
                    let region: &mut Vec<_> = regions.entry(c.region).or_insert_with(Vec::new);
                    region.push(c.name);
                }
                regions
            }
            Err(e) => {
                return MetaHttpResponse::internal_error(e);
            }
        }
    } else {
        HashMap::new()
    };
    #[cfg(not(feature = "enterprise"))]
    let clusters: HashMap<String, Vec<String>> = {
        let _ = health;
        HashMap::new()
    };
    MetaHttpResponse::json(clusters)
}

#[cfg(feature = "enterprise")]
fn site_health() -> std::collections::BTreeMap<String, Vec<serde_json::Value>> {
    let marked = health::set_aside_sites();
    let mut regions = std::collections::BTreeMap::new();
    for (site, state, since_micros) in health::site_states() {
        let last_beat_secs = if since_micros < 0 {
            -1
        } else {
            since_micros / 1_000_000
        };
        let set_aside = marked.contains(&site);
        let region: &mut Vec<_> = regions.entry(site.region).or_insert_with(Vec::new);
        region.push(serde_json::json!({
            "name": site.cluster,
            "state": state.as_str(),
            "last_beat_secs": last_beat_secs,
            "set_aside": set_aside,
        }));
    }
    regions
}
