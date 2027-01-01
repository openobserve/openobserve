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

use std::collections::BTreeMap;

use config::{
    meta::stream::{EnrichmentTableMetaStreamStats, StreamType},
    utils::time::{BASE_TIME, DAY_MICRO_SECS, now_micros},
};
use sea_orm::{
    ColumnTrait, ConnectionTrait, DatabaseTransaction, EntityTrait, FromQueryResult, Order,
    QueryFilter, QueryOrder, QuerySelect, Set, TransactionTrait, entity::prelude::*,
};
use serde::{Deserialize, Serialize};

// Re-export the entity for convenience
pub use crate::table::entity::enrichment_tables::{ActiveModel, Column, Entity, Model, Relation};
use crate::{
    db::{get_db, get_orm_client_ro, get_orm_client_rw},
    errors,
};

pub const ENRICHMENT_TABLE_META_STREAM_STATS_KEY: &str = "/enrichment_table_meta_stream_stats";

/// Ids per delete statement, well under the bind limit of the database.
const DELETE_ID_CHUNK: usize = 1000;

/// Get the earliest searchable timestamp for an enrichment table.
pub async fn get_start_time(org_id: &str, name: &str) -> i64 {
    match get_meta_stats(org_id, name).await {
        Some(meta_stats) => meta_stats.start_time,
        None => {
            let stats =
                crate::cache::stats::get_stream_stats(org_id, name, StreamType::EnrichmentTables);
            if stats.doc_time_min > 0 {
                stats.doc_time_min
            } else {
                BASE_TIME.timestamp_micros()
            }
        }
    }
}

#[derive(FromQueryResult, Debug, Serialize, Deserialize)]
pub struct EnrichmentTableRecord {
    pub id: i64,
    pub org: String,
    pub name: String,
    pub data: Vec<u8>,
    pub created_at: i64,
}

#[derive(FromQueryResult, Debug, Serialize, Deserialize)]
pub struct EnrichmentTableOrgName {
    pub org: String,
    pub name: String,
}

impl EnrichmentTableRecord {
    pub fn new(org: &str, name: &str, data: Vec<u8>) -> Self {
        Self {
            id: 0,
            org: org.to_string(),
            name: name.to_string(),
            data,
            created_at: now_micros(),
        }
    }
}

/// The rows of some stored batches, and the ids and time range of exactly those batches.
#[derive(Debug, Default)]
pub struct EnrichmentTableData {
    pub rows: Vec<serde_json::Value>,
    pub ids: Vec<i64>,
    pub min_ts: i64,
    pub max_ts: i64,
}

/// A guarded table's fence row locked by an open transaction, so a takeover waits for its commit.
pub struct FenceHold {
    /// `None` in local mode: its lock cannot expire, and a hold would block the one SQLite writer.
    txn: Option<DatabaseTransaction>,
    org: String,
    fence_key: String,
    token: Vec<u8>,
}

impl FenceHold {
    /// The hold, or `None` when the fence row no longer holds `token`.
    pub async fn begin(
        org: &str,
        fence_key: &str,
        token: &[u8],
    ) -> Result<Option<Self>, errors::Error> {
        let mut hold = Self {
            txn: None,
            org: org.to_string(),
            fence_key: fence_key.to_string(),
            token: token.to_vec(),
        };
        if !config::get_config().common.local_mode {
            let txn = get_orm_client_rw().await.begin().await?;
            if !crate::table::kv_store::compare_and_set_in(&txn, org, fence_key, Some(token), token)
                .await?
            {
                txn.rollback().await?;
                return Ok(None);
            }
            hold.txn = Some(txn);
        }
        Ok(hold.is_current().await?.then_some(hold))
    }

    /// Re-runs the compare-and-set on the open transaction, which fails once its session ended.
    pub async fn is_current(&self) -> Result<bool, errors::Error> {
        let (org, key, token) = (&self.org, &self.fence_key, &self.token[..]);
        match &self.txn {
            Some(txn) => {
                crate::table::kv_store::compare_and_set_in(txn, org, key, Some(token), token).await
            }
            None => Ok(crate::table::kv_store::get_primary(org, key)
                .await?
                .is_some_and(|row| row.value == token)),
        }
    }

