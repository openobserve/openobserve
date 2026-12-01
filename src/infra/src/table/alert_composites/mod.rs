//! Transactional persistence for composite definitions and their derived
//! child-reference index.

pub mod cache;

use std::collections::HashMap;

use config::meta::alerts::alert::SIEM_ATTRIBUTE;
use sea_orm::{
    ActiveModelTrait, ActiveValue,
    ActiveValue::Set,
    ColumnTrait, ConnectionTrait, EntityTrait, IntoActiveModel, PaginatorTrait, QueryFilter,
    QueryOrder, QuerySelect, Statement, TransactionTrait, UpdateMany,
    sea_query::{Expr, LockType},
};
use serde::{Deserialize, Serialize};

use super::entity::{alert_composite_children, alert_composites, alerts};
use crate::{
    db::get_orm_client_rw,
    errors::{DbError, Error},
};

/// `(id, org, folder_id, name, enabled, context_attributes)`; no evaluation column is read.
type SummaryRow = (
    String,
    String,
    String,
    String,
    bool,
    Option<serde_json::Value>,
);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(i16)]
pub enum ChildKind {
    Alert = 0,
    Composite = 1,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CompositeWithChildren {
    pub definition: alert_composites::Model,
    pub children: Vec<alert_composite_children::Model>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Resolution {
    NotFound,
    // Boxed: `alerts::Model` is ~1.4KB, so the unboxed enum dwarfed the
    // `HashMap<String, Resolution>` returned by `resolve_many` (used on every
    // composite evaluation).
    Alert(Box<alerts::Model>),
    Composite(Box<alert_composites::Model>),
    DuplicateId,
}

/// Which replicated message carried a definition.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReplicatedKind {
    Create,
    Update,
}

/// What a replicated definition does to this region's row.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReplicaWrite {
    Insert,
    Replace { evaluation_generation: i64 },
    Skip,
}

/// A composite's search fields; `folder_id` is the public id of its alerts folder.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CompositeSummary {
    pub id: String,
    pub org: String,
    pub folder_id: String,
    pub name: String,
    pub enabled: bool,
    pub is_siem: bool,
}

impl CompositeSummary {
    fn from_row((id, org, folder_id, name, enabled, attributes): SummaryRow) -> Self {
        Self {
            is_siem: marks_siem(attributes.as_ref()),
            id,
            org,
            folder_id,
            name,
            enabled,
        }
    }
}

impl From<&alert_composites::Model> for CompositeSummary {
    fn from(model: &alert_composites::Model) -> Self {
        Self {
            id: model.id.clone(),
            org: model.org.clone(),
            folder_id: model.folder_id.clone(),
            name: model.name.clone(),
            enabled: model.enabled,
            is_siem: marks_siem(model.context_attributes.as_ref()),
        }
    }
}

pub async fn create_with_children<C>(
    conn: &C,
    definition: alert_composites::ActiveModel,
    children: Vec<alert_composite_children::ActiveModel>,
) -> Result<CompositeWithChildren, sea_orm::DbErr>
where
    C: ConnectionTrait + TransactionTrait,
{
    let id = active_string(&definition.id, "composite id")?;
    validate_child_ownership(&children, &id)?;

    let txn = conn.begin().await?;
    let saved = insert_in(&txn, definition, children).await?;
    txn.commit().await?;
    publish_put(&saved.definition).await;
    Ok(saved)
}

pub async fn update_with_children<C>(
    conn: &C,
    replacement: alert_composites::ActiveModel,
    children: Vec<alert_composite_children::ActiveModel>,
) -> Result<CompositeWithChildren, sea_orm::DbErr>
where
    C: ConnectionTrait + TransactionTrait,
{
    let id = active_string(&replacement.id, "composite id")?;
    let org = active_string(&replacement.org, "composite org")?;
    validate_child_ownership(&children, &id)?;

    let txn = conn.begin().await?;
    let current = lock_current(&txn, &org, &id)
        .await?
        .ok_or_else(|| sea_orm::DbErr::RecordNotFound(id.clone()))?;
    let evaluation_generation = current
        .evaluation_generation
        .checked_add(1)
        .ok_or_else(|| sea_orm::DbErr::Custom("evaluation generation overflow".into()))?;
    let saved = replace_in(&txn, replacement, evaluation_generation, children).await?;
    txn.commit().await?;
    publish_put(&saved.definition).await;
    Ok(saved)
}

