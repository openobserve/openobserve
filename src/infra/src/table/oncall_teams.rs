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

//! On-call teams and their membership.

use std::{
    sync::LazyLock,
    time::{Duration, Instant},
};

use config::{
    RwHashMap, ider,
    meta::{
        alerts::incident_teams::TeamsConversationRef,
        oncall::{SlackRoomEdit, Team, TeamMember},
    },
    utils::time::now_micros,
};
use sea_orm::{
    ActiveModelTrait, ColumnTrait, ConnectionTrait, DatabaseBackend, DbErr, EntityTrait,
    QueryFilter, QueryOrder, QuerySelect, Select, Set, TransactionTrait,
    sea_query::{Expr, Func, SimpleExpr},
};

use super::{
    entity::{oncall_team_members, oncall_teams},
    ttl_cache::TtlCache,
};
use crate::{
    db::{get_orm_client_ro, get_orm_client_rw},
    errors,
};

/// The team row, for the paging path (`06` §3).
///
/// Read once per dispatch, only for the team's display name. Nothing about
/// paging depends on it being current to the second.
///
/// Backs [`get_cached`] only, never [`get`]: the screens that edit a team read
/// through `get`, so an admin never sees what they just replaced.
static TEAM_CACHE: TtlCache<Team> = TtlCache::new(TEAM_CACHE_TTL);

/// The roster, for the paging path.
///
/// Read whenever a rung names the whole team, which the shipped policy does
/// past the third rung. `06` §6 budgets five minutes of staleness because the
/// consequence is bounded and one-directional: a member removed moments ago may
/// receive one more page. Nothing here can suppress a page.
static MEMBERS_CACHE: TtlCache<Vec<TeamMember>> = TtlCache::new(TEAM_CACHE_TTL);

/// Whether an org has any team at all, for the firing path.
///
/// On-call is on by default, so this is asked once per alert firing in every
/// org — including the majority that have never configured the feature and for
/// whom the answer never changes.
static ORG_HAS_TEAMS_CACHE: LazyLock<RwHashMap<String, (bool, Instant)>> =
    LazyLock::new(Default::default);

/// Deliberately shorter than `06` §6's five-minute budget. The budget is what
/// the design tolerates; this is what the feature needs. The coordinator event
/// is the real invalidation, so the TTL only covers the event that never
/// arrived.
const TEAM_CACHE_TTL: Duration = Duration::from_secs(60);

/// Both answers decide who an incident pages, so each bounds how long a lost event goes unseen.
const ORG_HAS_TEAMS_CACHE_TTL: Duration = Duration::from_secs(10);

fn team_cache_key(org_id: &str, id: &str) -> String {
    format!("{org_id}/{id}")
}

fn cached_has_any(org_id: &str) -> Option<bool> {
    let (any, cached_at) = *ORG_HAS_TEAMS_CACHE.get(org_id)?;
    (cached_at.elapsed() < ORG_HAS_TEAMS_CACHE_TTL).then_some(any)
}

/// Drops one team from the definition cache, and the org's "has any team"
/// answer with it.
pub fn invalidate_cache(org_id: &str, id: &str) {
    TEAM_CACHE.remove(&team_cache_key(org_id, id));
    // Every create and delete comes through here, and those are what change this answer.
    ORG_HAS_TEAMS_CACHE.remove(org_id);
}

/// Drops one team's roster.
pub fn invalidate_members_cache(team_id: &str) {
    MEMBERS_CACHE.remove(team_id);
}

/// Drops every org-keyed on-call cache of a deleted org; rosters are keyed by team alone.
pub fn invalidate_org(org_id: &str) {
    let prefix = format!("{org_id}/");
    TEAM_CACHE.retain(|key| !key.starts_with(&prefix));
    ORG_HAS_TEAMS_CACHE.remove(org_id);
    super::oncall_schedules::invalidate_org(org_id);
    super::oncall_policies::invalidate_org(org_id);
    super::oncall_ownership::invalidate_cache(org_id);
}

/// Invalidates locally and tells every other node to do the same.
///
/// Write paths call this; the coordinator watcher calls the plain
/// [`invalidate_cache`], which is what stops an event echoing forever. A failed
/// emit is logged rather than propagated: the row is already committed, and
/// failing somebody's save because a cache hint did not send is the worse trade.
pub(super) async fn invalidate_and_publish_team(org_id: &str, id: &str) {
    invalidate_cache(org_id, id);
    if let Err(e) = crate::coordinator::oncall::emit_team_changed(org_id, id).await {
        log::error!("[oncall] emit team cache event failed for {org_id}/{id}: {e}");
    }
}

pub(super) async fn invalidate_and_publish_members(team_id: &str) {
    invalidate_members_cache(team_id);
    if let Err(e) = crate::coordinator::oncall::emit_members_changed(team_id).await {
        log::error!("[oncall] emit roster cache event failed for {team_id}: {e}");
    }
}

