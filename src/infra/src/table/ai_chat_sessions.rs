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

//! The `ai_chat_sessions` index over `_o2_ai_chat_events`: ownership, watermark, epoch fencing.

use sea_orm::{
    ColumnTrait, Condition, ConnectionTrait, EntityTrait, Iterable, PaginatorTrait, QueryFilter,
    QueryOrder, QuerySelect, QueryTrait, Select, Set, SqlErr, TransactionTrait,
    sea_query::{Expr, Func, LikeExpr, OnConflict},
};

pub use super::entity::ai_chat_sessions::Model;
use super::{
    ai_chat_user_versions::{self as user_versions, Change},
    ai_turn_marks,
    entity::{ai_chat_sessions::*, ai_chat_turns},
};
use crate::{
    db::{get_orm_client_ro, get_orm_client_rw},
    errors,
};

/// Where a chat's title came from; a later source replaces an earlier one, never the user's.
pub const TITLE_FROM_PROMPT: &str = "prompt";
pub const TITLE_GENERATED: &str = "generated";
pub const TITLE_FROM_USER: &str = "user";

pub const STATUS_ACTIVE: &str = "active";
pub const STATUS_DELETED: &str = "deleted";
/// "No durable event committed": opencode's `seq` is 0-based.
pub const NO_SEQ: i64 = -1;
/// Deleted chats keep being purged this long, for replicas that were down at delete time.
pub const REPLICA_REPURGE_WINDOW_MICROS: i64 = 7 * 24 * 60 * 60 * 1_000_000;

/// Cap on the typed prompts in `search_text`; the newest prompts win.
pub const SEARCH_TEXT_MAX_CHARS: usize = 8192;
/// Cap on the steers and answers in `search_text`, a budget of their own so neither kind of
/// text evicts the other; the newest answers win.
pub const ANSWER_SEARCH_MAX_CHARS: usize = 8192;
/// What one finished turn adds to the answers at most, so one long answer does not fill them.
pub const TURN_SEARCH_CHARS: usize = 2048;
/// Ends the prompts in `search_text`; the text itself never holds it, so no `q` reads it.
const SEARCH_SECTIONS: char = '\u{1e}';

/// Outcome of [`bind_opencode_session`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Binding {
    /// The chat is (now) bound to this opencode session.
    Bound { epoch: i64, last_committed_seq: i64 },
    /// History of another opencode session is committed; restore instead of splicing two logs.
    Forked { bound_opencode_session_id: String },
}

/// Keyset cursor for [`list_for_user`]: the last row of the previous page.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ListCursor {
    pub updated_at: i64,
    pub session_id: String,
}

/// Narrows [`list_for_user`]: all empty lists every chat.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ListFilter {
    /// Case-insensitive text matched against the title, the typed prompts and steers, and the
    /// start of each answer.
    pub q: Option<String>,
    /// Only these agent types (when non-empty).
    pub agent_types: Vec<String>,
    /// Never these agent types.
    pub exclude_agent_types: Vec<String>,
    /// Only pinned chats.
    pub pinned_only: bool,
    /// Only chats touched at or after this time (micros).
    pub updated_since: Option<i64>,
}

impl ListFilter {
    fn condition(&self) -> Condition {
        let mut cond = Condition::all();
        if !self.agent_types.is_empty() {
            cond = cond.add(Column::AgentType.is_in(self.agent_types.iter().map(String::as_str)));
        }
        if !self.exclude_agent_types.is_empty() {
            cond = cond.add(
                Column::AgentType.is_not_in(self.exclude_agent_types.iter().map(String::as_str)),
            );
        }
        if self.pinned_only {
            cond = cond.add(Column::Pinned.eq(true));
        }
        if let Some(since) = self.updated_since {
            cond = cond.add(Column::UpdatedAt.gte(since));
        }
        if let Some(q) = self.q.as_deref().map(str::trim).filter(|q| !q.is_empty()) {
            let pattern = format!("%{}%", escape_like(&q.to_lowercase()));
            cond = cond.add(
                Condition::any()
                    .add(
                        Expr::expr(Func::lower(Expr::col(Column::Title)))
                            .like(LikeExpr::new(pattern.clone()).escape('\\')),
                    )
                    .add(Expr::col(Column::SearchText).like(LikeExpr::new(pattern).escape('\\'))),
            );
        }
        cond
    }
}

/// A new chat forked from a share (see [`insert_fork`]).
#[derive(Debug, Clone)]
pub struct NewFork<'a> {
    pub org_id: &'a str,
    pub session_id: &'a str,
    pub user_id: &'a str,
    pub user_email: &'a str,
    pub agent_type: &'a str,
    pub title: &'a str,
    pub share_id: &'a str,
    pub seed_seq: i64,
    /// The seed JSON copied now, so revoking the share never empties the fork.
    pub seed: Option<&'a serde_json::Value>,
}

/// A new chat branched from one of the owner's chats at an answer (see [`insert_branch`]).
#[derive(Debug, Clone)]
pub struct NewBranch<'a> {
    pub org_id: &'a str,
    pub session_id: &'a str,
    pub user_id: &'a str,
    pub user_email: &'a str,
    pub agent_type: &'a str,
    pub title: &'a str,
    /// `{owner_name, as_of, turns}`: the source turns through the answer, read like a fork's seed.
    pub seed: &'a serde_json::Value,
    /// `{session_id, turn_id, title}` of the source; `None` for a chat seeded by a door.
    pub branched_from: Option<&'a serde_json::Value>,
}

/// A new chat holding imported browser turns (see [`import_chat`]).
#[derive(Debug, Clone)]
pub struct NewImport<'a> {
    pub org_id: &'a str,
    pub session_id: &'a str,
    pub user_id: &'a str,
    pub user_email: &'a str,
    pub agent_type: &'a str,
    pub title: &'a str,
    pub pinned: bool,
    /// The typed prompts `q` searches.
    pub search_text: &'a str,
    /// Each turn's steers and answer, oldest first, indexed as a finished turn's are.
    pub turn_texts: &'a [String],
    /// The browser's id of the chat; a member imports each one once while its chat lives.
    pub client_id: &'a str,
}

/// Outcome of [`import_chat`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Imported {
    /// A new chat with this session id.
    Created(String),
    /// The member imported this `client_id` before, as this session id.
    Existing(String),
}

/// `column` moved forward to `value`, never back (NULL is unset): the read window never shrinks.
fn not_before(column: Column, value: i64) -> sea_orm::sea_query::SimpleExpr {
    sea_orm::sea_query::CaseStatement::new()
        .case(
            Condition::any().add(column.is_null()).add(column.lt(value)),
            Expr::value(value),
        )
        .finally(Expr::col(column))
        .into()
}

fn watermark_update(
    (org_id, session_id): (&str, &str),
    epoch: i64,
    (expected_prev_seq, new_seq): (i64, i64),
    (first_event_at, last_event_at): (i64, i64),
    now: i64,
) -> sea_orm::UpdateMany<Entity> {
    Entity::update_many()
        .col_expr(Column::LastCommittedSeq, Expr::value(new_seq))
        .col_expr(
            Column::LastEventAt,
            not_before(Column::LastEventAt, last_event_at),
        )
        .col_expr(
            Column::FirstEventAt,
            Func::coalesce([
                Expr::col(Column::FirstEventAt).into(),
                Expr::value(first_event_at),
            ])
            .into(),
        )
        .col_expr(Column::UpdatedAt, Expr::value(now))
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::SessionId.eq(session_id))
        .filter(Column::SessionEpoch.eq(epoch))
        .filter(Column::LastCommittedSeq.eq(expected_prev_seq))
        .filter(Column::Status.eq(STATUS_ACTIVE))
}

fn db_err(e: impl ToString) -> errors::Error {
    errors::DbError::SeaORMError(e.to_string()).into()
}

/// Lowercased, newest `max` characters, with no section separator left in them.
fn capped_search_text(text: &str, max: usize) -> String {
    let lower = text.to_lowercase().replace(SEARCH_SECTIONS, " ");
    let skip = lower.chars().count().saturating_sub(max);
    lower.chars().skip(skip).collect()
}

/// `search_text` as its prompts and its answers; a value with no separator holds prompts only.
fn search_sections(text: Option<&str>) -> (&str, &str) {
    let text = text.unwrap_or_default();
    text.split_once(SEARCH_SECTIONS).unwrap_or((text, ""))
}

fn joined_sections(prompts: &str, answers: &str) -> String {
    if answers.is_empty() {
        return prompts.to_string();
    }
    format!("{prompts}{SEARCH_SECTIONS}{answers}")
}

/// `section` with `text` on a new line, its newest `max` characters.
fn appended_section(section: &str, text: &str, max: usize) -> String {
    if section.is_empty() {
        return capped_search_text(text, max);
    }
    capped_search_text(&format!("{section}\n{text}"), max)
}

/// `search_text` with a typed prompt added to its prompts.
fn with_prompt(old: Option<&str>, prompt: &str) -> String {
    let (prompts, answers) = search_sections(old);
    joined_sections(
        &appended_section(prompts, prompt, SEARCH_TEXT_MAX_CHARS),
        answers,
    )
}

/// `search_text` with the start of a finished turn's steers and answer added to its answers.
fn with_turn(old: Option<&str>, turn: &str) -> String {
    let (prompts, answers) = search_sections(old);
    let head: String = turn.chars().take(TURN_SEARCH_CHARS).collect();
    joined_sections(
        prompts,
        &appended_section(answers, &head, ANSWER_SEARCH_MAX_CHARS),
    )
}

/// An imported chat's prompts, then each of its turns' text as [`with_turn`] adds a finished one.
fn imported_search_text(import: &NewImport<'_>) -> String {
    let prompts = capped_search_text(import.search_text, SEARCH_TEXT_MAX_CHARS);
    import
        .turn_texts
        .iter()
        .map(|text| text.trim())
        .filter(|text| !text.is_empty())
        .fold(prompts, |old, text| with_turn(Some(&old), text))
}

/// [`hand_off_with`] plus the owner's list version, which follows the agent filter.
async fn hand_off_bumping<C: TransactionTrait>(
    conn: &C,
    org_id: &str,
    session_id: &str,
    agent_type: &str,
) -> Result<bool, errors::Error> {
    let txn = conn.begin().await.map_err(db_err)?;
    let moved = hand_off_with(&txn, org_id, session_id, agent_type).await?;
    let now = config::utils::time::now_micros();
    let change = Change::list(session_id, "agent");
    commit_bumping_session(txn, (org_id, session_id), moved.then_some(change), now).await?;
    Ok(moved)
}

/// Bumps `user_id`'s version last when the write made a `change`, commits, then announces it.
async fn commit_bumping_user(
    txn: sea_orm::DatabaseTransaction,
    (org_id, user_id): (&str, &str),
    change: Option<Change>,
    now: i64,
) -> Result<(), errors::Error> {
    let Some(change) = change else {
        return txn.commit().await.map_err(db_err);
    };
    let version = user_versions::bump_with(&txn, org_id, user_id, now).await?;
    txn.commit().await.map_err(db_err)?;
    user_versions::announce(org_id, user_id, version, change);
    Ok(())
}

/// Bumps the session owner's version last when the write made a `change`, commits, announces.
async fn commit_bumping_session(
    txn: sea_orm::DatabaseTransaction,
    (org_id, session_id): (&str, &str),
    change: Option<Change>,
    now: i64,
) -> Result<(), errors::Error> {
    let Some(change) = change else {
        return txn.commit().await.map_err(db_err);
    };
    let bumped = user_versions::bump_for_session_with(&txn, org_id, session_id, now).await?;
    txn.commit().await.map_err(db_err)?;
    if let Some((user_id, version)) = bumped {
        user_versions::announce(org_id, &user_id, version, change);
    }
    Ok(())
}

/// Rewrites `search_text` to `next(old)`.
async fn write_search_text<C: ConnectionTrait + TransactionTrait>(
    conn: &C,
    (org_id, session_id): (&str, &str),
    next: impl FnOnce(Option<&str>) -> String,
) -> Result<(), errors::Error> {
    let txn = conn.begin().await.map_err(db_err)?;
    // A turn's index and the next prompt's append run concurrently; unlocked, one would be lost.
    let Some(row) = row_for_update(org_id, session_id)
        .one(&txn)
        .await
        .map_err(db_err)?
    else {
        return Ok(());
    };
    let text = next(row.search_text.as_deref());
    let result = Entity::update_many()
        .col_expr(Column::SearchText, Expr::value(Some(text)))
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::SessionId.eq(session_id))
        .exec(&txn)
        .await
        .map_err(db_err)?;
    // A history read with `q` can now match the chat, and it carries the version too.
    let now = config::utils::time::now_micros();
    let change = (result.rows_affected == 1).then_some(Change::Quiet);
    commit_bumping_session(txn, (org_id, session_id), change, now).await
}

/// Locks the matching chat rows by `session_id`, the one order every bulk writer takes them in.
async fn lock_in_order(
    txn: &sea_orm::DatabaseTransaction,
    matching: Condition,
) -> Result<Vec<(String, String)>, errors::Error> {
    Entity::find()
        .select_only()
        .column(Column::SessionId)
        .column(Column::UserId)
        .filter(matching)
        .order_by_asc(Column::SessionId)
        .lock_exclusive()
        .into_tuple()
        .all(txn)
        .await
        .map_err(db_err)
}

/// Tombstones the locked rows still `matching`; returns the `(session_id, user_id)` it changed.
async fn tombstone_locked(
    txn: &sea_orm::DatabaseTransaction,
    matching: Condition,
    locked: &[(String, String)],
    now: i64,
) -> Result<Vec<(String, String)>, errors::Error> {
    let mut changed = Vec::with_capacity(locked.len());
    // Bounded statements: thousands of chats must not become one unbounded IN list.
    for chunk in locked.chunks(500) {
        let mut update = Entity::update_many()
            .col_expr(Column::Status, Expr::value(STATUS_DELETED.to_string()))
            .col_expr(Column::UpdatedAt, Expr::value(now))
            .filter(matching.clone())
            .filter(Column::SessionId.is_in(chunk.iter().map(|(id, _)| id.as_str())))
            .into_query();
        update.returning(
            sea_orm::sea_query::Query::returning().columns([Column::SessionId, Column::UserId]),
        );
        changed.extend(returned_pairs(txn, txn.get_database_backend().build(&update)).await?);
    }
    Ok(changed)
}

async fn returned_pairs(
    txn: &sea_orm::DatabaseTransaction,
    stmt: sea_orm::Statement,
) -> Result<Vec<(String, String)>, errors::Error> {
    let rows = txn.query_all(stmt).await.map_err(db_err)?;
    rows.iter()
        .map(|row| {
            let session_id = row.try_get::<String>("", "session_id").map_err(db_err)?;
            Ok((
                session_id,
                row.try_get::<String>("", "user_id").map_err(db_err)?,
            ))
        })
        .collect()
}

/// Records, under the bump, that the event at `seq` asks the owner to confirm: the list's search
/// for it may lag the commit, and this mark tells such a list it must not be cached.
async fn mark_asked(
    txn: &sea_orm::DatabaseTransaction,
    (org_id, session_id): (&str, &str),
    seq: i64,
    now: i64,
) -> Result<(), errors::Error> {
    let Some(row) = get_with(txn, org_id, session_id).await? else {
        return Ok(());
    };
    let seq = seq.to_string();
    let mark = ai_turn_marks::NewMark {
        org_id,
        session_id,
        user_email: &row.user_email,
        kind: ai_turn_marks::KIND_ASKED,
        value: Some(&seq),
        expires_at: now + ai_turn_marks::ASKED_TTL_MICROS,
    };
    ai_turn_marks::insert_with(txn, &mark, now).await?;
    Ok(())
}