/// Decides a replicated definition against the local row; a missing `updated_at` is the oldest.
/// [pure]
pub fn replica_write(
    kind: ReplicatedKind,
    local: Option<&alert_composites::Model>,
    incoming: &alert_composites::Model,
) -> ReplicaWrite {
    match (kind, local) {
        (ReplicatedKind::Create, None) => ReplicaWrite::Insert,
        (ReplicatedKind::Update, None) => ReplicaWrite::Skip,
        (ReplicatedKind::Create | ReplicatedKind::Update, Some(local)) => {
            if incoming.updated_at > local.updated_at {
                ReplicaWrite::Replace {
                    evaluation_generation: local.evaluation_generation.saturating_add(1),
                }
            } else {
                ReplicaWrite::Skip
            }
        }
    }
}

/// Applies a definition another region wrote and returns what [`replica_write`] decided. [strong]
pub async fn apply_replicated<C>(
    conn: &C,
    kind: ReplicatedKind,
    incoming: CompositeWithChildren,
) -> Result<ReplicaWrite, sea_orm::DbErr>
where
    C: ConnectionTrait + TransactionTrait,
{
    let CompositeWithChildren {
        definition,
        children,
    } = incoming;
    let children = children
        .into_iter()
        .map(IntoActiveModel::into_active_model)
        .collect::<Vec<_>>();
    validate_child_ownership(&children, &definition.id)?;

    let txn = conn.begin().await?;
    let current = lock_current(&txn, &definition.org, &definition.id).await?;
    let write = replica_write(kind, current.as_ref(), &definition);
    // `reset_all` marks every column set, so the update writes the whole incoming row.
    let mut row = definition.into_active_model().reset_all();
    let saved = match write {
        ReplicaWrite::Insert => {
            row.evaluation_generation = Set(0);
            Some(insert_in(&txn, row, children).await?)
        }
        ReplicaWrite::Replace {
            evaluation_generation,
        } => Some(replace_in(&txn, row, evaluation_generation, children).await?),
        ReplicaWrite::Skip => None,
    };
    txn.commit().await?;
    if let Some(saved) = saved {
        publish_put(&saved.definition).await;
    }
    Ok(write)
}

/// Flips `enabled` with a new `updated_at` and generation; `None` when the id is absent.
pub async fn set_enabled<C>(
    conn: &C,
    org: &str,
    id: &str,
    enabled: bool,
    updated_at: i64,
) -> Result<Option<CompositeWithChildren>, sea_orm::DbErr>
where
    C: ConnectionTrait + TransactionTrait,
{
    let change = alert_composites::Entity::update_many()
        .col_expr(alert_composites::Column::Enabled, Expr::value(enabled));
    stamp_and_reload(conn, org, id, change, updated_at).await
}

/// Moves a composite to `folder_id` with a new `updated_at` and generation; `None` when absent.
pub async fn move_to_folder<C>(
    conn: &C,
    org: &str,
    id: &str,
    folder_id: &str,
    editor: &str,
    updated_at: i64,
) -> Result<Option<CompositeWithChildren>, sea_orm::DbErr>
where
    C: ConnectionTrait + TransactionTrait,
{
    let change = alert_composites::Entity::update_many()
        .col_expr(alert_composites::Column::FolderId, Expr::value(folder_id))
        .col_expr(alert_composites::Column::LastEditedBy, Expr::value(editor));
    stamp_and_reload(conn, org, id, change, updated_at).await
}

async fn insert_in<C: ConnectionTrait>(
    txn: &C,
    definition: alert_composites::ActiveModel,
    children: Vec<alert_composite_children::ActiveModel>,
) -> Result<CompositeWithChildren, sea_orm::DbErr> {
    let definition = definition.insert(txn).await?;
    if !children.is_empty() {
        alert_composite_children::Entity::insert_many(children)
            .exec(txn)
            .await?;
    }
    let children = children_for(txn, &definition.id).await?;
    Ok(CompositeWithChildren {
        definition,
        children,
    })
}

