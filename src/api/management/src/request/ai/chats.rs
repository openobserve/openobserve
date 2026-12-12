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

// The `/{org_id}/ai/chats` API (owner: `users.id`) and the responses of turn admission.

use std::{
    collections::{HashMap, HashSet},
    sync::{LazyLock, Mutex},
    time::Duration,
};

use axum::{
    Json,
    extract::{Path, Query},
    http::{StatusCode, header},
    response::{IntoResponse, Response},
};
use bytes::Bytes;
use config::{
    meta::oncall::confidence::ToolsetNames,
    utils::hash::{Sum64, fnv},
};
use infra::{
    db::{get_orm_client_ro, get_orm_client_rw},
    table::{
        ai_approvals, ai_chat_feedback,
        ai_chat_sessions::{
            self, Imported, ListCursor, ListFilter, Model, NO_SEQ, NewImport, STATUS_ACTIVE,
        },
        ai_chat_turns::{
            self, Model as TurnRecord, TURN_CANCELLED, TURN_COMPLETED, TURN_FAILED,
            TURN_INTERRUPTED, TURN_RUNNING,
        },
        ai_chat_user_versions, ai_turn_marks,
    },
};
use o2_enterprise::enterprise::{
    ai::{
        chat::{
            batcher::DurableEvent,
            registry::{self, CancelReason, FeedItem, FeedRecv, TurnFeed, TurnRefusal},
        },
        client::{AUTORESOLVE_AGENT_TYPE, AiCaller, GENERATE_QUERY_AGENT_TYPE, get_agent_client},
    },
    common::config::get_config as get_o2_config,
};
use openobserve_core::ai_chat::{
    admission::{
        AdmitError, RUN_SESSION, SYSTEM_SESSION_AGENT_TYPES, TURN_LIMIT, is_system_session,
        is_uuid, normalize_uuid, prompt_title, resolve_owner,
    },
    projection::{DeleteRequest, delete_confirmation_requests},
};
use sea_orm::{AccessMode, ConnectionTrait, DbBackend, IsolationLevel, TransactionTrait};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use utoipa::ToSchema;

use super::error::{self, AiErrorAction, AiErrorCode, AiErrorEnvelope};
use crate::common::meta::{http::HttpResponse as MetaHttpResponse, user::AuthTokens};

/// Open tails on this node per `user:` and `turn:` key (see [`TailSlot`]).
static OPEN_TAILS: LazyLock<Mutex<HashMap<String, usize>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
/// `org/owner` keys with an import running on this node (see [`ImportSlot`]).
static IMPORTING: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(|| Mutex::new(HashSet::new()));
/// Since when (micros) every online node has run this build without a break; see [`gate_step`].
static BUILD_GATE_OPEN_SINCE: Mutex<Option<i64>> = Mutex::new(None);
#[cfg(test)]
static FORCE_BUILD_GATE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// The trace id the server gave a turn at admission, so a refused turn's Details can show it.
pub const X_O2_TRACE_ID: &str = "x-o2-trace-id";

pub(super) const MAX_TITLE_CHARS: usize = 200;
const DEFAULT_PAGE: u64 = 50;
const ENTRY_HOME_LAUNCHER: &str = "home_launcher";
const ORIGIN_HOME: &str = "home";
const MAX_PAGE: u64 = 200;
const MAX_TURNS_PAGE: usize = 1000;
/// A turn still marked running this long past the longest allowed turn died with its node.
const RUNNING_GRACE_SECS: i64 = 60;
const MICROS_PER_SEC: i64 = 1_000_000;
const TURN_ALREADY_RUNNING: &str = "turn_already_running";
/// The stored error code of a turn its signed-out auth session stopped.
const SIGNED_OUT: &str = "signed_out";
/// The client's stall detector expects a sign of life at least this often (`99` §2.1).
const TAIL_KEEPALIVE: Duration = Duration::from_secs(15);
const TAIL_KEEPALIVE_MESSAGE: &[u8] = b": keepalive\n\n";
/// Projections one tail read may run; more events are sent in this many batches.
const MAX_REPLAY_STEPS: usize = 64;
const TAIL_CHANNEL: usize = 64;
/// Longest wait between two polls of a quiet turn running on another node.
const TAIL_POLL_MAX: Duration = Duration::from_secs(5);
/// Open tails one node serves per user and per turn; more is a client bug or abuse.
const MAX_TAILS_PER_USER: usize = 16;
const MAX_TAILS_PER_TURN: usize = 4;
const MICROS_PER_DAY: i64 = 86_400 * MICROS_PER_SEC;
/// Older confirmation requests go unreported, so a dormant chat never widens the search.
const PENDING_APPROVAL_MAX_AGE: i64 = MICROS_PER_DAY;
const MAX_QUERY_CHARS: usize = 200;
const MAX_AGENT_TYPE_FILTERS: usize = 16;
const IMPORT_MAX_CHATS: usize = 100;
// Mirrors the share size cap: an imported chat is never larger than a shared one may be.
const IMPORT_CHAT_MAX_BYTES: usize = 16 * 1024 * 1024;
const IMPORT_BODY_MAX_BYTES: usize = 32 * 1024 * 1024;
const IMPORT_ORG_MAX_CHATS: u64 = 10_000;
const IMPORT_MAX_TURNS: usize = MAX_TURNS_PAGE;
const IMPORT_MAX_FRAMES: usize = 5_000;
// Turn ids and error codes are stored next to UUIDs and enum codes, never longer.
const IMPORT_MAX_ID_CHARS: usize = 64;
const IMPORT_MAX_ERROR_CHARS: usize = 2_000;
const IMPORTED_STATUSES: [&str; 4] = [
    TURN_COMPLETED,
    TURN_FAILED,
    TURN_CANCELLED,
    TURN_INTERRUPTED,
];
const MAX_CLIENT_ID_CHARS: usize = 128;
const IMPORTED_TURN_KEYS: [&str; 7] = [
    "turn_id",
    "created",
    "user",
    "frames",
    "error",
    "status",
    "error_code",
];
const IMPORT_TOO_LARGE: &str = "payload_too_large";
const IMPORT_INVALID: &str = "invalid_chat";
const IMPORT_UNAVAILABLE: &str = "unavailable";
const IMPORT_QUOTA: &str = "quota_exceeded";
const IMPORT_BUSY: &str = "import_busy";
const ORIGIN_INCIDENT: &str = "incident";
const STATE_ACTIVE: &str = "active";
/// A list answer never claims to stay current for longer than this.
const MAX_VALID_FOR_MS: i64 = 3_600_000;
const MICROS_PER_MS: i64 = 1_000;
const PATCH_SHAPE: &str = "Expected {\"title\"?: string, \"pinned\"?: boolean, \"seen\"?: boolean}";

/// One chat in the user's list.
#[derive(Debug, Serialize, ToSchema)]
pub struct ChatSummary {
    pub session_id: String,
    pub title: String,
    pub agent_type: String,
    /// Microseconds since the epoch.
    pub created_at: i64,
    pub updated_at: i64,
    /// Highest durably stored event sequence (-1: nothing yet).
    pub last_committed_seq: i64,
    /// Set on a chat forked from a share: the share's id.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub forked_from_share: Option<String>,
    /// `{session_id, turn_id, title}` of the chat and answer this one was branched from.
    #[schema(value_type = Option<Object>)]
    pub branched_from: Option<Value>,
    /// A turn of this chat is running right now, on any node.
    pub active_turn: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_turn_id: Option<String>,
    pub pending_approval: bool,
    /// The call id of that request, when it could be read.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pending_approval_id: Option<String>,
    /// The tab running that turn, when it said; only with `state=active`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_turn_client_id: Option<String>,
    /// How the newest turn stands; a list field, absent on a chat without turns.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_turn_status: Option<String>,
    /// When the newest turn ended (micros).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_turn_ended_at: Option<i64>,
    /// The caller has seen how the newest turn ended, on any device.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seen: Option<bool>,
    /// Pinned by the owner, on every device.
    pub pinned: bool,
    /// When it was pinned (micros); absent while unpinned.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pinned_at: Option<i64>,
    /// An AutoResolve run's session, read-only as a chat: the run it belongs to. Only on a read.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub autoresolve_run_id: Option<String>,
}

impl ChatSummary {
    /// The running turn and the pending approval call id (empty: unknown) of this chat.
    fn with_markers(mut self, running: Option<&TurnRecord>, pending: Option<&String>) -> Self {
        self.active_turn = running.is_some();
        self.active_turn_id = running.map(|r| r.turn_id.clone());
        self.pending_approval = pending.is_some();
        self.pending_approval_id = pending.filter(|id| !id.is_empty()).cloned();
        self
    }

    /// The newest turn's outcome, and whether the caller has seen it.
    fn with_last_turn(mut self, last: Option<&TurnRecord>, seen: bool, running_since: i64) -> Self {
        let Some(last) = last else {
            return self;
        };
        self.last_turn_status = Some(turn_status(last, running_since).to_string());
        self.last_turn_ended_at = last.ended_at;
        self.seen = Some(seen);
        self
    }

    fn with_run(mut self, run_id: Option<String>) -> Self {
        self.autoresolve_run_id = run_id;
        self
    }

    /// A row of the chats in progress: running, waiting on the caller, or ended unseen.
    fn in_progress(&self) -> bool {
        self.active_turn || self.pending_approval || self.seen == Some(false)
    }
}

impl From<Model> for ChatSummary {
    fn from(row: Model) -> Self {
        Self {
            session_id: row.session_id,
            title: row.title,
            agent_type: row.agent_type,
            created_at: row.created_at,
            updated_at: row.updated_at,
            last_committed_seq: row.last_committed_seq,
            forked_from_share: row.forked_from_share,
            branched_from: row
                .branched_from
                .as_deref()
                .and_then(|s| serde_json::from_str(s).ok()),
            active_turn: false,
            active_turn_id: None,
            pending_approval: false,
            pending_approval_id: None,
            active_turn_client_id: None,
            last_turn_status: None,
            last_turn_ended_at: None,
            seen: None,
            pinned: row.pinned,
            pinned_at: row.pinned_at,
            autoresolve_run_id: None,
        }
    }
}

#[derive(Debug, Serialize, ToSchema)]
pub struct ChatListResponse {
    pub chats: Vec<ChatSummary>,
    /// Pass back as `cursor` for the next page; absent on the last page.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
    /// With `state=active`: milliseconds until a listed chat can change by time alone.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub valid_for_ms: Option<i64>,
}

#[derive(Debug, Deserialize)]
pub struct ListParams {
    pub limit: Option<u64>,
    pub cursor: Option<String>,
    /// Case-insensitive text in the title or the typed prompts.
    pub q: Option<String>,
    /// `true`: only pinned chats.
    pub pinned: Option<bool>,
    /// `active`: only the chats in progress.
    pub state: Option<String>,
    /// The newest list version the caller has seen; an older replica is not read.
    pub min_v: Option<i64>,
    /// Why the client polls instead of following `/ai/events`; counted, never acted on.
    pub lr: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct GetParams {
    /// The `last_committed_seq` of the caller's cached copy.
    pub known_seq: Option<i64>,
    /// The `state_version` of the caller's cached copy.
    pub known_version: Option<String>,
    /// At most this many turns, the newest.
    pub limit: Option<usize>,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct ChatDetailResponse {
    #[serde(flatten)]
    pub chat: ChatSummary,
    /// Changes whenever the committed seq, a turn's status or error, or `active_turn` changes.
    pub state_version: String,
    /// True when `known_seq` and `known_version` are current; `turns` is then omitted.
    pub not_modified: bool,
    /// Set when `turns` holds the turns past this seq plus older ones whose status changed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub partial_from_seq: Option<i64>,
    /// Older turns were left out to honour `limit`.
    pub has_more: bool,
    /// Per turn: the user's words, the UI frames, and `turn_id`/`status`/`error_code` if recorded.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(value_type = Option<Vec<Object>>)]
    pub turns: Option<Vec<serde_json::Value>>,
    /// A fork's seed `{owner_name, as_of, turns}`, copied from the share when it was forked.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(value_type = Option<Object>)]
    pub seed: Option<Value>,
    /// Each approval card the chat raised (`card`) and its decision (`status`, `resolved`).
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(value_type = Option<Vec<Object>>)]
    pub approvals: Option<Vec<serde_json::Value>>,
    /// `home` when the first turn came from the Home launcher; only on a read that reaches it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
}

/// `PATCH` body: a new title, a pin, the seen marker, or several.
#[derive(Debug, Deserialize, ToSchema)]
pub struct RenameRequest {
    pub title: Option<String>,
    pub pinned: Option<bool>,
    /// `true`: the caller has seen how the newest turn ended.
    pub seen: Option<bool>,
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct ImportRequest<'a> {
    /// Each chat is read on its own, so one malformed chat fails alone.
    #[serde(borrow)]
    #[schema(value_type = Vec<ImportChat>)]
    pub chats: Vec<&'a serde_json::value::RawValue>,
}

/// One browser-recorded chat; `turns` are stored as frames and never re-run.
#[derive(Debug, ToSchema)]
pub struct ImportChat {
    pub client_id: String,
    /// A missing, `null` or non-string title is taken from the first prompt.
    pub title: String,
    /// When the browser started it (ms or micros, integer or float); informational.
    pub created: Option<i64>,
    /// `editor` | `alert` | `incident` | `none`; picks the imported chat's `agent_type`.
    pub origin: String,
    pub pinned: bool,
    #[schema(value_type = Vec<Object>)]
    pub turns: Vec<Value>,
}

impl ImportChat {
    /// Reads one chat of an import body; a missing, `null` or mistyped optional field is unset.
    fn from_raw(raw: &serde_json::value::RawValue) -> Result<Self, ImportFailure> {
        let text = raw.get();
        let fail = |client_id: String, code: &str| ImportFailure {
            client_id,
            code: code.to_string(),
        };
        if text.len() > IMPORT_CHAT_MAX_BYTES {
            return Err(fail(raw_client_id(text), IMPORT_TOO_LARGE));
        }
        let Ok(Value::Object(mut chat)) = serde_json::from_str::<Value>(text) else {
            return Err(fail(raw_client_id(text), IMPORT_INVALID));
        };
        let text_of = |value: Option<&Value>| {
            value
                .and_then(Value::as_str)
                .unwrap_or_default()
                .trim()
                .to_string()
        };
        let client_id = text_of(chat.get("client_id"));
        if client_id.is_empty() || client_id.chars().count() > MAX_CLIENT_ID_CHARS {
            let shown = client_id.chars().take(MAX_CLIENT_ID_CHARS).collect();
            return Err(fail(shown, IMPORT_INVALID));
        }
        let Some(Value::Array(turns)) = chat.remove("turns") else {
            return Err(fail(client_id, IMPORT_INVALID));
        };
        let created = chat
            .get("created")
            .and_then(|v| v.as_i64().or_else(|| v.as_f64().map(|f| f as i64)));
        Ok(Self {
            title: text_of(chat.get("title")),
            created,
            origin: text_of(chat.get("origin")),
            pinned: chat.get("pinned").and_then(Value::as_bool).unwrap_or(false),
            client_id,
            turns,
        })
    }
}

#[derive(Debug, Default, Serialize, ToSchema)]
pub struct ImportResponse {
    pub imported: Vec<ImportedChat>,
    /// Chats imported before; their ids are in no other list.
    pub skipped: Vec<String>,
    pub failed: Vec<ImportFailure>,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct ImportedChat {
    pub client_id: String,
    pub session_id: String,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct ImportFailure {
    pub client_id: String,
    /// `payload_too_large` | `invalid_chat` | `unavailable`.
    pub code: String,
}

#[derive(Debug, Deserialize)]
pub struct TailParams {
    /// The last seq the caller applied; a `Last-Event-ID` header wins over it.
    pub from_seq: Option<i64>,
}

/// One turn's committed events a tail holds, and the frames it has sent for them.
struct TurnTail {
    turn_id: String,
    /// The chat's, which names a stored delete card as the live stream named it.
    session_id: String,
    start_seq: i64,
    /// Its rows were written no earlier, so reads start there instead of at the chat's first row.
    started_at: i64,
    /// Events past it belong to the chat's next turn.
    end_seq: Option<i64>,
    events: Vec<DurableEvent>,
    /// The turn's frames as of `sent`, as runs; decisions stay out, so a late one moves no frame.
    runs: Vec<FrameRun>,
    /// The last seq whose frames were sent, or that the caller already had.
    sent: i64,
    /// The turn record's decisions, so a replayed card arrives with its answer.
    decisions: Vec<Value>,
    /// The decisions already sent, each once, as their JSON text.
    answered: HashSet<String>,
    /// The org's toolsets, so a toolset call shows as it does in the stored chat.
    toolsets: ToolsetNames,
}

impl TurnTail {
    fn new(record: &TurnRecord, from_seq: i64) -> Self {
        let start_seq = record.start_seq.unwrap_or(NO_SEQ + 1);
        Self {
            turn_id: record.turn_id.clone(),
            session_id: record.session_id.clone(),
            start_seq,
            started_at: record.started_at,
            end_seq: record.end_seq,
            events: Vec::new(),
            runs: Vec::new(),
            sent: from_seq.max(start_seq - 1),
            decisions: ai_chat_turns::decisions_of(record),
            answered: HashSet::new(),
            toolsets: ToolsetNames::default(),
        }
    }

    fn runs_of(&self, events: &[DurableEvent]) -> Vec<FrameRun> {
        frame_runs(turn_frames(events, &self.session_id, &self.toolsets))
    }

    /// The decisions of `frame`, when it is a card, that were not sent yet.
    fn unsent_answers(&self, frame: &Value) -> Vec<Value> {
        if !is_card(frame) {
            return Vec::new();
        }
        // A decision whose card is live-only has no place among the stored frames.
        let answers = |id: &str| {
            ["id", "call_id"]
                .iter()
                .any(|k| frame.get(*k).and_then(Value::as_str) == Some(id))
        };
        self.decisions
            .iter()
            .filter(|d| d.get("id").and_then(Value::as_str).is_some_and(answers))
            .filter(|d| !self.answered.contains(&d.to_string()))
            .cloned()
            .collect()
    }

    /// The `confirmation_resolved` frames that follow `frame`, each sent only once.
    fn answers_to(&mut self, frame: &Value) -> Vec<Value> {
        let decisions = self.unsent_answers(frame);
        if decisions.is_empty() {
            return Vec::new();
        }
        self.answered.extend(decisions.iter().map(Value::to_string));
        let mut turn = serde_json::json!({ "frames": [frame] });
        openobserve_core::ai_chat::projection::attach_decisions(&mut turn, &decisions);
        match turn.get_mut("frames").map(Value::take) {
            Some(Value::Array(frames)) => frames.into_iter().skip(1).collect(),
            _ => Vec::new(),
        }
    }

    /// Answers given since their card was sent.
    fn late_answers(&mut self) -> Vec<Value> {
        let cards: Vec<Value> = self
            .runs
            .iter()
            .filter_map(|run| match run {
                FrameRun::Frame(frame) => Some(frame.clone()),
                FrameRun::Text(_) => None,
            })
            .collect();
        cards
            .iter()
            .flat_map(|card| self.answers_to(card))
            .collect()
    }

    fn last_seq(&self) -> i64 {
        self.events.last().map_or(self.start_seq - 1, |e| e.seq)
    }

    /// Holds newly committed events of this turn; `false` when one is missing before them.
    fn push(&mut self, events: impl IntoIterator<Item = DurableEvent>) -> bool {
        let known_before = self.last_seq() <= self.sent;
        let mut contiguous = true;
        for event in events {
            if event.seq <= self.last_seq() || self.end_seq.is_some_and(|end| event.seq > end) {
                continue;
            }
            if event.seq != self.last_seq() + 1 {
                contiguous = false;
                break;
            }
            self.events.push(event);
        }
        // Events the caller already had are its starting point, never sent again.
        if known_before && self.events.first().is_some_and(|e| e.seq <= self.sent) {
            let known = self.events.partition_point(|e| e.seq <= self.sent);
            self.runs = self.runs_of(&self.events[..known]);
        }
        contiguous
    }

    fn has_unsent(&self) -> bool {
        self.last_seq() > self.sent
            || self.runs.iter().any(|run| match run {
                FrameRun::Frame(frame) => !self.unsent_answers(frame).is_empty(),
                FrameRun::Text(_) => false,
            })
    }

    /// SSE messages for every held event past `sent`: each batch's frames, then its seq boundary.
    fn take_messages(&mut self) -> Vec<Bytes> {
        let mut messages: Vec<Bytes> = self
            .late_answers()
            .iter()
            .map(|frame| sse_message(self.sent, frame))
            .collect();
        let first = self.events.partition_point(|e| e.seq <= self.sent);
        let stride = (self.events.len() - first)
            .div_ceil(MAX_REPLAY_STEPS)
            .max(1);
        let whole = if first < self.events.len() {
            self.runs_of(&self.events)
        } else {
            Vec::new()
        };
        let mut end = first;
        while end < self.events.len() {
            end = (end + stride).min(self.events.len());
            let mut runs = self.runs_of(&self.events[..end]);
            // A card the whole read no longer holds was a delete batch still growing; the live
            // stream never sent it.
            runs.retain(
                |run| !matches!(run, FrameRun::Frame(f) if is_card(f) && !whole.contains(run)),
            );
            let seq = self.events[end - 1].seq;
            // As on the live stream, a frame carries the last seq it comes after.
            for frame in frames_between(&self.runs, &runs) {
                // The end-of-turn delete card moves down as text grows; the caller has it already.
                let had = |run: &FrameRun| matches!(run, FrameRun::Frame(sent) if *sent == frame);
                if is_card(&frame) && self.runs.iter().any(had) {
                    continue;
                }
                let answers = self.answers_to(&frame);
                for frame in std::iter::once(&frame).chain(&answers) {
                    messages.push(sse_message(self.sent, frame));
                }
            }
            messages.push(seq_boundary(seq));
            self.runs = runs;
            self.sent = seq;
        }
        messages
    }
}

/// A run of `message_delta` frames is one text, so a grown text diffs as its new suffix.
#[derive(Debug, Clone, PartialEq)]
enum FrameRun {
    Text(String),
    Frame(Value),
}

impl FrameRun {
    fn into_frame(self) -> Value {
        match self {
            FrameRun::Text(text) => serde_json::json!({"type": "message_delta", "content": text}),
            FrameRun::Frame(frame) => frame,
        }
    }
}

/// A tail's place under the per-user and per-turn caps of this node; dropping it frees it.
struct TailSlot {
    keys: Vec<String>,
}

impl TailSlot {
    /// `None` when the user or the turn already has as many open tails as its cap allows.
    fn take(org_id: &str, owner: &str, session_id: &str, turn_id: &str) -> Option<Self> {
        let keys = [
            (format!("user:{org_id}/{owner}"), MAX_TAILS_PER_USER),
            (
                format!("turn:{org_id}/{session_id}/{turn_id}"),
                MAX_TAILS_PER_TURN,
            ),
        ];
        let mut open = OPEN_TAILS.lock().unwrap_or_else(|e| e.into_inner());
        if keys
            .iter()
            .any(|(key, cap)| open.get(key).copied().unwrap_or(0) >= *cap)
        {
            return None;
        }
        for (key, _) in &keys {
            *open.entry(key.clone()).or_insert(0) += 1;
        }
        Some(Self {
            keys: keys.into_iter().map(|(key, _)| key).collect(),
        })
    }
}

impl Drop for TailSlot {
    fn drop(&mut self) {
        let mut open = OPEN_TAILS.lock().unwrap_or_else(|e| e.into_inner());
        for key in &self.keys {
            if let Some(count) = open.get_mut(key) {
                *count = count.saturating_sub(1);
                if *count == 0 {
                    open.remove(key);
                }
            }
        }
    }
}

/// The one import a member runs at a time on this node; dropping it frees it.
struct ImportSlot {
    key: String,
}

impl ImportSlot {
    fn take(org_id: &str, owner: &str) -> Option<Self> {
        let key = format!("{org_id}/{owner}");
        let mut running = IMPORTING.lock().unwrap_or_else(|e| e.into_inner());
        if !running.insert(key.clone()) {
            return None;
        }
        Some(Self { key })
    }
}

impl Drop for ImportSlot {
    fn drop(&mut self) {
        let mut running = IMPORTING.lock().unwrap_or_else(|e| e.into_inner());
        running.remove(&self.key);
    }
}

/// The turns a detail read returns (see [`build_history`]).
#[derive(Debug, Default, PartialEq)]
struct History {
    turns: Vec<Value>,
    partial_from_seq: Option<i64>,
    has_more: bool,
}

/// How [`build_history`] cuts a chat's turns.
#[derive(Debug, Default, Clone, Copy)]
struct Cut<'a> {
    /// The committed seq the history ends at.
    cutoff: i64,
    /// Only turns past this seq, or whose record changed after `changed_since`.
    known_seq: Option<i64>,
    changed_since: Option<i64>,
    /// Turns admitted later than this (a snapshot's time) are left out.
    admitted_by: Option<i64>,
    limit: Option<usize>,
    /// The chat's current agent, which is what an unlabelled turn reads as.
    chat_agent: Option<&'a str>,
}

/// What the list read about each chat's turns, by session.
struct ListMarkers {
    running: HashMap<String, TurnRecord>,
    pending: HashMap<String, String>,
    newest: HashMap<String, TurnRecord>,
    /// The newest turn id the caller has marked seen.
    seen: HashMap<String, String>,
}

impl ListMarkers {
    /// A turn older than the marks' life predates them or outlived them, so it is settled.
    fn seen_by_caller(&self, last: &TurnRecord, now: i64) -> bool {
        let settled = last.ended_at.unwrap_or(last.started_at) < now - PENDING_APPROVAL_MAX_AGE;
        settled || self.seen.get(&last.session_id) == Some(&last.turn_id)
    }
}

/// One page of the caller's list to read in a consistent snapshot.
struct ListQuery<'a> {
    org_id: &'a str,
    owner: &'a str,
    user_email: &'a str,
    cursor: Option<&'a ListCursor>,
    limit: u64,
    filter: &'a ListFilter,
    running_since: i64,
    now: i64,
}

/// A page, the database rows its markers come from, and the list version they all reflect.
struct ListRead {
    version: i64,
    rows: Vec<Model>,
    next_cursor: Option<String>,
    newest: Vec<TurnRecord>,
    running: Vec<TurnRecord>,
    cards: Vec<ai_approvals::Model>,
    seen: HashMap<String, String>,
    asked: HashMap<String, Vec<(i64, i64)>>,
}

/// What a client's `state_version` says about its copy.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct StateVersion {
    seq: i64,
    changed_at: i64,
    active: bool,
    /// [`card_stamp`] of the chat's approval cards, which settle turns without a new event.
    cards: u64,
    /// Set by events and the newest turn's age; a current copy's holds until that ages out.
    pending: bool,
}

impl StateVersion {
    fn of(row: &Model, records: &[TurnRecord], active: bool) -> Self {
        let changed_at = records
            .iter()
            .map(|r| r.started_at.max(r.ended_at.unwrap_or(0)))
            .max()
            .unwrap_or(0);
        Self {
            seq: row.last_committed_seq,
            changed_at,
            active,
            cards: card_stamp(&[], 0),
            pending: false,
        }
    }

    fn with_cards(mut self, cards: &[ai_approvals::Model], now: i64) -> Self {
        self.cards = card_stamp(cards, now);
        self
    }

    /// A vote changes no event or turn record, so the version moves with the newest one too.
    fn with_vote(mut self, newest_vote: i64) -> Self {
        self.changed_at = self.changed_at.max(newest_vote);
        self
    }

    /// Whether a copy at `self` is current with `now`.
    fn current_with(&self, now: &Self) -> bool {
        (self.seq, self.changed_at, self.active, self.cards)
            == (now.seq, now.changed_at, now.active, now.cards)
    }

    fn parse(text: &str) -> Option<Self> {
        let flag = |part: Option<&str>| match part? {
            "1" => Some(true),
            "0" => Some(false),
            _ => None,
        };
        let mut parts = text.split('.');
        let seq = parts.next()?.parse().ok()?;
        let changed_at = parts.next()?.parse().ok()?;
        let active = flag(parts.next())?;
        let pending = flag(parts.next())?;
        let cards = u64::from_str_radix(parts.next()?, 16).ok()?;
        parts.next().is_none().then_some(Self {
            seq,
            changed_at,
            active,
            cards,
            pending,
        })
    }
}

