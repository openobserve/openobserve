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

pub mod cache;

use std::time::Duration;

use config::meta::synthetics::{
    BrowserConfig, ListSyntheticsParams, Synthetic, SyntheticAuth, SyntheticCookie,
    SyntheticFrequency, SyntheticSettings, SyntheticStatus, SyntheticType, SyntheticVariable,
};
use sea_orm::{
    ActiveModelTrait, ColumnTrait, ConnectionTrait, EntityTrait, PaginatorTrait, QueryFilter,
    QueryOrder, QuerySelect, Set, TransactionTrait, TryIntoModel, prelude::Expr,
};
use serde::{Deserialize, Serialize};

use super::{
    entity::synthetics_checks::{self, ActiveModel, Column, Entity},
    ttl_cache::TtlCache,
};
use crate::errors;

/// `org_id/synthetics_id` → the synthetic check **definition**, with load time.
///
/// The probe job path reads a check twice per job — once at `resolve` to build
/// the `CheckJob`, once at `ack` for its type and destinations — which is the
/// single biggest per-job read in the feature (~400/min at 100 checks). The
/// definition changes only when a user edits the check.
///
/// **This cache backs [`get_cached`] only, never [`get`].** The distinction is
/// load-bearing: `Synthetic` carries `next_run_at` and `last_check_status`
/// alongside the definition, and those are rewritten on *every run* by
/// `advance_schedule` / `update_last_check_status`. Invalidating on those would
/// make the cache useless (they fire at the same rate as the reads it serves),
/// so instead they deliberately do **not** invalidate — and callers that need
/// scheduling or status state must use [`get`], `fetch_due` or `get_alert_state`.
static SYNTHETIC_CACHE: TtlCache<Synthetic> = TtlCache::new(SYNTHETIC_CACHE_TTL);

const SYNTHETIC_CACHE_TTL: Duration = Duration::from_secs(15);

/// `(id, org_id, name, folder_id, enabled)`; no definition or run-state column is read.
type SummaryRow = (String, String, String, String, bool);

/// A check's search fields; `folder_id` is the `folders.id` primary key, as the row stores it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CheckSummary {
    pub id: String,
    pub org_id: String,
    pub name: String,
    pub folder_id: String,
    pub enabled: bool,
}

impl CheckSummary {
    fn from_row((id, org_id, name, folder_id, enabled): SummaryRow) -> Self {
        Self {
            id,
            org_id,
            name,
            folder_id,
            enabled,
        }
    }
}

impl From<&Synthetic> for CheckSummary {
    fn from(check: &Synthetic) -> Self {
        Self {
            id: check.id.clone(),
            org_id: check.org_id.clone(),
            name: check.name.clone(),
            folder_id: check.folder_id.clone(),
            enabled: check.enabled,
        }
    }
}

fn synthetic_cache_key(org_id: &str, id: &str) -> String {
    format!("{org_id}/{id}")
}

/// Drops one check from the definition cache. Called by every path that edits
/// a definition, so an edit is visible on this node immediately.
pub fn invalidate_cache(org_id: &str, id: &str) {
    SYNTHETIC_CACHE.remove(&synthetic_cache_key(org_id, id));
}

/// Drops the whole definition cache. Used where a write may touch many rows.
pub fn invalidate_all_cache() {
    SYNTHETIC_CACHE.clear();
}

/// Records a committed check in this node's [`cache`], then announces it like
/// [`invalidate_and_publish`]. Cached first: the event's re-read of the primary must land last.
pub async fn publish_saved(check: &Synthetic) {
    cache::upsert(CheckSummary::from(check));
    invalidate_and_publish(&check.org_id, &check.id).await;
}

/// Invalidates locally **and** tells every other node to do the same.
/// Only for a write that changes no field of [`CheckSummary`]; others call [`publish_saved`].
///
/// Write paths call this; the coordinator watcher calls the plain
/// [`invalidate_cache`], which is what stops an event from echoing forever.
///
/// A failed emit is logged, not propagated: the database write has already
/// committed, and the cache TTL is the backstop for a dropped event. Failing
/// the user's save because a cache hint did not send would be the worse trade.
pub async fn invalidate_and_publish(org_id: &str, id: &str) {
    invalidate_cache(org_id, id);
    if let Err(e) = crate::coordinator::synthetics::emit_check_put(org_id, id).await {
        log::error!("[synthetics] emit check cache event failed for {org_id}/{id}: {e}");
    }
}

/// Same as [`invalidate_and_publish`], but emits a *delete* event.
///
/// Both events invalidate identically on the receiving side, so this is not
/// about the handler — it is about the coordinator's key store. `emit_*_put`
/// writes a key; only a delete event removes it. Publishing a put on the delete
/// path would leave one dead key per check ever created, growing without bound.
async fn invalidate_and_publish_delete(org_id: &str, id: &str) {
    cache::remove(org_id, id);
    invalidate_cache(org_id, id);
    if let Err(e) = crate::coordinator::synthetics::emit_check_delete(org_id, id).await {
        log::error!("[synthetics] emit check delete event failed for {org_id}/{id}: {e}");
    }
}

// ── TryFrom: ORM model → meta type ───────────────────────────────────────────

impl TryFrom<synthetics_checks::Model> for Synthetic {
    type Error = errors::Error;

    fn try_from(m: synthetics_checks::Model) -> Result<Self, Self::Error> {
        let check_type: SyntheticType = serde_json::from_value(serde_json::Value::String(
            m.synthetics_type.clone(),
        ))
        .map_err(|e| {
            errors::Error::Message(format!(
                "invalid synthetics_type '{}': {e}",
                m.synthetics_type
            ))
        })?;

        let locations: Vec<String> = serde_json::from_value(m.locations)
            .map_err(|e| errors::Error::Message(format!("invalid locations JSON: {e}")))?;

        let destinations: Vec<String> = serde_json::from_value(m.destinations)
            .map_err(|e| errors::Error::Message(format!("invalid destinations JSON: {e}")))?;

        let tags: Vec<String> = serde_json::from_value(m.tags).unwrap_or_default();

        let frequency: SyntheticFrequency = serde_json::from_value(m.frequency).unwrap_or_default();

        let settings: SyntheticSettings = serde_json::from_value(m.settings).unwrap_or_default();

        let stored: StoredSecrets = serde_json::from_str(&m.secrets).unwrap_or_default();
        let auth = stored.auth;
        let cookies = stored.cookies;
        let variables = stored.variables;
        let config_secrets = stored.config;

        let last_check_status = SyntheticStatus::from_db(m.last_check_status);

        Ok(Synthetic {
            id: m.id,
            org_id: m.org_id,
            folder_id: m.folder_id,
            tz_offset: m.tz_offset,
            name: m.name,
            description: m.description,
            tags,
            check_type,
            target: m.target,
            config: m.config,
            frequency,
            locations,
            enabled: m.enabled,
            destinations,
            template: m.template,
            retries: settings.retries,
            cooldown_mins: settings.cooldown_mins,
            wait_before_retry_secs: settings.wait_before_retry_secs,
            alert_if_fails: settings.alert_if_fails,
            collect_rum_data: settings.collect_rum_data,
            session_replay: settings.session_replay,
            environments: settings.environments,
            auth,
            cookies,
            variables,
            config_secrets,
            start: settings.start,
            next_run_at: m.next_run_at,
            last_triggered_at: m.last_triggered_at,
            last_check_status,
            last_run_class: m.last_run_class,
            last_run_class_at: m.last_run_class_at,
            confirm_failures: Some(settings.confirm_failures),
            alert_on: settings.alert_on,
            owner: m.owner,
            created_at: m.created_at,
            updated_at: m.updated_at,
        })
    }
}

// ── Public CRUD API ───────────────────────────────────────────────────────────

/// Reads a check straight from the database. Every field is current, including
/// `next_run_at` and `last_check_status`.
///
/// Use this anywhere scheduling or status state matters. For the probe job path,
/// which only needs the definition, prefer [`get_cached`].
pub async fn get<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    id: &str,
) -> Result<Option<Synthetic>, errors::Error> {
    let maybe = get_model(conn, org_id, id).await?;
    maybe.map(Synthetic::try_from).transpose()
}

/// Reads a check **definition**, served from [`SYNTHETIC_CACHE`] when fresh.
///
/// Intended for the probe job path (`resolve`, `ack`), which needs `config`,
/// `check_type`, `target`, `destinations` and the retry settings — all of
/// which change only on a user edit.
///
/// # Staleness contract
///
/// - **Definition fields are correct**, within `SYNTHETIC_CACHE_TTL` of an edit made on another
///   node, and immediately for an edit made on this one.
/// - **`next_run_at` and `last_check_status` may be stale by design.** They are rewritten every run
///   and this cache is not invalidated when they change. Read them via [`get`], [`fetch_due`] or
///   [`get_alert_state`] instead.
///
/// A missing check is not cached — a resolve for a deleted check should keep
/// reaching the DB and failing loudly rather than being served from memory.
pub async fn get_cached<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    id: &str,
) -> Result<Option<Synthetic>, errors::Error> {
    let key = synthetic_cache_key(org_id, id);
    if let Some(cached) = SYNTHETIC_CACHE.get(&key) {
        return Ok(Some(cached));
    }

    let found = get(conn, org_id, id).await?;
    if let Some(synthetic) = &found {
        SYNTHETIC_CACHE.insert(key, synthetic.clone());
    }
    Ok(found)
}

/// Converts a batch of rows, dropping the ones that will not convert.
///
/// A row whose stored shape no longer parses — a `synthetics_type` written by a
/// newer build, a corrupt `locations` blob — is one check that cannot be read.
/// Collecting the batch with `?` made it every check: one such row 500s the
/// whole org's list API and stops `claim_due` for the entire deployment, so the
/// blast radius of one unreadable row was the fleet. Skipping keeps the other
/// 999 working.
///
/// Loud on purpose. The failure it replaces was at least obvious; a silent skip
/// would trade one visible outage for a check that quietly never runs, so every
/// dropped row is logged with its id and the parse error, and its id is
/// returned so the caller can surface it too.
fn convert_batch<T>(models: Vec<synthetics_checks::Model>, caller: &str) -> (Vec<T>, Vec<String>)
where
    T: TryFrom<synthetics_checks::Model, Error = errors::Error>,
{
    let mut converted = Vec::with_capacity(models.len());
    let mut skipped = Vec::new();
    for m in models {
        let id = m.id.clone();
        let org_id = m.org_id.clone();
        match T::try_from(m) {
            Ok(v) => converted.push(v),
            Err(e) => {
                log::error!("[synthetics] {caller}: skipping unreadable check {org_id}/{id}: {e}");
                config::metrics::SYNTHETICS_UNREADABLE_CHECKS_TOTAL.inc();
                skipped.push(id);
            }
        }
    }
    (converted, skipped)
}

pub async fn list<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    params: &ListSyntheticsParams,
) -> Result<Vec<Synthetic>, errors::Error> {
    let models = list_models(conn, org_id, params).await?;
    // A single unreadable row used to 500 the whole org's list — the UI renders
    // that as "no checks yet", so a total outage looked like an empty state.
    //
    // `count` still counts the skipped row, so a page can come back one short of
    // the total. That is the same shape any server-side filter has, and it beats
    // the alternative of a second full read just to make the number agree.
    let (checks, _skipped) = convert_batch(models, "list");
    Ok(checks)
}

/// Of `ids`, those in one of the folders with these primary keys.
pub async fn ids_in_folders<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    ids: &[String],
    folder_pks: &[String],
) -> Result<std::collections::HashSet<String>, errors::Error> {
    if ids.is_empty() || folder_pks.is_empty() {
        return Ok(Default::default());
    }
    Ok(Entity::find()
        .select_only()
        .column(Column::Id)
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::Id.is_in(ids))
        .filter(Column::FolderId.is_in(folder_pks))
        .into_tuple::<String>()
        .all(conn)
        .await?
        .into_iter()
        .collect())
}

pub async fn count<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    params: &ListSyntheticsParams,
) -> Result<u64, errors::Error> {
    if has_json_filters(params) {
        // location/tag live in JSON text columns: filter in Rust so count and
        // page agree.
        let models = Entity::find()
            .filter(Column::OrgId.eq(org_id))
            .apply_filters(params)
            .order_by_asc(Column::Name)
            .all(conn)
            .await?;
        return Ok(filter_and_paginate(models, params).1);
    }
    let q = Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .apply_filters(params);
    Ok(q.count(conn).await?)
}

/// Counts synthetics (any org) whose `locations` JSON array contains the given
/// location id — used to reject deleting a location that is still referenced.
/// Scans the locations column in Rust: the table is small (hundreds of rows)
/// and JSON LIKE semantics differ across Postgres/MySQL/SQLite.
pub async fn count_referencing_location<C: ConnectionTrait>(
    conn: &C,
    location_id: &str,
) -> Result<u64, errors::Error> {
    let rows: Vec<serde_json::Value> = Entity::find()
        .select_only()
        .column(Column::Locations)
        .into_tuple()
        .all(conn)
        .await?;
    Ok(rows
        .iter()
        .filter(|locs| {
            locs.as_array()
                .map(|a| a.iter().any(|v| v.as_str() == Some(location_id)))
                .unwrap_or(false)
        })
        .count() as u64)
}

/// Synthetics in one org whose `locations` array contains the given location
/// id. Filtered in Rust for the same cross-DB reason as
/// `count_referencing_location`; the per-org set is small.
pub async fn list_referencing_location<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    location_id: &str,
) -> Result<Vec<Synthetic>, errors::Error> {
    let models = Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .all(conn)
        .await?;
    let mut out = Vec::new();
    for m in models {
        let s = Synthetic::try_from(m)?;
        if s.locations.iter().any(|l| l == location_id) {
            out.push(s);
        }
    }
    Ok(out)
}

/// Location ids any synthetic in the org runs from, across every folder.
pub async fn location_ids_in_use<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
) -> Result<std::collections::HashSet<String>, errors::Error> {
    let rows: Vec<serde_json::Value> = Entity::find()
        .select_only()
        .column(Column::Locations)
        .filter(Column::OrgId.eq(org_id))
        .into_tuple()
        .all(conn)
        .await?;
    Ok(rows
        .iter()
        .filter_map(|locs| locs.as_array())
        .flatten()
        .filter_map(|v| v.as_str().map(String::from))
        .collect())
}

/// Every synthetic in an org, fully decoded; fails closed on a bad row, unlike `list`.
pub async fn list_fully_decoded<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
) -> Result<Vec<Synthetic>, errors::Error> {
    let models = Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .all(conn)
        .await?;
    let mut out = Vec::with_capacity(models.len());
    for m in models {
        let id = m.id.clone();
        let s = Synthetic::try_from(m).map_err(|e| {
            errors::Error::Message(format!("synthetic check {id} is unreadable: {e}"))
        })?;
        out.push(s);
    }
    Ok(out)
}