/// Reads the row to replace; PostgreSQL holds its lock until the caller's transaction ends.
async fn lock_current<C: ConnectionTrait>(
    txn: &C,
    org: &str,
    id: &str,
) -> Result<Option<alert_composites::Model>, sea_orm::DbErr> {
    let mut current =
        alert_composites::Entity::find_by_id(id).filter(alert_composites::Column::Org.eq(org));
    if txn.get_database_backend() == sea_orm::DatabaseBackend::Postgres {
        current = current.lock(LockType::Update);
    }
    current.one(txn).await
}

async fn replace_in<C: ConnectionTrait>(
    txn: &C,
    mut replacement: alert_composites::ActiveModel,
    evaluation_generation: i64,
    children: Vec<alert_composite_children::ActiveModel>,
) -> Result<CompositeWithChildren, sea_orm::DbErr> {
    let id = active_string(&replacement.id, "composite id")?;
    replacement.evaluation_generation = Set(evaluation_generation);
    let definition = replacement.update(txn).await?;
    alert_composite_children::Entity::delete_many()
        .filter(alert_composite_children::Column::CompositeId.eq(&id))
        .exec(txn)
        .await?;
    if !children.is_empty() {
        alert_composite_children::Entity::insert_many(children)
            .exec(txn)
            .await?;
    }
    let children = children_for(txn, &id).await?;
    Ok(CompositeWithChildren {
        definition,
        children,
    })
}

async fn stamp_and_reload<C>(
    conn: &C,
    org: &str,
    id: &str,
    change: UpdateMany<alert_composites::Entity>,
    updated_at: i64,
) -> Result<Option<CompositeWithChildren>, sea_orm::DbErr>
where
    C: ConnectionTrait + TransactionTrait,
{
    let txn = conn.begin().await?;
    let result = change
        .col_expr(alert_composites::Column::UpdatedAt, Expr::value(updated_at))
        .col_expr(
            alert_composites::Column::EvaluationGeneration,
            Expr::col(alert_composites::Column::EvaluationGeneration).add(1),
        )
        .filter(alert_composites::Column::Org.eq(org))
        .filter(alert_composites::Column::Id.eq(id))
        .exec(&txn)
        .await?;
    let saved = if result.rows_affected == 0 {
        None
    } else {
        get_by_id(&txn, org, id).await?
    };
    txn.commit().await?;
    if let Some(saved) = saved.as_ref() {
        publish_put(&saved.definition).await;
    }
    Ok(saved)
}

fn validate_child_ownership(
    children: &[alert_composite_children::ActiveModel],
    composite_id: &str,
) -> Result<(), sea_orm::DbErr> {
    for child in children {
        if active_string(&child.composite_id, "child composite id")? != composite_id {
            return Err(sea_orm::DbErr::Custom(
                "child reference belongs to another composite".to_string(),
            ));
        }
    }
    Ok(())
}

fn active_string(
    value: &sea_orm::ActiveValue<String>,
    field: &str,
) -> Result<String, sea_orm::DbErr> {
    match value {
        ActiveValue::Set(value) | ActiveValue::Unchanged(value) => Ok(value.clone()),
        ActiveValue::NotSet => Err(sea_orm::DbErr::Custom(format!("{field} is not set"))),
    }
}

async fn children_for<C: ConnectionTrait>(
    conn: &C,
    composite_id: &str,
) -> Result<Vec<alert_composite_children::Model>, sea_orm::DbErr> {
    alert_composite_children::Entity::find()
        .filter(alert_composite_children::Column::CompositeId.eq(composite_id))
        .order_by_asc(alert_composite_children::Column::DisplayOrder)
        .all(conn)
        .await
}

/// Sent after commit so watchers re-read the write; a failure is logged because it committed.
/// Cached first: the event's re-read of the primary must land last, in case a delete raced.
async fn publish_put(definition: &alert_composites::Model) {
    let (org, id) = (&definition.org, &definition.id);
    cache::upsert(CompositeSummary::from(definition));
    if let Err(e) = crate::coordinator::alert_composites::emit_put_event(org, id).await {
        log::error!("[COMPOSITE_ALERT] put event failed for {org}/{id}: {e}");
    }
}