impl std::fmt::Display for StateVersion {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "{}.{}.{}.{}.{:016x}",
            self.seq,
            self.changed_at,
            u8::from(self.active),
            u8::from(self.pending),
            self.cards
        )
    }
}

/// Started-at bound (micros) below which a turn marked running is treated as dead.
pub(super) fn running_since(now: i64) -> i64 {
    let max_turn = get_o2_config().ai.chat_max_turn_secs.max(60) as i64;
    now - (max_turn + RUNNING_GRACE_SECS) * MICROS_PER_SEC
}

/// Changes whenever a card is raised, decided, extended, expires by time or is purged.
pub(super) fn card_stamp(cards: &[ai_approvals::Model], now: i64) -> u64 {
    let mut key = String::new();
    for card in cards {
        key.push_str(&format!(
            "|{}:{}:{}:{:?}:{}",
            card.id,
            card.status,
            card.expires_at,
            card.decided_at,
            card.expires_at <= now
        ));
    }
    fnv::new().sum64(&key)
}

pub(super) fn admit_error_response(error: AdmitError) -> Response {
    match error {
        AdmitError::InvalidSession(message) => error::invalid_request(message),
        AdmitError::NotRegistered => {
            error::permission_denied("Chat history is only available to registered users")
        }
        AdmitError::NotFound(message) => error::not_found(message),
        AdmitError::Busy => lease_busy(None).into_response(),
        AdmitError::TurnLimit(refusal) => turn_limit_response(refusal),
        AdmitError::AlreadySubmitted => already_submitted().into_response(),
        AdmitError::Unavailable(message) => error::history_unavailable(message),
        AdmitError::RunSession => error::permission_denied(RUN_SESSION),
    }
}

/// A refused turn admission; a busy chat names its running turn when this node runs it.
pub(super) async fn turn_admit_error_response(
    error: AdmitError,
    org_id: &str,
    session_id: Option<&str>,
) -> Response {
    match (error, session_id.and_then(normalize_uuid)) {
        (AdmitError::Busy, Some(session_id)) => {
            lease_busy(running_turn_id(org_id, &session_id).await).into_response()
        }
        (error, _) => admit_error_response(error),
    }
}

/// Refuses to share, branch or fork a system's run (an AutoResolve run's session) as a chat.
pub(super) fn refuse_system_session(agent_type: &str) -> Result<(), Response> {
    if is_system_session(agent_type) {
        return Err(error::permission_denied(SYSTEM_SESSION_REFUSAL));
    }
    Ok(())
}

const SYSTEM_SESSION_REFUSAL: &str = "This conversation is an AutoResolve run, so it cannot be \
                                      shared, branched or forked. Open the run in Reliability > \
                                      AutoResolve instead.";

/// The AutoResolve run an AutoResolve session belongs to; `None` for any other chat.
async fn autoresolve_run_of(row: &Model) -> Option<String> {
    if row.agent_type != AUTORESOLVE_AGENT_TYPE {
        return None;
    }
    infra::table::autoresolve_runs::id_for_session(&row.org_id, &row.session_id)
        .await
        .unwrap_or_else(|e| {
            log::warn!(
                "[AI-CHAT] cannot read the run of {}/{}: {e}",
                row.org_id,
                row.session_id
            );
            None
        })
}

/// The caller's own active chat, or a 404 that does not reveal whether it exists for another.
pub(super) async fn owned_chat(
    org_id: &str,
    session_id: &str,
    owner: &str,
) -> Result<Model, Response> {
    let Some(session_id) = normalize_uuid(session_id) else {
        return Err(error::invalid_request("Invalid session id"));
    };
    match ai_chat_sessions::get(org_id, &session_id).await {
        Ok(Some(row)) if row.user_id == owner && row.status == STATUS_ACTIVE => Ok(row),
        Ok(_) => Err(error::not_found("Unknown conversation")),
        Err(e) => {
            log::error!("[AI-CHAT] cannot read chat {org_id}/{session_id}: {e}");
            Err(error::history_unavailable(
                "Chat history is unavailable; please retry",
            ))
        }
    }
}

/// The chat's running turn: this node's registry first, else its record, wherever it runs.
pub(super) async fn running_turn_id(org_id: &str, session_id: &str) -> Option<String> {
    if let Some(turn) = registry::get(org_id, session_id) {
        return Some(turn.turn_id);
    }
    let since = running_since(config::utils::time::now_micros());
    let session_ids = [session_id.to_string()];
    match ai_chat_turns::running_for_sessions(org_id, &session_ids, since).await {
        Ok(running) => running.into_iter().last().map(|r| r.turn_id),
        Err(e) => {
            log::warn!("[AI-CHAT] cannot read the running turn of {org_id}/{session_id}: {e}");
            None
        }
    }
}

/// A chat's projected turns through `row.last_committed_seq` (lower it to cut the history).
pub(super) async fn load_turns(
    row: &Model,
    _auth: Option<&str>,
) -> Result<Vec<serde_json::Value>, Response> {
    // A stored chat doesn't record its toolsets; a deleted one's calls keep their raw name.
    let toolsets = org_toolset_names(&row.org_id).await;
    Ok(project_turns(
        &load_events(row).await?,
        &row.session_id,
        &toolsets,
    ))
}

/// Projected `turns` with their turn records; turns admitted after `admitted_by` are left out.
pub(super) async fn attach_turn_status_at(
    row: &Model,
    turns: Vec<Value>,
    admitted_by: Option<i64>,
) -> Vec<Value> {
    let records = turn_records(row).await;
    let now = config::utils::time::now_micros();
    let cut = Cut {
        cutoff: row.last_committed_seq,
        admitted_by,
        chat_agent: Some(&row.agent_type),
        ..Default::default()
    };
    build_history(turns, &records, running_since(now), cut).turns
}

/// The approvals OpenObserve stored for the caller's chat, readable on every replica.
pub(super) async fn chat_approvals(
    org_id: &str,
    session_id: &str,
    user_email: &str,
) -> Option<Vec<ai_approvals::Model>> {
    match ai_approvals::list_for_session(org_id, session_id, user_email).await {
        Ok(rows) => Some(rows),
        Err(e) => {
            log::warn!("[AI-CHAT] approvals of {org_id}/{session_id} unreadable: {e}");
            None
        }
    }
}

pub(super) fn approval_view(row: &ai_approvals::Model) -> Value {
    let parse = |text: &str| serde_json::from_str::<Value>(text).unwrap_or(Value::Null);
    serde_json::json!({
        "id": row.id,
        "status": row.status,
        "scope": row.scope,
        "card": parse(&row.card),
        "resolved": row.resolved.as_deref().map_or(Value::Null, parse),
        "expires_at": row.expires_at,
    })
}

/// The SSO browser login an authenticated request carries, if any (see [`cookie_login`]).
pub fn login_key(headers: &axum::http::HeaderMap) -> Option<String> {
    let jar = axum_extra::extract::CookieJar::from_headers(headers);
    let raw = config::utils::base64::decode_raw(jar.get("auth_tokens")?.value()).ok()?;
    let tokens: AuthTokens = serde_json::from_slice(&raw).ok()?;
    cookie_login(&tokens, true)
}

/// The cookie's login if the server's binding verifies; an older cookie's is its live session.
pub fn cookie_login(tokens: &AuthTokens, session_live: bool) -> Option<String> {
    let session_id = tokens.session_id()?;
    let Some(value) = tokens.login_id.as_deref() else {
        return session_live.then(|| session_id.to_string());
    };
    let (login, mac) = value.split_once('.')?;
    let expected = login_mac(login, session_id, &tokens.refresh_token);
    let genuine = mac.len() == expected.len()
        && mac
            .bytes()
            .zip(expected.bytes())
            .fold(0u8, |diff, (a, b)| diff | (a ^ b))
            == 0;
    genuine.then(|| login.to_string())
}

/// `login_id` for a cookie: the login, bound to the session and refresh token it is issued with.
pub fn bound_login_id(login: &str, session_id: &str, refresh_token: &str) -> String {
    format!("{login}.{}", login_mac(login, session_id, refresh_token))
}

pub(super) fn user_email(req: &axum::extract::Request) -> Option<String> {
    req.headers()
        .get("user_id")
        .and_then(|v| v.to_str().ok())
        .filter(|v| !v.is_empty())
        .map(str::to_string)
}

/// A 429 typed by its cap, whose reason stays `turn_limit` in the legacy `error_code` (E2E #5).
pub(super) fn turn_limit_response(refusal: TurnRefusal) -> Response {
    let code = match refusal.scope {
        "user" => AiErrorCode::RunLimitMember,
        "org" => AiErrorCode::RunLimitOrg,
        _ => AiErrorCode::TurnLimit,
    };
    // `admission` is a contended cross-node lock, not a full cap; the turn may start a moment
    // later.
    let admission = refusal.scope == "admission";
    let message = if admission {
        "Autobot is busy starting another response; please retry in a moment"
    } else {
        "Too many AI responses are running at once; please wait for one to finish"
    };
    let body = AiErrorEnvelope::new(code, message)
        .legacy_code(TURN_LIMIT)
        .with("scope", refusal.scope)
        .with("limit", refusal.limit)
        .with("active", refusal.active);
    match refusal.retry_after_ms {
        Some(wait) if admission => body
            .with("retry_after_ms", wait)
            .retry_after(Some(wait.div_ceil(1000))),
        Some(wait) => body.with("retry_after_ms", wait),
        None => body,
    }
    .into_response()
}

/// History routes answer a deployment without chat persistence with a 404.
pub(super) fn history_not_enabled() -> Response {
    AiErrorEnvelope::new(AiErrorCode::NotEnabled, "Chat history is not enabled")
        .status(StatusCode::NOT_FOUND)
        .into_response()
}

/// A chat whose stored events could not all be read; never shown as a partial chat.
pub(super) fn history_unreadable() -> AiErrorEnvelope {
    AiErrorEnvelope::new(
        AiErrorCode::HistoryUnavailable,
        "This conversation's history could not be read in full; please retry",
    )
    .legacy_code("history_unavailable")
}

pub(super) fn already_submitted() -> AiErrorEnvelope {
    AiErrorEnvelope::new(
        AiErrorCode::AlreadySubmitted,
        "This turn was already submitted; reload the conversation to see its result",
    )
}

/// `active_turn_id` lets the client offer to stop the running turn.
pub(super) fn lease_busy(active_turn_id: Option<String>) -> AiErrorEnvelope {
    // The Slack bridge matches the legacy `error_code`, not the text.
    let busy = AiErrorEnvelope::new(
        AiErrorCode::TurnBusy,
        "Another turn is already running in this conversation",
    )
    .legacy_code(TURN_ALREADY_RUNNING);
    match active_turn_id {
        Some(turn_id) => busy.with("active_turn_id", turn_id),
        None => busy,
    }
}

/// ListAiChats
#[utoipa::path(
    get,
    path = "/{org_id}/ai/chats",
    context_path = "/api",
    tag = "AI",
    operation_id = "ListAiChats",
    summary = "List the caller's AI conversations",
    description = "The caller's own stored AI conversations in this organization, most \
                   recently active first, keyset-paginated. Each carries `active_turn` (and \
                   `active_turn_id`) while one of its turns runs on any node, and \
                   `pending_approval` (and `pending_approval_id`) when its newest turn, started \
                   in the last 24 hours, stored a request for confirmation that the caller has \
                   not yet answered through `/confirm`; the latter is a hint, so re-read the \
                   conversation before acting on it. `q` matches the title, the prompts and \
                   steering messages typed in the chat and the start of each answer, \
                   case-insensitively (a chat stored before history search matches by title \
                   only, and an answer that ended before answer search is not matched); \
                   `agent_type` (repeatable) keeps only those agent types and \
                   `agent_type=!type` leaves one out; `pinned=true` keeps \
                   the pinned chats. `state=active` keeps the chats in progress: a turn runs, an \
                   approval waits, or the newest turn of the last day ended and the caller has \
                   not seen it; a page may then hold fewer chats than `limit`, or none, and \
                   still name a `next_cursor`. Each chat with a turn carries \
                   `last_turn_status`, `last_turn_ended_at` and `seen`; `state=active` adds \
                   `active_turn_client_id`, the `x-o2-assistant-client-id` that started the turn. \
                   A `state=active` read, and a first page with `min_v`, carry the caller's list \
                   version in `ETag` and never read a replica behind `min_v`; the plain active \
                   first page answers 304 to a current `If-None-Match`. An active page that \
                   names a `next_cursor`, or whose state could not be fully read, carries \
                   `Cache-Control: no-store` and no `ETag`.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("limit" = Option<u64>, Query, description = "Page size (default 50, max 200)"),
        ("cursor" = Option<String>, Query, description = "`next_cursor` of the previous page"),
        ("q" = Option<String>, Query, description = "Text in the title, the typed prompts or the answers (max 200 characters)"),
        ("agent_type" = Option<Vec<String>>, Query, description = "Agent types to keep; `!type` leaves one out (repeatable)"),
        ("pinned" = Option<bool>, Query, description = "Only pinned chats"),
        ("state" = Option<String>, Query, description = "`active`: only the chats in progress"),
        ("min_v" = Option<i64>, Query, description = "Newest list version the caller has seen"),
    ),
    responses(
        (status = 200, description = "A page of conversations", body = inline(ChatListResponse)),
        (status = 304, description = "The caller's active list is current"),
        (status = 400, description = "Invalid cursor or state", body = Object),
    ),
    extensions(("x-o2-ratelimit" = json!({"module": "AI", "operation": "list"})), ("x-o2-mcp" = json!({"enabled": false})))
)]
pub async fn list(
    Path(org_id): Path<String>,
    Query(params): Query<ListParams>,
    in_req: axum::extract::Request,
) -> Response {
    let Some(user_email) = user_email(&in_req) else {
        return error::session_expired("Unauthorized");
    };
    if !o2_enterprise::enterprise::ai::chat::is_enabled() {
        return history_not_enabled();
    }
    let owner = match resolve_owner(&user_email).await {
        Ok(owner) => owner,
        Err(e) => return admit_error_response(e),
    };
    if let Some(reason) = params.lr.as_deref() {
        super::events::note_fallback(&org_id, &owner, reason);
    }
    let cursor = match params.cursor.as_deref().map(decode_cursor) {
        Some(None) => return error::invalid_request("Invalid cursor"),
        Some(Some(c)) => Some(c),
        None => None,
    };
    let in_progress = match params.state.as_deref() {
        None => false,
        Some(STATE_ACTIVE) => true,
        Some(_) => return error::invalid_request("state can only be active"),
    };
    // A short page of the newest rows could hide a live chat, so this one reads a full page.
    let default_page = if in_progress { MAX_PAGE } else { DEFAULT_PAGE };
    let limit = params.limit.unwrap_or(default_page).clamp(1, MAX_PAGE);
    let mut filter = match list_filter(&params, in_req.uri().query()) {
        Ok(filter) => filter,
        Err(resp) => return resp,
    };
    let now = config::utils::time::now_micros();
    let running_since = running_since(now);
    if in_progress {
        filter.updated_since = Some(running_since.min(now - PENDING_APPROVAL_MAX_AGE));
    }
    if in_progress || (cursor.is_none() && params.min_v.is_some()) {
        let page = ListQuery {
            org_id: &org_id,
            owner: &owner,
            user_email: &user_email,
            cursor: cursor.as_ref(),
            limit,
            filter: &filter,
            running_since,
            now,
        };
        let validates = in_progress
            && conditional_shape(&params, in_req.uri().query())
            && conditional_reads_allowed(now).await;
        let if_none_match = in_req
            .headers()
            .get(header::IF_NONE_MATCH)
            .and_then(|v| v.to_str().ok())
            .filter(|_| validates);
        return list_consistent(&page, params.min_v, in_progress, validates, if_none_match).await;
    }
    // One extra row tells whether there is a next page.
    let mut rows = match ai_chat_sessions::list_for_user(
        &org_id,
        &owner,
        (cursor.as_ref(), limit + 1),
        &filter,
        running_since,
    )
    .await
    {
        Ok(rows) => rows,
        Err(e) => {
            log::error!("[AI-CHAT] cannot list chats of {org_id}/{owner}: {e}");
            return error::history_unavailable("Chat history is unavailable; please retry");
        }
    };
    let next_cursor = if rows.len() as u64 > limit {
        rows.truncate(limit as usize);
        rows.last().map(encode_cursor)
    } else {
        None
    };
    let markers = list_markers(&org_id, &user_email, &rows, running_since).await;
    let chats = summaries(rows, &markers, &HashMap::new(), (now, running_since), false);
    let body = ChatListResponse {
        chats,
        next_cursor,
        valid_for_ms: None,
    };
    (
        [(header::CACHE_CONTROL, "no-store".to_string())],
        Json(body),
    )
        .into_response()
}

/// GetAiChat
#[utoipa::path(
    get,
    path = "/{org_id}/ai/chats/{session_id}",
    context_path = "/api",
    tag = "AI",
    operation_id = "GetAiChat",
    summary = "Get one AI conversation",
    description = "The caller's stored conversation, reconstructed from its durable event \
                   history. With `known_seq` and `known_version` equal to the stored ones the \
                   body says `not_modified` and carries no turns. With an older `known_seq` only \
                   the turns past it come back, plus earlier turns whose status changed since \
                   `known_version`; with the same seq but another version, every turn does. \
                   `active_turn_id` and `pending_approval` are as in the list; a `not_modified` \
                   answer repeats the copy's `pending_approval` flag, without its id.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("session_id" = String, Path, description = "Chat session ID"),
        ("known_seq" = Option<i64>, Query, description = "Sequence of the caller's cached copy"),
        ("known_version" = Option<String>, Query, description = "`state_version` of the caller's cached copy"),
        ("limit" = Option<usize>, Query, description = "At most this many turns, the newest"),
    ),
    responses(
        (status = 200, description = "The conversation", body = inline(ChatDetailResponse)),
        (status = 404, description = "Unknown conversation", body = Object),
        (status = 503, description = "History temporarily unreadable", body = Object),
    ),
    extensions(("x-o2-ratelimit" = json!({"module": "AI", "operation": "get"})), ("x-o2-mcp" = json!({"enabled": false})))
)]
pub async fn get(
    Path((org_id, session_id)): Path<(String, String)>,
    Query(params): Query<GetParams>,
    in_req: axum::extract::Request,
) -> Response {
    let Some(user_email) = user_email(&in_req) else {
        return error::session_expired("Unauthorized");
    };
    if !o2_enterprise::enterprise::ai::chat::is_enabled() {
        return history_not_enabled();
    }
    let owner = match resolve_owner(&user_email).await {
        Ok(owner) => owner,
        Err(e) => return admit_error_response(e),
    };
    let row = match owned_chat(&org_id, &session_id, &owner).await {
        Ok(row) => row,
        Err(resp) => return resp,
    };
    let run_id = autoresolve_run_of(&row).await;
    let now = config::utils::time::now_micros();
    let records = turn_records(&row).await;
    let active = records
        .iter()
        .rfind(|r| ai_chat_turns::is_running(r, running_since(now)))
        .cloned();
    let feedback = caller_feedback(&row, &user_email).await;
    let newest_vote = newest_vote(&feedback);
    let cards = chat_approvals(&org_id, &row.session_id, &user_email).await;
    let mut version = StateVersion::of(&row, &records, active.is_some())
        .with_vote(newest_vote)
        .with_cards(cards.as_deref().unwrap_or_default(), now);
    let known = params
        .known_version
        .as_deref()
        .and_then(StateVersion::parse);
    let answers = answers_in_newest(cards.as_deref().unwrap_or_default(), records.last());
    // An answer since the copy may leave another request pending; only a full read can count.
    if params.known_seq == Some(row.last_committed_seq)
        && cards.is_some()
        && let Some(known) = known
            .filter(|k| k.current_with(&version))
            .filter(|k| !(k.pending && answers > 0))
    {
        // The copy's id stays with the copy; only the flag is repeated, and only while it holds.
        version.pending = still_pending(known.pending, records.last(), now);
        let pending = version.pending.then(String::new);
        return Json(ChatDetailResponse {
            chat: ChatSummary::from(row)
                .with_markers(active.as_ref(), pending.as_ref())
                .with_run(run_id),
            state_version: version.to_string(),
            not_modified: true,
            partial_from_seq: None,
            has_more: false,
            turns: None,
            seed: None,
            approvals: None,
            origin: None,
        })
        .into_response();
    }

    let events = match load_events(&row).await {
        Ok(events) => events,
        Err(resp) => return resp,
    };
    let newest = records.last().filter(|r| recent_turn(r, now));
    let pending =
        waiting_call(&requests_in(&events, newest), &answers_of(newest), now).or_else(|| {
            waiting_cards(cards.as_deref().unwrap_or_default(), &user_email, now)
                .remove(&row.session_id)
        });
    version.pending = pending.is_some();
    let toolsets = org_toolset_names(&row.org_id).await;
    let turns = project_turns(&events, &row.session_id, &toolsets);
    // Incremental only from a copy older than the watermark whose version we can read.
    let known_seq = params
        .known_seq
        .filter(|n| (NO_SEQ..row.last_committed_seq).contains(n))
        .filter(|_| known.is_some_and(|k| newest_vote <= k.changed_at && k.cards == version.cards));
    let cut = Cut {
        cutoff: row.last_committed_seq,
        known_seq,
        changed_since: known.map(|k| k.changed_at),
        admitted_by: None,
        limit: params.limit.map(|l| l.clamp(1, MAX_TURNS_PAGE)),
        chat_agent: Some(&row.agent_type),
    };
    let history = build_history(turns, &records, running_since(now), cut);
    let mut turns = history.turns;
    attach_kept_prompts(&row, &mut turns, &records).await;
    // Imported turns precede every stored one, so only a read that reaches the start shows them.
    if history.partial_from_seq.is_none() && !history.has_more {
        prepend_imported(&row, &mut turns);
    }
    openobserve_core::ai_chat::projection::drop_usage_counts(&mut turns);
    annotate_turns(&mut turns, &records, &feedback);
    let approvals: Option<Vec<Value>> = cards.map(|rows| rows.iter().map(approval_view).collect());
    for turn in turns.iter_mut() {
        openobserve_core::ai_chat::projection::attach_card_outcomes(
            turn,
            approvals.as_deref().unwrap_or_default(),
            now,
        );
    }
    // An import's seed is its turns, already in `turns`.
    let seed = row
        .seed
        .as_deref()
        .filter(|_| row.import_client_id.is_none())
        .and_then(|s| serde_json::from_str(s).ok());
    let origin = (history.partial_from_seq.is_none() && !history.has_more)
        .then(|| chat_origin(&turns))
        .flatten();
    Json(ChatDetailResponse {
        chat: ChatSummary::from(row)
            .with_markers(active.as_ref(), pending.as_ref())
            .with_run(run_id),
        state_version: version.to_string(),
        not_modified: false,
        partial_from_seq: history.partial_from_seq,
        has_more: history.has_more,
        turns: Some(turns),
        seed,
        approvals,
        origin,
    })
    .into_response()
}

/// RenameAiChat
#[utoipa::path(
    patch,
    path = "/{org_id}/ai/chats/{session_id}",
    context_path = "/api",
    tag = "AI",
    operation_id = "RenameAiChat",
    summary = "Rename or pin an AI conversation",
    description = "Sets the title of the caller's conversation, pins or unpins it, or both. A \
                   title set here is never replaced by the automatically generated one; a pin \
                   shows on every device.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("session_id" = String, Path, description = "Chat session ID"),
    ),
    request_body(content = inline(RenameRequest), content_type = "application/json"),
    responses(
        (status = 200, description = "Renamed", body = Object),
        (status = 400, description = "Invalid title", body = Object),
        (status = 404, description = "Unknown conversation", body = Object),
    ),
    extensions(("x-o2-ratelimit" = json!({"module": "AI", "operation": "update"})), ("x-o2-mcp" = json!({"enabled": false})))
)]
pub async fn rename(
    Path((org_id, session_id)): Path<(String, String)>,
    in_req: axum::extract::Request,
) -> Response {
    let Some(user_email) = user_email(&in_req) else {
        return error::session_expired("Unauthorized");
    };
    if !o2_enterprise::enterprise::ai::chat::is_enabled() {
        return history_not_enabled();
    }
    let body = match axum::body::to_bytes(in_req.into_body(), 16 * 1024).await {
        Ok(b) => b,
        Err(_) => return error::invalid_request("Request body too large"),
    };
    let Ok(patch) = serde_json::from_slice::<RenameRequest>(&body) else {
        return error::invalid_request(PATCH_SHAPE);
    };
    let title = patch.title.as_deref().map(str::trim);
    if patch.title.is_none() && patch.pinned.is_none() && patch.seen.is_none() {
        return error::invalid_request(PATCH_SHAPE);
    }
    if title.is_some_and(|t| t.is_empty() || t.chars().count() > MAX_TITLE_CHARS) {
        return error::invalid_request(format!(
            "The title must be 1 to {MAX_TITLE_CHARS} characters"
        ));
    }
    let Some(session_id) = normalize_uuid(&session_id) else {
        return error::invalid_request("Invalid session id");
    };
    let owner = match resolve_owner(&user_email).await {
        Ok(owner) => owner,
        Err(e) => return admit_error_response(e),
    };
    if patch.seen == Some(true)
        && let Err(resp) = mark_seen(&org_id, &session_id, &owner).await
    {
        return resp;
    }
    let key = (org_id.as_str(), session_id.as_str(), owner.as_str());
    match apply_patch(key, title, patch.pinned).await {
        Ok(true) => MetaHttpResponse::json(serde_json::json!({
            "title": title,
            "pinned": patch.pinned,
            "seen": patch.seen,
        })),
        Ok(false) => error::not_found("Unknown conversation"),
        Err(e) => {
            log::error!("[AI-CHAT] cannot update {org_id}/{session_id}: {e}");
            error::history_unavailable("Chat history is unavailable; please retry")
        }
    }
}

/// DeleteAiChat
#[utoipa::path(
    delete,
    path = "/{org_id}/ai/chats/{session_id}",
    context_path = "/api",
    tag = "AI",
    operation_id = "DeleteAiChat",
    summary = "Delete an AI conversation",
    description = "Deletes the caller's conversation: it disappears from every list and read \
                   at once. Its stored events are physically removed by the chat stream's \
                   retention.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("session_id" = String, Path, description = "Chat session ID"),
    ),
    responses(
        (status = 200, description = "Deleted", body = Object),
        (status = 404, description = "Unknown conversation", body = Object),
    ),
    extensions(("x-o2-ratelimit" = json!({"module": "AI", "operation": "delete"})), ("x-o2-mcp" = json!({"enabled": false})))
)]
pub async fn delete(
    Path((org_id, session_id)): Path<(String, String)>,
    in_req: axum::extract::Request,
) -> Response {
    let Some(user_email) = user_email(&in_req) else {
        return error::session_expired("Unauthorized");
    };
    if !o2_enterprise::enterprise::ai::chat::is_enabled() {
        return history_not_enabled();
    }
    let Some(session_id) = normalize_uuid(&session_id) else {
        return error::invalid_request("Invalid session id");
    };
    let owner = match resolve_owner(&user_email).await {
        Ok(owner) => owner,
        Err(e) => return admit_error_response(e),
    };
    // Owner checked first: stopping the running turn must not be open to anyone else.
    if let Err(resp) = owned_chat(&org_id, &session_id, &owner).await {
        return resp;
    }
    registry::cancel(&org_id, &session_id, CancelReason::Deleted);
    let now = config::utils::time::now_micros();
    match ai_chat_sessions::mark_deleted(&org_id, &session_id, &owner, now).await {
        Ok(true) => {}
        Ok(false) => return error::not_found("Unknown conversation"),
        Err(e) => {
            log::error!("[AI-CHAT] cannot delete {org_id}/{session_id}: {e}");
            return error::history_unavailable("Chat history is unavailable; please retry");
        }
    }
    super::shares::revoke_for_deleted(&org_id, std::slice::from_ref(&session_id), now).await;
    forget_content(&org_id, std::slice::from_ref(&session_id)).await;
    let (parts, _) = in_req.into_parts();
    let auth = openobserve_core::auth::forwardable_auth_from_headers(&parts.headers).await;
    // The chat's owner was checked above, so the assistant service drops its copy unchecked.
    let caller = AiCaller::system(&org_id, &user_email, auth);
    tokio::spawn(purge_replicas(org_id, vec![session_id], caller));
    MetaHttpResponse::json(serde_json::json!({"deleted": true}))
}

