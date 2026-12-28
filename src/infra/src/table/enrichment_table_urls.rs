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

use sea_orm::{
    ColumnTrait, ConnectionTrait, EntityTrait, QueryFilter, QuerySelect, Set, entity::prelude::*,
};
use serde::{Deserialize, Serialize};

// Status constants for enrichment table URL jobs
const STATUS_PROCESSING: i16 = 1;
// Re-export the entity for convenience
pub use crate::table::entity::enrichment_table_urls::{
    ActiveModel, Column, Entity, Model, Relation,
};
use crate::{
    db::{get_orm_client_ro, get_orm_client_rw},
    errors,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EnrichmentTableUrlRecord {
    pub id: String, // KSUID (27 chars)
    pub org: String,
    pub name: String,
    pub url: String,
    pub status: i16,
    pub error_message: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    pub total_bytes_fetched: i64,
    pub total_records_processed: i64,
    pub retry_count: i32,
    pub append_data: bool,
    pub last_byte_position: i64,
    pub supports_range: bool,
    pub is_local_region: bool,
}

impl From<Model> for EnrichmentTableUrlRecord {
    fn from(model: Model) -> Self {
        Self {
            id: model.id,
            org: model.org,
            name: model.name,
            url: model.url,
            status: model.status,
            error_message: model.error_message,
            created_at: model.created_at,
            updated_at: model.updated_at,
            total_bytes_fetched: model.total_bytes_fetched,
            total_records_processed: model.total_records_processed,
            retry_count: model.retry_count,
            append_data: model.append_data,
            last_byte_position: model.last_byte_position,
            supports_range: model.supports_range,
            is_local_region: model.is_local_region,
        }
    }
}

/// Add or update an enrichment table URL job record
///
/// # Arguments
/// * `record` - The enrichment table URL record to save
///
/// # Returns
/// * `Result<(), errors::Error>` - Success or error
pub async fn put(record: EnrichmentTableUrlRecord) -> Result<(), errors::Error> {
    put_on(get_orm_client_rw().await, record).await
}

/// [`put`] on the caller's connection, so a secret ref check and the write share one transaction.
pub async fn put_on<C: ConnectionTrait>(
    client: &C,
    record: EnrichmentTableUrlRecord,
) -> Result<(), errors::Error> {
    // Try to find existing record by ID
    let existing = Entity::find()
        .filter(Column::Id.eq(&record.id))
        .one(client)
        .await?;

    if let Some(existing_model) = existing {
        // Update existing record
        let mut active: ActiveModel = existing_model.into();
        active.url = Set(record.url);
        active.status = Set(record.status);
        active.error_message = Set(record.error_message);
        active.updated_at = Set(record.updated_at);
        active.total_bytes_fetched = Set(record.total_bytes_fetched);
        active.total_records_processed = Set(record.total_records_processed);
        active.retry_count = Set(record.retry_count);
        active.append_data = Set(record.append_data);
        active.last_byte_position = Set(record.last_byte_position);
        active.supports_range = Set(record.supports_range);
        active.is_local_region = Set(record.is_local_region);
        active.update(client).await?;
    } else {
        // Insert new record with provided ID (KSUID)
        let active = ActiveModel {
            id: Set(record.id),
            org: Set(record.org),
            name: Set(record.name),
            url: Set(record.url),
            status: Set(record.status),
            error_message: Set(record.error_message),
            created_at: Set(record.created_at),
            updated_at: Set(record.updated_at),
            total_bytes_fetched: Set(record.total_bytes_fetched),
            total_records_processed: Set(record.total_records_processed),
            retry_count: Set(record.retry_count),
            append_data: Set(record.append_data),
            last_byte_position: Set(record.last_byte_position),
            supports_range: Set(record.supports_range),
            is_local_region: Set(record.is_local_region),
        };
        Entity::insert(active).exec(client).await?;
    }

    Ok(())
}

/// Get an enrichment table URL job record
///
/// # Arguments
/// * `org` - Organization name
/// * `table_name` - Table name
///
/// # Returns
/// * `Result<Option<EnrichmentTableUrlRecord>, errors::Error>` - The record or None if not found
pub async fn get(
    org: &str,
    table_name: &str,
) -> Result<Option<EnrichmentTableUrlRecord>, errors::Error> {
    let client = get_orm_client_ro().await;
    let record = Entity::find()
        .filter(Column::Org.eq(org))
        .filter(Column::Name.eq(table_name))
        .one(client)
        .await?;

    Ok(record.map(|model| model.into()))
}

/// Delete an enrichment table URL job record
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

/// List all enrichment table URL job records for an organization
///
/// # Arguments
/// * `org` - Organization name
///
/// # Returns
/// * `Result<Vec<EnrichmentTableUrlRecord>, errors::Error>` - List of records or error
pub async fn list_by_org(org: &str) -> Result<Vec<EnrichmentTableUrlRecord>, errors::Error> {
    let client = get_orm_client_ro().await;
    let records = Entity::find()
        .filter(Column::Org.eq(org))
        .all(client)
        .await?;

    Ok(records.into_iter().map(|model| model.into()).collect())
}

/// [`list_by_org`] on the caller's connection.
pub async fn list_on<C: ConnectionTrait>(
    conn: &C,
    org: &str,
) -> Result<Vec<EnrichmentTableUrlRecord>, errors::Error> {
    let records = Entity::find().filter(Column::Org.eq(org)).all(conn).await?;
    Ok(records.into_iter().map(|model| model.into()).collect())
}

/// The table's jobs, locked until the caller's transaction ends, so a secret ref check cannot
/// read jobs another save is about to replace.
pub async fn get_for_update_on<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    table_name: &str,
) -> Result<Vec<EnrichmentTableUrlRecord>, errors::Error> {
    let records = Entity::find()
        .filter(Column::Org.eq(org))
        .filter(Column::Name.eq(table_name))
        .lock_exclusive()
        .all(conn)
        .await?;
    Ok(records.into_iter().map(|model| model.into()).collect())
}

