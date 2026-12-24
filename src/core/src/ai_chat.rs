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

//! The `_o2_ai_chat_events` store behind persisted chat turns, and its verified reader.

pub mod admission;
pub mod cancel;
pub mod fork;
pub mod grants;
pub mod handoff;
pub mod live;
pub mod projection;
pub mod rca_ledger;
pub mod rca_thread;
pub mod record_v2;
pub mod toolset_calls;
pub mod turn_error;

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    sync::{Arc, LazyLock as Lazy},
    time::Duration,
};

use anyhow::Result;
use common::meta::organization::OrgAiSettings;
use config::{
    meta::{
        search::{Request as SearchRequest, SearchEventType},
        self_reporting::ai_chat::{AI_CHAT_EVENTS_STREAM, as_chat_history_reader},
        stream::{StreamParams, StreamSettings, StreamType},
    },
    metrics,
    utils::{json, schema::schema_eq, time::now_micros},
};
use dashmap::DashMap;
use infra::table::{
    ai_chat_sessions::{self, NO_SEQ, STATUS_ACTIVE},
    ai_chat_shares, ai_chat_turns,
};
use o2_enterprise::enterprise::ai::{
    chat::{
        AiChatEventRecord, Binding, CancelReason, ChatStore, RecordContext, TurnResult,
        batcher::DurableEvent,
        record::{assemble_event, to_records},
        registry,
    },
    client::{AiAgentClient, AiCaller, get_agent_client},
};
use search_service::input::SearchInput;
use tokio::sync::OnceCell;

// A failed initialization leaves the org's cell empty, so the next write retries it.
static INITIALIZED_ORGS: Lazy<DashMap<String, Arc<OnceCell<()>>>> = Lazy::new(DashMap::new);

const SESSION_FIELD: &str = "session_id";
/// A window is a `seq` range, so every stored copy of one event is compared in the same window.
const READ_WINDOW: i64 = 500;
/// Search-visibility lag is retried this often before a missing committed event is an error.
const READ_RETRIES: u32 = 4;
const REFRESH_BATCH: usize = 500;
/// A failed turn's prompt; stored at seq `NO_SEQ`, so no committed read ever selects it.
pub const TURN_PROMPT_EVENT: &str = "turn_prompt";

/// Writes a persisted turn's durable events to the org's protected stream and its session index.
pub struct StreamChatStore {
    retention_days: i64,
}

impl StreamChatStore {
    pub fn new(retention_days: i64) -> Self {
        Self { retention_days }
    }
}

#[async_trait::async_trait]
impl ChatStore for StreamChatStore {
    async fn write_events(&self, org_id: &str, records: Vec<AiChatEventRecord>) -> Result<()> {
        if records.is_empty() {
            return Ok(());
        }
        ensure_stream_initialized(org_id, self.retention_days).await;
        let values = records
            .iter()
            .map(config::utils::json::to_value)
            .collect::<Result<Vec<_>, _>>()?;
        let stream = StreamParams::new(org_id, AI_CHAT_EVENTS_STREAM, StreamType::Logs);
        crate::self_reporting::ingest_internal_logs(values, stream).await
    }

    async fn bind_opencode_session(
        &self,
        org_id: &str,
        session_id: &str,
        opencode_session_id: &str,
    ) -> Result<Binding> {
        ai_chat_sessions::bind_opencode_session(
            org_id,
            session_id,
            opencode_session_id,
            now_micros(),
        )
        .await
        .map_err(|e| anyhow::anyhow!("{e}"))
    }

    async fn advance_watermark(
        &self,
        org_id: &str,
        session_id: &str,
        epoch: i64,
        expected_prev_seq: i64,
        new_seq: i64,
        first_event_at: i64,
        last_event_at: i64,
        confirm_seq: Option<i64>,
    ) -> Result<bool> {
        let now = now_micros();
        let advanced = ai_chat_sessions::advance_watermark(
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
        .map_err(|e| anyhow::anyhow!("{e}"))?;
        if advanced {
            metrics::AI_CHAT_PERSIST_LAG_MILLISECONDS
                .with_label_values(&[org_id])
                .set((now - first_event_at).max(0) / 1000);
        }
        Ok(advanced)
    }

    async fn set_auto_title(&self, org_id: &str, session_id: &str, title: &str) -> Result<()> {
        ai_chat_sessions::set_auto_title(org_id, session_id, title, now_micros())
            .await
            .map_err(|e| anyhow::anyhow!("{e}"))
    }

    async fn bump_epoch(
        &self,
        org_id: &str,
        session_id: &str,
        expected_epoch: i64,
    ) -> Result<Option<i64>> {
        ai_chat_sessions::bump_epoch(org_id, session_id, expected_epoch, now_micros())
            .await
            .map_err(|e| anyhow::anyhow!("{e}"))
    }

    async fn read_committed_events(
        &self,
        org_id: &str,
        session_id: &str,
        after_seq: i64,
    ) -> Result<Vec<DurableEvent>> {
        let row = ai_chat_sessions::get(org_id, session_id)
            .await
            .map_err(|e| anyhow::anyhow!("{e}"))?
            .ok_or_else(|| anyhow::anyhow!("unknown chat session {session_id}"))?;
        Ok(read_committed_events(&row, after_seq).await?)
    }

    async fn finish_turn(
        &self,
        org_id: &str,
        session_id: &str,
        turn_id: &str,
        status: &str,
        error_code: Option<&str>,
        start_seq: Option<i64>,
        end_seq: Option<i64>,
    ) -> Result<bool> {
        let finished = ai_chat_turns::finish(
            org_id,
            session_id,
            turn_id,
            status,
            error_code,
            start_seq,
            end_seq,
            now_micros(),
        )
        .await
        .map_err(|e| anyhow::anyhow!("{e}"))?;
        if !finished {
            log::warn!(
                "[AI-CHAT] turn {turn_id} of {org_id}/{session_id} was no longer running \
                 when it ended as {status}"
            );
        }
        // Only the call that closed the record indexes, so a turn's text is added once.
        if finished && let (Some(start_seq), Some(end_seq)) = (start_seq, end_seq) {
            let chat = (org_id.to_string(), session_id.to_string());
            tokio::spawn(index_turn_text(chat, (start_seq, end_seq)));
        }
        Ok(finished)
    }

    async fn is_deleted(&self, org_id: &str, session_id: &str) -> Result<bool> {
        let row = ai_chat_sessions::get(org_id, session_id)
            .await
            .map_err(|e| anyhow::anyhow!("{e}"))?;
        Ok(row.is_none_or(|row| row.status != STATUS_ACTIVE))
    }
}

/// Why committed history could not be read back intact.
#[derive(Debug, thiserror::Error)]
pub enum ReadError {
    /// Committed events are missing (after retrying for visibility lag).
    #[error("committed history has a gap: expected seq {expected}, found {found:?}")]
    Gap { expected: i64, found: Option<i64> },
    /// Two stored versions of one seq that no turn record or epoch tells apart.
    #[error("seq {seq} is stored with different contents ({a} vs {b})")]
    Divergence { seq: i64, a: String, b: String },
    /// A stored row does not verify against its own hash, or cannot be decoded.
    #[error("stored event is corrupt: {0}")]
    Corrupt(String),
    #[error("the index row claims committed events but no time range")]
    NoTimeRange,
    #[error("reading the chat-events stream failed: {0}")]
    Search(String),
}

impl ReadError {
    fn reason(&self) -> &'static str {
        match self {
            ReadError::Gap { .. } => "gap",
            ReadError::Divergence { .. } => "divergence",
            ReadError::Corrupt(_) => "hash",
            ReadError::NoTimeRange => "index",
            ReadError::Search(_) => "search",
        }
    }
}