/// DeleteAllAiChats
#[utoipa::path(
    delete,
    path = "/{org_id}/ai/chats",
    context_path = "/api",
    tag = "AI",
    operation_id = "DeleteAllAiChats",
    summary = "Delete all of the caller's AI conversations",
    description = "Deletes every conversation the caller owns in this organization, at once \
                   for every read. Stored events are physically removed by retention.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    responses((status = 200, description = "Deleted", body = Object)),
    extensions(("x-o2-ratelimit" = json!({"module": "AI", "operation": "delete"})), ("x-o2-mcp" = json!({"enabled": false})))
)]
pub async fn delete_all(Path(org_id): Path<String>, in_req: axum::extract::Request) -> Response {
    let Some(user_email) = user_email(&in_req) else {
        return error::session_expired("Unauthorized");
    };
    if !o2_enterprise::enterprise::ai::chat::is_enabled() {
        return history_not_enabled();
    }
    let owner = match resolve_owner(&user_email).await {
        Ok(owner) => owner,
        Err(e) => return admit_error_response(e),
    };
    let session_ids = match openobserve_core::ai_chat::delete_all_for_user(&org_id, &owner).await {
        Ok(ids) => ids,
        Err(e) => {
            log::error!("[AI-CHAT] cannot clear chats of {org_id}/{owner}: {e}");
            return error::history_unavailable("Chat history is unavailable; please retry");
        }
    };
    let deleted = session_ids.len();
    forget_content(&org_id, &session_ids).await;
    if !session_ids.is_empty() {
        let (parts, _) = in_req.into_parts();
        let auth = openobserve_core::auth::forwardable_auth_from_headers(&parts.headers).await;
        let caller = AiCaller::system(&org_id, &user_email, auth);
        tokio::spawn(purge_replicas(org_id, session_ids, caller));
    }
    MetaHttpResponse::json(serde_json::json!({ "deleted": deleted }))
}

/// ImportAiChats
#[utoipa::path(
    post,
    path = "/{org_id}/ai/chats/import",
    context_path = "/api",
    tag = "AI",
    operation_id = "ImportAiChats",
    summary = "Move browser-recorded AI conversations to the server",
    description = "Creates one conversation of the caller per chat, holding its recorded turns \
                   as frames: nothing is re-run. Idempotent on `client_id` per caller: a chat \
                   imported before and not deleted since is listed in `skipped`. A chat over the \
                   16 MiB cap fails with `payload_too_large`, a malformed one with \
                   `invalid_chat`, one past the organization's import quota with \
                   `quota_exceeded`. The new chat's `agent_type` follows `origin`. One import \
                   per member runs at a time.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    request_body(content = inline(ImportRequest), content_type = "application/json"),
    responses(
        (status = 200, description = "Each chat imported, skipped or failed", body = inline(ImportResponse)),
        (status = 400, description = "Malformed body or too many chats", body = Object),
        (status = 409, description = "Another import of the caller is running (`reason: import_busy`)", body = Object),
        (status = 413, description = "The body is over 32 MiB, or the organization's import quota is full (`reason: quota_exceeded`)", body = Object),
    ),
    extensions(("x-o2-ratelimit" = json!({"module": "AI", "operation": "create"})), ("x-o2-mcp" = json!({"enabled": false})))
)]
pub async fn import(Path(org_id): Path<String>, in_req: axum::extract::Request) -> Response {
    let Some(user_email) = user_email(&in_req) else {
        return error::session_expired("Unauthorized");
    };
    if !o2_enterprise::enterprise::ai::chat::is_enabled() {
        return history_not_enabled();
    }
    let Ok(body) = axum::body::to_bytes(in_req.into_body(), IMPORT_BODY_MAX_BYTES).await else {
        return AiErrorEnvelope::new(AiErrorCode::InvalidRequest, "The import is too large")
            .status(StatusCode::PAYLOAD_TOO_LARGE)
            .into_response();
    };
    let Ok(request) = serde_json::from_slice::<ImportRequest<'_>>(&body) else {
        return error::invalid_request(
            "Expected {\"chats\": [{client_id, title, created, origin, turns}]}",
        );
    };
    if request.chats.len() > IMPORT_MAX_CHATS {
        return error::invalid_request(format!("At most {IMPORT_MAX_CHATS} chats per request"));
    }
    let owner = match resolve_owner(&user_email).await {
        Ok(owner) => owner,
        Err(e) => return admit_error_response(e),
    };
    let Some(_slot) = ImportSlot::take(&org_id, &owner) else {
        return AiErrorEnvelope::new(AiErrorCode::TurnBusy, "Another import of yours is running")
            .status(StatusCode::CONFLICT)
            .with("reason", IMPORT_BUSY)
            .into_response();
    };
    let mut room = match ai_chat_sessions::count_imports(&org_id).await {
        Ok(held) => IMPORT_ORG_MAX_CHATS.saturating_sub(held),
        Err(e) => {
            log::error!("[AI-CHAT] cannot count the imports of {org_id}: {e}");
            return error::history_unavailable("Chat persistence is unavailable; please retry");
        }
    };
    if room == 0 {
        return AiErrorEnvelope::new(
            AiErrorCode::InvalidRequest,
            "This organization holds as many imported chats as it may",
        )
        .status(StatusCode::PAYLOAD_TOO_LARGE)
        .with("reason", IMPORT_QUOTA)
        .into_response();
    }
    let mut response = ImportResponse::default();
    for raw in request.chats {
        let chat = match ImportChat::from_raw(raw) {
            Ok(chat) if room > 0 => chat,
            Ok(chat) => {
                response.failed.push(ImportFailure {
                    client_id: chat.client_id,
                    code: IMPORT_QUOTA.to_string(),
                });
                continue;
            }
            Err(failure) => {
                response.failed.push(failure);
                continue;
            }
        };
        if import_one(&org_id, (&owner, &user_email), chat, &mut response).await {
            room -= 1;
        }
    }
    Json(response).into_response()
}

/// StreamAiChatTurn
#[utoipa::path(
    get,
    path = "/{org_id}/ai/chats/{session_id}/turns/{turn_id}/stream",
    context_path = "/api",
    tag = "AI",
    operation_id = "StreamAiChatTurn",
    summary = "Follow one turn of an AI conversation from a seq",
    description = "Server-sent events of the caller's turn: the frames of every committed event \
                   past `from_seq`, then new ones as they are committed while the turn runs, then \
                   the turn's terminal frame (`complete`, `cancelled` or `error`). Every message \
                   carries `id: N`, as on the live stream: a frame's `id` is the last seq it \
                   comes after, and an `id: N` message without data marks that everything \
                   through seq N was sent. A client that lost the connection drops the frames \
                   that carried the last id it saw and resumes from that id (`from_seq` or \
                   `Last-Event-ID`, which wins). A comment line is sent every 15 s. A tail that \
                   falls behind ends with `error{code:\"stream_dropped\"}` (no id) and is resumed \
                   the same way. 429 `rate_limited` past the open-tail caps of a user or a turn. \
                   Requires chat persistence.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("session_id" = String, Path, description = "Chat session ID"),
        ("turn_id" = String, Path, description = "Turn ID (`x-o2-assistant-turn-id`)"),
        ("from_seq" = Option<i64>, Query, description = "Last seq the caller applied (default: none)"),
        ("Last-Event-ID" = Option<i64>, Header, description = "Overrides `from_seq`"),
    ),
    responses(
        (status = 200, description = "The turn's frames", content_type = "text/event-stream", body = String),
        (status = 404, description = "Unknown turn (`not_found`) or chat persistence off (`not_enabled`)", body = Object),
        (status = 410, description = "The turn's stored events have expired (`turn_expired`)", body = Object),
        (status = 429, description = "Too many open tails of this user or turn (`rate_limited`)", body = Object),
        (status = 503, description = "History temporarily unreadable", body = Object),
    ),
    extensions(("x-o2-ratelimit" = json!({"module": "AI", "operation": "get"})), ("x-o2-mcp" = json!({"enabled": false})))
)]
pub async fn stream_turn(
    Path((org_id, session_id, turn_id)): Path<(String, String, String)>,
    Query(params): Query<TailParams>,
    in_req: axum::extract::Request,
) -> Response {
    let Some(user_email) = user_email(&in_req) else {
        return error::session_expired("Unauthorized");
    };
    if !o2_enterprise::enterprise::ai::chat::is_enabled() {
        return history_not_enabled();
    }
    let owner = match resolve_owner(&user_email).await {
        Ok(owner) => owner,
        Err(e) => return admit_error_response(e),
    };
    let row = match owned_chat(&org_id, &session_id, &owner).await {
        Ok(row) => row,
        Err(resp) => return resp,
    };
    let Some(turn_id) = normalize_uuid(&turn_id) else {
        return error::not_found("Unknown turn");
    };
    let mut record = match ai_chat_turns::get(&org_id, &row.session_id, &turn_id).await {
        Ok(Some(record)) => record,
        Ok(None) => return error::not_found("Unknown turn"),
        Err(e) => {
            log::error!("[AI-CHAT] cannot read turn {turn_id} of {org_id}/{session_id}: {e}");
            return error::history_unavailable("Chat history is unavailable; please retry");
        }
    };
    let now = config::utils::time::now_micros();
    if turn_expired(&row, &record, get_o2_config().ai.chat_retention_days, now) {
        return turn_expired_response();
    }
    let Some(slot) = TailSlot::take(&org_id, &owner, &row.session_id, &turn_id) else {
        return AiErrorEnvelope::new(
            AiErrorCode::RateLimited,
            "Too many open streams of this answer; close another tab and retry",
        )
        .retry_after(Some(TAIL_KEEPALIVE.as_secs()))
        .into_response();
    };
    let from_seq = last_event_id(in_req.headers())
        .or(params.from_seq)
        .unwrap_or(NO_SEQ);
    // Subscribed before storage is read, so no commit falls between the two.
    let feed = registry::subscribe(&org_id, &row.session_id, &turn_id);
    let mut tail = TurnTail::new(&record, from_seq);
    tail.toolsets = org_toolset_names(&org_id).await;
    tail.end_seq = turn_end_seq(&record).await;
    if let Err(resp) = catch_up(&mut tail, &mut record).await {
        return resp;
    }
    let (tx, rx) = tokio::sync::mpsc::channel::<Bytes>(TAIL_CHANNEL);
    tokio::spawn(follow(tail, record, feed, tx, slot));
    let body = futures::stream::unfold(rx, |mut rx| async move {
        rx.recv()
            .await
            .map(|chunk| (Ok::<_, std::convert::Infallible>(chunk), rx))
    });
    super::chat::sse_response(axum::body::Body::from_stream(body))
}

/// The list filter of `params` and the raw query's repeatable `agent_type`.
fn list_filter(params: &ListParams, raw_query: Option<&str>) -> Result<ListFilter, Response> {
    let q = params.q.as_deref().map(str::trim).filter(|q| !q.is_empty());
    if q.is_some_and(|q| q.chars().count() > MAX_QUERY_CHARS) {
        return Err(error::invalid_request(format!(
            "q is at most {MAX_QUERY_CHARS} characters"
        )));
    }
    let mut filter = ListFilter {
        q: q.map(str::to_string),
        pinned_only: params.pinned == Some(true),
        ..Default::default()
    };
    let types = url::form_urlencoded::parse(raw_query.unwrap_or_default().as_bytes())
        .filter(|(key, _)| key == "agent_type")
        .map(|(_, value)| value.trim().to_string())
        .filter(|value| !value.is_empty() && value != "!");
    for value in types {
        match value.strip_prefix('!') {
            Some(excluded) => filter.exclude_agent_types.push(excluded.to_string()),
            None => filter.agent_types.push(value),
        }
    }
    if filter.agent_types.len() + filter.exclude_agent_types.len() > MAX_AGENT_TYPE_FILTERS {
        return Err(error::invalid_request(format!(
            "At most {MAX_AGENT_TYPE_FILTERS} agent_type filters"
        )));
    }
    // A system's runs are their own kind of session: listed only when asked for by name.
    for system in SYSTEM_SESSION_AGENT_TYPES {
        let named = |types: &[String]| types.iter().any(|t| t == system);
        if !named(&filter.agent_types) && !named(&filter.exclude_agent_types) {
            filter.exclude_agent_types.push(system.to_string());
        }
    }
    Ok(filter)
}

/// Marks the newest turn seen; a turn still running has no end to have seen yet.
async fn mark_seen(org_id: &str, session_id: &str, owner: &str) -> Result<(), Response> {
    let row = owned_chat(org_id, session_id, owner).await?;
    let Some(last) = row.last_turn_id else {
        return Ok(());
    };
    if running_turn_id(org_id, session_id).await.as_deref() == Some(&last) {
        return Ok(());
    }
    let attempt = match ai_chat_turns::get(org_id, session_id, &last).await {
        Ok(Some(record)) => record.started_at,
        Ok(None) => return Ok(()),
        Err(e) => {
            log::warn!("[org_id:{org_id}] seen marker of {session_id} not written: {e}");
            return Ok(());
        }
    };
    // Best effort: the marker is a hint.
    if let Err(e) = ai_chat_sessions::set_seen_turn(org_id, session_id, &last, attempt).await {
        log::warn!("[org_id:{org_id}] seen marker of {session_id} not written: {e}");
    }
    Ok(())
}

/// Applies a validated `PATCH`; `false` when the caller has no such chat.
async fn apply_patch(
    (org_id, session_id, owner): (&str, &str, &str),
    title: Option<&str>,
    pinned: Option<bool>,
) -> Result<bool, infra::errors::Error> {
    if let Some(title) = title
        && !ai_chat_sessions::rename(org_id, session_id, owner, title).await?
    {
        return Ok(false);
    }
    match pinned {
        Some(pinned) => {
            let now = config::utils::time::now_micros();
            ai_chat_sessions::set_pinned(org_id, session_id, owner, pinned, now).await
        }
        None => Ok(true),
    }
}

/// The caller's vote per turn of this chat, as detail turns carry it.
async fn caller_feedback(row: &Model, user_email: &str) -> HashMap<String, Value> {
    let votes = ai_chat_feedback::list_for_session(&row.org_id, &row.session_id, &row.user_id)
        .await
        .unwrap_or_else(|e| {
            // Votes annotate the history; an unreadable vote leaves it out.
            log::warn!(
                "[AI-CHAT] cannot read the feedback of {}: {e}",
                row.session_id
            );
            Vec::new()
        });
    votes
        .into_iter()
        .map(|vote| {
            let mut body = serde_json::json!({
                "rating": vote.rating,
                "by": user_email,
                "at": vote.updated_at,
            });
            if let Some(comment) = vote.comment {
                body["comment"] = comment.into();
            }
            (vote.turn_id, body)
        })
        .collect()
}

/// When the caller last voted on this chat, `0` before any vote.
fn newest_vote(feedback: &HashMap<String, Value>) -> i64 {
    feedback
        .values()
        .filter_map(|vote| vote["at"].as_i64())
        .max()
        .unwrap_or(0)
}

/// Each turn's caller vote and the turn versions that regenerate or edit it.
fn annotate_turns(turns: &mut [Value], records: &[TurnRecord], feedback: &HashMap<String, Value>) {
    for turn in turns {
        let Some(id) = turn
            .get("turn_id")
            .and_then(Value::as_str)
            .map(str::to_string)
        else {
            continue;
        };
        let Some(obj) = turn.as_object_mut() else {
            continue;
        };
        if let Some(vote) = feedback.get(&id) {
            obj.insert("feedback".into(), vote.clone());
        }
        let versions: Vec<Value> = records
            .iter()
            .filter(|r| r.version_of.as_deref() == Some(id.as_str()))
            .map(|r| serde_json::json!({"turn_id": r.turn_id, "created_at": r.started_at}))
            .collect();
        if !versions.is_empty() {
            obj.insert("versions".into(), versions.into());
        }
        if let Some(of) = records
            .iter()
            .find(|r| r.turn_id == id)
            .and_then(|r| r.version_of.clone())
        {
            obj.insert("version_of".into(), of.into());
        }
    }
}

/// Puts a chat's carried turns (a door's seed, or an import's) before the ones stored since.
fn prepend_imported(row: &Model, turns: &mut Vec<Value>) {
    if let Some(seeded) = door_seed(row) {
        turns.splice(0..0, seeded);
    }
}

/// A door's or an import's turns; a fork or a branch shows its seed itself, from `seed`.
fn door_seed(row: &Model) -> Option<Vec<Value>> {
    if row.forked_from_share.is_some() || row.branched_from.is_some() {
        return None;
    }
    super::shares::stored_seed(row)
}

/// Votes and imported turns are content of the chat: they go when it is deleted.
async fn forget_content(org_id: &str, session_ids: &[String]) {
    // Retention removes what is left once the chat rows go.
    if let Err(e) = ai_chat_feedback::delete_for_sessions(org_id, session_ids).await {
        log::warn!("[AI-CHAT] cannot delete the feedback of deleted chats in {org_id}: {e}");
    }
    if let Err(e) = ai_chat_sessions::forget_imports(org_id, session_ids).await {
        log::warn!("[AI-CHAT] cannot delete the imports of deleted chats in {org_id}: {e}");
    }
}

/// Imports one chat into `response`: a new chat (`true`), a skipped repeat, or a failure code.
async fn import_one(
    org_id: &str,
    (owner, user_email): (&str, &str),
    mut chat: ImportChat,
    response: &mut ImportResponse,
) -> bool {
    let prepared = match prepare_import(&mut chat) {
        Ok(prepared) => prepared,
        Err(code) => {
            response.failed.push(ImportFailure {
                client_id: chat.client_id,
                code: code.to_string(),
            });
            return false;
        }
    };
    let session_id = uuid::Uuid::now_v7().to_string();
    let title = imported_title(&chat.title, &prepared);
    let search_text = imported_search_text(&prepared);
    let turn_texts = imported_turn_texts(&prepared);
    let new = NewImport {
        org_id,
        session_id: &session_id,
        user_id: owner,
        user_email,
        agent_type: imported_agent_type(&chat.origin),
        title: &title,
        pinned: chat.pinned,
        search_text: &search_text,
        turn_texts: &turn_texts,
        client_id: &chat.client_id,
    };
    let now = config::utils::time::now_micros();
    let result = ai_chat_sessions::import_chat(&new, &prepared, now).await;
    let client_id = chat.client_id;
    match result {
        Ok(Imported::Created(session_id)) => {
            response.imported.push(ImportedChat {
                client_id,
                session_id,
            });
            true
        }
        Ok(Imported::Existing(_)) => {
            response.skipped.push(client_id);
            false
        }
        Err(e) => {
            log::error!("[AI-CHAT] cannot import a chat into {org_id}/{owner}: {e}");
            response.failed.push(ImportFailure {
                client_id,
                code: IMPORT_UNAVAILABLE.to_string(),
            });
            false
        }
    }
}

/// The turns to store for an imported chat, taken out of it, or the failure code for it.
fn prepare_import(chat: &mut ImportChat) -> Result<Value, &'static str> {
    if chat.turns.is_empty() || chat.turns.len() > IMPORT_MAX_TURNS {
        return Err(IMPORT_INVALID);
    }
    let turns = std::mem::take(&mut chat.turns)
        .into_iter()
        .map(imported_turn)
        .collect::<Option<Vec<Value>>>()
        .ok_or(IMPORT_INVALID)?;
    Ok(Value::Array(turns))
}

/// A recorded turn reduced to the stored-turn keys and bounded; `None` when it is malformed.
pub(super) fn imported_turn(turn: Value) -> Option<Value> {
    let Value::Object(source) = turn else {
        return None;
    };
    let mut kept: serde_json::Map<String, Value> = source
        .into_iter()
        .filter(|(key, _)| IMPORTED_TURN_KEYS.contains(&key.as_str()))
        .collect();
    let frames = kept.get("frames").and_then(Value::as_array)?;
    let typed = |f: &Value| f.get("type").is_some_and(Value::is_string);
    if frames.len() > IMPORT_MAX_FRAMES || !frames.iter().all(typed) {
        return None;
    }
    let status = match kept.get("status") {
        None | Some(Value::Null) => TURN_COMPLETED,
        Some(Value::String(s)) if s.as_str() == TURN_RUNNING => TURN_INTERRUPTED,
        Some(Value::String(s)) => IMPORTED_STATUSES.into_iter().find(|k| *k == s.as_str())?,
        Some(_) => return None,
    };
    kept.insert("status".into(), status.into());
    for key in ["turn_id", "error_code"] {
        let short = kept
            .get(key)
            .and_then(Value::as_str)
            .is_some_and(|v| v.chars().count() <= IMPORT_MAX_ID_CHARS);
        if !short {
            kept.remove(key);
        }
    }
    match kept.get("error") {
        Some(Value::String(e)) => {
            let bounded: String = e.chars().take(IMPORT_MAX_ERROR_CHARS).collect();
            kept.insert("error".into(), bounded.into());
        }
        Some(Value::Null) | None => {}
        Some(_) => {
            kept.remove("error");
        }
    }
    if !kept.get("created").is_none_or(Value::is_number) {
        kept.remove("created");
    }
    imported_user(&mut kept)?;
    Some(Value::Object(kept))
}

/// Keeps the user's text and only inline images; `None` when `user` is not an object.
fn imported_user(turn: &mut serde_json::Map<String, Value>) -> Option<()> {
    let Some(user) = turn.get_mut("user") else {
        return Some(());
    };
    let user = user.as_object_mut()?;
    if !user.get("text").is_none_or(Value::is_string) {
        user.remove("text");
    }
    if let Some(images) = user.get_mut("images") {
        let inline = |image: &Value| {
            image["url"]
                .as_str()
                .is_some_and(|url| url.starts_with("data:image/"))
        };
        match images {
            Value::Array(list) => list.retain(inline),
            _ => *images = Value::Array(Vec::new()),
        }
    }
    Some(())
}

/// The `client_id` of a chat too large or malformed to read whole, when it has one.
fn raw_client_id(text: &str) -> String {
    #[derive(Deserialize)]
    struct Named {
        #[serde(default)]
        client_id: Option<Value>,
    }
    serde_json::from_str::<Named>(text)
        .ok()
        .and_then(|n| n.client_id)
        .and_then(|v| {
            v.as_str()
                .map(|s| s.trim().chars().take(MAX_CLIENT_ID_CHARS).collect())
        })
        .unwrap_or_default()
}

/// The chat's own title, else its first prompt's first line.
pub(super) fn imported_title(title: &str, turns: &Value) -> String {
    let title = title.trim();
    if !title.is_empty() {
        return title.chars().take(MAX_TITLE_CHARS).collect();
    }
    turns
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|t| t["user"]["text"].as_str())
        .find_map(prompt_title)
        .unwrap_or_else(|| "Imported chat".to_string())
}

/// What `q` searches in an imported chat: its typed prompts, attachment blocks left out.
fn imported_search_text(turns: &Value) -> String {
    turns
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|t| t["user"]["text"].as_str())
        .map(|text| openobserve_core::ai_chat::projection::split_attachment_blocks(text).0)
        .collect::<Vec<_>>()
        .join("\n")
}

/// Each imported turn's steers and answer, as search reads a finished turn's.
fn imported_turn_texts(turns: &Value) -> Vec<String> {
    turns
        .as_array()
        .into_iter()
        .flatten()
        .map(|turn| openobserve_core::ai_chat::projection::search_text(std::slice::from_ref(turn)))
        .collect()
}

/// `home` when the chat's first turn was asked from the Home launcher (its stored
/// `user.entry_kind`).
fn chat_origin(turns: &[Value]) -> Option<String> {
    let entry = turns.first()?["user"]["entry_kind"].as_str()?;
    (entry == ENTRY_HOME_LAUNCHER).then(|| ORIGIN_HOME.to_string())
}

/// An incident chat ran the RCA agent; every other origin is the default assistant.
fn imported_agent_type(origin: &str) -> &'static str {
    if origin == ORIGIN_INCIDENT {
        o2_enterprise::enterprise::ai::client::RCA_AGENT_TYPE
    } else {
        o2_enterprise::enterprise::ai::client::DEFAULT_AGENT_TYPE
    }
}

fn encode_cursor(row: &Model) -> String {
    format!("{}_{}", row.updated_at, row.session_id)
}

fn decode_cursor(cursor: &str) -> Option<ListCursor> {
    let (updated_at, session_id) = cursor.split_once('_')?;
    Some(ListCursor {
        updated_at: updated_at.parse().ok()?,
        session_id: session_id.to_string(),
    })
    .filter(|c| is_uuid(&c.session_id))
}

/// Best effort; copies not confirmed gone are retried by the retention sweep until they are.
async fn purge_replicas(org_id: String, session_ids: Vec<String>, caller: AiCaller) {
    use futures::StreamExt;

    let Some(client) = get_agent_client() else {
        return;
    };
    futures::stream::iter(session_ids)
        .for_each_concurrent(4, |session_id| {
            let (client, org_id, caller) = (client.clone(), org_id.clone(), caller.clone());
            async move {
                match client
                    .delete_session_everywhere(&session_id, &org_id, &caller)
                    .await
                {
                    Ok(()) => {
                        let now = config::utils::time::now_micros();
                        if let Err(e) =
                            ai_chat_sessions::mark_replica_purged(&org_id, &session_id, now).await
                        {
                            log::warn!("[AI-CHAT] cannot record purge of {session_id}: {e}");
                        }
                    }
                    Err(e) => log::warn!(
                        "[AI-CHAT] cached copy of deleted chat {session_id} not removed: {e:#}"
                    ),
                }
            }
        })
        .await;
}

async fn turn_records(row: &Model) -> Vec<TurnRecord> {
    match ai_chat_turns::list_for_session(&row.org_id, &row.session_id).await {
        Ok(records) => records,
        Err(e) => {
            // Statuses are an annotation: the history itself still reads.
            log::error!(
                "[AI-CHAT] cannot read the turn records of {}/{}: {e}",
                row.org_id,
                row.session_id
            );
            Vec::new()
        }
    }
}

/// Every committed event of a chat; a chat that cannot be read whole is a 503, never partial.
async fn load_events(row: &Model) -> Result<Vec<DurableEvent>, Response> {
    match openobserve_core::ai_chat::read_committed_events(row, NO_SEQ).await {
        Ok(events) => Ok(events),
        // Logged and counted by the reader.
        Err(_) => Err(history_unreadable().into_response()),
    }
}

/// The cluster-keyed MAC that ties a login id to one cookie's session and refresh token.
fn login_mac(login: &str, session_id: &str, refresh_token: &str) -> String {
    registry::login_binding_mac(&format!("ai-login\n{login}\n{session_id}\n{refresh_token}"))
}

/// The org's toolset names now, which a stored call shows as `toolset · tool`.
async fn org_toolset_names(org_id: &str) -> ToolsetNames {
    openobserve_core::ai_chat::rca_ledger::org_tool_classes(org_id)
        .await
        .names()
        .clone()
}

fn project_turns(events: &[DurableEvent], session_id: &str, toolsets: &ToolsetNames) -> Vec<Value> {
    let mut projected =
        openobserve_core::ai_chat::projection::project(events, session_id, toolsets);
    match projected.get_mut("turns").map(Value::take) {
        Some(Value::Array(turns)) => turns,
        _ => Vec::new(),
    }
}