    /// The table's row write under the hold; false when the fence moved and nothing was written.
    pub async fn write_rows(
        &self,
        table_name: &str,
        replace: bool,
        payload: Option<(Vec<u8>, i64)>,
    ) -> Result<bool, errors::Error> {
        match &self.txn {
            Some(txn) => {
                write_rows_in(txn, &self.org, table_name, replace, payload).await?;
                Ok(true)
            }
            None => {
                let (key, token) = (&self.fence_key, &self.token);
                write_fenced(&self.org, table_name, replace, payload, key, token).await
            }
        }
    }

    /// Publishes a guarded table's meta-stream stats with its rows, so readers see both at once.
    pub async fn put_meta_stats(
        &self,
        table_name: &str,
        stats: &EnrichmentTableMetaStreamStats,
    ) -> Result<bool, errors::Error> {
        let key = format!(
            "{ENRICHMENT_TABLE_META_STREAM_STATS_KEY}/{}/{table_name}",
            self.org
        );
        let value = serde_json::to_string(stats)?;
        let Some(txn) = &self.txn else {
            if !self.is_current().await? {
                return Ok(false);
            }
            get_db().await.put(&key, value.into(), false, None).await?;
            return Ok(true);
        };
        let (module, key1, key2) = crate::db::parse_key(&key);
        // Only cluster mode holds a transaction, and it always runs Postgres.
        txn.execute(sea_orm::Statement::from_sql_and_values(
            sea_orm::DbBackend::Postgres,
            "INSERT INTO meta (module, key1, key2, start_dt, value) VALUES ($1, $2, $3, 0, $4) \
             ON CONFLICT (module, key1, key2, start_dt) DO UPDATE SET value = EXCLUDED.value",
            [module.into(), key1.into(), key2.into(), value.into()],
        ))
        .await?;
        Ok(true)
    }

    /// The table's stored batches as the hold sees them, so a rewrite is checked on the primary.
    pub async fn records(
        &self,
        table_name: &str,
    ) -> Result<Vec<EnrichmentTableRecord>, errors::Error> {
        match &self.txn {
            Some(txn) => records_in(txn, &self.org, table_name).await,
            None => records_in(get_orm_client_rw().await, &self.org, table_name).await,
        }
    }

    pub async fn commit(self) -> Result<(), errors::Error> {
        if let Some(txn) = self.txn {
            txn.commit().await?;
        }
        Ok(())
    }
}

/// Add a new enrichment table record
///
/// # Arguments
/// * `org` - Organization name
/// * `table_name` - Table name
/// * `payload` - Binary data payload as Vec<u8>
/// * `created_at` - Timestamp of the record creation
///
/// # Returns
/// * `Result<(), errors::Error>` - Success or error
pub async fn add(
    org: &str,
    table_name: &str,
    payload: Vec<u8>,
    created_at: i64,
) -> Result<(), errors::Error> {
    let record = ActiveModel {
        org: Set(org.to_string()),
        name: Set(table_name.to_string()),
        data: Set(payload),
        created_at: Set(created_at),
        ..Default::default()
    };

    let client = get_orm_client_rw().await;
    Entity::insert(record).exec(client).await?;

    Ok(())
}

/// Delete all enrichment table records for a specific organization and table name
///
/// # Arguments
/// * `org` - Organization name
/// * `table_name` - Table name
///
/// # Returns
/// * `Result<(), errors::Error>` - Success or error
pub async fn delete(org: &str, table_name: &str) -> Result<(), errors::Error> {
    let client = get_orm_client_rw().await;
    Entity::delete_many()
        .filter(Column::Org.eq(org))
        .filter(Column::Name.eq(table_name))
        .exec(client)
        .await?;

    Ok(())
}

/// Deletes the batches with these ids; false, with nothing deleted, when one is already gone.
pub async fn delete_all_by_ids(ids: &[i64]) -> Result<bool, errors::Error> {
    let txn = get_orm_client_rw().await.begin().await?;
    let mut deleted = 0;
    for chunk in ids.chunks(DELETE_ID_CHUNK) {
        deleted += Entity::delete_many()
            .filter(Column::Id.is_in(chunk.iter().copied()))
            .exec(&txn)
            .await?
            .rows_affected;
    }
    if deleted != ids.len() as u64 {
        txn.rollback().await?;
        return Ok(false);
    }
    txn.commit().await?;
    Ok(true)
}