async fn publish_delete(org: &str, id: &str) {
    cache::remove(org, id);
    if let Err(e) = crate::coordinator::alert_composites::emit_delete_event(org, id).await {
        log::error!("[COMPOSITE_ALERT] delete event failed for {org}/{id}: {e}");
    }
}

/// Every composite of every org, read from the primary for the cache load.
async fn list_summaries_primary() -> Result<Vec<CompositeSummary>, Error> {
    Ok(list_summaries_with(get_orm_client_rw().await).await?)
}

/// One composite's [`CompositeSummary`], read from the primary for a put event.
async fn get_summary_primary(org: &str, id: &str) -> Result<Option<CompositeSummary>, Error> {
    Ok(get_summary_with(get_orm_client_rw().await, org, id).await?)
}

async fn list_summaries_with<C: ConnectionTrait>(
    conn: &C,
) -> Result<Vec<CompositeSummary>, sea_orm::DbErr> {
    let rows: Vec<SummaryRow> = summaries_select().into_tuple().all(conn).await?;
    Ok(rows.into_iter().map(CompositeSummary::from_row).collect())
}

async fn get_summary_with<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    id: &str,
) -> Result<Option<CompositeSummary>, sea_orm::DbErr> {
    let row: Option<SummaryRow> = summaries_select()
        .filter(alert_composites::Column::Org.eq(org))
        .filter(alert_composites::Column::Id.eq(id))
        .into_tuple()
        .one(conn)
        .await?;
    Ok(row.map(CompositeSummary::from_row))
}

fn summaries_select() -> sea_orm::Select<alert_composites::Entity> {
    alert_composites::Entity::find().select_only().columns([
        alert_composites::Column::Id,
        alert_composites::Column::Org,
        alert_composites::Column::FolderId,
        alert_composites::Column::Name,
        alert_composites::Column::Enabled,
        alert_composites::Column::ContextAttributes,
    ])
}

/// The resource search's SIEM rule: the `siem` attribute is the string `"true"`.
fn marks_siem(attributes: Option<&serde_json::Value>) -> bool {
    attributes
        .and_then(|attributes| attributes.get(SIEM_ATTRIBUTE))
        .and_then(serde_json::Value::as_str)
        == Some("true")
}

pub async fn get_by_id<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    id: &str,
) -> Result<Option<CompositeWithChildren>, sea_orm::DbErr> {
    let Some(definition) = alert_composites::Entity::find_by_id(id)
        .filter(alert_composites::Column::Org.eq(org))
        .one(conn)
        .await?
    else {
        return Ok(None);
    };
    let children = children_for(conn, id).await?;
    Ok(Some(CompositeWithChildren {
        definition,
        children,
    }))
}

pub async fn list_by_org<C: ConnectionTrait>(
    conn: &C,
    org: &str,
) -> Result<Vec<alert_composites::Model>, sea_orm::DbErr> {
    alert_composites::Entity::find()
        .filter(alert_composites::Column::Org.eq(org))
        .order_by_asc(alert_composites::Column::Name)
        .all(conn)
        .await
}

/// The org's composites among `ids`; an id naming anything else is skipped.
pub async fn list_by_ids<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    ids: &[&str],
) -> Result<Vec<alert_composites::Model>, sea_orm::DbErr> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    alert_composites::Entity::find()
        .filter(alert_composites::Column::Org.eq(org))
        .filter(alert_composites::Column::Id.is_in(ids.iter().copied()))
        .all(conn)
        .await
}

/// Composites in a folder, by the folder slug they store.
pub async fn count_in_folder<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    folder_id: &str,
) -> Result<u64, Error> {
    alert_composites::Entity::find()
        .filter(alert_composites::Column::Org.eq(org))
        .filter(alert_composites::Column::FolderId.eq(folder_id))
        .count(conn)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))
}

/// `(org, name)` of each composite whose template is `template`; `None` is every org.
pub async fn names_using_template<C: ConnectionTrait>(
    conn: &C,
    org: Option<&str>,
    template: &str,
) -> Result<Vec<(String, String)>, Error> {
    let mut query = alert_composites::Entity::find()
        .select_only()
        .column(alert_composites::Column::Org)
        .column(alert_composites::Column::Name)
        .filter(alert_composites::Column::Template.eq(template));
    if let Some(org) = org {
        query = query.filter(alert_composites::Column::Org.eq(org));
    }
    query
        .order_by_asc(alert_composites::Column::Name)
        .into_tuple::<(String, String)>()
        .all(conn)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))
}

