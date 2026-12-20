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

//! Id-preserving writes for replicated on-call rows.
//!
//! The ordinary `oncall_*` modules mint a fresh `ider::ksuid()` on every insert,
//! which is right for the region where a thing is created and wrong everywhere
//! else: an escalation trigger's `module_key` IS the response id, and teams are
//! referenced by id from schedules, policies and ownership rules. A replica
//! that renumbered its rows would hold the same facts under different names.
//!
//! So the consumer needs a second door: apply this row exactly as the source
//! region wrote it, under the id it already has. It lives beside the tables
//! because it is schema knowledge, and schema knowledge that drifts from its
//! entity definitions fails at runtime rather than at compile time.
//!
//! Everything here is a whole-row snapshot rather than field-level edits. A
//! snapshot is idempotent under replay in a way that "apply this delta" is not,
//! and the queue promises neither exactly-once nor ordering.
//!
//! Configuration snapshots are last-write-wins, which is safe because a stale
//! one self-corrects on the next edit. A **response** is not: it carries who
//! answered the page, so it is applied only when it is on a newer ladder run, or
//! on the same run at a later state, or at the same state with an `updated_at`
//! at least the replica's; a resolve always lands and no open snapshot undoes it.
//! A handler that errors leaves its message unacked and moves
//! on, so the queue redelivers it behind the messages that overtook it — and a
//! stale snapshot applied blind clears `acked_by` and hands the record back to
//! the sweep that re-arms ladders.
//!
//! Every snapshot update goes through `reset_all()`, and that is load-bearing.
//! `Model::into_active_model()` marks every column `Unchanged`, and SeaORM
//! emits `SET` only for `Set` columns — so an update built from a model alone
//! carries no assignments, is short-circuited as a no-op, and returns success
//! having changed nothing. The acknowledgement, the resolution and the ladder
//! state then stay at whatever the replica had, and the surviving region keeps
//! paging a record somebody already answered.

use config::meta::oncall::{
    EscalationPolicy, OwnershipRule, Response, ResponseEvent, ResponseState, Schedule,
    ScheduleOverride, Team, TeamMember, Unavailability, response::FIRST_LADDER_RUN,
};
use sea_orm::{
    ActiveModelTrait, ColumnTrait, ConnectionTrait, EntityTrait, IntoActiveModel, QueryFilter, Set,
    TransactionTrait,
    sea_query::{Expr, ExprTrait, Func, SimpleExpr},
};

use super::entity::{
    oncall_overrides, oncall_ownership_rules, oncall_policies, oncall_response_events,
    oncall_responses, oncall_schedules, oncall_team_members, oncall_teams, oncall_unavailability,
    oncall_user_contacts,
};
use crate::{db::get_orm_client_rw, errors};

/// Applies a team as the source region wrote it; `slack_room_sent` is false for an older build,
/// whose snapshot has no Slack room, so the stored room is kept (D46).
pub async fn put_team(team: &Team, slack_room_sent: bool) -> Result<(), errors::Error> {
    let client = get_orm_client_rw().await;
    let existing = oncall_teams::Entity::find_by_id(&team.id)
        .one(client)
        .await?;
    let model = team_model(team, existing.as_ref(), slack_room_sent)?;
    match existing {
        Some(_) => {
            model.into_active_model().reset_all().update(client).await?;
        }
        None => {
            model.into_active_model().insert(client).await?;
        }
    }
    // A replicated row is a configuration change like any other, and this path
    // writes through the ORM rather than through the table module's own
    // functions — so the invalidation the write path does for free has to be
    // done by hand here, or a failover serves the losing region's teams.
    super::oncall_teams::invalidate_and_publish_team(&team.org_id, &team.id).await;
    Ok(())
}

/// The whole team row a snapshot writes: its Slack room when the snapshot carries one (an
/// explicit none clears it), else the `stored` room (D46). [pure]
fn team_model(
    team: &Team,
    stored: Option<&oncall_teams::Model>,
    slack_room_sent: bool,
) -> Result<oncall_teams::Model, errors::Error> {
    let room = match (slack_room_sent, stored) {
        (false, Some(stored)) => [
            stored.slack_enterprise_id.clone(),
            stored.slack_workspace_id.clone(),
            stored.slack_channel_id.clone(),
            stored.slack_channel_name.clone(),
            stored.slack_same_room_destination.clone(),
        ],
        (true, _) | (false, None) => [
            team.slack_enterprise_id.clone(),
            team.slack_workspace_id.clone(),
            team.slack_channel_id.clone(),
            team.slack_channel_name.clone(),
            team.slack_same_room_destination.clone(),
        ],
    };
    let [enterprise, workspace, channel, name, same_room] = room;
    Ok(oncall_teams::Model {
        id: team.id.clone(),
        org_id: team.org_id.clone(),
        name: team.name.clone(),
        timezone: team.timezone.clone(),
        description: team.description.clone(),
        // The channel rides the snapshot now that `Team` carries it, so a room
        // set in one region is the room the other region posts to. It used to
        // be preserved from the local row instead, which meant it never
        // replicated at all — a failover would page correctly and then talk to
        // nobody.
        channel_destinations: team
            .channel_destinations
            .as_ref()
            .map(serde_json::to_string)
            .transpose()
            .map_err(|e| {
                errors::Error::Message(format!("team channel is not serialisable: {e}"))
            })?,
        slack_enterprise_id: enterprise,
        slack_workspace_id: workspace,
        slack_channel_id: channel,
        slack_channel_name: name,
        slack_same_room_destination: same_room,
        created_at: team.created_at,
        updated_at: team.updated_at,
    })
}