fn to_team(m: oncall_teams::Model) -> Team {
    Team {
        id: m.id,
        org_id: m.org_id,
        name: m.name,
        timezone: m.timezone,
        description: m.description,
        // Carried on the struct, so a whole-row super-cluster snapshot replicates the team's room.
        channel_destinations: to_channel(m.channel_destinations),
        slack_enterprise_id: m.slack_enterprise_id,
        slack_workspace_id: m.slack_workspace_id,
        slack_channel_id: m.slack_channel_id,
        slack_channel_name: m.slack_channel_name,
        slack_same_room_destination: m.slack_same_room_destination,
        created_at: m.created_at,
        updated_at: m.updated_at,
    }
}

/// The team's own channel, as stored.
///
/// `None` — never set, so the escalation policy's list stands. `Some(list)` —
/// the team's answer, and an empty list is a real answer meaning "no channel".
/// Precedence itself is [`config::meta::oncall::policy::team_channel`].
///
/// Unparseable JSON reads as "never set" rather than failing the caller, who is
/// usually about to post a page's context into a room.
fn to_channel(raw: Option<String>) -> Option<Vec<String>> {
    let raw = raw?;
    match serde_json::from_str::<Vec<String>>(&raw) {
        Ok(list) => Some(list),
        Err(e) => {
            log::error!(
                "[oncall] team channel_destinations is not a JSON array ({e}); ignoring it"
            );
            None
        }
    }
}

fn to_member(m: oncall_team_members::Model) -> TeamMember {
    TeamMember {
        id: m.id,
        team_id: m.team_id,
        user_email: m.user_email,
    }
}

pub async fn create(
    org_id: &str,
    name: &str,
    timezone: &str,
    description: Option<String>,
) -> Result<Team, errors::Error> {
    let client = get_orm_client_rw().await;
    let now = now_micros();
    let model = oncall_teams::ActiveModel {
        id: Set(ider::uuid()),
        org_id: Set(org_id.to_string()),
        name: Set(name.to_string()),
        timezone: Set(timezone.to_string()),
        description: Set(description),
        // Not `[]`: an empty list means "no channel" and ignores the destinations it inherits.
        channel_destinations: Set(None),
        slack_enterprise_id: Set(None),
        slack_workspace_id: Set(None),
        slack_channel_id: Set(None),
        slack_channel_name: Set(None),
        slack_same_room_destination: Set(None),
        teams_conversation_ref: Set(None),
        created_at: Set(now),
        updated_at: Set(now),
    };
    let team = to_team(model.insert(client).await?);
    // The first team turns the feature on, and nobody should wait out a TTL for it.
    invalidate_and_publish_team(org_id, &team.id).await;
    Ok(team)
}

/// The destination names this team is talked to on, or `None` if it has never
/// set any.
///
/// Not folded into [`Team`]: the team row is read on the paging path for its
/// display name and cached for that, while the channel has a different write
/// path and audience. Keeping them apart lets the channel be edited without
/// invalidating the page path's cache.
pub async fn get_channel(org_id: &str, id: &str) -> Result<Option<Vec<String>>, errors::Error> {
    Ok(get_channel_with(get_orm_client_rw().await, org_id, id).await?)
}

pub async fn get_channel_with(
    conn: &impl ConnectionTrait,
    org_id: &str,
    id: &str,
) -> Result<Option<Vec<String>>, sea_orm::DbErr> {
    Ok(oncall_teams::Entity::find_by_id(id)
        .filter(oncall_teams::Column::OrgId.eq(org_id))
        .one(conn)
        .await?
        .and_then(|m| to_channel(m.channel_destinations)))
}

/// Sets — or clears — the team's channel.
///
/// `None` puts the team back to "never set", so the escalation policy's list
/// takes over again; `Some(vec![])` says the team has no channel at all. Both
/// are reachable deliberately: a field that cannot be un-set is one nobody can
/// undo a mistake in.
///
/// Returns `false` when there is no such team in this org.
pub async fn set_channel(
    org_id: &str,
    id: &str,
    destinations: Option<Vec<String>>,
) -> Result<bool, errors::Error> {
    Ok(
        update_channel(org_id, id, destinations, &SlackRoomEdit::Keep)
            .await?
            .is_some(),
    )
}