/// The template each composite in scope names, one entry per composite, for the template list's
/// usage counts.
pub async fn templates_in_use<C: ConnectionTrait>(
    conn: &C,
    org: Option<&str>,
) -> Result<Vec<String>, Error> {
    let mut query = alert_composites::Entity::find()
        .select_only()
        .column(alert_composites::Column::Template)
        .filter(alert_composites::Column::Template.is_not_null());
    if let Some(org) = org {
        query = query.filter(alert_composites::Column::Org.eq(org));
    }
    query
        .into_tuple::<Option<String>>()
        .all(conn)
        .await
        .map(|rows| rows.into_iter().flatten().collect())
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))
}

pub async fn list_parents<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    kind: ChildKind,
    child_id: &str,
) -> Result<Vec<alert_composites::Model>, sea_orm::DbErr> {
    alert_composites::Entity::find()
        .inner_join(alert_composite_children::Entity)
        .filter(alert_composites::Column::Org.eq(org))
        .filter(alert_composite_children::Column::ChildKind.eq(kind as i16))
        .filter(alert_composite_children::Column::ChildAlertId.eq(child_id))
        .order_by_asc(alert_composites::Column::Id)
        .all(conn)
        .await
}

/// Bulk reverse-reference lookup: map child ID -> referencing composite
/// definitions. Replaces N per-row `list_parents` calls on the list/enrich
/// paths with a fixed pair of queries.
pub async fn list_parents_for_many<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    kind: ChildKind,
    child_ids: &[String],
) -> Result<HashMap<String, Vec<alert_composites::Model>>, sea_orm::DbErr> {
    let mut grouped: HashMap<String, Vec<alert_composites::Model>> = HashMap::new();
    if child_ids.is_empty() {
        return Ok(grouped);
    }
    let links = alert_composite_children::Entity::find()
        .filter(alert_composite_children::Column::ChildKind.eq(kind as i16))
        .filter(alert_composite_children::Column::ChildAlertId.is_in(child_ids.iter().cloned()))
        .all(conn)
        .await?;
    if links.is_empty() {
        return Ok(grouped);
    }
    let parents = alert_composites::Entity::find()
        .filter(alert_composites::Column::Org.eq(org))
        .filter(
            alert_composites::Column::Id.is_in(links.iter().map(|link| link.composite_id.clone())),
        )
        .order_by_asc(alert_composites::Column::Id)
        .all(conn)
        .await?;
    let parents_by_id: HashMap<String, alert_composites::Model> = parents
        .into_iter()
        .map(|parent| (parent.id.clone(), parent))
        .collect();
    for link in links {
        if let Some(parent) = parents_by_id.get(&link.composite_id) {
            grouped
                .entry(link.child_alert_id)
                .or_default()
                .push(parent.clone());
        }
    }
    Ok(grouped)
}

/// Bulk child count for a set of composite IDs (`child_count` on the unified
/// alert list). Replaces N per-row `get_by_id` calls.
pub async fn children_count_for_many<C: ConnectionTrait>(
    conn: &C,
    composite_ids: &[String],
) -> Result<HashMap<String, usize>, sea_orm::DbErr> {
    let mut counts: HashMap<String, usize> = HashMap::new();
    if composite_ids.is_empty() {
        return Ok(counts);
    }
    let children = alert_composite_children::Entity::find()
        .filter(alert_composite_children::Column::CompositeId.is_in(composite_ids.iter().cloned()))
        .all(conn)
        .await?;
    for child in children {
        *counts.entry(child.composite_id).or_default() += 1;
    }
    Ok(counts)
}

pub async fn current_generation<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    id: &str,
) -> Result<Option<i64>, sea_orm::DbErr> {
    Ok(alert_composites::Entity::find_by_id(id)
        .filter(alert_composites::Column::Org.eq(org))
        .one(conn)
        .await?
        .map(|definition| definition.evaluation_generation))
}