/// Bumps each distinct owner once, in sorted order so two bulk writers lock counters alike.
async fn bump_owners(
    txn: &sea_orm::DatabaseTransaction,
    org_id: &str,
    changed: &[(String, String)],
    now: i64,
) -> Result<(), errors::Error> {
    let owners: std::collections::BTreeSet<&str> = changed
        .iter()
        .map(|(_, user_id)| user_id.as_str())
        .collect();
    for user_id in owners {
        user_versions::bump_with(txn, org_id, user_id, now).await?;
    }
    Ok(())
}

pub(crate) fn escape_like(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        if matches!(c, '%' | '_' | '\\') {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

fn row_for_update(org_id: &str, session_id: &str) -> Select<Entity> {
    Entity::find_by_id((org_id.to_string(), session_id.to_string())).lock_exclusive()
}

/// Every column but `seed`, read as NULL: a fork's or an import's turns, which no list needs.
fn without_seed() -> Select<Entity> {
    Entity::find()
        .select_only()
        .columns(Column::iter().filter(|column| !matches!(column, Column::Seed)))
        .column_as(Expr::cust("CAST(NULL AS TEXT)"), "seed")
}

/// Its title counts as the user's, so nothing renames it; its turns are read like a door's seed.
async fn insert_import_with<C: ConnectionTrait>(
    conn: &C,
    import: &NewImport<'_>,
    turns: &serde_json::Value,
    now: i64,
) -> Result<(), sea_orm::DbErr> {
    let record = ActiveModel {
        org_id: Set(import.org_id.to_string()),
        session_id: Set(import.session_id.to_string()),
        user_id: Set(import.user_id.to_string()),
        user_email: Set(import.user_email.to_string()),
        opencode_session_id: Set(None),
        agent_type: Set(import.agent_type.to_string()),
        title: Set(import.title.to_string()),
        title_source: Set(TITLE_FROM_USER.to_string()),
        status: Set(STATUS_ACTIVE.to_string()),
        created_at: Set(now),
        updated_at: Set(now),
        first_event_at: Set(None),
        last_event_at: Set(None),
        last_committed_seq: Set(NO_SEQ),
        session_epoch: Set(1),
        last_turn_id: Set(None),
        forked_from_share: Set(None),
        fork_seed_seq: Set(None),
        replica_purged_at: Set(None),
        pinned: Set(import.pinned),
        pinned_at: Set(import.pinned.then_some(now)),
        seed: Set(Some(serde_json::json!({ "turns": turns }).to_string())),
        search_text: Set(Some(imported_search_text(import))),
        branched_from: Set(None),
        import_client_id: Set(Some(import.client_id.to_string())),
        seen_turn_id: Set(None),
    };
    Entity::insert(record).exec_without_returning(conn).await?;
    Ok(())
}

pub async fn get(org_id: &str, session_id: &str) -> Result<Option<Model>, errors::Error> {
    get_with(get_orm_client_ro().await, org_id, session_id).await
}

pub async fn get_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    session_id: &str,
) -> Result<Option<Model>, errors::Error> {
    Entity::find_by_id((org_id.to_string(), session_id.to_string()))
        .one(conn)
        .await
        .map_err(db_err)
}

/// The chat's index row, inserted if missing; the caller checks `user_id` (ownership is not).
pub async fn get_or_create(
    org_id: &str,
    session_id: &str,
    user_id: &str,
    user_email: &str,
    agent_type: &str,
    now: i64,
) -> Result<Model, errors::Error> {
    get_or_create_with(
        get_orm_client_rw().await,
        org_id,
        session_id,
        user_id,
        user_email,
        agent_type,
        now,
    )
    .await
}

pub async fn get_or_create_with<C: ConnectionTrait + TransactionTrait>(
    conn: &C,
    org_id: &str,
    session_id: &str,
    user_id: &str,
    user_email: &str,
    agent_type: &str,
    now: i64,
) -> Result<Model, errors::Error> {
    if let Some(row) = get_with(conn, org_id, session_id).await? {
        return Ok(row);
    }
    let record = ActiveModel {
        org_id: Set(org_id.to_string()),
        session_id: Set(session_id.to_string()),
        user_id: Set(user_id.to_string()),
        user_email: Set(user_email.to_string()),
        opencode_session_id: Set(None),
        agent_type: Set(agent_type.to_string()),
        title: Set(String::new()),
        title_source: Set(String::new()),
        status: Set(STATUS_ACTIVE.to_string()),
        created_at: Set(now),
        updated_at: Set(now),
        first_event_at: Set(None),
        last_event_at: Set(None),
        last_committed_seq: Set(NO_SEQ),
        session_epoch: Set(1),
        last_turn_id: Set(None),
        forked_from_share: Set(None),
        fork_seed_seq: Set(None),
        replica_purged_at: Set(None),
        pinned: Set(false),
        pinned_at: Set(None),
        seed: Set(None),
        search_text: Set(None),
        branched_from: Set(None),
        import_client_id: Set(None),
        seen_turn_id: Set(None),
    };
    let txn = conn.begin().await.map_err(db_err)?;
    let inserted = Entity::insert(record)
        .on_conflict(
            OnConflict::columns([Column::OrgId, Column::SessionId])
                .do_nothing()
                .to_owned(),
        )
        .exec_without_returning(&txn)
        .await
        .map_err(db_err)?;
    // Zero rows: a concurrent first turn won the insert, and the row exists now.
    let change = (inserted > 0).then(|| Change::history(session_id, "create"));
    commit_bumping_user(txn, (org_id, user_id), change, now).await?;
    get_with(conn, org_id, session_id)
        .await?
        .ok_or_else(|| errors::Error::Message("ai_chat_sessions row vanished after insert".into()))
}

/// Create a fork's index row; its title counts as the user's, so nothing renames it.
pub async fn insert_fork(fork: &NewFork<'_>, now: i64) -> Result<Model, errors::Error> {
    insert_fork_with(get_orm_client_rw().await, fork, now).await
}

pub async fn insert_fork_with<C: ConnectionTrait + TransactionTrait>(
    conn: &C,
    fork: &NewFork<'_>,
    now: i64,
) -> Result<Model, errors::Error> {
    let record = ActiveModel {
        org_id: Set(fork.org_id.to_string()),
        session_id: Set(fork.session_id.to_string()),
        user_id: Set(fork.user_id.to_string()),
        user_email: Set(fork.user_email.to_string()),
        opencode_session_id: Set(None),
        agent_type: Set(fork.agent_type.to_string()),
        title: Set(fork.title.to_string()),
        title_source: Set(TITLE_FROM_USER.to_string()),
        status: Set(STATUS_ACTIVE.to_string()),
        created_at: Set(now),
        updated_at: Set(now),
        first_event_at: Set(None),
        last_event_at: Set(None),
        last_committed_seq: Set(NO_SEQ),
        session_epoch: Set(1),
        last_turn_id: Set(None),
        forked_from_share: Set(Some(fork.share_id.to_string())),
        fork_seed_seq: Set(Some(fork.seed_seq)),
        replica_purged_at: Set(None),
        pinned: Set(false),
        pinned_at: Set(None),
        seed: Set(fork.seed.map(|v| v.to_string())),
        search_text: Set(None),
        branched_from: Set(None),
        import_client_id: Set(None),
        seen_turn_id: Set(None),
    };
    let txn = conn.begin().await.map_err(db_err)?;
    Entity::insert(record).exec(&txn).await.map_err(db_err)?;
    let change = Change::history(fork.session_id, "create");
    commit_bumping_user(txn, (fork.org_id, fork.user_id), Some(change), now).await?;
    get_with(conn, fork.org_id, fork.session_id)
        .await?
        .ok_or_else(|| errors::Error::Message("ai_chat_sessions row vanished after insert".into()))
}

/// Create a branch's index row; its title counts as the user's, so nothing renames it.
pub async fn insert_branch(branch: &NewBranch<'_>, now: i64) -> Result<Model, errors::Error> {
    insert_branch_with(get_orm_client_rw().await, branch, now).await
}

pub async fn insert_branch_with<C: ConnectionTrait + TransactionTrait>(
    conn: &C,
    branch: &NewBranch<'_>,
    now: i64,
) -> Result<Model, errors::Error> {
    let record = ActiveModel {
        org_id: Set(branch.org_id.to_string()),
        session_id: Set(branch.session_id.to_string()),
        user_id: Set(branch.user_id.to_string()),
        user_email: Set(branch.user_email.to_string()),
        opencode_session_id: Set(None),
        agent_type: Set(branch.agent_type.to_string()),
        title: Set(branch.title.to_string()),
        title_source: Set(TITLE_FROM_USER.to_string()),
        status: Set(STATUS_ACTIVE.to_string()),
        created_at: Set(now),
        updated_at: Set(now),
        first_event_at: Set(None),
        last_event_at: Set(None),
        last_committed_seq: Set(NO_SEQ),
        session_epoch: Set(1),
        last_turn_id: Set(None),
        forked_from_share: Set(None),
        fork_seed_seq: Set(None),
        replica_purged_at: Set(None),
        pinned: Set(false),
        pinned_at: Set(None),
        seed: Set(Some(branch.seed.to_string())),
        search_text: Set(None),
        branched_from: Set(branch.branched_from.map(|v| v.to_string())),
        import_client_id: Set(None),
        seen_turn_id: Set(None),
    };
    let txn = conn.begin().await.map_err(db_err)?;
    Entity::insert(record).exec(&txn).await.map_err(db_err)?;
    let change = Change::history(branch.session_id, "create");
    commit_bumping_user(txn, (branch.org_id, branch.user_id), Some(change), now).await?;
    get_with(conn, branch.org_id, branch.session_id)
        .await?
        .ok_or_else(|| errors::Error::Message("ai_chat_sessions row vanished after insert".into()))
}

/// Creates the imported chat; a `client_id` whose chat is still active creates nothing.
pub async fn import_chat(
    chat: &NewImport<'_>,
    turns: &serde_json::Value,
    now: i64,
) -> Result<Imported, errors::Error> {
    import_chat_with(get_orm_client_rw().await, chat, turns, now).await
}

pub async fn import_chat_with<C: ConnectionTrait + TransactionTrait>(
    conn: &C,
    chat: &NewImport<'_>,
    turns: &serde_json::Value,
    now: i64,
) -> Result<Imported, errors::Error> {
    let (org_id, user_id) = (chat.org_id, chat.user_id);
    if let Some(existing) = find_import_with(conn, org_id, user_id, chat.client_id).await? {
        if existing.status == STATUS_ACTIVE {
            return Ok(Imported::Existing(existing.session_id));
        }
        // The member deleted that chat, so importing it again makes a new one.
        forget_imports_with(conn, org_id, &[existing.session_id]).await?;
    }
    let txn = conn.begin().await.map_err(db_err)?;
    if let Err(e) = insert_import_with(&txn, chat, turns, now).await {
        drop(txn);
        return match e.sql_err() {
            // A concurrent import of the same chat won.
            Some(SqlErr::UniqueConstraintViolation(_)) => {
                find_import_with(conn, org_id, user_id, chat.client_id)
                    .await?
                    .map(|row| Imported::Existing(row.session_id))
                    .ok_or_else(|| db_err(e))
            }
            _ => Err(db_err(e)),
        };
    }
    let change = Change::history(chat.session_id, "create");
    commit_bumping_user(txn, (org_id, user_id), Some(change), now).await?;
    Ok(Imported::Created(chat.session_id.to_string()))
}

/// The chat `user_id` imported as `client_id`, active or deleted.
pub async fn find_import_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    user_id: &str,
    client_id: &str,
) -> Result<Option<Model>, errors::Error> {
    Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::UserId.eq(user_id))
        .filter(Column::ImportClientId.eq(client_id))
        .one(conn)
        .await
        .map_err(db_err)
}

/// How many chats the org holds as imports, for its import quota.
pub async fn count_imports(org_id: &str) -> Result<u64, errors::Error> {
    count_imports_with(get_orm_client_ro().await, org_id).await
}

pub async fn count_imports_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
) -> Result<u64, errors::Error> {
    Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::ImportClientId.is_not_null())
        .count(conn)
        .await
        .map_err(db_err)
}

/// The imported transcript is content of the chat: it goes when the chat is deleted.
pub async fn forget_imports(org_id: &str, session_ids: &[String]) -> Result<u64, errors::Error> {
    forget_imports_with(get_orm_client_rw().await, org_id, session_ids).await
}

pub async fn forget_imports_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    session_ids: &[String],
) -> Result<u64, errors::Error> {
    if session_ids.is_empty() {
        return Ok(0);
    }
    let result = Entity::update_many()
        .col_expr(Column::Seed, Expr::value(Option::<String>::None))
        .col_expr(Column::ImportClientId, Expr::value(Option::<String>::None))
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::SessionId.is_in(session_ids.iter().cloned()))
        .filter(Column::ImportClientId.is_not_null())
        .exec(conn)
        .await
        .map_err(db_err)?;
    Ok(result.rows_affected)
}

/// Notes that the owner saw how the attempt of `turn_id` started at `started_at` ended.
/// Writes only while that ended attempt is the newest turn, so a late PATCH never moves it on.
pub async fn set_seen_turn(
    org_id: &str,
    session_id: &str,
    turn_id: &str,
    started_at: i64,
) -> Result<(), errors::Error> {
    set_seen_turn_with(
        get_orm_client_rw().await,
        org_id,
        session_id,
        turn_id,
        started_at,
    )
    .await
}

pub async fn set_seen_turn_with<C: ConnectionTrait + TransactionTrait>(
    conn: &C,
    org_id: &str,
    session_id: &str,
    turn_id: &str,
    started_at: i64,
) -> Result<(), errors::Error> {
    let txn = conn.begin().await.map_err(db_err)?;
    // Locks the turn row as a retry does, so a retry that commits first hides the ended attempt.
    let ended_attempt = ai_chat_turns::Entity::find()
        .select_only()
        .column(ai_chat_turns::Column::TurnId)
        .filter(ai_chat_turns::Column::OrgId.eq(org_id))
        .filter(ai_chat_turns::Column::SessionId.eq(session_id))
        .filter(ai_chat_turns::Column::TurnId.eq(turn_id))
        .filter(ai_chat_turns::Column::StartedAt.eq(started_at))
        .filter(ai_chat_turns::Column::Status.ne(super::ai_chat_turns::TURN_RUNNING))
        .lock_exclusive()
        .into_tuple::<String>()
        .one(&txn)
        .await
        .map_err(db_err)?;
    if ended_attempt.is_none() {
        return txn.commit().await.map_err(db_err);
    }
    let result = Entity::update_many()
        .col_expr(Column::SeenTurnId, Expr::value(Some(turn_id.to_string())))
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::SessionId.eq(session_id))
        .filter(Column::LastTurnId.eq(turn_id))
        .filter(
            Condition::any()
                .add(Column::SeenTurnId.is_null())
                .add(Column::SeenTurnId.ne(turn_id)),
        )
        .exec(&txn)
        .await
        .map_err(db_err)?;
    let change = (result.rows_affected > 0).then(|| Change::list(session_id, "seen"));
    let now = config::utils::time::now_micros();
    commit_bumping_session(txn, (org_id, session_id), change, now).await
}

/// A retry reuses its turn id, so the failed attempt's seen marker must not cover it.
/// The caller bumps the owner's version in the same transaction.
pub async fn clear_seen_turn_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    session_id: &str,
    turn_id: &str,
) -> Result<(), errors::Error> {
    Entity::update_many()
        .col_expr(Column::SeenTurnId, Expr::value(Option::<String>::None))
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::SessionId.eq(session_id))
        .filter(Column::SeenTurnId.eq(turn_id))
        .exec(conn)
        .await
        .map_err(db_err)?;
    Ok(())
}

/// How many active forks of `share_id` `user_id` has.
pub async fn count_forks(
    org_id: &str,
    user_id: &str,
    share_id: &str,
) -> Result<u64, errors::Error> {
    count_forks_with(get_orm_client_ro().await, org_id, user_id, share_id).await
}

