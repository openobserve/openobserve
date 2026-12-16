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

//! Table-level CRUD for `anomaly_detection_config`.
//!
//! The critical invariant: every function that writes to an existing row
//! **fetches the row first** so the primary key is `Unchanged` in the
//! resulting `ActiveModel`. This guarantees SeaORM generates a correct
//! `UPDATE … WHERE anomaly_id = ?` rather than silently updating 0 rows.

pub mod cache;

use sea_orm::{
    ActiveModelTrait, ColumnTrait, ConnectionTrait, EntityTrait, IntoActiveModel,
    JsonValue as Json, PaginatorTrait, QueryFilter, QueryOrder, QuerySelect, Set, TransactionTrait,
};

use crate::{
    db::get_orm_client_rw,
    errors::{self, Error},
    table::entity::{anomaly_detection_config, folders},
};

type Model = anomaly_detection_config::Model;
type Result<T> = std::result::Result<T, Error>;
/// `(anomaly_id, org_id, name, folder_id, enabled)`; no detection or run-state column is read.
type SummaryRow = (String, String, String, String, bool);

/// A config's search fields; `folder_id` is the `folders.id` primary key, not the public id.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ConfigSummary {
    pub anomaly_id: String,
    pub org_id: String,
    pub name: String,
    pub folder_id: String,
    pub enabled: bool,
}

impl ConfigSummary {
    fn from_row((anomaly_id, org_id, name, folder_id, enabled): SummaryRow) -> Self {
        Self {
            anomaly_id,
            org_id,
            name,
            folder_id,
            enabled,
        }
    }
}

impl From<&Model> for ConfigSummary {
    fn from(model: &Model) -> Self {
        Self {
            anomaly_id: model.anomaly_id.clone(),
            org_id: model.org_id.clone(),
            name: model.name.clone(),
            folder_id: model.folder_id.clone(),
            enabled: model.enabled,
        }
    }
}

/// Returns a config by its primary key, scoped to `org_id`.
pub async fn get_by_id<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    anomaly_id: &str,
) -> Result<Option<Model>> {
    let model = anomaly_detection_config::Entity::find_by_id(anomaly_id)
        .filter(anomaly_detection_config::Column::OrgId.eq(org_id))
        .one(conn)
        .await
        .map_err(|e| Error::DbError(errors::DbError::SeaORMError(e.to_string())))?;
    Ok(model)
}

/// `(anomaly_id, folder primary key)` of the org's configs among `ids`; other ids are skipped.
pub async fn folder_pks_by_ids<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    ids: &[&str],
) -> Result<Vec<(String, String)>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    anomaly_detection_config::Entity::find()
        .select_only()
        .column(anomaly_detection_config::Column::AnomalyId)
        .column(anomaly_detection_config::Column::FolderId)
        .filter(anomaly_detection_config::Column::OrgId.eq(org_id))
        .filter(anomaly_detection_config::Column::AnomalyId.is_in(ids.iter().copied()))
        .into_tuple::<(String, String)>()
        .all(conn)
        .await
        .map_err(|e| Error::DbError(errors::DbError::SeaORMError(e.to_string())))
}

/// Lists all configs for an organisation, ordered by `created_at` descending.
pub async fn list_by_org<C: ConnectionTrait>(conn: &C, org_id: &str) -> Result<Vec<Model>> {
    let models = anomaly_detection_config::Entity::find()
        .filter(anomaly_detection_config::Column::OrgId.eq(org_id))
        .order_by_desc(anomaly_detection_config::Column::CreatedAt)
        .all(conn)
        .await
        .map_err(|e| Error::DbError(errors::DbError::SeaORMError(e.to_string())))?;
    Ok(models)
}

/// `(org, name)` of each config whose template override is `template`; `None` is every org.
pub async fn names_using_template<C: ConnectionTrait>(
    conn: &C,
    org_id: Option<&str>,
    template: &str,
) -> Result<Vec<(String, String)>> {
    let mut query = anomaly_detection_config::Entity::find()
        .select_only()
        .column(anomaly_detection_config::Column::OrgId)
        .column(anomaly_detection_config::Column::Name)
        .filter(anomaly_detection_config::Column::Template.eq(template));
    if let Some(org) = org_id {
        query = query.filter(anomaly_detection_config::Column::OrgId.eq(org));
    }
    query
        .order_by_asc(anomaly_detection_config::Column::Name)
        .into_tuple::<(String, String)>()
        .all(conn)
        .await
        .map_err(|e| Error::DbError(errors::DbError::SeaORMError(e.to_string())))
}

/// The template each config in scope names, one entry per config, for the template list's usage
/// counts.
pub async fn templates_in_use<C: ConnectionTrait>(
    conn: &C,
    org_id: Option<&str>,
) -> Result<Vec<String>> {
    let mut query = anomaly_detection_config::Entity::find()
        .select_only()
        .column(anomaly_detection_config::Column::Template)
        .filter(anomaly_detection_config::Column::Template.is_not_null());
    if let Some(org) = org_id {
        query = query.filter(anomaly_detection_config::Column::OrgId.eq(org));
    }
    query
        .into_tuple::<Option<String>>()
        .all(conn)
        .await
        .map(|rows| rows.into_iter().flatten().collect())
        .map_err(|e| Error::DbError(errors::DbError::SeaORMError(e.to_string())))
}

/// Configs in a folder, by the `folders.id` key they store.
pub async fn count_in_folder<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    folder_pk: &str,
) -> Result<u64> {
    anomaly_detection_config::Entity::find()
        .filter(anomaly_detection_config::Column::OrgId.eq(org_id))
        .filter(anomaly_detection_config::Column::FolderId.eq(folder_pk))
        .count(conn)
        .await
        .map_err(|e| Error::DbError(errors::DbError::SeaORMError(e.to_string())))
}

/// Lists all enabled configs across all organisations.
/// Used by startup recovery to re-create any missing detection triggers.
pub async fn list_all_enabled<C: ConnectionTrait>(conn: &C) -> Result<Vec<Model>> {
    let models = anomaly_detection_config::Entity::find()
        .filter(anomaly_detection_config::Column::Enabled.eq(true))
        .all(conn)
        .await
        .map_err(|e| Error::DbError(errors::DbError::SeaORMError(e.to_string())))?;
    Ok(models)
}

/// Inserts a new config row.
///
/// Verifies the referenced folder exists inside the same transaction, matching
/// the pattern used by `alerts::create` and `dashboards::create`.
///
/// Returns an error if the folder does not exist or if a row with the same
/// primary key already exists. Use `create_if_not_exists` for idempotent inserts.
pub async fn create<C: TransactionTrait + ConnectionTrait>(
    conn: &C,
    config: Model,
) -> Result<Model> {
    let txn = conn.begin().await?;

    let folder_exists = folders::Entity::find_by_id(&config.folder_id)
        .one(&txn)
        .await
        .map_err(|e| Error::DbError(errors::DbError::SeaORMError(e.to_string())))?
        .is_some();
    if !folder_exists {
        return Err(Error::DbError(errors::DbError::PutAnomalyConfig(
            errors::PutAnomalyConfigError::FolderDoesNotExist,
        )));
    }

    let anomaly_id = config.anomaly_id.clone();
    log::info!("[anomaly_detection_config] create: inserting id={anomaly_id}");
    let result = anomaly_detection_config::Entity::insert(into_active_model(config))
        .exec_with_returning(&txn)
        .await
        .map_err(|e| Error::DbError(errors::DbError::SeaORMError(e.to_string())))?;
    txn.commit().await?;
    log::info!("[anomaly_detection_config] create: inserted id={anomaly_id}");
    publish_put(ConfigSummary::from(&result)).await;
    Ok(result)
}