/// One committed event: the stored rows (its parts, in order) it was assembled from.
pub type StoredEvent = (Vec<AiChatEventRecord>, DurableEvent);
/// Delete requests per chat, each by its key, oldest first.
pub type PendingRequests = HashMap<String, Vec<(String, projection::DeleteRequest)>>;

/// Which stored rows count as a chat's committed history (contract R1).
#[derive(Debug, Default)]
struct Resolver {
    /// Rows of any other opencode session were written by an abandoned replica.
    opencode_session_id: Option<String>,
    epoch: i64,
    /// `(first_seq, last_seq, turn_id)` each recorded turn committed.
    coverage: Vec<(i64, i64, String)>,
}

impl Resolver {
    fn new(row: &ai_chat_sessions::Model, records: &[ai_chat_turns::Model]) -> Self {
        Self {
            opencode_session_id: row.opencode_session_id.clone(),
            epoch: row.session_epoch,
            coverage: turn_coverage(records, row.last_committed_seq),
        }
    }

    fn admits(&self, row: &AiChatEventRecord) -> bool {
        self.opencode_session_id
            .as_deref()
            .is_none_or(|bound| row.opencode_session_id == bound)
    }

    /// The turn that committed `seq`; the latest recorded one when ranges overlap.
    fn covering_turn(&self, seq: i64) -> Option<&str> {
        self.coverage
            .iter()
            .rev()
            .find(|(first, last, _)| (*first..=*last).contains(&seq))
            .map(|(.., turn)| turn.as_str())
    }

    /// The committed version of `seq` among its complete stored versions (`None`: not visible).
    fn pick<'a>(
        &self,
        seq: i64,
        versions: &'a [Version],
    ) -> std::result::Result<Option<&'a Version>, ReadError> {
        // Rows of any other turn at a seq a recorded turn committed are stray, whatever they hold.
        let candidates: Vec<&Version> = match self.covering_turn(seq) {
            Some(turn) => versions.iter().filter(|v| v.turn_id == turn).collect(),
            None => versions.iter().collect(),
        };
        if distinct_hashes(candidates.iter().copied()) <= 1 {
            // Empty: only strays are visible, the committing turn's rows are not yet.
            return Ok(candidates.first().copied());
        }
        let newest = candidates
            .iter()
            .map(|v| v.epoch)
            .filter(|epoch| *epoch <= self.epoch)
            .max();
        let newest: Vec<&Version> = candidates
            .iter()
            .copied()
            .filter(|v| Some(v.epoch) == newest)
            .collect();
        match distinct_hashes(newest.iter().copied()) {
            1 => Ok(newest.first().copied()),
            _ => Err(divergence(seq, candidates.into_iter())),
        }
    }
}

/// One stored version of an event: every part row a single write produced for it.
#[derive(Debug)]
struct Version {
    turn_id: String,
    epoch: i64,
    hash: String,
    parts: BTreeMap<i64, AiChatEventRecord>,
}

impl Version {
    fn is_complete(&self) -> bool {
        self.parts
            .values()
            .next()
            .is_some_and(|row| row.parts >= 1 && self.parts.len() as i64 == row.parts)
    }
}

/// A turn's prompt, kept as a `turn_prompt` event when the turn ends having committed nothing.
pub struct TurnPrompt {
    ctx: RecordContext,
    prompt: String,
    admitted_seq: i64,
}

impl TurnPrompt {
    pub fn new(ctx: RecordContext, prompt: &str, admitted_seq: i64) -> Self {
        Self {
            ctx,
            prompt: prompt.to_string(),
            admitted_seq,
        }
    }

    /// Whether a turn that ended so stored nothing of its prompt and shows as failed.
    pub fn lost_by(&self, result: TurnResult, committed_seq: i64) -> bool {
        committed_seq <= self.admitted_seq
            && !matches!(result, TurnResult::Cancelled | TurnResult::Deleted)
    }

    /// Best effort: a lost write leaves the turn as it read before, without its prompt.
    pub async fn keep(self, retention_days: i64, max_part_bytes: usize) {
        let rows = turn_prompt_records(&self.ctx, &self.prompt, now_micros(), max_part_bytes);
        let store = StreamChatStore::new(retention_days);
        if let Err(e) = store.write_events(&self.ctx.org_id, rows).await {
            log::warn!(
                "[AI-CHAT] cannot keep the prompt of failed turn {} of {}/{}: {e}",
                self.ctx.turn_id,
                self.ctx.org_id,
                self.ctx.session_id
            );
        }
    }
}

/// A chat's verified, contiguous committed events past `after_seq`, or an error, never fewer.
pub async fn read_committed_events(
    row: &ai_chat_sessions::Model,
    after_seq: i64,
) -> std::result::Result<Vec<DurableEvent>, ReadError> {
    Ok(read_verified(row, after_seq)
        .await?
        .into_iter()
        .map(|(_, event)| event)
        .collect())
}

/// The verified, contiguous committed events a read could get, and where they stop.
#[derive(Debug, Default)]
pub struct CommittedPrefix {
    pub events: Vec<DurableEvent>,
    /// The first committed seq that is not stored; every later one is missing too. `None` when
    /// the history is whole.
    pub lost_from: Option<i64>,
}

/// [`read_committed_events`], but a lost tail (events missing from some seq up to the
/// watermark, as after a kill before the store flushed) returns the prefix before it.
/// A hole with stored events after it, divergence and corruption stay errors.
pub async fn read_committed_prefix(
    row: &ai_chat_sessions::Model,
    after_seq: i64,
) -> std::result::Result<CommittedPrefix, ReadError> {
    let (events, lost_from) = logged(
        row,
        after_seq,
        read_committed_inner(row, after_seq, true).await,
    )?;
    if let Some(seq) = lost_from {
        metrics::AI_CHAT_READ_INTEGRITY_ERRORS_TOTAL
            .with_label_values(&[&row.org_id, "tail"])
            .inc();
        log::warn!(
            "[AI-CHAT] committed history of {}/{} lost its tail: seq {seq} to {} are not stored",
            row.org_id,
            row.session_id,
            row.last_committed_seq
        );
    }
    Ok(CommittedPrefix {
        events: events.into_iter().map(|(_, event)| event).collect(),
        lost_from,
    })
}

/// Chats whose newest turn asked to confirm a delete: each request by its key (its call id, or
/// `#seq` without one), oldest first.
pub async fn pending_confirmations(
    org_id: &str,
    chats: &[(&ai_chat_sessions::Model, &str, i64)],
) -> std::result::Result<HashMap<String, Vec<(String, projection::DeleteRequest)>>, ReadError> {
    pending_confirmations_seen(org_id, chats)
        .await
        .map(|(pending, _)| pending)
}

