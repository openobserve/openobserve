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

//! Response records and their timelines.

use std::{collections::HashSet, future::Future};

use config::{
    ider,
    meta::oncall::{
        Channel, Required, ResolutionCause, ResponderRole, Response, ResponseEvent,
        ResponseEventKind, ResponseState, SnoozeGuard, SubjectRef, SubjectType,
        policy::DELIVERY_CLAIM_EXPIRY_MICROS, response::FIRST_LADDER_RUN,
    },
    utils::time::now_micros,
};
use sea_orm::{
    ActiveModelTrait, ColumnTrait, Condition, ConnectionTrait, DatabaseBackend, EntityTrait,
    FromQueryResult, PaginatorTrait, QueryFilter, QueryOrder, QuerySelect, Select, Set, Statement,
    TransactionTrait,
    sea_query::{Expr, ExprTrait, LockType, Query, SimpleExpr},
};

use super::{
    alert_incidents::{ArchivedIncident, CaseFence, get_locked, relapse_repage},
    entity::{oncall_response_events, oncall_responses},
    incident_events::{self, ReopenEffect},
};
use crate::{
    db::{clock_micros, get_orm_client_rw},
    errors::{self, DbError, Error},
};

tokio::task_local! {
    static DECLARED_INCIDENT_EPISODE: DeclaredIncidentEpisode;
    static TEAM_PAGE_INTENT: TeamPageIntent;
    static SCHEDULED_ONCALL_RESPONSE: String;
    static REVIEWED_CAUSE_RECORD: ReviewedCauseRecord;
}

/// Subject ids per [team_pages_of] query, far below SQLite's and Postgres's bind limits.
const PAGE_SUBJECTS_PER_QUERY: usize = 500;

/// An overwrite requires the prior row in this statement's snapshot so release can restore it.
const CLAIM_DELIVERY_QUERY: &str = r#"WITH prior AS MATERIALIZED (
    SELECT delivered, at, actor, body FROM oncall_response_events
    WHERE response_id = $2 AND ladder_run = $3 AND rung_micros = $4 AND recipient = $5
      AND channel = $6{lock}
)
INSERT INTO oncall_response_events
    (id, response_id, kind, at, actor, body, rung_micros, ladder_run, recipient, channel,
     delivered, templates, claim_token)
SELECT $1, $2, $7, {now}, $8, $9, $4, $3, $5, $6, NULL, NULL, $1
FROM (SELECT 1 AS one) AS claim LEFT JOIN prior ON true WHERE true
ON CONFLICT (response_id, ladder_run, rung_micros, recipient, channel) DO UPDATE SET
    delivered = NULL, at = excluded.at, actor = excluded.actor, body = excluded.body,
    claim_token = excluded.claim_token
WHERE EXISTS (SELECT 1 FROM prior) AND ((oncall_response_events.delivered = false
        AND oncall_response_events.at <= excluded.at - $10)
   OR (oncall_response_events.delivered IS NULL
        AND oncall_response_events.at < excluded.at - $11))
RETURNING at,
    (SELECT CASE WHEN delivered IS NULL THEN 0 ELSE 1 END FROM prior) AS prior,
    (SELECT at FROM prior) AS prior_at,
    (SELECT actor FROM prior) AS prior_actor,
    (SELECT body FROM prior) AS prior_body"#;

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("The on-call page changed. Refresh it before trying again.")]
pub struct ResponseConflict {
    pub response_id: String,
}

#[derive(Debug, thiserror::Error)]
#[error("Incident episode changed before the on-call record opened")]
pub struct DeclaredIncidentEpisodeChanged;

#[derive(Debug, thiserror::Error)]
#[error("The incident team page intent was settled")]
pub struct TeamPageSettled;

struct TeamPageIntent {
    org: String,
    incident: String,
    transition: String,
}

#[derive(Clone)]
struct ReviewedCauseRecord {
    page: Response,
    transition_id: String,
}

#[derive(Clone)]
struct DeclaredIncidentEpisode {
    org_id: String,
    incident_id: String,
    reopen_count: i32,
}

impl DeclaredIncidentEpisode {
    fn covers(
        &self,
        org_id: &str,
        subject: &SubjectRef,
        team_id: Option<&str>,
        role: ResponderRole,
    ) -> bool {
        if self.org_id != org_id || subject.subject_type != SubjectType::Incident {
            return false;
        }
        match role {
            ResponderRole::Owner => {
                subject.source_id == self.incident_id
                    || team_id.is_some_and(|team_id| {
                        subject.source_id == format!("{}:group:{team_id}", self.incident_id)
                    })
            }
            ResponderRole::Impacted => {
                subject
                    .source_id
                    .rsplit_once(":impacted:")
                    .is_some_and(|(origin, team)| {
                        team_id == Some(team)
                            && (origin == self.incident_id
                                || SubjectRef::new(subject.subject_type, origin, subject.firing)
                                    .help_page_incident()
                                    == Some(self.incident_id.as_str()))
                    })
            }
        }
    }
}

enum DeclaredPage<'a> {
    Owner,
    Impacted {
        subject: &'a SubjectRef,
        origin_response_id: Option<&'a str>,
    },
}

struct HandoffEdit<'a> {
    to_team_id: Option<&'a str>,
    expected_holder: Option<&'a str>,
    actor: Option<&'a str>,
    now: i64,
}

struct PageResolution<'a> {
    actor: Option<&'a str>,
    cause: Option<ResolutionCause>,
    note: Option<&'a str>,
}

/// A record read only by the columns that make it a page, so a state this build cannot decode
/// still counts and can still be named.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TeamPage {
    pub id: String,
    pub team_id: Option<String>,
    pub opened_at: i64,
    pub subject_id: String,
}

impl TeamPage {
    /// The paged subject's own id, `subject_id` without its firing suffix.
    pub fn source_id(&self) -> &str {
        self.subject_id
            .rsplit_once('#')
            .map_or(self.subject_id.as_str(), |(source, _)| source)
    }
}

/// A [TeamPage]'s columns, in the order `into_tuple` reads them.
type TeamPageRow = (String, Option<String>, i64, String);

/// One (person, channel) page of one rung: the five columns of the delivery key.
#[derive(Clone, Copy, Debug)]
pub struct DeliveryPair<'a> {
    pub response_id: &'a str,
    pub ladder_run: i32,
    pub rung_micros: i64,
    pub recipient: &'a str,
    pub channel: Channel,
}

/// A restorable outcome timestamp cannot identify a claim owner.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Claim {
    pub arm: ClaimArm,
    pub claim_at: i64,
    token: String,
    prior: Option<PriorDelivery>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct PriorDelivery {
    at: i64,
    actor: String,
    body: String,
}

/// Which arm of the claim statement took the pair (OF-8).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ClaimArm {
    /// No row held the pair.
    Inserted,
    /// The last attempt failed and its retry is due.
    Failed,
    /// A pending claim outlived the expiry with no outcome; its send may have landed.
    Expired,
}

/// The claim statement's returned row.
#[derive(Debug, FromQueryResult)]
struct ClaimRow {
    at: i64,
    /// The row before the claim: null for none, 0 pending, 1 with an outcome.
    prior: Option<i32>,
    prior_at: Option<i64>,
    prior_actor: Option<String>,
    prior_body: Option<String>,
}

fn team_page_columns() -> Select<oncall_responses::Entity> {
    oncall_responses::Entity::find()
        .select_only()
        .column(oncall_responses::Column::Id)
        .column(oncall_responses::Column::TeamId)
        .column(oncall_responses::Column::OpenedAt)
        .column(oncall_responses::Column::SubjectId)
}

fn team_page_of_row((id, team_id, opened_at, subject_id): TeamPageRow) -> TeamPage {
    TeamPage {
        id,
        team_id,
        opened_at,
        subject_id,
    }
}

/// The next revision for a record, computed by the database rather than here.
///
/// A wall-clock stamp assigned in Rust is not ordered by commit: a write that
/// prepares one and then waits on the pool can commit behind a later write that
/// took a lower reading, and two nodes whose clocks differ regress it with no
/// concurrency at all. Either way the source row ends up labelled below the
/// replica's high-water mark, and every snapshot after it is refused as stale
/// until something climbs back over — which, for a page somebody has answered,
/// may be never.
///
/// `CASE` rather than `GREATEST`: sqlite has no `GREATEST` and postgres has no
/// two-argument `MAX`.
pub(super) fn next_revision(now: i64) -> SimpleExpr {
    Expr::case(
        Expr::col(oncall_responses::Column::UpdatedAt).gte(now),
        Expr::col(oncall_responses::Column::UpdatedAt).add(1),
    )
    .finally(now)
    .into()
}

/// Applies one record edit, moving the revision a replica orders snapshots by.
///
/// Every mutating path goes through it, or through a `col_expr` that calls
/// [`next_revision`] itself: a write that forgot to move the revision would be
/// refused by the replica as stale, and the two regions would silently disagree
/// about who holds the page.
///
/// Reads the row back rather than returning what was sent, because the revision
/// is computed in SQL — the caller cannot otherwise know the label its snapshot
/// will be published under.
async fn save(
    conn: &impl ConnectionTrait,
    org_id: &str,
    id: &str,
    columns: Vec<(oncall_responses::Column, SimpleExpr)>,
) -> Result<(), errors::Error> {
    let mut query = oncall_responses::Entity::update_many()
        .col_expr(
            oncall_responses::Column::UpdatedAt,
            next_revision(now_micros()),
        )
        .filter(oncall_responses::Column::Id.eq(id))
        .filter(oncall_responses::Column::OrgId.eq(org_id));
    for (column, value) in columns {
        query = query.col_expr(column, value);
    }
    query.exec(conn).await?;
    Ok(())
}

async fn acknowledge_in(
    client: &(impl ConnectionTrait + TransactionTrait),
    org_id: &str,
    id: &str,
    user_email: &str,
    previous_holder: Option<&str>,
) -> Result<Option<Response>, errors::Error> {
    if !CaseFence::checks_ack_effect(org_id) {
        return write_acknowledgement(client, org_id, id, user_email, previous_holder).await;
    }
    let txn = client.begin().await?;
    CaseFence::check_ack_effect_in(&txn, org_id).await?;
    let response = write_acknowledgement(&txn, org_id, id, user_email, previous_holder).await?;
    txn.commit().await?;
    Ok(response)
}

async fn write_acknowledgement(
    client: &impl ConnectionTrait,
    org_id: &str,
    id: &str,
    user_email: &str,
    previous_holder: Option<&str>,
) -> Result<Option<Response>, errors::Error> {
    let now = now_micros();
    let mut query = oncall_responses::Entity::update_many()
        .col_expr(
            oncall_responses::Column::AckedBy,
            Expr::value(user_email.to_string()),
        )
        .col_expr(oncall_responses::Column::AckedAt, Expr::value(now))
        .col_expr(oncall_responses::Column::UpdatedAt, next_revision(now))
        .filter(oncall_responses::Column::Id.eq(id))
        .filter(oncall_responses::Column::OrgId.eq(org_id));
    query = if let Some(previous_holder) = previous_holder {
        query
            .filter(oncall_responses::Column::State.eq(ResponseState::Acknowledged.to_i32()))
            .filter(
                Expr::expr(sea_orm::sea_query::Func::lower(Expr::col(
                    oncall_responses::Column::AckedBy,
                )))
                .eq(previous_holder.to_ascii_lowercase()),
            )
    } else {
        query
            .col_expr(
                oncall_responses::Column::State,
                Expr::value(ResponseState::Acknowledged.to_i32()),
            )
            .filter(oncall_responses::Column::State.is_in(escalating_states()))
    };
    let result = query.exec(client).await?;
    if previous_holder.is_some() && result.rows_affected == 0 {
        return Ok(None);
    }
    // Read back whether we won or lost: after a lost race, "who has it now" is somebody else.
    Ok(oncall_responses::Entity::find_by_id(id)
        .filter(oncall_responses::Column::OrgId.eq(org_id))
        .one(client)
        .await?
        .and_then(to_response))
}

fn to_event(m: oncall_response_events::Model) -> Option<ResponseEvent> {
    Some(ResponseEvent {
        kind: ResponseEventKind::from_i32(m.kind)?,
        at: m.at,
        actor: m.actor,
        body: m.body,
        rung_micros: m.rung_micros,
        ladder_run: m.ladder_run,
        recipient: m.recipient,
        // A channel this build cannot name loses its dedup key, not its existence: one page twice.
        channel: m.channel.and_then(Channel::from_i32),
        delivered: m.delivered,
        // Rows written before the column, or by an old node, have none.
        templates: m
            .templates
            .and_then(|v| serde_json::from_str(&v).ok())
            .unwrap_or_default(),
    })
}

/// The column value for an event's templates; null when there are none.
pub(super) fn templates_json(event: &ResponseEvent) -> Option<String> {
    (!event.templates.is_empty())
        .then(|| serde_json::to_string(&event.templates).ok())
        .flatten()
}

/// Defaulting an unreadable state to `triggered` could re-escalate the page.
pub(super) fn to_response(m: oncall_responses::Model) -> Option<Response> {
    let subject_type = SubjectType::from_i32(m.subject_type)?;
    Some(Response {
        subject: SubjectRef::parse(subject_type, &m.subject_id).ok()?,
        state: ResponseState::from_i32(m.state)?,
        id: m.id,
        org_id: m.org_id,
        team_id: m.team_id,
        title: m.title,
        // An unreadable cause degrades to "no cause recorded" rather than losing the record.
        cause: m.cause.as_deref().and_then(ResolutionCause::from_str_opt),
        cause_note: m.cause_note,
        snoozed_until: m.snoozed_until,
        ladder_anchor: m.ladder_anchor,
        ladder_run: m.ladder_run,
        responder_role: ResponderRole::from_i32(m.responder_role).unwrap_or(ResponderRole::Owner),
        origin_response_id: m.origin_response_id,
        priority: m.priority,
        opened_at: m.opened_at,
        acked_by: m.acked_by,
        acked_at: m.acked_at,
        closed_at: m.closed_at,
        incident_id: m.incident_id,
        exhausted_at: m.exhausted_at,
        updated_at: m.updated_at,
    })
}

/// Scope the existing paging call to one episode without holding a lock across delivery.
pub async fn with_declared_incident_episode<T>(
    org: &str,
    incident_id: &str,
    reopen_count: i32,
    future: impl Future<Output = T>,
) -> T {
    DECLARED_INCIDENT_EPISODE
        .scope(
            DeclaredIncidentEpisode {
                org_id: org.to_string(),
                incident_id: incident_id.to_string(),
                reopen_count,
            },
            future,
        )
        .await
}

pub async fn with_team_page_intent<T>(
    org: &str,
    incident_id: &str,
    reopen_count: i32,
    transition_id: &str,
    future: impl Future<Output = T>,
) -> T {
    TEAM_PAGE_INTENT
        .scope(
            TeamPageIntent {
                org: org.to_owned(),
                incident: incident_id.to_owned(),
                transition: transition_id.to_owned(),
            },
            with_declared_incident_episode(org, incident_id, reopen_count, future),
        )
        .await
}

pub fn has_team_page_intent() -> bool {
    TEAM_PAGE_INTENT.try_with(|_| ()).is_ok()
}

pub fn is_automated_team_page(actor: &str) -> bool {
    actor == "system" || actor.starts_with("workflow:")
}

/// Opens a record for one firing.
///
/// The unique index on `(org_id, subject_type, subject_id)` makes this safe to
/// call from several nodes at once: the second caller gets a constraint
/// violation rather than a duplicate record, and should read the existing one.
pub async fn open(
    org_id: &str,
    subject: &SubjectRef,
    team_id: Option<&str>,
    priority: i32,
    title: Option<&str>,
    role: ResponderRole,
    origin_response_id: Option<&str>,
) -> Result<Response, errors::Error> {
    open_record(
        org_id,
        subject,
        team_id,
        priority,
        title,
        role,
        origin_response_id,
    )
    .await
    .map(|(response, _)| response)
}

/// Reads the record for a firing, or creates it. Returns `(record, created)`.
pub async fn open_or_get(
    org_id: &str,
    subject: &SubjectRef,
    team_id: Option<&str>,
    priority: i32,
    title: Option<&str>,
    role: ResponderRole,
    origin_response_id: Option<&str>,
) -> Result<(Response, bool), errors::Error> {
    if !(has_team_page_intent() && subject.help_page_incident().is_some())
        && let Some(found) = get_by_subject(org_id, subject).await?
    {
        return Ok((found, false));
    }
    match open_record(
        org_id,
        subject,
        team_id,
        priority,
        title,
        role,
        origin_response_id,
    )
    .await
    {
        Ok(result) => Ok(result),
        Err(Error::OtherError(error))
            if error.is::<TeamPageSettled>()
                || (has_team_page_intent() && error.is::<DeclaredIncidentEpisodeChanged>()) =>
        {
            Err(Error::OtherError(error))
        }
        Err(e) => match get_by_subject(org_id, subject).await? {
            Some(found) => Ok((found, false)),
            None => Err(e),
        },
    }
}

pub async fn get(org_id: &str, id: &str) -> Result<Option<Response>, errors::Error> {
    let client = get_orm_client_rw().await;
    Ok(oncall_responses::Entity::find_by_id(id)
        .filter(oncall_responses::Column::OrgId.eq(org_id))
        .one(client)
        .await?
        .and_then(to_response))
}

pub async fn get_by_subject(
    org_id: &str,
    subject: &SubjectRef,
) -> Result<Option<Response>, errors::Error> {
    let client = get_orm_client_rw().await;
    Ok(oncall_responses::Entity::find()
        .filter(oncall_responses::Column::OrgId.eq(org_id))
        .filter(oncall_responses::Column::SubjectType.eq(subject.subject_type.to_i32()))
        .filter(oncall_responses::Column::SubjectId.eq(subject.subject_id()))
        .one(client)
        .await?
        .and_then(to_response))
}

/// How many times this source has fired, so the next firing gets the next
/// number. Counts records, so it survives restarts and needs no counter row.
pub async fn firing_count(
    org_id: &str,
    subject_type: SubjectType,
    source_id: &str,
) -> Result<u64, errors::Error> {
    let client = get_orm_client_rw().await;
    Ok(oncall_responses::Entity::find()
        .filter(oncall_responses::Column::OrgId.eq(org_id))
        .filter(oncall_responses::Column::SubjectType.eq(subject_type.to_i32()))
        .filter(oncall_responses::Column::SubjectId.starts_with(format!("{source_id}#")))
        .count(client)
        .await?)
}

/// What a list read is asking for.
///
/// A struct rather than a growing argument list because these arrived one at a
/// time and will keep doing so. Every one of them was previously answered by
/// fetching the org's whole open list and filtering in the client.
#[derive(Debug, Default, Clone)]
pub struct ResponseFilter<'a> {
    pub team_id: Option<&'a str>,
    /// Include closed records.
    pub include_resolved: bool,
    /// Every firing of one alert (or other subject), regardless of firing
    /// number — the alert drawer's Firings tab.
    pub source_id: Option<&'a str>,
    pub subject_type: Option<SubjectType>,
    /// Restrict to these teams. How an ownership-path filter is expressed: the
    /// path names teams, and the record carries a team.
    pub team_ids: Option<Vec<String>>,
    /// What previous firings turned out to be — the known-causes tab.
    pub cause: Option<ResolutionCause>,
}

/// Records nobody has closed yet: the on-call engineer's home screen.
///
/// Acknowledged is included. It is not escalating, but somebody owns it and
/// still has to close it — dropping it here is how a page gets acknowledged
/// into a void.
///
/// Paged, and not optionally: a busy org accumulates hundreds of open records,
/// and this is the first screen somebody loads at 3am. `limit` is required so
/// no future caller can quietly ask for all of them.
pub async fn list_open(
    org_id: &str,
    filter: &ResponseFilter<'_>,
    limit: u64,
    offset: u64,
) -> Result<Vec<Response>, errors::Error> {
    let client = get_orm_client_rw().await;
    Ok(open_query(org_id, filter)
        // Id as final tiebreak, or two records sharing priority and open time swap between pages.
        .order_by_asc(oncall_responses::Column::Priority)
        .order_by_desc(oncall_responses::Column::OpenedAt)
        .order_by_desc(oncall_responses::Column::Id)
        .limit(limit)
        .offset(offset)
        .all(client)
        .await?
        .into_iter()
        .filter_map(to_response)
        .collect())
}

/// How many records the same filter matches, so a paged screen can say what
/// it is a page of. "Showing 50" is not an answer to "how bad is it".
pub async fn count_open(org_id: &str, filter: &ResponseFilter<'_>) -> Result<u64, errors::Error> {
    let client = get_orm_client_rw().await;
    Ok(open_query(org_id, filter).count(client).await?)
}

fn open_query(org_id: &str, filter: &ResponseFilter<'_>) -> Select<oncall_responses::Entity> {
    let mut states = vec![
        ResponseState::Triggered.to_i32(),
        ResponseState::Triaged.to_i32(),
        ResponseState::Acknowledged.to_i32(),
    ];
    // A cause only exists on a closed record, so this without resolved records returns nothing.
    if filter.include_resolved || filter.cause.is_some() {
        states.push(ResponseState::Resolved.to_i32());
    }
    let mut q = oncall_responses::Entity::find()
        .filter(oncall_responses::Column::OrgId.eq(org_id))
        .filter(oncall_responses::Column::State.is_in(states));
    if let Some(t) = filter.team_id {
        q = q.filter(oncall_responses::Column::TeamId.eq(t));
    }
    if let Some(teams) = filter.team_ids.as_ref() {
        // An empty set means "no team owns that path", so match it literally, never unfiltered.
        q = q.filter(oncall_responses::Column::TeamId.is_in(teams.clone()));
    }
    if let Some(source_id) = filter.source_id {
        // Anchored on the `#`, or `al_ck` would match every firing of `al_ckt`.
        q = q.filter(oncall_responses::Column::SubjectId.starts_with(format!("{source_id}#")));
    }
    if let Some(subject_type) = filter.subject_type {
        q = q.filter(oncall_responses::Column::SubjectType.eq(subject_type.to_i32()));
    }
    if let Some(cause) = filter.cause {
        q = q.filter(oncall_responses::Column::Cause.eq(cause.as_str()));
    }
    q
}