/// Inserts a new config row. Skips silently if a row with the same primary key
/// already exists (idempotent — matches the alerts Create handler behaviour).
pub async fn create_if_not_exists<C: TransactionTrait + ConnectionTrait>(
    conn: &C,
    config: Model,
) -> Result<()> {
    let txn = conn.begin().await?;

    let anomaly_id = config.anomaly_id.clone();
    let summary = ConfigSummary::from(&config);
    let exists = anomaly_detection_config::Entity::find_by_id(&anomaly_id)
        .one(&txn)
        .await
        .map_err(|e| Error::DbError(errors::DbError::SeaORMError(e.to_string())))?
        .is_some();

    if exists {
        log::debug!(
            "[anomaly_detection_config] create_if_not_exists: skipping, row already exists id={anomaly_id}"
        );
    } else {
        anomaly_detection_config::Entity::insert(into_active_model(config))
            .exec(&txn)
            .await
            .map_err(|e| Error::DbError(errors::DbError::SeaORMError(e.to_string())))?;
        log::debug!("[anomaly_detection_config] create_if_not_exists: inserted id={anomaly_id}");
    }

    txn.commit().await?;
    if !exists {
        publish_put(summary).await;
    }
    Ok(())
}

/// Updates an existing config row with all fields from `incoming`.
///
/// Fetches the current DB row first so the `ActiveModel` PK is `Unchanged`,
/// guaranteeing SeaORM generates `UPDATE … WHERE anomaly_id = ?`.
///
/// Returns an error if the row does not exist.
pub async fn update<C: TransactionTrait + ConnectionTrait>(
    conn: &C,
    incoming: Model,
) -> Result<Model> {
    let txn = conn.begin().await?;

    let existing = anomaly_detection_config::Entity::find_by_id(&incoming.anomaly_id)
        .one(&txn)
        .await
        .map_err(|e| Error::DbError(errors::DbError::SeaORMError(e.to_string())))?
        .ok_or_else(|| {
            Error::DbError(errors::DbError::SeaORMError(format!(
                "anomaly config not found: {}",
                incoming.anomaly_id
            )))
        })?;

    // If folder is changing, verify the new folder exists — matches alerts::update behaviour.
    if existing.folder_id != incoming.folder_id {
        let folder_exists = folders::Entity::find_by_id(&incoming.folder_id)
            .one(&txn)
            .await
            .map_err(|e| Error::DbError(errors::DbError::SeaORMError(e.to_string())))?
            .is_some();
        if !folder_exists {
            return Err(Error::DbError(errors::DbError::PutAnomalyConfig(
                errors::PutAnomalyConfigError::FolderDoesNotExist,
            )));
        }
    }

    let mut active = existing.into_active_model();
    patch_all_fields(&mut active, incoming);

    let updated: Model = active
        .update(&txn)
        .await
        .map_err(|e| Error::DbError(errors::DbError::SeaORMError(e.to_string())))?;

    txn.commit().await?;
    publish_put(ConfigSummary::from(&updated)).await;
    Ok(updated)
}

/// Saves a partial edit and publishes it; a plain connection keeps the event after the commit.
pub async fn save_changes(
    conn: &sea_orm::DatabaseConnection,
    active: anomaly_detection_config::ActiveModel,
) -> Result<Model> {
    let updated: Model = active
        .update(conn)
        .await
        .map_err(|e| Error::DbError(errors::DbError::SeaORMError(e.to_string())))?;
    publish_put(ConfigSummary::from(&updated)).await;
    Ok(updated)
}

/// Stores a config row — updates if it exists, inserts if it doesn't.
/// Matches HTTP PUT semantics: "store this resource regardless of whether it
/// already exists." Used by the super-cluster ConfigUpdate handler to stay in
/// sync even when the ConfigCreate message was never received.
pub async fn put<C: TransactionTrait + ConnectionTrait>(
    conn: &C,
    incoming: Model,
) -> Result<Model> {
    let txn = conn.begin().await?;

    let anomaly_id = incoming.anomaly_id.clone();
    let existing = anomaly_detection_config::Entity::find_by_id(&anomaly_id)
        .one(&txn)
        .await
        .map_err(|e| Error::DbError(errors::DbError::SeaORMError(e.to_string())))?;

    let result: Model = if let Some(existing) = existing {
        log::debug!("[anomaly_detection_config] put: updating existing row id={anomaly_id}");
        let mut active = existing.into_active_model();
        patch_all_fields(&mut active, incoming);
        let updated = active
            .update(&txn)
            .await
            .map_err(|e| Error::DbError(errors::DbError::SeaORMError(e.to_string())))?;
        log::debug!("[anomaly_detection_config] put: update done id={anomaly_id}");
        updated
    } else {
        log::debug!("[anomaly_detection_config] put: row not found, inserting id={anomaly_id}");
        let inserted = anomaly_detection_config::Entity::insert(into_active_model(incoming))
            .exec_with_returning(&txn)
            .await
            .map_err(|e| Error::DbError(errors::DbError::SeaORMError(e.to_string())))?;
        log::debug!("[anomaly_detection_config] put: insert done id={anomaly_id}");
        inserted
    };

    txn.commit().await?;
    publish_put(ConfigSummary::from(&result)).await;
    Ok(result)
}

/// Deletes a config by `anomaly_id` + `org_id` and returns whether a row went; the caller
/// publishes once it commits, since the event write needs the connection a transaction holds.
pub async fn delete<C: ConnectionTrait>(conn: &C, org_id: &str, anomaly_id: &str) -> Result<bool> {
    let deleted = anomaly_detection_config::Entity::delete_many()
        .filter(anomaly_detection_config::Column::AnomalyId.eq(anomaly_id))
        .filter(anomaly_detection_config::Column::OrgId.eq(org_id))
        .exec(conn)
        .await
        .map_err(|e| Error::DbError(errors::DbError::SeaORMError(e.to_string())))?;
    Ok(deleted.rows_affected > 0)
}

/// Deletes the config and the detector's Slack thread and watermark rows together, so a
/// thread row never outlives its detector (an anomaly id is a KSUID, never an alert id).
pub async fn delete_with_slack_rows<C: TransactionTrait + ConnectionTrait>(
    conn: &C,
    org_id: &str,
    anomaly_id: &str,
) -> Result<()> {
    let txn = conn.begin().await?;
    delete(&txn, org_id, anomaly_id).await?;
    crate::table::slack_alert_messages::delete_by_alert_with(&txn, org_id, anomaly_id).await?;
    txn.commit().await?;
    // Sent even when no row went, so a retry clears a key an earlier failed send left.
    publish_delete(org_id, anomaly_id).await;
    Ok(())
}