/// Sets the team's channel like [`set_channel`] and applies `slack` to its Slack fields (RO-1);
/// `None` when there is no such team in this org. [strong]
pub async fn update_channel(
    org_id: &str,
    id: &str,
    destinations: Option<Vec<String>>,
    slack: &SlackRoomEdit,
) -> Result<Option<Team>, errors::Error> {
    let client = get_orm_client_rw().await;
    let Some(existing) = oncall_teams::Entity::find_by_id(id)
        .filter(oncall_teams::Column::OrgId.eq(org_id))
        .one(client)
        .await?
    else {
        return Ok(None);
    };
    let stored = destinations
        .as_ref()
        .map(|d| serde_json::to_string(d).unwrap_or_else(|_| "[]".to_string()));
    let mut model: oncall_teams::ActiveModel = existing.into();
    model.channel_destinations = Set(stored);
    match slack {
        SlackRoomEdit::Keep => {}
        SlackRoomEdit::SameRoom(destination) => {
            model.slack_same_room_destination = Set(destination.clone());
        }
        SlackRoomEdit::Clear => {
            model.slack_enterprise_id = Set(None);
            model.slack_workspace_id = Set(None);
            model.slack_channel_id = Set(None);
            model.slack_channel_name = Set(None);
            model.slack_same_room_destination = Set(None);
        }
    }
    model.updated_at = Set(now_micros());
    let team = to_team(model.update(client).await?);
    invalidate_and_publish_team(org_id, id).await;
    Ok(Some(team))
}

/// Stores the Slack channel `/o2 oncall here` named for the team (RO-1, CM-3); `None` when there
/// is no such team in this org. [strong]
pub async fn set_slack_room(
    org_id: &str,
    id: &str,
    enterprise_id: &str,
    workspace_id: &str,
    channel_id: &str,
    channel_name: &str,
) -> Result<Option<Team>, errors::Error> {
    let client = get_orm_client_rw().await;
    let Some(existing) = oncall_teams::Entity::find_by_id(id)
        .filter(oncall_teams::Column::OrgId.eq(org_id))
        .one(client)
        .await?
    else {
        return Ok(None);
    };
    let mut model: oncall_teams::ActiveModel = existing.into();
    // An empty enterprise is a workspace outside Enterprise Grid.
    model.slack_enterprise_id = Set(Some(enterprise_id.to_string()).filter(|e| !e.is_empty()));
    model.slack_workspace_id = Set(Some(workspace_id.to_string()));
    model.slack_channel_id = Set(Some(channel_id.to_string()));
    model.slack_channel_name = Set(Some(channel_name.to_string()));
    model.updated_at = Set(now_micros());
    let team = to_team(model.update(client).await?);
    invalidate_and_publish_team(org_id, id).await;
    Ok(Some(team))
}

pub async fn get(org_id: &str, id: &str) -> Result<Option<Team>, errors::Error> {
    let client = get_orm_client_rw().await;
    Ok(oncall_teams::Entity::find_by_id(id)
        .filter(oncall_teams::Column::OrgId.eq(org_id))
        .one(client)
        .await?
        .map(to_team))
}

pub async fn set_teams_conversation_ref(
    conn: &impl ConnectionTrait,
    org: &str,
    team_id: &str,
    reference: &TeamsConversationRef,
    now: i64,
) -> Result<bool, DbErr> {
    let value = serde_json::to_string(reference).map_err(|err| DbErr::Custom(err.to_string()))?;
    write_teams_conversation_ref(conn, org, team_id, Some(value), now).await
}

pub async fn clear_teams_conversation_ref(
    conn: &impl ConnectionTrait,
    org: &str,
    team_id: &str,
    now: i64,
) -> Result<bool, DbErr> {
    write_teams_conversation_ref(conn, org, team_id, None, now).await
}

pub async fn get_teams_conversation_ref(
    conn: &impl ConnectionTrait,
    org: &str,
    team_id: &str,
) -> Result<Option<TeamsConversationRef>, DbErr> {
    oncall_teams::Entity::find_by_id(team_id)
        .filter(oncall_teams::Column::OrgId.eq(org))
        .select_only()
        .column(oncall_teams::Column::TeamsConversationRef)
        .into_tuple::<Option<String>>()
        .one(conn)
        .await?
        .flatten()
        .map(|value| serde_json::from_str(&value).map_err(|err| DbErr::Custom(err.to_string())))
        .transpose()
}

pub async fn list_with_teams_conversation_ref(
    conn: &impl ConnectionTrait,
    org: &str,
) -> Result<Vec<oncall_teams::Model>, DbErr> {
    oncall_teams::Entity::find()
        .filter(oncall_teams::Column::OrgId.eq(org))
        .filter(oncall_teams::Column::TeamsConversationRef.is_not_null())
        .order_by_asc(oncall_teams::Column::Name)
        .all(conn)
        .await
}

pub async fn get_by_name(org_id: &str, name: &str) -> Result<Option<Team>, errors::Error> {
    let client = get_orm_client_rw().await;
    Ok(oncall_teams::Entity::find()
        .filter(oncall_teams::Column::OrgId.eq(org_id))
        .filter(oncall_teams::Column::Name.eq(name))
        .one(client)
        .await?
        .map(to_team))
}

/// Ordered by id: stable and roughly creation-ordered, which is all a team
/// list needs.
pub async fn list(org_id: &str) -> Result<Vec<Team>, errors::Error> {
    let client = get_orm_client_rw().await;
    Ok(oncall_teams::Entity::find()
        .filter(oncall_teams::Column::OrgId.eq(org_id))
        .order_by_asc(oncall_teams::Column::Id)
        .all(client)
        .await?
        .into_iter()
        .map(to_team)
        .collect())
}