/// A guarded table's row write, committed only while the `kv_store` fence row holds `token`.
pub async fn write_fenced(
    org: &str,
    table_name: &str,
    replace: bool,
    payload: Option<(Vec<u8>, i64)>,
    fence_key: &str,
    token: &[u8],
) -> Result<bool, errors::Error> {
    let txn = get_orm_client_rw().await.begin().await?;
    // Postgres keeps the updated fence row locked to commit, so a takeover waits for us.
    if !crate::table::kv_store::compare_and_set_in(&txn, org, fence_key, Some(token), token).await?
    {
        txn.rollback().await?;
        return Ok(false);
    }
    write_rows_in(&txn, org, table_name, replace, payload).await?;
    txn.commit().await?;
    Ok(true)
}

/// Get all enrichment table records for a specific organization and table name
///
/// # Arguments
/// * `org` - Organization name
/// * `table_name` - Table name
///
/// # Returns
/// * `Result<Vec<EnrichmentTableRecord>, errors::Error>` - List of records or error
pub async fn get_by_org_and_name(
    org: &str,
    table_name: &str,
) -> Result<Vec<EnrichmentTableRecord>, errors::Error> {
    records_in(get_orm_client_ro().await, org, table_name).await
}

/// Get enrichment table records for a specific organization and table name with optional end time
/// filter
///
/// # Arguments
/// * `org` - Organization name
/// * `table_name` - Table name
/// * `end_time_exclusive` - Optional end time (exclusive). If provided, only returns records where
///   created_at < end_time_exclusive
///
/// # Returns
/// * `Result<Vec<EnrichmentTableRecord>, errors::Error>` - List of records or error
///
/// # Note
/// The end_time is exclusive, meaning records with created_at >= end_time_exclusive are not
/// included. This aligns with search time ranges where end_time is exclusive.
pub async fn get_by_org_and_name_with_end_time(
    org: &str,
    table_name: &str,
    end_time_exclusive: Option<i64>,
) -> Result<Vec<EnrichmentTableRecord>, errors::Error> {
    let client = get_orm_client_ro().await;
    let mut query = Entity::find()
        .select_only()
        .column(Column::Id)
        .column(Column::Org)
        .column(Column::Name)
        .column(Column::Data)
        .column(Column::CreatedAt)
        .filter(Column::Org.eq(org))
        .filter(Column::Name.eq(table_name));

    // Add end_time filter if provided
    // created_at < end_time_exclusive (exclusive upper bound)
    if let Some(end_time) = end_time_exclusive {
        query = query.filter(Column::CreatedAt.lt(end_time));
    }

    let records = query
        .order_by(Column::CreatedAt, Order::Desc)
        .into_model::<EnrichmentTableRecord>()
        .all(client)
        .await?;

    Ok(records)
}

/// Read and flatten the JSON arrays stored for an enrichment table.
pub async fn get_data_by_org_and_name(
    org: &str,
    table_name: &str,
    end_time_exclusive: Option<i64>,
) -> Result<(Vec<serde_json::Value>, i64, i64), errors::Error> {
    let records = if end_time_exclusive.is_some() {
        get_by_org_and_name_with_end_time(org, table_name, end_time_exclusive).await?
    } else {
        get_by_org_and_name(org, table_name).await?
    };

    let mut values = Vec::new();
    let mut min_ts = 0;
    let mut max_ts = 0;
    for record in records {
        if min_ts == 0 || record.created_at < min_ts {
            min_ts = record.created_at;
        }
        if max_ts == 0 || record.created_at > max_ts {
            max_ts = record.created_at;
        }
        values.extend(rows_in(&record).unwrap_or_default());
    }

    Ok((values, min_ts, max_ts))
}