/// Each listed chat's turn state, read in one query or search per kind for the whole page.
async fn list_markers(
    org_id: &str,
    user_email: &str,
    rows: &[Model],
    running_since: i64,
) -> ListMarkers {
    let session_ids: Vec<String> = rows.iter().map(|r| r.session_id.clone()).collect();
    let keys: Vec<(String, String)> = rows
        .iter()
        .filter_map(|r| Some((r.session_id.clone(), r.last_turn_id.clone()?)))
        .collect();
    // Markers annotate the list; an unreadable marker leaves it unset instead of failing the list.
    let newest = ai_chat_turns::get_many(org_id, &keys)
        .await
        .unwrap_or_else(|e| {
            log::warn!("[AI-CHAT] cannot read the newest turns of {org_id}: {e}");
            Vec::new()
        });
    let (running, pending) = tokio::join!(
        ai_chat_turns::running_for_sessions(org_id, &session_ids, running_since),
        list_pending(org_id, user_email, rows, &newest),
    );
    let seen = rows
        .iter()
        .filter_map(|r| Some((r.session_id.clone(), r.seen_turn_id.clone()?)))
        .collect();
    let running = running
        .unwrap_or_else(|e| {
            log::error!("[AI-CHAT] cannot read the running turns of {org_id}: {e}");
            Vec::new()
        })
        .into_iter()
        .map(|r| (r.session_id.clone(), r))
        .collect();
    let pending = pending.unwrap_or_else(|e| {
        log::warn!("[AI-CHAT] cannot read the pending approvals of {org_id}: {e}");
        HashMap::new()
    });
    let newest = newest
        .into_iter()
        .map(|r| (r.session_id.clone(), r))
        .collect();
    ListMarkers {
        running,
        pending,
        newest,
        seen,
    }
}

/// The pending approvals of listed chats, searched from their newest turns' starts on.
async fn list_pending(
    org_id: &str,
    user_email: &str,
    rows: &[Model],
    newest: &[TurnRecord],
) -> Result<HashMap<String, String>, openobserve_core::ai_chat::ReadError> {
    let now = config::utils::time::now_micros();
    let chats = confirmation_chats(rows, newest, now);
    let (requests, cards) = tokio::join!(
        openobserve_core::ai_chat::pending_confirmations(org_id, &chats),
        ai_approvals::list_waiting(org_id, now),
    );
    let cards = cards.unwrap_or_else(|e| {
        log::warn!("[AI-CHAT] cannot read the waiting approvals of {org_id}: {e}");
        Vec::new()
    });
    Ok(merge_pending(&requests?, newest, &cards, user_email, now))
}

/// The listed chats whose newest turn is recent enough to search for a confirmation request.
fn confirmation_chats<'a>(
    rows: &'a [Model],
    newest: &'a [TurnRecord],
    now: i64,
) -> Vec<(&'a Model, &'a str, i64)> {
    newest
        .iter()
        .filter(|turn| recent_turn(turn, now))
        .filter_map(|turn| {
            let row = rows.iter().find(|r| r.session_id == turn.session_id)?;
            Some((row, turn.turn_id.as_str(), turn.started_at))
        })
        .collect()
}

/// The call (or card) each chat waits on: an unanswered request first, else a waiting card.
fn merge_pending(
    requests: &HashMap<String, Vec<(String, DeleteRequest)>>,
    newest: &[TurnRecord],
    cards: &[ai_approvals::Model],
    user_email: &str,
    now: i64,
) -> HashMap<String, String> {
    let mut pending: HashMap<String, String> = requests
        .iter()
        .filter_map(|(session_id, requests)| {
            let newest = newest.iter().find(|r| &r.session_id == session_id);
            let call = waiting_call(requests, &answers_of(newest), now)?;
            Some((session_id.clone(), call))
        })
        .collect();
    for (session_id, id) in waiting_cards(cards, user_email, now) {
        pending.entry(session_id).or_insert(id);
    }
    pending
}

/// A list page read in one snapshot; 304 when `if_none_match` still names the caller's copy.
async fn list_consistent(
    page: &ListQuery<'_>,
    min_v: Option<i64>,
    in_progress: bool,
    validates: bool,
    if_none_match: Option<&str>,
) -> Response {
    let (clients, owned) = if in_progress {
        owned_client_ids(page.org_id, page.owner).await
    } else {
        (HashMap::new(), true)
    };
    if let Some(tag) = if_none_match.filter(|_| owned) {
        match current_version(page.org_id, page.owner, min_v).await {
            Ok((version, primary)) => {
                let etag = list_etag(page.owner, version, Some(&clients), validates);
                if etag_matches(tag, &etag) {
                    count_list_read("304", primary);
                    return (StatusCode::NOT_MODIFIED, conditional_headers(&etag)).into_response();
                }
            }
            Err(e) => log::warn!(
                "[AI-CHAT] cannot read the list version of {}: {e}",
                page.org_id
            ),
        }
    }
    let read = match consistent_read(page, min_v).await {
        Ok((read, primary)) => {
            if in_progress {
                count_list_read("200", primary);
            }
            read
        }
        Err(e) => {
            log::error!(
                "[AI-CHAT] cannot list chats of {}/{}: {e}",
                page.org_id,
                page.owner
            );
            return error::history_unavailable("Chat history is unavailable; please retry");
        }
    };
    let chats = confirmation_chats(&read.rows, &read.newest, page.now);
    let searched = openobserve_core::ai_chat::pending_confirmations_seen(page.org_id, &chats).await;
    // The search runs outside the snapshot: a failed or lagging one must not carry the version.
    let (requests, complete) = match searched {
        Ok((requests, seen)) => {
            let complete = !search_lags(&chats, &read.asked, &seen);
            (requests, complete)
        }
        Err(e) => {
            log::warn!(
                "[AI-CHAT] cannot read the pending approvals of {}: {e}",
                page.org_id
            );
            (HashMap::new(), false)
        }
    };
    let valid_for_ms = in_progress.then(|| list_valid_for_ms(page, &read, &requests));
    let markers = ListMarkers {
        pending: merge_pending(
            &requests,
            &read.newest,
            &read.cards,
            page.user_email,
            page.now,
        ),
        running: by_session(read.running),
        newest: by_session(read.newest),
        seen: read.seen,
    };
    let etag = list_etag(
        page.owner,
        read.version,
        in_progress.then_some(&clients),
        validates,
    );
    let times = (page.now, page.running_since);
    let body = ChatListResponse {
        chats: summaries(read.rows, &markers, &clients, times, in_progress),
        next_cursor: read.next_cursor,
        valid_for_ms,
    };
    // An unbumped write can move a chat across the active list's pages, so only one page caches.
    let whole = !in_progress || body.next_cursor.is_none();
    if complete && owned && whole {
        return (StatusCode::OK, conditional_headers(&etag), Json(body)).into_response();
    }
    let no_store = [(header::CACHE_CONTROL, "no-store".to_string())];
    (StatusCode::OK, no_store, Json(body)).into_response()
}

/// The tab running each of the owner's chats; `false` when the registry or ownership was unread.
async fn owned_client_ids(org_id: &str, owner: &str) -> (HashMap<String, String>, bool) {
    let (mut clients, complete) = registry::active_client_ids(org_id, owner).await;
    if clients.is_empty() {
        return (clients, complete);
    }
    let ids: Vec<String> = clients.keys().cloned().collect();
    match ai_chat_sessions::get_many(org_id, &ids).await {
        Ok(rows) => {
            let mine: HashSet<String> = rows
                .into_iter()
                .filter(|row| row.user_id == owner)
                .map(|row| row.session_id)
                .collect();
            clients.retain(|session_id, _| mine.contains(session_id));
            (clients, complete)
        }
        Err(e) => {
            log::warn!("[AI-CHAT] cannot read the owners of running chats of {org_id}: {e}");
            clients.clear();
            (clients, false)
        }
    }
}

/// Whether the search missed any confirmation that the snapshot's marks say the newest turn asked.
// Each seq on its own: the search can return a later batch's row before an earlier one's.
fn search_lags(
    chats: &[(&Model, &str, i64)],
    asked: &HashMap<String, Vec<(i64, i64)>>,
    seen: &HashMap<String, HashSet<i64>>,
) -> bool {
    chats.iter().any(|(row, _, started_at)| {
        let returned = seen.get(&row.session_id);
        asked
            .get(&row.session_id)
            .into_iter()
            .flatten()
            .filter(|(created_at, seq)| created_at >= started_at && *seq <= row.last_committed_seq)
            .any(|(_, seq)| returned.is_none_or(|seqs| !seqs.contains(seq)))
    })
}

fn by_session(records: Vec<TurnRecord>) -> HashMap<String, TurnRecord> {
    records
        .into_iter()
        .map(|r| (r.session_id.clone(), r))
        .collect()
}

/// Each row with its markers; with `in_progress`, only the chats in progress.
fn summaries(
    rows: Vec<Model>,
    markers: &ListMarkers,
    clients: &HashMap<String, String>,
    (now, running_since): (i64, i64),
    in_progress: bool,
) -> Vec<ChatSummary> {
    rows.into_iter()
        .map(|row| {
            let session_id = row.session_id.clone();
            let last = markers.newest.get(&session_id);
            let seen = last.is_some_and(|last| markers.seen_by_caller(last, now));
            let mut chat = ChatSummary::from(row)
                .with_markers(
                    markers.running.get(&session_id),
                    markers.pending.get(&session_id),
                )
                .with_last_turn(last, seen, running_since);
            if chat.active_turn {
                chat.active_turn_client_id = clients.get(&session_id).cloned();
            }
            chat
        })
        .filter(|chat| !in_progress || chat.in_progress())
        .collect()
}

/// Reads the replica, and the primary instead when the replica is behind `min_v`; `true` when
/// the primary answered.
async fn consistent_read(
    page: &ListQuery<'_>,
    min_v: Option<i64>,
) -> Result<(ListRead, bool), infra::errors::Error> {
    let primary = || async {
        let read = read_snapshot(get_orm_client_rw().await, page).await?;
        Ok::<_, infra::errors::Error>((read, true))
    };
    let read = match read_snapshot(get_orm_client_ro().await, page).await {
        Ok(read) => read,
        // A replica that has yet to replay a migration still leaves the primary to answer.
        Err(e) => {
            log::warn!("[AI-CHAT] replica list read of {} failed: {e}", page.org_id);
            return primary().await;
        }
    };
    if min_v.is_some_and(|min_v| read.version < min_v) {
        return primary().await;
    }
    Ok((read, false))
}

/// The version first, then the page and its markers, all in one read-only snapshot.
async fn read_snapshot<C: ConnectionTrait + TransactionTrait>(
    conn: &C,
    page: &ListQuery<'_>,
) -> Result<ListRead, infra::errors::Error> {
    let db_err = |e: sea_orm::DbErr| infra::errors::Error::Message(e.to_string());
    // SQLite ignores both settings and warns on every call; its one writer serializes anyway.
    let txn = if conn.get_database_backend() == DbBackend::Sqlite {
        conn.begin().await
    } else {
        conn.begin_with_config(
            Some(IsolationLevel::RepeatableRead),
            Some(AccessMode::ReadOnly),
        )
        .await
    }
    .map_err(db_err)?;
    let org_id = page.org_id;
    let version = ai_chat_user_versions::get_with(&txn, org_id, page.owner).await?;
    let mut rows = ai_chat_sessions::list_for_user_with(
        &txn,
        (org_id, page.owner),
        (page.cursor, page.limit + 1),
        page.filter,
        page.running_since,
    )
    .await?;
    let next_cursor = if rows.len() as u64 > page.limit {
        rows.truncate(page.limit as usize);
        rows.last().map(encode_cursor)
    } else {
        None
    };
    let session_ids: Vec<String> = rows.iter().map(|r| r.session_id.clone()).collect();
    let keys: Vec<(String, String)> = rows
        .iter()
        .filter_map(|r| Some((r.session_id.clone(), r.last_turn_id.clone()?)))
        .collect();
    let newest = ai_chat_turns::get_many_with(&txn, org_id, &keys).await?;
    let running =
        ai_chat_turns::running_for_sessions_with(&txn, org_id, &session_ids, page.running_since)
            .await?;
    let cards = ai_approvals::list_waiting_with(&txn, org_id, page.now).await?;
    let seen = rows
        .iter()
        .filter_map(|r| Some((r.session_id.clone(), r.seen_turn_id.clone()?)))
        .collect();
    let asked = ai_turn_marks::asked_per_session_with(
        &txn,
        (org_id, page.user_email),
        &session_ids,
        page.now,
    )
    .await?;
    txn.commit().await.map_err(db_err)?;
    Ok(ListRead {
        version,
        rows,
        next_cursor,
        newest,
        running,
        cards,
        seen,
        asked,
    })
}

/// The caller's list version for a 304; from the primary when the replica is behind `min_v`.
async fn current_version(
    org_id: &str,
    owner: &str,
    min_v: Option<i64>,
) -> Result<(i64, bool), infra::errors::Error> {
    let primary = || async {
        let version =
            ai_chat_user_versions::get_with(get_orm_client_rw().await, org_id, owner).await?;
        Ok::<_, infra::errors::Error>((version, true))
    };
    let version =
        match ai_chat_user_versions::get_with(get_orm_client_ro().await, org_id, owner).await {
            Ok(version) => version,
            Err(_) => return primary().await,
        };
    if min_v.is_some_and(|min_v| version < min_v) {
        return primary().await;
    }
    Ok((version, false))
}

fn count_list_read(result: &str, primary: bool) {
    let primary = if primary { "true" } else { "false" };
    config::metrics::AI_CHATS_LIST_REQUESTS_TOTAL
        .with_label_values(&[result, primary])
        .inc();
}

/// The version, plus on the active list the caller and their running chats' tabs, which no
/// version covers; `-n` marks a tag that must never validate, e.g. one issued behind the gate.
fn list_etag(
    owner: &str,
    version: i64,
    clients: Option<&HashMap<String, String>>,
    validates: bool,
) -> String {
    let Some(clients) = clients else {
        return format!("W/\"v{version}\"");
    };
    let mut pairs: Vec<String> = clients
        .iter()
        .map(|(session_id, client_id)| format!("{session_id}={client_id}"))
        .collect();
    pairs.sort_unstable();
    let digest = infra::idempotency::canonical_sha256(&serde_json::json!([owner, pairs]));
    let never = if validates { "" } else { "-n" };
    format!("W/\"v{version}-o{}{never}\"", &digest[..16])
}

/// Weak comparison (RFC 9110 13.1.2) of `etag` against every tag the header lists.
fn etag_matches(if_none_match: &str, etag: &str) -> bool {
    let opaque = |tag: &str| tag.strip_prefix("W/").unwrap_or(tag).to_string();
    let wanted = opaque(etag);
    let mut rest = if_none_match.trim();
    if rest == "*" {
        return true;
    }
    while !rest.is_empty() {
        let tag = rest.strip_prefix("W/").unwrap_or(rest);
        let Some(body) = tag.strip_prefix('"') else {
            return false;
        };
        let Some(end) = body.find('"') else {
            return false;
        };
        if format!("\"{}\"", &body[..end]) == wanted {
            return true;
        }
        rest = body[end + 1..].trim_start_matches([' ', '\t', ',']);
    }
    false
}

fn conditional_headers(etag: &str) -> [(header::HeaderName, String); 2] {
    [
        (header::ETAG, etag.to_string()),
        (header::CACHE_CONTROL, "no-store".to_string()),
    ]
}

/// Only the plain first page of the active list may answer 304; anything else changes its body.
fn conditional_shape(params: &ListParams, raw_query: Option<&str>) -> bool {
    let plain = raw_query
        .unwrap_or_default()
        .split('&')
        .filter(|pair| !pair.is_empty())
        .all(|pair| {
            let key = pair.split('=').next().unwrap_or_default();
            matches!(key, "state" | "limit" | "min_v" | "lr")
        });
    plain && params.cursor.is_none() && params.limit.is_none_or(|limit| limit == MAX_PAGE)
}

/// Whether a 304 may stand for the list: an older build writes no version bump.
pub(super) async fn conditional_reads_allowed(now: i64) -> bool {
    #[cfg(test)]
    if FORCE_BUILD_GATE.load(std::sync::atomic::Ordering::Relaxed) {
        return true;
    }
    let open = infra::cluster::all_online_nodes_run_this_build().await;
    let mut since = BUILD_GATE_OPEN_SINCE
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    gate_step(&mut since, open, now, build_gate_grace_micros())
}

/// Open once the gate has held for `grace`: an old node leaves the online list before it drains.
fn gate_step(since: &mut Option<i64>, open: bool, now: i64, grace: i64) -> bool {
    if !open {
        *since = None;
        return false;
    }
    now - *since.get_or_insert(now) >= grace
}

fn build_gate_grace_micros() -> i64 {
    let drain = config::get_config().limit.http_shutdown_timeout.max(1) as i64;
    (2 * drain + 60).max(600) * MICROS_PER_SEC
}

/// Milliseconds until the earliest row, marker or card on the page can flip by time alone.
fn list_valid_for_ms(
    page: &ListQuery<'_>,
    read: &ListRead,
    requests: &HashMap<String, Vec<(String, DeleteRequest)>>,
) -> i64 {
    let now = page.now;
    let window = page.filter.updated_since.map(|since| now - since);
    let running_window = now - page.running_since;
    let rows = read
        .rows
        .iter()
        .filter_map(|row| Some(row.updated_at + window?));
    let running = read.running.iter().map(|r| r.started_at + running_window);
    let newest = read.newest.iter().flat_map(|r| {
        [
            r.started_at + PENDING_APPROVAL_MAX_AGE,
            r.ended_at.unwrap_or(r.started_at) + PENDING_APPROVAL_MAX_AGE,
        ]
    });
    let cards = read
        .cards
        .iter()
        .filter(|c| c.user_email == page.user_email)
        .map(|c| c.expires_at);
    let asked = requests
        .values()
        .flatten()
        .filter_map(|(_, request)| request.expires_at)
        .map(|ms| ms * MICROS_PER_MS);
    rows.chain(running)
        .chain(newest)
        .chain(cards)
        .chain(asked)
        .filter(|at| *at > now)
        .min()
        .map_or(MAX_VALID_FOR_MS, |at| {
            ((at - now) / MICROS_PER_MS).min(MAX_VALID_FOR_MS)
        })
}

/// The call (maybe empty) of the newest request `now` can still answer and no answer covers.
/// An answer naming a request covers only it; one naming none covers every request before it.
fn waiting_call(
    requests: &[(String, DeleteRequest)],
    answers: &[(Option<String>, i64)],
    now: i64,
) -> Option<String> {
    let named = |id: &str| requests.iter().any(|(key, _)| key == id);
    let covered = |key: &str, request: &DeleteRequest| {
        answers.iter().any(|(id, at)| match id.as_deref() {
            Some(id) if named(id) => id == key,
            _ => request.asked_at.is_none_or(|asked| asked <= *at),
        })
    };
    requests
        .iter()
        .rev()
        .filter(|(_, request)| request.live(now / 1000))
        .find(|(key, request)| !covered(key.as_str(), request))
        .map(|(_, request)| request.call.clone())
}

/// The `(id, at ms)` of each confirmation answered in the newest turn.
fn answers_of(newest: Option<&TurnRecord>) -> Vec<(Option<String>, i64)> {
    newest
        .map(ai_chat_turns::decisions_of)
        .unwrap_or_default()
        .iter()
        .map(|d| {
            let id = d["id"].as_str().map(str::to_string);
            (id, d["at"].as_i64().unwrap_or(i64::MAX))
        })
        .collect()
}

/// How many confirmations were answered in this chat since its newest turn started.
/// A decision on the turn counts too: `/confirm` records it even when its card was never stored.
fn answers_in_newest(cards: &[ai_approvals::Model], newest: Option<&TurnRecord>) -> usize {
    let Some(newest) = newest else {
        return 0;
    };
    let decided = cards
        .iter()
        .filter(|card| card.decided_at.is_some_and(|at| at >= newest.started_at))
        .count();
    decided + ai_chat_turns::decisions_of(newest).len()
}

/// The newest turn's delete requests by key, oldest first: one per call id, or per event without.
fn requests_in(
    events: &[DurableEvent],
    newest: Option<&TurnRecord>,
) -> Vec<(String, DeleteRequest)> {
    let Some(start) = newest.and_then(|r| r.start_seq) else {
        return Vec::new();
    };
    let end = newest.and_then(|r| r.end_seq).unwrap_or(i64::MAX);
    let mut requests: Vec<(String, DeleteRequest)> = Vec::new();
    for e in events.iter().filter(|e| (start..=end).contains(&e.seq)) {
        for request in delete_confirmation_requests(&e.event_type, &e.data) {
            let key = if request.call.is_empty() {
                format!("#{}", e.seq)
            } else {
                request.call.clone()
            };
            requests.retain(|(k, _)| *k != key);
            requests.push((key, request));
        }
    }
    requests
}

/// A current copy's pending flag: its own, until the newest turn ages out of the window.
fn still_pending(known: bool, newest: Option<&TurnRecord>, now: i64) -> bool {
    known && newest.is_some_and(|r| recent_turn(r, now))
}

/// Whether a newest turn is young enough for its confirmation request to be reported.
fn recent_turn(record: &TurnRecord, now: i64) -> bool {
    record.started_at >= now - PENDING_APPROVAL_MAX_AGE
}

/// The oldest undecided, unexpired card `user_email` raised in each chat, by session.
fn waiting_cards(
    cards: &[ai_approvals::Model],
    user_email: &str,
    now: i64,
) -> HashMap<String, String> {
    let mut waiting = HashMap::new();
    let mut open: Vec<&ai_approvals::Model> = cards
        .iter()
        .filter(|c| c.user_email == user_email)
        .filter(|c| c.status == ai_approvals::STATUS_PENDING && c.expires_at > now)
        .collect();
    open.sort_by_key(|c| c.created_at);
    for card in open {
        waiting
            .entry(card.session_id.clone())
            .or_insert_with(|| card.id.clone());
    }
    waiting
}

/// Merges turn records into projected turns (K2) and cuts them as `cut` says (K3).
fn build_history(
    projected: Vec<Value>,
    records: &[TurnRecord],
    running_since: i64,
    cut: Cut,
) -> History {
    let admitted = |r: &TurnRecord| cut.admitted_by.is_none_or(|at| r.started_at <= at);
    let changed = |r: &TurnRecord| {
        cut.changed_since
            .is_some_and(|since| r.started_at.max(r.ended_at.unwrap_or(0)) > since)
    };
    let mut synthetic = records
        .iter()
        .filter(|r| r.status == TURN_FAILED && r.end_seq.is_none() && admitted(r))
        .filter(|r| {
            let start = r.start_seq.unwrap_or(NO_SEQ + 1);
            start <= cut.cutoff + 1 && (cut.known_seq.is_none_or(|n| start > n) || changed(r))
        })
        .peekable();
    let mut turns = Vec::with_capacity(projected.len());
    for mut turn in projected {
        let first_seq = turn.get("first_seq").and_then(Value::as_i64);
        let last_seq = turn.get("last_seq").and_then(Value::as_i64);
        let record = first_seq.and_then(|seq| covering_record(records, seq));
        if let Some(record) = record {
            while let Some(failed) = synthetic.next_if(|s| s.started_at < record.started_at) {
                turns.push(failed_turn(failed, cut.chat_agent));
            }
            attach_record(&mut turn, record, running_since, &cut);
        }
        let newer = cut
            .known_seq
            .is_none_or(|n| last_seq.is_none_or(|last| last > n));
        if newer || record.is_some_and(changed) {
            turns.push(turn);
        }
    }
    turns.extend(synthetic.map(|failed| failed_turn(failed, cut.chat_agent)));
    let has_more = cut.limit.is_some_and(|limit| turns.len() > limit);
    if let Some(limit) = cut.limit.filter(|_| has_more) {
        turns.drain(..turns.len() - limit);
    }
    History {
        turns,
        partial_from_seq: cut.known_seq,
        has_more,
    }
}

/// A turn that never finished covers every seq up to the next recorded turn.
fn covering_record(records: &[TurnRecord], first_seq: i64) -> Option<&TurnRecord> {
    records
        .iter()
        .enumerate()
        .filter_map(|(i, r)| {
            let start = r.start_seq?;
            let end = match r.end_seq {
                Some(end) => end,
                None if r.status == TURN_RUNNING || r.status == TURN_INTERRUPTED => records
                    [i + 1..]
                    .iter()
                    .find_map(|next| next.start_seq)
                    .map_or(i64::MAX, |next| next - 1),
                None => return None,
            };
            (start..=end).contains(&first_seq).then_some(r)
        })
        .max_by_key(|r| (r.start_seq, r.started_at))
}

/// Labels a projected turn with its record; its frames end as the live stream of that outcome did.
fn attach_record(turn: &mut Value, record: &TurnRecord, running_since: i64, cut: &Cut<'_>) {
    let decided_by = cut.admitted_by;
    // A snapshot shows the answers given by its time (micros), not ones given since (ms).
    let decisions: Vec<Value> = ai_chat_turns::decisions_of(record)
        .into_iter()
        .filter(|d| decided_by.is_none_or(|by| d["at"].as_i64().is_some_and(|ms| ms * 1000 <= by)))
        .collect();
    openobserve_core::ai_chat::projection::attach_decisions(turn, &decisions);
    let agent = record.agent_type.as_deref().or(cut.chat_agent);
    if record.status == TURN_COMPLETED && agent == Some(GENERATE_QUERY_AGENT_TYPE) {
        openobserve_core::ai_chat::projection::attach_query_frame(turn);
    }
    let Some(obj) = turn.as_object_mut() else {
        return;
    };
    let status = turn_status(record, running_since);
    if status == TURN_RUNNING || status == TURN_FAILED {
        end_frames_as(obj, status, record.error_code.as_deref());
    }
    obj.insert("turn_id".into(), record.turn_id.clone().into());
    obj.insert("status".into(), status.into());
    obj.insert("error_code".into(), record.error_code.clone().into());
    insert_agent(obj, record, cut.chat_agent);
}

/// The turn's agent, the chat's when an older node left it unlabelled, and the one it took over.
fn insert_agent(
    turn: &mut serde_json::Map<String, Value>,
    record: &TurnRecord,
    chat_agent: Option<&str>,
) {
    if let Some(agent) = record.agent_type.as_deref().or(chat_agent) {
        turn.insert("agent_type".into(), agent.into());
    }
    if let Some(from) = record.handoff_from.as_deref() {
        turn.insert("handoff_from".into(), from.into());
    }
}

/// What a turn's record says, once a turn past the longest allowed run counts as interrupted.
fn turn_status(record: &TurnRecord, running_since: i64) -> &str {
    if record.status == TURN_RUNNING && !ai_chat_turns::is_running(record, running_since) {
        TURN_INTERRUPTED
    } else {
        record.status.as_str()
    }
}

/// A running turn has no terminal frame yet; a failed one ends with its error, never `complete`.
fn end_frames_as(turn: &mut serde_json::Map<String, Value>, status: &str, code: Option<&str>) {
    let error = turn
        .get("error")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| failed_turn_message(code));
    let Some(Value::Array(frames)) = turn.get_mut("frames") else {
        return;
    };
    if frames
        .last()
        .is_some_and(|f| f.get("type").and_then(Value::as_str) == Some("complete"))
    {
        frames.pop();
    }
    let has_error = frames
        .iter()
        .any(|f| f.get("type").and_then(Value::as_str) == Some("error"));
    if status == TURN_FAILED && !has_error {
        frames.push(error_frame(&error, code));
    }
    if status == TURN_FAILED {
        turn.insert("error".into(), error.into());
    }
}

/// A refused turn's prompt, from its `turn_prompt` event; a read that fails leaves it unsent.
async fn attach_kept_prompts(row: &Model, turns: &mut [Value], records: &[TurnRecord]) {
    let refused = refused_turn_ids(turns);
    let Some(since) = records
        .iter()
        .filter(|r| refused.contains(&r.turn_id.as_str()))
        .map(|r| r.started_at)
        .min()
    else {
        return;
    };
    match openobserve_core::ai_chat::failed_turn_prompts(row, &refused, since).await {
        Ok(prompts) => give_prompts(turns, &prompts),
        Err(e) => log::warn!(
            "[AI-CHAT] cannot read the kept prompts of {}/{}: {e}",
            row.org_id,
            row.session_id
        ),
    }
}

/// The failed turns that stored nothing, so their prompts are only in `turn_prompt` events.
fn refused_turn_ids(turns: &[Value]) -> Vec<&str> {
    turns
        .iter()
        .filter(|t| t.get("status").and_then(Value::as_str) == Some(TURN_FAILED))
        .filter(|t| t.get("user").is_none_or(Value::is_null))
        .filter_map(|t| t.get("turn_id").and_then(Value::as_str))
        .collect()
}