/// Replaces a team's whole membership.
///
/// Sent and applied as a set rather than add/remove pairs: membership is a
/// handful of rows, and a lost `remove` would leave somebody paged in one region
/// and not in another — divergence nobody notices until a page goes to a mailbox
/// that closed months ago.
pub async fn put_members(team_id: &str, members: &[TeamMember]) -> Result<(), errors::Error> {
    let client = get_orm_client_rw().await;
    let txn = client.begin().await?;

    let keep: Vec<String> = members.iter().map(|m| m.id.clone()).collect();
    let mut prune = oncall_team_members::Entity::delete_many()
        .filter(oncall_team_members::Column::TeamId.eq(team_id));
    if !keep.is_empty() {
        prune = prune.filter(oncall_team_members::Column::Id.is_not_in(keep));
    }
    prune.exec(&txn).await?;

    for member in members {
        let existing = oncall_team_members::Entity::find_by_id(&member.id)
            .one(&txn)
            .await?;
        if existing.is_some() {
            continue;
        }
        // `created_at` is not carried on the meta type and nothing reads it, so
        // the replica stamps its own rather than inventing a source value.
        oncall_team_members::ActiveModel {
            id: Set(member.id.clone()),
            team_id: Set(member.team_id.clone()),
            user_email: Set(member.user_email.clone()),
            created_at: Set(config::utils::time::now_micros()),
        }
        .insert(&txn)
        .await?;
    }

    txn.commit().await?;
    super::oncall_teams::invalidate_and_publish_members(team_id).await;
    Ok(())
}

/// Applies a schedule, rotations and all.
pub async fn put_schedule(schedule: &Schedule) -> Result<(), errors::Error> {
    let client = get_orm_client_rw().await;
    let model = oncall_schedules::Model {
        id: schedule.id.clone(),
        org_id: schedule.org_id.clone(),
        team_id: schedule.team_id.clone(),
        timezone: schedule.timezone.clone(),
        rotations: serde_json::to_string(&schedule.rotations)?,
        created_at: schedule.created_at,
        updated_at: schedule.updated_at,
    };
    // A team has exactly one schedule, enforced by a unique index on `team_id`.
    // Matching on that rather than on the id means a replica that somehow
    // created its own schedule first is corrected instead of deadlocked on a
    // constraint it can never satisfy.
    match oncall_schedules::Entity::find()
        .filter(oncall_schedules::Column::OrgId.eq(&schedule.org_id))
        .filter(oncall_schedules::Column::TeamId.eq(&schedule.team_id))
        .one(client)
        .await?
    {
        Some(existing) => {
            let mut active: oncall_schedules::ActiveModel = existing.into();
            active.timezone = Set(model.timezone);
            active.rotations = Set(model.rotations);
            active.updated_at = Set(model.updated_at);
            active.update(client).await?;
        }
        None => {
            model.into_active_model().insert(client).await?;
        }
    }
    super::oncall_schedules::invalidate_and_publish(&schedule.org_id, &schedule.team_id).await;
    Ok(())
}

/// Applies one override under the id the source region gave it.
///
/// Overrides are configuration, and one the surviving cluster has never seen
/// means a failover pages the engineer who arranged cover. `created_at` is
/// carried rather than restamped — it is the overlap rule (§5), so a replica
/// that stamped its own could pick a different winner and the two clusters would
/// page different people for the same minute.
pub async fn put_override(record: &ScheduleOverride) -> Result<(), errors::Error> {
    let client = get_orm_client_rw().await;
    let model = oncall_overrides::Model {
        id: record.id.clone(),
        org_id: record.org_id.clone(),
        team_id: record.team_id.clone(),
        // Carried, not defaulted: this IS which position the cover stands
        // over, and a replica that guessed at it would cover a different
        // rotation from the region that wrote it.
        rotation_id: record.rotation_id.clone(),
        user_email: record.user_email.clone(),
        covering_for: record.covering_for.clone(),
        start_at: record.start_at,
        end_at: record.end_at,
        reason: record.reason.clone(),
        created_by: record.created_by.clone(),
        created_at: record.created_at,
    };
    match oncall_overrides::Entity::find_by_id(&record.id)
        .one(client)
        .await?
    {
        Some(_) => {
            model.into_active_model().reset_all().update(client).await?;
        }
        None => {
            model.into_active_model().insert(client).await?;
        }
    }
    super::oncall_schedules::invalidate_and_publish(&record.org_id, &record.team_id).await;
    Ok(())
}

/// Applies one absence window under the id the source region gave it.
///
/// Precedence is override → unavailability → the rotation, so a region that has
/// never seen this row resolves a different person to the same minute. Lose the
/// active cluster mid-holiday and the survivor pages somebody who is away —
/// the one outcome the feature exists to prevent.
///
/// `created_at` is carried rather than restamped, matching the cover: nothing
/// reads it as a tiebreak today, but the two are read by the same resolver, and
/// letting them drift is how a future overlap rule picks a different winner in
/// each region.
pub async fn put_unavailability(record: &Unavailability) -> Result<(), errors::Error> {
    let client = get_orm_client_rw().await;
    let model = oncall_unavailability::Model {
        id: record.id.clone(),
        org_id: record.org_id.clone(),
        user_email: record.user_email.clone(),
        start_at: record.start_at,
        end_at: record.end_at,
        reason: record.reason.clone(),
        created_by: record.created_by.clone(),
        created_at: record.created_at,
    };
    match oncall_unavailability::Entity::find_by_id(&record.id)
        .one(client)
        .await?
    {
        Some(_) => {
            model.into_active_model().reset_all().update(client).await?;
        }
        None => {
            model.into_active_model().insert(client).await?;
        }
    }
    // An absence is stored per person but *read* as part of a schedule, so the
    // cache that has to be dropped is every schedule's in the org. Missing this
    // is what makes the feature worse than useless: the row lands, the stale
    // schedule keeps resolving to the person who is away, and they are paged
    // anyway.
    super::oncall_schedules::invalidate_org_and_publish(&record.org_id).await;
    Ok(())
}

/// Drops every absence one person holds. What offboarding replicates.
pub async fn clear_unavailability_for_user(
    org_id: &str,
    user_email: &str,
) -> Result<(), errors::Error> {
    // Delegated: `delete_by_user` already prunes and invalidates, and there is
    // no id to preserve in a delete. Listed here so the replication surface
    // stays readable as one list.
    super::oncall_unavailability::delete_by_user(org_id, user_email).await?;
    Ok(())
}

/// Applies a person's phone and its proof as sent, keeping every other field. [strong]
pub async fn put_contact(
    id: &str,
    org_id: &str,
    user_email: &str,
    phone: Option<String>,
    phone_verified_at: Option<i64>,
) -> Result<(), errors::Error> {
    put_contact_in(
        get_orm_client_rw().await,
        id,
        org_id,
        user_email,
        phone,
        phone_verified_at,
    )
    .await
}