/// [`pending_confirmations`], plus every committed seq the search returned per chat.
pub async fn pending_confirmations_seen(
    org_id: &str,
    chats: &[(&ai_chat_sessions::Model, &str, i64)],
) -> std::result::Result<(PendingRequests, HashMap<String, HashSet<i64>>), ReadError> {
    let newest: Vec<(&ai_chat_sessions::Model, &str, i64)> = chats
        .iter()
        .filter(|(c, ..)| c.last_committed_seq > NO_SEQ && c.last_event_at.is_some())
        .copied()
        .collect();
    let Some(start) = newest.iter().map(|(.., at)| *at).min() else {
        return Ok((HashMap::new(), HashMap::new()));
    };
    let end = newest
        .iter()
        .filter_map(|(c, ..)| c.last_event_at)
        .max()
        .unwrap_or(start)
        .max(start);
    let quoted = |ids: Vec<&str>| {
        ids.iter()
            .map(|id| format!("'{}'", id.replace('\'', "''")))
            .collect::<Vec<_>>()
            .join(", ")
    };
    let sql = format!(
        "SELECT * FROM \"{AI_CHAT_EVENTS_STREAM}\" WHERE session_id IN ({}) AND turn_id IN ({}) \
         AND str_match(payload, 'delete_confirmation') ORDER BY seq ASC",
        quoted(newest.iter().map(|(c, ..)| c.session_id.as_str()).collect()),
        quoted(newest.iter().map(|(_, turn, _)| *turn).collect()),
    );
    let rows = search_rows(org_id, sql, start, end).await?;
    let mut pending: PendingRequests = HashMap::new();
    let mut seen: HashMap<String, HashSet<i64>> = HashMap::new();
    for row in rows {
        let Some((chat, ..)) = newest
            .iter()
            .find(|(c, turn, _)| c.session_id == row.session_id && *turn == row.turn_id)
        else {
            continue;
        };
        if row.seq <= NO_SEQ || row.seq > chat.last_committed_seq {
            continue;
        }
        seen.entry(row.session_id.clone())
            .or_default()
            .insert(row.seq);
        // A split event cannot be parsed from one row; it still waits, timed by the row's write.
        let requests = match row.to_verified_event() {
            Ok(event) => projection::delete_confirmation_requests(&event.event_type, &event.data),
            Err(_) => vec![projection::DeleteRequest::unreadable(row.timestamp / 1000)],
        };
        let entry = pending.entry(row.session_id.clone()).or_default();
        for request in requests {
            // One request is one call id; an unreadable one counts once per event.
            let key = if request.call.is_empty() {
                format!("#{}", row.seq)
            } else {
                request.call.clone()
            };
            entry.retain(|(k, _)| *k != key);
            entry.push((key, request));
        }
    }
    Ok((pending, seen))
}

/// The kept prompts of `turn_ids`, by turn; a deleted chat's are never read.
pub async fn failed_turn_prompts(
    row: &ai_chat_sessions::Model,
    turn_ids: &[&str],
    since: i64,
) -> std::result::Result<HashMap<String, String>, ReadError> {
    if row.status != STATUS_ACTIVE || turn_ids.is_empty() {
        return Ok(HashMap::new());
    }
    let quoted = |v: &str| format!("'{}'", v.replace('\'', "''"));
    let turns: Vec<String> = turn_ids.iter().map(|t| quoted(t)).collect();
    let sql = format!(
        "SELECT * FROM \"{AI_CHAT_EVENTS_STREAM}\" WHERE session_id = {} AND seq = {NO_SEQ} \
         AND event_type = '{TURN_PROMPT_EVENT}' AND turn_id IN ({})",
        quoted(&row.session_id),
        turns.join(", ")
    );
    let rows = search_rows(&row.org_id, sql, since, now_micros()).await?;
    Ok(prompts_of(rows))
}

/// Rewrites committed rows with fresh timestamps (caller holds the lease); returns how many.
pub async fn refresh_chat_history(
    org_id: &str,
    session_id: &str,
    retention_days: i64,
) -> Result<usize> {
    // Re-read under the lease: the row the caller listed may predate the last turn's commits.
    let Some(row) = ai_chat_sessions::get(org_id, session_id)
        .await
        .map_err(|e| anyhow::anyhow!("{e}"))?
        .filter(|row| row.status == STATUS_ACTIVE)
    else {
        return Ok(0);
    };
    let events = read_verified(&row, NO_SEQ).await?;
    if events.is_empty() {
        return Ok(0);
    }
    ensure_stream_initialized(org_id, retention_days).await;
    let stream = StreamParams::new(org_id, AI_CHAT_EVENTS_STREAM, StreamType::Logs);
    let rows: Vec<&AiChatEventRecord> = events.iter().flat_map(|(rows, _)| rows).collect();
    let first = now_micros();
    let mut last = first;
    for chunk in rows.chunks(REFRESH_BATCH) {
        last = now_micros().max(last);
        let values = chunk
            .iter()
            .map(|record| {
                let mut copy = (*record).clone();
                copy.timestamp = last;
                json::to_value(copy)
            })
            .collect::<Result<Vec<_>, _>>()?;
        crate::self_reporting::ingest_internal_logs(values, stream.clone()).await?;
    }
    let moved = ai_chat_sessions::set_refreshed_range(
        org_id,
        session_id,
        first,
        last,
        row.last_committed_seq,
    )
    .await
    .map_err(|e| anyhow::anyhow!("{e}"))?;
    if !moved {
        anyhow::bail!("the chat committed more events during the refresh; retried next pass");
    }
    Ok(events.len())
}

/// Delete every chat `user_id` owns in `org_id` as the user's own delete does; returns their ids.
pub async fn delete_all_for_user(org_id: &str, user_id: &str) -> Result<Vec<String>> {
    // A system's run (an AutoResolve run's session) is not the user's chat to clear or stop.
    let except = admission::SYSTEM_SESSION_AGENT_TYPES;
    match ai_chat_sessions::active_ids_for_user(org_id, user_id, &except).await {
        Ok(ids) => {
            for session_id in ids {
                registry::cancel(org_id, &session_id, CancelReason::Deleted);
            }
        }
        Err(e) => log::warn!("[AI-CHAT] cannot list chats of {org_id}/{user_id} to stop: {e}"),
    }
    let now = now_micros();
    let session_ids = ai_chat_sessions::mark_all_deleted(org_id, user_id, &except, now)
        .await
        .map_err(|e| anyhow::anyhow!("{e}"))?;
    if !session_ids.is_empty()
        && let Err(e) = ai_chat_shares::revoke_for_sessions(org_id, &session_ids, now).await
    {
        // A share of a deleted chat is already unservable; this only tidies the rows.
        log::error!("[AI-CHAT] cannot revoke shares of deleted chats in {org_id}: {e}");
    }
    Ok(session_ids)
}

/// Tombstone the org's chats and drop each from every o2-ai replica; `Err` while a copy may stay.
pub async fn purge_org_replicas(org_id: &str) -> Result<()> {
    // The update names the chats it tombstones, so none waits on a lagging listing.
    let mut session_ids = ai_chat_sessions::mark_org_deleted(org_id, now_micros())
        .await
        .map_err(|e| anyhow::anyhow!("{e}"))?;
    for session_id in ai_chat_sessions::list_unpurged_ids_by_org(org_id)
        .await
        .map_err(|e| anyhow::anyhow!("{e}"))?
    {
        if !session_ids.contains(&session_id) {
            session_ids.push(session_id);
        }
    }
    if session_ids.is_empty() {
        return Ok(());
    }
    for session_id in &session_ids {
        registry::cancel(org_id, session_id, CancelReason::Deleted);
    }
    // No client reaches no replica, as the retention sweep also assumes.
    let Some(client) = get_agent_client() else {
        return Ok(());
    };
    let auth = replica_purge_auth(org_id).await;
    let failed = purge_each(
        &session_ids,
        |session_id| {
            let (client, auth) = (client.clone(), auth.clone());
            async move { purge_replica_copy(&client, org_id, &auth, &session_id).await }
        },
        |session_id| async move {
            ai_chat_sessions::mark_replica_purged(org_id, &session_id, now_micros())
                .await
                .map_err(|e| anyhow::anyhow!("{e}"))
        },
    )
    .await?;
    if failed > 0 {
        anyhow::bail!(
            "{failed} of {} chats of {org_id} may still be held by an o2-ai replica",
            session_ids.len()
        );
    }
    Ok(())
}

/// Forget that the org's chat-events stream was set up, so a reused org id sets it up again.
pub fn forget_org(org_id: &str) {
    INITIALIZED_ORGS.remove(org_id);
}

/// The system caller a replica purge sends: the SRE agent, else only the internal secret.
pub async fn replica_purge_auth(org_id: &str) -> AiCaller {
    match crate::organization::get_sre_agent_credentials(org_id).await {
        Ok((email, token)) => {
            let auth = crate::auth::build_basic_auth_header(&email, &token);
            AiCaller::system(org_id, email, auth)
        }
        // o2-ai still accepts the internal secret the client attaches.
        Err(_) => AiCaller::system(org_id, "", ""),
    }
}