/// The stored batches of a table that can be parsed, grouped by UTC day, oldest day first.
pub async fn get_data_by_day(
    org: &str,
    table_name: &str,
) -> Result<Vec<EnrichmentTableData>, errors::Error> {
    let mut days = BTreeMap::<i64, EnrichmentTableData>::new();
    for record in get_by_org_and_name(org, table_name).await? {
        let Some(rows) = rows_in(&record) else {
            continue;
        };
        let ts = record.created_at;
        let day = days.entry(ts.div_euclid(DAY_MICRO_SECS)).or_default();
        day.min_ts = if day.ids.is_empty() {
            ts
        } else {
            day.min_ts.min(ts)
        };
        day.max_ts = day.max_ts.max(ts);
        day.rows.extend(rows);
        day.ids.push(record.id);
    }
    Ok(days.into_values().collect())
}

/// Read the last successfully written meta-stream statistics for an enrichment table.
pub async fn get_meta_stats(org: &str, table_name: &str) -> Option<EnrichmentTableMetaStreamStats> {
    let key = format!("{ENRICHMENT_TABLE_META_STREAM_STATS_KEY}/{org}/{table_name}");
    let value = get_db().await.get(&key).await.ok()?;
    serde_json::from_slice(&value)
        .inspect_err(|err| log::error!("Failed to parse meta stream stats: {err}"))
        .ok()
}

/// A number that changes whenever the table's stored batches or visibility cutoff change.
pub async fn content_version(org: &str, table_name: &str) -> Result<i64, errors::Error> {
    use std::hash::{Hash, Hasher};

    let ids: Vec<i64> = Entity::find()
        .select_only()
        .column(Column::Id)
        .filter(Column::Org.eq(org))
        .filter(Column::Name.eq(table_name))
        .order_by(Column::Id, Order::Asc)
        .into_tuple()
        .all(get_orm_client_ro().await)
        .await?;
    let cutoff = get_meta_stats(org, table_name).await.map(|s| s.end_time);
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    (ids, cutoff).hash(&mut hasher);
    // Kept within 53 bits, so a browser compares it exactly.
    Ok((hasher.finish() & ((1 << 53) - 1)) as i64)
}

/// Whether a table has a schema, a meta-stats row or a URL job, read from the primary.
pub async fn exists_primary(org: &str, table_name: &str) -> Result<bool, errors::Error> {
    use crate::table::entity::enrichment_table_urls as urls;
    if schema_exists_primary(org, table_name).await?
        || get_meta_stats_primary(org, table_name).await.is_some()
    {
        return Ok(true);
    }
    Ok(urls::Entity::find()
        .filter(urls::Column::Org.eq(org))
        .filter(urls::Column::Name.eq(table_name))
        .one(get_orm_client_rw().await)
        .await?
        .is_some())
}

/// Whether the table's stored schema has a field, read from the primary.
pub async fn schema_exists_primary(org: &str, table_name: &str) -> Result<bool, errors::Error> {
    let key = crate::schema::mk_key(org, StreamType::EnrichmentTables, table_name);
    match get_db().await.get_primary(&key).await {
        Ok(value) => Ok(has_fields(&value)),
        Err(errors::Error::DbError(errors::DbError::KeyNotExists(_))) => Ok(false),
        Err(e) => Err(e),
    }
}

/// The newest stored batch's write time, read from the primary.
pub async fn max_created_at_primary(
    org: &str,
    table_name: &str,
) -> Result<Option<i64>, errors::Error> {
    Ok(Entity::find()
        .select_only()
        .column_as(Column::CreatedAt.max(), "max")
        .filter(Column::Org.eq(org))
        .filter(Column::Name.eq(table_name))
        .into_tuple::<Option<i64>>()
        .one(get_orm_client_rw().await)
        .await?
        .flatten())
}

/// [`get_meta_stats`] from the primary, for a guarded write that updates them in place.
pub async fn get_meta_stats_primary(
    org: &str,
    table_name: &str,
) -> Option<EnrichmentTableMetaStreamStats> {
    let key = format!("{ENRICHMENT_TABLE_META_STREAM_STATS_KEY}/{org}/{table_name}");
    let value = get_db().await.get_primary(&key).await.ok()?;
    serde_json::from_slice(&value)
        .inspect_err(|err| log::error!("Failed to parse meta stream stats: {err}"))
        .ok()
}