pub async fn delete_by_org<C: ConnectionTrait>(conn: &C, org_id: &str) -> Result<()> {
    // Events go first: a failed one leaves the rows, so the teardown retry finds them again.
    let listed = anomaly_detection_config::Entity::find()
        .select_only()
        .column(anomaly_detection_config::Column::AnomalyId)
        .filter(anomaly_detection_config::Column::OrgId.eq(org_id))
        .into_tuple::<String>()
        .all(conn)
        .await
        .map_err(|e| Error::DbError(errors::DbError::SeaORMError(e.to_string())))?;
    for id in &listed {
        crate::coordinator::anomaly_detection::emit_delete_event(org_id, id).await?;
    }
    let delete = anomaly_detection_config::Entity::delete_many()
        .filter(anomaly_detection_config::Column::OrgId.eq(org_id));
    let ids: Vec<String> = crate::table::delete_returning(
        conn,
        delete,
        &[anomaly_detection_config::Column::AnomalyId],
    )
    .await
    .map_err(|e| Error::DbError(errors::DbError::SeaORMError(e.to_string())))?;
    for id in &ids {
        publish_delete(org_id, id).await;
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/// `Status::Training` in the enterprise scheduler, which owns this column's values.
const STATUS_TRAINING: i32 = 2;

/// Sent after the write is durable; a failure is logged because the row already changed.
/// Cached first: the event's re-read of the primary must land last, in case a delete raced.
async fn publish_put(summary: ConfigSummary) {
    let (org_id, anomaly_id) = (summary.org_id.clone(), summary.anomaly_id.clone());
    cache::upsert(summary);
    if let Err(e) =
        crate::coordinator::anomaly_detection::emit_put_event(&org_id, &anomaly_id).await
    {
        log::error!("[anomaly_detection_config] put event failed for {org_id}/{anomaly_id}: {e}");
    }
}

async fn publish_delete(org_id: &str, anomaly_id: &str) {
    cache::remove(org_id, anomaly_id);
    if let Err(e) =
        crate::coordinator::anomaly_detection::emit_delete_event(org_id, anomaly_id).await
    {
        log::error!(
            "[anomaly_detection_config] delete event failed for {org_id}/{anomaly_id}: {e}"
        );
    }
}

/// Every config of every org, read from the primary for the cache load.
async fn list_summaries_primary() -> Result<Vec<ConfigSummary>> {
    list_summaries_with(get_orm_client_rw().await).await
}

/// One config's [`ConfigSummary`], read from the primary for a put event.
async fn get_summary_primary(org_id: &str, anomaly_id: &str) -> Result<Option<ConfigSummary>> {
    get_summary_with(get_orm_client_rw().await, org_id, anomaly_id).await
}

async fn list_summaries_with<C: ConnectionTrait>(conn: &C) -> Result<Vec<ConfigSummary>> {
    let rows: Vec<SummaryRow> = summaries_select()
        .into_tuple()
        .all(conn)
        .await
        .map_err(|e| Error::DbError(errors::DbError::SeaORMError(e.to_string())))?;
    Ok(rows.into_iter().map(ConfigSummary::from_row).collect())
}

async fn get_summary_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    anomaly_id: &str,
) -> Result<Option<ConfigSummary>> {
    let row: Option<SummaryRow> = summaries_select()
        .filter(anomaly_detection_config::Column::OrgId.eq(org_id))
        .filter(anomaly_detection_config::Column::AnomalyId.eq(anomaly_id))
        .into_tuple()
        .one(conn)
        .await
        .map_err(|e| Error::DbError(errors::DbError::SeaORMError(e.to_string())))?;
    Ok(row.map(ConfigSummary::from_row))
}

fn summaries_select() -> sea_orm::Select<anomaly_detection_config::Entity> {
    anomaly_detection_config::Entity::find()
        .select_only()
        .columns([
            anomaly_detection_config::Column::AnomalyId,
            anomaly_detection_config::Column::OrgId,
            anomaly_detection_config::Column::Name,
            anomaly_detection_config::Column::FolderId,
            anomaly_detection_config::Column::Enabled,
        ])
}

/// Overwrites every non-PK field of `active` with the values from `src`.
/// `created_at` is intentionally excluded — it must never be overwritten.
fn patch_all_fields(active: &mut anomaly_detection_config::ActiveModel, src: Model) {
    // D10 (§4.2): read before the interval below is overwritten with the peer's value.
    let cursor = guarded_cursor(
        stored_field(&active.last_processed_timestamp).flatten(),
        stored_field(&active.histogram_interval),
        src.last_processed_timestamp,
        &src.histogram_interval,
    );
    let shape_changed = model_shape_differs(active, &src);
    active.org_id = Set(src.org_id);
    active.stream_name = Set(src.stream_name);
    active.stream_type = Set(src.stream_type);
    active.enabled = Set(src.enabled);
    active.name = Set(src.name);
    active.description = Set(src.description);
    active.query_mode = Set(src.query_mode);
    active.filters = Set(normalize_filters(src.filters));
    active.custom_sql = Set(src.custom_sql);
    active.detection_function = Set(src.detection_function);
    active.histogram_interval = Set(src.histogram_interval);
    active.schedule_interval = Set(src.schedule_interval);
    active.detection_window_seconds = Set(src.detection_window_seconds);
    active.training_window_days = Set(src.training_window_days);
    active.retrain_interval_days = Set(src.retrain_interval_days);
    active.threshold = Set(src.threshold);
    active.alert_budget_per_day = Set(src.alert_budget_per_day);
    active.level_half_width_seconds = Set(src.level_half_width_seconds);
    active.band_width = Set(src.band_width);
    active.alert_direction = Set(src.alert_direction);
    active.alert_window_buckets = Set(src.alert_window_buckets);
    active.alert_window_fire_pct = Set(src.alert_window_fire_pct);
    active.alert_window_recover_pct = Set(src.alert_window_recover_pct);
    active.band_grouping = Set(src.band_grouping);
    active.band_k = Set(src.band_k);
    active.seasonality = Set(src.seasonality);
    active.is_trained = Set(src.is_trained);
    // Both regions claimed the same query: each keeps its token, or neither could publish. A new
    // query replaces the token, so an attempt on the old query cannot publish against it.
    if shape_changed
        || stored_field(&active.status) != Some(STATUS_TRAINING)
        || src.status != STATUS_TRAINING
    {
        active.training_started_at = Set(src.training_started_at);
    }
    active.training_completed_at = Set(src.training_completed_at);
    active.last_error = Set(src.last_error);
    active.last_processed_timestamp = Set(cursor);
    active.current_model_version = Set(src.current_model_version);
    active.rcf_num_trees = Set(src.rcf_num_trees);
    active.rcf_tree_size = Set(src.rcf_tree_size);
    active.rcf_shingle_size = Set(src.rcf_shingle_size);
    active.alert_enabled = Set(src.alert_enabled);
    active.alert_destinations = Set(src.alert_destinations);
    active.template = Set(src.template);
    active.folder_id = Set(src.folder_id);
    active.owner = Set(src.owner);
    active.status = Set(src.status);
    active.last_updated = Set(src.last_updated);
    active.updated_at = Set(src.updated_at);
    // created_at is NOT patched — it is set once at insert time and never changed.
    // retries is NOT patched: a peer's count would push this region into an unearned backoff.
    // last_failed_at is NOT patched: a replicated anchor can only corrupt the local backoff.
    // last_alert_fired_at is NOT patched either: each region alerts to its own
    // destinations, so a peer's fire time must not suppress a local alert.
    // last_recovery_notified_at is NOT patched, for the same reason one step later: a peer's
    // pending mark would recover an alert this region's destinations never received.
    // detection_lease_us is NOT patched: it is this region's in-flight detection run.
    // The old backoff judged a query this row no longer runs, so it must not delay the new one.
    if shape_changed {
        active.retries = Set(0);
        active.last_failed_at = Set(None);
    }
}

/// Whether a peer's row changes what the trained model describes.
fn model_shape_differs(active: &anomaly_detection_config::ActiveModel, src: &Model) -> bool {
    let rows = |v: Option<&Json>| v.and_then(|v| v.as_array()).cloned().unwrap_or_default();
    stored_field(&active.query_mode).is_some_and(|mode| mode != src.query_mode)
        || stored_field(&active.filters)
            .is_some_and(|filters| rows(filters.as_ref()) != rows(src.filters.as_ref()))
        || stored_field(&active.custom_sql).is_some_and(|sql| sql != src.custom_sql)
        || stored_field(&active.detection_function)
            .is_some_and(|function| function != src.detection_function)
        || stored_field(&active.histogram_interval)
            .is_some_and(|interval| interval != src.histogram_interval)
}

/// D10: a replicated apply never rewinds the cursor; only an interval edit's reset (§4.2) may.
fn guarded_cursor(
    stored_cursor: Option<i64>,
    stored_interval: Option<String>,
    incoming_cursor: Option<i64>,
    incoming_interval: &str,
) -> Option<i64> {
    if stored_interval.is_some_and(|stored| stored != incoming_interval) {
        return incoming_cursor;
    }
    match (stored_cursor, incoming_cursor) {
        (Some(stored), Some(incoming)) => Some(stored.max(incoming)),
        (Some(stored), None) => Some(stored),
        (None, incoming) => incoming,
    }
}

/// The value the apply would overwrite; `NotSet` means no fetched row backs the field.
fn stored_field<V>(value: &sea_orm::ActiveValue<V>) -> Option<V>
where
    V: Clone + Into<sea_orm::Value>,
{
    match value {
        sea_orm::ActiveValue::Set(v) | sea_orm::ActiveValue::Unchanged(v) => Some(v.clone()),
        sea_orm::ActiveValue::NotSet => None,
    }
}

/// Collapses the `filters` shapes that mean "no filters" to NULL, on every model-based write.
fn normalize_filters(filters: Option<Json>) -> Option<Json> {
    match filters {
        Some(Json::Null) => None,
        Some(Json::Object(ref map)) if map.is_empty() => None,
        other => other,
    }
}

/// Converts a `Model` into a fully-`Set` `ActiveModel` for inserts.
fn into_active_model(mut m: Model) -> anomaly_detection_config::ActiveModel {
    m.filters = normalize_filters(m.filters);
    // Held local like patch_all_fields does: a new row inherits no peer's anchor.
    m.retries = 0;
    m.last_failed_at = None;
    m.last_alert_fired_at = None;
    m.last_recovery_notified_at = None;
    m.detection_lease_us = None;
    // For inserts the PK must be Set (it is not auto-increment).
    // `into_active_model()` sets every field including PK as Set, which is
    // correct for INSERT — only UPDATE requires the PK to be Unchanged.
    m.into_active_model()
}

#[cfg(test)]
mod tests {
    use sea_orm::{IntoActiveModel, Iterable as _};

    use super::*;

    /// Whether a super-cluster peer's row is allowed to overwrite a column locally.
    enum Scope {
        PrimaryKey,
        Replicated,
        RegionLocal,
        Immutable,
        /// Behaves region-local only because `patch_all_fields` omits it — a gap, not a decision.
        KnownGap,
    }

    fn make_model(anomaly_id: &str, org_id: &str) -> Model {
        Model {
            anomaly_id: anomaly_id.to_string(),
            org_id: org_id.to_string(),
            stream_name: "default".to_string(),
            stream_type: "logs".to_string(),
            enabled: true,
            name: "test-config".to_string(),
            description: None,
            query_mode: "sql".to_string(),
            filters: None,
            custom_sql: None,
            detection_function: "rcf".to_string(),
            histogram_interval: "1h".to_string(),
            schedule_interval: "5m".to_string(),
            detection_window_seconds: 3600,
            training_window_days: 7,
            retrain_interval_days: 1,
            threshold: 95,
            alert_budget_per_day: None,
            level_half_width_seconds: None,
            band_width: None,
            alert_direction: None,
            alert_window_buckets: None,
            alert_window_fire_pct: None,
            alert_window_recover_pct: None,
            band_grouping: None,
            band_k: None,
            seasonality: "none".to_string(),
            is_trained: false,
            training_started_at: None,
            training_completed_at: None,
            last_error: None,
            last_processed_timestamp: None,
            current_model_version: 0,
            rcf_num_trees: 50,
            rcf_tree_size: 256,
            rcf_shingle_size: 8,
            alert_enabled: false,
            alert_destinations: None,
            folder_id: "folder-1".to_string(),
            owner: None,
            priority: None,
            tags: None,
            status: 0,
            retries: 0,
            last_failed_at: None,
            last_alert_fired_at: None,
            last_recovery_notified_at: None,
            template: None,
            detection_lease_us: None,
            last_updated: 0,
            created_at: 1_000_000,
            updated_at: 1_000_000,
        }
    }

    #[test]
    fn test_patch_all_fields_overwrites_org_id() {
        let original = make_model("anom-1", "org-original");
        let mut active = original.into_active_model();
        let replacement = make_model("anom-1", "org-replaced");
        patch_all_fields(&mut active, replacement);
        assert_eq!(active.org_id.unwrap(), "org-replaced");
    }

    #[test]
    fn test_patch_all_fields_does_not_change_created_at() {
        let original = make_model("anom-1", "org");
        let created_at_before = original.created_at;
        let mut active = original.into_active_model();
        let mut replacement = make_model("anom-1", "org");
        replacement.created_at = 9_999_999;
        patch_all_fields(&mut active, replacement);
        // created_at must remain as the original value (not patched)
        assert_eq!(active.created_at.unwrap(), created_at_before);
    }

    #[test]
    fn test_patch_all_fields_updates_enabled_and_status() {
        let original = make_model("anom-1", "org");
        let mut active = original.into_active_model();
        let mut replacement = make_model("anom-1", "org");
        replacement.enabled = false;
        replacement.status = 3;
        patch_all_fields(&mut active, replacement);
        assert!(!active.enabled.unwrap());
        assert_eq!(active.status.unwrap(), 3);
    }

    #[test]
    fn test_normalize_filters_collapses_the_no_filter_shapes() {
        assert_eq!(normalize_filters(None), None);
        assert_eq!(normalize_filters(Some(Json::Null)), None);
        assert_eq!(normalize_filters(Some(serde_json::json!({}))), None);
    }

    #[test]
    fn test_normalize_filters_leaves_every_other_value_alone() {
        let empty_array = serde_json::json!([]);
        assert_eq!(
            normalize_filters(Some(empty_array.clone())),
            Some(empty_array)
        );
        let rows = serde_json::json!([{"field": "a", "operator": "=", "value": "b"}]);
        assert_eq!(normalize_filters(Some(rows.clone())), Some(rows));
        // Not silently dropped: the read path must still reject it rather than widen the query.
        let populated_object = serde_json::json!({"a": "b"});
        assert_eq!(
            normalize_filters(Some(populated_object.clone())),
            Some(populated_object)
        );
    }

    /// A legacy `{}` must not survive a clone or a super-cluster replication into a new row.
    #[test]
    fn test_into_active_model_normalizes_a_legacy_empty_object() {
        let mut m = make_model("id", "org");
        m.filters = Some(serde_json::json!({}));
        let active = into_active_model(m);
        assert_eq!(
            active.filters.into_value(),
            Some(sea_orm::Value::Json(None))
        );
    }

    #[test]
    fn test_patch_all_fields_normalizes_a_legacy_empty_object() {
        let mut active = make_model("id", "org").into_active_model();
        let mut src = make_model("id", "org");
        src.filters = Some(serde_json::json!({}));
        patch_all_fields(&mut active, src);
        assert_eq!(
            active.filters.into_value(),
            Some(sea_orm::Value::Json(None))
        );
    }

    #[test]
    fn test_into_active_model_sets_pk() {
        let m = make_model("anom-pk", "org");
        let active = into_active_model(m);
        assert_eq!(active.anomaly_id.unwrap(), "anom-pk");
    }

    #[test]
    fn test_patch_all_fields_updates_numeric_params() {
        let original = make_model("anom-1", "org");
        let mut active = original.into_active_model();
        let mut replacement = make_model("anom-1", "org");
        replacement.threshold = 99;
        replacement.rcf_num_trees = 100;
        replacement.rcf_tree_size = 512;
        replacement.rcf_shingle_size = 16;
        replacement.training_window_days = 30;
        replacement.retrain_interval_days = 7;
        patch_all_fields(&mut active, replacement);
        assert_eq!(active.threshold.unwrap(), 99);
        assert_eq!(active.rcf_num_trees.unwrap(), 100);
        assert_eq!(active.rcf_tree_size.unwrap(), 512);
        assert_eq!(active.rcf_shingle_size.unwrap(), 16);
        assert_eq!(active.training_window_days.unwrap(), 30);
        assert_eq!(active.retrain_interval_days.unwrap(), 7);
    }

    #[test]
    fn test_patch_all_fields_updates_string_fields() {
        let original = make_model("anom-1", "org");
        let mut active = original.into_active_model();
        let mut replacement = make_model("anom-1", "org");
        replacement.stream_name = "new-stream".to_string();
        replacement.stream_type = "metrics".to_string();
        replacement.seasonality = "daily".to_string();
        replacement.detection_function = "zscore".to_string();
        patch_all_fields(&mut active, replacement);
        assert_eq!(active.stream_name.unwrap(), "new-stream");
        assert_eq!(active.stream_type.unwrap(), "metrics");
        assert_eq!(active.seasonality.unwrap(), "daily");
        assert_eq!(active.detection_function.unwrap(), "zscore");
    }

    /// The budget is user-authored sensitivity config, so a peer's value must replicate —
    /// in both directions, including back to NULL (budget cleared = percentile mode).
    #[test]
    fn test_patch_all_fields_replicates_the_alert_budget() {
        let original = make_model("anom-1", "org");
        let mut active = original.into_active_model();
        let mut replacement = make_model("anom-1", "org");
        replacement.alert_budget_per_day = Some(1.0 / 7.0);
        patch_all_fields(&mut active, replacement);
        assert_eq!(
            active.alert_budget_per_day.clone().unwrap(),
            Some(1.0 / 7.0)
        );

        let mut cleared = make_model("anom-1", "org");
        cleared.alert_budget_per_day = None;
        patch_all_fields(&mut active, cleared);
        assert_eq!(active.alert_budget_per_day.unwrap(), None);
    }

    /// A peer's ConfigUpdate must not move this region's retry anchor: it never trained.
    #[test]
    fn test_patch_all_fields_leaves_last_failed_at_alone() {
        let mut original = make_model("anom-1", "org");
        original.last_failed_at = Some(1_700_000_000_000_000);
        let mut active = original.into_active_model();

        let mut replicated = make_model("anom-1", "org");
        replicated.last_failed_at = None;
        patch_all_fields(&mut active, replicated);

        assert_eq!(active.last_failed_at.unwrap(), Some(1_700_000_000_000_000));
    }

    #[test]
    fn test_into_active_model_sets_the_representative_fields() {
        let m = make_model("anom-all", "org-all");
        let active = into_active_model(m);
        assert_eq!(active.anomaly_id.unwrap(), "anom-all");
        assert_eq!(active.org_id.unwrap(), "org-all");
        assert_eq!(active.stream_name.unwrap(), "default");
        assert!(active.enabled.unwrap());
        assert_eq!(active.threshold.unwrap(), 95);
    }

    /// The super-cluster broadcasts whole rows, so this list is the only thing keeping a
    /// region-local column from being clobbered by a peer. Adding a column breaks this
    /// destructure and forces the replicated-vs-region-local decision to be made here.
    #[allow(unused_variables)]
    fn replication_scope(m: Model) -> Vec<(&'static str, Scope)> {
        let Model {
            anomaly_id,
            org_id,
            stream_name,
            stream_type,
            enabled,
            name,
            description,
            query_mode,
            filters,
            custom_sql,
            detection_function,
            histogram_interval,
            schedule_interval,
            detection_window_seconds,
            training_window_days,
            retrain_interval_days,
            threshold,
            alert_budget_per_day,
            level_half_width_seconds,
            band_width,
            alert_direction,
            alert_window_buckets,
            alert_window_fire_pct,
            alert_window_recover_pct,
            band_grouping,
            band_k,
            seasonality,
            is_trained,
            training_started_at,
            training_completed_at,
            last_error,
            last_processed_timestamp,
            current_model_version,
            rcf_num_trees,
            rcf_tree_size,
            rcf_shingle_size,
            alert_enabled,
            alert_destinations,
            folder_id,
            owner,
            priority,
            tags,
            status,
            retries,
            last_failed_at,
            last_alert_fired_at,
            last_recovery_notified_at,
            template,
            detection_lease_us,
            last_updated,
            created_at,
            updated_at,
        } = m;
        vec![
            ("anomaly_id", Scope::PrimaryKey),
            ("org_id", Scope::Replicated),
            ("stream_name", Scope::Replicated),
            ("stream_type", Scope::Replicated),
            ("enabled", Scope::Replicated),
            ("name", Scope::Replicated),
            ("description", Scope::Replicated),
            ("query_mode", Scope::Replicated),
            ("filters", Scope::Replicated),
            ("custom_sql", Scope::Replicated),
            ("detection_function", Scope::Replicated),
            ("histogram_interval", Scope::Replicated),
            ("schedule_interval", Scope::Replicated),
            ("detection_window_seconds", Scope::Replicated),
            ("training_window_days", Scope::Replicated),
            ("retrain_interval_days", Scope::Replicated),
            ("threshold", Scope::Replicated),
            // User-authored sensitivity config like `threshold`; peers must read the same budget.
            ("alert_budget_per_day", Scope::Replicated),
            // User-authored fit config like `threshold`; a peer must fit the same bandwidth.
            ("level_half_width_seconds", Scope::Replicated),
            // User-authored delivery config like `threshold`; peers must gate alerts the same way.
            ("band_width", Scope::Replicated),
            ("alert_direction", Scope::Replicated),
            ("alert_window_buckets", Scope::Replicated),
            ("alert_window_fire_pct", Scope::Replicated),
            ("alert_window_recover_pct", Scope::Replicated),
            // Training output like `seasonality`, which replicates with the model it describes.
            ("band_grouping", Scope::Replicated),
            ("band_k", Scope::Replicated),
            ("seasonality", Scope::Replicated),
            ("is_trained", Scope::Replicated),
            ("training_started_at", Scope::Replicated),
            ("training_completed_at", Scope::Replicated),
            ("last_error", Scope::Replicated),
            // D10: forward-only unless the interval changed; this fixture changes it.
            ("last_processed_timestamp", Scope::Replicated),
            ("current_model_version", Scope::Replicated),
            ("rcf_num_trees", Scope::Replicated),
            ("rcf_tree_size", Scope::Replicated),
            ("rcf_shingle_size", Scope::Replicated),
            ("alert_enabled", Scope::Replicated),
            ("alert_destinations", Scope::Replicated),
            ("folder_id", Scope::Replicated),
            ("owner", Scope::Replicated),
            // User-authored config like `owner`, so these should replicate; patch_all_fields omits
            // them today and this pins that gap rather than blessing it.
            ("priority", Scope::KnownGap),
            ("tags", Scope::KnownGap),
            ("status", Scope::Replicated),
            // P0.7: paired with last_failed_at, or regions back off on each other's failures.
            ("retries", Scope::RegionLocal),
            ("last_failed_at", Scope::RegionLocal),
            // P0.3: one region's alert must never silence another region's cooldown.
            ("last_alert_fired_at", Scope::RegionLocal),
            // Pending state for an alert this region delivered; a peer's mark would recover
            // an alert local destinations never received, or cancel one they did.
            ("last_recovery_notified_at", Scope::RegionLocal),
            // User-authored delivery config like `alert_destinations`.
            ("template", Scope::Replicated),
            // A peer's in-flight run must neither block nor release this region's detection.
            ("detection_lease_us", Scope::RegionLocal),
            ("last_updated", Scope::Replicated),
            ("created_at", Scope::Immutable),
            ("updated_at", Scope::Replicated),
        ]
    }

    /// Every field carries a distinct value from `make_model`, so "changed" is unambiguous.
    fn peer_model() -> Model {
        Model {
            anomaly_id: "anom-1".to_string(),
            org_id: "peer-org".to_string(),
            stream_name: "peer-stream".to_string(),
            stream_type: "metrics".to_string(),
            enabled: false,
            name: "peer-config".to_string(),
            description: Some("peer".to_string()),
            query_mode: "filters".to_string(),
            filters: Some(serde_json::json!([{"field": "peer"}])),
            custom_sql: Some("select 1".to_string()),
            detection_function: "zscore".to_string(),
            histogram_interval: "10m".to_string(),
            schedule_interval: "30m".to_string(),
            detection_window_seconds: 7200,
            training_window_days: 30,
            retrain_interval_days: 7,
            threshold: 99,
            alert_budget_per_day: Some(2.0),
            level_half_width_seconds: None,
            band_width: Some(4.5),
            alert_direction: Some("above".to_string()),
            alert_window_buckets: Some(5),
            alert_window_fire_pct: Some(80.0),
            alert_window_recover_pct: Some(40.0),
            band_grouping: Some("hour_of_day".to_string()),
            band_k: Some(3.7),
            seasonality: "daily".to_string(),
            is_trained: true,
            training_started_at: Some(11),
            training_completed_at: Some(12),
            last_error: Some("peer boom".to_string()),
            last_processed_timestamp: Some(13),
            current_model_version: 9,
            rcf_num_trees: 100,
            rcf_tree_size: 512,
            rcf_shingle_size: 16,
            alert_enabled: true,
            alert_destinations: Some(serde_json::json!(["peer-dest"])),
            folder_id: "peer-folder".to_string(),
            owner: Some("peer-owner".to_string()),
            priority: Some(2),
            tags: Some(serde_json::json!(["peer-tag"])),
            status: 3,
            retries: 7,
            last_failed_at: Some(1_700_000_000_000_001),
            last_alert_fired_at: Some(1_700_000_000_000_002),
            last_recovery_notified_at: Some(1_700_000_000_000_003),
            template: Some("peer-template".to_string()),
            detection_lease_us: Some(1_700_000_000_000_004),
            last_updated: 21,
            created_at: 9_999_999,
            updated_at: 22,
        }
    }

    fn active_field(active: &anomaly_detection_config::ActiveModel, field: &str) -> sea_orm::Value {
        let column = <anomaly_detection_config::Column as std::str::FromStr>::from_str(field)
            .unwrap_or_else(|_| panic!("unknown column {field}"));
        active
            .get(column)
            .into_value()
            .unwrap_or_else(|| panic!("field {field} is NotSet"))
    }

    /// Pins the exact replication scope of every column: a replicated row may overwrite the
    /// Replicated set and nothing else.
    #[test]
    fn test_patch_all_fields_replication_scope_is_exhaustive() {
        // Region-local fields carry non-default values so "cleared" cannot pass as "preserved".
        let mut local = make_model("anom-1", "local-org");
        local.priority = Some(5);
        local.tags = Some(serde_json::json!(["local-tag"]));
        local.retries = 2;
        local.last_failed_at = Some(1_700_000_000_000_900);
        local.last_alert_fired_at = Some(1_700_000_000_000_800);
        local.last_recovery_notified_at = Some(1_700_000_000_000_700);
        let peer = peer_model();

        let mut active = local.clone().into_active_model();
        patch_all_fields(&mut active, peer.clone());

        // This peer changes the query, so the backoff that judged the old query is cleared.
        local.retries = 0;
        local.last_failed_at = None;
        let local_active = local.into_active_model();
        let replicated_expected = into_active_model(peer.clone());
        // Raw, un-normalized: the region-local arm needs the value the peer actually sent.
        let peer_raw = peer.clone().into_active_model();

        let table = replication_scope(peer);
        // Closes the `field: _` escape hatch: destructuring alone lets a new column be ignored.
        // A `#[sea_orm(ignore)]` field escapes this, but it is not a Column and never broadcasts.
        assert_eq!(
            table.len(),
            anomaly_detection_config::Column::iter().count(),
            "every column needs a replication-scope decision"
        );

        for (field, scope) in table {
            let got = active_field(&active, field);
            match scope {
                Scope::Replicated => assert_eq!(
                    got,
                    active_field(&replicated_expected, field),
                    "{field} is replicated and must take the peer's value"
                ),
                Scope::RegionLocal => {
                    // Without this the label is free parking: any column relabelled here would
                    // stop replicating with a green suite.
                    assert!(
                        matches!(
                            field,
                            "retries"
                                | "last_failed_at"
                                | "last_alert_fired_at"
                                | "last_recovery_notified_at"
                                | "detection_lease_us"
                        ),
                        "{field} was relabelled region-local; that is a replication change"
                    );
                    assert_eq!(
                        got,
                        active_field(&local_active, field),
                        "{field} is region-local and must keep this region's value"
                    );
                    assert_ne!(
                        got,
                        active_field(&peer_raw, field),
                        "{field} matches the peer by accident, so it verifies nothing"
                    );
                    // What separates region-local from merely-unpatched: a fresh row starts clean.
                    assert_eq!(
                        active_field(&replicated_expected, field),
                        active_field(&make_model("anom-1", "org").into_active_model(), field),
                        "{field} is region-local, so an inserted row must not inherit the peer's"
                    );
                }
                Scope::Immutable => {
                    assert!(
                        matches!(field, "created_at"),
                        "{field} was relabelled immutable; that is a replication change"
                    );
                    assert_eq!(
                        got,
                        active_field(&local_active, field),
                        "{field} is immutable and must keep this region's value"
                    );
                    assert_ne!(
                        got,
                        active_field(&peer_raw, field),
                        "{field} matches the peer by accident, so it verifies nothing"
                    );
                    // Unlike region-local state, these still ride along on an insert.
                    assert_eq!(
                        active_field(&replicated_expected, field),
                        active_field(&peer_raw, field),
                        "{field} is not region-local, so an insert must carry the peer's value"
                    );
                }
                Scope::KnownGap => {
                    assert!(
                        matches!(field, "priority" | "tags"),
                        "{field} was relabelled a known gap; that is a replication change"
                    );
                    let peer_value = active_field(&peer_raw, field);
                    assert_ne!(
                        active_field(&local_active, field),
                        peer_value,
                        "{field} verifies nothing if it matches the peer"
                    );
                    assert_eq!(
                        got,
                        active_field(&local_active, field),
                        "{field} stays local today; closing the gap means relabelling it Replicated"
                    );
                    // Only patch_all_fields skips it — an insert already carries the peer's value.
                    assert_eq!(active_field(&replicated_expected, field), peer_value);
                }
                Scope::PrimaryKey => {
                    assert!(
                        matches!(field, "anomaly_id"),
                        "{field} was relabelled the primary key; that is a replication change"
                    );
                    // No assert_ne here: the PK is the join key, so it necessarily equals the peer.
                    assert_eq!(
                        got,
                        active_field(&local_active, field),
                        "{field} must keep this region's value"
                    );
                }
            }
        }
    }

    /// A peer whose columns are NULL must not clear a region-local value either.
    #[test]
    fn test_patch_all_fields_region_local_survives_a_null_peer() {
        let mut local = make_model("anom-1", "org");
        local.retries = 5;
        local.last_failed_at = Some(1_700_000_000_000_000);
        local.last_alert_fired_at = Some(1_700_000_000_000_100);
        local.last_recovery_notified_at = Some(1_700_000_000_000_200);
        let mut active = local.into_active_model();

        let mut peer = make_model("anom-1", "org");
        peer.retries = 0;
        peer.last_failed_at = None;
        peer.last_alert_fired_at = None;
        peer.last_recovery_notified_at = None;
        patch_all_fields(&mut active, peer);

        assert_eq!(active.retries.unwrap(), 5);
        assert_eq!(active.last_failed_at.unwrap(), Some(1_700_000_000_000_000));
        assert_eq!(
            active.last_alert_fired_at.unwrap(),
            Some(1_700_000_000_000_100)
        );
        assert_eq!(
            active.last_recovery_notified_at.unwrap(),
            Some(1_700_000_000_000_200)
        );
    }

    /// A peer's cooldown anchor must not suppress this region's first alert.
    #[test]
    fn test_patch_all_fields_leaves_last_alert_fired_at_alone() {
        let mut local = make_model("anom-1", "org");
        local.last_alert_fired_at = None;
        let mut active = local.into_active_model();

        let mut peer = make_model("anom-1", "org");
        peer.last_alert_fired_at = Some(1_700_000_000_000_000);
        patch_all_fields(&mut active, peer);

        assert_eq!(active.last_alert_fired_at.unwrap(), None);
    }

    /// P0.7: a peer's failure count must not push this region into a backoff it never earned.
    #[test]
    fn test_patch_all_fields_leaves_retries_alone() {
        let mut local = make_model("anom-1", "org");
        local.retries = 0;
        let mut active = local.into_active_model();

        let mut peer = make_model("anom-1", "org");
        peer.retries = 9;
        patch_all_fields(&mut active, peer);

        assert_eq!(active.retries.unwrap(), 0);
    }

    /// N17, the two-writer race: a peer that judged less recently must not rewind judgment.
    #[test]
    fn a_replicated_apply_with_an_older_cursor_does_not_rewind() {
        let mut local = make_model("anom-1", "org");
        local.last_processed_timestamp = Some(2_000);
        let mut active = local.into_active_model();

        let mut peer = make_model("anom-1", "org");
        peer.last_processed_timestamp = Some(1_000);
        patch_all_fields(&mut active, peer);

        assert_eq!(active.last_processed_timestamp.unwrap(), Some(2_000));
    }

    /// The forward direction still replicates: a peer that judged further advances us.
    #[test]
    fn a_replicated_apply_with_a_newer_cursor_advances() {
        let mut local = make_model("anom-1", "org");
        local.last_processed_timestamp = Some(2_000);
        let mut active = local.into_active_model();

        let mut peer = make_model("anom-1", "org");
        peer.last_processed_timestamp = Some(3_000);
        patch_all_fields(&mut active, peer);

        assert_eq!(active.last_processed_timestamp.unwrap(), Some(3_000));
    }

    /// A null peer cursor on an unchanged grid is a rewind, not the designed reset.
    #[test]
    fn a_null_peer_cursor_on_the_same_grid_keeps_judgment() {
        let mut local = make_model("anom-1", "org");
        local.last_processed_timestamp = Some(2_000);
        let mut active = local.into_active_model();

        let mut peer = make_model("anom-1", "org");
        peer.last_processed_timestamp = None;
        patch_all_fields(&mut active, peer);

        assert_eq!(active.last_processed_timestamp.unwrap(), Some(2_000));
    }

    /// N17, the designed exception: an interval edit redefined the grid, so its reset lands.
    #[test]
    fn an_interval_edit_reset_rides_the_replicated_apply() {
        let mut local = make_model("anom-1", "org");
        local.last_processed_timestamp = Some(2_000);
        let mut active = local.into_active_model();

        let mut peer = make_model("anom-1", "org");
        peer.histogram_interval = "5m".to_string();
        peer.last_processed_timestamp = None;
        patch_all_fields(&mut active, peer);

        assert_eq!(active.last_processed_timestamp.unwrap(), None);
        assert_eq!(active.histogram_interval.unwrap(), "5m");
    }

    fn local_row_in_backoff() -> Model {
        let mut local = make_model("anom-1", "org");
        local.retries = 4;
        local.last_failed_at = Some(1_700_000_000_000_000);
        local
    }

    #[test]
    fn test_patch_all_fields_clears_the_local_backoff_when_the_peer_changes_the_query() {
        type Edit = (&'static str, fn(&mut Model));
        let edits: [Edit; 5] = [
            ("query_mode", |m| m.query_mode = "custom_sql".to_string()),
            ("filters", |m| {
                m.filters = Some(serde_json::json!([{ "field": "a" }]))
            }),
            ("custom_sql", |m| {
                m.custom_sql = Some("SELECT 2".to_string())
            }),
            ("detection_function", |m| {
                m.detection_function = "avg(v)".to_string()
            }),
            ("histogram_interval", |m| {
                m.histogram_interval = "5m".to_string()
            }),
        ];
        for (field, edit) in edits {
            let mut active = local_row_in_backoff().into_active_model();
            let mut peer = local_row_in_backoff();
            edit(&mut peer);
            patch_all_fields(&mut active, peer);
            assert_eq!(active.retries.clone().unwrap(), 0, "{field}");
            assert_eq!(active.last_failed_at.clone().unwrap(), None, "{field}");
        }
    }

    #[test]
    fn test_patch_all_fields_keeps_the_local_backoff_on_any_other_replicated_update() {
        let mut active = local_row_in_backoff().into_active_model();
        let mut peer = local_row_in_backoff();
        peer.name = "renamed".to_string();
        peer.band_width = Some(4.0);
        peer.training_window_days = 30;
        peer.status = 2;
        peer.is_trained = true;
        peer.filters = Some(serde_json::json!({}));
        patch_all_fields(&mut active, peer);
        assert_eq!(active.retries.clone().unwrap(), 4);
        assert_eq!(
            active.last_failed_at.clone().unwrap(),
            Some(1_700_000_000_000_000)
        );
    }

    #[test]
    fn test_patch_all_fields_keeps_the_local_attempt_when_both_regions_claimed() {
        let mut local = make_model("anom-1", "org");
        local.status = STATUS_TRAINING;
        local.training_started_at = Some(100);
        let mut peer = local.clone();
        peer.training_started_at = Some(200);
        let mut active = local.clone().into_active_model();
        patch_all_fields(&mut active, peer.clone());
        assert_eq!(active.training_started_at.clone().unwrap(), Some(100));

        // A parallel claim on a new query takes the old attempt's authority away.
        let mut new_query = peer.clone();
        new_query.custom_sql = Some("SELECT 2".to_string());
        let mut active = local.clone().into_active_model();
        patch_all_fields(&mut active, new_query);
        assert_eq!(active.training_started_at.clone().unwrap(), Some(200));

        // Any peer row that is not a parallel claim still replaces the token.
        peer.status = 1;
        let mut active = local.into_active_model();
        patch_all_fields(&mut active, peer);
        assert_eq!(active.training_started_at.clone().unwrap(), Some(200));
    }

    /// `put()` inserts unknown rows, so a fresh region starts its own backoff from zero.
    #[test]
    fn test_into_active_model_drops_replicated_region_local_state() {
        let mut m = make_model("anom-1", "org");
        m.retries = 6;
        m.last_failed_at = Some(1_700_000_000_000_000);
        m.last_alert_fired_at = Some(1_700_000_000_000_100);
        m.last_recovery_notified_at = Some(1_700_000_000_000_200);
        let active = into_active_model(m);
        assert_eq!(active.retries.unwrap(), 0);
        assert_eq!(active.last_failed_at.unwrap(), None);
        assert_eq!(active.last_alert_fired_at.unwrap(), None);
        assert_eq!(active.last_recovery_notified_at.unwrap(), None);
    }

    /// Both directions: a peer can neither arm a recovery this region never delivered nor
    /// clear one it still owes.
    #[test]
    fn test_patch_all_fields_leaves_last_recovery_notified_at_alone() {
        let mut local = make_model("anom-1", "org");
        local.last_recovery_notified_at = None;
        let mut active = local.into_active_model();
        let mut peer = make_model("anom-1", "org");
        peer.last_recovery_notified_at = Some(1_700_000_000_000_000);
        patch_all_fields(&mut active, peer);
        assert_eq!(active.last_recovery_notified_at.unwrap(), None);

        let mut local = make_model("anom-1", "org");
        local.last_recovery_notified_at = Some(1_700_000_000_000_500);
        let mut active = local.into_active_model();
        let mut peer = make_model("anom-1", "org");
        peer.last_recovery_notified_at = None;
        patch_all_fields(&mut active, peer);
        assert_eq!(
            active.last_recovery_notified_at.unwrap(),
            Some(1_700_000_000_000_500)
        );
    }

    /// `retrain_interval_days == 0` is the operator's "Never" sentinel, so no bound may touch it.
    #[test]
    fn retrain_interval_days_zero_means_never_and_no_cadence_bound_may_touch_it() {
        const NEVER: i32 = 0;
        // Stand-ins for whatever a future clamp derives; the test must hold for any bounds.
        const FLOOR_DAYS: i32 = 1;
        const CEILING_DAYS: i32 = 30;

        // The only shape a cadence bound may take: 0 leaves before any arithmetic runs.
        fn cadence_days(interval_days: i32) -> Option<i32> {
            if interval_days == NEVER {
                return None;
            }
            Some(interval_days.clamp(FLOOR_DAYS, CEILING_DAYS))
        }

        // Whether a retrain is due, as the scheduler decides it. `None` = no cadence, ever.
        fn retrain_due_at(interval_days: i32, age_days: i64) -> bool {
            match cadence_days(interval_days) {
                None => false,
                Some(days) => age_days >= days as i64,
            }
        }

        // No age ever makes a "Never" config due.
        for age_days in [0_i64, 1, 7, 30, 365, 100_000] {
            assert!(
                !retrain_due_at(NEVER, age_days),
                "retrain_interval_days = 0 must never come due, but it did at age {age_days}d"
            );
        }

        // The sentinel must not be reachable by clamping, or "Never" and the floor collide.
        assert_eq!(
            cadence_days(NEVER),
            None,
            "0 must leave the cadence domain, not be clamped into it"
        );
        for interval_days in [1_i32, 7, 12, 30, 365] {
            assert!(
                cadence_days(interval_days).is_some_and(|d| d > 0),
                "a real cadence of {interval_days}d must stay a cadence"
            );
        }

        // Replication copies the field verbatim, so a peer's "Never" cannot arrive as a cadence.
        let mut local = make_model("anom-1", "org");
        local.retrain_interval_days = 7;
        let mut active = local.into_active_model();
        let mut peer = make_model("anom-1", "org");
        peer.retrain_interval_days = NEVER;
        patch_all_fields(&mut active, peer);
        assert_eq!(
            active.retrain_interval_days.unwrap(),
            NEVER,
            "a replicated 'Never' must not be rewritten into a cadence"
        );
    }

    /// Runs inside a caller's transaction without publishing, so the event can wait for commit.
    #[tokio::test]
    async fn delete_reports_the_removed_row_inside_a_transaction() {
        use sea_orm::{Database, Schema};

        let db = Database::connect("sqlite::memory:").await.unwrap();
        let schema = Schema::new(db.get_database_backend());
        db.execute(
            db.get_database_backend()
                .build(&schema.create_table_from_entity(anomaly_detection_config::Entity)),
        )
        .await
        .unwrap();
        make_model("anom-1", "acme")
            .into_active_model()
            .insert(&db)
            .await
            .unwrap();

        let txn = db.begin().await.unwrap();
        assert!(delete(&txn, "acme", "anom-1").await.unwrap());
        assert!(!delete(&txn, "acme", "anom-1").await.unwrap());
        txn.commit().await.unwrap();

        assert!(get_by_id(&db, "acme", "anom-1").await.unwrap().is_none());
    }

    /// The config, folder and Slack thread tables, plus two alerts folders `pk-1` and `pk-2`.
    async fn writer_db() -> sea_orm::DatabaseConnection {
        use sea_orm::{Database, Schema};

        let db = Database::connect("sqlite::memory:").await.unwrap();
        let backend = db.get_database_backend();
        let schema = Schema::new(backend);
        for table in [
            schema.create_table_from_entity(anomaly_detection_config::Entity),
            schema.create_table_from_entity(folders::Entity),
            schema.create_table_from_entity(crate::table::entity::slack_alert_messages::Entity),
        ] {
            db.execute(backend.build(&table)).await.unwrap();
        }
        for pk in ["pk-1", "pk-2"] {
            folders::ActiveModel {
                id: Set(pk.to_string()),
                org: Set("any".to_string()),
                folder_id: Set(format!("slug-{pk}")),
                name: Set(pk.to_string()),
                description: Set(None),
                icon: Set(None),
                r#type: Set(1),
            }
            .insert(&db)
            .await
            .unwrap();
        }
        db
    }

    fn stored_model(anomaly_id: &str, org_id: &str) -> Model {
        Model {
            name: format!("Name {anomaly_id}"),
            folder_id: "pk-1".to_string(),
            ..make_model(anomaly_id, org_id)
        }
    }

    fn summary(anomaly_id: &str, org_id: &str) -> ConfigSummary {
        ConfigSummary::from(&stored_model(anomaly_id, org_id))
    }

    /// A unique org per test, because every test shares the one process-wide cache.
    fn test_org(name: &str) -> String {
        use svix_ksuid::KsuidLike as _;
        format!("{name}-{}", svix_ksuid::Ksuid::new(None, None))
    }

    fn cached_ids(org_id: &str) -> Vec<String> {
        let mut ids: Vec<_> = cache::list(org_id)
            .into_iter()
            .map(|config| config.anomaly_id)
            .collect();
        ids.sort();
        ids
    }

    #[tokio::test]
    async fn slim_selects_read_every_org_and_find_only_the_named_config() {
        let db = writer_db().await;
        for (anomaly_id, org_id) in [("c1", "a"), ("c2", "a"), ("c3", "b")] {
            stored_model(anomaly_id, org_id)
                .into_active_model()
                .insert(&db)
                .await
                .unwrap();
        }
        let mut all = list_summaries_with(&db).await.unwrap();
        all.sort_by(|a, b| a.anomaly_id.cmp(&b.anomaly_id));
        assert_eq!(
            all,
            [summary("c1", "a"), summary("c2", "a"), summary("c3", "b")]
        );
        assert_eq!(
            get_summary_with(&db, "a", "c2").await.unwrap(),
            Some(summary("c2", "a"))
        );
        assert_eq!(get_summary_with(&db, "b", "c2").await.unwrap(), None);
    }

    #[tokio::test]
    async fn every_writer_updates_this_nodes_cache_after_it_commits() {
        let db = writer_db().await;
        let org = test_org("writer");
        let created = create(&db, stored_model("c1", &org)).await.unwrap();
        assert_eq!(cache::list(&org), [summary("c1", &org)]);

        let renamed = Model {
            name: "Renamed".to_string(),
            ..created.clone()
        };
        update(&db, renamed).await.unwrap();
        let mut active = get_by_id(&db, &org, "c1")
            .await
            .unwrap()
            .unwrap()
            .into_active_model();
        active.enabled = Set(false);
        active.folder_id = Set("pk-2".to_string());
        save_changes(&db, active).await.unwrap();
        let edited = ConfigSummary {
            name: "Renamed".to_string(),
            folder_id: "pk-2".to_string(),
            enabled: false,
            ..summary("c1", &org)
        };
        assert_eq!(cache::list(&org), [edited]);

        let replicated = Model {
            name: "Replicated".to_string(),
            ..created
        };
        put(&db, replicated).await.unwrap();
        assert_eq!(cache::list(&org)[0].name, "Replicated");

        put(&db, stored_model("c2", &org)).await.unwrap();
        create_if_not_exists(&db, stored_model("c3", &org))
            .await
            .unwrap();
        delete_with_slack_rows(&db, &org, "c1").await.unwrap();
        assert_eq!(cached_ids(&org), ["c2", "c3"]);
    }

    #[tokio::test]
    async fn a_write_that_changes_nothing_leaves_the_cache_alone() {
        let db = writer_db().await;
        let org = test_org("noop");
        let homeless = Model {
            folder_id: "missing".to_string(),
            ..stored_model("c1", &org)
        };
        assert!(create(&db, homeless).await.is_err());
        stored_model("c2", &org)
            .into_active_model()
            .insert(&db)
            .await
            .unwrap();
        create_if_not_exists(&db, stored_model("c2", &org))
            .await
            .unwrap();
        assert!(cache::list(&org).is_empty());
    }

    #[tokio::test]
    async fn an_org_teardown_forgets_every_config_of_that_org() {
        let db = writer_db().await;
        let org = test_org("teardown");
        for anomaly_id in ["c1", "c2"] {
            create(&db, stored_model(anomaly_id, &org)).await.unwrap();
        }
        assert_eq!(cached_ids(&org), ["c1", "c2"]);
        // Its events go out before the delete; without a coordinator it stops before deleting.
        let committed = delete_by_org(&db, &org).await.is_ok();
        let left = list_by_org(&db, &org).await.unwrap().len();
        assert_eq!(left, if committed { 0 } else { 2 });
        assert_eq!(cache::list(&org).len(), left);
    }
}