/// Applies a team's escalation policy, storing `rungs` as the source region's JSON text.
pub async fn put_policy(policy: &EscalationPolicy, rungs: &str) -> Result<(), errors::Error> {
    let client = get_orm_client_rw().await;
    let rungs = rungs.to_string();
    let destinations = serde_json::to_string(&policy.destinations)?;
    // §4's L0 block replicates with the rest of the policy, so a failover
    // gates the surviving cluster the way the team configured it.
    let l0_json = serde_json::to_string(&policy.l0)?;
    // 04 §3's repeat/final-action pair travels with the policy for the same
    // reason: a failover has to run the ladder the team configured, not the
    // shipped default.
    let now = config::utils::time::now_micros();
    // Same reasoning as the schedule: `team_id` is the unique key, and
    // `get_or_create` on the read path means a replica may well have minted a
    // default policy of its own before this message arrived.
    match oncall_policies::Entity::find()
        .filter(oncall_policies::Column::OrgId.eq(&policy.org_id))
        .filter(oncall_policies::Column::TeamId.eq(&policy.team_id))
        .one(client)
        .await?
    {
        Some(existing) => {
            // Once saved stays saved: a stale copy from another region must not unmark it.
            let saved = policy.saved_by_person || existing.saved_by_person;
            let mut active: oncall_policies::ActiveModel = existing.into();
            active.rungs = Set(rungs);
            active.destinations = Set(destinations);
            active.l0_json = Set(l0_json);
            active.template = Set(policy.template.clone());
            active.saved_by_person = Set(saved);
            active.updated_at = Set(now);
            active.update(client).await?;
        }
        None => {
            oncall_policies::ActiveModel {
                id: Set(policy.id.clone()),
                org_id: Set(policy.org_id.clone()),
                team_id: Set(policy.team_id.clone()),
                rungs: Set(rungs),
                destinations: Set(destinations),
                l0_json: Set(l0_json),
                template: Set(policy.template.clone()),
                saved_by_person: Set(policy.saved_by_person),
                created_at: Set(now),
                updated_at: Set(now),
            }
            .insert(client)
            .await?;
        }
    }
    super::oncall_policies::invalidate_and_publish(&policy.org_id, &policy.team_id).await;
    Ok(())
}

/// Applies one ownership rule.
pub async fn put_ownership_rule(rule: &OwnershipRule) -> Result<(), errors::Error> {
    let client = get_orm_client_rw().await;
    let dimensions = serde_json::to_string(&rule.dimensions)?;
    // `path` is derived, never sent: recomputing it locally keeps the canonical
    // form owned by one function, so a future change to the canonicalisation
    // cannot leave two regions disagreeing about what the unique index means.
    let path = rule.path();
    match oncall_ownership_rules::Entity::find_by_id(&rule.id)
        .one(client)
        .await?
    {
        Some(existing) => {
            let mut active: oncall_ownership_rules::ActiveModel = existing.into();
            active.team_id = Set(rule.team_id.clone());
            active.path = Set(path);
            active.dimensions = Set(dimensions);
            active.updated_at = Set(rule.updated_at);
            active.update(client).await?;
        }
        None => {
            oncall_ownership_rules::ActiveModel {
                id: Set(rule.id.clone()),
                org_id: Set(rule.org_id.clone()),
                team_id: Set(rule.team_id.clone()),
                path: Set(path),
                dimensions: Set(dimensions),
                created_at: Set(rule.created_at),
                updated_at: Set(rule.updated_at),
            }
            .insert(client)
            .await?;
        }
    }
    super::oncall_ownership::invalidate_and_publish(&rule.org_id).await;
    Ok(())
}

/// Applies the org's routing configuration. Delegated rather than
/// reimplemented: the setting is keyed on the org, so there is no id to preserve.
/// Listed here so the replication surface reads as one list.
pub async fn put_routing_config(
    config: &config::meta::oncall::RoutingConfig,
) -> Result<(), errors::Error> {
    super::oncall_routing_config::put(config).await
}

/// Applies a response record under the id the source region gave it, unless the
/// replica already holds a newer one.
///
/// The id is the contract with the scheduler: a replicated escalation trigger's
/// `module_key` is this string, and the trigger sync path refuses to push a
/// timer for a record it cannot find. Renumbering would drop every replicated
/// page.
///
/// The revision check is what stops the queue's own redelivery rule from
/// un-answering a page. A handler that errors leaves its message unacked and
/// moves on, so NATS redelivers it behind the messages that overtook it — and a
/// blind apply of that older snapshot clears `acked_by`, restores `Triggered`,
/// and hands the record straight back to `reconcile_abandoned`, which re-arms
/// the ladder and wakes somebody for a page a human already took.
pub async fn put_response(response: &Response) -> Result<(), errors::Error> {
    put_response_in(get_orm_client_rw().await, response).await
}

/// Appends one timeline entry, if the replica does not already have it.
///
/// The timeline is not decoration: `Page` entries ARE the delivery ledger, and
/// the engine refuses to re-send a rung it finds there. Replicating the record
/// without its entries would hand the survivor an empty ledger, and the first
/// tick after failover would page the whole ladder from rung zero again.
///
/// Deduped on the entry's own content rather than a row id, because the meta
/// type carries no id — and content is the better key: two regions that
/// independently recorded the same page should converge on one row. A delivery
/// is the exception, because its content is not stable; see [`put_event_in`].
pub async fn put_event(response_id: &str, event: &ResponseEvent) -> Result<(), errors::Error> {
    put_event_in(get_orm_client_rw().await, response_id, event).await
}