/// How often each cause has closed a page, for a team or a whole org.
///
/// The org-level counterpart to `prior_causes`. Counted in the database: the
/// org that most needs the answer has the most rows, and tallying them in Rust
/// would make the endpoint slowest exactly where it matters.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct CauseCount {
    pub cause: ResolutionCause,
    pub count: i64,
    /// The most recent example, so a row is a link and not just a number.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_response_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_cause_note: Option<String>,
    /// Micros. When that example closed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_at: Option<i64>,
}

#[derive(Debug, FromQueryResult)]
struct CauseTally {
    cause: String,
    count: i64,
}

/// Counts per cause across a closed window, most common first.
///
/// `from`/`to` are micros over `closed_at`, because the question is "what have
/// we been resolving lately" — bucketing on when a page opened would credit a
/// long-running firing to the week it started.
pub async fn cause_breakdown(
    org_id: &str,
    team_id: Option<&str>,
    from: i64,
    to: i64,
) -> Result<Vec<CauseCount>, errors::Error> {
    let client = get_orm_client_rw().await;

    let base = || {
        let mut q = oncall_responses::Entity::find()
            .filter(oncall_responses::Column::OrgId.eq(org_id))
            .filter(oncall_responses::Column::ClosedAt.gte(from))
            .filter(oncall_responses::Column::ClosedAt.lt(to))
            .filter(oncall_responses::Column::Cause.is_not_null());
        if let Some(t) = team_id {
            q = q.filter(oncall_responses::Column::TeamId.eq(t));
        }
        q
    };

    let tallies: Vec<CauseTally> = base()
        .select_only()
        .column_as(oncall_responses::Column::Cause, "cause")
        .column_as(oncall_responses::Column::Id.count(), "count")
        .group_by(oncall_responses::Column::Cause)
        .into_model::<CauseTally>()
        .all(client)
        .await?;

    let mut out = Vec::with_capacity(tallies.len());
    for tally in tallies {
        // A cause this build cannot read is dropped, not shown as another: a gap beats a miscount.
        let Some(cause) = ResolutionCause::from_str_opt(&tally.cause) else {
            continue;
        };
        // One bounded indexed lookup per cause; a correlated subquery is not portable to all.
        let example = base()
            .filter(oncall_responses::Column::Cause.eq(cause.as_str()))
            .order_by_desc(oncall_responses::Column::ClosedAt)
            .order_by_desc(oncall_responses::Column::Id)
            .one(client)
            .await?;
        out.push(CauseCount {
            cause,
            count: tally.count,
            last_response_id: example.as_ref().map(|e| e.id.clone()),
            last_title: example.as_ref().and_then(|e| e.title.clone()),
            last_cause_note: example.as_ref().and_then(|e| e.cause_note.clone()),
            last_at: example.as_ref().and_then(|e| e.closed_at),
        });
    }
    // Most common first, then most recent, so ties put the live problem on top.
    out.sort_by(|a, b| b.count.cmp(&a.count).then(b.last_at.cmp(&a.last_at)));
    Ok(out)
}

/// The runbook links for a page of records, keyed by record id.
///
/// A separate read rather than a field on `Response`: the meta type is built by
/// the escalation engine in several places, and widening it would change code
/// this surface does not own. One `IN` query per page, whatever the page size.
pub async fn runbook_urls(
    org_id: &str,
    ids: &[String],
) -> Result<std::collections::HashMap<String, String>, errors::Error> {
    if ids.is_empty() {
        return Ok(Default::default());
    }
    let client = get_orm_client_rw().await;
    Ok(oncall_responses::Entity::find()
        .filter(oncall_responses::Column::OrgId.eq(org_id))
        .filter(oncall_responses::Column::Id.is_in(ids.to_vec()))
        .filter(oncall_responses::Column::RunbookUrl.is_not_null())
        .select_only()
        .column(oncall_responses::Column::Id)
        .column(oncall_responses::Column::RunbookUrl)
        .into_tuple::<(String, Option<String>)>()
        .all(client)
        .await?
        .into_iter()
        .filter_map(|(id, url)| url.map(|u| (id, u)))
        .collect())
}

fn open_incident_team_query(
    org: &str,
    incident: &str,
    team: &str,
) -> Select<oncall_responses::Entity> {
    use oncall_responses::Column as Col;
    open_pages(pages_held_by_incident(org, incident))
        .filter(Col::TeamId.eq(team))
        .order_by_desc(Col::OpenedAt)
        .order_by_desc(Col::Id)
}

async fn open_record(
    org_id: &str,
    subject: &SubjectRef,
    team_id: Option<&str>,
    priority: i32,
    title: Option<&str>,
    role: ResponderRole,
    origin_response_id: Option<&str>,
) -> Result<(Response, bool), errors::Error> {
    let client = get_orm_client_rw().await;
    let model = oncall_responses::ActiveModel {
        id: Set(ider::uuid()),
        org_id: Set(org_id.to_string()),
        subject_type: Set(subject.subject_type.to_i32()),
        subject_id: Set(subject.subject_id()),
        team_id: Set(team_id.map(str::to_string)),
        title: Set(title.map(|t| t.to_string())),
        cause: Set(None),
        cause_note: Set(None),
        snoozed_until: Set(None),
        ladder_anchor: Set(None),
        ladder_run: Set(Some(FIRST_LADDER_RUN)),
        responder_role: Set(role.to_i32()),
        origin_response_id: Set(origin_response_id.map(|s| s.to_string())),
        priority: Set(priority),
        state: Set(ResponseState::Triggered.to_i32()),
        opened_at: Set(now_micros()),
        acked_by: Set(None),
        acked_at: Set(None),
        closed_at: Set(None),
        incident_id: Set(None),
        // Copied at open, so the page keeps pointing where the alert pointed when it fired.
        runbook_url: Set(runbook_for(org_id, subject).await),
        exhausted_at: Set(None),
        updated_at: Set(now_micros()),
    };
    let episode = DECLARED_INCIDENT_EPISODE
        .try_with(|episode| {
            episode
                .covers(org_id, subject, team_id, role)
                .then(|| episode.clone())
        })
        .unwrap_or_default();
    let episode = match episode {
        Some(episode) => Some(episode),
        None => {
            incident_episode_for_page(client, org_id, subject, role, origin_response_id).await?
        }
    };
    let (record, created) = match episode {
        Some(episode) => {
            let page = match role {
                ResponderRole::Owner => DeclaredPage::Owner,
                ResponderRole::Impacted => DeclaredPage::Impacted {
                    subject,
                    origin_response_id,
                },
            };
            open_declared_incident(client, model, episode, page, team_id).await?
        }
        None => (model.insert(client).await?, true),
    };
    to_response(record)
        .map(|page| (page, created))
        .ok_or_else(|| {
            Error::DbError(DbError::KeyNotExists(
                "opened response failed to decode".to_string(),
            ))
        })
}

async fn incident_episode_for_page(
    client: &sea_orm::DatabaseConnection,
    org: &str,
    subject: &SubjectRef,
    role: ResponderRole,
    origin_response_id: Option<&str>,
) -> Result<Option<DeclaredIncidentEpisode>, errors::Error> {
    let incident_id = match (subject.subject_type, role, origin_response_id) {
        (SubjectType::Incident, ResponderRole::Owner, _) => Some(
            subject
                .help_page_incident()
                .unwrap_or(&subject.source_id)
                .to_owned(),
        ),
        (_, ResponderRole::Impacted, Some(origin)) => {
            use oncall_responses::Column as Col;
            oncall_responses::Entity::find_by_id(origin)
                .filter(Col::OrgId.eq(org))
                .select_only()
                .column(Col::IncidentId)
                .into_tuple::<Option<String>>()
                .one(client)
                .await?
                .flatten()
        }
        _ => None,
    };
    let Some(id) = incident_id else {
        return Ok(None);
    };
    let incident = super::alert_incidents::get_with(client, org, &id).await?;
    if incident.is_none() && subject.help_page_incident().is_some() {
        return Err(Error::OtherError(DeclaredIncidentEpisodeChanged.into()));
    }
    Ok(incident.map(|incident| DeclaredIncidentEpisode {
        org_id: org.to_owned(),
        incident_id: id,
        reopen_count: incident.reopen_count,
    }))
}

async fn open_declared_incident(
    client: &sea_orm::DatabaseConnection,
    mut model: oncall_responses::ActiveModel,
    episode: DeclaredIncidentEpisode,
    page: DeclaredPage<'_>,
    team: Option<&str>,
) -> Result<(oncall_responses::Model, bool), errors::Error> {
    crate::race_point!("declare.page_before_incident_lock");
    let txn = client.begin().await?;
    let incident =
        super::alert_incidents::get_locked(&txn, &episode.org_id, &episode.incident_id).await?;
    if let Some(incident) = &incident {
        CaseFence::check_locked(incident)?;
    }
    let active_episode = incident.as_ref().is_some_and(|incident| {
        matches!(incident.status.as_str(), "open" | "acknowledged")
            && incident.reopen_count == episode.reopen_count
            && incident.merged_into_id.is_none()
            && incident.archived_at.is_none()
    });
    if !active_episode {
        txn.rollback().await?;
        return Err(Error::OtherError(DeclaredIncidentEpisodeChanged.into()));
    }
    let repage = relapse_repage::current(&episode.org_id)
        .filter(|fence| fence.incident_id == episode.incident_id);
    if let (Some(fence), Some(incident)) = (&repage, &incident)
        && !fence.allows(&txn, incident).await?
    {
        txn.rollback().await?;
        return Err(Error::OtherError(DeclaredIncidentEpisodeChanged.into()));
    }
    if let DeclaredPage::Impacted {
        subject,
        origin_response_id,
    } = page
        && !has_declared_owner(&txn, &episode, origin_response_id, subject).await?
    {
        txn.rollback().await?;
        return Err(Error::OtherError(DeclaredIncidentEpisodeChanged.into()));
    }
    if let Some(team) = team {
        let existing = open_incident_team_query(&episode.org_id, &episode.incident_id, team)
            .one(&txn)
            .await?;
        let transition = TEAM_PAGE_INTENT
            .try_with(|intent| {
                (intent.org == episode.org_id && intent.incident == episode.incident_id)
                    .then(|| intent.transition.clone())
            })
            .ok()
            .flatten();
        if let Some(transition) = transition
            && matches!(page, DeclaredPage::Owner)
            && !may_open_team_page(
                &txn,
                &episode,
                team,
                &transition,
                existing.is_some(),
                incident.as_ref().is_some_and(|row| row.security_case),
            )
            .await?
        {
            txn.commit().await?;
            return existing
                .map(|page| (page, false))
                .ok_or_else(|| Error::OtherError(TeamPageSettled.into()));
        }
        if let Some(existing) = existing {
            if matches!(page, DeclaredPage::Owner)
                && let Some(fence) = &repage
            {
                fence.record_page(&txn, Some(existing.id.clone())).await?;
            }
            txn.commit().await?;
            return Ok((existing, false));
        }
    }
    if matches!(page, DeclaredPage::Owner)
        && let Some(fence) = &repage
        && !fence.record_page(&txn, None).await?
    {
        txn.rollback().await?;
        return Err(Error::OtherError(DeclaredIncidentEpisodeChanged.into()));
    }
    if matches!(page, DeclaredPage::Owner) {
        // Resolution must find the owner page even if it wins before paging returns.
        model.incident_id = Set(Some(episode.incident_id));
    }
    let now = clock_micros(&txn).await?;
    model.opened_at = Set(now);
    model.updated_at = Set(now);
    let inserted = model.insert(&txn).await?;
    txn.commit().await?;
    Ok((inserted, true))
}

async fn may_open_team_page(
    txn: &sea_orm::DatabaseTransaction,
    episode: &DeclaredIncidentEpisode,
    team: &str,
    transition: &str,
    has_open_page: bool,
    security_case: bool,
) -> Result<bool, errors::Error> {
    use config::meta::alerts::incidents::IncidentEventType;
    use oncall_responses::Column as Col;

    let org = &episode.org_id;
    let id = &episode.incident_id;
    let events = incident_events::get_with(txn, org, id).await?;
    let Some((intent, actor)) = events
        .iter()
        .rev()
        .take_while(|event| !matches!(event.event_type, IncidentEventType::Reopened { .. }))
        .find_map(|event| match &event.event_type {
            IncidentEventType::TeamPaged {
                team_id,
                actor,
                transition_id,
            } if team_id == team && transition_id == transition => Some((event, actor)),
            _ => None,
        })
    else {
        return Err(Error::OtherError(DeclaredIncidentEpisodeChanged.into()));
    };
    if security_case && is_automated_team_page(actor) {
        return Err(Error::OtherError(TeamPageSettled.into()));
    }
    let first =
        incident_events::claim_reopen_effect_in(txn, org, id, transition, ReopenEffect::TeamPage)
            .await?;
    if !first || has_open_page {
        return Ok(false);
    }
    let previously_opened = pages_held_by_incident(org, id)
        .filter(Col::TeamId.eq(team))
        .filter(Col::OpenedAt.gte(intent.timestamp))
        .one(txn)
        .await?
        .is_some();
    Ok(!previously_opened)
}

async fn has_declared_owner(
    txn: &sea_orm::DatabaseTransaction,
    episode: &DeclaredIncidentEpisode,
    origin_response_id: Option<&str>,
    impacted: &SubjectRef,
) -> Result<bool, sea_orm::DbErr> {
    let Some(origin_response_id) = origin_response_id else {
        return Ok(false);
    };
    let Some((source, _)) = impacted.source_id.rsplit_once(":impacted:") else {
        return Ok(false);
    };
    let subject = SubjectRef::new(impacted.subject_type, source, impacted.firing);
    Ok(oncall_responses::Entity::find_by_id(origin_response_id)
        .filter(oncall_responses::Column::OrgId.eq(&episode.org_id))
        .filter(oncall_responses::Column::IncidentId.eq(&episode.incident_id))
        .filter(oncall_responses::Column::ResponderRole.eq(ResponderRole::Owner.to_i32()))
        .filter(oncall_responses::Column::SubjectType.eq(subject.subject_type.to_i32()))
        .filter(oncall_responses::Column::SubjectId.eq(subject.subject_id()))
        .filter(oncall_responses::Column::ClosedAt.is_null())
        .filter(oncall_responses::Column::State.is_in([
            ResponseState::Triggered.to_i32(),
            ResponseState::Triaged.to_i32(),
            ResponseState::Acknowledged.to_i32(),
        ]))
        .lock(LockType::Update)
        .one(txn)
        .await?
        .is_some())
}

/// The runbook the alert names, if the subject is an alert that names one.
///
/// Looked up when the record opens, so the link is copied onto the page rather
/// than joined at read time: an alert edited the next morning must not change
/// what a resolved page claimed to point at.
async fn runbook_for(org_id: &str, subject: &SubjectRef) -> Option<String> {
    if subject.subject_type != SubjectType::Alert {
        return None;
    }
    let client = get_orm_client_rw().await;
    super::entity::alerts::Entity::find_by_id(subject.source_id.clone())
        .filter(super::entity::alerts::Column::Org.eq(org_id))
        .one(client)
        .await
        .ok()
        .flatten()
        .and_then(|a| a.runbook_url)
        .filter(|u| !u.trim().is_empty())
}

/// Records whose ladder is supposed to still be climbing — the reconciliation
/// sweep's input. Oldest first and bounded: a record abandoned an hour ago
/// matters more than one abandoned a second ago, and one pass should do a
/// bounded amount of work.
pub async fn list_escalating(org_id: &str, limit: u64) -> Result<Vec<Response>, errors::Error> {
    let client = get_orm_client_rw().await;
    Ok(oncall_responses::Entity::find()
        .filter(oncall_responses::Column::OrgId.eq(org_id))
        .filter(oncall_responses::Column::State.is_in(escalating_states()))
        .order_by_asc(oncall_responses::Column::OpenedAt)
        .limit(limit)
        .all(client)
        .await?
        .into_iter()
        .filter_map(to_response)
        .collect())
}

pub async fn list_by_team(
    org_id: &str,
    team_id: &str,
    limit: u64,
) -> Result<Vec<Response>, errors::Error> {
    let client = get_orm_client_rw().await;
    Ok(oncall_responses::Entity::find()
        .filter(oncall_responses::Column::OrgId.eq(org_id))
        .filter(oncall_responses::Column::TeamId.eq(team_id))
        .order_by_desc(oncall_responses::Column::OpenedAt)
        .limit(limit)
        .all(client)
        .await?
        .into_iter()
        .filter_map(to_response)
        .collect())
}

/// Open records `user_email` holds the acknowledgement of, on `team_id` or on any team.
pub async fn list_open_acknowledged_by(
    org_id: &str,
    team_id: Option<&str>,
    user_email: &str,
) -> Result<Vec<Response>, errors::Error> {
    list_open_acknowledged_by_in(get_orm_client_rw().await, org_id, team_id, user_email).await
}

async fn list_open_acknowledged_by_in<C: ConnectionTrait>(
    db: &C,
    org_id: &str,
    team_id: Option<&str>,
    user_email: &str,
) -> Result<Vec<Response>, errors::Error> {
    use oncall_responses::Column;

    let mut query = oncall_responses::Entity::find().filter(Column::OrgId.eq(org_id));
    if let Some(team_id) = team_id {
        query = query.filter(Column::TeamId.eq(team_id));
    }
    // An open record carries `acked_by` only while acknowledged; the state lets the scan use the
    // index.
    Ok(query
        .filter(Column::State.eq(ResponseState::Acknowledged.to_i32()))
        .filter(Column::ClosedAt.is_null())
        .filter(
            Expr::expr(sea_orm::sea_query::Func::lower(Expr::col(Column::AckedBy)))
                .eq(user_email.to_ascii_lowercase()),
        )
        .all(db)
        .await?
        .into_iter()
        .filter_map(to_response)
        .collect())
}

/// Records that the ladder ran out with nobody answering.
///
/// Idempotent: the reconcile sweep and the engine can both reach exhaustion for
/// the same record, and the first instant is the true one. Leaves `state`
/// alone — an exhausted page is still somebody's problem and can still be
/// acknowledged, which is why this is not a state.
pub async fn mark_exhausted(
    org_id: &str,
    id: &str,
    at: i64,
) -> Result<Option<Response>, errors::Error> {
    let client = get_orm_client_rw().await;
    let Some(existing) = oncall_responses::Entity::find_by_id(id)
        .filter(oncall_responses::Column::OrgId.eq(org_id))
        .one(client)
        .await?
    else {
        return Ok(None);
    };
    if existing.exhausted_at.is_some() {
        return Ok(to_response(existing));
    }
    save(
        client,
        org_id,
        id,
        vec![(oncall_responses::Column::ExhaustedAt, Expr::value(at))],
    )
    .await?;
    get(org_id, id).await
}

pub async fn snooze(
    org_id: &str,
    id: &str,
    from: i64,
    until: i64,
) -> Result<Option<Response>, errors::Error> {
    let client = get_orm_client_rw().await;
    let Some(existing) = oncall_responses::Entity::find_by_id(id)
        .filter(oncall_responses::Column::OrgId.eq(org_id))
        .one(client)
        .await?
    else {
        return Ok(None);
    };
    let (existing_anchor, opened_at, already_quiet_until) = (
        existing.ladder_anchor,
        existing.opened_at,
        existing.snoozed_until,
    );
    let anchor = config::meta::oncall::response::snoozed_ladder_anchor(
        existing_anchor,
        opened_at,
        already_quiet_until,
        from,
        until,
    );
    save(
        client,
        org_id,
        id,
        vec![
            (oncall_responses::Column::SnoozedUntil, Expr::value(until)),
            (oncall_responses::Column::LadderAnchor, Expr::value(anchor)),
        ],
    )
    .await?;
    get(org_id, id).await
}

pub async fn snooze_guarded_in(
    org_id: &str,
    id: &str,
    now: i64,
    until: i64,
    guard: &SnoozeGuard,
) -> Result<Option<Response>, errors::Error> {
    use oncall_responses::{Column, Entity};

    let txn = get_orm_client_rw().await.begin().await?;
    let page = Entity::find_by_id(id).filter(Column::OrgId.eq(org_id));
    crate::race_point!("snooze.locking_read");
    let Some(existing) = page.clone().lock(LockType::Update).one(&txn).await? else {
        txn.rollback().await?;
        return Ok(None);
    };
    let anchor = config::meta::oncall::response::snoozed_ladder_anchor(
        existing.ladder_anchor,
        existing.opened_at,
        existing.snoozed_until,
        now,
        until,
    );
    let incident = Condition::any().add(Column::IncidentId.is_null());
    let incident = match &guard.incident {
        Required::None => incident,
        Required::NoneOr(id) => incident.add(Column::IncidentId.eq(id)),
    };
    let written = Entity::update_many()
        .col_expr(Column::SnoozedUntil, Expr::value(until))
        .col_expr(Column::LadderAnchor, Expr::value(anchor))
        .col_expr(Column::UpdatedAt, next_revision(now))
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::Id.eq(id))
        .filter(Column::SubjectType.eq(guard.subject_type.to_i32()))
        .filter(Column::SubjectId.eq(&guard.subject_id))
        .filter(incident)
        .exec(&txn)
        .await?;
    if written.rows_affected == 0 {
        txn.rollback().await?;
        return Ok(None);
    }
    let updated = page.one(&txn).await?.and_then(to_response);
    txn.commit().await?;
    Ok(updated)
}

