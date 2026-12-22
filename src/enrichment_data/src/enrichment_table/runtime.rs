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

use std::{future::Future, sync::Arc};

use config::{
    QUERY_WITH_NO_LIMIT, ider,
    meta::stream::{PartitionTimeLevel, StreamType},
    utils::json,
};
use infra::db as infra_db;
use search::datafusion::request::PartitionRequest;
use search_service::cluster::{ClusterScope, SearchResult, search_batches};
use transform::enrichment::{ENRICHMENT_TABLES, StreamTable};

/// Keeps `ENRICHMENT_TABLES` in sync, calling `on_put(org, table)` after each local put.
pub async fn watch<F, Fut>(on_put: F) -> Result<(), anyhow::Error>
where
    F: Fn(String, String) -> Fut,
    Fut: Future<Output = ()>,
{
    let key = "/enrichment_table/";
    let cluster_coordinator = infra_db::get_coordinator().await;
    let mut events = cluster_coordinator.watch(key).await?;
    let events = Arc::get_mut(&mut events).unwrap();
    log::info!("Start watching stream enrichment_table");
    loop {
        let ev = match events.recv().await {
            Some(ev) => ev,
            None => {
                log::error!("watch_stream_enrichment_table: event channel closed");
                break;
            }
        };
        match ev {
            infra_db::Event::Put(ev) => {
                let item_key = ev.key.strip_prefix(key).unwrap();
                let keys = item_key.split('/').collect::<Vec<&str>>();
                let org_id = keys[0];
                let stream_name = keys[2];

                let data = match crate::enrichment::get_enrichment_table(org_id, stream_name, false)
                    .await
                {
                    Ok(data) => data,
                    Err(e) => {
                        log::error!(
                            "[ENRICHMENT::TABLE watch] get enrichment table {org_id}/{stream_name} error, trying again: {e}"
                        );
                        match crate::enrichment::get_enrichment_table(org_id, stream_name, false)
                            .await
                        {
                            Ok(data) => data,
                            Err(e) => {
                                log::error!(
                                    "[ENRICHMENT::TABLE watch] get enrichment table {org_id}/{stream_name} error, giving up: {e}"
                                );
                                Arc::new(vec![])
                            }
                        }
                    }
                };
                log::info!(
                    "enrichment table: {item_key} cache data length: {}",
                    data.len()
                );
                ENRICHMENT_TABLES.insert(
                    item_key.to_owned(),
                    StreamTable {
                        org_id: org_id.to_string(),
                        stream_name: stream_name.to_string(),
                        data,
                    },
                );
                on_put(org_id.to_string(), stream_name.to_string()).await;
            }
            infra_db::Event::Delete(ev) => {
                let item_key = ev.key.strip_prefix(key).unwrap();
                if let Some((key, _)) = ENRICHMENT_TABLES.remove(item_key) {
                    log::info!("deleted enrichment table: {key}");
                }
            }
            infra_db::Event::Empty => {}
        }
    }
    Ok(())
}

pub async fn get_enrichment_table_data(
    org_id: &str,
    name: &str,
    apply_primary_region_if_specified: bool,
    end_time: i64,
) -> Result<crate::enrichment::storage::Values, anyhow::Error> {
    let start_time = ::db::enrichment_table::get_start_time(org_id, name).await;
    search_table(
        org_id,
        name,
        apply_primary_region_if_specified,
        (start_time, end_time),
        false,
    )
    .await
}

/// Every row of a table for a rewrite, or an error when the read cannot be confirmed whole.
pub async fn read_complete(org_id: &str, name: &str) -> Result<Vec<json::Value>, anyhow::Error> {
    let Some(stats) = ::db::enrichment_table::get_meta_table_stats(org_id, name).await else {
        anyhow::bail!("enrichment table {org_id}/{name} has no stored stats to confirm a read");
    };
    // The database part ends at the stats' end time; the search reads it with the same cut.
    let window = (stats.start_time, stats.end_time + 1);
    let values = search_table(org_id, name, false, window, true).await?;
    let rows = values.to_json()?;
    let (db_rows, ..) =
        ::db::enrichment_table::get_enrichment_data_from_db(org_id, name, Some(window.1)).await?;
    let files = search_service::file_list::query(
        &ider::generate_trace_id(),
        org_id,
        StreamType::EnrichmentTables,
        name,
        PartitionTimeLevel::Unset,
        window.0,
        window.1,
    )
    .await?;
    let file_rows = files
        .iter()
        .filter(|f| !f.deleted)
        .map(|f| f.meta.records)
        .sum();
    confirm_complete(rows.len(), db_rows.len(), file_rows)?;
    Ok(rows.to_vec())
}