/// `replica_purge_auth` for the retention sweep, which keeps re-purging a deleted org's chats.
pub async fn sweep_purge_auth(org_id: &str) -> AiCaller {
    // Minting the SRE account would re-create users and tuples the org's teardown removed.
    if crate::db::org_status::is_gone(org_id) {
        return AiCaller::system(org_id, "", "");
    }
    replica_purge_auth(org_id).await
}

/// Ask every live o2-ai replica to drop one deleted chat, counted in the replica purge metric.
pub async fn purge_replica_copy(
    client: &AiAgentClient,
    org_id: &str,
    caller: &AiCaller,
    session_id: &str,
) -> Result<()> {
    let result = client
        .delete_session_everywhere(session_id, org_id, caller)
        .await;
    let label = if result.is_ok() { "ok" } else { "failed" };
    metrics::AI_CHAT_REPLICA_PURGES_TOTAL
        .with_label_values(&[label])
        .inc();
    result
}

/// Split a chat's events into chunks of whole turns of at most `max_events` (a longer turn alone).
pub fn turn_chunks(events: &[DurableEvent], max_events: usize) -> Vec<&[DurableEvent]> {
    let mut starts = vec![0usize];
    let mut seen_users = HashSet::new();
    for (i, event) in events.iter().enumerate() {
        if let Some(id) = user_message_id(event)
            && seen_users.insert(id.to_string())
            && i > 0
        {
            starts.push(i);
        }
    }
    starts.push(events.len());

    let mut chunks = Vec::new();
    let mut chunk_start = 0;
    for window in starts.windows(2) {
        let (turn_start, turn_end) = (window[0], window[1]);
        if turn_end - chunk_start > max_events.max(1) && turn_start > chunk_start {
            chunks.push(&events[chunk_start..turn_start]);
            chunk_start = turn_start;
        }
    }
    if chunk_start < events.len() {
        chunks.push(&events[chunk_start..]);
    }
    chunks
}

/// Create the org's chat-events stream with the expected schema and settings, once per node.
pub async fn ensure_stream_initialized(org_id: &str, retention_days: i64) {
    let cell = INITIALIZED_ORGS
        .entry(org_id.to_string())
        .or_insert_with(|| Arc::new(OnceCell::new()))
        .clone();
    let _ = cell
        .get_or_try_init(|| async {
            purge_stream_alerts(org_id).await;
            initialize_schema(org_id).await.inspect_err(|e| {
                log::warn!(
                    "[AI-CHAT] Failed to initialize {AI_CHAT_EVENTS_STREAM} schema for org {org_id}: {e}"
                )
            })?;
            initialize_settings(org_id, retention_days)
                .await
                .inspect_err(|e| {
                    log::warn!(
                        "[AI-CHAT] Failed to apply {AI_CHAT_EVENTS_STREAM} settings for org {org_id}: {e}"
                    )
                })
        })
        .await;
}

/// The org's settings, the defaults when never saved; `Err` when they cannot be read.
pub async fn org_settings(org_id: &str) -> Result<OrgAiSettings, infra::errors::Error> {
    Ok(db::organization::get_org_ai_settings(org_id)
        .await?
        .unwrap_or_default())
}

/// Best effort: a finished turn's steers and answer join what chat search matches.
async fn index_turn_text((org_id, session_id): (String, String), (start_seq, end_seq): (i64, i64)) {
    // A replica can still hold the watermark before this turn's last batch, and nothing re-indexes.
    let primary = infra::db::get_orm_client_rw().await;
    let mut row = match ai_chat_sessions::get_with(primary, &org_id, &session_id).await {
        Ok(Some(row)) if row.status == STATUS_ACTIVE => row,
        Ok(_) => return,
        Err(e) => {
            log::warn!("[AI-CHAT] cannot index the answer of {org_id}/{session_id}: {e}");
            return;
        }
    };
    // A later turn's events may not be searchable yet, and waiting on them fails the whole read.
    row.last_committed_seq = row.last_committed_seq.min(end_seq);
    // Logged and counted by the reader; search then misses only this answer.
    let Ok(turn) = read_committed_events(&row, start_seq - 1).await else {
        return;
    };
    let projected = projection::project(&turn, &session_id, &Default::default());
    let turns = projected["turns"].as_array().map(Vec::as_slice);
    let text = projection::search_text(turns.unwrap_or_default());
    if let Err(e) = ai_chat_sessions::append_turn_search_text(&org_id, &session_id, &text).await {
        log::warn!("[AI-CHAT] cannot index the answer of {org_id}/{session_id}: {e}");
    }
}

/// The user message a 1.x `message.updated` or a 2.x `message.updated.2` event records.
fn user_message_id(event: &DurableEvent) -> Option<&str> {
    if let Some(message) = record_v2::record_message(event) {
        return message
            .get("id")
            .filter(|_| message.get("type").and_then(|t| t.as_str()) == Some("user"))
            .and_then(|id| id.as_str());
    }
    if record_v2::live_type(&event.event_type) != "message.updated" {
        return None;
    }
    let info = &event.data["info"];
    if info["role"] == "user" {
        info["id"].as_str()
    } else {
        None
    }
}

/// The `turn_prompt` rows of `prompt`, split into parts as committed events are.
fn turn_prompt_records(
    ctx: &RecordContext,
    prompt: &str,
    timestamp: i64,
    max_part_bytes: usize,
) -> Vec<AiChatEventRecord> {
    let event = DurableEvent {
        id: format!("prompt_{}", ctx.turn_id),
        aggregate_id: ctx.opencode_session_id.clone(),
        seq: NO_SEQ,
        event_type: TURN_PROMPT_EVENT.to_string(),
        data: json::json!({ "text": prompt }),
    };
    to_records(ctx, &event, timestamp, max_part_bytes)
}

/// Each turn's prompt from its `turn_prompt` rows; a retried write repeats every part.
fn prompts_of(rows: Vec<AiChatEventRecord>) -> HashMap<String, String> {
    let mut parts: BTreeMap<(String, String), BTreeMap<i64, AiChatEventRecord>> = BTreeMap::new();
    for row in rows
        .into_iter()
        .filter(|r| r.event_type == TURN_PROMPT_EVENT)
    {
        let key = (row.turn_id.clone(), row.event_hash.clone());
        parts.entry(key).or_default().insert(row.part, row);
    }
    let mut prompts = HashMap::new();
    for ((turn_id, _), rows) in parts {
        let rows: Vec<AiChatEventRecord> = rows.into_values().collect();
        let Ok(event) = assemble_event(&rows) else {
            continue;
        };
        if let Some(text) = event.data.get("text").and_then(json::Value::as_str) {
            prompts.insert(turn_id, text.to_string());
        }
    }
    prompts
}

/// [`read_committed_events`], with the stored rows each event was assembled from.
async fn read_verified(
    row: &ai_chat_sessions::Model,
    after_seq: i64,
) -> std::result::Result<Vec<StoredEvent>, ReadError> {
    let result = read_committed_inner(row, after_seq, false).await;
    Ok(logged(row, after_seq, result)?.0)
}

fn logged<T>(
    row: &ai_chat_sessions::Model,
    after_seq: i64,
    result: std::result::Result<T, ReadError>,
) -> std::result::Result<T, ReadError> {
    if let Err(e) = &result {
        metrics::AI_CHAT_READ_INTEGRITY_ERRORS_TOTAL
            .with_label_values(&[&row.org_id, e.reason()])
            .inc();
        log::error!(
            "[AI-CHAT] cannot read committed history of {}/{} (after seq {after_seq}, \
             committed {}): {e}",
            row.org_id,
            row.session_id,
            row.last_committed_seq
        );
    }
    result
}

