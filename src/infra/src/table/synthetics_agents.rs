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

//! Liveness registry of synthetics agent processes.
//!
//! One row per agent process serving a location. Upserted by
//! `/synthetics/agent/register`; `last_seen_at` refreshed by register and by
//! every job lease. A location whose agents are all stale is reported "down".

use std::time::Duration;

use sea_orm::{
    ColumnTrait, EntityTrait, QueryFilter, QueryOrder, QuerySelect, Set, sea_query::Expr,
};

use super::{
    entity::synthetics_agents::{ActiveModel, Column, Entity, Model},
    ttl_cache::TtlCache,
};
use crate::{
    db::{get_orm_client_ro, get_orm_client_rw},
    errors::{self, DbError, Error},
};

#[derive(Debug, Clone)]
pub struct SyntheticsAgentRecord {
    pub id: String,
    pub org_id: String,
    pub location_id: String,
    pub name: String,
    pub version: Option<String>,
    pub capabilities: Option<serde_json::Value>,
    /// Probe token the agent last authenticated with (for "N agents on this
    /// token"). `None` for agents registered before this was tracked.
    pub token_id: Option<String>,
    pub last_seen_at: i64,
    pub created_at: i64,
    /// Script approval (design section 7, rule 14). Never set by register.
    pub scripts_approved: bool,
    pub scripts_approved_by: Option<String>,
    pub scripts_approved_at: Option<i64>,
    pub scripts_approved_token_id: Option<String>,
}

impl SyntheticsAgentRecord {
    /// A record for register: no approval.
    #[allow(clippy::too_many_arguments)]
    pub fn new_registration(
        id: String,
        org_id: String,
        location_id: String,
        name: String,
        version: Option<String>,
        capabilities: Option<serde_json::Value>,
        token_id: Option<String>,
        now: i64,
    ) -> Self {
        Self {
            id,
            org_id,
            location_id,
            name,
            version,
            capabilities,
            token_id,
            last_seen_at: now,
            created_at: now,
            scripts_approved: false,
            scripts_approved_by: None,
            scripts_approved_at: None,
            scripts_approved_token_id: None,
        }
    }

    /// Approved for scripts and still on the token the approval was bound to.
    pub fn script_approval_holds(&self) -> bool {
        self.scripts_approved
            && self.token_id.is_some()
            && self.scripts_approved_token_id == self.token_id
    }
}

/// What a register changed beyond the row itself.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct RegisterOutcome {
    /// The row was approved for scripts and the token changed, so the approval is gone.
    pub approval_cleared: bool,
}

impl From<Model> for SyntheticsAgentRecord {
    fn from(m: Model) -> Self {
        Self {
            id: m.id,
            org_id: m.org_id,
            location_id: m.location_id,
            name: m.name,
            version: m.version,
            capabilities: m.capabilities,
            token_id: m.token_id,
            last_seen_at: m.last_seen_at,
            created_at: m.created_at,
            scripts_approved: m.scripts_approved,
            scripts_approved_by: m.scripts_approved_by,
            scripts_approved_at: m.scripts_approved_at,
            scripts_approved_token_id: m.scripts_approved_token_id,
        }
    }
}

/// `agent_id` → the agent row, with load time.
///
/// Backs [`get_cached`] only. The lease path reads an agent once per poll purely
/// for its `capabilities`, and agents poll every 2 s — ~330 reads/min for 11
/// agents, all for a value that changes only when an agent re-registers.
///
/// # Staleness contract
///
/// `last_seen_at` is rewritten by [`touch`] on **every lease**, and `touch` does
/// not invalidate — invalidating there would defeat the cache entirely, since it
/// fires at exactly the rate of the reads being served. Anything that judges
/// agent liveness (the staleness watcher, location health) must use [`get`].
static AGENT_CACHE: TtlCache<SyntheticsAgentRecord> = TtlCache::new(AGENT_CACHE_TTL);

const AGENT_CACHE_TTL: Duration = Duration::from_secs(15);

