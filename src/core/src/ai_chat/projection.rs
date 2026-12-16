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

//! Port of o2-ai's `project_events`; model names are not redacted (unknown here).

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    sync::LazyLock,
};

use config::{
    meta::{
        alerts::rca_steering::parse_chat_steers,
        oncall::confidence::{ToolsetNames, strip_call_ref},
    },
    utils::{
        json::{Map, Value, json},
        redact::{REDACTED, redact_internal_details, redact_preview_secrets, redact_secrets},
        time::parse_str_to_timestamp_micros,
    },
};
use o2_enterprise::enterprise::ai::chat::batcher::DurableEvent;
use regex::{Captures, NoExpand, Regex};
use sha2::{Digest, Sha256};

use super::{
    record_v2::{
        LegacyMessage, MESSAGE_UPDATED, SESSION_CREATED, SESSION_UPDATED, is_v2_record, live_type,
        record_message, record_parts, tool_output_text, user_text,
    },
    turn_error::{ProviderFailure, error_frame},
};

const PLACEHOLDER_TITLE_PREFIXES: [&str; 2] = ["New session - ", "Child session - "];
const INJECTED_KEY: &str = "o2_injected";
// o2-ai's metadata on the user's own part: the asked window (ms) and the entry the turn came from.
const ASKED_WINDOW_KEY: &str = "o2_window";
const ASKED_ENTRY_KEY: &str = "o2_entry_kind";
const ABORTED_ERROR: &str = "MessageAbortedError";
const DEFAULT_TURN_ERROR: &str = "Autobot failed to respond";
/// The 2.x tool error type of a permission o2-ai denied.
const PERMISSION_REJECTED: &str = "permission.rejected";

const FLUSH_CHARS: usize = 80;
const FLUSH_BREAKS: [char; 4] = ['.', '!', '?', '\n'];
const STREAM_HOLDBACK_WORDS: usize = 3;
const STREAM_CARRY_MAX: usize = 4096;
const STREAM_HOLDBACK: usize = 48;
// Blocks o2-ai's live stream holds out of the answer; only at the start of a line.
const FINDINGS_FENCE: &str = "```findings";
const HANDOFF_FENCE: &str = "```handoff";
const FOLLOW_UPS_FENCE: &str = "```follow_ups";
const FENCE_CLOSE: &str = "\n```";
const CODE_FENCE: &str = "```";
const AUTOBOT_AGENT: &str = "o2-ai";
const FINDINGS_FRAME: &str = "findings";
const FOLLOW_UPS_MAX: usize = 3;
const FOLLOW_UP_CHARS_MAX: usize = 200;
const FINDINGS_SCHEMA_JSON: &str = include_str!("findings.schema.json");
const QUERY_AGENT: &str = "generate-query";
/// o2-ai's record of the chat steers a turn's end left unread.
const STEER_UNREAD_RECORD: &str = "o2.steer.unread";
/// o2-ai's record of the steer ids that reached the session; no frames, only the turn's span.
const STEER_DELIVERED_RECORD: &str = "o2.steer.delivered";
/// o2-ai's record of the Open links it showed for an approved write's objects.
const NAVIGATION_RECORD: &str = "o2.navigation";
// A model's `[^N]` step reference is its position among the turn's calls.
const CALL_POSITION_MAX_DIGITS: usize = 3;

pub(crate) const SESSION_ARG: &str = "_o2_session";
const NAVIGATION_TOOL: &str = "create_navigation";
const FIRST_PARTY_MCP_PREFIX: &str = "o2_";
const O2_DELETE_TOOL: &str = "o2_delete";
/// How long (ms) a delete confirmation can be answered; the web's `DELETE_TTL_MS` holds a live one
/// as long.
pub const DELETE_CONFIRMATION_TTL_MS: i64 = 10 * 60_000;
const MCP_SERVER_PREFIXES: [&str; 1] = ["o2"];
const SEARCH_SQL_MAX_HITS: usize = 10;
const CHART_SERIES_LIMIT: usize = 10;
const CHART_POINTS_LIMIT: usize = 120;
const TEST_FUNCTION_MAX_INPUT_EVENTS: usize = 5;
const TEST_FUNCTION_MAX_OUTPUT_RESULTS: usize = 5;
// o2-ai's `RESULT_PREVIEW_*`: a non-query tool result as the walkthrough shows it.
const PREVIEW_MAX_ITEMS: usize = 10;
const PREVIEW_MAX_COLUMNS: usize = 6;
const PREVIEW_MAX_FIELDS: usize = 12;
const PREVIEW_MAX_CHARS: usize = 200;
const PREVIEW_MAX_IDS: usize = 8;
const PREVIEW_MAX_KEY_CHARS: usize = 64;
const PREVIEW_LIST_KEYS: [&str; 8] = [
    "list",
    "data",
    "items",
    "hits",
    "dashboards",
    "incidents",
    "alerts",
    "streams",
];
const PREVIEW_LEAD_KEYS: [&str; 9] = [
    "name",
    "title",
    "stream_type",
    "type",
    "status",
    "state",
    "severity",
    "enabled",
    "stats.doc_num",
];
const PREVIEW_VERSIONS: [&str; 4] = ["v8", "v7", "v6", "v5"];
// The redactor reads this far past the display cut, so a secret straddling the cut is seen whole.
const PREVIEW_SCAN_CHARS: usize = 2 * PREVIEW_MAX_CHARS;
// A query's rows keep the trail's longer cells; a preview's cells are cut at PREVIEW_MAX_CHARS.
const HIT_MAX_CHARS: usize = 500;
// A bare SearchSQL body, as opencode hands it over, carries at least one of these.
const SQL_BODY_KEYS: [&str; 3] = ["hits", "total", "took"];
const ERROR_DUMP_CHARS: usize = 500;
const FIRST_ERR_CHARS: usize = 200;
const SCRUB_TERMS_JSON: &str = include_str!("scrub_terms.json");
// Ids and enums, never prose a model name could be in (as `SCRUB_SKIP_KEYS` in the web client).
const SCRUB_SKIP_KEYS: [&str; 11] = [
    "type",
    "id",
    "call_id",
    "turn_id",
    "tool",
    "kind",
    "code",
    "error_code",
    "trace_id",
    "by",
    "url",
];
const MODEL_KEYS: [&str; 2] = ["model", "model_provider"];
// serde_json refuses deeper documents, so every stored value is scrubbed whole.
const SCRUB_MAX_DEPTH: usize = 128;
// What a redacted approval keeps: no resource names, ids, operation or message.
const REDACTED_APPROVAL_KEYS: [&str; 3] = ["type", "id", "kind"];
// A redacted link says what kind of view it opens, never its query, stream or time window.
const REDACTED_NAVIGATION_KEYS: [&str; 3] = ["type", "resource_type", "action"];
const REDACTED_NAVIGATION_LABEL: &str = "Open the linked view";
// A redacted step names its tool, never the params or label that carry its query and stream.
const REDACTED_STEP_KEYS: [&str; 6] = ["type", "id", "call_id", "kind", "state", "tool"];
// Their whole payload is the query text, stream and conclusions drawn from the data.
const REDACTED_DROPPED_FRAMES: [&str; 2] = ["query", "findings"];
const VIEWER_DECISION_KEYS: [&str; 4] = ["type", "id", "approved", "at"];
const TERMINAL_FRAMES: [&str; 3] = ["complete", "cancelled", "error"];
const QUERY_FRAME: &str = "query";
// The fenced languages o2-ai's `query_frame` accepts, and the frame's name for each.
const QUERY_LANGUAGES: [(&str, &str); 4] = [
    ("sql", "sql"),
    ("promql", "promql"),
    ("vrl", "vrl"),
    ("traces", "traces"),
];
// The arguments a query step names its text under.
const QUERY_STEP_KEYS: [&str; 3] = ["sql", "query", "promql"];
const CONFIRMATION_REQUIRED: &str = "confirmation_required";
const CONFIRMATION_RESOLVED: &str = "confirmation_resolved";
const NAVIGATION_ACTION: &str = "navigation_action";
const STREAM_NAME_KEYS: [&str; 3] = ["stream_name", "stream", "streamName"];
const STREAM_TYPE_KEYS: [&str; 3] = ["stream_type", "streamType", "type"];
const SQL_TOOLS: [&str; 1] = ["SearchSQL"];
const PROMQL_TOOLS: [&str; 3] = [
    "PrometheusQuery",
    "PrometheusRangeQuery",
    "PrometheusRangeQueryPost",
];
const TRACE_TOOLS: [&str; 2] = ["SearchTraces", "GetLatestTraces"];
// Below these a number is seconds or milliseconds, not microseconds.
const SECONDS_MAX: f64 = 1e11;
const MILLIS_MAX: f64 = 1e14;
// o2-ai's default extend budgets, which every delete card states.
const USER_EXTENDS: u32 = 10;
const BACKGROUND_EXTENDS: u32 = 3;
const CHECKABLE_STREAM_TYPES: [&str; 3] = ["logs", "metrics", "traces"];
const DEFAULT_STREAM_TYPE: &str = "logs";
// Steps that read no stream data; every other step is checked against the streams it names.
const STREAMLESS_TOOLS: [&str; 21] = [
    "StreamList",
    "ListAlerts",
    "ListDashboards",
    "listFunctions",
    "listPipelines",
    "ListPipelines",
    "ListDestinations",
    "ListTemplates",
    "ListFolders",
    "ListReports",
    "ListIncidents",
    "ListSavedViews",
    "UserList",
    "ServiceAccountsList",
    "ListRoles",
    "ListGroups",
    "testFunction",
    "create_navigation",
    "DeleteDashboard",
    "MoveDashboard",
    "MoveDashboards",
];
// Streamless steps that list nothing; every other one lists objects no stream check covers.
const UNLISTED_STREAMLESS_TOOLS: [&str; 2] = ["testFunction", "create_navigation"];
const TRUNCATED_SUFFIX: &str = " (truncated)";
// `error_type` of a call that never ran: queued behind a card, or refused by the org's policy.
const APPROVAL_PENDING: &str = "approval_pending";
const POLICY_REFUSED: &str = "policy_refused";
const REFUSED_PREFIX: &str = "Refused by this organization's assistant policy";
// For the model only; a person reading the refusal gets the text without it.
const REFUSED_ADVICE: &str = " Tell the user; do not retry.";
const MEMORY_TOOL: &str = "update_memory";
/// How a memory refusal the model can fix begins; a later write of the turn supersedes it.
const MEMORY_RETRY: &str = "Not saved yet: ";
/// The tool opencode runs in place of a call it could not resolve; its input is {tool, error}.
const INVALID_TOOL: &str = "invalid";
const TOOL_LIST: &str = "Available tools:";
const INVALID_NAME_MAX: usize = 64;
/// A toolset data marker; a source never holds "]" or a newline.
const BLOCK_MARKER: &str =
    r"\[(?:toolset data from [^\]\n]{1,300}, block|end of block) [0-9a-f]{16}\]";

/// Tools no projection shows; the sentinels at the end are RCA and AutoResolve thread structure.
pub(crate) const HIDDEN_TOOLS: [&str; 29] = [
    "tool_search",
    "toolset_read_output",
    "convert_time_to_microseconds",
    "calculate_time_range",
    "format_timestamp_for_display",
    "create_navigation",
    "bash",
    "read",
    "write",
    "edit",
    "patch",
    "glob",
    "grep",
    "list",
    "task",
    "webfetch",
    "websearch",
    "todowrite",
    "todoread",
    "skill",
    "ask_user",
    "record_step",
    "submit_report",
    "record_hypothesis",
    "record_blind_spot",
    "ask_responders",
    "acknowledge_steering",
    "submit_plan",
    "report_outcome",
];

const TOOL_DESCRIPTIONS: [(&str, &str); 37] = [
    ("GetIncident", "Retrieving incident details"),
    ("GetAlert", "Fetching alert details"),
    ("ListAlerts", "Listing alerts"),
    ("GetAlertHistory", "Retrieving alert history"),
    ("CreateAnnotations", "Creating timeline annotations"),
    ("UpdateIncident", "Updating incident status"),
    (
        "GetCurrentServiceGraphTopology",
        "Mapping service dependencies",
    ),
    ("GetLatestTraces", "Analyzing distributed traces"),
    ("ExtractPatterns", "Extracting log patterns"),
    ("SearchSQL", "Querying logs"),
    ("SearchValues", "Finding distinct values"),
    ("SearchAround", "Searching logs around timestamp"),
    ("PrometheusRangeQuery", "Analyzing metrics"),
    ("PrometheusQuery", "Querying metrics"),
    ("PrometheusSeries", "Finding metric series"),
    ("correlate_streams", "Correlating telemetry data"),
    ("StreamList", "Listing streams"),
    ("StreamSchema", "Fetching stream schema"),
    ("SearchLogs", "Searching log data"),
    ("SearchTraces", "Searching trace data"),
    ("QueryMetrics", "Querying metrics data"),
    ("ListDashboards", "Listing dashboards"),
    ("GetDashboard", "Fetching dashboard details"),
    ("listFunctions", "Listing functions"),
    ("listPipelines", "Listing pipelines"),
    ("ListPipelines", "Listing pipelines"),
    ("ListDestinations", "Listing alert destinations"),
    ("ListTemplates", "Listing alert templates"),
    ("ListFolders", "Listing folders"),
    ("ListReports", "Listing reports"),
    ("ListIncidents", "Listing incidents"),
    ("ListSavedViews", "Listing saved views"),
    ("UserList", "Listing users"),
    ("ServiceAccountsList", "Listing service accounts"),
    ("ListRoles", "Listing roles"),
    ("ListGroups", "Listing groups"),
    ("testFunction", "Validating VRL"),
];

/// opencode 2.x names of built-in tools; o2-ai hides them in chat history only, not in RCA threads.
const HIDDEN_V2_TOOLS: [&str; 4] = ["shell", "subagent", "question", "apply_patch"];

const PERMISSION_REJECTION_MARKERS: [&str; 5] = [
    "rejected permission",
    "permission to use this",
    "permission denied",
    "rejected the permission",
    "not allowed to access",
];

static WORKING_NOTE_PREFIX: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?i)^(?:(?:let me|i['’]ll|i need to) ",
        r"(?:think|check|look|inspect|list|read|query|search|verify|try|run|find|see)",
        r"|now (?:checking|inspecting|looking|querying|searching|verifying|trying|running|reading|reviewing)",
        r"|the user (?:is asking|wants)",
        r"|the shell (?:can['’]t|cannot) (?:see the file|access this workspace)",
        r"|the sandbox (?:can['’]t|cannot) access my workspace)\b"
    ))
    .expect("valid working-note prefix")
});
static WORKING_NOTE_END: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[.!?]\s|\n").expect("valid working-note ending"));

static MODEL_NAME: LazyLock<(Regex, String)> = LazyLock::new(|| {
    let terms: Value = config::utils::json::from_str(SCRUB_TERMS_JSON).expect("valid scrub terms");
    let patterns: Vec<&str> = terms["patterns"]
        .as_array()
        .expect("scrub term patterns")
        .iter()
        .filter_map(Value::as_str)
        .collect();
    let pattern = format!(r"(?i)\b(?:{})\b", patterns.join("|"));
    let replacement = terms["replacement"]
        .as_str()
        .unwrap_or("the model")
        .to_string();
    (
        Regex::new(&pattern).expect("valid model pattern"),
        replacement,
    )
});

static FINDINGS_SCHEMA: LazyLock<Value> = LazyLock::new(|| {
    config::utils::json::from_str(FINDINGS_SCHEMA_JSON).expect("valid findings schema")
});

static QUERY_BLOCK: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?s)```([A-Za-z]+)[^\n]*\n(.*?)```").expect("valid query block"));
static NONCED_OPENER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^--- (.+?) \[([a-z2-7]{8})\] ---$").expect("valid opener"));
static NONCED_CLOSER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^--- end \[([a-z2-7]{8})\] ---$").expect("valid closer"));
static LEGACY_OPENER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^--- (.+?) (?:\(lines \d+-\d+\) )?---$").expect("valid legacy opener")
});
// o2-ai's `APPROVAL_MARKER`: the queued result names its card, so a reload can find its outcome.
static APPROVAL_MARKER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?s)^This change needs the user's approval\. .* \[approval (apr_[0-9a-f]{20})\]$")
        .expect("valid approval marker")
});
// o2-ai's `CLAIM_MARKER`: a call position or a call id the model cites a step by.
static CLAIM_MARKER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\[\^(\d{1,3}|[A-Za-z][A-Za-z0-9]*_[A-Za-z0-9_-]{1,60})\]")
        .expect("valid claim marker")
});
// The stream a SQL query reads when the call names none: its first `FROM`.
static SQL_FROM: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)\bFROM\s+(?:"([^"]+)"|([A-Za-z0-9_.-]+))"#).expect("valid sql from")
});
// Only a tool that lists or searches shows rows; a read of one object keeps its fields.
static PREVIEW_LISTING_TOOL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(list|search)|(list|history|traces|values|patterns)$")
        .expect("valid listing tool")
});
// The web builds a resource's link from these, so an object preview keeps them beside its fields.
static PREVIEW_ID_KEY: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(id|name|folder|.+_id|.+Id)$").expect("valid preview id key"));
// The web redactor's secret keys, plus webhook, passcode and access key fields, which are
// credentials whatever they hold.
static PREVIEW_SECRET_KEY: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)token|secret|passw(or)?d|pwd|authorization|api[-_]?key|cookie|credential|private[-_]?key|webhook|passcode|access[-_]?key",
    )
    .expect("valid preview secret key")
});
// A cookie header to its line end; a credential under a key to its unescaped end; and a JWT the
// scan cut before its last segment.
static PREVIEW_SECRET_SHAPES: LazyLock<[Regex; 3]> = LazyLock::new(|| {
    [
        r#"(?i)((?:set-)?cookie\s*:\s*)[^\r\n"'\\\[]+"#,
        concat!(
            r#"(?i)((?:authorization|cookie|private[-_]?key|passcode|access[-_]?key|credential|passw(?:or)?d|pwd|secret|token|api[-_]?key|webhook)[a-z0-9_.-]{0,64}\\?["']?\s*[:=]\s*)"#,
            r#"(?:\\"(?:[^\\"]|\\[^"\\]|\\\\(?:[^\\]|\\[\s\S]))*(?:\\")?"#,
            r#"|"(?:[^"\\]|\\[\s\S])*"?|'(?:[^'\\]|\\[\s\S])*'?"#,
            r#"|\[(?:[^\]"\\]|"(?:[^"\\]|\\[\s\S])*"?"#,
            r#"|\\"(?:[^\\"]|\\[^"\\]|\\\\(?:[^\\]|\\[\s\S]))*(?:\\")?|\\[^"])*\]?"#,
            r#"|[^\s&,;"'\\\[]+)"#,
        ),
        r"(?i)(^|[^a-z0-9_-])eyJ[a-z0-9_-]{8,}(?:\.[a-z0-9_-]*){0,2}$",
    ]
    .map(|pattern| Regex::new(pattern).expect("valid preview secret shape"))
});
// A signed URL's query parameter, whose name and separators may be percent-encoded.
static SIGNED_PARAM: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:[?&]|%3[fF]|%26)((?:[A-Za-z0-9_.-]|%(?:[014-9A-Fa-f][0-9A-Fa-f]|2[0-57-9A-Fa-f]|3[0-9A-Ca-cEe])){1,128})(?:=|%3[dD])")
        .expect("valid signed parameter")
});
static SIGNED_VALUE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"^(?:[^&#\s"'%]|%(?:[013-9A-Fa-f][0-9A-Fa-f]|2[0-57-9A-Fa-f]))+"#)
        .expect("valid signed value")
});
static SIGNED_NAME: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"sig|credential|token|key|auth|secret|session").expect("valid signed name")
});
// A webhook's secret is its path, so a URL under such a key keeps only its host.
static PREVIEW_URL_KEY: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)url|uri|endpoint|dsn").expect("valid preview url key"));
static PREVIEW_URL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?is)^([a-z][a-z0-9+.-]*://)([^/?#@\s]*@)?([^/?#\s]*)(.*)$")
        .expect("valid preview url")
});
static LEGACY_BLOCK: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?m)^--- (.+?) (?:\(lines \d+-\d+\) )?---\n[\s\S]*?\n--- end ---$")
        .expect("valid legacy block")
});
static MARKER_LINE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(r"(?m)^[ \t]*{BLOCK_MARKER}[ \t]*(?:\n|\z)")).expect("valid marker line")
});
static MARKER_INLINE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(&format!(r"{BLOCK_MARKER}[ \t]*")).expect("valid marker"));

/// A tool call as the live mapper remembers it until its result arrives.
#[derive(Clone)]
struct CallInfo {
    tool: String,
    args: Map<String, Value>,
}

/// The per-turn state of o2-ai's live mapper (`StreamState`) that history uses.
#[derive(Default)]
struct StreamState {
    toolsets: ToolsetNames,
    text_buffer: String,
    scrub_carry: String,
    pending_tool_calls: HashMap<String, CallInfo>,
    last_tools_call_info: Option<CallInfo>,
    /// The last character shown, so a fence opening a part is judged like the live stream.
    shown_tail: Option<char>,
    /// The body of the turn's last findings block that made a valid frame.
    findings_raw: Option<String>,
    /// The next questions of the turn's last follow-ups block.
    follow_ups: Vec<String>,
    turn_call_ids: Vec<String>,
    step_call_ids: HashSet<String>,
    /// Where the answer's code is, since `[^...]` inside code is not a marker.
    code: CodeSpan,
    /// Whether the answer's current line already shows more than indentation.
    mid_line: bool,
    /// The turn's delete requests; o2-ai asks about all of them in one card at the turn's end.
    pending_deletes: Vec<Value>,
    /// A hidden tool call ended the last text part, so the next one may owe a paragraph break.
    hidden_break: bool,
    /// A visible frame ended the text block, as o2-ai's `_text_block_closed`.
    block_closed: bool,
    /// The answer's text as o2-ai's `response_text` records it.
    said: String,
    /// Memory writes announced but not settled; they show nothing until their outcome.
    memory_calls: HashMap<String, Map<String, Value>>,
    /// A fixable memory refusal's frames: the next write drops them, anything else shows them.
    memory_retry: Option<(String, Vec<Value>)>,
    /// `resource_type:id` of each object the turn already linked, as o2-ai's `_links_shown`.
    links_shown: HashSet<String>,
}

impl StreamState {
    /// o2-ai's `_owes_hidden_break`: decided before shaping, so a fence opening the part opens a
    /// line.
    fn hidden_break_before(&mut self, text: &str) -> &'static str {
        if text.is_empty() || !std::mem::take(&mut self.hidden_break) {
            return "";
        }
        let owed = !self.block_closed
            && !text.starts_with('\n')
            && !self.said.is_empty()
            && !self.said.ends_with('\n')
            && !splits_open_block(&self.said);
        if owed { "\n\n" } else { "" }
    }

    /// o2-ai's `_first_showing`: false for a navigation to an object the turn already linked.
    fn first_showing(&mut self, frame: &Map<String, Value>) -> bool {
        let kind = frame
            .get("resource_type")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let target = obj(frame.get("target"));
        let id = target.and_then(|t| {
            t.get(&format!("{kind}_id"))
                .filter(|v| truthy(v))
                .or_else(|| t.get("id").filter(|v| truthy(v)))
        });
        match id {
            Some(id) if !kind.is_empty() => {
                self.links_shown.insert(format!("{kind}:{}", py_str(id)))
            }
            _ => true,
        }
    }

    /// o2-ai's `_close_text_block`: the text after a card starts a line, so a fence opening it
    /// is held out as on the live stream.
    fn close_text_block(&mut self) {
        self.block_closed = true;
        self.shown_tail = Some('\n');
    }

    /// What a text part shows: the held-out blocks stay out, as on the live stream.
    fn shape_text(&mut self, text: &str) -> String {
        let mut shown = String::new();
        let mut rest = text;
        while let Some((start, fence)) = self.next_fence(rest) {
            shown.push_str(&rest[..start]);
            let body = &rest[start + fence.len()..];
            let (block, after, closed) = match body.find(FENCE_CLOSE) {
                Some(end) => (&body[..end], &body[end + FENCE_CLOSE.len()..], true),
                None => (body, "", false),
            };
            rest = after;
            if fence == FINDINGS_FENCE {
                shown.push_str(&self.settle_findings(block, closed));
            } else if fence == FOLLOW_UPS_FENCE {
                self.follow_ups = follow_ups_of(block);
            }
        }
        shown.push_str(rest);
        if let Some(last) = shown.chars().next_back() {
            self.shown_tail = Some(last);
        }
        self.rewrite_claim_markers(&shown)
    }

    /// Markers naming a visible step keep its call id, others are dropped, as o2-ai streams them.
    fn rewrite_claim_markers(&mut self, text: &str) -> String {
        let bytes = text.as_bytes();
        let mut out = String::with_capacity(text.len());
        let (mut from, mut i) = (0, 0);
        while i < bytes.len() {
            let byte = bytes[i];
            if byte == b'`' || byte == b'~' {
                let run = bytes[i..].iter().take_while(|&&b| b == byte).count();
                let next = self.code.after_run(byte, run, self.mid_line);
                if next != self.code {
                    self.push_segment(&mut out, &text[from..i]);
                    out.push_str(&text[i..i + run]);
                    from = i + run;
                    self.code = next;
                }
                self.mid_line = true;
                i += run;
                continue;
            }
            if byte == b'\n' {
                // A span may wrap a line, not a paragraph: a stray backtick cannot hide the rest.
                if matches!(self.code, CodeSpan::Inline(_)) && !self.mid_line {
                    self.push_segment(&mut out, &text[from..i]);
                    from = i;
                    self.code = CodeSpan::Prose;
                }
                self.mid_line = false;
            } else if byte != b' ' && byte != b'\t' {
                self.mid_line = true;
            }
            i += 1;
        }
        self.push_segment(&mut out, &text[from..]);
        out
    }

    fn push_segment(&self, out: &mut String, segment: &str) {
        if self.code != CodeSpan::Prose {
            out.push_str(segment);
            return;
        }
        let rewritten = CLAIM_MARKER.replace_all(segment, |m: &regex::Captures<'_>| {
            self.step_call_id(&m[1])
                .map(|call_id| format!("[^{call_id}]"))
                .unwrap_or_default()
        });
        out.push_str(&rewritten);
    }

    fn next_fence(&self, text: &str) -> Option<(usize, &'static str)> {
        [FINDINGS_FENCE, HANDOFF_FENCE, FOLLOW_UPS_FENCE]
            .into_iter()
            .filter_map(|fence| Some((fence_start(text, self.shown_tail, fence)?, fence)))
            .min_by_key(|(start, _)| *start)
    }

    /// Holds a valid block for the turn's `findings` frame; any other block stays as ordinary text.
    fn settle_findings(&mut self, block: &str, closed: bool) -> String {
        if findings_body(block).is_some() {
            self.findings_raw = Some(block.to_string());
            return String::new();
        }
        self.findings_raw = None;
        let close = if closed { FENCE_CLOSE } else { "" };
        format!("{FINDINGS_FENCE}{block}{close}")
    }

    /// The frame the live turn ended with: evidence naming no visible step is only inferred.
    fn findings_frame(&self) -> Option<Value> {
        let mut frame = findings_body(self.findings_raw.as_deref()?)?;
        let evidence = frame.get_mut("evidence")?.as_array_mut()?;
        for item in evidence.iter_mut().filter_map(Value::as_object_mut) {
            let Some(reference) = item.get("call_id").and_then(Value::as_str) else {
                continue;
            };
            match self.step_call_id(reference) {
                Some(call_id) => {
                    item.insert("call_id".into(), Value::String(call_id));
                }
                None => {
                    item.shift_remove("call_id");
                    item.insert("kind".into(), Value::String("inferred".into()));
                }
            }
        }
        Some(Value::Object(frame))
    }

    /// The visible step a reference names: its call id, or its 1-based position in the turn.
    fn step_call_id(&self, reference: &str) -> Option<String> {
        if self.step_call_ids.contains(reference) {
            return Some(reference.to_string());
        }
        if reference.len() > CALL_POSITION_MAX_DIGITS
            || !reference.bytes().all(|b| b.is_ascii_digit())
        {
            return None;
        }
        let position = reference.parse::<usize>().ok()?.checked_sub(1)?;
        self.turn_call_ids
            .get(position)
            .filter(|call_id| self.step_call_ids.contains(*call_id))
            .cloned()
    }

    fn emit_text_delta(&mut self, delta: &str, frames: &mut Vec<Value>) {
        if delta.is_empty() {
            return;
        }
        self.release_memory_retry(frames);
        let buf = std::mem::take(&mut self.text_buffer) + delta;
        let flush = buf.chars().count() >= FLUSH_CHARS
            || buf
                .chars()
                .next_back()
                .is_some_and(|c| FLUSH_BREAKS.contains(&c));
        if flush {
            self.emit_scrubbed(&buf, false, frames);
        } else {
            self.text_buffer = buf;
        }
    }

    fn flush_text_buffer(&mut self, frames: &mut Vec<Value>) {
        self.release_memory_retry(frames);
        let buf = std::mem::take(&mut self.text_buffer);
        self.emit_scrubbed(&buf, true, frames);
    }

    fn emit_scrubbed(&mut self, buf: &str, final_: bool, frames: &mut Vec<Value>) {
        let combined = std::mem::take(&mut self.scrub_carry) + buf;
        let emit = if final_ {
            redact_internal_details(&combined)
        } else {
            let chars: Vec<char> = combined.chars().collect();
            let mut cut = stream_split(&chars);
            if chars.len() - cut > STREAM_CARRY_MAX {
                cut = cut.max(chars.len() - STREAM_HOLDBACK);
            }
            if cut == 0 {
                self.scrub_carry = combined;
                return;
            }
            self.scrub_carry = chars[cut..].iter().collect();
            redact_internal_details(&chars[..cut].iter().collect::<String>())
        };
        if !emit.is_empty() {
            // o2-ai's `_record_text`: the saved answer splits from the block before a frame.
            if std::mem::take(&mut self.block_closed)
                && !self.said.is_empty()
                && !self.said.ends_with('\n')
            {
                self.said.push_str("\n\n");
            }
            self.said.push_str(&emit);
            frames.push(json!({"type": "message_delta", "content": emit}));
        }
    }

    fn handle_tool_part(&mut self, part: &Map<String, Value>, frames: &mut Vec<Value>) {
        let call_id = [part.get("callID"), part.get("id")]
            .into_iter()
            .flatten()
            .find(|v| truthy(v))
            .map(py_str)
            .unwrap_or_default();
        let tool_name = part
            .get("tool")
            .filter(|v| truthy(v))
            .map(py_str)
            .unwrap_or_else(|| "unknown".to_string());
        let empty = Map::new();
        let tool_state = obj(part.get("state")).unwrap_or(&empty);
        match tool_state.get("status").and_then(Value::as_str) {
            Some("running") => self.tool_running(&call_id, &tool_name, tool_state, frames),
            Some(status @ ("completed" | "error")) => {
                self.tool_finished(&call_id, &tool_name, tool_state, status == "error", frames)
            }
            _ => {}
        }
    }

    fn tool_running(
        &mut self,
        call_id: &str,
        tool_name: &str,
        tool_state: &Map<String, Value>,
        frames: &mut Vec<Value>,
    ) {
        let raw_input = obj(tool_state.get("input")).cloned().unwrap_or_default();
        if tool_name == MEMORY_TOOL && !call_id.is_empty() {
            self.drop_memory_retry();
            self.memory_calls.insert(call_id.to_string(), raw_input);
            self.note_call(call_id);
            return;
        }
        self.announce_call(call_id, tool_name, &raw_input, frames);
    }

    fn note_call(&mut self, call_id: &str) {
        if !call_id.is_empty() && !self.turn_call_ids.iter().any(|id| id == call_id) {
            self.turn_call_ids.push(call_id.to_string());
        }
    }

    fn announce_call(
        &mut self,
        call_id: &str,
        tool_name: &str,
        raw_input: &Map<String, Value>,
        frames: &mut Vec<Value>,
    ) {
        self.release_memory_retry(frames);
        let mut tool_input: Map<String, Value> = raw_input
            .iter()
            .filter(|(k, _)| k.as_str() != SESSION_ARG)
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        if tool_name == INVALID_TOOL {
            tool_input = invalid_tool_input(&tool_input);
        }
        self.note_call(call_id);
        let vendor = self.toolsets.split(tool_name);
        let Some(mut event) = format_tool_call_event(tool_name, vendor, &tool_input) else {
            // No frame splits the client's text block, so the next part carries the break.
            self.hidden_break = true;
            return;
        };
        let call_info = CallInfo {
            tool: event
                .get("tool")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
            args: tool_input,
        };
        self.last_tools_call_info = Some(call_info.clone());
        if !call_id.is_empty() {
            self.pending_tool_calls
                .insert(call_id.to_string(), call_info);
            self.step_call_ids.insert(call_id.to_string());
            event.insert("call_id".into(), Value::String(call_id.to_string()));
        }
        self.close_text_block();
        frames.push(Value::Object(event));
    }

    fn tool_finished(
        &mut self,
        call_id: &str,
        tool_name: &str,
        tool_state: &Map<String, Value>,
        is_error: bool,
        frames: &mut Vec<Value>,
    ) {
        if is_error {
            let err = tool_state
                .get("error")
                .filter(|v| truthy(v))
                .cloned()
                .unwrap_or_else(|| Value::Object(Map::new()));
            let message = extract_error_message(&err);
            let error_type = match &err {
                Value::Object(m) => m.get("name").cloned().unwrap_or(Value::Null),
                _ => Value::String("ToolError".into()),
            };
            self.tool_failed(call_id, tool_name, message, error_type, false, frames);
        } else {
            let metadata = tool_state
                .get("metadata")
                .filter(|v| truthy(v))
                .cloned()
                .unwrap_or_else(|| Value::Object(Map::new()));
            let output = tool_state.get("output");
            let result = coerce_tool_output(output, metadata);
            let asked_at = span_end(tool_state.get("time"), ["end", "start"]);
            let expires_at = delete_expiry(&result, tool_name, asked_at);
            let text = output.and_then(Value::as_str).unwrap_or_default();
            self.tool_completed(call_id, tool_name, result, expires_at, text, frames);
        }
    }

    /// The call a result answers: its own, else the last call announced.
    fn take_call(&mut self, call_id: &str) -> Option<CallInfo> {
        if call_id.is_empty() {
            None
        } else {
            self.pending_tool_calls.remove(call_id)
        }
        .or_else(|| self.last_tools_call_info.clone())
    }

    fn deferred_memory_call(
        &mut self,
        tool_name: &str,
        call_id: &str,
    ) -> Option<Map<String, Value>> {
        if tool_name != MEMORY_TOOL || call_id.is_empty() {
            return None;
        }
        self.memory_calls.remove(call_id)
    }

    /// A memory write's frames once its outcome is known; a refusal the model can fix is held.
    fn memory_outcome(
        &mut self,
        call_id: &str,
        tool_name: &str,
        raw_input: &Map<String, Value>,
        text: &str,
        finish: impl FnOnce(&mut Self, &mut Vec<Value>),
        frames: &mut Vec<Value>,
    ) {
        let mut lines = Vec::new();
        self.announce_call(call_id, tool_name, raw_input, &mut lines);
        finish(self, &mut lines);
        let text = text.trim_start();
        if !text
            .strip_prefix("Error: ")
            .unwrap_or(text)
            .starts_with(MEMORY_RETRY)
        {
            frames.extend(lines);
            return;
        }
        self.memory_retry = Some((call_id.to_string(), lines));
        self.hidden_break = true;
    }

    fn drop_memory_retry(&mut self) {
        if let Some((call_id, _)) = self.memory_retry.take() {
            self.step_call_ids.remove(&call_id);
        }
    }

    fn release_memory_retry(&mut self, frames: &mut Vec<Value>) {
        if let Some((_, lines)) = self.memory_retry.take() {
            frames.extend(lines);
        }
    }

    fn tool_failed(
        &mut self,
        call_id: &str,
        tool_name: &str,
        message: String,
        error_type: Value,
        rejected: bool,
        frames: &mut Vec<Value>,
    ) {
        if let Some(raw_input) = self.deferred_memory_call(tool_name, call_id) {
            let text = message.clone();
            let finish = |s: &mut Self, out: &mut Vec<Value>| {
                s.tool_failed(call_id, tool_name, message, error_type, rejected, out);
            };
            self.memory_outcome(call_id, tool_name, &raw_input, &text, finish, frames);
            return;
        }
        let matched = self.take_call(call_id);
        let message = if tool_name == INVALID_TOOL {
            matched
                .as_ref()
                .filter(|call| call.tool == INVALID_TOOL)
                .and_then(|call| call.args.get("error"))
                .and_then(Value::as_str)
                .unwrap_or("The requested tool is not available")
                .to_string()
        } else if tool_name == MEMORY_TOOL {
            // A stale rev's refusal carries the memory's current content after its first line.
            let trimmed = message.trim();
            trimmed
                .split_once('\n')
                .map_or(trimmed, |(first, _)| first)
                .to_string()
        } else {
            message
        };
        // o2-ai denies some permissions on purpose; their failures are not shown.
        if rejected || is_permission_rejection(&message) {
            self.last_tools_call_info = None;
            return;
        }
        let mut result = Map::new();
        result.insert("error".into(), Value::Bool(true));
        result.insert("error_type".into(), error_type);
        result.insert("message".into(), Value::String(message));
        self.push_result(call_id, tool_name, &result, true, matched.as_ref(), frames);
    }

    fn tool_completed(
        &mut self,
        call_id: &str,
        tool_name: &str,
        result: Map<String, Value>,
        expires_at: Option<i64>,
        output: &str,
        frames: &mut Vec<Value>,
    ) {
        if let Some(raw_input) = self.deferred_memory_call(tool_name, call_id) {
            let finish = |s: &mut Self, out: &mut Vec<Value>| {
                s.tool_completed(call_id, tool_name, result, expires_at, output, out);
            };
            self.memory_outcome(call_id, tool_name, &raw_input, output, finish, frames);
            return;
        }
        // Its output repeats opencode's error, which lists every tool; the call did not run.
        if tool_name == INVALID_TOOL {
            let error_type = Value::String("ToolError".into());
            self.tool_failed(call_id, tool_name, String::new(), error_type, false, frames);
            return;
        }
        let matched = self.take_call(call_id);
        if self.queue_deletes(&result, tool_name, call_id, expires_at) {
            self.last_tools_call_info = None;
            return;
        }
        if let Some(navigation) = navigation_frame(&result, tool_name) {
            self.last_tools_call_info = None;
            self.close_text_block();
            if obj(Some(&navigation)).is_none_or(|n| self.first_showing(n)) {
                frames.push(navigation);
            }
            return;
        }
        self.push_result(call_id, tool_name, &result, false, matched.as_ref(), frames);
    }

    /// Queues the result's valid delete sentinels; `false` when it holds none.
    fn queue_deletes(
        &mut self,
        result: &Map<String, Value>,
        tool_name: &str,
        call_id: &str,
        expires_at: Option<i64>,
    ) -> bool {
        let sentinels = delete_sentinels(result, tool_name);
        for item in &sentinels {
            let id = item.get("id").cloned().unwrap_or(Value::Null);
            let name = item
                .get("name")
                .filter(|v| truthy(v))
                .map_or_else(|| py_str(&id), py_str);
            let params = obj(item.get("params")).cloned().unwrap_or_default();
            self.pending_deletes.push(json!({
                "resource_type": item.get("resource_type"),
                "id": id,
                "name": name,
                "params": params,
                "call_id": (!call_id.is_empty()).then_some(call_id),
                "expires_at": expires_at,
            }));
        }
        !sentinels.is_empty()
    }

    fn push_result(
        &mut self,
        call_id: &str,
        tool_name: &str,
        result: &Map<String, Value>,
        is_error: bool,
        matched: Option<&CallInfo>,
        frames: &mut Vec<Value>,
    ) {
        let shown = self.toolsets.split(tool_name).map(vendor_label);
        let tool_name = shown.as_deref().unwrap_or(tool_name);
        let Some(mut event) = format_tool_result_event(tool_name, result, is_error, matched) else {
            return;
        };
        if !call_id.is_empty() {
            event.insert("call_id".into(), Value::String(call_id.to_string()));
        }
        self.last_tools_call_info = None;
        frames.push(Value::Object(event));
    }

    /// o2-ai's tool events of one settled 2.x tool item; history projects each message once.
    fn v2_tool(&mut self, item: &Map<String, Value>, frames: &mut Vec<Value>) {
        let call_id = item
            .get("id")
            .filter(|v| truthy(v))
            .map(py_str)
            .unwrap_or_default();
        let name = item
            .get("name")
            .filter(|v| truthy(v))
            .map_or_else(|| "unknown".to_string(), py_str);
        let empty = Map::new();
        let state = obj(item.get("state")).unwrap_or(&empty);
        let status = state.get("status").and_then(Value::as_str);
        if !matches!(status, Some("running" | "completed" | "error")) {
            return;
        }
        self.tool_running(&call_id, &name, state, frames);
        if status == Some("running") {
            return;
        }
        if status == Some("error") {
            let error = state
                .get("error")
                .filter(|v| truthy(v))
                .cloned()
                .unwrap_or_else(|| Value::Object(Map::new()));
            let rejected = obj(Some(&error))
                .and_then(|e| e.get("type"))
                .is_some_and(|t| t == PERMISSION_REJECTED);
            let message = v2_error_message(&error);
            let error_type = Value::String("ToolError".into());
            self.tool_failed(&call_id, &name, message, error_type, rejected, frames);
        } else {
            let metadata = Value::Object(obj(state.get("metadata")).cloned().unwrap_or_default());
            let output = tool_output_text(state.get("content")).map(Value::String);
            let result = coerce_tool_output(output.as_ref(), metadata);
            let asked_at = span_end(item.get("time"), ["completed", "created"]);
            let expires_at = delete_expiry(&result, &name, asked_at);
            let text = output.as_ref().and_then(Value::as_str).unwrap_or_default();
            self.tool_completed(&call_id, &name, result, expires_at, text, frames);
        }
    }
}