/// Ends a snooze at `now`, giving the ladder's clock back the quiet that was not used.
pub async fn unsnooze(org_id: &str, id: &str, now: i64) -> Result<Option<Response>, errors::Error> {
    let client = get_orm_client_rw().await;
    let Some(existing) = oncall_responses::Entity::find_by_id(id)
        .filter(oncall_responses::Column::OrgId.eq(org_id))
        .one(client)
        .await?
    else {
        return Ok(None);
    };
    let anchor = config::meta::oncall::response::unsnoozed_ladder_anchor(
        existing.ladder_anchor,
        existing.opened_at,
        existing.snoozed_until,
        now,
    );
    save(
        client,
        org_id,
        id,
        vec![
            (
                oncall_responses::Column::SnoozedUntil,
                Expr::value(Option::<i64>::None),
            ),
            (oncall_responses::Column::LadderAnchor, Expr::value(anchor)),
        ],
    )
    .await?;
    get(org_id, id).await
}

/// Replay must see the owed pairs whenever it sees their promoted priority.
pub async fn set_priority(
    response: &Response,
    priority: i32,
    owed: &[ResponseEvent],
) -> Result<Option<Response>, errors::Error> {
    use oncall_responses::{Column as Col, Entity};

    let txn = get_orm_client_rw().await.begin().await?;
    let written = Entity::update_many()
        .col_expr(Col::Priority, Expr::value(priority))
        .col_expr(Col::UpdatedAt, next_revision(now_micros()))
        .filter(Col::Id.eq(&response.id))
        .filter(Col::OrgId.eq(&response.org_id))
        .filter(Col::UpdatedAt.eq(response.updated_at))
        .exec(&txn)
        .await?;
    if written.rows_affected == 0 {
        txn.rollback().await?;
        return Ok(None);
    }
    if !owed.is_empty() {
        let at = clock_micros(&txn).await?;
        for event in owed {
            let event = ResponseEvent {
                at,
                ..event.clone()
            };
            add_event_in(&txn, &response.id, &event).await?;
        }
    }
    let promoted = Entity::find_by_id(&response.id)
        .one(&txn)
        .await?
        .and_then(to_response);
    txn.commit().await?;
    Ok(promoted)
}

/// Moves a record to another team and starts its ladder again.
///
/// Clearing the ack makes a handoff a real transfer: the page is open again for
/// the receiving team. The timeline is deliberately NOT cleared — who was paged
/// before is history the new team needs — which is why the run number moves
/// instead. Without that, the first tick after the handoff finds every rung
/// already sent and the receiving team is never paged at all.
pub async fn reassign_team(
    org_id: &str,
    id: &str,
    to_team_id: &str,
    now: i64,
) -> Result<Option<Response>, errors::Error> {
    hand_over(org_id, id, Some(to_team_id), None, now).await
}

/// Hands a record to somebody on the same team, starting its ladder again. Same
/// transfer semantics as [`reassign_team`], minus the team change: the recipient
/// is paged from the first rung, and the page keeps climbing if they never
/// answer.
pub async fn restart_ladder(
    org_id: &str,
    id: &str,
    now: i64,
) -> Result<Option<Response>, errors::Error> {
    hand_over(org_id, id, None, None, now).await
}

/// [`restart_ladder`] only while `acked_by` still holds the page; `None` when it was not restarted.
pub async fn restart_ladder_if_acked_by(
    org_id: &str,
    id: &str,
    acked_by: &str,
    now: i64,
) -> Result<Option<Response>, errors::Error> {
    hand_over(org_id, id, None, Some(acked_by), now).await
}

pub async fn reassign_team_as(
    org_id: &str,
    id: &str,
    to_team_id: &str,
    actor: &str,
    now: i64,
) -> Result<Option<Response>, errors::Error> {
    hand_over_as_in(
        get_orm_client_rw().await,
        org_id,
        id,
        HandoffEdit {
            to_team_id: Some(to_team_id),
            expected_holder: None,
            actor: Some(actor),
            now,
        },
    )
    .await
}

pub async fn restart_ladder_as(
    org_id: &str,
    id: &str,
    actor: &str,
    now: i64,
) -> Result<Option<Response>, errors::Error> {
    hand_over_as_in(
        get_orm_client_rw().await,
        org_id,
        id,
        HandoffEdit {
            to_team_id: None,
            expected_holder: None,
            actor: Some(actor),
            now,
        },
    )
    .await
}

pub async fn restart_held_ladder_as(
    org_id: &str,
    id: &str,
    holder: &str,
    actor: &str,
    now: i64,
) -> Result<Option<Response>, errors::Error> {
    hand_over_as_in(
        get_orm_client_rw().await,
        org_id,
        id,
        HandoffEdit {
            to_team_id: None,
            expected_holder: Some(holder),
            actor: Some(actor),
            now,
        },
    )
    .await
}

/// Re-runs an exhausted, unowned page only if its row is still as `seen`, else `None`. [strong]
pub async fn restart_exhausted(
    org_id: &str,
    seen: &Response,
    now: i64,
) -> Result<Option<Response>, errors::Error> {
    let db = get_orm_client_rw().await;
    let restarted = if let Some(fence) = relapse_repage::current(org_id) {
        let txn = db.begin().await?;
        let restarted = fence.lock_current(&txn).await?
            && restart_exhausted_in(&txn, org_id, seen, now).await?;
        if restarted && !fence.record_page(&txn, Some(seen.id.clone())).await? {
            txn.rollback().await?;
            return Ok(None);
        }
        txn.commit().await?;
        restarted
    } else {
        restart_exhausted_in(db, org_id, seen, now).await?
    };
    if !restarted {
        return Ok(None);
    }
    get(org_id, &seen.id).await
}

/// The compare-and-swap behind [`restart_exhausted`]: `true` when this call's write won.
async fn restart_exhausted_in<C: ConnectionTrait>(
    db: &C,
    org_id: &str,
    seen: &Response,
    now: i64,
) -> Result<bool, errors::Error> {
    use oncall_responses::Column;

    let next = seen.handed_over(None, now);
    // The run and its anchor as read: a concurrent restart moves both, so only one write lands.
    let same_run = match seen.ladder_run {
        Some(run) => Column::LadderRun.eq(run),
        None => Column::LadderRun.is_null(),
    };
    let same_anchor = match seen.ladder_anchor {
        Some(anchor) => Column::LadderAnchor.eq(anchor),
        None => Column::LadderAnchor.is_null(),
    };
    let written = oncall_responses::Entity::update_many()
        .col_expr(Column::State, Expr::value(next.state.to_i32()))
        .col_expr(Column::AckedBy, Expr::value(next.acked_by.clone()))
        .col_expr(Column::AckedAt, Expr::value(next.acked_at))
        .col_expr(Column::SnoozedUntil, Expr::value(next.snoozed_until))
        .col_expr(Column::LadderAnchor, Expr::value(next.ladder_anchor))
        .col_expr(Column::LadderRun, Expr::value(next.ladder_run))
        .col_expr(Column::ExhaustedAt, Expr::value(next.exhausted_at))
        .col_expr(Column::UpdatedAt, next_revision(now))
        .filter(Column::Id.eq(&seen.id))
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::ClosedAt.is_null())
        .filter(Column::State.is_in([
            ResponseState::Triggered.to_i32(),
            ResponseState::Triaged.to_i32(),
        ]))
        .filter(Column::AckedBy.is_null())
        .filter(Column::ExhaustedAt.is_not_null())
        .filter(
            Column::SnoozedUntil
                .is_null()
                .or(Column::SnoozedUntil.lte(now)),
        )
        .filter(same_run)
        .filter(same_anchor)
        .exec(db)
        .await?;
    Ok(written.rows_affected == 1)
}

/// Hands an open page `holder` still acknowledges back to its team on a new run, else `None`.
/// [strong]
pub async fn release_acknowledgement(
    org_id: &str,
    id: &str,
    holder: &str,
    now: i64,
) -> Result<Option<Response>, errors::Error> {
    release_acknowledgement_in(get_orm_client_rw().await, org_id, id, holder, now).await
}

/// The compare-and-swap behind [`release_acknowledgement`].
async fn release_acknowledgement_in<C: ConnectionTrait>(
    db: &C,
    org_id: &str,
    id: &str,
    holder: &str,
    now: i64,
) -> Result<Option<Response>, errors::Error> {
    use oncall_responses::Column;

    let Some(current) = oncall_responses::Entity::find_by_id(id)
        .filter(Column::OrgId.eq(org_id))
        .one(db)
        .await?
        .and_then(to_response)
    else {
        return Ok(None);
    };
    let next = current.handed_over(None, now);
    // The run as read: the new run number is computed from it, so a concurrent restart must lose.
    let same_run = match current.ladder_run {
        Some(run) => Column::LadderRun.eq(run),
        None => Column::LadderRun.is_null(),
    };
    let written = oncall_responses::Entity::update_many()
        .col_expr(Column::State, Expr::value(next.state.to_i32()))
        .col_expr(Column::AckedBy, Expr::value(next.acked_by.clone()))
        .col_expr(Column::AckedAt, Expr::value(next.acked_at))
        .col_expr(Column::SnoozedUntil, Expr::value(next.snoozed_until))
        .col_expr(Column::LadderAnchor, Expr::value(next.ladder_anchor))
        .col_expr(Column::LadderRun, Expr::value(next.ladder_run))
        .col_expr(Column::ExhaustedAt, Expr::value(next.exhausted_at))
        .col_expr(Column::UpdatedAt, next_revision(now))
        .filter(Column::Id.eq(id))
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::ClosedAt.is_null())
        .filter(
            Expr::expr(sea_orm::sea_query::Func::lower(Expr::col(Column::AckedBy)))
                .eq(holder.to_ascii_lowercase()),
        )
        .filter(same_run)
        .exec(db)
        .await?;
    if written.rows_affected != 1 {
        return Ok(None);
    }
    Ok(oncall_responses::Entity::find_by_id(id)
        .filter(Column::OrgId.eq(org_id))
        .one(db)
        .await?
        .and_then(to_response))
}

/// Starts an open record's ladder clock at `at` if nothing started it yet, else `None`. [strong]
pub async fn start_ladder_clock(
    org_id: &str,
    id: &str,
    at: i64,
) -> Result<Option<Response>, errors::Error> {
    start_ladder_clock_in(get_orm_client_rw().await, org_id, id, at).await
}

/// The compare-and-swap behind [`start_ladder_clock`].
async fn start_ladder_clock_in<C: ConnectionTrait>(
    db: &C,
    org_id: &str,
    id: &str,
    at: i64,
) -> Result<Option<Response>, errors::Error> {
    use oncall_responses::Column;

    let written = oncall_responses::Entity::update_many()
        .col_expr(Column::LadderAnchor, Expr::value(at))
        .col_expr(Column::UpdatedAt, next_revision(now_micros()))
        .filter(Column::Id.eq(id))
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::ClosedAt.is_null())
        .filter(Column::LadderAnchor.is_null())
        .exec(db)
        .await?;
    if written.rows_affected != 1 {
        return Ok(None);
    }
    Ok(oncall_responses::Entity::find_by_id(id)
        .filter(Column::OrgId.eq(org_id))
        .one(db)
        .await?
        .and_then(to_response))
}

async fn hand_over(
    org_id: &str,
    id: &str,
    to_team_id: Option<&str>,
    acked_by: Option<&str>,
    now: i64,
) -> Result<Option<Response>, errors::Error> {
    hand_over_in(
        get_orm_client_rw().await,
        org_id,
        id,
        to_team_id,
        acked_by,
        now,
    )
    .await
}

async fn hand_over_in(
    client: &(impl ConnectionTrait + TransactionTrait),
    org_id: &str,
    id: &str,
    to_team_id: Option<&str>,
    acked_by: Option<&str>,
    now: i64,
) -> Result<Option<Response>, errors::Error> {
    hand_over_as_in(
        client,
        org_id,
        id,
        HandoffEdit {
            to_team_id,
            expected_holder: acked_by,
            actor: None,
            now,
        },
    )
    .await
}

async fn hand_over_as_in(
    client: &(impl ConnectionTrait + TransactionTrait),
    org_id: &str,
    id: &str,
    edit: HandoffEdit<'_>,
) -> Result<Option<Response>, errors::Error> {
    let HandoffEdit {
        to_team_id,
        expected_holder: acked_by,
        actor,
        now,
    } = edit;
    let Some(existing) = oncall_responses::Entity::find_by_id(id)
        .filter(oncall_responses::Column::OrgId.eq(org_id))
        .one(client)
        .await?
    else {
        return Ok(None);
    };
    let Some(mut current) = to_response(existing) else {
        return Ok(None);
    };
    crate::race_point!("oncall_responses.handoff_after_read");
    crate::race_point!("oncall_responses.handoff_before_write");
    let txn = client.begin().await?;
    CaseFence::check_ack_effect_in(&txn, org_id).await?;
    if let Some(fence) = relapse_repage::current(org_id) {
        let Some(locked) = fence
            .lock_current_page_ack(&txn, id)
            .await?
            .filter(|page| !page.is_snoozed(now))
        else {
            txn.rollback().await?;
            return Ok(None);
        };
        current = locked;
    }
    // A handoff's effect on a record is decided in `Response::handed_over`; this writes it down.
    let next = current.handed_over(to_team_id, now);
    if current.closed_at.is_none()
        && current.acked_by.is_some()
        && let (Some(actor), Some(incident_id)) = (actor, current.incident_id.as_deref())
    {
        super::alert_incidents::clear_ack_lead_in(&txn, org_id, incident_id, actor).await?;
    }
    // Conditional: a `resolve` landing between the read and this write would tear the row.
    let mut query = oncall_responses::Entity::update_many()
        .col_expr(
            oncall_responses::Column::TeamId,
            Expr::value(next.team_id.clone()),
        )
        .col_expr(
            oncall_responses::Column::State,
            Expr::value(next.state.to_i32()),
        )
        .col_expr(
            oncall_responses::Column::AckedBy,
            Expr::value(next.acked_by.clone()),
        )
        .col_expr(
            oncall_responses::Column::AckedAt,
            Expr::value(next.acked_at),
        )
        .col_expr(
            oncall_responses::Column::SnoozedUntil,
            Expr::value(next.snoozed_until),
        )
        .col_expr(
            oncall_responses::Column::LadderAnchor,
            Expr::value(next.ladder_anchor),
        )
        .col_expr(
            oncall_responses::Column::LadderRun,
            Expr::value(next.ladder_run),
        )
        // `handed_over` clears it because the new run has rungs left; unwritten, that is lost.
        .col_expr(
            oncall_responses::Column::ExhaustedAt,
            Expr::value(next.exhausted_at),
        )
        .col_expr(oncall_responses::Column::UpdatedAt, next_revision(now))
        .filter(oncall_responses::Column::Id.eq(id))
        .filter(oncall_responses::Column::OrgId.eq(org_id))
        .filter(oncall_responses::Column::UpdatedAt.eq(current.updated_at))
        .filter(oncall_responses::Column::ClosedAt.is_null())
        .filter(oncall_responses::Column::State.ne(ResponseState::Resolved.to_i32()));
    if let Some(holder) = acked_by {
        query = query
            .filter(oncall_responses::Column::State.eq(ResponseState::Acknowledged.to_i32()))
            .filter(oncall_responses::Column::AckedBy.eq(holder));
    }
    let result = query.exec(&txn).await?;
    if result.rows_affected == 0 {
        txn.rollback().await?;
        if relapse_repage::current(org_id).is_some()
            || acked_by.is_some()
                && (current.state != ResponseState::Acknowledged
                    || current.acked_by.as_deref() != acked_by)
        {
            return Ok(None);
        }
        return Err(Error::OtherError(anyhow::Error::new(ResponseConflict {
            response_id: id.to_string(),
        })));
    }
    // Read back, not from the snapshot: after a lost race the answer is the closed record.
    let after = oncall_responses::Entity::find_by_id(id)
        .filter(oncall_responses::Column::OrgId.eq(org_id))
        .one(&txn)
        .await?
        .and_then(to_response);
    txn.commit().await?;
    Ok(after)
}

/// Records opened because `origin_id` fired — the impacted teams.
pub async fn list_impacted(org_id: &str, origin_id: &str) -> Result<Vec<Response>, errors::Error> {
    let client = get_orm_client_rw().await;
    Ok(oncall_responses::Entity::find()
        .filter(oncall_responses::Column::OrgId.eq(org_id))
        .filter(oncall_responses::Column::OriginResponseId.eq(origin_id))
        .all(client)
        .await?
        .into_iter()
        .filter_map(to_response)
        .collect())
}

/// The newest still-open record for a source, if any. Recovery closes THIS
/// rather than every record for the source: an older firing a human already
/// resolved must stay resolved, with its own cause intact.
pub async fn latest_open_for_source(
    org_id: &str,
    subject_type: SubjectType,
    source_id: &str,
) -> Result<Option<Response>, errors::Error> {
    let client = get_orm_client_rw().await;
    Ok(oncall_responses::Entity::find()
        .filter(oncall_responses::Column::OrgId.eq(org_id))
        .filter(oncall_responses::Column::SubjectType.eq(subject_type.to_i32()))
        .filter(oncall_responses::Column::SubjectId.starts_with(format!("{source_id}#")))
        .filter(oncall_responses::Column::State.is_in([
            ResponseState::Triggered.to_i32(),
            ResponseState::Triaged.to_i32(),
            ResponseState::Acknowledged.to_i32(),
        ]))
        .order_by_desc(oncall_responses::Column::OpenedAt)
        .one(client)
        .await?
        .and_then(to_response))
}

/// Every still-open record of a source, newest first: older firings' pages stay open until closed.
pub async fn open_records_for_source(
    org_id: &str,
    subject_type: SubjectType,
    source_id: &str,
) -> Result<Vec<Response>, errors::Error> {
    let client = get_orm_client_rw().await;
    Ok(oncall_responses::Entity::find()
        .filter(oncall_responses::Column::OrgId.eq(org_id))
        .filter(oncall_responses::Column::SubjectType.eq(subject_type.to_i32()))
        .filter(oncall_responses::Column::SubjectId.starts_with(format!("{source_id}#")))
        .filter(oncall_responses::Column::State.is_in([
            ResponseState::Triggered.to_i32(),
            ResponseState::Triaged.to_i32(),
            ResponseState::Acknowledged.to_i32(),
        ]))
        .order_by_desc(oncall_responses::Column::OpenedAt)
        .all(client)
        .await?
        .into_iter()
        .filter_map(to_response)
        .collect())
}

/// The still-open records a fan-out opened for one source.
///
/// A firing that spans several teams stores one record per team under
/// `<source>:group:<team>`, which `latest_open_for_source`'s `<source>#` prefix
/// cannot match. Recovery has to close these too: an unclosed record makes
/// `page_decision` answer `AlreadyOpen` on that team's key for ever.
pub async fn open_group_records_for_source(
    org_id: &str,
    subject_type: SubjectType,
    source_id: &str,
) -> Result<Vec<Response>, errors::Error> {
    let client = get_orm_client_rw().await;
    Ok(oncall_responses::Entity::find()
        .filter(oncall_responses::Column::OrgId.eq(org_id))
        .filter(oncall_responses::Column::SubjectType.eq(subject_type.to_i32()))
        .filter(oncall_responses::Column::SubjectId.starts_with(format!("{source_id}:group:")))
        .filter(oncall_responses::Column::State.is_in([
            ResponseState::Triggered.to_i32(),
            ResponseState::Triaged.to_i32(),
            ResponseState::Acknowledged.to_i32(),
        ]))
        .order_by_desc(oncall_responses::Column::OpenedAt)
        .all(client)
        .await?
        .into_iter()
        .filter_map(to_response)
        .collect())
}

/// Every past firing of the same source, newest first — the "this fired
/// before, and here is what it was" history.
pub async fn history_for_source(
    org_id: &str,
    subject_type: SubjectType,
    source_id: &str,
    limit: u64,
) -> Result<Vec<Response>, errors::Error> {
    let client = get_orm_client_rw().await;
    Ok(oncall_responses::Entity::find()
        .filter(oncall_responses::Column::OrgId.eq(org_id))
        .filter(oncall_responses::Column::SubjectType.eq(subject_type.to_i32()))
        .filter(oncall_responses::Column::SubjectId.starts_with(format!("{source_id}#")))
        .order_by_desc(oncall_responses::Column::OpenedAt)
        .limit(limit)
        .all(client)
        .await?
        .into_iter()
        .filter_map(to_response)
        .collect())
}