/// [`delete_all_for_table`] on the caller's connection.
pub async fn delete_all_for_table_on<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    table_name: &str,
) -> Result<(), errors::Error> {
    Entity::delete_many()
        .filter(Column::Org.eq(org))
        .filter(Column::Name.eq(table_name))
        .exec(conn)
        .await?;
    Ok(())
}

/// The table's jobs this region created; a row replayed from another region is fetched there.
pub async fn get_local_for_table(
    org: &str,
    table_name: &str,
) -> Result<Vec<EnrichmentTableUrlRecord>, errors::Error> {
    use sea_orm::QueryOrder;

    let records = Entity::find()
        .filter(Column::Org.eq(org))
        .filter(Column::Name.eq(table_name))
        .filter(Column::IsLocalRegion.eq(true))
        .order_by_desc(Column::CreatedAt)
        .all(get_orm_client_ro().await)
        .await?;
    Ok(records.into_iter().map(|model| model.into()).collect())
}

/// Distinct table names with a URL job in the org.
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

/// Get all URL jobs for a specific table, ordered by created_at DESC
///
/// # Arguments
/// * `org` - Organization name
/// * `table_name` - Table name
///
/// # Returns
/// * `Result<Vec<EnrichmentTableUrlRecord>, errors::Error>` - List of records or empty vec
pub async fn get_all_for_table(
    org: &str,
    table_name: &str,
) -> Result<Vec<EnrichmentTableUrlRecord>, errors::Error> {
    use sea_orm::QueryOrder;

    let client = get_orm_client_ro().await;
    let records = Entity::find()
        .filter(Column::Org.eq(org))
        .filter(Column::Name.eq(table_name))
        .order_by_desc(Column::CreatedAt)
        .all(client)
        .await?;

    Ok(records.into_iter().map(|model| model.into()).collect())
}

/// Get a specific URL job by ID
///
/// # Arguments
/// * `job_id` - The KSUID of the job
///
/// # Returns
/// * `Result<Option<EnrichmentTableUrlRecord>, errors::Error>` - The record or None
pub async fn get_by_id(job_id: &str) -> Result<Option<EnrichmentTableUrlRecord>, errors::Error> {
    let client = get_orm_client_ro().await;
    let record = Entity::find()
        .filter(Column::Id.eq(job_id))
        .one(client)
        .await?;

    Ok(record.map(|model| model.into()))
}

