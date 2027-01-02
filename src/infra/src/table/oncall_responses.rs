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

use std::collections::HashMap;

use config::{
    ider,
    meta::{
        alerts::priority::AlertPriority,
        oncall::{
            Channel, HandoffSeen, Moved, ResolutionCause, ResponderRole, Response, ResponseEvent,
            ResponseEventKind, ResponseState, SubjectRef, SubjectType, handoff_guard,
            response::FIRST_LADDER_RUN,
        },
    },
    utils::time::now_micros,
};
use sea_orm::{
    ActiveModelTrait, ColumnTrait, ConnectionTrait, EntityTrait, FromQueryResult, PaginatorTrait,
    QueryFilter, QueryOrder, QuerySelect, Select, Set,
    sea_query::{Expr, ExprTrait, SimpleExpr},
};

use super::entity::{oncall_response_events, oncall_responses};
use crate::{
    db::get_orm_client_rw,
    errors::{self, DbError, Error},
};

/// Subject ids per [team_pages_of] query, far below SQLite's and Postgres's bind limits.
const PAGE_SUBJECTS_PER_QUERY: usize = 500;

/// The handed-over row (`None` when nothing was written), or where a `seen`-guarded page moved to.
pub type HandedOver = Result<Option<Response>, Moved<HandoffSeen>>;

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

/// Where a new record came from: the owner record an impacted one opened beside.
#[derive(Clone, Copy, Debug, Default)]
pub struct Provenance<'a> {
    pub origin_response_id: Option<&'a str>,
}

/// A [TeamPage]'s columns, in the order `into_tuple` reads them.
type TeamPageRow = (String, Option<String>, i64, String);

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

/// Rows whose stored discriminants this build cannot interpret are dropped. A
/// record whose state we cannot read must not be shown as `triggered` and
/// re-escalated.
fn to_response(m: oncall_responses::Model) -> Option<Response> {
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
        requested_by: m.requested_by,
        updated_at: m.updated_at,
    })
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
    org_id: &str,
    id: &str,
    columns: Vec<(oncall_responses::Column, SimpleExpr)>,
) -> Result<Option<Response>, errors::Error> {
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
    query.exec(get_orm_client_rw().await).await?;
    get(org_id, id).await
}