pub async fn increment_evaluation_generation<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    id: &str,
) -> Result<i64, sea_orm::DbErr> {
    let backend = conn.get_database_backend();
    let sql = match backend {
        sea_orm::DatabaseBackend::Postgres => {
            "UPDATE alert_composites SET evaluation_generation = evaluation_generation + 1 \
             WHERE id = $1 AND org = $2 RETURNING evaluation_generation"
        }
        sea_orm::DatabaseBackend::Sqlite => {
            "UPDATE alert_composites SET evaluation_generation = evaluation_generation + 1 \
             WHERE id = ? AND org = ? RETURNING evaluation_generation"
        }
        sea_orm::DatabaseBackend::MySql => {
            let result = alert_composites::Entity::update_many()
                .col_expr(
                    alert_composites::Column::EvaluationGeneration,
                    Expr::col(alert_composites::Column::EvaluationGeneration).add(1),
                )
                .filter(alert_composites::Column::Id.eq(id))
                .filter(alert_composites::Column::Org.eq(org))
                .exec(conn)
                .await?;
            if result.rows_affected != 1 {
                return Err(sea_orm::DbErr::RecordNotFound(id.to_string()));
            }
            return alert_composites::Entity::find_by_id(id)
                .filter(alert_composites::Column::Org.eq(org))
                .one(conn)
                .await?
                .map(|definition| definition.evaluation_generation)
                .ok_or_else(|| sea_orm::DbErr::RecordNotFound(id.to_string()));
        }
    };
    let row = conn
        .query_one(Statement::from_sql_and_values(
            backend,
            sql,
            [id.into(), org.into()],
        ))
        .await?;
    row.map(|row| row.try_get::<i64>("", "evaluation_generation"))
        .transpose()?
        .ok_or_else(|| sea_orm::DbErr::RecordNotFound(id.to_string()))
}

pub async fn delete_by_id<C>(conn: &C, org: &str, id: &str) -> Result<(), sea_orm::DbErr>
where
    C: ConnectionTrait + TransactionTrait,
{
    let txn = conn.begin().await?;
    let exists = alert_composites::Entity::find_by_id(id)
        .filter(alert_composites::Column::Org.eq(org))
        .one(&txn)
        .await?
        .is_some();
    if !exists {
        txn.commit().await?;
        return Ok(());
    }
    alert_composite_children::Entity::delete_many()
        .filter(alert_composite_children::Column::CompositeId.eq(id))
        .exec(&txn)
        .await?;
    alert_composites::Entity::delete_many()
        .filter(alert_composites::Column::Id.eq(id))
        .filter(alert_composites::Column::Org.eq(org))
        .exec(&txn)
        .await?;
    txn.commit().await?;
    publish_delete(org, id).await;
    Ok(())
}

/// Organization teardown bypass: remove the polymorphic child index before
/// definitions so no retained reference can outlive its graph node.
pub async fn delete_by_org<C>(conn: &C, org: &str) -> Result<(), sea_orm::DbErr>
where
    C: ConnectionTrait + TransactionTrait,
{
    // Events go first: a failed one leaves the rows, so the teardown retry finds them again.
    let listed = alert_composites::Entity::find()
        .select_only()
        .column(alert_composites::Column::Id)
        .filter(alert_composites::Column::Org.eq(org))
        .into_tuple::<String>()
        .all(conn)
        .await?;
    for id in &listed {
        crate::coordinator::alert_composites::emit_delete_event(org, id)
            .await
            .map_err(|e| sea_orm::DbErr::Custom(e.to_string()))?;
    }
    let txn = conn.begin().await?;
    let org_ids = sea_orm::sea_query::Query::select()
        .column(alert_composites::Column::Id)
        .from(alert_composites::Entity)
        .and_where(alert_composites::Column::Org.eq(org))
        .to_owned();
    alert_composite_children::Entity::delete_many()
        .filter(alert_composite_children::Column::CompositeId.in_subquery(org_ids))
        .exec(&txn)
        .await?;
    let delete =
        alert_composites::Entity::delete_many().filter(alert_composites::Column::Org.eq(org));
    let deleted: Vec<String> =
        super::delete_returning(&txn, delete, &[alert_composites::Column::Id]).await?;
    txn.commit().await?;
    for id in &deleted {
        publish_delete(org, id).await;
    }
    Ok(())
}