/// The code an answer's scan is inside, by its opening run's character and length.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum CodeSpan {
    #[default]
    Prose,
    Inline(usize),
    Fence(u8, usize),
}

impl CodeSpan {
    /// The state after a run of `run` backticks or tildes, judged as o2-ai judges it.
    fn after_run(self, byte: u8, run: usize, mid_line: bool) -> Self {
        let fence_ok = byte == b'`' || !mid_line;
        match self {
            Self::Prose if run >= 3 && fence_ok => Self::Fence(byte, run),
            Self::Prose if byte == b'`' => Self::Inline(run),
            Self::Inline(n) if byte == b'`' && run == n => Self::Prose,
            Self::Fence(open, n) if byte == open && run >= n && fence_ok => Self::Prose,
            other => other,
        }
    }
}

/// One turn being projected: a user message and the assistant messages answering it.
#[derive(Default)]
struct Turn {
    user_message_id: Value,
    created: Value,
    user_parts: Vec<(String, bool)>,
    images: Vec<Value>,
    window: Option<Value>,
    entry_kind: Option<String>,
    frames: Vec<Value>,
    state: StreamState,
    error: Option<String>,
    /// How a 2.x execution failed; a 1.x turn keeps only the provider's text.
    error_cause: Option<ProviderFailure>,
    aborted: bool,
    query_mode: bool,
    seqs: Option<(i64, i64)>,
    /// Chat steers delivered with no assistant message after them: the next turn reads them.
    pending_steers: Vec<String>,
    /// Chat steers o2-ai took back from the inbox unread when the turn stopped.
    withdrawn_steers: Vec<String>,
}

impl Turn {
    /// Widen the turn's seq range by one of its messages' `(min, max)`.
    fn cover(&mut self, seqs: Option<&(i64, i64)>) {
        if let Some(&(low, high)) = seqs {
            self.seqs = Some(
                self.seqs
                    .map_or((low, high), |(l, h)| (l.min(low), h.max(high))),
            );
        }
    }

    fn collect_user_parts(&mut self, parts: &Map<String, Value>) {
        for part in parts.values().filter_map(Value::as_object) {
            match part.get("type").and_then(Value::as_str) {
                Some("text") => {
                    let text = part.get("text").and_then(Value::as_str).unwrap_or_default();
                    let injected = is_injected(part);
                    if !injected {
                        self.keep_asked(part);
                    }
                    self.user_parts.push((text.to_string(), injected));
                }
                Some("file")
                    if py_str(part.get("mime").unwrap_or(&Value::String(String::new())))
                        .starts_with("image/") =>
                {
                    let filename = part
                        .get("filename")
                        .filter(|v| truthy(v))
                        .cloned()
                        .unwrap_or_else(|| Value::String("image".into()));
                    self.images.push(json!({
                        "filename": filename,
                        "mime": part.get("mime").cloned().unwrap_or(Value::Null),
                        "url": part.get("url").cloned().unwrap_or(Value::Null),
                    }));
                }
                _ => {}
            }
        }
    }

    /// Run one assistant message's final parts through the live mapper.
    fn project_assistant_message(&mut self, info: &Map<String, Value>, parts: &Map<String, Value>) {
        let agent = info.get("agent").and_then(Value::as_str);
        self.query_mode |= agent == Some(QUERY_AGENT);
        for part in parts.values().filter_map(Value::as_object) {
            match part.get("type").and_then(Value::as_str) {
                Some("text") => {
                    let text = part.get("text").and_then(Value::as_str).unwrap_or_default();
                    let hidden = part.get("synthetic").is_some_and(truthy)
                        || part.get("ignored").is_some_and(truthy);
                    let text = strip_block_markers(without_working_notes(text, agent));
                    if !text.is_empty() && !hidden {
                        let text = format!("{}{text}", self.state.hidden_break_before(&text));
                        let shown = self.state.shape_text(&text);
                        self.state.emit_text_delta(&shown, &mut self.frames);
                        // One text part is one block: never carry its tail into the next part.
                        self.state.flush_text_buffer(&mut self.frames);
                    }
                }
                Some("tool") => {
                    let status = obj(part.get("state"))
                        .and_then(|s| s.get("status"))
                        .and_then(Value::as_str);
                    if let (Some("completed" | "error"), Some(state)) =
                        (status, obj(part.get("state")))
                    {
                        // The live stream announced the call while it was running.
                        let mut running = part.clone();
                        let mut running_state = state.clone();
                        running_state.insert("status".into(), Value::String("running".into()));
                        running.insert("state".into(), Value::Object(running_state));
                        self.state.handle_tool_part(&running, &mut self.frames);
                    }
                    self.state.handle_tool_part(part, &mut self.frames);
                }
                _ => {}
            }
        }

        if let Some(error) = obj(info.get("error")) {
            if error.get("name").and_then(Value::as_str) == Some(ABORTED_ERROR) {
                self.aborted = true;
            } else {
                let message = obj(error.get("data"))
                    .and_then(|d| d.get("message"))
                    .filter(|v| truthy(v))
                    .or_else(|| error.get("name"))
                    .filter(|v| truthy(v));
                self.error = Some(message.map_or_else(|| DEFAULT_TURN_ERROR.to_string(), py_str));
            }
        }
    }

    fn keep_asked(&mut self, part: &Map<String, Value>) {
        let Some(meta) = obj(part.get("metadata")) else {
            return;
        };
        if let Some(window) = obj(meta.get(ASKED_WINDOW_KEY))
            && window.get("from").is_some_and(Value::is_i64)
            && window.get("to").is_some_and(Value::is_i64)
        {
            let mut kept = json!({"from": window["from"], "to": window["to"]});
            if let Some(relative) = window.get("relative").and_then(Value::as_str) {
                kept["relative"] = relative.chars().take(16).collect::<String>().into();
            }
            self.window = Some(kept);
        }
        if let Some(entry) = meta.get(ASKED_ENTRY_KEY).and_then(Value::as_str) {
            self.entry_kind = Some(entry.chars().take(32).collect());
        }
    }

    fn collect_v2_user(&mut self, message: &Map<String, Value>) {
        self.keep_asked(message);
        self.user_parts.push((user_text(message), false));
        let files = message.get("files").and_then(Value::as_array);
        for (index, file) in files.into_iter().flatten().enumerate() {
            let Some(file) = file.as_object() else {
                continue;
            };
            let mime = file
                .get("mime")
                .filter(|v| truthy(v))
                .map(py_str)
                .unwrap_or_default();
            let Some(data) = file.get("data").filter(|v| truthy(v)) else {
                continue;
            };
            if !mime.starts_with("image/") {
                continue;
            }
            let filename = file
                .get("name")
                .filter(|v| truthy(v))
                .cloned()
                .unwrap_or_else(|| Value::String(format!("image-{}", index + 1)));
            let url = format!("data:{mime};base64,{}", py_str(data));
            self.images
                .push(json!({"filename": filename, "mime": mime, "url": url}));
        }
    }

    /// A `steer` frame per chat steer `message` carries; false when it carries none.
    fn fold_chat_steers(&mut self, message: &Map<String, Value>) -> bool {
        let steers = parse_chat_steers(&user_text(message));
        let sent_at = created_us(message);
        for steer in &steers {
            self.frames.push(json!({
                "type": "steer",
                "steer_id": steer.steer_id,
                "text": steer.text,
                "sent_at": sent_at.unwrap_or(steer.at_us),
            }));
            self.pending_steers.push(steer.steer_id.clone());
        }
        !steers.is_empty()
    }

    /// The `steer` frames of an [STEER_UNREAD_RECORD]: steers that never became a message.
    fn fold_withdrawn_steers(&mut self, data: &Map<String, Value>) {
        let steers = data.get("steers").and_then(Value::as_array);
        for steer in steers.into_iter().flatten().filter_map(Value::as_object) {
            let (Some(steer_id), Some(text)) = (
                steer.get("steer_id").and_then(Value::as_str),
                steer.get("text").and_then(Value::as_str),
            ) else {
                continue;
            };
            self.frames
                .push(json!({"type": "steer", "steer_id": steer_id, "text": text}));
            self.withdrawn_steers.push(steer_id.to_string());
        }
    }

    /// The `navigation_action` frames of a [NAVIGATION_RECORD], each object linked once.
    fn fold_record_links(&mut self, data: &Map<String, Value>) {
        let links = data.get("links").and_then(Value::as_array);
        for link in links.into_iter().flatten().filter_map(Value::as_object) {
            let navigates = link.get("type").and_then(Value::as_str) == Some(NAVIGATION_ACTION)
                && link.get("action").is_some_and(truthy);
            if navigates && self.state.first_showing(link) {
                self.frames.push(Value::Object(link.clone()));
            }
        }
    }

    /// Run one settled 2.x message through the live mapper, as o2-ai's `messages_to_events`.
    fn project_v2_message(&mut self, message: &Map<String, Value>) {
        let kind = message.get("type").and_then(Value::as_str);
        if kind == Some("assistant") && !self.pending_steers.is_empty() {
            // As rca_ledger: a steer is read once an assistant message follows it.
            let read_at = created_us(message);
            for steer_id in std::mem::take(&mut self.pending_steers) {
                self.frames
                    .push(json!({"type": "steer_read", "steer_id": steer_id, "read_at": read_at}));
            }
        }
        if kind == Some("assistant") {
            let agent = message.get("agent").and_then(Value::as_str);
            self.query_mode |= agent == Some(QUERY_AGENT);
            let content = message.get("content").and_then(Value::as_array);
            for item in content.into_iter().flatten().filter_map(Value::as_object) {
                match item.get("type").and_then(Value::as_str) {
                    Some("text") => {
                        let text = match item.get("text") {
                            Some(Value::String(text)) => Some(text.as_str()),
                            Some(other) if truthy(other) => None,
                            _ => Some(""),
                        };
                        if let Some(text) = text {
                            let text = strip_block_markers(without_working_notes(text, agent));
                            let text = format!("{}{text}", self.state.hidden_break_before(&text));
                            let shown = self.state.shape_text(&text);
                            self.state.emit_text_delta(&shown, &mut self.frames);
                        }
                        // One text item is one block: never carry its tail into the next.
                        self.state.flush_text_buffer(&mut self.frames);
                    }
                    Some("tool") => self.state.v2_tool(item, &mut self.frames),
                    _ => {}
                }
            }
        }
        let error = obj(message.get("error"));
        let said = |e: &Map<String, Value>| {
            e.get("message")
                .filter(|v| truthy(v))
                .or_else(|| e.get("type").filter(|v| truthy(v)))
                .map(py_str)
                .unwrap_or_default()
        };
        match (kind, message.get("outcome").and_then(Value::as_str), error) {
            (Some("idle"), Some("interrupted"), _) => self.aborted = true,
            // A failure without an error object still fails the turn, as the live stream does.
            (Some("idle"), Some("failed"), error) => {
                self.error = Some(error.map(said).unwrap_or_default());
                self.error_cause = Some(ProviderFailure::of(message.get("error")));
            }
            (Some("assistant"), _, Some(error)) => {
                if error.get("type").and_then(Value::as_str) == Some("aborted") {
                    self.aborted = true;
                } else {
                    self.error = Some(said(error));
                    self.error_cause = Some(ProviderFailure::of(message.get("error")));
                }
            }
            _ => {}
        }
        if self.error.as_deref() == Some("") {
            self.error = Some(DEFAULT_TURN_ERROR.to_string());
        }
    }

    fn user_text(&self) -> String {
        let joined = self
            .user_parts
            .iter()
            .filter(|(text, injected)| !injected && !text.is_empty())
            .map(|(text, _)| text.as_str())
            .collect::<Vec<_>>()
            .join("\n\n");
        py_strip(&joined).to_string()
    }

    fn into_value(mut self, o2_session_id: &str) -> Value {
        // The stream's last flush shows a refusal no later write superseded.
        self.state.release_memory_retry(&mut self.frames);
        // Ahead of the turn's closing frames, where the live stream names them.
        if !self.withdrawn_steers.is_empty() || !self.pending_steers.is_empty() {
            let mut frame = json!({"type": "steer_unread", "steer_ids": self.withdrawn_steers});
            if !self.pending_steers.is_empty() {
                frame["pending_ids"] = json!(self.pending_steers);
            }
            self.frames.push(frame);
            self.withdrawn_steers = Vec::new();
            self.pending_steers = Vec::new();
        }
        let error = self
            .error
            .as_deref()
            .map(|text| error_frame(text, self.error_cause.as_ref()));
        if let Some(frame) = &error {
            self.frames.push(frame.clone());
        } else if !self.aborted && !self.state.pending_deletes.is_empty() {
            self.frames
                .push(delete_card(&self.state.pending_deletes, o2_session_id));
        }
        if error.is_none() && !self.aborted && !self.query_mode {
            self.frames.extend(self.state.findings_frame());
            if !self.state.follow_ups.is_empty() {
                let items = std::mem::take(&mut self.state.follow_ups);
                self.frames
                    .push(json!({"type": "follow_ups", "items": items}));
            }
        }
        let terminal = if self.aborted {
            "cancelled"
        } else {
            "complete"
        };
        self.frames.push(json!({"type": terminal}));
        let text = self.user_text();
        let mut user = json!({"text": text, "images": self.images});
        if let Some(window) = self.window {
            user["window"] = window;
        }
        if let Some(entry_kind) = self.entry_kind {
            user["entry_kind"] = entry_kind.into();
        }
        json!({
            "user_message_id": self.user_message_id,
            "created": self.created,
            "user": user,
            "frames": self.frames,
            "error": error.as_ref().map(|f| f["message"].clone()),
            "error_code": error.as_ref().map(|f| f["code"].clone()),
            "first_seq": self.seqs.map(|(low, _)| low),
            "last_seq": self.seqs.map(|(_, high)| high),
        })
    }
}

/// The event log folded to each message's latest info and each part's final snapshot.
#[derive(Default)]
pub(crate) struct Folded {
    pub(crate) title: Option<String>,
    pub(crate) last_seq: i64,
    pub(crate) infos: Map<String, Value>,
    pub(crate) parts: HashMap<String, Map<String, Value>>,
    /// Message id to the `(min, max)` seq of the events about it.
    pub(crate) spans: HashMap<String, (i64, i64)>,
}

impl Folded {
    /// Both record generations, a 2.x message as its 1.x view unless the 1.x events hold it.
    pub(crate) fn fold(events: &[DurableEvent]) -> Self {
        let mut folded = Self::fold_v1(events);
        let held: HashSet<String> = folded.infos.keys().cloned().collect();
        for event in events {
            let Some(message) = record_message(event) else {
                continue;
            };
            let Some(legacy) = LegacyMessage::of(message, None) else {
                continue;
            };
            if held.contains(&legacy.id) {
                continue;
            }
            let parts = legacy.parts.into_iter().filter_map(|part| {
                let id = part.get("id").and_then(Value::as_str)?.to_string();
                Some((id, Value::Object(part)))
            });
            folded.parts.insert(legacy.id.clone(), parts.collect());
            folded
                .infos
                .insert(legacy.id.clone(), Value::Object(legacy.info));
            folded.cover(&legacy.id, event.seq);
        }
        folded
    }

    /// The 1.x events only; `last_seq` still covers every event.
    fn fold_v1(events: &[DurableEvent]) -> Self {
        let mut folded = Folded {
            last_seq: -1,
            ..Default::default()
        };
        for event in events {
            folded.last_seq = folded.last_seq.max(event.seq);
            if is_v2_record(event) {
                continue;
            }
            let empty = Map::new();
            let data = match &event.data {
                Value::Object(m) => m,
                v if !truthy(v) => &empty,
                _ => continue,
            };
            folded.apply(event.seq, live_type(&event.event_type), data);
        }
        folded
    }

    fn apply(&mut self, seq: i64, etype: &str, data: &Map<String, Value>) {
        let empty = Map::new();
        match etype {
            "session.updated" => {
                let info = obj(data.get("info")).unwrap_or(&empty);
                if let Some(title) = info.get("title").and_then(generated_title) {
                    self.title = Some(title);
                }
            }
            "message.updated" => {
                let info = obj(data.get("info")).unwrap_or(&empty);
                let (Some(id), Some(role)) = (truthy_key(info.get("id")), info.get("role")) else {
                    return;
                };
                if !truthy(role) {
                    return;
                }
                self.infos.insert(id.clone(), Value::Object(info.clone()));
                self.parts.entry(id.clone()).or_default();
                self.cover(&id, seq);
            }
            "message.part.updated" => {
                let part = obj(data.get("part")).unwrap_or(&empty);
                let (Some(pid), Some(mid)) = (
                    truthy_key(part.get("id")),
                    truthy_key(part.get("messageID")),
                ) else {
                    return;
                };
                self.parts
                    .entry(mid.clone())
                    .or_default()
                    .insert(pid, Value::Object(part.clone()));
                self.cover(&mid, seq);
            }
            "message.part.removed" => {
                let mid = truthy_key(data.get("messageID")).unwrap_or_default();
                let pid = truthy_key(data.get("partID")).unwrap_or_default();
                if let Some(parts) = self.parts.get_mut(&mid) {
                    parts.shift_remove(&pid);
                }
                if !mid.is_empty() {
                    self.cover(&mid, seq);
                }
            }
            "message.removed" => {
                let mid = truthy_key(data.get("messageID")).unwrap_or_default();
                self.infos.shift_remove(&mid);
                if !mid.is_empty() {
                    self.cover(&mid, seq);
                }
            }
            _ => {}
        }
    }

    fn cover(&mut self, msg_id: &str, seq: i64) {
        let span = self.spans.entry(msg_id.to_string()).or_insert((seq, seq));
        *span = (span.0.min(seq), span.1.max(seq));
    }
}

/// Who reads a stored transcript; the owner reads it as stored.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Audience {
    Owner,
    Viewer,
    /// A viewer of a `redact_tools` share: tool names and counts, no tool data.
    ViewerRedacted,
}

/// What else a share's reader may not see.
#[derive(Debug, Default, Clone, Copy)]
pub struct ReaderView<'a> {
    /// `{call_id: {reason, stream}}` of the steps on streams the reader cannot read.
    pub hidden: Option<&'a Map<String, Value>>,
    pub hide_attachments: bool,
}

/// A delete the agent asked the user to confirm.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeleteRequest {
    /// The tool call id; empty when the record has none.
    pub call: String,
    /// When (epoch ms) the tool asked; `None` for a record without times.
    pub asked_at: Option<i64>,
    /// When (epoch ms) it can no longer be answered; `None` keeps only the turn window.
    pub expires_at: Option<i64>,
}

impl DeleteRequest {
    /// A request read from a row whose event cannot be parsed, timed by the row's write.
    pub fn unreadable(written_ms: i64) -> Self {
        Self {
            call: String::new(),
            asked_at: Some(written_ms),
            expires_at: Some(written_ms.saturating_add(DELETE_CONFIRMATION_TTL_MS)),
        }
    }

    pub fn live(&self, now_ms: i64) -> bool {
        self.expires_at.is_none_or(|at| at > now_ms)
    }
}

/// One displayable cell of a preview row: its column, its full key and its raw value.
struct PreviewCell<'a> {
    column: String,
    name: String,
    value: &'a Value,
}

/// o2-ai's `project_events` output for ascending events, plus each turn's `first_seq`/`last_seq`.
/// `o2_session_id` is the chat's, so a delete card gets the id the live stream gave it; a call of
/// one of `toolsets` shows as `toolset · tool`, any other under its own name.
pub fn project(events: &[DurableEvent], o2_session_id: &str, toolsets: &ToolsetNames) -> Value {
    let folded = Folded::fold_v1(events);
    let mut turns = project_v1(&folded, toolsets);
    let mut title = folded.title.clone();
    if events.iter().any(is_v2_record) {
        let (v2_turns, v2_title) = project_v2(events, &folded.infos, toolsets);
        turns.extend(v2_turns);
        title = v2_title.or(title);
        // Only a log holding 2.x records is ordered by creation, so a 1.x chat projects as before.
        turns.sort_by(|a, b| created_order(&a.created, &b.created));
    }
    let turns: Vec<Value> = turns
        .into_iter()
        .map(|turn| turn.into_value(o2_session_id))
        .collect();
    json!({"turns": turns, "title": title, "last_seq": folded.last_seq})
}

/// [`redact_turns`] on a projection (`{"turns": [...]}`) or a bare list of turns.
pub fn redact(projected: &mut Value) {
    match projected {
        Value::Object(m) => {
            if let Some(Value::Array(turns)) = m.get_mut("turns") {
                redact_turns(turns);
            }
        }
        Value::Array(turns) => redact_turns(turns),
        _ => {}
    }
}

/// K6: keep assistant text and tool names; drop tool data, navigation targets and provider errors.
pub fn redact_turns(turns: &mut [Value]) {
    for turn in turns {
        keep_inline_images(turn);
        if let Some(error) = turn.get_mut("error").filter(|e| !e.is_null()) {
            *error = Value::String(DEFAULT_TURN_ERROR.into());
        }
        let Some(Value::Array(frames)) = turn.get_mut("frames") else {
            continue;
        };
        frames.retain(|frame| !REDACTED_DROPPED_FRAMES.contains(&frame_type(frame)));
        for frame in frames.iter_mut() {
            redact_frame(frame);
        }
    }
}

/// Clears user image urls that are not inline `data:image/` urls, so a viewer fetches nothing.
pub fn keep_inline_images(turn: &mut Value) {
    let Some(Value::Array(images)) = turn.get_mut("user").and_then(|u| u.get_mut("images")) else {
        return;
    };
    for image in images.iter_mut().filter_map(Value::as_object_mut) {
        let inline = image
            .get("url")
            .and_then(Value::as_str)
            .is_some_and(|url| url.starts_with("data:image/"));
        if !inline {
            image.insert("url".into(), Value::Null);
        }
    }
}

/// The deletes awaiting confirmation in a 1.x or 2.x record.
pub fn delete_confirmation_requests(event_type: &str, data: &Value) -> Vec<DeleteRequest> {
    record_parts(event_type, data)
        .iter()
        .filter_map(|part| delete_request(part))
        .collect()
}

/// The stored turns as `audience` reads them; every viewer audience is model-name scrubbed.
pub fn for_audience(turns: &mut [Value], audience: Audience, view: &ReaderView<'_>) {
    if audience == Audience::Owner {
        return;
    }
    if audience == Audience::ViewerRedacted {
        redact_turns(turns);
    }
    for turn in turns.iter_mut() {
        keep_inline_images(turn);
        if view.hide_attachments {
            hide_attachments(turn);
        }
        let Some(Value::Array(frames)) = turn.get_mut("frames") else {
            scrub_value(turn, 0);
            continue;
        };
        for frame in frames.iter_mut() {
            let hidden = frame
                .get("call_id")
                .and_then(Value::as_str)
                .is_some_and(|id| view.hidden.is_some_and(|h| h.contains_key(id)));
            if hidden {
                redact_frame(frame);
            }
            keep_decision_only(frame);
        }
        scrub_value(turn, 0);
    }
}

/// Removes the rows of list steps, whose objects each carry their own permission, from a share.
pub fn drop_list_previews(turns: &mut [Value]) {
    let frames = turns
        .iter_mut()
        .filter_map(|turn| turn.get_mut("frames").and_then(Value::as_array_mut))
        .flatten();
    for frame in frames {
        let tool = frame
            .get("tool")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let listed = STREAMLESS_TOOLS.contains(&tool) && !UNLISTED_STREAMLESS_TOOLS.contains(&tool);
        if listed
            && frame_type(frame) == "tool_result"
            && let Some(map) = frame.as_object_mut()
        {
            map.remove("response");
        }
    }
}

/// [`keep_usage_credits`] on every frame of `turns`; a recorded chat may hold o2-ai's counters.
pub fn drop_usage_counts(turns: &mut [Value]) {
    let frames = turns
        .iter_mut()
        .filter_map(|turn| turn.get_mut("frames").and_then(Value::as_array_mut))
        .flatten()
        .filter_map(Value::as_object_mut);
    for frame in frames {
        keep_usage_credits(frame);
    }
}

/// Keeps only `credits` in a `usage` or `complete` frame's `usage`; token counts stay server-side.
pub fn keep_usage_credits(frame: &mut Map<String, Value>) {
    let kind = frame.get("type").and_then(Value::as_str);
    if !matches!(kind, Some("usage" | "complete")) {
        return;
    }
    if let Some(Value::Object(usage)) = frame.get_mut("usage") {
        usage.retain(|key, _| key == "credits");
    }
}

/// `text` with model ids replaced the way viewer transcripts read them.
pub fn scrub_model_names(text: &str) -> String {
    let (pattern, replacement) = &*MODEL_NAME;
    pattern
        .replace_all(text, NoExpand(replacement.as_str()))
        .into_owned()
}

/// A user message's typed text and its attachment block names, as the web client splits them.
pub fn split_attachment_blocks(text: &str) -> (String, Vec<String>) {
    let nonced = split_nonced_blocks(text);
    if !nonced.1.is_empty() {
        return nonced;
    }
    let names: Vec<String> = LEGACY_BLOCK
        .captures_iter(text)
        .filter_map(|c| c.get(1).map(|m| m.as_str().trim().to_string()))
        .collect();
    let rest = LEGACY_BLOCK.replace_all(text, "");
    (rest.trim().to_string(), names)
}