pub async fn update(
    org_id: &str,
    id: &str,
    name: Option<String>,
    timezone: Option<String>,
    description: Option<Option<String>>,
) -> Result<Option<Team>, errors::Error> {
    let client = get_orm_client_rw().await;
    let Some(existing) = oncall_teams::Entity::find_by_id(id)
        .filter(oncall_teams::Column::OrgId.eq(org_id))
        .one(client)
        .await?
    else {
        return Ok(None);
    };
    let mut model: oncall_teams::ActiveModel = existing.into();
    if let Some(v) = name {
        model.name = Set(v);
    }
    if let Some(v) = timezone {
        model.timezone = Set(v);
    }
    if let Some(v) = description {
        model.description = Set(v);
    }
    model.updated_at = Set(now_micros());
    let updated = to_team(model.update(client).await?);
    invalidate_and_publish_team(org_id, id).await;
    Ok(Some(updated))
}

/// Deletes the team and its membership in one transaction. Schedules, policies
/// and responses are left alone deliberately: a response record is history and
/// must survive the team being reorganised away.
pub async fn delete(org_id: &str, id: &str) -> Result<bool, errors::Error> {
    let client = get_orm_client_rw().await;
    let txn = client.begin().await?;
    let deleted = oncall_teams::Entity::delete_many()
        .filter(oncall_teams::Column::OrgId.eq(org_id))
        .filter(oncall_teams::Column::Id.eq(id))
        .exec(&txn)
        .await?
        .rows_affected;
    if deleted == 0 {
        txn.rollback().await?;
        return Ok(false);
    }
    oncall_team_members::Entity::delete_many()
        .filter(oncall_team_members::Column::TeamId.eq(id))
        .exec(&txn)
        .await?;
    txn.commit().await?;
    invalidate_and_publish_team(org_id, id).await;
    invalidate_and_publish_members(id).await;
    Ok(true)
}

pub async fn add_member(team_id: &str, user_email: &str) -> Result<TeamMember, errors::Error> {
    let client = get_orm_client_rw().await;
    let model = oncall_team_members::ActiveModel {
        id: Set(ider::uuid()),
        team_id: Set(team_id.to_string()),
        user_email: Set(user_email.to_string()),
        created_at: Set(now_micros()),
    };
    let member = to_member(model.insert(client).await?);
    invalidate_and_publish_members(team_id).await;
    Ok(member)
}

pub async fn has_member_ignore_ascii_case(
    team_id: &str,
    user_email: &str,
) -> Result<bool, errors::Error> {
    let client = get_orm_client_rw().await;
    Ok(oncall_team_members::Entity::find()
        .filter(oncall_team_members::Column::TeamId.eq(team_id))
        .filter(membership_email(client.get_database_backend(), user_email))
        .one(client)
        .await?
        .is_some())
}

/// Members in the order they were added, which is the order the client sent.
///
/// This list seeds a new team's rotation roster, so its order decides who holds
/// Primary first. Sorting by email made that decision alphabetically, so the
/// form's preview of the handover and the handover the team actually got
/// disagreed, with nothing on either screen explaining why.
///
/// Ordered on `created_at` rather than `id`: `ider::uuid()` is a KSUID whose
/// timestamp prefix has one-second resolution, so a bulk add lands several rows
/// in one second and their relative id order is random. `id` breaks the tie so
/// the answer is stable across nodes.
///
/// The roster's seed only. Once a schedule exists the order lives in
/// `shift_rules[].members`, so re-ordering an existing rotation does not come
/// through here.
pub async fn list_members(team_id: &str) -> Result<Vec<TeamMember>, errors::Error> {
    let client = get_orm_client_rw().await;
    Ok(oncall_team_members::Entity::find()
        .filter(oncall_team_members::Column::TeamId.eq(team_id))
        .order_by_asc(oncall_team_members::Column::CreatedAt)
        .order_by_asc(oncall_team_members::Column::Id)
        .all(client)
        .await?
        .into_iter()
        .map(to_member)
        .collect())
}

/// The team, served from [`TEAM_CACHE`] when fresh.
///
/// For the paging path only. A team that does not exist is deliberately not
/// cached: a page whose team was deleted should keep reaching the database and
/// keep saying so.
pub async fn get_cached(org_id: &str, id: &str) -> Result<Option<Team>, errors::Error> {
    let key = team_cache_key(org_id, id);
    if let Some(cached) = TEAM_CACHE.get(&key) {
        return Ok(Some(cached));
    }
    let found = get(org_id, id).await?;
    if let Some(team) = &found {
        TEAM_CACHE.insert(key, team.clone());
    }
    Ok(found)
}