pub async fn count_forks_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    user_id: &str,
    share_id: &str,
) -> Result<u64, errors::Error> {
    Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::UserId.eq(user_id))
        .filter(Column::ForkedFromShare.eq(share_id))
        .filter(Column::Status.eq(STATUS_ACTIVE))
        .count(conn)
        .await
        .map_err(db_err)
}

/// Chats started since `since`, across orgs, without `except_agent_types` and without chats made
/// from another one: imports, branches and forks.
pub async fn count_started_since(
    db: &sea_orm::DatabaseConnection,
    since: i64,
    except_agent_types: &[&str],
) -> Result<u64, sea_orm::DbErr> {
    let started = Condition::all()
        .add(Column::CreatedAt.gte(since))
        .add(Column::AgentType.is_not_in(except_agent_types.iter().copied()))
        .add(Column::ImportClientId.is_null())
        .add(Column::BranchedFrom.is_null())
        .add(Column::ForkedFromShare.is_null());
    super::count_rows::<Entity>(db, started).await
}

/// The rows of `session_ids` in `org_id` that exist, in no particular order.
pub async fn get_many(org_id: &str, session_ids: &[String]) -> Result<Vec<Model>, errors::Error> {
    get_many_with(get_orm_client_ro().await, org_id, session_ids).await
}

pub async fn get_many_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    session_ids: &[String],
) -> Result<Vec<Model>, errors::Error> {
    let mut rows = Vec::with_capacity(session_ids.len());
    for chunk in session_ids.chunks(500) {
        rows.extend(
            without_seed()
                .filter(Column::OrgId.eq(org_id))
                .filter(Column::SessionId.is_in(chunk.iter().cloned()))
                .all(conn)
                .await
                .map_err(db_err)?,
        );
    }
    Ok(rows)
}

/// Moves the chat to `agent_type`; `false` when the chat is gone.
pub async fn set_agent_type_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    session_id: &str,
    agent_type: &str,
) -> Result<bool, errors::Error> {
    let result = Entity::update_many()
        .col_expr(Column::AgentType, Expr::value(agent_type))
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::SessionId.eq(session_id))
        .filter(Column::Status.eq(STATUS_ACTIVE))
        .exec(conn)
        .await
        .map_err(db_err)?;
    Ok(result.rows_affected == 1)
}

/// Commits a hand-off; turns an older node left unlabelled keep the agent that answered them.
pub async fn hand_off(
    org_id: &str,
    session_id: &str,
    agent_type: &str,
) -> Result<bool, errors::Error> {
    hand_off_bumping(get_orm_client_rw().await, org_id, session_id, agent_type).await
}

pub async fn hand_off_with<C: ConnectionTrait + TransactionTrait>(
    conn: &C,
    org_id: &str,
    session_id: &str,
    agent_type: &str,
) -> Result<bool, errors::Error> {
    let txn = conn.begin().await.map_err(db_err)?;
    let current: Option<String> = Entity::find()
        .select_only()
        .column(Column::AgentType)
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::SessionId.eq(session_id))
        .into_tuple()
        .one(&txn)
        .await
        .map_err(db_err)?;
    let Some(current) = current.filter(|agent| agent != agent_type) else {
        return Ok(false);
    };
    super::ai_chat_turns::label_unlabelled_with(&txn, org_id, session_id, &current).await?;
    let moved = set_agent_type_with(&txn, org_id, session_id, agent_type).await?;
    txn.commit().await.map_err(db_err)?;
    Ok(moved)
}

/// Record the turn about to run under the lease; `false` when `turn_id` is already recorded.
pub async fn begin_turn(
    org_id: &str,
    session_id: &str,
    turn_id: &str,
    now: i64,
) -> Result<bool, errors::Error> {
    begin_turn_with(get_orm_client_rw().await, org_id, session_id, turn_id, now).await
}

pub async fn begin_turn_with<C: ConnectionTrait + TransactionTrait>(
    conn: &C,
    org_id: &str,
    session_id: &str,
    turn_id: &str,
    now: i64,
) -> Result<bool, errors::Error> {
    let txn = conn.begin().await.map_err(db_err)?;
    let result = Entity::update_many()
        .col_expr(Column::LastTurnId, Expr::value(Some(turn_id.to_string())))
        .col_expr(Column::UpdatedAt, Expr::value(now))
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::SessionId.eq(session_id))
        .filter(Column::Status.eq(STATUS_ACTIVE))
        .filter(
            Condition::any()
                .add(Column::LastTurnId.is_null())
                .add(Column::LastTurnId.ne(turn_id)),
        )
        .exec(&txn)
        .await
        .map_err(db_err)?;
    let begun = result.rows_affected == 1;
    // The list reads `last_turn_id`, so admission's earlier bump does not cover this write.
    commit_bumping_session(
        txn,
        (org_id, session_id),
        begun.then_some(Change::Quiet),
        now,
    )
    .await?;
    Ok(begun)
}

/// Binds the opencode session (another only while nothing is committed); epoch returned as is.
pub async fn bind_opencode_session(
    org_id: &str,
    session_id: &str,
    opencode_session_id: &str,
    now: i64,
) -> Result<Binding, errors::Error> {
    bind_opencode_session_with(
        get_orm_client_rw().await,
        org_id,
        session_id,
        opencode_session_id,
        now,
    )
    .await
}

pub async fn bind_opencode_session_with<C: ConnectionTrait + TransactionTrait>(
    conn: &C,
    org_id: &str,
    session_id: &str,
    opencode_session_id: &str,
    now: i64,
) -> Result<Binding, errors::Error> {
    let row = get_with(conn, org_id, session_id)
        .await?
        .ok_or_else(|| errors::Error::Message(format!("unknown chat session {session_id}")))?;
    if row.opencode_session_id.as_deref() == Some(opencode_session_id) {
        return Ok(Binding::Bound {
            epoch: row.session_epoch,
            last_committed_seq: row.last_committed_seq,
        });
    }
    let txn = conn.begin().await.map_err(db_err)?;
    // Conditional on an empty watermark so a concurrent commit under the old binding survives.
    let result = Entity::update_many()
        .col_expr(
            Column::OpencodeSessionId,
            Expr::value(Some(opencode_session_id.to_string())),
        )
        .col_expr(Column::UpdatedAt, Expr::value(now))
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::SessionId.eq(session_id))
        .filter(Column::LastCommittedSeq.eq(NO_SEQ))
        .exec(&txn)
        .await
        .map_err(db_err)?;
    let bound = result.rows_affected == 1;
    // `updated_at` orders the list and decides the active window, so the bind is list state.
    commit_bumping_session(
        txn,
        (org_id, session_id),
        bound.then_some(Change::Quiet),
        now,
    )
    .await?;
    if bound {
        return Ok(Binding::Bound {
            epoch: row.session_epoch,
            last_committed_seq: NO_SEQ,
        });
    }
    let current = get_with(conn, org_id, session_id).await?;
    Ok(Binding::Forked {
        bound_opencode_session_id: current
            .and_then(|r| r.opencode_session_id)
            .unwrap_or_default(),
    })
}

/// Starts a new epoch (each turn and restore) by CAS on `expected_epoch`; `None` if it moved.
pub async fn bump_epoch(
    org_id: &str,
    session_id: &str,
    expected_epoch: i64,
    now: i64,
) -> Result<Option<i64>, errors::Error> {
    bump_epoch_with(
        get_orm_client_rw().await,
        org_id,
        session_id,
        expected_epoch,
        now,
    )
    .await
}

pub async fn bump_epoch_with<C: ConnectionTrait + TransactionTrait>(
    conn: &C,
    org_id: &str,
    session_id: &str,
    expected_epoch: i64,
    now: i64,
) -> Result<Option<i64>, errors::Error> {
    let txn = conn.begin().await.map_err(db_err)?;
    let result = Entity::update_many()
        .col_expr(Column::SessionEpoch, Expr::value(expected_epoch + 1))
        .col_expr(Column::UpdatedAt, Expr::value(now))
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::SessionId.eq(session_id))
        .filter(Column::SessionEpoch.eq(expected_epoch))
        .filter(Column::Status.eq(STATUS_ACTIVE))
        .exec(&txn)
        .await
        .map_err(db_err)?;
    let bumped = result.rows_affected == 1;
    // `updated_at` decides whether an older chat is in the active list's window.
    commit_bumping_session(
        txn,
        (org_id, session_id),
        bumped.then_some(Change::Quiet),
        now,
    )
    .await?;
    Ok(bumped.then_some(expected_epoch + 1))
}

/// Moves the watermark from exactly `expected_prev_seq` to `new_seq` at `epoch`; `false`: fenced.
/// The first batch, or one with a delete confirmation at `confirm_seq`, bumps the list version.
#[allow(clippy::too_many_arguments)]
pub async fn advance_watermark(
    org_id: &str,
    session_id: &str,
    epoch: i64,
    expected_prev_seq: i64,
    new_seq: i64,
    first_event_at: i64,
    last_event_at: i64,
    now: i64,
    confirm_seq: Option<i64>,
) -> Result<bool, errors::Error> {
    advance_watermark_with(
        get_orm_client_rw().await,
        org_id,
        session_id,
        epoch,
        expected_prev_seq,
        new_seq,
        first_event_at,
        last_event_at,
        now,
        confirm_seq,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn advance_watermark_with<C: ConnectionTrait + TransactionTrait>(
    conn: &C,
    org_id: &str,
    session_id: &str,
    epoch: i64,
    expected_prev_seq: i64,
    new_seq: i64,
    first_event_at: i64,
    last_event_at: i64,
    now: i64,
    confirm_seq: Option<i64>,
) -> Result<bool, errors::Error> {
    let update = watermark_update(
        (org_id, session_id),
        epoch,
        (expected_prev_seq, new_seq),
        (first_event_at, last_event_at),
        now,
    );
    // Later batches only reorder the list, and bumping them would wake every tab twice a second.
    if confirm_seq.is_none() && expected_prev_seq != NO_SEQ {
        let result = update.exec(conn).await.map_err(db_err)?;
        return Ok(result.rows_affected == 1);
    }
    let txn = conn.begin().await.map_err(db_err)?;
    let advanced = update.exec(&txn).await.map_err(db_err)?.rows_affected == 1;
    if advanced && let Some(seq) = confirm_seq {
        mark_asked(&txn, (org_id, session_id), seq, now).await?;
    }
    let change = match confirm_seq {
        Some(_) => Change::list(session_id, "confirmation"),
        None => Change::history(session_id, "create"),
    };
    commit_bumping_session(txn, (org_id, session_id), advanced.then_some(change), now).await?;
    Ok(advanced)
}

/// A provisional title from the first prompt, only while the chat has none.
pub async fn set_prompt_title(
    org_id: &str,
    session_id: &str,
    title: &str,
    now: i64,
) -> Result<(), errors::Error> {
    set_prompt_title_with(get_orm_client_rw().await, org_id, session_id, title, now).await
}

pub async fn set_prompt_title_with<C: ConnectionTrait + TransactionTrait>(
    conn: &C,
    org_id: &str,
    session_id: &str,
    title: &str,
    now: i64,
) -> Result<(), errors::Error> {
    let txn = conn.begin().await.map_err(db_err)?;
    let result = Entity::update_many()
        .col_expr(Column::Title, Expr::value(title.to_string()))
        .col_expr(
            Column::TitleSource,
            Expr::value(TITLE_FROM_PROMPT.to_string()),
        )
        .col_expr(Column::UpdatedAt, Expr::value(now))
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::SessionId.eq(session_id))
        .filter(Column::TitleSource.eq(""))
        .exec(&txn)
        .await
        .map_err(db_err)?;
    let change = (result.rows_affected == 1).then(|| Change::history(session_id, "rename"));
    commit_bumping_session(txn, (org_id, session_id), change, now).await
}

/// The title opencode generated; replaces a provisional one, never the user's ([`rename`]).
pub async fn set_auto_title(
    org_id: &str,
    session_id: &str,
    title: &str,
    now: i64,
) -> Result<(), errors::Error> {
    set_auto_title_with(get_orm_client_rw().await, org_id, session_id, title, now).await
}

pub async fn set_auto_title_with<C: ConnectionTrait + TransactionTrait>(
    conn: &C,
    org_id: &str,
    session_id: &str,
    title: &str,
    now: i64,
) -> Result<(), errors::Error> {
    let txn = conn.begin().await.map_err(db_err)?;
    let result = Entity::update_many()
        .col_expr(Column::Title, Expr::value(title.to_string()))
        .col_expr(
            Column::TitleSource,
            Expr::value(TITLE_GENERATED.to_string()),
        )
        .col_expr(Column::UpdatedAt, Expr::value(now))
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::SessionId.eq(session_id))
        .filter(Column::TitleSource.ne(TITLE_FROM_USER))
        .filter(Column::Title.ne(title))
        .exec(&txn)
        .await
        .map_err(db_err)?;
    let change = (result.rows_affected == 1).then(|| Change::history(session_id, "rename"));
    commit_bumping_session(txn, (org_id, session_id), change, now).await
}

/// The user's title; `false` without an active chat of `user_id`. A rename is not activity.
pub async fn rename(
    org_id: &str,
    session_id: &str,
    user_id: &str,
    title: &str,
) -> Result<bool, errors::Error> {
    rename_with(
        get_orm_client_rw().await,
        org_id,
        session_id,
        user_id,
        title,
    )
    .await
}

pub async fn rename_with<C: ConnectionTrait + TransactionTrait>(
    conn: &C,
    org_id: &str,
    session_id: &str,
    user_id: &str,
    title: &str,
) -> Result<bool, errors::Error> {
    let txn = conn.begin().await.map_err(db_err)?;
    let result = Entity::update_many()
        .col_expr(Column::Title, Expr::value(title.to_string()))
        .col_expr(
            Column::TitleSource,
            Expr::value(TITLE_FROM_USER.to_string()),
        )
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::SessionId.eq(session_id))
        .filter(Column::UserId.eq(user_id))
        .filter(Column::Status.eq(STATUS_ACTIVE))
        .exec(&txn)
        .await
        .map_err(db_err)?;
    let renamed = result.rows_affected == 1;
    let now = config::utils::time::now_micros();
    let change = renamed.then(|| Change::history(session_id, "rename"));
    commit_bumping_user(txn, (org_id, user_id), change, now).await?;
    Ok(renamed)
}

/// Pins or unpins the user's active chat; `false` without one.
pub async fn set_pinned(
    org_id: &str,
    session_id: &str,
    user_id: &str,
    pinned: bool,
    now: i64,
) -> Result<bool, errors::Error> {
    set_pinned_with(
        get_orm_client_rw().await,
        (org_id, session_id, user_id),
        pinned,
        now,
    )
    .await
}

pub async fn set_pinned_with<C: ConnectionTrait + TransactionTrait>(
    conn: &C,
    (org_id, session_id, user_id): (&str, &str, &str),
    pinned: bool,
    now: i64,
) -> Result<bool, errors::Error> {
    let txn = conn.begin().await.map_err(db_err)?;
    let result = Entity::update_many()
        .col_expr(Column::Pinned, Expr::value(pinned))
        .col_expr(Column::PinnedAt, Expr::value(pinned.then_some(now)))
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::SessionId.eq(session_id))
        .filter(Column::UserId.eq(user_id))
        .filter(Column::Status.eq(STATUS_ACTIVE))
        .exec(&txn)
        .await
        .map_err(db_err)?;
    let changed = result.rows_affected == 1;
    let change = changed.then(|| Change::history(session_id, "pin"));
    commit_bumping_user(txn, (org_id, user_id), change, now).await?;
    Ok(changed)
}

/// Adds a typed prompt to what `q` searches; best effort, so a failed write only loses one prompt.
pub async fn append_search_text(
    org_id: &str,
    session_id: &str,
    prompt: &str,
) -> Result<(), errors::Error> {
    append_search_text_with(get_orm_client_rw().await, org_id, session_id, prompt).await
}