/// How many checks in an org are pinned to each environment, keyed by environment id.
pub async fn count_by_environment<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
) -> Result<std::collections::HashMap<String, u64>, errors::Error> {
    let rows: Vec<serde_json::Value> = Entity::find()
        .select_only()
        .column(Column::Settings)
        .filter(Column::OrgId.eq(org_id))
        .into_tuple()
        .all(conn)
        .await?;
    let mut counts = std::collections::HashMap::new();
    for settings in rows {
        let parsed: SyntheticSettings = serde_json::from_value(settings).unwrap_or_default();
        for env in parsed.environments {
            *counts.entry(env).or_insert(0) += 1;
        }
    }
    Ok(counts)
}

/// Picks the primary key for a new row. Split out of [`create`] so the
/// super-cluster branch is testable without a database. An empty id cannot be
/// honoured, so it falls back rather than inserting `""`.
fn new_check_id(check: &Synthetic, use_given_id: bool) -> String {
    if use_given_id && !check.id.is_empty() {
        check.id.clone()
    } else {
        config::ider::ksuid()
    }
}

/// Inserts a new check.
///
/// `use_given_id` keeps `check.id` instead of minting a fresh one. Only the
/// super-cluster consumer sets it: a check replicated from another region must
/// keep the primary key it was created with, or every region would invent its
/// own id for the same check and nothing would ever match up again. Mirrors
/// `table::alerts::create`.
pub async fn create<C: TransactionTrait>(
    conn: &C,
    org_id: &str,
    check: Synthetic,
    use_given_id: bool,
) -> Result<Synthetic, errors::Error> {
    let txn = conn.begin().await?;
    let id = new_check_id(&check, use_given_id);
    let result = insert_row(&txn, org_id, &id, &check).await?;
    txn.commit().await?;
    publish_saved(&result).await;
    Ok(result)
}

/// Inserts a check under `id` without touching the caches; the caller calls [`publish_saved`] after
/// its commit.
pub async fn insert_row<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    id: &str,
    check: &Synthetic,
) -> Result<Synthetic, errors::Error> {
    let now = config::utils::time::now_micros();
    let mut am = build_active_model(check)?;
    am.id = Set(id.to_owned());
    am.org_id = Set(org_id.to_owned());
    am.folder_id = Set(check.folder_id.clone());
    am.synthetics_type = Set(check_type_to_str(&check.check_type).to_owned());
    am.created_at = Set(now);
    am.updated_at = Set(now);
    am.next_run_at = Set(check.start.unwrap_or(0));
    am.owner = Set(check.owner.clone());

    let model = am.insert(conn).await?.try_into_model()?;
    let result = Synthetic::try_from(model)?;
    super::synthetics_refs::replace_for_parent(
        conn,
        org_id,
        &result.id,
        &super::synthetics_refs::refs_of(&result),
    )
    .await?;
    Ok(result)
}

pub async fn update<C: TransactionTrait>(
    conn: &C,
    org_id: &str,
    id: &str,
    check: Synthetic,
) -> Result<Synthetic, errors::Error> {
    let txn = conn.begin().await?;
    let result = update_row(&txn, org_id, id, &check).await?;
    txn.commit().await?;
    publish_saved(&result).await;
    Ok(result)
}

/// Updates a check's editable fields without touching the caches; the caller calls
/// [`publish_saved`] after its commit.
pub async fn update_row<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    id: &str,
    check: &Synthetic,
) -> Result<Synthetic, errors::Error> {
    let Some(m) = get_model(conn, org_id, id).await? else {
        return Err(errors::Error::Message(format!("check not found: {id}")));
    };

    let mut am: ActiveModel = m.into();
    update_mutable_fields(&mut am, check)?;
    am.updated_at = Set(config::utils::time::now_micros());

    let model = am.update(conn).await?.try_into_model()?;
    let result = Synthetic::try_from(model)?;
    super::synthetics_refs::replace_for_parent(
        conn,
        org_id,
        &result.id,
        &super::synthetics_refs::refs_of(&result),
    )
    .await?;
    Ok(result)
}

pub async fn put<C: TransactionTrait>(
    conn: &C,
    org_id: &str,
    check: Synthetic,
) -> Result<Synthetic, errors::Error> {
    let txn = conn.begin().await?;
    let now = config::utils::time::now_micros();

    let result = match get_model(&txn, org_id, &check.id).await? {
        Some(m) => {
            let mut am: ActiveModel = m.into();
            update_mutable_fields(&mut am, &check)?;
            am.updated_at = Set(now);
            let model = am.update(&txn).await?.try_into_model()?;
            Synthetic::try_from(model)?
        }
        None => {
            let mut am = build_active_model(&check)?;
            am.id = Set(check.id.clone());
            am.org_id = Set(org_id.to_owned());
            am.folder_id = Set(check.folder_id.clone());
            am.synthetics_type = Set(check_type_to_str(&check.check_type).to_owned());
            am.created_at = Set(now);
            am.updated_at = Set(now);
            let model = am.insert(&txn).await?.try_into_model()?;
            Synthetic::try_from(model)?
        }
    };

    super::synthetics_refs::replace_for_parent(
        &txn,
        org_id,
        &result.id,
        &super::synthetics_refs::refs_of(&result),
    )
    .await?;
    txn.commit().await?;
    publish_saved(&result).await;
    Ok(result)
}

pub async fn delete<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    id: &str,
) -> Result<bool, errors::Error> {
    let res = Entity::delete_many()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::Id.eq(id))
        .exec(conn)
        .await?;
    invalidate_and_publish_delete(org_id, id).await;
    Ok(res.rows_affected > 0)
}

/// Deletes every check of an org and drops each from the definition cache on every node.
pub async fn delete_by_org(org_id: &str) -> Result<u64, errors::Error> {
    delete_by_org_with(crate::db::get_orm_client_rw().await, org_id).await
}

/// Events go out after the delete, so no node's re-read can find a row that is about to go.
async fn delete_by_org_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
) -> Result<u64, errors::Error> {
    let delete = Entity::delete_many().filter(Column::OrgId.eq(org_id));
    let ids: Vec<String> = super::delete_returning(conn, delete, &[Column::Id]).await?;
    for id in &ids {
        invalidate_and_publish_delete(org_id, id).await;
    }
    Ok(ids.len() as u64)
}

/// Moves a batch of checks to a different folder.
pub async fn move_to_folder<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    ids: &[String],
    dst_folder_id: &str,
) -> Result<u64, errors::Error> {
    if ids.is_empty() {
        return Ok(0);
    }
    let res = Entity::update_many()
        .col_expr(Column::FolderId, Expr::value(dst_folder_id.to_owned()))
        .col_expr(
            Column::UpdatedAt,
            Expr::value(config::utils::time::now_micros()),
        )
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::Id.is_in(ids.to_vec()))
        .exec(conn)
        .await?;
    cache::set_folder(org_id, ids, dst_folder_id);
    for id in ids {
        invalidate_and_publish(org_id, id).await;
    }
    Ok(res.rows_affected)
}

/// Sets the `enabled` flag — used by the enable/pause API.
pub async fn set_enabled<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    id: &str,
    enabled: bool,
) -> Result<bool, errors::Error> {
    let res = Entity::update_many()
        .col_expr(Column::Enabled, Expr::value(enabled))
        .col_expr(
            Column::UpdatedAt,
            Expr::value(config::utils::time::now_micros()),
        )
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::Id.eq(id))
        .exec(conn)
        .await?;
    cache::set_enabled(org_id, id, enabled);
    invalidate_and_publish(org_id, id).await;
    Ok(res.rows_affected > 0)
}

/// `(org_id, id, enabled)` of every Playwright script check, across every org.
pub async fn list_script_checks<C: ConnectionTrait>(
    conn: &C,
) -> Result<Vec<(String, String, bool)>, errors::Error> {
    let rows: Vec<(String, String, bool, serde_json::Value)> = Entity::find()
        .select_only()
        .column(Column::OrgId)
        .column(Column::Id)
        .column(Column::Enabled)
        .column(Column::Config)
        .filter(Column::SyntheticsType.eq("browser"))
        .into_tuple()
        .all(conn)
        .await?;
    Ok(rows
        .into_iter()
        .filter(|(_, _, _, cfg)| config::meta::synthetics_script::is_script_config(cfg))
        .map(|(org, id, enabled, _)| (org, id, enabled))
        .collect())
}

/// Script inputs of the org: every name in `script.env` or a target placeholder of a script check.
pub async fn script_input_names<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
) -> Result<std::collections::BTreeSet<String>, errors::Error> {
    use config::meta::synthetics_script as script;
    let rows: Vec<(String, serde_json::Value)> = Entity::find()
        .select_only()
        .column(Column::Target)
        .column(Column::Config)
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::SyntheticsType.eq("browser"))
        .into_tuple()
        .all(conn)
        .await?;
    let mut names = std::collections::BTreeSet::new();
    for (target, cfg) in rows {
        if let Some(source) = script::script_of(&cfg) {
            names.extend(script::script_input_names(&target, &source));
        }
    }
    Ok(names)
}

pub async fn count_enabled_script_checks<C: ConnectionTrait>(
    conn: &C,
) -> Result<usize, errors::Error> {
    Ok(list_script_checks(conn)
        .await?
        .into_iter()
        .filter(|(_, _, enabled)| *enabled)
        .count())
}

// ── Scheduler helpers ─────────────────────────────────────────────────────────

/// Scheduler's fan-out data — the subset of Synthetic fields the scheduler needs.
pub struct DueCheck {
    pub id: String,
    pub name: String,
    pub org_id: String,
    pub check_type: SyntheticType,
    pub locations: Vec<String>,
    pub environments: Vec<String>,
    pub frequency: SyntheticFrequency,
    /// Minutes from UTC — used for cron scheduling. 0 = UTC.
    pub tz_offset: i32,
    /// The scheduled due time that made this check eligible. The scheduler
    /// anchors the NEXT run to this (fixed-rate) instead of `now`, so the tick
    /// lag doesn't accumulate into schedule drift.
    pub next_run_at: i64,
    /// Populated only for browser checks (parsed from config.browser_devices).
    pub browser_devices: Vec<config::meta::synthetics::BrowserDevice>,
    /// Steps the journey defines right now — 1 for protocol checks. The scheduler
    /// freezes it onto each job so a mid-flight edit cannot move the ack's ceiling.
    pub steps_configured: i32,
    /// Child ids the journey references, with multiplicity; empty for every non-composed check.
    pub subtest_refs: Vec<String>,
    pub tags: Vec<String>,
    /// The row's `last_triggered_at` before this claim, so a released claim can put it back.
    pub last_triggered_at: i64,
    /// Set only for a Playwright script check.
    pub script: Option<DueScript>,
}

/// What the scheduler needs to know about a script check.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DueScript {
    /// `script_revision.updated_by`; empty when the server never stamped it.
    pub updated_by: String,
    /// Lease length the whole job budget needs, frozen into the job metadata.
    pub lease_secs: i64,
}

/// Returns up to `limit` enabled checks whose `next_run_at` is at or before `now_us`.
/// Ordered by next_run_at ASC so the most overdue fire first.
///
/// NOTE: Does not use FOR UPDATE SKIP LOCKED — scheduling runs on a single scheduler node.
/// If multi-node scheduling is needed, convert to a raw SQL query with SKIP LOCKED.
impl TryFrom<synthetics_checks::Model> for DueCheck {
    type Error = errors::Error;

    fn try_from(m: synthetics_checks::Model) -> Result<Self, Self::Error> {
        let check_type: SyntheticType = serde_json::from_value(serde_json::Value::String(
            m.synthetics_type.clone(),
        ))
        .map_err(|e| {
            errors::Error::Message(format!(
                "invalid synthetics_type '{}' for {}: {e}",
                m.synthetics_type, m.id
            ))
        })?;

        let locations: Vec<String> = serde_json::from_value(m.locations)
            .map_err(|e| errors::Error::Message(format!("invalid locations for {}: {e}", m.id)))?;

        let frequency: SyntheticFrequency = serde_json::from_value(m.frequency).unwrap_or_default();

        let mut script = None;
        // One parse, two answers: `m.config` is moved into `from_value`, so the
        // devices and the frozen step count must come out of the same call.
        let (browser_devices, steps_configured, subtest_refs) =
            if check_type == SyntheticType::Browser {
                let cfg: BrowserConfig = serde_json::from_value(m.config).unwrap_or_default();
                // `unwrap_or_default()` makes an unreadable config ZERO steps, and
                // `validate_browser_config` rejects an empty journey — so a 0 means
                // "could not read the row". A 0 ceiling bills real work as nothing,
                // hence the floor of 1; saturating stops a negative ceiling.
                let steps = i32::try_from(cfg.steps.len().max(1)).unwrap_or(i32::MAX);
                let subtest_refs = config::meta::synthetics_composition::subtest_refs(&cfg.steps);
                let st: SyntheticSettings =
                    serde_json::from_value(m.settings.clone()).unwrap_or_default();
                script = due_script(&cfg, st.retries, st.wait_before_retry_secs);
                (cfg.browser_devices, steps, subtest_refs)
            } else {
                // §1.1: a protocol check is one step per attempt, never zero.
                (vec![], 1, Vec::new())
            };

        let tags: Vec<String> = serde_json::from_value(m.tags).unwrap_or_default();

        let settings: SyntheticSettings = serde_json::from_value(m.settings).unwrap_or_default();

        Ok(DueCheck {
            id: m.id,
            name: m.name,
            org_id: m.org_id,
            check_type,
            locations,
            environments: settings.environments,
            frequency,
            tz_offset: m.tz_offset,
            next_run_at: m.next_run_at,
            browser_devices,
            steps_configured,
            subtest_refs,
            tags,
            last_triggered_at: m.last_triggered_at,
            script,
        })
    }
}

fn due_script(cfg: &BrowserConfig, retries: i32, wait_before_retry_secs: i32) -> Option<DueScript> {
    use config::meta::synthetics_script as s;
    if cfg.runtime.as_deref() != Some(s::RUNTIME_PLAYWRIGHT_TEST) {
        return None;
    }
    let whole = s::whole_job_budget_ms(
        cfg.browser_devices.len(),
        retries,
        wait_before_retry_secs,
        cfg.journey_budget_ms.unwrap_or(300_000),
    );
    Some(DueScript {
        updated_by: cfg
            .script_revision
            .as_ref()
            .map(|r| r.updated_by.clone())
            .unwrap_or_default(),
        lease_secs: s::script_lease_secs(whole),
    })
}