/// Caches "no team" too, unlike [`get_cached`], because every firing asks and most orgs have none.
pub async fn has_any_cached(org_id: &str) -> Result<bool, errors::Error> {
    if let Some(any) = cached_has_any(org_id) {
        return Ok(any);
    }
    let client = get_orm_client_rw().await;
    let any = oncall_teams::Entity::find()
        .filter(oncall_teams::Column::OrgId.eq(org_id))
        .one(client)
        .await?
        .is_some();
    ORG_HAS_TEAMS_CACHE.insert(org_id.to_string(), (any, Instant::now()));
    Ok(any)
}

/// The roster, served from [`MEMBERS_CACHE`] when fresh.
///
/// For the paging path only — the rungs that page the whole team. An empty
/// roster IS cached, unlike a missing team: "this team has nobody on it" is a
/// real, stable answer, and it is what a coverage gap is made of.
pub async fn list_members_cached(team_id: &str) -> Result<Vec<TeamMember>, errors::Error> {
    if let Some(cached) = MEMBERS_CACHE.get(team_id) {
        return Ok(cached);
    }
    let members = list_members(team_id).await?;
    MEMBERS_CACHE.insert(team_id.to_string(), members.clone());
    Ok(members)
}

/// The teams one person belongs to, in this org.
///
/// The only way to answer "which teams am I on" without fetching every team and
/// every roster. The membership row has no org of its own, so the org is
/// established by joining back to the team — without that join, a member of a
/// team in another tenant would be reported here.
pub async fn list_for_user(org_id: &str, user_email: &str) -> Result<Vec<Team>, errors::Error> {
    let client = get_orm_client_rw().await;
    Ok(member_teams(org_id)
        .filter(oncall_team_members::Column::UserEmail.eq(user_email))
        .all(client)
        .await?
        .into_iter()
        .map(to_team)
        .collect())
}

pub async fn list_for_user_ignore_ascii_case(
    org_id: &str,
    user_email: &str,
) -> Result<Vec<Team>, errors::Error> {
    let client = get_orm_client_rw().await;
    Ok(member_teams(org_id)
        .filter(membership_email(client.get_database_backend(), user_email))
        .distinct()
        .all(client)
        .await?
        .into_iter()
        .map(to_team)
        .collect())
}

/// How many alert rules name this team in their own `oncall_team` field.
///
/// Deliberately narrow: this is the directly assigned half of "what does this
/// team own". The other half — alerts whose identity path falls under one of the
/// team's ownership rules — cannot be counted here at all, because an alert's
/// dimensions are not known until it fires.
pub async fn count_alerts_assigned(org_id: &str, team_id: &str) -> Result<u64, errors::Error> {
    use sea_orm::PaginatorTrait;

    let client = get_orm_client_rw().await;
    Ok(super::entity::alerts::Entity::find()
        .filter(super::entity::alerts::Column::Org.eq(org_id))
        .filter(super::entity::alerts::Column::OncallTeam.eq(team_id))
        .count(client)
        .await?)
}

#[derive(Debug, sea_orm::FromQueryResult)]
struct PriorityTally {
    priority: Option<i32>,
    count: i64,
}

/// The same count, broken down by the priority the alert fires at.
///
/// What makes "P4 pages nobody" actionable: on its own it is a policy someone
/// may have chosen, and "…and six alert rules fire at P4" turns it into a
/// finding. Alerts with no priority set are left out — they have no rung to be
/// missing.
pub async fn count_alerts_assigned_by_priority(
    org_id: &str,
    team_id: &str,
) -> Result<std::collections::HashMap<i32, i64>, errors::Error> {
    let client = get_orm_client_rw().await;
    Ok(super::entity::alerts::Entity::find()
        .filter(super::entity::alerts::Column::Org.eq(org_id))
        .filter(super::entity::alerts::Column::OncallTeam.eq(team_id))
        .filter(super::entity::alerts::Column::Priority.is_not_null())
        .select_only()
        .column_as(super::entity::alerts::Column::Priority, "priority")
        .column_as(super::entity::alerts::Column::Id.count(), "count")
        .group_by(super::entity::alerts::Column::Priority)
        .into_model::<PriorityTally>()
        .all(client)
        .await?
        .into_iter()
        .filter_map(|t| t.priority.map(|p| (p, t.count)))
        .collect())
}

pub async fn remove_member(team_id: &str, user_email: &str) -> Result<bool, errors::Error> {
    let client = get_orm_client_rw().await;
    let deleted = oncall_team_members::Entity::delete_many()
        .filter(oncall_team_members::Column::TeamId.eq(team_id))
        .filter(oncall_team_members::Column::UserEmail.eq(user_email))
        .exec(client)
        .await?
        .rows_affected;
    // Published whether or not a row went: a node still holding the removed member needs it.
    invalidate_and_publish_members(team_id).await;
    Ok(deleted > 0)
}