/// The events past `after_seq` and, with `allow_lost_tail`, the first seq of a lost tail.
async fn read_committed_inner(
    row: &ai_chat_sessions::Model,
    after_seq: i64,
    allow_lost_tail: bool,
) -> std::result::Result<(Vec<StoredEvent>, Option<i64>), ReadError> {
    let last = row.last_committed_seq;
    if last <= after_seq.max(NO_SEQ) {
        return Ok((Vec::new(), None));
    }
    let (Some(first_at), Some(last_at)) = (row.first_event_at, row.last_event_at) else {
        return Err(ReadError::NoTimeRange);
    };
    let records = ai_chat_turns::list_for_session(&row.org_id, &row.session_id)
        .await
        .map_err(|e| ReadError::Search(format!("turn records: {e}")))?;
    let resolver = Resolver::new(row, &records);

    let mut events = Vec::with_capacity((last - after_seq.max(NO_SEQ)) as usize);
    let mut lo = after_seq.max(NO_SEQ);
    while lo < last {
        let hi = (lo + READ_WINDOW).min(last);
        let mut attempt = 0;
        let (window, next) = loop {
            let rows = search_window(row, lo, hi, first_at, last_at).await?;
            let result = verify_window_prefix(rows, lo, hi, &resolver);
            let short = match &result {
                Ok((_, next)) => *next <= hi,
                Err(e) => matches!(e, ReadError::Gap { .. }),
            };
            // Visibility lag: what was acknowledged may not be searchable yet.
            if short && attempt < READ_RETRIES {
                attempt += 1;
                tokio::time::sleep(Duration::from_millis(100 << attempt)).await;
                continue;
            }
            break result?;
        };
        events.extend(window);
        if next <= hi {
            if !allow_lost_tail {
                return Err(ReadError::Gap {
                    expected: next,
                    found: None,
                });
            }
            // Only a lost tail is served: anything stored past the hole makes it a gap.
            if hi < last {
                let rows = search_window(row, hi, last, first_at, last_at).await?;
                if let Some(found) = first_stored_seq(rows, hi, last, &resolver)? {
                    return Err(ReadError::Gap {
                        expected: next,
                        found: Some(found),
                    });
                }
            }
            return Ok((events, Some(next)));
        }
        lo = hi;
    }
    Ok((events, None))
}

async fn search_window(
    row: &ai_chat_sessions::Model,
    lo: i64,
    hi: i64,
    first_at: i64,
    last_at: i64,
) -> std::result::Result<Vec<AiChatEventRecord>, ReadError> {
    // The session id is validated as a UUID at the API; escaped regardless.
    let session = row.session_id.replace('\'', "''");
    let sql = format!(
        "SELECT * FROM \"{AI_CHAT_EVENTS_STREAM}\" WHERE session_id = '{session}' \
         AND seq > {lo} AND seq <= {hi} ORDER BY seq ASC"
    );
    search_rows(&row.org_id, sql, first_at, last_at).await
}

/// Every stored row `sql` selects between the two write times (micros, both inclusive).
async fn search_rows(
    org_id: &str,
    sql: String,
    first_at: i64,
    last_at: i64,
) -> std::result::Result<Vec<AiChatEventRecord>, ReadError> {
    // `+ 1` includes the last committed batch; no cache, since chat history must reflect the
    // committed watermark exactly.
    let req = SearchRequest::new(sql, first_at, last_at + 1)
        // Parts and duplicate rows can push a window past the default row limit.
        .with_size(config::QUERY_WITH_NO_LIMIT)
        .with_search_type(SearchEventType::Other);
    let trace_id = config::ider::generate_trace_id();
    let input = SearchInput::internal(&trace_id, org_id, StreamType::Logs, req);
    let resp = as_chat_history_reader(search_service::search(input))
        .await
        .map_err(|e| ReadError::Search(e.to_string()))?;
    if resp.is_partial {
        return Err(ReadError::Search(format!(
            "partial response: {}",
            resp.function_error.join(", ")
        )));
    }
    resp.hits.into_iter().map(decode_row).collect()
}

/// A search hit as a stored row; columns a file predates come back null and take their default.
fn decode_row(mut hit: json::Value) -> std::result::Result<AiChatEventRecord, ReadError> {
    if let Some(obj) = hit.as_object_mut() {
        obj.retain(|_, value| !value.is_null());
    }
    json::from_value::<AiChatEventRecord>(hit)
        .map_err(|e| ReadError::Corrupt(format!("undecodable row: {e}")))
}

/// Resolve one window's rows to the committed event of each seq and check `(lo, hi]` is covered.
#[cfg(test)]
fn verify_window(
    rows: Vec<AiChatEventRecord>,
    lo: i64,
    hi: i64,
    resolver: &Resolver,
) -> std::result::Result<Vec<StoredEvent>, ReadError> {
    let (events, expected) = verify_window_prefix(rows, lo, hi, resolver)?;
    if expected <= hi {
        return Err(ReadError::Gap {
            expected,
            found: None,
        });
    }
    Ok(events)
}

/// [`verify_window`] that accepts a short tail: the contiguous events from `lo + 1` and the
/// first seq they do not reach. A hole followed by a stored event is still a gap.
fn verify_window_prefix(
    rows: Vec<AiChatEventRecord>,
    lo: i64,
    hi: i64,
    resolver: &Resolver,
) -> std::result::Result<(Vec<StoredEvent>, i64), ReadError> {
    let by_seq = group_window(rows, lo, hi, resolver)?;
    let mut events = Vec::with_capacity(by_seq.len());
    let mut expected = lo + 1;
    for (seq, mut versions) in by_seq {
        versions.retain(Version::is_complete);
        let Some(version) = resolver.pick(seq, &versions)? else {
            continue;
        };
        if seq != expected {
            return Err(ReadError::Gap {
                expected,
                found: Some(seq),
            });
        }
        let rows: Vec<AiChatEventRecord> = version.parts.values().cloned().collect();
        let event = assemble_event(&rows).map_err(|e| ReadError::Corrupt(e.to_string()))?;
        events.push((rows, event));
        expected += 1;
    }
    Ok((events, expected))
}

/// The first seq in `(lo, hi]` with a committed version stored, if any.
fn first_stored_seq(
    rows: Vec<AiChatEventRecord>,
    lo: i64,
    hi: i64,
    resolver: &Resolver,
) -> std::result::Result<Option<i64>, ReadError> {
    for (seq, mut versions) in group_window(rows, lo, hi, resolver)? {
        versions.retain(Version::is_complete);
        if resolver.pick(seq, &versions)?.is_some() {
            return Ok(Some(seq));
        }
    }
    Ok(None)
}

fn group_window(
    rows: Vec<AiChatEventRecord>,
    lo: i64,
    hi: i64,
    resolver: &Resolver,
) -> std::result::Result<BTreeMap<i64, Vec<Version>>, ReadError> {
    let mut by_seq: BTreeMap<i64, Vec<Version>> = BTreeMap::new();
    for row in rows {
        if row.seq <= lo || row.seq > hi || !resolver.admits(&row) {
            continue;
        }
        add_part(by_seq.entry(row.seq).or_default(), row)?;
    }
    Ok(by_seq)
}

/// File `row` under its version of the event; a retried write repeats parts byte for byte.
fn add_part(
    versions: &mut Vec<Version>,
    row: AiChatEventRecord,
) -> std::result::Result<(), ReadError> {
    let found = versions.iter_mut().find(|v| {
        v.turn_id == row.turn_id && v.epoch == row.session_epoch && v.hash == row.event_hash
    });
    let version = match found {
        Some(version) => version,
        None => {
            versions.push(Version {
                turn_id: row.turn_id.clone(),
                epoch: row.session_epoch,
                hash: row.event_hash.clone(),
                parts: BTreeMap::new(),
            });
            versions.last_mut().expect("just pushed")
        }
    };
    match version.parts.get(&row.part) {
        Some(kept) if kept.payload != row.payload || kept.parts != row.parts => {
            Err(ReadError::Divergence {
                seq: row.seq,
                a: kept.event_hash.clone(),
                b: format!("{} (part {} differs)", row.event_hash, row.part),
            })
        }
        Some(_) => Ok(()),
        None => {
            version.parts.insert(row.part, row);
            Ok(())
        }
    }
}