pub async fn resolve_by_id<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    id: &str,
) -> Result<Resolution, sea_orm::DbErr> {
    let ordinary = alerts::Entity::find_by_id(id)
        .filter(alerts::Column::Org.eq(org))
        .one(conn)
        .await?;
    let composite = alert_composites::Entity::find_by_id(id)
        .filter(alert_composites::Column::Org.eq(org))
        .one(conn)
        .await?;
    Ok(match (ordinary, composite) {
        (Some(_), Some(_)) => Resolution::DuplicateId,
        (Some(alert), None) => Resolution::Alert(Box::new(alert)),
        (None, Some(composite)) => Resolution::Composite(Box::new(composite)),
        (None, None) => Resolution::NotFound,
    })
}

/// Resolve an evaluation fan-in with exactly two definition queries. Looking
/// in both tables for every ID is deliberate: a corrupt cross-table collision
/// must fail closed rather than trusting the derived child-kind index.
pub async fn resolve_many<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    ids: &[String],
) -> Result<HashMap<String, Resolution>, sea_orm::DbErr> {
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    let ordinary = alerts::Entity::find()
        .filter(alerts::Column::Org.eq(org))
        .filter(alerts::Column::Id.is_in(ids.iter().cloned()))
        .all(conn)
        .await?
        .into_iter()
        .map(|alert| (alert.id.clone(), alert))
        .collect::<HashMap<_, _>>();
    let composites = alert_composites::Entity::find()
        .filter(alert_composites::Column::Org.eq(org))
        .filter(alert_composites::Column::Id.is_in(ids.iter().cloned()))
        .all(conn)
        .await?
        .into_iter()
        .map(|composite| (composite.id.clone(), composite))
        .collect::<HashMap<_, _>>();
    Ok(ids
        .iter()
        .cloned()
        .map(|id| {
            let resolution = match (ordinary.get(&id), composites.get(&id)) {
                (Some(_), Some(_)) => Resolution::DuplicateId,
                (Some(alert), None) => Resolution::Alert(Box::new(alert.clone())),
                (None, Some(composite)) => Resolution::Composite(Box::new(composite.clone())),
                (None, None) => Resolution::NotFound,
            };
            (id, resolution)
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use sea_orm::{Database, DatabaseConnection};
    use svix_ksuid::KsuidLike as _;

    use super::*;
    use crate::table::migration::create_composite_alert_tables_for_test;

    fn definition(
        org: &str,
        id: &str,
        attributes: Option<serde_json::Value>,
    ) -> alert_composites::ActiveModel {
        alert_composites::ActiveModel {
            id: Set(id.to_string()),
            org: Set(org.to_string()),
            folder_id: Set("default".to_string()),
            name: Set(format!("Name {id}")),
            description: Set(Some("not cached".to_string())),
            expression: Set("true".to_string()),
            warning_counts_as_firing: Set(false),
            stale_child_policy: Set(0),
            destinations: Set(serde_json::json!(["pager"])),
            template: Set(None),
            context_attributes: Set(attributes),
            enabled: Set(true),
            silence_seconds: Set(0),
            creates_incident: Set(false),
            workflows: Set(serde_json::json!([])),
            priority: Set(None),
            tags: Set(None),
            owner: Set(None),
            last_edited_by: Set(None),
            updated_at: Set(Some(1)),
            evaluation_generation: Set(0),
            pending_period_sec: Set(0),
            incident_title_template: Set(None),
        }
    }

    fn summary(org: &str, id: &str, is_siem: bool) -> CompositeSummary {
        CompositeSummary {
            id: id.to_string(),
            org: org.to_string(),
            folder_id: "default".to_string(),
            name: format!("Name {id}"),
            enabled: true,
            is_siem,
        }
    }

    async fn db() -> DatabaseConnection {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        create_composite_alert_tables_for_test(&db).await.unwrap();
        db
    }

    /// A unique org per test, because every test shares the one process-wide cache.
    fn test_org(name: &str) -> String {
        format!("{name}-{}", svix_ksuid::Ksuid::new(None, None))
    }

    #[test]
    fn marks_siem_only_for_the_string_true() {
        use serde_json::json;
        for (attributes, expected) in [
            (None, false),
            (Some(json!({"siem": "true"})), true),
            (Some(json!({"siem": "false"})), false),
            (Some(json!({"siem": true})), false),
            (Some(json!({"team": "true"})), false),
            (Some(json!(["siem"])), false),
            (Some(json!("siem")), false),
        ] {
            assert_eq!(marks_siem(attributes.as_ref()), expected, "{attributes:?}");
        }
    }

    #[tokio::test]
    async fn slim_selects_read_every_org_and_find_only_the_named_composite() {
        let db = db().await;
        let siem = Some(serde_json::json!({"siem": "true"}));
        for (org, id, attributes) in [("a", "c1", siem), ("a", "c2", None), ("b", "c3", None)] {
            definition(org, id, attributes).insert(&db).await.unwrap();
        }
        let mut all = list_summaries_with(&db).await.unwrap();
        all.sort_by(|a, b| a.id.cmp(&b.id));
        assert_eq!(
            all,
            [
                summary("a", "c1", true),
                summary("a", "c2", false),
                summary("b", "c3", false)
            ]
        );
        assert_eq!(
            get_summary_with(&db, "a", "c2").await.unwrap(),
            Some(summary("a", "c2", false))
        );
        assert_eq!(get_summary_with(&db, "b", "c2").await.unwrap(), None);
    }

    #[tokio::test]
    async fn every_writer_updates_this_nodes_cache_after_it_commits() {
        let db = db().await;
        let org = test_org("writer");
        let created = create_with_children(&db, definition(&org, "c1", None), vec![])
            .await
            .unwrap();
        assert_eq!(cache::list(&org), [summary(&org, "c1", false)]);

        let mut renamed = definition(&org, "c1", Some(serde_json::json!({"siem": "true"})));
        renamed.name = Set("Renamed".to_string());
        update_with_children(&db, renamed, vec![]).await.unwrap();
        set_enabled(&db, &org, "c1", false, 2).await.unwrap();
        move_to_folder(&db, &org, "c1", "moved", "editor", 3)
            .await
            .unwrap();
        let expected = CompositeSummary {
            folder_id: "moved".to_string(),
            name: "Renamed".to_string(),
            enabled: false,
            ..summary(&org, "c1", true)
        };
        assert_eq!(cache::list(&org), [expected]);

        let mut replica = created;
        replica.definition.updated_at = Some(9);
        replica.definition.name = "Replicated".to_string();
        apply_replicated(&db, ReplicatedKind::Update, replica)
            .await
            .unwrap();
        assert_eq!(cache::list(&org)[0].name, "Replicated");

        delete_by_id(&db, &org, "c1").await.unwrap();
        assert!(cache::list(&org).is_empty());
    }

    #[tokio::test]
    async fn a_write_that_changes_nothing_leaves_the_cache_alone() {
        let db = db().await;
        let org = test_org("noop");
        assert_eq!(
            set_enabled(&db, &org, "absent", true, 1).await.unwrap(),
            None
        );
        let stale = CompositeWithChildren {
            definition: alert_composites::Model {
                id: "c1".to_string(),
                org: org.clone(),
                ..Default::default()
            },
            children: vec![],
        };
        let write = apply_replicated(&db, ReplicatedKind::Update, stale)
            .await
            .unwrap();
        assert_eq!(write, ReplicaWrite::Skip);
        assert!(cache::list(&org).is_empty());
    }

    #[tokio::test]
    async fn an_org_teardown_forgets_every_composite_of_that_org() {
        let db = db().await;
        let org = test_org("teardown");
        for id in ["c1", "c2"] {
            create_with_children(&db, definition(&org, id, None), vec![])
                .await
                .unwrap();
        }
        assert_eq!(cache::list(&org).len(), 2);
        // Its events go out before the delete; without a coordinator it stops before deleting.
        let committed = delete_by_org(&db, &org).await.is_ok();
        let left = list_by_org(&db, &org).await.unwrap().len();
        assert_eq!(left, if committed { 0 } else { 2 });
        assert_eq!(cache::list(&org).len(), left);
    }
}