/// The one definition of "this check should be running by now": enabled, slot
/// already reached, most overdue first, bounded.
///
/// Shared by [`fetch_due`], [`claim_due`] and [`fetch_overdue`] because the
/// orphan detector's whole claim is "the scheduler would have taken this and
/// didn't". Two hand-copied predicates make that claim false the moment one of
/// them gains a filter — a replication-era `owner_region` added to the
/// scheduler's side would leave the detector alerting on every check another
/// region legitimately owns. Only the PROJECTION differs between callers: the
/// scheduler needs the whole row to fan out, the detector needs seven columns.
fn due_checks_query(now_us: i64, limit: u64) -> sea_orm::Select<Entity> {
    Entity::find()
        .filter(Column::Enabled.eq(true))
        .filter(Column::NextRunAt.lte(now_us))
        .order_by_asc(Column::NextRunAt)
        .limit(limit)
}

pub async fn fetch_due<C: ConnectionTrait>(
    conn: &C,
    now_us: i64,
    limit: u64,
) -> Result<Vec<DueCheck>, errors::Error> {
    let models = due_checks_query(now_us, limit).all(conn).await?;

    let (due, _skipped) = convert_batch(models, "fetch_due");
    Ok(due)
}

/// A check the orphan detector may need to report.
///
/// Deliberately **not** an extension of [`DueCheck`]. That is the scheduler's
/// fan-out payload — it carries locations and browser devices the scheduler
/// needs, and none of the anchors this needs. The detector measures against
/// `next_run_at` when it is set, and falls back to `last_triggered_at` /
/// `updated_at` when it is 0, because 0 means "fire immediately" rather than
/// "not scheduled".
pub struct OrphanCandidate {
    pub id: String,
    pub org_id: String,
    pub name: String,
    pub frequency: SyntheticFrequency,
    /// Minutes from UTC — needed to resolve a cron schedule's slot spacing.
    pub tz_offset: i32,
    pub next_run_at: i64,
    pub last_triggered_at: i64,
    pub updated_at: i64,
}

/// The projected row behind [`OrphanCandidate`] — exactly the columns the
/// detector reads, and no more. `config` (full Playwright scripts) and
/// `secrets` (encrypted blobs) run to several KB per row; pulling them a
/// thousand at a time to compare a timestamp is the same waste
/// [`get_alert_state`] avoids on the ack path.
#[derive(sea_orm::FromQueryResult)]
struct OrphanRow {
    id: String,
    org_id: String,
    name: String,
    frequency: sea_orm::JsonValue,
    tz_offset: i32,
    next_run_at: i64,
    last_triggered_at: i64,
    updated_at: i64,
}

impl From<OrphanRow> for OrphanCandidate {
    fn from(r: OrphanRow) -> Self {
        // Same tolerance as `DueCheck::try_from`: a malformed frequency degrades
        // to the default rather than failing, so one bad row cannot blind the
        // detector to every other check in the batch.
        let frequency: SyntheticFrequency = serde_json::from_value(r.frequency).unwrap_or_default();

        OrphanCandidate {
            id: r.id,
            org_id: r.org_id,
            name: r.name,
            frequency,
            tz_offset: r.tz_offset,
            next_run_at: r.next_run_at,
            last_triggered_at: r.last_triggered_at,
            updated_at: r.updated_at,
        }
    }
}

/// Enabled checks whose scheduled slot is already in the past, most overdue
/// first. `next_run_at = 0` means "fire immediately", so those are candidates
/// too — a scheduler drains them within a tick, and one still sitting at 0 is
/// the signal the orphan detector is looking for.
///
/// This is a read-only superset of what `claim_due` would take; whether a
/// candidate is actually orphaned is the caller's decision, since the threshold
/// is per-check (N of its own intervals).
pub async fn fetch_overdue<C: ConnectionTrait>(
    conn: &C,
    now_us: i64,
    limit: u64,
) -> Result<Vec<OrphanCandidate>, errors::Error> {
    let rows = due_checks_query(now_us, limit)
        .select_only()
        .column(Column::Id)
        .column(Column::OrgId)
        .column(Column::Name)
        .column(Column::Frequency)
        .column(Column::TzOffset)
        .column(Column::NextRunAt)
        .column(Column::LastTriggeredAt)
        .column(Column::UpdatedAt)
        .into_model::<OrphanRow>()
        .all(conn)
        .await?;

    Ok(rows.into_iter().map(OrphanCandidate::from).collect())
}

/// Updates `last_triggered_at` and `next_run_at` after the scheduler fans out a check.
/// Claims every due check in one pass, returning only the ones THIS node won.
///
/// This is the design's scheduler claim (`designs/synthetics/01-server-architecture.md`
/// §4.2): "Run 2+ replicas; they self-shard via `SELECT … FOR UPDATE SKIP
/// LOCKED` — no leader election."
///
/// Why locking beats the per-row compare-and-swap it replaces, at scale:
///
/// * **The nodes self-shard.** A locker skips rows another node already holds and takes *different*
///   due checks instead, so N schedulers split the backlog. Under a CAS every node reads the same
///   candidate list, one wins them all, and the losers issue one doomed UPDATE per check —
///   `FETCH_LIMIT` wasted writes per node per tick.
/// * **Losers do no writes at all.** The skip happens in the SELECT, so a node that loses a row
///   never issues its UPDATE.
///
/// The advance happens **inside** the same transaction, because the row locks
/// only exist until COMMIT — claiming and advancing separately would reopen the
/// race this closes. `next_run_for` computes each check's next slot; it is a
/// callback because that calculation (interval vs cron, tz, skip-missed) lives
/// with the scheduler, while the lock has to be held here.
///
/// Fan-out is deliberately left to the caller, *after* the commit: holding row
/// locks on user-facing config rows across N job inserts would stall any
/// concurrent edit of those checks for the duration.
///
/// SQLite has no `FOR UPDATE`, and needs none — it is single-node by
/// construction (`config.rs:3182` restricts cluster mode to Postgres), so no
/// second scheduler can exist to race with.
pub async fn claim_due<C>(
    conn: &C,
    now_us: i64,
    limit: u64,
    next_run_for: impl Fn(&DueCheck) -> i64,
) -> Result<Vec<DueCheck>, errors::Error>
where
    C: ConnectionTrait + TransactionTrait,
{
    let txn = conn.begin().await?;

    let mut query = due_checks_query(now_us, limit);
    if txn.get_database_backend() == sea_orm::DatabaseBackend::Postgres {
        query = query.lock_with_behavior(
            sea_orm::sea_query::LockType::Update,
            sea_orm::sea_query::LockBehavior::SkipLocked,
        );
    }
    let models = query.all(&txn).await?;

    // Skip-and-log rather than fail the batch: an unreadable row is one check
    // that cannot be scheduled, and it must not cost the other 999. Failing
    // here stopped the scheduler for the whole deployment every five seconds,
    // and nothing anywhere ran.
    //
    // The skipped rows are not silently dropped twice over: they stay enabled
    // and overdue, so the orphan detector — which reads the same predicate
    // through an infallible projection — keeps reporting them, and that is the
    // signal that says a check is not running.
    let (due, _skipped): (Vec<DueCheck>, _) = convert_batch(models, "claim_due");

    for check in &due {
        Entity::update_many()
            .col_expr(Column::LastTriggeredAt, Expr::value(now_us))
            .col_expr(Column::NextRunAt, Expr::value(next_run_for(check)))
            .filter(Column::Id.eq(check.id.as_str()))
            .exec(&txn)
            .await?;
    }

    txn.commit().await?;
    Ok(due)
}

/// Undoes a claim made at `claimed_at` unless a later claim or edit moved the check.
pub async fn release_claim<C: ConnectionTrait>(
    conn: &C,
    id: &str,
    claimed_at: i64,
    (slot, triggered_at): (i64, i64),
) -> Result<bool, errors::Error> {
    let result = Entity::update_many()
        .col_expr(Column::NextRunAt, Expr::value(slot))
        .col_expr(Column::LastTriggeredAt, Expr::value(triggered_at))
        .filter(Column::Id.eq(id))
        .filter(Column::LastTriggeredAt.eq(claimed_at))
        .exec(conn)
        .await?;
    Ok(result.rows_affected > 0)
}

/// Unconditionally sets a check's schedule. For user-initiated changes (edit,
/// disable, run-now), where the user's action must always win.
///
/// **Schedulers must not use this** — see [`try_claim_slot`].
pub async fn advance_schedule<C: ConnectionTrait>(
    conn: &C,
    id: &str,
    last_triggered_at: i64,
    next_run_at: i64,
) -> Result<(), errors::Error> {
    Entity::update_many()
        .col_expr(Column::LastTriggeredAt, Expr::value(last_triggered_at))
        .col_expr(Column::NextRunAt, Expr::value(next_run_at))
        .filter(Column::Id.eq(id))
        .exec(conn)
        .await?;
    Ok(())
}

/// Updates `last_check_status` after a probe acks a job.
///
/// Returns `true` when the stored value actually CHANGED — `false` for a repeat
/// of the same status, and for a check that is not in this region at all.
///
/// The `ne` filter is what makes transition-only replication possible. This is
/// called on every ack, so a caller that published unconditionally would put a
/// message on the super-cluster queue for every run of every check, forever;
/// publishing on `true` instead makes the traffic scale with status *flips*, and
/// a healthy check acking every minute sends nothing. It also makes the write
/// idempotent, which is what lets the super-cluster consumer treat a redelivery
/// as a no-op rather than having to remember what it already applied.
///
/// One statement, so there is no read-modify-write window for two acks of the
/// same check to race through — the database decides who changed the value.
pub async fn update_last_check_status<C: ConnectionTrait>(
    conn: &C,
    id: &str,
    status: i32,
) -> Result<bool, errors::Error> {
    let res = Entity::update_many()
        .col_expr(Column::LastCheckStatus, Expr::value(status))
        // The status-page rebuilder's delta read watermarks on `updated_at`;
        // the `ne` filter keeps this transition-only, so healthy acks bump
        // nothing (`advance_schedule` must NOT bump it — it fires every run).
        .col_expr(
            Column::UpdatedAt,
            Expr::value(config::utils::time::now_micros()),
        )
        .filter(Column::Id.eq(id))
        .filter(Column::LastCheckStatus.ne(status))
        .exec(conn)
        .await?;
    Ok(res.rows_affected > 0)
}

/// `(org, name)` of each check whose template override is `template`; `None` is every org.
pub async fn names_using_template<C: ConnectionTrait>(
    conn: &C,
    org_id: Option<&str>,
    template: &str,
) -> Result<Vec<(String, String)>, errors::Error> {
    let mut query = Entity::find()
        .select_only()
        .column(Column::OrgId)
        .column(Column::Name)
        .filter(Column::Template.eq(template));
    if let Some(org) = org_id {
        query = query.filter(Column::OrgId.eq(org));
    }
    Ok(query
        .order_by_asc(Column::Name)
        .into_tuple::<(String, String)>()
        .all(conn)
        .await?)
}

/// The template each check in scope names, one entry per check, for the template list's usage
/// counts.
pub async fn templates_in_use<C: ConnectionTrait>(
    conn: &C,
    org_id: Option<&str>,
) -> Result<Vec<String>, errors::Error> {
    let mut query = Entity::find()
        .select_only()
        .column(Column::Template)
        .filter(Column::Template.is_not_null());
    if let Some(org) = org_id {
        query = query.filter(Column::OrgId.eq(org));
    }
    Ok(query
        .into_tuple::<Option<String>>()
        .all(conn)
        .await?
        .into_iter()
        .flatten()
        .collect())
}

/// The status badge and the status page run streaks, as one completed run leaves them.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StatusStreaks {
    pub last_check_status: i32,
    pub down_runs: i32,
    pub up_runs: i32,
    /// `scheduled_ts` of the run that wrote these values, in microseconds.
    pub run_ts: i64,
    /// `RunClass` DB integer of that run.
    pub run_class: i32,
    /// `scheduled_ts` of the first run in the current `run_class`, in microseconds.
    pub run_class_at: i64,
    /// `scheduled_ts` of the newest run that tested the site, in microseconds. 0 = none.
    pub tested_at: i64,
    /// Finish time of the run that started the current Up streak, in microseconds. It never goes
    /// down, so a false alarm hold that saved an older value ends. 0 = no recovery yet.
    pub recovered_at: i64,
    /// The row's streaks match `status_streak_sig`, so a writer of this build wrote them. An older
    /// build does not move the recovery stamp; when it wrote the row, a recovery may be missing
    /// from the stamp. Always true on a value that this build computes.
    pub signed: bool,
}

/// Signature of the streak columns and the recovery stamp. Every writer of this build stores it
/// with them, and an older build changes the streaks without it, which [`StatusStreaks::signed`]
/// detects. The stamp is part of it, so streaks paired with a stamp from another snapshot (an older
/// replicated copy after the stamp merge kept a newer stamp) read as unsigned. All zeros, as on a
/// new check, signs to 0, which is the column default.
pub fn streak_sig(
    down_runs: i32,
    up_runs: i32,
    run_ts: i64,
    run_class: i32,
    recovered_at: i64,
) -> i64 {
    if down_runs == 0 && up_runs == 0 && run_ts == 0 && run_class == 0 && recovered_at == 0 {
        return 0;
    }
    // FNV-1a over the five values: stable across builds and platforms.
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for v in [
        down_runs as i64,
        up_runs as i64,
        run_ts,
        run_class as i64,
        recovered_at,
    ] {
        for b in v.to_le_bytes() {
            h ^= u64::from(b);
            h = h.wrapping_mul(0x0100_0000_01b3);
        }
    }
    // Never 0, so a changed row cannot match the default by chance.
    ((h >> 1) as i64).max(1)
}

/// A new check: all zeros, which signs to the column default, so it is signed.
impl Default for StatusStreaks {
    fn default() -> Self {
        Self {
            last_check_status: 0,
            down_runs: 0,
            up_runs: 0,
            run_ts: 0,
            run_class: 0,
            run_class_at: 0,
            tested_at: 0,
            recovered_at: 0,
            signed: true,
        }
    }
}

/// A signature value that [`streak_sig`] never returns, so the row reads as unsigned.
const UNSIGNED: i64 = -1;

impl StatusStreaks {
    fn sig(&self) -> i64 {
        streak_sig(
            self.down_runs,
            self.up_runs,
            self.run_ts,
            self.run_class,
            self.recovered_at,
        )
    }
}

