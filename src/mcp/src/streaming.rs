// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published
// by the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program. If not, see <http://www.gnu.org/licenses/>.

//! Agent searches run on the HTTP streaming endpoints. A streamed tool keeps
//! its one-shot name, schema and response shape, so prompts and callers see no
//! change; only the route and the reading of the SSE body differ.

use std::{collections::HashMap, time::Duration};

use anyhow::{Result, anyhow};
use config::meta::{
    agent_format,
    oncall::{
        confidence::KEY_ARG_MAX_BYTES,
        rca_run::{EvidenceTarget, change_rows, evidence_target, observed_window},
    },
    search::{AgentOptions, CAPPED_RESULTS_MSG, OutputFormat, Response},
    stream_fold::{self, SseFold, StreamError},
    user::{SRE_AGENT_EMAIL_PREFIX, SRE_AGENT_EMAIL_SUFFIX},
};
use reqwest::header::{AUTHORIZATION, CONTENT_TYPE, HeaderValue};
use rmcp_openapi::{
    ToolCallError, ToolGenerator, ToolMetadata,
    error::{NetworkErrorCategory, ToolCallExecutionError, ToolCallValidationError},
    tool_generator::QueryParameter,
};
use serde_json::{Value, json};
use tokio::time::Instant;

use super::{ledger::Origin, protocol::ToolFailure};

/// A one-shot search tool, the streaming operation it runs on, and its own one-shot path.
const STREAMED_TOOLS: &[(&str, &str, &str)] =
    &[("SearchSQL", "SearchStreamHttp2", "/api/{org_id}/_search")];
/// The engine deadline an RCA search gets when it names none and the node default is shorter.
pub(crate) const RCA_SEARCH_TIMEOUT_SECS: u64 = 600;
/// Key of the grading summary an RCA result carries, so a spilled result still grades.
pub(crate) const EVIDENCE_KEY: &str = "_o2_evidence";
/// Change rows the summary keeps: the ledger's own budget for one call's change rows.
const SUMMARY_CHANGE_MAX_BYTES: usize = KEY_ARG_MAX_BYTES;
/// A text cell cut to fit the budget keeps at least this many bytes.
const CUT_CELL_MIN_BYTES: usize = 64;
const CUT_MARK: &str = "…";

/// How one streamed call's SSE body becomes the one-shot response.
#[derive(Debug)]
pub(crate) struct StreamedCall {
    tool: &'static str,
    row_cap: Option<usize>,
    output_format: OutputFormat,
    evidence: Option<EvidenceTarget>,
}

impl StreamedCall {
    /// `None` for a one-shot tool; for a streamed one, adjusts `arguments` for its stream.
    pub(crate) fn prepare(
        tool: &str,
        arguments: &mut Value,
        origin: Option<&Origin>,
    ) -> Option<Self> {
        let &(tool, ..) = STREAMED_TOOLS.iter().find(|(name, ..)| *name == tool)?;
        // the stream counts rows per partition, so only the one-shot search keeps a tracked total
        if tracks_total(arguments) {
            return None;
        }
        let rca = origin.is_some_and(|o| is_rca_caller(&o.user_email));
        let mut call = StreamedCall {
            tool,
            row_cap: None,
            output_format: OutputFormat::Json,
            evidence: rca.then(|| evidence_target(tool, arguments)),
        };
        let Some(body) = arguments.get_mut("request_body") else {
            return Some(call);
        };
        call.output_format = output_format(body);
        if let Some(size) = body.pointer_mut("/query/size")
            && size
                .as_i64()
                .is_some_and(|n| n <= 0 && n != config::QUERY_WITH_NO_LIMIT)
        {
            // `_search` flags a result cut at the default limit; one row more lets us do the same
            let default_limit = config::get_config().limit.query_default_limit;
            *size = Value::from(default_limit + 1);
            call.row_cap = Some(default_limit as usize);
        }
        if rca {
            fill_engine_timeout(body, config::get_config().limit.query_timeout);
        }
        Some(call)
    }