/// The seq range each turn record committed: its recorded end, else up to the next turn's start.
fn turn_coverage(records: &[ai_chat_turns::Model], last_committed: i64) -> Vec<(i64, i64, String)> {
    records
        .iter()
        .enumerate()
        .filter_map(|(i, record)| {
            let first = record.start_seq?;
            let last = record.end_seq.unwrap_or_else(|| {
                records[i + 1..]
                    .iter()
                    .find_map(|next| next.start_seq)
                    .map_or(last_committed, |next| next - 1)
            });
            (last >= first).then(|| (first, last, record.turn_id.clone()))
        })
        .collect()
}

fn distinct_hashes<'a>(versions: impl Iterator<Item = &'a Version>) -> usize {
    versions
        .map(|v| v.hash.as_str())
        .collect::<HashSet<_>>()
        .len()
}

fn divergence<'a>(seq: i64, mut versions: impl Iterator<Item = &'a Version>) -> ReadError {
    let a = versions.next().map(|v| v.hash.clone()).unwrap_or_default();
    let b = versions
        .find(|v| v.hash != a)
        .map(|v| v.hash.clone())
        .unwrap_or_default();
    ReadError::Divergence { seq, a, b }
}

/// Runs `purge` per chat and `confirm` per purged one; returns how many purges failed.
async fn purge_each<P, PF, C, CF>(session_ids: &[String], purge: P, confirm: C) -> Result<usize>
where
    P: Fn(String) -> PF,
    PF: Future<Output = Result<()>>,
    C: Fn(String) -> CF,
    CF: Future<Output = Result<()>>,
{
    let mut failed = 0;
    for session_id in session_ids {
        match purge(session_id.clone()).await {
            Ok(()) => confirm(session_id.clone()).await?,
            Err(e) => {
                failed += 1;
                log::warn!("[AI-CHAT] replica purge of deleted chat {session_id} failed: {e:#}");
            }
        }
    }
    Ok(failed)
}

/// Realtime alerts on the protected stream would hand every chat to the alert's destination.
async fn purge_stream_alerts(org_id: &str) {
    let key = format!("{org_id}/{}/{AI_CHAT_EVENTS_STREAM}", StreamType::Logs);
    if ::common::infra::config::STREAM_ALERTS
        .write()
        .await
        .remove(&key)
        .is_some()
    {
        log::warn!(
            "[AI-CHAT] dropped realtime alerts cached on {AI_CHAT_EVENTS_STREAM} of {org_id}"
        );
    }
}

fn expected_schema() -> Result<arrow_schema::Schema> {
    let sample = config::utils::json::to_value(AiChatEventRecord::init_for_reflection())?;
    // Ingestion flattens before inferring, so the schema is inferred the same way.
    let sample = config::utils::flatten::flatten(sample)?;
    let sample = sample
        .as_object()
        .ok_or_else(|| anyhow::anyhow!("AiChatEventRecord did not serialize to an object"))?;
    Ok(config::utils::schema::infer_json_schema_from_map(
        AI_CHAT_EVENTS_STREAM,
        StreamType::Logs,
        std::iter::once(sample),
    )?)
}

async fn initialize_schema(org_id: &str) -> Result<()> {
    let expected = expected_schema()?;
    if infra::schema::get(org_id, AI_CHAT_EVENTS_STREAM, StreamType::Logs)
        .await
        .is_ok_and(|ref schema| schema_eq(schema, &expected))
    {
        return Ok(());
    }
    crate::db::schema::merge(
        org_id,
        AI_CHAT_EVENTS_STREAM,
        StreamType::Logs,
        &expected,
        Some(now_micros()),
    )
    .await
    .map(|_| {
        log::info!(
            "[AI-CHAT] Created {AI_CHAT_EVENTS_STREAM} schema for org {org_id} ({} fields)",
            expected.fields().len()
        );
    })
    .map_err(|e| anyhow::anyhow!("schema merge failed: {e}"))
}

async fn initialize_settings(org_id: &str, retention_days: i64) -> Result<()> {
    let mut settings = infra::schema::get_settings(org_id, AI_CHAT_EVENTS_STREAM, StreamType::Logs)
        .await
        .map(|settings| (*settings).clone())
        .unwrap_or_default();
    if !apply_settings(&mut settings, retention_days, now_micros()) {
        return Ok(());
    }
    schema::save_stream_settings(org_id, AI_CHAT_EVENTS_STREAM, StreamType::Logs, settings).await?;
    Ok(())
}

/// Bloom filter and index on `session_id`, and retention when set; `true` if anything changed.
fn apply_settings(settings: &mut StreamSettings, retention_days: i64, now: i64) -> bool {
    let mut changed = false;
    if !settings
        .bloom_filter_fields
        .iter()
        .any(|f| f == SESSION_FIELD)
    {
        settings.bloom_filter_fields.push(SESSION_FIELD.to_string());
        changed = true;
    }
    if !settings.index_fields.iter().any(|f| f == SESSION_FIELD) {
        settings.index_fields.push(SESSION_FIELD.to_string());
        settings
            .index_fields_updated_at
            .insert(SESSION_FIELD.to_string(), now);
        changed = true;
    }
    if retention_days > 0 && settings.data_retention != retention_days {
        settings.data_retention = retention_days;
        changed = true;
    }
    changed
}

#[cfg(test)]
mod tests {
    use infra::table::ai_chat_turns::{TURN_COMPLETED, TURN_FAILED, TURN_RUNNING};
    use o2_enterprise::enterprise::ai::chat::{RecordContext, record};

    use super::*;

    #[tokio::test]
    async fn a_failed_replica_purge_is_counted_and_never_confirmed() {
        let ids: Vec<String> = ["a", "b", "c"].iter().map(|s| s.to_string()).collect();
        let confirmed = std::sync::Mutex::new(Vec::new());
        let failed = purge_each(
            &ids,
            |id| async move {
                if id == "b" {
                    anyhow::bail!("replica down")
                }
                Ok(())
            },
            |id| {
                confirmed.lock().unwrap().push(id);
                async { Ok(()) }
            },
        )
        .await
        .unwrap();
        assert_eq!(failed, 1);
        assert_eq!(confirmed.into_inner().unwrap(), vec!["a", "c"]);
    }

    #[tokio::test]
    async fn a_failed_confirmation_fails_the_purge() {
        let ids = vec!["a".to_string()];
        let result = purge_each(
            &ids,
            |_| async { Ok(()) },
            |_| async { anyhow::bail!("db down") },
        )
        .await;
        assert!(result.is_err());
    }

    #[tokio::test]
    async fn a_gone_orgs_sweep_never_mints_the_sre_account() {
        use common::{infra::config::ORG_STATUS_CACHE, meta::organization::OrgStatus};
        for (org, status) in [
            ("sweep-auth-deleting", OrgStatus::Deleting),
            ("sweep-auth-deleted", OrgStatus::Deleted),
        ] {
            ORG_STATUS_CACHE.insert(org.to_string(), status);
            assert_eq!(sweep_purge_auth(org).await, AiCaller::system(org, "", ""));
            ORG_STATUS_CACHE.remove(org);
        }
    }

    #[test]
    fn forgetting_an_org_drops_its_stream_setup_mark() {
        INITIALIZED_ORGS.insert("forget-org".to_string(), Arc::new(OnceCell::new()));
        forget_org("forget-org");
        assert!(!INITIALIZED_ORGS.contains_key("forget-org"));
    }