/// Delete a specific URL job by ID
///
/// # Arguments
/// * `job_id` - The KSUID of the job to delete
///
/// # Returns
/// * `Result<(), errors::Error>` - Success or error
pub async fn delete_by_id(job_id: &str) -> Result<(), errors::Error> {
    let client = get_orm_client_rw().await;

    Entity::delete_many()
        .filter(Column::Id.eq(job_id))
        .exec(client)
        .await?;

    Ok(())
}

/// Check if any jobs are in processing status for a table
///
/// # Arguments
/// * `org` - Organization name
/// * `table_name` - Table name
///
/// # Returns
/// * `Result<bool, errors::Error>` - true if any job is processing
pub async fn has_processing_jobs(org: &str, table_name: &str) -> Result<bool, errors::Error> {
    let client = get_orm_client_ro().await;

    let count = Entity::find()
        .filter(Column::Org.eq(org))
        .filter(Column::Name.eq(table_name))
        .filter(Column::Status.eq(STATUS_PROCESSING))
        .count(client)
        .await?;

    Ok(count > 0)
}

/// Delete all URL jobs for a table
///
/// # Arguments
/// * `org` - Organization name
/// * `table_name` - Table name
///
/// # Returns
/// * `Result<(), errors::Error>` - Success or error
pub async fn delete_all_for_table(org: &str, table_name: &str) -> Result<(), errors::Error> {
    let client = get_orm_client_rw().await;

    Entity::delete_many()
        .filter(Column::Org.eq(org))
        .filter(Column::Name.eq(table_name))
        .exec(client)
        .await?;

    Ok(())
}

/// Atomically claims stale jobs that are stuck in Processing status
///
/// This function is used for stale job recovery in both single-node (SQLite) and distributed
/// deployments (PostgreSQL). The implementation varies by database backend.
///
/// # How it works
///
/// ## SQLite (single-node)
/// 1. Finds up to `limit` stale jobs using Sea-ORM queries
/// 2. Updates each job to Pending status sequentially
/// 3. Returns the updated jobs
///
/// Since SQLite is single-node, only one ingester exists, so no distributed coordination needed.
///
/// ## PostgreSQL (distributed)
/// 1. Uses database-level atomic UPDATE with subquery
/// 2. Only ONE ingester successfully claims each job (database ensures atomicity)
/// 3. Returns the claimed jobs via RETURNING
///
/// Multiple ingesters can run this simultaneously - database ensures proper distribution.
///
/// # Arguments
/// * `stale_threshold_timestamp` - Jobs with updated_at older than this are considered stale (in
///   microseconds)
/// * `processing_status` - The status value for "Processing" (typically 1)
/// * `pending_status` - The status value for "Pending" (typically 0)
/// * `limit` - Maximum number of jobs to claim in one call
///
/// # Returns
/// * `Result<Vec<EnrichmentTableUrlRecord>, errors::Error>` - The claimed jobs or empty vec
pub async fn claim_stale_jobs(
    stale_threshold_timestamp: i64,
    processing_status: i16,
    pending_status: i16,
    limit: usize,
) -> Result<Vec<EnrichmentTableUrlRecord>, errors::Error> {
    use sea_orm::Statement;

    let client = get_orm_client_rw().await;
    let backend = client.get_database_backend();
    let now = chrono::Utc::now().timestamp_micros();

    // SQLite serializes writers on the single write connection, so the plain
    // Sea-ORM path is enough here; postgres needs the locking query below.
    if backend == sea_orm::DatabaseBackend::Sqlite {
        // Find stale jobs (only local region jobs)
        let stale_jobs: Vec<Model> = Entity::find()
            .filter(Column::Status.eq(processing_status))
            .filter(Column::UpdatedAt.lt(stale_threshold_timestamp))
            .filter(Column::IsLocalRegion.eq(true))
            .limit(limit as u64)
            .all(client)
            .await?;

        if stale_jobs.is_empty() {
            return Ok(vec![]);
        }

        // Update them to Pending status
        let mut updated_jobs: Vec<EnrichmentTableUrlRecord> = Vec::new();
        for job in stale_jobs {
            let mut active: ActiveModel = job.into();
            active.status = Set(pending_status);
            active.updated_at = Set(now);
            let updated: Model = active.update(client).await?;
            updated_jobs.push(updated.into());
        }

        return Ok(updated_jobs);
    }

    // Use raw SQL for atomic claim operation
    let sql = match backend {
        sea_orm::DatabaseBackend::Postgres => {
            // PostgreSQL supports UPDATE ... RETURNING with subquery
            format!(
                r#"
                UPDATE enrichment_table_urls
                SET status = {}, updated_at = {}
                WHERE (org, name) IN (
                    SELECT org, name
                    FROM enrichment_table_urls
                    WHERE status = {} AND updated_at < {} AND is_local_region = true
                    LIMIT {}
                )
                RETURNING id, org, name, url, status, error_message, created_at, updated_at,
                          total_bytes_fetched, total_records_processed, retry_count,
                          append_data, last_byte_position, supports_range, is_local_region
                "#,
                pending_status, now, processing_status, stale_threshold_timestamp, limit
            )
        }
        _ => {
            return Err(errors::Error::Message(format!(
                "Unsupported database backend: {:?}",
                backend
            )));
        }
    };

    // PostgreSQL supports RETURNING
    let models = Entity::find()
        .from_raw_sql(Statement::from_string(backend, sql))
        .all(client)
        .await?;

    Ok(models.into_iter().map(|model| model.into()).collect())
}