    /// The one-shot body for a read stream, or the tool failure for its `error` event or idle end.
    pub(crate) fn finish(&self, read: StreamRead, took_ms: usize) -> Result<String, ToolFailure> {
        let StreamRead {
            fold, end, idle, ..
        } = read;
        if let ReadEnd::Oversize(bytes) = end {
            return Err(ToolFailure::too_large(bytes, true));
        }
        let results = fold.results();
        let mut res = fold
            .finish()
            .map_err(|e| ToolFailure::stream(e.code, e.error_code, error_text(&e)))?;
        let idled = end == ReadEnd::Idle;
        if idled && results == 0 {
            return Err(ToolFailure::mcp(504, idle_error(idle)));
        }
        res.took = took_ms;
        if idled {
            let advisory = idle_advisory(idle);
            stream_fold::mark_partial(&mut res, &advisory);
            res.advisory = Some(advisory);
        }
        if let Some(cap) = self.row_cap
            && res.hits.len() > cap
        {
            res.hits.truncate(cap);
            res.total = cap;
            stream_fold::mark_partial(&mut res, CAPPED_RESULTS_MSG);
        }
        typed_body(self.tool, res, self.output_format, self.evidence.as_ref())
            .map(|body| body.to_string())
            .map_err(|e| ToolFailure::mcp(500, format!("Tool execution failed: {e}")))
    }

    /// At most this many rows are worth holding while the stream is read.
    fn row_limit(&self) -> Option<usize> {
        self.row_cap.map(|cap| cap + 1)
    }
}

/// An RCA search on the one-shot route: it asks for JSON rows and formats them here, so its
/// result still carries the typed summary.
#[derive(Debug)]
pub(crate) struct TypedOneShot {
    tool: &'static str,
    output_format: OutputFormat,
    evidence: EvidenceTarget,
}

impl TypedOneShot {
    /// `None` unless an RCA caller sends a streamed tool to its one-shot route.
    pub(crate) fn prepare(
        tool: &str,
        arguments: &mut Value,
        origin: Option<&Origin>,
    ) -> Option<Self> {
        let &(tool, ..) = STREAMED_TOOLS.iter().find(|(name, ..)| *name == tool)?;
        if !tracks_total(arguments) || !origin.is_some_and(|o| is_rca_caller(&o.user_email)) {
            return None;
        }
        let evidence = evidence_target(tool, arguments);
        let body = arguments.get_mut("request_body")?;
        let output_format = output_format(body);
        if let Some(options) = body.get_mut("agent_options").and_then(Value::as_object_mut) {
            options.remove("output_format");
        }
        Some(Self {
            tool,
            output_format,
            evidence,
        })
    }

    /// The one-shot body in the caller's format with its typed summary; unchanged when it is not
    /// a search response.
    pub(crate) fn finish(&self, body: String) -> String {
        let Ok(res) = serde_json::from_str::<Response>(&body) else {
            return body;
        };
        typed_body(self.tool, res, self.output_format, Some(&self.evidence))
            .map_or(body, |typed| typed.to_string())
    }
}

/// A streamed call's response: its status, how the read ended, and what it folded.
#[derive(Debug)]
pub(crate) struct StreamRead {
    pub(crate) status: u16,
    /// A non-success response's body; a success folds into `fold` instead.
    pub(crate) body: String,
    end: ReadEnd,
    fold: SseFold,
    idle: Duration,
}

impl StreamRead {
    pub(crate) fn is_success(&self) -> bool {
        (200..300).contains(&self.status)
    }
}

/// Why reading a stream stopped.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ReadEnd {
    /// A terminal frame, the end of the body, or a read error.
    Ended,
    Idle,
    /// Holding the result would pass this many bytes.
    Oversize(usize),
}

/// Sends streamed calls on a loopback client with no total timeout, so only silence ends them.
#[derive(Clone, Debug)]
pub(crate) struct StreamClient {
    client: reqwest::Client,
    base_url: url::Url,
    idle: Duration,
}

impl StreamClient {
    pub(crate) fn new(client: reqwest::Client, base_url: url::Url) -> Self {
        let idle = config::get_config().common.mcp_stream_idle_secs.max(1);
        Self {
            client,
            base_url,
            idle: Duration::from_secs(idle),
        }
    }