/// Reads the badge and run streaks of one check. `None` when the check is not in this region.
pub async fn get_status_streaks<C: ConnectionTrait>(
    conn: &C,
    id: &str,
) -> Result<Option<StatusStreaks>, errors::Error> {
    let row = Entity::find_by_id(id)
        .select_only()
        .column(Column::LastCheckStatus)
        .column(Column::StatusDownRuns)
        .column(Column::StatusUpRuns)
        .column(Column::StatusRunTs)
        .column(Column::LastRunClass)
        .column(Column::LastRunClassAt)
        .column(Column::LastTestedAt)
        .column(Column::StatusRecoveredAt)
        .column(Column::StatusStreakSig)
        .into_tuple::<(i32, i32, i32, i64, i32, i64, i64, i64, i64)>()
        .one(conn)
        .await?;
    Ok(row.map(
        |(
            last_check_status,
            down_runs,
            up_runs,
            run_ts,
            run_class,
            run_class_at,
            tested_at,
            recovered_at,
            sig,
        )| StatusStreaks {
            last_check_status,
            down_runs,
            up_runs,
            run_ts,
            run_class,
            run_class_at,
            tested_at,
            recovered_at,
            signed: sig == streak_sig(down_runs, up_runs, run_ts, run_class, recovered_at),
        },
    ))
}

/// [`get_status_streaks`] as a locking current read, so a retry inside a repeatable-read
/// transaction sees the latest row.
pub async fn lock_status_streaks<C: ConnectionTrait>(
    conn: &C,
    id: &str,
) -> Result<Option<StatusStreaks>, errors::Error> {
    let row = Entity::find_by_id(id)
        .select_only()
        .column(Column::LastCheckStatus)
        .column(Column::StatusDownRuns)
        .column(Column::StatusUpRuns)
        .column(Column::StatusRunTs)
        .column(Column::LastRunClass)
        .column(Column::LastRunClassAt)
        .column(Column::LastTestedAt)
        .column(Column::StatusRecoveredAt)
        .column(Column::StatusStreakSig)
        .lock_exclusive()
        .into_tuple::<(i32, i32, i32, i64, i32, i64, i64, i64, i64)>()
        .one(conn)
        .await?;
    Ok(row.map(
        |(
            last_check_status,
            down_runs,
            up_runs,
            run_ts,
            run_class,
            run_class_at,
            tested_at,
            recovered_at,
            sig,
        )| StatusStreaks {
            last_check_status,
            down_runs,
            up_runs,
            run_ts,
            run_class,
            run_class_at,
            tested_at,
            recovered_at,
            signed: sig == streak_sig(down_runs, up_runs, run_ts, run_class, recovered_at),
        },
    ))
}

/// Writes `next` only if the row still holds `expected`; `updated_at` moves only when a status page
/// value changed.
pub async fn swap_status_streaks<C: ConnectionTrait>(
    conn: &C,
    id: &str,
    expected: &StatusStreaks,
    next: &StatusStreaks,
) -> Result<bool, errors::Error> {
    let mut q = Entity::update_many()
        .col_expr(Column::LastCheckStatus, Expr::value(next.last_check_status))
        .col_expr(Column::StatusDownRuns, Expr::value(next.down_runs))
        .col_expr(Column::StatusUpRuns, Expr::value(next.up_runs))
        .col_expr(Column::StatusRunTs, Expr::value(next.run_ts))
        .col_expr(Column::LastRunClass, Expr::value(next.run_class))
        .col_expr(Column::LastRunClassAt, Expr::value(next.run_class_at))
        .col_expr(Column::LastTestedAt, Expr::value(next.tested_at))
        .col_expr(Column::StatusRecoveredAt, Expr::value(next.recovered_at))
        .col_expr(Column::StatusStreakSig, Expr::value(next.sig()));
    if streaks_differ(expected, next) {
        q = q.col_expr(
            Column::UpdatedAt,
            Expr::value(config::utils::time::now_micros()),
        );
    }
    let res = q
        .filter(Column::Id.eq(id))
        .filter(Column::LastCheckStatus.eq(expected.last_check_status))
        .filter(Column::StatusDownRuns.eq(expected.down_runs))
        .filter(Column::StatusUpRuns.eq(expected.up_runs))
        .filter(Column::StatusRunTs.eq(expected.run_ts))
        .filter(Column::LastRunClass.eq(expected.run_class))
        .filter(Column::LastRunClassAt.eq(expected.run_class_at))
        .filter(Column::StatusRecoveredAt.eq(expected.recovered_at))
        .exec(conn)
        .await?;
    Ok(res.rows_affected > 0)
}

/// Applies replicated streaks unless the local row holds a newer run; `run_ts = 0` is a badge-only
/// message.
pub async fn apply_replicated_streaks<C: ConnectionTrait>(
    conn: &C,
    id: &str,
    next: &StatusStreaks,
) -> Result<bool, errors::Error> {
    if next.run_ts == 0 {
        // Only an older producer sends a badge-only message. It can stand for a recovery that did
        // not move the stamp, so the row stops being signed.
        let badge = update_last_check_status(conn, id, next.last_check_status).await?;
        void_recovery_stamp(conn, id, config::utils::time::now_micros()).await?;
        return Ok(badge);
    }
    let res = Entity::update_many()
        .col_expr(Column::LastCheckStatus, Expr::value(next.last_check_status))
        .col_expr(Column::StatusDownRuns, Expr::value(next.down_runs))
        .col_expr(Column::StatusUpRuns, Expr::value(next.up_runs))
        .col_expr(Column::StatusRunTs, Expr::value(next.run_ts))
        .col_expr(Column::LastRunClass, Expr::value(next.run_class))
        .col_expr(Column::LastRunClassAt, Expr::value(next.run_class_at))
        .col_expr(Column::LastTestedAt, Expr::value(next.tested_at))
        // A message from an older producer carries no proof that its stamp is complete.
        .col_expr(
            Column::StatusStreakSig,
            Expr::value(if next.signed { next.sig() } else { UNSIGNED }),
        )
        .col_expr(
            Column::UpdatedAt,
            Expr::value(config::utils::time::now_micros()),
        )
        .filter(Column::Id.eq(id))
        // `<=` so a late run's rebuilt streaks, which keep the newest `run_ts`, still replicate.
        .filter(Column::StatusRunTs.lte(next.run_ts))
        .exec(conn)
        .await?;
    let stamp_moved = apply_replicated_recovery(conn, id, next.recovered_at).await?;
    if !next.signed {
        // The `run_ts` filter can drop this message, and a later signed snapshot can overwrite it.
        // Either way it can stand for a recovery that this row never saw, so no hold may survive.
        void_recovery_stamp(conn, id, config::utils::time::now_micros()).await?;
    }
    Ok(res.rows_affected > 0 || stamp_moved || !next.signed)
}

/// For a message from an older producer: marks the row unsigned and moves its recovery stamp past
/// `now`, whatever `run_ts` the row holds. The stamp never goes down, so no mark armed before this
/// can match again. Safe to run twice. Moves `updated_at`, so the status page rebuilder reads the
/// row again and drops the hold at its next tick.
async fn void_recovery_stamp<C: ConnectionTrait>(
    conn: &C,
    id: &str,
    now: i64,
) -> Result<(), errors::Error> {
    // Two updates, so no SQL dialect needs GREATEST. The second one sets values that the first one
    // would move again, so it runs last.
    Entity::update_many()
        .col_expr(
            Column::StatusRecoveredAt,
            Expr::col(Column::StatusRecoveredAt).add(1),
        )
        .col_expr(Column::StatusStreakSig, Expr::value(UNSIGNED))
        .col_expr(Column::UpdatedAt, Expr::value(now))
        .filter(Column::Id.eq(id))
        .filter(Column::StatusRecoveredAt.gt(now))
        .exec(conn)
        .await?;
    Entity::update_many()
        .col_expr(Column::StatusRecoveredAt, Expr::value(now + 1))
        .col_expr(Column::StatusStreakSig, Expr::value(UNSIGNED))
        .col_expr(Column::UpdatedAt, Expr::value(now))
        .filter(Column::Id.eq(id))
        .filter(Column::StatusRecoveredAt.lte(now))
        .exec(conn)
        .await?;
    Ok(())
}

/// Moves the recovery stamp forward, whatever `run_ts` the local row holds. A late recovery
/// message must still end a false alarm hold after the local row took a newer run.
async fn apply_replicated_recovery<C: ConnectionTrait>(
    conn: &C,
    id: &str,
    recovered_at: i64,
) -> Result<bool, errors::Error> {
    if recovered_at <= 0 {
        return Ok(false);
    }
    let res = Entity::update_many()
        .col_expr(Column::StatusRecoveredAt, Expr::value(recovered_at))
        .col_expr(
            Column::UpdatedAt,
            Expr::value(config::utils::time::now_micros()),
        )
        .filter(Column::Id.eq(id))
        .filter(Column::StatusRecoveredAt.lt(recovered_at))
        .exec(conn)
        .await?;
    Ok(res.rows_affected > 0)
}

/// After the job cluster claim moves to this cluster: moves every recovery stamp past `now` and
/// disarms every false alarm hold, so no hold from the old owner can match a new stamp. Safe to
/// run twice, and safe to run on two nodes at once. A marked failure that still goes on then
/// opens a new incident.
///
/// The signature covers the stamp. A failing row moves in one update that also signs it for its
/// new stamp when it was signed, so a false alarm mark made right after the reset can hold, and
/// no reader or overlapping reset sees the new stamp with the old signature. Rows that do not
/// fail move in bulk: no hold applies to them, so their signature does not matter until the next
/// run signs them again.
pub async fn reset_false_alarm_holds<C: ConnectionTrait>(
    conn: &C,
    now: i64,
) -> Result<(), errors::Error> {
    for row in failing_stamp_rows(conn).await? {
        move_failing_row(conn, Some(row), now).await?;
    }
    // Two updates, so no SQL dialect needs GREATEST. The order matters: the second one sets
    // values that the first one would move again.
    Entity::update_many()
        .col_expr(
            Column::StatusRecoveredAt,
            Expr::col(Column::StatusRecoveredAt).add(1),
        )
        .col_expr(Column::UpdatedAt, Expr::value(now))
        .filter(Column::StatusDownRuns.eq(0))
        .filter(Column::StatusRecoveredAt.gt(now))
        .exec(conn)
        .await?;
    Entity::update_many()
        .col_expr(Column::StatusRecoveredAt, Expr::value(now + 1))
        .col_expr(Column::UpdatedAt, Expr::value(now))
        .filter(Column::StatusDownRuns.eq(0))
        .filter(Column::StatusRecoveredAt.lte(now))
        .exec(conn)
        .await?;
    // A row that started to fail after the first read kept its old stamp in both bulk updates.
    for row in failing_stamp_rows(conn).await? {
        if row.recovered_at <= now {
            move_failing_row(conn, Some(row), now).await?;
        }
    }
    super::status_pages::disarm_false_alarm_holds(conn).await?;
    Ok(())
}

/// The columns that one stamp move reads and compares.
#[derive(Clone, Debug)]
pub(crate) struct StampRow {
    pub(crate) id: String,
    down_runs: i32,
    up_runs: i32,
    run_ts: i64,
    run_class: i32,
    pub(crate) recovered_at: i64,
    sig: i64,
}

type StampTuple = (String, i32, i32, i64, i32, i64, i64);

fn stamp_query() -> sea_orm::Select<Entity> {
    Entity::find()
        .select_only()
        .column(Column::Id)
        .column(Column::StatusDownRuns)
        .column(Column::StatusUpRuns)
        .column(Column::StatusRunTs)
        .column(Column::LastRunClass)
        .column(Column::StatusRecoveredAt)
        .column(Column::StatusStreakSig)
}

fn stamp_row(
    (id, down_runs, up_runs, run_ts, run_class, recovered_at, sig): StampTuple,
) -> StampRow {
    StampRow {
        id,
        down_runs,
        up_runs,
        run_ts,
        run_class,
        recovered_at,
        sig,
    }
}

async fn failing_stamp_rows<C: ConnectionTrait>(conn: &C) -> Result<Vec<StampRow>, errors::Error> {
    Ok(stamp_query()
        .filter(Column::StatusDownRuns.gt(0))
        .into_tuple::<StampTuple>()
        .all(conn)
        .await?
        .into_iter()
        .map(stamp_row)
        .collect())
}

pub(crate) async fn read_stamp_row<C: ConnectionTrait>(
    conn: &C,
    id: &str,
) -> Result<Option<StampRow>, errors::Error> {
    Ok(stamp_query()
        .filter(Column::Id.eq(id))
        .into_tuple::<StampTuple>()
        .one(conn)
        .await?
        .map(stamp_row))
}

/// Moves the stamp of one row the way [`reset_false_alarm_holds`] does, in one update that keeps
/// the row signed if it was signed and leaves it unsigned otherwise. The update applies only to
/// the values it read. If another write came first, it reads the row again and retries, so an
/// overlapping reset moves the stamp once more and signs the final value. After a few lost races
/// it gives up and leaves the row as the other writer left it.
pub(crate) async fn move_failing_row<C: ConnectionTrait>(
    conn: &C,
    first: Option<StampRow>,
    now: i64,
) -> Result<(), errors::Error> {
    let Some(mut row) = first else {
        return Ok(());
    };
    let id = row.id.clone();
    for _ in 0..5 {
        let moved = if row.recovered_at > now {
            row.recovered_at + 1
        } else {
            now + 1
        };
        let signed = row.sig
            == streak_sig(
                row.down_runs,
                row.up_runs,
                row.run_ts,
                row.run_class,
                row.recovered_at,
            );
        let sig = if signed {
            streak_sig(row.down_runs, row.up_runs, row.run_ts, row.run_class, moved)
        } else {
            UNSIGNED
        };
        let res = Entity::update_many()
            .col_expr(Column::StatusRecoveredAt, Expr::value(moved))
            .col_expr(Column::StatusStreakSig, Expr::value(sig))
            // A rebuilder that read the row before this write must read it again.
            .col_expr(
                Column::UpdatedAt,
                Expr::value(config::utils::time::now_micros().max(now + 1)),
            )
            .filter(Column::Id.eq(id.as_str()))
            .filter(Column::StatusDownRuns.eq(row.down_runs))
            .filter(Column::StatusUpRuns.eq(row.up_runs))
            .filter(Column::StatusRunTs.eq(row.run_ts))
            .filter(Column::LastRunClass.eq(row.run_class))
            .filter(Column::StatusRecoveredAt.eq(row.recovered_at))
            .filter(Column::StatusStreakSig.eq(row.sig))
            .exec(conn)
            .await?;
        if res.rows_affected > 0 {
            return Ok(());
        }
        match read_stamp_row(conn, &id).await? {
            Some(r) => row = r,
            None => return Ok(()),
        }
    }
    Ok(())
}

