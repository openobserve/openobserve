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

mod matching;
mod scan;
mod sources;

use std::sync::{Arc, LazyLock};

use config::meta::resources::{
    ResourceKind, ResourceSummary, SearchQuery, SearchResponse, SourceReason,
};
use matching::PreparedQuery;
pub use matching::normalize;
use scan::{SearchWork, unavailable};
use tokio::sync::Semaphore;
use tokio_util::sync::CancellationToken;

static SCANS: LazyLock<Arc<Semaphore>> = LazyLock::new(|| {
    Arc::new(Semaphore::new(scan::scan_permits(
        config::get_config().limit.cpu_num,
    )))
});

pub struct ResourceAccess {
    pub kind: ResourceKind,
    pub predicate: Arc<dyn Fn(&ResourceSummary) -> bool + Send + Sync>,
    pub partial: bool,
    pub unavailable_reason: Option<SourceReason>,
}

#[derive(Debug, thiserror::Error)]
pub enum SearchError {
    #[error("{0}")]
    InvalidQuery(String),
    #[error("resource search is overloaded")]
    Overloaded,
    #[error("resource search is unavailable")]
    ServiceUnavailable,
}

pub async fn search(
    org: &str,
    query: SearchQuery,
    access: Vec<ResourceAccess>,
) -> Result<SearchResponse, SearchError> {
    let prepared = PreparedQuery::new(&query.q)?;
    let enabled = query
        .types
        .iter()
        .copied()
        .filter(|kind| {
            access
                .iter()
                .any(|item| item.kind == *kind && item.unavailable_reason.is_none())
        })
        .collect::<Vec<_>>();
    if enabled.is_empty() {
        return Ok(SearchResponse {
            hits: Vec::new(),
            sources: query
                .types
                .iter()
                .map(|&kind| {
                    unavailable(
                        kind,
                        access
                            .iter()
                            .find(|item| item.kind == kind)
                            .and_then(|item| item.unavailable_reason)
                            .unwrap_or(SourceReason::PermissionDenied),
                    )
                })
                .collect(),
            took_ms: 0,
            rbac_ms: 0,
            catalog_ms: 0,
        });
    }
    let permit = SCANS
        .clone()
        .try_acquire_owned()
        .map_err(|_| SearchError::Overloaded)?;
    let cancelled = CancellationToken::new();
    let _cancel_on_drop = cancelled.clone().drop_guard();
    let org = org.to_owned();
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let rows = enabled
            .into_iter()
            .map(|kind| (kind, sources::load(&org, kind)))
            .collect();
        SearchWork::new(query, prepared, access, rows, cancelled).execute()
    })
    .await
    .map_err(|_| SearchError::ServiceUnavailable)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn denied_source_returns_unavailable_without_reading_a_source() {
        let result = search(
            "org",
            SearchQuery {
                q: "payment".into(),
                types: vec![ResourceKind::Function],
                limit: 20,
                offset: 0,
            },
            vec![ResourceAccess {
                kind: ResourceKind::Function,
                predicate: Arc::new(|_| false),
                partial: false,
                unavailable_reason: Some(SourceReason::PermissionDenied),
            }],
        )
        .await
        .unwrap();
        assert!(result.hits.is_empty());
        assert_eq!(
            result.sources[0].reason,
            Some(SourceReason::PermissionDenied)
        );
    }

    #[tokio::test]
    async fn a_module_cache_write_is_visible_to_the_very_next_search() {
        let org = "resources_search_visibility";
        let search_functions = || {
            search(
                org,
                SearchQuery {
                    q: "fresh".into(),
                    types: vec![ResourceKind::Function],
                    limit: 20,
                    offset: 0,
                },
                vec![ResourceAccess {
                    kind: ResourceKind::Function,
                    predicate: Arc::new(|_| true),
                    partial: false,
                    unavailable_reason: None,
                }],
            )
        };
        let key = format!("{org}/fresh_fn");
        transform::QUERY_FUNCTIONS.insert(
            key.clone(),
            config::meta::function::Transform {
                function: ".".into(),
                name: "fresh_fn".into(),
                params: "row".into(),
                num_args: 1,
                trans_type: Some(0),
                streams: None,
            },
        );
        let found = search_functions().await.unwrap();
        assert_eq!(found.hits.len(), 1);
        assert_eq!(found.hits[0].summary.id, "fresh_fn");
        transform::QUERY_FUNCTIONS.remove(&key);
        assert!(search_functions().await.unwrap().hits.is_empty());
    }

    #[tokio::test]
    async fn a_stream_put_and_delete_are_visible_to_the_very_next_search() {
        let org = "resources_search_stream_visibility";
        let search_streams = || {
            search(
                org,
                SearchQuery {
                    q: "checkout".into(),
                    types: vec![ResourceKind::Stream],
                    limit: 20,
                    offset: 0,
                },
                vec![ResourceAccess {
                    kind: ResourceKind::Stream,
                    predicate: Arc::new(|_| true),
                    partial: false,
                    unavailable_reason: None,
                }],
            )
        };
        let key = format!("{org}/logs/checkout");
        infra::schema::put_stream_settings(key.clone(), Arc::default()).await;
        let found = search_streams().await.unwrap();
        assert_eq!(found.hits.len(), 1);
        assert_eq!(found.hits[0].summary.id, "logs/checkout");
        infra::schema::remove_stream_settings(&key).await;
        assert!(search_streams().await.unwrap().hits.is_empty());
    }
}