    #[test]
    fn expected_schema_has_a_text_payload_and_every_column() {
        let schema = expected_schema().unwrap();
        for field in [
            "_timestamp",
            "org_id",
            "user_id",
            "session_id",
            "opencode_session_id",
            "session_epoch",
            "turn_id",
            "seq",
            "event_id",
            "event_type",
            "event_hash",
            "payload",
            "payload_bytes",
            "part",
            "parts",
        ] {
            assert!(schema.field_with_name(field).is_ok(), "{field}");
        }
        // A nested payload would be flattened into a column per field the model ever emits.
        assert_eq!(
            schema.field_with_name("payload").unwrap().data_type(),
            &arrow_schema::DataType::Utf8
        );
        assert_eq!(schema.fields().len(), 15);
    }

    fn ctx(opencode: &str, epoch: i64, turn: &str) -> RecordContext {
        RecordContext {
            org_id: "org".into(),
            user_id: "u".into(),
            session_id: "sid".into(),
            opencode_session_id: opencode.into(),
            session_epoch: epoch,
            turn_id: turn.into(),
        }
    }

    fn event(seq: i64, data: &str, opencode: &str) -> DurableEvent {
        DurableEvent {
            id: format!("evt_{seq}_{data}"),
            aggregate_id: opencode.into(),
            seq,
            event_type: "message.part.updated.1".into(),
            data: json::json!({ "d": data }),
        }
    }

    fn written(seq: i64, data: &str, opencode: &str, epoch: i64, turn: &str) -> AiChatEventRecord {
        record::to_record(&ctx(opencode, epoch, turn), &event(seq, data, opencode), 1)
    }

    fn stored(seq: i64, data: &str) -> AiChatEventRecord {
        written(seq, data, "ses_A", 1, "t")
    }

    fn resolver(epoch: i64, coverage: &[(i64, i64, &str)]) -> Resolver {
        Resolver {
            opencode_session_id: Some("ses_A".into()),
            epoch,
            coverage: coverage
                .iter()
                .map(|(first, last, turn)| (*first, *last, turn.to_string()))
                .collect(),
        }
    }

    fn data_of(events: &[StoredEvent]) -> Vec<String> {
        events
            .iter()
            .map(|(_, e)| e.data["d"].as_str().unwrap().to_string())
            .collect()
    }

    fn turn_record(
        turn: &str,
        status: &str,
        start: Option<i64>,
        end: Option<i64>,
    ) -> ai_chat_turns::Model {
        ai_chat_turns::Model {
            org_id: "org".into(),
            session_id: "sid".into(),
            turn_id: turn.into(),
            status: status.into(),
            error_code: None,
            start_seq: start,
            end_seq: end,
            started_at: 0,
            ended_at: None,
            first_event_at: None,
            version_of: None,
            decisions: None,
            agent_type: None,
            handoff_from: None,
        }
    }

    #[test]
    fn a_window_is_deduplicated_and_verified() {
        let rows = vec![
            stored(2, "b"),
            stored(1, "a"),
            stored(2, "b"),
            stored(3, "c"),
        ];
        let events = verify_window(rows, 0, 3, &resolver(1, &[])).unwrap();
        assert_eq!(
            events.iter().map(|(_, e)| e.seq).collect::<Vec<_>>(),
            vec![1, 2, 3]
        );
    }

    #[test]
    fn a_window_with_a_hole_or_a_short_tail_is_a_gap() {
        let hole = verify_window(
            vec![stored(1, "a"), stored(3, "c")],
            0,
            3,
            &resolver(1, &[]),
        );
        assert!(matches!(hole, Err(ReadError::Gap { expected: 2, .. })));
        let short = verify_window(
            vec![stored(1, "a"), stored(2, "b")],
            0,
            3,
            &resolver(1, &[]),
        );
        assert!(matches!(
            short,
            Err(ReadError::Gap {
                expected: 3,
                found: None
            })
        ));
    }

    #[test]
    fn a_lost_tail_keeps_its_prefix_but_a_hole_does_not() {
        let resolver = resolver(1, &[]);
        let (events, next) =
            verify_window_prefix(vec![stored(1, "a"), stored(2, "b")], 0, 5, &resolver).unwrap();
        assert_eq!(data_of(&events), vec!["a", "b"]);
        assert_eq!(next, 3);
        assert!(matches!(
            verify_window_prefix(vec![stored(1, "a"), stored(3, "c")], 0, 5, &resolver),
            Err(ReadError::Gap {
                expected: 2,
                found: Some(3)
            })
        ));
        // Past the window that ends short, any stored event turns the tail into a hole.
        assert_eq!(first_stored_seq(vec![], 5, 9, &resolver).unwrap(), None);
        assert_eq!(
            first_stored_seq(vec![stored(8, "h")], 5, 9, &resolver).unwrap(),
            Some(8)
        );
    }

    #[test]
    fn two_different_copies_from_one_writer_are_never_resolved_silently() {
        let rows = vec![stored(1, "a"), stored(1, "tampered")];
        assert!(matches!(
            verify_window(rows, 0, 1, &resolver(1, &[])),
            Err(ReadError::Divergence { seq: 1, .. })
        ));
    }

    #[test]
    fn a_row_that_does_not_match_its_hash_is_corrupt() {
        let mut row = stored(1, "a");
        row.payload = r#"{"d":"changed"}"#.into();
        assert!(matches!(
            verify_window(vec![row], 0, 1, &resolver(1, &[])),
            Err(ReadError::Corrupt(_))
        ));
    }

    #[test]
    fn rows_of_an_abandoned_opencode_session_are_ignored() {
        // A first turn wrote 0..=1 under ses_B, then a retry bound the chat to ses_A.
        let rows = vec![
            written(0, "stray0", "ses_B", 1, "t1"),
            written(1, "stray1", "ses_B", 1, "t1"),
            written(0, "a", "ses_A", 2, "t1"),
            written(1, "b", "ses_A", 2, "t1"),
        ];
        let events = verify_window(rows, -1, 1, &resolver(2, &[(0, 1, "t1")])).unwrap();
        assert_eq!(data_of(&events), vec!["a", "b"]);
    }

    #[test]
    fn rows_of_a_turn_that_never_committed_them_are_stray() {
        // t2 wrote 2..=3 but was fenced before its watermark; t3 regenerated and committed 2..=3.
        let records = vec![
            turn_record("t1", TURN_COMPLETED, Some(0), Some(1)),
            turn_record("t2", TURN_FAILED, Some(2), None),
            turn_record("t3", TURN_COMPLETED, Some(2), Some(3)),
        ];
        let resolver = Resolver {
            opencode_session_id: Some("ses_A".into()),
            epoch: 3,
            coverage: turn_coverage(&records, 3),
        };
        let rows = vec![
            written(0, "a", "ses_A", 1, "t1"),
            written(1, "b", "ses_A", 1, "t1"),
            written(2, "stray", "ses_A", 2, "t2"),
            written(3, "stray", "ses_A", 2, "t2"),
            written(2, "c", "ses_A", 3, "t3"),
            written(3, "d", "ses_A", 3, "t3"),
        ];
        let events = verify_window(rows.clone(), -1, 3, &resolver).unwrap();
        assert_eq!(data_of(&events), vec!["a", "b", "c", "d"]);
        // Only the strays visible yet: that is lag, retried as a gap, never served.
        let lagging: Vec<_> = rows.into_iter().filter(|r| r.turn_id != "t3").collect();
        assert!(matches!(
            verify_window(lagging, -1, 3, &resolver),
            Err(ReadError::Gap { expected: 2, .. })
        ));
    }

    #[test]
    fn a_running_turn_covers_up_to_the_watermark() {
        let records = vec![
            turn_record("t1", TURN_COMPLETED, Some(0), Some(0)),
            turn_record("t2", TURN_RUNNING, Some(1), None),
        ];
        assert_eq!(
            turn_coverage(&records, 4),
            vec![(0, 0, "t1".to_string()), (1, 4, "t2".to_string())]
        );
        // A turn that stored nothing covers nothing; the next one starts where it did.
        let records = vec![
            turn_record("t1", TURN_FAILED, Some(0), None),
            turn_record("t2", TURN_COMPLETED, Some(0), Some(2)),
        ];
        assert_eq!(turn_coverage(&records, 2), vec![(0, 2, "t2".to_string())]);
    }