    #[cfg(test)]
    pub(crate) fn with_idle(mut self, idle: Duration) -> Self {
        self.idle = idle;
        self
    }

    /// Send the call and read its body until a terminal frame, silence, or `max_bytes` held.
    /// Dropping the response on any early end, or when the call is cancelled, stops the search.
    pub(crate) async fn call(
        &self,
        metadata: &ToolMetadata,
        arguments: &Value,
        auth_token: Option<&str>,
        call: &StreamedCall,
        max_bytes: usize,
    ) -> Result<StreamRead, ToolCallError> {
        let request = self.request(metadata, arguments, auth_token)?;
        let response = match tokio::time::timeout(self.idle, request.send()).await {
            Ok(Ok(response)) => response,
            Ok(Err(e)) => return Err(send_failure(&e)),
            Err(_) => {
                return Err(network_error(
                    format!("no response within {}", seconds(self.idle)),
                    NetworkErrorCategory::Timeout,
                ));
            }
        };
        let fold = SseFold::with_row_limit(call.row_limit()).with_byte_limit(max_bytes);
        Ok(read_events(response, self.idle, fold, max_bytes).await)
    }
    /// The same HTTP request rmcp-openapi builds for `metadata`, minus its total timeout.
    fn request(
        &self,
        metadata: &ToolMetadata,
        arguments: &Value,
        auth_token: Option<&str>,
    ) -> Result<reqwest::RequestBuilder, ToolCallError> {
        let params = ToolGenerator::extract_parameters(metadata, arguments)?;
        let mut path = metadata.path.clone();
        for (name, value) in &params.path {
            path = path.replace(&format!("{{{name}}}"), &scalar_text(value));
        }
        let mut url = self
            .base_url
            .join(path.trim_start_matches('/'))
            .map_err(construction_error)?;
        append_query(&mut url, &params.query);
        let method = reqwest::Method::from_bytes(metadata.method.to_ascii_uppercase().as_bytes())
            .map_err(construction_error)?;
        let mut request = self.client.request(method, url);
        for (name, value) in &params.headers {
            request = request.header(name.as_str(), scalar_text(value));
        }
        if let Some(mut token) = auth_token.and_then(|t| HeaderValue::from_str(t).ok()) {
            token.set_sensitive(true);
            request = request.header(AUTHORIZATION, token);
        }
        if !params.body.is_empty() {
            let body = match params.body.get("request_body") {
                Some(body) if params.body.len() == 1 => body.clone(),
                _ => Value::Object(params.body.into_iter().collect()),
            };
            request = request
                .header(CONTENT_TYPE, "application/json")
                .body(body.to_string());
        }
        Ok(request)
    }
}

/// Run each streamed tool on its streaming twin's route; name, description and schema stay.
pub(crate) fn route_through_streams(mut tools: Vec<ToolMetadata>) -> Result<Vec<ToolMetadata>> {
    for (tool, streaming_op, one_shot_path) in STREAMED_TOOLS {
        let (method, path) = tools
            .iter()
            .find(|t| t.name == *streaming_op)
            .map(|t| (t.method.clone(), t.path.clone()))
            .ok_or_else(|| {
                anyhow!("MCP tool {tool}: streaming operation {streaming_op} is missing")
            })?;
        let one_shot = tools
            .iter_mut()
            .find(|t| t.name == *tool)
            .ok_or_else(|| anyhow!("MCP tool {tool} is missing"))?;
        if one_shot.path != *one_shot_path || one_shot.method != method {
            return Err(anyhow!(
                "MCP tool {tool}: route {} {} is not the expected one-shot route",
                one_shot.method,
                one_shot.path
            ));
        }
        one_shot.method = method;
        one_shot.path = path;
    }
    Ok(tools)
}

/// A streamed tool sent on its one-shot route; `None` for every other tool.
pub(crate) fn one_shot_route(metadata: &ToolMetadata) -> Option<ToolMetadata> {
    let &(.., path) = STREAMED_TOOLS
        .iter()
        .find(|(name, ..)| *name == metadata.name)?;
    let mut one_shot = metadata.clone();
    one_shot.path = path.to_string();
    Some(one_shot)
}