/// The alert bookkeeping a completed run needs in order to decide whether to
/// notify. Read and written by the ack path only.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct AlertState {
    /// Runs that failed back to back. Reset to 0 by a pass.
    pub consecutive_failures: i32,
    /// When a notification was last sent, in microseconds. 0 = never.
    pub last_alert_at: i64,
    /// Whether the check is currently in the alerting state.
    pub alerting: bool,
    /// When a degradation was last reported, in microseconds. 0 = not currently
    /// degraded. Degradation persists for as long as the certificate takes to
    /// expire, so it is suppressed by transition rather than by a time window.
    pub degraded_notified_at: i64,
    /// When the current Not measured gap started, in microseconds. 0 = no gap.
    pub gap_since: i64,
    /// Not measured runs in a row in the current gap.
    pub gap_runs: i32,
    /// When the gap notice of the current gap was sent. 0 = not sent, so no resumed notice is due.
    pub gap_notified_at: i64,
    /// When the run that closed the gap finished, while its "Monitoring resumed" notice is owed.
    pub gap_resumed_at: i64,
}

/// Reads the alert state without pulling the whole check (config, secrets and
/// step definitions are several KB, and this runs on every ack).
pub async fn get_alert_state<C: ConnectionTrait>(
    conn: &C,
    id: &str,
) -> Result<Option<AlertState>, errors::Error> {
    let row = Entity::find_by_id(id)
        .select_only()
        .column(Column::ConsecutiveFailures)
        .column(Column::LastAlertAt)
        .column(Column::Alerting)
        .column(Column::DegradedNotifiedAt)
        .column(Column::GapSince)
        .column(Column::GapRuns)
        .column(Column::GapNotifiedAt)
        .column(Column::GapResumedAt)
        .into_tuple::<(i32, i64, bool, i64, i64, i32, i64, i64)>()
        .one(conn)
        .await?;
    Ok(row.map(
        |(
            consecutive_failures,
            last_alert_at,
            alerting,
            degraded_notified_at,
            gap_since,
            gap_runs,
            gap_notified_at,
            gap_resumed_at,
        )| AlertState {
            consecutive_failures,
            last_alert_at,
            alerting,
            degraded_notified_at,
            gap_since,
            gap_runs,
            gap_notified_at,
            gap_resumed_at,
        },
    ))
}

/// Writes the alert state back after a run completes.
/// Writes the alert state back, but only if it still holds `expected`.
///
/// Returns `true` when the write applied, `false` when another writer got there
/// first and the caller's decision was made against a stale read.
///
/// This is a compare-and-swap because the caller does a read-modify-write with no
/// transaction around it: `get_alert_state` then decide then write. Two runs of
/// the SAME check can complete close together — a run takes longer than the
/// interval whenever the target is slow, which is exactly when it is failing — and
/// both would read `consecutive_failures = 2`, both write 3, and both conclude
/// they were outside the cooldown. The streak would undercount and the
/// notification would double.
///
/// The three columns are guarded, not just the counter: a lost `alerting`
/// transition is what produces a recovery for an incident nobody was told about.
///
/// Compare `synthetics_runs::finalize_run`, which is a single atomic
/// `jobs_done = jobs_done + 1`. That shape is not available here because the new
/// value depends on a policy decision, not on arithmetic over the old one.
pub async fn update_alert_state_if<C: ConnectionTrait>(
    conn: &C,
    id: &str,
    expected: AlertState,
    state: AlertState,
) -> Result<bool, errors::Error> {
    let res = Entity::update_many()
        .col_expr(
            Column::ConsecutiveFailures,
            Expr::value(state.consecutive_failures),
        )
        .col_expr(Column::LastAlertAt, Expr::value(state.last_alert_at))
        .col_expr(Column::Alerting, Expr::value(state.alerting))
        .col_expr(
            Column::DegradedNotifiedAt,
            Expr::value(state.degraded_notified_at),
        )
        .col_expr(Column::GapSince, Expr::value(state.gap_since))
        .col_expr(Column::GapRuns, Expr::value(state.gap_runs))
        .col_expr(Column::GapNotifiedAt, Expr::value(state.gap_notified_at))
        .col_expr(Column::GapResumedAt, Expr::value(state.gap_resumed_at))
        // Watermark for the status-page rebuilder's delta read. Safe here
        // because the caller only writes when `next != prior` (job_api), so a
        // healthy check acking every minute never bumps it.
        .col_expr(
            Column::UpdatedAt,
            Expr::value(config::utils::time::now_micros()),
        )
        .filter(Column::Id.eq(id))
        .filter(Column::ConsecutiveFailures.eq(expected.consecutive_failures))
        .filter(Column::LastAlertAt.eq(expected.last_alert_at))
        .filter(Column::Alerting.eq(expected.alerting))
        .filter(Column::DegradedNotifiedAt.eq(expected.degraded_notified_at))
        .filter(Column::GapSince.eq(expected.gap_since))
        .filter(Column::GapRuns.eq(expected.gap_runs))
        .filter(Column::GapNotifiedAt.eq(expected.gap_notified_at))
        .filter(Column::GapResumedAt.eq(expected.gap_resumed_at))
        .exec(conn)
        .await?;
    Ok(res.rows_affected > 0)
}

/// Records that the "Monitoring gap" notice of the gap that began at `since` went out. Only a
/// delivery sets it, so a failed send stays owed. `false` when the gap ended or another sender
/// marked it first.
pub async fn mark_gap_notified<C: ConnectionTrait>(
    conn: &C,
    id: &str,
    since: i64,
    at: i64,
) -> Result<bool, errors::Error> {
    let res = Entity::update_many()
        .col_expr(Column::GapNotifiedAt, Expr::value(at))
        .filter(Column::Id.eq(id))
        .filter(Column::GapSince.eq(since))
        .filter(Column::GapNotifiedAt.eq(0))
        .exec(conn)
        .await?;
    Ok(res.rows_affected > 0)
}

/// Closes the gap that began at `since`, once its "Monitoring resumed" notice went out or the
/// reaper gave up on it. Only that gap, and only while the notice is still owed: a Not measured run
/// that reopened the gap keeps it.
pub async fn clear_resumed_gap<C: ConnectionTrait>(
    conn: &C,
    id: &str,
    since: i64,
) -> Result<bool, errors::Error> {
    let res = Entity::update_many()
        .col_expr(Column::GapSince, Expr::value(0_i64))
        .col_expr(Column::GapRuns, Expr::value(0_i32))
        .col_expr(Column::GapNotifiedAt, Expr::value(0_i64))
        .col_expr(Column::GapResumedAt, Expr::value(0_i64))
        .filter(Column::Id.eq(id))
        .filter(Column::GapSince.eq(since))
        .filter(Column::GapResumedAt.gt(0))
        .exec(conn)
        .await?;
    Ok(res.rows_affected > 0)
}

/// Enabled checks whose "Monitoring resumed" notice is still owed from at or before `before`:
/// `(org_id, id, gap_since, gap_resumed_at)`.
pub async fn list_due_resumed_notices<C: ConnectionTrait>(
    conn: &C,
    before: i64,
) -> Result<Vec<(String, String, i64, i64)>, errors::Error> {
    Ok(Entity::find()
        .select_only()
        .column(Column::OrgId)
        .column(Column::Id)
        .column(Column::GapSince)
        .column(Column::GapResumedAt)
        .filter(Column::Enabled.eq(true))
        .filter(Column::GapResumedAt.gt(0))
        .filter(Column::GapResumedAt.lte(before))
        .into_tuple::<(String, String, i64, i64)>()
        .all(conn)
        .await?)
}

/// Enabled checks whose open gap began at or before `before` and still owes its notice:
/// `(org_id, id, gap_since)`.
pub async fn list_due_gap_notices<C: ConnectionTrait>(
    conn: &C,
    before: i64,
) -> Result<Vec<(String, String, i64)>, errors::Error> {
    Ok(Entity::find()
        .select_only()
        .column(Column::OrgId)
        .column(Column::Id)
        .column(Column::GapSince)
        .filter(Column::Enabled.eq(true))
        .filter(Column::GapSince.gt(0))
        .filter(Column::GapSince.lte(before))
        .filter(Column::GapNotifiedAt.eq(0))
        .into_tuple::<(String, String, i64)>()
        .all(conn)
        .await?)
}

// ── Private helpers ───────────────────────────────────────────────────────────

async fn get_model<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    id: &str,
) -> Result<Option<synthetics_checks::Model>, sea_orm::DbErr> {
    Entity::find_by_id(id)
        .filter(Column::OrgId.eq(org_id))
        .one(conn)
        .await
}

/// Every check of every org, read from the primary for the [`cache`] load.
async fn list_summaries_primary() -> Result<Vec<CheckSummary>, errors::Error> {
    list_summaries_with(crate::db::get_orm_client_rw().await).await
}

/// One check's [`CheckSummary`], read from the primary for a put event.
async fn get_summary_primary(
    org_id: &str,
    id: &str,
) -> Result<Option<CheckSummary>, errors::Error> {
    get_summary_with(crate::db::get_orm_client_rw().await, org_id, id).await
}

async fn list_summaries_with<C: ConnectionTrait>(
    conn: &C,
) -> Result<Vec<CheckSummary>, errors::Error> {
    let rows: Vec<SummaryRow> = summaries_select().into_tuple().all(conn).await?;
    Ok(rows.into_iter().map(CheckSummary::from_row).collect())
}

async fn get_summary_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    id: &str,
) -> Result<Option<CheckSummary>, errors::Error> {
    let row: Option<SummaryRow> = summaries_select()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::Id.eq(id))
        .into_tuple()
        .one(conn)
        .await?;
    Ok(row.map(CheckSummary::from_row))
}

fn summaries_select() -> sea_orm::Select<Entity> {
    Entity::find().select_only().columns([
        Column::Id,
        Column::OrgId,
        Column::Name,
        Column::FolderId,
        Column::Enabled,
    ])
}

fn has_json_filters(params: &ListSyntheticsParams) -> bool {
    params.location.is_some() || params.tag.is_some()
}

fn json_array_contains(v: &serde_json::Value, needle: &str) -> bool {
    v.as_array()
        .is_some_and(|a| a.iter().any(|x| x.as_str() == Some(needle)))
}

/// Applies the `location` / `tag` exact-match filters (JSON text columns, so
/// no DB operators) and then page/page_size over the filtered set. Returns the
/// requested page and the filtered total; `models` must already be ordered.
fn filter_and_paginate(
    models: Vec<synthetics_checks::Model>,
    params: &ListSyntheticsParams,
) -> (Vec<synthetics_checks::Model>, u64) {
    let filtered: Vec<_> = models
        .into_iter()
        .filter(|m| {
            params
                .location
                .as_deref()
                .is_none_or(|l| json_array_contains(&m.locations, l))
                && params
                    .tag
                    .as_deref()
                    .is_none_or(|t| json_array_contains(&m.tags, t))
        })
        .collect();
    let total = filtered.len() as u64;
    if let (Some(page_size), Some(page)) = (params.page_size, params.page)
        && page_size > 0
    {
        let start = page.saturating_mul(page_size) as usize;
        let page_rows = filtered
            .into_iter()
            .skip(start)
            .take(page_size as usize)
            .collect();
        return (page_rows, total);
    }
    (filtered, total)
}

async fn list_models<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    params: &ListSyntheticsParams,
) -> Result<Vec<synthetics_checks::Model>, sea_orm::DbErr> {
    let q = Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .apply_filters(params)
        .order_by_asc(Column::Name);

    if has_json_filters(params) {
        let models = q.all(conn).await?;
        return Ok(filter_and_paginate(models, params).0);
    }

    if let (Some(page_size), Some(page)) = (params.page_size, params.page)
        && page_size > 0
    {
        return q.paginate(conn, page_size).fetch_page(page).await;
    }
    q.all(conn).await
}

fn pack_settings(check: &Synthetic) -> Result<serde_json::Value, errors::Error> {
    Ok(serde_json::to_value(SyntheticSettings {
        retries: check.retries,
        cooldown_mins: check.cooldown_mins,
        wait_before_retry_secs: check.wait_before_retry_secs,
        alert_if_fails: check.alert_if_fails,
        collect_rum_data: check.collect_rum_data,
        session_replay: check.session_replay,
        start: check.start,
        environments: check.environments.clone(),
        confirm_failures: check.confirms_failures(),
        alert_on: check.alert_on,
    })?)
}

/// Internal serde shape for the `secrets` column.
/// All fields default to empty so missing keys deserialize cleanly.
#[derive(Serialize, Deserialize, Default)]
struct StoredSecrets {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    auth: Option<SyntheticAuth>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    cookies: Vec<SyntheticCookie>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    variables: Vec<SyntheticVariable>,
    /// Encrypted config-embedded secrets keyed by JSON pointer into `config`
    /// (e.g. "/headers/0/value") — extracted so the config column stores no
    /// secret material at all.
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    config: std::collections::BTreeMap<String, String>,
}

fn pack_secrets(check: &Synthetic) -> Result<String, errors::Error> {
    serde_json::to_string(&StoredSecrets {
        auth: check.auth.clone(),
        cookies: check.cookies.clone(),
        variables: check.variables.clone(),
        config: check.config_secrets.clone(),
    })
    .map_err(|e| errors::Error::Message(format!("secrets serialize failed: {e}")))
}

/// Writes the columns a user edit may change, and only those.
///
/// The omissions are the point: `next_run_at`, `last_triggered_at`,
/// `last_check_status`, `consecutive_failures`, `last_alert_at`, `alerting` and
/// `degraded_notified_at` are rewritten by the scheduler and ack paths of
/// whichever region is running the checks. Because the super-cluster consumer
/// applies replicated edits through [`update`], leaving them out here is what
/// stops an edit made in one region from resetting another region's schedule
/// and alert counters — see the guard test at the bottom of this file.
///
/// A new *config* column must be added here or edits to it will not propagate;
/// a new *runtime* column must not be, or every edit will clobber it.
fn update_mutable_fields(am: &mut ActiveModel, check: &Synthetic) -> Result<(), errors::Error> {
    let locations = serde_json::to_value(&check.locations)?;
    let destinations = serde_json::to_value(&check.destinations)?;
    let tags = serde_json::to_value(&check.tags)?;
    let frequency = serde_json::to_value(&check.frequency)?;
    let settings = pack_settings(check)?;
    am.folder_id = Set(check.folder_id.clone());
    am.tz_offset = Set(check.tz_offset);
    am.name = Set(check.name.clone());
    am.description = Set(check.description.clone());
    am.tags = Set(tags);
    am.target = Set(check.target.clone());
    am.config = Set(check.config.clone());
    am.frequency = Set(frequency);
    am.locations = Set(locations);
    am.enabled = Set(check.enabled);
    am.destinations = Set(destinations);
    am.template = Set(check.template.clone());
    am.settings = Set(settings);
    am.secrets = Set(pack_secrets(check)?);
    Ok(())
}

