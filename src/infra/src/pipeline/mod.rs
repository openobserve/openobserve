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

use std::sync::LazyLock as Lazy;

use async_trait::async_trait;
use config::meta::{
    meta_store::MetaStore,
    pipeline::{Pipeline, PipelineKind, components::PipelineSource},
    stream::{StreamParams, StreamType},
};
use sqlx::FromRow;

use crate::errors::{DbError, Result};

pub mod postgres;
pub mod sqlite;

/// The [`PipelineRef`] columns only, so no pipeline body is read or decoded.
pub(crate) const LIST_REFS: &str = "SELECT id, org, name, enabled, kind FROM pipeline;";
pub(crate) const GET_REF: &str = "SELECT id, org, name, enabled, kind FROM pipeline WHERE id = $1;";

static CLIENT: Lazy<Box<dyn PipelineTable>> = Lazy::new(connect);

pub fn connect() -> Box<dyn PipelineTable> {
    match config::get_config().common.meta_store.as_str().into() {
        MetaStore::PostgreSQL => Box::<postgres::PostgresPipelineTable>::default(),
        _ => Box::<sqlite::SqlitePipelineTable>::default(),
    }
}

#[async_trait]
pub trait PipelineTable: Sync + Send + 'static {
    async fn create_table(&self) -> Result<()>;
    async fn create_table_index(&self) -> Result<()>;
    async fn drop_table(&self) -> Result<()>;
    /// `false` when a pipeline with the id already exists and nothing was written; a source taken
    /// by another enabled user realtime pipeline fails with `DbError::UniqueViolation`.
    async fn put(&self, pipeline: &Pipeline) -> Result<bool>;
    /// `false` when `expected_version` is given and the stored row no longer has it; a taken source
    /// fails as in [`PipelineTable::put`].
    async fn update(&self, pipeline: &Pipeline, expected_version: Option<i32>) -> Result<bool>;
    async fn get_by_stream(&self, stream_params: &StreamParams) -> Result<Vec<Pipeline>>;
    async fn get_by_id(&self, pipeline_id: &str) -> Result<Decoded>;
    async fn get_with_same_source_stream(&self, pipeline: &Pipeline) -> Result<Vec<Pipeline>>;
    async fn list(&self) -> Result<DecodedPipelines>;
    async fn list_by_org(&self, org: &str) -> Result<DecodedPipelines>;
    /// Deletes every pipeline of the org and returns their ids.
    async fn delete_by_org(&self, org: &str) -> Result<Vec<String>>;
    async fn list_streams_with_pipeline(&self, org: &str) -> Result<Vec<Pipeline>>;
    async fn delete(&self, pipeline_id: &str) -> Result<Pipeline>;
    /// Every row's [`PipelineRef`], read from the primary.
    async fn list_refs(&self) -> Result<Vec<PipelineRef>>;
    /// One row's [`PipelineRef`], read from the primary.
    async fn get_ref(&self, pipeline_id: &str) -> Result<Option<PipelineRef>>;
}

/// One stored pipeline: decoded, or a row this version cannot read.
pub type Decoded = std::result::Result<Pipeline, UnreadablePipeline>;

/// A listing's rows, split into the decoded pipelines and the rows this version cannot read.
#[derive(Debug, Default)]
pub struct DecodedPipelines {
    pub pipelines: Vec<Pipeline>,
    pub unreadable: Vec<UnreadablePipeline>,
}

impl DecodedPipelines {
    /// The pipelines, or an error naming the first unreadable row.
    pub fn into_fully_decoded(self) -> Result<Vec<Pipeline>> {
        match self.unreadable.into_iter().next() {
            Some(row) => Err(row.into_error()),
            None => Ok(self.pipelines),
        }
    }
}

/// The plain columns of a pipeline row whose body this version cannot decode.
#[derive(Debug, Clone, PartialEq)]
pub struct UnreadablePipeline {
    pub id: String,
    pub org: String,
    pub name: String,
    pub enabled: bool,
    /// The source stream when the row is a realtime pipeline.
    pub realtime_stream: Option<StreamParams>,
    pub error: String,
}

impl UnreadablePipeline {
    pub fn into_error(self) -> crate::errors::Error {
        crate::errors::Error::Message(format!(
            "pipeline org={} id={} is unreadable: {}",
            self.org, self.id, self.error
        ))
    }
}