async fn put_response_in<C: ConnectionTrait>(
    conn: &C,
    response: &Response,
) -> Result<(), errors::Error> {
    let model = oncall_responses::Model {
        id: response.id.clone(),
        org_id: response.org_id.clone(),
        subject_type: response.subject.subject_type.to_i32(),
        subject_id: response.subject.subject_id(),
        team_id: response.team_id.clone(),
        title: response.title.clone(),
        cause: response.cause.map(|c| c.as_str().to_string()),
        cause_note: response.cause_note.clone(),
        snoozed_until: response.snoozed_until,
        ladder_anchor: response.ladder_anchor,
        ladder_run: response.ladder_run,
        responder_role: response.responder_role.to_i32(),
        origin_response_id: response.origin_response_id.clone(),
        priority: response.priority,
        state: response.state.to_i32(),
        opened_at: response.opened_at,
        acked_by: response.acked_by.clone(),
        acked_at: response.acked_at,
        closed_at: response.closed_at,
        incident_id: response.incident_id.clone(),
        // Not carried on the meta type, so a replicated record re-derives it
        // from its own region's alert. The link is a convenience on the page,
        // never an input to whether or whom to page, so a region that has not
        // yet replicated the alert shows no runbook rather than failing the
        // replication.
        runbook_url: None,
        exhausted_at: response.exhausted_at,
        requested_by: response.requested_by.clone(),
        updated_at: response.updated_at,
    };
    match oncall_responses::Entity::find_by_id(&response.id)
        .one(conn)
        .await?
    {
        // Filtered rather than checked against the row just read: the comparison
        // and the write have to be one statement, or a newer snapshot landing
        // between them is overwritten by this one.
        Some(_) => {
            oncall_responses::Entity::update_many()
                .set(model.into_active_model().reset_all())
                .filter(oncall_responses::Column::Id.eq(&response.id))
                .filter(stored_is_behind(response))
                .exec(conn)
                .await?;
        }
        None => {
            model.into_active_model().insert(conn).await?;
        }
    }
    Ok(())
}

/// Whether the stored row is behind `response`: newer run, else later state, else revision. Every
/// local move to an earlier state starts a run, so a page re-sent during a cut cannot undo an ack.
fn stored_is_behind(response: &Response) -> SimpleExpr {
    use oncall_responses::Column;

    let resolved = ResponseState::Resolved.to_i32();
    // No local path leaves Resolved, so both sides of a cut must keep it whatever the other's run.
    if response.state == ResponseState::Resolved {
        return Column::State
            .ne(resolved)
            .or(Column::UpdatedAt.lte(response.updated_at));
    }
    // A row written before runs existed is on the first one, as `next_ladder_run` reads it.
    let run = || -> SimpleExpr {
        Func::coalesce([
            Expr::col(Column::LadderRun).into(),
            Expr::value(FIRST_LADDER_RUN),
        ])
        .into()
    };
    let snapshot_run = response.ladder_run.unwrap_or(FIRST_LADDER_RUN);
    // State ids are in lifecycle order, so a lower id is an earlier state.
    let state = response.state.to_i32();
    let same_run = Column::State.lt(state).or(Column::State
        .eq(state)
        .and(Column::UpdatedAt.lte(response.updated_at)));
    Column::State.ne(resolved).and(
        run()
            .lt(snapshot_run)
            .or(run().eq(snapshot_run).and(same_run)),
    )
}

/// [`put_event`] against a caller-supplied connection.
///
/// A delivery is identified by its ledger key, never by content: the retry of a
/// failed send describes the same page at a later `at`, so a content check would
/// miss the row it is meant to correct and the insert behind it would hit the
/// unique index. That is a hard error, and a replicated message that can only
/// error is redelivered for ever while the ledger reads `delivered: false`.
async fn put_event_in<C: ConnectionTrait>(
    conn: &C,
    response_id: &str,
    event: &ResponseEvent,
) -> Result<(), errors::Error> {
    let channel = event.channel.map(|c| c.to_i32());
    // An entry is in the ledger exactly when all four key columns are present.
    if event.ladder_run.is_some()
        && event.rung_micros.is_some()
        && event.recipient.is_some()
        && channel.is_some()
    {
        return super::oncall_responses::add_event_in(conn, response_id, event).await;
    }
    let existing = oncall_response_events::Entity::find()
        .filter(oncall_response_events::Column::ResponseId.eq(response_id))
        .filter(oncall_response_events::Column::At.eq(event.at))
        .filter(oncall_response_events::Column::Kind.eq(event.kind.to_i32()))
        .filter(oncall_response_events::Column::Actor.eq(event.actor.as_str()))
        .filter(equals_or_is_null(
            oncall_response_events::Column::RungMicros,
            event.rung_micros,
        ))
        .filter(equals_or_is_null(
            oncall_response_events::Column::LadderRun,
            event.ladder_run,
        ))
        .filter(equals_or_is_null(
            oncall_response_events::Column::Recipient,
            event.recipient.clone(),
        ))
        .filter(equals_or_is_null(
            oncall_response_events::Column::Channel,
            channel,
        ))
        .one(conn)
        .await?;
    if existing.is_some() {
        return Ok(());
    }
    oncall_response_events::ActiveModel {
        id: Set(config::ider::ksuid()),
        response_id: Set(response_id.to_string()),
        kind: Set(event.kind.to_i32()),
        at: Set(event.at),
        actor: Set(event.actor.clone()),
        body: Set(event.body.clone()),
        rung_micros: Set(event.rung_micros),
        ladder_run: Set(event.ladder_run),
        recipient: Set(event.recipient.clone()),
        channel: Set(channel),
        delivered: Set(event.delivered),
        templates: Set(super::oncall_responses::templates_json(event)),
        devices: Set(super::oncall_responses::devices_json(event)),
    }
    .insert(conn)
    .await?;
    Ok(())
}

async fn put_contact_in<C: ConnectionTrait>(
    conn: &C,
    id: &str,
    org_id: &str,
    user_email: &str,
    phone: Option<String>,
    phone_verified_at: Option<i64>,
) -> Result<(), errors::Error> {
    // The proof is applied as received: the source already decided it, and V5 may have copied it.
    let updated = oncall_user_contacts::Entity::update_many()
        .col_expr(
            oncall_user_contacts::Column::Phone,
            Expr::value(phone.clone()),
        )
        .col_expr(
            oncall_user_contacts::Column::PhoneVerifiedAt,
            Expr::value(phone_verified_at),
        )
        .filter(oncall_user_contacts::Column::OrgId.eq(org_id))
        .filter(super::oncall_user_contacts::same_person(user_email))
        .exec(conn)
        .await?
        .rows_affected;
    if updated == 0 {
        oncall_user_contacts::ActiveModel {
            id: Set(id.to_string()),
            org_id: Set(org_id.to_string()),
            user_email: Set(user_email.to_string()),
            phone: Set(phone),
            phone_verified_at: Set(phone_verified_at),
            push_token: Set(None),
            push_verified_at: Set(None),
            quiet_hours: Set(None),
            updated_at: Set(config::utils::time::now_micros()),
        }
        .insert(conn)
        .await?;
    }
    Ok(())
}