/// An absent or zero `timeout` lets the engine apply its default, which may cut an RCA read early.
pub(crate) fn fill_engine_timeout(body: &mut Value, engine_default_secs: u64) {
    let Some(body) = body.as_object_mut() else {
        return;
    };
    let named = body
        .get("timeout")
        .and_then(Value::as_i64)
        .is_some_and(|t| t > 0);
    if !named && engine_default_secs < RCA_SEARCH_TIMEOUT_SECS {
        body.insert("timeout".to_string(), Value::from(RCA_SEARCH_TIMEOUT_SECS));
    }
}

/// Same form as a failed one-shot call: `Error <status>: <body>`, whose `code` is the error code.
fn error_text(e: &StreamError) -> String {
    let mut body = e.clone();
    if let Some(error_code) = body.error_code.take() {
        body.code = error_code;
    }
    format!(
        "Error {}: {}",
        e.code,
        serde_json::to_string(&body).unwrap_or_default()
    )
}

/// Read `response` into `fold` until it ends, goes idle or holds too much; an error body is kept.
async fn read_events(
    mut response: reqwest::Response,
    idle: Duration,
    mut fold: SseFold,
    max_bytes: usize,
) -> StreamRead {
    let status = response.status().as_u16();
    let success = response.status().is_success();
    let mut error_body = Vec::new();
    let mut deadline = Instant::now() + idle;
    let end = loop {
        let chunk = match tokio::time::timeout_at(deadline, response.chunk()).await {
            Ok(Ok(Some(chunk))) => chunk,
            Ok(Ok(None)) => break ReadEnd::Ended,
            Ok(Err(e)) => {
                log::warn!("MCP streamed search body read failed: {e}");
                break ReadEnd::Ended;
            }
            Err(_) if success => break ReadEnd::Idle,
            Err(_) => break ReadEnd::Ended,
        };
        if !success {
            error_body.extend_from_slice(&chunk);
            deadline = Instant::now() + idle;
            if error_body.len() > max_bytes {
                break ReadEnd::Ended;
            }
            continue;
        }
        if fold.push(&chunk) > 0 {
            deadline = Instant::now() + idle;
        }
        if let Some(bytes) = fold.oversize() {
            break ReadEnd::Oversize(bytes);
        }
        if fold.is_finished() {
            break ReadEnd::Ended;
        }
    };
    StreamRead {
        status,
        body: String::from_utf8_lossy(&error_body).into_owned(),
        end,
        fold,
        idle,
    }
}

/// An RCA run acts as the org's SRE service account.
fn is_rca_caller(email: &str) -> bool {
    email.starts_with(SRE_AGENT_EMAIL_PREFIX) && email.ends_with(SRE_AGENT_EMAIL_SUFFIX)
}

fn tracks_total(arguments: &Value) -> bool {
    arguments
        .pointer("/request_body/query/track_total_hits")
        .and_then(Value::as_bool)
        == Some(true)
}

fn output_format(request_body: &Value) -> OutputFormat {
    request_body
        .get("agent_options")
        .and_then(|o| serde_json::from_value::<AgentOptions>(o.clone()).ok())
        .map(|o| o.output_format)
        .unwrap_or_default()
}

/// `res` in `format`, with the typed summary of its rows when `evidence` is set.
fn typed_body(
    tool: &str,
    mut res: Response,
    format: OutputFormat,
    evidence: Option<&EvidenceTarget>,
) -> serde_json::Result<Value> {
    // Read from the rows before formatting, since a text table loses their types.
    let summary = match evidence {
        Some(target) => Some(evidence_summary(tool, &serde_json::to_value(&res)?, target)),
        None => None,
    };
    agent_format::apply_output_format(&mut res, format);
    let mut body = serde_json::to_value(&res)?;
    if let (Some(summary), Some(obj)) = (summary, body.as_object_mut()) {
        obj.insert(EVIDENCE_KEY.to_string(), summary);
    }
    Ok(body)
}