/// Get all enrichment table records for a specific organization
///
/// # Arguments
/// * `org` - Organization name
///
/// # Returns
/// * `Result<Vec<EnrichmentTableRecord>, errors::Error>` - List of records or error
pub async fn get_by_org(org: &str) -> Result<Vec<EnrichmentTableRecord>, errors::Error> {
    let client = get_orm_client_ro().await;
    let records = Entity::find()
        .select_only()
        .column(Column::Id)
        .column(Column::Org)
        .column(Column::Name)
        .column(Column::Data)
        .column(Column::CreatedAt)
        .filter(Column::Org.eq(org))
        .order_by(Column::CreatedAt, Order::Desc)
        .into_model::<EnrichmentTableRecord>()
        .all(client)
        .await?;

    Ok(records)
}

/// Check if any enrichment table records exist for a specific organization and table name
///
/// # Arguments
/// * `org` - Organization name
/// * `table_name` - Table name
///
/// # Returns
/// * `Result<bool, errors::Error>` - True if records exist, false otherwise
pub async fn contains(org: &str, table_name: &str) -> Result<bool, errors::Error> {
    let client = get_orm_client_ro().await;
    let record = Entity::find()
        .filter(Column::Org.eq(org))
        .filter(Column::Name.eq(table_name))
        .into_model::<EnrichmentTableRecord>()
        .one(client)
        .await?;

    Ok(record.is_some())
}

/// Get the count of enrichment table records for a specific organization and table name
///
/// # Arguments
/// * `org` - Organization name
/// * `table_name` - Table name
///
/// # Returns
/// * `Result<usize, errors::Error>` - Count of records
pub async fn count_by_org_and_name(org: &str, table_name: &str) -> Result<usize, errors::Error> {
    let client = get_orm_client_ro().await;
    let count = Entity::find()
        .filter(Column::Org.eq(org))
        .filter(Column::Name.eq(table_name))
        .count(client)
        .await?;

    Ok(count as usize)
}

/// Get the total count of enrichment table records
///
/// # Returns
/// * `Result<usize, errors::Error>` - Total count of records
pub async fn count() -> Result<usize, errors::Error> {
    let client = get_orm_client_ro().await;
    let count = Entity::find().count(client).await?;

    Ok(count as usize)
}

/// Clear all enrichment table records
///
/// # Returns
/// * `Result<(), errors::Error>` - Success or error
pub async fn clear() -> Result<(), errors::Error> {
    let client = get_orm_client_rw().await;
    Entity::delete_many().exec(client).await?;

    Ok(())
}

/// Check if the enrichment tables table is empty
///
/// # Returns
/// * `Result<bool, errors::Error>` - True if empty, false otherwise
pub async fn is_empty() -> Result<bool, errors::Error> {
    let count = count().await?;
    Ok(count == 0)
}

/// List all the unique (org_id, table_name) pairs present in the table
///
/// # Returns
/// * `Result<Vec<(String, String)>, errors::Error>` - List of (org_id, table_name) pairs
pub async fn list() -> Result<Vec<(String, String)>, errors::Error> {
    let client = get_orm_client_ro().await;
    let records = Entity::find()
        .select_only()
        .column(Column::Org)
        .column(Column::Name)
        .distinct()
        .into_model::<EnrichmentTableOrgName>()
        .all(client)
        .await?;
    Ok(records
        .iter()
        .map(|r| (r.org.clone(), r.name.clone()))
        .collect())
}

/// Table names of the org.
pub async fn list_names_by_org(org: &str) -> Result<Vec<String>, errors::Error> {
    let client = get_orm_client_ro().await;
    let names = Entity::find()
        .select_only()
        .column(Column::Name)
        .filter(Column::Org.eq(org))
        .distinct()
        .into_tuple::<String>()
        .all(client)
        .await?;
    Ok(names)
}

/// Deletes all enrichment table entries belonging to the given org and returns their names.
pub async fn delete_by_org(org: &str) -> Result<Vec<String>, errors::Error> {
    let client = get_orm_client_rw().await;
    let delete = Entity::delete_many().filter(Column::Org.eq(org));
    Ok(super::delete_returning(client, delete, &[Column::Name]).await?)
}