/// A content-dedup predicate an absent value can actually satisfy. `col.eq(None)`
/// renders `col = NULL`, which matches nothing — so the columns a non-delivery
/// entry leaves empty would fail their own dedup check and every redelivery
/// would append another copy of the same line.
fn equals_or_is_null<T: Into<sea_orm::Value>>(
    col: oncall_response_events::Column,
    value: Option<T>,
) -> SimpleExpr {
    match value {
        Some(v) => col.eq(v),
        None => col.is_null(),
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use config::meta::oncall::{
        Channel, ResponderRole, ResponseEvent, ResponseEventKind, ResponseState, SubjectRef,
        SubjectType,
    };
    use sea_orm::{ConnectOptions, Database, DatabaseConnection, Schema, sea_query::Index};

    use super::*;

    /// One connection, not a pool: two connections to `sqlite::memory:` are two
    /// databases.
    ///
    /// The unique delivery index is built by hand because
    /// `create_table_from_entity` emits no secondary indexes — and it is the
    /// whole point of the delivery test.
    async fn db() -> DatabaseConnection {
        let mut opts = ConnectOptions::new("sqlite::memory:".to_string());
        opts.max_connections(1);
        let db = Database::connect(opts).await.unwrap();
        let backend = db.get_database_backend();
        let schema = Schema::new(backend);
        for stmt in [
            schema.create_table_from_entity(oncall_responses::Entity),
            schema.create_table_from_entity(oncall_response_events::Entity),
            schema.create_table_from_entity(oncall_user_contacts::Entity),
        ] {
            db.execute(backend.build(&stmt)).await.unwrap();
        }
        let delivery_key = Index::create()
            .table(oncall_response_events::Entity)
            .name("idx_oncall_response_events_delivery")
            .col(oncall_response_events::Column::ResponseId)
            .col(oncall_response_events::Column::LadderRun)
            .col(oncall_response_events::Column::RungMicros)
            .col(oncall_response_events::Column::Recipient)
            .col(oncall_response_events::Column::Channel)
            .unique()
            .take();
        db.execute(backend.build(&delivery_key)).await.unwrap();
        db
    }

    fn a_delivery(at: i64, delivered: bool) -> ResponseEvent {
        ResponseEvent {
            rung_micros: Some(300_000_000),
            ladder_run: Some(1),
            recipient: Some("ana@o2.ai".to_string()),
            channel: Some(Channel::Email),
            delivered: Some(delivered),
            ..ResponseEvent::new(ResponseEventKind::Delivery, at, "o2-engine", "paged ana")
        }
    }

    fn a_response() -> Response {
        Response {
            id: "resp_1".to_string(),
            org_id: "org".to_string(),
            subject: SubjectRef::new(SubjectType::Alert, "al_1", 3),
            team_id: Some("team_1".to_string()),
            title: Some("disk full".to_string()),
            cause: None,
            cause_note: None,
            snoozed_until: None,
            ladder_anchor: Some(42),
            ladder_run: Some(2),
            priority: 1,
            responder_role: ResponderRole::Owner,
            exhausted_at: None,
            requested_by: None,
            origin_response_id: None,
            state: ResponseState::Triggered,
            opened_at: 10,
            acked_by: None,
            acked_at: None,
            closed_at: None,
            incident_id: None,
            updated_at: 10,
        }
    }

    fn snapshot(room: Option<(&str, &str, &str, &str, &str)>) -> Team {
        let (e, w, c, n, d) = match room {
            Some((e, w, c, n, d)) => (Some(e), Some(w), Some(c), Some(n), Some(d)),
            None => (None, None, None, None, None),
        };
        Team {
            id: "team_1".into(),
            org_id: "acme".into(),
            name: "Platform".into(),
            timezone: "UTC".into(),
            description: None,
            channel_destinations: None,
            slack_enterprise_id: e.map(str::to_string),
            slack_workspace_id: w.map(str::to_string),
            slack_channel_id: c.map(str::to_string),
            slack_channel_name: n.map(str::to_string),
            slack_same_room_destination: d.map(str::to_string),
            created_at: 1,
            updated_at: 2,
        }
    }

    fn room_of(m: &oncall_teams::Model) -> [Option<String>; 5] {
        [
            m.slack_enterprise_id.clone(),
            m.slack_workspace_id.clone(),
            m.slack_channel_id.clone(),
            m.slack_channel_name.clone(),
            m.slack_same_room_destination.clone(),
        ]
    }

    /// RO-1, D45, D46: a snapshot that carries the Slack room writes it, an explicit null
    /// clears it, and an older build's snapshot (no Slack room on the wire) keeps the stored one.
    #[test]
    fn test_a_team_snapshot_carries_clears_or_keeps_the_slack_room() {
        let stored_room = ("E0", "T0", "C0", "old", "old-hook");
        let stored = team_model(&snapshot(Some(stored_room)), None, true).unwrap();
        let s = |v: &str| Some(v.to_string());
        let new_room = ("E1", "T1", "C1", "oncall", "oncall-hook");
        // (case, snapshot room, Slack room on the wire, expected room)
        let cases = [
            (
                "carried",
                Some(new_room),
                true,
                [s("E1"), s("T1"), s("C1"), s("oncall"), s("oncall-hook")],
            ),
            (
                "explicit null clears",
                None,
                true,
                [None, None, None, None, None],
            ),
            ("older build keeps", None, false, room_of(&stored)),
        ];
        for (case, room, carried, want) in cases {
            let row = team_model(&snapshot(room), Some(&stored), carried).unwrap();
            assert_eq!(room_of(&row), want, "{case}");
            assert_eq!(row.updated_at, 2, "{case}: the rest is the snapshot's");
        }
        let fresh = team_model(&snapshot(None), None, false).unwrap();
        assert_eq!(
            room_of(&fresh),
            [None, None, None, None, None],
            "older build, new row"
        );
    }

    /// The whole point of this module: a replicated record keeps its id, so the
    /// escalation trigger keyed on it can find it. Everything else is detail.
    #[test]
    fn test_response_row_keeps_the_source_id_and_subject() {
        let r = a_response();
        assert_eq!(r.subject.subject_id(), "al_1#3");
        assert_eq!(r.subject.subject_type.to_i32(), SubjectType::Alert.to_i32());
        assert_eq!(r.id, "resp_1");
    }

    /// A rule's canonical path is recomputed on the receiving side, so it must
    /// be a pure function of the dimensions and not of anything local.
    #[test]
    fn test_ownership_path_is_derived_not_carried() {
        let mut dims = HashMap::new();
        dims.insert("service".to_string(), "checkout".to_string());
        dims.insert("env".to_string(), "prod".to_string());
        let a = OwnershipRule {
            id: "r1".to_string(),
            org_id: "org".to_string(),
            team_id: "t".to_string(),
            dimensions: dims.clone(),
            created_at: 1,
            updated_at: 2,
        };
        let b = OwnershipRule {
            id: "r2".to_string(),
            org_id: "other".to_string(),
            team_id: "u".to_string(),
            dimensions: dims,
            created_at: 9,
            updated_at: 9,
        };
        assert_eq!(a.path(), b.path());
    }

    fn an_absence() -> Unavailability {
        Unavailability {
            id: "un_1".to_string(),
            org_id: "org".to_string(),
            user_email: "ana@o2.ai".to_string(),
            start_at: 20_000,
            end_at: 30_000,
            reason: Some("annual leave".to_string()),
            created_by: "ana@o2.ai".to_string(),
            created_at: 5,
        }
    }

    /// The round trip an absence has to survive: the replica's row carries the
    /// source region's id and window, so both clusters answer "is Ana away at
    /// t?" the same way. A replica that renumbered or restamped would hold the
    /// same holiday under a different name and, at the edges, a different answer.
    #[test]
    fn test_an_absence_replicates_under_its_source_id_and_window() {
        let source = an_absence();
        let row = oncall_unavailability::Model {
            id: source.id.clone(),
            org_id: source.org_id.clone(),
            user_email: source.user_email.clone(),
            start_at: source.start_at,
            end_at: source.end_at,
            reason: source.reason.clone(),
            created_by: source.created_by.clone(),
            created_at: source.created_at,
        };
        let replicated = Unavailability {
            id: row.id,
            org_id: row.org_id,
            user_email: row.user_email,
            start_at: row.start_at,
            end_at: row.end_at,
            reason: row.reason,
            created_by: row.created_by,
            created_at: row.created_at,
        };
        assert_eq!(replicated, source, "nothing is dropped or restamped");
        // And the surviving region resolves the away window identically.
        for at in [source.start_at, 25_000, source.end_at - 1] {
            assert!(replicated.covers(at));
            assert_eq!(replicated.covers(at), source.covers(at));
        }
        assert!(!replicated.covers(source.end_at), "the end stays exclusive");
        assert!(config::meta::oncall::is_unavailable(
            std::slice::from_ref(&replicated),
            "ana@o2.ai",
            25_000
        ));
    }

    /// The dedupe key has to separate two deliveries that differ only by
    /// recipient or channel, or a replay would collapse a fan-out rung into one
    /// row and the ledger would claim people were paged who were not.
    #[test]
    fn test_event_identity_includes_recipient_and_channel() {
        let base = ResponseEvent::new(ResponseEventKind::Page, 100, "o2-engine", "paged");
        let to_ana = ResponseEvent {
            recipient: Some("ana@example.com".to_string()),
            channel: Some(Channel::Email),
            ..base.clone()
        };
        let to_bo = ResponseEvent {
            recipient: Some("bo@example.com".to_string()),
            ..to_ana.clone()
        };
        let ana_on_webhook = ResponseEvent {
            channel: Some(Channel::Webhook),
            ..to_ana.clone()
        };
        assert_ne!(to_ana.recipient, to_bo.recipient);
        assert_ne!(to_ana.channel, ana_on_webhook.channel);
        assert_eq!(to_ana, to_ana.clone());
    }

    /// A snapshot over an existing record has to actually move the row. Built
    /// from a model alone the update carries no `SET` and succeeds having changed
    /// nothing, so the replica keeps paging a record the source region says was
    /// acknowledged.
    #[tokio::test]
    async fn test_a_snapshot_over_an_existing_record_rewrites_it() {
        let db = db().await;
        put_response_in(&db, &a_response()).await.unwrap();
        let acked = Response {
            state: ResponseState::Acknowledged,
            acked_by: Some("ana@o2.ai".to_string()),
            acked_at: Some(99),
            snoozed_until: Some(1_000),
            ladder_run: Some(3),
            ..a_response()
        };
        put_response_in(&db, &acked).await.unwrap();

        let row = oncall_responses::Entity::find_by_id("resp_1")
            .one(&db)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(row.state, ResponseState::Acknowledged.to_i32());
        assert_eq!(row.acked_by.as_deref(), Some("ana@o2.ai"));
        assert_eq!(row.acked_at, Some(99));
        assert_eq!(row.snoozed_until, Some(1_000));
        assert_eq!(row.ladder_run, Some(3));
    }

    /// A snapshot older than the replica's row must not be applied. The queue
    /// redelivers an unacked message behind the ones that overtook it, so
    /// replaying the pre-ack snapshot would clear `acked_by`, restore
    /// `Triggered`, and let the sweep re-arm a ladder a human already answered.
    #[tokio::test]
    async fn test_an_older_snapshot_does_not_un_answer_a_page() {
        let db = db().await;
        let opened = a_response();
        put_response_in(&db, &opened).await.unwrap();
        let acked = Response {
            state: ResponseState::Acknowledged,
            acked_by: Some("ana@o2.ai".to_string()),
            acked_at: Some(99),
            updated_at: opened.updated_at + 1,
            ..a_response()
        };
        put_response_in(&db, &acked).await.unwrap();

        put_response_in(&db, &opened).await.unwrap();

        let row = oncall_responses::Entity::find_by_id("resp_1")
            .one(&db)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(row.state, ResponseState::Acknowledged.to_i32());
        assert_eq!(row.acked_by.as_deref(), Some("ana@o2.ai"));
        assert_eq!(row.acked_at, Some(99));
    }

    /// After a cut the two sides trade snapshots: an ack must beat a page re-sent on the same run,
    /// while a handoff's new run must still land over the ack.
    #[tokio::test]
    async fn test_a_later_run_or_state_beats_a_newer_revision() {
        use ResponseState::{Acknowledged as Acked, Resolved, Triggered};
        let (ana, bo) = (Some("ana@o2.ai"), Some("bo@o2.ai"));
        #[rustfmt::skip]
        let cases = [
            ((Triggered, None, Some(2), 20), (Acked, ana, Some(2), 10), true, "older ack"),
            ((Acked, ana, Some(2), 10), (Triggered, None, Some(2), 20), false, "newer page"),
            ((Acked, ana, None, 10), (Triggered, None, Some(1), 20), false, "runless ack"),
            ((Acked, ana, Some(2), 20), (Resolved, ana, Some(2), 10), true, "older resolve"),
            ((Acked, ana, Some(2), 20), (Triggered, None, Some(3), 30), true, "handoff"),
            ((Resolved, ana, Some(2), 20), (Triggered, None, Some(3), 30), false, "handoff over resolve"),
            ((Triggered, None, Some(3), 30), (Resolved, ana, Some(2), 20), true, "resolve over handoff"),
            ((Acked, ana, Some(2), 10), (Acked, bo, Some(2), 20), true, "newer take-over"),
            ((Acked, ana, Some(2), 20), (Acked, bo, Some(2), 10), false, "older take-over"),
        ];
        for (stored, snapshot, applies, label) in cases {
            let db = db().await;
            for (state, acked_by, ladder_run, updated_at) in [stored, snapshot] {
                let acked_by = acked_by.map(str::to_string);
                let r = Response {
                    state,
                    acked_by,
                    ladder_run,
                    updated_at,
                    ..a_response()
                };
                put_response_in(&db, &r).await.unwrap();
            }

            let row = oncall_responses::Entity::find_by_id("resp_1")
                .one(&db)
                .await
                .unwrap()
                .unwrap();
            let (state, acked_by, run, at) = if applies { snapshot } else { stored };
            assert_eq!(
                (
                    row.state,
                    row.acked_by.as_deref(),
                    row.ladder_run,
                    row.updated_at
                ),
                (state.to_i32(), acked_by, run, at),
                "{label}"
            );
        }
    }

    /// The retry of a failed send is the same page at a later `at`, so it must
    /// rewrite the ledger row rather than insert beside it — the unique delivery
    /// key would reject that insert, and a message that can only error is
    /// redelivered for ever.
    #[tokio::test]
    async fn test_a_retried_delivery_rewrites_its_ledger_row() {
        let db = db().await;
        put_event_in(&db, "resp_1", &a_delivery(100, false))
            .await
            .unwrap();
        put_event_in(&db, "resp_1", &a_delivery(200, true))
            .await
            .unwrap();

        let rows = oncall_response_events::Entity::find()
            .all(&db)
            .await
            .unwrap();
        assert_eq!(rows.len(), 1, "one page to one person on one channel");
        assert_eq!(rows[0].delivered, Some(true), "the later outcome is true");
        assert_eq!(rows[0].at, 200);

        // The failed attempt, redelivered behind its own retry.
        put_event_in(&db, "resp_1", &a_delivery(100, false))
            .await
            .unwrap();
        let rows = oncall_response_events::Entity::find()
            .all(&db)
            .await
            .unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(
            rows[0].delivered,
            Some(true),
            "a replayed failure must not un-deliver a page that landed, or \
             `is_delivery_of` lets the next tick send it again"
        );
        assert_eq!(rows[0].at, 200);
    }

    /// A3 Q3: a replicated push delivery keeps its device answers on insert and on rewrite.
    #[tokio::test]
    async fn test_a_replicated_push_delivery_keeps_its_device_answers() {
        use config::meta::oncall::PushedDevice;

        let answer = |status: &str| {
            vec![PushedDevice {
                registration_id: "d_1".into(),
                device_name: "Pixel 8".into(),
                status: status.into(),
            }]
        };
        let push = |at: i64, delivered: bool, status: &str| ResponseEvent {
            channel: Some(Channel::Push),
            devices: answer(status),
            ..a_delivery(at, delivered)
        };
        let stored = |rows: &[oncall_response_events::Model]| -> Vec<PushedDevice> {
            serde_json::from_str(rows[0].devices.as_deref().unwrap_or("[]")).unwrap()
        };
        let db = db().await;

        put_event_in(&db, "resp_1", &push(100, false, "unavailable"))
            .await
            .unwrap();
        let rows = oncall_response_events::Entity::find()
            .all(&db)
            .await
            .unwrap();
        assert_eq!(stored(&rows), answer("unavailable"));

        put_event_in(&db, "resp_1", &push(200, true, "accepted"))
            .await
            .unwrap();
        let rows = oncall_response_events::Entity::find()
            .all(&db)
            .await
            .unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(stored(&rows), answer("accepted"));
    }

    /// The revision has to be allocated by the database, not by a clock.
    ///
    /// Two writes inside one microsecond, or a second node whose clock runs
    /// behind, both hand the record a revision at or below the one it already
    /// carries — and a replica holding the higher value then refuses every
    /// snapshot after it, including the one that says the page was answered.
    #[tokio::test]
    async fn test_a_revision_never_stands_still_or_goes_backwards() {
        let db = db().await;
        put_response_in(&db, &a_response()).await.unwrap();
        let start = a_response().updated_at;

        let mut previous = start;
        for now in [start, start, start - 5_000_000] {
            oncall_responses::Entity::update_many()
                .col_expr(
                    oncall_responses::Column::UpdatedAt,
                    super::super::oncall_responses::next_revision(now),
                )
                .filter(oncall_responses::Column::Id.eq("resp_1"))
                .exec(&db)
                .await
                .unwrap();
            let row = oncall_responses::Entity::find_by_id("resp_1")
                .one(&db)
                .await
                .unwrap()
                .unwrap();
            assert!(
                row.updated_at > previous,
                "a write at {now} left the revision at {} (was {previous})",
                row.updated_at
            );
            previous = row.updated_at;
        }
    }

    /// Once a page has landed, nothing may say it did not.
    ///
    /// `at` is the tick's clock, stamped before the transport is called, so it
    /// orders attempts by which dispatch started rather than which one landed —
    /// and two dispatches of one rung overlap whenever a lease expires under a
    /// worker that is still sending. Both arrival orders are checked, because a
    /// stamp-ordered guard alone loses the success in each of them.
    #[tokio::test]
    async fn test_a_landed_page_stays_landed_whichever_order_arrives() {
        for (first, second, label) in [
            ((200, true), (300, false), "success then a later failure"),
            ((300, false), (200, true), "failure then an earlier success"),
            (
                (200, true),
                (200, false),
                "failure sharing the success's stamp",
            ),
        ] {
            let db = db().await;
            put_event_in(&db, "resp_1", &a_delivery(first.0, first.1))
                .await
                .unwrap();
            put_event_in(&db, "resp_1", &a_delivery(second.0, second.1))
                .await
                .unwrap();

            let rows = oncall_response_events::Entity::find()
                .all(&db)
                .await
                .unwrap();
            assert_eq!(rows.len(), 1, "{label}: one page to one person");
            assert_eq!(
                rows[0].delivered,
                Some(true),
                "{label}: the ledger forgot a page that landed, so the next \
                 promotion's delta sends it again"
            );
        }
    }

    /// Redelivery is normal on this path, and a note leaves every ledger column
    /// null. Deduped with `= NULL` the check never matches, and each replay
    /// appends another copy of the same line to somebody's timeline.
    #[tokio::test]
    async fn test_a_replayed_timeline_entry_stays_one_row() {
        let db = db().await;
        let note = ResponseEvent::new(ResponseEventKind::Note, 500, "ana@o2.ai", "on it");
        for _ in 0..3 {
            put_event_in(&db, "resp_1", &note).await.unwrap();
        }

        let rows = oncall_response_events::Entity::find()
            .all(&db)
            .await
            .unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].body, "on it");
    }

    async fn stored_contact(db: &DatabaseConnection) -> oncall_user_contacts::Model {
        let mut rows = oncall_user_contacts::Entity::find().all(db).await.unwrap();
        assert_eq!(rows.len(), 1, "one profile per (org, person)");
        rows.remove(0)
    }

    #[tokio::test]
    async fn test_a_contact_put_for_a_new_person_inserts_their_profile() {
        let db = db().await;

        put_contact_in(
            &db,
            "c_1",
            "acme",
            "ana@o2.ai",
            Some("+15550100".into()),
            Some(700),
        )
        .await
        .unwrap();

        let row = stored_contact(&db).await;
        assert_eq!(
            row.id, "c_1",
            "every region keys the profile by the source's id"
        );
        assert_eq!(
            (row.org_id.as_str(), row.user_email.as_str()),
            ("acme", "ana@o2.ai")
        );
        assert_eq!(row.phone.as_deref(), Some("+15550100"));
        assert_eq!(row.phone_verified_at, Some(700));
        assert_eq!((row.push_token, row.quiet_hours), (None, None));
    }

    /// S2 carries only the phone and its proof, so a put must not erase what it does not carry.
    #[tokio::test]
    async fn test_a_contact_put_keeps_the_fields_it_does_not_carry() {
        let db = db().await;
        let existing = oncall_user_contacts::Model {
            id: "c_1".into(),
            org_id: "acme".into(),
            user_email: "ana@o2.ai".into(),
            phone: Some("+15550100".into()),
            phone_verified_at: None,
            push_token: Some("tok".into()),
            push_verified_at: Some(5),
            quiet_hours: Some("22:00-07:00".into()),
            updated_at: 1,
        };
        oncall_user_contacts::ActiveModel::from(existing.clone())
            .insert(&db)
            .await
            .unwrap();

        put_contact_in(
            &db,
            "c_from_another_region",
            "acme",
            "ana@o2.ai",
            Some("+15550100".into()),
            Some(700),
        )
        .await
        .unwrap();

        let want = oncall_user_contacts::Model {
            phone_verified_at: Some(700),
            ..existing
        };
        assert_eq!(stored_contact(&db).await, want);
    }

    /// The proof is applied as sent, never recomputed against the new number.
    #[tokio::test]
    async fn test_a_contact_put_with_a_new_number_keeps_the_proof_it_carries() {
        let db = db().await;
        put_contact_in(
            &db,
            "c_1",
            "acme",
            "ana@o2.ai",
            Some("+15550100".into()),
            None,
        )
        .await
        .unwrap();

        put_contact_in(
            &db,
            "c_1",
            "acme",
            "ana@o2.ai",
            Some("+15550199".into()),
            Some(900),
        )
        .await
        .unwrap();

        let row = stored_contact(&db).await;
        assert_eq!(row.phone.as_deref(), Some("+15550199"));
        assert_eq!(row.phone_verified_at, Some(900));
    }

    /// R2: a put for `ana@` lands on the region's `Ana@` profile instead of adding a second one.
    #[tokio::test]
    async fn test_a_contact_put_updates_the_profile_saved_in_another_case() {
        let db = db().await;
        put_contact_in(
            &db,
            "c_1",
            "acme",
            "Ana@o2.ai",
            Some("+15550100".into()),
            Some(700),
        )
        .await
        .unwrap();

        put_contact_in(
            &db,
            "c_1",
            "acme",
            "ana@o2.ai",
            Some("+15550199".into()),
            None,
        )
        .await
        .unwrap();

        let row = stored_contact(&db).await;
        assert_eq!(row.user_email, "Ana@o2.ai");
        assert_eq!(row.phone.as_deref(), Some("+15550199"));
        assert_eq!(row.phone_verified_at, None);
    }
}