/// Deletes all fourteen on-call tables of an org, children first, and evicts their caches.
pub async fn delete_by_org(org_id: &str) -> Result<(), errors::Error> {
    use sea_orm::sea_query::{Expr, Query};

    use super::entity::{
        oncall_chat_messages, oncall_delivery_reads, oncall_overrides, oncall_ownership_rules,
        oncall_policies, oncall_response_events, oncall_response_reports, oncall_responses,
        oncall_routing_config, oncall_schedules, oncall_unavailability, oncall_unrouted_signals,
    };

    let client = get_orm_client_rw().await;
    let mut team_ids: Vec<String> = oncall_teams::Entity::find()
        .select_only()
        .column(oncall_teams::Column::Id)
        .filter(oncall_teams::Column::OrgId.eq(org_id))
        .into_tuple()
        .all(get_orm_client_ro().await)
        .await?;
    // Sent before the rows go: a retry after the commit can no longer find these team ids.
    for team_id in &team_ids {
        crate::coordinator::oncall::emit_members_changed(team_id).await?;
    }
    let org_team_ids = Query::select()
        .column(oncall_teams::Column::Id)
        .from(oncall_teams::Entity)
        .and_where(Expr::col(oncall_teams::Column::OrgId).eq(org_id))
        .to_owned();
    let org_response_ids = Query::select()
        .column(oncall_responses::Column::Id)
        .from(oncall_responses::Entity)
        .and_where(Expr::col(oncall_responses::Column::OrgId).eq(org_id))
        .to_owned();
    let txn = client.begin().await?;
    oncall_response_events::Entity::delete_many()
        .filter(oncall_response_events::Column::ResponseId.in_subquery(org_response_ids))
        .exec(&txn)
        .await?;
    oncall_chat_messages::Entity::delete_many()
        .filter(oncall_chat_messages::Column::OrgId.eq(org_id))
        .exec(&txn)
        .await?;
    oncall_delivery_reads::Entity::delete_many()
        .filter(oncall_delivery_reads::Column::OrgId.eq(org_id))
        .exec(&txn)
        .await?;
    oncall_response_reports::Entity::delete_many()
        .filter(oncall_response_reports::Column::OrgId.eq(org_id))
        .exec(&txn)
        .await?;
    oncall_responses::Entity::delete_many()
        .filter(oncall_responses::Column::OrgId.eq(org_id))
        .exec(&txn)
        .await?;
    oncall_unrouted_signals::Entity::delete_many()
        .filter(oncall_unrouted_signals::Column::OrgId.eq(org_id))
        .exec(&txn)
        .await?;
    oncall_overrides::Entity::delete_many()
        .filter(oncall_overrides::Column::OrgId.eq(org_id))
        .exec(&txn)
        .await?;
    oncall_schedules::Entity::delete_many()
        .filter(oncall_schedules::Column::OrgId.eq(org_id))
        .exec(&txn)
        .await?;
    oncall_policies::Entity::delete_many()
        .filter(oncall_policies::Column::OrgId.eq(org_id))
        .exec(&txn)
        .await?;
    oncall_ownership_rules::Entity::delete_many()
        .filter(oncall_ownership_rules::Column::OrgId.eq(org_id))
        .exec(&txn)
        .await?;
    oncall_routing_config::Entity::delete_many()
        .filter(oncall_routing_config::Column::OrgId.eq(org_id))
        .exec(&txn)
        .await?;
    oncall_unavailability::Entity::delete_many()
        .filter(oncall_unavailability::Column::OrgId.eq(org_id))
        .exec(&txn)
        .await?;
    oncall_team_members::Entity::delete_many()
        .filter(oncall_team_members::Column::TeamId.in_subquery(org_team_ids))
        .exec(&txn)
        .await?;
    super::oncall_user_contacts::delete_by_org(&txn, org_id).await?;
    let teams = oncall_teams::Entity::delete_many().filter(oncall_teams::Column::OrgId.eq(org_id));
    let removed: Vec<String> =
        super::delete_returning(&txn, teams, &[oncall_teams::Column::Id]).await?;
    txn.commit().await?;
    // The delete names each team the listing missed, which is announced only after it.
    for team_id in removed {
        if !team_ids.contains(&team_id) {
            crate::coordinator::oncall::emit_members_changed(&team_id).await?;
            team_ids.push(team_id);
        }
    }
    for team_id in &team_ids {
        invalidate_members_cache(team_id);
    }
    invalidate_org(org_id);
    crate::coordinator::oncall::emit_org_deleted(org_id).await
}

fn member_teams(org_id: &str) -> Select<oncall_teams::Entity> {
    oncall_teams::Entity::find()
        .filter(oncall_teams::Column::OrgId.eq(org_id))
        .join(
            sea_orm::JoinType::InnerJoin,
            oncall_teams::Entity::belongs_to(oncall_team_members::Entity)
                .from(oncall_teams::Column::Id)
                .to(oncall_team_members::Column::TeamId)
                .into(),
        )
        .order_by_asc(oncall_teams::Column::Name)
}

