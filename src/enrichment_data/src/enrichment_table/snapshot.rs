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

//! Every stored row of a table, read straight from its stores for a rewrite.

use anyhow::{Context, anyhow, bail};
use config::{
    ider,
    meta::stream::{PartitionTimeLevel, StreamType},
    utils::{
        json,
        time::{BASE_TIME, now_micros},
    },
};
use parquet::arrow::arrow_reader::ParquetRecordBatchReaderBuilder;

use super::write_lock::TableWriteLock;
use crate::enrichment::storage::Values;

/// Every stored row, from the database batches and the table's files, with no search or stats;
/// a batch or file that cannot be read whole fails the read, so no rewrite starts from part.
pub async fn read_complete(
    lock: &TableWriteLock,
    org_id: &str,
    table: &str,
) -> anyhow::Result<Vec<json::Value>> {
    let mut rows = file_rows(org_id, table).await?;
    let mut records = batches(lock, org_id, table)
        .await
        .context("reading the table's database batches")?;
    records.sort_by_key(|record| record.created_at);
    for record in records {
        rows.extend(batch_rows(&record.data)?);
    }
    Ok(rows)
}

/// [`read_complete`] as rows; a stored value that is not an object is not a row.
pub async fn read_complete_rows(
    lock: &TableWriteLock,
    org_id: &str,
    table: &str,
) -> anyhow::Result<Vec<json::Map<String, json::Value>>> {
    Ok(read_complete(lock, org_id, table)
        .await?
        .into_iter()
        .filter_map(|value| match value {
            json::Value::Object(row) => Some(row),
            _ => None,
        })
        .collect())
}

/// The batches, read inside a fence hold for a guarded table so a lagging replica cannot mislead.
async fn batches(
    lock: &TableWriteLock,
    org_id: &str,
    table: &str,
) -> anyhow::Result<Vec<infra::table::enrichment_tables::EnrichmentTableRecord>> {
    let Some(fence) = lock.fence() else {
        return Ok(infra::table::enrichment_tables::get_by_org_and_name(org_id, table).await?);
    };
    let hold = fence
        .hold()
        .await?
        .ok_or_else(|| anyhow!("the table's write lock passed to another writer"))?;
    let records = hold.records(table).await?;
    hold.commit().await?;
    Ok(records)
}

async fn file_rows(org_id: &str, table: &str) -> anyhow::Result<Vec<json::Value>> {
    let mut files = search_service::file_list::query(
        &ider::generate_trace_id(),
        org_id,
        StreamType::EnrichmentTables,
        table,
        PartitionTimeLevel::Unset,
        BASE_TIME.timestamp_micros(),
        now_micros() + 1,
    )
    .await
    .context("listing the table's files")?;
    files.retain(|file| !file.deleted);
    files.sort_by_key(|file| file.meta.min_ts);
    let mut rows = Vec::new();
    for file in files {
        let bytes = infra::storage::get_bytes(&file.account, &file.key)
            .await
            .with_context(|| format!("reading {}", file.key))?;
        let batches = ParquetRecordBatchReaderBuilder::try_new(bytes)?
            .build()?
            .collect::<Result<Vec<_>, _>>()?;
        let read = Values::RecordBatch(batches).to_json()?;
        if read.len() as i64 != file.meta.records {
            bail!(
                "{} holds {} rows, not the {} its file list records",
                file.key,
                read.len(),
                file.meta.records
            );
        }
        rows.extend(read.iter().cloned());
    }
    Ok(rows)
}

/// The rows of one stored database batch; a batch that is not a row array is an error.
fn batch_rows(data: &[u8]) -> anyhow::Result<Vec<json::Value>> {
    match json::from_slice(data).context("parsing a database batch")? {
        json::Value::Array(rows) => Ok(rows),
        other => Err(anyhow!("a database batch is not a row array: {other}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_a_batch_that_is_not_a_row_array_fails_the_read() {
        assert_eq!(batch_rows(br#"[{"a":"1"},{"a":"2"}]"#).unwrap().len(), 2);
        assert!(batch_rows(br#"{"a":"1"}"#).is_err());
        assert!(batch_rows(b"not json").is_err());
    }

    #[tokio::test]
    async fn test_the_read_takes_rows_written_past_the_stats() {
        crate::meta_store().await;
        let table = format!("ioc_snapshot_{}", ider::generate_trace_id());
        let batch = |ip: &str| json::to_vec(&json::json!([{ "indicator": ip }])).unwrap();
        infra::table::enrichment_tables::add("org", &table, batch("1.1.1.1"), 10)
            .await
            .unwrap();
        // A later append whose stats update never landed is still part of the list.
        infra::table::enrichment_tables::add("org", &table, batch("3.3.3.3"), 20)
            .await
            .unwrap();
        let lock = TableWriteLock::acquire("org", &table).await.unwrap();
        let rows = read_complete(&lock, "org", &table).await;
        lock.release().await;
        let rows = rows.unwrap();
        let ips: Vec<&str> = rows
            .iter()
            .filter_map(|r| r["indicator"].as_str())
            .collect();
        assert_eq!(ips, ["1.1.1.1", "3.3.3.3"]);
    }
}