/// The newest `limit` records of these exact subject ids that went to a team after `since`, on
/// the primary; exact ids keep each query on the unique subject index.
pub async fn team_pages_of(
    org_id: &str,
    subject_type: SubjectType,
    subject_ids: &[String],
    since: i64,
    limit: u64,
) -> Result<Vec<TeamPage>, errors::Error> {
    let client = get_orm_client_rw().await;
    let mut pages = Vec::new();
    for chunk in subject_ids.chunks(PAGE_SUBJECTS_PER_QUERY) {
        let rows: Vec<TeamPageRow> = team_page_columns()
            .filter(oncall_responses::Column::OrgId.eq(org_id))
            .filter(oncall_responses::Column::SubjectType.eq(subject_type.to_i32()))
            .filter(oncall_responses::Column::SubjectId.is_in(chunk.iter().map(String::as_str)))
            .filter(oncall_responses::Column::TeamId.is_not_null())
            .filter(oncall_responses::Column::OpenedAt.gt(since))
            .order_by_desc(oncall_responses::Column::OpenedAt)
            .order_by_desc(oncall_responses::Column::Id)
            .limit(limit)
            .into_tuple()
            .all(client)
            .await?;
        pages.extend(rows.into_iter().map(team_page_of_row));
    }
    // Each chunk's newest `limit` hold the newest `limit` of them all.
    pages.sort_by(|a, b| (b.opened_at, &b.id).cmp(&(a.opened_at, &a.id)));
    pages.truncate(usize::try_from(limit).unwrap_or(usize::MAX));
    Ok(pages)
}

/// One record as a [TeamPage], on the primary; found even when [get] cannot decode its state.
pub async fn team_page(org_id: &str, id: &str) -> Result<Option<TeamPage>, errors::Error> {
    let row: Option<TeamPageRow> = team_page_columns()
        .filter(oncall_responses::Column::OrgId.eq(org_id))
        .filter(oncall_responses::Column::Id.eq(id))
        .into_tuple()
        .one(get_orm_client_rw().await)
        .await?;
    Ok(row.map(team_page_of_row))
}

/// Acknowledges a record. Returns `None` if it is gone, and the unchanged record
/// if somebody already took it.
///
/// First ack wins, decided by the database rather than this process: the state
/// filter is part of the UPDATE, so of two responders clicking at once exactly
/// one row is written and the loser reads back who has the ball.
/// Read-then-write would let both pass the check.
///
/// The same filter stops the escalation engine paging a record acknowledged
/// while it was resolving a schedule and talking to SMTP.
pub async fn acknowledge(
    org_id: &str,
    id: &str,
    user_email: &str,
) -> Result<Option<Response>, errors::Error> {
    let client = get_orm_client_rw().await;
    acknowledge_in(client, org_id, id, user_email, None).await
}

pub async fn take_over_acknowledgement(
    org_id: &str,
    id: &str,
    previous_holder: &str,
    user_email: &str,
) -> Result<Option<Response>, errors::Error> {
    acknowledge_in(
        get_orm_client_rw().await,
        org_id,
        id,
        user_email,
        Some(previous_holder),
    )
    .await
}

/// The states a record is still climbing its ladder in. Mirrors
/// `ResponseState::is_escalating`, spelled for a SQL filter.
fn escalating_states() -> Vec<i32> {
    vec![
        ResponseState::Triggered.to_i32(),
        ResponseState::Triaged.to_i32(),
    ]
}

/// Whether the ladder should still be climbing for this record.
///
/// A dedicated read because the engine has to ask again immediately before it
/// delivers: the tick that decided to page read the record before the policy,
/// the schedule and N SMTP calls, and an acknowledgement landing inside that
/// window has to stop the page rather than arrive after it.
pub async fn is_escalating(org_id: &str, id: &str) -> Result<bool, errors::Error> {
    Ok(get(org_id, id)
        .await?
        // The RECORD, not the state: a spent ladder keeps `Triggered`; a new run clears the flag.
        .is_some_and(|r| r.is_escalating()))
}

/// Resolves a record. Idempotent — a second resolve keeps the first time.
pub async fn resolve(
    org_id: &str,
    id: &str,
    cause: Option<ResolutionCause>,
    cause_note: Option<&str>,
) -> Result<Option<Response>, errors::Error> {
    resolve_in(
        get_orm_client_rw().await,
        org_id,
        id,
        PageResolution {
            actor: None,
            cause,
            note: cause_note,
        },
    )
    .await
}

pub async fn resolve_as(
    org_id: &str,
    id: &str,
    actor: &str,
    cause: Option<ResolutionCause>,
    cause_note: Option<&str>,
) -> Result<Option<Response>, errors::Error> {
    resolve_as_with(
        get_orm_client_rw().await,
        org_id,
        id,
        actor,
        cause,
        cause_note,
    )
    .await
}

pub async fn resolve_as_with(
    db: &(impl ConnectionTrait + TransactionTrait),
    org_id: &str,
    id: &str,
    actor: &str,
    cause: Option<ResolutionCause>,
    cause_note: Option<&str>,
) -> Result<Option<Response>, errors::Error> {
    resolve_in(
        db,
        org_id,
        id,
        PageResolution {
            actor: Some(actor),
            cause,
            note: cause_note,
        },
    )
    .await
}

/// The revision protects a responder's cause written after the cascade reads the record.
pub async fn with_closed_causeless_record<T>(
    record: &Response,
    transition_id: &str,
    future: impl Future<Output = T>,
) -> T {
    REVIEWED_CAUSE_RECORD
        .scope(
            ReviewedCauseRecord {
                page: record.clone(),
                transition_id: transition_id.to_owned(),
            },
            future,
        )
        .await
}

async fn resolve_in(
    client: &(impl ConnectionTrait + TransactionTrait),
    org_id: &str,
    id: &str,
    edit: PageResolution<'_>,
) -> Result<Option<Response>, errors::Error> {
    let Some(existing) = oncall_responses::Entity::find_by_id(id)
        .filter(oncall_responses::Column::OrgId.eq(org_id))
        .one(client)
        .await?
    else {
        return Ok(None);
    };
    let review = REVIEWED_CAUSE_RECORD.try_with(Clone::clone).ok();
    if review.as_ref().is_some_and(|review| {
        let seen = &review.page;
        seen.org_id != org_id
            || seen.id != id
            || seen.updated_at != existing.updated_at
            || existing.closed_at.is_none()
            || existing.cause.is_some()
            || existing.cause_note.is_some()
    }) {
        return Err(Error::OtherError(
            ResponseConflict {
                response_id: id.to_owned(),
            }
            .into(),
        ));
    }
    let note = edit.note.map(str::trim).filter(|n| !n.is_empty());
    crate::race_point!("oncall_responses.resolve_after_read");
    crate::race_point!("oncall_responses.resolve_before_write");
    let txn = client.begin().await?;
    if let Some(review) = &review {
        let current = match existing.incident_id.as_deref() {
            Some(incident) => {
                super::incident_events::cause_review_is_current_in(
                    &txn,
                    org_id,
                    incident,
                    &review.transition_id,
                )
                .await?
            }
            None => false,
        };
        if !current {
            return Err(Error::OtherError(
                ResponseConflict {
                    response_id: id.to_owned(),
                }
                .into(),
            ));
        }
    }
    if existing.closed_at.is_none()
        && existing.acked_by.is_some()
        && !(existing.subject_type == SubjectType::Incident.to_i32()
            && SubjectRef::parse(SubjectType::Incident, &existing.subject_id)
                .is_ok_and(|subject| subject.help_page_incident().is_some()))
        && let (Some(actor), Some(incident_id)) = (edit.actor, existing.incident_id.as_deref())
    {
        super::alert_incidents::clear_ack_lead_in(&txn, org_id, incident_id, actor).await?;
    }
    let mut query = oncall_responses::Entity::update_many()
        .col_expr(
            oncall_responses::Column::UpdatedAt,
            next_revision(now_micros()),
        )
        .filter(oncall_responses::Column::Id.eq(id))
        .filter(oncall_responses::Column::OrgId.eq(org_id))
        .filter(oncall_responses::Column::UpdatedAt.eq(existing.updated_at));
    // Resolving again must not move `closed_at`, nor swallow a cause recorded after the fact.
    if existing.closed_at.is_none() {
        query = query
            .col_expr(
                oncall_responses::Column::State,
                Expr::value(ResponseState::Resolved.to_i32()),
            )
            .col_expr(
                oncall_responses::Column::ClosedAt,
                Expr::value(now_micros()),
            )
            .filter(oncall_responses::Column::ClosedAt.is_null());
    }
    for (column, value) in cause_columns(edit.cause, note) {
        query = query.col_expr(column, value);
    }
    if query.exec(&txn).await?.rows_affected == 0 {
        txn.rollback().await?;
        return Err(Error::OtherError(anyhow::Error::new(ResponseConflict {
            response_id: id.to_string(),
        })));
    }
    let after = oncall_responses::Entity::find_by_id(id)
        .filter(oncall_responses::Column::OrgId.eq(org_id))
        .one(&txn)
        .await?
        .and_then(to_response);
    txn.commit().await?;
    Ok(after)
}

/// The cause and its note, each written only when the caller supplied one — a
/// resolve that says nothing about the cause must not erase one recorded
/// earlier.
fn cause_columns(
    cause: Option<ResolutionCause>,
    note: Option<&str>,
) -> Vec<(oncall_responses::Column, SimpleExpr)> {
    let mut columns = Vec::new();
    if let Some(c) = cause {
        columns.push((oncall_responses::Column::Cause, Expr::value(c.as_str())));
    }
    if let Some(n) = note {
        columns.push((oncall_responses::Column::CauseNote, Expr::value(n)));
    }
    columns
}

/// [add_event] and, with a `close` note, the close, only while the incident is in `episode`.
pub async fn recover_in_episode(
    org_id: &str,
    id: &str,
    event: &ResponseEvent,
    close: Option<&str>,
    incident_id: &str,
    episode: &super::alert_incidents::Episode,
) -> Result<Option<(Response, bool)>, errors::Error> {
    let db = get_orm_client_rw().await;
    let held = super::alert_incidents::hold_episode(db, org_id, incident_id, episode).await?;
    let Some(txn) = held else {
        return Ok(None);
    };
    add_event_in(&txn, id, event).await?;
    let mut closed = false;
    if let Some(note) = close {
        let now = now_micros();
        let mut query = oncall_responses::Entity::update_many()
            .col_expr(oncall_responses::Column::UpdatedAt, next_revision(now))
            .col_expr(
                oncall_responses::Column::State,
                Expr::value(ResponseState::Resolved.to_i32()),
            )
            .col_expr(oncall_responses::Column::ClosedAt, Expr::value(now))
            .filter(oncall_responses::Column::Id.eq(id))
            .filter(oncall_responses::Column::OrgId.eq(org_id))
            .filter(oncall_responses::Column::ClosedAt.is_null());
        for (column, value) in cause_columns(None, Some(note.trim())) {
            query = query.col_expr(column, value);
        }
        closed = query.exec(&txn).await?.rows_affected > 0;
    }
    txn.commit().await?;
    Ok(get(org_id, id).await?.map(|page| (page, closed)))
}

pub async fn attach_incident(
    org_id: &str,
    id: &str,
    incident_id: &str,
) -> Result<Option<Response>, errors::Error> {
    let txn = get_orm_client_rw().await.begin().await?;
    if let Some(incident) = get_locked(&txn, org_id, incident_id).await? {
        ArchivedIncident::check(&incident)?;
    }
    save(
        &txn,
        org_id,
        id,
        vec![(
            oncall_responses::Column::IncidentId,
            Expr::value(incident_id),
        )],
    )
    .await?;
    txn.commit().await?;
    get(org_id, id).await
}

/// The paging record for an incident, newest firing first. Keyed on the column
/// rather than the `subject_id` naming convention, so the link survives any
/// change to how subject ids are spelled.
pub async fn list_for_incident(
    org_id: &str,
    incident_id: &str,
) -> Result<Vec<Response>, errors::Error> {
    list_for_incident_with(get_orm_client_rw().await, org_id, incident_id).await
}

pub async fn list_for_incident_with(
    conn: &impl ConnectionTrait,
    org_id: &str,
    incident_id: &str,
) -> Result<Vec<Response>, errors::Error> {
    Ok(oncall_responses::Entity::find()
        .filter(oncall_responses::Column::OrgId.eq(org_id))
        .filter(oncall_responses::Column::IncidentId.eq(incident_id))
        .order_by_desc(oncall_responses::Column::OpenedAt)
        .all(conn)
        .await?
        .into_iter()
        .filter_map(to_response)
        .collect())
}

pub async fn open_for_incident_team(
    org: &str,
    incident: &str,
    team: &str,
) -> Result<Option<Response>, errors::Error> {
    Ok(open_incident_team_query(org, incident, team)
        .one(get_orm_client_rw().await)
        .await?
        .and_then(to_response))
}

pub async fn open_pages_held_by_incident(
    org: &str,
    incident: &str,
) -> Result<Vec<Response>, errors::Error> {
    Ok(open_pages(pages_held_by_incident(org, incident))
        .all(get_orm_client_rw().await)
        .await?
        .into_iter()
        .filter_map(to_response)
        .collect())
}

pub(crate) fn pages_held_by_incident(
    org: &str,
    incident: &str,
) -> Select<oncall_responses::Entity> {
    use oncall_responses::{Column as Col, Entity};
    let direct = Condition::any().add(Col::IncidentId.eq(incident)).add(
        Condition::all()
            .add(Col::IncidentId.is_null())
            .add(Col::SubjectType.eq(SubjectType::Incident.to_i32()))
            .add(Col::SubjectId.starts_with(format!("{incident}#"))),
    );
    let origins = Query::select()
        .column(Col::Id)
        .from(Entity)
        .and_where(Col::OrgId.eq(org))
        .cond_where(direct.clone())
        .to_owned();
    Entity::find().filter(Col::OrgId.eq(org)).filter(
        direct.add(
            Condition::all()
                .add(Col::IncidentId.is_null())
                .add(Col::OriginResponseId.in_subquery(origins)),
        ),
    )
}

pub(super) fn open_pages(
    query: Select<oncall_responses::Entity>,
) -> Select<oncall_responses::Entity> {
    use oncall_responses::Column as Col;
    query
        .filter(Col::ClosedAt.is_null())
        .filter(Col::State.is_in([
            ResponseState::Triggered.to_i32(),
            ResponseState::Triaged.to_i32(),
            ResponseState::Acknowledged.to_i32(),
        ]))
}

/// Writes one timeline entry, and rewrites the ledger row when one already
/// exists for this `(response, run, rung, recipient, channel)`.
///
/// The unique index on those five columns enforces P4 — one row per page to one
/// person on one channel — so a second write for the same key is a constraint
/// violation rather than a second row. That is not an error: both writers
/// describe the same page, and the later outcome is the true one. It has to be
/// an update rather than a shrug, because the second send is the retry of one
/// that failed, and a ledger still reading `delivered: false` for a page that
/// landed wakes somebody who has already been woken.
///
/// Non-delivery entries leave the four trailing columns null, and null is
/// distinct from null in a unique index, so they never collide.
pub async fn add_event(response_id: &str, event: &ResponseEvent) -> Result<(), errors::Error> {
    add_event_in(get_orm_client_rw().await, response_id, event).await
}

/// [`add_event`] against a caller-supplied connection. The super-cluster
/// consumer applies replicated deliveries through this, so the ledger's
/// insert-or-rewrite rule has exactly one implementation.
pub(super) async fn add_event_in<C: ConnectionTrait>(
    conn: &C,
    response_id: &str,
    event: &ResponseEvent,
) -> Result<(), errors::Error> {
    let model = oncall_response_events::ActiveModel {
        id: Set(ider::uuid()),
        response_id: Set(response_id.to_string()),
        kind: Set(event.kind.to_i32()),
        at: Set(event.at),
        actor: Set(event.actor.clone()),
        body: Set(event.body.clone()),
        rung_micros: Set(event.rung_micros),
        ladder_run: Set(event.ladder_run),
        recipient: Set(event.recipient.clone()),
        channel: Set(event.channel.map(|c| c.to_i32())),
        delivered: Set(event.delivered),
        templates: Set(templates_json(event)),
        claim_token: Set(None),
    };
    let Err(e) = model.insert(conn).await else {
        return Ok(());
    };
    let msg = e.to_string().to_lowercase();
    if !(msg.contains("unique") || msg.contains("duplicate")) {
        return Err(e.into());
    }
    // Only a delivery row can have collided, so every key column below is known to hold a value.
    //
    // The guard is asymmetric because `at` is the tick's clock, stamped before
    // the transport is called — so it orders attempts by which dispatch started
    // first, never by which one landed. Two dispatches of one rung overlap
    // whenever a lease expires under a worker that is still sending.
    //
    // A success therefore applies even when its stamp is older, unless the row
    // already records one; a failure applies only when it is newer AND the row
    // is not already a success. Once a page has landed, nothing may say it did
    // not: `is_delivery_of` answers on `delivered`, and a cleared flag puts the
    // recipient back in the next promotion's delta.
    // Spelled with an explicit `IS NULL` arm: `NOT (delivered = TRUE)` is NULL
    // rather than true for a NULL column, which would freeze the row instead.
    let not_delivered = oncall_response_events::Column::Delivered
        .ne(true)
        .or(oncall_response_events::Column::Delivered.is_null());
    let newer = oncall_response_events::Column::At.lte(event.at);
    let guard = if event.delivered == Some(true) {
        not_delivered.or(newer)
    } else {
        newer.and(not_delivered)
    };
    oncall_response_events::Entity::update_many()
        .col_expr(oncall_response_events::Column::At, Expr::value(event.at))
        .col_expr(
            oncall_response_events::Column::Actor,
            Expr::value(event.actor.clone()),
        )
        .col_expr(
            oncall_response_events::Column::Body,
            Expr::value(event.body.clone()),
        )
        .col_expr(
            oncall_response_events::Column::Delivered,
            Expr::value(event.delivered),
        )
        .col_expr(
            oncall_response_events::Column::Templates,
            Expr::value(templates_json(event)),
        )
        .filter(oncall_response_events::Column::ResponseId.eq(response_id))
        .filter(oncall_response_events::Column::LadderRun.eq(event.ladder_run))
        .filter(oncall_response_events::Column::RungMicros.eq(event.rung_micros))
        .filter(oncall_response_events::Column::Recipient.eq(event.recipient.clone()))
        .filter(oncall_response_events::Column::Channel.eq(event.channel.map(|c| c.to_i32())))
        .filter(guard)
        .exec(conn)
        .await?;
    Ok(())
}

/// Claims one pair before its send (M145): a new row, a failed row whose retry is due, or an
/// expired claim. `None` when the pair landed, failed with no retry due, or is in flight.
pub async fn claim_delivery(
    org_id: &str,
    pair: &DeliveryPair<'_>,
    actor: &str,
    body: &str,
    retry_after_micros: i64,
) -> Result<Option<Claim>, errors::Error> {
    let claim = claim_delivery_in(
        get_orm_client_rw().await,
        pair,
        actor,
        body,
        retry_after_micros,
    )
    .await?;
    if claim.as_ref().is_some_and(|c| c.arm == ClaimArm::Expired) {
        config::metrics::oncall::possible_duplicate(org_id, pair.channel.as_str());
        log::warn!(
            "[ONCALL] possible duplicate page: record {} run {} rung {} channel {}: an expired \
             claim recorded no outcome",
            pair.response_id,
            pair.ladder_run,
            pair.rung_micros,
            pair.channel
        );
    }
    Ok(claim)
}

/// [`claim_delivery`] in one statement on `conn`; a statement error is returned, never `None`.
pub(super) async fn claim_delivery_in<C: ConnectionTrait>(
    conn: &C,
    pair: &DeliveryPair<'_>,
    actor: &str,
    body: &str,
    retry_after_micros: i64,
) -> Result<Option<Claim>, errors::Error> {
    let backend = conn.get_database_backend();
    let now = delivery_claim_clock(backend)?;
    let lock = if backend == DatabaseBackend::Postgres {
        " FOR UPDATE"
    } else {
        ""
    };
    let sql = CLAIM_DELIVERY_QUERY
        .replace("{now}", now)
        .replace("{lock}", lock);
    let id = ider::uuid();
    let values = [
        id.clone().into(),
        pair.response_id.into(),
        pair.ladder_run.into(),
        pair.rung_micros.into(),
        pair.recipient.into(),
        pair.channel.to_i32().into(),
        ResponseEventKind::Delivery.to_i32().into(),
        actor.into(),
        body.into(),
        retry_after_micros.into(),
        DELIVERY_CLAIM_EXPIRY_MICROS.into(),
    ];
    crate::race_point!("claim_delivery.before_claim");
    let row = ClaimRow::find_by_statement(Statement::from_sql_and_values(backend, sql, values))
        .one(conn)
        .await?;
    Ok(row.map(|row| Claim {
        arm: match row.prior {
            None => ClaimArm::Inserted,
            Some(0) => ClaimArm::Expired,
            Some(_) => ClaimArm::Failed,
        },
        claim_at: row.at,
        token: id,
        prior: row
            .prior_at
            .zip(row.prior_actor)
            .zip(row.prior_body)
            .map(|((at, actor), body)| PriorDelivery { at, actor, body }),
    }))
}

/// Restores the prior outcome only while this claim owns the pending row.
/// Ownership is cleared even if the previous lease timestamp is restored.
pub async fn release_delivery_claim(
    org_id: &str,
    pair: &DeliveryPair<'_>,
    claim: &Claim,
) -> Result<bool, errors::Error> {
    let released = release_delivery_claim_in(get_orm_client_rw().await, pair, claim).await?;
    log::debug!(
        "[ONCALL] org {org_id} record {} run {} rung {} channel {}: claim released: {released}",
        pair.response_id,
        pair.ladder_run,
        pair.rung_micros,
        pair.channel
    );
    Ok(released)
}