fn give_prompts(turns: &mut [Value], prompts: &HashMap<String, String>) {
    let ids: Vec<String> = refused_turn_ids(turns)
        .into_iter()
        .map(String::from)
        .collect();
    for turn in turns.iter_mut() {
        let Some(id) = turn.get("turn_id").and_then(Value::as_str) else {
            continue;
        };
        if let Some(prompt) = prompts.get(id).filter(|_| ids.iter().any(|i| i == id)) {
            turn["user"] = serde_json::json!({ "text": prompt });
        }
    }
}

/// A failed turn that stored nothing; its prompt, if kept, is attached by [`attach_kept_prompts`].
fn failed_turn(record: &TurnRecord, chat_agent: Option<&str>) -> Value {
    let code = record.error_code.as_deref();
    let error = failed_turn_message(code);
    let mut turn = serde_json::json!({
        "turn_id": record.turn_id,
        "status": TURN_FAILED,
        "error_code": code,
        "frames": [error_frame(&error, code)],
        "error": error,
        "user": null,
    });
    if let Some(turn) = turn.as_object_mut() {
        insert_agent(turn, record, chat_agent);
    }
    turn
}

/// The terminal frame a failed turn's live stream would have ended with; `code` is the stored one.
fn error_frame(error: &str, code: Option<&str>) -> Value {
    let (ledger, action) = code.map_or(
        (AiErrorCode::Unknown, AiErrorAction::None),
        AiErrorCode::live_failure,
    );
    let mut frame = AiErrorEnvelope::new(ledger, error)
        .retryable(action == AiErrorAction::Retry)
        .action(Some(action))
        .body();
    if let Some(obj) = frame.as_object_mut() {
        obj.insert("type".into(), "error".into());
        obj.insert("error_code".into(), code.into());
    }
    frame
}

/// The browser-facing text of a failed turn; provider details never leave the server.
fn failed_turn_message(code: Option<&str>) -> String {
    match code {
        Some(code) => format!("The response failed ({code}). Please try again."),
        None => "The response failed. Please try again.".to_string(),
    }
}

/// Reads the turn's events committed past what the tail holds; a 503 when they cannot be read.
async fn catch_up(tail: &mut TurnTail, record: &mut TurnRecord) -> Result<(), Response> {
    let (org_id, session_id) = (record.org_id.clone(), record.session_id.clone());
    let row = ai_chat_sessions::get(&org_id, &session_id).await;
    // Re-read after the row: a turn still running then owns every seq the row had committed.
    if ended_as(record).is_none() {
        refresh_record(record).await;
        if tail.end_seq.is_none() && ended_as(record).is_some() {
            tail.end_seq = turn_end_seq(record).await;
        }
    }
    tail.decisions = ai_chat_turns::decisions_of(record);
    let row = match row {
        Ok(Some(row)) => row,
        Ok(None) => return Ok(()),
        Err(e) => {
            log::error!("[AI-CHAT] cannot read chat {org_id}/{session_id} for a tail: {e}");
            return Err(error::history_unavailable(
                "Chat history is unavailable; please retry",
            ));
        }
    };
    let upto = tail.end_seq.map_or(row.last_committed_seq, |end| {
        end.min(row.last_committed_seq)
    });
    if upto <= tail.last_seq() {
        return Ok(());
    }
    // A lowered watermark keeps later turns out; the turn's own start bounds the searched time.
    let bounded = Model {
        last_committed_seq: upto,
        first_event_at: row.first_event_at.map(|at| at.max(tail.started_at)),
        ..row
    };
    match openobserve_core::ai_chat::read_committed_events(&bounded, tail.last_seq()).await {
        Ok(events) => {
            tail.push(events);
            Ok(())
        }
        // Logged and counted by the reader.
        Err(_) => Err(history_unreadable().into_response()),
    }
}

/// Sends the turn's frames until it ends: from the owner's feed on its node, else by polling.
async fn follow(
    mut tail: TurnTail,
    mut record: TurnRecord,
    mut feed: Option<TurnFeed>,
    tx: tokio::sync::mpsc::Sender<Bytes>,
    _slot: TailSlot,
) {
    let flush = Duration::from_millis(get_o2_config().ai.chat_persist_flush_interval_ms.max(50));
    let mut poll = flush;
    let start = tokio::time::Instant::now() + TAIL_KEEPALIVE;
    let mut keepalive = tokio::time::interval_at(start, TAIL_KEEPALIVE);
    // Events are projected at most once per flush interval, however fast they commit.
    if !send_all(&tx, replay_messages(&mut tail)).await {
        return;
    }
    let mut next_flush = tokio::time::Instant::now() + flush;
    loop {
        if tail.has_unsent() && tokio::time::Instant::now() >= next_flush {
            if !send_all(&tx, tail.take_messages()).await {
                return;
            }
            next_flush = tokio::time::Instant::now() + flush;
        }
        if let Some(status) = ended_as(&record).map(str::to_string) {
            tail.end_seq = turn_end_seq(&record).await;
            let last = match catch_up(&mut tail, &mut record).await {
                Ok(()) => {
                    let terminal = terminal_frame(&record, &status, tail.last_seq());
                    end_messages(&mut tail, &terminal)
                }
                Err(_) => vec![stream_dropped(&tail.turn_id)],
            };
            send_all(&tx, last).await;
            return;
        }
        let item = tokio::select! {
            item = next_feed(&mut feed) => Some(item),
            _ = tokio::time::sleep(poll), if feed.is_none() => None,
            _ = tokio::time::sleep_until(next_flush), if tail.has_unsent() => continue,
            _ = keepalive.tick() => {
                if tx.send(Bytes::from_static(TAIL_KEEPALIVE_MESSAGE)).await.is_err() {
                    return;
                }
                continue;
            }
        };
        let go_on = match item {
            Some(item) => on_feed(item, &mut tail, &mut feed, &mut record, &tx).await,
            None => {
                let before = tail.last_seq();
                let go_on = on_poll(&mut tail, &mut record, &tx).await;
                poll = next_poll(poll, flush, tail.last_seq() > before);
                go_on
            }
        };
        if !go_on {
            return;
        }
    }
}

/// One item of the owner's feed; `false` once the tail has ended.
async fn on_feed(
    item: FeedRecv,
    tail: &mut TurnTail,
    feed: &mut Option<TurnFeed>,
    record: &mut TurnRecord,
    tx: &tokio::sync::mpsc::Sender<Bytes>,
) -> bool {
    match item {
        FeedRecv::Item(FeedItem::Event(event)) => {
            if !tail.push([event.as_ref().clone()]) && catch_up(tail, record).await.is_err() {
                send_all(tx, vec![stream_dropped(&tail.turn_id)]).await;
                return false;
            }
            true
        }
        // The turn's row is closed before its end frame is published.
        FeedRecv::Item(FeedItem::End(frame)) => {
            let committed = frame.get("last_committed_seq").and_then(Value::as_i64);
            let caught_up = match committed {
                Some(committed) if committed <= tail.last_seq() => Ok(()),
                _ => catch_up(tail, record).await,
            };
            let last = match caught_up {
                Ok(()) => end_messages(tail, &frame),
                Err(_) => vec![stream_dropped(&tail.turn_id)],
            };
            send_all(tx, last).await;
            false
        }
        FeedRecv::Lagged(_) => {
            send_all(tx, vec![stream_dropped(&tail.turn_id)]).await;
            false
        }
        FeedRecv::Closed => {
            *feed = None;
            refresh_record(record).await;
            true
        }
    }
}

/// One poll of storage for a turn running on another node; `false` once the tail has ended.
async fn on_poll(
    tail: &mut TurnTail,
    record: &mut TurnRecord,
    tx: &tokio::sync::mpsc::Sender<Bytes>,
) -> bool {
    // The record is re-read inside, so a turn that ended is read only up to its own end.
    if catch_up(tail, record).await.is_err() {
        send_all(tx, vec![stream_dropped(&tail.turn_id)]).await;
        return false;
    }
    true
}

/// A quiet turn on another node is polled less often, up to `TAIL_POLL_MAX`; progress resets it.
fn next_poll(poll: Duration, flush: Duration, progressed: bool) -> Duration {
    if progressed {
        flush
    } else {
        (poll * 2).clamp(flush, TAIL_POLL_MAX.max(flush))
    }
}

/// The stored replay, then a keepalive: the client's sign that the replay is over.
fn replay_messages(tail: &mut TurnTail) -> Vec<Bytes> {
    let mut messages = tail.take_messages();
    messages.push(Bytes::from_static(TAIL_KEEPALIVE_MESSAGE));
    messages
}

/// What is left to send, then the turn's terminal after its last seq.
fn end_messages(tail: &mut TurnTail, terminal: &Value) -> Vec<Bytes> {
    let mut messages = tail.take_messages();
    messages.push(sse_message(tail.last_seq(), terminal));
    messages
}

async fn next_feed(feed: &mut Option<TurnFeed>) -> FeedRecv {
    match feed {
        Some(feed) => feed.recv().await,
        None => std::future::pending().await,
    }
}

/// Re-reads the turn's record; a failed read keeps the last one, whose age still ends the tail.
async fn refresh_record(record: &mut TurnRecord) {
    match ai_chat_turns::get(&record.org_id, &record.session_id, &record.turn_id).await {
        Ok(Some(fresh)) => *record = fresh,
        Ok(None) => {}
        Err(e) => log::warn!(
            "[AI-CHAT] cannot re-read turn {} of {}/{}: {e}",
            record.turn_id,
            record.org_id,
            record.session_id
        ),
    }
}

/// The turn's last seq: its recorded end, else the seq before the chat's next recorded turn.
async fn turn_end_seq(record: &TurnRecord) -> Option<i64> {
    if record.end_seq.is_some() || ended_as(record).is_none() {
        return record.end_seq;
    }
    // Read before the turn list, so a turn admitted in between is listed, not counted as ours.
    let committed = if record.status == TURN_RUNNING {
        ai_chat_sessions::get(&record.org_id, &record.session_id)
            .await
            .ok()
            .flatten()
            .map(|row| row.last_committed_seq)
    } else {
        None
    };
    let records = match ai_chat_turns::list_for_session(&record.org_id, &record.session_id).await {
        Ok(records) => records,
        Err(e) => {
            log::warn!(
                "[AI-CHAT] cannot bound turn {} of {}/{}: {e}",
                record.turn_id,
                record.org_id,
                record.session_id
            );
            // Unbounded could show the next turn's answer as this one's; nothing is safer.
            return record.start_seq.map(|start| start - 1);
        }
    };
    ended_turn_end(&records, record, committed)
}

/// `false` once the client is gone.
async fn send_all(tx: &tokio::sync::mpsc::Sender<Bytes>, messages: Vec<Bytes>) -> bool {
    for message in messages {
        if tx.send(message).await.is_err() {
            return false;
        }
    }
    true
}

/// The first seq of the turn recorded after `record`, if any.
fn next_turn_start(records: &[TurnRecord], record: &TurnRecord) -> Option<i64> {
    let start = record.start_seq?;
    records
        .iter()
        .filter(|r| r.turn_id != record.turn_id && r.started_at >= record.started_at)
        .filter_map(|r| r.start_seq)
        .filter(|next| *next >= start)
        .min()
}

/// The last seq of an ended turn with no recorded end; `committed` is the chat's watermark now.
fn ended_turn_end(
    records: &[TurnRecord],
    record: &TurnRecord,
    committed: Option<i64>,
) -> Option<i64> {
    if let Some(start) = next_turn_start(records, record) {
        return Some(start - 1);
    }
    // A dead `running` turn commits nothing more, so whatever commits later is the next turn's.
    if record.status == TURN_RUNNING {
        return committed.or(record.start_seq.map(|start| start - 1));
    }
    None
}

/// How the turn ended, if it did; a running record past the longest allowed turn died.
fn ended_as(record: &TurnRecord) -> Option<&str> {
    if record.status != TURN_RUNNING {
        return Some(record.status.as_str());
    }
    let since = running_since(config::utils::time::now_micros());
    (!ai_chat_turns::is_running(record, since)).then_some(TURN_INTERRUPTED)
}

/// The terminal frame of a turn that ended as `status`, rebuilt from its record.
fn terminal_frame(record: &TurnRecord, status: &str, committed: i64) -> Value {
    let code = record.error_code.as_deref();
    let mut frame = match status {
        TURN_COMPLETED => serde_json::json!({"type": "complete", "persisted": true}),
        TURN_CANCELLED if code != Some(SIGNED_OUT) => {
            serde_json::json!({"type": "cancelled", "cancelled": true, "persisted": true})
        }
        _ => {
            let code = code.or((status == TURN_INTERRUPTED).then_some("stream_interrupted"));
            error_frame(&failed_turn_message(code), code)
        }
    };
    if let Some(obj) = frame.as_object_mut() {
        obj.insert("turn_id".into(), record.turn_id.clone().into());
        obj.insert("last_committed_seq".into(), committed.into());
    }
    frame
}

/// A tail that fell behind; it carries no `id`, so the client resumes from what it applied.
fn stream_dropped(turn_id: &str) -> Bytes {
    AiErrorEnvelope::new(
        AiErrorCode::StreamDropped,
        "The answer's stream fell behind; resume it from the last seq",
    )
    .with("turn_id", turn_id)
    .to_sse_frame()
}

/// The frames of the turn these events are; the record's typed terminal is its only end or error.
fn turn_frames(events: &[DurableEvent], session_id: &str, toolsets: &ToolsetNames) -> Vec<Value> {
    project_turns(events, session_id, toolsets)
        .into_iter()
        .filter_map(|turn| match turn {
            Value::Object(mut turn) => turn.remove("frames"),
            _ => None,
        })
        .flat_map(|frames| match frames {
            Value::Array(frames) => frames,
            _ => Vec::new(),
        })
        .filter(|f| {
            !matches!(
                f.get("type").and_then(Value::as_str),
                Some("complete" | "cancelled" | "error")
            )
        })
        .collect()
}

/// The frames that turn `old` into `new`; a text that grew is sent as its new suffix.
fn frames_between(old: &[FrameRun], new: &[FrameRun]) -> Vec<Value> {
    let common = old.iter().zip(new).take_while(|(a, b)| a == b).count();
    let mut rest = new[common..].to_vec();
    if let (Some(FrameRun::Text(had)), Some(FrameRun::Text(grown))) =
        (old.get(common), rest.first_mut())
        && grown.starts_with(had.as_str())
    {
        grown.drain(..had.len());
        if grown.is_empty() {
            rest.remove(0);
        }
    }
    rest.into_iter().map(FrameRun::into_frame).collect()
}

fn is_card(frame: &Value) -> bool {
    frame.get("type").and_then(Value::as_str) == Some("confirmation_required")
}

fn frame_runs(frames: Vec<Value>) -> Vec<FrameRun> {
    let mut runs: Vec<FrameRun> = Vec::with_capacity(frames.len());
    for frame in frames {
        let delta = (frame.get("type").and_then(Value::as_str) == Some("message_delta"))
            .then(|| {
                frame
                    .get("content")
                    .and_then(Value::as_str)
                    .map(str::to_string)
            })
            .flatten();
        match (delta, runs.last_mut()) {
            (Some(text), Some(FrameRun::Text(run))) => run.push_str(&text),
            (Some(text), _) => runs.push(FrameRun::Text(text)),
            (None, _) => runs.push(FrameRun::Frame(frame)),
        }
    }
    runs
}

fn sse_message(seq: i64, frame: &Value) -> Bytes {
    Bytes::from(format!("id: {seq}\ndata: {frame}\n\n"))
}

/// An event with no data: per SSE it only moves the last event id, here to a completed seq.
fn seq_boundary(seq: i64) -> Bytes {
    Bytes::from(format!("id: {seq}\n\n"))
}

fn last_event_id(headers: &axum::http::HeaderMap) -> Option<i64> {
    headers
        .get("last-event-id")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.trim().parse().ok())
}

/// Retention pruned a turn that ended before its cutoff, unless the chat's rows were rewritten.
fn turn_expired(row: &Model, record: &TurnRecord, retention_days: i64, now: i64) -> bool {
    if retention_days <= 0 || record.end_seq.is_none() {
        return false;
    }
    let cutoff = now - retention_days * MICROS_PER_DAY;
    record.ended_at.unwrap_or(record.started_at) < cutoff
        && row.first_event_at.is_some_and(|at| at < cutoff)
}