/// What grading reads from `rows`: the observed window, change rows within the budget, and
/// `truncated` when any change row was cut or left out. An empty summary states there is none.
fn evidence_summary(tool: &str, rows: &Value, target: &EvidenceTarget) -> Value {
    let observed = observed_window(tool, rows, target);
    let (changes, truncated) = fitted_change_rows(tool, rows);
    let mut summary = serde_json::Map::new();
    if let Some(window) = observed.and_then(|w| serde_json::to_value(w).ok()) {
        summary.insert("observed".into(), window);
    }
    if !changes.is_empty() {
        summary.insert("change_rows".into(), Value::from(changes.join("\n")));
    }
    if truncated {
        summary.insert("truncated".into(), Value::Bool(true));
    }
    Value::Object(summary)
}

/// The change rows of `rows` as JSON lines within `SUMMARY_CHANGE_MAX_BYTES`, and whether any
/// was cut or left out.
fn fitted_change_rows(tool: &str, rows: &Value) -> (Vec<String>, bool) {
    let Some(hits) = rows.get("hits").and_then(Value::as_array) else {
        return (Vec::new(), false);
    };
    let mut kept: Vec<String> = Vec::new();
    let mut used = 0;
    for hit in hits {
        if change_rows(tool, &json!({ "hits": [hit] })).is_none() {
            continue;
        }
        let separator = usize::from(!kept.is_empty());
        let room = SUMMARY_CHANGE_MAX_BYTES.saturating_sub(used + separator);
        let Some((line, cut)) = fit_row(hit, room, kept.is_empty()) else {
            return (kept, true);
        };
        used += separator + line.len();
        kept.push(line);
        if cut {
            return (kept, true);
        }
    }
    (kept, false)
}

/// `row` as one JSON line of at most `room` bytes, cutting its longest text cells first and, when
/// `drop_cells`, then dropping its largest cells; the flag says whether it was cut.
fn fit_row(row: &Value, room: usize, drop_cells: bool) -> Option<(String, bool)> {
    let line = row.to_string();
    if line.len() <= room {
        return Some((line, false));
    }
    let mut row = row.as_object()?.clone();
    loop {
        let line = Value::Object(row.clone()).to_string();
        if line.len() <= room {
            return Some((line, true));
        }
        if cut_longest_text(&mut row, line.len() - room) {
            continue;
        }
        let largest = row
            .iter()
            .max_by_key(|(_, value)| value.to_string().len())
            .map(|(key, _)| key.clone())
            .filter(|_| drop_cells)?;
        row.remove(&largest);
    }
}

/// Shortens the longest text cell by about `over` bytes, never below `CUT_CELL_MIN_BYTES`;
/// `false` when no cell would get shorter.
fn cut_longest_text(row: &mut serde_json::Map<String, Value>, over: usize) -> bool {
    let Some((key, text)) = row
        .iter()
        .filter_map(|(key, value)| Some((key, value.as_str()?)))
        .max_by_key(|(_, text)| text.len())
        .filter(|(_, text)| text.len() > CUT_CELL_MIN_BYTES + CUT_MARK.len())
    else {
        return false;
    };
    let mut end = text
        .len()
        .saturating_sub(over + CUT_MARK.len())
        .max(CUT_CELL_MIN_BYTES);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    let cut = Value::String(format!("{}{CUT_MARK}", &text[..end]));
    let key = key.clone();
    row.insert(key, cut);
    true
}

fn seconds(d: Duration) -> String {
    if d.subsec_millis() == 0 {
        format!("{} s", d.as_secs())
    } else {
        format!("{:.1} s", d.as_secs_f64())
    }
}

fn idle_advisory(idle: Duration) -> String {
    format!(
        "no data for {}; result incomplete. Narrow the window or aggregate.",
        seconds(idle)
    )
}

fn idle_error(idle: Duration) -> String {
    format!("SQL stream idle for {}", seconds(idle))
}