/// `text` with every attachment block, parsed or not, replaced by `[Attached {kind} hidden]`.
pub fn hide_attachment_blocks(text: &str) -> String {
    let (typed, mut names) = split_attachment_blocks(text);
    let (typed, unparsed) = cut_at_block_opener(&typed);
    if let Some(name) = unparsed {
        names.insert(0, name);
    }
    if names.is_empty() {
        return text.to_string();
    }
    let markers: Vec<String> = names
        .iter()
        .map(|name| {
            let kind = name.strip_suffix(TRUNCATED_SUFFIX).unwrap_or(name);
            format!("[Attached {} hidden]", kind.to_lowercase())
        })
        .collect();
    [typed, markers.join("\n")]
        .into_iter()
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n")
}

/// `(call_id, (type, stream))` per stream a data step reads; `None` when it cannot be told.
pub fn step_streams(turns: &[Value]) -> Vec<(String, Option<(String, String)>)> {
    let mut steps = Vec::new();
    for frame in turns
        .iter()
        .filter_map(|t| t.get("frames").and_then(Value::as_array))
        .flatten()
        .filter(|f| f.get("type").and_then(Value::as_str) == Some("tool_call"))
    {
        let Some(call_id) = frame.get("call_id").and_then(Value::as_str) else {
            continue;
        };
        let tool = frame
            .get("tool")
            .and_then(Value::as_str)
            .unwrap_or_default();
        if STREAMLESS_TOOLS.contains(&tool) {
            continue;
        }
        let places = obj(frame.get("context"))
            .map(step_places)
            .unwrap_or_default();
        if places.is_empty() {
            steps.push((call_id.to_string(), None));
        }
        steps.extend(places.into_iter().map(|p| (call_id.to_string(), Some(p))));
    }
    steps
}

/// What a chat search finds of projected turns: each turn's steers, then its answer.
pub fn search_text(turns: &[Value]) -> String {
    let mut parts = Vec::new();
    for frames in turns
        .iter()
        .filter_map(|t| t.get("frames").and_then(Value::as_array))
    {
        let steers = frames
            .iter()
            .filter(|f| frame_type(f) == "steer")
            .filter_map(|f| f.get("text").and_then(Value::as_str));
        parts.extend(steers.map(str::to_string));
        parts.push(answer_text(frames));
    }
    parts.retain(|part| !part.trim().is_empty());
    parts.join("\n")
}

/// Inserts a `confirmation_resolved` frame after the request each recorded decision answers.
pub fn attach_decisions(turn: &mut Value, decisions: &[Value]) {
    let Some(Value::Array(frames)) = turn.get_mut("frames") else {
        return;
    };
    for (n, decision) in decisions.iter().filter_map(Value::as_object).enumerate() {
        let id = decision
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty());
        let resolved: Vec<&str> = frames
            .iter()
            .filter(|f| frame_type(f) == CONFIRMATION_RESOLVED)
            .filter_map(|f| f.get("id").and_then(Value::as_str))
            .collect();
        let unanswered = |f: &Value| {
            frame_type(f) == CONFIRMATION_REQUIRED
                && f.get("id")
                    .and_then(Value::as_str)
                    .is_none_or(|fid| !resolved.contains(&fid))
        };
        // Live ids may differ from projected ones, so an unmatched id takes the oldest open one.
        let asked = id
            .and_then(|id| {
                // A delete card's own id is its batch's; the client answers it by its call id.
                frames.iter().position(|f| {
                    frame_type(f) == CONFIRMATION_REQUIRED
                        && ["id", "call_id"]
                            .iter()
                            .any(|k| f.get(*k).and_then(Value::as_str) == Some(id))
                })
            })
            .or_else(|| frames.iter().position(unanswered));
        let at = match asked {
            Some(i) => {
                i + 1
                    + frames[i + 1..]
                        .iter()
                        .take_while(|f| frame_type(f) == CONFIRMATION_RESOLVED)
                        .count()
            }
            None => frames.len() - trailing_terminal(frames),
        };
        let frame = resolved_frame(decision, asked.map(|i| &mut frames[i]), n);
        frames.insert(at, frame);
    }
}

pub fn attach_card_outcomes(turn: &mut Value, cards: &[Value], now: i64) {
    let Some(Value::Array(frames)) = turn.get_mut("frames") else {
        return;
    };
    for frame in frames.iter_mut().filter_map(Value::as_object_mut) {
        if frame.get("error_type").and_then(Value::as_str) != Some(APPROVAL_PENDING) {
            continue;
        }
        let id = frame.get("approval_id").and_then(Value::as_str);
        let Some(card) = cards
            .iter()
            .find(|c| id.is_some() && c["id"].as_str() == id)
        else {
            continue;
        };
        let Some((success, error_type, message)) = card_outcome(card, now) else {
            continue;
        };
        let tool = frame
            .get("tool")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let message = message.unwrap_or_else(|| format!("{tool} completed successfully"));
        frame.insert("success".into(), success.into());
        frame.insert("message".into(), redact_internal_details(&message).into());
        match error_type {
            Some(error_type) => frame.insert("error_type".into(), error_type.into()),
            None => frame.shift_remove("error_type"),
        };
    }
}

/// Rebuilds a query builder turn's end frame, which o2-ai only streams and never stores.
pub fn attach_query_frame(turn: &mut Value) {
    let Some(Value::Array(frames)) = turn.get_mut("frames") else {
        return;
    };
    if frames.iter().any(|f| frame_type(f) == QUERY_FRAME) {
        return;
    }
    let Some(frame) = query_frame(frames) else {
        return;
    };
    frames.insert(frames.len() - trailing_terminal(frames), frame);
}

/// The 1.x turns: each user message, answered by the assistant messages naming it as parent.
fn project_v1(folded: &Folded, toolsets: &ToolsetNames) -> Vec<Turn> {
    let empty = Map::new();
    let mut turns: HashMap<&str, usize> = HashMap::new();
    let mut projected: Vec<Turn> = Vec::new();
    for (msg_id, info) in &folded.infos {
        let Some(info) = info.as_object() else {
            continue;
        };
        if info.get("role").and_then(Value::as_str) != Some("user") {
            continue;
        }
        let mut turn = Turn {
            user_message_id: info.get("id").cloned().unwrap_or(Value::Null),
            created: obj(info.get("time"))
                .and_then(|t| t.get("created"))
                .cloned()
                .unwrap_or(Value::Null),
            state: StreamState {
                toolsets: toolsets.clone(),
                ..Default::default()
            },
            ..Default::default()
        };
        turn.cover(folded.spans.get(msg_id));
        turn.collect_user_parts(folded.parts.get(msg_id).unwrap_or(&empty));
        turns.insert(msg_id, projected.len());
        projected.push(turn);
    }

    for (msg_id, info) in &folded.infos {
        let Some(info) = info.as_object() else {
            continue;
        };
        if info.get("role").and_then(Value::as_str) != Some("assistant") {
            continue;
        }
        let parent = truthy_key(info.get("parentID")).unwrap_or_default();
        if let Some(&index) = turns.get(parent.as_str()) {
            let turn = &mut projected[index];
            turn.cover(folded.spans.get(msg_id));
            turn.project_assistant_message(info, folded.parts.get(msg_id).unwrap_or(&empty));
        }
    }
    projected
}

/// The 2.x turns and generated title; `held` is the 1.x messages, whose 2.x copies are skipped.
fn project_v2(
    events: &[DurableEvent],
    held: &Map<String, Value>,
    toolsets: &ToolsetNames,
) -> (Vec<Turn>, Option<String>) {
    let mut title = None;
    // As o2-ai's dict: a re-recorded message keeps its first position and takes its latest record.
    let mut messages: Vec<(String, &Map<String, Value>)> = Vec::new();
    let mut slots: HashMap<String, usize> = HashMap::new();
    let mut spans: HashMap<String, (i64, i64)> = HashMap::new();
    // Each record o2-ai wrote, after the messages logged before it.
    let mut withdrawn: Vec<(usize, i64, &Map<String, Value>)> = Vec::new();
    let mut after_user = 0;
    for event in events {
        let Value::Object(data) = &event.data else {
            continue;
        };
        let kind = event.event_type.as_str();
        if kind == STEER_UNREAD_RECORD || kind == STEER_DELIVERED_RECORD {
            withdrawn.push((messages.len(), event.seq, data));
            continue;
        }
        if kind == NAVIGATION_RECORD {
            // Written at the prompt's admission, so a reply captured with it still follows it.
            withdrawn.push((after_user, event.seq, data));
            continue;
        }
        if let (SESSION_CREATED | SESSION_UPDATED, Some(info)) = (kind, obj(data.get("info"))) {
            if let Some(generated) = info.get("title").and_then(generated_title) {
                title = Some(generated);
            }
            continue;
        }
        let Some(message) = obj(data.get("message")).filter(|_| kind == MESSAGE_UPDATED) else {
            continue;
        };
        let Some(msg_id) = message.get("id").filter(|v| truthy(v)).map(py_str) else {
            continue;
        };
        if held.contains_key(&msg_id) {
            continue;
        }
        let span = spans
            .entry(msg_id.clone())
            .or_insert((event.seq, event.seq));
        *span = (span.0.min(event.seq), span.1.max(event.seq));
        match slots.get(&msg_id) {
            Some(&slot) => messages[slot].1 = message,
            None => {
                if message.get("type").and_then(Value::as_str) == Some("user") {
                    after_user = messages.len() + 1;
                }
                slots.insert(msg_id.clone(), messages.len());
                messages.push((msg_id, message));
            }
        }
    }

    withdrawn.sort_by_key(|(at, ..)| *at);
    let mut turns: Vec<Turn> = Vec::new();
    let mut withdrawn = withdrawn.into_iter().peekable();
    for (index, (msg_id, message)) in messages.into_iter().enumerate() {
        fold_records_before(&mut turns, &mut withdrawn, index);
        let is_user = message.get("type").and_then(Value::as_str) == Some("user");
        // A message the user added mid-turn belongs to the turn it was read in.
        if let (true, Some(turn)) = (is_user, turns.last_mut())
            && turn.fold_chat_steers(message)
        {
            turn.cover(spans.get(&msg_id));
            continue;
        }
        if is_user {
            let mut turn = Turn {
                user_message_id: Value::String(msg_id.clone()),
                created: obj(message.get("time"))
                    .and_then(|t| t.get("created"))
                    .cloned()
                    .unwrap_or(Value::Null),
                state: StreamState {
                    toolsets: toolsets.clone(),
                    ..Default::default()
                },
                ..Default::default()
            };
            turn.collect_v2_user(message);
            turns.push(turn);
        } else if let Some(turn) = turns.last_mut() {
            turn.project_v2_message(message);
        } else {
            continue;
        }
        if let Some(turn) = turns.last_mut() {
            turn.cover(spans.get(&msg_id));
        }
    }
    fold_records_before(&mut turns, &mut withdrawn, usize::MAX);
    (turns, title)
}

/// Folds each record o2-ai wrote before message `index` into the turn it closed; only an
/// [STEER_UNREAD_RECORD] or a [NAVIGATION_RECORD] adds frames.
fn fold_records_before<'a>(
    turns: &mut [Turn],
    records: &mut std::iter::Peekable<impl Iterator<Item = (usize, i64, &'a Map<String, Value>)>>,
    index: usize,
) {
    while let Some((_, seq, data)) = records.next_if(|(at, ..)| *at <= index) {
        if let Some(turn) = turns.last_mut() {
            turn.fold_withdrawn_steers(data);
            turn.fold_record_links(data);
            turn.cover(Some(&(seq, seq)));
        }
    }
}

/// A 2.x message's `time.created` (ms) in µs.
fn created_us(message: &Map<String, Value>) -> Option<i64> {
    obj(message.get("time"))
        .and_then(|t| t.get("created"))
        .and_then(Value::as_i64)
        .map(|ms| ms.saturating_mul(1000))
}

/// o2-ai's turn order: by the user message's creation, turns without one last.
fn created_order(a: &Value, b: &Value) -> std::cmp::Ordering {
    let key = |created: &Value| {
        let at = if truthy(created) {
            created.as_f64().unwrap_or(0.0)
        } else {
            0.0
        };
        (created.is_null(), at)
    };
    let ((a_null, a_at), (b_null, b_at)) = (key(a), key(b));
    a_null.cmp(&b_null).then(a_at.total_cmp(&b_at))
}

fn redact_frame(frame: &mut Value) {
    let Some(map) = frame.as_object_mut() else {
        return;
    };
    let kind = map.get("type").and_then(Value::as_str).unwrap_or_default();
    if kind == "error" {
        map.insert("error".into(), Value::String(DEFAULT_TURN_ERROR.into()));
        return;
    }
    if kind == NAVIGATION_ACTION {
        map.retain(|k, _| REDACTED_NAVIGATION_KEYS.contains(&k.as_str()));
        map.insert("label".into(), REDACTED_NAVIGATION_LABEL.into());
        return;
    }
    if kind == "step" {
        let label = map
            .get("tool")
            .and_then(Value::as_str)
            .map(tool_description)
            .or_else(|| map.get("kind").and_then(Value::as_str).map(str::to_string))
            .unwrap_or_default();
        let call_id = map.get("call_id").cloned();
        map.retain(|k, _| REDACTED_STEP_KEYS.contains(&k.as_str()));
        map.insert("label".into(), label.into());
        if let Some(call_id) = call_id {
            map.insert("params".into(), json!({ "call_id": call_id }));
        }
        return;
    }
    if kind == CONFIRMATION_REQUIRED {
        let total = approval_total(map);
        map.retain(|k, _| REDACTED_APPROVAL_KEYS.contains(&k.as_str()));
        map.insert("total".into(), total.into());
        return;
    }
    if kind != "tool_call" && kind != "tool_result" {
        return;
    }
    let tool = map
        .get("tool")
        .and_then(Value::as_str)
        .unwrap_or("unknown")
        .to_string();
    let mut kept = Map::new();
    kept.insert("type".into(), Value::String(kind.to_string()));
    kept.insert("tool".into(), Value::String(tool.clone()));
    if kind == "tool_call" {
        kept.insert("message".into(), Value::String(tool_description(&tool)));
    } else {
        let success = map.get("success").and_then(Value::as_bool).unwrap_or(false);
        let message = if success {
            format!("{tool} completed successfully")
        } else {
            format!("{tool} failed")
        };
        kept.insert("success".into(), Value::Bool(success));
        kept.insert("message".into(), Value::String(message));
        // Counts say how much was found, never what.
        if let Some(summary) =
            obj(map.get("summary")).filter(|m| !m.is_empty() && m.values().all(Value::is_number))
        {
            kept.insert("summary".into(), Value::Object(summary.clone()));
        }
    }
    if let Some(call_id) = map.get("call_id") {
        kept.insert("call_id".into(), call_id.clone());
    }
    *map = kept;
}

/// Pairs `decision` with the request it answers, naming the request when it had no id.
fn resolved_frame(decision: &Map<String, Value>, asked: Option<&mut Value>, n: usize) -> Value {
    let id = asked
        .as_ref()
        .and_then(|f| f.get("id").and_then(Value::as_str).map(str::to_string))
        .or_else(|| {
            decision
                .get("id")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .filter(|id| !id.is_empty())
        .unwrap_or_else(|| format!("decision-{n}"));
    if let Some(Value::Object(asked)) = asked {
        asked
            .entry("id")
            .or_insert_with(|| Value::String(id.clone()));
    }
    let mut frame = Map::new();
    frame.insert("type".into(), CONFIRMATION_RESOLVED.into());
    frame.insert("id".into(), id.into());
    frame.insert(
        "approved".into(),
        decision
            .get("approved")
            .cloned()
            .unwrap_or(Value::Bool(false)),
    );
    for key in ["by", "at", "scope", "items"] {
        if let Some(value) = decision.get(key).filter(|v| !v.is_null()) {
            frame.insert(key.into(), value.clone());
        }
    }
    Value::Object(frame)
}

/// The answer a turn's frames show: its `message_delta` text, in order.
fn answer_text(frames: &[Value]) -> String {
    frames
        .iter()
        .filter(|f| frame_type(f) == "message_delta")
        .filter_map(|f| f.get("content").and_then(Value::as_str))
        .collect()
}

/// The answer's last fenced query, validated only by a successful run of that same text.
fn query_frame(frames: &[Value]) -> Option<Value> {
    let answer = answer_text(frames);
    let (language, text) = QUERY_BLOCK
        .captures_iter(&answer)
        .filter_map(|block| {
            let fenced = block[1].to_ascii_lowercase();
            let (_, language) = QUERY_LANGUAGES.iter().find(|(tag, _)| *tag == fenced)?;
            let text = block[2].trim();
            (!text.is_empty()).then(|| (*language, text.to_string()))
        })
        .last()?;
    let validated = query_ran(frames, &text);
    Some(json!({
        "type": QUERY_FRAME,
        "language": language,
        "text": text,
        "validated": validated,
    }))
}

/// Whether the newest step that ran `text` succeeded.
fn query_ran(frames: &[Value], text: &str) -> bool {
    let wanted = normal_query(text);
    let ran: Vec<&str> = frames
        .iter()
        .filter(|f| frame_type(f) == "tool_call")
        .filter(|f| {
            obj(f.get("context")).is_some_and(|context| {
                QUERY_STEP_KEYS
                    .iter()
                    .filter_map(|key| context.get(*key).and_then(Value::as_str))
                    .any(|query| normal_query(query) == wanted)
            })
        })
        .filter_map(|f| f.get("call_id").and_then(Value::as_str))
        .collect();
    frames
        .iter()
        .rev()
        .filter(|f| frame_type(f) == "tool_result")
        .find(|f| {
            f.get("call_id")
                .and_then(Value::as_str)
                .is_some_and(|id| ran.contains(&id))
        })
        .is_some_and(|f| f.get("success") == Some(&Value::Bool(true)))
}

/// `text` with runs of whitespace outside quotes made one space; quoted text is kept verbatim.
fn normal_query(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let (mut quote, mut escaped, mut gap) = (None, false, false);
    for c in text.chars() {
        if let Some(open) = quote {
            out.push(c);
            if escaped {
                escaped = false;
            } else if c == '\\' {
                escaped = true;
            } else if c == open {
                quote = None;
            }
            continue;
        }
        if c.is_whitespace() {
            gap = true;
            continue;
        }
        if gap && !out.is_empty() {
            out.push(' ');
        }
        gap = false;
        if matches!(c, '\'' | '"' | '`') {
            quote = Some(c);
        }
        out.push(c);
    }
    out.trim_end_matches(';').trim().to_string()
}

/// How many frames at the end are terminal (`complete`, `cancelled`, `error`).
fn trailing_terminal(frames: &[Value]) -> usize {
    frames
        .iter()
        .rev()
        .take_while(|f| TERMINAL_FRAMES.contains(&frame_type(f)))
        .count()
}

fn frame_type(frame: &Value) -> &str {
    frame
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or_default()
}

/// A viewer sees that a request was answered and how, never who answered or what was granted.
fn keep_decision_only(frame: &mut Value) {
    if frame_type(frame) != CONFIRMATION_RESOLVED {
        return;
    }
    if let Some(map) = frame.as_object_mut() {
        map.retain(|k, _| VIEWER_DECISION_KEYS.contains(&k.as_str()));
    }
}

/// o2-ai's `splits_open_block`: a break after `said` would land in a fenced block or a JSON string.
fn splits_open_block(said: &str) -> bool {
    let fence = said.split('\n').fold(None, next_fence_line);
    fence.is_some() || in_json_string(said)
}

/// o2-ai's `_next_fence`: the fenced block open after `line`, as `(marker char, run length)`.
fn next_fence_line(fence: Option<(char, usize)>, line: &str) -> Option<(char, usize)> {
    let indent = line.len() - line.trim_start_matches(' ').len();
    let rest = &line[indent.min(line.len())..];
    let Some(marker) = rest.chars().next().filter(|c| *c == '`' || *c == '~') else {
        return fence;
    };
    let run = rest.chars().take_while(|c| *c == marker).count();
    if indent > 3 || run < 3 {
        return fence;
    }
    let info = &rest[run..];
    match fence {
        // A backtick in a backtick fence's info string makes the line inline code instead.
        None => (marker != '`' || !info.contains('`')).then_some((marker, run)),
        Some((open, len)) if marker == open && run >= len && info.trim().is_empty() => None,
        open => open,
    }
}

/// o2-ai's `_in_json_string`: `text` starts a JSON answer and ends inside one of its strings.
fn in_json_string(text: &str) -> bool {
    let body = text.trim_start();
    if !body.starts_with(['{', '[']) {
        return false;
    }
    let (mut inside, mut escaped) = (false, false);
    for c in body.chars() {
        if escaped {
            escaped = false;
        } else if inside && c == '\\' {
            escaped = true;
        } else if c == '"' {
            inside = !inside;
        }
    }
    inside
}

/// Where `fence` opens at the start of a line; mid-line it is plain text.
fn fence_start(text: &str, before: Option<char>, fence: &str) -> Option<usize> {
    text.match_indices(fence).map(|(at, _)| at).find(|&at| {
        text[..at]
            .chars()
            .next_back()
            .or(before)
            .is_none_or(|previous| previous == '\n')
    })
}

/// A follow-ups block's next questions, cleaned as o2-ai's `follow_ups_frame` cleans them.
fn follow_ups_of(block: &str) -> Vec<String> {
    let text = py_strip(block);
    let text = text.strip_suffix(CODE_FENCE).unwrap_or(text);
    let Ok(Value::Array(body)) = config::utils::json::from_str::<Value>(text) else {
        return Vec::new();
    };
    let mut items: Vec<String> = Vec::new();
    for item in body.iter().filter_map(Value::as_str) {
        let words = item.split_whitespace().collect::<Vec<_>>().join(" ");
        let text: String = redact_internal_details(&words)
            .chars()
            .take(FOLLOW_UP_CHARS_MAX)
            .collect();
        if !text.is_empty() && !items.contains(&text) {
            items.push(text);
        }
    }
    items.truncate(FOLLOW_UPS_MAX);
    items
}

/// A findings block as its frame, only when it passes the schema the web client validates.
fn findings_body(block: &str) -> Option<Map<String, Value>> {
    let text = py_strip(block);
    let text = text.strip_suffix(CODE_FENCE).unwrap_or(text);
    let Ok(Value::Object(body)) = config::utils::json::from_str::<Value>(text) else {
        return None;
    };
    let mut frame = Map::new();
    frame.insert("type".into(), FINDINGS_FRAME.into());
    frame.extend(body);
    let frame = Value::Object(frame);
    if !fits_schema(&frame, &FINDINGS_SCHEMA) {
        return None;
    }
    match frame {
        Value::Object(frame) => Some(frame),
        _ => None,
    }
}

/// Whether `value` fits the JSON Schema subset findings.schema.json uses (as o2-ai's check).
fn fits_schema(value: &Value, schema: &Value) -> bool {
    let fits_value = schema.get("const").is_none_or(|expected| expected == value)
        && schema
            .get("enum")
            .and_then(Value::as_array)
            .is_none_or(|allowed| allowed.contains(value));
    fits_value
        && match value {
            Value::String(text) => fits_string(text, schema),
            Value::Array(items) => fits_array(items, schema),
            Value::Object(fields) => fits_object(fields, schema),
            _ => schema.get("type").is_none(),
        }
}

fn fits_string(text: &str, schema: &Value) -> bool {
    let chars = text.chars().count() as u64;
    has_type(schema, "string")
        && schema
            .get("minLength")
            .and_then(Value::as_u64)
            .is_none_or(|min| chars >= min)
        && schema
            .get("maxLength")
            .and_then(Value::as_u64)
            .is_none_or(|max| chars <= max)
}

fn fits_array(items: &[Value], schema: &Value) -> bool {
    has_type(schema, "array")
        && schema
            .get("maxItems")
            .and_then(Value::as_u64)
            .is_none_or(|max| items.len() as u64 <= max)
        && schema
            .get("items")
            .is_none_or(|item| items.iter().all(|value| fits_schema(value, item)))
}

fn fits_object(fields: &Map<String, Value>, schema: &Value) -> bool {
    let empty = Map::new();
    let properties = obj(schema.get("properties")).unwrap_or(&empty);
    let closed = schema.get("additionalProperties") == Some(&Value::Bool(false));
    has_type(schema, "object")
        && schema
            .get("required")
            .and_then(Value::as_array)
            .is_none_or(|keys| {
                keys.iter()
                    .filter_map(Value::as_str)
                    .all(|key| fields.contains_key(key))
            })
        && fields.iter().all(|(key, value)| {
            properties
                .get(key)
                .map_or(!closed, |property| fits_schema(value, property))
        })
}

fn has_type(schema: &Value, kind: &str) -> bool {
    schema
        .get("type")
        .and_then(Value::as_str)
        .is_none_or(|declared| declared == kind)
}

/// Replaces the user's attachment blocks with markers and drops the images.
fn hide_attachments(turn: &mut Value) {
    let Some(Value::Object(user)) = turn.get_mut("user") else {
        return;
    };
    if let Some(Value::String(text)) = user.get_mut("text") {
        *text = hide_attachment_blocks(text);
    }
    if user.contains_key("images") {
        user.insert("images".into(), Value::Array(Vec::new()));
    }
}

/// Model names go from every prose string and `model` keys go entirely; ids and enums stay.
fn scrub_value(value: &mut Value, depth: usize) {
    match value {
        Value::String(text) => {
            if MODEL_NAME.0.is_match(text) {
                *text = scrub_model_names(text);
            }
        }
        Value::Array(items) if depth <= SCRUB_MAX_DEPTH => {
            for item in items {
                scrub_value(item, depth + 1);
            }
        }
        Value::Object(map) if depth <= SCRUB_MAX_DEPTH => {
            map.retain(|k, _| !MODEL_KEYS.contains(&k.as_str()));
            for (key, item) in map.iter_mut() {
                if !SCRUB_SKIP_KEYS.contains(&key.as_str()) {
                    scrub_value(item, depth + 1);
                }
            }
        }
        _ => {}
    }
}

/// The trailing run of blocks under the last block's nonce; anything else stays typed text.
fn split_nonced_blocks(text: &str) -> (String, Vec<String>) {
    let lines: Vec<&str> = text.split('\n').collect();
    let mut names = Vec::new();
    let mut end = last_content_line(&lines, lines.len().checked_sub(1));
    let nonce = end
        .and_then(|e| NONCED_CLOSER.captures(lines[e]))
        .and_then(|c| c.get(1))
        .map(|m| m.as_str().to_string());
    while let (Some(nonce), Some(e)) = (nonce.as_deref(), end) {
        if e < 2 || lines[e] != format!("--- end [{nonce}] ---") {
            break;
        }
        let Some(opener) = NONCED_OPENER.captures(lines[e - 2]) else {
            break;
        };
        if opener.get(2).map(|m| m.as_str()) != Some(nonce) {
            break;
        }
        names.insert(0, opener[1].to_string());
        end = last_content_line(&lines, e.checked_sub(3));
    }
    if names.is_empty() {
        return (text.trim().to_string(), names);
    }
    let typed = end.map_or_else(String::new, |e| lines[..=e].join("\n"));
    (typed.trim().to_string(), names)
}

fn last_content_line(lines: &[&str], from: Option<usize>) -> Option<usize> {
    let mut i = from?;
    loop {
        if !lines[i].trim().is_empty() {
            return Some(i);
        }
        i = i.checked_sub(1)?;
    }
}

/// Streams a step's input names: its name keys and its SQL's tables; none when the SQL is
/// unreadable.
fn context_streams(context: &Map<String, Value>) -> Vec<String> {
    let mut streams: Vec<String> = STREAM_NAME_KEYS
        .iter()
        .filter_map(|k| context.get(*k).and_then(Value::as_str))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect();
    if let Some(sql) = context.get("sql").and_then(Value::as_str) {
        // A named stream does not vouch for the SQL, which may read another one.
        match config::meta::sql::resolve_stream_names(sql) {
            Ok(tables) if !tables.is_empty() => streams.extend(tables),
            _ => return Vec::new(),
        }
    }
    streams.sort();
    streams.dedup();
    streams
}

/// `(stream_type, stream)` of each stream a step's input names; none for a type no check covers.
fn step_places(context: &Map<String, Value>) -> Vec<(String, String)> {
    let stream_type = match context.get("stream_type").and_then(Value::as_str) {
        Some(t) if CHECKABLE_STREAM_TYPES.contains(&t) => t,
        Some(_) => return Vec::new(),
        None => context
            .get("type")
            .and_then(Value::as_str)
            .filter(|t| CHECKABLE_STREAM_TYPES.contains(t))
            .unwrap_or(DEFAULT_STREAM_TYPE),
    };
    context_streams(context)
        .into_iter()
        .map(|stream| (stream_type.to_string(), stream))
        .collect()
}

/// How many items an approval covers, as the web client counts them.
fn approval_total(approval: &Map<String, Value>) -> u64 {
    let len = |v: Option<&Value>| v.and_then(Value::as_array).map(|a| a.len() as u64);
    approval
        .get("total")
        .and_then(Value::as_u64)
        .or_else(|| len(approval.get("targets")))
        .or_else(|| len(approval.get("args").and_then(|a| a.get("items"))))
        .unwrap_or(0)
}

/// `text` before its first line that opens an attachment block, and that block's name.
fn cut_at_block_opener(text: &str) -> (String, Option<String>) {
    let lines: Vec<&str> = text.split('\n').collect();
    for (i, line) in lines.iter().enumerate() {
        let name = NONCED_OPENER
            .captures(line)
            .or_else(|| LEGACY_OPENER.captures(line))
            .map(|c| c[1].to_string())
            .filter(|name| name != "end");
        if name.is_some() {
            return (lines[..i].join("\n").trim().to_string(), name);
        }
    }
    (text.to_string(), None)
}

fn tool_description(tool: &str) -> String {
    TOOL_DESCRIPTIONS
        .iter()
        .find(|(name, _)| *name == tool)
        .map_or_else(
            || {
                // A malformed call can carry markup or free text as its name; never show it.
                if is_plain_tool_name(tool) {
                    format!("Executing {tool}")
                } else {
                    "Running a tool".to_string()
                }
            },
            |(_, d)| d.to_string(),
        )
}

// A toolset call is shown as "toolset · tool"; each side must still be a plain name.
fn is_plain_tool_name(tool: &str) -> bool {
    tool.split(" · ").all(|part| {
        !part.is_empty()
            && part
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
    })
}

fn generated_title(title: &Value) -> Option<String> {
    let stripped = py_strip(title.as_str()?);
    if stripped.is_empty()
        || PLACEHOLDER_TITLE_PREFIXES
            .iter()
            .any(|p| stripped.starts_with(p))
    {
        return None;
    }
    Some(stripped.to_string())
}

pub(crate) fn is_injected(part: &Map<String, Value>) -> bool {
    obj(part.get("metadata"))
        .and_then(|m| m.get(INJECTED_KEY))
        .is_some_and(|v| py_num_eq(v, 1))
}

pub(crate) fn strip_mcp_prefix(tool_name: &str) -> &str {
    match tool_name.split_once('_') {
        Some((prefix, rest)) if !rest.is_empty() && MCP_SERVER_PREFIXES.contains(&prefix) => rest,
        _ => tool_name,
    }
}

fn hidden_in_chat(tool_name: &str) -> bool {
    HIDDEN_TOOLS.contains(&tool_name) || HIDDEN_V2_TOOLS.contains(&tool_name)
}

/// What a toolset call shows instead of its part's name.
pub(crate) fn vendor_label((toolset, tool): (&str, &str)) -> String {
    format!("{toolset} · {tool}")
}

/// `vendor` is the part's own `(toolset, tool)`, for a toolset call.
fn resolve_tool_call(
    tool_name: &str,
    vendor: Option<(&str, &str)>,
    args: &Map<String, Value>,
) -> Option<(String, Map<String, Value>)> {
    if let Some(vendor) = vendor {
        return Some((vendor_label(vendor), args.clone()));
    }
    let tool_name = strip_mcp_prefix(tool_name);
    if hidden_in_chat(tool_name) {
        return None;
    }
    if tool_name == "tools_call" {
        let actual = strip_mcp_prefix(args.get("tool").and_then(Value::as_str).unwrap_or_default());
        if actual.is_empty() {
            return None;
        }
        let inner = obj(args.get("args")).cloned().unwrap_or_default();
        return Some((actual.to_string(), inner));
    }
    Some((tool_name.to_string(), args.clone()))
}

fn format_tool_call_event(
    tool_name: &str,
    vendor: Option<(&str, &str)>,
    args: &Map<String, Value>,
) -> Option<Map<String, Value>> {
    let (tool_name, args) = resolve_tool_call(tool_name, vendor, args)?;
    let mut message = tool_description(&tool_name);
    if tool_name == "StreamList" {
        let stream_type = py_strip(args.get("type").and_then(Value::as_str).unwrap_or_default());
        if !stream_type.is_empty() {
            let label = if stream_type.ends_with('s') {
                stream_type.trim_end_matches('s')
            } else {
                stream_type
            };
            message = format!("Listing {label} streams");
        }
    }
    let mut context = args.clone();
    let request_body = obj(args.get("request_body"));
    if tool_name == "testFunction" {
        if let Some(vrl) = request_body
            .and_then(|rb| rb.get("function"))
            .filter(|v| truthy(v))
        {
            context.insert("vrl".into(), vrl.clone());
        }
    } else if tool_name == "SearchSQL"
        && let Some(sql) = request_body
            .and_then(|rb| obj(rb.get("query")))
            .and_then(|q| q.get("sql"))
            .filter(|v| truthy(v))
    {
        context.insert("sql".into(), sql.clone());
    }
    let mut event = Map::new();
    event.insert("type".into(), Value::String("tool_call".into()));
    event.insert("tool".into(), Value::String(tool_name));
    event.insert("message".into(), Value::String(message));
    event.insert("context".into(), Value::Object(context));
    Some(event)
}

/// A text part without the toolset data markers the model copied into its answer; a marker
/// alone on its line goes with its line break.
fn without_working_notes<'a>(mut text: &'a str, agent: Option<&str>) -> &'a str {
    if agent != Some(AUTOBOT_AGENT) {
        return text;
    }
    // OpenCode keeps the original text; match the live stream's leading-note filter on reread.
    while WORKING_NOTE_PREFIX.is_match(text.trim_start()) {
        let visible = text.trim_start();
        text = WORKING_NOTE_END
            .find(visible)
            .map_or("", |ending| visible[ending.end()..].trim_start());
    }
    text
}