/// Restamps a queued send only while its original claim still owns the pair.
pub async fn renew_delivery_claim(
    pair: &DeliveryPair<'_>,
    claim: &Claim,
) -> Result<Option<i64>, errors::Error> {
    let conn = get_orm_client_rw().await;
    let backend = conn.get_database_backend();
    let now = delivery_claim_clock(backend)?;
    let sql = format!(
        "UPDATE oncall_response_events SET at = {now} WHERE response_id = $1 AND ladder_run = $2 \
         AND rung_micros = $3 AND recipient = $4 AND channel = $5 AND kind = $6 AND claim_token = $7 \
         AND delivered IS NULL RETURNING at"
    );
    let row = conn
        .query_one(Statement::from_sql_and_values(
            backend,
            sql,
            [
                pair.response_id.into(),
                pair.ladder_run.into(),
                pair.rung_micros.into(),
                pair.recipient.into(),
                pair.channel.to_i32().into(),
                ResponseEventKind::Delivery.to_i32().into(),
                claim.token.as_str().into(),
            ],
        ))
        .await?;
    Ok(row.map(|row| row.try_get("", "at")).transpose()?)
}

/// [`release_delivery_claim`] in one statement on `conn`.
pub(super) async fn release_delivery_claim_in<C: ConnectionTrait>(
    conn: &C,
    pair: &DeliveryPair<'_>,
    claim: &Claim,
) -> Result<bool, errors::Error> {
    let rows_affected = match claim.arm {
        ClaimArm::Inserted => {
            held_claim(oncall_response_events::Entity::delete_many(), pair, claim)
                .exec(conn)
                .await?
                .rows_affected
        }
        // An expired claim stays pending at its old stamp, so the next claim still counts the
        // possible duplicate its unknown send left.
        ClaimArm::Failed | ClaimArm::Expired => {
            let Some(prior) = &claim.prior else {
                return Err(Error::Message("missing prior on-call delivery".into()));
            };
            use oncall_response_events::Column;
            let restore = oncall_response_events::Entity::update_many()
                .col_expr(Column::At, Expr::value(prior.at))
                .col_expr(Column::Actor, Expr::value(prior.actor.as_str()))
                .col_expr(Column::Body, Expr::value(prior.body.as_str()))
                .col_expr(Column::ClaimToken, Expr::value(None::<String>))
                .col_expr(
                    Column::Delivered,
                    Expr::value((claim.arm == ClaimArm::Failed).then_some(false)),
                );
            held_claim(restore, pair, claim)
                .exec(conn)
                .await?
                .rows_affected
        }
    };
    Ok(rows_affected > 0)
}

/// The timeline, as a person reads it.
///
/// Sorted on `at`, with the id as the tiebreak — ksuids alone cannot order
/// these, their timestamp resolution is one second.
///
/// Per-delivery rows are left out. They are the engine's dedup key, not a
/// story: a rung that paged the whole team on two channels is one line to a
/// responder and sixteen rows to the ledger, and the `Page` entry beside them
/// already says who was reached.
pub async fn list_events(response_id: &str) -> Result<Vec<ResponseEvent>, errors::Error> {
    let events = all_events(response_id).await?;
    let is_tick = SCHEDULED_ONCALL_RESPONSE
        .try_with(|id| id == response_id)
        .unwrap_or(false);
    let pending: HashSet<_> = if is_tick {
        events
            .iter()
            .filter(|event| event.is_pending_delivery())
            .map(|event| (event.run(), event.rung_micros))
            .collect()
    } else {
        HashSet::new()
    };
    Ok(events
        .into_iter()
        .filter(|event| {
            !event.kind.is_ledger_only()
                && (event.kind != ResponseEventKind::Page
                    || !pending.contains(&(event.run(), event.rung_micros)))
        })
        .collect())
}

/// A rung summary can land before its delivery claims settle.
pub async fn with_delivery_retries<T>(response_id: &str, tick: impl Future<Output = T>) -> T {
    SCHEDULED_ONCALL_RESPONSE
        .scope(response_id.to_owned(), tick)
        .await
}

/// The story and the ledger, in one list and one read.
///
/// For callers that need both halves. Asking [`list_events`] alone for a
/// `Delivery` row returns nothing by construction — it is defined by excluding
/// them — so a caller that needs both and takes only the first silently
/// concludes nobody was ever reached.
pub async fn list_events_and_deliveries(
    response_id: &str,
) -> Result<Vec<ResponseEvent>, errors::Error> {
    all_events(response_id).await
}

pub async fn list_promotion_intents(
    response_id: &str,
) -> Result<Vec<ResponseEvent>, errors::Error> {
    Ok(oncall_response_events::Entity::find()
        .filter(oncall_response_events::Column::ResponseId.eq(response_id))
        .filter(oncall_response_events::Column::Kind.eq(ResponseEventKind::PromotionOwed.to_i32()))
        .all(get_orm_client_rw().await)
        .await?
        .into_iter()
        .filter_map(to_event)
        .collect())
}

/// Every page this record actually attempted, per person and per channel.
///
/// The ledger the engine replays against, and the honest answer to "did the page
/// reach them". Unpaged because a replay has to see all of it; the screen that
/// shows it to a person uses [`list_deliveries_page`].
pub async fn list_deliveries(response_id: &str) -> Result<Vec<ResponseEvent>, errors::Error> {
    let client = get_orm_client_rw().await;
    Ok(deliveries_query(response_id)
        .all(client)
        .await?
        .into_iter()
        .filter_map(to_event)
        .collect())
}

/// One page of the ledger, cut in the database.
///
/// A long-running page that walked several ladder runs has one row per
/// recipient, per channel, per rung, and this is polled while the page is being
/// worked — slicing in memory re-shipped every row on every poll.
pub async fn list_deliveries_page(
    response_id: &str,
    limit: u64,
    offset: u64,
) -> Result<Vec<ResponseEvent>, errors::Error> {
    let client = get_orm_client_rw().await;
    Ok(deliveries_query(response_id)
        .filter(oncall_response_events::Column::Delivered.is_not_null())
        .limit(limit)
        .offset(offset)
        .all(client)
        .await?
        .into_iter()
        .filter_map(to_event)
        .collect())
}

/// How many rows the ledger holds, so a paged screen can say what it is a page
/// of. "Showing 100" is not an answer to "was everybody reached".
pub async fn count_deliveries(response_id: &str) -> Result<u64, errors::Error> {
    let client = get_orm_client_rw().await;
    Ok(deliveries_query(response_id)
        .filter(oncall_response_events::Column::Delivered.is_not_null())
        .count(client)
        .await?)
}

/// Ordered exactly as [`all_events`] is, so a page of the ledger reads in the
/// same sequence as the timeline it belongs to.
fn deliveries_query(response_id: &str) -> Select<oncall_response_events::Entity> {
    oncall_response_events::Entity::find()
        .filter(oncall_response_events::Column::ResponseId.eq(response_id))
        .filter(oncall_response_events::Column::Kind.eq(ResponseEventKind::Delivery.to_i32()))
        .order_by_asc(oncall_response_events::Column::At)
        .order_by_asc(oncall_response_events::Column::Id)
}

/// Drops the timeline of records that closed before `cutoff` (`06` §7).
///
/// `oncall_response_events` is the only on-call table that grows without an
/// upper bound: one row per recipient, per channel, per rung, per ladder run.
/// A P1 that pages a ten-person team on two channels through five rungs writes
/// a hundred of them for one firing, and nothing pruned it.
///
/// What is kept:
///
/// - **Every open record's timeline, whatever its age.** A page open for four months is one
///   somebody is still working.
/// - **Everything about a record closed after `cutoff`** — the window in which a responder opens
///   last week's firing to see what was tried.
/// - **Every response row, always.** Prior causes are read off `oncall_responses.cause`, never off
///   this table, so no retention set here makes the next page less useful.
///
/// Bounded at `max_records` per pass, and convergent: the candidate set is
/// restricted to records that still have events, so a pass that cleaned the
/// oldest five hundred moves on to the next five hundred. Ordering by
/// `closed_at` alone would pick the same batch forever — which is the whole
/// reason for the subquery.
///
/// Returns `(records_pruned, events_deleted)`.
pub async fn prune_events(cutoff: i64, max_records: u64) -> Result<(u64, u64), errors::Error> {
    use sea_orm::sea_query::Query;

    let client = get_orm_client_rw().await;
    let ids: Vec<String> = oncall_responses::Entity::find()
        .filter(oncall_responses::Column::ClosedAt.is_not_null())
        .filter(oncall_responses::Column::ClosedAt.lt(cutoff))
        .filter(
            oncall_responses::Column::Id.in_subquery(
                Query::select()
                    .distinct()
                    .column(oncall_response_events::Column::ResponseId)
                    .from(oncall_response_events::Entity)
                    .to_owned(),
            ),
        )
        // Oldest first, so a backlog is worked off from the end that matters least to a responder.
        .order_by_asc(oncall_responses::Column::ClosedAt)
        .limit(max_records)
        .select_only()
        .column(oncall_responses::Column::Id)
        .into_tuple()
        .all(client)
        .await?;
    if ids.is_empty() {
        return Ok((0, 0));
    }
    let records = ids.len() as u64;
    let deleted = oncall_response_events::Entity::delete_many()
        .filter(oncall_response_events::Column::ResponseId.is_in(ids))
        .exec(client)
        .await?
        .rows_affected;
    Ok((records, deleted))
}

/// The pair's delivery row while it is still pending under `claim`.
fn held_claim<Q: QueryFilter>(query: Q, pair: &DeliveryPair<'_>, claim: &Claim) -> Q {
    query
        .filter(oncall_response_events::Column::ResponseId.eq(pair.response_id))
        .filter(oncall_response_events::Column::Kind.eq(ResponseEventKind::Delivery.to_i32()))
        .filter(oncall_response_events::Column::LadderRun.eq(pair.ladder_run))
        .filter(oncall_response_events::Column::RungMicros.eq(pair.rung_micros))
        .filter(oncall_response_events::Column::Recipient.eq(pair.recipient))
        .filter(oncall_response_events::Column::Channel.eq(pair.channel.to_i32()))
        .filter(oncall_response_events::Column::Delivered.is_null())
        .filter(oncall_response_events::Column::ClaimToken.eq(claim.token.as_str()))
}

fn delivery_claim_clock(backend: DatabaseBackend) -> Result<&'static str, errors::Error> {
    match backend {
        DatabaseBackend::Postgres => {
            Ok("CAST(EXTRACT(EPOCH FROM clock_timestamp()) * 1000000 AS BIGINT)")
        }
        DatabaseBackend::Sqlite => Ok("CAST(unixepoch('subsec') * 1000000 AS INTEGER)"),
        _ => Err(Error::Message(
            "unsupported metadata store for the delivery claim".to_string(),
        )),
    }
}

async fn all_events(response_id: &str) -> Result<Vec<ResponseEvent>, errors::Error> {
    let client = get_orm_client_rw().await;
    Ok(oncall_response_events::Entity::find()
        .filter(oncall_response_events::Column::ResponseId.eq(response_id))
        .order_by_asc(oncall_response_events::Column::At)
        .order_by_asc(oncall_response_events::Column::Id)
        .all(client)
        .await?
        .into_iter()
        .filter_map(to_event)
        .collect())
}

// Every function below counts in the database: the org needing these answers has the most rows.

/// A window over `opened_at`, restricted to one team. Shared by every tally
/// here so that "pages this team took last week" means one thing, not six
/// subtly different things.
fn team_window(
    org_id: &str,
    team_id: &str,
    from: i64,
    to: i64,
) -> Select<oncall_responses::Entity> {
    oncall_responses::Entity::find()
        .filter(oncall_responses::Column::OrgId.eq(org_id))
        .filter(oncall_responses::Column::TeamId.eq(team_id))
        .filter(oncall_responses::Column::OpenedAt.gte(from))
        .filter(oncall_responses::Column::OpenedAt.lt(to))
}

/// Records whose id appears in the events table under some condition.
///
/// The rung questions ("did this ever reach the second rung?") live on the
/// timeline, which has no org column. An `IN (subquery)` on the response id
/// keeps the answer a single `COUNT` rather than a `DISTINCT` the three
/// backends spell differently.
fn reached_rung_at_least(
    org_id: &str,
    team_id: &str,
    from: i64,
    to: i64,
    rung_micros: i64,
) -> Select<oncall_responses::Entity> {
    use sea_orm::sea_query::Query;

    team_window(org_id, team_id, from, to).filter(
        oncall_responses::Column::Id.in_subquery(
            Query::select()
                .column(oncall_response_events::Column::ResponseId)
                .from(oncall_response_events::Entity)
                .and_where(
                    Expr::col(oncall_response_events::Column::Kind)
                        .eq(ResponseEventKind::Page.to_i32()),
                )
                .and_where(Expr::col(oncall_response_events::Column::RungMicros).gte(rung_micros))
                .to_owned(),
        ),
    )
}

/// What a team's last N days looked like, in six numbers.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, serde::Serialize, utoipa::ToSchema)]
pub struct TeamPageStats {
    /// Records opened in the window.
    pub pages: i64,
    pub acknowledged: i64,
    /// Acknowledged within five minutes of opening — the number a team
    /// actually manages against.
    pub acked_under_5m: i64,
    /// Opened inside one of `night_windows`, which the caller computes in the
    /// team's own zone. "2am" is a fact about a person, not about UTC.
    pub night_pages: i64,
    /// Climbed past the first rung, so the first person did not answer.
    pub reached_second_rung: i64,
    /// Climbed to the last rung its own priority's ladder has — which, in the
    /// shipped default policy, is the whole team.
    pub reached_final_rung: i64,
}

/// Five minutes, in micros. §2's "acknowledged quickly" threshold.
pub const FAST_ACK_MICROS: i64 = 5 * 60 * 1_000_000;

/// The six numbers, as six `COUNT`s.
///
/// `night_windows` are absolute UTC intervals the caller derived from the
/// team's timezone; `final_rung_micros` maps a priority onto the `after_micros`
/// of the last step in its ladder. Both are passed in so this layer keeps no
/// opinion about policy or geography.
///
/// Bounded at `6 + final_rung_micros.len()` statements, and the caller only
/// ever has five priorities.
pub async fn team_page_stats(
    org_id: &str,
    team_id: &str,
    from: i64,
    to: i64,
    night_windows: &[(i64, i64)],
    final_rung_micros: &[(i32, i64)],
) -> Result<TeamPageStats, errors::Error> {
    let client = get_orm_client_rw().await;

    let pages = team_window(org_id, team_id, from, to).count(client).await? as i64;
    let acknowledged = team_window(org_id, team_id, from, to)
        .filter(oncall_responses::Column::AckedAt.is_not_null())
        .count(client)
        .await? as i64;
    let acked_under_5m = team_window(org_id, team_id, from, to)
        .filter(oncall_responses::Column::AckedAt.is_not_null())
        .filter(
            Expr::col(oncall_responses::Column::AckedAt)
                .sub(Expr::col(oncall_responses::Column::OpenedAt))
                .lt(FAST_ACK_MICROS),
        )
        .count(client)
        .await? as i64;

    // One predicate, not one statement per night: seven queries for one question is six too many.
    let night_pages = if night_windows.is_empty() {
        0
    } else {
        let mut nights = sea_orm::Condition::any();
        for (start, end) in night_windows {
            nights = nights.add(
                sea_orm::Condition::all()
                    .add(oncall_responses::Column::OpenedAt.gte(*start))
                    .add(oncall_responses::Column::OpenedAt.lt(*end)),
            );
        }
        team_window(org_id, team_id, from, to)
            .filter(nights)
            .count(client)
            .await? as i64
    };

    // `after_micros` is a delay, so "> 0" excludes the immediate rung without knowing the ladder.
    let reached_second_rung = reached_rung_at_least(org_id, team_id, from, to, 1)
        .count(client)
        .await? as i64;

    let mut reached_final_rung = 0;
    for (priority, last_rung) in final_rung_micros {
        // A ladder whose only rung is rung zero has no bottom to reach, so every page would count.
        if *last_rung <= 0 {
            continue;
        }
        reached_final_rung += reached_rung_at_least(org_id, team_id, from, to, *last_rung)
            .filter(oncall_responses::Column::Priority.eq(*priority))
            .count(client)
            .await? as i64;
    }

    Ok(TeamPageStats {
        pages,
        acknowledged,
        acked_under_5m,
        night_pages,
        reached_second_rung,
        reached_final_rung,
    })
}

#[derive(Debug, FromQueryResult)]
struct PersonTally {
    who: String,
    count: i64,
}

#[derive(Debug, FromQueryResult)]
struct DeliveryTally {
    who: String,
    channel: Option<i32>,
    delivered: Option<bool>,
    count: i64,
}

/// How many of the team's pages each person acknowledged, grouped in SQL.
/// Records nobody acknowledged have a null `acked_by` and are excluded, so the
/// sum of these is [`TeamPageStats::acknowledged`], not [`TeamPageStats::pages`].
pub async fn acks_by_person(
    org_id: &str,
    team_id: &str,
    from: i64,
    to: i64,
) -> Result<Vec<(String, i64)>, errors::Error> {
    let client = get_orm_client_rw().await;
    Ok(team_window(org_id, team_id, from, to)
        .filter(oncall_responses::Column::AckedBy.is_not_null())
        .select_only()
        .column_as(oncall_responses::Column::AckedBy, "who")
        .column_as(oncall_responses::Column::Id.count(), "count")
        .group_by(oncall_responses::Column::AckedBy)
        .into_model::<PersonTally>()
        .all(client)
        .await?
        .into_iter()
        .map(|t| (t.who, t.count))
        .collect())
}

/// Whether the transport has actually been taking pages to each person lately.
///
/// `(delivered, failed)` per (recipient, channel) over the window, from the delivery
/// ledger. Reachability could previously only say whether a channel was
/// CONFIGURED, so a deployment whose SMTP credentials were rejected on every
/// send still reported `would_a_page_land: true` — the one screen whose job is
/// answering that question, answering it wrong in the dangerous direction.
///
/// Scoped to the team so the query stays one indexed range scan rather than a
/// walk over the org's whole ledger.
pub async fn delivery_health(
    org_id: &str,
    team_id: &str,
    since: i64,
) -> Result<std::collections::HashMap<(String, Channel), (i64, i64)>, errors::Error> {
    delivery_health_in(get_orm_client_rw().await, org_id, team_id, since).await
}

/// [`delivery_health`] against a caller-supplied connection.
async fn delivery_health_in<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    team_id: &str,
    since: i64,
) -> Result<std::collections::HashMap<(String, Channel), (i64, i64)>, errors::Error> {
    use sea_orm::sea_query::Query;

    let rows: Vec<DeliveryTally> = oncall_response_events::Entity::find()
        .filter(oncall_response_events::Column::Kind.eq(ResponseEventKind::Delivery.to_i32()))
        .filter(oncall_response_events::Column::Recipient.is_not_null())
        .filter(oncall_response_events::Column::Delivered.is_not_null())
        .filter(oncall_response_events::Column::At.gte(since))
        .filter(
            oncall_response_events::Column::ResponseId.in_subquery(
                Query::select()
                    .column(oncall_responses::Column::Id)
                    .from(oncall_responses::Entity)
                    .and_where(Expr::col(oncall_responses::Column::OrgId).eq(org_id))
                    .and_where(Expr::col(oncall_responses::Column::TeamId).eq(team_id))
                    .to_owned(),
            ),
        )
        .select_only()
        .column_as(oncall_response_events::Column::Recipient, "who")
        .column_as(oncall_response_events::Column::Channel, "channel")
        .column_as(oncall_response_events::Column::Delivered, "delivered")
        .column_as(oncall_response_events::Column::Id.count(), "count")
        .group_by(oncall_response_events::Column::Recipient)
        .group_by(oncall_response_events::Column::Channel)
        .group_by(oncall_response_events::Column::Delivered)
        .into_model()
        .all(conn)
        .await?;

    let mut out: std::collections::HashMap<(String, Channel), (i64, i64)> =
        std::collections::HashMap::new();
    for row in rows {
        // A row with no readable channel cannot be charged to any one channel's health.
        let Some(channel) = row.channel.and_then(Channel::from_i32) else {
            continue;
        };
        let entry = out.entry((row.who, channel)).or_insert((0, 0));
        // A NULL `delivered` predates the column: guessing hides a real failure or invents one.
        match row.delivered {
            Some(true) => entry.0 += row.count,
            Some(false) => entry.1 += row.count,
            None => {}
        }
    }
    Ok(out)
}

/// Pages each person was sent in `[from, to)`, and how many at night; pages, not messages.
pub async fn deliveries_by_person(
    org_id: &str,
    team_id: &str,
    from: i64,
    to: i64,
    night_windows: &[(i64, i64)],
) -> Result<Vec<(String, i64, i64)>, errors::Error> {
    deliveries_by_person_in(
        get_orm_client_rw().await,
        org_id,
        team_id,
        from,
        to,
        night_windows,
    )
    .await
}