/// Drops one agent from the cache. Called on register, where capabilities change.
pub fn invalidate_cache(agent_id: &str) {
    AGENT_CACHE.remove(agent_id);
}

/// Invalidates locally **and** tells every other node. Write paths call this;
/// the coordinator watcher calls [`invalidate_cache`] so events do not echo.
async fn invalidate_and_publish(agent_id: &str) {
    invalidate_cache(agent_id);
    if let Err(e) = crate::coordinator::synthetics::emit_agent_changed(agent_id).await {
        log::error!("[synthetics] emit agent cache event failed for {agent_id}: {e}");
    }
}

/// Insert an agent row, or refresh version/capabilities/last_seen_at when the
/// id already exists (idempotent re-register after restart).
///
/// An existing row of another org is never changed: the update filters by org, and a
/// mismatch is an error. A token change on an approved row clears the script approval.
pub async fn register(record: &SyntheticsAgentRecord) -> Result<RegisterOutcome, errors::Error> {
    let client = get_orm_client_rw().await;
    let existing = Entity::find_by_id(&record.id)
        .one(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    let mut outcome = RegisterOutcome::default();
    match existing {
        Some(row) => {
            if row.org_id != record.org_id {
                return Err(Error::Message(
                    "agent id belongs to another organization".to_string(),
                ));
            }
            let token_changed = row.token_id != record.token_id;
            let mut update = Entity::update_many()
                .col_expr(Column::Name, Expr::value(record.name.clone()))
                .col_expr(Column::Version, Expr::value(record.version.clone()))
                .col_expr(
                    Column::Capabilities,
                    Expr::value(record.capabilities.clone()),
                )
                .col_expr(Column::LastSeenAt, Expr::value(record.last_seen_at))
                .col_expr(Column::TokenId, Expr::value(record.token_id.clone()));
            if token_changed && (row.scripts_approved || row.scripts_approved_token_id.is_some()) {
                outcome.approval_cleared = row.scripts_approved;
                update = clear_approval(update);
            }
            update
                .filter(Column::Id.eq(&record.id))
                .filter(Column::OrgId.eq(&record.org_id))
                .exec(client)
                .await
                .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
        }
        None => {
            let model = ActiveModel {
                id: Set(record.id.clone()),
                org_id: Set(record.org_id.clone()),
                location_id: Set(record.location_id.clone()),
                name: Set(record.name.clone()),
                version: Set(record.version.clone()),
                capabilities: Set(record.capabilities.clone()),
                token_id: Set(record.token_id.clone()),
                last_seen_at: Set(record.last_seen_at),
                created_at: Set(record.created_at),
                last_tokenless_credential_resolve_at: Set(None),
                scripts_approved: Set(false),
                scripts_approved_by: Set(None),
                scripts_approved_at: Set(None),
                scripts_approved_token_id: Set(None),
            };
            Entity::insert(model)
                .exec(client)
                .await
                .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
        }
    }
    // Register is where capabilities change, so the cached copy is now stale.
    invalidate_and_publish(&record.id).await;
    Ok(outcome)
}

fn clear_approval(update: sea_orm::UpdateMany<Entity>) -> sea_orm::UpdateMany<Entity> {
    update
        .col_expr(Column::ScriptsApproved, Expr::value(false))
        .col_expr(Column::ScriptsApprovedBy, Expr::value(None::<String>))
        .col_expr(Column::ScriptsApprovedAt, Expr::value(None::<i64>))
        .col_expr(Column::ScriptsApprovedTokenId, Expr::value(None::<String>))
}

/// Sets or clears the script approval of one agent of `org_id`, bound to the token the
/// agent uses now. Returns the updated row, or `None` when no such agent exists.
pub async fn set_scripts_approval(
    org_id: &str,
    agent_id: &str,
    approved: bool,
    approved_by: &str,
    now_us: i64,
) -> Result<Option<SyntheticsAgentRecord>, errors::Error> {
    let client = get_orm_client_rw().await;
    let Some(row) = Entity::find_by_id(agent_id)
        .filter(Column::OrgId.eq(org_id))
        .one(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?
    else {
        return Ok(None);
    };
    let mut update = Entity::update_many();
    if approved {
        update = update
            .col_expr(Column::ScriptsApproved, Expr::value(true))
            .col_expr(Column::ScriptsApprovedBy, Expr::value(approved_by))
            .col_expr(Column::ScriptsApprovedAt, Expr::value(now_us))
            .col_expr(
                Column::ScriptsApprovedTokenId,
                Expr::value(row.token_id.clone()),
            );
    } else {
        update = clear_approval(update);
    }
    update
        .filter(Column::Id.eq(agent_id))
        .filter(Column::OrgId.eq(org_id))
        .exec(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    invalidate_and_publish(agent_id).await;
    get(agent_id).await
}

/// Clears every script approval (rollback command). Returns the agent ids it changed.
pub async fn clear_all_script_approvals() -> Result<Vec<String>, errors::Error> {
    let client = get_orm_client_rw().await;
    let ids: Vec<String> = Entity::find()
        .select_only()
        .column(Column::Id)
        .filter(
            sea_orm::Condition::any()
                .add(Column::ScriptsApproved.eq(true))
                .add(Column::ScriptsApprovedTokenId.is_not_null()),
        )
        .into_tuple::<String>()
        .all(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    if ids.is_empty() {
        return Ok(ids);
    }
    clear_approval(Entity::update_many())
        .filter(Column::Id.is_in(ids.clone()))
        .exec(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    for id in &ids {
        invalidate_and_publish(id).await;
    }
    Ok(ids)
}

/// How many agents of the org registered with `token_id`. A shared token gets no script job.
pub async fn count_with_token(org_id: &str, token_id: &str) -> Result<u64, errors::Error> {
    use sea_orm::PaginatorTrait;
    let client = get_orm_client_ro().await;
    Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::TokenId.eq(token_id))
        .count(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))
}

/// Why `agent`, calling with `token_id`, may not take or report a script job; `None` when it may.
///
/// Every rule of design section 6: approval bound to the current token, the calling token is
/// that token, the token is a `script_agent` token, and no other agent shares it.
pub async fn script_agent_refusal(
    agent: &SyntheticsAgentRecord,
    token_id: &str,
) -> Result<Option<&'static str>, errors::Error> {
    if !agent.script_approval_holds() {
        return Ok(Some("the agent is not approved for scripts"));
    }
    if agent.token_id.as_deref() != Some(token_id) {
        return Ok(Some(
            "the agent is not using the token it was approved with",
        ));
    }
    let kind = super::synthetics_probe_tokens::kind_by_id(&agent.org_id, token_id).await?;
    if kind.as_deref() != Some(config::meta::synthetics_script::TOKEN_KIND_SCRIPT_AGENT) {
        return Ok(Some("the agent token is not a script_agent token"));
    }
    if count_with_token(&agent.org_id, token_id).await? != 1 {
        return Ok(Some("another agent uses the same token"));
    }
    Ok(None)
}

/// Refresh `last_seen_at` for an agent (called on heartbeat and every lease).
///
/// Deliberately does **not** invalidate [`AGENT_CACHE`] — it fires once per
/// lease, which is exactly the rate of the reads the cache serves. Callers that
/// need a current `last_seen_at` use [`get`], not [`get_cached`].
pub async fn touch(agent_id: &str, now_us: i64) -> Result<(), errors::Error> {
    let client = get_orm_client_rw().await;
    Entity::update_many()
        .col_expr(Column::LastSeenAt, Expr::value(now_us))
        .filter(Column::Id.eq(agent_id))
        .exec(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    Ok(())
}

/// All agents serving a location, most recently seen first.
pub async fn list_by_location(
    location_id: &str,
) -> Result<Vec<SyntheticsAgentRecord>, errors::Error> {
    let client = get_orm_client_ro().await;
    let rows = Entity::find()
        .filter(Column::LocationId.eq(location_id))
        .order_by_desc(Column::LastSeenAt)
        .all(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    Ok(rows.into_iter().map(Into::into).collect())
}

/// All agents for a set of locations, grouped by `location_id`.
///
/// One query for the whole set instead of [`list_by_location`] per location —
/// the locations list endpoint iterates every visible location to compute
/// per-type availability, so the per-location form issued ~20 queries to build
/// one response. Locations with no agents are absent from the map; callers
/// should treat a missing key as an empty slice.
pub async fn list_by_locations(
    location_ids: &[String],
) -> Result<std::collections::HashMap<String, Vec<SyntheticsAgentRecord>>, errors::Error> {
    if location_ids.is_empty() {
        return Ok(std::collections::HashMap::new());
    }
    let client = get_orm_client_ro().await;
    let rows = Entity::find()
        .filter(Column::LocationId.is_in(location_ids.to_vec()))
        .order_by_desc(Column::LastSeenAt)
        .all(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;

    let mut grouped: std::collections::HashMap<String, Vec<SyntheticsAgentRecord>> =
        std::collections::HashMap::new();
    for row in rows {
        let rec: SyntheticsAgentRecord = row.into();
        grouped
            .entry(rec.location_id.clone())
            .or_default()
            .push(rec);
    }
    Ok(grouped)
}

/// Find an agent by its deploy identity. Agents hold no persistent state, so
/// a restarted container re-registers with the same (org, location, name) but
/// without its previous server-issued id — this lookup lets register reuse the
/// existing row instead of minting a ghost.
pub async fn find_by_identity(
    org_id: &str,
    location_id: &str,
    name: &str,
) -> Result<Option<SyntheticsAgentRecord>, errors::Error> {
    let client = get_orm_client_ro().await;
    let row = Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::LocationId.eq(location_id))
        .filter(Column::Name.eq(name))
        .order_by_desc(Column::LastSeenAt)
        .one(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    Ok(row.map(Into::into))
}

/// Count agents per token for an org (`token_id` → count). Agents with no
/// `token_id` yet (registered before this was tracked) are omitted. Powers
/// "N agents on this token" so a token can be safely disabled once its count
/// reaches zero.
pub async fn count_by_token(
    org_id: &str,
) -> Result<std::collections::HashMap<String, i64>, errors::Error> {
    let client = get_orm_client_ro().await;
    let rows: Vec<Option<String>> = Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .select_only()
        .column(Column::TokenId)
        .into_tuple::<Option<String>>()
        .all(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    let mut counts = std::collections::HashMap::new();
    for tid in rows.into_iter().flatten() {
        *counts.entry(tid).or_insert(0) += 1;
    }
    Ok(counts)
}

/// Find one agent by id.
/// Reads an agent from cache when fresh — see [`AGENT_CACHE`] for the staleness
/// contract. Use [`get`] when `last_seen_at` matters.
pub async fn get_cached(agent_id: &str) -> Result<Option<SyntheticsAgentRecord>, errors::Error> {
    if let Some(cached) = AGENT_CACHE.get(agent_id) {
        return Ok(Some(cached));
    }
    let found = get(agent_id).await?;
    if let Some(rec) = &found {
        AGENT_CACHE.insert(agent_id.to_string(), rec.clone());
    }
    Ok(found)
}

/// Reads an agent straight from the database, `last_seen_at` included.
pub async fn get(agent_id: &str) -> Result<Option<SyntheticsAgentRecord>, errors::Error> {
    let client = get_orm_client_ro().await;
    let row = Entity::find_by_id(agent_id)
        .one(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    Ok(row.map(Into::into))
}

/// Deletes every agent of an org and drops each from the agent cache on every node.
pub async fn delete_by_org(org_id: &str) -> Result<(), errors::Error> {
    let client = get_orm_client_rw().await;
    let delete = Entity::delete_many().filter(Column::OrgId.eq(org_id));
    let ids: Vec<String> = super::delete_returning(client, delete, &[Column::Id])
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    for id in &ids {
        invalidate_and_publish(id).await;
    }
    Ok(())
}