fn strip_block_markers(text: &str) -> String {
    if !text.contains('[') {
        return text.to_string();
    }
    // The part starts a line, so a marker opening it is alone on its line too.
    let led = format!("\n{text}");
    let lines = MARKER_LINE.replace_all(&led, "");
    MARKER_INLINE.replace_all(&lines[1..], "").into_owned()
}

/// opencode's `invalid` call with its error cut to the missing tool's name, since the error
/// it writes for a tool that doesn't exist lists every tool the agent has.
fn invalid_tool_input(input: &Map<String, Value>) -> Map<String, Value> {
    let name = match input.get("tool") {
        Some(Value::String(tool)) if !tool.trim().is_empty() => {
            tool.chars().take(INVALID_NAME_MAX).collect()
        }
        _ => "requested".to_string(),
    };
    let error = match input.get("error") {
        Some(Value::String(error))
            if !error.contains("unavailable tool") && !error.contains(TOOL_LIST) =>
        {
            error.clone()
        }
        _ => format!("Tool {name} is not available"),
    };
    let mut cut = Map::new();
    cut.insert("tool".into(), Value::String(name));
    cut.insert("error".into(), Value::String(error));
    cut
}

/// `update_memory` answers in one line ("Saved to org memory · rev 4"), which the chat shows as is.
fn memory_result_line(tool: &str, result: &Map<String, Value>) -> Option<String> {
    if tool != MEMORY_TOOL {
        return None;
    }
    let text = result.get("output")?.as_str()?;
    let line = text.trim().lines().next()?.trim();
    (!line.is_empty()).then(|| line.to_string())
}

fn format_tool_result_event(
    tool_name: &str,
    result: &Map<String, Value>,
    is_error: bool,
    call_info: Option<&CallInfo>,
) -> Option<Map<String, Value>> {
    let tool_name = strip_mcp_prefix(tool_name);
    if hidden_in_chat(tool_name) {
        return None;
    }
    if is_error
        && let Some(Value::String(error)) = result.get("error")
        && error.contains("requires user confirmation")
    {
        return None;
    }
    let actual_tool = strip_mcp_prefix(
        call_info
            .map(|c| c.tool.as_str())
            .filter(|t| !t.is_empty())
            .unwrap_or(tool_name),
    )
    .to_string();
    let call_args = call_info.map(|c| &c.args).filter(|a| !a.is_empty());

    if !is_error
        && (actual_tool.starts_with("cli_") || actual_tool.starts_with("custom_"))
        && result.contains_key("return_code")
    {
        return Some(format_exec_event(actual_tool, result, call_args));
    }

    let mut response_body = extract_mcp_response(result);
    if response_body.is_null() && is_error {
        response_body = Value::Object(result.clone());
    }

    let mut event = Map::new();
    event.insert("type".into(), Value::String("tool_result".into()));
    event.insert("tool".into(), Value::String(actual_tool.clone()));
    event.insert("success".into(), Value::Bool(!is_error));
    if let Some(unrun) = unrun_call(result, &response_body).filter(|_| !is_error) {
        event.insert("success".into(), Value::Bool(false));
        event.extend(unrun);
        return Some(scrub_event_text(event));
    }
    if is_error {
        let (message, error_type) = parse_error(&response_body, Some(result));
        let message = match message {
            Value::String(text) => Value::String(
                text.strip_suffix(REFUSED_ADVICE)
                    .map_or_else(|| text.clone(), str::to_string),
            ),
            other => other,
        };
        event.insert("error_type".into(), Value::String(error_type));
        event.insert("message".into(), message);
    } else if let Some(line) = memory_result_line(&actual_tool, result) {
        event.insert("message".into(), Value::String(line));
    } else {
        event.insert(
            "message".into(),
            Value::String(format!("{actual_tool} completed successfully")),
        );
    }

    if actual_tool == "SearchSQL" {
        // opencode hands over the bare JSON body, not the MCP content wrapper.
        if response_body.is_null()
            && !is_error
            && SQL_BODY_KEYS.iter().any(|key| result.contains_key(*key))
        {
            response_body = Value::Object(result.clone());
        }
        add_search_sql_details(&mut event, &response_body, is_error);
    } else if actual_tool == "testFunction" {
        add_test_function_details(&mut event, &response_body, call_args, is_error);
    }

    if !is_error
        && !event.contains_key("response")
        && let Some(preview) = preview_response(&actual_tool, result, response_body)
    {
        event.insert("response".into(), Value::Object(preview));
    }
    if let Some(args) = call_args
        && !is_error
    {
        event.insert("call_args".into(), Value::Object(args.clone()));
    }
    if let Some(query) = typed_query(&actual_tool, call_args) {
        event.insert("query".into(), query);
    }
    Some(scrub_event_text(event))
}

/// Frame fields of a completed call the approval guard stopped; it must not read as success.
fn unrun_call(result: &Map<String, Value>, response_body: &Value) -> Option<Map<String, Value>> {
    let raw = match response_body {
        Value::String(text) => Some(text.as_str()),
        _ => result.get("output").and_then(Value::as_str),
    };
    let text = raw.unwrap_or_default().trim();
    let mut fields = Map::new();
    if let Some(queued) = APPROVAL_MARKER.captures(text) {
        fields.insert("error_type".into(), APPROVAL_PENDING.into());
        fields.insert("approval_id".into(), queued[1].into());
        fields.insert(
            "message".into(),
            "Waiting for your approval. Nothing has changed yet.".into(),
        );
    } else if text.starts_with(REFUSED_PREFIX) {
        fields.insert("error_type".into(), POLICY_REFUSED.into());
        let message = text.strip_suffix(REFUSED_ADVICE).unwrap_or(text);
        fields.insert("message".into(), message.into());
    } else {
        return None;
    }
    Some(fields)
}

/// `(success, error_type, message)` of a decided card; `None` while it still waits.
fn card_outcome(card: &Value, now: i64) -> Option<(bool, Option<&'static str>, Option<String>)> {
    // A card past its expiry is expired before the purge marks it, as the pending flag says.
    let status = match card["status"].as_str().unwrap_or_default() {
        "pending" if card["expires_at"].as_i64().is_some_and(|at| at <= now) => "expired",
        status => status,
    };
    let resolved = &card["resolved"];
    let detail = resolved["detail"].as_str().map(str::to_string);
    let outcome = resolved["outcome"].as_str().unwrap_or(status);
    match (status, outcome) {
        ("pending", _) => None,
        ("expired", _) => Some((
            false,
            Some("approval_expired"),
            Some("The approval expired. Nothing was changed.".into()),
        )),
        ("approved", "approved") => Some((true, None, None)),
        ("approved", _) => Some((
            false,
            Some("approval_failed"),
            Some(detail.unwrap_or_else(|| "The change could not be applied.".into())),
        )),
        _ => Some((
            false,
            Some("approval_denied"),
            Some(detail.unwrap_or_else(|| "Declined. Nothing was changed.".into())),
        )),
    }
}

fn format_exec_event(
    tool: String,
    result: &Map<String, Value>,
    call_args: Option<&Map<String, Value>>,
) -> Map<String, Value> {
    let return_code = result.get("return_code").cloned().unwrap_or(Value::Null);
    let text_of = |key: &str| {
        result
            .get(key)
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string()
    };
    let (stdout, stderr) = (text_of("stdout"), text_of("stderr"));
    let truncated = result.get("truncated").is_some_and(truthy);
    let stdout_lines = count_lines(&stdout);
    let mut summary = Map::new();
    summary.insert("return_code".into(), return_code.clone());
    summary.insert("stdout_lines".into(), Value::from(stdout_lines));
    summary.insert("stderr_lines".into(), Value::from(count_lines(&stderr)));
    if truncated {
        summary.insert("truncated".into(), Value::Bool(true));
    }
    let success = py_num_eq(&return_code, 0);
    let message = if success {
        let suffix = if stdout_lines == 1 { "" } else { "s" };
        format!("Exited 0 ({stdout_lines} line{suffix} stdout)")
    } else {
        let stripped = py_strip(&stderr);
        let first_err: String = stripped
            .split(is_py_line_break)
            .next()
            .unwrap_or_default()
            .chars()
            .take(FIRST_ERR_CHARS)
            .collect();
        if first_err.is_empty() {
            format!("Exited {}", py_str(&return_code))
        } else {
            format!("Exited {}: {first_err}", py_str(&return_code))
        }
    };
    let mut event = Map::new();
    event.insert("type".into(), Value::String("tool_result".into()));
    event.insert("tool".into(), Value::String(tool));
    event.insert("success".into(), Value::Bool(success));
    event.insert("message".into(), Value::String(message));
    event.insert("summary".into(), Value::Object(summary));
    if let Some(args) = call_args {
        event.insert("call_args".into(), Value::Object(args.clone()));
    }
    scrub_event_text(event)
}

fn add_search_sql_details(event: &mut Map<String, Value>, body: &Value, is_error: bool) {
    let response = match body {
        Value::Object(body) => {
            let mut formatted = Map::new();
            let hits = body.get("hits").cloned().unwrap_or(Value::Array(vec![]));
            if truthy(&hits) {
                formatted.insert(
                    "hits".into(),
                    redacted_rows("hits", &hits, SEARCH_SQL_MAX_HITS),
                );
                if py_len(&hits) > SEARCH_SQL_MAX_HITS {
                    formatted.insert("hits_truncated".into(), Value::Bool(true));
                }
            }
            let total = body
                .get("total")
                .cloned()
                .unwrap_or_else(|| Value::from(py_len(&hits)));
            formatted.insert("total".into(), total);
            if let Some(took) = body.get("took") {
                formatted.insert("took".into(), took.clone());
            }
            Value::Object(formatted)
        }
        Value::String(_) => parse_error(body, None).0,
        other => other.clone(),
    };
    event.insert("response".into(), response);
    let Some(body) = body.as_object().filter(|_| !is_error) else {
        return;
    };
    if let Some(chart) = body.get("hits").and_then(search_sql_chart) {
        event.insert("chart_series".into(), chart);
    }
    let mut summary = Map::new();
    if let Some(total) = body.get("total") {
        summary.insert("count".into(), total.clone());
    } else if let Some(Value::Array(hits)) = body.get("hits") {
        summary.insert("count".into(), Value::from(hits.len()));
    } else if !body.contains_key("hits") {
        summary.insert("count".into(), Value::from(0));
    }
    if let Some(took) = body.get("took") {
        summary.insert("took".into(), took.clone());
    }
    if summary.is_empty() {
        return;
    }
    if let Some(count) = summary.get("count") {
        let suffix = if py_num_eq(count, 1) { "" } else { "s" };
        event.insert(
            "message".into(),
            Value::String(format!("Found {} result{suffix}", py_str(count))),
        );
    }
    event.insert("summary".into(), Value::Object(summary));
}

fn chart_timestamp(value: &Value) -> Option<i64> {
    if let Some(number) = value.as_i64() {
        return (10_i64.pow(15)..10_i64.pow(17))
            .contains(&number)
            .then_some(number);
    }
    let text = value.as_str()?;
    text.as_bytes().get(4).filter(|&&byte| byte == b'-')?;
    parse_str_to_timestamp_micros(text).ok()
}

fn search_sql_chart(hits: &Value) -> Option<Value> {
    let rows: Vec<_> = hits
        .as_array()?
        .iter()
        .filter_map(Value::as_object)
        .collect();
    let mut columns = BTreeMap::<&str, Vec<&Value>>::new();
    for row in &rows {
        for (key, value) in row.iter().filter(|(_, val)| !val.is_null()) {
            columns.entry(key).or_default().push(value);
        }
    }
    let mut times = Vec::new();
    let mut numbers = Vec::new();
    let mut labels = Vec::new();
    for (column, values) in columns {
        if values.iter().all(|value| chart_timestamp(value).is_some()) {
            times.push((column, values));
        } else if values.iter().all(|value| value.is_number()) {
            numbers.push(column);
        } else {
            labels.push(column);
        }
    }
    let time = chart_time_column(&times)?;
    numbers.extend(times.iter().filter_map(|(column, values)| {
        (*column != time && values.iter().all(|value| value.is_number())).then_some(*column)
    }));
    collect_chart_series(&rows, time, &numbers, &labels)
}

fn chart_time_column<'a>(candidates: &[(&'a str, Vec<&Value>)]) -> Option<&'a str> {
    if let [(only, _)] = candidates {
        return Some(only);
    }
    if candidates.iter().any(|(name, _)| *name == "_timestamp") {
        return Some("_timestamp");
    }
    let unique = |mut names: std::vec::IntoIter<&'a str>| {
        let first = names.next()?;
        names.next().is_none().then_some(first)
    };
    let hinted = candidates
        .iter()
        .map(|(name, _)| *name)
        .filter(|name| {
            name.to_ascii_lowercase()
                .split(|c: char| !c.is_ascii_alphanumeric())
                .any(|part| {
                    part == "ts"
                        || ["time", "histogram", "bucket"]
                            .iter()
                            .any(|h| part.contains(h))
                })
        })
        .collect::<Vec<_>>();
    unique(hinted.into_iter()).or_else(|| {
        unique(
            candidates
                .iter()
                .filter_map(|(name, values)| {
                    values.iter().any(|val| val.is_string()).then_some(*name)
                })
                .collect::<Vec<_>>()
                .into_iter(),
        )
    })
}

fn collect_chart_series(
    rows: &[&Map<String, Value>],
    time: &str,
    numbers: &[&str],
    labels: &[&str],
) -> Option<Value> {
    let mut series = BTreeMap::new();
    for row in rows {
        let Some(timestamp) = row
            .get(time)
            .and_then(|value| chart_timestamp(&kept_cell(time, value)))
        else {
            continue;
        };
        let label = labels
            .iter()
            .map(|column| {
                row.get(*column)
                    .filter(|value| !value.is_null())
                    .map_or_else(String::new, |value| py_str(&kept_cell(column, value)))
            })
            .collect::<Vec<_>>()
            .join(" / ");
        let group: Vec<_> = labels.iter().map(|column| row.get(*column)).collect();
        for &column in numbers {
            let Some(value) = row
                .get(column)
                .map(|value| kept_cell(column, value))
                .filter(Value::is_number)
            else {
                continue;
            };
            let name = if labels.is_empty() {
                column.into()
            } else if numbers.len() == 1 {
                label.clone()
            } else {
                format!("{label} / {column}")
            };
            let (series_group, points) = series
                .entry(name)
                .or_insert_with(|| (group.clone(), Vec::new()));
            if *series_group != group {
                return None;
            }
            points.push((timestamp, value));
            if series.len() > CHART_SERIES_LIMIT {
                return None;
            }
        }
    }
    if series.values().all(|(_, points)| points.len() < 2) {
        return None;
    }
    let series: Vec<_> = series
        .into_iter()
        .map(|(name, (_, mut points))| {
            points.sort_by_key(|(timestamp, _)| *timestamp);
            let start = points.len().saturating_sub(CHART_POINTS_LIMIT);
            let name: String = redact_preview_secrets(&name)
                .chars()
                .take(HIT_MAX_CHARS)
                .collect();
            json!({"name": name, "points": &points[start..]})
        })
        .collect();
    Some(json!({"x_unit": "us", "series": series}))
}

fn add_test_function_details(
    event: &mut Map<String, Value>,
    body: &Value,
    call_args: Option<&Map<String, Value>>,
    is_error: bool,
) {
    let request_body = call_args.and_then(|a| match a.get("request_body") {
        None => Some(Map::new()),
        Some(Value::Object(rb)) => Some(rb.clone()),
        Some(_) => None,
    });
    let mut formatted = Map::new();
    if let Some(rb) = &request_body {
        let events = rb.get("events").cloned().unwrap_or(Value::Array(vec![]));
        if truthy(&events) {
            formatted.insert(
                "input".into(),
                redacted_rows("input", &events, TEST_FUNCTION_MAX_INPUT_EVENTS),
            );
        }
    }
    if let Some(body) = body.as_object() {
        let results = body.get("results").cloned().unwrap_or(Value::Array(vec![]));
        if truthy(&results) {
            formatted.insert(
                "output".into(),
                redacted_rows("output", &results, TEST_FUNCTION_MAX_OUTPUT_RESULTS),
            );
        }
    }
    let response = if !formatted.is_empty() {
        Value::Object(formatted)
    } else if body.is_object() {
        redacted_hit(body)
    } else {
        Value::Null
    };
    event.insert("response".into(), response);

    let Some(body) = body.as_object().filter(|_| !is_error) else {
        return;
    };
    let mut summary = Map::new();
    let mut parts: Vec<String> = Vec::new();
    if let Some(Value::Array(events)) = request_body.as_ref().and_then(|rb| rb.get("events")) {
        let n = events.len();
        summary.insert("input_count".into(), Value::from(n));
        parts.push(format!("{n} input event{}", if n == 1 { "" } else { "s" }));
    } else if request_body
        .as_ref()
        .is_some_and(|rb| !rb.contains_key("events"))
    {
        summary.insert("input_count".into(), Value::from(0));
        parts.push("0 input events".to_string());
    }
    if let Some(Value::Array(results)) = body.get("results") {
        let n = results.len();
        summary.insert("output_count".into(), Value::from(n));
        parts.push(format!("{n} result{}", if n == 1 { "" } else { "s" }));
    }
    if summary.is_empty() {
        return;
    }
    event.insert("summary".into(), Value::Object(summary));
    if !parts.is_empty() {
        event.insert(
            "message".into(),
            Value::String(format!("Tested: {}", parts.join(", "))),
        );
    }
}

/// o2-ai's `_preview_response`: up to 10 rows of a list, or 12 fields of an object.
fn preview_response(
    tool: &str,
    result: &Map<String, Value>,
    response_body: Value,
) -> Option<Map<String, Value>> {
    let body = if !response_body.is_null() {
        response_body
    } else {
        match result.get("output") {
            Some(Value::Array(rows)) => Value::Array(rows.clone()),
            Some(_) => Value::Null,
            None => Value::Object(result.clone()),
        }
    };
    if !truthy(&body) {
        return None;
    }
    // A toolset tool arrives labelled `<toolset> · <tool>`; only the tool's own name says it lists.
    let own = tool.rsplit(" · ").next().unwrap_or(tool);
    let listing = body.is_array() || PREVIEW_LISTING_TOOL.is_match(own);
    match (&body, listing.then(|| listed_rows(&body)).flatten()) {
        (_, Some(rows)) => Some(list_preview(&body, rows)),
        (Value::Object(map), None) => Some(object_preview(map)),
        _ => None,
    }
}

fn listed_rows(body: &Value) -> Option<&Vec<Value>> {
    let map = match body {
        Value::Array(rows) => return Some(rows),
        Value::Object(map) => map,
        _ => return None,
    };
    if let Some(rows) = PREVIEW_LIST_KEYS
        .iter()
        .find_map(|key| map.get(*key).and_then(Value::as_array))
    {
        return Some(rows);
    }
    let mut lists = map.values().filter_map(|value| {
        value
            .as_array()
            .filter(|rows| !rows.is_empty() && rows.iter().all(Value::is_object))
    });
    match (lists.next(), lists.next()) {
        (Some(rows), None) => Some(rows),
        _ => None,
    }
}

fn list_preview(body: &Value, rows: &[Value]) -> Map<String, Value> {
    let flat: Vec<Vec<PreviewCell>> = rows.iter().take(PREVIEW_MAX_ITEMS).map(row_cells).collect();
    let mut columns = lead_first(
        flat.iter()
            .flat_map(|row| row.iter().map(|cell| cell.column.clone())),
    );
    columns.truncate(PREVIEW_MAX_COLUMNS);
    let total = body
        .get("total")
        .and_then(whole_number)
        .filter(|n| *n >= rows.len() as u64)
        .map_or_else(|| Value::from(rows.len()), Value::from);
    let items = flat
        .iter()
        .map(|row| {
            let by_column: HashMap<&str, &PreviewCell> = row
                .iter()
                .map(|cell| (cell.column.as_str(), cell))
                .collect();
            let kept = columns.iter().filter_map(|key| {
                let cell = by_column.get(key.as_str())?;
                preview_cell(&cell.name, cell.value).map(|value| (key.clone(), value))
            });
            Value::Object(kept.collect())
        })
        .collect();
    let mut out = Map::new();
    out.insert(
        "columns".into(),
        Value::Array(columns.into_iter().map(Value::String).collect()),
    );
    out.insert("items".into(), Value::Array(items));
    out.insert("total".into(), total);
    if let Some(took) = body.get("took").filter(|took| took.is_number()) {
        out.insert("took".into(), took.clone());
    }
    out
}

/// A row's displayable cells, still unredacted, so only the kept columns pay for redaction.
fn row_cells(row: &Value) -> Vec<PreviewCell<'_>> {
    let Value::Object(map) = row else {
        return if previewable(row) {
            vec![PreviewCell {
                column: "value".into(),
                name: "value".into(),
                value: row,
            }]
        } else {
            Vec::new()
        };
    };
    let mut out: Vec<PreviewCell> = Vec::new();
    let mut at: HashMap<String, usize> = HashMap::new();
    for (key, value) in js_entries(map) {
        let nested = match value {
            Value::Object(inner) => js_entries(inner),
            other => vec![("", other)],
        };
        for (inner, item) in nested.into_iter().filter(|(_, item)| previewable(item)) {
            let name = if inner.is_empty() {
                key.to_string()
            } else {
                format!("{key}.{inner}")
            };
            let column = cut(&name, PREVIEW_MAX_KEY_CHARS);
            let cell = PreviewCell {
                column: column.clone(),
                name,
                value: item,
            };
            match at.get(&column) {
                Some(&index) => out[index] = cell,
                None => {
                    at.insert(column, out.len());
                    out.push(cell);
                }
            }
        }
    }
    js_order(out, |cell| cell.column.as_str())
}

fn object_preview(body: &Map<String, Value>) -> Map<String, Value> {
    let inner = PREVIEW_VERSIONS
        .iter()
        .find_map(|key| body.get(*key).and_then(Value::as_object))
        .unwrap_or(body);
    let cells: Vec<(&str, &Value)> = js_entries(inner)
        .into_iter()
        .filter(|(_, value)| previewable(value))
        .collect();
    let by_key: HashMap<&str, &Value> = cells.iter().copied().collect();
    let fields = lead_first(cells.iter().map(|(key, _)| key.to_string()))
        .into_iter()
        .take(PREVIEW_MAX_FIELDS)
        .filter_map(|key| {
            let cell = preview_cell(&key, by_key[key.as_str()])?;
            Some(Value::Array(vec![
                Value::String(cut(&key, PREVIEW_MAX_KEY_CHARS)),
                cell,
            ]))
        })
        .collect();
    let mut out = Map::new();
    out.insert("fields".into(), Value::Array(fields));
    let mut lifted: HashSet<String> = HashSet::new();
    for (key, value) in body.iter().chain(inner.iter()) {
        let is_id = match value {
            Value::String(_) => true,
            Value::Number(n) => n.is_i64() || n.is_u64(),
            _ => false,
        };
        if !is_id || !PREVIEW_ID_KEY.is_match(key) || PREVIEW_SECRET_KEY.is_match(key) {
            continue;
        }
        let name = cut(key, PREVIEW_MAX_KEY_CHARS);
        if !lifted.contains(&name) && lifted.len() >= PREVIEW_MAX_IDS {
            continue;
        }
        if let Some(id) = preview_cell(key, value) {
            lifted.insert(name.clone());
            out.insert(name, id);
        }
    }
    out
}

/// Entries in JavaScript's key order: array-index keys ascending, then the rest as inserted.
fn js_entries(map: &Map<String, Value>) -> Vec<(&str, &Value)> {
    js_order(
        map.iter()
            .map(|(key, value)| (key.as_str(), value))
            .collect(),
        |(key, _)| key,
    )
}

fn js_order<T>(items: Vec<T>, key: impl Fn(&T) -> &str) -> Vec<T> {
    let (mut index, rest): (Vec<T>, Vec<T>) = items
        .into_iter()
        .partition(|item| array_index(key(item)).is_some());
    index.sort_by_key(|item| array_index(key(item)));
    index.extend(rest);
    index
}

/// The key as a JavaScript array index, which every object enumerates first.
fn array_index(key: &str) -> Option<u32> {
    let digits = !key.is_empty() && key.len() <= 10 && key.bytes().all(|b| b.is_ascii_digit());
    if !digits || (key.len() > 1 && key.starts_with('0')) {
        return None;
    }
    key.parse::<u64>()
        .ok()
        .filter(|n| *n < u64::from(u32::MAX))
        .map(|n| n as u32)
}

/// Keys in first-seen order, with the ones a reader looks for first moved to the front.
fn lead_first(keys: impl Iterator<Item = String>) -> Vec<String> {
    let mut known: HashSet<String> = HashSet::new();
    let seen: Vec<String> = keys.filter(|key| known.insert(key.clone())).collect();
    let mut ordered: Vec<String> = PREVIEW_LEAD_KEYS
        .iter()
        .filter(|lead| known.contains(**lead))
        .map(|lead| lead.to_string())
        .collect();
    ordered.extend(
        seen.into_iter()
            .filter(|key| !PREVIEW_LEAD_KEYS.contains(&key.as_str())),
    );
    ordered
}

fn previewable(value: &Value) -> bool {
    match value {
        Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => true,
        Value::Array(items) => !items.is_empty() && items.iter().all(Value::is_string),
        Value::Object(_) => false,
    }
}

/// A scalar masked by its key first, then cut and redacted; a list of strings joins; anything
/// nested is `None`.
fn preview_cell(key: &str, value: &Value) -> Option<Value> {
    preview_cell_within(key, value, PREVIEW_MAX_CHARS)
}

fn preview_cell_within(key: &str, value: &Value, max: usize) -> Option<Value> {
    let secret = PREVIEW_SECRET_KEY.is_match(key);
    let text = match value {
        Value::Number(_) if secret => return Some(Value::String(REDACTED.into())),
        Value::Null | Value::Bool(_) | Value::Number(_) => return Some(value.clone()),
        Value::String(text) => text.clone(),
        Value::Array(items) if previewable(value) => items
            .iter()
            .filter_map(Value::as_str)
            .collect::<Vec<_>>()
            .join(", "),
        _ => return None,
    };
    if secret && !text.is_empty() {
        return Some(Value::String(REDACTED.into()));
    }
    let scanned = redact_preview_text(key, &cut(&text, PREVIEW_SCAN_CHARS.max(2 * max)));
    Some(Value::String(cut(&scanned, max)))
}

fn redact_preview_text(key: &str, text: &str) -> String {
    let rewritten = PREVIEW_URL.captures(text).and_then(|url| {
        let tail = &url[4];
        if !PREVIEW_URL_KEY.is_match(key) && url.get(2).is_none() && !tail.contains('?') {
            return None;
        }
        let path = if tail.is_empty() || tail == "/" {
            String::new()
        } else {
            format!("/{REDACTED}")
        };
        Some(format!("{}{}{path}", &url[1], &url[3]))
    });
    let mut out = redact_preview_secrets(rewritten.as_deref().unwrap_or(text));
    for pattern in PREVIEW_SECRET_SHAPES.iter() {
        out = pattern
            .replace_all(&out, |c: &Captures| format!("{}{REDACTED}", &c[1]))
            .into_owned();
    }
    mask_signed_params(&out)
}

fn mask_signed_params(text: &str) -> String {
    let mut out = String::new();
    let mut at = 0;
    for param in SIGNED_PARAM.captures_iter(text) {
        let (whole, name) = (param.get(0).unwrap(), &param[1]);
        if whole.start() < at {
            continue;
        }
        let value = SIGNED_VALUE.find(&text[whole.end()..]);
        if let Some(value) = value
            && SIGNED_NAME.is_match(&percent_decoded(name).to_ascii_lowercase())
        {
            out.push_str(&text[at..whole.end()]);
            out.push_str(REDACTED);
            at = whole.end() + value.end();
        }
    }
    out.push_str(&text[at..]);
    out
}

/// `%XX` escapes as their low seven bits, which is all a parameter-name check reads.
fn percent_decoded(name: &str) -> String {
    let bytes = name.as_bytes();
    let mut out = String::new();
    let mut i = 0;
    while i < bytes.len() {
        let hex = (bytes[i] == b'%')
            .then(|| name.get(i + 1..i + 3))
            .flatten()
            .and_then(|h| u8::from_str_radix(h, 16).ok());
        match hex {
            Some(byte) => {
                out.push(char::from(byte & 0x7f));
                i += 3;
            }
            None => {
                out.push(char::from(bytes[i]));
                i += 1;
            }
        }
    }
    out
}

/// The first `limit` rows, each as the web shows a query row; a non-list is one cell.
fn redacted_rows(key: &str, rows: &Value, limit: usize) -> Value {
    match rows {
        Value::Array(items) => Value::Array(items.iter().take(limit).map(redacted_hit).collect()),
        other => kept_cell(key, other),
    }
}

/// A result row as the web shows it: each top-level value cut and redacted, nested ones as JSON.
fn redacted_hit(row: &Value) -> Value {
    let Value::Object(map) = row else {
        return kept_cell("value", row);
    };
    Value::Object(
        js_entries(map)
            .into_iter()
            .map(|(key, value)| (key.to_string(), kept_cell(key, value)))
            .collect(),
    )
}

fn kept_cell(key: &str, value: &Value) -> Value {
    let text = if previewable(value) {
        value.clone()
    } else {
        Value::String(js_ordered(value).to_string())
    };
    preview_cell_within(key, &text, HIT_MAX_CHARS).unwrap_or(Value::Null)
}

/// `value` with every object's keys in JavaScript's order, so it serializes as `JSON.stringify`.
fn js_ordered(value: &Value) -> Value {
    match value {
        Value::Object(map) => Value::Object(
            js_entries(map)
                .into_iter()
                .map(|(key, inner)| (key.to_string(), js_ordered(inner)))
                .collect(),
        ),
        Value::Array(items) => Value::Array(items.iter().map(js_ordered).collect()),
        other => other.clone(),
    }
}

/// A count a JavaScript client reads as an integer, including `42.0`.
fn whole_number(value: &Value) -> Option<u64> {
    value.as_u64().or_else(|| {
        value
            .as_f64()
            .filter(|n| n.fract() == 0.0 && *n >= 0.0 && *n < u64::MAX as f64)
            .map(|n| n as u64)
    })
}

fn cut(text: &str, max: usize) -> String {
    text.chars().take(max).collect()
}

/// The response body inside an MCP content wrapper; `Null` when there is none.
pub(crate) fn extract_mcp_response(result: &Map<String, Value>) -> Value {
    let Some(Value::Object(first)) = result
        .get("content")
        .and_then(Value::as_array)
        .and_then(|c| c.first())
    else {
        return Value::Null;
    };
    match first.get("text") {
        None => Value::Null,
        Some(Value::String(text)) => config::utils::json::from_str::<Value>(text)
            .unwrap_or_else(|_| Value::String(text.clone())),
        Some(other) => Value::String(py_str(other)),
    }
}

/// A clean error message (any JSON value) and error type from a tool's error body.
fn parse_error(body: &Value, raw_result: Option<&Map<String, Value>>) -> (Value, String) {
    let error_type = |code: Option<&Value>| match code {
        Some(code) if truthy(code) => format!("HTTP {}", py_str(code)),
        _ => "error".to_string(),
    };
    match body {
        Value::Object(body) => {
            let message = body
                .get("message")
                .cloned()
                .unwrap_or_else(|| Value::String("Tool execution failed".into()));
            return (message, error_type(body.get("code")));
        }
        Value::String(text) => {
            let parsed = text
                .find('{')
                .and_then(|start| config::utils::json::from_str::<Value>(&text[start..]).ok());
            if let Some(Value::Object(error)) = parsed {
                let message = error
                    .get("message")
                    .cloned()
                    .unwrap_or_else(|| body.clone());
                return (message, error_type(error.get("code")));
            }
            return (body.clone(), "error".to_string());
        }
        _ => {}
    }
    if let Some(raw) = raw_result {
        if let Some(Value::String(error)) = raw.get("error")
            && !error.is_empty()
        {
            return (Value::String(error.clone()), "mcp_error".into());
        }
        if let Some(Value::Object(first)) = raw
            .get("content")
            .and_then(Value::as_array)
            .and_then(|c| c.first())
            && let Some(text) = first.get("text").filter(|t| truthy(t))
        {
            return (Value::String(py_str(text)), "mcp_error".into());
        }
    }
    (
        Value::String("Tool execution failed".into()),
        "unknown".into(),
    )
}

fn scrub_event_text(mut event: Map<String, Value>) -> Map<String, Value> {
    for field in ["message", "response", "summary"] {
        if let Some(Value::String(text)) = event.get_mut(field) {
            *text = mask_signed_params(&redact_secrets(&redact_internal_details(text)));
        }
    }
    event
}

pub(crate) fn coerce_tool_output(output: Option<&Value>, metadata: Value) -> Map<String, Value> {
    let mut wrapped = Map::new();
    match output {
        Some(Value::Object(m)) => return m.clone(),
        Some(Value::String(text)) => {
            let text = strip_call_ref(text);
            let stripped = py_strip(text);
            if (stripped.starts_with('{') || stripped.starts_with('['))
                && let Ok(parsed) = config::utils::json::from_str::<Value>(stripped)
            {
                if let Value::Object(m) = parsed {
                    return m;
                }
                wrapped.insert("output".into(), parsed);
                return wrapped;
            }
            wrapped.insert("output".into(), Value::String(text.to_string()));
            if truthy(&metadata) {
                wrapped.insert("metadata".into(), metadata);
            }
        }
        None | Some(Value::Null) => {
            if let Value::Object(m) = metadata {
                return m;
            }
        }
        Some(other) => {
            wrapped.insert("output".into(), other.clone());
        }
    }
    wrapped
}