    #[test]
    fn without_a_turn_record_the_newest_epoch_wins() {
        let rows = vec![
            written(0, "old", "ses_A", 1, "x"),
            written(0, "new", "ses_A", 2, "y"),
            written(0, "future", "ses_A", 9, "z"),
        ];
        let events = verify_window(rows, -1, 0, &resolver(2, &[])).unwrap();
        assert_eq!(data_of(&events), vec!["new"]);
    }

    #[test]
    fn a_split_event_is_reassembled_from_its_parts_in_any_order() {
        let big = event(0, &"é".repeat(300), "ses_A");
        let mut rows = record::to_records(&ctx("ses_A", 1, "t"), &big, 1, 64);
        assert!(rows.len() > 3);
        let parts = rows.clone();
        rows.reverse();
        rows.push(parts[1].clone());
        let events = verify_window(rows, -1, 0, &resolver(1, &[])).unwrap();
        assert_eq!(events[0].1, big);
        assert_eq!(events[0].0, parts);
        // A part not visible yet leaves the event missing, never truncated.
        let partial = parts[1..].to_vec();
        assert!(matches!(
            verify_window(partial, -1, 0, &resolver(1, &[])),
            Err(ReadError::Gap { expected: 0, .. })
        ));
    }

    fn msg(seq: i64, role: &str, id: &str) -> DurableEvent {
        DurableEvent {
            id: format!("evt_{seq}"),
            aggregate_id: "ses_A".into(),
            seq,
            event_type: "message.updated.1".into(),
            data: json::json!({"info": {"id": id, "role": role}}),
        }
    }

    #[test]
    fn chunks_hold_whole_turns() {
        // turn 1: seq 0..=3, turn 2: 4..=6 (its user message updated twice), turn 3: 7..=8
        let events = vec![
            msg(0, "user", "u1"),
            msg(1, "assistant", "a1"),
            msg(2, "assistant", "a1"),
            msg(3, "assistant", "a1"),
            msg(4, "user", "u2"),
            msg(5, "user", "u2"),
            msg(6, "assistant", "a2"),
            msg(7, "user", "u3"),
            msg(8, "assistant", "a3"),
        ];
        let seqs = |chunks: Vec<&[DurableEvent]>| -> Vec<Vec<i64>> {
            chunks
                .iter()
                .map(|c| c.iter().map(|e| e.seq).collect())
                .collect()
        };
        assert_eq!(
            seqs(turn_chunks(&events, 5)),
            vec![vec![0, 1, 2, 3], vec![4, 5, 6, 7, 8]]
        );
        assert_eq!(
            seqs(turn_chunks(&events, 100)),
            vec![(0..=8).collect::<Vec<_>>()]
        );
        // A turn longer than the cap is sent alone, never split.
        assert_eq!(
            seqs(turn_chunks(&events, 2)),
            vec![vec![0, 1, 2, 3], vec![4, 5, 6], vec![7, 8]]
        );
        assert!(turn_chunks(&[], 10).is_empty());
    }

    #[test]
    fn chunks_also_start_at_2x_user_messages() {
        let v2 = |seq: i64, kind: &str, id: &str| DurableEvent {
            id: format!("evt_{seq}"),
            aggregate_id: "ses_A".into(),
            seq,
            event_type: record_v2::MESSAGE_UPDATED.into(),
            data: json::json!({"message": {"id": id, "type": kind}}),
        };
        let events = vec![
            msg(0, "user", "u1"),
            msg(1, "assistant", "a1"),
            v2(2, "user", "u2"),
            v2(3, "assistant", "a2"),
            v2(4, "idle", "i2"),
            v2(5, "user", "u3"),
            v2(6, "user", "u3"),
        ];
        let seqs: Vec<Vec<i64>> = turn_chunks(&events, 2)
            .iter()
            .map(|c| c.iter().map(|e| e.seq).collect())
            .collect();
        assert_eq!(seqs, vec![vec![0, 1], vec![2, 3, 4], vec![5, 6]]);
    }

    #[test]
    fn a_refused_turns_prompt_is_kept_outside_the_committed_history() {
        let prompt = "show me the errors of checkout ".repeat(20);
        let rows = turn_prompt_records(&ctx("ses_A", 1, "t9"), &prompt, 5, 64);
        assert!(rows.len() > 1, "split as committed events are");
        assert!(
            rows.iter()
                .all(|r| r.seq == NO_SEQ && r.event_type == TURN_PROMPT_EVENT)
        );
        let mut mixed = rows.clone();
        mixed.push(stored(0, "a"));
        let events = verify_window(mixed.clone(), NO_SEQ, 0, &resolver(1, &[])).unwrap();
        assert_eq!(data_of(&events), vec!["a"]);
        let mut retried = rows.clone();
        retried.extend(rows);
        retried.push(stored(0, "a"));
        let prompts = prompts_of(retried);
        assert_eq!(prompts.len(), 1);
        assert_eq!(prompts["t9"], prompt);
    }

    #[test]
    fn a_prompt_is_kept_only_when_its_turn_stored_nothing() {
        use o2_enterprise::enterprise::ai::chat::TurnResult;
        let kept = TurnPrompt::new(ctx("ses_A", 1, "t9"), "hi", 4);
        assert!(kept.lost_by(TurnResult::Error, 4));
        assert!(kept.lost_by(TurnResult::Interrupted, 4));
        assert!(
            !kept.lost_by(TurnResult::Error, 6),
            "its prompt is in the committed events"
        );
        assert!(!kept.lost_by(TurnResult::Cancelled, 4));
        assert!(!kept.lost_by(TurnResult::Deleted, 4));
    }

    #[test]
    fn settings_are_applied_once_and_retention_only_when_configured() {
        let mut settings = StreamSettings::default();
        assert!(apply_settings(&mut settings, 0, 5));
        assert_eq!(settings.bloom_filter_fields, vec![SESSION_FIELD]);
        assert_eq!(settings.index_fields, vec![SESSION_FIELD]);
        assert_eq!(
            settings.index_fields_updated_at.get(SESSION_FIELD),
            Some(&5)
        );
        assert!(!apply_settings(&mut settings, 0, 6));

        assert!(apply_settings(&mut settings, 30, 7));
        assert_eq!(settings.data_retention, 30);
        assert!(!apply_settings(&mut settings, 30, 8));
    }

    #[tokio::test]
    async fn finish_turn_reports_only_the_call_that_ended_the_turn() {
        use sea_orm::{ConnectionTrait, Schema};
        if config::get_config().common.meta_store != "postgres" {
            return;
        }
        let conn = infra::db::get_orm_client_rw().await;
        let backend = conn.get_database_backend();
        let schema = Schema::new(backend);
        for mut table in [
            schema.create_table_from_entity(infra::table::entity::ai_chat_sessions::Entity),
            schema.create_table_from_entity(infra::table::entity::ai_chat_turns::Entity),
            schema.create_table_from_entity(infra::table::entity::ai_chat_user_versions::Entity),
        ] {
            conn.execute(backend.build(table.if_not_exists()))
                .await
                .unwrap();
        }
        let org = format!("finish_{}", config::ider::generate().to_lowercase());
        let session = "01234567-89ab-7def-8123-456789abcdef";
        ai_chat_turns::admit(&org, session, "t1", 0, now_micros())
            .await
            .unwrap();
        let store = StreamChatStore::new(1);
        let end = || store.finish_turn(&org, session, "t1", TURN_COMPLETED, None, None, None);
        assert!(end().await.unwrap());
        assert!(!end().await.unwrap());
    }
}