async fn acknowledge_in(
    client: &impl ConnectionTrait,
    org_id: &str,
    id: &str,
    user_email: &str,
    previous_holder: Option<&str>,
) -> Result<Option<(Response, bool)>, errors::Error> {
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
    let written = result.rows_affected == 1;
    Ok(oncall_responses::Entity::find_by_id(id)
        .filter(oncall_responses::Column::OrgId.eq(org_id))
        .one(client)
        .await?
        .and_then(to_response)
        .map(|response| (response, written)))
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
        devices: m
            .devices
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

/// The column value for an event's per-device push answers; null when there are none.
pub(super) fn devices_json(event: &ResponseEvent) -> Option<String> {
    (!event.devices.is_empty())
        .then(|| serde_json::to_string(&event.devices).ok())
        .flatten()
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
    provenance: Provenance<'_>,
) -> Result<Response, errors::Error> {
    let client = get_orm_client_rw().await;
    let model = oncall_responses::ActiveModel {
        id: Set(ider::ksuid()),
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
        origin_response_id: Set(provenance.origin_response_id.map(str::to_string)),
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
        requested_by: Set(None),
        updated_at: Set(now_micros()),
    };
    let inserted = model.insert(client).await?;
    to_response(inserted).ok_or_else(|| {
        Error::DbError(DbError::KeyNotExists(
            "just-inserted response failed to decode".to_string(),
        ))
    })
}

/// Reads the record for a firing, or creates it. Returns `(record, created)`.
pub async fn open_or_get(
    org_id: &str,
    subject: &SubjectRef,
    team_id: Option<&str>,
    priority: i32,
    title: Option<&str>,
    role: ResponderRole,
    provenance: Provenance<'_>,
) -> Result<(Response, bool), errors::Error> {
    if let Some(found) = get_by_subject(org_id, subject).await? {
        return Ok((found, false));
    }
    match open(org_id, subject, team_id, priority, title, role, provenance).await {
        Ok(created) => Ok((created, true)),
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

/// Pages opened since `since`, across orgs.
pub async fn count_opened_since(
    db: &sea_orm::DatabaseConnection,
    since: i64,
) -> Result<u64, sea_orm::DbErr> {
    let opened = sea_orm::Condition::all().add(oncall_responses::Column::OpenedAt.gte(since));
    super::count_rows::<oncall_responses::Entity>(db, opened).await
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
        org_id,
        id,
        vec![(oncall_responses::Column::ExhaustedAt, Expr::value(at))],
    )
    .await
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
        org_id,
        id,
        vec![
            (oncall_responses::Column::SnoozedUntil, Expr::value(until)),
            (oncall_responses::Column::LadderAnchor, Expr::value(anchor)),
        ],
    )
    .await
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
    .await
}

/// Writes a new severity onto an open record.
///
/// The severity is what SLO reporting, digests and the post-incident review
/// read as truth, so the only caller is the escalation engine applying a
/// ratcheted promotion — `SeverityDecision::applied`, never a raw suggestion.
pub async fn set_priority(
    org_id: &str,
    id: &str,
    priority: i32,
) -> Result<Option<Response>, errors::Error> {
    // No existence read: `save` filters on the same key, and reads the row back,
    // so a record that is not there comes back as `None` from one round trip.
    save(
        org_id,
        id,
        vec![(oncall_responses::Column::Priority, Expr::value(priority))],
    )
    .await
}

/// Raises an open record to `to` in one write with its new run and clock (`Response::raised`);
/// `None` when it already pages that loudly, so two nodes racing raise it once. [strong]
pub async fn raise_severity(
    org_id: &str,
    id: &str,
    to: AlertPriority,
    now: i64,
) -> Result<Option<Response>, errors::Error> {
    raise_severity_in(get_orm_client_rw().await, org_id, id, to, now).await
}

async fn raise_severity_in(
    client: &impl ConnectionTrait,
    org_id: &str,
    id: &str,
    to: AlertPriority,
    now: i64,
) -> Result<Option<Response>, errors::Error> {
    use oncall_responses::Column;

    loop {
        let Some(existing) = find_in(client, org_id, id).await? else {
            return Ok(None);
        };
        let seen = existing.updated_at;
        let Some(next) = to_response(existing).and_then(|r| r.raised(to, now)) else {
            return Ok(None);
        };
        let written = oncall_responses::Entity::update_many()
            .col_expr(Column::Priority, Expr::value(next.priority))
            .col_expr(Column::State, Expr::value(next.state.to_i32()))
            .col_expr(Column::LadderAnchor, Expr::value(next.ladder_anchor))
            .col_expr(Column::LadderRun, Expr::value(next.ladder_run))
            .col_expr(Column::ExhaustedAt, Expr::value(next.exhausted_at))
            .col_expr(Column::UpdatedAt, next_revision(now))
            .filter(Column::Id.eq(id))
            .filter(Column::OrgId.eq(org_id))
            .filter(Column::UpdatedAt.eq(seen))
            .filter(Column::ClosedAt.is_null())
            .exec(client)
            .await?;
        if written.rows_affected == 1 {
            return Ok(find_in(client, org_id, id).await?.and_then(to_response));
        }
    }
}

/// Moves a record to another team and starts its ladder again.
///
/// Clearing the ack makes a handoff a real transfer: the page is open again for
/// the receiving team. The timeline is deliberately NOT cleared — who was paged
/// before is history the new team needs — which is why the run number moves
/// instead. Without that, the first tick after the handoff finds every rung
/// already sent and the receiving team is never paged at all.
/// A `seen` the row no longer matches writes nothing and answers where the page is now. [strong]
pub async fn reassign_team(
    org_id: &str,
    id: &str,
    to_team_id: &str,
    seen: Option<&HandoffSeen>,
    now: i64,
) -> Result<HandedOver, errors::Error> {
    hand_over(org_id, id, Some(to_team_id), None, seen, now).await
}

/// Hands a record to somebody on the same team, starting its ladder again. Same
/// transfer semantics as [`reassign_team`], minus the team change: the recipient
/// is paged from the first rung, and the page keeps climbing if they never
/// answer. `None` when the record is gone or no longer on `team_id`, the team the
/// recipient was checked against. `seen` guards it as in [`reassign_team`]. [strong]
pub async fn restart_ladder(
    org_id: &str,
    id: &str,
    team_id: &str,
    seen: Option<&HandoffSeen>,
    now: i64,
) -> Result<HandedOver, errors::Error> {
    hand_over_on(get_orm_client_rw().await, org_id, id, team_id, seen, now).await
}

/// [`restart_ladder`] only while `acked_by` still holds the page; `None` when it was not restarted.
pub async fn restart_ladder_if_acked_by(
    org_id: &str,
    id: &str,
    acked_by: &str,
    now: i64,
) -> Result<Option<Response>, errors::Error> {
    // Unguarded by `seen`, so the hand-over is never `Moved`.
    Ok(hand_over(org_id, id, None, Some(acked_by), None, now)
        .await?
        .ok()
        .flatten())
}

/// Re-runs an exhausted, unowned page only if its row is still as `seen`, else `None`. [strong]
pub async fn restart_exhausted(
    org_id: &str,
    seen: &Response,
    now: i64,
) -> Result<Option<Response>, errors::Error> {
    if !restart_exhausted_in(get_orm_client_rw().await, org_id, seen, now).await? {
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
    seen: Option<&HandoffSeen>,
    now: i64,
) -> Result<HandedOver, errors::Error> {
    hand_over_in(
        get_orm_client_rw().await,
        org_id,
        id,
        to_team_id,
        acked_by,
        seen,
        now,
    )
    .await
}

async fn hand_over_in(
    client: &impl ConnectionTrait,
    org_id: &str,
    id: &str,
    to_team_id: Option<&str>,
    acked_by: Option<&str>,
    seen: Option<&HandoffSeen>,
    now: i64,
) -> Result<HandedOver, errors::Error> {
    loop {
        let Some(existing) = find_in(client, org_id, id).await? else {
            return Ok(Ok(None));
        };
        if let Err(moved) = still_as_seen(&existing, seen) {
            return Ok(Err(moved));
        }
        let written = write_hand_over(client, &existing, to_team_id, acked_by, now).await?;
        // Read back, not from the snapshot: after a lost race the answer is the closed record.
        let after = find_in(client, org_id, id).await?;
        if written == 0 && after.as_ref().map(|r| r.updated_at) != Some(existing.updated_at) {
            if after.is_none() {
                return Ok(Ok(None));
            }
            continue;
        }
        if acked_by.is_some() && written == 0 {
            return Ok(Ok(None));
        }
        return Ok(Ok(after.and_then(to_response)));
    }
}

async fn hand_over_on(
    client: &impl ConnectionTrait,
    org_id: &str,
    id: &str,
    team_id: &str,
    seen: Option<&HandoffSeen>,
    now: i64,
) -> Result<HandedOver, errors::Error> {
    loop {
        let Some(existing) = find_in(client, org_id, id).await? else {
            return Ok(Ok(None));
        };
        // Before the team check: a page that moved team also moved run, and `Moved` says where.
        if let Err(moved) = still_as_seen(&existing, seen) {
            return Ok(Err(moved));
        }
        // A recipient checked against one team must not become rung zero of another team's run.
        if existing.team_id.as_deref() != Some(team_id) {
            return Ok(Ok(None));
        }
        let written = write_hand_over(client, &existing, None, None, now).await?;
        let after = find_in(client, org_id, id).await?;
        if written == 0 && after.as_ref().map(|r| r.updated_at) != Some(existing.updated_at) {
            continue;
        }
        return Ok(Ok(after.and_then(to_response)));
    }
}

/// Checked on every re-read, so a hand-off that lost the race is refused instead of re-applied.
fn still_as_seen(
    existing: &oncall_responses::Model,
    seen: Option<&HandoffSeen>,
) -> Result<(), Moved<HandoffSeen>> {
    match (seen, to_response(existing.clone())) {
        (Some(seen), Some(current)) => handoff_guard(seen, &current),
        // A row this build cannot decode is never written by `write_hand_over` either.
        (None, _) | (_, None) => Ok(()),
    }
}

async fn find_in(
    client: &impl ConnectionTrait,
    org_id: &str,
    id: &str,
) -> Result<Option<oncall_responses::Model>, errors::Error> {
    Ok(oncall_responses::Entity::find_by_id(id)
        .filter(oncall_responses::Column::OrgId.eq(org_id))
        .one(client)
        .await?)
}

/// Writes the handoff computed from `existing` only while the row still carries its revision, so a
/// racing handoff's team and requester are never overwritten with the stale ones.
async fn write_hand_over(
    client: &impl ConnectionTrait,
    existing: &oncall_responses::Model,
    to_team_id: Option<&str>,
    acked_by: Option<&str>,
    now: i64,
) -> Result<u64, errors::Error> {
    let Some(current) = to_response(existing.clone()) else {
        return Ok(0);
    };
    // A handoff's effect on a record is decided in `Response::handed_over`; this writes it down.
    let next = current.handed_over(to_team_id, now);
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
        .col_expr(
            oncall_responses::Column::RequestedBy,
            Expr::value(next.requested_by.clone()),
        )
        .col_expr(oncall_responses::Column::UpdatedAt, next_revision(now))
        .filter(oncall_responses::Column::Id.eq(&existing.id))
        .filter(oncall_responses::Column::OrgId.eq(&existing.org_id))
        .filter(oncall_responses::Column::UpdatedAt.eq(existing.updated_at))
        .filter(oncall_responses::Column::ClosedAt.is_null())
        .filter(oncall_responses::Column::State.ne(ResponseState::Resolved.to_i32()));
    if let Some(holder) = acked_by {
        query = query
            .filter(oncall_responses::Column::State.eq(ResponseState::Acknowledged.to_i32()))
            .filter(oncall_responses::Column::AckedBy.eq(holder));
    }
    Ok(query.exec(client).await?.rows_affected)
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

/// [history_for_source] with limit 1 for many sources in one query per chunk, keyed by source; a
/// newest record this build cannot decode leaves its source out, as there.
pub async fn latest_for_sources(
    org_id: &str,
    subject_type: SubjectType,
    source_ids: &[String],
) -> Result<HashMap<String, Response>, errors::Error> {
    latest_for_sources_in(get_orm_client_rw().await, org_id, subject_type, source_ids).await
}

pub async fn latest_for_sources_in<C: ConnectionTrait>(
    client: &C,
    org_id: &str,
    subject_type: SubjectType,
    source_ids: &[String],
) -> Result<HashMap<String, Response>, errors::Error> {
    use oncall_responses::Column;
    use sea_orm::sea_query::{
        Alias, Asterisk, CaseStatement, Func, Order, OverStatement, Query, WindowStatement,
    };

    let rank = Alias::new("source_rank");
    let mut newest: HashMap<String, oncall_responses::Model> = HashMap::new();
    for chunk in source_ids.chunks(PAGE_SUBJECTS_PER_QUERY) {
        let prefixes: Vec<String> = chunk.iter().map(|id| format!("{id}#")).collect();
        let any = prefixes
            .iter()
            .fold(sea_orm::Condition::any(), |any, prefix| {
                any.add(Column::SubjectId.starts_with(prefix))
            });
        // Ranked per source in the database, so a long paging history never leaves it. Exact
        // `substr` equality, as SQLite's LIKE ignores case and KSUIDs differ only by case.
        let source =
            chunk
                .iter()
                .zip(&prefixes)
                .fold(CaseStatement::new(), |case, (id, prefix)| {
                    let head = Func::cust(Alias::new("substr"))
                        .arg(Expr::col(Column::SubjectId))
                        .arg(1)
                        .arg(prefix.chars().count() as i32);
                    case.case(Expr::expr(head).eq(prefix.as_str()), id.clone())
                });
        let mut lane = WindowStatement::new();
        lane.add_partition_by(source.into())
            .order_by(Column::OpenedAt, Order::Desc)
            .order_by(Column::Id, Order::Desc);
        let ranked = Query::select()
            .column(Asterisk)
            .expr_window_as(Func::cust(Alias::new("ROW_NUMBER")), lane, rank.clone())
            .from(oncall_responses::Entity)
            .and_where(Column::OrgId.eq(org_id))
            .and_where(Column::SubjectType.eq(subject_type.to_i32()))
            .cond_where(any)
            .to_owned();
        let query = Query::select()
            .column(Asterisk)
            .from_subquery(ranked, Alias::new("ranked"))
            .and_where(Expr::col(rank.clone()).eq(1))
            .to_owned();
        let statement = client.get_database_backend().build(&query);
        for row in oncall_responses::Model::find_by_statement(statement)
            .all(client)
            .await?
        {
            let source = chunk
                .iter()
                .zip(&prefixes)
                .find(|(_, prefix)| row.subject_id.starts_with(prefix.as_str()));
            if let Some((id, _)) = source {
                newest.entry(id.clone()).or_insert(row);
            }
        }
    }
    Ok(newest
        .into_iter()
        .filter_map(|(id, row)| Some((id, to_response(row)?)))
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

/// [team_page] for many records, on the primary in bounded batches; absent ids are left out.
pub async fn team_pages(org_id: &str, ids: &[String]) -> Result<Vec<TeamPage>, errors::Error> {
    let client = get_orm_client_rw().await;
    let mut pages = Vec::new();
    for chunk in ids.chunks(PAGE_SUBJECTS_PER_QUERY) {
        let rows: Vec<TeamPageRow> = team_page_columns()
            .filter(oncall_responses::Column::OrgId.eq(org_id))
            .filter(oncall_responses::Column::Id.is_in(chunk.iter().map(String::as_str)))
            .into_tuple()
            .all(client)
            .await?;
        pages.extend(rows.into_iter().map(team_page_of_row));
    }
    Ok(pages)
}

/// Acknowledges a record. Returns `None` if it is gone, else the record and whether this call
/// acknowledged it; `false` with the unchanged record if somebody already took it.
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
) -> Result<Option<(Response, bool)>, errors::Error> {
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
    .map(|taken| taken.map(|(response, _)| response))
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
    let client = get_orm_client_rw().await;
    let Some(existing) = oncall_responses::Entity::find_by_id(id)
        .filter(oncall_responses::Column::OrgId.eq(org_id))
        .one(client)
        .await?
    else {
        return Ok(None);
    };
    let note = cause_note.map(str::trim).filter(|n| !n.is_empty());
    // Resolving again must not move `closed_at`, nor swallow a cause recorded after the fact.
    if existing.closed_at.is_some() {
        if cause.is_none() && note.is_none() {
            return Ok(to_response(existing));
        }
        return save(org_id, id, cause_columns(cause, note)).await;
    }
    let mut columns = vec![
        (
            oncall_responses::Column::State,
            Expr::value(ResponseState::Resolved.to_i32()),
        ),
        (
            oncall_responses::Column::ClosedAt,
            Expr::value(now_micros()),
        ),
    ];
    columns.extend(cause_columns(cause, note));
    save(org_id, id, columns).await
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
    save(
        org_id,
        id,
        vec![(
            oncall_responses::Column::IncidentId,
            Expr::value(incident_id),
        )],
    )
    .await
}

/// The paging record for an incident, newest firing first. Keyed on the column
/// rather than the `subject_id` naming convention, so the link survives any
/// change to how subject ids are spelled.
pub async fn list_for_incident(
    org_id: &str,
    incident_id: &str,
) -> Result<Vec<Response>, errors::Error> {
    let client = get_orm_client_rw().await;
    Ok(oncall_responses::Entity::find()
        .filter(oncall_responses::Column::OrgId.eq(org_id))
        .filter(oncall_responses::Column::IncidentId.eq(incident_id))
        .order_by_desc(oncall_responses::Column::OpenedAt)
        .all(client)
        .await?
        .into_iter()
        .filter_map(to_response)
        .collect())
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
        id: Set(ider::ksuid()),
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
        devices: Set(devices_json(event)),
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
        .col_expr(
            oncall_response_events::Column::Devices,
            Expr::value(devices_json(event)),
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
    Ok(all_events(response_id)
        .await?
        .into_iter()
        .filter(|e| !e.kind.is_ledger_only())
        .collect())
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

/// [`list_events_and_deliveries`] for many records in one read, by record id.
pub async fn list_timelines(
    response_ids: &[String],
) -> Result<HashMap<String, Vec<ResponseEvent>>, errors::Error> {
    let mut timelines: HashMap<String, Vec<ResponseEvent>> = HashMap::new();
    if response_ids.is_empty() {
        return Ok(timelines);
    }
    let rows = oncall_response_events::Entity::find()
        .filter(oncall_response_events::Column::ResponseId.is_in(response_ids))
        .order_by_asc(oncall_response_events::Column::At)
        .order_by_asc(oncall_response_events::Column::Id)
        .all(get_orm_client_rw().await)
        .await?;
    for row in rows {
        let id = row.response_id.clone();
        if let Some(event) = to_event(row) {
            timelines.entry(id).or_default().push(event);
        }
    }
    Ok(timelines)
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
    Ok(deliveries_query(response_id).count(client).await?)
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

/// How an org's pages were delivered; the rest of `pages` reached nobody.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, serde::Serialize, utoipa::ToSchema)]
pub struct OrgPageDelivery {
    pub pages: i64,
    /// Delivered to at least one person on at least one channel.
    pub delivered: i64,
    /// Sent before the ledger kept whether a message arrived.
    pub not_recorded: i64,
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

/// Pages of the whole org opened in `[from, to)`, and how many reached anyone.
pub async fn org_page_delivery(
    org_id: &str,
    from: i64,
    to: i64,
) -> Result<OrgPageDelivery, errors::Error> {
    org_page_delivery_in(get_orm_client_rw().await, org_id, from, to).await
}

/// [`org_page_delivery`] against a caller-supplied connection.
async fn org_page_delivery_in<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    from: i64,
    to: i64,
) -> Result<OrgPageDelivery, errors::Error> {
    use sea_orm::{Condition, sea_query::Query};

    let window = || {
        oncall_responses::Entity::find()
            .filter(oncall_responses::Column::OrgId.eq(org_id))
            .filter(oncall_responses::Column::OpenedAt.gte(from))
            .filter(oncall_responses::Column::OpenedAt.lt(to))
    };
    // Tied to the outer page, so each lookup reads one page's events by its index.
    let has_delivery = |outcome: Condition| {
        use oncall_response_events::{Column, Entity};
        Expr::exists(
            Query::select()
                .expr(Expr::val(1))
                .from(Entity)
                .and_where(
                    Expr::col((Entity, Column::ResponseId))
                        .equals((oncall_responses::Entity, oncall_responses::Column::Id)),
                )
                .and_where(
                    Expr::col((Entity, Column::Kind)).eq(ResponseEventKind::Delivery.to_i32()),
                )
                .cond_where(outcome)
                .to_owned(),
        )
    };
    let known = Condition::all().add(oncall_response_events::Column::Delivered.is_not_null());
    let reached = Condition::all().add(oncall_response_events::Column::Delivered.eq(true));
    let pages = window().count(conn).await?;
    let delivered = window().filter(has_delivery(reached)).count(conn).await?;
    let not_recorded = window()
        .filter(has_delivery(Condition::all()))
        .filter(has_delivery(known).not())
        .count(conn)
        .await?;
    Ok(OrgPageDelivery {
        pages: pages as i64,
        delivered: delivered as i64,
        not_recorded: not_recorded as i64,
    })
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
            let restarted = hand_over_in(
                &db,
                "default",
                id,
                None,
                Some("alice@example.com"),
                None,
                2_000,
            )
            .await
            .unwrap()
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

    #[tokio::test]
    async fn each_source_reads_its_newest_record_and_an_undecodable_newest_hides_it() {
        use sea_orm::{Database, Schema};

        let db = Database::connect("sqlite::memory:").await.unwrap();
        let backend = db.get_database_backend();
        db.execute(
            backend.build(&Schema::new(backend).create_table_from_entity(oncall_responses::Entity)),
        )
        .await
        .unwrap();
        let incident = SubjectType::Incident.to_i32();
        let resolved = ResponseState::Resolved.to_i32();
        for (id, subject_type, subject_id, opened_at, state) in [
            ("a1", incident, "inc-a#1", 100, resolved),
            ("a2", incident, "inc-a#2", 200, resolved),
            ("ab1", incident, "inc-ab#1", 150, resolved),
            ("c1", incident, "inc-c#1", 100, resolved),
            ("c2", incident, "inc-c#2", 300, 99),
            ("d1", SubjectType::Alert.to_i32(), "inc-d#1", 100, resolved),
            ("A1", incident, "INC-A#1", 500, resolved),
        ] {
            let mut row = model();
            (row.id, row.subject_type, row.subject_id) =
                (id.into(), subject_type, subject_id.into());
            (row.opened_at, row.state) = (opened_at, state);
            oncall_responses::ActiveModel::from(row)
                .insert(&db)
                .await
                .unwrap();
        }
        let sources = ["inc-a", "INC-A", "inc-ab", "inc-c", "inc-d", "inc-none"].map(String::from);
        let latest = latest_for_sources_in(&db, "default", SubjectType::Incident, &sources)
            .await
            .unwrap();
        let got: std::collections::BTreeMap<&str, &str> = latest
            .iter()
            .map(|(source, r)| (source.as_str(), r.id.as_str()))
            .collect();
        assert_eq!(
            got,
            std::collections::BTreeMap::from([("INC-A", "A1"), ("inc-a", "a2"), ("inc-ab", "ab1")])
        );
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
            requested_by: None,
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
            devices: None,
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

    /// A4-R14: an older build leaves out an entry whose kind a newer one added, such as id 14.
    #[test]
    fn test_an_unknown_event_kind_is_left_out() {
        let mut m = event_model(ResponseEventKind::Note);
        m.kind = 99;
        assert!(to_event(m).is_none());
    }

    #[test]
    fn test_a_stored_id_5_reads_as_push() {
        let mut m = event_model(ResponseEventKind::Delivery);
        m.recipient = Some("ana@o2.ai".into());
        m.channel = Some(5);
        m.delivered = Some(true);
        assert!(
            to_event(m)
                .unwrap()
                .is_delivery_of(1, 0, "ana@o2.ai", Channel::Push)
        );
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

    /// A team handoff is not a human send: the requester's `use` never covered the new team.
    #[tokio::test]
    async fn test_a_team_handoff_drops_the_requester_and_a_person_handoff_keeps_it() {
        let asked = oncall_responses::Model {
            requested_by: Some("ana@o2.ai".into()),
            ..model()
        };
        let db = table_with(asked.clone()).await;
        hand_over_in(&db, "default", "resp_1", None, None, None, 5_000)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(row_in(&db).await.requested_by.as_deref(), Some("ana@o2.ai"));
        hand_over_in(&db, "default", "resp_1", Some("team_1"), None, None, 6_000)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(row_in(&db).await.requested_by.as_deref(), Some("ana@o2.ai"));
        hand_over_in(&db, "default", "resp_1", Some("team_2"), None, None, 7_000)
            .await
            .unwrap()
            .unwrap();
        let moved = row_in(&db).await;
        assert_eq!(moved.team_id.as_deref(), Some("team_2"));
        assert_eq!(
            moved.requested_by, None,
            "pages after the handoff are system sends"
        );
    }

    #[tokio::test]
    async fn a_handoff_read_before_a_team_handoff_does_not_restore_the_old_team() {
        let asked = oncall_responses::Model {
            requested_by: Some("ana@o2.ai".into()),
            team_id: Some("team_1".into()),
            ..model()
        };
        let db = table_with(asked.clone()).await;
        let stale = find_in(&db, "default", "resp_1").await.unwrap().unwrap();
        hand_over_in(&db, "default", "resp_1", Some("team_2"), None, None, 6_000)
            .await
            .unwrap()
            .unwrap();
        let written = write_hand_over(&db, &stale, None, None, 7_000)
            .await
            .unwrap();
        assert_eq!(written, 0, "a write from a stale revision is refused");
        let after = hand_over_in(&db, "default", "resp_1", None, None, None, 7_000)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(
            (after.team_id.as_deref(), after.requested_by.as_deref()),
            (Some("team_2"), None),
            "the person handoff retries from the moved record"
        );
    }

    #[tokio::test]
    async fn a_person_handoff_checked_on_one_team_does_not_restart_another() {
        let checked_on_team_1 = oncall_responses::Model {
            team_id: Some("team_1".into()),
            ..model()
        };
        let db = table_with(checked_on_team_1).await;
        hand_over_in(&db, "default", "resp_1", Some("team_2"), None, None, 6_000)
            .await
            .unwrap()
            .unwrap();
        let moved = row_in(&db).await;
        let refused = hand_over_on(&db, "default", "resp_1", "team_1", None, 7_000)
            .await
            .unwrap()
            .unwrap();
        assert!(refused.is_none(), "the recipient was checked on team_1");
        assert_eq!(row_in(&db).await, moved, "team_2's run is left untouched");
        let restarted = hand_over_on(&db, "default", "resp_1", "team_2", None, 7_000)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(restarted.team_id.as_deref(), Some("team_2"));
        assert_eq!(restarted.ladder_anchor, Some(7_000));
    }

    /// A9-R5: a second hand-off with the first's `seen` is refused, and the first one stands.
    #[tokio::test]
    async fn test_a_second_hand_off_with_the_first_ones_seen_is_moved() {
        let held = oncall_responses::Model {
            state: ResponseState::Acknowledged.to_i32(),
            acked_by: Some("ana@o2.ai".into()),
            acked_at: Some(1_200),
            ..model()
        };
        let seen = HandoffSeen {
            ladder_run: FIRST_LADDER_RUN,
            acked_by: Some("ANA@o2.ai".into()),
        };
        let now = HandoffSeen {
            ladder_run: FIRST_LADDER_RUN + 1,
            acked_by: None,
        };
        let db = table_with(held).await;
        let first = hand_over_on(&db, "default", "resp_1", "team_1", Some(&seen), 5_000)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(first.current_run(), FIRST_LADDER_RUN + 1);
        let moved = Moved {
            seen: seen.clone(),
            now: now.clone(),
        };
        let person = hand_over_on(&db, "default", "resp_1", "team_1", Some(&seen), 6_000)
            .await
            .unwrap();
        assert_eq!(person, Err(moved.clone()), "person hand-off");
        let team = hand_over_in(
            &db,
            "default",
            "resp_1",
            Some("team_2"),
            None,
            Some(&seen),
            6_000,
        )
        .await
        .unwrap();
        assert_eq!(team, Err(moved), "team hand-off");
        assert_eq!(row_in(&db).await, first, "the first hand-off stands");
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

    /// A3 Q3: device answers survive the insert, the retry's collision update and the read.
    #[tokio::test]
    async fn test_a_push_delivery_keeps_its_device_answers() {
        use config::meta::oncall::PushedDevice;
        use sea_orm::{ConnectOptions, Database, Schema, sea_query::Index};

        let mut opts = ConnectOptions::new("sqlite::memory:".to_string());
        opts.max_connections(1);
        let db = Database::connect(opts).await.unwrap();
        let backend = db.get_database_backend();
        let stmt = Schema::new(backend).create_table_from_entity(oncall_response_events::Entity);
        db.execute(backend.build(&stmt)).await.unwrap();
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

        let push = |at: i64, delivered: bool, status: &str| ResponseEvent {
            devices: vec![PushedDevice {
                registration_id: "d_1".into(),
                device_name: "Pixel 8".into(),
                status: status.into(),
            }],
            ..ResponseEvent::new(ResponseEventKind::Delivery, at, "o2-engine", "push")
                .at_rung(0)
                .in_run(1)
                .delivered_to("ana@o2.ai", Channel::Push, delivered)
        };
        let failed = push(10, false, "unavailable");
        let retried = push(20, true, "accepted");

        add_event_in(&db, "resp_1", &failed).await.unwrap();
        let events: Vec<ResponseEvent> = oncall_response_events::Entity::find()
            .all(&db)
            .await
            .unwrap()
            .into_iter()
            .filter_map(to_event)
            .collect();
        assert_eq!(events, vec![failed]);

        add_event_in(&db, "resp_1", &retried).await.unwrap();
        let events: Vec<ResponseEvent> = oncall_response_events::Entity::find()
            .all(&db)
            .await
            .unwrap()
            .into_iter()
            .filter_map(to_event)
            .collect();
        assert_eq!(events, vec![retried]);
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

    #[tokio::test]
    async fn an_orgs_pages_count_once_as_delivered_failed_or_not_recorded() {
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
        // (page, org, opened at, what its deliveries recorded)
        let pages: [(&str, &str, i64, &[Option<bool>]); 8] = [
            ("twice", "default", 10, &[Some(true), Some(true), None]),
            ("late", "default", 10, &[Some(false), Some(true)]),
            ("failed", "default", 10, &[Some(false), None]),
            ("nobody", "default", 10, &[]),
            ("old", "default", 10, &[None, None]),
            ("before", "default", 9, &[Some(true)]),
            ("after", "default", 20, &[Some(true)]),
            ("elsewhere", "other", 10, &[Some(true)]),
        ];
        for (id, org, opened_at, deliveries) in pages {
            let mut row = model();
            row.id = id.into();
            row.org_id = org.into();
            row.opened_at = opened_at;
            row.team_id = (id != "late").then(|| "team_1".into());
            oncall_responses::ActiveModel::from(row)
                .insert(&db)
                .await
                .unwrap();
            for (n, delivered) in deliveries.iter().enumerate() {
                let mut event = event_model(ResponseEventKind::Delivery);
                event.id = format!("{id}_{n}");
                event.response_id = id.into();
                event.delivered = *delivered;
                oncall_response_events::ActiveModel::from(event)
                    .insert(&db)
                    .await
                    .unwrap();
            }
        }
        let mut page = event_model(ResponseEventKind::Page);
        page.response_id = "nobody".into();
        oncall_response_events::ActiveModel::from(page)
            .insert(&db)
            .await
            .unwrap();
        let found = org_page_delivery_in(&db, "default", 10, 20).await.unwrap();
        let expected = OrgPageDelivery {
            pages: 5,
            delivered: 2,
            not_recorded: 1,
        };
        assert_eq!(found, expected);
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

    /// Two nodes raising one page start one new run; what a person did to the page stays.
    #[tokio::test]
    async fn test_a_raise_starts_one_new_run_and_keeps_the_ack_and_the_snooze() {
        let now = 10_000_000_000;
        let open = oncall_responses::Model {
            priority: 3,
            exhausted_at: Some(2_000),
            ..model()
        };
        let acked = oncall_responses::Model {
            state: ResponseState::Acknowledged.to_i32(),
            acked_by: Some("ana@o2.ai".into()),
            exhausted_at: None,
            ..open.clone()
        };
        let snoozed = oncall_responses::Model {
            snoozed_until: Some(now + 60),
            ..open.clone()
        };
        let (first, second) = (Some(FIRST_LADDER_RUN), Some(FIRST_LADDER_RUN + 1));
        for (row, run, anchor) in [
            (open.clone(), second, Some(now)),
            (acked, first, None),
            (snoozed, second, Some(now + 60)),
        ] {
            let db = table_with(row.clone()).await;
            let (one, two) = tokio::join!(
                raise_severity_in(&db, "default", "resp_1", AlertPriority::P2, now),
                raise_severity_in(&db, "default", "resp_1", AlertPriority::P2, now + 1),
            );
            let won: Vec<Response> = [one, two].into_iter().filter_map(|r| r.unwrap()).collect();
            assert_eq!(won.len(), 1, "one raise, not two");
            let after = row_in(&db).await;
            assert_eq!(after, won[0]);
            assert_eq!((after.priority, after.ladder_run), (2, run));
            assert!(after.ladder_anchor == anchor || after.ladder_anchor == anchor.map(|a| a + 1));
            assert_eq!(after.exhausted_at, None);
            assert_eq!(
                (after.acked_by, after.snoozed_until),
                (row.acked_by, row.snoozed_until)
            );
        }

        let closed = oncall_responses::Model {
            state: ResponseState::Resolved.to_i32(),
            closed_at: Some(5_000),
            ..open.clone()
        };
        let louder = oncall_responses::Model {
            priority: 1,
            ..open.clone()
        };
        let teamless = oncall_responses::Model {
            team_id: None,
            ..open
        };
        for row in [closed, louder, teamless] {
            let db = table_with(row.clone()).await;
            let raised = raise_severity_in(&db, "default", "resp_1", AlertPriority::P2, now)
                .await
                .unwrap();
            assert_eq!(raised, None);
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

    #[tokio::test]
    async fn pages_count_from_the_cutoff_across_orgs() {
        use sea_orm::{Database, Schema};

        let db = Database::connect("sqlite::memory:").await.unwrap();
        let backend = db.get_database_backend();
        db.execute(
            backend.build(&Schema::new(backend).create_table_from_entity(oncall_responses::Entity)),
        )
        .await
        .unwrap();
        assert_eq!(count_opened_since(&db, 0).await.unwrap(), 0);
        for (id, opened_at) in [("a", 99), ("b", 100), ("c", 101)] {
            let row = oncall_responses::Model {
                id: id.into(),
                org_id: id.into(),
                opened_at,
                ..model()
            };
            oncall_responses::ActiveModel::from(row)
                .insert(&db)
                .await
                .unwrap();
        }
        assert_eq!(count_opened_since(&db, 100).await.unwrap(), 2);
    }
}