/// A read is whole when it holds exactly the database rows plus the rows its files record.
fn confirm_complete(read: usize, db_rows: usize, file_rows: i64) -> Result<(), anyhow::Error> {
    let expected = db_rows as i64 + file_rows;
    if read as i64 == expected {
        Ok(())
    } else {
        anyhow::bail!("read {read} rows of {expected} stored; the read is not complete")
    }
}

async fn search_table(
    org_id: &str,
    name: &str,
    _apply_primary_region_if_specified: bool,
    (start_time, end_time): (i64, i64),
    strict: bool,
) -> Result<crate::enrichment::storage::Values, anyhow::Error> {
    let query = config::meta::search::Query {
        sql: format!("SELECT * FROM \"{name}\""),
        start_time,
        end_time,
        size: QUERY_WITH_NO_LIMIT,
        ..Default::default()
    };

    #[cfg(feature = "enterprise")]
    let regions = {
        let cfg = o2_enterprise::enterprise::common::config::get_config();
        let region = cfg.super_cluster.enrichment_table_get_region.clone();
        if _apply_primary_region_if_specified && cfg.super_cluster.enabled && !region.is_empty() {
            vec![region]
        } else {
            vec![]
        }
    };
    #[cfg(not(feature = "enterprise"))]
    let regions = vec![];

    let search_query: proto::cluster_rpc::SearchQuery = query.clone().try_into()?;
    let trace_id = ider::generate_trace_id();
    let mut request = PartitionRequest::new(
        trace_id.clone(),
        org_id.to_string(),
        StreamType::EnrichmentTables,
        0,
        None,
        Some((search_query.start_time, search_query.end_time)),
        None,
        query.histogram_interval,
        false,
    );
    request.set_local_mode(Some(true));

    log::info!("get enrichment table {org_id}/{name} data req start time: {start_time}");

    let scope = ClusterScope::from_regions(regions, vec![]);
    let result = search_batches(request, &search_query, scope).await;

    match result {
        Ok(SearchResult { partial_err, .. }) if strict && !partial_err.is_empty() => Err(
            anyhow::anyhow!("enrichment table {org_id}/{name} read was partial: {partial_err}"),
        ),
        Ok(SearchResult { batches, .. }) => {
            log::info!(
                "get enrichment table {org_id}/{name} data success with {} rows",
                batches.iter().map(|b| b.num_rows()).sum::<usize>()
            );
            Ok(crate::enrichment::storage::Values::RecordBatch(batches))
        }
        Err(err) => {
            log::error!("get enrichment table {org_id}/{name} data error: {err}");
            Err(anyhow::anyhow!(
                "get enrichment table {org_id}/{name} error: {err}"
            ))
        }
    }
}

#[cfg(test)]
mod tests {
    use config::utils::time::now_micros;

    use super::*;

    #[test]
    fn test_a_read_is_whole_only_when_it_matches_the_stored_rows() {
        assert!(confirm_complete(5, 2, 3).is_ok());
        assert!(confirm_complete(0, 0, 0).is_ok());
        assert!(confirm_complete(2, 2, 3).is_err());
        assert!(confirm_complete(6, 2, 3).is_err());
    }

    #[tokio::test]
    async fn test_a_rewrite_read_without_stored_stats_is_refused() {
        assert!(read_complete("test_org", "ioc_no_stats").await.is_err());
    }

    #[tokio::test]
    async fn test_get_enrichment_table_data() {
        // This will fail in test environment due to missing dependencies,
        // but tests the function structure
        let result = get_enrichment_table_data("test_org", "test_table", false, now_micros()).await;
        assert!(result.is_err());
    }
}