async fn write_rows_in<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    table_name: &str,
    replace: bool,
    payload: Option<(Vec<u8>, i64)>,
) -> Result<(), errors::Error> {
    if replace {
        Entity::delete_many()
            .filter(Column::Org.eq(org))
            .filter(Column::Name.eq(table_name))
            .exec(conn)
            .await?;
    }
    if let Some((data, created_at)) = payload {
        let record = ActiveModel {
            org: Set(org.to_string()),
            name: Set(table_name.to_string()),
            data: Set(data),
            created_at: Set(created_at),
            ..Default::default()
        };
        Entity::insert(record).exec(conn).await?;
    }
    Ok(())
}

/// Whether a stored schema value, its version list or one schema, has a field in its latest.
fn has_fields(value: &[u8]) -> bool {
    if value.is_empty() {
        return false;
    }
    let latest = match serde_json::from_slice::<Vec<arrow::datatypes::Schema>>(value) {
        Ok(mut versions) => versions.pop(),
        Err(_) => serde_json::from_slice::<arrow::datatypes::Schema>(value).ok(),
    };
    latest.is_some_and(|schema| !schema.fields().is_empty())
}

/// The rows of a batch, or `None` with a logged error when it cannot be parsed.
fn rows_in(record: &EnrichmentTableRecord) -> Option<Vec<serde_json::Value>> {
    match serde_json::from_slice::<serde_json::Value>(&record.data) {
        Ok(serde_json::Value::Array(items)) => Some(items),
        Ok(data) => {
            log::error!("Invalid enrichment data: {data}");
            None
        }
        Err(err) => {
            log::error!("Failed to parse enrichment data: {err}");
            None
        }
    }
}

async fn records_in<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    table_name: &str,
) -> Result<Vec<EnrichmentTableRecord>, errors::Error> {
    Ok(Entity::find()
        .select_only()
        .column(Column::Id)
        .column(Column::Org)
        .column(Column::Name)
        .column(Column::Data)
        .column(Column::CreatedAt)
        .filter(Column::Org.eq(org))
        .filter(Column::Name.eq(table_name))
        .order_by(Column::CreatedAt, Order::Desc)
        .into_model::<EnrichmentTableRecord>()
        .all(conn)
        .await?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_enrichment_table_record_new_sets_org_and_name() {
        let record = EnrichmentTableRecord::new("myorg", "my-table", vec![1, 2, 3]);
        assert_eq!(record.org, "myorg");
        assert_eq!(record.name, "my-table");
        assert_eq!(record.data, vec![1, 2, 3]);
    }

    #[test]
    fn test_enrichment_table_record_new_timestamp_is_positive() {
        let record = EnrichmentTableRecord::new("org", "table", vec![]);
        assert!(record.created_at > 0);
    }

    #[test]
    fn test_enrichment_table_record_new_empty_data() {
        let record = EnrichmentTableRecord::new("org", "table", vec![]);
        assert!(record.data.is_empty());
    }

    #[test]
    fn test_enrichment_table_record_new_large_data() {
        let data: Vec<u8> = (0u8..=255).collect();
        let record = EnrichmentTableRecord::new("org", "table", data.clone());
        assert_eq!(record.data, data);
    }

    #[tokio::test]
    async fn test_org_delete_returns_the_names_it_removed() {
        if !crate::table::testing::meta_store().await {
            return;
        }
        let org = crate::table::testing::unique("t_enrich");
        let other = format!("{org}_other");
        for (org, name) in [(&org, "a"), (&org, "b"), (&other, "a")] {
            add(org, name, b"x".to_vec(), 1).await.unwrap();
        }

        let mut removed = delete_by_org(&org).await.unwrap();
        removed.sort();
        let left = list_names_by_org(&org).await.unwrap();
        let kept = list_names_by_org(&other).await.unwrap();
        delete_by_org(&other).await.unwrap();

        assert_eq!(removed, ["a", "b"]);
        assert!(left.is_empty());
        assert_eq!(kept, ["a"]);
    }
}