fn build_active_model(check: &Synthetic) -> Result<ActiveModel, errors::Error> {
    let locations = serde_json::to_value(&check.locations)?;
    let destinations = serde_json::to_value(&check.destinations)?;
    let tags = serde_json::to_value(&check.tags)?;
    let frequency = serde_json::to_value(&check.frequency)?;
    let settings = pack_settings(check)?;
    Ok(ActiveModel {
        name: Set(check.name.clone()),
        description: Set(check.description.clone()),
        tags: Set(tags),
        target: Set(check.target.clone()),
        config: Set(check.config.clone()),
        frequency: Set(frequency),
        locations: Set(locations),
        enabled: Set(check.enabled),
        destinations: Set(destinations),
        template: Set(check.template.clone()),
        settings: Set(settings),
        secrets: Set(pack_secrets(check)?),
        ..Default::default()
    })
}

fn streaks_differ(a: &StatusStreaks, b: &StatusStreaks) -> bool {
    a.last_check_status != b.last_check_status
        || a.down_runs != b.down_runs
        || a.up_runs != b.up_runs
        || a.run_class != b.run_class
        || a.recovered_at != b.recovered_at
        || a.signed != b.signed
}

fn check_type_to_str(t: &SyntheticType) -> &'static str {
    match t {
        SyntheticType::Http => "http",
        SyntheticType::Tcp => "tcp",
        SyntheticType::Tls => "tls",
        SyntheticType::Ssh => "ssh",
        SyntheticType::Browser => "browser",
    }
}

// ── Filter extension ──────────────────────────────────────────────────────────

trait ApplyCheckFilters {
    fn apply_filters(self, params: &ListSyntheticsParams) -> Self;
}

impl ApplyCheckFilters for sea_orm::Select<Entity> {
    fn apply_filters(self, params: &ListSyntheticsParams) -> Self {
        let mut q = self;
        if let Some(folder_id) = &params.folder_id {
            q = q.filter(Column::FolderId.eq(folder_id.clone()));
        }
        // An empty set renders as `1 = 2`, so no listable folder lists no check.
        if let Some(folder_ids) = &params.listable_folder_ids {
            q = q.filter(Column::FolderId.is_in(folder_ids.clone()));
        }
        if let Some(check_type) = &params.check_type {
            q = q.filter(Column::SyntheticsType.eq(check_type_to_str(check_type)));
        }
        if let Some(enabled) = params.enabled {
            q = q.filter(Column::Enabled.eq(enabled));
        }
        q
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::table::entity::synthetics_checks::Model;

    /// `pub(crate)` for `table::synthetics_jobs`' freezing test, which enqueues
    /// from a REAL check row: a second fixture there would drift from this one.
    pub(crate) fn make_model() -> Model {
        Model {
            id: "mon-1".to_string(),
            org_id: "org1".to_string(),
            folder_id: "folder-1".to_string(),
            tz_offset: 0,
            name: "Login Flow".to_string(),
            synthetics_type: "browser".to_string(),
            target: "https://app.example.com".to_string(),
            description: "Checks the login flow".to_string(),
            tags: serde_json::json!(["prod"]),
            config: serde_json::json!({
                "browser_devices": [{"browser": "chromium", "device": "desktop"}],
                "steps": []
            }),
            frequency: serde_json::json!({"type": "minutes", "interval": 5, "cron": ""}),
            locations: serde_json::json!(["aws-us-east-1"]),
            enabled: true,
            destinations: serde_json::json!([]),
            settings: serde_json::json!({"retries": 1, "cooldown_mins": 0, "wait_before_retry_secs": 5, "alert_if_fails": 1, "collect_rum_data": false, "session_replay": false}),
            secrets: "{}".to_string(),
            next_run_at: 0,
            last_triggered_at: 0,
            last_check_status: 0,
            consecutive_failures: 0,
            last_alert_at: 0,
            alerting: false,
            degraded_notified_at: 0,
            template: None,
            status_down_runs: 0,
            status_up_runs: 0,
            status_run_ts: 0,
            last_run_class: 0,
            last_run_class_at: 0,
            last_tested_at: 0,
            status_recovered_at: 0,
            status_streak_sig: 0,
            gap_since: 0,
            gap_runs: 0,
            gap_notified_at: 0,
            gap_resumed_at: 0,
            owner: None,
            created_at: 1750000000000000,
            updated_at: 1750000000000000,
        }
    }

    #[test]
    fn filter_and_paginate_combined_filters_and_pages() {
        let mk = |id: &str, locs: &[&str], tags: &[&str]| {
            let mut m = make_model();
            m.id = id.to_string();
            m.locations = serde_json::json!(locs);
            m.tags = serde_json::json!(tags);
            m
        };
        let models = vec![
            mk("a", &["l1"], &["prod"]),
            mk("b", &["l1", "l2"], &["prod", "x"]),
            mk("c", &["l2"], &["prod"]),
            mk("d", &["l1"], &["dev"]),
            mk("e", &["l1"], &["prod"]),
        ];
        let params = |loc: Option<&str>, tag: Option<&str>, page, size| ListSyntheticsParams {
            location: loc.map(String::from),
            tag: tag.map(String::from),
            page,
            page_size: size,
            ..Default::default()
        };
        // location only
        let (rows, total) =
            filter_and_paginate(models.clone(), &params(Some("l2"), None, None, None));
        assert_eq!((rows.len(), total), (2, 2));
        // exact match, not substring
        let (_, total) = filter_and_paginate(models.clone(), &params(Some("l"), None, None, None));
        assert_eq!(total, 0);
        // combined
        let (rows, total) = filter_and_paginate(
            models.clone(),
            &params(Some("l1"), Some("prod"), None, None),
        );
        assert_eq!(total, 3);
        assert_eq!(
            rows.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
            ["a", "b", "e"]
        );
        // page boundaries: total stays 3, pages 2 + 1 + empty
        let (rows, total) = filter_and_paginate(
            models.clone(),
            &params(Some("l1"), Some("prod"), Some(0), Some(2)),
        );
        assert_eq!((rows.len(), total), (2, 3));
        let (rows, total) = filter_and_paginate(
            models.clone(),
            &params(Some("l1"), Some("prod"), Some(1), Some(2)),
        );
        assert_eq!((rows.len(), total), (1, 3));
        assert_eq!(rows[0].id, "e");
        let (rows, total) =
            filter_and_paginate(models, &params(Some("l1"), Some("prod"), Some(2), Some(2)));
        assert_eq!((rows.len(), total), (0, 3));
    }

    #[test]
    fn test_try_from_model() {
        let check = Synthetic::try_from(make_model()).unwrap();
        assert_eq!(check.id, "mon-1");
        assert_eq!(check.check_type, SyntheticType::Browser);
        assert_eq!(check.locations, vec!["aws-us-east-1"]);
        assert!(check.enabled);
        assert_eq!(check.frequency.interval, 5);
        assert_eq!(
            check.frequency.frequency_type,
            config::meta::synthetics::SyntheticFrequencyType::Minutes
        );
    }

    #[test]
    fn test_try_from_invalid_synthetics_type() {
        let mut m = make_model();
        m.synthetics_type = "invalid".to_string();
        assert!(Synthetic::try_from(m).is_err());
    }

    #[test]
    fn test_monitor_type_to_str() {
        assert_eq!(check_type_to_str(&SyntheticType::Http), "http");
        assert_eq!(check_type_to_str(&SyntheticType::Browser), "browser");
        assert_eq!(check_type_to_str(&SyntheticType::Tcp), "tcp");
        assert_eq!(check_type_to_str(&SyntheticType::Tls), "tls");
        assert_eq!(check_type_to_str(&SyntheticType::Ssh), "ssh");
    }

    /// `check_type_to_str` writes the column and serde reads it back; if they
    /// disagree, every stored row of that type turns unreadable on the next read.
    #[test]
    fn test_check_type_to_str_round_trips_through_serde() {
        for t in [
            SyntheticType::Http,
            SyntheticType::Browser,
            SyntheticType::Tcp,
            SyntheticType::Tls,
            SyntheticType::Ssh,
        ] {
            let stored = check_type_to_str(&t);
            let back: SyntheticType =
                serde_json::from_value(serde_json::Value::String(stored.to_string()))
                    .unwrap_or_else(|e| panic!("{stored} did not read back: {e}"));
            assert_eq!(back, t, "{stored}");
        }
    }

    /// `Api`, `Ping` and `Dns` were removed, so a row still holding one is now
    /// unreadable. Both conversions are on live paths, so both are checked.
    #[test]
    fn test_removed_check_types_make_a_stored_row_unreadable() {
        for dead in ["api", "ping", "dns"] {
            let mut m = make_model();
            m.synthetics_type = dead.to_string();

            // serde already quotes the unknown variant, so `contains(dead)` alone proves nothing.
            let err = Synthetic::try_from(m.clone())
                .err()
                .unwrap_or_else(|| panic!("{dead} must not convert into Synthetic"));
            let err = err.to_string();
            assert!(
                err.contains("invalid synthetics_type"),
                "{dead}: the error must name the offending column, got: {err}"
            );
            assert!(
                err.contains(dead),
                "{dead}: the error must name the offending value, got: {err}"
            );

            let err = DueCheck::try_from(m.clone())
                .err()
                .unwrap_or_else(|| panic!("{dead} must not convert into DueCheck"));
            let err = err.to_string();
            assert!(
                err.contains("invalid synthetics_type"),
                "{dead}: the error must name the offending column, got: {err}"
            );
            assert!(
                err.contains(dead),
                "{dead}: the error must name the offending value, got: {err}"
            );
            // The scheduler converts whole batches; an error without the row id is useless.
            assert!(
                err.contains(&m.id),
                "{dead}: the DueCheck error must name the check id, got: {err}"
            );
        }
    }

    /// Rewrites `config.steps` to `n` placeholder steps. `pub(crate)` for the
    /// freezing test in `table::synthetics_jobs`, which edits a journey.
    pub(crate) fn with_steps(mut m: Model, n: usize) -> Model {
        m.config["steps"] = serde_json::Value::Array(
            (0..n)
                .map(|i| serde_json::json!({"name": format!("step {i}")}))
                .collect(),
        );
        m
    }

    /// The frozen count must be the number of steps the journey DEFINES, read
    /// from the same `BrowserConfig` parse that produces `browser_devices`.
    #[test]
    fn a_browser_check_freezes_the_step_count_its_journey_defines() {
        let due = DueCheck::try_from(with_steps(make_model(), 14)).unwrap();

        assert_eq!(due.steps_configured, 14);
        assert_eq!(
            due.browser_devices.len(),
            1,
            "the one parse must still yield the devices"
        );
    }

    /// A protocol check is ONE step per attempt. Freezing 0 would give the ack a
    /// ceiling of `0 * (retries + 1) == 0` and bill nothing for work that ran.
    #[test]
    fn a_protocol_check_freezes_one_step_not_zero() {
        for t in ["http", "tcp", "tls", "ssh"] {
            let mut m = make_model();
            m.synthetics_type = t.to_string();
            let due = DueCheck::try_from(m).unwrap();

            assert_eq!(due.steps_configured, 1, "{t} must freeze one step");
            assert!(
                due.browser_devices.is_empty(),
                "{t} has no browser fan-out to freeze"
            );
        }
    }

    /// A browser row whose config does not parse degrades to an empty `steps`, so
    /// a 0 means "could not read the journey" — `validate_browser_config` rejects
    /// an empty one on create and update. So it takes the same floor of 1.
    #[test]
    fn a_browser_check_whose_steps_cannot_be_read_still_freezes_one() {
        let empty = with_steps(make_model(), 0);
        assert_eq!(
            DueCheck::try_from(empty).unwrap().steps_configured,
            1,
            "an empty steps array must not become a ceiling of zero"
        );

        let mut unreadable = make_model();
        unreadable.config = serde_json::json!("not a browser config at all");
        assert_eq!(
            DueCheck::try_from(unreadable).unwrap().steps_configured,
            1,
            "an unparseable config must not become a ceiling of zero"
        );
    }

    #[test]
    fn test_try_from_preserves_scheduler_fields() {
        let mut m = make_model();
        m.next_run_at = 1750000001000000;
        m.last_triggered_at = 1750000000500000;
        m.last_check_status = 1;
        let check = Synthetic::try_from(m).unwrap();
        assert_eq!(check.next_run_at, 1750000001000000);
        assert_eq!(check.last_triggered_at, 1750000000500000);
        assert_eq!(check.last_check_status, SyntheticStatus::Passed);
    }

    /// A row whose `synthetics_type` no longer parses — written by a newer
    /// build, or by a bad migration. One of these disabled scheduling for an
    /// entire deployment and 500ed the list API for a whole org.
    fn an_unreadable_model() -> Model {
        Model {
            id: "poison-1".to_string(),
            synthetics_type: "NOT_A_VALID_TYPE".to_string(),
            ..make_model()
        }
    }

    /// The blast radius of one bad row is one check. `claim_due` must return
    /// every readable check in the batch and advance those, not fail.
    #[tokio::test]
    async fn test_claim_due_skips_an_unreadable_row_and_keeps_the_rest() {
        use sea_orm::{DatabaseBackend, MockDatabase, MockExecResult};

        let good = Model {
            id: "mon-2".to_string(),
            ..make_model()
        };
        let db = MockDatabase::new(DatabaseBackend::Postgres)
            .append_query_results(vec![vec![an_unreadable_model(), make_model(), good]])
            .append_exec_results(vec![
                MockExecResult {
                    last_insert_id: 0,
                    rows_affected: 1,
                },
                MockExecResult {
                    last_insert_id: 0,
                    rows_affected: 1,
                },
            ])
            .into_connection();

        let claimed = claim_due(&db, 500, 10, |_| 900).await.unwrap();

        let ids: Vec<&str> = claimed.iter().map(|c| c.id.as_str()).collect();
        assert_eq!(
            ids,
            vec!["mon-1", "mon-2"],
            "the readable checks must still be claimed"
        );
    }

    #[tokio::test]
    async fn test_release_claim_puts_back_only_its_own_claim() {
        use sea_orm::{DatabaseBackend, MockDatabase, MockExecResult, Transaction};

        let db = MockDatabase::new(DatabaseBackend::Postgres)
            .append_exec_results(vec![MockExecResult {
                last_insert_id: 0,
                rows_affected: 1,
            }])
            .into_connection();
        assert!(release_claim(&db, "mon-1", 500, (100, 40)).await.unwrap());
        assert_eq!(
            db.into_transaction_log(),
            vec![Transaction::from_sql_and_values(
                DatabaseBackend::Postgres,
                r#"UPDATE "synthetics" SET "next_run_at" = $1, "last_triggered_at" = $2 WHERE "synthetics"."id" = $3 AND "synthetics"."last_triggered_at" = $4"#,
                [100i64.into(), 40i64.into(), "mon-1".into(), 500i64.into()],
            )]
        );
    }

    /// The skip is a decision, not an accident: the caller is handed the ids it
    /// dropped, and each one is logged. Asserted on the returned set because a
    /// skip nobody can see is a worse failure than the one it replaced.
    #[test]
    fn test_convert_batch_reports_every_row_it_skips() {
        let (checks, skipped): (Vec<Synthetic>, _) =
            convert_batch(vec![an_unreadable_model(), make_model()], "test");

        assert_eq!(skipped, vec!["poison-1".to_string()]);
        assert_eq!(checks.len(), 1);
        assert_eq!(checks[0].id, "mon-1");
    }

    /// The ordinary case has to stay ordinary — no dropped rows, nothing to
    /// report.
    #[test]
    fn test_convert_batch_leaves_a_healthy_batch_alone() {
        let good = Model {
            id: "mon-2".to_string(),
            ..make_model()
        };
        let (checks, skipped): (Vec<DueCheck>, _) = convert_batch(vec![make_model(), good], "test");

        assert!(skipped.is_empty());
        assert_eq!(
            checks.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(),
            vec!["mon-1", "mon-2"]
        );
    }

    /// The list path had the same shape, and its failure mode was worse than an
    /// error: the UI renders a 500 from this endpoint as "Create your first
    /// Check", so one bad row made a working org look empty.
    #[tokio::test]
    async fn test_list_returns_the_readable_checks_despite_a_bad_row() {
        use sea_orm::{DatabaseBackend, MockDatabase};

        let db = MockDatabase::new(DatabaseBackend::Postgres)
            .append_query_results(vec![vec![an_unreadable_model(), make_model()]])
            .into_connection();

        let checks = list(&db, "org1", &ListSyntheticsParams::default())
            .await
            .unwrap();

        assert_eq!(checks.len(), 1);
        assert_eq!(checks[0].id, "mon-1");
    }

    /// The lock clause is the whole HA fix: without FOR UPDATE SKIP LOCKED the
    /// SELECT is plain and every scheduler node claims every due check.
    #[tokio::test]
    async fn test_claim_due_locks_with_skip_locked_on_postgres() {
        use sea_orm::{DatabaseBackend, MockDatabase, MockExecResult};

        let db = MockDatabase::new(DatabaseBackend::Postgres)
            .append_query_results(vec![vec![make_model()]])
            .append_exec_results(vec![MockExecResult {
                last_insert_id: 0,
                rows_affected: 1,
            }])
            .into_connection();

        let claimed = claim_due(&db, 500, 10, |_| 900).await.unwrap();
        assert_eq!(
            claimed.len(),
            1,
            "the due check should be returned as claimed"
        );

        let sql = format!("{:?}", db.into_transaction_log());
        assert!(
            sql.contains("FOR UPDATE SKIP LOCKED"),
            "the claiming SELECT must lock and skip, else replicas do not self-shard: {sql}"
        );
        assert!(
            sql.contains("UPDATE"),
            "the advance must happen in the same transaction as the lock: {sql}"
        );
    }

    /// SQLite has no FOR UPDATE and needs none — it is single-node, so no second
    /// scheduler can exist to race with. Emitting the clause there is a syntax
    /// error, so the backend branch is load-bearing.
    #[tokio::test]
    async fn test_claim_due_omits_lock_clause_on_sqlite() {
        use sea_orm::{DatabaseBackend, MockDatabase, MockExecResult};

        let db = MockDatabase::new(DatabaseBackend::Sqlite)
            .append_query_results(vec![vec![make_model()]])
            .append_exec_results(vec![MockExecResult {
                last_insert_id: 0,
                rows_affected: 1,
            }])
            .into_connection();

        let claimed = claim_due(&db, 500, 10, |_| 900).await.unwrap();
        assert_eq!(claimed.len(), 1);

        let sql = format!("{:?}", db.into_transaction_log());
        assert!(
            !sql.contains("FOR UPDATE"),
            "SQLite cannot parse FOR UPDATE: {sql}"
        );
    }

    /// The projected row the detector actually reads. Built from `make_model`
    /// so the two cannot drift on field names — `FromQueryResult` matches by
    /// name, so a renamed column would fail at the database, not here.
    fn make_orphan_row() -> OrphanRow {
        let m = make_model();
        OrphanRow {
            id: m.id,
            org_id: m.org_id,
            name: m.name,
            frequency: m.frequency,
            tz_offset: m.tz_offset,
            next_run_at: m.next_run_at,
            last_triggered_at: m.last_triggered_at,
            updated_at: m.updated_at,
        }
    }

    /// The detector anchors on the newest of `next_run_at`, `last_triggered_at`
    /// and `updated_at`, so all three have to survive the conversion.
    #[test]
    fn test_orphan_candidate_from_model() {
        let mut m = make_orphan_row();
        m.next_run_at = 1750000060000000;
        m.last_triggered_at = 1750000030000000;
        m.tz_offset = -300;

        let c = OrphanCandidate::from(m);
        assert_eq!(c.id, "mon-1");
        assert_eq!(c.org_id, "org1");
        assert_eq!(c.name, "Login Flow");
        assert_eq!(c.tz_offset, -300);
        assert_eq!(c.next_run_at, 1750000060000000);
        assert_eq!(c.last_triggered_at, 1750000030000000);
        assert_eq!(c.updated_at, 1750000000000000);
        assert_eq!(c.frequency.interval, 5);
        assert_eq!(
            c.frequency.frequency_type,
            config::meta::synthetics::SyntheticFrequencyType::Minutes
        );
    }

    /// A malformed `frequency` must degrade to the default, not fail — one bad
    /// row would otherwise blind the detector to the whole batch.
    #[test]
    fn test_orphan_candidate_from_model_tolerates_bad_frequency() {
        let mut m = make_orphan_row();
        m.frequency = serde_json::json!("not-a-frequency");

        let c = OrphanCandidate::from(m);
        assert_eq!(
            c.frequency.frequency_type,
            config::meta::synthetics::SyntheticFrequencyType::Minutes
        );
        assert_eq!(c.frequency.interval, 5);
    }

    /// `fetch_overdue` is the detector's whole input set: a missing `enabled`
    /// filter would report paused checks, and a missing `next_run_at` bound
    /// would pull the entire table on every reaper tick.
    ///
    /// Asserted on the WHERE clause verbatim rather than on substrings. The
    /// earlier version matched `"enabled"` and `"next_run_at"` anywhere in the
    /// statement, which the SELECT list satisfies on its own — deleting BOTH
    /// filters left it green.
    #[tokio::test]
    async fn test_fetch_overdue_filters_and_orders() {
        use sea_orm::{DatabaseBackend, MockDatabase};

        let db = MockDatabase::new(DatabaseBackend::Postgres)
            .append_query_results(vec![vec![make_model()]])
            .into_connection();

        let rows = fetch_overdue(&db, 1750000000000000, 1000).await.unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].id, "mon-1");