/// A pipeline's identity without its body, so a row this version cannot decode still has one.
#[derive(Debug, Clone, PartialEq)]
pub struct PipelineRef {
    pub id: String,
    pub org: String,
    pub name: String,
    pub enabled: bool,
    pub kind: PipelineKind,
}

impl From<&Pipeline> for PipelineRef {
    fn from(pipeline: &Pipeline) -> Self {
        Self {
            id: pipeline.id.clone(),
            org: pipeline.org.clone(),
            name: pipeline.name.clone(),
            enabled: pipeline.enabled,
            kind: pipeline.kind.clone(),
        }
    }
}

impl<'r, R: sqlx::Row> FromRow<'r, R> for PipelineRef
where
    &'r str: sqlx::ColumnIndex<R>,
    String: sqlx::Type<R::Database> + sqlx::Decode<'r, R::Database>,
    bool: sqlx::Type<R::Database> + sqlx::Decode<'r, R::Database>,
{
    fn from_row(row: &'r R) -> std::result::Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.try_get("id")?,
            org: row.try_get("org")?,
            name: row.try_get("name")?,
            enabled: row.try_get("enabled")?,
            kind: PipelineKind::from_column(&row.try_get::<String, _>("kind")?),
        })
    }
}

/// Initializes the PipelineTable - creates table and index
pub async fn init() -> Result<()> {
    CLIENT.create_table().await?;
    CLIENT.create_table_index().await?;
    Ok(())
}

/// Creates a pipeline entry in the table
#[inline]
pub async fn put(pipeline: &Pipeline) -> Result<()> {
    if get_by_id(&pipeline.id).await.is_ok() {
        CLIENT.update(pipeline, None).await.map(|_| ())
    } else if CLIENT.put(pipeline).await? {
        Ok(())
    } else {
        Err(crate::errors::Error::Message(format!(
            "pipeline {} was created by another request",
            pipeline.id
        )))
    }
}

/// Inserts a new pipeline; `false` when one with its id already exists, written by a racing call.
pub async fn create(pipeline: &Pipeline) -> Result<bool> {
    CLIENT.put(pipeline).await
}

/// Writes the pipeline only while the stored row still has `expected_version`; `false` otherwise.
pub async fn update_if_version(pipeline: &Pipeline, expected_version: i32) -> Result<bool> {
    CLIENT.update(pipeline, Some(expected_version)).await
}

/// Finds the pipelines associated with the StreamParams within an organization.
/// User pipelines are ordered first, followed by evaluation pipelines.
#[inline]
pub async fn get_by_stream(stream_params: &StreamParams) -> Result<Vec<Pipeline>> {
    CLIENT.get_by_stream(stream_params).await
}

/// Finds all streams with existing user pipelines.
/// Evaluation pipelines are excluded from this list.
#[inline]
pub async fn list_streams_with_pipeline(org: &str) -> Result<Vec<StreamParams>> {
    CLIENT
        .list_streams_with_pipeline(org)
        .await
        .map(|pipelines| {
            pipelines
                .into_iter()
                .filter_map(|pl| match pl.source {
                    PipelineSource::Realtime(stream_params) if pl.is_user() => Some(stream_params),
                    PipelineSource::Realtime(_) | PipelineSource::Scheduled(_) => None,
                })
                .collect()
        })
}

/// Finds the pipeline by id; a row this version cannot read is an error.
#[inline]
pub async fn get_by_id(pipeline_id: &str) -> Result<Pipeline> {
    CLIENT
        .get_by_id(pipeline_id)
        .await?
        .map_err(UnreadablePipeline::into_error)
}

/// Finds the pipeline by id, returning the plain columns of a row this version cannot read.
#[inline]
pub async fn get_decoded_by_id(pipeline_id: &str) -> Result<Decoded> {
    CLIENT.get_by_id(pipeline_id).await
}

/// Finds the pipelines with the same source and structure
#[inline]
pub async fn get_with_same_source_stream(pipeline: &Pipeline) -> Result<Vec<Pipeline>> {
    CLIENT.get_with_same_source_stream(pipeline).await
}

/// Lists all pipelines; a row this version cannot read is logged and skipped.
#[inline]
pub async fn list() -> Result<Vec<Pipeline>> {
    Ok(CLIENT.list().await?.pipelines)
}