/// The delete awaiting the user's confirmation in this tool part, if any.
fn delete_request(part: &Map<String, Value>) -> Option<DeleteRequest> {
    let state = obj(part.get("state"))?;
    if state.get("status").and_then(Value::as_str) != Some("completed") {
        return None;
    }
    let tool = part.get("tool").and_then(Value::as_str).unwrap_or_default();
    let metadata = state
        .get("metadata")
        .filter(|v| truthy(v))
        .cloned()
        .unwrap_or_else(|| Value::Object(Map::new()));
    let result = coerce_tool_output(state.get("output"), metadata);
    if !is_delete_confirmation(&result, tool) {
        return None;
    }
    let call = [part.get("callID"), part.get("id")]
        .into_iter()
        .flatten()
        .find(|v| truthy(v))
        .map(py_str)
        .unwrap_or_default();
    let asked_at = span_end(state.get("time"), ["end", "start"]);
    Some(DeleteRequest {
        call,
        asked_at,
        expires_at: delete_expiry(&result, tool, asked_at),
    })
}

/// The first of a time span's `keys` (end key first) it holds, in epoch ms.
fn span_end(time: Option<&Value>, keys: [&str; 2]) -> Option<i64> {
    let time = obj(time)?;
    keys.into_iter()
        .find_map(|key| time.get(key).and_then(Value::as_i64))
}

/// When (epoch ms) a delete confirmation lapses: the sentinel's own positive `expires_at`, else
/// the time the tool asked plus the TTL; `None` for neither.
fn delete_expiry(
    result: &Map<String, Value>,
    tool_name: &str,
    asked_at: Option<i64>,
) -> Option<i64> {
    let sentinels = delete_sentinels(result, tool_name);
    let first = sentinels.first()?;
    let own = first
        .get("expires_at")
        .and_then(Value::as_i64)
        .filter(|at| *at > 0);
    own.or_else(|| Some(asked_at?.saturating_add(DELETE_CONFIRMATION_TTL_MS)))
}

fn is_delete_confirmation(result: &Map<String, Value>, tool_name: &str) -> bool {
    !delete_sentinels(result, tool_name).is_empty()
}

/// The valid `delete_confirmation` sentinels of an `o2_delete` result.
fn delete_sentinels<'a>(
    result: &'a Map<String, Value>,
    tool_name: &str,
) -> Vec<&'a Map<String, Value>> {
    if tool_name != O2_DELETE_TOOL {
        return Vec::new();
    }
    let is_sentinel = |m: &Map<String, Value>| {
        m.get("type").and_then(Value::as_str) == Some("delete_confirmation")
    };
    let mut candidates: Vec<&Map<String, Value>> = Vec::new();
    if is_sentinel(result) {
        candidates.push(result);
    }
    for key in ["delete_confirmation", "response"] {
        if let Some(nested) = obj(result.get(key)).filter(|m| is_sentinel(m)) {
            candidates.push(nested);
        }
    }
    candidates.retain(|item| {
        let has_type = item.get("resource_type").is_some_and(truthy);
        let has_id = !matches!(item.get("id"), None | Some(Value::Null))
            && item.get("id").and_then(Value::as_str) != Some("");
        has_type && has_id
    });
    candidates
}

/// o2-ai's end-of-turn card for the turn's queued deletes; `expires_at` 0 has no known expiry.
fn delete_card(items: &[Value], o2_session_id: &str) -> Value {
    let id = delete_batch_id(o2_session_id, items);
    // o2-ai sends 0 (no expiry); a reload must not offer a card the server no longer reports.
    let expires_at = items
        .iter()
        .filter_map(|it| it["expires_at"].as_i64())
        .max()
        .unwrap_or(0);
    let name = |it: &Value| py_str(&it["name"]);
    let kind = |it: &Value| py_str(&it["resource_type"]);
    let mut message = match items {
        [it] => format!(
            "Do you really want to delete the \"{}\" {}?",
            name(it),
            kind(it)
        ),
        _ => {
            let listing: Vec<String> = items
                .iter()
                .map(|it| format!("\"{}\" ({})", name(it), kind(it)))
                .collect();
            format!(
                "Do you really want to delete these {} resources: {}?",
                items.len(),
                listing.join("; ")
            )
        }
    };
    let widened: Vec<String> = items
        .iter()
        .filter(|it| widens_delete_scope(&it["params"]))
        .map(name)
        .collect();
    if !widened.is_empty() {
        let quoted: Vec<String> = widened.iter().map(|n| format!("\"{n}\"")).collect();
        message.push_str(&format!(
            " This also deletes everything associated with {} (delete_all).",
            quoted.join(", ")
        ));
    }
    let args: Vec<Value> = items
        .iter()
        .map(|it| json!({"resource_type": it["resource_type"], "name": it["name"], "id": it["id"], "params": it["params"]}))
        .collect();
    let targets: Vec<Value> = items
        .iter()
        .enumerate()
        .map(|(n, it)| {
            json!({"type": it["resource_type"], "id": py_str(&it["id"]), "name": it["name"], "key": format!("{id}:{n}")})
        })
        .collect();
    let mut card = json!({
        "type": CONFIRMATION_REQUIRED,
        "tool": O2_DELETE_TOOL,
        "args": {"items": args},
        "message": message,
        "id": id,
        "kind": "delete",
        "operation": "delete",
        "destructive": true,
        "targets": targets,
        "expires_at": expires_at,
        "editable": false,
        "grantable": false,
        "user_extends_left": USER_EXTENDS,
        "background_extends_left": BACKGROUND_EXTENDS,
    });
    if let [it] = items
        && let Some(call_id) = it["call_id"].as_str().filter(|c| !c.is_empty())
    {
        card["call_id"] = call_id.into();
    }
    if !widened.is_empty() {
        let impact: Vec<String> = widened
            .iter()
            .map(|n| format!("Also deletes everything associated with \"{n}\""))
            .collect();
        card["impact"] = impact.into();
    }
    card
}

/// o2-ai's `delete_batch_id`: the session and the calls, so a reload names the same card.
fn delete_batch_id(o2_session_id: &str, items: &[Value]) -> String {
    let keys = items.iter().map(|it| match it["call_id"].as_str() {
        Some(call) if !call.is_empty() => call.to_string(),
        _ => format!("{}:{}", py_str(&it["resource_type"]), py_str(&it["id"])),
    });
    let material = std::iter::once(o2_session_id.to_string())
        .chain(keys)
        .collect::<Vec<_>>()
        .join("\n");
    let digest = Sha256::digest(material.as_bytes());
    let hex: String = digest.iter().map(|b| format!("{b:02x}")).collect();
    format!("apr_{}", &hex[..20])
}

/// Whether delete `params` ask for more than the named resource.
fn widens_delete_scope(params: &Value) -> bool {
    match params.get("delete_all") {
        Some(Value::String(v)) => ["1", "true", "yes"].contains(&v.trim().to_lowercase().as_str()),
        Some(v) => truthy(v),
        None => false,
    }
}

/// Whether `typed_query` reads this tool's query.
pub(crate) fn is_query_tool(tool: &str) -> bool {
    let tool = strip_mcp_prefix(tool);
    SQL_TOOLS.contains(&tool) || PROMQL_TOOLS.contains(&tool) || TRACE_TOOLS.contains(&tool)
}

/// o2-ai's `typed_query` of a SQL, PromQL or traces step: `{language, text, stream?, ...}`.
pub(crate) fn typed_query(tool: &str, args: Option<&Map<String, Value>>) -> Option<Value> {
    let empty = Map::new();
    let mut args = args.unwrap_or(&empty);
    // A `tools_call` step records the wrapper `{tool, args}`; the query is in the inner args.
    if args.get("tool").is_some_and(Value::is_string)
        && let Some(inner) = obj(args.get("args"))
    {
        args = inner;
    }
    let tool = strip_mcp_prefix(tool);
    if SQL_TOOLS.contains(&tool) {
        let body = obj(args.get("request_body"));
        let query = body.and_then(|b| obj(b.get("query"))).unwrap_or(&empty);
        let text = text_arg(query, &["sql"]).or_else(|| text_arg(args, &["sql", "query"]));
        let text = decoded_sql(text, args, body);
        let span_of = |key: &str| {
            if query.contains_key(key) {
                query.get(key)
            } else {
                args.get(key)
            }
        };
        let mut typed = typed(
            "sql",
            text,
            args,
            None,
            (span_of("start_time"), span_of("end_time")),
        )?;
        if typed.get("stream").is_none()
            && let Some(found) = SQL_FROM.captures(typed["text"].as_str().unwrap_or_default())
        {
            let stream = found
                .get(1)
                .or_else(|| found.get(2))
                .map(|m| m.as_str().to_string());
            typed["stream"] = stream.into();
        }
        return Some(typed);
    }
    if PROMQL_TOOLS.contains(&tool) {
        // The POST variant nests its arguments in `request_body`, as o2-ai's `typed_query` reads.
        let mut merged = args.clone();
        if let Some(body) = obj(args.get("request_body")) {
            merged.extend(body.clone());
        }
        let either = |a: &str, b: &str| merged.get(a).or_else(|| merged.get(b));
        let text = text_arg(&merged, &["query", "promql"]);
        let span = (either("start", "time"), either("end", "time"));
        return typed("promql", text, &merged, Some("metrics"), span);
    }
    if TRACE_TOOLS.contains(&tool) {
        let text = text_arg(args, &["filter", "query", "sql"]);
        let span = (args.get("start_time"), args.get("end_time"));
        return typed("traces", text, args, Some("traces"), span);
    }
    None
}

fn typed(
    language: &str,
    text: Option<String>,
    args: &Map<String, Value>,
    default_stream_type: Option<&str>,
    span: (Option<&Value>, Option<&Value>),
) -> Option<Value> {
    let text = text.filter(|t| !t.is_empty())?;
    let mut typed = json!({"language": language, "text": text});
    if let Some(stream) = text_arg(args, &STREAM_NAME_KEYS) {
        typed["stream"] = stream.into();
    }
    if let Some(stream_type) =
        text_arg(args, &STREAM_TYPE_KEYS).or_else(|| default_stream_type.map(str::to_string))
    {
        typed["stream_type"] = stream_type.into();
    }
    if let (Some(from), Some(to)) = (span.0.and_then(micros), span.1.and_then(micros)) {
        typed["from"] = from.into();
        typed["to"] = to.into();
    }
    Some(typed)
}

fn text_arg(source: &Map<String, Value>, keys: &[&str]) -> Option<String> {
    keys.iter().find_map(|key| {
        source
            .get(*key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(str::to_string)
    })
}

/// The SQL as it runs: OpenObserve decodes it first when the call says `encoding: base64`.
fn decoded_sql(
    sql: Option<String>,
    args: &Map<String, Value>,
    body: Option<&Map<String, Value>>,
) -> Option<String> {
    use base64::Engine;
    let encoding = body
        .and_then(|b| b.get("encoding"))
        .filter(|v| truthy(v))
        .or_else(|| args.get("encoding"))
        .filter(|v| truthy(v))
        .map(py_str)
        .unwrap_or_default();
    let sql = sql?;
    if !encoding.eq_ignore_ascii_case("base64") {
        return Some(sql);
    }
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(&sql)
        .ok()?;
    let text = String::from_utf8(decoded).ok()?;
    let text = text.trim();
    (!text.is_empty()).then(|| text.to_string())
}

/// An absolute time in microseconds from seconds, milliseconds, microseconds or RFC 3339.
fn micros(value: &Value) -> Option<i64> {
    let number = match value {
        Value::String(text) => match text.trim().parse::<f64>() {
            Ok(n) => n,
            Err(_) => return rfc3339_micros(text),
        },
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                return positive_micros_int(i);
            }
            n.as_f64()?
        }
        _ => return None,
    };
    if !number.is_finite() || number <= 0.0 {
        return None;
    }
    let scaled = if number < SECONDS_MAX {
        number * 1_000_000.0
    } else if number < MILLIS_MAX {
        number * 1_000.0
    } else {
        number
    };
    Some(scaled as i64)
}

fn positive_micros_int(value: i64) -> Option<i64> {
    if value <= 0 {
        None
    } else if (value as f64) < SECONDS_MAX {
        value.checked_mul(1_000_000)
    } else if (value as f64) < MILLIS_MAX {
        value.checked_mul(1_000)
    } else {
        Some(value)
    }
}

fn rfc3339_micros(text: &str) -> Option<i64> {
    let text = text.replace('Z', "+00:00");
    if let Ok(at) = chrono::DateTime::parse_from_rfc3339(&text) {
        return Some(at.timestamp_micros());
    }
    [
        "%Y-%m-%dT%H:%M:%S%.f",
        "%Y-%m-%d %H:%M:%S%.f",
        "%Y-%m-%dT%H:%M",
        "%Y-%m-%d %H:%M",
    ]
    .iter()
    .find_map(|format| chrono::NaiveDateTime::parse_from_str(&text, format).ok())
    .map(|at| at.and_utc().timestamp_micros())
}

/// A first-party tool's `navigation_action` payload, forwarded verbatim.
fn navigation_frame(result: &Map<String, Value>, tool_name: &str) -> Option<Value> {
    let mut candidates: Vec<&Map<String, Value>> = Vec::new();
    if result.get("type").and_then(Value::as_str) == Some("navigation_action") {
        candidates.push(result);
    }
    let keys = ["navigation_action", "navigation"];
    candidates.extend(keys.iter().filter_map(|k| obj(result.get(*k))));
    if let Some(response) = obj(result.get("response")) {
        candidates.extend(keys.iter().filter_map(|k| obj(response.get(*k))));
    }
    let cand = candidates.into_iter().find(|c| {
        c.get("type").and_then(Value::as_str) == Some("navigation_action")
            && c.get("action").is_some_and(truthy)
    })?;
    // Tool output can carry customer data: only first-party tools may navigate.
    let first_party = tool_name == NAVIGATION_TOOL || tool_name.starts_with(FIRST_PARTY_MCP_PREFIX);
    first_party.then(|| Value::Object(cand.clone()))
}

pub(crate) fn is_permission_rejection(message: &str) -> bool {
    let low = message.to_lowercase();
    PERMISSION_REJECTION_MARKERS.iter().any(|m| low.contains(m))
}

pub(crate) fn extract_error_message(error: &Value) -> String {
    match error {
        Value::String(s) => s.clone(),
        Value::Object(m) => {
            let from_data = obj(m.get("data")).and_then(|d| {
                d.get("message")
                    .filter(|v| truthy(v))
                    .or_else(|| d.get("error"))
                    .filter(|v| truthy(v))
            });
            let message = from_data.or_else(|| {
                m.get("message")
                    .filter(|v| truthy(v))
                    .or_else(|| m.get("name"))
                    .filter(|v| truthy(v))
            });
            match message {
                Some(message) => py_str(message),
                None => py_dumps(error).chars().take(ERROR_DUMP_CHARS).collect(),
            }
        }
        other => py_str(other),
    }
}

/// o2-ai's 2.x error message: [`extract_error_message`], falling back to the error's `type`.
pub(crate) fn v2_error_message(error: &Value) -> String {
    let said = |m: &Map<String, Value>, keys: [&str; 2]| {
        keys.iter().any(|k| m.get(*k).is_some_and(truthy))
    };
    let type_only = error
        .as_object()
        .filter(|m| !said(m, ["message", "name"]))
        .filter(|m| !obj(m.get("data")).is_some_and(|d| said(d, ["message", "error"])))
        .and_then(|m| m.get("type"))
        .filter(|t| truthy(t));
    type_only.map_or_else(|| extract_error_message(error), py_str)
}

/// Char index up to which streamed text can be emitted without splitting a redacted term.
fn stream_split(text: &[char]) -> usize {
    let mut cut = text.len();
    for _ in 0..STREAM_HOLDBACK_WORDS {
        while cut > 0 && is_py_space(text[cut - 1]) {
            cut -= 1;
        }
        while cut > 0 && !is_py_space(text[cut - 1]) {
            cut -= 1;
        }
        if cut == 0 {
            return 0;
        }
    }
    cut
}

fn count_lines(text: &str) -> usize {
    if text.is_empty() {
        return 0;
    }
    text.matches('\n').count() + usize::from(!text.ends_with('\n'))
}

pub(crate) fn obj(value: Option<&Value>) -> Option<&Map<String, Value>> {
    value.and_then(Value::as_object)
}

/// A truthy JSON value as a map key (strings as themselves).
fn truthy_key(value: Option<&Value>) -> Option<String> {
    value.filter(|v| truthy(v)).map(|v| match v {
        Value::String(s) => s.clone(),
        other => format!("\u{0}{other}"),
    })
}

/// Python truthiness of a JSON value.
pub(crate) fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0),
        Value::String(s) => !s.is_empty(),
        Value::Array(a) => !a.is_empty(),
        Value::Object(o) => !o.is_empty(),
    }
}

/// Python `value == n` for a JSON value (`True == 1`, `1.0 == 1`).
fn py_num_eq(value: &Value, n: i64) -> bool {
    match value {
        Value::Bool(b) => i64::from(*b) == n,
        Value::Number(x) => x.as_f64() == Some(n as f64),
        _ => false,
    }
}

/// Python `str(value)` for a JSON value.
pub(crate) fn py_str(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Null => "None".into(),
        Value::Bool(true) => "True".into(),
        Value::Bool(false) => "False".into(),
        Value::Number(n) if n.is_i64() || n.is_u64() => n.to_string(),
        Value::Number(n) => n
            .as_f64()
            .map_or_else(|| n.to_string(), |f| format!("{f:?}")),
        other => py_dumps(other),
    }
}

/// Python `json.dumps(value)`: `", "`/`": "` separators and ASCII-only output.
fn py_dumps(value: &Value) -> String {
    let mut out = String::new();
    write_py_json(value, &mut out);
    out
}

fn write_py_json(value: &Value, out: &mut String) {
    match value {
        Value::String(s) => write_py_json_str(s, out),
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push_str(", ");
                }
                write_py_json(item, out);
            }
            out.push(']');
        }
        Value::Object(map) => {
            out.push('{');
            for (i, (k, v)) in map.iter().enumerate() {
                if i > 0 {
                    out.push_str(", ");
                }
                write_py_json_str(k, out);
                out.push_str(": ");
                write_py_json(v, out);
            }
            out.push('}');
        }
        other => out.push_str(&other.to_string()),
    }
}