fn scalar_text(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

/// Query pairs as rmcp-openapi writes them: arrays exploded or comma-joined, objects as deepObject.
fn append_query(url: &mut url::Url, query: &HashMap<String, QueryParameter>) {
    if query.is_empty() {
        return;
    }
    let mut pairs = url.query_pairs_mut();
    for (key, param) in query {
        match &param.value {
            Value::Array(items) if param.explode => {
                for item in items {
                    pairs.append_pair(key, &scalar_text(item));
                }
            }
            Value::Array(items) => {
                let joined = items.iter().map(scalar_text).collect::<Vec<_>>().join(",");
                pairs.append_pair(key, &joined);
            }
            Value::Object(map) => {
                for (property, value) in map {
                    let text = match value {
                        Value::Array(items) => {
                            items.iter().map(scalar_text).collect::<Vec<_>>().join(",")
                        }
                        scalar => scalar_text(scalar),
                    };
                    pairs.append_pair(&format!("{key}[{property}]"), &text);
                }
            }
            scalar => {
                pairs.append_pair(key, &scalar_text(scalar));
            }
        }
    }
}

fn construction_error(e: impl std::fmt::Display) -> ToolCallError {
    ToolCallError::Validation(ToolCallValidationError::RequestConstructionError {
        reason: e.to_string(),
    })
}

fn network_error(message: String, category: NetworkErrorCategory) -> ToolCallError {
    ToolCallError::Execution(ToolCallExecutionError::NetworkError { message, category })
}

fn send_failure(e: &reqwest::Error) -> ToolCallError {
    let category = if e.is_timeout() {
        NetworkErrorCategory::Timeout
    } else if e.is_connect() {
        NetworkErrorCategory::Connect
    } else if e.is_request() {
        NetworkErrorCategory::Request
    } else {
        NetworkErrorCategory::Other
    };
    network_error(e.to_string(), category)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn deploy(service: &str, diff_bytes: usize) -> Value {
        json!({"service": service, "version": "v2", "previous_version": "v1",
            "diff": format!("- image: v1\n+ image: v2\n{}", "x".repeat(diff_bytes))})
    }

    fn fitted(hits: Vec<Value>) -> (Vec<String>, bool) {
        fitted_change_rows("SearchSQL", &json!({ "hits": hits }))
    }

    #[test]
    fn a_change_row_under_the_ledger_budget_is_kept_whole() {
        let row = deploy("api", 3 * 1024);
        let (kept, truncated) = fitted(vec![json!({"service": "db", "count": 3}), row.clone()]);
        assert!(!truncated);
        assert_eq!(kept, vec![row.to_string()]);
    }

    #[test]
    fn a_change_row_over_the_budget_is_cut_inside_and_flagged() {
        let (kept, truncated) = fitted(vec![deploy("api", 10 * 1024), deploy("web", 10)]);
        assert!(truncated);
        assert_eq!(kept.len(), 1, "the cut row fills the budget");
        assert!(
            kept[0].len() <= SUMMARY_CHANGE_MAX_BYTES,
            "{}",
            kept[0].len()
        );
        let row: Value = serde_json::from_str(&kept[0]).unwrap();
        assert_eq!(
            (row["service"].as_str(), row["version"].as_str()),
            (Some("api"), Some("v2"))
        );
        assert!(row["diff"].as_str().unwrap().ends_with(CUT_MARK));
    }

    #[test]
    fn rows_past_the_budget_are_left_out_and_flagged() {
        let (kept, truncated) = fitted(vec![deploy("api", 3 * 1024), deploy("web", 3 * 1024)]);
        assert!(truncated);
        assert_eq!(kept.len(), 2, "the second row is cut to the room left");
        assert!(kept.iter().map(|l| l.len() + 1).sum::<usize>() <= SUMMARY_CHANGE_MAX_BYTES + 1);

        let mut wide = serde_json::Map::new();
        wide.insert("diff".into(), json!("+ replicas: 3"));
        for i in 0..600 {
            wide.insert(format!("label_{i:03}"), json!(i));
        }
        let (kept, truncated) = fitted(vec![Value::Object(wide)]);
        assert!(truncated);
        assert_eq!(
            kept.len(),
            1,
            "a first row too wide to cut still keeps some cells"
        );
        assert!(kept[0].len() <= SUMMARY_CHANGE_MAX_BYTES);
        assert!(serde_json::from_str::<Value>(&kept[0]).is_ok());
    }
}