/// Lists all pipelines together with the rows this version cannot read.
#[inline]
pub async fn list_decoded() -> Result<DecodedPipelines> {
    CLIENT.list().await
}

/// Lists all pipelines within an organization; a row this version cannot read is skipped.
#[inline]
pub async fn list_by_org(org: &str) -> Result<Vec<Pipeline>> {
    Ok(CLIENT.list_by_org(org).await?.pipelines)
}

/// Lists an organization's pipelines, failing on a row this version cannot read.
#[inline]
pub async fn list_by_org_fully_decoded(org: &str) -> Result<Vec<Pipeline>> {
    CLIENT.list_by_org(org).await?.into_fully_decoded()
}

/// Every pipeline's [`PipelineRef`], read from the primary.
#[inline]
pub async fn list_refs_primary() -> Result<Vec<PipelineRef>> {
    CLIENT.list_refs().await
}

/// One pipeline's [`PipelineRef`] from the primary; `None` when the row is gone.
#[inline]
pub async fn get_ref_primary(pipeline_id: &str) -> Result<Option<PipelineRef>> {
    CLIENT.get_ref(pipeline_id).await
}

/// Enabled user pipelines across orgs as (scheduled, real-time); evaluation ones are system-made.
pub async fn count_user_pipelines(
    db: &sea_orm::DatabaseConnection,
) -> std::result::Result<(u64, u64), sea_orm::DbErr> {
    use sea_orm::ConnectionTrait;
    let rows = db
        .query_all(sea_orm::Statement::from_string(
            db.get_database_backend(),
            "SELECT source_type, COUNT(*) AS n FROM pipeline \
             WHERE kind = 'user' AND enabled = true GROUP BY source_type",
        ))
        .await?;
    let (mut scheduled, mut realtime) = (0, 0);
    for row in rows {
        let count = row.try_get::<i64>("", "n")?.unsigned_abs();
        match row.try_get::<String>("", "source_type")?.as_str() {
            "scheduled" => scheduled = count,
            "realtime" => realtime = count,
            other => log::warn!("[PIPELINE] unknown source type {other}"),
        }
    }
    Ok((scheduled, realtime))
}

/// Deletes every pipeline of the organization and returns the removed ids
#[inline]
pub async fn delete_by_org(org: &str) -> Result<Vec<String>> {
    CLIENT.delete_by_org(org).await
}

/// Deletes the pipeline by id
#[inline]
pub async fn delete(pipeline_id: &str) -> Result<Pipeline> {
    CLIENT.delete(pipeline_id).await
}

/// DropTable first. Used for testing migration.
#[inline]
pub async fn drop_table() -> Result<()> {
    CLIENT.drop_table().await?;
    Ok(())
}

/// Decodes each row, logging and skipping the ones this version cannot read so they never hide
/// the rest.
pub(crate) fn decode_rows<R>(rows: Vec<R>) -> Vec<Pipeline>
where
    R: sqlx::Row,
    for<'r> Pipeline: sqlx::FromRow<'r, R>,
    for<'r> &'r str: sqlx::ColumnIndex<R>,
    for<'r> String: sqlx::Decode<'r, R::Database> + sqlx::Type<R::Database>,
    for<'r> bool: sqlx::Decode<'r, R::Database> + sqlx::Type<R::Database>,
{
    decode_all_rows(rows).pipelines
}

/// Decodes each row, logging and keeping the plain columns of the ones this version cannot read.
pub(crate) fn decode_all_rows<R>(rows: Vec<R>) -> DecodedPipelines
where
    R: sqlx::Row,
    for<'r> Pipeline: sqlx::FromRow<'r, R>,
    for<'r> &'r str: sqlx::ColumnIndex<R>,
    for<'r> String: sqlx::Decode<'r, R::Database> + sqlx::Type<R::Database>,
    for<'r> bool: sqlx::Decode<'r, R::Database> + sqlx::Type<R::Database>,
{
    let mut decoded = DecodedPipelines::default();
    for row in rows {
        match Pipeline::from_row(&row) {
            Ok(pipeline) => decoded.pipelines.push(pipeline),
            Err(e) => {
                log::error!(
                    "[pipelines] skipped unreadable row {}: {e}",
                    pipeline_row_key(&row)
                );
                decoded.unreadable.push(unreadable_row(&row, &e));
            }
        }
    }
    decoded
}