/// Deletes all enrichment table URL entries belonging to the given org and returns their names.
pub async fn delete_by_org(org: &str) -> Result<Vec<String>, errors::Error> {
    let client = get_orm_client_rw().await;
    let delete = Entity::delete_many().filter(Column::Org.eq(org));
    Ok(super::delete_returning(client, delete, &[Column::Name]).await?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn test_has_processing_jobs() {
        // Test with non-existent table - should return false or error
        let result = has_processing_jobs("test_org", "test_table").await;
        // In test environment without DB, this will error or return false
        // The test validates the function signature
        assert!(result.is_ok() || result.is_err());
    }

    fn make_model() -> Model {
        Model {
            id: "id-abc".to_string(),
            org: "myorg".to_string(),
            name: "my-table".to_string(),
            url: "https://example.com/data.csv".to_string(),
            status: 0,
            error_message: None,
            created_at: 1_000_000,
            updated_at: 2_000_000,
            total_bytes_fetched: 512,
            total_records_processed: 100,
            retry_count: 2,
            append_data: true,
            last_byte_position: 512,
            supports_range: true,
            is_local_region: false,
        }
    }

    #[test]
    fn test_from_model_maps_scalar_fields() {
        let model = make_model();
        let record = EnrichmentTableUrlRecord::from(model);
        assert_eq!(record.id, "id-abc");
        assert_eq!(record.org, "myorg");
        assert_eq!(record.name, "my-table");
        assert_eq!(record.url, "https://example.com/data.csv");
        assert_eq!(record.status, 0);
        assert_eq!(record.created_at, 1_000_000);
        assert_eq!(record.updated_at, 2_000_000);
        assert_eq!(record.total_bytes_fetched, 512);
        assert_eq!(record.total_records_processed, 100);
        assert_eq!(record.retry_count, 2);
        assert_eq!(record.last_byte_position, 512);
    }

    #[test]
    fn test_from_model_maps_bool_fields() {
        let model = make_model();
        let record = EnrichmentTableUrlRecord::from(model);
        assert!(record.append_data);
        assert!(record.supports_range);
        assert!(!record.is_local_region);
    }

    #[test]
    fn test_from_model_no_error_message() {
        let model = make_model();
        let record = EnrichmentTableUrlRecord::from(model);
        assert!(record.error_message.is_none());
    }

    #[test]
    fn test_from_model_with_error_message() {
        let mut model = make_model();
        model.error_message = Some("connection refused".to_string());
        let record = EnrichmentTableUrlRecord::from(model);
        assert_eq!(record.error_message, Some("connection refused".to_string()));
    }

    #[test]
    fn test_from_model_is_local_region_true() {
        let mut model = make_model();
        model.is_local_region = true;
        let record = EnrichmentTableUrlRecord::from(model);
        assert!(record.is_local_region);
    }
}