fn membership_email(backend: DatabaseBackend, user_email: &str) -> SimpleExpr {
    let email = Expr::column((
        oncall_team_members::Entity,
        oncall_team_members::Column::UserEmail,
    ));
    let email = if backend == DatabaseBackend::Postgres {
        // Match SQLite's ASCII-only LOWER regardless of the database's locale.
        Expr::cust_with_expr(r#"$1 COLLATE "C""#, email)
    } else {
        email
    };
    Expr::expr(Func::lower(email)).eq(user_email.to_ascii_lowercase())
}

async fn write_teams_conversation_ref(
    conn: &impl ConnectionTrait,
    org: &str,
    team_id: &str,
    value: Option<String>,
    now: i64,
) -> Result<bool, DbErr> {
    use oncall_teams::Column;

    oncall_teams::Entity::update_many()
        .col_expr(Column::TeamsConversationRef, Expr::value(value))
        .col_expr(Column::UpdatedAt, Expr::value(now))
        .filter(Column::OrgId.eq(org))
        .filter(Column::Id.eq(team_id))
        .exec(conn)
        .await
        .map(|result| result.rows_affected != 0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_model_maps_onto_the_meta_type() {
        let m = oncall_teams::Model {
            id: "team_1".into(),
            org_id: "default".into(),
            name: "Platform".into(),
            timezone: "Asia/Kolkata".into(),
            description: Some("owns queriers".into()),
            channel_destinations: None,
            slack_enterprise_id: Some("E1".into()),
            slack_workspace_id: Some("T1".into()),
            slack_channel_id: Some("C1".into()),
            slack_channel_name: Some("oncall".into()),
            slack_same_room_destination: Some("oncall-hook".into()),
            teams_conversation_ref: None,
            created_at: 10,
            updated_at: 20,
        };
        let t = to_team(m.clone());
        assert_eq!(
            [
                t.slack_enterprise_id.clone(),
                t.slack_workspace_id.clone(),
                t.slack_channel_id.clone(),
                t.slack_channel_name.clone(),
                t.slack_same_room_destination.clone()
            ],
            [
                m.slack_enterprise_id.clone(),
                m.slack_workspace_id.clone(),
                m.slack_channel_id.clone(),
                m.slack_channel_name.clone(),
                m.slack_same_room_destination.clone()
            ]
        );
        assert_eq!(t.id, m.id);
        assert_eq!(t.name, "Platform");
        assert_eq!(t.timezone, "Asia/Kolkata");
        assert_eq!(t.description.as_deref(), Some("owns queriers"));
        assert_eq!((t.created_at, t.updated_at), (10, 20));
    }

    /// Membership is a flat fact: this person is on this team. Which rung
    /// they cover lives in the schedule's rotations.
    #[test]
    fn test_member_maps_without_a_level() {
        let m = oncall_team_members::Model {
            id: "mem_1".into(),
            team_id: "team_1".into(),
            user_email: "ana@o2.ai".into(),
            created_at: 0,
        };
        let member = to_member(m);
        assert_eq!(member.user_email, "ana@o2.ai");
        assert_eq!(member.team_id, "team_1");
    }

    /// The three states of the column, and they are three different answers.
    /// Collapsing null and `[]` would make the team channel impossible to turn
    /// off — clearing it would fall back to whatever the escalation policy still
    /// had in it.
    #[test]
    fn test_null_and_empty_are_different_answers_about_a_teams_channel() {
        assert_eq!(to_channel(None), None, "never set");
        assert_eq!(to_channel(Some("[]".into())), Some(vec![]), "no channel");
        assert_eq!(
            to_channel(Some(r#"["slack-platform","teams-sre"]"#.into())),
            Some(vec!["slack-platform".to_string(), "teams-sre".to_string()])
        );
    }

    /// A column somebody hand-edited into nonsense must not cost the room its
    /// context: it reads as "never set", so the policy's list still stands.
    #[test]
    fn test_an_unreadable_channel_column_falls_back_rather_than_failing() {
        assert_eq!(to_channel(Some("not json".into())), None);
        assert_eq!(to_channel(Some("{\"a\":1}".into())), None);
    }

    /// Ksuids carry a one-second timestamp and a random payload, so two ids
    /// minted in the same second sort arbitrarily. Anything needing strict
    /// ordering sorts on an explicit timestamp with the id as a tiebreak.
    #[test]
    fn test_generated_ids_are_unique_and_fixed_width() {
        let ids: std::collections::HashSet<String> = (0..64).map(|_| ider::uuid()).collect();
        assert_eq!(ids.len(), 64, "ksuids must be unique");
        assert!(
            ids.iter().all(|i| i.len() == 27),
            "ksuids are fixed width, so lexical and byte order agree"
        );
    }

    #[test]
    fn test_invalidate_org_drops_only_that_orgs_teams() {
        let team = |org: &str| {
            to_team(oncall_teams::Model {
                id: "team_1".into(),
                org_id: org.into(),
                name: "Platform".into(),
                timezone: "UTC".into(),
                description: None,
                channel_destinations: None,
                slack_enterprise_id: None,
                slack_workspace_id: None,
                slack_channel_id: None,
                slack_channel_name: None,
                slack_same_room_destination: None,
                teams_conversation_ref: None,
                created_at: 0,
                updated_at: 0,
            })
        };
        for org in ["inv_team_a", "inv_team_ab"] {
            TEAM_CACHE.insert(team_cache_key(org, "team_1"), team(org));
            ORG_HAS_TEAMS_CACHE.insert(org.to_string(), (true, Instant::now()));
        }
        invalidate_org("inv_team_a");
        assert!(
            TEAM_CACHE
                .get(&team_cache_key("inv_team_a", "team_1"))
                .is_none()
        );
        assert!(!ORG_HAS_TEAMS_CACHE.contains_key("inv_team_a"));
        assert!(
            TEAM_CACHE
                .get(&team_cache_key("inv_team_ab", "team_1"))
                .is_some()
        );
        assert!(ORG_HAS_TEAMS_CACHE.contains_key("inv_team_ab"));
        invalidate_org("inv_team_ab");
    }

    #[test]
    fn a_stale_has_any_answer_expires_as_fast_whether_it_says_yes_or_no() {
        let at = |secs| {
            Instant::now()
                .checked_sub(Duration::from_secs(secs))
                .expect("uptime exceeds the probe age")
        };
        let stale = ORG_HAS_TEAMS_CACHE_TTL.as_secs() + 1;
        for (org, entry, want) in [
            ("has_any_stale_yes", (true, at(stale)), None),
            ("has_any_stale_no", (false, at(stale)), None),
            ("has_any_fresh_yes", (true, at(0)), Some(true)),
            ("has_any_fresh_no", (false, at(0)), Some(false)),
        ] {
            ORG_HAS_TEAMS_CACHE.insert(org.to_string(), entry);
            assert_eq!(cached_has_any(org), want, "{org}");
            ORG_HAS_TEAMS_CACHE.remove(org);
        }
        assert_eq!(cached_has_any("has_any_never_asked"), None);
    }

    /// RO-1, CM-3: `here` stores the room, a channel save keeps it or sets the same-room
    /// destination, and clear empties every Slack field.
    #[tokio::test]
    async fn test_slack_room_is_set_kept_and_cleared() {
        if !crate::table::testing::meta_store().await {
            return;
        }
        let org = crate::table::testing::unique("t_slack_room");
        let team = create(&org, "Platform", "UTC", None).await.unwrap();
        let slack = |t: &Team| {
            (
                t.slack_workspace_id.clone(),
                t.slack_channel_id.clone(),
                t.slack_channel_name.clone(),
                t.slack_same_room_destination.clone(),
            )
        };
        let s = |v: &str| Some(v.to_string());

        let set = set_slack_room(&org, &team.id, "E1", "T1", "C1", "oncall")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(slack(&set), (s("T1"), s("C1"), s("oncall"), None));
        assert_eq!(
            set.slack_enterprise_id,
            s("E1"),
            "D45: the room's enterprise is stored"
        );

        let hook = vec!["oncall-hook".to_string()];
        let kept = update_channel(&org, &team.id, Some(hook.clone()), &SlackRoomEdit::Keep)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(slack(&kept), slack(&set));
        assert_eq!(kept.channel_destinations, Some(hook.clone()));

        let same = SlackRoomEdit::SameRoom(s("oncall-hook"));
        let ticked = update_channel(&org, &team.id, Some(hook.clone()), &same)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            slack(&ticked),
            (s("T1"), s("C1"), s("oncall"), s("oncall-hook"))
        );

        let cleared = update_channel(&org, &team.id, Some(hook), &SlackRoomEdit::Clear)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(slack(&cleared), (None, None, None, None));
        assert_eq!(cleared.slack_enterprise_id, None);
        assert_eq!(
            get(&org, &team.id).await.unwrap().map(|t| slack(&t)),
            Some((None, None, None, None))
        );
    }

    /// [strong]: a team that is not in the org is not written and reads as `None`.
    #[tokio::test]
    async fn test_slack_room_writes_need_the_orgs_team() {
        if !crate::table::testing::meta_store().await {
            return;
        }
        let org = crate::table::testing::unique("t_slack_room_owner");
        let team = create(&org, "Platform", "UTC", None).await.unwrap();
        let other = crate::table::testing::unique("t_slack_room_other");
        assert!(
            set_slack_room(&other, &team.id, "E1", "T1", "C1", "oncall")
                .await
                .unwrap()
                .is_none()
        );
        assert!(
            update_channel(&other, &team.id, None, &SlackRoomEdit::Clear)
                .await
                .unwrap()
                .is_none()
        );
        let stored = get(&org, &team.id).await.unwrap().unwrap();
        assert_eq!(stored.slack_channel_id, None);
        assert_eq!(stored.updated_at, team.updated_at);
    }
}