/// [`decode_row`] of a fetch; only a fetch that found no row is `KeyNotExists`, never a failed one.
pub(crate) fn decode_fetched<R>(
    pipeline_id: &str,
    fetched: sqlx::Result<Option<R>>,
) -> Result<Decoded>
where
    R: sqlx::Row,
    for<'r> Pipeline: sqlx::FromRow<'r, R>,
    for<'r> &'r str: sqlx::ColumnIndex<R>,
    for<'r> String: sqlx::Decode<'r, R::Database> + sqlx::Type<R::Database>,
    for<'r> bool: sqlx::Decode<'r, R::Database> + sqlx::Type<R::Database>,
{
    decode_row(pipeline_id, fetched?)
}

/// Decodes the row `get_by_id` found; one this version cannot read is not a missing key.
pub(crate) fn decode_row<R>(pipeline_id: &str, row: Option<R>) -> Result<Decoded>
where
    R: sqlx::Row,
    for<'r> Pipeline: sqlx::FromRow<'r, R>,
    for<'r> &'r str: sqlx::ColumnIndex<R>,
    for<'r> String: sqlx::Decode<'r, R::Database> + sqlx::Type<R::Database>,
    for<'r> bool: sqlx::Decode<'r, R::Database> + sqlx::Type<R::Database>,
{
    let Some(row) = row else {
        return Err(DbError::KeyNotExists(pipeline_id.to_string()).into());
    };
    Ok(Pipeline::from_row(&row).map_err(|e| {
        log::error!("[pipelines] unreadable row {}: {e}", pipeline_row_key(&row));
        unreadable_row(&row, &e)
    }))
}

/// Inserts skip an id conflict, so a unique violation is always the one-per-source index.
fn write_error(e: sqlx::Error) -> crate::errors::Error {
    match &e {
        sqlx::Error::Database(db) if db.is_unique_violation() => DbError::UniqueViolation.into(),
        _ => e.into(),
    }
}

fn pipeline_row_key<R>(row: &R) -> String
where
    R: sqlx::Row,
    for<'r> &'r str: sqlx::ColumnIndex<R>,
    for<'r> String: sqlx::Decode<'r, R::Database> + sqlx::Type<R::Database>,
{
    let column = |name: &str| row.try_get::<String, _>(name).unwrap_or_default();
    format!("org={} id={}", column("org"), column("id"))
}

fn unreadable_row<R>(row: &R, error: &sqlx::Error) -> UnreadablePipeline
where
    R: sqlx::Row,
    for<'r> &'r str: sqlx::ColumnIndex<R>,
    for<'r> String: sqlx::Decode<'r, R::Database> + sqlx::Type<R::Database>,
    for<'r> bool: sqlx::Decode<'r, R::Database> + sqlx::Type<R::Database>,
{
    let column = |name: &str| row.try_get::<String, _>(name).unwrap_or_default();
    let realtime_stream = (column("source_type") == "realtime").then(|| {
        StreamParams::new(
            &column("stream_org"),
            &column("stream_name"),
            StreamType::from(column("stream_type").as_str()),
        )
    });
    UnreadablePipeline {
        id: column("id"),
        org: column("org"),
        name: column("name"),
        enabled: row.try_get::<bool, _>("enabled").unwrap_or_default(),
        realtime_stream,
        error: error.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use sea_orm::{ConnectionTrait, Database};

    #[tokio::test]
    async fn enabled_user_pipelines_count_per_source() {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        db.execute_unprepared(
            "CREATE TABLE pipeline (id TEXT, source_type TEXT, kind TEXT, enabled BOOLEAN)",
        )
        .await
        .unwrap();
        assert_eq!(super::count_user_pipelines(&db).await, Ok((0, 0)));
        db.execute_unprepared(
            "INSERT INTO pipeline VALUES ('a', 'scheduled', 'user', true), \
             ('b', 'realtime', 'user', true), ('c', 'realtime', 'user', true), \
             ('d', 'realtime', 'evaluation', true), ('e', 'scheduled', 'user', false)",
        )
        .await
        .unwrap();
        assert_eq!(super::count_user_pipelines(&db).await, Ok((1, 2)));
    }
}