pub async fn append_search_text_with<C: ConnectionTrait + TransactionTrait>(
    conn: &C,
    org_id: &str,
    session_id: &str,
    prompt: &str,
) -> Result<(), errors::Error> {
    write_search_text(conn, (org_id, session_id), |old| with_prompt(old, prompt)).await
}

/// Adds the start of a finished turn's steers and answer to what `q` searches; best effort, like
/// [`append_search_text`].
pub async fn append_turn_search_text(
    org_id: &str,
    session_id: &str,
    text: &str,
) -> Result<(), errors::Error> {
    append_turn_search_text_with(get_orm_client_rw().await, org_id, session_id, text).await
}

pub async fn append_turn_search_text_with<C: ConnectionTrait + TransactionTrait>(
    conn: &C,
    org_id: &str,
    session_id: &str,
    text: &str,
) -> Result<(), errors::Error> {
    let text = text.trim();
    if text.is_empty() {
        return Ok(());
    }
    write_search_text(conn, (org_id, session_id), |old| with_turn(old, text)).await
}

/// Tombstone a chat so every read and write stops; `false` without an active chat of `user_id`.
pub async fn mark_deleted(
    org_id: &str,
    session_id: &str,
    user_id: &str,
    now: i64,
) -> Result<bool, errors::Error> {
    mark_deleted_with(get_orm_client_rw().await, org_id, session_id, user_id, now).await
}

pub async fn mark_deleted_with<C: ConnectionTrait + TransactionTrait>(
    conn: &C,
    org_id: &str,
    session_id: &str,
    user_id: &str,
    now: i64,
) -> Result<bool, errors::Error> {
    let txn = conn.begin().await.map_err(db_err)?;
    let result = Entity::update_many()
        .col_expr(Column::Status, Expr::value(STATUS_DELETED.to_string()))
        .col_expr(Column::UpdatedAt, Expr::value(now))
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::SessionId.eq(session_id))
        .filter(Column::UserId.eq(user_id))
        .filter(Column::Status.eq(STATUS_ACTIVE))
        .exec(&txn)
        .await
        .map_err(db_err)?;
    let deleted = result.rows_affected == 1;
    let change = deleted.then(|| Change::history(session_id, "delete"));
    commit_bumping_user(txn, (org_id, user_id), change, now).await?;
    Ok(deleted)
}

/// Tombstone every active chat `user_id` owns in `org_id`; returns their session ids.
pub async fn mark_all_deleted(
    org_id: &str,
    user_id: &str,
    except_agent_types: &[&str],
    now: i64,
) -> Result<Vec<String>, errors::Error> {
    let conn = get_orm_client_rw().await;
    mark_all_deleted_with(conn, org_id, user_id, except_agent_types, now).await
}

/// Tombstones every active chat `user_id` owns, except those of `except_agent_types`.
pub async fn mark_all_deleted_with<C: ConnectionTrait + TransactionTrait>(
    conn: &C,
    org_id: &str,
    user_id: &str,
    except_agent_types: &[&str],
    now: i64,
) -> Result<Vec<String>, errors::Error> {
    let txn = conn.begin().await.map_err(db_err)?;
    let mut mine = Condition::all()
        .add(Column::OrgId.eq(org_id))
        .add(Column::UserId.eq(user_id))
        .add(Column::Status.eq(STATUS_ACTIVE));
    if !except_agent_types.is_empty() {
        mine = mine.add(Column::AgentType.is_not_in(except_agent_types.iter().copied()));
    }
    let locked = lock_in_order(&txn, mine.clone()).await?;
    let deleted = tombstone_locked(&txn, mine, &locked, now).await?;
    let ids: Vec<String> = deleted
        .into_iter()
        .map(|(session_id, _)| session_id)
        .collect();
    let change = ids.first().map(|first| Change::history(first, "clear"));
    commit_bumping_user(txn, (org_id, user_id), change, now).await?;
    Ok(ids)
}

/// Session ids of every active chat `user_id` owns in `org_id`, except `except_agent_types`'.
pub async fn active_ids_for_user(
    org_id: &str,
    user_id: &str,
    except_agent_types: &[&str],
) -> Result<Vec<String>, errors::Error> {
    let conn = get_orm_client_ro().await;
    active_ids_for_user_with(conn, org_id, user_id, except_agent_types).await
}

pub async fn active_ids_for_user_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    user_id: &str,
    except_agent_types: &[&str],
) -> Result<Vec<String>, errors::Error> {
    let mut query = Entity::find()
        .select_only()
        .column(Column::SessionId)
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::UserId.eq(user_id))
        .filter(Column::Status.eq(STATUS_ACTIVE));
    if !except_agent_types.is_empty() {
        query = query.filter(Column::AgentType.is_not_in(except_agent_types.iter().copied()));
    }
    query.into_tuple().all(conn).await.map_err(db_err)
}

/// Deleted chats whose o2-ai copies are not yet confirmed gone, least recently tried first.
pub async fn due_for_replica_purge(
    org_id: &str,
    limit: u64,
    repurge_since: i64,
) -> Result<Vec<Model>, errors::Error> {
    due_for_replica_purge_with(get_orm_client_ro().await, org_id, limit, repurge_since).await
}

/// Deleted chats not yet purged everywhere first, then ones purged after `repurge_since`.
pub async fn due_for_replica_purge_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    limit: u64,
    repurge_since: i64,
) -> Result<Vec<Model>, errors::Error> {
    let mut rows = Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::Status.eq(STATUS_DELETED))
        .filter(Column::ReplicaPurgedAt.is_null())
        .order_by_asc(Column::UpdatedAt)
        .limit(limit)
        .all(conn)
        .await
        .map_err(db_err)?;
    let left = limit.saturating_sub(rows.len() as u64);
    if left > 0 {
        // A replica that was down at delete time only gets the delete on a later pass.
        rows.extend(
            Entity::find()
                .filter(Column::OrgId.eq(org_id))
                .filter(Column::Status.eq(STATUS_DELETED))
                .filter(Column::ReplicaPurgedAt.gt(repurge_since))
                // Least recently tried, so past the limit every held chat takes its turn.
                .order_by_asc(Column::UpdatedAt)
                .limit(left)
                .all(conn)
                .await
                .map_err(db_err)?,
        );
    }
    Ok(rows)
}

/// Every live o2-ai replica confirmed it no longer holds this deleted chat; keeps the first time.
pub async fn mark_replica_purged(
    org_id: &str,
    session_id: &str,
    now: i64,
) -> Result<(), errors::Error> {
    mark_replica_purged_with(get_orm_client_rw().await, org_id, session_id, now).await
}

pub async fn mark_replica_purged_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    session_id: &str,
    now: i64,
) -> Result<(), errors::Error> {
    Entity::update_many()
        .col_expr(
            Column::ReplicaPurgedAt,
            Func::coalesce([
                Expr::col(Column::ReplicaPurgedAt).into(),
                Expr::value(Some(now)),
            ])
            .into(),
        )
        .col_expr(Column::UpdatedAt, Expr::value(now))
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::SessionId.eq(session_id))
        .filter(Column::Status.eq(STATUS_DELETED))
        .exec(conn)
        .await
        .map_err(db_err)?;
    Ok(())
}

/// A replica purge attempt failed: the chat goes to the back of the queue.
pub async fn defer_replica_purge(
    org_id: &str,
    session_id: &str,
    now: i64,
) -> Result<(), errors::Error> {
    defer_replica_purge_with(get_orm_client_rw().await, org_id, session_id, now).await
}

pub async fn defer_replica_purge_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    session_id: &str,
    now: i64,
) -> Result<(), errors::Error> {
    Entity::update_many()
        .col_expr(Column::UpdatedAt, Expr::value(now))
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::SessionId.eq(session_id))
        .filter(Column::Status.eq(STATUS_DELETED))
        .exec(conn)
        .await
        .map_err(db_err)?;
    Ok(())
}

/// Orgs that have chat index rows (for the retention sweep).
pub async fn orgs_with_chats() -> Result<Vec<String>, errors::Error> {
    orgs_with_chats_with(get_orm_client_ro().await).await
}

pub async fn orgs_with_chats_with<C: ConnectionTrait>(
    conn: &C,
) -> Result<Vec<String>, errors::Error> {
    Entity::find()
        .select_only()
        .column(Column::OrgId)
        .distinct()
        .into_tuple()
        .all(conn)
        .await
        .map_err(db_err)
}

/// Removes rows (active or tombstoned) whose oldest events predate `cutoff`; returns how many.
pub async fn purge_expired(org_id: &str, cutoff: i64) -> Result<u64, errors::Error> {
    purge_expired_with(get_orm_client_rw().await, org_id, cutoff).await
}

pub async fn purge_expired_with<C: ConnectionTrait + TransactionTrait>(
    conn: &C,
    org_id: &str,
    cutoff: i64,
) -> Result<u64, errors::Error> {
    let expired = Condition::all().add(Column::OrgId.eq(org_id)).add(
        Condition::any()
            .add(Column::FirstEventAt.lt(cutoff))
            // Never committed anything: its age is its last update.
            .add(
                Condition::all()
                    .add(Column::FirstEventAt.is_null())
                    .add(Column::UpdatedAt.lt(cutoff)),
            ),
    );
    let txn = conn.begin().await.map_err(db_err)?;
    let locked = lock_in_order(&txn, expired.clone()).await?;
    let mut removed = Vec::with_capacity(locked.len());
    for chunk in locked.chunks(500) {
        let mut delete = Entity::delete_many()
            .filter(expired.clone())
            .filter(Column::SessionId.is_in(chunk.iter().map(|(id, _)| id.as_str())))
            .into_query();
        delete.returning(
            sea_orm::sea_query::Query::returning().columns([Column::SessionId, Column::UserId]),
        );
        removed.extend(returned_pairs(&txn, txn.get_database_backend().build(&delete)).await?);
    }
    bump_owners(&txn, org_id, &removed, config::utils::time::now_micros()).await?;
    txn.commit().await.map_err(db_err)?;
    Ok(removed.len() as u64)
}

/// Tombstone every active chat of `org_id`, for the org's deletion; returns their session ids.
pub async fn mark_org_deleted(org_id: &str, now: i64) -> Result<Vec<String>, errors::Error> {
    mark_org_deleted_with(get_orm_client_rw().await, org_id, now).await
}

pub async fn mark_org_deleted_with<C: ConnectionTrait + TransactionTrait>(
    conn: &C,
    org_id: &str,
    now: i64,
) -> Result<Vec<String>, errors::Error> {
    let txn = conn.begin().await.map_err(db_err)?;
    let active = Condition::all()
        .add(Column::OrgId.eq(org_id))
        .add(Column::Status.eq(STATUS_ACTIVE));
    let locked = lock_in_order(&txn, active.clone()).await?;
    let deleted = tombstone_locked(&txn, active, &locked, now).await?;
    bump_owners(&txn, org_id, &deleted, now).await?;
    txn.commit().await.map_err(db_err)?;
    Ok(deleted
        .into_iter()
        .map(|(session_id, _)| session_id)
        .collect())
}

/// Session ids of the org's deleted chats no replica purge has confirmed yet.
pub async fn list_unpurged_ids_by_org(org_id: &str) -> Result<Vec<String>, errors::Error> {
    list_unpurged_ids_by_org_with(get_orm_client_ro().await, org_id).await
}

pub async fn list_unpurged_ids_by_org_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
) -> Result<Vec<String>, errors::Error> {
    Entity::find()
        .select_only()
        .column(Column::SessionId)
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::Status.eq(STATUS_DELETED))
        .filter(Column::ReplicaPurgedAt.is_null())
        .into_tuple()
        .all(conn)
        .await
        .map_err(db_err)
}

/// Remove every chat row of `org_id`, active or tombstoned.
pub async fn delete_by_org(org_id: &str) -> Result<u64, errors::Error> {
    delete_by_org_with(get_orm_client_rw().await, org_id).await
}

pub async fn delete_by_org_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
) -> Result<u64, errors::Error> {
    let result = Entity::delete_many()
        .filter(Column::OrgId.eq(org_id))
        .exec(conn)
        .await
        .map_err(db_err)?;
    Ok(result.rows_affected)
}

/// Remove the org's chat rows except deleted chats purged after `repurge_since`, still re-purged.
pub async fn delete_by_org_except_repurging(
    org_id: &str,
    repurge_since: i64,
) -> Result<u64, errors::Error> {
    delete_by_org_except_repurging_with(get_orm_client_rw().await, org_id, repurge_since).await
}

pub async fn delete_by_org_except_repurging_with<C: ConnectionTrait + TransactionTrait>(
    conn: &C,
    org_id: &str,
    repurge_since: i64,
) -> Result<u64, errors::Error> {
    let matching = Condition::all().add(Column::OrgId.eq(org_id)).add(
        Condition::any()
            .add(Column::Status.ne(STATUS_DELETED))
            .add(Column::ReplicaPurgedAt.is_null())
            .add(Column::ReplicaPurgedAt.lte(repurge_since)),
    );
    // Locked in the bulk writers' order first: an unordered DELETE can deadlock with retention.
    let txn = conn.begin().await.map_err(db_err)?;
    lock_in_order(&txn, matching.clone()).await?;
    let result = Entity::delete_many()
        .filter(matching)
        .exec(&txn)
        .await
        .map_err(db_err)?;
    txn.commit().await.map_err(db_err)?;
    Ok(result.rows_affected)
}

/// Remove the org's deleted chats whose replica purge was confirmed at or before `purged_through`.
pub async fn delete_purged_by_org(org_id: &str, purged_through: i64) -> Result<u64, errors::Error> {
    delete_purged_by_org_with(get_orm_client_rw().await, org_id, purged_through).await
}

pub async fn delete_purged_by_org_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    purged_through: i64,
) -> Result<u64, errors::Error> {
    let result = Entity::delete_many()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::Status.eq(STATUS_DELETED))
        .filter(Column::ReplicaPurgedAt.lte(purged_through))
        .exec(conn)
        .await
        .map_err(db_err)?;
    Ok(result.rows_affected)
}

/// Active chats used since `active_since` with events before `stale_before`, oldest first.
pub async fn due_for_refresh(
    org_id: &str,
    stale_before: i64,
    active_since: i64,
    limit: u64,
) -> Result<Vec<Model>, errors::Error> {
    due_for_refresh_with(
        get_orm_client_ro().await,
        org_id,
        stale_before,
        active_since,
        limit,
    )
    .await
}

pub async fn due_for_refresh_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    stale_before: i64,
    active_since: i64,
    limit: u64,
) -> Result<Vec<Model>, errors::Error> {
    without_seed()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::Status.eq(STATUS_ACTIVE))
        .filter(Column::FirstEventAt.lt(stale_before))
        .filter(Column::LastEventAt.gte(active_since))
        .order_by_asc(Column::FirstEventAt)
        .limit(limit)
        .all(conn)
        .await
        .map_err(db_err)
}

/// Moves the read window onto a rewrite through `copied_seq`; `false` if more was committed.
pub async fn set_refreshed_range(
    org_id: &str,
    session_id: &str,
    first: i64,
    last: i64,
    copied_seq: i64,
) -> Result<bool, errors::Error> {
    set_refreshed_range_with(
        get_orm_client_rw().await,
        org_id,
        session_id,
        first,
        last,
        copied_seq,
    )
    .await
}

pub async fn set_refreshed_range_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    session_id: &str,
    first: i64,
    last: i64,
    copied_seq: i64,
) -> Result<bool, errors::Error> {
    let result = Entity::update_many()
        .col_expr(
            Column::FirstEventAt,
            not_before(Column::FirstEventAt, first),
        )
        .col_expr(Column::LastEventAt, not_before(Column::LastEventAt, last))
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::SessionId.eq(session_id))
        .filter(Column::LastCommittedSeq.eq(copied_seq))
        .filter(Column::Status.eq(STATUS_ACTIVE))
        .exec(conn)
        .await
        .map_err(db_err)?;
    Ok(result.rows_affected == 1)
}