fn write_py_json_str(s: &str, out: &mut String) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\u{8}' => out.push_str("\\b"),
            '\u{c}' => out.push_str("\\f"),
            c if !(' '..='~').contains(&c) => {
                let mut units = [0u16; 2];
                for unit in c.encode_utf16(&mut units) {
                    out.push_str(&format!("\\u{unit:04x}"));
                }
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

fn py_len(value: &Value) -> usize {
    match value {
        Value::Array(a) => a.len(),
        Value::String(s) => s.chars().count(),
        Value::Object(o) => o.len(),
        _ => 0,
    }
}

/// Python `str.isspace` for one char.
fn is_py_space(c: char) -> bool {
    c.is_whitespace() || ('\u{1c}'..='\u{1f}').contains(&c)
}

/// The line boundaries of Python `str.splitlines`.
fn is_py_line_break(c: char) -> bool {
    matches!(
        c,
        '\n' | '\r'
            | '\u{b}'
            | '\u{c}'
            | '\u{1c}'
            | '\u{1d}'
            | '\u{1e}'
            | '\u{85}'
            | '\u{2028}'
            | '\u{2029}'
    )
}

fn py_strip(text: &str) -> &str {
    text.trim_matches(is_py_space)
}

#[cfg(test)]
mod tests {
    use super::*;

    // o2-ai's tool_formatting and the web preview must agree: resultPreviewCases.ts holds a copy,
    // and rustParity.spec.ts keeps the two in sync.
    const PREVIEW_CASES: &str = r#"[
  {
    "name": "a destination keeps its host but not its webhook path or token",
    "tool": "GetDestination",
    "body": {
      "name": "sre-slack",
      "type": "http",
      "url": "https://hooks.slack.com/services/T0AAA/B0BBB/abcdefXYZ123",
      "method": "post",
      "skip_tls_verify": false,
      "headers": {
        "Authorization": "Bearer abc"
      },
      "template": "slack",
      "api_token": "tok-123",
      "destination_id": "dst1"
    },
    "preview": {
      "fields": [
        ["name", "sre-slack"],
        ["type", "http"],
        ["url", "https://hooks.slack.com/[redacted]"],
        ["method", "post"],
        ["skip_tls_verify", false],
        ["template", "slack"],
        ["api_token", "[redacted]"],
        ["destination_id", "dst1"]
      ],
      "name": "sre-slack",
      "destination_id": "dst1"
    }
  },
  {
    "name": "a listing masks secret columns and URL credentials",
    "tool": "ListUsers",
    "body": {
      "data": [
        {
          "email": "a@x.io",
          "password": "p1",
          "role": "admin",
          "config": {
            "token": "t",
            "url": "https://u:pw@db.example.com/x?k=1"
          }
        },
        {
          "email": "b@x.io",
          "password": "",
          "role": "viewer"
        }
      ]
    },
    "preview": {
      "columns": ["email", "password", "role", "config.token", "config.url"],
      "items": [
        {
          "email": "a@x.io",
          "password": "[redacted]",
          "role": "admin",
          "config.token": "[redacted]",
          "config.url": "https://db.example.com/[redacted]"
        },
        {
          "email": "b@x.io",
          "password": "",
          "role": "viewer"
        }
      ],
      "total": 2
    }
  },
  {
    "name": "at most 8 ids are lifted and a secret-named id never is",
    "tool": "GetThing",
    "body": {
      "id": "i0",
      "secret_id": "s9",
      "a_id": "1",
      "b_id": "2",
      "c_id": "3",
      "d_id": "4",
      "e_id": "5",
      "f_id": "6",
      "g_id": "7",
      "h_id": "8",
      "i_id": "9"
    },
    "preview": {
      "fields": [
        ["id", "i0"],
        ["secret_id", "[redacted]"],
        ["a_id", "1"],
        ["b_id", "2"],
        ["c_id", "3"],
        ["d_id", "4"],
        ["e_id", "5"],
        ["f_id", "6"],
        ["g_id", "7"],
        ["h_id", "8"],
        ["i_id", "9"]
      ],
      "id": "i0",
      "a_id": "1",
      "b_id": "2",
      "c_id": "3",
      "d_id": "4",
      "e_id": "5",
      "f_id": "6",
      "g_id": "7"
    }
  },
  {
    "name": "redaction runs before bounding, and long keys are cut",
    "tool": "GetReport",
    "body": {
      "title": "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx sk-abcdefghijklmnopqrstuvwx",
      "kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk_id": "vvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvv",
      "note": "sent Authorization: Bearer abc.def to the hook"
    },
    "preview": {
      "fields": [
        [
          "title",
          "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx [redacted"
        ],
        [
          "kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk",
          "vvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvv"
        ],
        ["note", "sent Authorization: [redacted] to the hook"]
      ],
      "kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk": "vvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvv"
    }
  },
  {
    "name": "a bare list of strings is redacted per row",
    "tool": "listValues",
    "body": ["a", "Bearer abcdef123456"],
    "preview": {
      "columns": ["value"],
      "items": [
        {
          "value": "a"
        },
        {
          "value": "Bearer [redacted]"
        }
      ],
      "total": 2
    }
  },
  {
    "name": "a joined list of strings under a secret key is masked whole",
    "tool": "GetServiceAccount",
    "body": {
      "name": "ci",
      "tokens": ["t1", "t2"],
      "roles": ["admin", "editor"],
      "user_id": 42,
      "enabled": true
    },
    "preview": {
      "fields": [
        ["name", "ci"],
        ["enabled", true],
        ["tokens", "[redacted]"],
        ["roles", "admin, editor"],
        ["user_id", 42]
      ],
      "name": "ci",
      "user_id": 42
    }
  },
  {
    "name": "a credential is masked by its key before its value, even a number, a JSON string or a signed URL in prose",
    "tool": "GetDestination",
    "body": {
      "name": "s3-sink",
      "access_key": "abc123secretvalue",
      "passcode": 123456,
      "headers": "{\"Authorization\": \"Bearer abc.def\", \"Cookie\": \"sid=abc123\", \"Accept\": \"*/*\"}",
      "config": "{\"private_key\": \"MIIabcdef\", \"region\": \"us-east-1\"}",
      "description": "Upload to https://bucket.example.com/obj?X-Amz-Date=1&sig=zz9secret&X-Amz-Signature=deadbeef now",
      "retries": 3,
      "enabled": true
    },
    "preview": {
      "fields": [
        ["name", "s3-sink"],
        ["enabled", true],
        ["access_key", "[redacted]"],
        ["passcode", "[redacted]"],
        ["headers", "{\"Authorization\": [redacted], \"Cookie\": [redacted], \"Accept\": \"*/*\"}"],
        ["config", "{\"private_key\": [redacted], \"region\": \"us-east-1\"}"],
        [
          "description",
          "Upload to https://bucket.example.com/obj?X-Amz-Date=1&sig=[redacted]&X-Amz-Signature=[redacted] now"
        ],
        ["retries", 3]
      ],
      "name": "s3-sink"
    }
  },
  {
    "name": "a secret straddling the display cut is still masked whole",
    "tool": "GetThing",
    "body": {
      "note": "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      "long": "yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy"
    },
    "preview": {
      "fields": [
        [
          "note",
          "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx [redacted]"
        ],
        [
          "long",
          "yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy"
        ]
      ]
    }
  },
  {
    "name": "numeric keys order columns the same way in every client",
    "tool": "ListThings",
    "body": {
      "list": [
        {
          "k1": "a",
          "k2": "b",
          "k3": "c",
          "17": 1,
          "9": {
            "a": 5
          },
          "2": 2,
          "k4": "d"
        }
      ]
    },
    "preview": {
      "columns": ["2", "17", "9.a", "k1", "k2", "k3"],
      "items": [
        {
          "2": 2,
          "17": 1,
          "9.a": 5,
          "k1": "a",
          "k2": "b",
          "k3": "c"
        }
      ],
      "total": 1
    }
  },
  {
    "name": "an escaped quote inside a quoted credential does not end it",
    "tool": "GetThing",
    "body": {
      "name": "probe-escaped",
      "headers": "{\"Cookie\": \"sid=ab\\\"SECRETTAIL1; x=1\", \"Accept\": \"*/*\"}",
      "config": "{\"password\": \"pa\\\"SECRETTAIL2\", \"region\": \"eu\"}",
      "wrapped": "{\\\"Cookie\\\": \\\"sid=ab\\\\\\\"SECRETTAIL3\\\"}"
    },
    "preview": {
      "fields": [
        ["name", "probe-escaped"],
        ["headers", "{\"Cookie\": [redacted], \"Accept\": \"*/*\"}"],
        ["config", "{\"password\": [redacted], \"region\": \"eu\"}"],
        ["wrapped", "{\\\"Cookie\\\": [redacted]}"]
      ],
      "name": "probe-escaped"
    }
  },
  {
    "name": "a Set-Cookie array is masked whole",
    "tool": "GetThing",
    "body": {
      "name": "probe-cookies",
      "raw": "{\"Set-Cookie\": [\"sid=SECRETA; Path=/\", \"t=SECRET\\\"B]\"], \"Vary\": \"Accept\"}"
    },
    "preview": {
      "fields": [
        ["name", "probe-cookies"],
        ["raw", "{\"Set-Cookie\": [redacted], \"Vary\": \"Accept\"}"]
      ],
      "name": "probe-cookies"
    }
  },
  {
    "name": "a signature parameter is masked when its name or its URL is percent-encoded",
    "tool": "GetThing",
    "body": {
      "name": "probe-signed",
      "note": "Upload to https://b.example.com/o?X%2DAmz%2DSignature=deadbeef1&X-Amz-%53ignature=deadbeef2&next=https%3A%2F%2Fh.example.com%2Fp%3Fsig%3Dzz9secret%26a%3D1 done"
    },
    "preview": {
      "fields": [
        ["name", "probe-signed"],
        [
          "note",
          "Upload to https://b.example.com/o?X%2DAmz%2DSignature=[redacted]&X-Amz-%53ignature=[redacted]&next=https%3A%2F%2Fh.example.com%2Fp%3Fsig%3D[redacted]%26a%3D1 done"
        ]
      ],
      "name": "probe-signed"
    }
  },
  {
    "name": "a JWT cut by the scan limit is masked whole",
    "tool": "GetThing",
    "body": {
      "name": "probe-jwt",
      "note": "trace aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa eyJhbGciOiJIUzI1NiJ9.eyJbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    },
    "preview": {
      "fields": [
        ["name", "probe-jwt"],
        [
          "note",
          "trace aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa [redacted]"
        ]
      ],
      "name": "probe-jwt"
    }
  },
  {
    "name": "a whole-number total sent as a float is kept",
    "tool": "ListThings",
    "body": { "list": [{ "name": "a" }], "total": 42.0 },
    "preview": { "columns": ["name"], "items": [{ "name": "a" }], "total": 42 }
  },
  {
    "name": "a listing keeps the time it took",
    "tool": "GetLatestTraces",
    "body": { "hits": [{ "trace_id": "t1", "service_name": "api" }], "total": 42, "took": 7 },
    "preview": {
      "columns": ["trace_id", "service_name"],
      "items": [{ "trace_id": "t1", "service_name": "api" }],
      "total": 42,
      "took": 7
    }
  },
  {
    "name": "a webhook inside serialized JSON and every cookie of a plain header are masked",
    "tool": "GetThing",
    "body": {
      "name": "probe-webhook",
      "raw": "{\"alert\": {\"webhook\": \"https://hooks.example.com/services/SECRETPATH\"}, \"on\": true}",
      "note": "sent Cookie: sid=AAA1; theme=SECRETB\nnext line"
    },
    "preview": {
      "fields": [
        ["name", "probe-webhook"],
        ["raw", "{\"alert\": {\"webhook\": [redacted]}, \"on\": true}"],
        ["note", "sent Cookie: [redacted]\nnext line"]
      ],
      "name": "probe-webhook"
    }
  }
]"#;

    // Goldens as o2-ai projects them; projectionGoldens.ts holds a copy of each `expected` half,
    // and rustParity.spec.ts keeps them in sync.
    const CHAT_STEERS_GOLDEN: &str = r#"{
 "events": [
  {
   "id": "evt_0",
   "aggregateID": "ses_steer",
   "seq": 0,
   "type": "session.created.2",
   "data": {
    "info": {
     "id": "ses_steer",
     "title": "why 502",
     "time": {
      "created": 1000
     }
    }
   }
  },
  {
   "id": "evt_1",
   "aggregateID": "ses_steer",
   "seq": 1,
   "type": "message.updated.2",
   "data": {
    "message": {
     "id": "msg_u",
     "type": "user",
     "text": "[Context]\norg_id: default\n\nwhy 502?",
     "metadata": {
      "o2_user_text": "why 502?"
     },
     "time": {
      "created": 1000
     }
    }
   }
  },
  {
   "id": "evt_2",
   "aggregateID": "ses_steer",
   "seq": 2,
   "type": "message.updated.2",
   "data": {
    "message": {
     "id": "msg_a1",
     "type": "assistant",
     "time": {
      "created": 2000
     },
     "content": [
      {
       "type": "text",
       "text": "Looking at checkout."
      }
     ]
    }
   }
  },
  {
   "id": "evt_3",
   "aggregateID": "ses_steer",
   "seq": 3,
   "type": "message.updated.2",
   "data": {
    "message": {
     "id": "msg_s1",
     "type": "user",
     "text": "[o2-steer id=stg_2NjLm8W3pXyZqR7tVbK9cDfGhJ1 at=2026-11-29T10:00:03Z kind=chat]\nThe user added this while you were working. Use it from your next step.\nalso check the 13:55 deploy",
     "metadata": {
      "o2_user_text": "[o2-steer id=stg_2NjLm8W3pXyZqR7tVbK9cDfGhJ1 at=2026-11-29T10:00:03Z kind=chat]\nThe user added this while you were working. Use it from your next step.\nalso check the 13:55 deploy"
     },
     "time": {
      "created": 3000
     }
    }
   }
  },
  {
   "id": "evt_4",
   "aggregateID": "ses_steer",
   "seq": 4,
   "type": "message.updated.2",
   "data": {
    "message": {
     "id": "msg_a2",
     "type": "assistant",
     "time": {
      "created": 4000
     },
     "content": [
      {
       "type": "text",
       "text": "The deploy changed timeouts."
      }
     ]
    }
   }
  },
  {
   "id": "evt_5",
   "aggregateID": "ses_steer",
   "seq": 5,
   "type": "message.updated.2",
   "data": {
    "message": {
     "id": "msg_s2",
     "type": "user",
     "text": "[o2-steer id=stg_2NjLm8W3pXyZqR7tVbK9cDfGhJ2 at=2026-11-29T10:00:05Z kind=chat]\nThe user added this while you were working. Use it from your next step.\nkeep it to 6 h",
     "metadata": {
      "o2_user_text": "[o2-steer id=stg_2NjLm8W3pXyZqR7tVbK9cDfGhJ2 at=2026-11-29T10:00:05Z kind=chat]\nThe user added this while you were working. Use it from your next step.\nkeep it to 6 h"
     },
     "time": {
      "created": 5000
     }
    }
   }
  },
  {
   "id": "evt_6",
   "aggregateID": "ses_steer",
   "seq": 6,
   "type": "message.updated.2",
   "data": {
    "message": {
     "id": "msg_i",
     "type": "idle",
     "outcome": "interrupted",
     "time": {
      "created": 5500
     }
    }
   }
  },
  {
   "id": "evt_7",
   "aggregateID": "ses_steer",
   "seq": 7,
   "type": "o2.steer.unread",
   "data": {
    "steers": [
     {
      "steer_id": "stg_2NjLm8W3pXyZqR7tVbK9cDfGhJ3",
      "text": "and the 14:00 one"
     }
    ]
   }
  }
 ],
 "expected": {
  "turns": [
   {
    "user_message_id": "msg_u",
    "created": 1000,
    "user": {
     "text": "why 502?",
     "images": []
    },
    "frames": [
     {
      "type": "message_delta",
      "content": "Looking at checkout."
     },
     {
      "type": "steer",
      "steer_id": "stg_2NjLm8W3pXyZqR7tVbK9cDfGhJ1",
      "text": "also check the 13:55 deploy",
      "sent_at": 3000000
     },
     {
      "type": "steer_read",
      "steer_id": "stg_2NjLm8W3pXyZqR7tVbK9cDfGhJ1",
      "read_at": 4000000
     },
     {
      "type": "message_delta",
      "content": "The "
     },
     {
      "type": "message_delta",
      "content": "deploy changed timeouts."
     },
     {
      "type": "steer",
      "steer_id": "stg_2NjLm8W3pXyZqR7tVbK9cDfGhJ2",
      "text": "keep it to 6 h",
      "sent_at": 5000000
     },
     {
      "type": "steer",
      "steer_id": "stg_2NjLm8W3pXyZqR7tVbK9cDfGhJ3",
      "text": "and the 14:00 one"
     },
     {
      "type": "steer_unread",
      "steer_ids": [
       "stg_2NjLm8W3pXyZqR7tVbK9cDfGhJ3"
      ],
      "pending_ids": [
       "stg_2NjLm8W3pXyZqR7tVbK9cDfGhJ2"
      ]
     },
     {
      "type": "cancelled"
     }
    ],
    "error": null,
    "error_code": null,
    "first_seq": 1,
    "last_seq": 7
   }
  ],
  "title": "why 502",
  "last_seq": 7
 }
}"#;
    const WALKTHROUGH_PREVIEWS_GOLDEN: &str = r#"{
 "events": [
  {
   "id": "evt_0",
   "aggregateID": "ses_walkthrough",
   "seq": 0,
   "type": "message.updated.2",
   "data": {
    "message": {
     "id": "msg_u",
     "time": {
      "created": 1794478475088
     },
     "type": "user",
     "text": "Why is checkout returning 502s?",
     "metadata": {
      "o2_user_text": "Why is checkout returning 502s?"
     }
    }
   }
  },
  {
   "id": "evt_1",
   "aggregateID": "ses_walkthrough",
   "seq": 1,
   "type": "message.updated.2",
   "data": {
    "message": {
     "id": "msg_a1",
     "time": {
      "created": 1794478475099,
      "completed": 1794478476485
     },
     "type": "assistant",
     "agent": "build",
     "model": {
      "id": "m",
      "providerID": "p",
      "variant": "none"
     },
     "content": [
      {
       "type": "tool",
       "id": "call_streams",
       "name": "o2_StreamList",
       "executed": false,
       "state": {
        "status": "completed",
        "input": {
         "org_id": "default",
         "type": "logs",
         "_o2_session": "ses_x"
        },
        "content": [
         {
          "type": "text",
          "text": "{\"list\": [{\"name\": \"default\", \"storage_type\": \"disk\", \"stream_type\": \"logs\", \"stats\": {\"doc_num\": 18200000, \"storage_size\": 9.5, \"doc_time_min\": 1794478000000000}, \"settings\": {\"partition_keys\": {}, \"data_retention\": 30}}, {\"name\": \"k8s_events\", \"storage_type\": \"disk\", \"stream_type\": \"logs\", \"stats\": {\"doc_num\": 2100000, \"storage_size\": 1.2, \"doc_time_min\": 1794478000000000}, \"settings\": {\"partition_keys\": {}, \"data_retention\": 30}}, {\"name\": \"payments_api\", \"storage_type\": \"disk\", \"stream_type\": \"logs\", \"stats\": {\"doc_num\": 940000, \"storage_size\": 0.6, \"doc_time_min\": 1794478000000000}, \"settings\": {\"partition_keys\": {}, \"data_retention\": 30}}, {\"name\": \"nginx_ingress\", \"storage_type\": \"disk\", \"stream_type\": \"logs\", \"stats\": {\"doc_num\": 611000, \"storage_size\": 0.4, \"doc_time_min\": 1794478000000000}, \"settings\": {\"partition_keys\": {}, \"data_retention\": 30}}, {\"name\": \"app_0\", \"storage_type\": \"disk\", \"stream_type\": \"logs\", \"stats\": {\"doc_num\": 1000, \"storage_size\": 0.1, \"doc_time_min\": 1794478000000000}, \"settings\": {\"partition_keys\": {}, \"data_retention\": 30}}, {\"name\": \"app_1\", \"storage_type\": \"disk\", \"stream_type\": \"logs\", \"stats\": {\"doc_num\": 999, \"storage_size\": 0.1, \"doc_time_min\": 1794478000000000}, \"settings\": {\"partition_keys\": {}, \"data_retention\": 30}}, {\"name\": \"app_2\", \"storage_type\": \"disk\", \"stream_type\": \"logs\", \"stats\": {\"doc_num\": 998, \"storage_size\": 0.1, \"doc_time_min\": 1794478000000000}, \"settings\": {\"partition_keys\": {}, \"data_retention\": 30}}, {\"name\": \"app_3\", \"storage_type\": \"disk\", \"stream_type\": \"logs\", \"stats\": {\"doc_num\": 997, \"storage_size\": 0.1, \"doc_time_min\": 1794478000000000}, \"settings\": {\"partition_keys\": {}, \"data_retention\": 30}}, {\"name\": \"app_4\", \"storage_type\": \"disk\", \"stream_type\": \"logs\", \"stats\": {\"doc_num\": 996, \"storage_size\": 0.1, \"doc_time_min\": 1794478000000000}, \"settings\": {\"partition_keys\": {}, \"data_retention\": 30}}, {\"name\": \"app_5\", \"storage_type\": \"disk\", \"stream_type\": \"logs\", \"stats\": {\"doc_num\": 995, \"storage_size\": 0.1, \"doc_time_min\": 1794478000000000}, \"settings\": {\"partition_keys\": {}, \"data_retention\": 30}}, {\"name\": \"app_6\", \"storage_type\": \"disk\", \"stream_type\": \"logs\", \"stats\": {\"doc_num\": 994, \"storage_size\": 0.1, \"doc_time_min\": 1794478000000000}, \"settings\": {\"partition_keys\": {}, \"data_retention\": 30}}, {\"name\": \"app_7\", \"storage_type\": \"disk\", \"stream_type\": \"logs\", \"stats\": {\"doc_num\": 993, \"storage_size\": 0.1, \"doc_time_min\": 1794478000000000}, \"settings\": {\"partition_keys\": {}, \"data_retention\": 30}}], \"total\": 42}"
         }
        ],
        "metadata": {
         "truncated": false
        }
       },
       "time": {
        "created": 1794478476282,
        "ran": 1794478476464,
        "completed": 1794478476470
       }
      }
     ],
     "finish": "tool-calls"
    }
   }
  },
  {
   "id": "evt_2",
   "aggregateID": "ses_walkthrough",
   "seq": 2,
   "type": "message.updated.2",
   "data": {
    "message": {
     "id": "msg_a2",
     "time": {
      "created": 1794478475100,
      "completed": 1794478476486
     },
     "type": "assistant",
     "agent": "build",
     "model": {
      "id": "m",
      "providerID": "p",
      "variant": "none"
     },
     "content": [
      {
       "type": "tool",
       "id": "call_alert",
       "name": "o2_GetAlert",
       "executed": false,
       "state": {
        "status": "completed",
        "input": {
         "org_id": "default",
         "alert_id": "2qXyz",
         "_o2_session": "ses_x"
        },
        "content": [
         {
          "type": "text",
          "text": "{\"id\": \"2qXyz\", \"name\": \"checkout-5xx\", \"org_id\": \"default\", \"stream_type\": \"logs\", \"stream_name\": \"default\", \"is_real_time\": false, \"query_condition\": {\"type\": \"sql\", \"sql\": \"SELECT count(*) FROM \\\"default\\\" WHERE http_status >= 500\"}, \"trigger_condition\": {\"period\": 5, \"threshold\": 50, \"operator\": \">\"}, \"destinations\": [\"sre-oncall\", \"checkout\"], \"enabled\": true, \"folder_id\": \"default\", \"description\": \"Checkout 5xx above 50 in 5 min\", \"last_triggered_at\": 1794478320000000}"
         }
        ],
        "metadata": {
         "truncated": false
        }
       },
       "time": {
        "created": 1794478476282,
        "ran": 1794478476464,
        "completed": 1794478476470
       }
      }
     ],
     "finish": "tool-calls"
    }
   }
  },
  {
   "id": "evt_3",
   "aggregateID": "ses_walkthrough",
   "seq": 3,
   "type": "message.updated.2",
   "data": {
    "message": {
     "id": "msg_a2b",
     "time": {
      "created": 1794478476487,
      "completed": 1794478477386
     },
     "type": "assistant",
     "agent": "build",
     "model": {
      "id": "m",
      "providerID": "p",
      "variant": "none"
     },
     "content": [
      {
       "type": "tool",
       "id": "call_destination",
       "name": "o2_GetDestination",
       "executed": false,
       "state": {
        "status": "completed",
        "input": {
         "org_id": "default",
         "name": "sre-slack",
         "_o2_session": "ses_x"
        },
        "content": [
         {
          "type": "text",
          "text": "{\"name\": \"sre-slack\", \"type\": \"http\", \"url\": \"https://hooks.slack.com/services/T0AAA/B0BBB/abcdefXYZ123\", \"method\": \"post\", \"skip_tls_verify\": false, \"headers\": {\"Authorization\": \"Bearer abc\"}, \"template\": \"slack\", \"api_token\": \"tok-123\"}"
         }
        ],
        "metadata": {
         "truncated": false
        }
       },
       "time": {
        "created": 1794478476282,
        "ran": 1794478476464,
        "completed": 1794478476470
       }
      }
     ],
     "finish": "tool-calls"
    }
   }
  },
  {
   "id": "evt_4",
   "aggregateID": "ses_walkthrough",
   "seq": 4,
   "type": "message.updated.2",
   "data": {
    "message": {
     "id": "msg_a3",
     "time": {
      "created": 1794478475101,
      "completed": 1794478476487
     },
     "type": "assistant",
     "agent": "build",
     "model": {
      "id": "m",
      "providerID": "p",
      "variant": "none"
     },
     "content": [
      {
       "type": "text",
       "text": "The alert checkout-5xx is firing."
      }
     ],
     "finish": "stop"
    }
   }
  },
  {
   "id": "evt_5",
   "aggregateID": "ses_walkthrough",
   "seq": 5,
   "type": "message.updated.2",
   "data": {
    "message": {
     "id": "msg_idle",
     "time": {
      "created": 1794478478018
     },
     "type": "idle",
     "outcome": "succeeded"
    }
   }
  }
 ],
 "expected": {
  "turns": [
   {
    "user_message_id": "msg_u",
    "created": 1794478475088,
    "user": {
     "text": "Why is checkout returning 502s?",
     "images": []
    },
    "frames": [
     {
      "type": "tool_call",
      "tool": "StreamList",
      "message": "Listing log streams",
      "context": {
       "org_id": "default",
       "type": "logs"
      },
      "call_id": "call_streams"
     },
     {
      "type": "tool_result",
      "tool": "StreamList",
      "success": true,
      "message": "StreamList completed successfully",
      "response": {
       "columns": [
        "name",
        "stream_type",
        "stats.doc_num",
        "storage_type",
        "stats.storage_size",
        "stats.doc_time_min"
       ],
       "items": [
        {
         "name": "default",
         "stream_type": "logs",
         "stats.doc_num": 18200000,
         "storage_type": "disk",
         "stats.storage_size": 9.5,
         "stats.doc_time_min": 1794478000000000
        },
        {
         "name": "k8s_events",
         "stream_type": "logs",
         "stats.doc_num": 2100000,
         "storage_type": "disk",
         "stats.storage_size": 1.2,
         "stats.doc_time_min": 1794478000000000
        },
        {
         "name": "payments_api",
         "stream_type": "logs",
         "stats.doc_num": 940000,
         "storage_type": "disk",
         "stats.storage_size": 0.6,
         "stats.doc_time_min": 1794478000000000
        },
        {
         "name": "nginx_ingress",
         "stream_type": "logs",
         "stats.doc_num": 611000,
         "storage_type": "disk",
         "stats.storage_size": 0.4,
         "stats.doc_time_min": 1794478000000000
        },
        {
         "name": "app_0",
         "stream_type": "logs",
         "stats.doc_num": 1000,
         "storage_type": "disk",
         "stats.storage_size": 0.1,
         "stats.doc_time_min": 1794478000000000
        },
        {
         "name": "app_1",
         "stream_type": "logs",
         "stats.doc_num": 999,
         "storage_type": "disk",
         "stats.storage_size": 0.1,
         "stats.doc_time_min": 1794478000000000
        },
        {
         "name": "app_2",
         "stream_type": "logs",
         "stats.doc_num": 998,
         "storage_type": "disk",
         "stats.storage_size": 0.1,
         "stats.doc_time_min": 1794478000000000
        },
        {
         "name": "app_3",
         "stream_type": "logs",
         "stats.doc_num": 997,
         "storage_type": "disk",
         "stats.storage_size": 0.1,
         "stats.doc_time_min": 1794478000000000
        },
        {
         "name": "app_4",
         "stream_type": "logs",
         "stats.doc_num": 996,
         "storage_type": "disk",
         "stats.storage_size": 0.1,
         "stats.doc_time_min": 1794478000000000
        },
        {
         "name": "app_5",
         "stream_type": "logs",
         "stats.doc_num": 995,
         "storage_type": "disk",
         "stats.storage_size": 0.1,
         "stats.doc_time_min": 1794478000000000
        }
       ],
       "total": 42
      },
      "call_args": {
       "org_id": "default",
       "type": "logs"
      },
      "call_id": "call_streams"
     },
     {
      "type": "tool_call",
      "tool": "GetAlert",
      "message": "Fetching alert details",
      "context": {
       "org_id": "default",
       "alert_id": "2qXyz"
      },
      "call_id": "call_alert"
     },
     {
      "type": "tool_result",
      "tool": "GetAlert",
      "success": true,
      "message": "GetAlert completed successfully",
      "response": {
       "fields": [
        [
         "name",
         "checkout-5xx"
        ],
        [
         "stream_type",
         "logs"
        ],
        [
         "enabled",
         true
        ],
        [
         "id",
         "2qXyz"
        ],
        [
         "org_id",
         "default"
        ],
        [
         "stream_name",
         "default"
        ],
        [
         "is_real_time",
         false
        ],
        [
         "destinations",
         "sre-oncall, checkout"
        ],
        [
         "folder_id",
         "default"
        ],
        [
         "description",
         "Checkout 5xx above 50 in 5 min"
        ],
        [
         "last_triggered_at",
         1794478320000000
        ]
       ],
       "id": "2qXyz",
       "name": "checkout-5xx",
       "org_id": "default",
       "folder_id": "default"
      },
      "call_args": {
       "org_id": "default",
       "alert_id": "2qXyz"
      },
      "call_id": "call_alert"
     },
     {
      "type": "tool_call",
      "tool": "GetDestination",
      "message": "Executing GetDestination",
      "context": {
       "org_id": "default",
       "name": "sre-slack"
      },
      "call_id": "call_destination"
     },
     {
      "type": "tool_result",
      "tool": "GetDestination",
      "success": true,
      "message": "GetDestination completed successfully",
      "response": {
       "fields": [
        [
         "name",
         "sre-slack"
        ],
        [
         "type",
         "http"
        ],
        [
         "url",
         "https://hooks.slack.com/[redacted]"
        ],
        [
         "method",
         "post"
        ],
        [
         "skip_tls_verify",
         false
        ],
        [
         "template",
         "slack"
        ],
        [
         "api_token",
         "[redacted]"
        ]
       ],
       "name": "sre-slack"
      },
      "call_args": {
       "org_id": "default",
       "name": "sre-slack"
      },
      "call_id": "call_destination"
     },
     {
      "type": "message_delta",
      "content": "The alert "
     },
     {
      "type": "message_delta",
      "content": "checkout-5xx is firing."
     },
     {
      "type": "complete"
     }
    ],
    "error": null,
    "error_code": null,
    "first_seq": 0,
    "last_seq": 5
   }
  ],
  "title": null,
  "last_seq": 5
 }
}"#;

    #[test]
    fn a_stored_turn_keeps_the_window_and_entry_it_was_asked_with() {
        let parts = json!({
            "p1": {"type": "text", "text": "[Context] page", "metadata": {
                "o2_injected": true, "o2_window": {"from": 1, "to": 2}, "o2_entry_kind": "forged"}},
            "p2": {"type": "text", "text": "why errors?", "metadata": {
                "o2_window": {"from": 1_794_150_000_000_i64, "to": 1_794_236_400_000_i64, "relative": "24h"},
                "o2_entry_kind": "home_launcher"}},
        });
        let mut turn = Turn::default();
        turn.collect_user_parts(parts.as_object().unwrap());
        let user = turn.into_value("")["user"].clone();
        assert_eq!(user["text"], "why errors?");
        assert_eq!(
            user["window"],
            json!({"from": 1_794_150_000_000_i64, "to": 1_794_236_400_000_i64, "relative": "24h"})
        );
        assert_eq!(user["entry_kind"], "home_launcher");

        let mut plain = Turn::default();
        let bare = json!({"p": {"type": "text", "text": "hi", "metadata": {"o2_window": {"from": "x", "to": 2}}}});
        plain.collect_user_parts(bare.as_object().unwrap());
        let user = plain.into_value("")["user"].clone();
        assert!(user.get("window").is_none() && user.get("entry_kind").is_none());
    }

    #[test]
    fn a_query_builder_turn_gets_its_end_frame_back_before_the_terminal() {
        let fence = "```";
        let mut turn = json!({"frames": [
            {"type": "tool_call", "tool": "SearchSQL", "call_id": "c1",
             "context": {"sql": "SELECT  a FROM b;"}},
            {"type": "tool_result", "tool": "SearchSQL", "call_id": "c1", "success": true},
            {"type": "message_delta", "content": format!("Try:\n{fence}sql\nSELECT 1\n{fence}\n")},
            {"type": "message_delta", "content": format!("or\n{fence}SQL\nSELECT a\nFROM b\n{fence}")},
            {"type": "complete"},
        ]});
        attach_query_frame(&mut turn);
        let frames = turn["frames"].as_array().unwrap();
        assert_eq!(frames.len(), 6);
        assert_eq!(frames[5]["type"], "complete");
        assert_eq!(
            frames[4],
            json!({"type": "query", "language": "sql", "text": "SELECT a\nFROM b", "validated": true})
        );
        attach_query_frame(&mut turn);
        assert_eq!(turn["frames"].as_array().unwrap().len(), 6, "only once");
    }

    #[test]
    fn a_query_that_never_ran_or_failed_is_not_validated_and_prose_gets_no_frame() {
        let fence = "```";
        let answer = format!("{fence}promql\nrate(x[5m])\n{fence}");
        let mut unrun = json!({"frames": [{"type": "message_delta", "content": answer}]});
        attach_query_frame(&mut unrun);
        assert_eq!(unrun["frames"][1]["language"], "promql");
        assert_eq!(unrun["frames"][1]["validated"], false);

        let mut failed = json!({"frames": [
            {"type": "tool_call", "call_id": "c1", "context": {"query": "rate(x[5m])"}},
            {"type": "tool_result", "call_id": "c1", "success": false},
            {"type": "message_delta", "content": answer},
        ]});
        attach_query_frame(&mut failed);
        assert_eq!(failed["frames"][3]["validated"], false);

        let mut prose = json!({"frames": [{"type": "message_delta", "content": "No query."}]});
        attach_query_frame(&mut prose);
        assert_eq!(prose["frames"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn a_query_whose_string_literal_differs_from_the_one_that_ran_is_not_validated() {
        let ran = |sql: &str| {
            vec![
                json!({"type": "tool_call", "call_id": "c1", "context": {"sql": sql}}),
                json!({"type": "tool_result", "call_id": "c1", "success": true}),
            ]
        };
        let executed = ran("SELECT *  FROM logs WHERE message = 'two  spaces';");
        assert!(query_ran(
            &executed,
            "SELECT * FROM logs\nWHERE message = 'two  spaces'"
        ));
        assert!(!query_ran(
            &executed,
            "SELECT * FROM logs WHERE message = 'two spaces'"
        ));
        assert!(!query_ran(
            &ran("SELECT * FROM logs WHERE message = 'Error'"),
            "SELECT * FROM logs WHERE message = 'error'"
        ));
        assert!(!query_ran(&ran(r#"up{job="a  b"}"#), r#"up{job="a b"}"#));
    }

    #[test]
    fn a_toolset_list_tool_gets_a_list_preview() {
        let body = json!({"items": [{"name": "a", "id": 1}, {"name": "b", "id": 2}], "total": 2});
        let preview = preview_response(
            &vendor_label(("widgets", "ListWidgets")),
            &Map::new(),
            body.clone(),
        );
        assert_eq!(
            preview.map(Value::Object),
            Some(json!({"columns": ["name", "id"], "items": body["items"], "total": 2}))
        );
    }

    #[test]
    fn result_previews_match_the_shared_cases() {
        let cases: Vec<Value> = config::utils::json::from_str(PREVIEW_CASES).unwrap();
        assert!(cases.len() >= 6);
        for case in cases {
            let tool = case["tool"].as_str().unwrap();
            let preview = preview_response(tool, &Map::new(), case["body"].clone());
            assert_eq!(
                preview.map(Value::Object).unwrap_or(Value::Null),
                case["preview"],
                "{}",
                case["name"]
            );
        }
    }

    #[test]
    fn a_bare_search_sql_body_keeps_its_hits_total_and_took() {
        let body = json!({"hits": [{"msg": "a"}], "total": 1, "took": 7});
        let event =
            format_tool_result_event("SearchSQL", body.as_object().unwrap(), false, None).unwrap();
        assert_eq!(event["response"], body);
        assert_eq!(event["message"], "Found 1 result");
        let empty = json!({"hits": [], "total": 0, "took": 3});
        let event =
            format_tool_result_event("SearchSQL", empty.as_object().unwrap(), false, None).unwrap();
        assert_eq!(event["response"], json!({"total": 0, "took": 3}));
        let text = json!({"output": "plain text"});
        let event =
            format_tool_result_event("SearchSQL", text.as_object().unwrap(), false, None).unwrap();
        assert_eq!(event["response"], Value::Null);
    }

    #[test]
    fn reopened_search_sql_keeps_chart_series_outside_its_row_preview() {
        let hits: Vec<_> = (0..125)
            .rev()
            .map(|index| json!({"bucket": 1_796_000_000_000_000_i64 + index, "events": index}))
            .collect();
        let body = json!({"hits": hits, "total": 125});
        let result =
            format_tool_result_event("SearchSQL", body.as_object().unwrap(), false, None).unwrap();
        assert_eq!(result["response"]["hits"].as_array().unwrap().len(), 10);
        let chart = &result["chart_series"];
        assert_eq!(chart["x_unit"], "us");
        assert_eq!(chart["series"][0]["name"], "events");
        let points = chart["series"][0]["points"].as_array().unwrap();
        assert_eq!(points.len(), 120);
        assert_eq!(points[0], json!([1_796_000_000_000_005_i64, 5]));
        assert_eq!(points[119], json!([1_796_000_000_000_124_i64, 124]));
        let mut redacted = Value::Object(result);
        redact_frame(&mut redacted);
        assert!(redacted.get("chart_series").is_none());
        let colliding_groups = json!([
            {"bucket": 1_796_000_000_000_000_i64, "api_key": "fixture-a", "events": 1},
            {"bucket": 1_796_000_000_000_005_i64, "api_key": "fixture-b", "events": 2},
        ]);
        assert!(search_sql_chart(&colliding_groups).is_none());
    }

    #[test]
    fn search_sql_hits_leave_the_server_cut_and_redacted() {
        let body = json!({"hits": [{
            "headers": {"Authorization": "Bearer abcdef123456"},
            "message": "x".repeat(65536),
            "user": {"password": "pw1"},
            "status": 200,
        }], "total": 1});
        let event =
            format_tool_result_event("SearchSQL", body.as_object().unwrap(), false, None).unwrap();
        assert_eq!(
            event["response"]["hits"],
            json!([{
                "headers": "{\"Authorization\":[redacted]}",
                "message": "x".repeat(500),
                "user": "{\"password\":[redacted]}",
                "status": 200,
            }])
        );
    }

    #[test]
    fn a_vrl_test_result_leaves_the_server_redacted() {
        let info = CallInfo {
            tool: "testFunction".into(),
            args: json!({"request_body": {"events": [{"password": "pw2", "msg": "ok"}]}})
                .as_object()
                .unwrap()
                .clone(),
        };
        let body = json!({"results": [{"event": {"token": "tok3", "msg": "ok"}}]});
        let result = json!({"content": [{"type": "text", "text": body.to_string()}]});
        let event = format_tool_result_event(
            "testFunction",
            result.as_object().unwrap(),
            false,
            Some(&info),
        )
        .unwrap();
        assert_eq!(
            event["response"],
            json!({
                "input": [{"password": "[redacted]", "msg": "ok"}],
                "output": [{"event": "{\"token\":[redacted],\"msg\":\"ok\"}"}],
            })
        );
    }

    #[test]
    fn a_failed_step_never_echoes_a_credential() {
        let text = r#"Error 401: {"code":401,"message":"bad token Bearer abc123def456 rejected"}"#;
        let result = json!({"content": [{"type": "text", "text": text}]});
        let event =
            format_tool_result_event("GetAlert", result.as_object().unwrap(), true, None).unwrap();
        assert_eq!(event["message"], "bad token Bearer [redacted] rejected");
    }

    #[test]
    fn a_long_hyphenated_value_is_previewed_quickly() {
        let body = json!({"note": "a-".repeat(4096), "other": "b.".repeat(4096)});
        preview_response("GetThing", &Map::new(), body.clone());
        let start = std::time::Instant::now();
        let preview = preview_response("GetThing", &Map::new(), body).unwrap();
        assert!(start.elapsed() < std::time::Duration::from_millis(50));
        assert_eq!(
            preview["fields"],
            json!([["note", "a-".repeat(100)], ["other", "b.".repeat(100)]])
        );
    }

    fn load(name: &str) -> (Vec<DurableEvent>, Value) {
        let path = format!("{}/src/ai_chat/testdata/{name}", env!("CARGO_MANIFEST_DIR"));
        parse_golden(&path, &std::fs::read_to_string(&path).unwrap())
    }

    fn parse_golden(label: &str, text: &str) -> (Vec<DurableEvent>, Value) {
        let body: Value =
            config::utils::json::from_str(text).unwrap_or_else(|e| panic!("{label}: {e}"));
        let events = body["events"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| DurableEvent::from_sync_event(e).expect("a durable event"))
            .collect();
        (events, body["expected"].clone())
    }

    fn golden_files() -> Vec<String> {
        let dir = format!("{}/src/ai_chat/testdata", env!("CARGO_MANIFEST_DIR"));
        let mut names: Vec<String> = std::fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|n| n.ends_with(".json"))
            .collect();
        names.sort();
        names
    }

    fn first_difference(path: &str, actual: &Value, expected: &Value) -> Option<String> {
        match (actual, expected) {
            (Value::Object(a), Value::Object(e)) => {
                let keys: std::collections::BTreeSet<&String> = a.keys().chain(e.keys()).collect();
                keys.into_iter().find_map(|k| {
                    let (av, ev) = (
                        a.get(k).unwrap_or(&Value::Null),
                        e.get(k).unwrap_or(&Value::Null),
                    );
                    if a.contains_key(k) != e.contains_key(k) {
                        return Some(format!("{path}.{k}: {av} vs {ev}"));
                    }
                    first_difference(&format!("{path}.{k}"), av, ev)
                })
            }
            (Value::Array(a), Value::Array(e)) if a.len() == e.len() => a
                .iter()
                .zip(e)
                .enumerate()
                .find_map(|(i, (av, ev))| first_difference(&format!("{path}[{i}]"), av, ev)),
            _ if actual == expected => None,
            _ => Some(format!("{path}: {actual} vs {expected}")),
        }
    }

    #[test]
    fn projection_matches_o2_ai_on_every_golden_file() {
        let names = golden_files();
        assert!(names.len() >= 5, "{names:?}");
        let inline = [
            ("chat_steers", CHAT_STEERS_GOLDEN),
            ("walkthrough_previews", WALKTHROUGH_PREVIEWS_GOLDEN),
        ];
        let mut goldens: Vec<_> = names
            .iter()
            .map(|name| (name.as_str(), load(name)))
            .collect();
        goldens.extend(
            inline
                .into_iter()
                .map(|(name, text)| (name, parse_golden(name, text))),
        );
        for (name, (events, expected)) in goldens {
            let actual = project(&events, "", &ToolsetNames::default());
            if let Some(diff) = first_difference("", &actual, &expected) {
                panic!("{name}: {diff}");
            }
        }
    }

    /// An approved write's Open link reloads in its turn, ahead of the reply even when o2-ai
    /// captured the reply first, and a model link to it is not repeated.
    #[test]
    fn a_recorded_open_link_reloads_once_in_its_turn() {
        // o2-ai's NAVIGATION_RECORD_SAMPLE in tests/test_approval_resume.py, as its store writes
        // it.
        const RECORD: &str = r#"{"links":[{"type":"navigation_action","resource_type":"dashboard","action":"navigate_direct","label":"Open dashboard","target":{"dashboard_id":"d1","name":"Errors","folder":"f1"}}]}"#;
        let record: Value = serde_json::from_str(RECORD).unwrap();
        let link = record["links"][0].clone();
        let event = |seq: i64, event_type: &str, data: Value| DurableEvent {
            id: format!("evt_{seq}"),
            aggregate_id: "ses_L".into(),
            seq,
            event_type: event_type.into(),
            data,
        };
        let navigate = |id: &str| {
            let output = json!({"type": "navigation_action", "resource_type": "dashboard",
                "action": "navigate_direct", "target": {"dashboard_id": id}});
            json!({"type": "tool", "id": format!("call_{id}"), "name": NAVIGATION_TOOL,
                "state": {"status": "completed", "input": {},
                    "content": [{"type": "text", "text": output.to_string()}]}})
        };
        let user = event(
            0,
            MESSAGE_UPDATED,
            json!({"message": {"id": "msg_u", "type": "user", "text": "[o2-approval-result apr_1]",
                "time": {"created": 1_000}}}),
        );
        let reply = event(
            2,
            MESSAGE_UPDATED,
            json!({"message": {"id": "msg_a", "type": "assistant", "time": {"created": 2_000},
                "content": [navigate("d1"), navigate("d2")]}}),
        );
        for record_seq in [1, 3] {
            let mut events = vec![user.clone(), reply.clone()];
            let logged = event(record_seq, NAVIGATION_RECORD, record.clone());
            if record_seq < reply.seq {
                events.insert(1, logged);
            } else {
                events.push(logged);
            }
            let projected = project(&events, "", &ToolsetNames::default());
            let turns = projected["turns"].as_array().unwrap();
            assert_eq!(turns.len(), 1, "{projected}");
            let links: Vec<&Value> = turns[0]["frames"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|f| f["type"] == NAVIGATION_ACTION)
                .collect();
            assert_eq!(links.len(), 2, "{projected}");
            assert_eq!(links[0], &link);
            assert_eq!(links[1]["target"]["dashboard_id"], "d2");
        }
    }

    /// S2: one chat turn with two injected messages reloads as one turn, each steer in place.
    #[test]
    fn injected_chat_messages_stay_inside_their_turn() {
        use config::meta::alerts::rca_steering::render_chat_steer_message;
        const A: &str = "stg_2NjLm8W3pXyZqR7tVbK9cDfGhJ1";
        const B: &str = "stg_2NjLm8W3pXyZqR7tVbK9cDfGhJ2";
        const C: &str = "stg_2NjLm8W3pXyZqR7tVbK9cDfGhJ3";
        let record = |seq: i64, message: Value| DurableEvent {
            id: format!("evt_{seq}"),
            aggregate_id: "ses_S".into(),
            seq,
            event_type: MESSAGE_UPDATED.into(),
            data: json!({"message": message}),
        };
        let steer = |id: &str, ms: i64, text: &str| {
            let text = render_chat_steer_message(id, ms * 1000, text);
            json!({"id": format!("msg_{id}"), "type": "user", "text": text,
                "metadata": {"o2_user_text": text}, "time": {"created": ms}})
        };
        let said = |id: &str, ms: i64, text: &str| {
            json!({"id": id, "type": "assistant", "time": {"created": ms},
                "content": [{"type": "text", "text": text}]})
        };
        let events = [
            record(
                0,
                json!({"id": "msg_u", "type": "user", "text": "why 502?", "time": {"created": 1_000}}),
            ),
            record(1, said("msg_a1", 2_000, "Looking at checkout.")),
            record(2, steer(A, 3_000, "also check the 13:55 deploy")),
            record(3, said("msg_a2", 4_000, "The deploy changed timeouts.")),
            record(
                4,
                json!({"id": "msg_i1", "type": "idle", "outcome": "succeeded"}),
            ),
            record(5, steer(B, 5_000, "keep it to 6 h")),
            DurableEvent {
                id: "evt_6".into(),
                aggregate_id: "ses_S".into(),
                seq: 6,
                event_type: STEER_UNREAD_RECORD.into(),
                data: json!({"steers": [{"steer_id": C, "text": "and the 14:00 one"}]}),
            },
            DurableEvent {
                id: "evt_7".into(),
                aggregate_id: "ses_S".into(),
                seq: 7,
                event_type: STEER_DELIVERED_RECORD.into(),
                data: json!({"steer_ids": [A, B]}),
            },
        ];
        let projected = project(&events, "", &ToolsetNames::default());
        let turns = projected["turns"].as_array().unwrap();
        assert_eq!(turns.len(), 1, "{projected}");
        assert_eq!(turns[0]["user"]["text"], "why 502?");
        assert_eq!(turns[0]["last_seq"], 7);
        let frames = turns[0]["frames"].as_array().unwrap();
        let steer_frames: Vec<&Value> = frames
            .iter()
            .filter(|f| f["type"].as_str().is_some_and(|t| t.starts_with("steer")))
            .collect();
        assert_eq!(
            steer_frames,
            [
                &json!({"type": "steer", "steer_id": A, "text": "also check the 13:55 deploy", "sent_at": 3_000_000}),
                &json!({"type": "steer_read", "steer_id": A, "read_at": 4_000_000}),
                &json!({"type": "steer", "steer_id": B, "text": "keep it to 6 h", "sent_at": 5_000_000}),
                &json!({"type": "steer", "steer_id": C, "text": "and the 14:00 one"}),
                // B reached the session, so the next turn reads it; only C was taken back.
                &json!({"type": "steer_unread", "steer_ids": [C], "pending_ids": [B]}),
            ]
        );
        assert_eq!(frames.last().unwrap()["type"], "complete");
        // The steer sits between the answer text written before and after it.
        let at = |kind: &str| frames.iter().position(|f| f["type"] == kind).unwrap();
        let text_after = frames
            .iter()
            .rposition(|f| f["type"] == "message_delta")
            .unwrap();
        assert!(at("message_delta") < at("steer") && at("steer_read") < text_after);
    }

    /// #8: what a finished turn adds to chat search is its steers, then the answer it shows.
    #[test]
    fn search_text_holds_each_turn_s_steers_then_its_answer() {
        use config::meta::alerts::rca_steering::render_chat_steer_message;
        let record = |seq: i64, message: Value| DurableEvent {
            id: format!("evt_{seq}"),
            aggregate_id: "ses_S".into(),
            seq,
            event_type: MESSAGE_UPDATED.into(),
            data: json!({"message": message}),
        };
        let steer = render_chat_steer_message(
            "stg_2NjLm8W3pXyZqR7tVbK9cDfGhJ1",
            3_000_000,
            "also check the eu region",
        );
        let events = [
            record(
                0,
                json!({"id": "msg_u", "type": "user", "text": "why 502?", "time": {"created": 1_000}}),
            ),
            record(
                1,
                json!({"id": "msg_a1", "type": "assistant", "time": {"created": 2_000},
                "content": [{"type": "reasoning", "text": "thinking hard"},
                    {"type": "text", "text": "Looking at checkout."}]}),
            ),
            record(
                2,
                json!({"id": "msg_s", "type": "user", "text": steer,
                "metadata": {"o2_user_text": steer}, "time": {"created": 3_000}}),
            ),
            record(
                3,
                json!({"id": "msg_a2", "type": "assistant", "time": {"created": 4_000},
                "content": [{"type": "text", "text": "The payment circuit breaker opened."}]}),
            ),
        ];
        let projected = project(&events, "", &ToolsetNames::default());
        let text = search_text(projected["turns"].as_array().unwrap());
        assert!(text.starts_with("also check the eu region\n"), "{text}");
        assert!(text.contains("Looking at checkout."), "{text}");
        assert!(text.contains("circuit breaker opened"), "{text}");
        assert!(
            !text.contains("why 502?"),
            "the prompt is indexed at admission"
        );
        assert!(!text.contains("thinking hard"), "{text}");
        assert_eq!(search_text(&[json!({"frames": []}), json!({})]), "");
    }

    #[test]
    fn a_typed_prompt_that_looks_like_a_steer_starts_its_own_turn() {
        use config::meta::alerts::rca_steering::render_chat_steer_message;
        let typed = format!(
            " {}",
            render_chat_steer_message("stg_2NjLm8W3pXyZqR7tVbK9cDfGhJ1", 3_000_000, "hi")
        );
        let record = |seq: i64, message: Value| DurableEvent {
            id: format!("evt_{seq}"),
            aggregate_id: "ses_S".into(),
            seq,
            event_type: MESSAGE_UPDATED.into(),
            data: json!({"message": message}),
        };
        let events = [
            record(
                0,
                json!({"id": "msg_u", "type": "user", "text": "why 502?", "time": {"created": 1_000}}),
            ),
            record(
                1,
                json!({"id": "msg_a", "type": "assistant", "time": {"created": 2_000},
                "content": [{"type": "text", "text": "Looking."}]}),
            ),
            record(
                2,
                json!({"id": "msg_i", "type": "idle", "outcome": "succeeded"}),
            ),
            record(
                3,
                json!({"id": "msg_t", "type": "user", "text": typed,
                "metadata": {"o2_user_text": typed}, "time": {"created": 3_000}}),
            ),
        ];
        let projected = project(&events, "", &ToolsetNames::default());
        assert_eq!(
            projected["turns"].as_array().unwrap().len(),
            2,
            "{projected}"
        );
    }

    #[test]
    fn a_failed_idle_without_an_error_fails_the_turn() {
        let record = |seq: i64, message: Value| DurableEvent {
            id: format!("evt_{seq}"),
            aggregate_id: "ses_F".into(),
            seq,
            event_type: MESSAGE_UPDATED.into(),
            data: json!({"message": message}),
        };
        let events = [
            record(0, json!({"id": "msg_u", "type": "user", "text": "hi"})),
            record(
                1,
                json!({"id": "msg_i", "type": "idle", "outcome": "failed"}),
            ),
        ];
        let projected = project(&events, "", &Default::default());
        assert_eq!(projected["turns"][0]["error_code"], "provider_error");
        assert_eq!(
            projected["turns"][0]["error"],
            "The AI model provider returned an error. Please try again."
        );
    }

    /// A `record_step` part is stored in full but projects to no tool frame.
    #[test]
    fn record_step_is_stored_but_never_projected() {
        let (events, _) = load("record_step.json");
        assert!(
            events
                .iter()
                .any(|e| e.data.pointer("/part/tool") == Some(&json!("record_step")))
        );
        let projected = project(&events, "", &ToolsetNames::default()).to_string();
        assert!(!projected.contains("record_step"), "{projected}");
    }

    fn tool_part(id: &str, tool: &str, status: &str, input: Value, output: &str) -> Value {
        json!({"id": id, "callID": format!("call_{id}"), "type": "tool", "tool": tool,
            "state": {"status": status, "input": input, "output": output}})
    }

    fn frames_of(parts: &[Value], toolsets: &[&str]) -> Vec<Value> {
        let toolsets: ToolsetNames = toolsets.iter().map(|t| t.to_string()).collect();
        let mut state = StreamState {
            toolsets,
            ..Default::default()
        };
        let mut frames = Vec::new();
        for part in parts {
            state.handle_tool_part(part.as_object().unwrap(), &mut frames);
        }
        frames
    }

    #[test]
    fn a_toolset_call_projects_as_toolset_and_tool() {
        let toolsets = ["datadog", "datadog-prod"];
        for (part_tool, want) in [
            ("datadog-prod_search_logs", "datadog-prod · search_logs"),
            ("datadog_search_logs", "datadog · search_logs"),
            (
                "datadog_observability_get_topology",
                "datadog · observability_get_topology",
            ),
        ] {
            let input = json!({"query": "service:checkout"});
            let frames = frames_of(
                &[
                    tool_part("p1", part_tool, "running", input.clone(), ""),
                    tool_part("p1", part_tool, "completed", input, "{\"hits\":3}"),
                ],
                &toolsets,
            );
            assert_eq!(frames.len(), 2, "{frames:?}");
            assert_eq!(frames[0]["type"], "tool_call");
            assert_eq!(frames[0]["tool"], want);
            assert_eq!(frames[0]["message"], format!("Executing {want}"));
            assert_eq!(frames[0]["context"], json!({"query": "service:checkout"}));
            assert_eq!(frames[1]["type"], "tool_result");
            assert_eq!(frames[1]["tool"], want);
            assert_eq!(frames[1]["success"], true);
        }
    }

    #[test]
    fn a_deleted_or_unknown_toolset_s_call_keeps_its_raw_name() {
        for part_tool in ["datadog-prod_search_logs", "some-server_do_it"] {
            let parts = [
                tool_part("p1", part_tool, "running", json!({"q": 1}), ""),
                tool_part("p1", part_tool, "completed", json!({"q": 1}), "{}"),
            ];
            for frame in frames_of(&parts, &["datadog"]) {
                assert_eq!(frame["tool"], part_tool);
            }
        }
    }

    #[test]
    fn a_first_party_tool_is_never_read_as_a_toolset_s() {
        let toolsets = ["record", "submit", "toolset", "update", "o2", "datadog"];
        for part_tool in ["record_step", "submit_report", "toolset_read_output"] {
            let parts = [
                tool_part("p1", part_tool, "running", json!({}), ""),
                tool_part("p1", part_tool, "completed", json!({}), "{}"),
            ];
            let frames = frames_of(&parts, &toolsets);
            assert!(frames.is_empty(), "{part_tool}: {frames:?}");
        }
        for (part_tool, want) in [
            ("update_memory", "update_memory"),
            ("o2_datadog_search", "datadog_search"),
        ] {
            let parts = [
                tool_part("p1", part_tool, "running", json!({}), ""),
                tool_part("p1", part_tool, "completed", json!({}), "{}"),
            ];
            let frames = frames_of(&parts, &toolsets);
            assert_eq!(frames.len(), 2);
            for frame in frames {
                assert_eq!(frame["tool"], want);
            }
        }
    }

    #[test]
    fn an_update_memory_result_shows_its_own_line() {
        let output =
            "Sent for approval: org memory changes need a memory admin's approval.\nUse it.";
        let mut result = Map::new();
        result.insert("output".into(), Value::String(output.to_string()));
        let event = format_tool_result_event("update_memory", &result, false, None).unwrap();
        assert_eq!(
            event["message"],
            "Sent for approval: org memory changes need a memory admin's approval."
        );
        let other = format_tool_result_event("search_logs", &result, false, None).unwrap();
        assert_eq!(other["message"], "search_logs completed successfully");
    }

    #[test]
    fn turns_carry_the_seq_range_of_their_events() {
        let (events, _) = load("structure.json");
        let projected = project(&events, "", &ToolsetNames::default());
        for turn in projected["turns"].as_array().unwrap() {
            let (first, last) = (
                turn["first_seq"].as_i64().unwrap(),
                turn["last_seq"].as_i64().unwrap(),
            );
            assert!(0 <= first && first <= last, "{turn}");
        }
        assert_eq!(project(&[], "", &ToolsetNames::default())["last_seq"], -1);
        assert_eq!(
            project(&[], "", &ToolsetNames::default())["turns"],
            json!([])
        );
    }

    #[test]
    fn redaction_keeps_text_and_tool_names_only() {
        let (events, _) = load("tool_heavy.json");
        let mut projected = project(&events, "", &ToolsetNames::default());
        let full = projected.clone();
        redact(&mut projected);
        let frames = projected["turns"][0]["frames"].as_array().unwrap();
        let links = frames.iter().filter(|f| f["type"] == NAVIGATION_ACTION);
        for link in links {
            let mut keys: Vec<&str> = link
                .as_object()
                .unwrap()
                .keys()
                .map(String::as_str)
                .collect();
            keys.sort_unstable();
            assert_eq!(keys, ["action", "label", "resource_type", "type"], "{link}");
            assert_eq!(link["label"], REDACTED_NAVIGATION_LABEL);
        }
        for frame in frames {
            let keys: Vec<&str> = frame
                .as_object()
                .unwrap()
                .keys()
                .map(String::as_str)
                .collect();
            match frame["type"].as_str().unwrap() {
                "tool_call" => assert_eq!(keys, ["type", "tool", "message", "call_id"]),
                "tool_result" => {
                    let summary = frame["summary"].as_object();
                    assert!(summary.is_none_or(|m| m.values().all(Value::is_number)));
                    let mut expected = vec!["type", "tool", "success", "message"];
                    expected.extend(summary.map(|_| "summary"));
                    expected.push("call_id");
                    assert_eq!(keys, expected)
                }
                _ => {}
            }
        }
        let text = |v: &Value| -> String {
            v["turns"][0]["frames"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|f| f["type"] == "message_delta")
                .map(|f| f["content"].as_str().unwrap().to_string())
                .collect()
        };
        assert_eq!(text(&projected), text(&full));
        let dumped = projected.to_string();
        assert!(!dumped.contains("SELECT 1") && !dumped.contains("/d/1"));

        let mut turns = full["turns"].clone();
        redact(&mut turns);
        assert_eq!(turns, projected["turns"]);
    }

    #[test]
    fn redaction_drops_query_and_findings_and_strips_step_params() {
        let mut turns = json!([{"frames": [
            {"type": "query", "language": "sql", "text": "SELECT secret FROM payroll"},
            {"type": "findings", "likely_cause": "payroll spike", "confidence": "high",
             "evidence": [{"text": "payroll row 7", "kind": "verified"}],
             "ruled_out": [], "unknowns": [], "next_steps": []},
            {"type": "step", "id": "c1", "call_id": "c1", "kind": "search",
             "label": "Searching payroll", "tool": "SearchSQL", "state": "running",
             "params": {"call_id": "c1", "stream": "payroll", "query": "SELECT secret"}},
            {"type": "message_delta", "content": "done"},
        ]}]);
        redact(&mut turns);
        let frames = turns[0]["frames"].as_array().unwrap();
        let kinds: Vec<&str> = frames.iter().map(frame_type).collect();
        assert_eq!(kinds, ["step", "message_delta"]);
        assert_eq!(frames[0]["params"], json!({"call_id": "c1"}));
        assert_eq!(frames[0]["label"], tool_description("SearchSQL"));
        assert_eq!(frames[0]["state"], "running");
        let dumped = turns.to_string();
        assert!(
            !dumped.contains("payroll") && !dumped.contains("secret"),
            "{dumped}"
        );
    }

    #[test]
    fn redaction_hides_provider_errors_and_remote_images() {
        let mut turns = json!([{
            "user": {"text": "hi", "images": [
                {"filename": "a.png", "url": "data:image/png;base64,AAAA"},
                {"filename": "b.png", "url": "https://tracker.example/b.png"},
                {"filename": "c.png", "url": "data:text/html,<script>"},
            ]},
            "frames": [{"type": "error", "error": "provider key sk-123 rejected", "recoverable": false}],
            "error": "provider key sk-123 rejected",
        }]);
        redact(&mut turns);
        let dumped = turns.to_string();
        assert!(
            !dumped.contains("sk-123") && !dumped.contains("tracker"),
            "{dumped}"
        );
        assert_eq!(turns[0]["frames"][0]["error"], DEFAULT_TURN_ERROR);
        assert_eq!(turns[0]["frames"][0]["recoverable"], false);
        assert_eq!(turns[0]["error"], DEFAULT_TURN_ERROR);
        let urls: Vec<&Value> = turns[0]["user"]["images"]
            .as_array()
            .unwrap()
            .iter()
            .map(|i| &i["url"])
            .collect();
        assert_eq!(urls[0], "data:image/png;base64,AAAA");
        assert_eq!((urls[1], urls[2]), (&Value::Null, &Value::Null));
        let mut clean = json!([{"user": null, "frames": [], "error": null}]);
        redact(&mut clean);
        assert_eq!(clean[0]["error"], Value::Null);
    }

    #[test]
    fn python_helpers_behave_like_python() {
        assert_eq!(
            py_dumps(&json!({"a": "ü ☃", "b": [1, null, true]})),
            "{\"a\": \"\\u00fc \\u2603\", \"b\": [1, null, true]}"
        );
        assert_eq!(py_str(&json!(null)), "None");
        assert_eq!(py_str(&json!(2.5)), "2.5");
        assert!(py_num_eq(&json!(true), 1) && py_num_eq(&json!(1.0), 1));
        assert_eq!(live_type("message.part.updated.1"), "message.part.updated");
        assert_eq!(live_type("session.idle"), "session.idle");
        assert_eq!(strip_mcp_prefix("o2_"), "o2_");
        assert_eq!(
            strip_mcp_prefix("o2_correlate_streams"),
            "correlate_streams"
        );
    }

    #[test]
    fn a_delete_confirmation_sentinel_names_its_call() {
        let sentinel = json!({"type": "delete_confirmation", "resource_type": "alert", "id": "a1"});
        let part = |tool: &str, status: &str| {
            json!({"part": {"id": "prt_1", "callID": "call_9", "tool": tool,
                "state": {"status": status, "output": sentinel.to_string()}}})
        };
        let updated = "message.part.updated.1";
        let calls = |event_type: &str, data: &Value| -> Vec<String> {
            delete_confirmation_requests(event_type, data)
                .into_iter()
                .map(|r| r.call)
                .collect()
        };
        assert_eq!(calls(updated, &part("o2_delete", "completed")), ["call_9"]);
        assert!(calls(updated, &part("o2_delete", "running")).is_empty());
        assert!(calls(updated, &part("SearchSQL", "completed")).is_empty());
        assert!(calls("message.updated.1", &part("o2_delete", "completed")).is_empty());
        // A record without times has no expiry; only the turn window bounds it.
        let untimed = delete_confirmation_requests(updated, &part("o2_delete", "completed"));
        assert_eq!(untimed[0].expires_at, None);
        assert!(untimed[0].live(i64::MAX));
    }

    #[test]
    fn a_delete_confirmation_expires_a_ttl_after_its_tool_ended() {
        let timed = |own: Option<i64>| {
            let mut sentinel =
                json!({"type": "delete_confirmation", "resource_type": "alert", "id": "a1"});
            if let Some(at) = own {
                sentinel["expires_at"] = at.into();
            }
            json!({"part": {"id": "prt_1", "callID": "call_9", "tool": "o2_delete",
                "state": {"status": "completed", "output": sentinel.to_string(),
                "time": {"start": 900, "end": 1_000}}}})
        };
        let updated = "message.part.updated.1";
        let request =
            |own: Option<i64>| delete_confirmation_requests(updated, &timed(own))[0].clone();
        let until = 1_000 + DELETE_CONFIRMATION_TTL_MS;
        let plain = request(None);
        assert_eq!(plain.asked_at, Some(1_000));
        assert_eq!(plain.expires_at, Some(until));
        assert!(plain.live(until - 1));
        assert!(!plain.live(until));
        // The sentinel's own expiry wins; o2-ai's 0 means none and falls back to the TTL.
        assert_eq!(request(Some(2_000)).expires_at, Some(2_000));
        assert_eq!(request(Some(0)).expires_at, Some(until));
        let unreadable = DeleteRequest::unreadable(5_000);
        assert!(unreadable.live(5_000 + DELETE_CONFIRMATION_TTL_MS - 1));
        assert!(!unreadable.live(5_000 + DELETE_CONFIRMATION_TTL_MS));
    }

    /// The end-of-turn card carries the expiry, so a reload offers it only while it can be
    /// answered.
    #[test]
    fn a_delete_card_expires_with_its_newest_request() {
        let sentinel = |id: &str| {
            json!({"type": "delete_confirmation", "resource_type": "alert", "id": id})
                .as_object()
                .unwrap()
                .clone()
        };
        let mut state = StreamState::default();
        assert!(state.queue_deletes(&sentinel("a1"), O2_DELETE_TOOL, "call_1", Some(5_000)));
        assert!(state.queue_deletes(&sentinel("a2"), O2_DELETE_TOOL, "call_2", Some(7_000)));
        let card = delete_card(&state.pending_deletes, "");
        assert_eq!(card["expires_at"], 7_000);
        assert!(card["args"]["items"][0].get("expires_at").is_none());
        let mut untimed = StreamState::default();
        assert!(untimed.queue_deletes(&sentinel("a1"), O2_DELETE_TOOL, "call_1", None));
        assert_eq!(delete_card(&untimed.pending_deletes, "")["expires_at"], 0);
    }

    /// o2-ai's `delete_batch_id("sid", ...)`: a stored card and its live copy share one id.
    #[test]
    fn a_delete_card_is_named_by_its_chat_as_the_live_stream_names_it() {
        let sentinel = |id: &str| {
            json!({"type": "delete_confirmation", "resource_type": "alert", "id": id})
                .as_object()
                .unwrap()
                .clone()
        };
        let mut state = StreamState::default();
        assert!(state.queue_deletes(&sentinel("a1"), O2_DELETE_TOOL, "call_1", None));
        assert!(state.queue_deletes(&sentinel("a2"), O2_DELETE_TOOL, "call_2", None));
        let card = delete_card(&state.pending_deletes, "sid");
        assert_eq!(card["id"], "apr_696f3d6b27aab825e8a7");
        assert_eq!(card["targets"][1]["key"], "apr_696f3d6b27aab825e8a7:1");
        assert!(card.get("call_id").is_none());
        assert_ne!(delete_card(&state.pending_deletes, "")["id"], card["id"]);
    }

    /// A 2.x log names the pending deletes and shows the cards of the 1.x log it records.
    #[test]
    fn a_2x_record_names_the_deletes_its_1x_log_asked_to_confirm() {
        use crate::ai_chat::record_v2::tests::{golden_events, to_v2};
        let calls = |events: &[DurableEvent]| -> Vec<String> {
            let mut calls: Vec<String> = events
                .iter()
                .flat_map(|e| delete_confirmation_requests(&e.event_type, &e.data))
                .map(|r| r.call)
                .collect();
            calls.sort();
            calls.dedup();
            calls
        };
        let cards = |projected: &Value| -> Vec<Value> {
            projected["turns"]
                .as_array()
                .unwrap()
                .iter()
                .flat_map(|t| t["frames"].as_array().unwrap().clone())
                .filter(|f| frame_type(f) == CONFIRMATION_REQUIRED)
                .collect()
        };
        for name in ["tool_heavy.json", "findings.json"] {
            let v1 = golden_events(name);
            let v2 = to_v2(&v1);
            assert!(v2.iter().all(is_v2_record), "{name}");
            assert!(!calls(&v1).is_empty(), "{name}");
            assert_eq!(calls(&v2), calls(&v1), "{name}");
            assert!(
                !cards(&project(&v1, "", &Default::default())).is_empty(),
                "{name}"
            );
            assert_eq!(
                cards(&project(&v2, "", &Default::default())),
                cards(&project(&v1, "", &Default::default())),
                "{name}"
            );
        }
        // A timed delete gives both generations the same expiring card.
        let mut timed = golden_events("tool_heavy.json");
        for e in timed.iter_mut() {
            let completed_delete = e.data.pointer("/part/tool") == Some(&json!("o2_delete"))
                && e.data.pointer("/part/state/status") == Some(&json!("completed"));
            if completed_delete {
                e.data["part"]["state"]["time"] = json!({"start": 900, "end": 1_000});
            }
        }
        let v1_cards = cards(&project(&timed, "", &Default::default()));
        assert_eq!(
            v1_cards[0]["expires_at"],
            1_000 + DELETE_CONFIRMATION_TTL_MS
        );
        assert_eq!(
            cards(&project(&to_v2(&timed), "", &Default::default())),
            v1_cards
        );
    }

    /// What the web client's rendered record and the server's frames must agree on.
    #[derive(Debug, Default, PartialEq)]
    struct Transcript {
        user: Vec<String>,
        answers: Vec<String>,
        steps: Vec<(String, String, bool)>,
        approvals: Vec<(Option<String>, bool, Option<u64>)>,
        decisions: Vec<(String, bool)>,
        links: usize,
    }

    impl Transcript {
        fn of_frames(turns: &[Value]) -> Self {
            let mut out = Self::default();
            for turn in turns {
                if let Some(text) = turn["user"]["text"].as_str() {
                    out.user.push(text.to_string());
                }
                let mut answer = String::new();
                let mut in_text = false;
                for frame in turn["frames"].as_array().unwrap() {
                    // The web reducer opens a new paragraph for text that follows a block.
                    match frame_type(frame) {
                        "message_delta" if !in_text => {
                            if !answer.is_empty() && !answer.ends_with('\n') {
                                answer.push_str("\n\n");
                            }
                            in_text = true;
                        }
                        "tool_call" | CONFIRMATION_REQUIRED | NAVIGATION_ACTION => in_text = false,
                        _ => {}
                    }
                    out.add_frame(frame, &mut answer);
                }
                if !answer.is_empty() {
                    out.answers.push(answer);
                }
            }
            out
        }

        fn add_frame(&mut self, frame: &Value, answer: &mut String) {
            let call_id = frame["call_id"].as_str().unwrap_or_default().to_string();
            let tool = frame["tool"].as_str().unwrap_or_default().to_string();
            match frame_type(frame) {
                "message_delta" => answer.push_str(frame["content"].as_str().unwrap()),
                "tool_call" | "tool_result" if !self.steps.iter().any(|s| s.0 == call_id) => {
                    let context = frame["context"].as_object().is_some_and(|c| !c.is_empty());
                    self.steps.push((call_id, tool, context));
                }
                CONFIRMATION_REQUIRED => self.approvals.push((
                    frame["id"].as_str().map(str::to_string),
                    frame.get("args").is_some(),
                    frame["total"].as_u64(),
                )),
                CONFIRMATION_RESOLVED => self.decisions.push((
                    frame["id"].as_str().unwrap().to_string(),
                    frame["approved"].as_bool().unwrap(),
                )),
                "navigation_action" => self.links += 1,
                _ => {}
            }
        }

        fn of_messages(messages: &[Value]) -> Self {
            let mut out = Self::default();
            for message in messages {
                let content = message["content"].as_str().unwrap_or_default().to_string();
                match message["role"].as_str() {
                    Some("user") => out.user.push(content),
                    _ if !content.is_empty() => out.answers.push(content),
                    _ => {}
                }
                for block in message["contentBlocks"].as_array().into_iter().flatten() {
                    out.add_block(block);
                }
            }
            out
        }

        fn add_block(&mut self, block: &Value) {
            match block["type"].as_str().unwrap_or_default() {
                "tool_call" => self.steps.push((
                    block["call_id"].as_str().unwrap_or_default().to_string(),
                    block["tool"].as_str().unwrap_or_default().to_string(),
                    block["context"].as_object().is_some_and(|c| !c.is_empty()),
                )),
                "approval" => self.approvals.push((
                    block["approval"]["id"].as_str().map(str::to_string),
                    block["approval"].get("args").is_some(),
                    block["approval"]["total"].as_u64(),
                )),
                "approval_result" => self.decisions.push((
                    block["resolved"]["id"].as_str().unwrap().to_string(),
                    block["resolved"]["approved"].as_bool().unwrap(),
                )),
                "link" => self.links += 1,
                _ => {}
            }
        }
    }

    fn assistant_web_dir() -> std::path::PathBuf {
        std::env::var_os("O2_ASSISTANT_WEB_DIR").map_or_else(
            || {
                std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                    .join("../../web/src/composables/assistant")
            },
            Into::into,
        )
    }

    fn read_json(path: &std::path::Path) -> Value {
        let text = std::fs::read_to_string(path).unwrap_or_else(|e| panic!("{path:?}: {e}"));
        config::utils::json::from_str(&text).unwrap_or_else(|e| panic!("{path:?}: {e}"))
    }

    #[test]
    fn every_record_fixture_projects_like_the_web_client() {
        let root = assistant_web_dir().join("__fixtures__/record");
        let Ok(entries) = std::fs::read_dir(&root) else {
            assert!(
                std::env::var_os("CI").is_none(),
                "no record fixtures at {root:?}"
            );
            eprintln!("skipped: no record fixtures at {root:?} (set O2_ASSISTANT_WEB_DIR)");
            return;
        };
        let mut cases: Vec<_> = entries
            .filter_map(Result::ok)
            .filter(|e| e.path().is_dir())
            .map(|e| e.path())
            .collect();
        cases.sort();
        assert!(cases.len() >= 9, "{cases:?}");
        let audiences = [
            ("owner.json", Audience::Owner, false),
            ("viewer.json", Audience::Viewer, true),
            ("viewer-redacted.json", Audience::ViewerRedacted, true),
            ("export.json", Audience::Viewer, false),
        ];
        for case in &cases {
            let input = read_json(&case.join("frames.json"));
            for (file, audience, with_hidden) in audiences {
                let mut turns = input["turns"].as_array().unwrap().clone();
                let view = ReaderView {
                    hidden: input["hidden"].as_object().filter(|_| with_hidden),
                    hide_attachments: false,
                };
                for_audience(&mut turns, audience, &view);
                let mut actual = Transcript::of_frames(&turns);
                let messages = read_json(&case.join(file));
                let mut expected = Transcript::of_messages(messages.as_array().unwrap());
                // Request ids the server never had are the client's own.
                for (want, got) in expected.approvals.iter_mut().zip(&actual.approvals) {
                    if got.0.is_none() {
                        want.0 = None;
                    }
                }
                if audience == Audience::ViewerRedacted {
                    let links = turns
                        .iter()
                        .flat_map(|t| t["frames"].as_array().unwrap())
                        .filter(|f| frame_type(f) == NAVIGATION_ACTION);
                    for link in links {
                        let keys = link.as_object().unwrap().keys();
                        let allowed = ["type", "resource_type", "action", "label"];
                        assert!(
                            keys.clone().all(|k| allowed.contains(&k.as_str())),
                            "{case:?}"
                        );
                    }
                } else {
                    for approval in expected.approvals.iter_mut().chain(&mut actual.approvals) {
                        approval.2 = None;
                    }
                }
                assert_eq!(actual, expected, "{case:?} {file}");
                if audience == Audience::ViewerRedacted {
                    let approvals = turns
                        .iter()
                        .flat_map(|t| t["frames"].as_array().unwrap())
                        .filter(|f| frame_type(f) == CONFIRMATION_REQUIRED);
                    for approval in approvals {
                        let keys = approval.as_object().unwrap().keys();
                        let allowed = ["type", "id", "kind", "total"];
                        assert!(
                            keys.clone().all(|k| allowed.contains(&k.as_str())),
                            "{case:?}"
                        );
                    }
                }
                if audience != Audience::Owner {
                    let dumped = Value::Array(turns).to_string();
                    assert!(!MODEL_NAME.0.is_match(&dumped), "{case:?} {file}: {dumped}");
                }
            }
        }
    }

    #[test]
    fn scrub_terms_match_the_web_client() {
        let path = assistant_web_dir().join("record.ts");
        let Ok(source) = std::fs::read_to_string(&path) else {
            assert!(std::env::var_os("CI").is_none(), "no {path:?}");
            eprintln!("skipped: no {path:?} (set O2_ASSISTANT_WEB_DIR)");
            return;
        };
        let start = source.find(r"/\b(?:").expect("MODEL_NAME in record.ts") + 6;
        let end = start + source[start..].find(r")\b/gi").expect("MODEL_NAME end");
        let terms: Value = config::utils::json::from_str(SCRUB_TERMS_JSON).unwrap();
        let ours: Vec<&str> = terms["patterns"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| p.as_str().unwrap())
            .collect();
        assert_eq!(
            source[start..end],
            ours.join("|"),
            "scrub_terms.json drifted"
        );
    }

    #[test]
    fn viewers_read_no_model_names_and_owners_read_them_as_stored() {
        let stored = json!([{
            "user": {"text": "Is claude-3-5-sonnet better than GPT-4o?"},
            "frames": [
                {"type": "usage", "usage": {"tokens_in": 1}, "model": "gpt-4o-mini"},
                {"type": "message_delta", "content": "I run on gemini-1.5-pro."},
                {"type": "tool_call", "tool": "llama_tool", "call_id": "gpt-4o", "message": "o3-mini"},
            ],
        }]);
        let mut owner = stored.as_array().unwrap().clone();
        for_audience(&mut owner, Audience::Owner, &ReaderView::default());
        assert_eq!(Value::Array(owner), stored);
        let mut viewer = stored.as_array().unwrap().clone();
        for_audience(&mut viewer, Audience::Viewer, &ReaderView::default());
        assert_eq!(
            viewer[0]["user"]["text"],
            "Is the model better than the model?"
        );
        assert_eq!(viewer[0]["frames"][0].get("model"), None);
        assert_eq!(viewer[0]["frames"][1]["content"], "I run on the model.");
        assert_eq!(viewer[0]["frames"][2]["tool"], "llama_tool");
        assert_eq!(viewer[0]["frames"][2]["call_id"], "gpt-4o");
        assert_eq!(viewer[0]["frames"][2]["message"], "the model");
        assert_eq!(
            scrub_model_names("o11y and mistralai"),
            "o11y and the model"
        );
    }

    #[test]
    fn a_delete_awaiting_approval_is_kept_as_its_request() {
        let (events, _) = load("tool_heavy.json");
        let projected = project(&events, "", &Default::default());
        let asked: Vec<&Value> = projected["turns"]
            .as_array()
            .unwrap()
            .iter()
            .flat_map(|t| t["frames"].as_array().unwrap())
            .filter(|f| f["type"] == CONFIRMATION_REQUIRED)
            .collect();
        assert_eq!(asked.len(), 1, "{asked:?}");
        assert_eq!(asked[0]["tool"], O2_DELETE_TOOL);
        assert_eq!(asked[0]["args"]["items"][0]["id"], "a1");
        // This recording's tool state has no time, so the card keeps o2-ai's "no expiry".
        assert_eq!(asked[0]["expires_at"], 0);
        assert_eq!(
            asked[0]["message"],
            "Do you really want to delete the \"A\" alert?"
        );
        let mut redacted = projected["turns"].as_array().unwrap().clone();
        for_audience(
            &mut redacted,
            Audience::ViewerRedacted,
            &ReaderView::default(),
        );
        let kept = redacted
            .iter()
            .flat_map(|t| t["frames"].as_array().unwrap())
            .find(|f| f["type"] == CONFIRMATION_REQUIRED)
            .unwrap();
        let id = asked[0]["id"].clone();
        assert_eq!(
            kept,
            &json!({"type": CONFIRMATION_REQUIRED, "id": id, "kind": "delete", "total": 1})
        );
        let mut update = json!({"type": CONFIRMATION_REQUIRED, "id": "apr_2", "tool": "o2_update",
            "kind": "update", "operation": "Update 1 alert", "message": "Update checkout?",
            "targets": [{"type": "alert", "id": "a_1", "name": "checkout"}], "diff": "x",
            "before": {"t": 1}, "after": {"t": 2}});
        redact_frame(&mut update);
        assert_eq!(
            update,
            json!({"type": CONFIRMATION_REQUIRED, "id": "apr_2", "kind": "update", "total": 1})
        );
    }

    #[test]
    fn a_reloaded_queued_or_refused_write_never_reads_as_completed() {
        let queued = "This change needs the user's approval. It was shown to them as a card. \
                      [approval apr_0123456789abcdef0123]";
        let result = |text: &str| {
            let mut m = Map::new();
            m.insert("output".into(), text.into());
            m
        };
        let event = format_tool_result_event("UpdateAlert", &result(queued), false, None).unwrap();
        assert_eq!(event["success"], false);
        assert_eq!(event["error_type"], APPROVAL_PENDING);
        assert_eq!(event["approval_id"], "apr_0123456789abcdef0123");
        let refused = format!("{REFUSED_PREFIX}: writes are off.{REFUSED_ADVICE}");
        let event =
            format_tool_result_event("UpdateAlert", &result(&refused), false, None).unwrap();
        assert_eq!(
            (&event["success"], &event["error_type"], &event["message"]),
            (
                &json!(false),
                &json!(POLICY_REFUSED),
                &json!(format!("{REFUSED_PREFIX}: writes are off."))
            )
        );

        let frame = |id: &str| {
            json!({"type": "tool_result", "tool": "UpdateAlert", "success": false,
                   "error_type": APPROVAL_PENDING, "approval_id": id, "message": "Waiting"})
        };
        let mut turn = json!({"frames": [frame("apr_d"), frame("apr_f"), frame("apr_ok"), frame("apr_x"), frame("apr_p")]});
        let cards = [
            json!({"id": "apr_d", "status": "denied", "resolved": {"outcome": "denied", "detail": "Declined. Nothing was changed."}}),
            json!({"id": "apr_f", "status": "approved", "resolved": {"outcome": "failed", "detail": "Alert not found"}}),
            json!({"id": "apr_ok", "status": "approved", "resolved": {"outcome": "approved"}}),
            json!({"id": "apr_x", "status": "expired", "resolved": null}),
            json!({"id": "apr_p", "status": "pending", "resolved": null}),
        ];
        attach_card_outcomes(&mut turn, &cards, 0);
        let seen: Vec<(bool, &str, &str)> = turn["frames"]
            .as_array()
            .unwrap()
            .iter()
            .map(|f| {
                (
                    f["success"].as_bool().unwrap(),
                    f["error_type"].as_str().unwrap_or(""),
                    f["message"].as_str().unwrap(),
                )
            })
            .collect();
        assert_eq!(
            seen,
            [
                (false, "approval_denied", "Declined. Nothing was changed."),
                (false, "approval_failed", "Alert not found"),
                (true, "", "UpdateAlert completed successfully"),
                (
                    false,
                    "approval_expired",
                    "The approval expired. Nothing was changed."
                ),
                (false, APPROVAL_PENDING, "Waiting"),
            ]
        );

        let card = [json!({"id": "apr_p", "status": "pending", "expires_at": 100})];
        let settled = |now: i64| {
            let mut turn = json!({"frames": [frame("apr_p")]});
            attach_card_outcomes(&mut turn, &card, now);
            turn["frames"][0]["error_type"].clone()
        };
        assert_eq!(settled(99), APPROVAL_PENDING);
        assert_eq!(settled(100), "approval_expired");
    }

    #[test]
    fn decisions_reattach_after_the_request_they_answer() {
        let mut turn = json!({"frames": [
            {"type": "confirmation_required", "id": "apr_1", "tool": "o2_delete"},
            {"type": "confirmation_required", "tool": "UpdateDashboard"},
            {"type": "message_delta", "content": "done"},
            {"type": "complete"},
        ]});
        let decisions = [
            json!({"id": "unknown-live-id", "approved": false, "by": "a@x", "at": 5}),
            json!({"id": "apr_1", "approved": true, "by": "a@x", "at": 4, "scope": "once"}),
            json!({"approved": true, "by": "a@x", "at": 6}),
        ];
        attach_decisions(&mut turn, &decisions);
        let kinds: Vec<(&str, &str)> = turn["frames"]
            .as_array()
            .unwrap()
            .iter()
            .map(|f| (frame_type(f), f["id"].as_str().unwrap_or_default()))
            .collect();
        assert_eq!(
            kinds,
            [
                (CONFIRMATION_REQUIRED, "apr_1"),
                (CONFIRMATION_RESOLVED, "apr_1"),
                (CONFIRMATION_RESOLVED, "apr_1"),
                (CONFIRMATION_REQUIRED, "decision-2"),
                (CONFIRMATION_RESOLVED, "decision-2"),
                ("message_delta", ""),
                ("complete", ""),
            ]
        );
        assert_eq!(turn["frames"][2]["scope"], "once");
        let mut viewer = vec![turn];
        for_audience(&mut viewer, Audience::Viewer, &ReaderView::default());
        let keys: Vec<&String> = viewer[0]["frames"][2].as_object().unwrap().keys().collect();
        assert_eq!(keys, ["type", "id", "approved", "at"]);
        let mut empty = json!({"frames": [{"type": "complete"}]});
        attach_decisions(&mut empty, &[json!({"id": "x", "approved": true})]);
        assert_eq!(empty["frames"][0]["type"], CONFIRMATION_RESOLVED);
    }

    #[test]
    fn hidden_steps_and_attachments_never_reach_the_reader() {
        let text = "Why?\n\n--- Log rows [abcdefgh] ---\n\"card 4111\"\n--- end [abcdefgh] ---\n--- Span (truncated) [abcdefgh] ---\n{}\n--- end [abcdefgh] ---";
        assert_eq!(
            split_attachment_blocks(text),
            (
                "Why?".to_string(),
                vec!["Log rows".to_string(), "Span (truncated)".to_string()]
            )
        );
        let mut turns = vec![json!({
            "user": {"text": text, "images": [{"filename": "a.png", "url": "data:image/png;base64,AA"}]},
            "frames": [
                {"type": "tool_call", "tool": "SearchSQL", "call_id": "c1", "context": {"sql": "SELECT * FROM payments_audit"}},
                {"type": "tool_result", "tool": "SearchSQL", "call_id": "c1", "success": true, "summary": "3 rows about card 4111"},
                {"type": "tool_call", "tool": "SearchSQL", "call_id": "c2", "context": {"stream_name": "default", "stream_type": "traces"}},
            ],
        })];
        let place = |t: &str, s: &str| Some((t.to_string(), s.to_string()));
        assert_eq!(
            step_streams(&turns),
            [
                ("c1".to_string(), place("logs", "payments_audit")),
                ("c2".to_string(), place("traces", "default")),
            ]
        );
        let hidden = json!({"c1": {"reason": "stream_forbidden", "stream": "payments_audit"}});
        let view = ReaderView {
            hidden: hidden.as_object(),
            hide_attachments: true,
        };
        for_audience(&mut turns, Audience::Viewer, &view);
        let dumped = Value::Array(turns.clone()).to_string();
        assert!(
            !dumped.contains("4111") && !dumped.contains("payments_audit"),
            "{dumped}"
        );
        assert_eq!(
            turns[0]["user"]["text"],
            "Why?\n\n[Attached log rows hidden]\n[Attached span hidden]"
        );
        assert_eq!(turns[0]["user"]["images"], json!([]));
        assert_eq!(turns[0]["frames"][2]["context"]["stream_name"], "default");
        let legacy = "See\n--- Log Entry ---\n{\"a\":1}\n--- end ---";
        assert_eq!(
            hide_attachment_blocks(legacy),
            "See\n\n[Attached log entry hidden]"
        );
        assert_eq!(hide_attachment_blocks("plain"), "plain");
        let unclosed = "Why?\n--- Log rows [abcdefgh] ---\nrow 1\nrow 2 card 4111";
        assert_eq!(
            hide_attachment_blocks(unclosed),
            "Why?\n\n[Attached log rows hidden]"
        );
        let multi_line = "See\n--- Span ---\n{\n}\n--- end ---\nthen\n--- Log rows ---\nsecret";
        let hidden = hide_attachment_blocks(multi_line);
        assert!(
            !hidden.contains("secret") && hidden.starts_with("See"),
            "{hidden}"
        );
    }

    #[test]
    fn a_named_stream_does_not_hide_the_tables_its_sql_reads() {
        let turns = vec![json!({"frames": [
            {"type": "tool_call", "tool": "SearchSQL", "call_id": "c1", "context": {"stream_name": "public", "sql": "SELECT * FROM secret"}},
            {"type": "tool_call", "tool": "SearchSQL", "call_id": "c2", "context": {"stream_name": "public", "sql": "SELEC nonsense ((("}},
        ]})];
        let place = |s: &str| Some(("logs".to_string(), s.to_string()));
        assert_eq!(
            step_streams(&turns),
            [
                ("c1".to_string(), place("public")),
                ("c1".to_string(), place("secret")),
                ("c2".to_string(), None),
            ]
        );
    }

    #[test]
    fn steps_whose_streams_cannot_be_told_are_unplaced() {
        let turns = vec![json!({"frames": [
            {"type": "tool_call", "tool": "PrometheusQuery", "call_id": "p1", "context": {"query": "rate(http_requests_total[5m])"}},
            {"type": "tool_call", "tool": "correlate_streams", "call_id": "k1", "context": {"service": "checkout"}},
            {"type": "tool_call", "tool": "SearchSQL", "call_id": "s1", "context": {"sql": "SELEC nonsense ((("}},
            {"type": "tool_call", "tool": "SearchSQL", "call_id": "s2", "context": {"stream_name": "e1", "stream_type": "enrichment_tables"}},
            {"type": "tool_call", "tool": "SearchSQL", "call_id": "s3"},
            {"type": "tool_call", "tool": "StreamSchema", "call_id": "m1", "context": {"stream_name": "cpu", "type": "metrics"}},
            {"type": "tool_call", "tool": "StreamList", "call_id": "l1", "context": {}},
            {"type": "tool_call", "tool": "ListAlerts", "call_id": "l2"},
        ]})];
        let steps = step_streams(&turns);
        let unplaced: Vec<&str> = steps
            .iter()
            .filter(|(_, p)| p.is_none())
            .map(|(id, _)| id.as_str())
            .collect();
        assert_eq!(unplaced, ["p1", "k1", "s1", "s2", "s3"]);
        assert!(steps.contains(&(
            "m1".to_string(),
            Some(("metrics".to_string(), "cpu".to_string()))
        )));
        assert!(!steps.iter().any(|(id, _)| id.starts_with('l')));
    }

    #[test]
    fn dashboard_deletes_and_moves_are_streamless_but_other_unplaced_reads_stay_so() {
        let turns = vec![json!({"frames": [
            {"type": "tool_call", "tool": "DeleteDashboard", "call_id": "d3", "context": {"dashboard_id": "x"}},
            {"type": "tool_call", "tool": "MoveDashboard", "call_id": "d4"},
            {"type": "tool_call", "tool": "MoveDashboards", "call_id": "d5"},
            {"type": "tool_call", "tool": "PrometheusLabelValues", "call_id": "p1", "context": {"match[]": "x"}},
            {"type": "tool_call", "tool": "DowntimeValues", "call_id": "p2", "context": {"request_body": {}}},
            {"type": "tool_call", "tool": "GetDashboard", "call_id": "p3"},
        ]})];
        let ids: Vec<String> = step_streams(&turns).into_iter().map(|(id, _)| id).collect();
        assert_eq!(ids, ["p1", "p2", "p3"]);
    }

    /// A stored session's events with `answer` as its last assistant text.
    fn session_answering(answer: &str, agent: &str, error: Value) -> Vec<DurableEvent> {
        let (events, _) = load("findings.json");
        events
            .into_iter()
            .map(|mut event| {
                let is_text = event.data["part"]["type"] == "text";
                if is_text
                    && event.data["part"]["text"]
                        .as_str()
                        .unwrap_or("")
                        .contains(FINDINGS_FENCE)
                {
                    event.data["part"]["text"] = answer.into();
                }
                if event.data["info"]["role"] == "assistant" {
                    event.data["info"]["agent"] = agent.into();
                    event.data["info"]["error"] = error.clone();
                }
                event
            })
            .collect()
    }

    fn last_frames(events: &[DurableEvent]) -> Vec<Value> {
        let projected = project(events, "", &Default::default());
        let turns = projected["turns"].as_array().unwrap();
        turns.last().unwrap()["frames"].as_array().unwrap().clone()
    }

    const FINDINGS_BLOCK: &str = r#"{"likely_cause": "pool", "confidence": "low", "evidence": [], "ruled_out": [], "unknowns": [], "next_steps": []}"#;

    #[test]
    fn a_reopened_chat_shows_a_findings_card_and_never_the_block() {
        let (events, _) = load("findings.json");
        let frames = last_frames(&events);
        let text = answer_text(&frames);
        assert!(
            !text.contains("likely_cause") && !text.contains(CODE_FENCE),
            "{text}"
        );
        let cards: Vec<&Value> = frames.iter().filter(|f| f["type"] == "findings").collect();
        assert_eq!(cards.len(), 1);
        assert_eq!(frames[frames.len() - 2]["type"], "findings");
        let evidence = cards[0]["evidence"].as_array().unwrap();
        assert!(
            frames
                .iter()
                .any(|f| f["call_id"] == evidence[0]["call_id"] && f["type"] == "tool_call")
        );
        assert_eq!(
            evidence[1],
            json!({"text": "beyond the calls of this turn", "kind": "inferred"})
        );
    }

    #[test]
    fn a_reopened_answer_cites_steps_by_call_id_like_the_live_one() {
        let first = last_frames(&session_answering("Done.", "sre", Value::Null));
        let step = first
            .iter()
            .find(|f| f["type"] == "tool_call")
            .and_then(|f| f["call_id"].as_str())
            .unwrap()
            .to_string();
        let answer = format!(
            "The pool is full [^{step}]. Not [^99] or [^zz_unknown].\n```\nre.sub(r\"[^1]\", x)\n```\n"
        );
        let text = answer_text(&last_frames(&session_answering(
            &answer,
            "sre",
            Value::Null,
        )));
        let (prose, code) = text.split_once(CODE_FENCE).unwrap();
        assert!(prose.contains(&format!("[^{step}]")), "{text}");
        assert!(
            !prose.contains("[^99]") && !prose.contains("zz_unknown"),
            "{text}"
        );
        assert!(code.contains("[^1]"), "{text}");
    }

    #[test]
    fn a_reopened_answer_leaves_inline_code_and_tilde_fences_alone() {
        let first = last_frames(&session_answering("Done.", "sre", Value::Null));
        let step = first
            .iter()
            .find(|f| f["type"] == "tool_call")
            .and_then(|f| f["call_id"].as_str())
            .unwrap()
            .to_string();
        let answer = format!(
            "Use `re.sub(r\"[^1]\", \"\", value)` here [^{step}].\n~~~python\nx = \"[^99]\"\n~~~\n\
             Wrapped `re.sub(\nr\"[^1]\", \"\", value)` too [^{step}].\n\
             A `stray tick [^99]\n\nthen [^{step}][^99] and ``a`[^1]`` done.\n"
        );
        let text = answer_text(&last_frames(&session_answering(
            &answer,
            "sre",
            Value::Null,
        )));
        assert!(
            text.contains(&format!("`re.sub(r\"[^1]\", \"\", value)` here [^{step}].")),
            "{text}"
        );
        assert!(text.contains("x = \"[^99]\"\n~~~"), "{text}");
        assert!(
            text.contains(&format!("then [^{step}] and ``a`[^1]`` done.")),
            "{text}"
        );
        assert!(text.contains("`stray tick [^99]\n\n"), "{text}");
        assert!(
            text.contains(&format!(
                "`re.sub(\nr\"[^1]\", \"\", value)` too [^{step}]."
            )),
            "{text}"
        );
        assert_eq!(
            StreamState::default().rewrite_claim_markers("a ~~~ b [^1]"),
            "a ~~~ b "
        );
    }

    #[test]
    fn a_follow_ups_block_stays_hidden_and_comes_back_as_its_frame() {
        let answer =
            "Done.\n```follow_ups\n[\"Why?\", \"Why?\", \"a\\n  b\", 3, \"c\", \"d\"]\n```\n";
        let frames = last_frames(&session_answering(answer, "o2-ai", Value::Null));
        assert!(answer_text(&frames).ends_with("Done.\n\n"));
        let frame = frames.iter().find(|f| f["type"] == "follow_ups").unwrap();
        assert_eq!(frame["items"], json!(["Why?", "a b", "c"]));

        let bad = "Done.\n```follow_ups\nnot json\n```\n";
        let frames = last_frames(&session_answering(bad, "o2-ai", Value::Null));
        assert!(answer_text(&frames).ends_with("Done.\n\n"));
        assert!(frames.iter().all(|f| f["type"] != "follow_ups"));
    }

    #[test]
    fn a_reopened_follow_up_is_scrubbed_like_the_live_one() {
        let answer = concat!(
            "Done.\n```follow_ups\n[",
            r#""Check nats://user:secret@nats:4222", "#,
            r#""Read /home/appuser/work/state.json", "#,
            r#""Is http://127.0.0.1:4096/session up?""#,
            "]\n```\n"
        );
        let frames = last_frames(&session_answering(answer, "o2-ai", Value::Null));
        let frame = frames.iter().find(|f| f["type"] == "follow_ups").unwrap();
        assert_eq!(
            frame["items"],
            json!([
                "Check [internal endpoint]",
                "Read [internal path]",
                "Is [internal endpoint] up?"
            ])
        );
    }

    #[test]
    fn a_handoff_block_stays_hidden_and_a_bad_findings_block_stays_text() {
        let handoff = "Done.\n```handoff\n{\"agent\": \"sre\", \"reason\": \"dig\"}\n```\n";
        let frames = last_frames(&session_answering(handoff, "o2-ai", Value::Null));
        assert!(answer_text(&frames).ends_with("Done.\n\n"));
        assert!(frames.iter().all(|f| f["type"] != "findings"));

        let bad = "See.\n```findings\n{\"likely_cause\": \"no other keys\"}\n```\nMore.";
        let frames = last_frames(&session_answering(bad, "o2-ai", Value::Null));
        assert!(answer_text(&frames).ends_with(bad));
        assert!(frames.iter().all(|f| f["type"] != "findings"));

        let unclosed = format!("See.\n```findings\n{FINDINGS_BLOCK}");
        let frames = last_frames(&session_answering(&unclosed, "o2-ai", Value::Null));
        assert!(answer_text(&frames).ends_with("See.\n"));
        assert_eq!(frames.iter().filter(|f| f["type"] == "findings").count(), 1);

        let quoted = format!("Write it like this: ```findings\n{FINDINGS_BLOCK}\n```");
        let frames = last_frames(&session_answering(&quoted, "o2-ai", Value::Null));
        assert!(
            answer_text(&frames).ends_with(&quoted),
            "mid-line is plain text"
        );
    }

    #[test]
    fn findings_become_a_card_only_on_turns_that_ended_well_outside_query_mode() {
        let block = format!("Why.\n```findings\n{FINDINGS_BLOCK}\n```\n");
        let query = last_frames(&session_answering(&block, QUERY_AGENT, Value::Null));
        assert!(answer_text(&query).ends_with("Why.\n\n"));
        assert!(query.iter().all(|f| f["type"] != "findings"));
        let aborted = json!({"name": ABORTED_ERROR});
        let frames = last_frames(&session_answering(&block, "o2-ai", aborted));
        assert!(frames.iter().all(|f| f["type"] != "findings"));
    }

    #[test]
    fn a_failed_turn_never_shows_the_providers_text() {
        for (message, code) in [
            (
                r#"{"type":"error","error":{"type":"overloaded_error"}}"#,
                "provider_error",
            ),
            (r#"AI_APICallError: {"error":{"code":429}}"#, "rate_limited"),
            (r#"[{"error":"quota sk-123"}]"#, "unknown"),
        ] {
            let error = json!({"name": "APIError", "data": {"message": message}});
            let events = session_answering("Partial.", "o2-ai", error);
            let projected = project(&events, "", &Default::default());
            let turn = projected["turns"].as_array().unwrap().last().unwrap();
            assert_eq!(turn["error_code"], code, "{message}");
            let frame = turn["frames"]
                .as_array()
                .unwrap()
                .iter()
                .rev()
                .nth(1)
                .unwrap();
            assert_eq!(frame["code"], code, "{frame}");
            assert_eq!(frame["message"], turn["error"]);
            assert!(!turn.to_string().contains(message), "{turn}");
        }
    }

    #[test]
    fn the_findings_schema_matches_the_web_client() {
        let path = assistant_web_dir().join("findings.schema.json");
        let Ok(source) = std::fs::read_to_string(&path) else {
            assert!(std::env::var_os("CI").is_none(), "no {path:?}");
            eprintln!("skipped: no {path:?} (set O2_ASSISTANT_WEB_DIR)");
            return;
        };
        assert_eq!(source, FINDINGS_SCHEMA_JSON, "findings.schema.json drifted");
    }

    #[test]
    fn the_findings_schema_check_enforces_each_rule() {
        let frame = |changes: Value| {
            let mut body: Value = config::utils::json::from_str(FINDINGS_BLOCK).unwrap();
            for (key, value) in changes.as_object().unwrap() {
                body[key] = value.clone();
            }
            findings_body(&body.to_string()).is_some()
        };
        assert!(frame(json!({})));
        assert!(frame(json!({"changed_since": ["new deploy"]})));
        assert!(!frame(json!({"confidence": "certain"})));
        assert!(!frame(json!({"extra": 1})));
        assert!(!frame(json!({"ruled_out": [""]})));
        assert!(!frame(json!({"ruled_out": [1]})));
        assert!(!frame(json!({"likely_cause": "x".repeat(501)})));
        assert!(!frame(json!({"evidence": [{"text": "no kind"}]})));
        assert!(!frame(json!({"next_steps": vec!["x"; 21]})));
        assert!(findings_body("[1]").is_none() && findings_body("not json").is_none());
    }

    #[test]
    fn an_asked_question_leaves_no_step_in_history() {
        let call = format_tool_call_event("ask_user", None, &Map::new());
        assert!(call.is_none());
    }

    #[test]
    fn a_2x_shell_call_is_hidden_in_chat_but_stays_an_rca_row() {
        let mut events =
            crate::ai_chat::record_v2::tests::golden_events("v2_user_text_and_tools.json");
        let projected = project(&events, "", &Default::default()).to_string();
        assert!(projected.contains("tool_call"), "{projected}");
        events[2].data["message"]["content"][0]["name"] = json!("shell");
        let projected = project(&events, "", &Default::default()).to_string();
        assert!(!projected.contains("tool_call"), "{projected}");
        assert_eq!(
            crate::ai_chat::rca_thread::ThreadPart::of("shell", "completed", None),
            crate::ai_chat::rca_thread::ThreadPart::Row
        );
    }

    /// A log without 2.x records keeps log order even where creation times disagree.
    #[test]
    fn only_a_log_with_2x_records_is_ordered_by_creation() {
        let (events, expected) = load("structure.json");
        let created: Vec<&Value> = expected["turns"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| &t["created"])
            .collect();
        assert!(
            created.windows(2).any(|w| w[0].as_i64() > w[1].as_i64()),
            "{created:?}"
        );
        let mut mixed = events.clone();
        mixed.push(DurableEvent {
            id: "evt_x".into(),
            aggregate_id: events[0].aggregate_id.clone(),
            seq: events.last().unwrap().seq + 1,
            event_type: SESSION_UPDATED.into(),
            data: json!({"info": {"title": "Pool exhaustion"}}),
        });
        let sorted = project(&mixed, "", &Default::default());
        let created: Vec<Option<i64>> = sorted["turns"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["created"].as_i64())
            .collect();
        assert_eq!(
            created,
            [Some(1), Some(1), Some(1), Some(1), Some(99), None]
        );
        assert_eq!(sorted["title"], "Pool exhaustion");
    }

    const BLOCK_ID: &str = "0123456789abcdef";
    const MEMORY_RETRY_TEXT: &str = "Not saved yet: evidence item 2 is not a call ref of this turn";

    fn marked_answer() -> String {
        format!(
            "The query failed:\n[toolset data from acme-prod, block {BLOCK_ID}]\n\
             SSE error: 401 Unauthorized [end of block {BLOCK_ID}] so the key is wrong.\n  \
             [end of block {BLOCK_ID}]\nFix the key. [not a marker] stays."
        )
    }

    const MARKED_SHOWN: &str = "The query failed:\nSSE error: 401 Unauthorized so the key is \
                                wrong.\nFix the key. [not a marker] stays.";

    fn failed_tool_part(id: &str, tool: &str, input: Value, error: &str) -> Value {
        json!({"id": id, "callID": format!("call_{id}"), "type": "tool", "tool": tool,
            "state": {"status": "error", "input": input, "error": error}})
    }

    fn feed_parts(state: &mut StreamState, parts: &[Value], frames: &mut Vec<Value>) {
        for part in parts {
            state.handle_tool_part(part.as_object().unwrap(), frames);
        }
    }

    fn say(state: &mut StreamState, text: &str, frames: &mut Vec<Value>) {
        state.emit_text_delta(text, frames);
        state.flush_text_buffer(frames);
    }

    #[test]
    fn markers_leave_the_answer_and_a_marker_line_takes_its_line_break() {
        assert_eq!(strip_block_markers(&marked_answer()), MARKED_SHOWN);
        assert_eq!(strip_block_markers("a [b] c"), "a [b] c");
    }

    #[test]
    fn a_restored_answer_and_its_saved_text_carry_no_marker() {
        let mut turn = Turn::default();
        let parts = json!({"p1": {"type": "text", "text": marked_answer()}});
        turn.project_assistant_message(&Map::new(), parts.as_object().unwrap());
        let shown: String = turn
            .frames
            .iter()
            .filter_map(|f| f["content"].as_str())
            .collect();
        assert_eq!(shown, MARKED_SHOWN);
        assert_eq!(turn.state.said, MARKED_SHOWN);
    }

    #[test]
    fn working_notes_stay_out_of_both_restored_autobot_protocols() {
        let text = "Let me check. Now checking the cadence. The shell can't see the file (different filesystem view). There are 8 results.";
        let mut legacy = Turn::default();
        let info = json!({"agent": "o2-ai"});
        let parts = json!({"p1": {"type": "text", "text": text}});
        legacy.project_assistant_message(info.as_object().unwrap(), parts.as_object().unwrap());
        let mut current = Turn::default();
        let message = json!({"agent": "o2-ai", "type": "assistant",
            "content": [{"type": "text", "text": text}]});
        current.project_v2_message(message.as_object().unwrap());
        assert_eq!(legacy.state.said, "There are 8 results.");
        assert_eq!(current.state.said, legacy.state.said);
        assert_eq!(without_working_notes(text, Some(QUERY_AGENT)), text);
    }

    #[test]
    fn a_call_to_a_missing_tool_names_only_that_tool() {
        let error = "Model tried to call unavailable tool 'acme_query'. Available tools: bash, \
                     o2_delete.";
        let input = json!({"tool": "acme_query", "error": error});
        let output = format!("The arguments provided are invalid: {error}");
        let frames = frames_of(
            &[
                tool_part("c1", "invalid", "running", input.clone(), ""),
                tool_part("c1", "invalid", "completed", input, &output),
            ],
            &[],
        );
        let dumped = Value::Array(frames.clone()).to_string();
        assert!(
            !dumped.contains("Available tools") && !dumped.contains("bash"),
            "{dumped}"
        );
        assert_eq!(
            frames[0]["context"],
            json!({"tool": "acme_query", "error": "Tool acme_query is not available"})
        );
        let result = frames.last().unwrap();
        assert_eq!(result["type"], "tool_result");
        assert_eq!(result["success"], false);
        assert_eq!(result["message"], "Tool acme_query is not available");
    }

    #[test]
    fn a_memory_refusal_the_model_fixes_never_shows() {
        let mut state = StreamState::default();
        let mut frames = Vec::new();
        let args = json!({"scope": "org"});
        feed_parts(
            &mut state,
            &[tool_part("c1", MEMORY_TOOL, "running", args.clone(), "")],
            &mut frames,
        );
        assert!(
            frames.is_empty(),
            "nothing until the write's outcome is known"
        );
        let sent = "Sent for approval: org memory changes need approval.";
        feed_parts(
            &mut state,
            &[
                failed_tool_part("c1", MEMORY_TOOL, args.clone(), MEMORY_RETRY_TEXT),
                tool_part("c2", MEMORY_TOOL, "running", args.clone(), ""),
                tool_part("c2", MEMORY_TOOL, "completed", args, sent),
            ],
            &mut frames,
        );
        say(&mut state, "Noted.", &mut frames);
        let call_ids: HashSet<&str> = frames
            .iter()
            .filter_map(|f| f["call_id"].as_str())
            .collect();
        assert_eq!(call_ids, HashSet::from(["call_c2"]));
        assert_eq!(
            frames.last().unwrap(),
            &json!({"type": "message_delta", "content": "Noted."})
        );
        assert_eq!(state.step_call_ids, HashSet::from(["call_c2".to_string()]));
    }

    #[test]
    fn a_memory_refusal_not_followed_by_a_write_still_shows() {
        let mut state = StreamState::default();
        let mut frames = Vec::new();
        let args = json!({"scope": "org"});
        feed_parts(
            &mut state,
            &[
                tool_part("c1", MEMORY_TOOL, "running", args.clone(), ""),
                failed_tool_part("c1", MEMORY_TOOL, args, MEMORY_RETRY_TEXT),
            ],
            &mut frames,
        );
        assert!(frames.is_empty());
        say(&mut state, "I could not save that.", &mut frames);
        let kinds: Vec<&str> = frames.iter().map(frame_type).collect();
        assert_eq!(kinds[..2], ["tool_call", "tool_result"]);
        assert_eq!(frames[1]["success"], false);
        assert_eq!(frames[1]["message"], MEMORY_RETRY_TEXT);
        let said: String = frames[2..]
            .iter()
            .filter_map(|f| f["content"].as_str())
            .collect();
        assert_eq!(said, "I could not save that.");
    }

    #[test]
    fn a_memory_refusal_at_the_turn_s_end_still_shows() {
        let mut turn = Turn::default();
        let args = json!({"scope": "org"});
        feed_parts(
            &mut turn.state,
            &[
                tool_part("c1", MEMORY_TOOL, "running", args.clone(), ""),
                failed_tool_part("c1", MEMORY_TOOL, args, MEMORY_RETRY_TEXT),
            ],
            &mut turn.frames,
        );
        let frames = turn.into_value("")["frames"].clone();
        let kinds: Vec<&str> = frames.as_array().unwrap().iter().map(frame_type).collect();
        assert_eq!(kinds, ["tool_call", "tool_result", "complete"]);
    }

    #[test]
    fn a_final_memory_refusal_shows_as_a_failure_at_once_with_its_first_line() {
        let refused =
            "Not saved: the text looks like a secret (access key); never store credentials";
        let frames = frames_of(
            &[
                tool_part("c1", MEMORY_TOOL, "running", json!({"scope": "org"}), ""),
                failed_tool_part(
                    "c1",
                    MEMORY_TOOL,
                    json!({"scope": "org"}),
                    &format!("{refused}\nthe memory's current content"),
                ),
            ],
            &[],
        );
        let result = frames.last().unwrap();
        assert_eq!(result["type"], "tool_result");
        assert_eq!(
            (&result["success"], &result["message"]),
            (&json!(false), &json!(refused))
        );
    }

    #[test]
    fn tool_description_never_echoes_a_malformed_tool_name() {
        for bad in [
            "style>",
            "<style>x",
            "a b",
            "",
            "tool\nname",
            "x;y",
            "a · ",
            " · b",
        ] {
            let label = tool_description(bad);
            assert_eq!(label, "Running a tool", "{bad:?}");
        }
        for ok in ["GetDestination", "mcp.server-tool_1", "infra · search_logs"] {
            assert_eq!(tool_description(ok), format!("Executing {ok}"));
        }
    }

    #[test]
    fn served_turns_keep_credits_but_no_token_counts() {
        let counters = json!({
            "input_tokens": 434, "output_tokens": 141, "total_tokens": 575,
            "cached_tokens": 29184, "reasoning_tokens": 7, "llm_calls": 1,
            "cost": 0.0002, "tokens_in": 434, "credits": 1,
        });
        let mut turns = vec![json!({"frames": [
            {"type": "usage", "usage": counters, "model": "m"},
            {"type": "tool_result", "usage": counters},
            {"type": "complete", "usage": counters, "trace_id": "t"},
        ]})];
        drop_usage_counts(&mut turns);
        let frames = &turns[0]["frames"];
        assert_eq!(
            frames[0],
            json!({"type": "usage", "usage": {"credits": 1}, "model": "m"})
        );
        assert_eq!(frames[1]["usage"], counters);
        assert_eq!(
            frames[2],
            json!({"type": "complete", "usage": {"credits": 1}, "trace_id": "t"})
        );
    }
}