/// [`deliveries_by_person`] against a caller-supplied connection.
async fn deliveries_by_person_in<C: ConnectionTrait>(
    client: &C,
    org_id: &str,
    team_id: &str,
    from: i64,
    to: i64,
    night_windows: &[(i64, i64)],
) -> Result<Vec<(String, i64, i64)>, errors::Error> {
    use std::collections::HashMap;

    use sea_orm::sea_query::Query;

    let base = || {
        oncall_response_events::Entity::find()
            .filter(oncall_response_events::Column::Kind.eq(ResponseEventKind::Delivery.to_i32()))
            .filter(oncall_response_events::Column::Recipient.is_not_null())
            // A pending claim is no page yet (M150); it counts once its outcome lands.
            .filter(oncall_response_events::Column::Delivered.is_not_null())
            .filter(oncall_response_events::Column::At.gte(from))
            .filter(oncall_response_events::Column::At.lt(to))
            // The ledger has no org column, so the team restriction comes through its records.
            .filter(
                oncall_response_events::Column::ResponseId.in_subquery(
                    Query::select()
                        .column(oncall_responses::Column::Id)
                        .from(oncall_responses::Entity)
                        .and_where(Expr::col(oncall_responses::Column::OrgId).eq(org_id))
                        .and_where(Expr::col(oncall_responses::Column::TeamId).eq(team_id))
                        .to_owned(),
                ),
            )
    };

    // Distinct records: every rung and every channel writes its own delivery row for one page.
    let totals: Vec<PersonTally> = base()
        .select_only()
        .column_as(oncall_response_events::Column::Recipient, "who")
        .column_as(
            Expr::col(oncall_response_events::Column::ResponseId).count_distinct(),
            "count",
        )
        .group_by(oncall_response_events::Column::Recipient)
        .into_model()
        .all(client)
        .await?;

    let mut nights_by_person: HashMap<String, i64> = HashMap::new();
    if !night_windows.is_empty() {
        let mut nights = sea_orm::Condition::any();
        for (start, end) in night_windows {
            nights = nights.add(
                sea_orm::Condition::all()
                    .add(oncall_response_events::Column::At.gte(*start))
                    .add(oncall_response_events::Column::At.lt(*end)),
            );
        }
        let tallies: Vec<PersonTally> = base()
            .filter(nights)
            .select_only()
            .column_as(oncall_response_events::Column::Recipient, "who")
            .column_as(
                Expr::col(oncall_response_events::Column::ResponseId).count_distinct(),
                "count",
            )
            .group_by(oncall_response_events::Column::Recipient)
            .into_model()
            .all(client)
            .await?;
        nights_by_person = tallies.into_iter().map(|t| (t.who, t.count)).collect();
    }

    Ok(totals
        .into_iter()
        .map(|t| {
            let nights = nights_by_person.get(&t.who).copied().unwrap_or(0);
            (t.who, t.count, nights)
        })
        .collect())
}

#[derive(Debug, FromQueryResult)]
struct RoutingTally {
    body: String,
    count: i64,
    last_at: i64,
}

/// How often each routing sentence was written, and when it was last written.
///
/// The only durable record of which rule caught a page: the response row carries
/// a team, and `start_for_subject` writes the decision's sentence onto the
/// timeline. Grouping by that sentence gives one row per distinct outcome —
/// bounded by the number of rules, not of firings.
///
/// `marker` is the fragment the caller is looking for, so this layer holds no
/// opinion about how a decision phrases itself.
pub async fn routing_sentences(
    org_id: &str,
    marker: &str,
    from: i64,
    to: i64,
    limit: u64,
) -> Result<Vec<(String, i64, i64)>, errors::Error> {
    use sea_orm::sea_query::Query;

    let client = get_orm_client_rw().await;
    Ok(oncall_response_events::Entity::find()
        .filter(oncall_response_events::Column::Kind.eq(ResponseEventKind::Sys.to_i32()))
        .filter(oncall_response_events::Column::At.gte(from))
        .filter(oncall_response_events::Column::At.lt(to))
        .filter(oncall_response_events::Column::Body.contains(marker))
        .filter(
            oncall_response_events::Column::ResponseId.in_subquery(
                Query::select()
                    .column(oncall_responses::Column::Id)
                    .from(oncall_responses::Entity)
                    .and_where(Expr::col(oncall_responses::Column::OrgId).eq(org_id))
                    .to_owned(),
            ),
        )
        .select_only()
        .column_as(oncall_response_events::Column::Body, "body")
        .column_as(oncall_response_events::Column::Id.count(), "count")
        .column_as(oncall_response_events::Column::At.max(), "last_at")
        .group_by(oncall_response_events::Column::Body)
        .limit(limit)
        .into_model::<RoutingTally>()
        .all(client)
        .await?
        .into_iter()
        .map(|t| (t.body, t.count, t.last_at))
        .collect())
}

#[derive(Debug, FromQueryResult)]
struct RungReached {
    response_id: String,
    ladder_run: Option<i32>,
    rung: i64,
}

/// The deepest rung each record reached in its current run, in one grouped query (no N+1).
pub async fn deepest_rungs(
    records: &[(String, i32)],
) -> Result<std::collections::HashMap<String, i64>, errors::Error> {
    deepest_rungs_in(get_orm_client_rw().await, records).await
}