        let sql = format!("{:?}", db.into_transaction_log());
        assert!(
            sql.contains(
                r#"WHERE \"synthetics\".\"enabled\" = $1 AND \"synthetics\".\"next_run_at\" <= $2"#
            ),
            "both predicates must survive: a missing `enabled` reports paused checks, a missing \
             `next_run_at` scans the whole table every pass: {sql}"
        );
        assert!(
            sql.contains("Bool(Some(true))"),
            "the enabled predicate must bind TRUE: {sql}"
        );
        assert!(
            sql.contains(r#"ORDER BY \"synthetics\".\"next_run_at\" ASC LIMIT $3"#),
            "most overdue first and bounded, so a truncated batch reports the worst: {sql}"
        );
    }

    /// The detector compares timestamps; it has no use for the check's body.
    /// `config` holds full Playwright scripts and `secrets` holds encrypted
    /// blobs — several KB per row, a thousand rows, every pass.
    #[tokio::test]
    async fn test_fetch_overdue_projects_only_the_anchor_columns() {
        use sea_orm::{DatabaseBackend, MockDatabase};

        let db = MockDatabase::new(DatabaseBackend::Postgres)
            .append_query_results(vec![vec![make_model()]])
            .into_connection();

        fetch_overdue(&db, 1750000000000000, 1000).await.unwrap();

        let sql = format!("{:?}", db.into_transaction_log());
        assert!(
            !sql.contains(r#"\"synthetics\".\"config\""#),
            "must not pull Playwright scripts to compare a timestamp: {sql}"
        );
        assert!(
            !sql.contains(r#"\"synthetics\".\"secrets\""#),
            "must not pull encrypted credentials to compare a timestamp: {sql}"
        );
        assert!(
            sql.contains(r#"\"synthetics\".\"frequency\""#),
            "the frequency is what the threshold is measured in: {sql}"
        );
    }

    /// `fetch_due` and `fetch_overdue` must select from the same set. If the
    /// detector's predicate ever drifts from the scheduler's, it starts
    /// reporting checks the scheduler was never going to claim.
    #[tokio::test]
    async fn test_fetch_due_and_fetch_overdue_share_one_predicate() {
        use sea_orm::{DatabaseBackend, MockDatabase};

        fn where_clause(sql: &str) -> String {
            let start = sql.find("WHERE").expect("query must have a WHERE clause");
            let end = sql.find("ORDER BY").expect("query must be ordered");
            sql[start..end].to_string()
        }

        let due_db = MockDatabase::new(DatabaseBackend::Postgres)
            .append_query_results(vec![vec![make_model()]])
            .into_connection();
        fetch_due(&due_db, 1750000000000000, 1000).await.unwrap();
        let due_sql = format!("{:?}", due_db.into_transaction_log());

        let overdue_db = MockDatabase::new(DatabaseBackend::Postgres)
            .append_query_results(vec![vec![make_model()]])
            .into_connection();
        fetch_overdue(&overdue_db, 1750000000000000, 1000)
            .await
            .unwrap();
        let overdue_sql = format!("{:?}", overdue_db.into_transaction_log());

        assert_eq!(
            where_clause(&due_sql),
            where_clause(&overdue_sql),
            "the scheduler's candidate set and the detector's must not drift"
        );
    }

    /// The guarantee super-cluster replication rests on (spec §4, test 4).
    ///
    /// A replicated edit is applied through [`update`], which builds its
    /// `ActiveModel` from the row already in this region and hands it to
    /// [`update_mutable_fields`]. Anything that function leaves alone keeps the
    /// local value. If a runtime column ever slips into it, every edit made in
    /// any region resets this region's schedule anchor and alert counters — a
    /// silent failure: the check still runs, just on the wrong clock and with
    /// its failure count back at zero.
    ///
    /// `Unchanged` is exactly that assertion — the column will not appear in
    /// the generated `UPDATE` at all.
    #[test]
    fn an_edit_never_touches_a_runtime_column() {
        let mut m = make_model();
        // Values a region that has been running this check would hold.
        m.next_run_at = 1_750_000_000_000_000;
        m.last_triggered_at = 1_749_999_000_000_000;
        m.last_check_status = 3;
        m.consecutive_failures = 2;
        m.last_alert_at = 1_749_998_000_000_000;
        m.alerting = true;
        m.degraded_notified_at = 1_749_997_000_000_000;

        let mut check = Synthetic::try_from(m.clone()).unwrap();
        check.name = "renamed".to_string();
        check.enabled = false;

        let mut am: ActiveModel = m.into();
        update_mutable_fields(&mut am, &check).unwrap();

        assert!(am.name.is_set(), "the edit itself must still apply");
        assert!(am.enabled.is_set());

        assert!(
            am.next_run_at.is_unchanged(),
            "next_run_at is the schedule anchor"
        );
        assert!(am.last_triggered_at.is_unchanged());
        assert!(am.last_check_status.is_unchanged());
        assert!(
            am.consecutive_failures.is_unchanged(),
            "resetting this delays a real page"
        );
        assert!(
            am.last_alert_at.is_unchanged(),
            "resetting this breaks the alert cooldown"
        );
        assert!(am.alerting.is_unchanged());
        assert!(am.degraded_notified_at.is_unchanged());
    }

    /// `create` mints an id unless told otherwise. The super-cluster consumer
    /// must be able to reproduce the origin region's primary key, or the same
    /// check ends up under a different id in every region and no later update
    /// or delete ever finds it again.
    #[test]
    fn a_replicated_create_keeps_the_origin_region_id() {
        let check = Synthetic::try_from(make_model()).unwrap();
        assert_eq!(new_check_id(&check, true), "mon-1");
        assert_ne!(
            new_check_id(&check, false),
            "mon-1",
            "a user-facing create must still mint its own id"
        );

        let mut blank = check.clone();
        blank.id = String::new();
        assert!(
            !new_check_id(&blank, true).is_empty(),
            "an empty id is not an id to honour"
        );
    }

    /// A real sqlite with just this table, because the property under test is
    /// the DATABASE's answer to "did that write change anything". A mock returns
    /// whatever `rows_affected` the test queued, which would make the assertions
    /// below about the mock rather than about the `ne` filter.
    ///
    /// One connection, not a pool: separate connections to `sqlite::memory:` get
    /// separate databases, so a second checkout would see an empty table.
    async fn db_with_one_check(status: i32) -> sea_orm::DatabaseConnection {
        use sea_orm::{ActiveModelTrait, ConnectOptions, Database, Schema};

        let mut opts = ConnectOptions::new("sqlite::memory:".to_string());
        opts.max_connections(1);
        let db = Database::connect(opts).await.unwrap();
        let backend = db.get_database_backend();
        let schema = Schema::new(backend);
        db.execute(backend.build(&schema.create_table_from_entity(Entity)))
            .await
            .unwrap();

        let model = Model {
            last_check_status: status,
            ..make_model()
        };
        // `reset_all` because `From<Model>` marks every field `Unchanged`, which
        // an INSERT would skip.
        let am: ActiveModel = model.into();
        am.reset_all().insert(&db).await.unwrap();
        db
    }

    /// A cross-folder list holds only checks in listable folders, in the total and the page;
    /// a public folder id resolves within its own org and folder type.
    #[tokio::test]
    async fn listable_folders_bound_the_count_and_the_page() {
        use config::meta::folder::FolderType::{Alerts, Synthetics};
        use sea_orm::Schema;

        use crate::table::{entity::folders as f, folders as folder_table};

        let db = db_with_one_check(0).await;
        let backend = db.get_database_backend();
        let table = Schema::new(backend).create_table_from_entity(f::Entity);
        db.execute(backend.build(&table)).await.unwrap();
        for (pk, org, slug, kind) in [
            ("folder-1", "org1", "default", Synthetics),
            ("folder-2", "org1", "team", Synthetics),
            ("folder-3", "org1", "ops", Synthetics),
            ("alert-pk", "org1", "team", Alerts),
            ("other-pk", "org2", "team", Synthetics),
        ] {
            f::ActiveModel {
                id: Set(pk.into()),
                org: Set(org.into()),
                folder_id: Set(slug.into()),
                name: Set(slug.into()),
                description: Set(None),
                icon: Set(None),
                r#type: Set(folder_table::folder_type_into_i16(kind)),
            }
            .insert(&db)
            .await
            .unwrap();
            let check = Model {
                id: format!("in-{pk}"),
                name: format!("Check {pk}"),
                folder_id: pk.into(),
                locations: serde_json::json!([format!("loc-{pk}")]),
                ..make_model()
            };
            ActiveModel::from(check)
                .reset_all()
                .insert(&db)
                .await
                .unwrap();
        }

        let cases: [(&[&str], &[&str], u64); 2] =
            [(&["team", "ops"], &["in-folder-3"], 2), (&[], &[], 0)];
        for (slugs, want, total) in cases {
            let slugs: Vec<String> = slugs.iter().map(|s| s.to_string()).collect();
            let pks = folder_table::get_pks_by_names(&db, "org1", &slugs, Synthetics)
                .await
                .unwrap();
            let params = ListSyntheticsParams {
                listable_folder_ids: Some(pks.clone()),
                page: Some(1),
                page_size: Some(1),
                ..Default::default()
            };
            let mut ids: Vec<String> = list(&db, "org1", &params)
                .await
                .unwrap()
                .into_iter()
                .map(|c| c.id)
                .collect();
            ids.sort();
            assert_eq!(ids, want, "{slugs:?}");
            assert_eq!(
                count(&db, "org1", &params).await.unwrap(),
                total,
                "{slugs:?}"
            );
            let all: Vec<String> = ["mon-1", "in-folder-2", "in-alert-pk"]
                .map(String::from)
                .into();
            let mut visible: Vec<_> = ids_in_folders(&db, "org1", &all, &pks)
                .await
                .unwrap()
                .into_iter()
                .collect();
            visible.sort();
            let visible_want: &[&str] = if slugs.is_empty() {
                &[]
            } else {
                &["in-folder-2"]
            };
            assert_eq!(visible, visible_want, "{slugs:?}");
        }
        // Delete guards read this, so it must not shrink to the caller's folders.
        let mut in_use: Vec<_> = location_ids_in_use(&db, "org1")
            .await
            .unwrap()
            .into_iter()
            .collect();
        in_use.sort();
        let in_use_want = [
            "aws-us-east-1",
            "loc-alert-pk",
            "loc-folder-1",
            "loc-folder-2",
            "loc-folder-3",
            "loc-other-pk",
        ];
        assert_eq!(in_use, in_use_want);
    }

    /// The gap state is what makes each gap send one notice pair across restarts and nodes, so
    /// it must round-trip through the row and be guarded by the compare-and-swap.
    #[tokio::test]
    async fn gap_state_round_trips_and_is_guarded() {
        let db = db_with_one_check(0).await;
        let prior = get_alert_state(&db, "mon-1").await.unwrap().unwrap();
        assert_eq!(prior, AlertState::default());
        let gap = AlertState {
            gap_since: 1_000,
            gap_runs: 3,
            gap_notified_at: 2_000,
            ..prior
        };
        assert!(
            update_alert_state_if(&db, "mon-1", prior, gap)
                .await
                .unwrap()
        );
        assert_eq!(get_alert_state(&db, "mon-1").await.unwrap(), Some(gap));
        // A node that read the state before the gap notice must lose, or it sends a second one.
        let stale = AlertState {
            gap_notified_at: 0,
            ..gap
        };
        let other = AlertState {
            gap_notified_at: 3_000,
            ..gap
        };
        assert!(
            !update_alert_state_if(&db, "mon-1", stale, other)
                .await
                .unwrap()
        );
        assert_eq!(get_alert_state(&db, "mon-1").await.unwrap(), Some(gap));
    }

    #[tokio::test]
    async fn a_resumed_notice_stays_due_until_its_gap_is_cleared() {
        let db = db_with_one_check(0).await;
        let prior = get_alert_state(&db, "mon-1").await.unwrap().unwrap();
        let owed = AlertState {
            gap_since: 1_000,
            gap_notified_at: 2_000,
            gap_resumed_at: 3_000,
            ..prior
        };
        assert!(
            update_alert_state_if(&db, "mon-1", prior, owed)
                .await
                .unwrap()
        );
        assert!(
            list_due_resumed_notices(&db, 2_999)
                .await
                .unwrap()
                .is_empty()
        );
        let due = list_due_resumed_notices(&db, 3_000).await.unwrap();
        assert_eq!(
            due.iter().map(|d| (d.2, d.3)).collect::<Vec<_>>(),
            vec![(1_000, 3_000)]
        );
        // Another gap's notice does not clear this one.
        assert!(!clear_resumed_gap(&db, "mon-1", 999).await.unwrap());
        assert!(clear_resumed_gap(&db, "mon-1", 1_000).await.unwrap());
        assert_eq!(
            get_alert_state(&db, "mon-1").await.unwrap(),
            Some(AlertState::default())
        );
        assert!(
            list_due_resumed_notices(&db, 3_000)
                .await
                .unwrap()
                .is_empty()
        );
    }

    #[tokio::test]
    async fn names_using_template_finds_the_checks_that_name_it() {
        use sea_orm::{ActiveModelTrait, IntoActiveModel};

        let db = db_with_one_check(0).await;
        let mut am = make_model().into_active_model();
        am.template = Set(Some("ops-card".to_string()));
        am.update(&db).await.unwrap();
        assert_eq!(
            names_using_template(&db, Some("org1"), "ops-card")
                .await
                .unwrap(),
            vec![("org1".to_string(), "Login Flow".to_string())]
        );
        assert!(
            names_using_template(&db, Some("other"), "ops-card")
                .await
                .unwrap()
                .is_empty()
        );
    }

    #[tokio::test]
    async fn templates_in_use_lists_one_entry_per_check_in_scope() {
        use sea_orm::{ActiveModelTrait, IntoActiveModel};

        let db = db_with_one_check(0).await;
        assert!(templates_in_use(&db, None).await.unwrap().is_empty());
        let mut am = make_model().into_active_model();
        am.template = Set(Some("ops-card".to_string()));
        am.update(&db).await.unwrap();
        assert_eq!(
            templates_in_use(&db, Some("org1")).await.unwrap(),
            vec!["ops-card".to_string()]
        );
        // No scope is the default org's view: every org's checks count.
        assert_eq!(
            templates_in_use(&db, None).await.unwrap(),
            vec!["ops-card".to_string()]
        );
        assert!(
            templates_in_use(&db, Some("other"))
                .await
                .unwrap()
                .is_empty()
        );
    }

    async fn stored_status(db: &sea_orm::DatabaseConnection, id: &str) -> i32 {
        Entity::find_by_id(id)
            .one(db)
            .await
            .unwrap()
            .unwrap()
            .last_check_status
    }

    /// **The one that matters.** This is called on every ack, so the bool it
    /// returns is the entire budget for super-cluster status replication: the
    /// callers publish on `true`, so a check that keeps reporting the same
    /// status publishes once and then never again, however often it runs.
    ///
    /// If this ever returns `true` twice for the same value, a thousand
    /// 1-minute checks become a thousand messages a minute, forever.
    #[tokio::test]
    async fn acking_the_same_status_twice_reports_one_change() {
        let db = db_with_one_check(0).await;

        assert!(
            update_last_check_status(&db, "mon-1", 1).await.unwrap(),
            "0 -> 1 is a transition and must be published"
        );
        assert!(
            !update_last_check_status(&db, "mon-1", 1).await.unwrap(),
            "the second ack of the same status must be silent"
        );
        assert!(
            !update_last_check_status(&db, "mon-1", 1).await.unwrap(),
            "and stay silent"
        );

        assert_eq!(stored_status(&db, "mon-1").await, 1);
    }

    /// The flip side: a real transition must still be reported, or a check that
    /// starts failing stays green in every other region until someone edits it.
    #[tokio::test]
    async fn a_changed_status_reports_a_change() {
        let db = db_with_one_check(1).await;

        assert!(update_last_check_status(&db, "mon-1", 3).await.unwrap());
        assert_eq!(stored_status(&db, "mon-1").await, 3);
        assert!(
            update_last_check_status(&db, "mon-1", 1).await.unwrap(),
            "recovery is a transition too"
        );
        assert_eq!(stored_status(&db, "mon-1").await, 1);
    }

    /// No row is `false`, not an error. It is what the super-cluster consumer
    /// sees when a status message outran its create or arrived after a delete,
    /// and erroring there would redeliver a message about a check that does not
    /// exist until it dead-lettered.
    #[tokio::test]
    async fn a_missing_check_is_not_a_change_and_not_an_error() {
        let db = db_with_one_check(1).await;

        assert!(
            !update_last_check_status(&db, "no-such-check", 3)
                .await
                .unwrap()
        );
        assert_eq!(
            stored_status(&db, "mon-1").await,
            1,
            "and it must not have written some other row"
        );
    }

    /// The `ne` filter is the mechanism, so assert it reaches the SQL. The
    /// behavioural tests above run on sqlite; this pins the emitted statement so
    /// the filter cannot be dropped in favour of an application-side compare,
    /// which would reintroduce the read-modify-write race between two acks of
    /// the same check.
    #[tokio::test]
    async fn the_update_filters_on_the_status_being_different() {
        use sea_orm::{DatabaseBackend, MockDatabase, MockExecResult};

        let db = MockDatabase::new(DatabaseBackend::Postgres)
            .append_exec_results(vec![MockExecResult {
                last_insert_id: 0,
                rows_affected: 1,
            }])
            .into_connection();

        update_last_check_status(&db, "mon-1", 2).await.unwrap();

        let sql = format!("{:?}", db.into_transaction_log());
        assert!(
            sql.contains(r#"\"last_check_status\" <> $"#),
            "the transition test must be in the WHERE clause, not in Rust: {sql}"
        );
    }

    fn new_check(id: &str, name: &str, folder_id: &str) -> Synthetic {
        Synthetic {
            id: id.to_string(),
            name: name.to_string(),
            folder_id: folder_id.to_string(),
            check_type: SyntheticType::Http,
            enabled: true,
            ..Synthetic::default()
        }
    }

    fn summary(org_id: &str, id: &str, name: &str, folder_id: &str, enabled: bool) -> CheckSummary {
        CheckSummary {
            id: id.to_string(),
            org_id: org_id.to_string(),
            name: name.to_string(),
            folder_id: folder_id.to_string(),
            enabled,
        }
    }

    /// A unique org per test, because every test shares the one process-wide cache.
    fn test_org(name: &str) -> String {
        format!("{name}-{}", config::ider::uuid())
    }

    fn cached(org_id: &str) -> Vec<CheckSummary> {
        let mut checks = cache::list(org_id);
        checks.sort_by(|a, b| a.id.cmp(&b.id));
        checks
    }

    #[tokio::test]
    async fn slim_selects_read_every_org_and_find_only_the_named_check() {
        let db = crate::table::synthetics_refs::tests::db_with_synthetics_defaults().await;
        for (org_id, id) in [("a", "c1"), ("a", "c2"), ("b", "c3")] {
            insert_row(&db, org_id, id, &new_check(id, id, "pk-1"))
                .await
                .unwrap();
        }
        let mut all = list_summaries_with(&db).await.unwrap();
        all.sort_by(|a, b| a.id.cmp(&b.id));
        assert_eq!(
            all,
            [
                summary("a", "c1", "c1", "pk-1", true),
                summary("a", "c2", "c2", "pk-1", true),
                summary("b", "c3", "c3", "pk-1", true),
            ]
        );
        assert_eq!(
            get_summary_with(&db, "a", "c2").await.unwrap(),
            Some(summary("a", "c2", "c2", "pk-1", true))
        );
        assert_eq!(get_summary_with(&db, "b", "c2").await.unwrap(), None);
    }

    #[tokio::test]
    async fn every_writer_updates_this_nodes_cache_after_it_commits() {
        let db = crate::table::synthetics_refs::tests::db_with_synthetics_defaults().await;
        let org = test_org("writer");
        create(&db, &org, new_check("c1", "First", "pk-1"), true)
            .await
            .unwrap();
        assert_eq!(cached(&org), [summary(&org, "c1", "First", "pk-1", true)]);

        update(&db, &org, "c1", new_check("c1", "Renamed", "pk-2"))
            .await
            .unwrap();
        put(&db, &org, new_check("c2", "Replicated", "pk-1"))
            .await
            .unwrap();
        assert_eq!(
            cached(&org),
            [
                summary(&org, "c1", "Renamed", "pk-2", true),
                summary(&org, "c2", "Replicated", "pk-1", true),
            ]
        );

        put(&db, &org, new_check("c2", "Replicated again", "pk-1"))
            .await
            .unwrap();
        assert!(set_enabled(&db, &org, "c1", false).await.unwrap());
        let ids = ["c1".to_string(), "c2".to_string()];
        assert_eq!(move_to_folder(&db, &org, &ids, "pk-3").await.unwrap(), 2);
        assert_eq!(
            cached(&org),
            [
                summary(&org, "c1", "Renamed", "pk-3", false),
                summary(&org, "c2", "Replicated again", "pk-3", true),
            ]
        );

        // The variable promotion path: `update_row` in a transaction, announced after its commit.
        let txn = db.begin().await.unwrap();
        let promoted = update_row(&txn, &org, "c2", &new_check("c2", "Promoted", "pk-3"))
            .await
            .unwrap();
        txn.commit().await.unwrap();
        publish_saved(&promoted).await;
        assert!(delete(&db, &org, "c1").await.unwrap());
        assert_eq!(
            cached(&org),
            [summary(&org, "c2", "Promoted", "pk-3", true)]
        );
    }

    #[tokio::test]
    async fn a_write_that_fails_leaves_the_cache_alone() {
        let db = crate::table::synthetics_refs::tests::db_with_synthetics_defaults().await;
        let org = test_org("failed");
        db.execute_unprepared("DROP TABLE synthetics_refs")
            .await
            .unwrap();
        assert!(
            create(&db, &org, new_check("c1", "First", "pk-1"), true)
                .await
                .is_err()
        );
        assert!(cache::list(&org).is_empty());
    }

    #[tokio::test]
    async fn an_org_teardown_forgets_every_check_of_that_org() {
        let db = crate::table::synthetics_refs::tests::db_with_synthetics_defaults().await;
        let org = test_org("teardown");
        let other = test_org("kept");
        for (org_id, id) in [(&org, "c1"), (&org, "c2"), (&other, "c3")] {
            create(&db, org_id, new_check(id, id, "pk-1"), true)
                .await
                .unwrap();
        }
        assert_eq!(delete_by_org_with(&db, &org).await.unwrap(), 2);
        assert!(cache::list(&org).is_empty());
        assert_eq!(cached(&other), [summary(&other, "c3", "c3", "pk-1", true)]);
    }
}