fn turn_expired_response() -> Response {
    AiErrorEnvelope::new(
        AiErrorCode::TurnExpired,
        "This answer's stored events have expired",
    )
    .into_response()
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::*;

    async fn body_of(resp: Response) -> Value {
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        serde_json::from_slice(&body).unwrap()
    }

    #[tokio::test]
    async fn each_admit_error_maps_to_its_response() {
        let cases = [
            (
                AdmitError::InvalidSession("Invalid session id"),
                StatusCode::BAD_REQUEST,
                "Invalid session id",
            ),
            (
                AdmitError::NotRegistered,
                StatusCode::FORBIDDEN,
                "Chat history is only available to registered users",
            ),
            (
                AdmitError::NotFound("Unknown conversation"),
                StatusCode::NOT_FOUND,
                "Unknown conversation",
            ),
            (
                AdmitError::Busy,
                StatusCode::CONFLICT,
                "Another turn is already running in this conversation",
            ),
            (
                AdmitError::AlreadySubmitted,
                StatusCode::CONFLICT,
                "This turn was already submitted; reload the conversation to see its result",
            ),
            (
                AdmitError::Unavailable("Chat persistence is unavailable; please retry"),
                StatusCode::SERVICE_UNAVAILABLE,
                "Chat persistence is unavailable; please retry",
            ),
        ];
        for (error, status, message) in cases {
            let resp = admit_error_response(error);
            assert_eq!(resp.status(), status, "{error:?}");
            let body = body_of(resp).await;
            assert!(body["code"].is_string(), "{error:?}");
            assert_eq!(body["message"], message, "{error:?}");
        }
    }

    #[tokio::test]
    async fn a_turn_limit_admit_error_is_the_429() {
        for (scope, code) in [
            ("user", "run_limit_member"),
            ("org", "run_limit_org"),
            ("node", "turn_limit"),
        ] {
            let resp = admit_error_response(AdmitError::TurnLimit(refusal(scope, None)));
            assert_eq!(resp.status(), StatusCode::TOO_MANY_REQUESTS);
            let body = body_of(resp).await;
            assert_eq!(body["code"], code);
            assert_eq!(
                body["error_code"], TURN_LIMIT,
                "old clients keep reading this"
            );
            assert_eq!(body["scope"], scope);
        }
    }

    #[test]
    fn only_a_chat_first_asked_from_home_reads_as_home() {
        let turn = |entry: Option<&str>| match entry {
            Some(entry) => serde_json::json!({"user": {"text": "q", "entry_kind": entry}}),
            None => serde_json::json!({"user": {"text": "q"}}),
        };
        let home = [turn(Some("home_launcher")), turn(Some("door"))];
        assert_eq!(chat_origin(&home).as_deref(), Some("home"));
        assert_eq!(
            chat_origin(&[turn(Some("door")), turn(Some("home_launcher"))]),
            None
        );
        assert_eq!(
            chat_origin(&[turn(None), turn(Some("home_launcher"))]),
            None
        );
        assert_eq!(chat_origin(&[]), None);
    }

    #[test]
    fn cursors_round_trip_and_reject_garbage() {
        let sid = "01234567-89ab-7def-8123-456789abcdef";
        let cursor = decode_cursor(&format!("1700_{sid}")).unwrap();
        assert_eq!(cursor.updated_at, 1700);
        assert_eq!(cursor.session_id, sid);
        assert!(decode_cursor("1700").is_none());
        assert!(decode_cursor("x_01234567-89ab-7def-8123-456789abcdef").is_none());
        assert!(decode_cursor("1700_not-a-session").is_none());
    }

    #[test]
    fn ids_are_lowercased_and_only_hyphenated_uuids_accepted() {
        assert_eq!(
            normalize_uuid("0195A1B2-C3D4-7E5F-8A9B-0C1D2E3F4A5B").as_deref(),
            Some("0195a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b")
        );
        assert!(normalize_uuid("0195a1b2c3d47e5f8a9b0c1d2e3f4a5b").is_none());
        assert!(normalize_uuid("../etc").is_none());
    }

    #[tokio::test]
    async fn a_run_limit_says_how_full_it_is_and_only_a_shared_cap_says_when_to_retry() {
        let body = body_of(turn_limit_response(refusal("user", None))).await;
        assert_eq!(body["code"], "run_limit_member");
        assert_eq!(
            (body["limit"].as_u64(), body["active"].as_u64()),
            (Some(3), Some(3))
        );
        assert!(body.get("retry_after_ms").is_none());
        assert_eq!(body["retryable"], true);

        let body = body_of(turn_limit_response(refusal("org", Some(15_000)))).await;
        assert_eq!(body["code"], "run_limit_org");
        assert_eq!(body["retry_after_ms"], 15_000);

        let body = body_of(turn_limit_response(refusal("node", Some(15_000)))).await;
        assert_eq!(body["code"], "turn_limit");
        assert_eq!(body["scope"], "node");

        let busy = turn_limit_response(refusal("admission", Some(1_000)));
        assert_eq!(busy.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(busy.headers()["retry-after"], "1");
        let body = body_of(busy).await;
        assert_eq!(
            (body["code"].as_str(), body["scope"].as_str()),
            (Some("turn_limit"), Some("admission"))
        );
        assert_eq!(body["retry_after_ms"], 1_000);
        assert!(
            body["message"]
                .as_str()
                .unwrap()
                .contains("retry in a moment")
        );
    }

    #[tokio::test]
    async fn the_duplicate_turn_409_is_already_submitted_and_the_lease_409_is_turn_busy() {
        let duplicate = already_submitted().into_response();
        assert_eq!(duplicate.status(), StatusCode::CONFLICT);
        let duplicate = body_of(duplicate).await;
        assert_eq!(duplicate["code"], "already_submitted");
        assert_eq!(duplicate["action"], "reload");
        let busy = body_of(lease_busy(Some("t-1".into())).into_response()).await;
        assert_eq!(busy["code"], "turn_busy");
        assert_eq!(busy["error_code"], TURN_ALREADY_RUNNING);
        assert_eq!(busy["retryable"], false);
        assert_eq!(busy["action"], "none");
        assert_eq!(busy["active_turn_id"], "t-1");
        assert!(
            body_of(lease_busy(None).into_response())
                .await
                .get("active_turn_id")
                .is_none()
        );
    }

    #[tokio::test]
    async fn history_unavailable_not_enabled_and_forbidden_are_told_apart() {
        let unreadable = history_unreadable().into_response();
        assert_eq!(unreadable.status(), StatusCode::SERVICE_UNAVAILABLE);
        let unreadable = body_of(unreadable).await;
        assert_eq!(unreadable["code"], "history_unavailable");
        assert_eq!(unreadable["error_code"], "history_unavailable");
        assert_eq!(unreadable["retryable"], true);

        let off = history_not_enabled();
        assert_eq!(off.status(), StatusCode::NOT_FOUND);
        assert_eq!(body_of(off).await["code"], "not_enabled");

        let forbidden = error::permission_denied("no");
        assert_eq!(forbidden.status(), StatusCode::FORBIDDEN);
        assert_eq!(body_of(forbidden).await["code"], "permission_denied");
    }

    #[test]
    fn a_failed_turn_frame_carries_the_ledger_code_and_keeps_the_stored_one() {
        let frame = error_frame("The response failed.", Some("agent_unreachable"));
        assert_eq!(frame["type"], "error");
        assert_eq!(frame["code"], "agent_unavailable");
        assert_eq!(frame["error_code"], "agent_unreachable");
        assert_eq!(frame["retryable"], true, "as the live frame said");
        assert_eq!(frame["recoverable"], true);
        assert_eq!(frame["action"], "retry");
        let fenced = error_frame("The response failed.", Some("fenced"));
        assert_eq!(fenced["code"], "persistence_failed");
        assert_eq!(fenced["action"], "none");
        assert_eq!(fenced["retryable"], false);
        let crashed = error_frame("The response failed.", Some("agent_query_failed"));
        assert_eq!(crashed["code"], "internal");
        let uncoded = error_frame("The response failed.", None);
        assert_eq!(uncoded["code"], "unknown");
        assert_eq!(uncoded["action"], "none");
        assert_eq!(uncoded["error_code"], Value::Null);
    }

    #[tokio::test]
    async fn a_lease_conflict_is_a_409_with_turn_already_running() {
        let resp = admit_error_response(AdmitError::Busy);
        assert_eq!(resp.status(), StatusCode::CONFLICT);
        let body = body_of(resp).await;
        assert_eq!(body["code"], "turn_busy");
        assert_eq!(body["error_code"], "turn_already_running");
        assert_eq!(
            body["message"],
            "Another turn is already running in this conversation"
        );
    }

    #[test]
    fn a_state_version_round_trips_and_rejects_garbage() {
        let v = StateVersion {
            seq: 12,
            changed_at: 1700,
            active: true,
            cards: 0xab,
            pending: true,
        };
        assert_eq!(v.to_string(), "12.1700.1.1.00000000000000ab");
        assert_eq!(StateVersion::parse("12.1700.1.1.00000000000000ab"), Some(v));
        assert_eq!(
            StateVersion::parse("-1.0.0.0.0").map(|v| (v.seq, v.active, v.pending)),
            Some((-1, false, false))
        );
        // A version from before the pending flag or the card stamp is read in full once.
        for bad in [
            "",
            "12",
            "12.1700",
            "12.1700.1",
            "12.1700.1.1",
            "12.1700.2.0.0",
            "12.1700.1.0.zz",
            "12.1700.1.0.0.0",
            "x.1.1.1.0",
        ] {
            assert_eq!(StateVersion::parse(bad), None, "{bad}");
        }
    }

    #[test]
    fn a_copy_is_current_whatever_its_pending_flag_says() {
        let now = StateVersion::of(&chat_row(), &sample_records(), true);
        let copy = StateVersion {
            pending: true,
            ..now
        };
        assert!(copy.current_with(&now));
        assert!(!StateVersion { seq: 5, ..copy }.current_with(&now));
        assert!(
            !StateVersion {
                active: false,
                ..copy
            }
            .current_with(&now)
        );
    }

    #[test]
    fn the_state_version_moves_with_any_turn_status_change() {
        let row = Model {
            last_committed_seq: 13,
            ..chat_row()
        };
        let mut records = sample_records();
        let before = StateVersion::of(&row, &records, true);
        assert_eq!(before.changed_at, 50);
        // Same seq, but the running turn ended: the version changes.
        records[4].status = "completed".into();
        records[4].ended_at = Some(60);
        let after = StateVersion::of(&row, &records, false);
        assert_ne!(before, after);
        assert_eq!(after.seq, before.seq);
    }

    fn record(
        turn: &str,
        status: &str,
        seqs: (Option<i64>, Option<i64>),
        started_at: i64,
    ) -> TurnRecord {
        TurnRecord {
            org_id: "org".into(),
            session_id: "sid".into(),
            turn_id: turn.into(),
            status: status.into(),
            error_code: (status == TURN_FAILED).then(|| "upstream_error".to_string()),
            start_seq: seqs.0,
            end_seq: seqs.1,
            started_at,
            ended_at: None,
            first_event_at: None,
            version_of: None,
            decisions: None,
            agent_type: None,
            handoff_from: None,
        }
    }

    fn chat_row() -> Model {
        Model {
            org_id: "org".into(),
            session_id: "sid".into(),
            user_id: "u".into(),
            user_email: "u@x".into(),
            opencode_session_id: None,
            agent_type: "o2-ai".into(),
            title: String::new(),
            title_source: String::new(),
            status: STATUS_ACTIVE.into(),
            created_at: 0,
            updated_at: 0,
            first_event_at: None,
            last_event_at: None,
            last_committed_seq: NO_SEQ,
            session_epoch: 1,
            last_turn_id: None,
            forked_from_share: None,
            fork_seed_seq: None,
            replica_purged_at: None,
            pinned: false,
            pinned_at: None,
            seed: None,
            search_text: None,
            branched_from: None,
            import_client_id: None,
            seen_turn_id: None,
        }
    }

    #[test]
    fn only_a_door_chat_reads_its_seed_turns_as_its_own() {
        let seed = serde_json::json!({"as_of": 1, "turns": [{"turn_id": "t1"}]}).to_string();
        let door = Model {
            seed: Some(seed.clone()),
            ..chat_row()
        };
        assert_eq!(
            door_seed(&door),
            Some(vec![serde_json::json!({"turn_id": "t1"})])
        );
        let branch = Model {
            branched_from: Some("{}".into()),
            ..door.clone()
        };
        let fork = Model {
            forked_from_share: Some("sh1".into()),
            ..door
        };
        assert_eq!(door_seed(&branch), None);
        assert_eq!(door_seed(&fork), None);
        assert_eq!(door_seed(&chat_row()), None);
    }

    #[test]
    fn a_branch_names_its_source_and_any_other_chat_says_null() {
        let plain = serde_json::to_value(ChatSummary::from(chat_row())).unwrap();
        assert!(plain["branched_from"].is_null(), "{plain}");
        let source = serde_json::json!({"session_id": "src", "turn_id": "t1", "title": "p99"});
        let branch = Model {
            branched_from: Some(source.to_string()),
            ..chat_row()
        };
        let row = serde_json::to_value(ChatSummary::from(branch)).unwrap();
        assert_eq!(row["branched_from"], source);
    }

    fn refusal(
        scope: &'static str,
        retry_after_ms: Option<u64>,
    ) -> o2_enterprise::enterprise::ai::chat::registry::TurnRefusal {
        o2_enterprise::enterprise::ai::chat::registry::TurnRefusal {
            scope,
            limit: 3,
            active: 3,
            retry_after_ms,
        }
    }

    fn labelled(agent: Option<&str>, handoff_from: Option<&str>) -> TurnRecord {
        use infra::table::ai_chat_turns::TURN_COMPLETED;
        TurnRecord {
            agent_type: agent.map(str::to_string),
            handoff_from: handoff_from.map(str::to_string),
            ..record("t1", TURN_COMPLETED, (Some(0), Some(4)), 10)
        }
    }

    fn turn_of(record: TurnRecord, chat_agent: &str) -> Value {
        let cut = Cut {
            chat_agent: Some(chat_agent),
            ..cut(4, None, None)
        };
        let mut turns = build_history(vec![projected(0, 4)], &[record], 0, cut).turns;
        turns.remove(0)
    }

    #[test]
    fn a_turn_carries_its_agent_and_an_unlabelled_one_reads_as_the_chat() {
        let turn = turn_of(labelled(Some("sre"), Some("o2-ai")), "o2-ai");
        assert_eq!(turn["agent_type"], "sre");
        assert_eq!(turn["handoff_from"], "o2-ai");
        let turn = turn_of(labelled(None, None), "sre-rca");
        assert_eq!(turn["agent_type"], "sre-rca");
        assert!(turn.get("handoff_from").is_none());
    }

    #[test]
    fn a_failed_turn_that_stored_nothing_still_names_its_agent() {
        let failed = TurnRecord {
            agent_type: Some("sre".to_string()),
            ..record("t2", TURN_FAILED, (Some(0), None), 20)
        };
        let view = Cut {
            chat_agent: Some("o2-ai"),
            ..cut(4, None, None)
        };
        let turns = build_history(Vec::new(), &[failed], 0, view).turns;
        assert_eq!(turns[0]["agent_type"], "sre");
    }

    #[test]
    fn a_refused_turn_gets_its_kept_prompt_and_no_other_turn_does() {
        let records = [
            record("t1", TURN_FAILED, (Some(0), None), 10),
            record("t2", TURN_FAILED, (Some(0), None), 20),
        ];
        let mut turns = build_history(Vec::new(), &records, 0, cut(4, None, None)).turns;
        turns.push(serde_json::json!({"turn_id": "t3", "status": "completed",
            "user": {"text": "asked"}}));
        assert_eq!(refused_turn_ids(&turns), vec!["t1", "t2"]);
        let prompts = HashMap::from([
            ("t1".to_string(), "why 500s".to_string()),
            ("t3".to_string(), "other".to_string()),
        ]);
        give_prompts(&mut turns, &prompts);
        assert_eq!(turns[0]["user"], serde_json::json!({"text": "why 500s"}));
        assert!(turns[1]["user"].is_null());
        assert_eq!(turns[2]["user"]["text"], "asked");
    }

    #[tokio::test]
    async fn a_deleted_chat_reads_no_kept_prompt() {
        let row = Model {
            status: infra::table::ai_chat_sessions::STATUS_DELETED.into(),
            ..chat_row()
        };
        let prompts = openobserve_core::ai_chat::failed_turn_prompts(&row, &["t1"], 0).await;
        assert!(prompts.unwrap().is_empty());
    }

    #[test]
    fn only_a_finished_query_builder_turn_gets_its_query_frame_back() {
        let answer = "```sql\nSELECT 1\n```";
        let frames = serde_json::json!([
            {"type": "message_delta", "content": answer},
            {"type": "complete"},
        ]);
        let reload = |record: TurnRecord| {
            let mut turn = projected(0, 4);
            turn["frames"] = frames.clone();
            let view = Cut {
                chat_agent: Some("o2-ai"),
                ..cut(4, None, None)
            };
            build_history(vec![turn], &[record], 0, view)
                .turns
                .remove(0)
        };
        let built = reload(labelled(Some("generate-query"), None));
        assert_eq!(built["frames"][1]["type"], "query");
        assert_eq!(built["frames"][1]["text"], "SELECT 1");
        assert_eq!(built["frames"][2]["type"], "complete");
        let asked = reload(labelled(Some("o2-ai"), None));
        assert_eq!(asked["frames"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn a_chat_is_in_progress_while_it_runs_waits_or_ended_unseen() {
        let chat = || ChatSummary::from(chat_row());
        let done = labelled(None, None);
        assert!(!chat().in_progress(), "no turn yet");
        assert!(!chat().with_last_turn(Some(&done), true, 0).in_progress());
        let unseen = chat().with_last_turn(Some(&done), false, 0);
        assert!(unseen.in_progress());
        assert_eq!(unseen.last_turn_status.as_deref(), Some("completed"));
        let waiting = chat()
            .with_markers(None, Some(&"call".to_string()))
            .with_last_turn(Some(&done), true, 0);
        assert!(waiting.in_progress());
        let running = record("t5", TURN_RUNNING, (Some(0), None), 50);
        let live = chat().with_markers(Some(&running), None);
        assert!(live.in_progress());
    }

    #[test]
    fn a_dead_running_turn_reads_as_interrupted_in_the_list() {
        let dead = record("t5", TURN_RUNNING, (Some(0), None), 50);
        let chat = ChatSummary::from(chat_row()).with_last_turn(Some(&dead), false, 100);
        assert_eq!(chat.last_turn_status.as_deref(), Some(TURN_INTERRUPTED));
    }

    #[test]
    fn a_turn_is_seen_by_its_mark_or_by_outliving_the_marks() {
        let mut last = labelled(None, None);
        last.ended_at = Some(0);
        let session = last.session_id.clone();
        let markers = |seen: Option<&str>| ListMarkers {
            running: HashMap::new(),
            pending: HashMap::new(),
            newest: HashMap::new(),
            seen: seen
                .map(|turn| (session.clone(), turn.to_string()))
                .into_iter()
                .collect(),
        };
        let now = PENDING_APPROVAL_MAX_AGE;
        assert!(!markers(None).seen_by_caller(&last, now));
        assert!(!markers(Some("older")).seen_by_caller(&last, now));
        assert!(markers(Some("t1")).seen_by_caller(&last, now));
        assert!(markers(None).seen_by_caller(&last, now + 1));
    }

    fn cut(cutoff: i64, known_seq: Option<i64>, limit: Option<usize>) -> Cut<'static> {
        Cut {
            cutoff,
            known_seq,
            limit,
            ..Default::default()
        }
    }

    fn projected(first: i64, last: i64) -> Value {
        serde_json::json!({"first_seq": first, "last_seq": last, "user": {"text": format!("q{first}")}, "frames": []})
    }

    fn summary(history: &History) -> Vec<(String, String)> {
        history
            .turns
            .iter()
            .map(|t| {
                (
                    t["turn_id"].as_str().unwrap_or("-").to_string(),
                    t["status"].as_str().unwrap_or("-").to_string(),
                )
            })
            .collect()
    }

    fn sample_records() -> Vec<TurnRecord> {
        use infra::table::ai_chat_turns::{TURN_CANCELLED, TURN_COMPLETED};
        vec![
            record("t1", TURN_COMPLETED, (Some(0), Some(4)), 10),
            record("t2", TURN_FAILED, (Some(5), None), 20),
            record("t3", TURN_CANCELLED, (Some(5), Some(8)), 30),
            record("t4", TURN_FAILED, (Some(9), Some(11)), 40),
            record("t5", TURN_RUNNING, (Some(12), None), 50),
        ]
    }

    #[test]
    fn turns_carry_their_record_and_failed_empty_turns_are_interleaved() {
        let turns = vec![
            projected(0, 4),
            projected(5, 8),
            projected(9, 11),
            projected(12, 13),
        ];
        let history = build_history(turns, &sample_records(), 0, cut(13, None, None));
        assert_eq!(
            summary(&history),
            vec![
                ("t1".into(), "completed".into()),
                ("t2".into(), "failed".into()),
                ("t3".into(), "cancelled".into()),
                ("t4".into(), "failed".into()),
                ("t5".into(), "running".into()),
            ]
        );
        let synthetic = &history.turns[1];
        assert_eq!(synthetic["user"], Value::Null);
        assert_eq!(
            synthetic["frames"],
            serde_json::json!([{
                "type": "error",
                "code": "unknown",
                "message": synthetic["error"],
                "retryable": false,
                "action": "none",
                "error": synthetic["error"],
                "error_code": "upstream_error",
                "recoverable": false,
            }])
        );
        assert!(
            synthetic["error"]
                .as_str()
                .unwrap()
                .contains("upstream_error")
        );
        assert_eq!(synthetic["error_code"], "upstream_error");
        assert_eq!(history.turns[3]["error_code"], "upstream_error");
        assert_eq!(history.turns[0]["error_code"], Value::Null);
        assert!(!history.has_more);
        assert_eq!(history.partial_from_seq, None);

        // Past the longest allowed turn the running one died.
        let history = build_history(
            vec![projected(12, 13)],
            &sample_records(),
            60,
            cut(13, None, None),
        );
        assert_eq!(summary(&history).last().unwrap().1, "interrupted");
    }

    #[test]
    fn turns_without_a_record_are_left_as_projected() {
        let history = build_history(
            vec![projected(0, 3), projected(4, 6)],
            &[],
            0,
            cut(6, None, None),
        );
        assert_eq!(history.turns, vec![projected(0, 3), projected(4, 6)]);
        // An interrupted turn without an end covers up to the next recorded turn.
        let records = vec![
            record("dead", TURN_INTERRUPTED, (Some(0), None), 10),
            record("next", TURN_RUNNING, (Some(4), None), 20),
        ];
        let history = build_history(
            vec![projected(0, 3), projected(4, 6)],
            &records,
            0,
            cut(6, None, None),
        );
        assert_eq!(
            summary(&history),
            vec![
                ("dead".into(), "interrupted".into()),
                ("next".into(), "running".into())
            ]
        );
    }

    #[test]
    fn an_incremental_read_returns_only_newer_turns_and_limit_keeps_the_newest() {
        let turns = || {
            vec![
                projected(0, 4),
                projected(5, 8),
                projected(9, 11),
                projected(12, 13),
            ]
        };
        let history = build_history(turns(), &sample_records(), 0, cut(13, Some(8), None));
        assert_eq!(history.partial_from_seq, Some(8));
        assert_eq!(
            summary(&history)
                .into_iter()
                .map(|(t, _)| t)
                .collect::<Vec<_>>(),
            vec!["t4", "t5"]
        );
        // A turn spanning the cached seq comes back whole.
        let history = build_history(turns(), &sample_records(), 0, cut(13, Some(6), None));
        assert_eq!(history.turns[0]["first_seq"], 5);
        // The failed empty turn was submitted after seq 4: newer than a copy at 4.
        let history = build_history(turns(), &sample_records(), 0, cut(13, Some(4), None));
        assert_eq!(
            summary(&history)
                .into_iter()
                .map(|(t, _)| t)
                .collect::<Vec<_>>(),
            vec!["t2", "t3", "t4", "t5"]
        );

        let history = build_history(turns(), &sample_records(), 0, cut(13, None, Some(2)));
        assert!(history.has_more);
        assert_eq!(
            summary(&history)
                .into_iter()
                .map(|(t, _)| t)
                .collect::<Vec<_>>(),
            vec!["t4", "t5"]
        );
        let history = build_history(turns(), &sample_records(), 0, cut(13, None, Some(10)));
        assert!(!history.has_more);
        assert_eq!(history.turns.len(), 5);
    }

    #[test]
    fn a_snapshot_shows_no_turn_admitted_after_it() {
        // t2 failed with nothing stored right after seq 4, but after the snapshot was taken.
        let snapshot = Cut {
            cutoff: 4,
            admitted_by: Some(15),
            ..Default::default()
        };
        let history = build_history(vec![projected(0, 4)], &sample_records(), 0, snapshot);
        assert_eq!(summary(&history), vec![("t1".into(), "completed".into())]);
        let live = build_history(
            vec![projected(0, 4)],
            &sample_records(),
            0,
            cut(4, None, None),
        );
        assert_eq!(summary(&live).len(), 2);
    }

    #[test]
    fn an_incremental_read_also_returns_older_turns_whose_status_changed() {
        let mut records = sample_records();
        // t3 (seq 5..=8) was re-labelled after the client's copy at change time 45.
        records[2].ended_at = Some(70);
        let turns = vec![projected(0, 4), projected(5, 8), projected(12, 13)];
        let incremental = Cut {
            changed_since: Some(45),
            ..cut(13, Some(11), None)
        };
        let history = build_history(turns, &records, 0, incremental);
        assert_eq!(
            summary(&history)
                .into_iter()
                .map(|(t, _)| t)
                .collect::<Vec<_>>(),
            vec!["t3", "t5"]
        );
    }

    fn frame_types(turn: &Value) -> Vec<String> {
        turn["frames"]
            .as_array()
            .unwrap()
            .iter()
            .map(|f| f["type"].as_str().unwrap().to_string())
            .collect()
    }

    #[test]
    fn running_turns_have_no_terminal_and_failed_ones_end_with_their_error() {
        let with_complete = |first, last| {
            let mut turn = projected(first, last);
            turn["frames"] = serde_json::json!([{"type": "message"}, {"type": "complete"}]);
            turn["error"] = Value::Null;
            turn
        };
        let records = sample_records();
        let history = build_history(
            vec![with_complete(9, 11), with_complete(12, 13)],
            &records,
            0,
            cut(13, None, None),
        );
        let by_id = |id: &str| history.turns.iter().find(|t| t["turn_id"] == id).unwrap();
        let failed = by_id("t4");
        assert_eq!(failed["status"], "failed");
        assert_eq!(frame_types(failed), vec!["message", "error"]);
        assert_eq!(failed["frames"][1]["error_code"], "upstream_error");
        assert_eq!(failed["frames"][1]["recoverable"], false);
        assert_eq!(failed["frames"][1]["error"], failed["error"]);
        assert!(failed["error"].as_str().unwrap().contains("upstream_error"));
        let running = by_id("t5");
        assert_eq!(running["status"], "running");
        assert_eq!(frame_types(running), vec!["message"]);
        // A completed turn keeps its terminal.
        let done = build_history(vec![with_complete(0, 4)], &records, 0, cut(4, None, None));
        assert_eq!(frame_types(&done.turns[0]), vec!["message", "complete"]);
    }

    #[test]
    fn a_cut_history_shows_no_failed_turn_from_after_the_cut() {
        let history = build_history(
            vec![projected(0, 4)],
            &sample_records(),
            0,
            cut(3, None, None),
        );
        assert_eq!(summary(&history), vec![("t1".into(), "completed".into())]);
    }

    fn event(seq: i64, event_type: &str, data: Value) -> DurableEvent {
        DurableEvent {
            id: format!("evt_{seq}"),
            aggregate_id: "ses_T".into(),
            seq,
            event_type: format!("{event_type}.1"),
            data,
        }
    }

    fn message(seq: i64, id: &str, role: &str) -> DurableEvent {
        event(
            seq,
            "message.updated",
            serde_json::json!({"info": {"id": id, "role": role, "parentID": "msg_u", "time": {"created": 1}}}),
        )
    }

    fn text_part(seq: i64, message: &str, part: &str, text: &str) -> DurableEvent {
        event(
            seq,
            "message.part.updated",
            serde_json::json!({"part": {"id": part, "messageID": message, "type": "text", "text": text}}),
        )
    }

    fn delete_request(seq: i64, call: &str) -> DurableEvent {
        let sentinel = serde_json::json!({"type": "delete_confirmation", "resource_type": "alert", "id": "a1"});
        event(
            seq,
            "message.part.updated",
            serde_json::json!({"part": {"id": "prt_d", "messageID": "msg_a", "callID": call, "tool": "o2_delete",
                "type": "tool", "state": {"status": "completed", "output": sentinel.to_string()}}}),
        )
    }

    /// A delete request whose tool ended at `ended_ms`, its sentinel maybe carrying its own expiry.
    fn timed_delete_request(seq: i64, call: &str, ended_ms: i64, own: Option<i64>) -> DurableEvent {
        let mut sentinel = serde_json::json!({"type": "delete_confirmation", "resource_type": "alert", "id": "a1"});
        if let Some(at) = own {
            sentinel["expires_at"] = at.into();
        }
        event(
            seq,
            "message.part.updated",
            serde_json::json!({"part": {"id": "prt_d", "messageID": "msg_a", "callID": call, "tool": "o2_delete",
                "type": "tool", "state": {"status": "completed", "output": sentinel.to_string(),
                "time": {"start": ended_ms - 5, "end": ended_ms}}}}),
        )
    }

    /// The call the newest turn still waits on, given `(id, at ms)` answers.
    fn waiting_in(
        events: &[DurableEvent],
        newest: Option<&TurnRecord>,
        answers: &[(Option<String>, i64)],
        now: i64,
    ) -> Option<String> {
        waiting_call(&requests_in(events, newest), answers, now)
    }

    fn answer(id: &str, at_ms: i64) -> (Option<String>, i64) {
        (Some(id.to_string()), at_ms)
    }

    /// A turn of seqs 0..=5 whose answer text grows over two events and gains a second part.
    fn answer_turn() -> Vec<DurableEvent> {
        vec![
            message(0, "msg_u", "user"),
            text_part(1, "msg_u", "prt_u", "why is p99 up?"),
            message(2, "msg_a", "assistant"),
            text_part(3, "msg_a", "prt_1", "Checkout latency rose at 10:02."),
            text_part(
                4,
                "msg_a",
                "prt_1",
                "Checkout latency rose at 10:02. The payments pool was saturated.",
            ),
            text_part(5, "msg_a", "prt_2", "Scale the pool to fix it."),
        ]
    }

    fn turn_record(start: i64, end: Option<i64>, status: &str) -> TurnRecord {
        TurnRecord {
            end_seq: end,
            ..record("t-tail", status, (Some(start), end), 10)
        }
    }

    /// `(id, frame)` of each SSE message; a seq boundary has no frame (`Null`).
    fn messages_of(messages: &[Bytes]) -> Vec<(Option<i64>, Value)> {
        messages
            .iter()
            .map(|m| {
                let text = std::str::from_utf8(m).unwrap();
                assert!(text.ends_with("\n\n"), "{text}");
                let id = text
                    .lines()
                    .find_map(|l| l.strip_prefix("id: "))
                    .map(|id| id.parse().unwrap());
                let data = text.lines().find_map(|l| l.strip_prefix("data: "));
                (
                    id,
                    data.map_or(Value::Null, |d| serde_json::from_str(d).unwrap()),
                )
            })
            .collect()
    }

    fn boundaries(messages: &[(Option<i64>, Value)]) -> Vec<i64> {
        messages
            .iter()
            .filter(|(_, f)| f.is_null())
            .map(|(id, _)| id.unwrap())
            .collect()
    }

    /// The client's resume rule: frames that carried the last id seen are dropped; resume from it.
    fn after_drop(received: &[(Option<i64>, Value)]) -> (Vec<(Option<i64>, Value)>, i64) {
        let last = received
            .iter()
            .filter_map(|(id, _)| *id)
            .max()
            .unwrap_or(NO_SEQ);
        let kept = received
            .iter()
            .filter(|(id, f)| f.is_null() || *id != Some(last))
            .cloned()
            .collect();
        (kept, last)
    }

    fn text_of(frames: &[(Option<i64>, Value)]) -> String {
        frames
            .iter()
            .filter(|(_, f)| f["type"] == "message_delta")
            .map(|(_, f)| f["content"].as_str().unwrap())
            .collect()
    }

    fn tail_from(
        events: Vec<DurableEvent>,
        record: &TurnRecord,
        from: i64,
    ) -> Vec<(Option<i64>, Value)> {
        let mut tail = TurnTail::new(record, from);
        assert!(tail.push(events));
        messages_of(&tail.take_messages())
    }

    #[test]
    fn list_and_detail_carry_the_running_and_waiting_markers() {
        let running = record("t-run", TURN_RUNNING, (Some(3), None), 50);
        let marked =
            ChatSummary::from(chat_row()).with_markers(Some(&running), Some(&"call_9".to_string()));
        let body = serde_json::to_value(&marked).unwrap();
        assert_eq!(body["active_turn"], true);
        assert_eq!(body["active_turn_id"], "t-run");
        assert_eq!(body["pending_approval"], true);
        assert_eq!(body["pending_approval_id"], "call_9");
        // A request whose call id could not be read is still a waiting chat.
        let unnamed = ChatSummary::from(chat_row()).with_markers(None, Some(&String::new()));
        let body = serde_json::to_value(&unnamed).unwrap();
        assert_eq!(
            (
                body["active_turn"].clone(),
                body["pending_approval"].clone()
            ),
            (false.into(), true.into())
        );
        assert!(body.get("pending_approval_id").is_none() && body.get("active_turn_id").is_none());

        let detail = ChatDetailResponse {
            chat: ChatSummary::from(chat_row()).with_markers(Some(&running), None),
            state_version: "1.2.1".into(),
            not_modified: true,
            partial_from_seq: None,
            has_more: false,
            turns: None,
            seed: None,
            approvals: None,
            origin: None,
        };
        let text = serde_json::to_string(&detail).unwrap();
        assert_eq!(text.matches("\"active_turn\"").count(), 1, "{text}");
        let body: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(body["active_turn_id"], "t-run");
        assert_eq!(body["pending_approval"], false);
    }

    #[test]
    fn a_second_request_in_the_same_turn_stays_pending_after_the_first_is_answered() {
        let mut events = answer_turn();
        events.push(delete_request(6, "call_1"));
        let newest = turn_record(0, Some(9), TURN_COMPLETED);
        let first = [answer("call_1", 1)];
        assert_eq!(requests_in(&events, Some(&newest)).len(), 1);
        assert_eq!(waiting_in(&events, Some(&newest), &first, 0), None);
        // The turn resumed and asked again; one answer covers only the first request.
        events.push(delete_request(7, "call_2"));
        events.push(delete_request(8, "call_2"));
        assert_eq!(requests_in(&events, Some(&newest)).len(), 2);
        assert_eq!(
            waiting_in(&events, Some(&newest), &first, 0).as_deref(),
            Some("call_2")
        );
        let both = [answer("call_1", 1), answer("call_2", 2)];
        assert_eq!(waiting_in(&events, Some(&newest), &both, 0), None);
        assert!(requests_in(&events, None).is_empty());
    }

    #[test]
    fn a_tail_replays_an_answered_card_with_its_answer() {
        let mut events = answer_turn();
        events.push(delete_request(6, "call_1"));
        let record = TurnRecord {
            decisions: Some(
                serde_json::json!([
                    {"id": "call_1", "approved": true, "at": 5},
                    {"id": "perm_live", "approved": true, "at": 6},
                ])
                .to_string(),
            ),
            ..turn_record(0, None, TURN_RUNNING)
        };
        let types: Vec<(String, Value)> = tail_from(events, &record, NO_SEQ)
            .into_iter()
            .filter(|(_, f)| !f.is_null())
            .map(|(_, f)| (f["type"].as_str().unwrap().to_string(), f["id"].clone()))
            .collect();
        let card = types
            .iter()
            .position(|(t, _)| t == "confirmation_required")
            .expect("the card is replayed");
        assert_eq!(types[card + 1].0, "confirmation_resolved");
        let resolved = types.iter().filter(|(t, _)| t == "confirmation_resolved");
        assert_eq!(resolved.count(), 1, "a live-only card's answer stays out");
    }

    fn frames_only(messages: &[(Option<i64>, Value)]) -> Vec<Value> {
        messages
            .iter()
            .filter(|(_, f)| !f.is_null())
            .map(|(_, f)| f.clone())
            .collect()
    }

    fn count_of(frames: &[Value], kind: &str) -> usize {
        frames.iter().filter(|f| f["type"] == kind).count()
    }

    /// A multi-item delete card names no call; the live stream's id carries the chat's session.
    #[test]
    fn a_tail_replays_a_multi_item_delete_card_with_its_answer() {
        let mut events = answer_turn();
        events.push(delete_request(6, "call_1"));
        let mut second = delete_request(7, "call_2");
        second.data["part"]["id"] = "prt_d2".into();
        second.data["part"]["state"]["output"] =
            serde_json::json!({"type": "delete_confirmation", "resource_type": "alert", "id": "a2"})
                .to_string()
                .into();
        events.push(second);
        let live_id = "apr_696f3d6b27aab825e8a7";
        let record = TurnRecord {
            decisions: Some(
                serde_json::json!([{"id": live_id, "approved": true, "at": 5}]).to_string(),
            ),
            ..turn_record(0, None, TURN_RUNNING)
        };
        let frames = frames_only(&tail_from(events, &record, NO_SEQ));
        let card = frames
            .iter()
            .position(is_card)
            .expect("the card is replayed");
        assert_eq!(frames[card]["id"], live_id);
        assert_eq!(frames[card + 1]["type"], "confirmation_resolved");
        assert_eq!(frames[card + 1]["id"], live_id);
    }

    /// A tail opened before the answer sends it once, and no frame it sent before again.
    #[test]
    fn an_answer_read_after_the_card_was_sent_is_sent_once_with_no_repeated_frame() {
        let mut events = answer_turn();
        events.push(delete_request(6, "call_1"));
        let mut tail = TurnTail::new(&turn_record(0, None, TURN_RUNNING), NO_SEQ);
        assert!(tail.push(events));
        let first = frames_only(&messages_of(&tail.take_messages()));
        assert_eq!(
            (
                count_of(&first, "confirmation_required"),
                count_of(&first, "confirmation_resolved")
            ),
            (1, 0)
        );
        // `catch_up` read the decision while a later event was still unsent.
        tail.decisions = vec![serde_json::json!({"id": "call_1", "approved": true, "at": 5})];
        assert!(tail.push([text_part(7, "msg_a", "prt_3", "Deleted it.")]));
        let rest = frames_only(&messages_of(&tail.take_messages()));
        assert_eq!(count_of(&rest, "confirmation_resolved"), 1, "{rest:?}");
        assert_eq!(count_of(&rest, "confirmation_required"), 0, "{rest:?}");
        let text: String = rest.iter().filter_map(|f| f["content"].as_str()).collect();
        assert_eq!(text.trim_start(), "Deleted it.");
        assert!(!tail.has_unsent());
        assert!(frames_only(&messages_of(&tail.take_messages())).is_empty());
    }

    #[test]
    fn a_tail_sends_a_keepalive_right_after_its_stored_replay() {
        let mut tail = TurnTail::new(&turn_record(0, None, TURN_RUNNING), NO_SEQ);
        assert!(tail.push(answer_turn()));
        let messages = replay_messages(&mut tail);
        assert!(messages.len() > 1);
        assert_eq!(messages.last().unwrap().as_ref(), b": keepalive\n\n");
        // Nothing to replay still says the replay is over.
        assert_eq!(
            replay_messages(&mut tail),
            vec![Bytes::from_static(b": keepalive\n\n")]
        );
    }

    /// Decisions carry no seq, so a reconnect past a card gets its answer again; the client drops a
    /// repeat.
    #[test]
    fn a_tail_past_an_answered_card_sends_its_answer_once() {
        let mut events = answer_turn();
        events.push(delete_request(6, "call_1"));
        events.push(text_part(7, "msg_a", "prt_3", "Deleted it."));
        let record = TurnRecord {
            decisions: Some(
                serde_json::json!([{"id": "call_1", "approved": true, "at": 5}]).to_string(),
            ),
            ..turn_record(0, None, TURN_RUNNING)
        };
        let mut tail = TurnTail::new(&record, 7);
        assert!(tail.push(events));
        let sent = frames_only(&messages_of(&tail.take_messages()));
        assert_eq!(count_of(&sent, "confirmation_resolved"), 1, "{sent:?}");
        assert_eq!(count_of(&sent, "confirmation_required"), 0, "{sent:?}");
        assert!(tail.push([text_part(8, "msg_a", "prt_4", "Done.")]));
        let rest = frames_only(&messages_of(&tail.take_messages()));
        assert_eq!(count_of(&rest, "confirmation_resolved"), 0, "{rest:?}");
    }

    /// The caller had the card; an answer read later still reaches it, with no event to carry it.
    #[test]
    fn an_answer_to_a_card_the_caller_had_is_sent_without_a_new_event() {
        let mut events = answer_turn();
        events.push(delete_request(6, "call_1"));
        let mut tail = TurnTail::new(&turn_record(0, None, TURN_RUNNING), 6);
        assert!(tail.push(events));
        assert!(!tail.has_unsent());
        tail.decisions = vec![serde_json::json!({"id": "call_1", "approved": false, "at": 5})];
        assert!(tail.has_unsent());
        let sent = messages_of(&tail.take_messages());
        assert_eq!(
            frames_only(&sent)
                .iter()
                .map(|f| f["type"].as_str().unwrap())
                .collect::<Vec<_>>(),
            ["confirmation_resolved"]
        );
        assert_eq!(sent[0].0, Some(6));
        assert!(!tail.has_unsent());
    }

    #[test]
    fn an_expired_delete_confirmation_is_not_pending() {
        use openobserve_core::ai_chat::projection::DELETE_CONFIRMATION_TTL_MS;
        let ended_ms = 1_000_000;
        let newest = turn_record(0, Some(9), TURN_COMPLETED);
        let at = |ms: i64| ms * 1000;
        let mut live = answer_turn();
        live.push(timed_delete_request(6, "call_live", ended_ms, None));
        let inside = at(ended_ms + DELETE_CONFIRMATION_TTL_MS - 1);
        let past = at(ended_ms + DELETE_CONFIRMATION_TTL_MS);
        assert_eq!(
            waiting_in(&live, Some(&newest), &[], inside).as_deref(),
            Some("call_live")
        );
        assert_eq!(waiting_in(&live, Some(&newest), &[], past), None);
        // The sentinel's own expiry wins over the tool's end time.
        let mut own = answer_turn();
        own.push(timed_delete_request(
            6,
            "call_own",
            ended_ms,
            Some(ended_ms + 10),
        ));
        assert_eq!(
            waiting_in(&own, Some(&newest), &[], at(ended_ms + 10)),
            None
        );
        // A legacy request with no time keeps the turn window as its only bound.
        let mut legacy = answer_turn();
        legacy.push(delete_request(6, "call_old"));
        assert_eq!(
            waiting_in(&legacy, Some(&newest), &[], past).as_deref(),
            Some("call_old")
        );
    }

    /// An answer to an expired request must not hide a live one, as a count of answers did.
    #[test]
    fn an_answer_to_an_expired_request_leaves_the_live_one_pending() {
        use openobserve_core::ai_chat::projection::DELETE_CONFIRMATION_TTL_MS;
        let newest = turn_record(0, Some(9), TURN_COMPLETED);
        let mut events = answer_turn();
        events.push(timed_delete_request(6, "call_old", 1_000, None));
        let asked_ms = 1_000 + DELETE_CONFIRMATION_TTL_MS;
        events.push(timed_delete_request(7, "call_new", asked_ms, None));
        let now = (asked_ms + 1) * 1000;
        let to_old = [answer("call_old", asked_ms + 1)];
        assert_eq!(
            waiting_in(&events, Some(&newest), &to_old, now).as_deref(),
            Some("call_new")
        );
        // A batch card's answer names no call; it covers every request asked before it.
        let early = [answer("apr_batch", asked_ms - 1)];
        assert_eq!(
            waiting_in(&events, Some(&newest), &early, now).as_deref(),
            Some("call_new")
        );
        let late = [answer("apr_batch", asked_ms)];
        assert_eq!(waiting_in(&events, Some(&newest), &late, now), None);
        assert_eq!(
            waiting_in(&events, Some(&newest), &[(None, asked_ms)], now),
            None
        );
        // The answers are the decisions recorded on the newest turn.
        let decided = TurnRecord {
            decisions: Some(
                serde_json::json!([
                    {"approved": true, "by": "a@x.io", "at": 5, "id": "call_old"},
                    {"approved": false, "by": "a@x.io", "at": 6}
                ])
                .to_string(),
            ),
            ..newest.clone()
        };
        assert_eq!(
            answers_of(Some(&decided)),
            vec![answer("call_old", 5), (None, 6)]
        );
        assert!(answers_of(None).is_empty());
    }

    #[test]
    fn a_card_decided_since_the_newest_turn_started_counts_as_an_answer() {
        let card = |id: &str, decided_at: Option<i64>| ai_approvals::Model {
            id: id.into(),
            org_id: "acme".into(),
            session_id: "sid".into(),
            user_email: "alice@acme.io".into(),
            tool: Some("UpdateAlert".into()),
            status: ai_approvals::STATUS_APPROVED.into(),
            scope: None,
            card: "{}".into(),
            resolved: None,
            expires_at: 1_000,
            created_at: 1,
            decided_at,
        };
        let newest = record("t2", TURN_RUNNING, (Some(3), None), 100);
        let cards = [
            card("apr_old", Some(99)),
            card("apr_now", Some(100)),
            card("apr_later", Some(150)),
            card("apr_open", None),
        ];
        assert_eq!(answers_in_newest(&cards, Some(&newest)), 2);
        assert_eq!(answers_in_newest(&cards[..1], Some(&newest)), 0);
        assert_eq!(answers_in_newest(&cards, None), 0);
    }

    #[test]
    fn a_turn_decision_without_a_stored_card_counts_as_an_answer() {
        let mut newest = record("t2", TURN_RUNNING, (Some(3), None), 100);
        assert_eq!(answers_in_newest(&[], Some(&newest)), 0);
        newest.decisions = Some(r#"[{"id":"call_1","approved":true,"at":120}]"#.into());
        assert_eq!(answers_in_newest(&[], Some(&newest)), 1);
    }

    #[test]
    fn any_undecided_unexpired_card_of_the_caller_marks_its_chat_waiting() {
        let card = |id: &str, session: &str, who: &str, status: &str, created_at: i64| {
            ai_approvals::Model {
                id: id.into(),
                org_id: "acme".into(),
                session_id: session.into(),
                user_email: who.into(),
                tool: Some("UpdateAlert".into()),
                status: status.into(),
                scope: None,
                card: "{}".into(),
                resolved: None,
                expires_at: 1_000,
                created_at,
                decided_at: None,
            }
        };
        let pending = ai_approvals::STATUS_PENDING;
        let cards = [
            card("apr_2", "s1", "alice@acme.io", pending, 20),
            card("apr_1", "s1", "alice@acme.io", pending, 10),
            card(
                "apr_3",
                "s2",
                "alice@acme.io",
                ai_approvals::STATUS_DENIED,
                10,
            ),
            card("apr_4", "s3", "bob@acme.io", pending, 10),
        ];
        let waiting = waiting_cards(&cards, "alice@acme.io", 500);
        assert_eq!(waiting.len(), 1);
        assert_eq!(waiting["s1"], "apr_1");
        assert!(waiting_cards(&cards, "alice@acme.io", 1_000).is_empty());
        let marked = ChatSummary::from(chat_row()).with_markers(None, waiting.get("s1"));
        assert!(marked.pending_approval && marked.in_progress());
    }

    /// A recorded 2.x chat whose one tool call became a delete awaiting the user's confirmation.
    fn v2_delete_chat() -> Vec<DurableEvent> {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../core/src/ai_chat/testdata/v2_user_text_and_tools.json"
        );
        let body: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        let mut events: Vec<DurableEvent> = body["events"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| DurableEvent::from_sync_event(e).unwrap())
            .collect();
        let sentinel = serde_json::json!({"type": "delete_confirmation", "resource_type": "alert", "id": "a1"});
        let tool = &mut events[2].data["message"]["content"][0];
        assert_eq!(tool["type"], "tool");
        tool["name"] = "o2_delete".into();
        tool["state"]["content"] =
            serde_json::json!([{"type": "text", "text": sentinel.to_string()}]);
        events
    }

    /// 2.x re-records a whole message on every change, so each snapshot repeats its requests.
    #[test]
    fn a_2x_delete_request_is_pending_once_however_often_it_is_recorded() {
        let mut events = v2_delete_chat();
        let call = events[2].data["message"]["content"][0]["id"]
            .as_str()
            .unwrap()
            .to_string();
        let last = events.last().unwrap().seq;
        let newest = turn_record(0, Some(last + 1), TURN_COMPLETED);
        assert_eq!(requests_in(&events, Some(&newest)).len(), 1);
        assert_eq!(
            waiting_in(&events, Some(&newest), &[], 0).as_deref(),
            Some(call.as_str())
        );
        let mut again = events[2].clone();
        again.seq = last + 1;
        events.push(again);
        assert_eq!(requests_in(&events, Some(&newest)).len(), 1);
        let answered = [answer(&call, 1)];
        assert_eq!(waiting_in(&events, Some(&newest), &answered, 0), None);
        let later = turn_record(last + 2, None, TURN_RUNNING);
        assert_eq!(waiting_in(&events, Some(&later), &[], 0), None);
    }

    #[test]
    fn a_pending_approval_is_read_from_the_newest_turn_only() {
        let mut events = answer_turn();
        events.push(delete_request(6, "call_9"));
        events.push(text_part(7, "msg_a", "prt_3", "Confirm the delete above."));
        let newest = turn_record(0, Some(7), TURN_COMPLETED);
        assert_eq!(
            waiting_in(&events, Some(&newest), &[], 0).as_deref(),
            Some("call_9")
        );
        let later = turn_record(8, None, TURN_RUNNING);
        assert_eq!(waiting_in(&events, Some(&later), &[], 0), None);
        assert_eq!(waiting_in(&answer_turn(), Some(&newest), &[], 0), None);
        assert_eq!(waiting_in(&events, None, &[], 0), None);
    }

    #[test]
    fn a_tail_sends_every_committed_frame_past_from_seq_with_its_seq_as_id() {
        let record = turn_record(0, Some(5), TURN_COMPLETED);
        let all = tail_from(answer_turn(), &record, NO_SEQ);
        let full = "Checkout latency rose at 10:02. The payments pool was saturated.Scale the pool to fix it.";
        assert_eq!(text_of(&all), full);
        // Every message has an id; a frame carries the boundary it comes after.
        assert!(all.iter().all(|(id, _)| id.is_some()));
        assert_eq!(boundaries(&all), vec![0, 1, 2, 3, 4, 5]);
        let mut boundary = NO_SEQ;
        for (id, frame) in &all {
            if frame.is_null() {
                boundary = id.unwrap();
            } else {
                assert_eq!(*id, Some(boundary), "{frame}");
            }
        }

        // A client that applied seq 3 gets only what seqs 4 and 5 added: no text twice.
        let resumed = tail_from(answer_turn(), &record, 3);
        assert_eq!(
            text_of(&resumed),
            " The payments pool was saturated.Scale the pool to fix it."
        );
        assert_eq!(boundaries(&resumed), vec![4, 5]);
        assert!(resumed.iter().all(|(id, _)| id.unwrap() >= 3));
        assert!(tail_from(answer_turn(), &record, 5).is_empty());
    }

    #[test]
    fn a_tail_dropped_anywhere_resumes_without_a_duplicate_or_a_gap() {
        let record = turn_record(0, Some(5), TURN_COMPLETED);
        let all = tail_from(answer_turn(), &record, NO_SEQ);
        let full = text_of(&all);
        for cut in 1..all.len() {
            let (kept, from) = after_drop(&all[..cut]);
            let resumed = tail_from(answer_turn(), &record, from);
            assert_eq!(text_of(&kept) + &text_of(&resumed), full, "cut after {cut}");
        }
    }

    #[test]
    fn a_live_stream_dropped_mid_seq_resumes_through_the_tail_exactly() {
        let delta = |t: &str| serde_json::json!({"type": "message_delta", "content": t});
        // The live stream tags a frame with the last durable seq received before it.
        let live = vec![
            (Some(2), delta("Checkout latency rose at 10:02.")),
            (Some(3), delta(" The payments pool")),
        ];
        let (kept, from) = after_drop(&live);
        assert_eq!(from, 3);
        let resumed = tail_from(answer_turn(), &turn_record(0, None, TURN_RUNNING), from);
        assert_eq!(
            text_of(&kept) + &text_of(&resumed),
            "Checkout latency rose at 10:02. The payments pool was saturated.Scale the pool to fix it."
        );
    }

    #[test]
    fn a_tail_only_holds_its_own_turn_and_stops_at_a_gap() {
        let mut events = answer_turn();
        events.push(message(6, "msg_next", "user"));
        let mut tail = TurnTail::new(&turn_record(0, Some(5), TURN_COMPLETED), NO_SEQ);
        assert!(tail.push(events));
        assert_eq!(tail.last_seq(), 5, "the next turn's events are left out");

        let mut running = TurnTail::new(&turn_record(0, None, TURN_RUNNING), NO_SEQ);
        assert!(running.push(answer_turn().into_iter().take(3)));
        assert!(
            !running.push([text_part(4, "msg_a", "prt_1", "x")]),
            "seq 3 is missing"
        );
        assert_eq!(running.last_seq(), 2);
        // Events arriving one by one say the same as one read of all of them.
        let mut live = TurnTail::new(&turn_record(0, None, TURN_RUNNING), NO_SEQ);
        let mut frames = Vec::new();
        for event in answer_turn() {
            assert!(live.push([event]));
            frames.extend(messages_of(&live.take_messages()));
        }
        assert_eq!(
            text_of(&frames),
            text_of(&tail_from(
                answer_turn(),
                &turn_record(0, None, TURN_RUNNING),
                NO_SEQ
            ))
        );
    }

    #[test]
    fn a_grown_text_is_sent_as_its_suffix_and_anything_else_from_where_it_differs() {
        let delta = |t: &str| serde_json::json!({"type": "message_delta", "content": t});
        let tool = serde_json::json!({"type": "tool_call", "tool": "SearchSQL"});
        let before = frame_runs(vec![delta("Hello "), delta("wor")]);
        let after = frame_runs(vec![delta("Hello world."), tool.clone()]);
        assert_eq!(
            frames_between(&before, &after),
            vec![delta("ld."), tool.clone()]
        );
        assert!(frames_between(&after, &after).is_empty());
        let rewritten = frame_runs(vec![delta("Bye."), tool.clone()]);
        assert_eq!(
            frames_between(&before, &rewritten),
            vec![delta("Bye."), tool]
        );
    }

    #[test]
    fn last_event_id_is_a_seq_or_ignored() {
        let mut headers = axum::http::HeaderMap::new();
        assert_eq!(last_event_id(&headers), None);
        headers.insert("Last-Event-ID", " 7".parse().unwrap());
        assert_eq!(last_event_id(&headers), Some(7));
        headers.insert("Last-Event-ID", "evt_7".parse().unwrap());
        assert_eq!(last_event_id(&headers), None);
    }

    #[test]
    fn a_tail_ends_with_the_terminal_its_record_names() {
        let record = |status: &str, code: Option<&str>| TurnRecord {
            error_code: code.map(str::to_string),
            ..turn_record(0, Some(5), status)
        };
        let complete = terminal_frame(&record(TURN_COMPLETED, None), TURN_COMPLETED, 5);
        assert_eq!(complete["type"], "complete");
        assert_eq!(
            (
                complete["turn_id"].clone(),
                complete["last_committed_seq"].clone()
            ),
            ("t-tail".into(), 5.into())
        );
        let stopped = terminal_frame(&record(TURN_CANCELLED, None), TURN_CANCELLED, 5);
        assert_eq!(stopped["type"], "cancelled");
        let signed_out =
            terminal_frame(&record(TURN_CANCELLED, Some(SIGNED_OUT)), TURN_CANCELLED, 5);
        assert_eq!(
            (signed_out["type"].clone(), signed_out["code"].clone()),
            ("error".into(), "signed_out".into())
        );
        assert_eq!(signed_out["action"], "sign_in");
        let failed = terminal_frame(
            &record(TURN_FAILED, Some("agent_unreachable")),
            TURN_FAILED,
            5,
        );
        assert_eq!(
            (failed["code"].clone(), failed["retryable"].clone()),
            ("agent_unavailable".into(), true.into())
        );
        let died = terminal_frame(&record(TURN_RUNNING, None), TURN_INTERRUPTED, 5);
        assert_eq!(died["error_code"], "stream_interrupted");

        let stale = TurnRecord {
            started_at: 0,
            ..turn_record(0, None, TURN_RUNNING)
        };
        assert_eq!(ended_as(&stale), Some(TURN_INTERRUPTED));
        let live = TurnRecord {
            started_at: config::utils::time::now_micros(),
            ..turn_record(0, None, TURN_RUNNING)
        };
        assert_eq!(ended_as(&live), None);
        assert_eq!(
            ended_as(&record(TURN_COMPLETED, None)),
            Some(TURN_COMPLETED)
        );
    }

    #[tokio::test]
    async fn an_unknown_turn_is_a_404_an_expired_one_a_410_and_a_lagging_tail_resumable() {
        let unknown = error::not_found("Unknown turn");
        assert_eq!(unknown.status(), StatusCode::NOT_FOUND);
        assert_eq!(body_of(unknown).await["code"], "not_found");
        let expired = turn_expired_response();
        assert_eq!(expired.status(), StatusCode::GONE);
        assert_eq!(body_of(expired).await["code"], "turn_expired");

        let dropped = stream_dropped("t-1");
        let text = std::str::from_utf8(&dropped).unwrap();
        assert!(
            !text.contains("id:"),
            "the client must resume from what it applied"
        );
        let frame: Value =
            serde_json::from_str(text.trim().strip_prefix("data: ").unwrap()).unwrap();
        assert_eq!(
            (frame["type"].clone(), frame["code"].clone()),
            ("error".into(), "stream_dropped".into())
        );
        assert_eq!(
            (frame["retryable"].clone(), frame["turn_id"].clone()),
            (true.into(), "t-1".into())
        );
        assert_eq!(
            sse_message(4, &serde_json::json!({"type": "status"})),
            Bytes::from("id: 4\ndata: {\"type\":\"status\"}\n\n")
        );
    }

    #[test]
    fn a_turn_past_retention_is_expired_unless_its_rows_were_rewritten() {
        let now = 100 * MICROS_PER_DAY;
        let old = TurnRecord {
            ended_at: Some(MICROS_PER_DAY),
            ..turn_record(0, Some(5), TURN_COMPLETED)
        };
        let stored_long_ago = Model {
            first_event_at: Some(MICROS_PER_DAY),
            ..chat_row()
        };
        assert!(turn_expired(&stored_long_ago, &old, 30, now));
        let refreshed = Model {
            first_event_at: Some(now - MICROS_PER_DAY),
            ..chat_row()
        };
        assert!(!turn_expired(&refreshed, &old, 30, now));
        assert!(
            !turn_expired(&stored_long_ago, &old, 0, now),
            "no retention keeps everything"
        );
        let recent = TurnRecord {
            ended_at: Some(now),
            ..old
        };
        assert!(!turn_expired(&stored_long_ago, &recent, 30, now));
    }

    #[test]
    fn a_tail_speaks_the_frames_the_web_client_has_fixtures_for() {
        let dir = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../web/src/composables/assistant/__fixtures__/frames"
        );
        let fixture_keys = |kind: &str| -> Option<Vec<String>> {
            let text = std::fs::read_to_string(format!("{dir}/{kind}.json")).ok()?;
            let fixture: Value = serde_json::from_str(&text).unwrap();
            Some(fixture["frame"].as_object()?.keys().cloned().collect())
        };
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../core/src/ai_chat/testdata/tool_heavy.json"
        );
        let body: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        let events: Vec<DurableEvent> = body["events"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| DurableEvent::from_sync_event(e).unwrap())
            .collect();
        let last = events.last().unwrap().seq;
        let record = turn_record(events[0].seq, Some(last), TURN_COMPLETED);
        let mut frames = tail_from(events, &record, NO_SEQ);
        frames.retain(|(_, f)| !f.is_null());
        frames.push((Some(last), terminal_frame(&record, TURN_COMPLETED, last)));
        let kinds: std::collections::HashSet<&str> = frames
            .iter()
            .filter_map(|(_, f)| f["type"].as_str())
            .collect();
        for kind in ["message_delta", "tool_call", "tool_result", "complete"] {
            assert!(
                kinds.contains(kind),
                "the captured tail has no `{kind}`: {kinds:?}"
            );
        }
        // The server adds the turn's id and committed seq to its terminal, as the live stream does.
        let server_keys = ["turn_id", "last_committed_seq"];
        for (_, frame) in &frames {
            let kind = frame["type"].as_str().unwrap();
            let keys = fixture_keys(kind).unwrap_or_else(|| panic!("no fixture for `{kind}`"));
            // Tool and navigation frames are the projection's, checked by its golden tests.
            if !["message_delta", "complete", "cancelled"].contains(&kind) {
                continue;
            }
            for key in frame.as_object().unwrap().keys() {
                assert!(
                    keys.contains(key) || server_keys.contains(&key.as_str()),
                    "`{kind}` frame key `{key}` is not in its fixture"
                );
            }
        }
    }

    #[test]
    fn a_turn_without_a_recorded_end_ends_where_the_next_one_starts() {
        let records = sample_records();
        // t2 failed at seq 5 with nothing stored; t3 started there.
        assert_eq!(next_turn_start(&records, &records[1]), Some(5));
        let dead = record("dead", TURN_INTERRUPTED, (Some(9), None), 45);
        assert_eq!(
            next_turn_start(&[dead.clone(), records[4].clone()], &dead),
            Some(12)
        );
        assert_eq!(
            next_turn_start(&records, &records[4]),
            None,
            "the newest turn is open-ended"
        );
    }

    #[test]
    fn an_interrupted_turn_without_an_end_stops_before_any_later_turn() {
        let dead = record("dead", TURN_RUNNING, (Some(9), None), 45);
        let next = record("next", TURN_RUNNING, (Some(14), None), 46);
        assert_eq!(
            ended_turn_end(&[dead.clone(), next], &dead, Some(20)),
            Some(13)
        );
        assert_eq!(
            ended_turn_end(std::slice::from_ref(&dead), &dead, Some(11)),
            Some(11)
        );
        assert_eq!(
            ended_turn_end(std::slice::from_ref(&dead), &dead, None),
            Some(8)
        );
        let failed = record("failed", TURN_FAILED, (Some(9), None), 45);
        assert_eq!(
            ended_turn_end(std::slice::from_ref(&failed), &failed, None),
            None
        );
    }

    #[test]
    fn a_failed_turn_tail_has_exactly_one_error_and_it_is_typed() {
        let mut events = answer_turn();
        events.push(event(
            6,
            "message.updated",
            serde_json::json!({"info": {"id": "msg_a", "role": "assistant", "parentID": "msg_u",
                "error": {"name": "APIError", "data": {"message": "provider down"}}}}),
        ));
        let projected = project_turns(&events, "sid", &ToolsetNames::default());
        assert!(
            projected[0]["frames"]
                .as_array()
                .unwrap()
                .iter()
                .any(|f| f["type"] == "error"),
            "the projection has its own untyped error"
        );
        let record = TurnRecord {
            error_code: Some("agent_error".into()),
            ..turn_record(0, Some(6), TURN_FAILED)
        };
        let mut frames = tail_from(events, &record, NO_SEQ);
        frames.retain(|(_, f)| !f.is_null());
        frames.push((Some(6), terminal_frame(&record, TURN_FAILED, 6)));
        let errors: Vec<&Value> = frames
            .iter()
            .map(|(_, f)| f)
            .filter(|f| f["type"] == "error")
            .collect();
        assert_eq!(errors.len(), 1, "{frames:?}");
        assert_eq!(errors[0]["code"], "provider_error");
        assert_eq!(errors[0]["error_code"], "agent_error");
    }

    async fn sent(rx: &mut tokio::sync::mpsc::Receiver<Bytes>) -> Vec<(Option<i64>, Value)> {
        let mut out = Vec::new();
        while let Ok(message) = rx.try_recv() {
            out.push(message);
        }
        messages_of(&out)
    }

    #[tokio::test]
    async fn the_owner_feed_adds_events_ends_with_its_end_frame_and_drops_a_lagging_tail() {
        let (tx, mut rx) = tokio::sync::mpsc::channel(64);
        let mut record = turn_record(0, None, TURN_RUNNING);
        let mut tail = TurnTail::new(&record, NO_SEQ);
        assert!(tail.push(answer_turn().into_iter().take(4)));
        tail.take_messages();
        let mut feed = None;
        let next = FeedRecv::Item(FeedItem::Event(Arc::new(answer_turn().remove(4))));
        assert!(on_feed(next, &mut tail, &mut feed, &mut record, &tx).await);
        assert_eq!(tail.last_seq(), 4);
        assert!(
            sent(&mut rx).await.is_empty(),
            "frames wait for the next flush"
        );

        let end =
            serde_json::json!({"type": "complete", "turn_id": "t-tail", "last_committed_seq": 4});
        let end = FeedRecv::Item(FeedItem::End(Arc::new(end)));
        assert!(!on_feed(end, &mut tail, &mut feed, &mut record, &tx).await);
        let out = sent(&mut rx).await;
        assert_eq!(text_of(&out), " The payments pool was saturated.");
        assert_eq!(
            out.last().unwrap(),
            &(
                Some(4),
                serde_json::json!({"type": "complete", "turn_id": "t-tail", "last_committed_seq": 4})
            )
        );

        assert!(!on_feed(FeedRecv::Lagged(3), &mut tail, &mut feed, &mut record, &tx).await);
        let out = sent(&mut rx).await;
        assert_eq!(
            (out[0].0, out[0].1["code"].clone()),
            (None, "stream_dropped".into())
        );
    }

    #[test]
    fn a_quiet_poll_backs_off_and_progress_resets_it() {
        let flush = Duration::from_millis(500);
        assert_eq!(next_poll(flush, flush, false), Duration::from_secs(1));
        assert_eq!(
            next_poll(Duration::from_secs(4), flush, false),
            TAIL_POLL_MAX
        );
        assert_eq!(next_poll(TAIL_POLL_MAX, flush, true), flush);
    }

    #[test]
    fn tails_are_capped_per_user_and_per_turn_and_freed_on_drop() {
        let held: Vec<TailSlot> = (0..MAX_TAILS_PER_TURN)
            .map(|_| TailSlot::take("cap-org", "alice", "s1", "t1").unwrap())
            .collect();
        assert!(
            TailSlot::take("cap-org", "alice", "s1", "t1").is_none(),
            "per turn"
        );
        let other_turn: Vec<TailSlot> = (MAX_TAILS_PER_TURN..MAX_TAILS_PER_USER)
            .map(|i| TailSlot::take("cap-org", "alice", "s2", &format!("t{i}")).unwrap())
            .collect();
        assert!(
            TailSlot::take("cap-org", "alice", "s3", "t9").is_none(),
            "per user"
        );
        assert!(
            TailSlot::take("cap-org", "bob", "s1", "t1").is_none(),
            "the turn is still full"
        );
        assert!(TailSlot::take("cap-org", "bob", "s4", "t4").is_some());
        drop(held);
        drop(other_turn);
        assert!(TailSlot::take("cap-org", "alice", "s1", "t1").is_some());
    }

    #[test]
    fn only_a_login_id_the_server_bound_to_this_cookie_names_its_login() {
        let cookie = |sid: &str, refresh: &str, login_id: Option<String>| AuthTokens {
            access_token: format!("session {sid}"),
            refresh_token: refresh.into(),
            login_id,
        };
        let issued = Some(bound_login_id("L", "s1", "r1"));
        assert_eq!(
            cookie_login(&cookie("s1", "r1", issued.clone()), false).as_deref(),
            Some("L")
        );
        // Moved to another session or refresh token, or edited, it names nobody.
        assert_eq!(
            cookie_login(&cookie("s2", "r1", issued.clone()), true),
            None
        );
        assert_eq!(cookie_login(&cookie("s1", "r2", issued), true), None);
        assert_eq!(
            cookie_login(&cookie("s1", "r1", Some("L.00".into())), true),
            None
        );
        assert_eq!(
            cookie_login(&cookie("s1", "r1", Some("L".into())), true),
            None
        );
        // A refresh binds the same login to the new cookie.
        let refreshed = cookie("s3", "r3", Some(bound_login_id("L", "s3", "r3")));
        assert_eq!(cookie_login(&refreshed, true).as_deref(), Some("L"));
        // An older cookie is its session, and only a live one.
        assert_eq!(
            cookie_login(&cookie("s1", "r1", None), true).as_deref(),
            Some("s1")
        );
        assert_eq!(cookie_login(&cookie("s1", "r1", None), false), None);
        let basic = AuthTokens {
            access_token: "Basic eDp5".into(),
            ..Default::default()
        };
        assert_eq!(cookie_login(&basic, true), None);
        // A login handle is made under another subkey, so it can never pass as a binding.
        let handle = registry::auth_session_handle("ai-login\nL\ns1\nr1");
        assert_eq!(
            cookie_login(&cookie("s1", "r1", Some(format!("L.{handle}"))), true),
            None
        );
    }

    #[test]
    fn a_dormant_chats_confirmation_request_is_neither_searched_nor_reported() {
        let now = 10 * MICROS_PER_DAY;
        let turn = |started_at| TurnRecord {
            started_at,
            ..turn_record(0, Some(7), TURN_COMPLETED)
        };
        assert!(recent_turn(&turn(now - MICROS_PER_DAY / 2), now));
        assert!(!recent_turn(&turn(now - 2 * MICROS_PER_DAY), now));
        let mut events = answer_turn();
        events.push(delete_request(6, "call_9"));
        let old = turn(now - 2 * MICROS_PER_DAY);
        assert_eq!(
            waiting_in(
                &events,
                Some(&old).filter(|r| recent_turn(r, now)),
                &[],
                now
            ),
            None
        );
    }

    #[test]
    fn a_current_copy_keeps_its_pending_flag_only_inside_the_window() {
        let now = 10 * MICROS_PER_DAY;
        let turn = |started_at| TurnRecord {
            started_at,
            ..turn_record(0, Some(7), TURN_COMPLETED)
        };
        let fresh = turn(now - MICROS_PER_DAY / 2);
        assert!(still_pending(true, Some(&fresh), now));
        assert!(!still_pending(false, Some(&fresh), now));
        // A day on, with nothing new committed, the copy's flag no longer holds.
        assert!(!still_pending(true, Some(&fresh), now + MICROS_PER_DAY));
        assert!(!still_pending(true, None, now));
    }

    fn list_params(q: Option<&str>, pinned: Option<bool>) -> ListParams {
        ListParams {
            limit: None,
            cursor: None,
            q: q.map(str::to_string),
            pinned,
            state: None,
            min_v: None,
            lr: None,
        }
    }

    #[test]
    fn a_run_session_is_never_shared_branched_or_forked() {
        let refused = refuse_system_session(AUTORESOLVE_AGENT_TYPE).unwrap_err();
        assert_eq!(refused.status(), axum::http::StatusCode::FORBIDDEN);
        assert!(refuse_system_session("o2-ai").is_ok());
    }

    #[test]
    fn list_filters_read_repeated_and_negated_agent_types() {
        let filter = list_filter(
            &list_params(Some("  p99 latency "), Some(true)),
            Some("agent_type=o2-ai&agent_type=%21sre-rca&agent_type=!&agent_type=&q=x"),
        )
        .unwrap();
        assert_eq!(filter.q.as_deref(), Some("p99 latency"));
        assert!(filter.pinned_only);
        assert_eq!(filter.agent_types, vec!["o2-ai".to_string()]);
        assert_eq!(
            filter.exclude_agent_types,
            vec!["sre-rca".to_string(), AUTORESOLVE_AGENT_TYPE.to_string()]
        );
        // Runs are listed only when asked for by name.
        let runs = list_filter(&list_params(None, None), Some("agent_type=autoresolve")).unwrap();
        assert_eq!(runs.agent_types, vec![AUTORESOLVE_AGENT_TYPE.to_string()]);
        assert!(runs.exclude_agent_types.is_empty());
        let none = list_filter(&list_params(Some("   "), Some(false)), None).unwrap();
        assert!(none.q.is_none() && !none.pinned_only && none.agent_types.is_empty());
        let long = "x".repeat(MAX_QUERY_CHARS + 1);
        assert!(list_filter(&list_params(Some(&long), None), None).is_err());
        let many = vec!["agent_type=a"; MAX_AGENT_TYPE_FILTERS + 1].join("&");
        assert!(list_filter(&list_params(None, None), Some(&many)).is_err());
    }

    #[test]
    fn detail_turns_carry_votes_and_versions() {
        let mut turns = vec![
            serde_json::json!({"turn_id": "t1", "frames": []}),
            serde_json::json!({"turn_id": "t2", "frames": []}),
            serde_json::json!({"frames": []}),
        ];
        let records = vec![
            record("t1", TURN_COMPLETED, (Some(1), Some(4)), 10),
            TurnRecord {
                version_of: Some("t1".into()),
                ..record("t2", TURN_COMPLETED, (Some(5), Some(9)), 20)
            },
        ];
        let feedback = HashMap::from([("t1".to_string(), serde_json::json!({"rating": "up"}))]);
        annotate_turns(&mut turns, &records, &feedback);
        assert_eq!(turns[0]["feedback"]["rating"], "up");
        assert_eq!(
            turns[0]["versions"],
            serde_json::json!([{"turn_id": "t2", "created_at": 20}])
        );
        assert!(turns[0].get("version_of").is_none());
        assert_eq!(turns[1]["version_of"], "t1");
        assert!(turns[1].get("feedback").is_none() && turns[1].get("versions").is_none());
        assert_eq!(turns[2], serde_json::json!({"frames": []}));
    }

    #[test]
    fn a_vote_moves_the_state_version() {
        let records = vec![record("t1", TURN_COMPLETED, (Some(1), Some(4)), 100)];
        let copy = StateVersion::of(&chat_row(), &records, false);
        let mut feedback = HashMap::new();
        assert_eq!(copy.with_vote(newest_vote(&feedback)), copy);
        feedback.insert(
            "t1".to_string(),
            serde_json::json!({"rating": "up", "at": 500}),
        );
        let now = copy.with_vote(newest_vote(&feedback));
        assert!(!copy.current_with(&now));
        assert_eq!(now.changed_at, 500);
    }

    #[test]
    fn a_cached_copy_goes_stale_when_its_card_expires_is_decided_or_extended() {
        let card = ai_approvals::Model {
            id: "apr_1".into(),
            org_id: "acme".into(),
            session_id: "s1".into(),
            user_email: "alice@acme.io".into(),
            tool: Some("UpdateAlert".into()),
            status: ai_approvals::STATUS_PENDING.into(),
            scope: None,
            card: "{}".into(),
            resolved: None,
            expires_at: 1_000,
            created_at: 10,
            decided_at: None,
        };
        let records = vec![record("t1", TURN_COMPLETED, (Some(1), Some(4)), 100)];
        let base = StateVersion::of(&chat_row(), &records, false);
        let copy = base.with_cards(std::slice::from_ref(&card), 900);
        let parsed = StateVersion::parse(&copy.to_string()).unwrap();
        assert!(parsed.current_with(&base.with_cards(std::slice::from_ref(&card), 950)));
        assert!(!parsed.current_with(&base.with_cards(std::slice::from_ref(&card), 1_000)));
        assert!(!parsed.current_with(&base));
        let decided = ai_approvals::Model {
            status: ai_approvals::STATUS_APPROVED.into(),
            decided_at: Some(950),
            ..card.clone()
        };
        assert!(!parsed.current_with(&base.with_cards(&[decided], 950)));
        let extended = ai_approvals::Model {
            expires_at: 2_000,
            ..card
        };
        assert!(!parsed.current_with(&base.with_cards(&[extended], 950)));
    }

    #[test]
    fn a_snapshot_shows_only_the_decisions_given_by_its_time() {
        let turn = || {
            serde_json::json!({"first_seq": 1, "last_seq": 4, "frames": [
                {"type": "confirmation_required", "id": "a1"},
                {"type": "confirmation_required", "id": "a2"},
            ]})
        };
        let records = vec![TurnRecord {
            decisions: Some(
                serde_json::json!([
                    {"id": "a1", "approved": true, "at": 5},
                    {"id": "a2", "approved": false, "at": 50},
                ])
                .to_string(),
            ),
            ..record("t1", TURN_COMPLETED, (Some(1), Some(4)), 1)
        }];
        let answered = |cut: Cut| -> Vec<String> {
            build_history(vec![turn()], &records, 0, cut).turns[0]["frames"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|f| f["type"] == "confirmation_resolved")
                .map(|f| f["id"].as_str().unwrap().to_string())
                .collect()
        };
        let live = Cut {
            cutoff: 4,
            ..Default::default()
        };
        assert_eq!(answered(live), ["a1", "a2"]);
        let snapshot = Cut {
            admitted_by: Some(10_000),
            ..live
        };
        assert_eq!(answered(snapshot), ["a1"]);
    }

    fn import_chat(turns: Vec<Value>) -> ImportChat {
        ImportChat {
            client_id: "local-1".into(),
            title: String::new(),
            created: None,
            origin: "incident".into(),
            pinned: false,
            turns,
        }
    }

    fn read_chat(chat: &Value) -> Result<ImportChat, ImportFailure> {
        let text = chat.to_string();
        let raw = serde_json::value::RawValue::from_string(text).unwrap();
        ImportChat::from_raw(&raw)
    }

    #[test]
    fn imports_keep_stored_turn_keys_and_settle_running_turns() {
        let mut chat = import_chat(vec![
            serde_json::json!({
                "user_message_id": "m1",
                "user": {"text": "why is p99 up?\n--- a.json [abcd2345] ---\n{}\n--- end [abcd2345] ---",
                    "images": [{"url": "https://x/y.png"}, {"url": "data:image/png;base64,AA"}]},
                "frames": [{"type": "text", "content": "pool"}],
                "status": "running",
                "error_code": "x".repeat(65),
                "secret": "dropped"
            }),
            serde_json::json!({"turn_id": "t2", "user": {"text": "and now?"}, "frames": [], "error": 7}),
        ]);
        let turns = prepare_import(&mut chat).unwrap();
        assert!(chat.turns.is_empty(), "moved, not copied");
        assert_eq!(turns[0]["status"], TURN_INTERRUPTED);
        assert!(turns[0].get("secret").is_none() && turns[0].get("error_code").is_none());
        assert_eq!(
            turns[0]["user"]["images"],
            serde_json::json!([{"url": "data:image/png;base64,AA"}])
        );
        assert_eq!(turns[1]["status"], TURN_COMPLETED);
        assert_eq!(turns[1]["turn_id"], "t2");
        assert!(turns[1].get("error").is_none());
        assert_eq!(imported_title("", &turns), "why is p99 up?");
        assert_eq!(imported_title("  Mine ", &turns), "Mine");
        let text = imported_search_text(&turns);
        assert!(text.contains("why is p99 up?") && text.contains("and now?"));
        assert!(!text.contains("a.json"), "{text}");
        assert_eq!(
            imported_agent_type(&chat.origin),
            o2_enterprise::enterprise::ai::client::RCA_AGENT_TYPE
        );
        assert_eq!(
            imported_agent_type("editor"),
            o2_enterprise::enterprise::ai::client::DEFAULT_AGENT_TYPE
        );
    }

    #[test]
    fn imported_turns_are_searched_by_their_steers_and_answers() {
        let mut chat = import_chat(vec![
            serde_json::json!({"user": {"text": "why?"}, "frames": [
                {"type": "steer", "text": "only checkout"},
                {"type": "message_delta", "content": "The pool "},
                {"type": "message_delta", "content": "ran dry"},
                {"type": "complete"}
            ]}),
            serde_json::json!({"user": {"text": "and now?"}, "frames": []}),
        ]);
        let turns = prepare_import(&mut chat).unwrap();
        assert_eq!(
            imported_turn_texts(&turns),
            ["only checkout\nThe pool ran dry", ""]
        );
    }

    #[test]
    fn imports_reject_malformed_and_oversized_chats() {
        assert_eq!(
            prepare_import(&mut import_chat(vec![])),
            Err(IMPORT_INVALID)
        );
        let mut no_frames = import_chat(vec![serde_json::json!({"user": {"text": "x"}})]);
        assert_eq!(prepare_import(&mut no_frames), Err(IMPORT_INVALID));
        let mut odd_status =
            import_chat(vec![serde_json::json!({"frames": [], "status": "weird"})]);
        assert_eq!(prepare_import(&mut odd_status), Err(IMPORT_INVALID));
        let mut untyped = import_chat(vec![serde_json::json!({"frames": [{"content": "x"}]})]);
        assert_eq!(prepare_import(&mut untyped), Err(IMPORT_INVALID));
        let blank = read_chat(&serde_json::json!({"client_id": "  ", "turns": []}));
        assert_eq!(blank.unwrap_err().code, IMPORT_INVALID);
        let no_turns = read_chat(&serde_json::json!({"client_id": "c1", "turns": null}));
        let failure = no_turns.unwrap_err();
        assert_eq!(
            (failure.client_id.as_str(), failure.code.as_str()),
            ("c1", IMPORT_INVALID)
        );
        let huge = "x".repeat(IMPORT_CHAT_MAX_BYTES);
        let big = read_chat(
            &serde_json::json!({"client_id": "c2", "turns": [{"user": {"text": huge}, "frames": []}]}),
        );
        let failure = big.unwrap_err();
        assert_eq!(
            (failure.client_id.as_str(), failure.code.as_str()),
            ("c2", IMPORT_TOO_LARGE)
        );
    }

    #[test]
    fn imported_chats_take_defaults_for_null_or_mistyped_fields() {
        let chat = read_chat(&serde_json::json!({
            "client_id": " c1 ", "title": null, "created": 1772417580000.5,
            "origin": 3, "pinned": null, "turns": [],
        }))
        .unwrap();
        assert_eq!(chat.client_id, "c1");
        assert_eq!((chat.title.as_str(), chat.origin.as_str()), ("", ""));
        assert_eq!(chat.created, Some(1_772_417_580_000));
        assert!(!chat.pinned);
        let body = r#"{"chats": [{"client_id": "a", "turns": []}, 5, {"client_id": "b"}]}"#;
        let request: ImportRequest<'_> = serde_json::from_str(body).unwrap();
        let read: Vec<bool> = request
            .chats
            .iter()
            .map(|c| ImportChat::from_raw(c).is_ok())
            .collect();
        assert_eq!(read, [true, false, false]);
    }

    #[test]
    fn one_import_runs_per_member() {
        let first = ImportSlot::take("o", "u1").unwrap();
        assert!(ImportSlot::take("o", "u1").is_none());
        assert!(ImportSlot::take("o", "u2").is_some());
        drop(first);
        assert!(ImportSlot::take("o", "u1").is_some());
    }

    /// Chat persistence on until the guard drops; the flag is process-wide.
    async fn persistence_on() -> tokio::sync::MutexGuard<'static, ()> {
        static SWITCH: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
        let guard = SWITCH.lock().await;
        // SAFETY: only holders of this lock write the variable, and they read config after it.
        unsafe { std::env::set_var("O2_AI_CHAT_PERSISTENCE_ENABLED", "true") };
        o2_enterprise::enterprise::common::config::refresh_config().unwrap();
        guard
    }

    async fn list_req(
        org: &str,
        email: &str,
        query: &str,
        if_none_match: Option<&str>,
    ) -> Response {
        let mut req = axum::http::Request::builder()
            .uri(format!("/api/{org}/ai/chats?{query}"))
            .header("user_id", email);
        if let Some(tag) = if_none_match {
            req = req.header(header::IF_NONE_MATCH, tag);
        }
        let req = req.body(axum::body::Body::empty()).unwrap();
        let params = Query::<ListParams>::try_from_uri(req.uri()).unwrap();
        list(Path(org.to_string()), params, req).await
    }

    fn etag_of(resp: &Response) -> String {
        resp.headers()[header::ETAG].to_str().unwrap().to_string()
    }

    /// The headers and body of a 200, or a failure that shows the body.
    async fn ok_body(resp: Response) -> (axum::http::HeaderMap, Value) {
        let (status, headers) = (resp.status(), resp.headers().clone());
        let body = body_of(resp).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        (headers, body)
    }

    #[tokio::test]
    async fn the_active_list_answers_304_until_a_write_bumps_the_version() {
        if !super::super::memory::tests::meta_store().await {
            return;
        }
        let _persistence = persistence_on().await;
        let org = format!("live_sync_{}", config::ider::uuid());
        let (owner, email) = super::super::memory::tests::member_with_email(&org, "list").await;
        let (sid, turn) = (config::ider::uuid(), config::ider::uuid());
        let now = config::utils::time::now_micros();
        ai_chat_sessions::get_or_create(&org, &sid, &owner, &email, "o2-ai", now)
            .await
            .unwrap();
        ai_chat_turns::admit(&org, &sid, &turn, 0, now)
            .await
            .unwrap();
        ai_chat_sessions::begin_turn(&org, &sid, &turn, now)
            .await
            .unwrap();
        FORCE_BUILD_GATE.store(true, std::sync::atomic::Ordering::Relaxed);
        let active = "limit=200&state=active";
        async fn version(org: &str, owner: &str) -> i64 {
            ai_chat_user_versions::get_with(get_orm_client_rw().await, org, owner)
                .await
                .unwrap()
        }
        let set_up = version(&org, &owner).await;
        assert!(set_up > 0, "the setup writes bump");

        let (headers, body) = ok_body(list_req(&org, &email, active, None).await).await;
        let tag = headers[header::ETAG].to_str().unwrap().to_string();
        assert!(tag.starts_with(&format!("W/\"v{set_up}-o")), "{tag}");
        assert_eq!(headers[header::CACHE_CONTROL], "no-store");
        assert_eq!(body["chats"][0]["session_id"], serde_json::json!(sid));
        assert!(body["valid_for_ms"].as_i64().is_some_and(|ms| ms > 0));

        let same = list_req(&org, &email, active, Some(&tag)).await;
        assert_eq!(same.status(), StatusCode::NOT_MODIFIED);
        assert_eq!(etag_of(&same), tag);
        let hinted = list_req(
            &org,
            &email,
            &format!("{active}&min_v={set_up}"),
            Some(&tag),
        )
        .await;
        assert_eq!(
            hinted.status(),
            StatusCode::NOT_MODIFIED,
            "min_v the replica has"
        );

        let paged = list_req(&org, &email, &format!("{active}&q=x"), Some(&tag)).await;
        assert_eq!(
            paged.status(),
            StatusCode::OK,
            "another request shape never answers 304"
        );

        FORCE_BUILD_GATE.store(false, std::sync::atomic::Ordering::Relaxed);
        let gated = list_req(&org, &email, active, Some(&tag)).await;
        assert_eq!(
            gated.status(),
            StatusCode::OK,
            "a closed build gate never answers 304"
        );
        let closed_tag = etag_of(&gated);
        FORCE_BUILD_GATE.store(true, std::sync::atomic::Ordering::Relaxed);
        let reopened = list_req(&org, &email, active, Some(&closed_tag)).await;
        assert_eq!(
            reopened.status(),
            StatusCode::OK,
            "a tag issued while the gate was closed never validates once it opens"
        );

        // The producers: the first batch and the turn's end each bump, so the old tag goes stale.
        ai_chat_sessions::advance_watermark(&org, &sid, 1, NO_SEQ, 0, now, now, now + 1, None)
            .await
            .unwrap();
        ai_chat_turns::finish(&org, &sid, &turn, TURN_COMPLETED, None, None, None, now + 1)
            .await
            .unwrap();
        let ended = version(&org, &owner).await;
        assert_eq!(
            ended,
            set_up + 2,
            "the first batch and the turn's end each bump"
        );
        let (_, body) = ok_body(list_req(&org, &email, active, Some(&tag)).await).await;
        assert_eq!(
            body["chats"][0]["last_turn_status"],
            serde_json::json!(TURN_COMPLETED)
        );
        // A 200 here carries no tag under enterprise (its search needs a querier node), so name it.
        let fresh = list_etag(&owner, ended, Some(&HashMap::new()), true);
        assert!(fresh.starts_with(&format!("W/\"v{ended}-o")), "{fresh}");
        let current = list_req(&org, &email, active, Some(&fresh)).await;
        assert_eq!(current.status(), StatusCode::NOT_MODIFIED);
        FORCE_BUILD_GATE.store(false, std::sync::atomic::Ordering::Relaxed);

        let history = list_req(&org, &email, &format!("limit=50&min_v={ended}"), None).await;
        assert_eq!(history.status(), StatusCode::OK);
        // Under enterprise the committed chat's search needs a querier node, so no tag is issued.
        #[cfg(not(feature = "enterprise"))]
        assert_eq!(
            etag_of(&history),
            format!("W/\"v{ended}\""),
            "a hinted history read names its version"
        );
        let later = list_req(&org, &email, "limit=50", None).await;
        assert!(
            later.headers().get(header::ETAG).is_none(),
            "an unhinted history read is as before"
        );
    }

    #[tokio::test]
    async fn another_users_turn_never_changes_my_tag() {
        if !super::super::memory::tests::meta_store().await {
            return;
        }
        let _persistence = persistence_on().await;
        let org = format!("live_sync_{}", config::ider::uuid());
        let (_alice, email) = super::super::memory::tests::member_with_email(&org, "mine").await;
        let (bob, _) = super::super::memory::tests::member_with_email(&org, "theirs").await;
        let active = "limit=200&state=active";
        let (headers, _) = ok_body(list_req(&org, &email, active, None).await).await;
        let mine = headers[header::ETAG].to_str().unwrap().to_string();

        let tab = registry::TurnOwner {
            auth_session_id: None,
            client_id: Some("bob-tab"),
        };
        let caps = registry::TurnCaps::default();
        let (sid, turn) = (config::ider::uuid(), config::ider::uuid());
        let started = registry::register_in_cluster(&org, &sid, &turn, &bob, tab, caps).await;
        assert!(started.is_ok());
        let (headers, _) = ok_body(list_req(&org, &email, active, None).await).await;
        assert_eq!(headers[header::ETAG], mine.as_str(), "bob's turn started");
        drop(started);
        let (headers, _) = ok_body(list_req(&org, &email, active, None).await).await;
        assert_eq!(headers[header::ETAG], mine.as_str(), "bob's turn ended");
    }

    #[test]
    fn a_confirmation_the_search_has_not_returned_yet_makes_the_list_uncacheable() {
        let row = Model {
            session_id: "s".to_string(),
            last_committed_seq: 9,
            ..chat_row()
        };
        let chats = [(&row, "t", 100)];
        let asked = |marks: &[(i64, i64)]| HashMap::from([("s".to_string(), marks.to_vec())]);
        let seen =
            |seqs: &[i64]| HashMap::from([("s".to_string(), seqs.iter().copied().collect())]);
        assert!(
            !search_lags(&chats, &HashMap::new(), &HashMap::new()),
            "nothing asked"
        );
        assert!(
            search_lags(&chats, &asked(&[(150, 4)]), &HashMap::new()),
            "search lags"
        );
        assert!(
            search_lags(&chats, &asked(&[(150, 4)]), &seen(&[3])),
            "an older row only"
        );
        assert!(!search_lags(&chats, &asked(&[(150, 4)]), &seen(&[4])));
        assert!(
            search_lags(&chats, &asked(&[(150, 4), (160, 7)]), &seen(&[7])),
            "a later batch returned before an earlier one"
        );
        assert!(!search_lags(
            &chats,
            &asked(&[(150, 4), (160, 7)]),
            &seen(&[4, 7])
        ));
        assert!(
            !search_lags(&chats, &asked(&[(50, 4)]), &HashMap::new()),
            "an earlier turn"
        );
        assert!(
            !search_lags(&chats, &asked(&[(150, 12)]), &HashMap::new()),
            "past the watermark"
        );
    }

    #[test]
    fn a_tag_names_its_owner_and_one_behind_the_gate_never_matches_an_open_one() {
        let clients = HashMap::from([("s".to_string(), "tab".to_string())]);
        let open = list_etag("alice", 3, Some(&clients), true);
        assert_ne!(open, list_etag("bob", 3, Some(&clients), true));
        assert!(!etag_matches(
            &list_etag("alice", 3, Some(&clients), false),
            &open
        ));
        assert_eq!(list_etag("alice", 3, None, true), "W/\"v3\"");
    }

    #[test]
    fn if_none_match_uses_weak_comparison_over_every_listed_tag() {
        let tag = "W/\"v3-o0123456789abcdef\"";
        for (header, hit) in [
            ("W/\"v3-o0123456789abcdef\"", true),
            ("\"v3-o0123456789abcdef\"", true),
            ("W/\"v2\", W/\"v3-o0123456789abcdef\"", true),
            ("W/\"v2\",\"v3-o0123456789abcdef\"", true),
            ("W/\"a,b\", W/\"v3-o0123456789abcdef\"", true),
            ("*", true),
            ("W/\"v3-o0123456789abcdee\"", false),
            ("W/\"v3-o0123456789abcdef", false),
            ("v3-o0123456789abcdef", false),
            ("", false),
        ] {
            assert_eq!(etag_matches(header, tag), hit, "{header}");
        }
    }

    #[test]
    fn the_build_gate_opens_only_after_holding_for_the_grace_and_resets_on_a_break() {
        let mut since = None;
        assert!(!gate_step(&mut since, true, 100, 50), "just opened");
        assert!(!gate_step(&mut since, true, 149, 50));
        assert!(gate_step(&mut since, true, 150, 50), "held for the grace");
        assert!(
            !gate_step(&mut since, false, 160, 50),
            "an old node came back"
        );
        assert!(
            !gate_step(&mut since, true, 170, 50),
            "the grace starts again"
        );
        assert!(gate_step(&mut since, true, 220, 50));
    }

    #[test]
    fn only_the_plain_first_active_page_may_answer_304() {
        let params = |query: &str| {
            Query::<ListParams>::try_from_uri(&format!("/x?{query}").parse().unwrap())
                .unwrap()
                .0
        };
        for (query, plain) in [
            ("state=active", true),
            ("limit=200&state=active&min_v=4&lr=h1", true),
            ("limit=50&state=active", false),
            ("state=active&cursor=abc", false),
            ("state=active&q=x", false),
            ("state=active&pinned=true", false),
            ("state=active&agent_type=sre", false),
        ] {
            assert_eq!(
                conditional_shape(&params(query), Some(query)),
                plain,
                "{query}"
            );
        }
    }

    #[test]
    fn valid_for_ms_is_the_earliest_time_driven_flip_capped_at_an_hour() {
        let now = 1_000 * MICROS_PER_DAY;
        let filter = ListFilter {
            updated_since: Some(now - MICROS_PER_DAY),
            ..Default::default()
        };
        let page = ListQuery {
            org_id: "o",
            owner: "u",
            user_email: "a@x",
            cursor: None,
            limit: 200,
            filter: &filter,
            running_since: now - 3_600 * MICROS_PER_SEC,
            now,
        };
        let empty = ListRead {
            version: 1,
            rows: Vec::new(),
            next_cursor: None,
            newest: Vec::new(),
            running: Vec::new(),
            cards: Vec::new(),
            seen: HashMap::new(),
            asked: HashMap::new(),
        };
        assert_eq!(
            list_valid_for_ms(&page, &empty, &HashMap::new()),
            MAX_VALID_FOR_MS
        );
        let request = DeleteRequest {
            call: "c".to_string(),
            asked_at: None,
            expires_at: Some(now / 1000 + 90_000),
        };
        let requests = HashMap::from([("s".to_string(), vec![("c".to_string(), request)])]);
        assert_eq!(list_valid_for_ms(&page, &empty, &requests), 90_000);
    }
}