async fn deepest_rungs_in<C: ConnectionTrait>(
    db: &C,
    records: &[(String, i32)],
) -> Result<std::collections::HashMap<String, i64>, errors::Error> {
    if records.is_empty() {
        return Ok(Default::default());
    }
    let ids: Vec<String> = records.iter().map(|(id, _)| id.clone()).collect();
    let rows = oncall_response_events::Entity::find()
        .filter(oncall_response_events::Column::ResponseId.is_in(ids))
        .filter(oncall_response_events::Column::Kind.eq(ResponseEventKind::Page.to_i32()))
        .filter(oncall_response_events::Column::RungMicros.is_not_null())
        .select_only()
        .column_as(oncall_response_events::Column::ResponseId, "response_id")
        .column_as(oncall_response_events::Column::LadderRun, "ladder_run")
        .column_as(oncall_response_events::Column::RungMicros.max(), "rung")
        .group_by(oncall_response_events::Column::ResponseId)
        .group_by(oncall_response_events::Column::LadderRun)
        .into_model::<RungReached>()
        .all(db)
        .await?;
    let current: std::collections::HashMap<&str, i32> = records
        .iter()
        .map(|(id, run)| (id.as_str(), *run))
        .collect();
    let mut deepest: std::collections::HashMap<String, i64> = Default::default();
    for row in rows {
        // As `ResponseEvent::run` reads it: an entry with no run belongs to the first.
        let run = row.ladder_run.unwrap_or(FIRST_LADDER_RUN);
        if current.get(row.response_id.as_str()) != Some(&run) {
            continue;
        }
        let entry = deepest.entry(row.response_id).or_insert(row.rung);
        *entry = (*entry).max(row.rung);
    }
    Ok(deepest)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn declare_page_open_links_the_owner_and_fences_late_impacted_pages() {
        use crate::{race::Barriers, table::alert_incidents};

        if !crate::table::testing::meta_store().await {
            return;
        }
        let org = crate::table::testing::unique("declare_page");
        let incident = alert_incidents::create(
            &org,
            "P2",
            serde_json::json!({}),
            "primary",
            now_micros(),
            None,
        )
        .await
        .unwrap();
        let id = incident.id.as_str();
        alert_incidents::update_status(&org, id, "acknowledged")
            .await
            .unwrap();
        let owner_subject = SubjectRef::new(SubjectType::Incident, id, 1);
        let (owner, created) = with_declared_incident_episode(
            &org,
            id,
            incident.reopen_count,
            open_or_get(
                &org,
                &owner_subject,
                None,
                2,
                None,
                ResponderRole::Owner,
                None,
            ),
        )
        .await
        .unwrap();
        assert!(created);
        assert_eq!(owner.incident_id.as_deref(), Some(id));
        assert_eq!(list_for_incident(&org, id).await.unwrap()[0].id, owner.id);

        let unrelated_subject =
            SubjectRef::new(SubjectType::Incident, format!("{id}-unrelated"), 1);
        let unrelated = with_declared_incident_episode(
            &org,
            id,
            incident.reopen_count,
            open(
                &org,
                &unrelated_subject,
                None,
                2,
                None,
                ResponderRole::Owner,
                None,
            ),
        )
        .await
        .unwrap();
        assert!(unrelated.incident_id.is_none());

        let impacted_subject =
            |team: &str| SubjectRef::new(SubjectType::Incident, format!("{id}:impacted:{team}"), 1);
        let open_impacted = async |team: &str, origin_id: &str| {
            with_declared_incident_episode(
                &org,
                id,
                incident.reopen_count,
                open_or_get(
                    &org,
                    &impacted_subject(team),
                    Some(team),
                    2,
                    None,
                    ResponderRole::Impacted,
                    Some(origin_id),
                ),
            )
            .await
        };
        let foreign = open_impacted("team", &unrelated.id).await;
        assert!(
            matches!(foreign, Err(Error::OtherError(error)) if error.is::<DeclaredIncidentEpisodeChanged>())
        );
        let (impacted, created) = open_impacted("team", &owner.id).await.unwrap();
        assert!(created);
        assert_eq!(
            impacted.origin_response_id.as_deref(),
            Some(owner.id.as_str())
        );
        assert!(impacted.incident_id.is_none());

        let race = Barriers::new();
        race.arm("declare.page_before_incident_lock", 2);
        let late_open = race.run(open_impacted("late-team", &owner.id));
        let change_episode = async {
            alert_incidents::update_status(&org, id, "resolved")
                .await
                .unwrap();
            let reopened = alert_incidents::update_status(&org, id, "open")
                .await
                .unwrap();
            assert_eq!(reopened.reopen_count, incident.reopen_count + 1);
            race.wait("declare.page_before_incident_lock").await;
        };
        let (late_open, ()) = tokio::join!(late_open, change_episode);
        assert!(
            matches!(late_open, Err(Error::OtherError(error)) if error.is::<DeclaredIncidentEpisodeChanged>())
        );
        assert!(
            get_by_subject(&org, &impacted_subject("late-team"))
                .await
                .unwrap()
                .is_none()
        );
        race.assert_all_met();
    }

    #[tokio::test]
    async fn takeover_moves_only_the_previous_holders_acknowledged_page() {
        use sea_orm::{Database, Schema};

        let db = Database::connect("sqlite::memory:").await.unwrap();
        let backend = db.get_database_backend();
        db.execute(
            backend.build(&Schema::new(backend).create_table_from_entity(oncall_responses::Entity)),
        )
        .await
        .unwrap();
        for (id, state, holder) in [
            ("held", ResponseState::Acknowledged, "alice@example.com"),
            ("other", ResponseState::Acknowledged, "carol@example.com"),
            ("open", ResponseState::Triggered, "alice@example.com"),
            ("closed", ResponseState::Resolved, "alice@example.com"),
        ] {
            let mut row = model();
            row.id = id.into();
            row.state = state.to_i32();
            row.acked_by = Some(holder.into());
            row.acked_at = Some(900);
            oncall_responses::ActiveModel::from(row)
                .insert(&db)
                .await
                .unwrap();
            let updated = acknowledge_in(
                &db,
                "default",
                id,
                "bob@example.com",
                Some("ALICE@example.com"),
            )
            .await
            .unwrap();
            assert_eq!(updated.is_some(), id == "held");
            let result = oncall_responses::Entity::find_by_id(id)
                .one(&db)
                .await
                .unwrap()
                .and_then(to_response)
                .unwrap();
            assert_eq!(result.state, state);
            assert_eq!(
                result.acked_by.as_deref(),
                Some(if id == "held" {
                    "bob@example.com"
                } else {
                    holder
                })
            );
            assert_eq!(result.ladder_run, Some(FIRST_LADDER_RUN));
            if id == "held" {
                assert!(result.acked_at.unwrap() > 900);
            } else {
                assert_eq!(result.acked_at, Some(900));
            }
        }
    }

    #[tokio::test]
    async fn a_guarded_restart_skips_a_page_someone_else_acknowledged_in_between() {
        use sea_orm::{Database, Schema};

        let db = Database::connect("sqlite::memory:").await.unwrap();
        let backend = db.get_database_backend();
        db.execute(
            backend.build(&Schema::new(backend).create_table_from_entity(oncall_responses::Entity)),
        )
        .await
        .unwrap();
        for (id, holder) in [
            ("held", "alice@example.com"),
            ("raced", "carol@example.com"),
        ] {
            let mut row = model();
            row.id = id.into();
            row.state = ResponseState::Acknowledged.to_i32();
            row.acked_by = Some(holder.into());
            row.acked_at = Some(900);
            oncall_responses::ActiveModel::from(row)
                .insert(&db)
                .await
                .unwrap();
            let restarted =
                hand_over_in(&db, "default", id, None, Some("alice@example.com"), 2_000)
                    .await
                    .unwrap();
            let stored = oncall_responses::Entity::find_by_id(id)
                .one(&db)
                .await
                .unwrap()
                .and_then(to_response)
                .unwrap();
            if id == "held" {
                let restarted = restarted.expect("the holder's page restarts");
                assert_eq!(
                    (restarted.state, restarted.acked_by),
                    (ResponseState::Triggered, None)
                );
                assert_eq!(stored.ladder_run, Some(FIRST_LADDER_RUN + 1));
            } else {
                assert!(restarted.is_none(), "an ack landing in between is kept");
                assert_eq!(
                    (stored.state, stored.acked_by.as_deref()),
                    (ResponseState::Acknowledged, Some(holder))
                );
            }
        }
    }

    fn model() -> oncall_responses::Model {
        oncall_responses::Model {
            id: "resp_1".into(),
            org_id: "default".into(),
            subject_type: SubjectType::Alert.to_i32(),
            subject_id: "al_ckt#2".into(),
            team_id: Some("team_1".into()),
            title: Some("payment_gateway_error_rate".into()),
            cause: None,
            cause_note: None,
            snoozed_until: None,
            ladder_anchor: None,
            ladder_run: Some(FIRST_LADDER_RUN),
            responder_role: ResponderRole::Owner.to_i32(),
            origin_response_id: None,
            priority: 2,
            state: ResponseState::Triggered.to_i32(),
            opened_at: 1_000,
            acked_by: None,
            acked_at: None,
            closed_at: None,
            incident_id: None,
            runbook_url: None,
            exhausted_at: None,
            updated_at: 1_000,
        }
    }

    #[test]
    fn test_row_maps_onto_the_meta_type() {
        let r = to_response(model()).unwrap();
        assert_eq!(r.subject.subject_type, SubjectType::Alert);
        assert_eq!(r.subject.source_id, "al_ckt");
        assert_eq!(r.subject.firing, 2);
        assert_eq!(r.state, ResponseState::Triggered);
        assert_eq!(r.priority, 2);
        assert_eq!(r.incident_id, None);
    }

    /// A record whose state this build cannot read must be dropped, not
    /// shown as `triggered` and re-escalated.
    #[test]
    fn test_undecodable_rows_are_dropped() {
        let mut m = model();
        m.state = 99;
        assert!(to_response(m).is_none());

        let mut m = model();
        m.subject_type = 99;
        assert!(to_response(m).is_none());

        let mut m = model();
        m.subject_id = "al_ckt".into();
        assert!(
            to_response(m).is_none(),
            "a subject id with no firing suffix is not a valid record"
        );
    }

    #[test]
    fn test_every_state_decodes() {
        for state in [
            ResponseState::Triggered,
            ResponseState::Triaged,
            ResponseState::Acknowledged,
            ResponseState::Resolved,
        ] {
            let mut m = model();
            m.state = state.to_i32();
            assert_eq!(to_response(m).unwrap().state, state);
        }
    }

    fn event_model(kind: ResponseEventKind) -> oncall_response_events::Model {
        oncall_response_events::Model {
            id: "ev_1".into(),
            response_id: "resp_1".into(),
            kind: kind.to_i32(),
            at: 1_500,
            actor: "o2-engine".into(),
            body: "email sent to ana@o2.ai".into(),
            rung_micros: Some(0),
            ladder_run: Some(1),
            recipient: None,
            channel: None,
            delivered: None,
            templates: None,
            claim_token: None,
        }
    }

    #[test]
    fn test_event_row_maps_onto_the_meta_type() {
        let e = to_event(event_model(ResponseEventKind::Page)).unwrap();
        assert_eq!(e.kind, ResponseEventKind::Page);
        assert_eq!(e.rung_micros, Some(0));
        assert_eq!(e.run(), 1);
        assert_eq!(e.at, 1_500);
    }

    /// The ledger row has to come back whole, or the engine cannot tell a
    /// page that landed from one it has yet to try.
    #[test]
    fn test_a_delivery_row_keeps_its_recipient_channel_and_outcome() {
        let mut m = event_model(ResponseEventKind::Delivery);
        m.recipient = Some("ana@o2.ai".into());
        m.channel = Some(Channel::Email.to_i32());
        m.delivered = Some(true);
        let e = to_event(m).unwrap();
        assert!(e.is_delivery_of(1, 0, "ana@o2.ai", Channel::Email));
    }

    /// A channel this build cannot name costs the entry its dedup key, not its
    /// existence: one page sent twice beats losing the record that anybody was
    /// paged at all.
    #[test]
    fn test_an_unknown_channel_drops_the_channel_not_the_event() {
        let mut m = event_model(ResponseEventKind::Delivery);
        m.recipient = Some("ana@o2.ai".into());
        m.channel = Some(99);
        m.delivered = Some(true);
        let e = to_event(m).unwrap();
        assert_eq!(e.kind, ResponseEventKind::Delivery);
        assert_eq!(e.channel, None);
        assert!(!e.is_delivery_of(1, 0, "ana@o2.ai", Channel::Email));
    }

    /// A row written before the ladder could restart belongs to the first
    /// run, not to whichever run is climbing now.
    #[test]
    fn test_a_row_with_no_run_is_on_the_first_one() {
        let mut m = event_model(ResponseEventKind::Page);
        m.ladder_run = None;
        assert_eq!(to_event(m).unwrap().run(), FIRST_LADDER_RUN);

        let mut r = model();
        r.ladder_run = None;
        assert_eq!(to_response(r).unwrap().current_run(), FIRST_LADDER_RUN);
    }

    /// An unknown rung on an otherwise readable event drops the rung, not the
    /// event — losing "who it went to" is better than losing the fact that a
    /// page happened.
    #[test]
    fn test_unknown_level_drops_the_level_not_the_event() {
        let mut m = event_model(ResponseEventKind::Page);
        m.rung_micros = Some(99);
        let e = to_event(m).unwrap();
        assert_eq!(e.rung_micros, Some(99));
        assert_eq!(e.kind, ResponseEventKind::Page);
    }

    #[test]
    fn test_unknown_event_kind_is_dropped() {
        let mut m = event_model(ResponseEventKind::Page);
        m.kind = 99;
        assert!(to_event(m).is_none());
    }

    /// The timeline is what a person reads; the ledger is what the engine
    /// replays. Sharing a table is fine, showing a responder sixteen rows for
    /// one rung is not.
    #[test]
    fn test_the_timeline_leaves_out_the_per_delivery_rows() {
        let mut delivery = event_model(ResponseEventKind::Delivery);
        delivery.recipient = Some("ana@o2.ai".into());
        let events: Vec<ResponseEvent> = [event_model(ResponseEventKind::Page), delivery]
            .into_iter()
            .filter_map(to_event)
            .collect();

        let timeline: Vec<&ResponseEvent> =
            events.iter().filter(|e| !e.kind.is_ledger_only()).collect();
        assert_eq!(timeline.len(), 1);
        assert_eq!(timeline[0].kind, ResponseEventKind::Page);

        let ledger: Vec<&ResponseEvent> = events
            .iter()
            .filter(|e| e.kind == ResponseEventKind::Delivery)
            .collect();
        assert_eq!(ledger.len(), 1, "the ledger still has it");
    }

    /// A handoff must clear the ack, move the clock and move the run in one
    /// step: leaving the run behind is what left the receiving team unpaged.
    #[test]
    fn test_handing_a_record_over_writes_a_whole_new_run() {
        let mut m = model();
        m.state = ResponseState::Acknowledged.to_i32();
        m.acked_by = Some("ana@o2.ai".into());
        m.acked_at = Some(1_200);
        let next = to_response(m).unwrap().handed_over(Some("team_2"), 5_000);

        assert_eq!(next.team_id.as_deref(), Some("team_2"));
        assert_eq!(next.state, ResponseState::Triggered);
        assert_eq!(next.acked_by, None);
        assert_eq!(next.ladder_anchor, Some(5_000));
        assert_eq!(next.ladder_run, Some(2));
    }

    /// The firing prefix has to be `source#`, not a bare `source` - otherwise
    /// `al_ck` would match every firing of `al_ckt`.
    #[test]
    fn test_history_prefix_is_anchored_on_the_hash() {
        let prefix = format!("{}#", "al_ck");
        assert!(!"al_ckt#1".starts_with(&prefix));
        assert!("al_ck#1".starts_with(&prefix));
    }

    #[tokio::test]
    async fn test_a_delivery_keeps_the_templates_it_was_sent_with() {
        use config::meta::oncall::response::SentTemplate;
        use sea_orm::{Database, Schema};

        let db = Database::connect("sqlite::memory:").await.unwrap();
        let backend = db.get_database_backend();
        let stmt = Schema::new(backend).create_table_from_entity(oncall_response_events::Entity);
        db.execute(backend.build(&stmt)).await.unwrap();

        let sent = vec![SentTemplate {
            destination: "team_slack".into(),
            template_name: "play_oncall_card".into(),
            template_source: "org_default".into(),
        }];
        let with = ResponseEvent::new(ResponseEventKind::Delivery, 10, "o2-engine", "posted")
            .delivered_to("payments channel", Channel::Webhook, true)
            .with_templates(sent.clone());
        let without = ResponseEvent::new(ResponseEventKind::Delivery, 11, "o2-engine", "sent")
            .delivered_to("ana@o2.ai", Channel::Email, true);
        add_event_in(&db, "resp_1", &with).await.unwrap();
        add_event_in(&db, "resp_1", &without).await.unwrap();

        let mut events: Vec<ResponseEvent> = oncall_response_events::Entity::find()
            .all(&db)
            .await
            .unwrap()
            .into_iter()
            .filter_map(to_event)
            .collect();
        events.sort_by_key(|e| e.at);
        assert_eq!(events[0].templates, sent);
        assert!(events[1].templates.is_empty());
        let json = serde_json::to_value(&events[1]).unwrap();
        assert!(json.get("templates").is_none());
    }

    /// Reachability judges each channel on its own, so SMS failures must not be
    /// counted against the person's email.
    #[tokio::test]
    async fn test_delivery_health_is_split_by_channel() {
        use sea_orm::{Database, Schema};

        let db = Database::connect("sqlite::memory:").await.unwrap();
        let backend = db.get_database_backend();
        let schema = Schema::new(backend);
        for stmt in [
            schema.create_table_from_entity(oncall_responses::Entity),
            schema.create_table_from_entity(oncall_response_events::Entity),
        ] {
            db.execute(backend.build(&stmt)).await.unwrap();
        }
        oncall_responses::ActiveModel::from(model())
            .insert(&db)
            .await
            .unwrap();

        let rows = [
            ("ana@o2.ai", Some(Channel::Email.to_i32()), true),
            ("ana@o2.ai", Some(Channel::Email.to_i32()), true),
            ("ana@o2.ai", Some(Channel::Sms.to_i32()), false),
            ("bo@o2.ai", Some(Channel::Email.to_i32()), false),
            ("bo@o2.ai", Some(Channel::Sms.to_i32()), true),
            ("bo@o2.ai", None, false),
            ("bo@o2.ai", Some(99), false),
        ];
        for (i, (who, channel, delivered)) in rows.into_iter().enumerate() {
            let mut m = event_model(ResponseEventKind::Delivery);
            m.id = format!("ev_{i}");
            m.recipient = Some(who.into());
            m.channel = channel;
            m.delivered = Some(delivered);
            oncall_response_events::ActiveModel::from(m)
                .insert(&db)
                .await
                .unwrap();
        }

        let health = delivery_health_in(&db, "default", "team_1", 0)
            .await
            .unwrap();
        let expected: std::collections::HashMap<(String, Channel), (i64, i64)> = [
            (("ana@o2.ai".to_string(), Channel::Email), (2, 0)),
            (("ana@o2.ai".to_string(), Channel::Sms), (0, 1)),
            (("bo@o2.ai".to_string(), Channel::Email), (0, 1)),
            (("bo@o2.ai".to_string(), Channel::Sms), (1, 0)),
        ]
        .into_iter()
        .collect();
        assert_eq!(health, expected);
    }

    /// A page sent on two channels, or repeated up the ladder, is still one page carried.
    #[tokio::test]
    async fn test_pages_carried_counts_pages_not_messages() {
        use sea_orm::{Database, Schema};

        let db = Database::connect("sqlite::memory:").await.unwrap();
        let backend = db.get_database_backend();
        let schema = Schema::new(backend);
        for stmt in [
            schema.create_table_from_entity(oncall_responses::Entity),
            schema.create_table_from_entity(oncall_response_events::Entity),
        ] {
            db.execute(backend.build(&stmt)).await.unwrap();
        }
        for id in ["resp_1", "resp_2"] {
            let mut row = model();
            row.id = id.into();
            oncall_responses::ActiveModel::from(row)
                .insert(&db)
                .await
                .unwrap();
        }

        let rows = [
            ("resp_1", "ana@o2.ai", Channel::Email, 1_500),
            ("resp_1", "ana@o2.ai", Channel::Sms, 1_500),
            ("resp_1", "ana@o2.ai", Channel::Email, 1_600),
            ("resp_2", "ana@o2.ai", Channel::Email, 5_000),
            ("resp_1", "bo@o2.ai", Channel::Email, 1_500),
        ];
        for (i, (response, who, channel, at)) in rows.into_iter().enumerate() {
            let mut m = event_model(ResponseEventKind::Delivery);
            m.id = format!("ev_{i}");
            m.response_id = response.into();
            m.recipient = Some(who.into());
            m.channel = Some(channel.to_i32());
            m.delivered = Some(true);
            m.at = at;
            oncall_response_events::ActiveModel::from(m)
                .insert(&db)
                .await
                .unwrap();
        }

        let mut carried =
            deliveries_by_person_in(&db, "default", "team_1", 0, 10_000, &[(0, 2_000)])
                .await
                .unwrap();
        carried.sort();
        assert_eq!(
            carried,
            vec![
                ("ana@o2.ai".to_string(), 2, 1),
                ("bo@o2.ai".to_string(), 1, 1),
            ]
        );
    }

    /// One in-memory table holding `row`, for the compare-and-swap tests.
    async fn table_with(row: oncall_responses::Model) -> sea_orm::DatabaseConnection {
        use sea_orm::{Database, Schema};

        let db = Database::connect("sqlite::memory:").await.unwrap();
        let backend = db.get_database_backend();
        let stmt = Schema::new(backend).create_table_from_entity(oncall_responses::Entity);
        db.execute(backend.build(&stmt)).await.unwrap();
        oncall_responses::ActiveModel::from(row)
            .insert(&db)
            .await
            .unwrap();
        db
    }

    async fn row_in(db: &sea_orm::DatabaseConnection) -> Response {
        to_response(
            oncall_responses::Entity::find_by_id("resp_1")
                .one(db)
                .await
                .unwrap()
                .unwrap(),
        )
        .unwrap()
    }

    /// A re-page wins only against the row it read; an ack or a second join in between wins.
    #[tokio::test]
    async fn test_restarting_an_exhausted_page_is_a_compare_and_swap() {
        let now = 10_000_000_000;
        let exhausted = oncall_responses::Model {
            exhausted_at: Some(2_000),
            ..model()
        };
        let seen = to_response(exhausted.clone()).unwrap();

        // Two alerts join at once: the first restarts the ladder, the second finds it moved.
        let db = table_with(exhausted.clone()).await;
        assert!(
            restart_exhausted_in(&db, "default", &seen, now)
                .await
                .unwrap()
        );
        assert!(
            !restart_exhausted_in(&db, "default", &seen, now)
                .await
                .unwrap()
        );
        let after = row_in(&db).await;
        assert_eq!(
            after.ladder_run,
            Some(FIRST_LADDER_RUN + 1),
            "one restart, not two"
        );
        assert_eq!(after.exhausted_at, None);
        assert_eq!(after.ladder_anchor, Some(now));

        // Acknowledged, snoozed, or re-run and exhausted again after the read: the write loses.
        let acked = oncall_responses::Model {
            state: ResponseState::Acknowledged.to_i32(),
            acked_by: Some("ana@o2.ai".into()),
            acked_at: Some(5_000),
            ..exhausted.clone()
        };
        let snoozed = oncall_responses::Model {
            snoozed_until: Some(now + 1),
            ..exhausted.clone()
        };
        let rerun = oncall_responses::Model {
            ladder_run: Some(FIRST_LADDER_RUN + 1),
            ladder_anchor: Some(3_000),
            ..exhausted
        };
        for row in [acked, snoozed, rerun] {
            let db = table_with(row.clone()).await;
            assert!(
                !restart_exhausted_in(&db, "default", &seen, now)
                    .await
                    .unwrap()
            );
            assert_eq!(row_in(&db).await, to_response(row).unwrap());
        }
    }

    /// Releasing a leaver's page wins once, and never against a page someone else holds or closed.
    #[tokio::test]
    async fn test_releasing_an_acknowledgement_is_a_compare_and_swap() {
        let now = 10_000_000_000;
        let held = oncall_responses::Model {
            state: ResponseState::Acknowledged.to_i32(),
            acked_by: Some("ana@o2.ai".into()),
            acked_at: Some(5_000),
            snoozed_until: Some(now + 1),
            ..model()
        };

        let db = table_with(held.clone()).await;
        let released = release_acknowledgement_in(&db, "default", "resp_1", "ana@o2.ai", now)
            .await
            .unwrap()
            .expect("the holder's page is released");
        assert_eq!(
            released,
            Response {
                updated_at: released.updated_at,
                ..to_response(held.clone()).unwrap().handed_over(None, now)
            }
        );
        assert_eq!(
            release_acknowledgement_in(&db, "default", "resp_1", "ana@o2.ai", now)
                .await
                .unwrap(),
            None,
            "a second release finds nobody holding it"
        );
        assert_eq!(row_in(&db).await, released);

        // Taken over by someone else, or closed, after the leaver's scan: the write loses.
        let taken = oncall_responses::Model {
            acked_by: Some("bob@o2.ai".into()),
            ..held.clone()
        };
        let closed = oncall_responses::Model {
            state: ResponseState::Resolved.to_i32(),
            closed_at: Some(6_000),
            ..held
        };
        for row in [taken, closed] {
            let db = table_with(row.clone()).await;
            assert_eq!(
                release_acknowledgement_in(&db, "default", "resp_1", "ana@o2.ai", now)
                    .await
                    .unwrap(),
                None
            );
            assert_eq!(row_in(&db).await, to_response(row).unwrap());
        }
    }

    /// A leaver's open acknowledged pages are found org-wide or on one team, whatever the stored
    /// case.
    #[tokio::test]
    async fn test_open_pages_acknowledged_by_a_person_on_every_or_one_team() {
        let held = |id: &str, team: &str, holder: &str| oncall_responses::Model {
            id: id.into(),
            team_id: Some(team.into()),
            state: ResponseState::Acknowledged.to_i32(),
            acked_by: Some(holder.into()),
            acked_at: Some(5_000),
            ..model()
        };
        let db = table_with(held("resp_1", "team_1", "ana@o2.ai")).await;
        let rows = [
            held("resp_2", "team_2", "Ana@O2.ai"),
            held("resp_3", "team_1", "bob@o2.ai"),
            oncall_responses::Model {
                state: ResponseState::Resolved.to_i32(),
                closed_at: Some(6_000),
                ..held("resp_4", "team_1", "ana@o2.ai")
            },
            oncall_responses::Model {
                org_id: "other".into(),
                ..held("resp_5", "team_1", "ana@o2.ai")
            },
        ];
        for row in rows {
            oncall_responses::ActiveModel::from(row)
                .insert(&db)
                .await
                .unwrap();
        }

        for (team, expected) in [
            (None, vec!["resp_1", "resp_2"]),
            (Some("team_1"), vec!["resp_1"]),
            (Some("team_2"), vec!["resp_2"]),
            (Some("team_3"), vec![]),
        ] {
            let mut ids: Vec<String> =
                list_open_acknowledged_by_in(&db, "default", team, "ANA@o2.ai")
                    .await
                    .unwrap()
                    .into_iter()
                    .map(|r| r.id)
                    .collect();
            ids.sort();
            assert_eq!(ids, expected, "team {team:?}");
        }
    }

    /// The ladder clock starts once, at the first held page, and never on a closed record.
    #[tokio::test]
    async fn test_starting_the_ladder_clock_is_a_compare_and_swap() {
        let db = table_with(model()).await;
        let started = start_ladder_clock_in(&db, "default", "resp_1", 4_000)
            .await
            .unwrap()
            .expect("an unstarted clock starts");
        assert_eq!(started.ladder_anchor, Some(4_000));
        assert_eq!(
            start_ladder_clock_in(&db, "default", "resp_1", 7_000)
                .await
                .unwrap(),
            None,
            "a started clock is not moved"
        );
        assert_eq!(row_in(&db).await, started);

        let closed = oncall_responses::Model {
            state: ResponseState::Resolved.to_i32(),
            closed_at: Some(6_000),
            ..model()
        };
        let db = table_with(closed.clone()).await;
        assert_eq!(
            start_ladder_clock_in(&db, "default", "resp_1", 4_000)
                .await
                .unwrap(),
            None
        );
        assert_eq!(row_in(&db).await, to_response(closed).unwrap());
    }

    /// The pages list shows how far the current run climbed, not a run a re-page or handoff ended.
    #[tokio::test]
    async fn test_deepest_rung_counts_only_the_records_current_run() {
        use sea_orm::{Database, Schema};

        let db = Database::connect("sqlite::memory:").await.unwrap();
        let backend = db.get_database_backend();
        let stmt = Schema::new(backend).create_table_from_entity(oncall_response_events::Entity);
        db.execute(backend.build(&stmt)).await.unwrap();
        // (record, event run, rung): an old event stores no run, which means the first one.
        let pages = [
            ("resp_1", None, 900),
            ("resp_1", Some(1), 600),
            ("resp_1", Some(2), 0),
            ("resp_2", None, 300),
            ("resp_2", Some(1), 600),
        ];
        for (i, (record, run, rung)) in pages.into_iter().enumerate() {
            let mut m = event_model(ResponseEventKind::Page);
            m.id = format!("ev_{i}");
            m.response_id = record.into();
            m.ladder_run = run;
            m.rung_micros = Some(rung);
            oncall_response_events::ActiveModel::from(m)
                .insert(&db)
                .await
                .unwrap();
        }

        let deepest = deepest_rungs_in(&db, &[("resp_1".into(), 2), ("resp_2".into(), 1)])
            .await
            .unwrap();
        assert_eq!(
            deepest.get("resp_1"),
            Some(&0),
            "run 2 has only reached rung 0"
        );
        assert_eq!(
            deepest.get("resp_2"),
            Some(&600),
            "no stored run is the first run"
        );
    }

    const CLAIM_SEC: i64 = 1_000_000;

    fn claim_pair<'a>(response_id: &'a str, recipient: &'a str) -> DeliveryPair<'a> {
        DeliveryPair {
            response_id,
            ladder_run: FIRST_LADDER_RUN,
            rung_micros: 0,
            recipient,
            channel: Channel::Email,
        }
    }

    async fn claim(
        org_id: &str,
        pair: &DeliveryPair<'_>,
        retry_after_micros: i64,
    ) -> Option<Claim> {
        claim_delivery(org_id, pair, "o2-engine", "claimed", retry_after_micros)
            .await
            .unwrap()
    }

    /// Moves every ledger row of the record `micros` into the past, on the database's own values.
    async fn age(response_id: &str, micros: i64) {
        oncall_response_events::Entity::update_many()
            .col_expr(
                oncall_response_events::Column::At,
                Expr::col(oncall_response_events::Column::At).sub(micros),
            )
            .filter(oncall_response_events::Column::ResponseId.eq(response_id))
            .exec(get_orm_client_rw().await)
            .await
            .unwrap();
    }

    async fn pair_row(pair: &DeliveryPair<'_>) -> oncall_response_events::Model {
        oncall_response_events::Entity::find()
            .filter(oncall_response_events::Column::ResponseId.eq(pair.response_id))
            .filter(oncall_response_events::Column::Recipient.eq(pair.recipient))
            .one(get_orm_client_rw().await)
            .await
            .unwrap()
            .expect("the pair has a row")
    }

    /// The sender's outcome write, stamped with the claim it holds.
    async fn outcome(pair: &DeliveryPair<'_>, claim_at: i64, delivered: bool) {
        let event = ResponseEvent::new(ResponseEventKind::Delivery, claim_at, "o2-engine", "sent")
            .at_rung(pair.rung_micros)
            .in_run(pair.ladder_run)
            .delivered_to(pair.recipient, pair.channel, delivered);
        add_event(pair.response_id, &event).await.unwrap();
    }

    fn duplicates(org_id: &str) -> u64 {
        config::metrics::oncall::ONCALL_POSSIBLE_DUPLICATES
            .with_label_values(&[org_id, "email"])
            .get()
    }

    /// OF-8: the statement names its arm, and each claim hands back the `at` the row now holds.
    #[tokio::test]
    async fn test_a_claim_names_the_arm_that_took_the_pair() {
        if !crate::table::testing::meta_store().await {
            return;
        }
        let org = crate::table::testing::unique("claim_org");
        let record = crate::table::testing::unique("claim_rec");
        let pair = claim_pair(&record, "ana@example.com");
        let retry = 30 * CLAIM_SEC;

        let first = claim(&org, &pair, retry).await.expect("a new pair");
        assert_eq!(first.arm, ClaimArm::Inserted);
        let row = pair_row(&pair).await;
        assert_eq!((row.at, row.delivered), (first.claim_at, None));
        assert!(
            claim(&org, &pair, retry).await.is_none(),
            "a live claim is in flight"
        );

        outcome(&pair, first.claim_at, false).await;
        assert_eq!(pair_row(&pair).await.delivered, Some(false));
        assert!(
            claim(&org, &pair, retry).await.is_none(),
            "a just-failed attempt's retry is not due"
        );
        age(&record, 31 * CLAIM_SEC).await;
        let retried = claim(&org, &pair, retry).await.expect("the retry is due");
        assert_eq!(retried.arm, ClaimArm::Failed);
        let row = pair_row(&pair).await;
        assert_eq!((row.at, row.delivered), (retried.claim_at, None));

        let before = duplicates(&org);
        age(&record, 31 * CLAIM_SEC).await;
        let expired = claim(&org, &pair, retry).await.expect("the claim expired");
        assert_eq!(expired.arm, ClaimArm::Expired);
        assert_eq!(pair_row(&pair).await.at, expired.claim_at);
        assert_eq!(duplicates(&org), before + 1);

        outcome(&pair, expired.claim_at, true).await;
        age(&record, 3_600 * CLAIM_SEC).await;
        assert!(
            claim(&org, &pair, retry).await.is_none(),
            "a landed page is never claimed again"
        );
        assert_eq!(pair_row(&pair).await.delivered, Some(true));
        assert_eq!(duplicates(&org), before + 1);
    }

    /// OF-9 `claim_uses_db_clock`: T1 on node 1 holds a claim stamped on node 1's clock (here
    /// the database's); T2 on a node 20 s ahead cannot take it at 5 s or 15 s old.
    #[tokio::test]
    async fn test_claim_uses_db_clock() {
        if !crate::table::testing::meta_store().await {
            return;
        }
        let org = crate::table::testing::unique("clock_org");
        let record = crate::table::testing::unique("clock_rec");
        let pair = claim_pair(&record, "ana@example.com");
        let t1 = claim(&org, &pair, 30 * CLAIM_SEC).await.expect("T1 claims");
        assert!(
            (t1.claim_at - now_micros()).abs() < 60 * CLAIM_SEC,
            "claim_at is a clock reading"
        );
        for (age_secs, taken) in [(5, false), (15, false), (31, true)] {
            oncall_response_events::Entity::update_many()
                .col_expr(
                    oncall_response_events::Column::At,
                    Expr::value(now_micros() - age_secs * CLAIM_SEC),
                )
                .filter(oncall_response_events::Column::ResponseId.eq(record.as_str()))
                .exec(get_orm_client_rw().await)
                .await
                .unwrap();
            let t2 = claim(&org, &pair, 30 * CLAIM_SEC).await;
            assert_eq!(t2.is_some(), taken, "T1's claim {age_secs} s old: {t2:?}");
            if let Some(t2) = t2 {
                assert_eq!(t2.arm, ClaimArm::Expired);
            }
        }
    }

    /// Resolved 2: a claim statement that fails is an error, never "no claim".
    #[tokio::test]
    async fn test_a_failed_claim_statement_is_an_error_not_none() {
        let db = sea_orm::Database::connect("sqlite::memory:").await.unwrap();
        let pair = claim_pair("resp_1", "ana@example.com");
        assert!(
            claim_delivery_in(&db, &pair, "o2-engine", "claimed", 0)
                .await
                .is_err()
        );
    }

    /// The outcome write is stamped with its claim, so a claimant whose claim was taken over
    /// cannot mark the new claimant's attempt failed.
    #[tokio::test]
    async fn test_an_outcome_applies_only_under_its_own_claim() {
        if !crate::table::testing::meta_store().await {
            return;
        }
        let org = crate::table::testing::unique("outcome_org");
        let record = crate::table::testing::unique("outcome_rec");
        let pair = claim_pair(&record, "ana@example.com");
        let t1 = claim(&org, &pair, 30 * CLAIM_SEC).await.unwrap();
        age(&record, 31 * CLAIM_SEC).await;
        // SQLite's clock has millisecond precision; two claims in one millisecond share a stamp.
        tokio::time::sleep(std::time::Duration::from_millis(2)).await;
        let t2 = claim(&org, &pair, 30 * CLAIM_SEC).await.unwrap();
        assert_eq!(t2.arm, ClaimArm::Expired);
        assert_ne!(t1.claim_at, t2.claim_at);

        outcome(&pair, t1.claim_at, false).await;
        let row = pair_row(&pair).await;
        assert_eq!((row.at, row.delivered), (t2.claim_at, None));
        outcome(&pair, t2.claim_at, false).await;
        assert_eq!(pair_row(&pair).await.delivered, Some(false));
    }

    /// Restoring an expired lease timestamp must never restore the displaced ownership.
    #[tokio::test]
    async fn test_a_release_gives_back_only_its_own_pending_claim() {
        if !crate::table::testing::meta_store().await {
            return;
        }
        let org = crate::table::testing::unique("release_org");
        let record = crate::table::testing::unique("release_rec");
        let retry = 30 * CLAIM_SEC;
        let pair = claim_pair(&record, "ana@example.com");
        let first = claim(&org, &pair, retry).await.unwrap();
        let stranger = Claim {
            token: ider::uuid(),
            ..first.clone()
        };
        assert!(
            !release_delivery_claim(&org, &pair, &stranger)
                .await
                .unwrap(),
            "another claim's token"
        );
        assert!(release_delivery_claim(&org, &pair, &first).await.unwrap());
        let before = duplicates(&org);
        let again = claim(&org, &pair, retry).await.expect("claimed fresh");
        assert_eq!(again.arm, ClaimArm::Inserted);
        assert_eq!(duplicates(&org), before);

        // T1's claim, aged past the expiry, was taken by T2: T1's release must not drop T2's.
        age(&record, 31 * CLAIM_SEC).await;
        let expired = pair_row(&pair).await;
        assert_eq!(expired.claim_token.as_deref(), Some(again.token.as_str()));
        let displaced = Claim {
            claim_at: expired.at,
            ..again
        };
        let taken = claim(&org, &pair, retry).await.unwrap();
        assert_eq!(taken.arm, ClaimArm::Expired);
        assert!(
            !release_delivery_claim(&org, &pair, &displaced)
                .await
                .unwrap()
        );
        let row = pair_row(&pair).await;
        assert_eq!((row.at, row.delivered), (taken.claim_at, None));
        assert_eq!(row.id, expired.id);
        assert_ne!(row.claim_token, expired.claim_token);

        // T2 releases its expired-arm claim: the old pending stamp is back, so it stays expired.
        assert!(release_delivery_claim(&org, &pair, &taken).await.unwrap());
        let row = pair_row(&pair).await;
        assert_eq!((row.at, row.delivered), (expired.at, None));
        assert!(
            renew_delivery_claim(&pair, &displaced)
                .await
                .unwrap()
                .is_none()
        );
        assert!(renew_delivery_claim(&pair, &taken).await.unwrap().is_none());
        let retaken = claim(&org, &pair, retry).await.expect("still expired");
        assert_eq!(retaken.arm, ClaimArm::Expired);

        let landed = claim_pair(&record, "bo@example.com");
        let sent = claim(&org, &landed, retry).await.unwrap();
        outcome(&landed, sent.claim_at, true).await;
        assert!(!release_delivery_claim(&org, &landed, &sent).await.unwrap());
        assert_eq!(pair_row(&landed).await.delivered, Some(true));

        // A failed attempt retried through the `Failed` arm and released keeps its failed row.
        let failed = claim_pair(&record, "cy@example.com");
        let tried = claim(&org, &failed, retry).await.unwrap();
        outcome(&failed, tried.claim_at, false).await;
        age(&record, 31 * CLAIM_SEC).await;
        let failed_at = pair_row(&failed).await.at;
        let retried = claim(&org, &failed, retry).await.unwrap();
        assert_eq!(retried.arm, ClaimArm::Failed);
        assert!(
            release_delivery_claim(&org, &failed, &retried)
                .await
                .unwrap()
        );
        let row = pair_row(&failed).await;
        assert_eq!((row.at, row.delivered), (failed_at, Some(false)));
    }

    #[tokio::test]
    async fn a_released_retry_preserves_the_previous_delivery_details() {
        if !crate::table::testing::meta_store().await {
            return;
        }
        let org = crate::table::testing::unique("retry_details_org");
        let record = crate::table::testing::unique("retry_details_resp");
        let pair = claim_pair(&record, "ana@example.com");
        let retry_after = 30 * CLAIM_SEC;
        let first = claim(&org, &pair, retry_after).await.unwrap();
        outcome(&pair, first.claim_at, false).await;
        age(&record, 31 * CLAIM_SEC).await;
        let prior = pair_row(&pair).await;

        let retry = claim_delivery(&org, &pair, "retry-sender", "retry body", retry_after)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(retry.arm, ClaimArm::Failed);
        assert!(release_delivery_claim(&org, &pair, &retry).await.unwrap());

        let restored = pair_row(&pair).await;
        assert_eq!(
            (
                restored.at,
                restored.delivered,
                restored.actor,
                restored.body
            ),
            (prior.at, prior.delivered, prior.actor, prior.body)
        );
    }

    /// Two senders claim one pair at once; exactly one wins, on either store.
    #[tokio::test]
    async fn test_two_claims_of_one_pair_take_it_once() {
        use sea_orm::TransactionTrait;

        if !crate::table::testing::meta_store().await {
            return;
        }
        let org = crate::table::testing::unique("race_org");
        let side = |record: String, race: Option<crate::race::Barriers>| async move {
            let pair = claim_pair(&record, "ana@example.com");
            let tx = get_orm_client_rw().await.begin().await.unwrap();
            let claim = match race {
                Some(race) => {
                    race.run(claim_delivery_in(&tx, &pair, "o2-engine", "claimed", 0))
                        .await
                }
                None => claim_delivery_in(&tx, &pair, "o2-engine", "claimed", 0).await,
            }
            .unwrap();
            tx.commit().await.unwrap();
            claim
        };
        let store: config::meta::meta_store::MetaStore =
            config::get_config().common.meta_store.as_str().into();
        if store == config::meta::meta_store::MetaStore::PostgreSQL {
            let record = crate::table::testing::unique(&org);
            let race = crate::race::Barriers::new();
            race.arm("claim_delivery.before_claim", 2);
            let a = tokio::spawn(side(record.clone(), Some(race.clone())));
            let b = tokio::spawn(side(record.clone(), Some(race.clone())));
            let (a, b) = (a.await.unwrap(), b.await.unwrap());
            race.assert_all_met();
            assert_eq!(
                [&a, &b].into_iter().flatten().count(),
                1,
                "exactly one claim: {a:?} {b:?}"
            );
            return;
        }
        let runs = crate::race::in_both_orders(|_| {
            let record = crate::table::testing::unique(&org);
            async move { (side(record.clone(), None), side(record, None)) }
        })
        .await;
        for run in runs {
            let first = match run.order {
                crate::race::Order::AThenB => (&run.a, &run.b),
                crate::race::Order::BThenA => (&run.b, &run.a),
            };
            assert_eq!(
                first.0.as_ref().map(|c| c.arm),
                Some(ClaimArm::Inserted),
                "{run:?}"
            );
            assert!(first.1.is_none(), "{run:?}");
        }
    }

    /// M150 (3): the ledger page and count, delivery health, per-person load and the inbox
    /// leave out a pending claim.
    #[tokio::test]
    async fn test_readers_leave_out_a_pending_claim() {
        if !crate::table::testing::meta_store().await {
            return;
        }
        let org = crate::table::testing::unique("readers_org");
        let record = crate::table::testing::unique("readers_rec");
        let mut row = model();
        row.id = record.clone();
        row.org_id = org.clone();
        row.team_id = Some("team_r".into());
        oncall_responses::ActiveModel::from(row)
            .insert(get_orm_client_rw().await)
            .await
            .unwrap();
        let landed = claim_pair(&record, "ana@example.com");
        let failed = claim_pair(&record, "bob@example.com");
        let pending = claim_pair(&record, "carol@example.com");
        for (pair, delivered) in [
            (&landed, Some(true)),
            (&failed, Some(false)),
            (&pending, None),
        ] {
            let c = claim(&org, pair, 30 * CLAIM_SEC).await.unwrap();
            if let Some(delivered) = delivered {
                outcome(pair, c.claim_at, delivered).await;
            }
        }

        let page = list_deliveries_page(&record, 100, 0).await.unwrap();
        let who: Vec<_> = page.iter().filter_map(|e| e.recipient.as_deref()).collect();
        assert_eq!(who.len(), 2, "{who:?}");
        assert!(!who.contains(&"carol@example.com"));
        assert_eq!(count_deliveries(&record).await.unwrap(), 2);

        let health = delivery_health(&org, "team_r", 0).await.unwrap();
        assert_eq!(health.len(), 2, "{health:?}");
        assert!(!health.contains_key(&("carol@example.com".to_string(), Channel::Email)));

        let load = deliveries_by_person(&org, "team_r", 0, i64::MAX, &[(0, i64::MAX)])
            .await
            .unwrap();
        assert_eq!(load.len(), 2, "{load:?}");
        assert!(load.iter().all(|(who, ..)| who != "carol@example.com"));

        let q = super::super::oncall_deliveries::InboxQuery::default();
        let inbox = |who: &'static str| {
            let (org, q) = (org.clone(), q.clone());
            async move {
                let list = super::super::oncall_deliveries::list_for_user(&org, who, &q, 10, 0)
                    .await
                    .unwrap();
                let count = super::super::oncall_deliveries::count_for_user(&org, who, &q)
                    .await
                    .unwrap();
                (list.len(), count)
            }
        };
        assert_eq!(inbox("ana@example.com").await, (1, 1));
        assert_eq!(inbox("carol@example.com").await, (0, 0));
    }
    async fn ownership_backends() -> Vec<sea_orm::DatabaseConnection> {
        let dbs = crate::table::migration::sqlite_and_postgres_for_test("page_ownership").await;
        for db in &dbs {
            let backend = db.get_database_backend();
            let schema = sea_orm::Schema::new(backend);
            for stmt in [
                schema.create_table_from_entity(oncall_responses::Entity),
                schema.create_table_from_entity(super::super::entity::alert_incidents::Entity),
                schema.create_table_from_entity(super::super::entity::incident_events::Entity),
            ] {
                db.execute(backend.build(&stmt)).await.unwrap();
            }
        }
        dbs
    }

    async fn owned_orphan_page(db: &sea_orm::DatabaseConnection, id: &str, explicit: bool) {
        use config::meta::alerts::incidents::IncidentEvent;

        use super::super::{entity::alert_incidents as incidents, incident_events};

        incidents::ActiveModel {
            id: Set(id.to_string()),
            org_id: Set("default".to_string()),
            number: Set(None),
            status: Set("open".to_string()),
            severity: Set("P2".to_string()),
            group_values: Set(serde_json::json!({})),
            key_type: Set("service".to_string()),
            first_alert_at: Set(100),
            last_alert_at: Set(100),
            alert_count: Set(1),
            assigned_to: Set(Some("ana".to_string())),
            created_at: Set(100),
            updated_at: Set(100),
            ..Default::default()
        }
        .insert(db)
        .await
        .unwrap();
        let assignment = if explicit {
            IncidentEvent::assignment_changed(None, Some("ana".into()), "ana")
        } else {
            IncidentEvent::assignment_changed_via_ack(None, Some("ana".into()), "ana")
        };
        incident_events::append_with(db, "default", id, assignment)
            .await
            .unwrap();
        let mut page = model();
        page.id = id.to_string();
        page.incident_id = Some(id.to_string());
        page.state = ResponseState::Acknowledged.to_i32();
        page.acked_by = Some("ana".to_string());
        page.acked_at = Some(500);
        oncall_responses::ActiveModel::from(page)
            .insert(db)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn gaps_a_g2_ack_retry_rechecks_case_under_the_page_restart_lock() {
        use super::super::{
            alert_incidents::CaseChanged, entity::alert_incidents as incidents, incident_events,
        };
        use crate::race::Barriers;

        for db in ownership_backends().await {
            let id = "ack_retry_case";
            let org = "default";
            owned_orphan_page(&db, id, false).await;
            let before = oncall_responses::Entity::find_by_id(id)
                .one(&db)
                .await
                .unwrap()
                .unwrap();
            let race = Barriers::new();
            let after_read = "oncall_responses.handoff_after_read";
            let before_write = "oncall_responses.handoff_before_write";
            race.arm(after_read, 2).arm(before_write, 2);
            let retry = race.run(
                CaseFence {
                    checked_case: false,
                }
                .run(CaseFence::run_ack_effects(
                    org,
                    id,
                    hand_over_as_in(
                        &db,
                        org,
                        id,
                        HandoffEdit {
                            to_team_id: None,
                            expected_holder: Some("ana"),
                            actor: Some("ana"),
                            now: 10_000,
                        },
                    ),
                )),
            );
            let promote = async {
                race.wait(after_read).await;
                incidents::Entity::update_many()
                    .col_expr(incidents::Column::SecurityCase, Expr::value(true))
                    .filter(incidents::Column::Id.eq(id))
                    .exec(&db)
                    .await
                    .unwrap();
                race.wait(before_write).await;
            };
            let (result, ()) = tokio::join!(retry, promote);
            race.assert_all_met();
            assert!(matches!(result, Err(Error::OtherError(error)) if error.is::<CaseChanged>()));
            assert_eq!(
                oncall_responses::Entity::find_by_id(id)
                    .one(&db)
                    .await
                    .unwrap()
                    .unwrap(),
                before
            );
            let incident = incidents::Entity::find_by_id(id)
                .one(&db)
                .await
                .unwrap()
                .unwrap();
            assert!(incident.security_case);
            assert_eq!(incident.assigned_to.as_deref(), Some("ana"));
            assert_eq!(
                incident_events::get_with(&db, org, id).await.unwrap().len(),
                1
            );
        }
    }

    #[tokio::test]
    async fn orphan_unack_handoff_and_resolve_clear_only_the_actors_ack_set_lead() {
        use super::super::{entity::alert_incidents as incidents, incident_events};

        for db in ownership_backends().await {
            for action in ["unack", "handoff", "resolve"] {
                for (explicit, actor, clears) in [
                    (false, "ana", true),
                    (true, "ana", false),
                    (false, "bo", false),
                ] {
                    let id = format!("{action}_{explicit}_{actor}");
                    owned_orphan_page(&db, &id, explicit).await;
                    let after = if action == "resolve" {
                        resolve_in(
                            &db,
                            "default",
                            &id,
                            PageResolution {
                                actor: Some(actor),
                                cause: None,
                                note: None,
                            },
                        )
                        .await
                        .unwrap()
                        .unwrap()
                    } else {
                        hand_over_as_in(
                            &db,
                            "default",
                            &id,
                            HandoffEdit {
                                to_team_id: (action == "handoff").then_some("team_2"),
                                expected_holder: (action == "unack").then_some("ana"),
                                actor: Some(actor),
                                now: 10_000,
                            },
                        )
                        .await
                        .unwrap()
                        .unwrap()
                    };
                    assert_eq!(
                        after.state,
                        if action == "resolve" {
                            ResponseState::Resolved
                        } else {
                            ResponseState::Triggered
                        }
                    );
                    let lead = incidents::Entity::find_by_id(&id)
                        .one(&db)
                        .await
                        .unwrap()
                        .unwrap();
                    assert_eq!(lead.assigned_to.is_none(), clears, "{id}");
                    assert_eq!(
                        incident_events::get_with(&db, "default", &id)
                            .await
                            .unwrap()
                            .len(),
                        if clears { 2 } else { 1 }
                    );
                }
            }
        }
    }

    #[tokio::test]
    async fn a_page_clear_that_loses_its_holder_guard_rolls_back_lead_and_event() {
        use super::super::{entity::alert_incidents as incidents, incident_events};

        for db in ownership_backends().await {
            owned_orphan_page(&db, "lost", false).await;
            let before = incident_events::seq_with(&db, "default", "lost")
                .await
                .unwrap();
            let result = hand_over_as_in(
                &db,
                "default",
                "lost",
                HandoffEdit {
                    to_team_id: None,
                    expected_holder: Some("bo"),
                    actor: Some("ana"),
                    now: 10_000,
                },
            )
            .await
            .unwrap();
            assert!(result.is_none());
            let lead = incidents::Entity::find_by_id("lost")
                .one(&db)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(lead.assigned_to.as_deref(), Some("ana"));
            assert_eq!(
                incident_events::seq_with(&db, "default", "lost")
                    .await
                    .unwrap(),
                before
            );
            let page = oncall_responses::Entity::find_by_id("lost")
                .one(&db)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(page.acked_by.as_deref(), Some("ana"));
            assert_eq!(page.state, ResponseState::Acknowledged.to_i32());
        }
    }

    #[tokio::test]
    async fn a_failed_orphan_assignment_event_preserves_the_page_and_lead() {
        use super::super::entity::alert_incidents as incidents;

        for db in ownership_backends().await {
            owned_orphan_page(&db, "failed", false).await;
            let before = oncall_responses::Entity::find_by_id("failed")
                .one(&db)
                .await
                .unwrap()
                .unwrap();
            db.execute_unprepared("DROP TABLE incident_events")
                .await
                .unwrap();
            assert!(
                hand_over_as_in(
                    &db,
                    "default",
                    "failed",
                    HandoffEdit {
                        to_team_id: None,
                        expected_holder: Some("ana"),
                        actor: Some("ana"),
                        now: 10_000,
                    }
                )
                .await
                .is_err()
            );
            assert_eq!(
                oncall_responses::Entity::find_by_id("failed")
                    .one(&db)
                    .await
                    .unwrap()
                    .unwrap(),
                before
            );
            assert_eq!(
                incidents::Entity::find_by_id("failed")
                    .one(&db)
                    .await
                    .unwrap()
                    .unwrap()
                    .assigned_to
                    .as_deref(),
                Some("ana")
            );
        }
    }
    #[tokio::test]
    async fn stale_resolve_and_handoff_snapshots_return_conflict_and_preserve_the_newer_page() {
        use std::sync::Arc;

        use super::super::{entity::alert_incidents as incidents, incident_events};
        use crate::race::Barriers;

        for db in ownership_backends().await {
            let db = Arc::new(db);
            for (action, mutation) in [
                ("resolve", "ack"),
                ("resolve", "snooze"),
                ("handoff", "ack"),
                ("handoff", "snooze"),
                ("unack", "snooze"),
                ("closed_resolve", "reopen"),
            ] {
                let id = format!("stale_{action}_{mutation}");
                owned_orphan_page(&db, &id, false).await;
                if action == "closed_resolve" {
                    oncall_responses::Entity::update_many()
                        .col_expr(
                            oncall_responses::Column::State,
                            Expr::value(ResponseState::Resolved.to_i32()),
                        )
                        .col_expr(oncall_responses::Column::ClosedAt, Expr::value(2_000))
                        .filter(oncall_responses::Column::Id.eq(&id))
                        .exec(db.as_ref())
                        .await
                        .unwrap();
                }
                let (read, proceed) = if action == "resolve" || action == "closed_resolve" {
                    (
                        "oncall_responses.resolve_after_read",
                        "oncall_responses.resolve_before_write",
                    )
                } else {
                    (
                        "oncall_responses.handoff_after_read",
                        "oncall_responses.handoff_before_write",
                    )
                };
                let race = Barriers::new();
                race.arm(read, 2);
                race.arm(proceed, 2);
                let pending = {
                    let (db, race, id) = (db.clone(), race.clone(), id.clone());
                    tokio::spawn(async move {
                        race.run(async {
                            if action == "resolve" || action == "closed_resolve" {
                                resolve_in(
                                    db.as_ref(),
                                    "default",
                                    &id,
                                    PageResolution {
                                        actor: Some("ana"),
                                        cause: None,
                                        note: None,
                                    },
                                )
                                .await
                            } else {
                                hand_over_as_in(
                                    db.as_ref(),
                                    "default",
                                    &id,
                                    HandoffEdit {
                                        to_team_id: (action == "handoff").then_some("team_2"),
                                        expected_holder: (action == "unack").then_some("ana"),
                                        actor: Some("ana"),
                                        now: 10_000,
                                    },
                                )
                                .await
                            }
                        })
                        .await
                    })
                };
                race.wait(read).await;
                let mut update = oncall_responses::Entity::update_many()
                    .col_expr(oncall_responses::Column::UpdatedAt, next_revision(3_000));
                update = match mutation {
                    "ack" => update
                        .col_expr(oncall_responses::Column::AckedBy, Expr::value("bo"))
                        .col_expr(oncall_responses::Column::AckedAt, Expr::value(3_000)),
                    "snooze" => {
                        update.col_expr(oncall_responses::Column::SnoozedUntil, Expr::value(30_000))
                    }
                    "reopen" => update
                        .col_expr(
                            oncall_responses::Column::State,
                            Expr::value(ResponseState::Triggered.to_i32()),
                        )
                        .col_expr(
                            oncall_responses::Column::ClosedAt,
                            Expr::value(Option::<i64>::None),
                        ),
                    _ => panic!("unexpected mutation"),
                };
                update
                    .filter(oncall_responses::Column::Id.eq(&id))
                    .exec(db.as_ref())
                    .await
                    .unwrap();
                let page = oncall_responses::Entity::find_by_id(&id)
                    .one(db.as_ref())
                    .await
                    .unwrap()
                    .unwrap();
                let lead = incidents::Entity::find_by_id(&id)
                    .one(db.as_ref())
                    .await
                    .unwrap()
                    .unwrap();
                let seq = incident_events::seq_with(db.as_ref(), "default", &id)
                    .await
                    .unwrap();
                race.wait(proceed).await;
                let error = pending.await.unwrap().unwrap_err();
                race.assert_all_met();
                let Error::OtherError(error) = error else {
                    panic!("a revision loss must return a typed conflict");
                };
                assert_eq!(
                    error
                        .downcast_ref::<ResponseConflict>()
                        .unwrap()
                        .response_id,
                    id
                );
                assert_eq!(
                    oncall_responses::Entity::find_by_id(&id)
                        .one(db.as_ref())
                        .await
                        .unwrap()
                        .unwrap(),
                    page
                );
                assert_eq!(
                    incidents::Entity::find_by_id(&id)
                        .one(db.as_ref())
                        .await
                        .unwrap()
                        .unwrap(),
                    lead
                );
                assert_eq!(
                    incident_events::seq_with(db.as_ref(), "default", &id)
                        .await
                        .unwrap(),
                    seq
                );
            }
        }
    }

    #[tokio::test]
    async fn a_repeated_resolve_keeps_the_original_close_and_cause() {
        for db in ownership_backends().await {
            owned_orphan_page(&db, "repeated_resolve", false).await;
            let first = resolve_in(
                &db,
                "default",
                "repeated_resolve",
                PageResolution {
                    actor: Some("ana"),
                    cause: None,
                    note: Some("fixed"),
                },
            )
            .await
            .unwrap()
            .unwrap();
            let second = resolve_in(
                &db,
                "default",
                "repeated_resolve",
                PageResolution {
                    actor: Some("ana"),
                    cause: None,
                    note: None,
                },
            )
            .await
            .unwrap()
            .unwrap();
            assert_eq!(second.closed_at, first.closed_at);
            assert_eq!(second.cause_note, first.cause_note);
            assert_eq!(second.state, ResponseState::Resolved);
        }
    }
}