/// A page of a user's active chats, newest first; an empty one only if seeded or while a turn runs.
pub async fn list_for_user(
    org_id: &str,
    user_id: &str,
    page: (Option<&ListCursor>, u64),
    filter: &ListFilter,
    running_since: i64,
) -> Result<Vec<Model>, errors::Error> {
    list_for_user_with(
        get_orm_client_ro().await,
        (org_id, user_id),
        page,
        filter,
        running_since,
    )
    .await
}

pub async fn list_for_user_with<C: ConnectionTrait>(
    conn: &C,
    (org_id, user_id): (&str, &str),
    (after, limit): (Option<&ListCursor>, u64),
    filter: &ListFilter,
    running_since: i64,
) -> Result<Vec<Model>, errors::Error> {
    let running = ai_chat_turns::Entity::find()
        .select_only()
        .column(ai_chat_turns::Column::SessionId)
        .filter(ai_chat_turns::Column::OrgId.eq(org_id))
        .filter(ai_chat_turns::Column::Status.eq(super::ai_chat_turns::TURN_RUNNING))
        .filter(ai_chat_turns::Column::StartedAt.gte(running_since))
        .into_query();
    let mut query = without_seed()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::UserId.eq(user_id))
        .filter(Column::Status.eq(STATUS_ACTIVE))
        .filter(
            Condition::any()
                .add(Column::LastCommittedSeq.ne(NO_SEQ))
                .add(Column::ForkedFromShare.is_not_null())
                .add(Column::Seed.is_not_null())
                .add(Column::SessionId.in_subquery(running)),
        )
        .filter(filter.condition());
    if let Some(cursor) = after {
        query = query.filter(
            Condition::any()
                .add(Column::UpdatedAt.lt(cursor.updated_at))
                .add(
                    Condition::all()
                        .add(Column::UpdatedAt.eq(cursor.updated_at))
                        .add(Column::SessionId.lt(cursor.session_id.clone())),
                ),
        );
    }
    query
        .order_by_desc(Column::UpdatedAt)
        .order_by_desc(Column::SessionId)
        .limit(limit)
        .all(conn)
        .await
        .map_err(db_err)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::table::ai_chat_turns as records;

    async fn db() -> sea_orm::DatabaseConnection {
        use sea_orm::{Database, Schema};

        let db = Database::connect("sqlite::memory:").await.unwrap();
        let backend = db.get_database_backend();
        let schema = Schema::new(backend);
        for stmt in [
            schema.create_table_from_entity(Entity),
            schema.create_table_from_entity(ai_chat_turns::Entity),
            schema.create_table_from_entity(crate::table::entity::ai_chat_user_versions::Entity),
        ] {
            db.execute(backend.build(&stmt)).await.unwrap();
        }
        db
    }

    const ORG: &str = "org";
    const SID: &str = "01234567-89ab-7def-8123-456789abcdef";
    const ALICE: &str = "2Q8vXqYk1W0r8aLiceUserId000";
    const BOB: &str = "2Q8vXqYk1W0r8bobUserId00000";

    async fn chat(db: &sea_orm::DatabaseConnection, sid: &str, user: &str, now: i64) -> Model {
        get_or_create_with(db, ORG, sid, user, "a@x", "o2-ai", now)
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn get_or_create_inserts_once_and_never_reowns() {
        let db = db().await;
        let created = chat(&db, SID, ALICE, 10).await;
        assert_eq!(created.user_id, ALICE);
        assert_eq!(created.user_email, "a@x");
        assert_eq!(created.last_committed_seq, NO_SEQ);
        assert_eq!(created.session_epoch, 1);
        assert_eq!(created.status, STATUS_ACTIVE);
        assert!(created.opencode_session_id.is_none());

        // Another caller (even another user) gets the existing row; ownership is the caller's call.
        let again = chat(&db, SID, BOB, 20).await;
        assert_eq!(again.user_id, ALICE);
        assert_eq!(again.created_at, 10);
        assert!(get_with(&db, "other-org", SID).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn a_fork_keeps_its_title_and_remembers_its_seed() {
        let db = db().await;
        let fork = NewFork {
            org_id: ORG,
            session_id: SID,
            user_id: BOB,
            user_email: "b@x",
            agent_type: "o2-ai",
            title: "p99 regression (copy)",
            share_id: "share-1",
            seed_seq: 7,
            seed: None,
        };
        let row = insert_fork_with(&db, &fork, 10).await.unwrap();
        assert_eq!(row.user_id, BOB);
        assert_eq!(row.last_committed_seq, NO_SEQ);
        assert_eq!(row.forked_from_share.as_deref(), Some("share-1"));
        assert_eq!(row.fork_seed_seq, Some(7));
        assert!(insert_fork_with(&db, &fork, 11).await.is_err());

        set_prompt_title_with(&db, ORG, SID, "first prompt", 12)
            .await
            .unwrap();
        set_auto_title_with(&db, ORG, SID, "generated", 13)
            .await
            .unwrap();
        assert_eq!(title_of(&db).await.0, "p99 regression (copy)");

        chat(&db, "other", ALICE, 20).await;
        let mut found: Vec<_> = get_many_with(&db, ORG, &[SID.into(), "other".into(), "x".into()])
            .await
            .unwrap()
            .into_iter()
            .map(|r| r.session_id)
            .collect();
        found.sort();
        assert_eq!(found, vec![SID.to_string(), "other".to_string()]);
    }

    #[tokio::test]
    async fn a_branch_keeps_its_title_seed_and_source() {
        let db = db().await;
        let seed =
            serde_json::json!({"owner_name": "Alice", "as_of": 9, "turns": [{"turn_id": "t1"}]});
        let source = serde_json::json!({"session_id": "src", "turn_id": "t1", "title": "p99"});
        let branch = NewBranch {
            org_id: ORG,
            session_id: SID,
            user_id: ALICE,
            user_email: "a@x",
            agent_type: "o2-ai",
            title: "Branch of p99",
            seed: &seed,
            branched_from: Some(&source),
        };
        let row = insert_branch_with(&db, &branch, 10).await.unwrap();
        assert_eq!(row.user_id, ALICE);
        assert_eq!(row.last_committed_seq, NO_SEQ);
        assert!(row.forked_from_share.is_none());
        assert_eq!(row.seed.as_deref(), Some(seed.to_string().as_str()));
        let stored: serde_json::Value =
            serde_json::from_str(row.branched_from.as_deref().unwrap()).unwrap();
        assert_eq!(stored, source);
        assert!(insert_branch_with(&db, &branch, 11).await.is_err());

        set_prompt_title_with(&db, ORG, SID, "first prompt", 12)
            .await
            .unwrap();
        assert_eq!(title_of(&db).await.0, "Branch of p99");
        assert!(chat(&db, "plain", ALICE, 13).await.branched_from.is_none());
    }

    #[tokio::test]
    async fn a_retried_turn_is_recognized() {
        let db = db().await;
        chat(&db, SID, ALICE, 10).await;
        assert!(begin_turn_with(&db, ORG, SID, "turn-1", 11).await.unwrap());
        assert!(!begin_turn_with(&db, ORG, SID, "turn-1", 12).await.unwrap());
        assert!(begin_turn_with(&db, ORG, SID, "turn-2", 13).await.unwrap());
    }

    #[tokio::test]
    async fn watermark_only_advances_from_the_expected_prefix_in_the_right_epoch() {
        let db = db().await;
        chat(&db, SID, ALICE, 10).await;

        // First batch 0..=4 continues the empty prefix (-1).
        assert!(
            advance_watermark_with(&db, ORG, SID, 1, NO_SEQ, 4, 100, 110, 111, None)
                .await
                .unwrap()
        );
        let row = get_with(&db, ORG, SID).await.unwrap().unwrap();
        assert_eq!(row.last_committed_seq, 4);
        assert_eq!(row.first_event_at, Some(100));
        assert_eq!(row.last_event_at, Some(110));

        // A batch that does not start right after the watermark is fenced.
        assert!(
            !advance_watermark_with(&db, ORG, SID, 1, 6, 9, 200, 210, 211, None)
                .await
                .unwrap()
        );
        // So is the right batch under a stale epoch.
        assert!(
            !advance_watermark_with(&db, ORG, SID, 2, 4, 9, 200, 210, 211, None)
                .await
                .unwrap()
        );
        // The contiguous next batch advances, and first_event_at is kept.
        assert!(
            advance_watermark_with(&db, ORG, SID, 1, 4, 9, 200, 210, 211, None)
                .await
                .unwrap()
        );
        let row = get_with(&db, ORG, SID).await.unwrap().unwrap();
        assert_eq!(row.last_committed_seq, 9);
        assert_eq!(row.first_event_at, Some(100));
        assert_eq!(row.last_event_at, Some(210));
        assert_eq!(row.updated_at, 211);

        // A deleted chat accepts nothing more.
        assert!(mark_deleted_with(&db, ORG, SID, ALICE, 300).await.unwrap());
        assert!(
            !advance_watermark_with(&db, ORG, SID, 1, 9, 12, 300, 310, 311, None)
                .await
                .unwrap()
        );
    }

    #[tokio::test]
    async fn a_chat_with_history_never_rebinds_to_another_opencode_session() {
        let db = db().await;
        chat(&db, SID, ALICE, 10).await;
        let bound = Binding::Bound {
            epoch: 1,
            last_committed_seq: NO_SEQ,
        };
        assert_eq!(
            bind_opencode_session_with(&db, ORG, SID, "ses_A", 11)
                .await
                .unwrap(),
            bound
        );
        // Nothing committed yet: a replacement session is harmless.
        assert_eq!(
            bind_opencode_session_with(&db, ORG, SID, "ses_B", 12)
                .await
                .unwrap(),
            bound
        );
        assert!(
            advance_watermark_with(&db, ORG, SID, 1, NO_SEQ, 7, 100, 110, 111, None)
                .await
                .unwrap()
        );
        assert_eq!(
            bind_opencode_session_with(&db, ORG, SID, "ses_B", 13)
                .await
                .unwrap(),
            Binding::Bound {
                epoch: 1,
                last_committed_seq: 7
            }
        );
        // Committed history: another session would splice two logs together.
        assert_eq!(
            bind_opencode_session_with(&db, ORG, SID, "ses_C", 14)
                .await
                .unwrap(),
            Binding::Forked {
                bound_opencode_session_id: "ses_B".into()
            }
        );
        let row = get_with(&db, ORG, SID).await.unwrap().unwrap();
        assert_eq!(row.opencode_session_id.as_deref(), Some("ses_B"));
        assert_eq!(row.last_committed_seq, 7);
    }

    #[tokio::test]
    async fn a_restore_bumps_the_epoch_once_and_fences_the_old_writer() {
        let db = db().await;
        chat(&db, SID, ALICE, 10).await;
        assert!(
            advance_watermark_with(&db, ORG, SID, 1, NO_SEQ, 3, 100, 110, 111, None)
                .await
                .unwrap()
        );
        assert_eq!(
            bump_epoch_with(&db, ORG, SID, 1, 120).await.unwrap(),
            Some(2)
        );
        // A concurrent restore that read epoch 1 loses.
        assert_eq!(bump_epoch_with(&db, ORG, SID, 1, 121).await.unwrap(), None);
        // The previous owner, still on epoch 1, can no longer commit.
        assert!(
            !advance_watermark_with(&db, ORG, SID, 1, 3, 5, 200, 210, 211, None)
                .await
                .unwrap()
        );
        // The watermark carries over: the restored session continues the log.
        assert!(
            advance_watermark_with(&db, ORG, SID, 2, 3, 5, 200, 210, 211, None)
                .await
                .unwrap()
        );
    }

    async fn title_of(db: &sea_orm::DatabaseConnection) -> (String, String) {
        let row = get_with(db, ORG, SID).await.unwrap().unwrap();
        (row.title, row.title_source)
    }

    #[tokio::test]
    async fn titles_go_prompt_then_generated_and_a_rename_always_wins() {
        let db = db().await;
        chat(&db, SID, ALICE, 10).await;
        set_prompt_title_with(&db, ORG, SID, "why is p99 up since", 11)
            .await
            .unwrap();
        // A second prompt never replaces the first.
        set_prompt_title_with(&db, ORG, SID, "and now?", 12)
            .await
            .unwrap();
        assert_eq!(
            title_of(&db).await,
            ("why is p99 up since".into(), TITLE_FROM_PROMPT.into())
        );
        set_auto_title_with(&db, ORG, SID, "p99 latency spike", 20)
            .await
            .unwrap();
        assert_eq!(
            title_of(&db).await,
            ("p99 latency spike".into(), TITLE_GENERATED.into())
        );
        set_prompt_title_with(&db, ORG, SID, "later prompt", 21)
            .await
            .unwrap();
        assert_eq!(title_of(&db).await.0, "p99 latency spike");

        // Only the owner can rename, and a rename is never replaced.
        assert!(!rename_with(&db, ORG, SID, BOB, "mine").await.unwrap());
        assert!(
            rename_with(&db, ORG, SID, ALICE, "p99 regression")
                .await
                .unwrap()
        );
        set_auto_title_with(&db, ORG, SID, "something else", 40)
            .await
            .unwrap();
        assert_eq!(
            title_of(&db).await,
            ("p99 regression".into(), TITLE_FROM_USER.into())
        );
    }

    #[tokio::test]
    async fn only_rows_whose_oldest_events_aged_out_are_purged() {
        let db = db().await;
        // (session, first event, last event)
        for (sid, first, last) in [("old", 50, 100), ("recent", 600, 900), ("deleted", 50, 60)] {
            chat(&db, sid, ALICE, 10).await;
            assert!(
                advance_watermark_with(&db, ORG, sid, 1, NO_SEQ, 3, first, last, last, None)
                    .await
                    .unwrap()
            );
        }
        // Oldest events gone even though it was used lately: purged too.
        chat(&db, "long-lived", ALICE, 10).await;
        assert!(
            advance_watermark_with(&db, ORG, "long-lived", 1, NO_SEQ, 3, 50, 900, 900, None)
                .await
                .unwrap()
        );
        chat(&db, "empty-old", ALICE, 20).await; // never committed anything
        chat(&db, "empty-new", ALICE, 800).await;
        assert!(
            mark_deleted_with(&db, ORG, "deleted", ALICE, 70)
                .await
                .unwrap()
        );
        get_or_create_with(&db, "other-org", "old", ALICE, "a@x", "o2-ai", 10)
            .await
            .unwrap();

        assert_eq!(purge_expired_with(&db, ORG, 500).await.unwrap(), 4);
        let mut left = Vec::new();
        for sid in [
            "old",
            "recent",
            "deleted",
            "long-lived",
            "empty-old",
            "empty-new",
        ] {
            if get_with(&db, ORG, sid).await.unwrap().is_some() {
                left.push(sid);
            }
        }
        assert_eq!(left, vec!["recent", "empty-new"]);
        assert!(get_with(&db, "other-org", "old").await.unwrap().is_some());
        let mut orgs = orgs_with_chats_with(&db).await.unwrap();
        orgs.sort();
        assert_eq!(orgs, vec!["org", "other-org"]);
    }

    #[tokio::test]
    async fn chats_in_use_with_old_history_are_due_for_refresh() {
        let db = db().await;
        for (sid, first, last) in [("in-use", 50, 900), ("idle", 50, 100), ("fresh", 700, 900)] {
            chat(&db, sid, ALICE, 10).await;
            assert!(
                advance_watermark_with(&db, ORG, sid, 1, NO_SEQ, 3, first, last, last, None)
                    .await
                    .unwrap()
            );
        }
        let due = due_for_refresh_with(&db, ORG, 500, 500, 10).await.unwrap();
        assert_eq!(
            due.iter()
                .map(|r| r.session_id.as_str())
                .collect::<Vec<_>>(),
            vec!["in-use"]
        );

        // A rewrite of fewer events than are committed now leaves the window alone.
        assert!(
            !set_refreshed_range_with(&db, ORG, "in-use", 1000, 1010, 2)
                .await
                .unwrap()
        );
        assert_eq!(
            get_with(&db, ORG, "in-use")
                .await
                .unwrap()
                .unwrap()
                .first_event_at,
            Some(50)
        );
        // The rewrite moves the window forward; a later commit never pulls its end back.
        assert!(
            set_refreshed_range_with(&db, ORG, "in-use", 1000, 1010, 3)
                .await
                .unwrap()
        );
        assert!(
            advance_watermark_with(&db, ORG, "in-use", 1, 3, 5, 950, 950, 950, None)
                .await
                .unwrap()
        );
        let row = get_with(&db, ORG, "in-use").await.unwrap().unwrap();
        assert_eq!(
            (row.first_event_at, row.last_event_at),
            (Some(1000), Some(1010))
        );
        assert!(
            due_for_refresh_with(&db, ORG, 500, 500, 10)
                .await
                .unwrap()
                .is_empty()
        );
    }

    /// A chat with one committed batch, last active at `now`.
    async fn used_chat(db: &sea_orm::DatabaseConnection, sid: &str, user: &str, now: i64) {
        chat(db, sid, user, now).await;
        assert!(
            advance_watermark_with(db, ORG, sid, 1, NO_SEQ, 0, now, now, now, None)
                .await
                .unwrap()
        );
    }

    #[tokio::test]
    async fn clearing_every_chat_keeps_the_agent_types_it_is_told_to() {
        let db = db().await;
        chat(&db, "mine", ALICE, 10).await;
        get_or_create_with(&db, ORG, "run", ALICE, "a@x", "autoresolve", 10)
            .await
            .unwrap();
        let ids = active_ids_for_user_with(&db, ORG, ALICE, &["autoresolve"]).await;
        assert_eq!(ids.unwrap(), vec!["mine".to_string()]);
        let cleared = mark_all_deleted_with(&db, ORG, ALICE, &["autoresolve"], 20).await;
        assert_eq!(cleared.unwrap(), vec!["mine".to_string()]);
        let run = get_with(&db, ORG, "run").await.unwrap().unwrap();
        assert_eq!(run.status, STATUS_ACTIVE);
    }

    #[tokio::test]
    async fn listing_is_per_owner_newest_first_and_keyset_paginated() {
        let db = db().await;
        for (i, sid) in ["s1", "s2", "s3", "s4"].iter().enumerate() {
            used_chat(&db, sid, ALICE, 100 + i as i64).await;
        }
        used_chat(&db, "bob-chat", BOB, 500).await;
        // Same updated_at: the session id breaks the tie deterministically.
        used_chat(&db, "s0", ALICE, 103).await;
        assert!(mark_deleted_with(&db, ORG, "s1", ALICE, 99).await.unwrap());
        // mark_deleted bumped s1's updated_at; it is still excluded.

        let page1 = list_for_user_with(&db, (ORG, ALICE), (None, 2), &ListFilter::default(), 0)
            .await
            .unwrap();
        let ids: Vec<_> = page1.iter().map(|r| r.session_id.as_str()).collect();
        assert_eq!(ids, vec!["s4", "s0"]);
        let last = page1.last().unwrap();
        let cursor = ListCursor {
            updated_at: last.updated_at,
            session_id: last.session_id.clone(),
        };
        let page2 = list_for_user_with(
            &db,
            (ORG, ALICE),
            (Some(&cursor), 10),
            &ListFilter::default(),
            0,
        )
        .await
        .unwrap();
        let ids: Vec<_> = page2.iter().map(|r| r.session_id.as_str()).collect();
        assert_eq!(ids, vec!["s3", "s2"]);
        // Only the owner can delete.
        assert!(!mark_deleted_with(&db, ORG, "s2", BOB, 600).await.unwrap());

        // Clearing everything touches only the caller's own chats.
        let mut cleared = mark_all_deleted_with(&db, ORG, ALICE, &[], 700)
            .await
            .unwrap();
        cleared.sort();
        assert_eq!(cleared, vec!["s0", "s2", "s3", "s4"]);
        assert!(
            list_for_user_with(&db, (ORG, ALICE), (None, 10), &ListFilter::default(), 0)
                .await
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            list_for_user_with(&db, (ORG, BOB), (None, 10), &ListFilter::default(), 0)
                .await
                .unwrap()
                .len(),
            1
        );
    }

    #[tokio::test]
    async fn an_untouched_branch_or_seeded_chat_is_listed() {
        let db = db().await;
        let seed = serde_json::json!({"as_of": 9, "turns": [{"turn_id": "t1"}]});
        let source = serde_json::json!({"session_id": "src", "turn_id": "t1", "title": "p99"});
        for (sid, from, now) in [("branch", Some(&source), 30), ("seeded", None, 40)] {
            let new = NewBranch {
                org_id: ORG,
                session_id: sid,
                user_id: ALICE,
                user_email: "a@x",
                agent_type: "o2-ai",
                title: sid,
                seed: &seed,
                branched_from: from,
            };
            insert_branch_with(&db, &new, now).await.unwrap();
        }
        chat(&db, "empty", ALICE, 50).await;

        assert_eq!(listed(&db, 0).await, vec!["seeded", "branch"]);
    }

    async fn listed(db: &sea_orm::DatabaseConnection, running_since: i64) -> Vec<String> {
        list_for_user_with(
            db,
            (ORG, ALICE),
            (None, 10),
            &ListFilter::default(),
            running_since,
        )
        .await
        .unwrap()
        .into_iter()
        .map(|r| r.session_id)
        .collect()
    }

    #[tokio::test]
    async fn a_chat_with_nothing_stored_is_listed_only_while_its_turn_runs() {
        use crate::table::ai_chat_turns::{self, TURN_FAILED};

        let db = db().await;
        used_chat(&db, "used", ALICE, 10).await;
        chat(&db, "empty", ALICE, 20).await;
        assert_eq!(listed(&db, 0).await, vec!["used"]);

        ai_chat_turns::admit_with(&db, ORG, "empty", "t1", 0, 30)
            .await
            .unwrap();
        assert_eq!(listed(&db, 0).await, vec!["empty", "used"]);
        // A running turn older than the longest allowed turn died.
        assert_eq!(listed(&db, 31).await, vec!["used"]);
        ai_chat_turns::finish_with(&db, ORG, "empty", "t1", TURN_FAILED, None, None, None, 40)
            .await
            .unwrap();
        assert_eq!(listed(&db, 0).await, vec!["used"]);

        let fork = NewFork {
            org_id: ORG,
            session_id: "fork",
            user_id: ALICE,
            user_email: "a@x",
            agent_type: "o2-ai",
            title: "copy",
            share_id: "share-1",
            seed_seq: 3,
            seed: Some(&serde_json::json!({"turns": []})),
        };
        insert_fork_with(&db, &fork, 50).await.unwrap();
        assert_eq!(listed(&db, 0).await, vec!["fork", "used"]);
        assert_eq!(
            count_forks_with(&db, ORG, ALICE, "share-1").await.unwrap(),
            1
        );
        assert_eq!(count_forks_with(&db, ORG, BOB, "share-1").await.unwrap(), 0);
        let row = get_with(&db, ORG, "fork").await.unwrap().unwrap();
        assert_eq!(row.seed.as_deref(), Some(r#"{"turns":[]}"#));
    }

    #[tokio::test]
    async fn a_rename_does_not_reorder_the_list() {
        let db = db().await;
        used_chat(&db, "older", ALICE, 10).await;
        used_chat(&db, "newer", ALICE, 20).await;
        assert!(
            rename_with(&db, ORG, "older", ALICE, "renamed")
                .await
                .unwrap()
        );
        assert_eq!(listed(&db, 0).await, vec!["newer", "older"]);
        let row = get_with(&db, ORG, "older").await.unwrap().unwrap();
        assert_eq!((row.title.as_str(), row.updated_at), ("renamed", 10));
    }

    #[tokio::test]
    async fn deleted_chats_are_purged_from_replicas_until_confirmed_and_for_a_window() {
        let db = db().await;
        for sid in ["old", "recent", "confirmed", "active"] {
            used_chat(&db, sid, ALICE, 10).await;
        }
        assert!(mark_deleted_with(&db, ORG, "old", ALICE, 50).await.unwrap());
        assert!(
            mark_deleted_with(&db, ORG, "recent", ALICE, 200)
                .await
                .unwrap()
        );
        assert!(
            mark_deleted_with(&db, ORG, "confirmed", ALICE, 210)
                .await
                .unwrap()
        );
        mark_replica_purged_with(&db, ORG, "confirmed", 220)
            .await
            .unwrap();
        // An active chat is never marked.
        mark_replica_purged_with(&db, ORG, "active", 220)
            .await
            .unwrap();
        let due_ids =
            |due: Vec<Model>| -> Vec<String> { due.into_iter().map(|r| r.session_id).collect() };
        // However long ago it was deleted, an unconfirmed purge is retried.
        assert_eq!(
            due_ids(
                due_for_replica_purge_with(&db, ORG, 10, 1000)
                    .await
                    .unwrap()
            ),
            vec!["old", "recent"]
        );
        assert_eq!(
            due_ids(due_for_replica_purge_with(&db, ORG, 1, 1000).await.unwrap()),
            vec!["old"]
        );
        // A purge confirmed inside the window is re-sent after the unconfirmed ones.
        assert_eq!(
            due_ids(due_for_replica_purge_with(&db, ORG, 10, 100).await.unwrap()),
            vec!["old", "recent", "confirmed"]
        );
        // Re-confirming keeps the first confirmation time, so the window ends.
        mark_replica_purged_with(&db, ORG, "confirmed", 900)
            .await
            .unwrap();
        let confirmed = get_with(&db, ORG, "confirmed").await.unwrap().unwrap();
        assert_eq!(confirmed.replica_purged_at, Some(220));
        // A failed attempt moves it behind the others, so one stuck chat never starves the rest.
        defer_replica_purge_with(&db, ORG, "old", 300)
            .await
            .unwrap();
        assert_eq!(
            due_ids(due_for_replica_purge_with(&db, ORG, 1, 1000).await.unwrap()),
            vec!["recent"]
        );
        let active = get_with(&db, ORG, "active").await.unwrap().unwrap();
        assert_eq!(active.replica_purged_at, None);
        assert_eq!(
            active_ids_for_user_with(&db, ORG, ALICE, &[])
                .await
                .unwrap(),
            vec!["active".to_string()]
        );
    }

    #[tokio::test]
    async fn org_delete_tombstones_lists_unpurged_and_removes_only_its_org() {
        let db = db().await;
        chat(&db, "a", ALICE, 10).await;
        chat(&db, "b", BOB, 10).await;
        get_or_create_with(&db, "other-org", "c", ALICE, "a@x", "o2-ai", 10)
            .await
            .unwrap();
        assert_eq!(mark_org_deleted_with(&db, ORG, 20).await.unwrap().len(), 2);
        let mut unpurged = list_unpurged_ids_by_org_with(&db, ORG).await.unwrap();
        unpurged.sort();
        assert_eq!(unpurged, vec!["a".to_string(), "b".to_string()]);
        mark_replica_purged_with(&db, ORG, "a", 30).await.unwrap();
        assert_eq!(
            list_unpurged_ids_by_org_with(&db, ORG).await.unwrap(),
            vec!["b".to_string()]
        );
        let other = get_with(&db, "other-org", "c").await.unwrap().unwrap();
        assert_eq!(other.status, STATUS_ACTIVE);
        assert_eq!(delete_by_org_with(&db, ORG).await.unwrap(), 2);
        assert!(get_with(&db, ORG, "a").await.unwrap().is_none());
        assert!(get_with(&db, "other-org", "c").await.unwrap().is_some());
    }

    #[tokio::test]
    async fn org_delete_holds_only_chats_still_inside_the_repurge_window() {
        let db = db().await;
        for sid in ["unpurged", "old", "recent"] {
            chat(&db, sid, ALICE, 10).await;
        }
        assert_eq!(mark_org_deleted_with(&db, ORG, 20).await.unwrap().len(), 3);
        mark_replica_purged_with(&db, ORG, "old", 100)
            .await
            .unwrap();
        mark_replica_purged_with(&db, ORG, "recent", 500)
            .await
            .unwrap();
        chat(&db, "raced", ALICE, 30).await;
        get_or_create_with(&db, "other-org", "c", ALICE, "a@x", "o2-ai", 10)
            .await
            .unwrap();
        mark_org_deleted_with(&db, "other-org", 20).await.unwrap();
        mark_replica_purged_with(&db, "other-org", "c", 100)
            .await
            .unwrap();

        let removed = delete_by_org_except_repurging_with(&db, ORG, 200)
            .await
            .unwrap();
        assert_eq!(removed, 3);
        let left: Vec<String> = listed_all(&db, ORG).await;
        assert_eq!(left, vec!["recent".to_string()]);
        assert_eq!(delete_purged_by_org_with(&db, ORG, 499).await.unwrap(), 0);
        assert_eq!(delete_purged_by_org_with(&db, ORG, 500).await.unwrap(), 1);
        assert!(get_with(&db, "other-org", "c").await.unwrap().is_some());
    }

    #[tokio::test]
    async fn every_held_chat_is_re_purged_when_more_than_a_pass_are_held() {
        let db = db().await;
        let ids: Vec<String> = (0..5).map(|i| format!("held-{i}")).collect();
        for sid in &ids {
            chat(&db, sid, ALICE, 10).await;
        }
        mark_org_deleted_with(&db, ORG, 20).await.unwrap();
        for (i, sid) in ids.iter().enumerate() {
            mark_replica_purged_with(&db, ORG, sid, 30 + i as i64)
                .await
                .unwrap();
        }
        let mut seen = std::collections::BTreeSet::new();
        for pass in 0..3 {
            let due = due_for_replica_purge_with(&db, ORG, 2, 0).await.unwrap();
            assert_eq!(due.len(), 2);
            for (i, row) in due.iter().enumerate() {
                let now = 100 + pass * 10 + i as i64;
                if i == 0 {
                    mark_replica_purged_with(&db, ORG, &row.session_id, now)
                        .await
                        .unwrap();
                } else {
                    defer_replica_purge_with(&db, ORG, &row.session_id, now)
                        .await
                        .unwrap();
                }
                seen.insert(row.session_id.clone());
            }
        }
        assert_eq!(seen.into_iter().collect::<Vec<_>>(), ids);
        for sid in &ids {
            let row = get_with(&db, ORG, sid).await.unwrap().unwrap();
            assert!(row.replica_purged_at.is_some_and(|t| t < 40), "{sid}");
        }
    }

    async fn listed_all(db: &sea_orm::DatabaseConnection, org_id: &str) -> Vec<String> {
        Entity::find()
            .select_only()
            .column(Column::SessionId)
            .filter(Column::OrgId.eq(org_id))
            .into_tuple()
            .all(db)
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn list_filters_search_title_and_prompts_agent_type_and_pins() {
        let db = db().await;
        used_chat(&db, "s1", ALICE, 100).await;
        used_chat(&db, "s2", ALICE, 101).await;
        get_or_create_with(&db, ORG, "s3", ALICE, "a@x", "sre", 102)
            .await
            .unwrap();
        advance_watermark_with(&db, ORG, "s3", 1, NO_SEQ, 0, 102, 102, 102, None)
            .await
            .unwrap();
        assert!(
            rename_with(&db, ORG, "s1", ALICE, "Checkout LATENCY")
                .await
                .unwrap()
        );
        append_search_text_with(&db, ORG, "s2", "Why is 100%_done slow?")
            .await
            .unwrap();
        let ids = |filter: ListFilter| {
            let db = &db;
            async move {
                list_for_user_with(db, (ORG, ALICE), (None, 10), &filter, 0)
                    .await
                    .unwrap()
                    .into_iter()
                    .map(|r| r.session_id)
                    .collect::<Vec<_>>()
            }
        };
        let q = |q: &str| ListFilter {
            q: Some(q.to_string()),
            ..Default::default()
        };
        assert_eq!(ids(q("latency")).await, ["s1"]);
        assert_eq!(ids(q("100%_D")).await, ["s2"]);
        assert!(ids(q("100%x")).await.is_empty());
        let include = ListFilter {
            agent_types: vec!["sre".into()],
            ..Default::default()
        };
        assert_eq!(ids(include).await, ["s3"]);
        let exclude = ListFilter {
            exclude_agent_types: vec!["sre".into()],
            ..Default::default()
        };
        assert_eq!(ids(exclude).await, ["s2", "s1"]);
        let pinned = ListFilter {
            pinned_only: true,
            ..Default::default()
        };
        assert!(ids(pinned.clone()).await.is_empty());
        assert!(
            set_pinned_with(&db, (ORG, "s2", ALICE), true, 7)
                .await
                .unwrap()
        );
        assert!(
            !set_pinned_with(&db, (ORG, "s2", BOB), true, 7)
                .await
                .unwrap()
        );
        assert_eq!(ids(pinned.clone()).await, ["s2"]);
        let row = get_with(&db, ORG, "s2").await.unwrap().unwrap();
        assert_eq!((row.pinned, row.pinned_at), (true, Some(7)));
        assert!(
            set_pinned_with(&db, (ORG, "s2", ALICE), false, 8)
                .await
                .unwrap()
        );
        let row = get_with(&db, ORG, "s2").await.unwrap().unwrap();
        assert_eq!((row.pinned, row.pinned_at), (false, None));
    }

    /// #8: answers are searchable, and prompts and answers keep separate budgets, so neither
    /// evicts the other.
    #[tokio::test]
    async fn answers_are_searchable_and_never_evict_the_prompts() {
        let db = db().await;
        used_chat(&db, "s1", ALICE, 100).await;
        append_search_text_with(&db, ORG, "s1", "Why did checkout fail?")
            .await
            .unwrap();
        let tail = "a long result table row ".repeat(SEARCH_TEXT_MAX_CHARS);
        let turn = format!("also check the eu region\nThe payment circuit BREAKER opened.\n{tail}");
        append_turn_search_text_with(&db, ORG, "s1", &turn)
            .await
            .unwrap();
        let ids = |q: &str| {
            let (db, filter) = (
                &db,
                ListFilter {
                    q: Some(q.to_string()),
                    ..Default::default()
                },
            );
            async move {
                list_for_user_with(db, (ORG, ALICE), (None, 10), &filter, 0)
                    .await
                    .unwrap()
                    .into_iter()
                    .map(|r| r.session_id)
                    .collect::<Vec<_>>()
            }
        };
        let stored = || {
            let db = &db;
            async move {
                let row = get_with(db, ORG, "s1").await.unwrap().unwrap();
                row.search_text.unwrap_or_default()
            }
        };
        assert_eq!(ids("breaker").await, ["s1"]);
        assert_eq!(ids("eu region").await, ["s1"]);
        for n in 0..6 {
            append_search_text_with(&db, ORG, "s1", &format!("follow-up {n}"))
                .await
                .unwrap();
            let turn = format!("answer {n} spent its budget\n{tail}");
            append_turn_search_text_with(&db, ORG, "s1", &turn)
                .await
                .unwrap();
        }
        assert_eq!(
            ids("checkout").await,
            ["s1"],
            "the first prompt survives long answers"
        );
        assert_eq!(ids("follow-up 5").await, ["s1"]);
        assert_eq!(
            ids("answer 5 spent").await,
            ["s1"],
            "the newest answer is searched"
        );
        assert!(
            ids("breaker").await.is_empty(),
            "the oldest answer gave way"
        );
        let full = stored().await;
        let (prompts, answers) = search_sections(Some(&full));
        assert!(prompts.starts_with("why did checkout fail?\nfollow-up 0"));
        assert_eq!(answers.chars().count(), ANSWER_SEARCH_MAX_CHARS);
        append_turn_search_text_with(&db, ORG, "s1", " \n ")
            .await
            .unwrap();
        assert_eq!(stored().await, full, "a turn with no text adds nothing");
    }

    #[test]
    fn prompts_and_answers_fill_their_own_sections() {
        type Append = fn(Option<&str>, &str) -> String;
        let (prompt, turn): (Append, Append) = (with_prompt, with_turn);
        let sep = SEARCH_SECTIONS;
        let prompts = "p".repeat(SEARCH_TEXT_MAX_CHARS);
        let answers = "a".repeat(ANSWER_SEARCH_MAX_CHARS);
        let typed = format!("b{sep}c");
        let cases: [(&str, Append, Option<String>, &str, String); 9] = [
            ("first prompt", prompt, None, "Why?", "why?".into()),
            (
                "first answer",
                turn,
                None,
                "Because",
                format!("{sep}because"),
            ),
            (
                "legacy prompts",
                prompt,
                Some("a\nb".into()),
                "C",
                "a\nb\nc".into(),
            ),
            (
                "answer after legacy",
                turn,
                Some("a".into()),
                "X",
                format!("a{sep}x"),
            ),
            (
                "prompt",
                prompt,
                Some(format!("a{sep}x")),
                "B",
                format!("a\nb{sep}x"),
            ),
            (
                "answer",
                turn,
                Some(format!("a{sep}x")),
                "Y",
                format!("a{sep}x\ny"),
            ),
            (
                "separator typed",
                prompt,
                Some(format!("a{sep}x")),
                &typed,
                format!("a\nb c{sep}x"),
            ),
            (
                "full prompts keep the answers",
                prompt,
                Some(format!("{prompts}{sep}x")),
                "Q",
                format!("{}\nq{sep}x", &prompts[2..]),
            ),
            (
                "full answers keep the prompts",
                turn,
                Some(format!("a{sep}{answers}")),
                "Y",
                format!("a{sep}{}\ny", &answers[2..]),
            ),
        ];
        for (name, append, old, text, want) in cases {
            assert_eq!(append(old.as_deref(), text), want, "{name}");
        }
        let long = with_turn(None, &"y".repeat(TURN_SEARCH_CHARS + 10));
        assert_eq!(
            search_sections(Some(&long)).1.chars().count(),
            TURN_SEARCH_CHARS
        );
    }

    #[test]
    fn a_search_text_write_locks_the_chat_row() {
        let sql = row_for_update(ORG, SID)
            .build(sea_orm::DbBackend::Postgres)
            .to_string();
        assert!(sql.ends_with("FOR UPDATE"), "{sql}");
    }

    #[tokio::test]
    async fn a_turn_indexed_while_a_prompt_is_appended_keeps_both() {
        for db in crate::table::ai_chat_user_versions::ai_chat_dbs_for_test("index_race_").await {
            if db.get_database_backend() != sea_orm::DbBackend::Postgres {
                continue;
            }
            chat(&db, "a1", ALICE, 1).await;
            let prompt = db.begin().await.unwrap();
            append_search_text_with(&prompt, ORG, "a1", "why did checkout fail")
                .await
                .unwrap();
            let (indexed, ()) = tokio::join!(
                append_turn_search_text_with(&db, ORG, "a1", "the breaker opened"),
                async {
                    until_a_writer_waits(&db).await;
                    prompt.commit().await.unwrap();
                }
            );
            indexed.unwrap();
            let row = get_with(&db, ORG, "a1").await.unwrap().unwrap();
            assert_eq!(
                search_sections(row.search_text.as_deref()),
                ("why did checkout fail", "the breaker opened")
            );
        }
    }

    #[test]
    fn search_text_keeps_the_newest_characters_lowercased() {
        let long = format!("{}TAIL", "x".repeat(SEARCH_TEXT_MAX_CHARS));
        let capped = capped_search_text(&long, SEARCH_TEXT_MAX_CHARS);
        assert_eq!(capped.chars().count(), SEARCH_TEXT_MAX_CHARS);
        assert!(capped.ends_with("tail"));
        assert_eq!(escape_like("a%b_c\\"), "a\\%b\\_c\\\\");
    }

    fn import<'a>(session_id: &'a str, user_id: &'a str, client_id: &'a str) -> NewImport<'a> {
        NewImport {
            org_id: ORG,
            session_id,
            user_id,
            user_email: "a@x",
            agent_type: "o2-ai",
            title: "Imported",
            pinned: true,
            search_text: "Why 5xx?",
            turn_texts: &[],
            client_id,
        }
    }

    async fn import_db() -> sea_orm::DatabaseConnection {
        let db = db().await;
        // The partial unique key migration m20261229_000001 creates.
        db.execute_unprepared(
            "CREATE UNIQUE INDEX uq ON ai_chat_sessions (org_id, user_id, import_client_id) \
             WHERE import_client_id IS NOT NULL",
        )
        .await
        .unwrap();
        db
    }

    #[tokio::test]
    async fn a_client_id_imports_once_per_member_and_reads_back_from_the_chat_row() {
        let db = import_db().await;
        let turns = serde_json::json!([{"turn_id": "t1"}]);
        let first = import_chat_with(&db, &import("s1", ALICE, "c1"), &turns, 5)
            .await
            .unwrap();
        assert_eq!(first, Imported::Created("s1".into()));
        let again = import_chat_with(&db, &import("s2", ALICE, "c1"), &turns, 6)
            .await
            .unwrap();
        assert_eq!(again, Imported::Existing("s1".into()));
        let other = import_chat_with(&db, &import("s3", BOB, "c1"), &turns, 7)
            .await
            .unwrap();
        assert_eq!(other, Imported::Created("s3".into()));
        assert!(get_with(&db, ORG, "s2").await.unwrap().is_none());

        let row = get_with(&db, ORG, "s1").await.unwrap().unwrap();
        assert_eq!((row.pinned, row.pinned_at), (true, Some(5)));
        assert_eq!(row.search_text.as_deref(), Some("why 5xx?"));
        assert_eq!(row.import_client_id.as_deref(), Some("c1"));
        let seed: serde_json::Value = serde_json::from_str(row.seed.as_deref().unwrap()).unwrap();
        assert_eq!(seed, serde_json::json!({"turns": turns}));
        assert_eq!(count_imports_with(&db, ORG).await.unwrap(), 2);
    }

    #[tokio::test]
    async fn an_imported_chat_finds_its_steers_and_answers_like_a_finished_turn() {
        let db = import_db().await;
        let long = format!("{}tail", "y".repeat(TURN_SEARCH_CHARS));
        let turn_texts = [
            "Use the EU region\nThe pool ran dry".to_string(),
            " \n ".to_string(),
            long.clone(),
        ];
        let chat = NewImport {
            turn_texts: &turn_texts,
            ..import("s1", ALICE, "c1")
        };
        import_chat_with(&db, &chat, &serde_json::json!([]), 5)
            .await
            .unwrap();
        let row = get_with(&db, ORG, "s1").await.unwrap().unwrap();
        let head = &long[..TURN_SEARCH_CHARS];
        assert_eq!(
            search_sections(row.search_text.as_deref()),
            (
                "why 5xx?",
                &*format!("use the eu region\nthe pool ran dry\n{head}")
            )
        );
    }

    #[tokio::test]
    async fn a_deleted_chat_loses_its_transcript_and_imports_again() {
        let db = import_db().await;
        let turns = serde_json::json!([1]);
        import_chat_with(&db, &import("s1", ALICE, "c1"), &turns, 5)
            .await
            .unwrap();
        mark_deleted_with(&db, ORG, "s1", ALICE, 6).await.unwrap();
        let again = import_chat_with(&db, &import("s2", ALICE, "c1"), &turns, 7)
            .await
            .unwrap();
        assert_eq!(again, Imported::Created("s2".into()));
        let gone = get_with(&db, ORG, "s1").await.unwrap().unwrap();
        assert_eq!((gone.seed, gone.import_client_id), (None, None));

        assert_eq!(
            forget_imports_with(&db, ORG, &["s2".to_string()])
                .await
                .unwrap(),
            1
        );
        assert_eq!(count_imports_with(&db, ORG).await.unwrap(), 0);
        let forgotten = get_with(&db, ORG, "s2").await.unwrap().unwrap();
        assert_eq!(forgotten.seed, None);
    }

    #[tokio::test]
    async fn a_list_lists_an_imported_chat_without_its_transcript() {
        let db = import_db().await;
        import_chat_with(&db, &import("s1", ALICE, "c1"), &serde_json::json!([1]), 5)
            .await
            .unwrap();
        let listed = list_for_user_with(&db, (ORG, ALICE), (None, 10), &ListFilter::default(), 0)
            .await
            .unwrap();
        assert_eq!(listed.len(), 1, "an import has no events, yet it lists");
        assert_eq!(listed[0].seed, None);
        assert_eq!(listed[0].import_client_id.as_deref(), Some("c1"));
        let many = get_many_with(&db, ORG, &["s1".to_string()]).await.unwrap();
        assert_eq!(many[0].seed, None);
        assert!(
            get_with(&db, ORG, "s1")
                .await
                .unwrap()
                .unwrap()
                .seed
                .is_some()
        );
    }

    /// Begins `turn_id` at `now` and ends it as `status`; returns the attempt's start.
    async fn ended_turn(
        db: &sea_orm::DatabaseConnection,
        turn_id: &str,
        now: i64,
        status: &str,
    ) -> i64 {
        begin_turn_with(db, ORG, SID, turn_id, now).await.unwrap();
        records::admit_with(db, ORG, SID, turn_id, 0, now)
            .await
            .unwrap();
        records::finish_with(db, ORG, SID, turn_id, status, None, None, None, now)
            .await
            .unwrap();
        now
    }

    #[tokio::test]
    async fn the_seen_turn_is_the_newest_one_marked() {
        let db = db().await;
        chat(&db, SID, ALICE, 1).await;
        assert_eq!(
            get_with(&db, ORG, SID).await.unwrap().unwrap().seen_turn_id,
            None
        );
        for (turn, now) in [("t1", 2), ("t2", 3)] {
            let attempt = ended_turn(&db, turn, now, records::TURN_COMPLETED).await;
            set_seen_turn_with(&db, ORG, SID, turn, attempt)
                .await
                .unwrap();
        }
        let row = get_with(&db, ORG, SID).await.unwrap().unwrap();
        assert_eq!(row.seen_turn_id.as_deref(), Some("t2"));
    }

    #[tokio::test]
    async fn a_stale_seen_write_never_moves_the_marker_back() {
        let db = db().await;
        chat(&db, SID, ALICE, 1).await;
        let first = ended_turn(&db, "t1", 2, records::TURN_COMPLETED).await;
        let second = ended_turn(&db, "t2", 3, records::TURN_COMPLETED).await;
        set_seen_turn_with(&db, ORG, SID, "t2", second)
            .await
            .unwrap();
        // The PATCH that read last_turn_id before t2 began lands last.
        set_seen_turn_with(&db, ORG, SID, "t1", first)
            .await
            .unwrap();
        let row = get_with(&db, ORG, SID).await.unwrap().unwrap();
        assert_eq!(row.seen_turn_id.as_deref(), Some("t2"));
    }

    #[tokio::test]
    async fn a_retry_of_the_same_turn_id_is_never_covered_by_the_failed_attempts_mark() {
        let db = db().await;
        chat(&db, SID, ALICE, 1).await;
        let failed = ended_turn(&db, "t1", 2, records::TURN_FAILED).await;
        set_seen_turn_with(&db, ORG, SID, "t1", failed)
            .await
            .unwrap();
        let seen = || async { get_with(&db, ORG, SID).await.unwrap().unwrap().seen_turn_id };
        assert_eq!(seen().await.as_deref(), Some("t1"));

        let retried = records::admit_with(&db, ORG, SID, "t1", 0, 5)
            .await
            .unwrap();
        assert_eq!(retried, records::Admission::Retried);
        assert_eq!(
            seen().await,
            None,
            "the retry clears the failed attempt's mark"
        );
        // A PATCH that read the failed attempt lands after the retry began, then after it ended.
        set_seen_turn_with(&db, ORG, SID, "t1", failed)
            .await
            .unwrap();
        assert_eq!(seen().await, None);
        records::finish_with(
            &db,
            ORG,
            SID,
            "t1",
            records::TURN_COMPLETED,
            None,
            None,
            Some(1),
            6,
        )
        .await
        .unwrap();
        set_seen_turn_with(&db, ORG, SID, "t1", failed)
            .await
            .unwrap();
        assert_eq!(seen().await, None);
        set_seen_turn_with(&db, ORG, SID, "t1", 5).await.unwrap();
        assert_eq!(seen().await.as_deref(), Some("t1"));
    }

    #[tokio::test]
    async fn an_imported_chat_bumps_its_owner_once() {
        for db in
            crate::table::ai_chat_user_versions::ai_chat_dbs_for_test("ai_chat_imports_bump").await
        {
            let turns = serde_json::json!([]);
            import_chat_with(&db, &import("s1", ALICE, "c1"), &turns, 5)
                .await
                .unwrap();
            assert_eq!(version(&db, ALICE).await, 1);
            import_chat_with(&db, &import("s2", ALICE, "c1"), &turns, 6)
                .await
                .unwrap();
            assert_eq!(version(&db, ALICE).await, 1, "the same chat again");
        }
    }

    #[tokio::test]
    async fn marking_a_turn_seen_bumps_its_owner_only_when_the_marker_moves() {
        let db = db().await;
        chat(&db, SID, ALICE, 1).await;
        let attempt = ended_turn(&db, "t1", 2, records::TURN_COMPLETED).await;
        let before = version(&db, ALICE).await;
        set_seen_turn_with(&db, ORG, SID, "t1", attempt)
            .await
            .unwrap();
        assert_eq!(version(&db, ALICE).await, before + 1);
        set_seen_turn_with(&db, ORG, SID, "t1", attempt)
            .await
            .unwrap();
        assert_eq!(version(&db, ALICE).await, before + 1, "already seen");
    }

    async fn version(db: &sea_orm::DatabaseConnection, user: &str) -> i64 {
        user_versions::get_with(db, ORG, user).await.unwrap()
    }

    /// Asserts each step moved ALICE's version by exactly `by`.
    struct Counter {
        seen: i64,
    }

    impl Counter {
        async fn step(&mut self, db: &sea_orm::DatabaseConnection, by: i64, what: &str) {
            let now = version(db, ALICE).await;
            assert_eq!(now - self.seen, by, "{what}");
            self.seen = now;
        }
    }

    #[tokio::test]
    async fn every_list_changing_session_write_bumps_the_owner_and_a_no_op_does_not() {
        for db in
            crate::table::ai_chat_user_versions::ai_chat_dbs_for_test("every_list_changing_").await
        {
            let mut c = Counter { seen: 0 };
            chat(&db, SID, ALICE, 1).await;
            c.step(&db, 1, "a new chat").await;
            chat(&db, SID, ALICE, 2).await;
            c.step(&db, 0, "an existing chat").await;
            set_prompt_title_with(&db, ORG, SID, "first", 3)
                .await
                .unwrap();
            c.step(&db, 1, "the prompt title").await;
            set_prompt_title_with(&db, ORG, SID, "second", 4)
                .await
                .unwrap();
            c.step(&db, 0, "a refused prompt title").await;
            set_auto_title_with(&db, ORG, SID, "generated", 5)
                .await
                .unwrap();
            c.step(&db, 1, "the generated title").await;
            set_auto_title_with(&db, ORG, SID, "generated", 6)
                .await
                .unwrap();
            c.step(&db, 0, "the same generated title").await;
            assert!(rename_with(&db, ORG, SID, ALICE, "mine").await.unwrap());
            c.step(&db, 1, "a rename").await;
            assert!(!rename_with(&db, ORG, SID, BOB, "theirs").await.unwrap());
            c.step(&db, 0, "another user's rename").await;
            assert_eq!(version(&db, BOB).await, 0);
            assert!(
                set_pinned_with(&db, (ORG, SID, ALICE), true, 7)
                    .await
                    .unwrap()
            );
            c.step(&db, 1, "a pin").await;
            assert!(
                advance_watermark_with(&db, ORG, SID, 1, NO_SEQ, 2, 8, 8, 8, None)
                    .await
                    .unwrap()
            );
            c.step(&db, 1, "the first committed batch").await;
            assert!(
                advance_watermark_with(&db, ORG, SID, 1, 2, 4, 9, 9, 9, None)
                    .await
                    .unwrap()
            );
            c.step(&db, 0, "a later batch").await;
            assert!(
                advance_watermark_with(&db, ORG, SID, 1, 4, 6, 10, 10, 10, Some(5))
                    .await
                    .unwrap()
            );
            c.step(&db, 1, "a batch carrying a confirmation").await;
            assert!(
                !advance_watermark_with(&db, ORG, SID, 1, 4, 8, 11, 11, 11, Some(5))
                    .await
                    .unwrap()
            );
            c.step(&db, 0, "a fenced batch").await;
            assert!(hand_off_bumping(&db, ORG, SID, "sre").await.unwrap());
            c.step(&db, 1, "a hand-off").await;
            assert!(!hand_off_bumping(&db, ORG, SID, "sre").await.unwrap());
            c.step(&db, 0, "a hand-off to the same agent").await;
            assert!(mark_deleted_with(&db, ORG, SID, ALICE, 12).await.unwrap());
            c.step(&db, 1, "a delete").await;
            assert!(!mark_deleted_with(&db, ORG, SID, ALICE, 13).await.unwrap());
            c.step(&db, 0, "a repeated delete").await;
        }
    }

    #[tokio::test]
    async fn new_chats_clear_all_and_retention_bump_their_owners() {
        for db in
            crate::table::ai_chat_user_versions::ai_chat_dbs_for_test("new_chats_clear_all_").await
        {
            let mut c = Counter { seen: 0 };
            let fork = NewFork {
                org_id: ORG,
                session_id: "fork",
                user_id: ALICE,
                user_email: "a@x",
                agent_type: "o2-ai",
                title: "copy",
                share_id: "share-1",
                seed_seq: 1,
                seed: None,
            };
            insert_fork_with(&db, &fork, 1).await.unwrap();
            c.step(&db, 1, "a fork").await;
            let seed = serde_json::json!({"turns": []});
            let branch = NewBranch {
                org_id: ORG,
                session_id: "branch",
                user_id: ALICE,
                user_email: "a@x",
                agent_type: "o2-ai",
                title: "branch",
                seed: &seed,
                branched_from: None,
            };
            insert_branch_with(&db, &branch, 2).await.unwrap();
            c.step(&db, 1, "a branch").await;
            assert_eq!(
                mark_all_deleted_with(&db, ORG, ALICE, &[], 3)
                    .await
                    .unwrap()
                    .len(),
                2
            );
            c.step(&db, 1, "clear all").await;
            assert!(
                mark_all_deleted_with(&db, ORG, ALICE, &[], 4)
                    .await
                    .unwrap()
                    .is_empty()
            );
            c.step(&db, 0, "clear all with nothing left").await;

            chat(&db, "bob-chat", BOB, 5).await;
            let bob = version(&db, BOB).await;
            assert_eq!(purge_expired_with(&db, ORG, 100).await.unwrap(), 3);
            c.step(&db, 1, "a retention purge").await;
            assert_eq!(version(&db, BOB).await, bob + 1);
            assert_eq!(purge_expired_with(&db, ORG, 100).await.unwrap(), 0);
            c.step(&db, 0, "a purge with nothing to purge").await;
        }
    }

    #[tokio::test]
    async fn every_admission_write_bumps_after_itself_so_the_bump_is_the_last_write() {
        for db in
            crate::table::ai_chat_user_versions::ai_chat_dbs_for_test("admission_writes_").await
        {
            let mut c = Counter { seen: 0 };
            chat(&db, SID, ALICE, 1).await;
            c.step(&db, 1, "a new chat").await;
            assert_eq!(bump_epoch_with(&db, ORG, SID, 1, 2).await.unwrap(), Some(2));
            c.step(&db, 1, "a new epoch moves updated_at").await;
            assert_eq!(bump_epoch_with(&db, ORG, SID, 1, 3).await.unwrap(), None);
            c.step(&db, 0, "a lost epoch race").await;
            bind_opencode_session_with(&db, ORG, SID, "ses_A", 3)
                .await
                .unwrap();
            c.step(&db, 1, "a bind moves updated_at").await;
            bind_opencode_session_with(&db, ORG, SID, "ses_A", 3)
                .await
                .unwrap();
            c.step(&db, 0, "the same bind again").await;
            assert!(begin_turn_with(&db, ORG, SID, "t1", 4).await.unwrap());
            c.step(&db, 1, "the last turn id").await;
            assert!(!begin_turn_with(&db, ORG, SID, "t1", 5).await.unwrap());
            c.step(&db, 0, "the same turn again").await;
            append_search_text_with(&db, ORG, SID, "why is p99 slow")
                .await
                .unwrap();
            c.step(&db, 1, "a prompt `q` can now find").await;
            append_search_text_with(&db, ORG, "gone", "x")
                .await
                .unwrap();
            c.step(&db, 0, "no chat to index").await;
        }
    }

    #[tokio::test]
    async fn an_org_tombstone_bumps_each_owner_of_a_changed_chat_once() {
        for db in crate::table::ai_chat_user_versions::ai_chat_dbs_for_test("org_tombstone_").await
        {
            chat(&db, "a1", ALICE, 1).await;
            chat(&db, "a2", ALICE, 1).await;
            chat(&db, "b1", BOB, 1).await;
            assert!(mark_deleted_with(&db, ORG, "b1", BOB, 2).await.unwrap());
            let (alice, bob) = (version(&db, ALICE).await, version(&db, BOB).await);
            let mut gone = mark_org_deleted_with(&db, ORG, 3).await.unwrap();
            gone.sort();
            assert_eq!(gone, vec!["a1".to_string(), "a2".to_string()]);
            assert_eq!(version(&db, ALICE).await, alice + 1);
            assert_eq!(
                version(&db, BOB).await,
                bob,
                "bob's only chat was already gone"
            );
        }
    }

    /// Waits, without sleeping, until another connection blocks on a row lock of the chats.
    async fn until_a_writer_waits(db: &sea_orm::DatabaseConnection) {
        let sql = "SELECT count(*) AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' \
                   AND query ILIKE '%ai_chat_sessions%'";
        for _ in 0..100_000 {
            let row = db
                .query_one(sea_orm::Statement::from_string(
                    db.get_database_backend(),
                    sql.to_string(),
                ))
                .await
                .unwrap()
                .unwrap();
            if row.try_get::<i64>("", "n").unwrap() > 0 {
                return;
            }
            tokio::task::yield_now().await;
        }
        panic!("no writer ever waited on the chat rows");
    }

    #[tokio::test]
    async fn a_clear_all_that_loses_the_race_bumps_nobody_and_reports_nothing() {
        for db in crate::table::ai_chat_user_versions::ai_chat_dbs_for_test("clear_race_").await {
            if db.get_database_backend() != sea_orm::DbBackend::Postgres {
                continue;
            }
            chat(&db, "a1", ALICE, 1).await;
            chat(&db, "a2", ALICE, 1).await;
            let winner = db.begin().await.unwrap();
            let won = mark_all_deleted_with(&winner, ORG, ALICE, &[], 2)
                .await
                .unwrap();
            assert_eq!(won.len(), 2);
            let before = version(&db, ALICE).await;
            let (lost, ()) = tokio::join!(mark_all_deleted_with(&db, ORG, ALICE, &[], 3), async {
                until_a_writer_waits(&db).await;
                winner.commit().await.unwrap();
            });
            let lost = lost.unwrap();
            assert!(lost.is_empty(), "{lost:?}");
            assert_eq!(
                version(&db, ALICE).await,
                before + 1,
                "only the winner bumps"
            );
        }
    }

    #[tokio::test]
    async fn a_purge_that_loses_the_race_bumps_nobody() {
        for db in crate::table::ai_chat_user_versions::ai_chat_dbs_for_test("purge_race_").await {
            if db.get_database_backend() != sea_orm::DbBackend::Postgres {
                continue;
            }
            chat(&db, "a1", ALICE, 1).await;
            chat(&db, "b1", BOB, 1).await;
            let winner = db.begin().await.unwrap();
            assert_eq!(purge_expired_with(&winner, ORG, 100).await.unwrap(), 2);
            let (alice, bob) = (version(&db, ALICE).await, version(&db, BOB).await);
            let (lost, ()) = tokio::join!(purge_expired_with(&db, ORG, 100), async {
                until_a_writer_waits(&db).await;
                winner.commit().await.unwrap();
            });
            assert_eq!(lost.unwrap(), 0);
            assert_eq!(
                version(&db, ALICE).await,
                alice + 1,
                "only the winner bumps"
            );
            assert_eq!(version(&db, BOB).await, bob + 1);
        }
    }

    #[tokio::test]
    async fn a_confirmation_batch_marks_its_seq_under_its_own_bump_and_a_fenced_one_does_not() {
        for db in crate::table::ai_chat_user_versions::ai_chat_dbs_for_test("asked_mark_").await {
            let asked = || async {
                ai_turn_marks::asked_per_session_with(&db, (ORG, "a@x"), &[SID.to_string()], 20)
                    .await
                    .unwrap()
                    .remove(SID)
                    .unwrap_or_default()
                    .into_iter()
                    .map(|(_, seq)| seq.to_string())
                    .collect::<Vec<_>>()
            };
            chat(&db, SID, ALICE, 1).await;
            assert!(
                advance_watermark_with(&db, ORG, SID, 1, NO_SEQ, 2, 8, 8, 8, None)
                    .await
                    .unwrap()
            );
            assert!(asked().await.is_empty(), "a batch without a confirmation");
            let before = version(&db, ALICE).await;
            assert!(
                advance_watermark_with(&db, ORG, SID, 1, 2, 6, 9, 9, 9, Some(4))
                    .await
                    .unwrap()
            );
            assert_eq!(asked().await, vec!["4".to_string()]);
            assert_eq!(version(&db, ALICE).await, before + 1);
            assert!(
                !advance_watermark_with(&db, ORG, SID, 1, 2, 9, 10, 10, 10, Some(8))
                    .await
                    .unwrap()
            );
            assert_eq!(asked().await, vec!["4".to_string()], "a fenced batch");
            assert_eq!(version(&db, ALICE).await, before + 1);
        }
    }

    #[tokio::test]
    async fn started_chats_leave_out_system_agents_and_chats_made_from_another() {
        let db = db().await;
        let first = chat(&db, "first", ALICE, 100).await;
        let row = |id: &str| Model {
            session_id: id.into(),
            ..first.clone()
        };
        for row in [
            Model {
                status: STATUS_DELETED.into(),
                ..row("deleted")
            },
            Model {
                created_at: 99,
                ..row("early")
            },
            Model {
                agent_type: "sre-rca".into(),
                ..row("rca")
            },
            Model {
                agent_type: "autoresolve".into(),
                ..row("run")
            },
            Model {
                import_client_id: Some("c1".into()),
                ..row("import")
            },
            Model {
                branched_from: Some("{}".into()),
                ..row("branch")
            },
            Model {
                forked_from_share: Some("share-1".into()),
                ..row("fork")
            },
        ] {
            Entity::insert(ActiveModel::from(row))
                .exec_without_returning(&db)
                .await
                .unwrap();
        }
        let started = count_started_since(&db, 100, &["sre-rca", "autoresolve"]).await;
        assert_eq!(started.unwrap(), 2);
    }
}
